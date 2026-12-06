using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #37:
// create_extrusion_roof, create_roof_edge_element, create_shaft_opening, create_ramp.
internal static class RoofShaftRampRules
{
    public static readonly string[] RoofEdgeKinds = ["fascia", "gutter", "soffit"];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "create_extrusion_roof":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "levelId", "roofTypeId", "profile", "extrusionStartMm", "extrusionEndMm"]);
                RequireIdOrRef(op, "levelId");
                RequireIdOrRef(op, "roofTypeId");
                ValidateProfile3D(op, "profile", 2);
                var s = PlanRules.Number(op, "extrusionStartMm");
                var e = PlanRules.Number(op, "extrusionEndMm");
                if (Math.Abs(e - s) < 50.0)
                    throw Invalid("create_extrusion_roof requires |extrusionEndMm - extrusionStartMm| >= 50 mm.");
                break;

            case "create_roof_edge_element":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "kind", "roofId", "typeId", "levelId", "boundary"]);
                var kind = JsonDefaults.String(op, "kind");
                if (kind is null || !RoofEdgeKinds.Contains(kind, StringComparer.Ordinal))
                    throw Invalid("create_roof_edge_element kind must be 'fascia', 'gutter', or 'soffit'.");
                RequireIdOrRef(op, "typeId");
                if (kind is "fascia" or "gutter")
                {
                    RequireIdOrRef(op, "roofId");
                }
                else
                {
                    RequireIdOrRef(op, "levelId");
                    ValidatePolygon2D(op, "boundary");
                }
                break;

            case "create_shaft_opening":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "baseLevelId", "topLevelId", "boundary", "baseOffsetMm", "topOffsetMm"]);
                RequireIdOrRef(op, "baseLevelId");
                RequireIdOrRef(op, "topLevelId");
                ValidatePolygon2D(op, "boundary");
                if (op.TryGetProperty("baseOffsetMm", out _)) PlanRules.Number(op, "baseOffsetMm");
                if (op.TryGetProperty("topOffsetMm", out _)) PlanRules.Number(op, "topOffsetMm");
                break;

            case "create_ramp":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "levelId", "floorTypeId", "boundary", "startElevationMm", "endElevationMm", "slopeDirection"]);
                RequireIdOrRef(op, "levelId");
                if (op.TryGetProperty("floorTypeId", out _)) RequireIdOrRef(op, "floorTypeId");
                ValidatePolygon2D(op, "boundary");
                var z0 = PlanRules.Number(op, "startElevationMm");
                var z1 = PlanRules.Number(op, "endElevationMm");
                if (Math.Abs(z1 - z0) < 10.0)
                    throw Invalid("create_ramp requires |endElevationMm - startElevationMm| >= 10 mm.");
                if (op.TryGetProperty("slopeDirection", out var sd))
                {
                    if (sd.ValueKind != JsonValueKind.Object) throw Invalid("create_ramp slopeDirection must be an object.");
                    var dx = PlanRules.Number(sd, "x");
                    var dy = PlanRules.Number(sd, "y");
                    if (Math.Sqrt(dx * dx + dy * dy) < 1e-6)
                        throw Invalid("create_ramp slopeDirection vector must be non-zero.");
                }
                break;

            default:
                throw Invalid($"Unsupported roof/shaft/ramp operation '{type}'.");
        }
    }

    private static void ValidateProfile3D(JsonElement op, string field, int minPts)
    {
        if (!op.TryGetProperty(field, out var arr) || arr.ValueKind != JsonValueKind.Array)
            throw Invalid($"{field} must be an array of points.");
        var count = 0;
        foreach (var p in arr.EnumerateArray())
        {
            if (p.ValueKind != JsonValueKind.Object) throw Invalid($"{field} entries must be objects.");
            PlanRules.Number(p, "xMm");
            PlanRules.Number(p, "yMm");
            PlanRules.Number(p, "zMm");
            count++;
        }
        if (count < minPts) throw Invalid($"{field} requires at least {minPts} points.");
    }

    private static void ValidatePolygon2D(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var arr) || arr.ValueKind != JsonValueKind.Array)
            throw Invalid($"{field} must be an array of 2D points.");
        var count = 0;
        foreach (var p in arr.EnumerateArray())
        {
            if (p.ValueKind != JsonValueKind.Object) throw Invalid($"{field} entries must be objects.");
            PlanRules.Number(p, "xMm");
            PlanRules.Number(p, "yMm");
            count++;
        }
        if (count < 3) throw Invalid($"{field} requires at least 3 points.");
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
