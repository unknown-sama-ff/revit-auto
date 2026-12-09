using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled non-mutating native PDF, DWG, and NWC exporters.
// All exports are confined to an approved output directory and never modify or save the active .rvt document.
internal static class NativeDeliveryExportService
{
    public static object ExportPdf(Document doc, JsonElement request, CancellationToken cancellation)
    {
        var input = NativeDeliveryExportRules.ParsePdf(request);
        EnsureIdle(doc, "PDF");
        var viewElementIds = ResolveExportableViews(doc, input.ViewIds, NativeDeliveryExportRules.InvalidPdf);
        var directory = CreateConfinedRunDirectory(input.OutputDirectory, "pdf-", NativeDeliveryExportRules.InvalidPdf);
        cancellation.ThrowIfCancellationRequested();

        var fileStem = Path.GetFileNameWithoutExtension(input.FileName);
        var options = new PDFExportOptions
        {
            FileName = fileStem,
            Combine = input.Combine,
            ColorDepth = input.ColorDepth switch
            {
                "GrayScale" => ColorDepthType.GrayScale,
                "BlackLine" => ColorDepthType.BlackLine,
                _ => ColorDepthType.Color
            },
            RasterQuality = input.RasterQuality switch
            {
                "Low" => RasterQualityType.Low,
                "Medium" => RasterQualityType.Medium,
                "Presentation" => RasterQualityType.Presentation,
                _ => RasterQualityType.High
            },
            PaperFormat = input.PaperFormat switch
            {
                "ISO_A0" => ExportPaperFormat.ISO_A0,
                "ISO_A1" => ExportPaperFormat.ISO_A1,
                "ISO_A2" => ExportPaperFormat.ISO_A2,
                "ISO_A3" => ExportPaperFormat.ISO_A3,
                "ISO_A4" => ExportPaperFormat.ISO_A4,
                _ => ExportPaperFormat.Default
            },
            PaperOrientation = input.PaperOrientation switch
            {
                "Landscape" => PageOrientationType.Landscape,
                "Portrait" => PageOrientationType.Portrait,
                _ => PageOrientationType.Auto
            },
            PaperPlacement = PaperPlacementType.Center,
            ZoomType = ZoomType.FitToPage,
            HideCropBoundaries = input.HideCropBoundaries,
            HideScopeBoxes = input.HideScopeBoxes,
            HideReferencePlane = input.HideReferencePlane
        };

        var modifiedBefore = doc.IsModified;
        var exported = doc.Export(directory, viewElementIds, options);
        NativeDeliveryExportRules.RequireExportDirectory(RuntimeFiles.Root, directory, NativeDeliveryExportRules.InvalidPdf);
        var artifacts = CollectArtifacts(directory, ".pdf", NativeDeliveryExportRules.InvalidPdf);
        if (!exported || artifacts.Count == 0)
            throw new BridgeException("pdf_export_failed", $"Revit PDF export did not produce any .pdf files in '{directory}'.");

        return NativeReadSnapshot.Freeze(new
        {
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            exported = true,
            outputDirectory = directory,
            fileCount = artifacts.Count,
            files = artifacts,
            viewIds = input.ViewIds,
            combine = input.Combine,
            colorDepth = input.ColorDepth,
            rasterQuality = input.RasterQuality,
            paperFormat = input.PaperFormat,
            documentModifiedBefore = modifiedBefore,
            documentModifiedAfter = doc.IsModified,
            saved = false
        });
    }

    public static object ExportDwg(Document doc, JsonElement request, CancellationToken cancellation)
    {
        var input = NativeDeliveryExportRules.ParseDwg(request);
        EnsureIdle(doc, "DWG");
        var viewElementIds = ResolveExportableViews(doc, input.ViewIds, NativeDeliveryExportRules.InvalidDwg);
        var directory = CreateConfinedRunDirectory(input.OutputDirectory, "dwg-", NativeDeliveryExportRules.InvalidDwg);
        cancellation.ThrowIfCancellationRequested();

        var options = new DWGExportOptions
        {
            FileVersion = input.AcadVersion switch
            {
                "R2013" => ACADVersion.R2013,
                "R2018" => ACADVersion.R2018,
                _ => ACADVersion.Default
            },
            MergedViews = input.MergedViews,
            ExportOfSolids = input.ExportOfSolids == "ACIS" ? SolidGeometry.ACIS : SolidGeometry.Polymesh,
            TargetUnit = input.TargetUnit switch
            {
                "Millimeter" => ExportUnit.Millimeter,
                "Meter" => ExportUnit.Meter,
                _ => ExportUnit.Default
            }
        };

        var modifiedBefore = doc.IsModified;
        var exported = doc.Export(directory, input.FileNamePrefix, viewElementIds, options);
        NativeDeliveryExportRules.RequireExportDirectory(RuntimeFiles.Root, directory, NativeDeliveryExportRules.InvalidDwg);
        var artifacts = CollectArtifacts(directory, ".dwg", NativeDeliveryExportRules.InvalidDwg);
        if (doc.IsModified != modifiedBefore || RevitCommandRouter.Revision(doc) != input.ExpectedRevision)
            throw new BridgeException("dwg_export_unverified", "Unchanged model state could not be verified.");
        if (!exported || artifacts.Count == 0)
            throw new BridgeException("dwg_export_failed", $"Revit DWG export did not produce any .dwg files in '{directory}'.");

