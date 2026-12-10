using System.Text.Json;

namespace RevitAutoV27;

internal static class ViewCreationAndDisplayRules
{
    public static readonly string[] DisplayStyles = ["Wireframe", "HLR", "Shading", "ShadingWithEdges", "ConsistentColors", "Realistic"];
    public static readonly string[] DetailLevels = ["Coarse", "Medium", "Fine"];
    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "create_view_3d":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "name", "viewFamilyTypeId", "perspective", "camera", "sectionBox", "displayStyle", "detailLevel"]);
                if (string.IsNullOrWhiteSpace(JsonDefaults.String(op, "name")))
                    throw Invalid("create_view_3d requires a non-empty name.");
                if (op.TryGetProperty("viewFamilyTypeId", out _)) RequireIdOrRef(op, "viewFamilyTypeId");
                if (op.TryGetProperty("perspective", out var persp) && persp.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("create_view_3d perspective must be a boolean.");
                if (op.TryGetProperty("camera", out var cam)) ValidateCamera(cam);
                if (op.TryGetProperty("sectionBox", out var sb)) ValidateSectionBox(sb, allowNull: false);
                if (op.TryGetProperty("displayStyle", out _)) ValidateEnum(op, "displayStyle", DisplayStyles);
                if (op.TryGetProperty("detailLevel", out _)) ValidateEnum(op, "detailLevel", DetailLevels);
                break;

            case "create_view_section":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "name", "viewFamilyTypeId", "start", "end", "minZMm", "maxZMm", "depthMm", "scale"]);
                if (string.IsNullOrWhiteSpace(JsonDefaults.String(op, "name")))
                    throw Invalid("create_view_section requires a non-empty name.");
                if (op.TryGetProperty("viewFamilyTypeId", out _)) RequireIdOrRef(op, "viewFamilyTypeId");
                var start = RequirePoint(op, "start");
                var end = RequirePoint(op, "end");
                if (Math.Sqrt(Math.Pow(end.X - start.X, 2) + Math.Pow(end.Y - start.Y, 2)) < 10.0)
                    throw Invalid("create_view_section start..end length must be at least 10 mm.");
                var minZ = PlanRules.Number(op, "minZMm");
                var maxZ = PlanRules.Number(op, "maxZMm");
                if (maxZ - minZ < 10.0) throw Invalid("create_view_section maxZMm must be at least 10 mm above minZMm.");
                var depth = PlanRules.Number(op, "depthMm");
                if (depth < 10.0 || depth > 1e6) throw Invalid("create_view_section depthMm must be in [10, 1000000].");
                if (op.TryGetProperty("scale", out var scEl))
                {
                    if (scEl.ValueKind != JsonValueKind.Number || !scEl.TryGetInt32(out var sc) || sc < 1 || sc > 24000)
                        throw Invalid("create_view_section scale must be an integer in [1, 24000].");
                }
                break;

            case "set_view_display":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "viewId", "displayStyle", "detailLevel", "sectionBox", "hideElementIds", "unhideElementIds", "elementOverrides", "hideClutterCategories"]);
                RequireIdOrRef(op, "viewId");
                var anySetting = false;
                if (op.TryGetProperty("displayStyle", out _)) { ValidateEnum(op, "displayStyle", DisplayStyles); anySetting = true; }
                if (op.TryGetProperty("detailLevel", out _)) { ValidateEnum(op, "detailLevel", DetailLevels); anySetting = true; }
                if (op.TryGetProperty("sectionBox", out var sb2)) { ValidateSectionBox(sb2, allowNull: true); anySetting = true; }
                if (op.TryGetProperty("hideElementIds", out var hArr)) { ValidateIdArray(hArr, "hideElementIds"); anySetting = true; }
                if (op.TryGetProperty("unhideElementIds", out var uArr)) { ValidateIdArray(uArr, "unhideElementIds"); anySetting = true; }
                if (op.TryGetProperty("elementOverrides", out var ovArr)) { ValidateOverrides(ovArr); anySetting = true; }
                if (op.TryGetProperty("hideClutterCategories",out var clutter)){
                    if(clutter.ValueKind!=JsonValueKind.Array||clutter.GetArrayLength() is <1 or >2||
                       clutter.EnumerateArray().Any(x=>x.ValueKind!=JsonValueKind.String||x.GetString() is not ("OST_Sections" or "OST_CLines"))||
                       clutter.EnumerateArray().DistinctBy(x=>x.GetString()).Count()!=clutter.GetArrayLength())
                        throw Invalid("Expected distinct reviewed section-marker or reference-plane categories.");
                    anySetting=true;
                }
                if (!anySetting) throw Invalid("set_view_display requires at least one display, sectionBox, visibility, or override setting.");
                break;

            default:
                throw Invalid($"Unsupported view operation '{type}'.");
        }
    }

    private static void ValidateAllowed(JsonElement op, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in op.EnumerateObject())
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
    }

    private static void RequireIdOrRef(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var val)) throw Invalid($"{field} is required.");
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }

    private static void ValidateIdArray(JsonElement arr, string field)
    {
        if (arr.ValueKind != JsonValueKind.Array) throw Invalid($"{field} must be an array.");
        var cnt = 0;
        foreach (var el in arr.EnumerateArray())
        {
            var ok = (el.ValueKind == JsonValueKind.Number && el.TryGetInt64(out var id) && id > 0) ||
                     (el.ValueKind == JsonValueKind.String && el.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
            if (!ok) throw Invalid($"Every entry in {field} must be a positive ID or @reference.");
            cnt++;
        }
        if (cnt is < 1 or > 500) throw Invalid($"{field} requires 1..500 entries.");
    }

    private static void ValidateEnum(JsonElement op, string field, string[] valid)
    {
        var v = JsonDefaults.String(op, field);
        if (v is null || !valid.Contains(v, StringComparer.Ordinal))
            throw Invalid($"{field} must be one of: {string.Join(", ", valid)}.");
    }

    private static (double X, double Y) RequirePoint(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var pt) || pt.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} point is required.");
        PlanRules.Point(pt);
        return (PlanRules.Number(pt, "xMm"), PlanRules.Number(pt, "yMm"));
    }

    private static void ValidateCamera(JsonElement cam)
    {
        if (cam.ValueKind != JsonValueKind.Object) throw Invalid("camera must be an object with eye and target.");
        if (!cam.TryGetProperty("eye", out var eye) || !cam.TryGetProperty("target", out var target))
            throw Invalid("camera requires eye and target XYZ points.");
        PlanRules.Point(eye); PlanRules.Point(target);
        if (!JsonDefaults.Has(eye, "zMm") || !JsonDefaults.Has(target, "zMm"))
            throw Invalid("camera eye and target require explicit zMm.");
        var dist = Math.Sqrt(
            Math.Pow(PlanRules.Number(target, "xMm") - PlanRules.Number(eye, "xMm"), 2) +
            Math.Pow(PlanRules.Number(target, "yMm") - PlanRules.Number(eye, "yMm"), 2) +
            Math.Pow(PlanRules.Number(target, "zMm") - PlanRules.Number(eye, "zMm"), 2));
        if (dist < 10.0) throw Invalid("camera eye and target must be at least 10 mm apart.");
    }

    private static void ValidateSectionBox(JsonElement sb, bool allowNull)
    {
        if (sb.ValueKind == JsonValueKind.Null)
        {
            if (allowNull) return;
            throw Invalid("sectionBox cannot be null here.");
        }
        if (sb.ValueKind != JsonValueKind.Object || !sb.TryGetProperty("min", out var mn) || !sb.TryGetProperty("max", out var mx))
            throw Invalid("sectionBox requires min and max XYZ points.");
        PlanRules.Point(mn); PlanRules.Point(mx);
        if (!JsonDefaults.Has(mn, "zMm") || !JsonDefaults.Has(mx, "zMm"))
            throw Invalid("sectionBox min and max require explicit zMm.");
        if (PlanRules.Number(mx, "xMm") - PlanRules.Number(mn, "xMm") < 10 ||
            PlanRules.Number(mx, "yMm") - PlanRules.Number(mn, "yMm") < 10 ||
            PlanRules.Number(mx, "zMm") - PlanRules.Number(mn, "zMm") < 10)
            throw Invalid("sectionBox max must exceed min by at least 10 mm on every axis.");
    }

    private static void ValidateOverrides(JsonElement arr)
    {
        if (arr.ValueKind != JsonValueKind.Array) throw Invalid("elementOverrides must be an array.");
        var cnt = 0;
        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object) throw Invalid("Each elementOverride must be an object.");
            RequireIdOrRef(item, "elementId");
            if (item.TryGetProperty("surfaceColor", out var c))
            {
                if (c.ValueKind != JsonValueKind.Object) throw Invalid("surfaceColor must be an RGB object.");
                foreach (var ch in new[] { "red", "green", "blue" })
                    if (!c.TryGetProperty(ch, out var v) || v.ValueKind != JsonValueKind.Number || !v.TryGetInt32(out var iv) || iv < 0 || iv > 255)
                        throw Invalid($"surfaceColor.{ch} must be an integer in [0, 255].");
            }
            if (item.TryGetProperty("transparency", out var t) && (t.ValueKind != JsonValueKind.Number || !t.TryGetInt32(out var tv) || tv < 0 || tv > 100))
                throw Invalid("elementOverride transparency must be an integer in [0, 100].");
            if (item.TryGetProperty("halftone", out var ht) && ht.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw Invalid("elementOverride halftone must be a boolean.");
            if (item.TryGetProperty("reset", out var rs) && rs.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw Invalid("elementOverride reset must be a boolean.");
            cnt++;
        }
        if (cnt is < 1 or > 200) throw Invalid("elementOverrides requires 1..200 entries.");
    }
}
