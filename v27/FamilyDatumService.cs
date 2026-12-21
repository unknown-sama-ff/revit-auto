using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Isolated EditFamily inspect & element-datum adjustment service for custom RFA families
// (e.g., aligning primary steel portal-frame flange planes across families without editing
// original RFA files on disk). Always verifies document identity/revision and closes editor docs.
internal static class FamilyDatumService
{
    private const double FeetPerMm = 1.0 / 304.8;
    private static double Mm(double feet) => feet * 304.8;
    private static double Ft(double mm) => mm * FeetPerMm;

    private static object Box(BoundingBoxXYZ? b) => b is null
        ? new { status = "none" }
        : new
        {
            status = "known",
            min = new { xMm = Mm(b.Min.X), yMm = Mm(b.Min.Y), zMm = Mm(b.Min.Z) },
            max = new { xMm = Mm(b.Max.X), yMm = Mm(b.Max.Y), zMm = Mm(b.Max.Z) }
        };

    private static void CheckPins(Document project, JsonElement request, out string documentIdentity, out long revision)
    {
        documentIdentity = RevitCommandRouter.Identity(project);
        revision = RevitCommandRouter.Revision(project);
        var pinId = request.TryGetProperty("documentIdentity", out var idEl) && idEl.ValueKind == JsonValueKind.String
            ? idEl.GetString() : null;
        if (!string.IsNullOrEmpty(pinId) && pinId != documentIdentity)
            throw new BridgeException("stale_document", "Document identity mismatch.");
        if (request.TryGetProperty("expectedRevision", out var revEl) && revEl.TryGetInt64(out var expRev) && expRev != revision)
            throw new BridgeException("stale_revision", "Document revision mismatch.");
    }

    private sealed class CaptureWarningsPreprocessor : IFailuresPreprocessor
    {
        public List<string> Warnings { get; } = [];
        public FailureProcessingResult PreprocessFailures(FailuresAccessor failuresAccessor)
        {
            foreach (var msg in failuresAccessor.GetFailureMessages())
            {
                Warnings.Add($"{msg.GetSeverity()}: {msg.GetDescriptionText()}");
                if (msg.GetSeverity() == FailureSeverity.Error)
                    return FailureProcessingResult.ProceedWithRollBack;
            }
            return FailureProcessingResult.Continue;
        }
    }

    private static object[] DescribeSketchCurves(Extrusion ex, double minZMm, double shiftZMm)
    {
        var sketch = ex.Sketch ?? throw new BridgeException("invalid_sketch", $"Extrusion {ex.Id.Value} has no sketch.");
        var curves = new List<object>();
        foreach (var eid in sketch.GetAllElements())
        {
            if (ex.Document.GetElement(eid) is not ModelCurve mc) continue;
            var c = mc.GeometryCurve;
            if (c is null || !c.IsBound) continue;
            var p0 = c.GetEndPoint(0);
            var p1 = c.GetEndPoint(1);
            var z0 = Mm(p0.Z);
            var z1 = Mm(p1.Z);
            var m0 = z0 >= minZMm;
            var m1 = z1 >= minZMm;
            curves.Add(new
            {
                curveId = eid.Value,
                curveType = c.GetType().Name,
                p0 = new { xMm = Mm(p0.X), yMm = Mm(p0.Y), zMm = z0 },
                p1 = new { xMm = Mm(p1.X), yMm = Mm(p1.Y), zMm = z1 },
                moveP0 = m0,
                moveP1 = m1,
                newZ0Mm = m0 ? z0 + shiftZMm : z0,
                newZ1Mm = m1 ? z1 + shiftZMm : z1
            });
        }
        return [.. curves];
    }

    private sealed class PreserveInstanceParamsLoadOptions : IFamilyLoadOptions
    {
        public bool OnFamilyFound(bool familyInUse, out bool overwriteParameterValues)
        {
            overwriteParameterValues = false;
            return true;
        }

