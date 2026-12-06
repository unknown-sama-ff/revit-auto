using Autodesk.Revit.Attributes;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

[Transaction(TransactionMode.ReadOnly)]
public sealed class ConnectionStatus : IExternalCommand
{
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
            var window = new ObsidianPrismStatusWindow(snapshot, uiApp.MainWindowHandle);
            window.ShowDialog();
        }
        catch (Exception ex)
        {
            Log.Write("ObsidianPrismStatusWindow failed, falling back to TaskDialog: " + ex);
            TaskDialog.Show("Revit-Auto", StatusViewModel.FormatClipboardSummary(snapshot));
        }

        return Result.Succeeded;
    }
}
