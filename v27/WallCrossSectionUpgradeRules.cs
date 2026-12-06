using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #42:
// configure_wall_cross_section (slanted/tapered walls) and set_coreless_compound_layers (Revit 2026+ coreless walls).
internal static class WallCrossSectionUpgradeRules
{
    public static readonly string[] CrossSections = ["Vertical", "Slanted", "Tapered"];
    public static readonly string[] LayerFunctions = ["Structure", "Substrate", "ThermalAir", "Membrane", "Finish1", "Finish2"];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "configure_wall_cross_section":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "wallId", "crossSection", "angleFromVerticalDeg", "exteriorAngleDeg", "interiorAngleDeg"]);
                RequireIdOrRef(op, "wallId");
                var cs = JsonDefaults.String(op, "crossSection");
                if (cs is null || !CrossSections.Contains(cs, StringComparer.Ordinal))
                    throw Invalid("configure_wall_cross_section crossSection must be 'Vertical', 'Slanted', or 'Tapered'.");
                if (op.TryGetProperty("angleFromVerticalDeg", out _)) ValidateAngle(op, "angleFromVerticalDeg");
                if (op.TryGetProperty("exteriorAngleDeg", out _)) ValidateAngle(op, "exteriorAngleDeg");
                if (op.TryGetProperty("interiorAngleDeg", out _)) ValidateAngle(op, "interiorAngleDeg");
                break;

            case "set_coreless_compound_layers":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "wallTypeId", "layers"]);
                RequireIdOrRef(op, "wallTypeId");
                if (!op.TryGetProperty("layers", out var layers) || layers.ValueKind != JsonValueKind.Array)
                    throw Invalid("set_coreless_compound_layers requires a layers array.");
                var count = 0;
                foreach (var l in layers.EnumerateArray())
                {
                    if (l.ValueKind != JsonValueKind.Object) throw Invalid("Each layer must be an object.");
                    var fn = JsonDefaults.String(l, "function");
                    if (fn is null || !LayerFunctions.Contains(fn, StringComparer.Ordinal))
                        throw Invalid($"Invalid layer function '{fn}'.");
                    var w = PlanRules.Number(l, "widthMm");
                    if (w < 0.0 || w > 2000.0)
                        throw Invalid("Layer widthMm must be in [0, 2000].");
                    if (l.TryGetProperty("materialId", out _)) RequireIdOrRef(l, "materialId");
                    count++;
                }
                if (count < 1 || count > 20)
                    throw Invalid("set_coreless_compound_layers requires 1..20 layers.");
                break;

            default:
                throw Invalid($"Unsupported wall cross-section operation '{type}'.");
        }
    }

    private static void ValidateAngle(JsonElement op, string field)
    {
        var deg = PlanRules.Number(op, field);
        if (deg < -89.0 || deg > 89.0)
            throw Invalid($"{field} must be in [-89, 89] degrees.");
    }

    private static void ValidateAllowed(JsonElement obj, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in obj.EnumerateObject())
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
    }

    private static void RequireIdOrRef(JsonElement obj, string field)
    {
        if (!obj.TryGetProperty(field, out var val)) throw Invalid($"{field} is required.");
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }
}
