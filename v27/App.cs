using Autodesk.Revit.DB.Events;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;
using System.Reflection;

namespace RevitAutoV27;

public sealed class App : IExternalApplication
{
    private bool houseGenerationAttempted;
    private RevitCommandHandler? handler;
    private TcpCommandServer? server;
    private NamedPipeCommandServer? pipeServer;
    private ExternalEvent? externalEvent;
    public static EngineState CurrentEngineState { get; private set; } = EngineState.Initializing;
    public static int? BridgePort { get; private set; }
    public static string? BridgePipeName { get; private set; }
    public static string? InformationalVersion { get; private set; }
    public static string? LastError { get; private set; }
    public static string ConnectionMessage { get; private set; } = "等待 Revit 初始化";
    internal static bool DialogHandlerConnected { get; private set; }

    // A previous hot host may lack dialog forwarding. Do not advertise it on version alone.
    public void HotDialogHandlerConnected() => DialogHandlerConnected = true;

    public Result OnStartup(UIControlledApplication application)
    {
        if (!RevitVersionCompatRules.Build.MatchesRuntime(application.ControlledApplication.VersionNumber,
                typeof(Document).Assembly.GetName().Version?.Major, typeof(UIApplication).Assembly.GetName().Version?.Major))
            return Result.Failed;
        RevitCommandRouter.CacheHostApplicationInfo(
            application.ControlledApplication.VersionNumber,
            application.ControlledApplication.VersionBuild);
        application.ControlledApplication.ApplicationInitialized += Initialize;
        application.ControlledApplication.DocumentChanged += DocumentChanged;
        application.ControlledApplication.DocumentClosed += DocumentClosed;
        application.ControlledApplication.DocumentSaving += DocumentLifecycleEvents.OnSaving;
        application.ControlledApplication.DocumentSaved += DocumentLifecycleEvents.OnSaved;
        application.ControlledApplication.DocumentOpened += DocumentLifecycleEvents.OnOpened;
        application.ControlledApplication.DocumentClosing += DocumentLifecycleEvents.OnClosing;
        application.DialogBoxShowing += ModalDialogPolicyService.HandleDialog;
        DialogHandlerConnected = true;
        application.ApplicationClosing += DocumentLifecycleEvents.OnApplicationClosing;
        application.Idling += Idling;
        var panel = application.CreateRibbonPanel("Revit-Auto");
        var buttonData = new PushButtonData(
            "RevitAutoStatus",
            "Revit-Auto",
            Assembly.GetExecutingAssembly().Location,
            typeof(ConnectionStatus).FullName!)
        {
            ToolTip = "查看 Revit-Auto 本地桥接与当前模型状态",
            LargeImage = PluginIconLoader.LoadRibbonLargeIcon(),
            Image = PluginIconLoader.LoadRibbonSmallIcon()
        };
        panel.AddItem(buttonData);
        RibbonIconEnhancer.Apply("RevitAutoStatus");
        return Result.Succeeded;
    }
    private void Initialize(object? sender, ApplicationInitializedEventArgs e)
    {
        try
        {
            handler = new RevitCommandHandler();
            DocumentLifecycleService.HasQueuedDocumentCommands = handler.HasQueuedDocumentCommands;
            DocumentLifecycleService.HasPendingPlans = RevitCommandRouter.HasPendingPlans;
            DocumentLifecycleService.TryAcquireLeaseUnderQueueGate = handler.TryAcquireLifecycleLease;
            RevitCommandRouter.AttachQueueTelemetry(handler.GetTelemetry);
            externalEvent = ExternalEvent.Create(handler);
            handler.Attach(externalEvent);
            server = new TcpCommandServer(handler);
            server.Start();
            try
            {
                var transportMode = NamedPipeBridgeRules.ParseTransportMode(Environment.GetEnvironmentVariable("REVIT_AUTO_TRANSPORT"));
                if (transportMode != NamedPipeBridgeRules.TransportTcpOnly)
                {
                    pipeServer = new NamedPipeCommandServer(handler, server.Token);
                    pipeServer.Start();
                    BridgePipeName = pipeServer.PipeName;
                }
            }
            catch (Exception pipeEx)
            {
                BridgePipeName = null;
                pipeServer?.Dispose();
                pipeServer = null;
                Log.Write("NamedPipe listener unavailable (falling back to loopback TCP): " + pipeEx.Message);
            }
            InformationalVersion = Assembly.GetExecutingAssembly()
                .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
            BridgePort = server.Port;
            LastError = null;
            CurrentEngineState = EngineState.Running;
            ConnectionMessage = BridgePipeName is not null
                ? $"Revit-Auto 已就绪 (NamedPipe + 127.0.0.1:{server.Port})"
                : $"Revit-Auto 已就绪 (127.0.0.1:{server.Port})";
        }
        catch (Exception ex)
        {
            CurrentEngineState = EngineState.Error;
            BridgePort = null;
            LastError = ex.Message;
            ConnectionMessage = "连接失败：" + ex.Message;
            handler?.Dispose();
            pipeServer?.Dispose();
            server?.Dispose();
            externalEvent?.Dispose();
            BridgePipeName = null;
            Log.Write("Initialization failed: " + ex);
        }
    }
    private void DocumentChanged(object? sender, DocumentChangedEventArgs e)
    {
        RevitCommandRouter.Changed(e);
        DocumentLifecycleEvents.OnChanged(sender, e);
    }
    private void DocumentClosed(object? sender, DocumentClosedEventArgs e) => RevitCommandRouter.Closed(e.Status == RevitAPIEventStatus.Succeeded);
    private void Idling(object? sender, IdlingEventArgs e)
    {
        if (sender is UIApplication idlingUi)
            RevitCommandRouter.CacheHostApplicationInfo(idlingUi.Application.VersionNumber, idlingUi.Application.VersionBuild);
        ConnectionStatus.ObserveDocument(sender as UIApplication);
        if (!houseGenerationAttempted && sender is UIApplication uiApplication)
        {
            string? output = Environment.GetEnvironmentVariable("REVIT_HOUSE_OUTPUT");
            if (!string.IsNullOrWhiteSpace(output))
            {
                houseGenerationAttempted = true;
                HouseGenerationService.Run(uiApplication.Application, output);
            }
        }
        DocumentLifecycleService.ConsumeSupervisorStopOnIdle();
        handler?.Wake();
    }
    public void HotStart()
    {
        var target = RevitVersionCompatRules.Build;
        if (typeof(Document).Assembly.GetName().Version?.Major != target.ApiMajor ||
            typeof(UIApplication).Assembly.GetName().Version?.Major != target.ApiMajor)
            throw new InvalidOperationException("Revit API major does not match the current core.");
        HotReloadPreference.HostAvailable = true;
        Initialize(null, null!);
        RibbonIconEnhancer.Apply("RevitAutoStatus");
    }
    public void HotSetHostUnloadStats(int reloadCount, int survivingOldAlcs, bool? lastUnloadCollected) =>
        RevitCommandRouter.SetHostUnloadStats(reloadCount, survivingOldAlcs, lastUnloadCollected);

