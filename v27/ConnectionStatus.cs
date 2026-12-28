using System.Diagnostics;
using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

[Transaction(TransactionMode.ReadOnly)]
public sealed class ConnectionStatus : IExternalCommand
{
    private static ObsidianPrismStatusWindow? window;
    private static ExternalEvent? locateEvent;
    private static RecentBatch? recent;
    private static readonly List<RecentBatch> history = new();
    private static RecentBatch? requestedBatch;
    private static string? lastActivity;
    private static string currentDocumentIdentity = "";
    private static long currentRevision;
    private static Activity? active;
    private sealed record RecentBatch(
        string Identity, long Revision, string? UndoLabel, string[] UniqueIds,
        int ModelCount, int ViewCount, int FilterCount, int OtherCount, Guid Key);

    private static UiLanguage CurrentLanguage => window?.CurrentLanguage ?? UiLanguagePreference.Read(RuntimeFiles.DirectoryPath);
    private static string L(string zh, string en) => CurrentLanguage == UiLanguage.EnUs ? en : zh;

    internal sealed class Activity : IDisposable
    {
        private readonly Stopwatch timer = Stopwatch.StartNew();
        private readonly string name;
        private long lastRender = -1000;
        internal Activity(string name) { this.name = name; active = this; }

        internal void Progress(int current, int total, string? detail)
        {
            if (timer.ElapsedMilliseconds - lastRender < 120) return;
            lastRender = timer.ElapsedMilliseconds;
            lastActivity = StatusViewModel.FormatActivityProgress(name, current, total, detail, timer.Elapsed, CurrentLanguage);
            Refresh(render: true);
        }

        internal void End(string summary)
        {
            lastActivity = CurrentLanguage == UiLanguage.EnUs
                ? $"{name}: {summary} · {timer.Elapsed.TotalSeconds:F1} s"
                : $"{name}：{summary} · {timer.Elapsed.TotalSeconds:F1} 秒";
            if (ReferenceEquals(active, this)) active = null;
            Refresh();
        }

        public void Dispose()
        {
            if (ReferenceEquals(active, this)) End(L("未完成", "Incomplete"));
        }
    }

    internal static Activity BeginActivity(string name) => new(name);
    internal static void ReportCollisionProgress(int current, int total) =>
        active?.Progress(current, total, L("实体对检测", "Solid pair check"));

    internal static void RecordCommitted(Document doc, string? undoLabel, IEnumerable<long> changed)
    {
        // Observation must never change an already committed plan or its delivery semantics.
        try
        {
            var identity = RevitCommandRouter.Identity(doc);
            var revision = RevitCommandRouter.Revision(doc);
            var elements = changed.Where(id => id > 0).Distinct()
                .Select(id => doc.GetElement(new ElementId(id)))
                .OfType<Element>()
                .Where(e => e is not ElementType)
                .ToList();
            var modelCount = 0;
            var viewCount = 0;
            var filterCount = 0;
            var otherCount = 0;
            foreach (var e in elements)
            {
                if (e is View) viewCount++;
                else if (e is ParameterFilterElement) filterCount++;
                else if (e.get_BoundingBox(null) is not null) modelCount++;
                else otherCount++;
            }
            recent = new RecentBatch(identity, revision, undoLabel, elements.Select(e => e.UniqueId).ToArray(),
                modelCount, viewCount, filterCount, otherCount, Guid.NewGuid());
            history.Insert(0, recent);
            if (history.Count > 20) history.RemoveAt(history.Count - 1);
            currentDocumentIdentity = identity;
            currentRevision = revision;
            Refresh();
        }
        catch (Exception ex) { Log.Write("Status recent batch observation failed: " + ex.Message); }
    }

