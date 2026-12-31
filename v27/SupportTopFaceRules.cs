namespace RevitAutoV27;
internal static class SupportTopFaceRules
{
    internal const double AreaTolMm2 = 0.1;
    internal static bool IsFullArea(double expected,double measured) =>
        double.IsFinite(expected) && expected > 0 && double.IsFinite(measured) && measured >= 0 && Math.Abs(expected-measured) <= AreaTolMm2;
}