    public bool HotIsReady() => CurrentEngineState == EngineState.Running;
    public void HotStop()
    {
        RibbonIconEnhancer.Shutdown();
        ConnectionStatus.Shutdown();
        DocumentLifecycleService.Shutdown();
        pipeServer?.Dispose(); pipeServer = null;
        BridgePipeName = null;
        server?.Dispose(); server = null;
        ModalDialogPolicyService.Reset();
        handler?.Dispose(); handler = null;
        try { DocumentLifecycleEvents.ShutdownClose(); }
        catch (Exception error) { Log.Write("Lifecycle shutdown evidence failed: " + error); }
        DocumentLifecycleService.HasQueuedDocumentCommands = null;
        DocumentLifecycleService.HasPendingPlans = null;
        DocumentLifecycleService.TryAcquireLeaseUnderQueueGate = null;
        RevitCommandRouter.ResetSessionState();
        externalEvent?.Dispose(); externalEvent = null;
        CurrentEngineState = EngineState.Initializing;
    }
    public void HotShutdown()
    {
        var finalInstance = server;
        var finalPipe = pipeServer;
        try { HotStop(); }
        finally
        {
            finalPipe?.RemoveInstanceRegistration();
            finalInstance?.RemoveInstanceRegistration();
        }
    }
    public void HotDocumentChanged(object? sender, DocumentChangedEventArgs e) => DocumentChanged(sender, e);
    public void HotDocumentClosed(object? sender, DocumentClosedEventArgs e) => DocumentClosed(sender, e);
    public void HotDocumentSaving(object? sender, DocumentSavingEventArgs e) => DocumentLifecycleEvents.OnSaving(sender, e);
    public void HotDocumentSaved(object? sender, DocumentSavedEventArgs e) => DocumentLifecycleEvents.OnSaved(sender, e);
    public void HotDocumentOpened(object? sender, DocumentOpenedEventArgs e) => DocumentLifecycleEvents.OnOpened(sender, e);
    public void HotDocumentClosing(object? sender, DocumentClosingEventArgs e) => DocumentLifecycleEvents.OnClosing(sender, e);
    public void HotDialogBoxShowing(object? sender, DialogBoxShowingEventArgs e) => ModalDialogPolicyService.HandleDialog(sender, e);
    public void HotApplicationClosing(object? sender, ApplicationClosingEventArgs e) => DocumentLifecycleEvents.OnApplicationClosing(sender, e);
    private bool legacyHotRibbonChecked;