        public bool OnSharedFamilyFound(Family sharedFamily, bool familyInUse, out FamilySource source, out bool overwriteParameterValues)
        {
            source = FamilySource.Family;
            overwriteParameterValues = false;
            return true;
        }
    }

    private static object ReadDocSummary(Document famDoc, Family familyRef, string documentIdentity, long revision, bool projectUnchanged)
    {
        var forms = new FilteredElementCollector(famDoc)
            .OfClass(typeof(GenericForm))
            .Cast<GenericForm>()
            .OrderBy(e => e.Id.Value)
            .Select(e =>
            {
                var bb = e.get_BoundingBox(null);
                string? subcat = null;
                try { subcat = e.Subcategory?.Name; } catch { }
                string? extra = null;
                if (e is Extrusion ex)
                {
                    var sp = ex.Sketch?.SketchPlane?.GetPlane();
                    extra = $"Extrusion start={Mm(ex.StartOffset):F2} end={Mm(ex.EndOffset):F2} normal=({sp?.Normal.X:F2},{sp?.Normal.Y:F2},{sp?.Normal.Z:F2}) origin=({Mm(sp?.Origin.X ?? 0):F1},{Mm(sp?.Origin.Y ?? 0):F1},{Mm(sp?.Origin.Z ?? 0):F1})";
                }
                else if (e is Blend bl)
                {
                    extra = $"Blend bottom={Mm(bl.BottomOffset):F2} top={Mm(bl.TopOffset):F2}";
                }
                else if (e is Sweep sw)
                {
                    extra = $"Sweep profile={sw.ProfileSketch?.Id.Value.ToString() ?? sw.ProfileSymbol?.Profile?.Name ?? "none"}";
                }
                return new
                {
                    id = e.Id.Value,
                    className = e.GetType().Name,
                    isSolid = e.IsSolid,
                    subcategory = subcat,
                    detail = extra,
                    pinned = e.Pinned,
                    bounds = Box(bb)
                };
            })
            .Take(200)
            .ToArray();

        var nested = new FilteredElementCollector(famDoc)
            .OfClass(typeof(FamilyInstance))
            .Cast<FamilyInstance>()
            .OrderBy(e => e.Id.Value)
            .Select(e => new
            {
                id = e.Id.Value,
                family = e.Symbol?.FamilyName,
                type = e.Symbol?.Name,
                category = e.Category?.Name,
                bounds = Box(e.get_BoundingBox(null)),
                pinned = e.Pinned
            })
            .Take(100)
            .ToArray();

        var refPlanes = new FilteredElementCollector(famDoc)
            .OfClass(typeof(ReferencePlane))
            .Cast<ReferencePlane>()
            .Select(rp => new
            {
                id = rp.Id.Value,
                name = rp.Name,
                originMm = new { x = Mm(rp.BubbleEnd.X), y = Mm(rp.BubbleEnd.Y), z = Mm(rp.BubbleEnd.Z) },
                normal = new { x = rp.Normal.X, y = rp.Normal.Y, z = rp.Normal.Z },
                pinned = rp.Pinned
            })
            .Take(50)
            .ToArray();

        var parameters = famDoc.FamilyManager.Parameters
            .Cast<FamilyParameter>()
            .Select(p => new
            {
                name = p.Definition.Name,
                isInstance = p.IsInstance,
                isDeterminedByFormula = p.IsDeterminedByFormula,
                formula = p.Formula,
                storageType = p.StorageType.ToString()
            })
            .OrderBy(p => p.name)
            .ToArray();

        return new
        {
            documentIdentity,
            revision,
            familyId = familyRef.Id.Value,
            familyName = familyRef.Name,
            category = famDoc.OwnerFamily?.FamilyCategory?.Name,
            placementType = famDoc.OwnerFamily?.FamilyPlacementType.ToString(),
            formCount = forms.Length,
            nestedCount = nested.Length,
            forms,
            nested,
            refPlanes,
            parameters,
            projectUnchanged
        };
    }

