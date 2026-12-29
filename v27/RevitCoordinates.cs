namespace RevitAutoV27;

/// <summary>
/// Single source of truth for finite unit conversions and strongly typed coordinate frames.
/// Eliminates raw magic 304.8 / 3.2808 conversions and prevents mixing Internal Origin,
/// Project Base Point, Survey Point, Link Local, and CAD WCS coordinates.
/// </summary>
internal static class UnitMath
{
    public const double MillimetersPerFoot = 304.8;
    public const double FeetPerMillimeter = 1.0 / MillimetersPerFoot;
    public const double SquareMetersPerSquareFoot = 0.09290304;
    public const double CubicMetersPerCubicFoot = 0.028316846592;

    public static double RequireFinite(double value, string label) =>
        double.IsFinite(value)
            ? value
            : throw new BridgeException("non_finite_numeric_value", $"{label} must be finite (got {value}).");

    public static double MmToFeet(double mm, string label = "millimeters") =>
        RequireFinite(mm, label) * FeetPerMillimeter;

    public static double FeetToMm(double feet, string label = "feet") =>
        RequireFinite(feet, label) * MillimetersPerFoot;

    public static double SqFeetToSqMeters(double sqFeet, string label = "squareFeet") =>
        RequireFinite(sqFeet, label) * SquareMetersPerSquareFoot;

    public static double CuFeetToCuMeters(double cuFeet, string label = "cubicFeet") =>
        RequireFinite(cuFeet, label) * CubicMetersPerCubicFoot;
}

internal readonly record struct InternalFeet
{
    public double Value { get; }
    public InternalFeet(double value) => Value = UnitMath.RequireFinite(value, nameof(InternalFeet));
    public Millimeters ToMillimeters() => new(UnitMath.FeetToMm(Value));
    public static InternalFeet FromMillimeters(double mm) => new(UnitMath.MmToFeet(mm));
}

internal readonly record struct Millimeters
{
    public double Value { get; }
    public Millimeters(double value) => Value = UnitMath.RequireFinite(value, nameof(Millimeters));
    public InternalFeet ToInternalFeet() => new(UnitMath.MmToFeet(Value));
    public static Millimeters FromInternalFeet(double feet) => new(UnitMath.FeetToMm(feet));
}

internal readonly record struct InternalPointFt
{
    public double X { get; }
    public double Y { get; }
    public double Z { get; }
    public InternalPointFt(double x, double y, double z)
    {
        X = UnitMath.RequireFinite(x, "InternalPointFt.X");
        Y = UnitMath.RequireFinite(y, "InternalPointFt.Y");
        Z = UnitMath.RequireFinite(z, "InternalPointFt.Z");
    }
    public double DistanceFromOriginFt() => Math.Sqrt(X * X + Y * Y + Z * Z);
}

internal readonly record struct ProjectPointMm
{
    public double XMm { get; }
    public double YMm { get; }
    public double ZMm { get; }
    public ProjectPointMm(double xMm, double yMm, double zMm)
    {
        XMm = UnitMath.RequireFinite(xMm, "ProjectPointMm.XMm");
        YMm = UnitMath.RequireFinite(yMm, "ProjectPointMm.YMm");
        ZMm = UnitMath.RequireFinite(zMm, "ProjectPointMm.ZMm");
    }
}

internal readonly record struct SurveyPointMm
{
    public double EastWestMm { get; }
    public double NorthSouthMm { get; }
    public double ElevationMm { get; }
    public SurveyPointMm(double eastWestMm, double northSouthMm, double elevationMm)
    {
        EastWestMm = UnitMath.RequireFinite(eastWestMm, "SurveyPointMm.EastWestMm");
        NorthSouthMm = UnitMath.RequireFinite(northSouthMm, "SurveyPointMm.NorthSouthMm");
        ElevationMm = UnitMath.RequireFinite(elevationMm, "SurveyPointMm.ElevationMm");
    }
}

internal readonly record struct CadPointMm
{
    public double XMm { get; }
    public double YMm { get; }
    public double ZMm { get; }
    public CadPointMm(double xMm, double yMm, double zMm)
    {
        XMm = UnitMath.RequireFinite(xMm, "CadPointMm.XMm");
        YMm = UnitMath.RequireFinite(yMm, "CadPointMm.YMm");
        ZMm = UnitMath.RequireFinite(zMm, "CadPointMm.ZMm");
    }
}

internal enum CoordinateExtentStatus
{
    Safe,
    LargeCoordinateWarning,
    ExceedsRevitOriginLimit
}

/// <summary>
/// Autodesk Revit's geometry kernel degrades beyond 10 miles (~16.09 km) from Internal Origin
/// (20-mile total extent). Enforce explicit warnings above 1 km and hard rejection above 16 km.
/// </summary>
internal static class CoordinateBoundsPolicy
{
    public const double WarningRadiusMm = 1_000_000.0;   // 1 km
    public const double HardLimitRadiusMm = 16_000_000.0; // ~10 miles (Revit internal accuracy wall)

    public static CoordinateExtentStatus ClassifyDistanceMm(double xMm, double yMm, double zMm = 0)
    {
        UnitMath.RequireFinite(xMm, nameof(xMm));
        UnitMath.RequireFinite(yMm, nameof(yMm));
        UnitMath.RequireFinite(zMm, nameof(zMm));
        var r = Math.Sqrt(xMm * xMm + yMm * yMm + zMm * zMm);
        if (r > HardLimitRadiusMm) return CoordinateExtentStatus.ExceedsRevitOriginLimit;
        if (r > WarningRadiusMm) return CoordinateExtentStatus.LargeCoordinateWarning;
        return CoordinateExtentStatus.Safe;
    }

    public static void RequireWithinRevitOriginLimitMm(double xMm, double yMm, double zMm, string label)
    {
        var status = ClassifyDistanceMm(xMm, yMm, zMm);
        if (status == CoordinateExtentStatus.ExceedsRevitOriginLimit)
            throw new BridgeException(
                "coordinate_exceeds_revit_origin_limit",
                $"{label} ({xMm:F1}, {yMm:F1}, {zMm:F1} mm) exceeds Revit's 16 km (~10 mile) safe Internal Origin radius. Rebase CAD coordinates to Project Base Point before modeling.");
    }
}