    public void HotIdling(object? sender, IdlingEventArgs e)
    {
        // A previous hot host may still own the old button in this running session.
        // Do not re-register it; hide that exact legacy item without restarting Revit.
        if (!legacyHotRibbonChecked && sender is UIApplication ui)
        {
            legacyHotRibbonChecked = true;
            try
            {
                foreach (var panel in ui.GetRibbonPanels().Where(panel => panel.Name == "Revit-Auto"))
                foreach (var item in panel.GetItems().Where(item => item.Name == "RevitAutoHotReload"))
                {
                    item.Visible = false;
                    Log.Write("[StatusPanel] Hidden legacy hot-reload Ribbon button.");
                }
            }
            catch (Exception ex) { Log.Write("[StatusPanel] Could not hide legacy Ribbon button: " + ex.Message); }
        }
        Idling(sender, e);
    }
    public Result HotExecuteStatus(ExternalCommandData commandData, ref string message, ElementSet elements) =>
        new ConnectionStatus().Execute(commandData, ref message, elements);
    public static object? HotLoadRibbonIcon(string name) => PluginIconLoader.LoadEmbeddedIcon(name);
    public static void HotEnhanceRibbonIcon(string buttonName) => RibbonIconEnhancer.Apply(buttonName);

    public Result OnShutdown(UIControlledApplication application)
    {
        RibbonIconEnhancer.Shutdown();
        ConnectionStatus.Shutdown();
        // Prevent new work and close connections first. Keep lifecycle event
        // listeners installed until their final durable record has been flushed.
        DocumentLifecycleService.Shutdown();
        pipeServer?.Dispose();
        pipeServer?.RemoveInstanceRegistration();
        BridgePipeName = null;
        server?.Dispose();
        server?.RemoveInstanceRegistration();
        ModalDialogPolicyService.Reset();
        handler?.Dispose();
        try { DocumentLifecycleEvents.ShutdownClose(); }
        catch (Exception error) { Log.Write("Lifecycle shutdown evidence failed: " + error); }
        application.ControlledApplication.ApplicationInitialized -= Initialize;
        application.ControlledApplication.DocumentChanged -= DocumentChanged;
        application.ControlledApplication.DocumentClosed -= DocumentClosed;
        application.ControlledApplication.DocumentSaving -= DocumentLifecycleEvents.OnSaving;
        application.ControlledApplication.DocumentSaved -= DocumentLifecycleEvents.OnSaved;
        application.ControlledApplication.DocumentOpened -= DocumentLifecycleEvents.OnOpened;
        application.ControlledApplication.DocumentClosing -= DocumentLifecycleEvents.OnClosing;
        application.DialogBoxShowing -= ModalDialogPolicyService.HandleDialog;
        DialogHandlerConnected = false;
        application.ApplicationClosing -= DocumentLifecycleEvents.OnApplicationClosing;
        application.Idling -= Idling;
        DocumentLifecycleService.HasQueuedDocumentCommands = null;
        DocumentLifecycleService.HasPendingPlans = null;
        DocumentLifecycleService.TryAcquireLeaseUnderQueueGate = null;
        RevitCommandRouter.ResetSessionState();
        externalEvent?.Dispose();
        return Result.Succeeded;
    }
}
