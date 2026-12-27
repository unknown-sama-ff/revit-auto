using System.Text.Json;
using Autodesk.Revit.DB;
using Rules = RevitAutoV27.ViewRegionInspectRules;

namespace RevitAutoV27;

// No UI navigation, model save, transaction commit, or retry. Only a detached PNG survives.
internal static class ViewRegionInspectService
{
    private static BridgeException Unsupported(string detail) => new("view_not_exportable", detail);

    private static View ReadView(Document doc, long id)
    {
        if (doc.GetElement(new ElementId(id)) is not View view)
            throw new BridgeException("view_not_found", "The requested view is missing.");
        if (view.IsTemplate || !view.CanBePrinted || view is View3D { IsPerspective: true } ||
            view.ViewType is not (ViewType.FloorPlan or ViewType.CeilingPlan or ViewType.EngineeringPlan or
                ViewType.AreaPlan or ViewType.Section or ViewType.Elevation or ViewType.Detail or ViewType.ThreeD))
            throw Unsupported("Select a printable orthographic model view with a rectangular crop.");
        if (view is not View3D)
        {
            using var manager = view.GetCropRegionShapeManager();
            if (manager is null || manager.ShapeSet || manager.NumberOfSplitRegions != 1)
                throw Unsupported("Split or nonrectangular crops cannot be inspected as a normalized rectangle.");
        }
        return view;
    }

    private static Rules.State Capture(Document doc, View view)
    {
        using var box = view.CropBox ?? throw Unsupported("View has no crop bounds.");
        using var frame = box.Transform;
        static Rules.Point Point(XYZ p)
        {
            if (!double.IsFinite(p.X) || !double.IsFinite(p.Y) || !double.IsFinite(p.Z))
                throw Unsupported("Non-finite view frame.");
            return new(p.X, p.Y, p.Z);
        }
        using var manager = view is View3D ? null : view.GetCropRegionShapeManager();
        Rules.Insets? insets = null;
        int? annotationCrop = null;
        if (manager?.CanHaveAnnotationCrop == true)
        {
            annotationCrop = view.get_Parameter(BuiltInParameter.VIEWER_ANNOTATION_CROP_ACTIVE)?.AsInteger();
            if (annotationCrop is not (0 or 1)) throw Unsupported("Cannot verify annotation crop state.");
            insets = new(manager.LeftAnnotationCropOffset, manager.RightAnnotationCropOffset,
                manager.BottomAnnotationCropOffset, manager.TopAnnotationCropOffset);
        }
        return new(RevitCommandRouter.Identity(doc), RevitCommandRouter.Revision(doc), doc.PathName,
            doc.IsModified, view.UniqueId, view.CropBoxActive, view.CropBoxVisible,
            annotationCrop,
            Point(box.Min), Point(box.Max), Point(frame.Origin), Point(frame.BasisX), Point(frame.BasisY), Point(frame.BasisZ), insets, view.Scale);
    }

    private const string TransactionName = "Revit-Auto Region Snapshot";

    private static Rules.State TemporaryExport(Document doc, View view, Rules.Request request,
        Rules.State before, Rules.Crop crop, string folder, ref bool restored)
    {
        using var tx = new Transaction(doc, TransactionName);
        if (tx.Start() != TransactionStatus.Started) throw Unsupported("Temporary crop transaction could not start.");
        try
        {
            tx.SetFailureHandlingOptions(tx.GetFailureHandlingOptions().SetClearAfterRollback(true));
            if (request.TemporaryScale is int scale && scale != before.Scale) view.Scale = scale;
            if (!view.CropBoxActive) view.CropBoxActive = true;
            if (view.CropBoxVisible) view.CropBoxVisible = false;
            doc.Regenerate();
            var active = Capture(doc, view);
            var local = Rules.ToActiveFrame(before, active, crop);
            using var target = new BoundingBoxXYZ
            {
                Min = new XYZ(local.MinX, local.MinY, active.Min.Z),
                Max = new XYZ(local.MaxX, local.MaxY, active.Max.Z)
            };
            view.CropBox = target;
            // An uncropped plan can expose its annotation controls only after
            // CropBoxActive is enabled. Preserve the original snapshot for rollback.
            if (Rules.NeedsAnnotationCrop(before, active))
            {
                doc.Regenerate();
                using var manager = view.GetCropRegionShapeManager();
                var annotation = view.get_Parameter(BuiltInParameter.VIEWER_ANNOTATION_CROP_ACTIVE);
                if (annotation?.AsInteger() != 1 &&
                    (annotation is null || annotation.IsReadOnly || !annotation.Set(1)))
                    throw Unsupported("Cannot restrict annotation extents for this view.");
                manager.LeftAnnotationCropOffset = Rules.AnnotationPadding;
                manager.RightAnnotationCropOffset = Rules.AnnotationPadding;
                manager.TopAnnotationCropOffset = Rules.AnnotationPadding;
                manager.BottomAnnotationCropOffset = Rules.AnnotationPadding;
            }
            doc.Regenerate();
            // A template, scope box or unsupported crop must never yield a mislabeled full-frame PNG.
            var actual = Capture(doc, view);
            if (actual.Scale != (request.TemporaryScale ?? before.Scale))
                throw Unsupported("The requested scale was overridden by Revit or a view template.");
            if (!Rules.MatchesCrop(before, active, actual, crop))
                throw Unsupported($"Native crop readback differs from the requested region. Target {crop}, " +
                    $"active {local}, returned {actual.Min} .. {actual.Max}, origin {before.Origin} -> {actual.Origin}, " +
                    $"active={actual.Active}, visible={actual.Visible}, annotation={before.AnnotationCrop}->{active.AnnotationCrop}->{actual.AnnotationCrop}, insets={actual.AnnotationInsets}.");

            Directory.CreateDirectory(folder);
            using var options = new ImageExportOptions
            {
                ExportRange = ExportRange.SetOfViews, FilePath = Path.Combine(folder, "region"),
                HLRandWFViewsFileType = ImageFileType.PNG, ShadowViewsFileType = ImageFileType.PNG,
                PixelSize = request.PixelSize, ZoomType = ZoomFitType.FitToPage,
                FitDirection = crop.MaxX - crop.MinX >= crop.MaxY - crop.MinY
                    ? FitDirectionType.Horizontal : FitDirectionType.Vertical,
                ImageResolution = request.ResolutionDpi switch
                {
                    72 => ImageResolution.DPI_72, 150 => ImageResolution.DPI_150,
                    300 => ImageResolution.DPI_300, _ => ImageResolution.DPI_600
                }
            };
            options.SetViewsAndSheets([view.Id]);
            doc.ExportImage(options);
            return actual;
        }
        finally
        {
            // Also verify on failed regeneration or export. Never reuse a view wrapper after rollback.
            var status = tx.RollBack();
            if (status != TransactionStatus.RolledBack || tx.GetStatus() != TransactionStatus.RolledBack || doc.IsModifiable)
                throw new BridgeException("region_state_not_verified", "Temporary view transaction did not fully roll back.");
            var after = Capture(doc, ReadView(doc, request.ViewId));
            var emptyRollback = after.Revision > before.Revision &&
                DocumentChangeJournal.ProvesSingleEmptyRollback(
                    RevitCommandRouter.ChangeDetails(doc, before.Revision, 2), TransactionName);
            Rules.VerifyRollback(before, after, true, emptyRollback);
            restored = true;
        }
    }