    public static object InspectGeometry(Document project, JsonElement request)
    {
        CheckPins(project, request, out var documentIdentity, out var revision);
        var initialModified = project.IsModified;
        var symbolId = request.GetProperty("symbolId").GetInt64();
        var symbol = project.GetElement(new ElementId(symbolId)) as FamilySymbol
            ?? throw new BridgeException("invalid_symbol", $"FamilySymbol {symbolId} was not found.");
        var familyRef = symbol.Family
            ?? throw new BridgeException("invalid_family", $"Family for symbol {symbolId} was not found.");
        long? nestedId = request.TryGetProperty("nestedFamilyInstanceId", out var nEl) && nEl.TryGetInt64(out var nid) ? nid : null;

        var familyId = familyRef.Id.Value;
        var familyName = familyRef.Name;
        var open = project.Application.Documents.Cast<Document>().ToArray();
        var famDoc = project.EditFamily(familyRef);
        if (!famDoc.IsFamilyDocument || famDoc.Equals(project) || open.Any(d => d.Equals(famDoc)))
            throw new BridgeException("edit_family_ownership_unknown", "EditFamily did not return an isolated background family editor.");

        try
        {
            if (nestedId is long targetNested)
            {
                var inst = famDoc.GetElement(new ElementId(targetNested)) as FamilyInstance
                    ?? throw new BridgeException("invalid_nested", $"Nested FamilyInstance {targetNested} not found.");
                var nestedFam = inst.Symbol?.Family
                    ?? throw new BridgeException("invalid_nested", $"Nested family for {targetNested} not found.");
                var open2 = project.Application.Documents.Cast<Document>().ToArray();
                var innerDoc = famDoc.EditFamily(nestedFam);
                if (!innerDoc.IsFamilyDocument || open2.Any(d => d.Equals(innerDoc)))
                    throw new BridgeException("edit_family_ownership_unknown", "Inner EditFamily did not return an isolated editor.");
                try
                {
                    return ReadDocSummary(innerDoc, nestedFam, documentIdentity, revision,
                        project.IsModified == initialModified && RevitCommandRouter.Revision(project) == revision);
                }
                finally
                {
                    if (!innerDoc.Close(false))
                        throw new BridgeException("family_close_failed", "Failed to close inner nested family editor.");
                }
            }
            return ReadDocSummary(famDoc, familyRef, documentIdentity, revision,
                project.IsModified == initialModified && RevitCommandRouter.Revision(project) == revision);
        }
        finally
        {
            if (!famDoc.Close(false))
                throw new BridgeException("family_close_failed", "Failed to close isolated family editor document.");
        }
    }

    public static object MoveElements(Document project, JsonElement request)
    {
        CheckPins(project, request, out var documentIdentity, out var revision);
        var symbolId = request.GetProperty("symbolId").GetInt64();
        var symbol = project.GetElement(new ElementId(symbolId)) as FamilySymbol
            ?? throw new BridgeException("invalid_symbol", $"FamilySymbol {symbolId} was not found.");
        var familyRef = symbol.Family
            ?? throw new BridgeException("invalid_family", $"Family for symbol {symbolId} was not found.");

        long? nestedId = request.TryGetProperty("nestedFamilyInstanceId", out var nEl) && nEl.TryGetInt64(out var nid) ? nid : null;
        var reload = !request.TryGetProperty("reloadIntoProject", out var rEl) || rEl.ValueKind != JsonValueKind.False;
        var saveCopyPath = request.TryGetProperty("saveCopyPath", out var sEl) && sEl.ValueKind == JsonValueKind.String
            ? sEl.GetString() : null;
        if (!string.IsNullOrEmpty(saveCopyPath) && File.Exists(saveCopyPath))
            throw new BridgeException("destination_exists", $"Refusing to overwrite existing RFA file: {saveCopyPath}");

