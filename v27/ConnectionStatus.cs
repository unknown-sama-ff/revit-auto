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
    private static RecentBatch? requestedBatch;
    private static string lastActivity = "尚无执行记录";
    private static string currentDocumentIdentity = "";
    private static long currentRevision;
    private static Activity? active;
    private sealed record RecentBatch(string Identity, long Revision, string? UndoLabel, long[] Ids);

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
            lastActivity = StatusViewModel.FormatActivityProgress(name, current, total, detail, timer.Elapsed);
            Refresh(render: true);
        }

        internal void End(string summary)
        {
            lastActivity = $"{name}：{summary} · {timer.Elapsed.TotalSeconds:F1} 秒";
            if (ReferenceEquals(active, this)) active = null;
            Refresh();
        }

        public void Dispose()
        {
            if (ReferenceEquals(active, this)) End("未完成");
        }
    }

    internal static Activity BeginActivity(string name) => new(name);
    internal static void ReportCollisionProgress(int current, int total) =>
        active?.Progress(current, total, "实体对检测");

    internal static void RecordCommitted(Document doc, string? undoLabel, IEnumerable<long> changed)
    {
        // Observation must never change an already committed plan or its delivery semantics.
        try
        {
            var identity = RevitCommandRouter.Identity(doc);
            var revision = RevitCommandRouter.Revision(doc);
            recent = new RecentBatch(identity, revision, undoLabel, changed.Where(id => id > 0).Distinct().ToArray());
            currentDocumentIdentity = identity;
            currentRevision = revision;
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
            var sameDocument = recent is not null && currentDocumentIdentity == recent.Identity;
            var undo = sameDocument && recent is { UndoLabel: not null } batch && batch.Revision == currentRevision
                ? "最近批量撤销记录：" + batch.UndoLabel
                : "当前没有可确认的近期批量撤销记录";
            window?.UpdateActivity(lastActivity, undo, active is null, sameDocument, render);
        }
        catch (Exception ex) { Log.Write("Status panel refresh failed: " + ex.Message); }
    }

    internal static void Shutdown()
    {
        try { window?.Close(); }
        catch (Exception ex) { Log.Write("Status panel close failed: " + ex.Message); }
        finally
        {
            window = null;
            try { locateEvent?.Dispose(); }
            catch (Exception ex) { Log.Write("Status panel external event cleanup failed: " + ex.Message); }
            locateEvent = null;
            recent = null;
            requestedBatch = null;
        }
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
                if (requested is null || !ReferenceEquals(requested, recent)
                    || uiDoc is null || requested.Identity != RevitCommandRouter.Identity(uiDoc.Document))
                {
                    window?.ShowLocateMessage("当前文档没有最近构件记录");
                    return;
                }
                var ids = requested.Ids.Select(id => new ElementId(id))
                    .Where(id => uiDoc.Document.GetElement(id) is Element and not ElementType).ToList();
                if (ids.Count == 0)
                {
                    window?.ShowLocateMessage("最近构件已不存在，或本次仅修改了类型");
                    return;
                }
                uiDoc.Selection.SetElementIds(ids);
                uiDoc.ShowElements(ids);
                window?.ShowLocateMessage($"已定位 {ids.Count} 个构件");
            }
            catch (Exception ex)
            {
                Log.Write("Recent element location failed: " + ex.Message);
                window?.ShowLocateMessage("当前视图无法定位最近构件");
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
            ErrorMessage: App.LastError);

        try
        {
            locateEvent ??= ExternalEvent.Create(new LocateRecent());
            window?.Close();
            var opened = new ObsidianPrismStatusWindow(snapshot, uiApp.MainWindowHandle);
            window = opened;
            opened.Closed += (_, _) => { if (ReferenceEquals(window, opened)) window = null; };
            opened.LocateRequested += () =>
            {
                try
                {
                    if (active is not null || requestedBatch is not null) return;
                    if (recent is null || recent.Identity != currentDocumentIdentity)
                    {
                        opened.ShowLocateMessage("当前文档没有最近构件记录");
                        return;
                    }
                    requestedBatch = recent;
                    if (locateEvent?.Raise() != ExternalEventRequest.Accepted)
                    {
                        requestedBatch = null;
                        opened.ShowLocateMessage("定位请求未受理，请稍后重试");
                    }
                }
                catch (Exception ex)
                {
                    requestedBatch = null;
                    Log.Write("Recent element event request failed: " + ex.Message);
                    opened.ShowLocateMessage("定位请求失败，请稍后重试");
                }
            };
            ObserveDocument(uiApp);
            Refresh();
            opened.Show();
        }
        catch (Exception ex)
        {
            Log.Write("Status panel could not open: " + ex);
        }

        return Result.Succeeded;
    }
}
