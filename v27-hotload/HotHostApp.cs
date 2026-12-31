using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Windows.Media;
using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;

namespace RevitAutoV27;

internal sealed class HotCoreLoadContext : AssemblyLoadContext
{
    private readonly string coreDirectory;

    public HotCoreLoadContext(string coreDirectory)
        : base("RevitAutoV27-HotCore", isCollectible: true)
    {
        this.coreDirectory = coreDirectory;
    }

    protected override Assembly? Load(AssemblyName assemblyName)
    {
        // Share Revit API and framework assemblies from the host/default context.
        var name = assemblyName.Name ?? string.Empty;
        if (name.StartsWith("RevitAPI", StringComparison.OrdinalIgnoreCase) ||
            name.StartsWith("AdWindows", StringComparison.OrdinalIgnoreCase) ||
            name.StartsWith("UIFramework", StringComparison.OrdinalIgnoreCase))
            return null;

        var candidate = Path.Combine(coreDirectory, name + ".dll");
        if (File.Exists(candidate))
        {
            using var ms = new MemoryStream(File.ReadAllBytes(candidate));
            return LoadFromStream(ms);
        }
        return null;
    }
}

internal sealed class HotCoreSlot
{
    public required HotCoreLoadContext Context { get; init; }
    public required Assembly CoreAssembly { get; init; }
    public required Type AppType { get; init; }
    public required object AppInstance { get; init; }
    public required string LoadedFromPath { get; init; }
    public required DateTime LoadedAtUtc { get; init; }
    public required DateTime FileWriteUtc { get; init; }

    public void Invoke(string methodName, params object?[] args)
    {
        var method = AppType.GetMethod(methodName, BindingFlags.Public | BindingFlags.Instance);
        method?.Invoke(AppInstance, args);
    }

    public Result InvokeStatus(ExternalCommandData commandData, ref string message, ElementSet elements)
    {
        var method = AppType.GetMethod("HotExecuteStatus", BindingFlags.Public | BindingFlags.Instance);
        if (method is null)
        {
            message = "Hot core does not expose HotExecuteStatus.";
            return Result.Failed;
        }
        object?[] args = [commandData, message, elements];
        var result = (Result)(method.Invoke(AppInstance, args) ?? Result.Failed);
        message = args[1] as string ?? message;
        return result;
    }
}

public sealed class App : IExternalApplication
{
    private static readonly object Gate = new();
    private static HotCoreSlot? activeSlot;
    private static string packageRoot = string.Empty;
    private static string coreDllPath = string.Empty;
    private static string triggerFilePath = string.Empty;
    private static DateTime lastTriggerWriteUtc = DateTime.MinValue;
    private static DateTime lastPollUtc = DateTime.MinValue;
    private static bool initialized;
    private sealed record UnloadedAlcRecord(int ReloadNumber, string Mvid, DateTime UnloadedAtUtc, WeakReference ContextRef);
    private static readonly List<UnloadedAlcRecord> UnloadedAlcs = [];
    private static bool? lastUnloadCollected;
    private static int reloadCount;

