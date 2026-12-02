using System.Text.Json;

namespace RevitAutoV27;

internal static class SurfaceAndShapeRules
{
    private static readonly string[] FaceFilters = ["exterior", "interior", "top", "bottom", "all", "normal"];
    internal static readonly string[] PatternIdFields = ["surfaceForegroundPatternId", "surfaceBackgroundPatternId", "cutForegroundPatternId"];
    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    internal static bool ResolveSkipUnpaintableFaces(string faceFilter, bool? explicitFlag) =>
        explicitFlag ?? string.Equals(faceFilter, "all", StringComparison.Ordinal);

    internal static string BuildUnpaintableFaceMessage(long elementId, string faceFilter, int matchedFaces, int skippedUnpaintableFaces, bool sawInstanceGeometryOnly)
    {
        var hint = sawInstanceGeometryOnly
            ? " Unjoined FamilyInstance symbol geometry cannot be painted directly by Revit; call join_geometry with an adjacent concrete slab, column, or wall first."
            : " Try explicit outward planar face normals (faceFilter='normal') instead of unpaintable end-cap or non-planar faces.";
        return $"No paintable faces on element {elementId} matched faceFilter '{faceFilter}' ({matchedFaces} matched, {skippedUnpaintableFaces} rejected by Revit).{hint}";
    }

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "paint_face":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementId", "action", "materialId", "faceFilter", "normal", "angleToleranceDegrees", "skipUnpaintableFaces"]);
                RequireIdOrRef(op, "elementId");
                var action = JsonDefaults.String(op, "action") ?? "paint";
                if (action is not ("paint" or "remove"))
                    throw Invalid("paint_face action must be 'paint' or 'remove'.");
                if (action == "paint") RequireIdOrRef(op, "materialId");
                var filter = JsonDefaults.String(op, "faceFilter") ?? "exterior";
                if (!FaceFilters.Contains(filter, StringComparer.Ordinal))
                    throw Invalid("paint_face faceFilter must be exterior, interior, top, bottom, all, or normal.");
                if (filter == "normal") ValidateDirection(op, "normal");
                if (op.TryGetProperty("angleToleranceDegrees", out _))
                {
                    var tol = PlanRules.Number(op, "angleToleranceDegrees");
                    if (tol < 0.1 || tol > 60.0) throw Invalid("paint_face angleToleranceDegrees must be in [0.1, 60].");
                }
                if (op.TryGetProperty("skipUnpaintableFaces", out var skipEl) && skipEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("paint_face skipUnpaintableFaces must be a boolean.");
                break;

            case "create_fill_pattern":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "name", "target", "gridSpacingMm", "angleDegrees"]);
                var name = JsonDefaults.String(op, "name");
                if (string.IsNullOrWhiteSpace(name) || name.Length > 120 || name.Trim() != name || name.Any(char.IsControl))
                    throw Invalid("create_fill_pattern name must be 1..120 characters without controls or surrounding whitespace.");
                if (JsonDefaults.String(op, "target") is not ("Model" or "Drafting"))
                    throw Invalid("create_fill_pattern target must be Model or Drafting.");
                if (PlanRules.Number(op, "gridSpacingMm") is < 0.5 or > 5000.0)
                    throw Invalid("create_fill_pattern gridSpacingMm must be in [0.5, 5000].");
                if (op.TryGetProperty("angleDegrees", out _) && Math.Abs(PlanRules.Number(op, "angleDegrees")) > 360.0)
                    throw Invalid("create_fill_pattern angleDegrees must be in [-360, 360].");
                break;

            case "set_material_appearance":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "materialId", "color", "transparency", "shininess", "smoothness", "surfacePatternColor", "cutPatternColor", "surfaceForegroundPatternId", "surfaceBackgroundPatternId", "cutForegroundPatternId", "surfacePatternSpec", "syncAppearanceAsset", "sourceAppearanceAssetId"]);
                RequireIdOrRef(op, "materialId");
                if (op.TryGetProperty("color", out var c)) ValidateColor(c, "color");
                if (op.TryGetProperty("surfacePatternColor", out var sc)) ValidateColor(sc, "surfacePatternColor");
                if (op.TryGetProperty("cutPatternColor", out var cc)) ValidateColor(cc, "cutPatternColor");
                if (op.TryGetProperty("transparency", out _)) ValidateIntRange(op, "transparency", 0, 100);
                if (op.TryGetProperty("shininess", out _)) ValidateIntRange(op, "shininess", 0, 128);
                if (op.TryGetProperty("smoothness", out _)) ValidateIntRange(op, "smoothness", 0, 100);
                foreach (var field in PatternIdFields)
                    if (op.TryGetProperty(field, out var pattern) && !(pattern.ValueKind == JsonValueKind.Number &&
                        pattern.TryGetInt64(out var id) && id == -1)) RequireIdOrRef(op, field);
                if (op.TryGetProperty("surfacePatternSpec", out var spec))
                {
                    if (op.TryGetProperty("surfaceForegroundPatternId", out _))
                        throw Invalid("set_material_appearance cannot combine surfaceForegroundPatternId and surfacePatternSpec.");
                    ValidateSurfacePatternSpec(spec);
                }
                if (op.TryGetProperty("syncAppearanceAsset", out var sync) && sync.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("set_material_appearance syncAppearanceAsset must be a boolean.");
                if (op.TryGetProperty("sourceAppearanceAssetId", out _)) RequireIdOrRef(op, "sourceAppearanceAssetId");
                break;

            case "set_compound_layer_width":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "typeId", "layerIndex", "widthMm"]);
                RequireIdOrRef(op, "typeId");
                ValidateIntRange(op, "layerIndex", 0, 64);
                var widthMm = PlanRules.Number(op, "widthMm");
                if (widthMm <= 0 || widthMm > 5000)
                    throw Invalid("set_compound_layer_width widthMm must be in (0, 5000].");
                break;

            case "set_compound_layers":
                ValidateCompoundLayers(op);
                break;

            case "create_direct_shape":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "category", "name", "boundary", "extrusionDirection", "extrusionDepthMm", "materialId"]);
                if (string.IsNullOrWhiteSpace(JsonDefaults.String(op, "category")))
                    throw Invalid("create_direct_shape requires category (e.g. OST_GenericModel).");
                ValidatePolygon(op, "boundary", requireZ: true, minCount: 3, maxCount: 256);
                var depth = PlanRules.Number(op, "extrusionDepthMm");
                if (depth < 1.0 || depth > 1e6)
                    throw Invalid("create_direct_shape extrusionDepthMm must be in [1, 1000000].");
                if (op.TryGetProperty("extrusionDirection", out _)) ValidateDirection(op, "extrusionDirection");
                if (op.TryGetProperty("materialId", out _)) RequireIdOrRef(op, "materialId");
                break;

            case "edit_slab_shape":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementId", "reset", "points", "matchToleranceMm"]);
                RequireIdOrRef(op, "elementId");
                var hasReset = op.TryGetProperty("reset", out var resetEl);
                if (hasReset && resetEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("edit_slab_shape reset must be a boolean.");
                var hasPoints = op.TryGetProperty("points", out var ptsEl);
                if (!hasReset && !hasPoints)
                    throw Invalid("edit_slab_shape requires reset and/or points.");
                if (hasPoints)
                {
                    if (ptsEl.ValueKind != JsonValueKind.Array) throw Invalid("edit_slab_shape points must be an array.");
                    var cnt = 0;
                    foreach (var p in ptsEl.EnumerateArray())
                    {
                        PlanRules.Point(p);
                        if (!JsonDefaults.Has(p, "zMm")) throw Invalid("Every edit_slab_shape point requires explicit zMm.");
                        cnt++;
                    }
                    if (cnt is < 1 or > 128) throw Invalid("edit_slab_shape points requires 1..128 points.");
                }
                if (op.TryGetProperty("matchToleranceMm", out _))
                {
                    var mt = PlanRules.Number(op, "matchToleranceMm");
                    if (mt < 1 || mt > 1000) throw Invalid("edit_slab_shape matchToleranceMm must be in [1, 1000].");
                }
                break;

            case "create_toposolid":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "toposolidTypeId", "levelId", "boundary", "points"]);
                RequireIdOrRef(op, "toposolidTypeId");
                RequireIdOrRef(op, "levelId");
                ValidatePolygon(op, "boundary", requireZ: false, minCount: 3, maxCount: 256);
                if (op.TryGetProperty("points", out var topoPts))
                {
                    if (topoPts.ValueKind != JsonValueKind.Array) throw Invalid("create_toposolid points must be an array.");
                    var cnt = 0;
                    foreach (var p in topoPts.EnumerateArray())
                    {
                        PlanRules.Point(p);
                        if (!JsonDefaults.Has(p, "zMm")) throw Invalid("Every create_toposolid elevation point requires explicit zMm.");
                        cnt++;
                    }
                    if (cnt > 500) throw Invalid("create_toposolid supports at most 500 explicit elevation points.");
                }
                break;

            case "create_room_separation":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "viewId", "path"]);
                RequireIdOrRef(op, "viewId");
                ValidatePath(op, "path", minCount: 2, maxCount: 128, requireZ: false);
                break;

            case "create_model_line":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "start", "end", "lineStyleId"]);
                ValidatePointObj(op, "start", requireZ: true);
                ValidatePointObj(op, "end", requireZ: true);
                var s = JsonDefaults.Get(op, "start"); var e = JsonDefaults.Get(op, "end");
                var len = Math.Sqrt(
                    Math.Pow(PlanRules.Number(e, "xMm") - PlanRules.Number(s, "xMm"), 2) +
                    Math.Pow(PlanRules.Number(e, "yMm") - PlanRules.Number(s, "yMm"), 2) +
                    Math.Pow(PlanRules.Number(e, "zMm") - PlanRules.Number(s, "zMm"), 2));
                if (len < 1.0) throw Invalid("create_model_line length must be at least 1 mm.");
                if (op.TryGetProperty("lineStyleId", out _)) RequireIdOrRef(op, "lineStyleId");
                break;

            case "create_filled_region":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "viewId", "filledRegionTypeId", "boundary"]);
                RequireIdOrRef(op, "viewId");
                RequireIdOrRef(op, "filledRegionTypeId");
                ValidatePolygon(op, "boundary", requireZ: false, minCount: 3, maxCount: 256);
                break;

            default:
                throw Invalid($"Unsupported surface/shape operation '{type}'.");
        }
    }

    private static void ValidateSurfacePatternSpec(JsonElement spec)
    {
        if (spec.ValueKind != JsonValueKind.Object)
            throw Invalid("surfacePatternSpec must be an object.");
        ValidateAllowed(spec, ["name", "target", "angleDegrees", "spacingMm", "crosshatch", "secondSpacingMm"]);
        var name = JsonDefaults.String(spec, "name");
        if (string.IsNullOrWhiteSpace(name) || name.Length > 120)
            throw Invalid("surfacePatternSpec.name must be a non-empty string (<= 120 chars).");
        var target = JsonDefaults.String(spec, "target") ?? "model";
        if (target is not ("model" or "drafting"))
            throw Invalid("surfacePatternSpec.target must be 'model' or 'drafting'.");
        var angle = spec.TryGetProperty("angleDegrees", out _) ? PlanRules.Number(spec, "angleDegrees") : 0.0;
        if (angle < -360.0 || angle > 360.0)
            throw Invalid("surfacePatternSpec.angleDegrees must be in [-360, 360].");
        var spacing = PlanRules.Number(spec, "spacingMm");
        if (spacing < 0.5 || spacing > 5000.0)
            throw Invalid("surfacePatternSpec.spacingMm must be in [0.5, 5000].");
        if (spec.TryGetProperty("crosshatch", out var ch) && ch.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("surfacePatternSpec.crosshatch must be a boolean.");
        if (spec.TryGetProperty("secondSpacingMm", out _))
        {
            var s2 = PlanRules.Number(spec, "secondSpacingMm");
            if (s2 < 0.5 || s2 > 5000.0)
                throw Invalid("surfacePatternSpec.secondSpacingMm must be in [0.5, 5000].");
        }
    }

    private static void ValidateAllowed(JsonElement op, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in op.EnumerateObject())
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
    }

    private static readonly string[] ValidLayerFunctions =
        ["Structure", "Substrate", "ThermalAir", "Membrane", "Finish1", "Finish2"];

    private static void ValidateCompoundLayers(JsonElement op)
    {
        ValidateAllowed(op, ["operationType", "id", "dependencies", "typeId", "layers"]);
        RequireIdOrRef(op, "typeId");
        if (!op.TryGetProperty("layers", out var layersEl) || layersEl.ValueKind != JsonValueKind.Array)
            throw Invalid("set_compound_layers requires a layers array of 1..20 layer objects.");

        var layerList = layersEl.EnumerateArray().ToList();
        if (layerList.Count is < 1 or > 20)
            throw Invalid("set_compound_layers requires 1..20 layers.");

        var coreIndices = new List<int>();
        for (var i = 0; i < layerList.Count; i++)
        {
            var layer = layerList[i];
            if (layer.ValueKind != JsonValueKind.Object)
                throw Invalid($"set_compound_layers layers[{i}] must be an object.");
            ValidateAllowed(layer, ["function", "widthMm", "materialId", "isCore"]);
            var fn = JsonDefaults.String(layer, "function");
            if (fn is null || !ValidLayerFunctions.Contains(fn, StringComparer.Ordinal))
                throw Invalid($"set_compound_layers layers[{i}].function must be one of: {string.Join(", ", ValidLayerFunctions)}.");
            var w = PlanRules.Number(layer, "widthMm");
            if (fn == "Membrane")
            {
                if (w != 0) throw Invalid($"set_compound_layers Membrane layers[{i}].widthMm must be 0.");
            }
            else if (w <= 0 || w > 5000)
            {
                throw Invalid($"set_compound_layers layers[{i}].widthMm must be in (0, 5000].");
            }
            if (layer.TryGetProperty("materialId", out var mEl) && mEl.ValueKind != JsonValueKind.Null)
                RequireIdOrRef(layer, "materialId");
            if (layer.TryGetProperty("isCore", out var cEl))
            {
                if (cEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid($"set_compound_layers layers[{i}].isCore must be a boolean.");
                if (cEl.GetBoolean()) coreIndices.Add(i);
            }
        }
        if (coreIndices.Count > 1)
        {
            for (var k = 1; k < coreIndices.Count; k++)
                if (coreIndices[k] != coreIndices[k - 1] + 1)
                    throw Invalid("set_compound_layers isCore layers must form a single contiguous range.");
        }
    }

    private static void RequireIdOrRef(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var val)) throw Invalid($"{field} is required.");
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id is > 0 and <= 9007199254740991) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }

    private static void ValidateColor(JsonElement col, string field)
    {
        if (col.ValueKind != JsonValueKind.Object) throw Invalid($"{field} must be an RGB object.");
        ValidateIntRange(col, "red", 0, 255);
        ValidateIntRange(col, "green", 0, 255);
        ValidateIntRange(col, "blue", 0, 255);
    }

    private static void ValidateIntRange(JsonElement obj, string field, int min, int max)
    {
        if (!obj.TryGetProperty(field, out var el) || el.ValueKind != JsonValueKind.Number || !el.TryGetInt32(out var v) || v < min || v > max)
            throw Invalid($"{field} must be an integer in [{min}, {max}].");
    }

    private static void ValidateDirection(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var dir) || dir.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} direction object with x, y, z is required.");
        var x = PlanRules.Number(dir, "x");
        var y = PlanRules.Number(dir, "y");
        var z = PlanRules.Number(dir, "z");
        if (Math.Sqrt(x * x + y * y + z * z) < 1e-6) throw Invalid($"{field} must be non-zero.");
    }

    private static void ValidatePointObj(JsonElement op, string field, bool requireZ)
    {
        if (!op.TryGetProperty(field, out var pt) || pt.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} point is required.");
        PlanRules.Point(pt);
        if (requireZ && !JsonDefaults.Has(pt, "zMm")) throw Invalid($"{field} requires explicit zMm.");
    }

    private static void ValidatePolygon(JsonElement op, string field, bool requireZ, int minCount, int maxCount)
    {
        if (!op.TryGetProperty(field, out var arr) || arr.ValueKind != JsonValueKind.Array)
            throw Invalid($"{field} must be an array of {minCount}..{maxCount} points.");
        var pts = new List<(double X, double Y, double Z)>();
        foreach (var p in arr.EnumerateArray())
        {
            PlanRules.Point(p);
            if (requireZ && !JsonDefaults.Has(p, "zMm")) throw Invalid($"Every {field} point requires explicit zMm.");
            pts.Add((PlanRules.Number(p, "xMm"), PlanRules.Number(p, "yMm"), JsonDefaults.Double(p, "zMm") ?? 0));
        }
        if (pts.Count < minCount || pts.Count > maxCount)
            throw Invalid($"{field} requires {minCount}..{maxCount} points.");
        if (pts.Count > minCount && Math.Sqrt(Math.Pow(pts[0].X - pts[^1].X, 2) + Math.Pow(pts[0].Y - pts[^1].Y, 2) + Math.Pow(pts[0].Z - pts[^1].Z, 2)) <= 0.01)
            pts.RemoveAt(pts.Count - 1);
        if (pts.Count < minCount) throw Invalid($"{field} requires at least {minCount} distinct vertices.");
        for (var i = 0; i < pts.Count; i++)
        {
            var a = pts[i]; var b = pts[(i + 1) % pts.Count];
            if (Math.Sqrt(Math.Pow(b.X - a.X, 2) + Math.Pow(b.Y - a.Y, 2) + Math.Pow(b.Z - a.Z, 2)) < 1.0)
                throw Invalid($"{field} edge {i} is shorter than 1 mm.");
        }
    }

    private static void ValidatePath(JsonElement op, string field, int minCount, int maxCount, bool requireZ)
    {
        if (!op.TryGetProperty(field, out var arr) || arr.ValueKind != JsonValueKind.Array)
            throw Invalid($"{field} must be an array of {minCount}..{maxCount} points.");
        var pts = new List<(double X, double Y)>();
        foreach (var p in arr.EnumerateArray())
        {
            PlanRules.Point(p);
            if (requireZ && !JsonDefaults.Has(p, "zMm")) throw Invalid($"Every {field} point requires explicit zMm.");
            pts.Add((PlanRules.Number(p, "xMm"), PlanRules.Number(p, "yMm")));
        }
        if (pts.Count < minCount || pts.Count > maxCount)
            throw Invalid($"{field} requires {minCount}..{maxCount} points.");
        for (var i = 0; i < pts.Count - 1; i++)
        {
            if (Math.Sqrt(Math.Pow(pts[i + 1].X - pts[i].X, 2) + Math.Pow(pts[i + 1].Y - pts[i].Y, 2)) < 1.0)
                throw Invalid($"{field} segment {i} is shorter than 1 mm.");
        }
    }
}