    internal static void ObserveDocument(UIApplication? app)
    {
        if (window is null || app is null) return;
        try
        {
            var doc = app.ActiveUIDocument?.Document;
            var identity = doc is null ? "" : RevitCommandRouter.Identity(doc);
            var revision = doc is null ? 0 : RevitCommandRouter.Revision(doc);
            if (currentDocumentIdentity == identity && currentRevision == revision) return;
            currentDocumentIdentity = identity;
            currentRevision = revision;
            Refresh();
        }
        catch (Exception ex) { Log.Write("Status document observation failed: " + ex.Message); }
    }

    private static void Refresh(bool render = false)
    {
        try
        {
            var lang = CurrentLanguage;
            var sameDocument = history.Any(x => x.Identity == currentDocumentIdentity);
            var undo = recent?.Identity == currentDocumentIdentity && recent is { UndoLabel: not null } batch && batch.Revision == currentRevision
                ? (lang == UiLanguage.EnUs ? "Latest batch undo: " + batch.UndoLabel : "最近批量撤销记录：" + batch.UndoLabel)
                : (lang == UiLanguage.EnUs ? "No confirmed recent batch undo record" : "当前没有可确认的近期批量撤销记录");
            var activityDisplay = lastActivity ?? (lang == UiLanguage.EnUs ? "No execution records yet" : "尚无执行记录");
            window?.SetBatchChoices(history
                .Where(x => x.Identity == currentDocumentIdentity)
                .Select(x => new ObsidianPrismStatusWindow.BatchChoice(
                    x.Key,
                    StatusViewModel.FormatBatchChoiceLabel(x.Revision, x.UndoLabel, x.ModelCount, x.ViewCount, x.FilterCount, x.OtherCount, lang)))
                .ToArray());
            window?.UpdateActivity(activityDisplay, undo, active is null, sameDocument, render);
        }
        catch (Exception ex) { Log.Write("Status panel refresh failed: " + ex.Message); }
    }

    private static void CloseStatusWindow()
    {
        var previous = window;
        window = null;
        try { previous?.Close(); }
        catch (Exception ex) { Log.Write("Status panel close failed: " + ex.Message); }
    }

    internal static void Shutdown()
    {
        CloseStatusWindow();
        try { locateEvent?.Dispose(); }
        catch (Exception ex) { Log.Write("Status panel external event cleanup failed: " + ex.Message); }
        locateEvent = null;
        recent = null;
        history.Clear();
        requestedBatch = null;
    }

    private sealed class LocateRecent : IExternalEventHandler
    {
        public string GetName() => "Revit-Auto Locate Recent Elements";

        public void Execute(UIApplication app)
        {
            var requested = requestedBatch;
            requestedBatch = null;
            if (window is null || active is not null) return;
            try
            {
                var uiDoc = app.ActiveUIDocument;
                if (requested is null || !history.Contains(requested)
                    || uiDoc is null || requested.Identity != RevitCommandRouter.Identity(uiDoc.Document))
                {
                    window?.ShowLocateMessage(L("当前文档没有最近构件记录", "No recent element records in this document"));
                    return;
                }
                var matched = requested.UniqueIds
                    .Select(uid => uiDoc.Document.GetElement(uid))
                    .OfType<Element>()
                    .Where(e => e is not ElementType)
                    .ToList();
                if (matched.Count == 0)
                {
                    window?.ShowLocateMessage(L("最近构件已不存在，或本次仅修改了类型", "Recent elements no longer exist, or only types were modified"));
                    return;
                }

                var modelIds = matched
                    .Where(e => e is not View && e.get_BoundingBox(null) is not null)
                    .Select(e => e.Id)
                    .ToList();
                if (modelIds.Count > 0)
                {
                    uiDoc.Selection.SetElementIds(modelIds);
                    uiDoc.ShowElements(modelIds);
                    window?.ShowLocateMessage(CurrentLanguage == UiLanguage.EnUs
                        ? $"Highlighted {modelIds.Count} {(modelIds.Count == 1 ? "element" : "elements")}"
                        : $"已高亮定位 {modelIds.Count} 个构件");
                    window?.EnterCompactMode();
                    return;
                }

                var targetView = matched.OfType<View>().FirstOrDefault(v => !v.IsTemplate && v.CanBePrinted);
                if (targetView is not null)
                {
                    uiDoc.RequestViewChange(targetView);
                    window?.ShowLocateMessage(L($"该批次仅涉及视图，已切换到：{targetView.Name}", $"View-only batch; switched to: {targetView.Name}"));
                    window?.EnterCompactMode();
                    return;
                }

                window?.ShowLocateMessage(L("该批次仅修改了视图过滤器或属性，无三维构件可高亮", "This batch only modified view filters or properties; no 3D elements to highlight"));
            }
            catch (Exception ex)
            {
                Log.Write("Recent element location failed: " + ex.Message);
                window?.ShowLocateMessage(L("当前视图无法定位最近构件", "Unable to locate recent elements in the current view"));
            }
        }
    }