    public Result OnStartup(UIControlledApplication application)
    {
        var target = RevitVersionCompatRules.Build;
        if (!target.MatchesRuntime(application.ControlledApplication.VersionNumber,
                typeof(Document).Assembly.GetName().Version?.Major, typeof(UIApplication).Assembly.GetName().Version?.Major))
            return Result.Failed;
        packageRoot = LocatePackageRoot();
        Environment.SetEnvironmentVariable("REVIT_AUTO_PACKAGE_ROOT", packageRoot);
        coreDllPath = Path.Combine(packageRoot, target.HotOutput, "RevitAutoV27.dll");
        triggerFilePath = Path.Combine(packageRoot, "runtime", target.Trigger);
        if (File.Exists(triggerFilePath))
            lastTriggerWriteUtc = File.GetLastWriteTimeUtc(triggerFilePath);

        // Preload core assembly in memory to fetch the Ribbon mascot icons without locking the DLL.
        ImageSource? largeIcon = null;
        ImageSource? smallIcon = null;
        try
        {
            var slot = LoadCoreSlot();
            lock (Gate) activeSlot = slot;
            var iconMethod = slot.AppType.GetMethod("HotLoadRibbonIcon", BindingFlags.Public | BindingFlags.Static);
            largeIcon = (iconMethod?.Invoke(null, ["revit-auto-ribbon-32.png"])
                ?? iconMethod?.Invoke(null, ["revit-auto-icon-32.png"])) as ImageSource;
            smallIcon = (iconMethod?.Invoke(null, ["revit-auto-ribbon-16.png"])
                ?? iconMethod?.Invoke(null, ["revit-auto-icon-16.png"])) as ImageSource;
        }
        catch (Exception ex)
        {
            WriteHostLog("Initial core preload failed: " + ex);
        }

        application.ControlledApplication.ApplicationInitialized += OnApplicationInitialized;
        application.ControlledApplication.DocumentChanged += OnDocumentChanged;
        application.ControlledApplication.DocumentClosed += OnDocumentClosed;
        application.ControlledApplication.DocumentSaving += OnDocumentSaving;
        application.ControlledApplication.DocumentSaved += OnDocumentSaved;
        application.ControlledApplication.DocumentOpened += OnDocumentOpened;
        application.ControlledApplication.DocumentClosing += OnDocumentClosing;
        application.DialogBoxShowing += OnDialogBoxShowing;
        application.ApplicationClosing += OnApplicationClosing;
        application.Idling += OnIdling;

        var hostLocation = Assembly.GetExecutingAssembly().Location;
        var panel = application.CreateRibbonPanel("Revit-Auto");
        var statusBtn = new PushButtonData(
            "RevitAutoStatus",
            "Revit-Auto",
            hostLocation,
            typeof(HotStatusCommand).FullName!)
        {
            ToolTip = "查看 Revit-Auto 本地桥接与当前模型状态",
            LargeImage = largeIcon,
            Image = smallIcon
        };
        panel.AddItem(statusBtn);

        try
        {
            lock (Gate)
            {
                var enhance = activeSlot?.AppType.GetMethod("HotEnhanceRibbonIcon", BindingFlags.Public | BindingFlags.Static);
                enhance?.Invoke(null, ["RevitAutoStatus"]);
            }
        }
        catch { }

        return Result.Succeeded;
    }

    public Result OnShutdown(UIControlledApplication application)
    {
        UnloadActiveSlot();
        application.ControlledApplication.ApplicationInitialized -= OnApplicationInitialized;
        application.ControlledApplication.DocumentChanged -= OnDocumentChanged;
        application.ControlledApplication.DocumentClosed -= OnDocumentClosed;
        application.ControlledApplication.DocumentSaving -= OnDocumentSaving;
        application.ControlledApplication.DocumentSaved -= OnDocumentSaved;
        application.ControlledApplication.DocumentOpened -= OnDocumentOpened;
        application.ControlledApplication.DocumentClosing -= OnDocumentClosing;
        application.DialogBoxShowing -= OnDialogBoxShowing;
        application.ApplicationClosing -= OnApplicationClosing;
        application.Idling -= OnIdling;
        return Result.Succeeded;
    }

    private void OnApplicationInitialized(object? sender, ApplicationInitializedEventArgs e)
    {
        initialized = true;
        try
        {
            HotCoreSlot? slot;
            lock (Gate)
            {
                activeSlot ??= LoadCoreSlot();
                slot = activeSlot;
            }
            slot.Invoke("HotDialogHandlerConnected");
            slot.Invoke("HotStart");
            WriteHostLog($"HotHost initialized core from {slot.LoadedFromPath} (writeUtc={slot.FileWriteUtc:O})");
        }
        catch (Exception ex)
        {
            WriteHostLog("HotStart failed: " + ex);
        }
    }

    private void OnIdling(object? sender, IdlingEventArgs e)
    {
        if (initialized)
        {
            var now = DateTime.UtcNow;
            if ((now - lastPollUtc).TotalMilliseconds >= 400)
            {
                lastPollUtc = now;
                PruneCollectedAlcs();
                try
                {
                    if (File.Exists(triggerFilePath))
                    {
                        var triggerWrite = File.GetLastWriteTimeUtc(triggerFilePath);
                        if (triggerWrite > lastTriggerWriteUtc)
                        {
                            lastTriggerWriteUtc = triggerWrite;
                            if (HotReloadPreference.Read(Path.GetDirectoryName(triggerFilePath)!))
                                WriteHostLog(ReloadCoreNow("auto-trigger"));
                            else
                                WriteHostLog("Auto trigger ignored: hot reload is disabled.");
                        }
                    }
                }
                catch (Exception ex)
                {
                    WriteHostLog("Auto hot-reload check failed: " + ex);
                }
            }
        }

        GetActiveSlot()?.Invoke("HotIdling", sender, e);
    }

