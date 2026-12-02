using System.Text.Json;

namespace RevitAutoV27;

internal static class ElementTransformRules
{
    public const int MaxElements = 200;
    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "move_elements":
            case "copy_elements":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementIds", "translation"]);
                ValidateElementIds(op);
                ValidateVectorMm(op, "translation", requireNonZero: true);
                break;
            case "rotate_elements":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementIds", "origin", "angleDegrees", "axis"]);
                ValidateElementIds(op);
                ValidatePoint3D(op, "origin", requireZ: false);
                var angle = PlanRules.Number(op, "angleDegrees");
                if (Math.Abs(angle) < 1e-6 || Math.Abs(angle) > 360.0)
                    throw Invalid("rotate_elements angleDegrees must be non-zero within [-360, 360].");
                if (op.TryGetProperty("axis", out _)) ValidateDirection(op, "axis");
                break;
            case "mirror_elements":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementIds", "planeOrigin", "planeNormal", "copy"]);
                ValidateElementIds(op);
                ValidatePoint3D(op, "planeOrigin", requireZ: false);
                ValidateDirection(op, "planeNormal");
                if (op.TryGetProperty("copy", out var copyEl) && copyEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("mirror_elements copy must be a boolean.");
                break;
            default:
                throw Invalid($"Unsupported transform operation '{type}'.");
        }
    }

    private static void ValidateAllowed(JsonElement op, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in op.EnumerateObject())
        {
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
        }
    }

    private static void ValidateElementIds(JsonElement op)
    {
        if (!op.TryGetProperty("elementIds", out var arr) || arr.ValueKind != JsonValueKind.Array)
            throw Invalid("elementIds must be a non-empty array of positive IDs or @references.");
        var count = 0;
        foreach (var item in arr.EnumerateArray())
        {
            count++;
            var ok = (item.ValueKind == JsonValueKind.Number && item.TryGetInt64(out var id) && id > 0) ||
                     (item.ValueKind == JsonValueKind.String && item.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
            if (!ok) throw Invalid("Every entry in elementIds must be a positive element ID or @reference.");
        }
        if (count is < 1 or > MaxElements)
            throw Invalid($"elementIds must contain 1..{MaxElements} entries.");
    }

    private static void ValidateVectorMm(JsonElement op, string field, bool requireNonZero)
    {
        if (!op.TryGetProperty(field, out var vec) || vec.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} object with xMm, yMm, zMm is required.");
        var x = PlanRules.Number(vec, "xMm");
        var y = PlanRules.Number(vec, "yMm");
        var z = JsonDefaults.Has(vec, "zMm") ? PlanRules.Number(vec, "zMm") : 0.0;
        if (requireNonZero && Math.Sqrt(x * x + y * y + z * z) < 0.01)
            throw Invalid($"{field} magnitude must be at least 0.01 mm.");
    }

    private static void ValidatePoint3D(JsonElement op, string field, bool requireZ)
    {
        if (!op.TryGetProperty(field, out var pt) || pt.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} point object is required.");
        PlanRules.Point(pt);
        if (requireZ && !JsonDefaults.Has(pt, "zMm"))
            throw Invalid($"{field} requires explicit zMm.");
    }

    private static void ValidateDirection(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var dir) || dir.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} direction object with x, y, z is required.");
        var x = PlanRules.Number(dir, "x");
        var y = PlanRules.Number(dir, "y");
        var z = PlanRules.Number(dir, "z");
        var mag = Math.Sqrt(x * x + y * y + z * z);
        if (!double.IsFinite(mag) || mag < 1e-6)
            throw Invalid($"{field} must be a non-zero direction vector.");
    }
}
