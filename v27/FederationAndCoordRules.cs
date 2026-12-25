using System.Text.Json;

namespace RevitAutoV27;

internal static class FederationAndCoordRules
{
    public const string Feature = "federation-and-coord-v1";
    public const string CopyFromLinkOperation = "copy_elements_from_link";

    public sealed record CopyFromLinkRequest(
        long LinkInstanceId,
        long[] SourceElementIds,
        bool ApplyLinkTransform);

    public sealed record LevelAlignmentFinding(
        string LevelName,
        double HostElevationMm,
        double LinkElevationMm,
        double DeltaMm,
        bool Aligned);

    public sealed record AccessCheckThresholds(
        double MinDoorClearWidthMm,
        double MaxRampSlopeRatio,
        double MinHeadroomMm);

    public sealed record AccessCheckFinding(
        long ElementId,
        string Category,
        string Rule,
        double MeasuredValue,
        double RequiredLimit,
        string Unit,
        bool Passed);

    public static CopyFromLinkRequest ParseCopyFromLink(JsonElement op)
    {
        if (op.ValueKind != JsonValueKind.Object)
            throw new BridgeException("invalid_copy_from_link", "copy_elements_from_link payload must be an object.");

        var linkId = JsonDefaults.Int64(op, "linkInstanceId");
        if (linkId is not > 0)
            throw new BridgeException("invalid_copy_from_link", "copy_elements_from_link requires a positive linkInstanceId.");

        var ids = new List<long>();
        foreach (var item in JsonDefaults.Array(op, "sourceElementIds"))
        {
            if (item.ValueKind != JsonValueKind.Number || !item.TryGetInt64(out var id) || id <= 0)
                throw new BridgeException("invalid_copy_from_link", "sourceElementIds must contain positive integer IDs.");
            if (!ids.Contains(id)) ids.Add(id);
        }
        if (ids.Count is 0 or > 200)
            throw new BridgeException("invalid_copy_from_link", "sourceElementIds must contain 1..200 unique element IDs.");

        var applyTransform = !op.TryGetProperty("applyLinkTransform", out var trProp) || trProp.ValueKind != JsonValueKind.False;
        return new CopyFromLinkRequest(linkId.Value, ids.ToArray(), applyTransform);
    }

    public static LevelAlignmentFinding[] CompareLevels(
        IReadOnlyList<(string Name, double ElevationMm)> hostLevels,
        IReadOnlyList<(string Name, double ElevationMm)> linkLevels,
        double toleranceMm = 1.0)
    {
        var hostMap = hostLevels
            .GroupBy(l => l.Name.Trim(), StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.First().ElevationMm, StringComparer.OrdinalIgnoreCase);

        var findings = new List<LevelAlignmentFinding>();
        foreach (var (name, linkElev) in linkLevels)
        {
            if (!hostMap.TryGetValue(name.Trim(), out var hostElev)) continue;
            var delta = linkElev - hostElev;
            findings.Add(new LevelAlignmentFinding(name, Math.Round(hostElev, 2), Math.Round(linkElev, 2), Math.Round(delta, 2), Math.Abs(delta) <= toleranceMm));
        }
        return findings.ToArray();
    }

    public static AccessCheckThresholds ParseAccessThresholds(JsonElement parameters)
    {
        var minDoor = parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("minDoorClearWidthMm", out var d) && d.ValueKind == JsonValueKind.Number
            ? d.GetDouble() : 800.0;
        var maxSlope = parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("maxRampSlopeRatio", out var s) && s.ValueKind == JsonValueKind.Number
            ? s.GetDouble() : 1.0 / 12.0;
        var minHeadroom = parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("minHeadroomMm", out var h) && h.ValueKind == JsonValueKind.Number
            ? h.GetDouble() : 2100.0;

        if (minDoor <= 0 || minDoor > 5000) throw new BridgeException("invalid_access_audit", "minDoorClearWidthMm must be in (0, 5000].");
        if (maxSlope <= 0 || maxSlope > 1) throw new BridgeException("invalid_access_audit", "maxRampSlopeRatio must be in (0, 1].");
        if (minHeadroom <= 0 || minHeadroom > 10000) throw new BridgeException("invalid_access_audit", "minHeadroomMm must be in (0, 10000].");
        return new AccessCheckThresholds(minDoor, maxSlope, minHeadroom);
    }

    public static AccessCheckFinding EvaluateDoorWidth(long id, double widthMm, double minClearWidthMm) =>
        new(id, "OST_Doors", "door_min_clear_width", Math.Round(widthMm, 2), minClearWidthMm, "mm", widthMm + 0.5 >= minClearWidthMm);
}
