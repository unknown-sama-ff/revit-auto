using System.Text.Json;

namespace RevitAutoV27;

internal static class MepCurveEndpointNudgeRules
{
    internal readonly record struct Vector(double X, double Y, double Z)
    {
        internal double Length => Math.Sqrt(X * X + Y * Y + Z * Z);
    }
    internal sealed record Input(long ElementId, int End, bool IsOffset, Vector Value, double MaxMm);
    internal static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static void Fields(JsonElement p, params string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (p.ValueKind != JsonValueKind.Object || p.EnumerateObject().Any(e => !allowed.Contains(e.Name) || !seen.Add(e.Name)))
            throw Invalid("Unexpected or duplicate endpoint nudge field.");
    }
    private static double Number(JsonElement p, string name) =>
        p.TryGetProperty(name, out var n) && n.ValueKind == JsonValueKind.Number && n.TryGetDouble(out var v) && double.IsFinite(v)
            ? v : throw Invalid($"Finite numeric {name} required.");
    internal static Input Parse(JsonElement p)
    {
        Fields(p, "operationType", "id", "dependencies", "elementId", "endpoint", "target", "offset", "maxDisplacementMm");
        if (!p.TryGetProperty("elementId", out var i) || i.ValueKind != JsonValueKind.Number || !i.TryGetInt64(out var id) || id is <= 0 or > 9007199254740991)
            throw Invalid("Positive safe integer elementId required.");
        var end = JsonDefaults.String(p, "endpoint") switch { "start" => 0, "end" => 1, _ => throw Invalid("endpoint must be start or end.") };
        var hasOffset = p.TryGetProperty("offset", out var offset);
        if (p.TryGetProperty("target", out var target) == hasOffset) throw Invalid("Provide exactly one target or offset.");
        var pt = hasOffset ? offset : target;
        Fields(pt, "xMm", "yMm", "zMm");
        var v = new Vector(Number(pt,"xMm"), Number(pt,"yMm"), Number(pt,"zMm"));
        var cap = p.TryGetProperty("maxDisplacementMm", out _) ? Number(p,"maxDisplacementMm") : 10;
        if (cap is <= 0 or > 50) throw Invalid("maxDisplacementMm must be positive and at most 50.");
        if (hasOffset) CheckDistance(v.Length, cap);
        return new(id, end, hasOffset, v, cap);
    }
    internal static void CheckDistance(double distance, double cap)
    {
        if (!double.IsFinite(distance) || distance <= 0 || distance > cap) throw Invalid("Requested displacement is zero or exceeds the reviewed limit.");
    }
    internal static void CheckReadback(double targetError, double farDrift, IEnumerable<string> before, IEnumerable<string> after)
    {
        if (!double.IsFinite(targetError) || targetError is < 0 or > .1 || !double.IsFinite(farDrift) || farDrift is < 0 or > .01 ||
            !new HashSet<string>(before, StringComparer.Ordinal).SetEquals(after))
            throw Invalid("Native endpoint target, far-end drift, or reciprocal peer set failed readback.");
    }
}