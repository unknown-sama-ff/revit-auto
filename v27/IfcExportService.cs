using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled IFC delivery exporter. Runs Document.Export inside an explicitly rolled-back
// transaction so the active Revit document remains unmodified and never auto-saves.
internal static class IfcExportService
{
    public static object Export(Document doc, JsonElement request, CancellationToken cancellation)
    {
        var input = IfcExportRules.Parse(request);
        if (doc.IsModifiable)
            throw new BridgeException("document_busy", "Revit has another open transaction; cannot run IFC export.");

        if (input.FilterViewId is long viewId)
        {
            if (doc.GetElement(new ElementId(viewId)) is not View view || !view.IsValidObject || view.IsTemplate)
                throw IfcExportRules.Invalid($"filterViewId {viewId} is not an exportable non-template View.");
        }

        var parent = IfcExportRules.RequireExportDirectory(RuntimeFiles.Root, input.OutputDirectory);
        cancellation.ThrowIfCancellationRequested();
        // Keep Revit's own output and any side files together in a fresh directory.
        var directory = Path.Combine(parent, "ifc-" + Guid.NewGuid().ToString("N"));
        if (Directory.Exists(directory)) throw IfcExportRules.Invalid("New IFC run directory already exists.");
        Directory.CreateDirectory(directory);
        IfcExportRules.RequireExportDirectory(RuntimeFiles.Root, directory);
        var fullPath = Path.Combine(directory, input.FileName);
        if (Directory.EnumerateFileSystemEntries(directory).Any()) throw IfcExportRules.Invalid("New IFC run directory is not empty.");
        var version = input.IfcVersion switch
        {
            "IFC2x3CV2" => IFCVersion.IFC2x3CV2,
            "IFC4" => IFCVersion.IFC4,
            "IFC4RV" => IFCVersion.IFC4RV,
            "IFC4DTV" => IFCVersion.IFC4DTV,
            _ => throw IfcExportRules.Invalid($"Unsupported IFC version '{input.IfcVersion}'.")
        };

        var options = new IFCExportOptions
        {
            FileVersion = version,
            ExportBaseQuantities = input.ExportBaseQuantities,
            SpaceBoundaryLevel = input.SpaceBoundaryLevel
        };
        if (input.FilterViewId is long filterId)
            options.FilterViewId = new ElementId(filterId);

        cancellation.ThrowIfCancellationRequested();
        var modifiedBefore = doc.IsModified;
        bool exported;
        using (var tx = new Transaction(doc, "AI Controlled IFC Export (Rollback-Safe)"))
        {
            if (tx.Start() != TransactionStatus.Started)
                throw new BridgeException("ifc_export_failed", "Could not start Revit transaction for IFC export.");
            try
            {
                exported = doc.Export(directory, input.FileName, options);
            }
            finally
            {
                var status = tx.GetStatus();
                if (status == TransactionStatus.Started) status = tx.RollBack();
                if (status != TransactionStatus.RolledBack)
                    throw new BridgeException("ifc_rollback_unverified", "IFC export transaction rollback could not be verified.");
            }
        }

        if (!exported || !File.Exists(fullPath))
            throw new BridgeException("ifc_export_failed", $"Revit IFC export did not produce '{fullPath}'.");

        IfcExportRules.RequireExportDirectory(RuntimeFiles.Root, directory);
        var info = new FileInfo(fullPath);
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
            throw IfcExportRules.Invalid("IFC output cannot be a filesystem link.");
        if (info.Length <= 0 || doc.IsModified != modifiedBefore || RevitCommandRouter.Revision(doc) != input.ExpectedRevision)
            throw new BridgeException("ifc_export_unverified", "IFC file or unchanged model state could not be verified.");
        string sha256;
        using (var stream = File.OpenRead(fullPath))
            sha256 = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();

        return NativeReadSnapshot.Freeze(new
        {
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            exported = true,
            outputPath = fullPath,
            exists = true,
            bytes = info.Length,
            sha256,
            ifcVersion = input.IfcVersion,
            exportBaseQuantities = input.ExportBaseQuantities,
            spaceBoundaryLevel = input.SpaceBoundaryLevel,
            filterViewId = input.FilterViewId,
            documentModifiedBefore = modifiedBefore,
            documentModifiedAfter = doc.IsModified,
            saved = false
        });
    }
}
