using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #40:
// create_area_reinforcement, create_path_reinforcement, create_beam_system, create_structural_brace.
internal static class StructuralAdvancedRules
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "create_area_reinforcement":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "hostElementId", "boundary", "majorDirection", "areaTypeId", "rebarBarTypeId", "rebarHookTypeId"]);
                RequireIdOrRef(op, "hostElementId");
                ValidatePoints2D(op, "boundary", 3);
                if (op.TryGetProperty("majorDirection", out var md)) ValidateDirection2D(md, "majorDirection");
                if (op.TryGetProperty("areaTypeId", out _)) RequireIdOrRef(op, "areaTypeId");
                if (op.TryGetProperty("rebarBarTypeId", out _)) RequireIdOrRef(op, "rebarBarTypeId");
                if (op.TryGetProperty("rebarHookTypeId", out _)) RequireIdOrRef(op, "rebarHookTypeId");
                break;

            case "create_path_reinforcement":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "hostElementId", "path", "flip", "pathTypeId", "rebarBarTypeId", "startHookTypeId", "endHookTypeId"]);
                RequireIdOrRef(op, "hostElementId");
                ValidatePoints2D(op, "path", 2);
                if (op.TryGetProperty("flip", out var fl) && fl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("create_path_reinforcement flip must be a boolean.");
                if (op.TryGetProperty("pathTypeId", out _)) RequireIdOrRef(op, "pathTypeId");
                if (op.TryGetProperty("rebarBarTypeId", out _)) RequireIdOrRef(op, "rebarBarTypeId");
                if (op.TryGetProperty("startHookTypeId", out _)) RequireIdOrRef(op, "startHookTypeId");
                if (op.TryGetProperty("endHookTypeId", out _)) RequireIdOrRef(op, "endHookTypeId");
                break;

            case "create_beam_system":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "levelId", "boundary", "beamTypeId", "beamSystemTypeId", "direction", "spacingMm"]);
                RequireIdOrRef(op, "levelId");
                ValidatePoints2D(op, "boundary", 3);
                if (op.TryGetProperty("beamTypeId", out _)) RequireIdOrRef(op, "beamTypeId");
                if (op.TryGetProperty("beamSystemTypeId", out _)) RequireIdOrRef(op, "beamSystemTypeId");
                if (op.TryGetProperty("direction", out var dir)) ValidateDirection2D(dir, "direction");
                if (op.TryGetProperty("spacingMm", out _))
                {
                    var sp = PlanRules.Number(op, "spacingMm");
                    if (sp < 200.0 || sp > 20000.0)
                        throw Invalid("create_beam_system spacingMm must be in [200, 20000].");
                }
                break;

            case "create_structural_brace":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "levelId", "symbolId", "start", "end"]);
                RequireIdOrRef(op, "levelId");
                RequireIdOrRef(op, "symbolId");
                var s = RequirePoint3D(op, "start");
                var e = RequirePoint3D(op, "end");
                var dist = Math.Sqrt(Math.Pow(e.X - s.X, 2) + Math.Pow(e.Y - s.Y, 2) + Math.Pow(e.Z - s.Z, 2));
                if (dist < 100.0)
                    throw Invalid("create_structural_brace start and end must be at least 100 mm apart.");
                break;

            case "create_structural_truss":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "trussTypeId", "start", "end"]);
                RequireIdOrRef(op, "trussTypeId");
                var a = RequirePoint3D(op, "start");
                var b = RequirePoint3D(op, "end");
                if (a.Z != b.Z || Math.Sqrt(Math.Pow(b.X - a.X, 2) + Math.Pow(b.Y - a.Y, 2)) < 100.0)
                    throw Invalid("create_structural_truss requires a horizontal baseline at least 100 mm long.");
                break;

            default:
                throw Invalid($"Unsupported advanced structural operation '{type}'.");
        }
    }

    private static (double X, double Y, double Z) RequirePoint3D(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var pt) || pt.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} must be an object with xMm, yMm, zMm.");
        return (PlanRules.Number(pt, "xMm"), PlanRules.Number(pt, "yMm"), PlanRules.Number(pt, "zMm"));
    }

    private static void ValidatePoints2D(JsonElement op, string field, int minPts)
    {
        if (!op.TryGetProperty(field, out var arr) || arr.ValueKind != JsonValueKind.Array)
            throw Invalid($"{field} must be an array of points.");
        var count = 0;
        foreach (var p in arr.EnumerateArray())
        {
            if (p.ValueKind != JsonValueKind.Object) throw Invalid($"{field} entries must be objects.");
            PlanRules.Number(p, "xMm");
            PlanRules.Number(p, "yMm");
            count++;
        }
        if (count < minPts) throw Invalid($"{field} requires at least {minPts} points.");
    }

    private static void ValidateDirection2D(JsonElement obj, string field)
    {
        if (obj.ValueKind != JsonValueKind.Object) throw Invalid($"{field} must be an object with x and y.");
        var x = PlanRules.Number(obj, "x");
        var y = PlanRules.Number(obj, "y");
        if (Math.Sqrt(x * x + y * y) < 1e-6)
            throw Invalid($"{field} vector must be non-zero.");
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
