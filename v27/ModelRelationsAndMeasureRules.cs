using System.Text.Json;

namespace RevitAutoV27;

// Pure validation & geometric helper rules for revit.geometry.inspect (relations + precision measure).
// Zero Revit API dependencies so CoreTests runs offline.
internal static class ModelRelationsAndMeasureRules
{
    internal const string Feature = "model-relations-measure-v1";
    internal const int MaxRelationElements = 50;
    internal const int MaxMeasureElements = 100;
    internal const double MaxNearRadiusMm = 5000.0;
    internal const int MaxNearPerElement = 50;

    internal sealed record Request(
        string Mode,
        long[] ElementIds,
        double NearRadiusMm,
        int MaxNearPerElement,
        bool IncludeFaceNormals);

    internal static Request Parse(JsonElement input)
    {
        var mode = (JsonDefaults.String(input, "mode") ?? "").Trim().ToLowerInvariant();
        if (mode is not ("relations" or "measure"))
            throw new BridgeException("invalid_geometry_inspect_mode", "mode must be 'relations' or 'measure'.");

        if (!input.TryGetProperty("elementIds", out var idsEl) || idsEl.ValueKind != JsonValueKind.Array)
            throw new BridgeException("invalid_element_ids", "elementIds must be a non-empty array of positive element IDs.");

        var maxCount = mode == "relations" ? MaxRelationElements : MaxMeasureElements;
        var ids = new List<long>();
        var seen = new HashSet<long>();
        foreach (var item in idsEl.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Number || !item.TryGetInt64(out var id) || id <= 0)
                throw new BridgeException("invalid_element_ids", "Each elementId must be a positive integer.");
            if (seen.Add(id)) ids.Add(id);
            if (ids.Count > maxCount)
                throw new BridgeException("invalid_element_ids", $"At most {maxCount} distinct elementIds are allowed for mode '{mode}'.");
        }
        if (ids.Count == 0)
            throw new BridgeException("invalid_element_ids", "Supply at least one positive elementId.");

        var radiusMm = 200.0;
        if (input.TryGetProperty("nearRadiusMm", out var radEl) && radEl.ValueKind != JsonValueKind.Null)
        {
            if (radEl.ValueKind != JsonValueKind.Number || !radEl.TryGetDouble(out radiusMm) ||
                !double.IsFinite(radiusMm) || radiusMm < 0 || radiusMm > MaxNearRadiusMm)
                throw new BridgeException("invalid_near_radius", $"nearRadiusMm must be between 0 and {MaxNearRadiusMm}.");
        }

        var maxNear = 20;
        if (input.TryGetProperty("maxNearPerElement", out var mnEl) && mnEl.ValueKind != JsonValueKind.Null)
        {
            if (mnEl.ValueKind != JsonValueKind.Number || !mnEl.TryGetInt32(out maxNear) ||
                maxNear < 1 || maxNear > MaxNearPerElement)
                throw new BridgeException("invalid_near_limit", $"maxNearPerElement must be between 1 and {MaxNearPerElement}.");
        }

        var includeNormals = true;
        if (input.TryGetProperty("includeFaceNormals", out var fnEl) && fnEl.ValueKind is JsonValueKind.True or JsonValueKind.False)
            includeNormals = fnEl.GetBoolean();

        return new Request(mode, ids.ToArray(), radiusMm, maxNear, includeNormals);
    }

    internal static double BoxGapMm(
        double minAx, double minAy, double minAz, double maxAx, double maxAy, double maxAz,
        double minBx, double minBy, double minBz, double maxBx, double maxBy, double maxBz)
    {
        double dx = Math.Max(0, Math.Max(minAx - maxBx, minBx - maxAx));
        double dy = Math.Max(0, Math.Max(minAy - maxBy, minBy - maxAy));
        double dz = Math.Max(0, Math.Max(minAz - maxBz, minBz - maxAz));
        return Math.Round(Math.Sqrt(dx * dx + dy * dy + dz * dz), 2);
    }
}