    public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements)
    {
        var uiApp = commandData.Application;
        var doc = uiApp.ActiveUIDocument?.Document;
        var (version, shortHash) = StatusViewModel.ParseBuildVersion(App.InformationalVersion);

        long? revision = null;
        bool? saved = null;
        if (doc is not null)
        {
            revision = RevitCommandRouter.Revision(doc);
            saved = !doc.IsModified;
        }

        var snapshot = new PluginStatusSnapshot(
            State: App.CurrentEngineState,
            Version: version,
            ShortBuildHash: shortHash,
            Protocol: "revit-auto-2027-v2",
            Port: App.BridgePort,
            ProcessId: Environment.ProcessId,
            RevitVersion: uiApp.Application.VersionNumber,
            DocumentTitle: doc?.Title,
            DocumentRevision: revision,
            DocumentSaved: saved,
            RuntimeDirectory: RuntimeFiles.DirectoryPath,
            ErrorMessage: App.LastError,
            DocumentPath: doc?.PathName);

        try
        {
            locateEvent ??= ExternalEvent.Create(new LocateRecent());
            CloseStatusWindow();
            StatusPanelStartup.Open(ShowWindow, CloseStatusWindow, ObsidianPrismTheme.TryUseFallbackFonts,
                e => Log.Write($"[StatusPanel] Font load failed ({e.GetType().Name}, 0x{e.HResult:X8}). Rebuilding with fallback fonts."));
            return Result.Succeeded;
        }
        catch (Exception ex)
        {
            CloseStatusWindow();
            Log.Write("Status panel could not open: " + ex);
            message = "Revit-Auto: " + ex.Message;
            return Result.Failed;
        }

        void ShowWindow()
        {
            var opened = new ObsidianPrismStatusWindow(snapshot, uiApp.MainWindowHandle);
            window = opened;
            opened.Closed += (_, _) => { if (ReferenceEquals(window, opened)) window = null; };
            opened.LanguageChanged += () => Refresh();
            opened.LocateRequested += () =>
            {
                try
                {
                    if (active is not null || requestedBatch is not null) return;
                    var chosen = history.FirstOrDefault(x => x.Key == opened.SelectedBatchKey && x.Identity == currentDocumentIdentity);
                    if (chosen is null)
                    {
                        opened.ShowLocateMessage(L("当前文档没有最近构件记录", "No recent element records in this document"));
                        return;
                    }
                    requestedBatch = chosen;
                    if (locateEvent?.Raise() != ExternalEventRequest.Accepted)
                    {
                        requestedBatch = null;
                        opened.ShowLocateMessage(L("定位请求未受理，请稍后重试", "Locate request was not accepted; please try again"));
                    }
                }
                catch (Exception ex)
                {
                    requestedBatch = null;
                    Log.Write("Recent element event request failed: " + ex.Message);
                    opened.ShowLocateMessage(L("定位请求失败，请稍后重试", "Locate request failed; please try again"));
                }
            };
            ObserveDocument(uiApp);
            Refresh();
            opened.Show();
            if (!opened.IsVisible) throw new InvalidOperationException("Revit-Auto status window is not visible.");
        }
    }
}
