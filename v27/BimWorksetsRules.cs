using System.Text.Json;

namespace RevitAutoV27;

internal static class BimWorksetsRules
{
    public static int WorksetId(JsonElement op)
    {
        if (!op.TryGetProperty("worksetId", out var value) || value.ValueKind != JsonValueKind.Number ||
            !value.TryGetInt32(out var id) || id < 0)
            throw new BridgeException("invalid_workset", "worksetId must be a nonnegative 32-bit integer.");
        return id;
    }

    public static string Name(JsonElement op)
    {
        if (!op.TryGetProperty("name", out var value) || value.ValueKind != JsonValueKind.String ||
            value.GetString() is not { Length: > 0 and <= 200 } name ||
            name.Trim() != name || name.Any(c => char.IsControl(c) || "{}[]|;<>?`~".Contains(c)))
            throw new BridgeException("invalid_workset_name", "name must contain 1 to 200 characters, without surrounding whitespace or Revit-prohibited characters.");
        return name;
    }

    public static long[] ElementIds(JsonElement op)
    {
        if (!op.TryGetProperty("elementIds", out var values) || values.ValueKind != JsonValueKind.Array ||
            values.GetArrayLength() is < 1 or > 1000)
            throw new BridgeException("invalid_workset_targets", "elementIds must list 1 to 1000 distinct positive element IDs.");
        var seen = new HashSet<long>();
        var ids = new List<long>();
        foreach (var value in values.EnumerateArray())
        {
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var id) ||
                id is < 1 or > 9007199254740991L || !seen.Add(id))
                throw new BridgeException("invalid_workset_targets", "elementIds must list distinct positive safe integers.");
            ids.Add(id);
        }
        return ids.ToArray();
    }
}