    public static object Inspect(Document doc, JsonElement args)
    {
        var request = Rules.Parse(args);
        DocumentReadPinRules.Validate(args, RevitCommandRouter.Identity(doc), RevitCommandRouter.Revision(doc));
        if (doc.IsFamilyDocument || doc.IsReadOnly || doc.IsModifiable)
            throw Unsupported("Region inspection requires an idle project supporting temporary changes.");
        var folder = Path.Combine(RuntimeFiles.Root, "exports", Guid.NewGuid().ToString("N"));
        var restored = false;
        try
        {
            var view = ReadView(doc, request.ViewId);
            var name = view.Name;
            var before = Capture(doc, view);
            var crop = Rules.ResolveCrop(request, before);
            if (request.CropBoundsMm != null)
            {
                using var box = view.CropBox;
                using var frame = box.Transform;
                foreach (var x in new[] { crop.MinX, crop.MaxX })
                    foreach (var y in new[] { crop.MinY, crop.MaxY })
                        if (!XYZ.IsWithinLengthLimits(frame.OfPoint(new XYZ(x, y, 0))))
                            throw Unsupported("The requested crop exceeds Revit design limits.");
            }
            if (Math.Min(crop.MaxX - crop.MinX, crop.MaxY - crop.MinY) <= doc.Application.ShortCurveTolerance)
                throw Unsupported("Region is too small for a native crop.");
            var exported = TemporaryExport(doc, view, request, before, crop, folder, ref restored);

            var files = Directory.GetFiles(folder, "*.png");
            if (files.Length != 1) throw new BridgeException("export_failed", "Expected exactly one PNG.");
            using var image = File.OpenRead(files[0]);
            Span<byte> header = stackalloc byte[33];
            image.ReadExactly(header);
            var (width, height) = Rules.ReadPngSize(header);
            var mapped = new Rules.Crop(JsonDefaults.InternalToMm(crop.MinX), JsonDefaults.InternalToMm(crop.MinY),
                JsonDefaults.InternalToMm(crop.MaxX), JsonDefaults.InternalToMm(crop.MaxY));
            var revisionAfter = RevitCommandRouter.Revision(doc);
            return new
            {
                documentIdentity = before.Identity, documentRevision = before.Revision, documentRevisionAfter = revisionAfter,
                viewId = request.ViewId, viewName = name, region = request.Region,
                mappedCropBoundsMm = mapped, coordinateFrame = "crop-local-lower-left", viewScale = exported.Scale,
                annotationPaddingPaperMm = exported.AnnotationInsets == null ? 0 : JsonDefaults.InternalToMm(Rules.AnnotationPadding),
                file = files[0], widthPixels = width, heightPixels = height, fileBytes = image.Length,
                viewRestored = true, modelStateUnchanged = true, modelRevisionUnchanged = revisionAfter == before.Revision,
                emptyRollbackVerified = revisionAfter != before.Revision, savedModel = false, stateVerified = true
            };
        }
        catch (Exception error)
        {
            throw new BridgeException((error as BridgeException)?.Code ?? "region_inspection_failed", error.Message,
                new { stateVerified = restored, viewRestored = restored, viewId = request.ViewId, outputDirectory = folder,
                    documentRevisionAfter = RevitCommandRouter.Revision(doc), partialFilesMayExist = Directory.Exists(folder),
                    retryAutomatically = false, savedModel = false });
        }
    }
}
