using System.Text.Json;

namespace RevitAutoV27;

internal static class StructuralEndpointRules
{
    internal static bool IsAxialEdit(double startMm, double endMm, double startLateralMm, double endLateralMm, double remainingMm) =>
        double.IsFinite(startMm) && double.IsFinite(endMm) && double.IsFinite(startLateralMm) && double.IsFinite(endLateralMm) && double.IsFinite(remainingMm) &&
        startMm is >= 0 and <= 500 && endMm is >= 0 and <= 500 && Math.Max(startMm, endMm) > .001 &&
        startLateralMm is >= 0 and <= .001 && endLateralMm is >= 0 and <= .001 && remainingMm >= 1;
    internal static bool IsSeated(double nearMm, double farMm) =>
        double.IsFinite(nearMm) && double.IsFinite(farMm) && nearMm is >= -.1 and <= .1 && farMm - nearMm > .001;

    internal static BridgeException Invalid(string message) => new("invalid_structural_endpoint", message);
    internal static long Id(JsonElement p, string key) =>
        JsonDefaults.Int64(p, key) is long id && id is > 0 and <= 9007199254740991 ? id : throw Invalid($"Positive safe {key} required.");
    internal static void Fields(JsonElement p, params string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (p.ValueKind != JsonValueKind.Object || p.EnumerateObject().Any(el => !allowed.Contains(el.Name) || !seen.Add(el.Name)))
            throw Invalid("Unsupported or duplicate structural endpoint fields.");
    }
    internal static void ReadInput(JsonElement p)
    {
        Fields(p, "elementId", "startHostId", "endHostId", "documentIdentity", "expectedRevision");
        Id(p, "elementId"); Id(p, "startHostId"); Id(p, "endHostId");
    }
    internal static void Operation(JsonElement p)
    {
        Fields(p, "operationType", "id", "dependencies", "elementId", "startHostId", "endHostId", "start", "end", "obstacleIds");
        var member = Id(p, "elementId");
        if (Id(p, "startHostId") == member || Id(p, "endHostId") == member) throw Invalid("Member and hosts must differ.");
        foreach (var name in new[] { "start", "end" })
        {
            var point = JsonDefaults.Get(p, name);
            Fields(point, "xMm", "yMm", "zMm");
            foreach (var coordinate in new[] { "xMm", "yMm", "zMm" })
                if (JsonDefaults.Double(point, coordinate) is not double value || Math.Abs(value) > 1e8) throw Invalid("Coordinates must be finite millimeters.");
        }
        var list = JsonDefaults.Get(p, "obstacleIds");
        var seen = new HashSet<long>();
        if (list.ValueKind != JsonValueKind.Array || list.GetArrayLength() is < 1 or > 8 ||
            list.EnumerateArray().Any(x => x.ValueKind != JsonValueKind.Number || !x.TryGetInt64(out var id) ||
                id is <= 0 or > 9007199254740991 || id == member || !seen.Add(id)))
            throw Invalid("Supply 1..8 distinct reviewed obstacle IDs other than the member.");
    }
}