        var moves = request.GetProperty("moves").EnumerateArray().Select(m =>
        {
            var eid = m.GetProperty("elementId").GetInt64();
            var dx = m.TryGetProperty("dxMm", out var x) ? x.GetDouble() : 0.0;
            var dy = m.TryGetProperty("dyMm", out var y) ? y.GetDouble() : 0.0;
            var dz = m.TryGetProperty("dzMm", out var z) ? z.GetDouble() : 0.0;
            var extEnd = m.TryGetProperty("extendEndOffsetMm", out var ee) ? ee.GetDouble() : 0.0;
            var extSketchTop = m.TryGetProperty("extendSketchTopZMm", out var es) ? es.GetDouble() : 0.0;
            double? sketchTopMinZ = m.TryGetProperty("sketchTopMinZMm", out var sm) && sm.ValueKind == JsonValueKind.Number ? sm.GetDouble() : null;
            if (!double.IsFinite(dx) || !double.IsFinite(dy) || !double.IsFinite(dz) || !double.IsFinite(extEnd) || !double.IsFinite(extSketchTop))
                throw new BridgeException("invalid_move", $"Non-finite offset for element {eid}.");
            if (Math.Max(Math.Abs(dx), Math.Max(Math.Abs(dy), Math.Max(Math.Abs(dz), Math.Max(Math.Abs(extEnd), Math.Abs(extSketchTop))))) > 100.0)
                throw new BridgeException("move_out_of_bounds", $"Offset exceeds 100 mm safety cap for element {eid}.");
            if (Math.Abs(extSketchTop) > 0 && (sketchTopMinZ is null || !double.IsFinite(sketchTopMinZ.Value)))
                throw new BridgeException("invalid_sketch_threshold", $"Element {eid} requires finite sketchTopMinZMm when extendSketchTopZMm is set.");
            return (ElementId: eid, Dx: dx, Dy: dy, Dz: dz, ExtEnd: extEnd, ExtSketchTop: extSketchTop, SketchTopMinZ: sketchTopMinZ);
        }).ToArray();

        if (moves.Length == 0 || moves.Select(m => m.ElementId).Distinct().Count() != moves.Length)
            throw new BridgeException("invalid_moves", "Moves must be nonempty with distinct element IDs.");

