using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #34:
// switch_join_order, unjoin_geometry, cut_geometry_void.
internal static class GeometryCutAndJoinRules
{
    public static readonly string[] CutModes = ["auto", "instance_void", "solid_solid"];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "switch_join_order":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "firstElementId", "secondElementId", "autoJoinIfNeeded"]);
                RequireIdOrRef(op, "firstElementId");
                RequireIdOrRef(op, "secondElementId");
                EnsureDistinct(op, "firstElementId", "secondElementId");
                if (op.TryGetProperty("autoJoinIfNeeded", out var aj) && aj.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("switch_join_order autoJoinIfNeeded must be a boolean.");
                break;

            case "unjoin_geometry":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "firstElementId", "secondElementId"]);
                RequireIdOrRef(op, "firstElementId");
                RequireIdOrRef(op, "secondElementId");
                EnsureDistinct(op, "firstElementId", "secondElementId");
                break;

            case "cut_geometry_void":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "hostElementId", "cutterElementId", "mode", "unbind"]);
                RequireIdOrRef(op, "hostElementId");
                RequireIdOrRef(op, "cutterElementId");
                EnsureDistinct(op, "hostElementId", "cutterElementId");
                if (op.TryGetProperty("mode", out _))
                {
                    var mode = JsonDefaults.String(op, "mode");
                    if (mode is null || !CutModes.Contains(mode, StringComparer.Ordinal))
                        throw Invalid("cut_geometry_void mode must be 'auto', 'instance_void', or 'solid_solid'.");
                }
                if (op.TryGetProperty("unbind", out var ub) && ub.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("cut_geometry_void unbind must be a boolean.");
                break;

            default:
                throw Invalid($"Unsupported geometry cut/join operation '{type}'.");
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
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }

    private static void EnsureDistinct(JsonElement obj, string a, string b)
    {
        var va = obj.GetProperty(a).GetRawText();
        var vb = obj.GetProperty(b).GetRawText();
        if (string.Equals(va, vb, StringComparison.Ordinal))
            throw Invalid($"{a} and {b} must refer to distinct elements.");
    }
}
