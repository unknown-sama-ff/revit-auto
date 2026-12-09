namespace RevitAutoV27;

internal static class LinkedVerticalProbeRules
{
    internal sealed record VerticalProbeRecord(
        long LinkedElementId,
        string? BuiltInCategory,
        string? CategoryName,
        string Status,
        string? Reason,
        double[][] ZSpansMm);

    internal sealed record VerticalProbeSummary(
        string SurfaceClassification,
        double? LowestSoffitZMm,
        double? HighestFloorTopZMm,
        int HitRecordCount,
        int UnknownRecordCount,
        bool IncludesStructuralFoundation);

    internal sealed record ClearanceEvaluation(
        double ElementBottomZMm,
        double FloorTopZMm,
        double NetClearanceMm,
        double MinClearanceMm,
        bool Passed,
        string FloorSourceCategory);

    internal static readonly HashSet<string> FloorSupportCategories = new(StringComparer.Ordinal)
    {
        "OST_Floors",
        "OST_StructuralFoundation"
    };

    internal static VerticalProbeSummary Summarize(
        IReadOnlyList<VerticalProbeRecord> records,
        double overlapToleranceMm = 1.0,
        double stepToleranceMm = 5.0)
    {
        if (records is null || records.Count == 0)
            return new("no_slab", null, null, 0, 0, false);
        if (!double.IsFinite(overlapToleranceMm) || overlapToleranceMm < 0 ||
            !double.IsFinite(stepToleranceMm) || stepToleranceMm < 0)
            throw new BridgeException("invalid_linked_vertical_probe", "Probe classification tolerances must be finite and non-negative.");

        var unknownCount = 0;
        var hitRecords = 0;
        var includesFoundation = false;
        var allSpans = new List<(long ElementId, string? BuiltInCategory, double BottomMm, double TopMm)>();

        foreach (var record in records)
        {
            if (string.Equals(record.BuiltInCategory, "OST_StructuralFoundation", StringComparison.Ordinal))
                includesFoundation = true;

            if (!string.Equals(record.Status, "known", StringComparison.Ordinal))
            {
                unknownCount++;
                continue;
            }

            if (record.ZSpansMm is null || record.ZSpansMm.Length == 0)
                continue;

            var validForRecord = 0;
            foreach (var span in record.ZSpansMm)
            {
                if (span is null || span.Length != 2 || !double.IsFinite(span[0]) || !double.IsFinite(span[1]) || span[1] < span[0])
                    throw new BridgeException("invalid_linked_vertical_probe", "Probe Z span must be an ordered [minZMm, maxZMm] pair.");
                allSpans.Add((record.LinkedElementId, record.BuiltInCategory, span[0], span[1]));
                validForRecord++;
            }

            if (validForRecord > 0)
                hitRecords++;
        }

        if (allSpans.Count == 0)
        {
            return new(unknownCount > 0 ? "unknown" : "no_slab", null, null, 0, unknownCount, includesFoundation);
        }

        var ordered = allSpans.OrderBy(s => s.BottomMm).ThenBy(s => s.TopMm).ToArray();
        var lowestSoffit = ordered[0].BottomMm;
        var highestFloorTop = ordered.Max(s => s.TopMm);

        var hasOverlap = false;
        for (var i = 1; i < ordered.Length; i++)
        {
            if (ordered[i].BottomMm < ordered[i - 1].TopMm - overlapToleranceMm)
            {
                hasOverlap = true;
                break;
            }
        }

        string classification;
        if (unknownCount > 0)
            classification = "unknown";
        else if (hasOverlap)
            classification = "multi_solid_overlap";
        else if (ordered.Length == 1)
            classification = "unique_flat_soffit";
        else if (Math.Abs(ordered[^1].BottomMm - ordered[0].BottomMm) > stepToleranceMm)
            classification = "local_stepped_slab";
        else
            classification = "unique_flat_soffit";

        return new(classification, lowestSoffit, highestFloorTop, hitRecords, unknownCount, includesFoundation);
    }

    internal static ClearanceEvaluation EvaluateFloorClearance(
        double elementBottomZMm,
        IReadOnlyList<VerticalProbeRecord> floorCandidates,
        double minClearanceMm = 2200.0)
    {
        if (!double.IsFinite(elementBottomZMm) || !double.IsFinite(minClearanceMm) || minClearanceMm <= 0)
            throw new BridgeException("invalid_clearance_probe", "Element bottom Z and minimum clearance must be finite and positive.");

        var bestTop = double.NegativeInfinity;
        string? bestCategory = null;
        foreach (var record in floorCandidates ?? [])
        {
            if (!string.Equals(record.Status, "known", StringComparison.Ordinal))
                continue;
            if (record.BuiltInCategory is not null && !FloorSupportCategories.Contains(record.BuiltInCategory))
                continue;
            foreach (var span in record.ZSpansMm ?? [])
            {
                if (span is null || span.Length != 2 || !double.IsFinite(span[0]) || !double.IsFinite(span[1]))
                    continue;
                if (span[1] <= elementBottomZMm + 1.0 && span[1] > bestTop)
                {
                    bestTop = span[1];
                    bestCategory = record.BuiltInCategory ?? record.CategoryName ?? "unknown";
                }
            }
        }

        if (double.IsNegativeInfinity(bestTop) || bestCategory is null)
            throw new BridgeException("clearance_floor_not_found",
                "No verified OST_Floors or OST_StructuralFoundation surface was hit below the target element.");

        var netClearance = elementBottomZMm - bestTop;
        return new(elementBottomZMm, bestTop, netClearance, minClearanceMm, netClearance >= minClearanceMm, bestCategory);
    }
}
