using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #39:
// configure_project_coordinates, create_model_group, place_model_group, purge_unused_elements.
internal static class ProjectCoordinationAndPurgeRules
{
    public const int MaxGroupElements = 500;
    public const int MaxPurgeDeleteCount = 500;

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "configure_project_coordinates":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "eastWestMm", "northSouthMm", "elevationMm", "angleToTrueNorthDeg"]);
                var hasAny = false;
                if (op.TryGetProperty("eastWestMm", out _)) { PlanRules.Number(op, "eastWestMm"); hasAny = true; }
                if (op.TryGetProperty("northSouthMm", out _)) { PlanRules.Number(op, "northSouthMm"); hasAny = true; }
                if (op.TryGetProperty("elevationMm", out _)) { PlanRules.Number(op, "elevationMm"); hasAny = true; }
                if (op.TryGetProperty("angleToTrueNorthDeg", out _))
                {
                    var deg = PlanRules.Number(op, "angleToTrueNorthDeg");
                    if (deg < -360.0 || deg > 360.0)
                        throw Invalid("configure_project_coordinates angleToTrueNorthDeg must be in [-360, 360].");
                    hasAny = true;
                }
                if (!hasAny)
                    throw Invalid("configure_project_coordinates requires at least one coordinate or angle field.");
                break;

            case "create_model_group":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementIds", "groupName"]);
                if (!op.TryGetProperty("elementIds", out var ids) || ids.ValueKind != JsonValueKind.Array)
                    throw Invalid("create_model_group requires elementIds array.");
                var count = 0;
                foreach (var item in ids.EnumerateArray())
                {
                    if (++count > MaxGroupElements)
                        throw Invalid($"create_model_group supports at most {MaxGroupElements} elements.");
                    RequireElementIdValue(item, "elementIds[]");
                }
                if (count < 1) throw Invalid("create_model_group requires at least 1 elementId.");
                if (op.TryGetProperty("groupName", out var gn) && (gn.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(gn.GetString()) || gn.GetString()!.Length > 80))
                    throw Invalid("create_model_group groupName must be a nonblank string (<=80 chars).");
                break;

            case "place_model_group":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "groupTypeId", "groupName", "point"]);
                var hasId = op.TryGetProperty("groupTypeId", out _);
                var hasName = op.TryGetProperty("groupName", out var gn2);
                if (hasId == hasName)
                    throw Invalid("place_model_group requires exactly one of groupTypeId or groupName.");
                if (hasId) RequireIdOrRef(op, "groupTypeId");
                if (hasName && (gn2.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(gn2.GetString())))
                    throw Invalid("place_model_group groupName must be a nonblank string.");
                if (!op.TryGetProperty("point", out var pt) || pt.ValueKind != JsonValueKind.Object)
                    throw Invalid("place_model_group requires point {xMm, yMm, zMm?}.");
                PlanRules.Number(pt, "xMm");
                PlanRules.Number(pt, "yMm");
                if (pt.TryGetProperty("zMm", out _)) PlanRules.Number(pt, "zMm");
                break;

            case "purge_unused_elements":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "dryRun", "maxDeleteCount", "categories"]);
                if (op.TryGetProperty("dryRun", out var dr) && dr.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("purge_unused_elements dryRun must be a boolean.");
                if (op.TryGetProperty("maxDeleteCount", out var mc))
                {
                    if (mc.ValueKind != JsonValueKind.Number || !mc.TryGetInt32(out var mv) || mv < 1 || mv > MaxPurgeDeleteCount)
                        throw Invalid($"purge_unused_elements maxDeleteCount must be an integer in [1, {MaxPurgeDeleteCount}].");
                }
                if (op.TryGetProperty("categories", out var cats))
                {
                    if (cats.ValueKind != JsonValueKind.Array) throw Invalid("purge_unused_elements categories must be an array.");
                    foreach (var c in cats.EnumerateArray())
                        if (c.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(c.GetString()))
                            throw Invalid("purge_unused_elements categories entries must be nonblank strings.");
                }
                break;

            default:
                throw Invalid($"Unsupported coordination/purge operation '{type}'.");
        }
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
        RequireElementIdValue(val, field);
    }

    private static void RequireElementIdValue(JsonElement val, string field)
    {
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }
}
