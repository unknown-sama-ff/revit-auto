using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal sealed record LinkTransformDiagnostics(
    bool IsFinite,
    bool IsConformal,
    bool IsMirrored,
    double Determinant,
    double Scale,
    double RotationDeg,
    ProjectPointMm OriginMm);

/// <summary>
/// Typed Revit coordinate-frame adapter separating Internal Origin, Project Base Point,
/// Survey Point, and Linked Model Transforms with conformal/mirror/finite validation.
/// </summary>
internal sealed class RevitCoordinateFrame
{
    public InternalPointFt ProjectBasePointInternalFt { get; }
    public InternalPointFt SurveyPointInternalFt { get; }
    public double TrueNorthAngleRad { get; }
    public double SharedEastWestFt { get; }
    public double SharedNorthSouthFt { get; }
    public double SharedElevationFt { get; }

    private RevitCoordinateFrame(
        InternalPointFt pbp,
        InternalPointFt survey,
        double trueNorthAngleRad,
        double ewFt,
        double nsFt,
        double elevFt)
    {
        ProjectBasePointInternalFt = pbp;
        SurveyPointInternalFt = survey;
        TrueNorthAngleRad = trueNorthAngleRad;
        SharedEastWestFt = ewFt;
        SharedNorthSouthFt = nsFt;
        SharedElevationFt = elevFt;
    }

    public static RevitCoordinateFrame FromDocument(Document doc)
    {
        var pbp = BasePoint.GetProjectBasePoint(doc)?.Position ?? XYZ.Zero;
        var sp = BasePoint.GetSurveyPoint(doc)?.Position ?? XYZ.Zero;
        var pos = doc.ActiveProjectLocation?.GetProjectPosition(XYZ.Zero);
        return new RevitCoordinateFrame(
            new InternalPointFt(pbp.X, pbp.Y, pbp.Z),
            new InternalPointFt(sp.X, sp.Y, sp.Z),
            pos is not null && double.IsFinite(pos.Angle) ? pos.Angle : 0.0,
            pos is not null && double.IsFinite(pos.EastWest) ? pos.EastWest : 0.0,
            pos is not null && double.IsFinite(pos.NorthSouth) ? pos.NorthSouth : 0.0,
            pos is not null && double.IsFinite(pos.Elevation) ? pos.Elevation : 0.0);
    }

    public static XYZ ToInternalXyz(ProjectPointMm pointMm, string label = "point")
    {
        CoordinateBoundsPolicy.RequireWithinRevitOriginLimitMm(pointMm.XMm, pointMm.YMm, pointMm.ZMm, label);
        return new XYZ(
            UnitUtils.ConvertToInternalUnits(pointMm.XMm, UnitTypeId.Millimeters),
            UnitUtils.ConvertToInternalUnits(pointMm.YMm, UnitTypeId.Millimeters),
            UnitUtils.ConvertToInternalUnits(pointMm.ZMm, UnitTypeId.Millimeters));
    }

    public static ProjectPointMm FromInternalXyz(XYZ xyz) => new(
        UnitUtils.ConvertFromInternalUnits(UnitMath.RequireFinite(xyz.X, "XYZ.X"), UnitTypeId.Millimeters),
        UnitUtils.ConvertFromInternalUnits(UnitMath.RequireFinite(xyz.Y, "XYZ.Y"), UnitTypeId.Millimeters),
        UnitUtils.ConvertFromInternalUnits(UnitMath.RequireFinite(xyz.Z, "XYZ.Z"), UnitTypeId.Millimeters));

    public SurveyPointMm InternalToSurveyMm(XYZ internalXyz)
    {
        var cos = Math.Cos(TrueNorthAngleRad);
        var sin = Math.Sin(TrueNorthAngleRad);
        var ewFt = SharedEastWestFt + internalXyz.X * cos - internalXyz.Y * sin;
        var nsFt = SharedNorthSouthFt + internalXyz.X * sin + internalXyz.Y * cos;
        var elFt = SharedElevationFt + internalXyz.Z;
        return new SurveyPointMm(
            UnitUtils.ConvertFromInternalUnits(ewFt, UnitTypeId.Millimeters),
            UnitUtils.ConvertFromInternalUnits(nsFt, UnitTypeId.Millimeters),
            UnitUtils.ConvertFromInternalUnits(elFt, UnitTypeId.Millimeters));
    }

    public static LinkTransformDiagnostics InspectLinkTransform(Transform xform, string linkName, bool rejectMirrored = false)
    {
        var bx = xform.BasisX;
        var by = xform.BasisY;
        var bz = xform.BasisZ;
        var o = xform.Origin;
        var finite =
            double.IsFinite(bx.X) && double.IsFinite(bx.Y) && double.IsFinite(bx.Z) &&
            double.IsFinite(by.X) && double.IsFinite(by.Y) && double.IsFinite(by.Z) &&
            double.IsFinite(bz.X) && double.IsFinite(bz.Y) && double.IsFinite(bz.Z) &&
            double.IsFinite(o.X) && double.IsFinite(o.Y) && double.IsFinite(o.Z);
        if (!finite)
            throw new BridgeException("invalid_link_transform", $"Linked model '{linkName}' has a non-finite transform matrix.");

        var det = bx.CrossProduct(by).DotProduct(bz);
        var isMirrored = det < -1e-9;
        var isConformal = xform.IsConformal;
        var scale = isConformal ? xform.Scale : bx.GetLength();
        if (rejectMirrored && isMirrored)
            throw new BridgeException("mirrored_link_transform_unsupported", $"Linked model '{linkName}' has a mirrored transform (determinant={det:F4}); explicit mirrored handling is required.");

        var rotDeg = Math.Round(Math.Atan2(bx.Y, bx.X) * 180.0 / Math.PI, 4);
        return new LinkTransformDiagnostics(
            IsFinite: true,
            IsConformal: isConformal,
            IsMirrored: isMirrored,
            Determinant: Math.Round(det, 6),
            Scale: Math.Round(scale, 6),
            RotationDeg: rotDeg,
            OriginMm: FromInternalXyz(o));
    }
}