    private void OnDocumentChanged(object? s, DocumentChangedEventArgs e) => GetActiveSlot()?.Invoke("HotDocumentChanged", s, e);
    private void OnDocumentClosed(object? s, DocumentClosedEventArgs e) => GetActiveSlot()?.Invoke("HotDocumentClosed", s, e);
    private void OnDocumentSaving(object? s, DocumentSavingEventArgs e) => GetActiveSlot()?.Invoke("HotDocumentSaving", s, e);
    private void OnDocumentSaved(object? s, DocumentSavedEventArgs e) => GetActiveSlot()?.Invoke("HotDocumentSaved", s, e);
    private void OnDocumentOpened(object? s, DocumentOpenedEventArgs e) => GetActiveSlot()?.Invoke("HotDocumentOpened", s, e);
    private void OnDocumentClosing(object? s, DocumentClosingEventArgs e) => GetActiveSlot()?.Invoke("HotDocumentClosing", s, e);
    private void OnDialogBoxShowing(object? s, DialogBoxShowingEventArgs e) => GetActiveSlot()?.Invoke("HotDialogBoxShowing", s, e);
    private void OnApplicationClosing(object? s, ApplicationClosingEventArgs e) => GetActiveSlot()?.Invoke("HotApplicationClosing", s, e);

