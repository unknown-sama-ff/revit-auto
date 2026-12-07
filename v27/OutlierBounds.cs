namespace RevitAutoV27;

internal readonly record struct OutlierBounds(double MinX, double MinY, double MinZ, double MaxX, double MaxY, double MaxZ)
{
    internal static OutlierBounds Envelope(OutlierBounds[] boxes) => new(
        boxes.Min(b=>b.MinX),boxes.Min(b=>b.MinY),boxes.Min(b=>b.MinZ),
        boxes.Max(b=>b.MaxX),boxes.Max(b=>b.MaxY),boxes.Max(b=>b.MaxZ));
    private static double AxisGap(double aMin, double aMax, double bMin, double bMax) =>
        Math.Max(0, Math.Max(aMin-bMax, bMin-aMax));
    internal double PlanGap(OutlierBounds other)
    {
        var x = AxisGap(MinX, MaxX, other.MinX, other.MaxX);
        var y = AxisGap(MinY, MaxY, other.MinY, other.MaxY);
        return Math.Sqrt(x*x+y*y);
    }
    internal double VerticalGap(OutlierBounds other) => AxisGap(MinZ, MaxZ, other.MinZ, other.MaxZ);
    internal double Gap(OutlierBounds other)
    {
        double xy = PlanGap(other), z = VerticalGap(other);
        return Math.Sqrt(xy*xy+z*z);
    }
}
