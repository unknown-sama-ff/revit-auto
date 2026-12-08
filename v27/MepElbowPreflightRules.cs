namespace RevitAutoV27;

internal static class MepElbowPreflightRules
{
    internal static double RequireLength(string segment, double lengthMm, double startMm, double endMm, double minimumMm)
    {
        if (string.IsNullOrWhiteSpace(segment) || !double.IsFinite(lengthMm) ||
            !double.IsFinite(startMm) || !double.IsFinite(endMm) || !double.IsFinite(minimumMm) ||
            lengthMm <= 0 || startMm < 0 || endMm < 0 || minimumMm <= 0)
            throw new BridgeException("elbow_takeout_unknown", "Invalid measured elbow takeout or segment length.");
        var remainingMm = lengthMm - startMm - endMm;
        if (remainingMm <= minimumMm)
            throw new BridgeException("elbow_segment_too_short",
                $"Straight segment '{segment}' is too short after both elbow takeouts.",
                new { segment, lengthMm, startTakeoutMm = startMm, endTakeoutMm = endMm, minimumMm, remainingMm });
        return remainingMm;
    }
}
