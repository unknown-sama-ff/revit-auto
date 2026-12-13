namespace RevitAutoV27;

internal static class Wave2HeatmapRules
{
    internal const string Feature = "coordination-compliance-wave2-v1";
    internal const int MaxProbePoints = 512;

    internal static string Band(double? netMm, bool measuredFinishedFloor, bool hasUnresolvedGeometry)
    {
        if (hasUnresolvedGeometry || netMm is not double n || !double.IsFinite(n) || n < 0) return "unknown";
        if (!measuredFinishedFloor) return "structural_reference";
        return n < 2200 ? "red" : n <= 2400 ? "yellow" : "green";
    }

    internal static string ClassifyGrid(double? measured, double lowerBoundMm, bool finished, bool hasMep, bool uncertain)
    {
        if(uncertain) return "geometry_review";
        if(!finished) return "structural_reference";
        if(!hasMep && (measured??lowerBoundMm)>=2200) return "no_mep";
        return Band(measured,finished,false);
    }
    internal static bool MatchesGrid(double coordMm) =>
        double.IsFinite(coordMm) && Math.Abs(coordMm) <= 1e7 &&
        Math.Abs((coordMm - 500) / 1000 - Math.Round((coordMm - 500) / 1000)) <= 1e-8;
}
