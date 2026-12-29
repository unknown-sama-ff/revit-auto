using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Visual;

namespace RevitAutoV27;

internal static class SurfaceAndShapeService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        SurfaceAndShapeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "paint_face":
                var target = checkElement(JsonDefaults.Get(op, "elementId"));
                var filter = JsonDefaults.String(op, "faceFilter") ?? "exterior";
                if (target is not null && filter is "exterior" or "interior" && target is not Wall)
                    throw Invalid($"paint_face faceFilter '{filter}' requires a Wall target; use top, bottom, all, or normal for {target.GetType().Name}.");
                if ((JsonDefaults.String(op, "action") ?? "paint") == "paint")
                {
                    var mat = checkElement(JsonDefaults.Get(op, "materialId"));
                    if (mat is not null && mat is not Material) throw Invalid("paint_face materialId must refer to a Material.");
                }
                break;

            case "create_fill_pattern":
                _ = FindMatchingFillPattern(doc, op);
                break;

            case "set_material_appearance":
                var m = checkElement(JsonDefaults.Get(op, "materialId"));
                if (m is not null && m is not Material) throw Invalid("set_material_appearance materialId must refer to a Material.");
                foreach (var patField in SurfaceAndShapeRules.PatternIdFields)
                {
                    if (op.TryGetProperty(patField, out var patProp) && patProp.ValueKind == JsonValueKind.Number &&
                        patProp.GetInt64() > 0)
                    {
                        var patEl = checkElement(patProp);
                        if (patEl is not null && patEl is not FillPatternElement)
                            throw Invalid($"{patField} must refer to a FillPatternElement.");
                    }
                }
                if (JsonDefaults.Has(op, "sourceAppearanceAssetId"))
                {
                    var src = checkElement(JsonDefaults.Get(op, "sourceAppearanceAssetId"));
                    if (src is not null && src is not AppearanceAssetElement)
                        throw Invalid("sourceAppearanceAssetId must refer to an AppearanceAssetElement.");
                }
                break;

            case "set_compound_layer_width":
                var ht = checkElement(JsonDefaults.Get(op, "typeId"));
                if (ht is not null)
                {
                    if (ht is not HostObjAttributes host) throw Invalid("set_compound_layer_width typeId must be a WallType, FloorType, RoofType, or CeilingType.");
                    var cs = host.GetCompoundStructure() ?? throw Invalid($"Type {host.Id.Value} has no CompoundStructure.");
                    var idx = JsonDefaults.Get(op, "layerIndex").GetInt32();
                    if (idx < 0 || idx >= cs.LayerCount) throw Invalid($"layerIndex {idx} is out of range [0, {cs.LayerCount - 1}].");
                }
                break;

            case "set_compound_layers":
                var htl = checkElement(JsonDefaults.Get(op, "typeId"));
                if (htl is not null)
                {
                    if (htl is not HostObjAttributes host) throw Invalid("set_compound_layers typeId must be a WallType, FloorType, RoofType, or CeilingType.");
                    using var existing = RequireSimpleCompoundStructure(host);
                }
                foreach (var l in JsonDefaults.Array(op, "layers"))
                {
                    if (l.TryGetProperty("materialId", out var lm) && lm.ValueKind != JsonValueKind.Null)
                    {
                        var matEl = checkElement(lm);
                        if (matEl is not null && matEl is not Material)
                            throw Invalid($"set_compound_layers materialId ({matEl.Id.Value}) must refer to a Material.");
                    }
                }
                break;

            case "create_direct_shape":
                ResolveBuiltInCategory(JsonDefaults.String(op, "category")!);
                if (JsonDefaults.Has(op, "materialId"))
                {
                    var dm = checkElement(JsonDefaults.Get(op, "materialId"));
                    if (dm is not null && dm is not Material) throw Invalid("create_direct_shape materialId must refer to a Material.");
                }
                BuildCurveLoop(doc, JsonDefaults.Get(op, "boundary"), forceZ: null);
                break;

            case "edit_slab_shape":
                var slab = checkElement(JsonDefaults.Get(op, "elementId"));
                if (slab is not null && slab is not (Floor or RoofBase))
                    throw Invalid("edit_slab_shape elementId must be a Floor or RoofBase.");
                break;

            case "create_toposolid":
                var tt = checkElement(JsonDefaults.Get(op, "toposolidTypeId"));
                if (tt is not null && tt is not ToposolidType) throw Invalid("toposolidTypeId must refer to a ToposolidType.");
                var tl = checkElement(JsonDefaults.Get(op, "levelId"));
                if (tl is not null && tl is not Level) throw Invalid("create_toposolid levelId must refer to a Level.");
                if (tl is Level lvl) BuildCurveLoop(doc, JsonDefaults.Get(op, "boundary"), forceZ: lvl.ProjectElevation);
                break;

            case "create_room_separation":
                var rv = checkElement(JsonDefaults.Get(op, "viewId"));
                if (rv is not null && rv is not ViewPlan) throw Invalid("create_room_separation viewId must refer to a ViewPlan.");
                break;

            case "create_model_line":
                if (JsonDefaults.Has(op, "lineStyleId"))
                {
                    var ls = checkElement(JsonDefaults.Get(op, "lineStyleId"));
                    if (ls is not null && ls is not GraphicsStyle) throw Invalid("create_model_line lineStyleId must refer to a GraphicsStyle.");
                }
                break;

            case "create_filled_region":
                var fv = checkElement(JsonDefaults.Get(op, "viewId"));
                if (fv is not null && fv is not View) throw Invalid("create_filled_region viewId must refer to a View.");
                var frt = checkElement(JsonDefaults.Get(op, "filledRegionTypeId"));
                if (frt is not null && frt is not FilledRegionType) throw Invalid("filledRegionTypeId must refer to a FilledRegionType.");
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        SurfaceAndShapeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "paint_face": return ExecutePaintFace(doc, op, resolveId);
            case "create_fill_pattern": return ExecuteCreateFillPattern(doc, op);
            case "set_material_appearance": return ExecuteSetMaterialAppearance(doc, op, resolveId);
            case "set_compound_layer_width": return ExecuteSetCompoundLayerWidth(doc, op, resolveId);
            case "set_compound_layers": return ExecuteSetCompoundLayers(doc, op, resolveId);
            case "create_direct_shape": return ExecuteCreateDirectShape(doc, op, resolveId);
            case "edit_slab_shape": return ExecuteEditSlabShape(doc, op, resolveId);
            case "create_toposolid": return ExecuteCreateToposolid(doc, op, resolveId);
            case "create_room_separation": return ExecuteCreateRoomSeparation(doc, op, resolveId);
            case "create_model_line": return ExecuteCreateModelLine(doc, op, resolveId);
            case "create_filled_region": return ExecuteCreateFilledRegion(doc, op, resolveId);
            default: throw Invalid($"Unsupported surface/shape operation '{kind}'.");
        }
    }

    private static OperationReceipt ExecutePaintFace(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var elId = resolveId(JsonDefaults.Get(op, "elementId"));
        var el = doc.GetElement(elId) ?? throw Invalid($"Element {elId.Value} was not found.");
        var action = JsonDefaults.String(op, "action") ?? "paint";
        var filter = JsonDefaults.String(op, "faceFilter") ?? "exterior";
        var tolDeg = JsonDefaults.Double(op, "angleToleranceDegrees") ?? 15.0;
        var minDot = Math.Cos(tolDeg * Math.PI / 180.0);

        XYZ? desiredNormal = filter switch
        {
            "exterior" => el is Wall wExt ? wExt.Orientation.Normalize() : throw Invalid("exterior faceFilter requires a Wall."),
            "interior" => el is Wall wInt ? -wInt.Orientation.Normalize() : throw Invalid("interior faceFilter requires a Wall."),
            "top" => XYZ.BasisZ,
            "bottom" => -XYZ.BasisZ,
            "normal" => new XYZ(
                PlanRules.Number(JsonDefaults.Get(op, "normal"), "x"),
                PlanRules.Number(JsonDefaults.Get(op, "normal"), "y"),
                PlanRules.Number(JsonDefaults.Get(op, "normal"), "z")).Normalize(),
            "all" => null,
            _ => throw Invalid($"Unknown faceFilter '{filter}'.")
        };

        var matId = action == "paint" ? resolveId(JsonDefaults.Get(op, "materialId")) : ElementId.InvalidElementId;
        if (action == "paint" && doc.GetElement(matId) is not Material)
            throw Invalid($"Material {matId.Value} was not found.");

        bool? explicitSkip = op.TryGetProperty("skipUnpaintableFaces", out var skipEl) ? skipEl.GetBoolean() : null;
        var skipUnpaintable = SurfaceAndShapeRules.ResolveSkipUnpaintableFaces(filter, explicitSkip);

        using var geomOpts = new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine };
        using var geom = el.get_Geometry(geomOpts)
            ?? throw Invalid($"Element {elId.Value} exposes no geometry for face painting.");

        var faces = new List<(Face Face, bool FromInstance)>();
        CollectFaces(geom, Transform.Identity, desiredNormal, minDot, faces, fromInstance: false);
        if (faces.Count == 0)
            throw Invalid($"No faces on element {elId.Value} matched faceFilter '{filter}'.");

        var paintedCount = 0;
        var skippedUnpaintableCount = 0;
        var sawInstanceGeometryOnly = faces.All(f => f.FromInstance);
        foreach (var (face, _) in faces)
        {
            if (action == "paint")
            {
                try
                {
                    doc.Paint(elId, face, matId);
                    paintedCount++;
                }
                catch (Autodesk.Revit.Exceptions.ArgumentException) when (skipUnpaintable)
                {
                    skippedUnpaintableCount++;
                }
                catch (Autodesk.Revit.Exceptions.ArgumentException)
                {
                    throw Invalid(SurfaceAndShapeRules.BuildUnpaintableFaceMessage(
                        elId.Value, filter, faces.Count, skippedUnpaintableCount + 1, sawInstanceGeometryOnly));
                }
            }
            else if (doc.IsPainted(elId, face))
            {
                doc.RemovePaint(elId, face);
                paintedCount++;
            }
        }
        if (action == "paint" && paintedCount == 0)
            throw Invalid(SurfaceAndShapeRules.BuildUnpaintableFaceMessage(
                elId.Value, filter, faces.Count, skippedUnpaintableCount, sawInstanceGeometryOnly));

        return new([], [elId.Value])
        {
            Evidence = new
            {
                elementId = elId.Value,
                action,
                faceFilter = filter,
                matchedFaces = faces.Count,
                appliedFaces = paintedCount,
                skippedUnpaintableFaces = skippedUnpaintableCount
            }
        };
    }

    public static long[]? InspectPaintedMaterialIds(Element element)
    {
        try
        {
            var painted = new HashSet<long>();
            var ids = element.GetMaterialIds(true);
            if (ids is { Count: > 0 })
            {
                foreach (var id in ids)
                    if (id != ElementId.InvalidElementId) painted.Add(id.Value);
            }
            // Revit's Element.GetMaterialIds(true) can return empty for painted FamilyInstance
            // elements (such as structural columns and beams); scan Fine geometry with
            // ComputeReferences = true via doc.IsPainted / doc.GetPaintedMaterial as well.
            if (element is FamilyInstance && element.Document is { } doc)
            {
                using var geomOpts = new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine };
                using var geom = element.get_Geometry(geomOpts);
                if (geom is not null)
                    CollectPaintedMaterialIdsFromGeometry(doc, element.Id, geom, painted);
            }
            return painted.Count > 0 ? painted.OrderBy(v => v).ToArray() : null;
        }
        catch
        {
            return null;
        }
    }

    private static void CollectPaintedMaterialIdsFromGeometry(Document doc, ElementId elementId, GeometryElement geom, HashSet<long> painted)
    {
        foreach (var obj in geom)
        {
            if (obj is Solid solid && solid.Faces.Size > 0)
            {
                foreach (Face face in solid.Faces)
                {
                    if (!doc.IsPainted(elementId, face)) continue;
                    var matId = doc.GetPaintedMaterial(elementId, face);
                    if (matId != ElementId.InvalidElementId) painted.Add(matId.Value);
                }
            }
            else if (obj is GeometryInstance gi)
            {
                CollectPaintedMaterialIdsFromGeometry(doc, elementId, gi.GetInstanceGeometry(), painted);
            }
        }
    }

    private static void CollectFaces(GeometryElement geom, Transform xform, XYZ? desiredNormal, double minDot, List<(Face Face, bool FromInstance)> results, bool fromInstance)
    {
        foreach (var obj in geom)
        {
            if (obj is Solid solid && solid.Faces.Size > 0)
            {
                foreach (Face face in solid.Faces)
                {
                    if (desiredNormal is null) { results.Add((face, fromInstance)); continue; }
                    if (face is PlanarFace pf)
                    {
                        var n = xform.OfVector(pf.FaceNormal).Normalize();
                        if (n.DotProduct(desiredNormal) >= minDot) results.Add((face, fromInstance));
                    }
                }
            }
            else if (obj is GeometryInstance gi)
            {
                // GetInstanceGeometry() is already in project coordinates; never multiply gi.Transform a second time.
                CollectFaces(gi.GetInstanceGeometry(), Transform.Identity, desiredNormal, minDot, results, fromInstance: true);
            }
        }
    }

    private static FillPatternTarget PatternTarget(JsonElement op) =>
        JsonDefaults.String(op, "target") is "Drafting" or "drafting" ? FillPatternTarget.Drafting : FillPatternTarget.Model;

    private static double PatternAngle(JsonElement op) =>
        (op.TryGetProperty("angleDegrees", out _) ? PlanRules.Number(op, "angleDegrees") : 0) * Math.PI / 180;

    private static FillPatternElement CreateFillPattern(Document doc, string name, FillPatternTarget target,
        double angle, double spacing, double? secondSpacing = null)
    {
        using var pattern = secondSpacing is double crossSpacing
            ? new FillPattern(name, target, FillPatternHostOrientation.ToHost, angle, spacing, crossSpacing)
            : new FillPattern(name, target, FillPatternHostOrientation.ToHost, angle, spacing);
        return FillPatternElement.Create(doc, pattern);
    }

    private static FillPatternElement? FindMatchingFillPattern(Document doc, JsonElement op)
    {
        var name = JsonDefaults.String(op, "name")!;
        var existing = FillPatternElement.GetFillPatternElementByName(doc, PatternTarget(op), name);
        if (existing is null) return null;
        using var pattern = existing.GetFillPattern();
        var grids = pattern.GetFillGrids();
        if (pattern.IsSolidFill || pattern.HostOrientation != FillPatternHostOrientation.ToHost || grids.Count != 1 ||
            grids[0].GetSegments().Count != 0 || Math.Abs(Math.IEEERemainder(grids[0].Angle - PatternAngle(op), Math.PI)) > 1e-8 ||
            Math.Abs(Math.Abs(grids[0].Offset) - Mm(PlanRules.Number(op, "gridSpacingMm"))) > Mm(0.01))
            throw Invalid($"Existing fill pattern '{name}' has a different grid. Choose another name.");
        return existing;
    }

    private static OperationReceipt ExecuteCreateFillPattern(Document doc, JsonElement op)
    {
        var spacing = PlanRules.Number(op, "gridSpacingMm");
        var existing = FindMatchingFillPattern(doc, op);
        var pattern = existing ?? CreateFillPattern(doc, JsonDefaults.String(op, "name")!, PatternTarget(op),
            PatternAngle(op), Mm(spacing));
        return new(existing is null ? [pattern.Id.Value] : [], [])
        {
            ResultingElementId = pattern.Id.Value,
            Evidence = new { fillPatternId = pattern.Id.Value, reusedFillPattern = existing is not null, gridSpacingMm = spacing }
        };
    }

    private static OperationReceipt ExecuteSetMaterialAppearance(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var matId = resolveId(JsonDefaults.Get(op, "materialId"));
        var mat = doc.GetElement(matId) as Material ?? throw Invalid($"Material {matId.Value} was not found.");
        Color? mainColor = null;
        if (op.TryGetProperty("color", out var cEl)) { mainColor = ReadColor(cEl); mat.Color = mainColor; }
        long? createdFillPatternId = null;
        bool? reusedFillPattern = null;
        if (op.TryGetProperty("surfacePatternSpec", out var specEl))
        {
            var patName = JsonDefaults.String(specEl, "name")!.Trim();
            var target = PatternTarget(specEl);
            var spacingMm = PlanRules.Number(specEl, "spacingMm");
            var crosshatch = specEl.TryGetProperty("crosshatch", out var chEl) && chEl.GetBoolean();
            var secondSpacingMm = specEl.TryGetProperty("secondSpacingMm", out _) ? PlanRules.Number(specEl, "secondSpacingMm") : spacingMm;

            var patEl = FillPatternElement.GetFillPatternElementByName(doc, target, patName);
            if (patEl is not null)
            {
                reusedFillPattern = true;
            }
            else
            {
                patEl = CreateFillPattern(doc, patName, target, PatternAngle(specEl), Mm(spacingMm),
                    crosshatch ? Mm(secondSpacingMm) : null);
                createdFillPatternId = patEl.Id.Value;
                reusedFillPattern = false;
            }
            mat.SurfaceForegroundPatternId = patEl.Id;
        }
        ElementId PatternId(JsonElement value)
        {
            if (value.ValueKind == JsonValueKind.Number && value.GetInt64() == -1) return ElementId.InvalidElementId;
            var id = resolveId(value);
            return doc.GetElement(id) is FillPatternElement ? id : throw Invalid($"FillPatternElement {id.Value} was not found.");
        }

        if (op.TryGetProperty("surfaceForegroundPatternId", out var sfPatEl)) mat.SurfaceForegroundPatternId = PatternId(sfPatEl);
        if (op.TryGetProperty("surfaceBackgroundPatternId", out var sbPatEl)) mat.SurfaceBackgroundPatternId = PatternId(sbPatEl);
        if (op.TryGetProperty("cutForegroundPatternId", out var cfPatEl)) mat.CutForegroundPatternId = PatternId(cfPatEl);
        if (op.TryGetProperty("surfacePatternColor", out var scEl)) mat.SurfaceForegroundPatternColor = ReadColor(scEl);
        if (op.TryGetProperty("cutPatternColor", out var ccEl)) mat.CutForegroundPatternColor = ReadColor(ccEl);
        int? transparency = null;
        if (op.TryGetProperty("transparency", out var tEl)) { transparency = tEl.GetInt32(); mat.Transparency = transparency.Value; }
        if (op.TryGetProperty("shininess", out var shEl)) mat.Shininess = shEl.GetInt32();
        if (op.TryGetProperty("smoothness", out var smEl)) mat.Smoothness = smEl.GetInt32();

        var syncAsset = !op.TryGetProperty("syncAppearanceAsset", out var syncEl) || syncEl.GetBoolean();
        var assetSynced = false;
        var previousAssetId = mat.AppearanceAssetId;
        long? copiedFromAssetId = null;
        int? previousAssetOwnerCount = null;

        long[] AssetOwners(ElementId id) => NativeCollector.Run(doc,_c => _c.OfClass(typeof(Material))
            .Cast<Material>().Where(material => material.AppearanceAssetId == id)
            .Select(material => material.Id.Value).ToArray());

        if (syncAsset && (mainColor is not null || transparency is not null))
        {
            AppearanceAssetElement? asset;
            long[] owners;
            if (previousAssetId != ElementId.InvalidElementId)
            {
                asset = doc.GetElement(previousAssetId) as AppearanceAssetElement
                    ?? throw Invalid("The target material's appearance asset is unavailable.");
                owners = AssetOwners(previousAssetId);
                previousAssetOwnerCount = owners.Length;
            }
            else
            {
                owners = [];
                if (JsonDefaults.Has(op, "sourceAppearanceAssetId"))
                {
                    asset = doc.GetElement(resolveId(JsonDefaults.Get(op, "sourceAppearanceAssetId"))) as AppearanceAssetElement
                        ?? throw Invalid("Requested sourceAppearanceAssetId was not found.");
                }
                else
                {
                    var allAssets = NativeCollector.Run(doc,_c => _c.OfClass(typeof(AppearanceAssetElement)).Cast<AppearanceAssetElement>().ToList());
                    asset = allAssets.FirstOrDefault(a => a.GetRenderingAsset()?.FindByName("generic_diffuse") is AssetPropertyDoubleArray4d)
                          ?? allAssets.FirstOrDefault();
                }
            }

            if (asset is not null)
            {
                if (!MaterialCreationRules.IsExclusiveAppearanceOwner(mat.Id.Value, owners))
                {
                    var sourceId = asset.Id;
                    asset = asset.Duplicate($"AI_Appearance_{mat.Id.Value}_{Guid.NewGuid():N}");
                    if (asset.Id == sourceId) throw Invalid("Revit did not create a distinct appearance asset.");
                    mat.AppearanceAssetId = asset.Id;
                    copiedFromAssetId = sourceId.Value;
                    owners = AssetOwners(asset.Id);
                }

                if (mat.AppearanceAssetId != asset.Id || !MaterialCreationRules.IsExclusiveAppearanceOwner(mat.Id.Value, owners))
                    throw Invalid("The editable appearance asset must belong exclusively to the reviewed material.");
                using var scope = new AppearanceAssetEditScope(doc);
                var editable = scope.Start(asset.Id);
                if (mainColor is not null && editable.FindByName("generic_diffuse") is AssetPropertyDoubleArray4d diff)
                {
                    diff.SetValueAsColor(mainColor);
                    assetSynced = true;
                }
                if (transparency is int tr && editable.FindByName("generic_transparency") is AssetPropertyDouble trProp)
                {
                    trProp.Value = Math.Clamp(tr / 100.0, 0.0, 1.0);
                    assetSynced = true;
                }
                if (assetSynced) scope.Commit(true);
                else scope.Cancel();
            }
        }

        // Asset copies are auxiliary native changes, not material references for later operations.
        return new(createdFillPatternId is long cfp ? [cfp] : [], [mat.Id.Value])
        {
            Evidence = new
            {
                materialId = mat.Id.Value,
                surfaceForegroundPatternId = mat.SurfaceForegroundPatternId == ElementId.InvalidElementId ? (long?)null : mat.SurfaceForegroundPatternId.Value,
                createdFillPatternId,
                reusedFillPattern,
                previousAppearanceAssetId = previousAssetId == ElementId.InvalidElementId ? (long?)null : previousAssetId.Value,
                appearanceAssetId = mat.AppearanceAssetId == ElementId.InvalidElementId ? (long?)null : mat.AppearanceAssetId.Value,
                copiedFromAppearanceAssetId = copiedFromAssetId,
                previousAssetOwnerCount,
                assetSynced
            }
        };
    }

    private static OperationReceipt ExecuteSetCompoundLayerWidth(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var typeId = resolveId(JsonDefaults.Get(op, "typeId"));
        var host = doc.GetElement(typeId) as HostObjAttributes ?? throw Invalid($"HostObjAttributes {typeId.Value} was not found.");
        var cs = host.GetCompoundStructure() ?? throw Invalid($"Type {typeId.Value} has no CompoundStructure.");
        var idx = JsonDefaults.Get(op, "layerIndex").GetInt32();
        if (idx < 0 || idx >= cs.LayerCount) throw Invalid($"layerIndex {idx} is out of range [0, {cs.LayerCount - 1}].");
        var widthMm = PlanRules.Number(op, "widthMm");
        cs.SetLayerWidth(idx, Mm(widthMm));
        host.SetCompoundStructure(cs);
        return new([], [host.Id.Value])
        {
            Evidence = new { typeId = host.Id.Value, layerIndex = idx, widthMm, totalWidthMm = JsonDefaults.InternalToMm(cs.GetWidth()) }
        };
    }

    internal static bool IsSimpleCompoundStructure(CompoundStructure structure)
        => !structure.IsVerticallyCompound && !structure.GetLayers().Any(layer => layer.Function == MaterialFunctionAssignment.StructuralDeck);

    private static CompoundStructure RequireSimpleCompoundStructure(HostObjAttributes host)
    {
        var existing = host.GetCompoundStructure();
        if (existing is null || !IsSimpleCompoundStructure(existing))
        {
            existing?.Dispose();
            throw Invalid($"Type '{host.Name}' must have a simple compound structure without structural decking.");
        }
        return existing;
    }

    private static OperationReceipt ExecuteSetCompoundLayers(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var typeId = resolveId(JsonDefaults.Get(op, "typeId"));
        var host = doc.GetElement(typeId) as HostObjAttributes ?? throw Invalid($"HostObjAttributes {typeId.Value} was not found.");
        // Work on the host's native copy. A new generic structure can carry
        // wall wrapping settings that floor and roof types reject.
        using var cs = RequireSimpleCompoundStructure(host);
        var endCap = cs.EndCap;
        var openingWrapping = cs.OpeningWrapping;

        var rawLayers = JsonDefaults.Array(op, "layers").ToList();
        var compoundLayers = new List<CompoundStructureLayer>(rawLayers.Count);
        var explicitCore = new List<int>();
        var structureIndices = new List<int>();

        for (var i = 0; i < rawLayers.Count; i++)
        {
            var l = rawLayers[i];
            var fnName = JsonDefaults.String(l, "function")!;
            var fn = fnName switch
            {
                "Structure" => MaterialFunctionAssignment.Structure,
                "Substrate" => MaterialFunctionAssignment.Substrate,
                "ThermalAir" => MaterialFunctionAssignment.Insulation,
                "Membrane" => MaterialFunctionAssignment.Membrane,
                "Finish1" => MaterialFunctionAssignment.Finish1,
                "Finish2" => MaterialFunctionAssignment.Finish2,
                _ => throw Invalid($"Unsupported layer function '{fnName}'.")
            };
            var widthMm = PlanRules.Number(l, "widthMm");
            var matId = l.TryGetProperty("materialId", out var mEl) && mEl.ValueKind != JsonValueKind.Null
                ? resolveId(mEl)
                : ElementId.InvalidElementId;
            if (matId != ElementId.InvalidElementId && doc.GetElement(matId) is not Material)
                throw Invalid($"Layer {i} materialId {matId.Value} was not found.");
            compoundLayers.Add(new CompoundStructureLayer(Mm(widthMm), fn, matId));
            if (l.TryGetProperty("isCore", out var cEl) && cEl.GetBoolean()) explicitCore.Add(i);
            if (fn == MaterialFunctionAssignment.Structure) structureIndices.Add(i);
        }

        int coreStart, coreEnd;
        if (explicitCore.Count > 0)
        {
            coreStart = explicitCore[0];
            coreEnd = explicitCore[^1];
        }
        else if (structureIndices.Count > 0)
        {
            coreStart = structureIndices[0];
            coreEnd = structureIndices[^1];
        }
        else
        {
            coreStart = 0;
            coreEnd = compoundLayers.Count - 1;
        }

        cs.SetLayers(compoundLayers);
        var extCount = coreStart;
        var intCount = compoundLayers.Count - 1 - coreEnd;
        cs.SetNumberOfShellLayers(ShellLayerType.Exterior, extCount);
        cs.SetNumberOfShellLayers(ShellLayerType.Interior, intCount);
        var structuralIndex = structureIndices.FindIndex(cs.CanLayerBeStructuralMaterial);
        if (structuralIndex >= 0) cs.StructuralMaterialIndex = structureIndices[structuralIndex];

        if (!cs.IsValid(doc, out var errMap, out var twoLayerErrMap))
        {
            var details = errMap.Select(kv => $"layer {kv.Key}: {kv.Value}")
                .Concat(twoLayerErrMap.Select(kv => $"layer pair ({kv.Key},{kv.Value})"));
            throw Invalid("Revit rejected the new CompoundStructure: " + string.Join("; ", details));
        }

        host.SetCompoundStructure(cs);
        doc.Regenerate();

        using var actual = host.GetCompoundStructure() ?? throw Invalid("Native compound structure is unavailable after assignment.");
        var actualLayers = actual.GetLayers();
        if (actual.EndCap != endCap || actual.OpeningWrapping != openingWrapping ||
            actual.GetNumberOfShellLayers(ShellLayerType.Exterior) != extCount ||
            actual.GetNumberOfShellLayers(ShellLayerType.Interior) != intCount ||
            actual.StructuralMaterialIndex != cs.StructuralMaterialIndex ||
            actualLayers.Count != compoundLayers.Count ||
            actualLayers.Where((layer, index) => layer.Function != compoundLayers[index].Function ||
                layer.MaterialId != compoundLayers[index].MaterialId ||
                Math.Abs(layer.Width - compoundLayers[index].Width) > 1e-8).Any())
            throw Invalid("Native compound layers differ from the requested structure; roll back.");

        return new([], [host.Id.Value])
        {
            Evidence = new
            {
                typeId = host.Id.Value,
                typeName = host.Name,
                layerCount = actual.LayerCount,
                exteriorShellLayers = extCount,
                interiorShellLayers = intCount,
                structuralMaterialIndex = actual.StructuralMaterialIndex,
                totalWidthMm = Math.Round(JsonDefaults.InternalToMm(actual.GetWidth()), 3),
                nativeCompoundStructureVerified = true
            }
        };
    }

    internal static (bool AssetSynced, long? AppearanceAssetId, long? CopiedFromAssetId) SyncMaterialAppearanceAsset(
        Document doc, Material mat, Color? mainColor, int? transparency, ElementId? explicitSourceAssetId = null)
    {
        if (mainColor is null && transparency is null)
            return (false, mat.AppearanceAssetId == ElementId.InvalidElementId ? null : mat.AppearanceAssetId.Value, null);

        long[] AssetOwners(ElementId id) => NativeCollector.Run(doc,_c => _c.OfClass(typeof(Material))
            .Cast<Material>().Where(material => material.AppearanceAssetId == id)
            .Select(material => material.Id.Value).ToArray());

        var previousAssetId = mat.AppearanceAssetId;
        AppearanceAssetElement? asset;
        long[] owners;
        if (previousAssetId != ElementId.InvalidElementId)
        {
            asset = doc.GetElement(previousAssetId) as AppearanceAssetElement
                ?? throw Invalid("The target material's appearance asset is unavailable.");
            owners = AssetOwners(previousAssetId);
        }
        else
        {
            owners = [];
            if (explicitSourceAssetId is { } srcId && srcId != ElementId.InvalidElementId)
            {
                asset = doc.GetElement(srcId) as AppearanceAssetElement
                    ?? throw Invalid("Requested sourceAppearanceAssetId was not found.");
            }
            else
            {
                asset = NativeCollector.Run(doc,_c => _c.OfClass(typeof(AppearanceAssetElement)).Cast<AppearanceAssetElement>()
                    .FirstOrDefault(candidate => candidate.GetRenderingAsset() is { } rendering &&
                        (mainColor is null || rendering.FindByName("generic_diffuse") is AssetPropertyDoubleArray4d) &&
                        (transparency is null || rendering.FindByName("generic_transparency") is AssetPropertyDouble)));
            }
        }

        long? copiedFrom = null;
        if (asset is null) throw Invalid("No appearance asset supports the requested color or transparency.");
        if (!MaterialCreationRules.IsExclusiveAppearanceOwner(mat.Id.Value, owners))
        {
            var sourceId = asset.Id;
            asset = asset.Duplicate($"AI_Appearance_{mat.Id.Value}_{Guid.NewGuid():N}");
            if (asset.Id == sourceId) throw Invalid("Revit did not create a distinct appearance asset.");
            mat.AppearanceAssetId = asset.Id;
            copiedFrom = sourceId.Value;
            owners = AssetOwners(asset.Id);
        }

        if (mat.AppearanceAssetId != asset.Id || !MaterialCreationRules.IsExclusiveAppearanceOwner(mat.Id.Value, owners))
            throw Invalid("The editable appearance asset must belong exclusively to the reviewed material.");
        using var scope = new AppearanceAssetEditScope(doc);
        var editable = scope.Start(asset.Id);
        var diffuse = editable.FindByName("generic_diffuse") as AssetPropertyDoubleArray4d;
        var nativeTransparency = editable.FindByName("generic_transparency") as AssetPropertyDouble;
        if (mainColor is not null && diffuse?.IsEditable() != true ||
            transparency is not null && nativeTransparency?.IsEditable() != true)
        {
            scope.Cancel();
            throw Invalid("The native appearance schema cannot edit every requested rendering property.");
        }
        if (mainColor is not null) diffuse!.SetValueAsColor(mainColor);
        if (transparency is int tr) nativeTransparency!.Value = tr / 100.0;
        scope.Commit(true);
        return (true, mat.AppearanceAssetId.Value, copiedFrom);
    }

    internal static void VerifySyncedAppearanceAsset(Document doc, Material material, MaterialRgb? color, int? transparency)
    {
        var asset = (doc.GetElement(material.AppearanceAssetId) as AppearanceAssetElement)?.GetRenderingAsset();
        if (asset is null || color is { } rgb &&
            (asset.FindByName("generic_diffuse") is not AssetPropertyDoubleArray4d diffuse ||
             diffuse.GetValueAsColor() is not { IsValid: true } actual ||
             actual.Red != rgb.Red || actual.Green != rgb.Green || actual.Blue != rgb.Blue) ||
            transparency is int percent &&
            (asset.FindByName("generic_transparency") is not AssetPropertyDouble native ||
             Math.Abs(native.Value - percent / 100.0) > 1e-8))
            throw Invalid("Native appearance asset differs from the requested rendering properties; roll back.");
    }

    private static OperationReceipt ExecuteCreateDirectShape(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var bic = ResolveBuiltInCategory(JsonDefaults.String(op, "category")!);
        var loop = BuildCurveLoop(doc, JsonDefaults.Get(op, "boundary"), forceZ: null);
        var dir = op.TryGetProperty("extrusionDirection", out var dirEl)
            ? new XYZ(PlanRules.Number(dirEl, "x"), PlanRules.Number(dirEl, "y"), PlanRules.Number(dirEl, "z")).Normalize()
            : XYZ.BasisZ;
        var depth = Mm(PlanRules.Number(op, "extrusionDepthMm"));
        var matId = JsonDefaults.Has(op, "materialId") ? resolveId(JsonDefaults.Get(op, "materialId")) : ElementId.InvalidElementId;
        if (matId != ElementId.InvalidElementId && doc.GetElement(matId) is not Material)
            throw Invalid($"Material {matId.Value} was not found.");

        using var solidOptions = new SolidOptions(matId, ElementId.InvalidElementId);
        var solid = GeometryCreationUtilities.CreateExtrusionGeometry([loop], dir, depth, solidOptions);
        var ds = DirectShape.CreateElement(doc, new ElementId(bic));
        ds.SetShape([solid]);
        if (JsonDefaults.String(op, "name") is { } name && !string.IsNullOrWhiteSpace(name)) ds.Name = name;
        return new([ds.Id.Value], []) { Evidence = new { elementId = ds.Id.Value, category = bic.ToString(), volumeM3 = Math.Round(UnitUtils.ConvertFromInternalUnits(solid.Volume, UnitTypeId.CubicMeters), 4) } };
    }

    private static OperationReceipt ExecuteEditSlabShape(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var elId = resolveId(JsonDefaults.Get(op, "elementId"));
        var el = doc.GetElement(elId) ?? throw Invalid($"Slab element {elId.Value} was not found.");
        SlabShapeEditor editor = el switch
        {
            Floor f => f.GetSlabShapeEditor(),
            RoofBase r => r.GetSlabShapeEditor(),
            _ => throw Invalid("edit_slab_shape requires a Floor or RoofBase.")
        };
        if (editor is null) throw Invalid($"Element {elId.Value} does not support SlabShapeEditor.");
        if (!editor.IsEnabled) editor.Enable();
        if (JsonDefaults.Bool(op, "reset")) editor.ResetSlabShape();

        var baseTopZ = ReadSlabBaseTopZ(doc, el);
        var tolFt = Mm(JsonDefaults.Double(op, "matchToleranceMm") ?? 50.0);
        var modified = 0;
        var added = 0;

        if (op.TryGetProperty("points", out var ptsEl))
        {
            foreach (var p in ptsEl.EnumerateArray())
            {
                var tx = Mm(PlanRules.Number(p, "xMm"));
                var ty = Mm(PlanRules.Number(p, "yMm"));
                var tz = Mm(PlanRules.Number(p, "zMm"));

                SlabShapeVertex? match = null;
                var bestDist = tolFt;
                foreach (SlabShapeVertex v in editor.SlabShapeVertices)
                {
                    var d = Math.Sqrt(Math.Pow(v.Position.X - tx, 2) + Math.Pow(v.Position.Y - ty, 2));
                    if (d <= bestDist) { bestDist = d; match = v; }
                }
                if (match is not null)
                {
                    editor.ModifySubElement(match, tz - baseTopZ);
                    modified++;
                }
                else
                {
                    editor.AddPoint(new XYZ(tx, ty, tz));
                    added++;
                }
            }
        }
        return new([], [elId.Value]) { Evidence = new { elementId = elId.Value, modifiedVertices = modified, addedVertices = added } };
    }

    private static double ReadSlabBaseTopZ(Document doc, Element el)
    {
        var lvlId = el.LevelId;
        var lvl = lvlId != ElementId.InvalidElementId ? doc.GetElement(lvlId) as Level : null;
        var lvlZ = lvl?.ProjectElevation ?? 0.0;
        var offParam = el.get_Parameter(BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM)
                    ?? el.get_Parameter(BuiltInParameter.ROOF_LEVEL_OFFSET_PARAM);
        var off = offParam is { HasValue: true, StorageType: StorageType.Double } ? offParam.AsDouble() : 0.0;
        return lvlZ + off;
    }

    private static OperationReceipt ExecuteCreateToposolid(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var typeId = resolveId(JsonDefaults.Get(op, "toposolidTypeId"));
        var levelId = resolveId(JsonDefaults.Get(op, "levelId"));
        if (doc.GetElement(typeId) is not ToposolidType) throw Invalid($"ToposolidType {typeId.Value} was not found.");
        var level = doc.GetElement(levelId) as Level ?? throw Invalid($"Level {levelId.Value} was not found.");
        var loop = BuildCurveLoop(doc, JsonDefaults.Get(op, "boundary"), forceZ: level.ProjectElevation);
        Toposolid created;
        if (op.TryGetProperty("points", out var ptsEl) && ptsEl.GetArrayLength() > 0)
        {
            var xyz = ptsEl.EnumerateArray().Select(p =>
                new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), Mm(PlanRules.Number(p, "zMm")))).ToList();
            created = Toposolid.Create(doc, [loop], xyz, typeId, level.Id);
        }
        else
        {
            created = Toposolid.Create(doc, [loop], typeId, level.Id);
        }
        return new([created.Id.Value], []);
    }

    private static OperationReceipt ExecuteCreateRoomSeparation(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var viewId = resolveId(JsonDefaults.Get(op, "viewId"));
        var view = doc.GetElement(viewId) as ViewPlan ?? throw Invalid($"ViewPlan {viewId.Value} was not found.");
        var z = view.GenLevel?.ProjectElevation ?? 0.0;
        var pts = JsonDefaults.Array(op, "path")
            .Select(p => new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), z)).ToList();
        var curves = new CurveArray();
        for (var i = 0; i < pts.Count - 1; i++)
        {
            if (pts[i].DistanceTo(pts[i + 1]) < doc.Application.ShortCurveTolerance)
                throw Invalid("Room separation line segment is too short.");
            curves.Append(Line.CreateBound(pts[i], pts[i + 1]));
        }
        var sp = SketchPlane.Create(doc, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, new XYZ(0, 0, z)));
        var lines = doc.Create.NewRoomBoundaryLines(sp, curves, view);
        var ids = lines.Cast<ModelCurve>().Select(mc => mc.Id.Value).ToList();
        return new(ids, []);
    }

    private static OperationReceipt ExecuteCreateModelLine(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var s = JsonDefaults.Get(op, "start"); var e = JsonDefaults.Get(op, "end");
        var p1 = new XYZ(Mm(PlanRules.Number(s, "xMm")), Mm(PlanRules.Number(s, "yMm")), Mm(PlanRules.Number(s, "zMm")));
        var p2 = new XYZ(Mm(PlanRules.Number(e, "xMm")), Mm(PlanRules.Number(e, "yMm")), Mm(PlanRules.Number(e, "zMm")));
        if (p1.DistanceTo(p2) < doc.Application.ShortCurveTolerance) throw Invalid("Model line is too short.");
        var dir = (p2 - p1).Normalize();
        var normal = Math.Abs(dir.Z) < 0.99 ? dir.CrossProduct(XYZ.BasisZ).Normalize() : XYZ.BasisX;
        var sp = SketchPlane.Create(doc, Plane.CreateByNormalAndOrigin(normal, p1));
        var mc = doc.Create.NewModelCurve(Line.CreateBound(p1, p2), sp);
        if (JsonDefaults.Has(op, "lineStyleId"))
        {
            var style = doc.GetElement(resolveId(JsonDefaults.Get(op, "lineStyleId"))) as GraphicsStyle
                ?? throw Invalid("lineStyleId was not found.");
            mc.LineStyle = style;
        }
        return new([mc.Id.Value], []);
    }

    private static OperationReceipt ExecuteCreateFilledRegion(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var viewId = resolveId(JsonDefaults.Get(op, "viewId"));
        var typeId = resolveId(JsonDefaults.Get(op, "filledRegionTypeId"));
        var view = doc.GetElement(viewId) as View ?? throw Invalid($"View {viewId.Value} was not found.");
        if (doc.GetElement(typeId) is not FilledRegionType) throw Invalid($"FilledRegionType {typeId.Value} was not found.");
        var z = view is ViewPlan vp && vp.GenLevel is not null ? vp.GenLevel.ProjectElevation : view.Origin.Z;
        var loop = BuildCurveLoop(doc, JsonDefaults.Get(op, "boundary"), forceZ: z);
        var region = FilledRegion.Create(doc, typeId, view.Id, [loop]);
        return new([region.Id.Value], []);
    }

    private static CurveLoop BuildCurveLoop(Document doc, JsonElement arr, double? forceZ)
    {
        var pts = arr.EnumerateArray().Select(p =>
            new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), forceZ ?? Mm(JsonDefaults.Double(p, "zMm") ?? 0))).ToList();
        if (pts.Count > 3 && pts[0].IsAlmostEqualTo(pts[^1])) pts.RemoveAt(pts.Count - 1);
        var loop = new CurveLoop();
        for (var i = 0; i < pts.Count; i++)
        {
            var next = pts[(i + 1) % pts.Count];
            if (pts[i].DistanceTo(next) < doc.Application.ShortCurveTolerance)
                throw Invalid("Boundary contains a segment shorter than Revit's short-curve tolerance.");
            loop.Append(Line.CreateBound(pts[i], next));
        }
        if (!loop.HasPlane()) throw Invalid("Boundary points must be coplanar.");
        return loop;
    }

    private static BuiltInCategory ResolveBuiltInCategory(string name)
    {
        if (Enum.TryParse<BuiltInCategory>(name, out var bic) && Enum.IsDefined(bic)) return bic;
        throw Invalid($"Unknown BuiltInCategory '{name}'.");
    }

    private static Color ReadColor(JsonElement c) =>
        new((byte)c.GetProperty("red").GetInt32(), (byte)c.GetProperty("green").GetInt32(), (byte)c.GetProperty("blue").GetInt32());
}