        return NativeReadSnapshot.Freeze(new
        {
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            exported = true,
            outputDirectory = directory,
            fileCount = artifacts.Count,
            files = artifacts,
            viewIds = input.ViewIds,
            acadVersion = input.AcadVersion,
            mergedViews = input.MergedViews,
            targetUnit = input.TargetUnit,
            documentModifiedBefore = modifiedBefore,
            documentModifiedAfter = doc.IsModified,
            saved = false
        });
    }

    public static object ExportNwc(Document doc, JsonElement request, CancellationToken cancellation)
    {
        var input = NativeDeliveryExportRules.ParseNwc(request);
        EnsureIdle(doc, "NWC");

        if (input.ViewId is long viewId)
        {
            if (doc.GetElement(new ElementId(viewId)) is not View view || !view.IsValidObject || view.IsTemplate)
                throw NativeDeliveryExportRules.InvalidNwc($"viewId {viewId} is not an exportable non-template View.");
        }

        if (!OptionalFunctionalityUtils.IsNavisworksExporterAvailable())
        {
            return NativeReadSnapshot.Freeze(new
            {
                documentIdentity = RevitCommandRouter.Identity(doc),
                documentRevision = RevitCommandRouter.Revision(doc),
                exported = false,
                exporterAvailable = false,
                reason = "navisworks_exporter_not_installed",
                documentModifiedBefore = doc.IsModified,
                documentModifiedAfter = doc.IsModified,
                saved = false
            });
        }

        var directory = CreateConfinedRunDirectory(input.OutputDirectory, "nwc-", NativeDeliveryExportRules.InvalidNwc);
        cancellation.ThrowIfCancellationRequested();

        var options = new NavisworksExportOptions
        {
            ExportScope = input.ViewId is long ? NavisworksExportScope.View : NavisworksExportScope.Model,
            Coordinates = input.Coordinates == "Shared" ? NavisworksCoordinates.Shared : NavisworksCoordinates.Internal,
            ConvertElementProperties = input.ConvertElementProperties,
            ExportLinks = input.ExportLinks,
            ExportRoomGeometry = input.ExportRoomGeometry
        };
        if (input.ViewId is long targetViewId)
            options.ViewId = new ElementId(targetViewId);

        var modifiedBefore = doc.IsModified;
        doc.Export(directory, input.FileName, options);
        NativeDeliveryExportRules.RequireExportDirectory(RuntimeFiles.Root, directory, NativeDeliveryExportRules.InvalidNwc);
        var artifacts = CollectArtifacts(directory, ".nwc", NativeDeliveryExportRules.InvalidNwc);
        if (artifacts.Count == 0)
            throw new BridgeException("nwc_export_failed", $"Revit NWC export did not produce '{input.FileName}' in '{directory}'.");

        return NativeReadSnapshot.Freeze(new
        {
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            exported = true,
            exporterAvailable = true,
            outputDirectory = directory,
            fileCount = artifacts.Count,
            files = artifacts,
            viewId = input.ViewId,
            coordinates = input.Coordinates,
            documentModifiedBefore = modifiedBefore,
            documentModifiedAfter = doc.IsModified,
            saved = false
        });
    }

    private static void EnsureIdle(Document doc, string format)
    {
        if (doc.IsModifiable)
            throw new BridgeException("document_busy", $"Revit has another open transaction; cannot run {format} export.");
    }

    private static IList<ElementId> ResolveExportableViews(Document doc, IReadOnlyList<long> viewIds, Func<string, BridgeException> invalid)
    {
        var list = new List<ElementId>(viewIds.Count);
        foreach (var id in viewIds)
        {
            var elementId = new ElementId(id);
            if (doc.GetElement(elementId) is not View view || !view.IsValidObject || view.IsTemplate)
                throw invalid($"viewId {id} is not an exportable non-template View or Sheet.");
            list.Add(elementId);
        }
        return list;
    }

    private static string CreateConfinedRunDirectory(string outputDirectory, string prefix, Func<string, BridgeException> invalid)
    {
        var parent = NativeDeliveryExportRules.RequireExportDirectory(RuntimeFiles.Root, outputDirectory, invalid);
        var directory = Path.Combine(parent, prefix + Guid.NewGuid().ToString("N"));
        if (Directory.Exists(directory))
            throw invalid($"New {prefix} run directory already exists.");
        Directory.CreateDirectory(directory);
        NativeDeliveryExportRules.RequireExportDirectory(RuntimeFiles.Root, directory, invalid);
        if (Directory.EnumerateFileSystemEntries(directory).Any())
            throw invalid($"New {prefix} run directory is not empty.");
        return directory;
    }

    private static List<object> CollectArtifacts(string directory, string extension, Func<string, BridgeException> invalid)
    {
        var files = Directory.EnumerateFiles(directory, "*" + extension, SearchOption.TopDirectoryOnly)
            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToList();
        var result = new List<object>(files.Count);
        foreach (var path in files)
        {
            var info = new FileInfo(path);
            if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                throw invalid("Export output cannot be a filesystem link.");
            if (info.Length <= 0) throw invalid("Export output is empty.");
            using var stream = File.OpenRead(path);
            var sha256 = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
            result.Add(new
            {
                outputPath = path,
                exists = true,
                fileName = info.Name,
                bytes = info.Length,
                sha256
            });
        }
        return result;
    }
}