    internal static HotCoreSlot? GetActiveSlot()
    {
        lock (Gate) return activeSlot;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference UnloadContextOnly(HotCoreSlot slot, out string mvid)
    {
        mvid = slot.CoreAssembly.ManifestModule.ModuleVersionId.ToString("N")[..8];
        var weakRef = new WeakReference(slot.Context, trackResurrection: true);
        try { slot.Context.Unload(); }
        catch (Exception ex) { WriteHostLog("ALC Unload error: " + ex); }
        return weakRef;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference StopAndUnloadSlot(HotCoreSlot slot, bool finalShutdown, out string mvid)
    {
        mvid = slot.CoreAssembly.ManifestModule.ModuleVersionId.ToString("N")[..8];
        try
        {
            if (finalShutdown)
            {
                var method = slot.AppType.GetMethod("HotShutdown", BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null);
                if (method is null) slot.Invoke("HotStop");
                else method.Invoke(slot.AppInstance, null);
            }
            else
            {
                slot.Invoke("HotStop");
            }
        }
        catch (Exception ex) { WriteHostLog((finalShutdown ? "Hot shutdown error: " : "HotStop error: ") + ex); }
        return UnloadContextOnly(slot, out _);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static bool VerifyAlcCollected(WeakReference weakRef)
    {
        for (var i = 0; i < 3 && weakRef.IsAlive; i++)
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();
        }
        return !weakRef.IsAlive;
    }

    private static int PruneCollectedAlcs()
    {
        lock (Gate)
        {
            UnloadedAlcs.RemoveAll(r => !r.ContextRef.IsAlive);
            return UnloadedAlcs.Count;
        }
    }

    internal static string ReloadCoreNow(string reason)
    {
        if (!HotReloadPreference.Read(Path.GetDirectoryName(triggerFilePath)!))
            throw new InvalidOperationException("热重载已关闭，请先在 Revit-Auto 面板启用。");
        if (!File.Exists(coreDllPath))
            throw new FileNotFoundException("Hot-dev core DLL not found: " + coreDllPath);

        var next = LoadCoreSlot();
        var previous = GetActiveSlot();
        try
        {
            previous?.Invoke("HotStop");
            next.Invoke("HotDialogHandlerConnected");
            next.Invoke("HotStart");
            if (next.AppType.GetMethod("HotIsReady")?.Invoke(next.AppInstance, null) is not true)
                throw new InvalidOperationException("Candidate core did not start its local bridge.");
            lock (Gate) activeSlot = next;
        }
        catch
        {
            var failedRef = StopAndUnloadSlot(next, finalShutdown: false, out var failedMvid);
            lock (Gate) UnloadedAlcs.Add(new UnloadedAlcRecord(reloadCount, failedMvid, DateTime.UtcNow, failedRef));
            previous?.Invoke("HotStart");
            throw;
        }

        // Only unload previous ALC after candidate core is active and serving; drop strong
        // references immediately so VerifyAlcCollected can prove full collectible unload.
        WeakReference? previousAlcRef = null;
        string? previousMvid = null;
        if (previous is not null)
        {
            previousAlcRef = UnloadContextOnly(previous, out previousMvid);
            previous = null;
        }
        reloadCount++;

        bool? oldCollected = null;
        int survivingOldAlcs;
        if (previousAlcRef is not null)
        {
            oldCollected = VerifyAlcCollected(previousAlcRef);
            lastUnloadCollected = oldCollected;
            lock (Gate)
            {
                if (previousAlcRef.IsAlive)
                    UnloadedAlcs.Add(new UnloadedAlcRecord(reloadCount, previousMvid ?? "unknown", DateTime.UtcNow, previousAlcRef));
                UnloadedAlcs.RemoveAll(r => !r.ContextRef.IsAlive);
                survivingOldAlcs = UnloadedAlcs.Count;
            }
        }
        else
        {
            survivingOldAlcs = PruneCollectedAlcs();
        }

        try
        {
            next.Invoke("HotSetHostUnloadStats", reloadCount, survivingOldAlcs, lastUnloadCollected);
        }
        catch { /* Older cores without unload telemetry hook ignore safely. */ }

        var version = next.CoreAssembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "unknown";
        var mvid = next.CoreAssembly.ManifestModule.ModuleVersionId.ToString("N")[..8];
        return $"HotReload #{reloadCount} ({reason}) OK: version={version}, mvid={mvid}, dllWriteUtc={next.FileWriteUtc:O}, oldAlcCollected={oldCollected?.ToString().ToLowerInvariant() ?? "n/a"}, survivingOldAlcs={survivingOldAlcs}";
    }

    private static HotCoreSlot LoadCoreSlot()
    {
        if (!File.Exists(coreDllPath))
            throw new FileNotFoundException("Missing hot-dev core DLL: " + coreDllPath);

        var dir = Path.GetDirectoryName(coreDllPath)!;
        var bytes = File.ReadAllBytes(coreDllPath);
        var pdbPath = Path.ChangeExtension(coreDllPath, ".pdb");
        byte[]? pdbBytes = File.Exists(pdbPath) ? File.ReadAllBytes(pdbPath) : null;
        var fileWriteUtc = File.GetLastWriteTimeUtc(coreDllPath);

        var alc = new HotCoreLoadContext(dir);
        using var dllStream = new MemoryStream(bytes);
        Assembly asm;
        if (pdbBytes is not null)
        {
            using var pdbStream = new MemoryStream(pdbBytes);
            asm = alc.LoadFromStream(dllStream, pdbStream);
        }
        else
        {
            asm = alc.LoadFromStream(dllStream);
        }

        // Validate the exact candidate bytes before stopping the old core.
        var refs = asm.GetReferencedAssemblies();
        if (refs.SingleOrDefault(r => r.Name == "RevitAPI")?.Version?.Major != RevitVersionCompatRules.Build.ApiMajor ||
            refs.SingleOrDefault(r => r.Name == "RevitAPIUI")?.Version?.Major != RevitVersionCompatRules.Build.ApiMajor)
        {
            alc.Unload();
            throw new InvalidOperationException("Hot core was not compiled against this Revit API pair.");
        }
        var appType = asm.GetType("RevitAutoV27.App", throwOnError: true)!;
        var instance = Activator.CreateInstance(appType)
            ?? throw new InvalidOperationException("Failed to instantiate RevitAutoV27.App in hot context.");

        return new HotCoreSlot
        {
            Context = alc,
            CoreAssembly = asm,
            AppType = appType,
            AppInstance = instance,
            LoadedFromPath = coreDllPath,
            LoadedAtUtc = DateTime.UtcNow,
            FileWriteUtc = fileWriteUtc
        };
    }

    private static void UnloadActiveSlot()
    {
        HotCoreSlot? old;
        lock (Gate)
        {
            old = activeSlot;
            activeSlot = null;
        }
        if (old is null) return;
        var weakRef = StopAndUnloadSlot(old, finalShutdown: true, out _);
        old = null;
        _ = VerifyAlcCollected(weakRef);
    }

    private static string LocatePackageRoot()
    {
        var d = new DirectoryInfo(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location)!);
        while (d is not null)
        {
            if (File.Exists(Path.Combine(d.FullName, "mcp", "package.json"))) return d.FullName;
            d = d.Parent;
        }
        throw new InvalidOperationException("Cannot locate RevitAuto package root from HotHost.");
    }

    private static void WriteHostLog(string message)
    {
        try
        {
            var logDir = Path.Combine(packageRoot, "runtime");
            Directory.CreateDirectory(logDir);
            File.AppendAllText(Path.Combine(logDir, "revit-ai.log"), $"{DateTimeOffset.Now:O} [HotHost] {message}{Environment.NewLine}");
        }
        catch { }
    }
}

[Transaction(TransactionMode.Manual)]
public sealed class HotStatusCommand : IExternalCommand
{
    public Result Execute(ExternalCommandData commandData, ref string message, ElementSet elements)
    {
        var slot = App.GetActiveSlot();
        if (slot is null)
        {
            TaskDialog.Show("Revit-Auto (热开发模式)", "核心 DLL 尚未加载。请先运行 dev-hot-reload.ps1 编译并触发热重载。");
            return Result.Succeeded;
        }
        return slot.InvokeStatus(commandData, ref message, elements);
    }
}
