namespace RevitAutoV27;

// Native executors retain ownership of transactions and geometry audits.
internal static class CoordinationBatchRules
{
    internal static bool Clearance(double proposed, double configured) =>
        double.IsFinite(proposed) && double.IsFinite(configured) && proposed >= Math.Max(2200, configured);

    internal static bool CleanRoute(string? mode, double requested, double configured, int warnings) =>
        mode == "coordination" && warnings == 0 && Clearance(requested, configured);

    internal static bool StraightStock(double lengthMm) => double.IsFinite(lengthMm) && lengthMm >= 150;

    internal static bool BraceFits(double heightMm, double depthMm, double widthMm) =>
        double.IsFinite(heightMm) && double.IsFinite(depthMm) && double.IsFinite(widthMm) &&
        widthMm > 0 && widthMm <= depthMm && heightMm - depthMm >= 200;
}