        var isPreview = !request.TryGetProperty("preview", out var pEl) || pEl.ValueKind != JsonValueKind.False;
        var token = Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new
        {
            documentIdentity, revision, symbolId, familyId = familyRef.Id.Value, nestedId,
            moves = moves.Select(m => new { m.ElementId, m.Dx, m.Dy, m.Dz, m.ExtEnd, m.ExtSketchTop, m.SketchTopMinZ }).ToArray(),
            reload, saveCopyPath
        })));
        if (!isPreview)
        {
            var provided = request.TryGetProperty("approvalToken", out var tEl) && tEl.ValueKind == JsonValueKind.String ? tEl.GetString() : null;
            if (provided != token)
                throw new BridgeException("invalid_approval_token", "Approval token does not match preview.");
        }

        var familyId = familyRef.Id.Value;
        var familyName = familyRef.Name;
        var open = project.Application.Documents.Cast<Document>().ToArray();
        var famDoc = project.EditFamily(familyRef);
        if (!famDoc.IsFamilyDocument || famDoc.Equals(project) || open.Any(d => d.Equals(famDoc)))
            throw new BridgeException("edit_family_ownership_unknown", "EditFamily did not return an isolated editor.");

        Document? innerDoc = null;
        try
        {
            var targetDoc = famDoc;
            if (nestedId is long targetNested)
            {
                var inst = famDoc.GetElement(new ElementId(targetNested)) as FamilyInstance
                    ?? throw new BridgeException("invalid_nested", $"Nested FamilyInstance {targetNested} not found.");
                var nestedFam = inst.Symbol?.Family
                    ?? throw new BridgeException("invalid_nested", $"Nested family for {targetNested} not found.");
                var open2 = project.Application.Documents.Cast<Document>().ToArray();
                innerDoc = famDoc.EditFamily(nestedFam);
                if (!innerDoc.IsFamilyDocument || open2.Any(d => d.Equals(innerDoc)))
                    throw new BridgeException("edit_family_ownership_unknown", "Inner EditFamily did not return an isolated editor.");
                targetDoc = innerDoc;
            }

            var before = moves.Select(m =>
            {
                var el = targetDoc.GetElement(new ElementId(m.ElementId))
                    ?? throw new BridgeException("invalid_element", $"Element {m.ElementId} not found in family {targetDoc.Title}.");
                object[]? sketchCurves = null;
                if (Math.Abs(m.ExtSketchTop) > 0 && el is Extrusion ex && m.SketchTopMinZ is double minZ)
                    sketchCurves = DescribeSketchCurves(ex, minZ, m.ExtSketchTop);
                return new { m.ElementId, className = el.GetType().Name, pinned = el.Pinned, m.Dx, m.Dy, m.Dz, m.ExtEnd, m.ExtSketchTop, m.SketchTopMinZ, bounds = Box(el.get_BoundingBox(null)), sketchCurves };
            }).ToArray();

            if (isPreview)
            {
                return new
                {
                    preview = true,
                    approvalToken = token,
                    familyId = familyRef.Id.Value,
                    familyName = familyRef.Name,
                    targetFamilyTitle = targetDoc.Title,
                    nestedId,
                    reloadIntoProject = reload,
                    saveCopyPath,
                    moveCount = before.Length,
                    before
                };
            }

            var sketchWarnings = new List<string>();
            var plainMoves = moves.Where(m => Math.Abs(m.Dx) > 0 || Math.Abs(m.Dy) > 0 || Math.Abs(m.Dz) > 0 || Math.Abs(m.ExtEnd) > 0).ToArray();
            if (plainMoves.Length > 0)
            {
                using var tx = new Transaction(targetDoc, "Align family datum geometry");
                tx.Start();
                foreach (var m in plainMoves)
                {
                    var el = targetDoc.GetElement(new ElementId(m.ElementId))!;
                    if (el.Pinned)
                        throw new BridgeException("element_pinned", $"Element {m.ElementId} is pinned; refusing automatic unpin.");
                    if (Math.Abs(m.Dx) > 0 || Math.Abs(m.Dy) > 0 || Math.Abs(m.Dz) > 0)
                        ElementTransformUtils.MoveElement(targetDoc, el.Id, new XYZ(Ft(m.Dx), Ft(m.Dy), Ft(m.Dz)));
                    if (Math.Abs(m.ExtEnd) > 0)
                    {
                        if (el is not Extrusion ex)
                            throw new BridgeException("invalid_extend", $"Element {m.ElementId} is not an Extrusion.");
                        ex.EndOffset += Ft(m.ExtEnd);
                    }
                }
                targetDoc.Regenerate();
                tx.Commit();
            }

            var sketchMoves = moves.Where(x => Math.Abs(x.ExtSketchTop) > 0).ToArray();
            if (sketchMoves.Length > 0)
            {
                using var tx = new Transaction(targetDoc, "Shift extrusion top sketch vertices");
                tx.Start();
                var failProc = new CaptureWarningsPreprocessor();
                var fho = tx.GetFailureHandlingOptions();
                fho.SetFailuresPreprocessor(failProc);
                tx.SetFailureHandlingOptions(fho);
                foreach (var m in sketchMoves)
                {
                    var el = targetDoc.GetElement(new ElementId(m.ElementId))!;
                    if (el.Pinned)
                        throw new BridgeException("element_pinned", $"Element {m.ElementId} is pinned; refusing automatic unpin.");
                    if (el is not Extrusion ex)
                        throw new BridgeException("invalid_extend", $"Element {m.ElementId} is not an Extrusion.");
                    var sketch = ex.Sketch ?? throw new BridgeException("invalid_sketch", $"Extrusion {m.ElementId} has no sketch.");
                    var minZ = m.SketchTopMinZ!.Value;
                    var dzFt = Ft(m.ExtSketchTop);
                    var changed = 0;
                    foreach (var eid in sketch.GetAllElements())
                    {
                        if (targetDoc.GetElement(eid) is not ModelCurve mc) continue;
                        var c = mc.GeometryCurve;
                        if (c is null || !c.IsBound) continue;
                        if (c is not Line)
                        {
                            var z0Check = Mm(c.GetEndPoint(0).Z);
                            var z1Check = Mm(c.GetEndPoint(1).Z);
                            if (z0Check >= minZ || z1Check >= minZ)
                                throw new BridgeException("unsupported_sketch_curve", $"Non-line curve {eid.Value} ({c.GetType().Name}) touches top threshold in extrusion {m.ElementId}.");
                            continue;
                        }
                        var p0 = c.GetEndPoint(0);
                        var p1 = c.GetEndPoint(1);
                        var m0 = Mm(p0.Z) >= minZ;
                        var m1 = Mm(p1.Z) >= minZ;
                        if (!m0 && !m1) continue;
                        var q0 = m0 ? new XYZ(p0.X, p0.Y, p0.Z + dzFt) : p0;
                        var q1 = m1 ? new XYZ(p1.X, p1.Y, p1.Z + dzFt) : p1;
                        mc.SetGeometryCurve(Line.CreateBound(q0, q1), true);
                        changed++;
                    }
                    if (changed == 0)
                        throw new BridgeException("sketch_top_empty", $"No sketch curves had vertices >= {minZ} mm in extrusion {m.ElementId}.");
                }
                targetDoc.Regenerate();
                tx.Commit();
                sketchWarnings.AddRange(failProc.Warnings);
            }

            var after = moves.Select(m =>
            {
                var el = targetDoc.GetElement(new ElementId(m.ElementId))!;
                return new { m.ElementId, bounds = Box(el.get_BoundingBox(null)) };
            }).ToArray();

            // Reload BEFORE SaveAs so SaveAs(copyPath) never renames the in-memory family document
            // and accidentally loads a brand-new unused sibling family instead of replacing the live one.
            bool reloadedInner = false;
            bool reloadedProject = false;
            if (reload)
            {
                var loadOpts = new PreserveInstanceParamsLoadOptions();
                if (innerDoc is not null)
                {
                    var loadedInner = innerDoc.LoadFamily(famDoc, loadOpts);
                    reloadedInner = loadedInner is not null;
                    if (!reloadedInner) throw new BridgeException("nested_reload_failed", "Failed to reload nested family into parent family.");
                }
                var loadedProj = famDoc.LoadFamily(project, loadOpts);
                reloadedProject = loadedProj is not null;
                if (!reloadedProject) throw new BridgeException("project_reload_failed", "Failed to reload updated family into project.");
            }

            string? savedSha256 = null;
            if (!string.IsNullOrEmpty(saveCopyPath))
            {
                Directory.CreateDirectory(Path.GetDirectoryName(saveCopyPath)!);
                using var saveOpts = new SaveAsOptions { OverwriteExistingFile = false, MaximumBackups = 1 };
                targetDoc.SaveAs(saveCopyPath, saveOpts);
                using var fs = File.OpenRead(saveCopyPath);
                savedSha256 = Convert.ToHexString(SHA256.HashData(fs));
            }

            return new
            {
                preview = false,
                familyId,
                familyName,
                targetFamilyTitle = targetDoc.Title,
                nestedId,
                reloadedInner,
                reloadedProject,
                saved = false,
                saveCopyPath,
                savedSha256,
                sketchWarnings,
                before,
                after
            };
        }
        finally
        {
            if (innerDoc is not null && !innerDoc.Close(false))
                throw new BridgeException("family_close_failed", "Failed to close inner nested family editor.");
            if (!famDoc.Close(false))
                throw new BridgeException("family_close_failed", "Failed to close isolated family editor.");
        }
    }
}
