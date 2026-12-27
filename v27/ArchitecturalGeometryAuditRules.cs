using System.Text.RegularExpressions;

namespace RevitAutoV27;

internal readonly record struct AuditWallGeometry(
    long ElementId, long BaseLevelId, double BaseZMm, double TopZMm, double ThicknessMm,
    double StartXMm, double StartYMm, double EndXMm, double EndYMm, string TypeName = "",
    bool IsCurtainWall = false, int CurtainPanelCount = 0, int CurtainMullionCount = 0,
    (double X, double Y, double NormalX, double NormalY)? ExteriorFace = null,
    bool? IsFacadeCandidate = null, bool IsInteriorFunction = false, bool IsFinishedExteriorType = false,
    long? RectangularStructuralTypeId = null);

internal readonly record struct CurtainWallAxisPoint(double XMm, double YMm, double ZMm);
internal sealed record CurtainWallAuditGeometry(
    long? BaseLevelId, double? BaseLevelElevationMm, double? HeightParameterMm, string? AxisCurveType,
    double? AxisLengthMm, CurtainWallAxisPoint? AxisStart, CurtainWallAxisPoint? AxisEnd);

internal readonly record struct AuditCurtainWall(
    long ElementId, string TypeName, int PanelCount, int MullionCount, CurtainWallAuditGeometry? Geometry = null,
    double? MeasuredHeightMm = null, double? MeasuredLengthMm = null);

internal readonly record struct AuditBeamGeometry(
    long ElementId, double StartXMm, double StartYMm, double EndXMm, double EndYMm,
    double ZMm, string TypeName = "");

internal readonly record struct UncoveredBeamFinding(
    long BeamId, double MidXMm, double MidYMm, double ZMm, string TypeName);

internal readonly record struct UncappedRooftopEnclosureFinding(
    long[] WallIds, double MinXMm, double MinYMm, double MaxXMm, double MaxYMm, double TopZMm);

internal readonly record struct ExteriorInteriorWallFinding(
    long WallId, string TypeName, double BaseZMm, double HeightMm, string Reason);

internal readonly record struct AuditHorizontalSurface(
    long ElementId, string Kind, long LevelId, double BaseZMm, double TopZMm,
    double MinXMm, double MinYMm, double MaxXMm, double MaxYMm,
    bool? IsStructural = null, string TypeName = "", double? NativeAreaM2 = null,
    string StructuralMaterialName = "", bool HasStructuralDeck = false);

internal readonly record struct AuditColumnGeometry(
    long ElementId, double BaseZMm, double TopZMm,
    double CenterXMm, double CenterYMm, double HalfWidthXMm, double HalfWidthYMm,
    (double NormalX, double NormalY)[]? PaintedFinishNormals = null);

internal readonly record struct AuditRailingSegment(double StartXMm, double StartYMm, double EndXMm, double EndYMm);

internal readonly record struct AuditStairOrRailingGeometry(
    long ElementId, string Category,
    double MinXMm, double MinYMm, double MinZMm,
    double MaxXMm, double MaxYMm, double MaxZMm,
    bool IsHostedOnStair = true, string TypeName = "",
    AuditRailingSegment[]? PathSegments = null);

internal readonly record struct AuditWallRoofPair(
    long WallId, long RoofId, bool IsJoined, double VerticalOverlapMm, double HorizontalOverlapMm);

internal readonly record struct RailingCurbMismatchFinding(
    long RailingId, long WallId, double RailingBaseZMm, double CurbTopZMm, double DeltaMm, string Reason);

internal readonly record struct UnjoinedWallRoofOverlapFinding(
    long WallId, long RoofId, double VerticalOverlapMm, double HorizontalOverlapMm);

internal readonly record struct AuditDoorGeometry(
    long ElementId, long HostWallId, double BaseZMm, double XMm, double YMm,
    string FamilyName = "", string TypeName = "", double WidthMm = 0);

internal readonly record struct AuditMaterialAppearance(
    long MaterialId, string Name, long AppearanceAssetId, int Red, int Green, int Blue, bool IsActiveInModel = true, bool HasGraphicsColor = true);

internal readonly record struct NonStructuralMainFloorFinding(
    long FloorId, long LevelId, string TypeName, double AreaM2, double TopZMm);

internal readonly record struct ExposedFacadeColumnFinding(
    long ColumnId, long WallId, string WallTypeName, double ProtrusionMm);

internal readonly record struct CurtainWallMissingMullionsFinding(
    long WallId, string TypeName, int PanelCount, int MullionCount, CurtainWallAuditGeometry? Geometry = null);

internal readonly record struct UndersizedGuardrailFinding(
    long RailingId, string TypeName, double BaseZMm, double TopZMm, double HeightAboveFloorMm);

internal readonly record struct WideSingleLeafDoorFinding(
    long DoorId, string FamilyName, string TypeName, double WidthMm);

internal readonly record struct MaterialAppearanceIssueFinding(
    long MaterialId, string MaterialName, string Reason, long? PeerMaterialId = null);

internal readonly record struct WallVerticalGapFinding(
    long WallId, string TargetKind, long TargetElementId,
    double WallTopZMm, double TargetUndersideZMm, double GapMm);

internal readonly record struct StairExceedsRoofFinding(
    long ElementId, string Category, long RoofId,
    double ElementMaxZMm, double HighestRoofTopZMm, double ProtrusionMm);

internal readonly record struct WallColumnGapFinding(
    long WallId, string Endpoint, long ColumnId, double GapMm);

internal readonly record struct RoofMissingParapetFinding(
    long RoofId, double RoofBaseZMm);

internal readonly record struct AuditStructuralMemberFamily(
    long ElementId, string Category, string FamilyName, string TypeName, bool HasConcreteStructuralMaterial = false);

internal readonly record struct StructuralFamilyMismatchFinding(
    long ElementId, string Category, string FamilyName, string TypeName, string Reason);

internal readonly record struct AuditOpeningGeometry(
    long ElementId, string Category, long HostWallId, double BaseZMm, double XMm, double YMm, double WidthMm,
    double HeightMm = 0, double? NominalWidthMm = null, double? NominalSillZMm = null, double? NominalHeadZMm = null);

internal readonly record struct FloatingHostedWallFinding(
    long WallId, int HostedOpeningCount, double LengthMm);

internal readonly record struct OpeningCollisionFinding(
    long OpeningId, string Category, long HostWallId, long ConflictElementId, string Reason, double OverlapMm, double? VerticalOverlapMm = null);

internal readonly record struct AuditStairRunMetric(
    long StairId, long RunId, double RunWidthMm, double TreadDepthMm);

internal readonly record struct IsolatedShortWallStubFinding(
    long WallId, double LengthMm, bool StartConnected, bool EndConnected);

internal readonly record struct CloseParallelWallFinding(
    long WallIdA, long WallIdB, double SpacingMm, double OverlapMm);

internal readonly record struct UndersizedStairFinding(
    long StairId, long RunId, double RunWidthMm, double TreadDepthMm, string Reason);

internal readonly record struct WallToWallEndpointGapFinding(
    long WallId, string Endpoint, long NearestWallId, double ClearGapMm);

internal readonly record struct BeamEndpointGapFinding(
    long BeamId, string Endpoint, string NearestTargetKind, long NearestTargetId, double ClearGapMm,
    string Evidence = "legacy_2d", double? SampledMaximumMm = null);

internal readonly record struct SteelPoint(double X, double Y, double Z)
{
    public static SteelPoint operator +(SteelPoint a, SteelPoint b) => new(a.X+b.X, a.Y+b.Y, a.Z+b.Z);
    public static SteelPoint operator -(SteelPoint a, SteelPoint b) => new(a.X-b.X, a.Y-b.Y, a.Z-b.Z);
    public static SteelPoint operator *(SteelPoint a, double k) => new(a.X*k, a.Y*k, a.Z*k);
    public double Dot(SteelPoint b) => X*b.X + Y*b.Y + Z*b.Z;
    public double Length => Math.Sqrt(Dot(this));
}
internal readonly record struct SteelDuplicateFinding(long ElementId, long OtherElementId,
    double? AxisOffsetMm, double? OverlapMm, string Evidence, double? AxisOverlapFraction = null);
internal readonly record struct SteelFragmentFinding(long ElementId, string Reason, double LengthMm);
internal readonly record struct SteelAuditUnknown(long ElementId, string Check, string Reason,
    string? Endpoint = null, long? TargetId = null, string? TargetKind = null,
    double? SampledMinimumMm = null, double? SampledMaximumMm = null,
    int? ProjectedPointCount = null, int? TipPointCount = null, string? ReasonCode = null);
internal readonly record struct SteelEndpointMeasurement(
    long ElementId, string Endpoint, string Result, string? ReasonCode,
    double TipMinZMm, double TipMaxZMm, double SolidInsetFromAxisMm,
    int TipPointCount, int ProjectedPointCount, long? TargetId, string? TargetKind,
    double? SampledMinimumMm, double? SampledMaximumMm);
internal readonly record struct FoundationHeadMeasurement(
    long ElementId, double CenterXMm, double CenterYMm, double TopZMm, double BottomZMm, double DiameterMm,
    int SampleCount, long[] ContactTargetIds, bool Incomplete);
internal readonly record struct SteelMemberProfile(long ElementId, long TypeId, string Category,
    string Role, string Material, string Family, string TypeName, double? BottomZMm, double? TopZMm,
    SteelPoint? LocalX, SteelPoint? LocalY, SteelPoint? LocalZ,
    long? StructuralMaterialId, string? StructuralMaterialName,
    double? StartCutbackMm, double? EndCutbackMm, SteelPoint? StartMm, SteelPoint? EndMm,
    double? CrossSectionRotationDegrees = null, int? NativeYJustification = null,
    int? NativeZJustification = null, bool? Mirrored = null, int FineSolidCount = 0,
    double? MinXMm = null, double? MaxXMm = null, double? MinYMm = null, double? MaxYMm = null);
internal readonly record struct SteelSpliceCandidate(long FirstId, long SecondId,
    double JointStationGapMm, double AxisLateralOffsetMm, double UndersideStepMm,
    double TopStepMm, string Evidence = "parallel_axis_and_fine_extents_verify_both_bearings");
internal readonly record struct SteelFrameDatumStepCandidate(long FirstId, long SecondId,
    string FirstFamily, string SecondFamily, string Category,
    double TopElevationStepMm, double TransverseSpanOverlapFraction, double AxisSeparationMm,
    string Evidence = "parallel_frame_top_extent_step_verify_matched_station");
internal sealed record SteelGeometryCoverage(
    int CandidateMemberCount, int CollectedMemberCount, int MemberLimit,
    int StructuralMemberCount, int ExaminedEndpointCount, int PairChecks,
    int BooleanChecks, int FaceProjections, string[] StopReasons);
internal sealed record SteelGeometryAudit(
    SteelDuplicateFinding[] DuplicateOrOverlappingBeams,
    SteelDuplicateFinding[] DuplicateOrOverlappingColumns,
    SteelFragmentFinding[] OrphanOrFragmentStructuralMembers,
    BeamEndpointGapFinding[] StructuralBeamEndpointGaps,
    SteelAuditUnknown[] Unknown,
    SteelMemberProfile[] Members,
    bool Truncated, SteelDuplicateFinding[]? DuplicateEnvelopeCandidates = null,
    SteelSpliceCandidate[]? SpliceAlignmentCandidates = null,
    SteelFrameDatumStepCandidate[]? FrameDatumStepCandidates = null,
    SteelGeometryCoverage? Coverage = null, BeamEndpointGapFinding[]? UnevenFaceContacts = null,
    SteelEndpointMeasurement[]? EndpointMeasurements = null,
    FoundationHeadMeasurement[]? FoundationHeads = null);

internal sealed record ArchitecturalGeometryAuditReport(
    int ScannedWallCount,
    int ScannedFloorCount,
    int ScannedRoofCount,
    int ScannedColumnCount,
    int ScannedStairCount,
    int ScannedRailingCount,
    int DoorCount,
    int WindowCount,
    WallVerticalGapFinding[] WallVerticalGaps,
    int WallVerticalGapTotalCount,
    StairExceedsRoofFinding[] StairsOrRailingsExceedingRoof,
    int StairsOrRailingsExceedingRoofTotalCount,
    WallColumnGapFinding[] WallColumnEndpointGaps,
    int WallColumnEndpointGapTotalCount,
    RoofMissingParapetFinding[] RoofsMissingParapets,
    int RoofsMissingParapetsTotalCount,
    int GroundFloorExteriorDoorCount,
    bool HasSiteGround,
    string[] OpeningWarnings,
    string[] EnvelopeAndSiteWarnings,
    StructuralFamilyMismatchFinding[] StructuralFamilyMismatches,
    int StructuralFamilyMismatchTotalCount,
    string[] StructuralFamilyWarnings,
    FloatingHostedWallFinding[] FloatingHostedWalls,
    int FloatingHostedWallTotalCount,
    OpeningCollisionFinding[] OpeningCollisions,
    int OpeningCollisionTotalCount,
    IsolatedShortWallStubFinding[] IsolatedShortWallStubs,
    int IsolatedShortWallStubTotalCount,
    CloseParallelWallFinding[] CloseParallelOverlappingWalls,
    int CloseParallelOverlappingWallTotalCount,
    UndersizedStairFinding[] UndersizedStairs,
    int UndersizedStairTotalCount,
    WallToWallEndpointGapFinding[] WallToWallEndpointGaps,
    int WallToWallEndpointGapTotalCount,
    UncoveredBeamFinding[] UncoveredStructuralBeams,
    int UncoveredStructuralBeamTotalCount,
    UncappedRooftopEnclosureFinding[] UncappedRooftopEnclosures,
    int UncappedRooftopEnclosureTotalCount,
    ExteriorInteriorWallFinding[] ExteriorInteriorPartitionWalls,
    int ExteriorInteriorPartitionWallTotalCount,
    bool HasIssues,
    int ScannedBeamCount = 0,
    BeamEndpointGapFinding[]? BeamEndpointGaps = null,
    int BeamEndpointGapTotalCount = 0,
    int ScannedFoundationCount = 0,
    int ScannedRoomCount = 0,
    int ScannedCurtainWallCount = 0,
    int ScannedCurtainMullionCount = 0,
    NonStructuralMainFloorFinding[]? NonStructuralMainFloors = null,
    int NonStructuralMainFloorTotalCount = 0,
    ExposedFacadeColumnFinding[]? ExposedFacadeColumns = null,
    int ExposedFacadeColumnTotalCount = 0,
    CurtainWallMissingMullionsFinding[]? CurtainWallsMissingMullions = null,
    int CurtainWallsMissingMullionsTotalCount = 0,
    UndersizedGuardrailFinding[]? UndersizedStandaloneGuardrails = null,
    int UndersizedStandaloneGuardrailTotalCount = 0,
    WideSingleLeafDoorFinding[]? WideSingleLeafDoors = null,
    int WideSingleLeafDoorTotalCount = 0,
    MaterialAppearanceIssueFinding[]? MaterialAppearanceIssues = null,
    int MaterialAppearanceIssueTotalCount = 0,
    RailingCurbMismatchFinding[]? RailingCurbMismatches = null,
    int RailingCurbMismatchTotalCount = 0,
    UnjoinedWallRoofOverlapFinding[]? UnjoinedWallRoofOverlaps = null,
    int UnjoinedWallRoofOverlapTotalCount = 0,
    SteelGeometryAudit? SteelGeometry = null);

// Pure geometric self-audit rules (zero Revit API dependencies; unit-tested in CoreTests).
internal static class ArchitecturalGeometryAuditRules
{
    // Necessary condition only. Coincident projected stations within the
    // axis tolerance cannot be separated by more than that on any one axis.
    internal static bool CanHaveCoincidentAxes(in SteelMemberProfile a, in SteelMemberProfile b)
    {
        if (a.StartMm is not {} p || a.EndMm is not {} q || b.StartMm is not {} r || b.EndMm is not {} s)
            return false;
        static bool Near(double x, double y, double z, double w) =>
            Math.Min(x, y) <= Math.Max(z, w) + 1 && Math.Min(z, w) <= Math.Max(x, y) + 1;
        return Near(p.X, q.X, r.X, s.X) && Near(p.Y, q.Y, r.Y, s.Y) && Near(p.Z, q.Z, r.Z, s.Z);
    }

    internal static (double OffsetMm, double OverlapMm) SteelAxisOverlap(
        SteelPoint a0, SteelPoint a1, SteelPoint b0, SteelPoint b1)
    {
        var a = a1-a0;
        var b = b1-b0;
        if (!double.IsFinite(a.Length) || !double.IsFinite(b.Length) || a.Length <= 1 || b.Length <= 1)
            return (double.PositiveInfinity, 0);
        var u = a*(1/a.Length);
        if (Math.Abs(u.Dot(b)*(1/b.Length)) < 0.9999) return (double.PositiveInfinity, 0);
        var p = b0-a0;
        var q = b1-a0;
        var pAlong = p.Dot(u); var qAlong = q.Dot(u);
        var lo = Math.Max(0, Math.Min(pAlong, qAlong));
        var hi = Math.Min(a.Length, Math.Max(pAlong, qAlong));
        if (hi <= lo) return (double.PositiveInfinity, 0);
        var startOffset = (p + b*((lo-pAlong)/(qAlong-pAlong)) - u*lo).Length;
        var endOffset = (p + b*((hi-pAlong)/(qAlong-pAlong)) - u*hi).Length;
        return (Math.Max(startOffset, endOffset), hi-lo);
    }

    // Screening only. LocationCurve Z may be a justification datum rather than the bearing face.
    // Compare adjacent ends, not overlapping parallel runs. Use projected stations in either direction.
    // Supports horizontal members (fine extents) and gently sloped members (facing endpoint Z, <= ~0.286 deg).
    internal static SteelSpliceCandidate? ScreenSteelSplice(in SteelMemberProfile a, in SteelMemberProfile b)
    {
        if (a.Category != "Framing" || b.Category != "Framing" || a.Material != "Steel" || b.Material != "Steel" ||
            a.TypeId <= 0 || a.TypeId != b.TypeId || a.ElementId == b.ElementId ||
            a.FineSolidCount < 1 || b.FineSolidCount < 1 ||
            a.StartMm is not {} p || a.EndMm is not {} q || b.StartMm is not {} r || b.EndMm is not {} s ||
            a.BottomZMm is not double ab || b.BottomZMm is not double bb ||
            a.TopZMm is not double at || b.TopZMm is not double bt || !(at > ab && bt > bb)) return null;
        var u = q-p;
        var v = s-r;
        if (u.Length < 100 || v.Length < 100) return null;
        bool horizA = Math.Abs(u.Z) <= 0.1, horizB = Math.Abs(v.Z) <= 0.1;
        if ((!horizA && Math.Abs(u.Z) / u.Length > 0.005) || (!horizB && Math.Abs(v.Z) / v.Length > 0.005)) return null;
        var uXy = new SteelPoint(u.X, u.Y, 0);
        var vXy = new SteelPoint(v.X, v.Y, 0);
        if (uXy.Length < 100 || vXy.Length < 100) return null;
        var n = uXy * (1 / uXy.Length);
        var normal = new SteelPoint(-n.Y, n.X, 0);
        if (Math.Abs(vXy.Dot(normal)) > 0.1) return null;
        double x = (r-p).Dot(n), y = (s-p).Dot(n);
        double gap = Math.Max(Math.Min(x,y)-uXy.Dot(n), -Math.Max(x,y));
        double lateral = Math.Abs((r-p).Dot(normal));
        if (!(gap >= -1 && gap <= 25 && lateral <= 100)) return null;
        if (horizA && horizB)
        {
            double bottom = Math.Abs(ab-bb), top = Math.Abs(at-bt);
            double step = Math.Max(lateral, Math.Max(bottom,top));
            if (!(step > 1 && step <= 100)) return null;
            return new(a.ElementId,b.ElementId,gap,lateral,bottom,top);
        }
        // For gently sloped members (e.g., end-bay transition purlins), compare facing axis endpoints at the joint.
        var aEnd = Math.Abs(x) <= Math.Abs(x - uXy.Dot(n)) || Math.Abs(y) <= Math.Abs(y - uXy.Dot(n)) ? p : q;
        var bEnd = (r - aEnd).Length <= (s - aEnd).Length ? r : s;
        double zStep = Math.Abs(aEnd.Z - bEnd.Z);
        double slopedStep = Math.Max(lateral, zStep);
        if (!(slopedStep > 1 && slopedStep <= 100)) return null;
        return new(a.ElementId,b.ElementId,gap,lateral,zStep,zStep,"sloped_facing_endpoint_axis_step");
    }

    // Screens parallel primary steel/custom-family frame assemblies across bays (e.g., gable vs typical portal frames)
    // whose fine top extents diverge (1.5..100 mm). Handles user-authored RFA families whose StructuralMaterialType
    // is "Other" and StructuralType is "NonStructural". Excludes secondary purlins/tie-pipes (Framing span < 12000 mm)
    // and unrelated concrete members. Raw max Z can include ridge endplates/gussets; callers must confirm matched
    // transverse stations with solid probes before adjusting secondary purlins.
    internal static SteelFrameDatumStepCandidate[] ScreenSteelFrameDatumSteps(IReadOnlyList<SteelMemberProfile> profiles)
    {
        var results = new List<SteelFrameDatumStepCandidate>();
        static bool IsPrimarySteelOrCustomFrame(in SteelMemberProfile p) =>
            p.Material is "Steel" or "Other" or "unknown" &&
            p.FineSolidCount > 0 &&
            p.TopZMm is double tz && double.IsFinite(tz) &&
            p.MinXMm is double minX && p.MaxXMm is double maxX &&
            p.MinYMm is double minY && p.MaxYMm is double maxY &&
            maxX >= minX && maxY >= minY &&
            p.TypeId > 0 &&
            ((p.Category == "Framing" && Math.Max(maxX - minX, maxY - minY) >= 12000) ||
             (p.Category == "Column" && p.Role == "Column"));
        var frames = profiles.Where(p => IsPrimarySteelOrCustomFrame(p)).ToArray();
        for (int i = 0; i < frames.Length && results.Count < MaxFindingsPerKind; i++)
        {
            var a = frames[i];
            double ax = (a.MinXMm!.Value + a.MaxXMm!.Value) * 0.5;
            double ay = (a.MinYMm!.Value + a.MaxYMm!.Value) * 0.5;
            double awx = a.MaxXMm.Value - a.MinXMm.Value;
            double awy = a.MaxYMm.Value - a.MinYMm.Value;
            bool aAlongY = awy >= awx;
            for (int j = i + 1; j < frames.Length && results.Count < MaxFindingsPerKind; j++)
            {
                var b = frames[j];
                if (a.Category != b.Category || a.ElementId == b.ElementId) continue;
                if (a.TypeId == b.TypeId || a.Material != b.Material) continue;
                double bx = (b.MinXMm!.Value + b.MaxXMm!.Value) * 0.5;
                double by = (b.MinYMm!.Value + b.MaxYMm!.Value) * 0.5;
                double topStep = Math.Abs(a.TopZMm!.Value - b.TopZMm!.Value);
                if (topStep <= 1.5 || topStep > 100) continue;
                if (a.Category == "Framing")
                {
                    double bwx = b.MaxXMm.Value - b.MinXMm.Value;
                    double bwy = b.MaxYMm.Value - b.MinYMm.Value;
                    if ((bwy >= bwx) != aAlongY) continue;
                    double sep = aAlongY ? Math.Abs(ax - bx) : Math.Abs(ay - by);
                    if (sep < 1500 || sep > 25000) continue;
                    double lo = aAlongY ? Math.Max(a.MinYMm.Value, b.MinYMm.Value) : Math.Max(a.MinXMm.Value, b.MinXMm.Value);
                    double hi = aAlongY ? Math.Min(a.MaxYMm.Value, b.MaxYMm.Value) : Math.Min(a.MaxXMm.Value, b.MaxXMm.Value);
                    double lenA = aAlongY ? awy : awx, lenB = aAlongY ? bwy : bwx;
                    double shorter = Math.Min(lenA, lenB), longer = Math.Max(lenA, lenB);
                    if (shorter <= 100 || shorter / longer < 0.85) continue;
                    double overlapFrac = (hi - lo) / shorter;
                    if (overlapFrac < 0.8) continue;
                    results.Add(new(a.ElementId, b.ElementId, a.Family, b.Family, a.Category,
                        topStep, overlapFrac, sep));
                }
                else
                {
                    double dx = Math.Abs(ax - bx), dy = Math.Abs(ay - by);
                    double sep = Math.Max(dx, dy);
                    if (Math.Min(dx, dy) > 100 || sep < 1500 || sep > 25000) continue;
                    results.Add(new(a.ElementId, b.ElementId, a.Family, b.Family, a.Category,
                        topStep, 1.0, sep));
                }
            }
        }
        return results.ToArray();
    }

    internal const double EndpointSearchMm = 100;
    internal static bool IsSteelEndpointGap(double mm) => double.IsFinite(mm) && mm > 2.0 && mm <= EndpointSearchMm;

    // A cylinder enclosing a void, a cut sector or a sloping element is not
    // a verified vertical solid pile. Coordinates and volumes here are in mm.
    internal static SteelPoint[] FoundationHeadSamples(SteelPoint a, SteelPoint b, double radiusMm, double volumeMm3)
    {
        var height = Math.Abs(b.Z - a.Z);
        var expected = Math.PI * radiusMm * radiusMm * height;
        if (!double.IsFinite(a.Length) || !double.IsFinite(b.Length) || !double.IsFinite(volumeMm3) ||
            !double.IsFinite(expected) || radiusMm <= 0 || height <= 1 || volumeMm3 <= 0 ||
            Math.Abs(a.X-b.X) > 0.01 || Math.Abs(a.Y-b.Y) > 0.01 ||
            // Revit may approximate curved solid volume. Actual side radii
            // and full-circle cap loops are verified independently first.
            Math.Abs(volumeMm3 - expected) > expected * 1e-4) return [];
        var center = a.Z >= b.Z ? a : b;
        var samples = new SteelPoint[9];
        samples[0] = center;
        for (var i = 0; i < 8; i++)
        {
            var t = i * Math.PI / 4;
            samples[i+1] = center + new SteelPoint(Math.Cos(t),Math.Sin(t),0) * (radiusMm * 0.95);
        }
        return samples;
    }

    // A sloping cut may expose only the leading edge in the 1 mm tip band.
    // Its two ends are not sufficient evidence for the contact of the face.
    internal static bool HasTipArea(IReadOnlyList<SteelPoint> samples, SteelPoint direction)
    {
        if (samples.Count < 3 || !double.IsFinite(direction.Length) || direction.Length < 1e-9) return false;
        var axis = direction * (1 / direction.Length);
        var origin = samples[0];
        var longest = new SteelPoint();
        var maxLength = 0d;
        for (var i = 1; i < samples.Count; ++i)
        {
            var v = samples[i] - origin;
            var transverse = v - axis * v.Dot(axis);
            var length = transverse.Length;
            if (!double.IsFinite(length)) return false;
            if (length > maxLength) { maxLength = length; longest = transverse; }
        }
        if (maxLength <= 0.1) return false;
        var normal = new SteelPoint(axis.Y * longest.Z - axis.Z * longest.Y,
            axis.Z * longest.X - axis.X * longest.Z, axis.X * longest.Y - axis.Y * longest.X);
        for (var i = 1; i < samples.Count; ++i)
            if (Math.Abs((samples[i] - origin).Dot(normal)) > 0.1 * maxLength) return true;
        return false;
    }

    // A beam may touch a floor along its entire length. This alone cannot
    // confirm its end support. A column may bear directly on that floor.
    internal static bool IsEndpointReferenceOnly(string member, string target, bool nonBearingWall) =>
        (target == "Wall" && nonBearingWall) || (member == "Framing" && target is "Floor" or "Roof");

    // A corner touching one target must not mask a later, fully supported face.
    // All inputs are distances in the same units.
    internal static bool PreferEndpointProjection(double min, double? max,
        double currentMin, double? currentMax, double contactTolerance)
    {
        if (!double.IsFinite(min) || min < 0) return false;
        if (min == currentMin || (min <= contactTolerance && currentMin <= contactTolerance))
        {
            var spread = max ?? double.PositiveInfinity;
            var currentSpread = currentMax ?? double.PositiveInfinity;
            if (spread != currentSpread) return spread < currentSpread;
        }
        return min < currentMin;
    }

    // Deterministically deduplicates (0.1 mm grid) and bounds tip-section vertices to at most maxSamples
    // points while preserving extreme/perimeter coverage on filleted C-channels, H-sections, and round rods.
    internal static SteelPoint[] SelectBoundedTipSamples(
        IReadOnlyList<SteelPoint> tipPoints, SteelPoint axisDirection, int maxSamples = 16)
    {
        if (tipPoints.Count == 0 || maxSamples <= 0) return [];
        var unique = new List<SteelPoint>();
        var seen = new HashSet<(long, long, long)>();
        foreach (var p in tipPoints)
        {
            if (!double.IsFinite(p.X) || !double.IsFinite(p.Y) || !double.IsFinite(p.Z)) continue;
            var key = ((long)Math.Round(p.X * 10.0), (long)Math.Round(p.Y * 10.0), (long)Math.Round(p.Z * 10.0));
            if (seen.Add(key)) unique.Add(p);
        }
        if (unique.Count <= maxSamples) return [.. unique];

        var len = Math.Sqrt(axisDirection.X * axisDirection.X + axisDirection.Y * axisDirection.Y + axisDirection.Z * axisDirection.Z);
        var ax = len > 1e-9 ? new SteelPoint(axisDirection.X / len, axisDirection.Y / len, axisDirection.Z / len) : new SteelPoint(1, 0, 0);
        var seed = Math.Abs(ax.Z) < 0.9 ? new SteelPoint(0, 0, 1) : new SteelPoint(0, 1, 0);
        var ux = ax.Y * seed.Z - ax.Z * seed.Y;
        var uy = ax.Z * seed.X - ax.X * seed.Z;
        var uz = ax.X * seed.Y - ax.Y * seed.X;
        var uLen = Math.Sqrt(ux * ux + uy * uy + uz * uz);
        var u = new SteelPoint(ux / uLen, uy / uLen, uz / uLen);
        var v = new SteelPoint(ax.Y * u.Z - ax.Z * u.Y, ax.Z * u.X - ax.X * u.Z, ax.X * u.Y - ax.Y * u.X);

        var cx = unique.Average(p => p.X);
        var cy = unique.Average(p => p.Y);
        var cz = unique.Average(p => p.Z);
        double U(SteelPoint p) => (p.X - cx) * u.X + (p.Y - cy) * u.Y + (p.Z - cz) * u.Z;
        double V(SteelPoint p) => (p.X - cx) * v.X + (p.Y - cy) * v.Y + (p.Z - cz) * v.Z;

        var chosen = new List<int>();
        var chosenSet = new HashSet<int>();
        void Pick(Func<SteelPoint, double> score)
        {
            if (chosen.Count >= maxSamples) return;
            var bestIdx = -1;
            var bestVal = double.NegativeInfinity;
            for (var i = 0; i < unique.Count; i++)
            {
                var val = score(unique[i]);
                if (val > bestVal) { bestVal = val; bestIdx = i; }
            }
            if (bestIdx >= 0 && chosenSet.Add(bestIdx)) chosen.Add(bestIdx);
        }
        Pick(p => U(p));
        Pick(p => -U(p));
        Pick(p => V(p));
        Pick(p => -V(p));
        Pick(p => U(p) + V(p));
        Pick(p => -U(p) - V(p));
        Pick(p => U(p) - V(p));
        Pick(p => -U(p) + V(p));

        if (chosen.Count < maxSamples)
        {
            var ordered = Enumerable.Range(0, unique.Count)
                .OrderBy(i => Math.Atan2(V(unique[i]), U(unique[i])))
                .ToArray();
            var need = maxSamples - chosen.Count;
            for (var k = 0; k < need; k++)
            {
                var start = (int)((long)k * ordered.Length / need);
                for (var step = 0; step < ordered.Length; step++)
                {
                    var idx = ordered[(start + step) % ordered.Length];
                    if (chosenSet.Add(idx)) { chosen.Add(idx); break; }
                }
            }
        }
        return chosen.OrderBy(i => i).Select(i => unique[i]).ToArray();
    }

    // Detects a structural support (column, bracket, connection, foundation) bearing an interior point
    // of a beam/purlin whose two endpoints stop freely (e.g., short wall purlins between openings).
    internal static bool HasInteriorMidSpanSupport(
        SteelPoint start, SteelPoint end, double beamMinZMm,
        IReadOnlyList<(double MinX, double MaxX, double MinY, double MaxY, double MinZ, double MaxZ, string Category)> supports,
        double lateralPadMm = 200.0, double verticalTolMm = 5.0)
    {
        var dx = end.X - start.X;
        var dy = end.Y - start.Y;
        var lenSq = dx * dx + dy * dy;
        if (lenSq <= 1.0) return false;
        foreach (var s in supports)
        {
            if (s.Category is not ("Column" or "GenericModel" or "Connection" or "Foundation")) continue;
            if (s.MaxZ < beamMinZMm - verticalTolMm || s.MinZ > beamMinZMm + verticalTolMm) continue;
            var cx = (s.MinX + s.MaxX) * 0.5;
            var cy = (s.MinY + s.MaxY) * 0.5;
            var t = ((cx - start.X) * dx + (cy - start.Y) * dy) / lenSq;
            if (t <= 0.02 || t >= 0.98) continue;
            var px = start.X + t * dx;
            var py = start.Y + t * dy;
            var halfW = (s.MaxX - s.MinX) * 0.5 + lateralPadMm;
            var halfD = (s.MaxY - s.MinY) * 0.5 + lateralPadMm;
            if (Math.Abs(px - cx) <= halfW && Math.Abs(py - cy) <= halfD) return true;
        }
        return false;
    }
    public const double MinReportedVerticalGapMm = 10.0;
    public const double MaxReportedVerticalGapMm = 1000.0;
    public const double MinRoofProtrusionMm = 50.0;
    public const double MinWallColumnGapMm = 20.0;
    public const double MaxWallColumnGapMm = 500.0;
    public const double MinWallToWallClearGapMm = 80.0;
    public const double MaxWallToWallClearGapMm = 380.0;
    public const double MinUpperRoofParapetCheckZMm = 3000.0;
    public const double MaxParapetWallHeightMm = 2200.0;
    public const int MaxFindingsPerKind = 100;

    public static ArchitecturalGeometryAuditReport Analyze(
        IReadOnlyList<AuditWallGeometry> walls,
        IReadOnlyList<AuditHorizontalSurface> floorsAndRoofs,
        IReadOnlyList<AuditColumnGeometry> columns,
        IReadOnlyList<AuditStairOrRailingGeometry> stairsAndRailings,
        int doorCount,
        int windowCount,
        IReadOnlyList<AuditDoorGeometry>? doors = null,
        bool hasNativeTopography = false,
        IReadOnlyList<AuditStructuralMemberFamily>? structuralMembers = null,
        IReadOnlyList<AuditOpeningGeometry>? openings = null,
        IReadOnlyList<AuditStairRunMetric>? stairRuns = null,
        IReadOnlyList<AuditBeamGeometry>? beams = null,
        int foundationCount = -1,
        int roomCount = -1,
        IReadOnlyList<AuditMaterialAppearance>? activeMaterials = null,
        IReadOnlyList<AuditCurtainWall>? curtainWalls = null,
        IReadOnlyList<AuditWallRoofPair>? wallRoofPairs = null,
        SteelGeometryAudit? steelGeometry = null)
    {
        var roofs = floorsAndRoofs.Where(s => string.Equals(s.Kind, "Roof", StringComparison.OrdinalIgnoreCase)).ToArray();
        var floors = floorsAndRoofs.Where(s => string.Equals(s.Kind, "Floor", StringComparison.OrdinalIgnoreCase)).ToArray();

        // 1. Detect horizontal gaps between wall tops and overlapping upper roof/floor undersides.
        var verticalGaps = new List<WallVerticalGapFinding>();
        foreach (var wall in walls)
        {
            if (!FiniteWall(wall) || wall.TopZMm <= wall.BaseZMm) continue;
            // Skip low roof parapet walls (<= 2200mm) when checking story-to-story vertical wall gaps.
            if (wall.TopZMm - wall.BaseZMm <= MaxParapetWallHeightMm &&
                roofs.Any(r => Math.Abs(r.BaseZMm - wall.BaseZMm) <= 450.0 && PointInBox((wall.StartXMm + wall.EndXMm) * 0.5, (wall.StartYMm + wall.EndYMm) * 0.5, r, 350.0)))
                continue;

            var midX = (wall.StartXMm + wall.EndXMm) * 0.5;
            var midY = (wall.StartYMm + wall.EndYMm) * 0.5;

            AuditHorizontalSurface? nearestAbove = null;
            double nearestUnderside = double.PositiveInfinity;

            foreach (var surface in floorsAndRoofs)
            {
                if (!PointInBox(midX, midY, surface, 250.0)) continue;
                var underside = surface.BaseZMm;
                if (surface.TopZMm <= wall.BaseZMm + 500.0) continue;
                if (underside < wall.TopZMm - 50.0) continue;
                if (underside < nearestUnderside)
                {
                    nearestUnderside = underside;
                    nearestAbove = surface;
                }
            }

            if (nearestAbove is { } target)
            {
                var gap = nearestUnderside - wall.TopZMm;
                if (gap > MinReportedVerticalGapMm && gap <= MaxReportedVerticalGapMm &&
                    !IsCappedByOverheadWall(wall, nearestUnderside, walls))
                {
                    verticalGaps.Add(new WallVerticalGapFinding(
                        wall.ElementId, target.Kind, target.ElementId,
                        Math.Round(wall.TopZMm, 2), Math.Round(nearestUnderside, 2), Math.Round(gap, 2)));
                }
            }
        }

        // 2. Detect stairs or stair railings protruding above the highest roof covering their XY footprint.
        var roofProtrusions = new List<StairExceedsRoofFinding>();
        foreach (var item in stairsAndRailings)
        {
            if (!FiniteStair(item)) continue;
            var cx = (item.MinXMm + item.MaxXMm) * 0.5;
            var cy = (item.MinYMm + item.MaxYMm) * 0.5;
            AuditHorizontalSurface? highestCoveringRoof = null;
            foreach (var roof in roofs)
            {
                if (!PointInBox(cx, cy, roof, 100.0)) continue;
                if (highestCoveringRoof is null || roof.TopZMm > highestCoveringRoof.Value.TopZMm)
                    highestCoveringRoof = roof;
            }
            if (highestCoveringRoof is { } topRoof)
            {
                var protrusion = item.MaxZMm - topRoof.TopZMm;
                // Standalone terrace/rooftop guardrails sit ON TOP of the roof rather than piercing up from a lower story.
                var isRooftopGuardrail =
                    string.Equals(item.Category, "OST_StairsRailing", StringComparison.OrdinalIgnoreCase) &&
                    item.MinZMm >= topRoof.BaseZMm - 200.0 &&
                    protrusion <= 1500.0;
                if (!isRooftopGuardrail && protrusion > MinRoofProtrusionMm)
                {
                    roofProtrusions.Add(new StairExceedsRoofFinding(
                        item.ElementId, item.Category, topRoof.ElementId,
                        Math.Round(item.MaxZMm, 2), Math.Round(topRoof.TopZMm, 2), Math.Round(protrusion, 2)));
                }
            }
        }

        // 3. Detect wall endpoints stopping short of nearby structural columns (unconnected wall-column gaps).
        var wallColumnGaps = new List<WallColumnGapFinding>();
        foreach (var wall in walls)
        {
            if (!FiniteWall(wall)) continue;
            var dx = wall.EndXMm - wall.StartXMm;
            var dy = wall.EndYMm - wall.StartYMm;
            var len = Math.Sqrt(dx * dx + dy * dy);
            if (len < 1.0) continue;
            var ux = dx / len;
            var uy = dy / len;

            CheckEndpointGap(wall, "start", wall.StartXMm, wall.StartYMm, -ux, -uy, walls, columns, wallColumnGaps);
            CheckEndpointGap(wall, "end", wall.EndXMm, wall.EndYMm, ux, uy, walls, columns, wallColumnGaps);
        }

        // 4. Detect upper flat/terrace roofs missing parapet walls or rooftop perimeter guardrails along their roof level.
        var roofsMissingParapets = new List<RoofMissingParapetFinding>();
        foreach (var roof in roofs)
        {
            if (roof.BaseZMm < MinUpperRoofParapetCheckZMm) continue;
            var hasParapet = walls.Any(w =>
                FiniteWall(w) &&
                w.BaseZMm >= roof.BaseZMm - 200.0 && w.BaseZMm <= roof.BaseZMm + 450.0 &&
                w.TopZMm - w.BaseZMm >= 300.0 && w.TopZMm - w.BaseZMm <= MaxParapetWallHeightMm &&
                (PointInBox(w.StartXMm, w.StartYMm, roof, 350.0) || PointInBox(w.EndXMm, w.EndYMm, roof, 350.0)));
            var hasRooftopRailing = stairsAndRailings.Any(r =>
                FiniteStair(r) &&
                string.Equals(r.Category, "OST_StairsRailing", StringComparison.OrdinalIgnoreCase) &&
                r.MinZMm >= roof.BaseZMm - 200.0 && r.MinZMm <= roof.TopZMm + 600.0 &&
                r.MaxZMm - r.MinZMm >= 600.0 &&
                PointInBox((r.MinXMm + r.MaxXMm) * 0.5, (r.MinYMm + r.MaxYMm) * 0.5, roof, 350.0));
            if (!hasParapet && !hasRooftopRailing)
                roofsMissingParapets.Add(new RoofMissingParapetFinding(roof.ElementId, Math.Round(roof.BaseZMm, 2)));
        }

        // 5. Check ground-floor exterior entrance doors (including recessed lobby entrances within 3500mm of outer bbox).
        var groundWalls = walls.Where(w => FiniteWall(w) && w.BaseZMm >= -500.0 && w.BaseZMm <= 1000.0 && (w.TopZMm - w.BaseZMm) > MaxParapetWallHeightMm).ToArray();
        int groundFloorExteriorDoorCount = 0;
        var envelopeAndSiteWarnings = new List<string>();
        if (groundWalls.Length >= 4)
        {
            var minX = groundWalls.Min(w => Math.Min(w.StartXMm, w.EndXMm));
            var maxX = groundWalls.Max(w => Math.Max(w.StartXMm, w.EndXMm));
            var minY = groundWalls.Min(w => Math.Min(w.StartYMm, w.EndYMm));
            var maxY = groundWalls.Max(w => Math.Max(w.StartYMm, w.EndYMm));

            if (doors is not null)
            {
                foreach (var d in doors)
                {
                    if (d.BaseZMm < -500.0 || d.BaseZMm > 1000.0) continue;
                    var nearOuterEdge =
                        Math.Abs(d.XMm - minX) <= 3500.0 || Math.Abs(d.XMm - maxX) <= 3500.0 ||
                        Math.Abs(d.YMm - minY) <= 3500.0 || Math.Abs(d.YMm - maxY) <= 3500.0;
                    if (nearOuterEdge) groundFloorExteriorDoorCount++;
                }
                if (walls.Count >= 20 && groundFloorExteriorDoorCount == 0)
                    envelopeAndSiteWarnings.Add("ground_floor_missing_exterior_entrance_door");
            }

            // 6. Check whether site terrain / exterior ground slabs exist outside the building footprint.
            var hasExteriorSiteSlab = floors.Any(f =>
                f.TopZMm <= 200.0 && f.BaseZMm >= -3000.0 &&
                (f.MinXMm < minX - 2000.0 || f.MaxXMm > maxX + 2000.0 || f.MinYMm < minY - 2000.0 || f.MaxYMm > maxY + 2000.0));
            var hasSiteGround = hasNativeTopography || hasExteriorSiteSlab;
            if (!hasSiteGround && walls.Count >= 20 && roofs.Length > 0)
                envelopeAndSiteWarnings.Add("missing_site_ground_or_terrain");

            return BuildReport(walls, floors, roofs, floorsAndRoofs, columns, stairsAndRailings, doorCount, windowCount,
                verticalGaps, roofProtrusions, wallColumnGaps, roofsMissingParapets,
                groundFloorExteriorDoorCount, hasSiteGround, envelopeAndSiteWarnings, structuralMembers, openings, stairRuns, beams,
                doors, foundationCount, roomCount, activeMaterials, curtainWalls, wallRoofPairs, steelGeometry);
        }

        return BuildReport(walls, floors, roofs, floorsAndRoofs, columns, stairsAndRailings, doorCount, windowCount,
            verticalGaps, roofProtrusions, wallColumnGaps, roofsMissingParapets,
            groundFloorExteriorDoorCount, hasNativeTopography, envelopeAndSiteWarnings, structuralMembers, openings, stairRuns, beams,
            doors, foundationCount, roomCount, activeMaterials, curtainWalls, wallRoofPairs, steelGeometry);
    }

    private static ArchitecturalGeometryAuditReport BuildReport(
        IReadOnlyList<AuditWallGeometry> walls,
        AuditHorizontalSurface[] floors,
        AuditHorizontalSurface[] roofs,
        IReadOnlyList<AuditHorizontalSurface> floorsAndRoofs,
        IReadOnlyList<AuditColumnGeometry> columns,
        IReadOnlyList<AuditStairOrRailingGeometry> stairsAndRailings,
        int doorCount,
        int windowCount,
        List<WallVerticalGapFinding> verticalGaps,
        List<StairExceedsRoofFinding> roofProtrusions,
        List<WallColumnGapFinding> wallColumnGaps,
        List<RoofMissingParapetFinding> roofsMissingParapets,
        int groundFloorExteriorDoorCount,
        bool hasSiteGround,
        List<string> envelopeAndSiteWarnings,
        IReadOnlyList<AuditStructuralMemberFamily>? structuralMembers,
        IReadOnlyList<AuditOpeningGeometry>? openings,
        IReadOnlyList<AuditStairRunMetric>? stairRuns,
        IReadOnlyList<AuditBeamGeometry>? beams,
        IReadOnlyList<AuditDoorGeometry>? doors,
        int foundationCount,
        int roomCount,
        IReadOnlyList<AuditMaterialAppearance>? activeMaterials,
        IReadOnlyList<AuditCurtainWall>? curtainWalls,
        IReadOnlyList<AuditWallRoofPair>? wallRoofPairs,
        SteelGeometryAudit? steelGeometry)
    {
        var openingWarnings = new List<string>();
        if (walls.Count >= 20 && doorCount == 0)
            openingWarnings.Add("multi_wall_model_has_zero_doors");
        else if (walls.Count >= 100 && doorCount < Math.Max(5, walls.Count / 40))
            openingWarnings.Add($"low_door_count_relative_to_walls (doors={doorCount}, walls={walls.Count})");

        var (structuralFamilyMismatches, structuralFamilyWarnings) = CheckStructuralFamilyMismatches(structuralMembers, floors);
        var (floatingHostedWalls, openingCollisions) = CheckHostedOpeningAlignment(walls, columns, openings);
        var (isolatedShortStubs, closeParallelWalls) = CheckWallStubsAndDoubleBoxes(walls, columns, openings);
        var wallToWallGaps = CheckWallToWallEndpointGaps(walls, columns);
        var undersizedStairs = CheckStairRunMetrics(stairRuns);
        var uncoveredBeams = CheckUncoveredStructuralBeams(beams, floorsAndRoofs);
        var beamEndpointGaps = steelGeometry?.StructuralBeamEndpointGaps.ToList() ?? CheckBeamEndpointGaps(beams, columns);
        var uncappedRooftopEnclosures = CheckUncappedRooftopEnclosures(walls, floorsAndRoofs, roofs);
        var exteriorInteriorWalls = CheckExteriorInteriorPartitionWalls(walls, roofs);
        var nonStructuralMainFloors = CheckNonStructuralMainFloors(floors, walls);
        var exposedFacadeColumns = CheckExposedFacadeColumns(walls, columns);
        var curtainInventory = curtainWalls ?? walls.Where(w => w.IsCurtainWall)
            .Select(w => new AuditCurtainWall(w.ElementId, w.TypeName, w.CurtainPanelCount, w.CurtainMullionCount,
                MeasuredHeightMm: w.TopZMm - w.BaseZMm,
                MeasuredLengthMm: double.Hypot(w.EndXMm - w.StartXMm, w.EndYMm - w.StartYMm))).ToArray();
        var curtainWallsMissingMullions = CheckCurtainWallsMissingMullions(curtainInventory);
        var undersizedGuardrails = CheckUndersizedStandaloneGuardrails(stairsAndRailings, floorsAndRoofs);
        var wideSingleLeafDoors = CheckWideSingleLeafDoors(doors);
        var materialAppearanceIssues = CheckMaterialAppearanceIssues(activeMaterials);
        var railingCurbMismatches = CheckRailingCurbMismatches(walls, stairsAndRailings);
        var unjoinedWallRoofOverlaps = CheckUnjoinedWallRoofOverlaps(wallRoofPairs);

        if (floatingHostedWalls.Count > 0)
            openingWarnings.Add($"floating_hosted_walls_disconnected_at_both_ends (count={floatingHostedWalls.Count})");
        if (openingCollisions.Count > 0)
            openingWarnings.Add($"opening_geometry_collisions_or_overhangs (count={openingCollisions.Count})");
        if (wideSingleLeafDoors.Count > 0)
            openingWarnings.Add($"wide_doors_using_single_leaf_family (count={wideSingleLeafDoors.Count})");
        if (isolatedShortStubs.Count > 0)
            envelopeAndSiteWarnings.Add($"isolated_short_wall_stubs (count={isolatedShortStubs.Count})");
        if (closeParallelWalls.Count > 0)
            envelopeAndSiteWarnings.Add($"close_parallel_double_wall_boxes (count={closeParallelWalls.Count})");
        if (wallToWallGaps.Count > 0)
            envelopeAndSiteWarnings.Add($"wall_to_wall_endpoint_gaps (count={wallToWallGaps.Count})");
        if (undersizedStairs.Count > 0)
            envelopeAndSiteWarnings.Add($"undersized_stair_runs_below_1050mm (count={undersizedStairs.Count})");
        if (uncoveredBeams.Count > 0)
            envelopeAndSiteWarnings.Add($"uncovered_structural_beams_missing_slab_or_roof (count={uncoveredBeams.Count})");
        if (beamEndpointGaps.Count > 0)
            envelopeAndSiteWarnings.Add($"structural_beam_endpoint_gaps (count={beamEndpointGaps.Count})");
        if (steelGeometry is not null)
        {
            void Add(string rule, int count)
            {
                if (count > 0) envelopeAndSiteWarnings.Add($"{rule} (count={count})");
            }
            Add("duplicate_or_overlapping_beams", steelGeometry.DuplicateOrOverlappingBeams.Length);
            Add("duplicate_or_overlapping_columns", steelGeometry.DuplicateOrOverlappingColumns.Length);
            Add("orphan_or_fragment_structural_members", steelGeometry.OrphanOrFragmentStructuralMembers.Length);
            Add("steel_geometry_unknown", steelGeometry.Unknown.Length);
            Add("uneven_structural_endpoint_contact", steelGeometry.UnevenFaceContacts?.Length ?? 0);
            if (steelGeometry.FrameDatumStepCandidates is { Length: > 0 } datumSteps)
                Add("steel_frame_datum_step", datumSteps.Length);
            if (steelGeometry.Truncated) envelopeAndSiteWarnings.Add("steel_geometry_truncated");
        }
        if (uncappedRooftopEnclosures.Count > 0)
            envelopeAndSiteWarnings.Add($"uncapped_rooftop_enclosures_or_shafts (count={uncappedRooftopEnclosures.Count})");
        if (exteriorInteriorWalls.Count > 0)
            envelopeAndSiteWarnings.Add($"interior_partition_walls_exposed_on_roof_or_perimeter (count={exteriorInteriorWalls.Count})");
        if (nonStructuralMainFloors.Count > 0)
            envelopeAndSiteWarnings.Add($"main_floor_slabs_missing_structural_flag (count={nonStructuralMainFloors.Count})");
        if (exposedFacadeColumns.Count > 0)
            envelopeAndSiteWarnings.Add($"structural_columns_protruding_through_exterior_facade (count={exposedFacadeColumns.Count})");
        if (curtainWallsMissingMullions.Count > 0)
            envelopeAndSiteWarnings.Add($"curtain_walls_missing_mullions (count={curtainWallsMissingMullions.Count})");
        if (undersizedGuardrails.Count > 0)
            envelopeAndSiteWarnings.Add($"standalone_guardrails_below_1050mm (count={undersizedGuardrails.Count})");
        if (materialAppearanceIssues.Count > 0)
            envelopeAndSiteWarnings.Add($"material_realistic_appearance_issues (count={materialAppearanceIssues.Count})");
        if (railingCurbMismatches.Count > 0)
            envelopeAndSiteWarnings.Add($"railing_curb_elevation_mismatches (count={railingCurbMismatches.Count})");
        if (unjoinedWallRoofOverlaps.Count > 0)
            envelopeAndSiteWarnings.Add($"unjoined_wall_roof_perimeter_overlaps (count={unjoinedWallRoofOverlaps.Count})");

        if (foundationCount == 0 && columns.Count >= 4)
        {
            var finiteCols = columns.Where(FiniteColumn).ToArray();
            if (finiteCols.Length >= 4 &&
                (finiteCols.Min(c => c.BaseZMm) <= -1500.0 || finiteCols.Max(c => c.TopZMm) - finiteCols.Min(c => c.BaseZMm) >= 6000.0))
                envelopeAndSiteWarnings.Add("missing_structural_foundations_on_multi_story_or_basement_building");
        }
        if (roomCount == 0 && doorCount >= 6 && walls.Count >= 10)
            envelopeAndSiteWarnings.Add("missing_rooms_in_architectural_model");

        // Slice #28 commercial gate soft warnings:
        // 1) Non-full-height windows sitting at sill == 0 above their host wall base.
        if (openings is { Count: > 0 } && walls.Count > 0)
        {
            var wallById = walls.Where(FiniteWall).GroupBy(w => w.ElementId).ToDictionary(g => g.Key, g => g.First());
            var zeroSillCount = 0;
            foreach (var op in openings)
            {
                if (!string.Equals(op.Category, "OST_Windows", StringComparison.OrdinalIgnoreCase)) continue;
                if (!double.IsFinite(op.HeightMm) || op.HeightMm <= 0.0 || op.HeightMm >= 2200.0) continue;
                if (!wallById.TryGetValue(op.HostWallId, out var hostWall)) continue;
                if (Math.Abs(op.BaseZMm - hostWall.BaseZMm) <= 50.0) zeroSillCount++;
            }
            if (zeroSillCount > 0)
                openingWarnings.Add($"zero_sill_non_full_height_windows (count={zeroSillCount})");
        }

        // 2) Floor slab area coverage severely below 40% of building wall XY envelope.
        if (walls.Count >= 12 && floors.Length > 0)
        {
            var finiteWalls = walls.Where(FiniteWall).ToArray();
            var buildingFloors = floors.Where(f => double.IsFinite(f.MinXMm) && double.IsFinite(f.MaxXMm) && double.IsFinite(f.MinYMm) && double.IsFinite(f.MaxYMm) && !(f.TopZMm <= 200.0 && f.BaseZMm < 0.0)).ToArray();
            if (finiteWalls.Length >= 12 && buildingFloors.Length > 0)
            {
                var envW = (finiteWalls.Max(w => Math.Max(w.StartXMm, w.EndXMm)) - finiteWalls.Min(w => Math.Min(w.StartXMm, w.EndXMm))) / 1000.0;
                var envH = (finiteWalls.Max(w => Math.Max(w.StartYMm, w.EndYMm)) - finiteWalls.Min(w => Math.Min(w.StartYMm, w.EndYMm))) / 1000.0;
                var envAreaM2 = envW * envH;
                if (envAreaM2 >= 20.0)
                {
                    var maxFloorLevelAreaM2 = buildingFloors
                        .GroupBy(f => f.LevelId)
                        .Select(g => g.Sum(f => f.NativeAreaM2 is > 0 ? f.NativeAreaM2.Value : Math.Max(0.0, (f.MaxXMm - f.MinXMm) / 1000.0 * (f.MaxYMm - f.MinYMm) / 1000.0)))
                        .Max();
                    var ratio = maxFloorLevelAreaM2 / envAreaM2;
                    if (ratio < 0.40)
                        envelopeAndSiteWarnings.Add($"low_floor_slab_coverage_below_40pct (coveragePct={Math.Round(ratio * 100.0, 1)})");
                }
            }
        }

        // 3) Stair vs railing count imbalance (excessive railings with zero or disproportionate stairs).
        var auditStairCount = stairsAndRailings.Count(s => string.Equals(s.Category, "OST_Stairs", StringComparison.OrdinalIgnoreCase));
        var auditRailingCount = stairsAndRailings.Count(s => string.Equals(s.Category, "OST_StairsRailing", StringComparison.OrdinalIgnoreCase));
        if (auditRailingCount >= 20 && (auditStairCount == 0 || auditRailingCount > auditStairCount * 40))
            envelopeAndSiteWarnings.Add($"stair_railing_count_imbalance (stairs={auditStairCount}, railings={auditRailingCount})");

        var curtainWallCount = curtainInventory.Count;
        var curtainMullionCount = curtainInventory.Sum(w => w.MullionCount);

        var hasIssues = verticalGaps.Count > 0 || roofProtrusions.Count > 0 || wallColumnGaps.Count > 0 ||
            roofsMissingParapets.Count > 0 || openingWarnings.Count > 0 || envelopeAndSiteWarnings.Count > 0 ||
            structuralFamilyMismatches.Count > 0 || floatingHostedWalls.Count > 0 || openingCollisions.Count > 0 ||
            isolatedShortStubs.Count > 0 || closeParallelWalls.Count > 0 || wallToWallGaps.Count > 0 || undersizedStairs.Count > 0 ||
            uncoveredBeams.Count > 0 || beamEndpointGaps.Count > 0 || uncappedRooftopEnclosures.Count > 0 || exteriorInteriorWalls.Count > 0 ||
            nonStructuralMainFloors.Count > 0 || exposedFacadeColumns.Count > 0 || curtainWallsMissingMullions.Count > 0 ||
            undersizedGuardrails.Count > 0 || wideSingleLeafDoors.Count > 0 || materialAppearanceIssues.Count > 0 ||
            railingCurbMismatches.Count > 0 || unjoinedWallRoofOverlaps.Count > 0;
        return new ArchitecturalGeometryAuditReport(
            walls.Count, floors.Length, roofs.Length, columns.Count,
            stairsAndRailings.Count(s => s.Category == "OST_Stairs"),
            stairsAndRailings.Count(s => s.Category == "OST_StairsRailing"),
            doorCount, windowCount,
            verticalGaps.Take(MaxFindingsPerKind).ToArray(), verticalGaps.Count,
            roofProtrusions.Take(MaxFindingsPerKind).ToArray(), roofProtrusions.Count,
            wallColumnGaps.Take(MaxFindingsPerKind).ToArray(), wallColumnGaps.Count,
            roofsMissingParapets.Take(MaxFindingsPerKind).ToArray(), roofsMissingParapets.Count,
            groundFloorExteriorDoorCount,
            hasSiteGround,
            openingWarnings.ToArray(),
            envelopeAndSiteWarnings.ToArray(),
            structuralFamilyMismatches.Take(MaxFindingsPerKind).ToArray(),
            structuralFamilyMismatches.Count,
            structuralFamilyWarnings.ToArray(),
            floatingHostedWalls.Take(MaxFindingsPerKind).ToArray(),
            floatingHostedWalls.Count,
            openingCollisions.Take(MaxFindingsPerKind).ToArray(),
            openingCollisions.Count,
            isolatedShortStubs.Take(MaxFindingsPerKind).ToArray(),
            isolatedShortStubs.Count,
            closeParallelWalls.Take(MaxFindingsPerKind).ToArray(),
            closeParallelWalls.Count,
            undersizedStairs.Take(MaxFindingsPerKind).ToArray(),
            undersizedStairs.Count,
            wallToWallGaps.Take(MaxFindingsPerKind).ToArray(),
            wallToWallGaps.Count,
            uncoveredBeams.Take(MaxFindingsPerKind).ToArray(),
            uncoveredBeams.Count,
            uncappedRooftopEnclosures.Take(MaxFindingsPerKind).ToArray(),
            uncappedRooftopEnclosures.Count,
            exteriorInteriorWalls.Take(MaxFindingsPerKind).ToArray(),
            exteriorInteriorWalls.Count,
            hasIssues,
            beams?.Count ?? 0,
            beamEndpointGaps.Take(MaxFindingsPerKind).ToArray(),
            beamEndpointGaps.Count,
            Math.Max(0, foundationCount),
            Math.Max(0, roomCount),
            curtainWallCount,
            curtainMullionCount,
            nonStructuralMainFloors.Take(MaxFindingsPerKind).ToArray(),
            nonStructuralMainFloors.Count,
            exposedFacadeColumns.Take(MaxFindingsPerKind).ToArray(),
            exposedFacadeColumns.Count,
            curtainWallsMissingMullions.Take(MaxFindingsPerKind).ToArray(),
            curtainWallsMissingMullions.Count,
            undersizedGuardrails.Take(MaxFindingsPerKind).ToArray(),
            undersizedGuardrails.Count,
            wideSingleLeafDoors.Take(MaxFindingsPerKind).ToArray(),
            wideSingleLeafDoors.Count,
            materialAppearanceIssues.Take(MaxFindingsPerKind).ToArray(),
            materialAppearanceIssues.Count,
            railingCurbMismatches.Take(MaxFindingsPerKind).ToArray(),
            railingCurbMismatches.Count,
            unjoinedWallRoofOverlaps.Take(MaxFindingsPerKind).ToArray(),
            unjoinedWallRoofOverlaps.Count, steelGeometry);
    }

    // A deliberately unjoined shear-wall return can be supported across its
    // entire end face, even though the two location lines never intersect.
    internal static bool StructuralButtContact(AuditWallGeometry a, AuditWallGeometry b)
    {
        const double tol = 0.1;
        if (a.RectangularStructuralTypeId is not > 0 || a.RectangularStructuralTypeId != b.RectangularStructuralTypeId ||
            a.ElementId == b.ElementId || a.BaseLevelId != b.BaseLevelId ||
            Math.Abs(a.BaseZMm - b.BaseZMm) > tol || Math.Abs(a.TopZMm - b.TopZMm) > tol ||
            !(a.ThicknessMm > 0 && b.ThicknessMm > 0)) return false;
        var ax = a.EndXMm - a.StartXMm; var ay = a.EndYMm - a.StartYMm;
        var bx = b.EndXMm - b.StartXMm; var by = b.EndYMm - b.StartYMm;
        var la = Math.Sqrt(ax*ax + ay*ay); var lb = Math.Sqrt(bx*bx + by*by);
        if (!(la > 0 && lb > 0) || Math.Abs(ax*bx + ay*by) > 1e-6 * la * lb) return false;
        var x = (b.StartXMm + b.EndXMm - a.StartXMm - a.EndXMm) / 2;
        var y = (b.StartYMm + b.EndYMm - a.StartYMm - a.EndYMm) / 2;
        var alongA = Math.Abs(ax*x + ay*y) / la;
        var alongB = Math.Abs(bx*x + by*y) / lb;
        return (Math.Abs(2*alongA - la - b.ThicknessMm) <= 2*tol && 2*alongB + a.ThicknessMm <= lb + 2*tol) ||
               (Math.Abs(2*alongB - lb - a.ThicknessMm) <= 2*tol && 2*alongA + b.ThicknessMm <= la + 2*tol);
    }

    private static List<WallToWallEndpointGapFinding> CheckWallToWallEndpointGaps(
        IReadOnlyList<AuditWallGeometry> walls,
        IReadOnlyList<AuditColumnGeometry> columns)
    {
        var findings = new List<WallToWallEndpointGapFinding>();
        if (walls.Count < 2) return findings;
        var fullWalls = walls.Where(w => FiniteWall(w) && (w.TopZMm - w.BaseZMm) > MaxParapetWallHeightMm).ToArray();
        foreach (var w in fullWalls)
        {
            var len = Math.Sqrt((w.EndXMm - w.StartXMm) * (w.EndXMm - w.StartXMm) + (w.EndYMm - w.StartYMm) * (w.EndYMm - w.StartYMm));
            if (len < 200.0) continue;
            foreach (var (endpoint, px, py) in new[] { ("start", w.StartXMm, w.StartYMm), ("end", w.EndXMm, w.EndYMm) })
            {
                var insideColumn = columns.Any(c =>
                    FiniteColumn(c) &&
                    c.TopZMm > w.BaseZMm + 50.0 && c.BaseZMm < w.TopZMm - 50.0 &&
                    Math.Abs(px - c.CenterXMm) <= c.HalfWidthXMm + 150.0 &&
                    Math.Abs(py - c.CenterYMm) <= c.HalfWidthYMm + 150.0);
                if (insideColumn) continue;

                var minClear = double.PositiveInfinity;
                long nearestWallId = -1;
                foreach (var ow in fullWalls)
                {
                    if (ow.ElementId == w.ElementId) continue;
                    if (ow.TopZMm <= w.BaseZMm + 50.0 || ow.BaseZMm >= w.TopZMm - 50.0) continue;
                    var dist = PointToSegmentDistMm(px, py, ow.StartXMm, ow.StartYMm, ow.EndXMm, ow.EndYMm);
                    var halfOther = (double.IsFinite(ow.ThicknessMm) && ow.ThicknessMm > 0 ? ow.ThicknessMm : 200.0) / 2.0;
                    var clear = Math.Max(0.0, dist - halfOther);
                    if (clear >= MinWallToWallClearGapMm && clear <= MaxWallToWallClearGapMm &&
                        StructuralButtContact(w, ow)) continue;
                    if (clear < minClear)
                    {
                        minClear = clear;
                        nearestWallId = ow.ElementId;
                    }
                }
                if (nearestWallId > 0 && minClear >= MinWallToWallClearGapMm && minClear <= MaxWallToWallClearGapMm)
                    findings.Add(new WallToWallEndpointGapFinding(w.ElementId, endpoint, nearestWallId, Math.Round(minClear, 1)));
            }
        }
        return findings;
    }

    private static (List<IsolatedShortWallStubFinding> Stubs, List<CloseParallelWallFinding> DoubleWalls) CheckWallStubsAndDoubleBoxes(
        IReadOnlyList<AuditWallGeometry> walls,
        IReadOnlyList<AuditColumnGeometry> columns,
        IReadOnlyList<AuditOpeningGeometry>? openings)
    {
        var stubs = new List<IsolatedShortWallStubFinding>();
        var doubleWalls = new List<CloseParallelWallFinding>();
        if (walls.Count == 0) return (stubs, doubleWalls);

        var hostedWallIds = openings is null
            ? new HashSet<long>()
            : openings.Where(o => o.HostWallId > 0).Select(o => o.HostWallId).ToHashSet();

        var fullWalls = walls.Where(w => FiniteWall(w) && (w.TopZMm - w.BaseZMm) > MaxParapetWallHeightMm).ToArray();

        bool EndpointConnected(AuditWallGeometry target, double px, double py)
        {
            foreach (var ow in fullWalls)
            {
                if (ow.ElementId == target.ElementId) continue;
                if (ow.TopZMm <= target.BaseZMm + 50.0 || ow.BaseZMm >= target.TopZMm - 50.0) continue;
                if (PointToSegmentDistMm(px, py, ow.StartXMm, ow.StartYMm, ow.EndXMm, ow.EndYMm) <= 260.0) return true;
            }
            foreach (var c in columns)
            {
                if (!FiniteColumn(c)) continue;
                if (c.TopZMm <= target.BaseZMm + 50.0 || c.BaseZMm >= target.TopZMm - 50.0) continue;
                if (Math.Abs(px - c.CenterXMm) <= c.HalfWidthXMm + 150.0 && Math.Abs(py - c.CenterYMm) <= c.HalfWidthYMm + 150.0) return true;
            }
            return false;
        }

        // 1. Flag isolated short wall stubs (curtain-wall jamb ticks or column-hanging stubs <= 1200mm with free ends).
        foreach (var w in fullWalls)
        {
            var len = Math.Sqrt((w.EndXMm - w.StartXMm) * (w.EndXMm - w.StartXMm) + (w.EndYMm - w.StartYMm) * (w.EndYMm - w.StartYMm));
            if (len > 1200.0 || len < 1.0) continue;
            var sc = EndpointConnected(w, w.StartXMm, w.StartYMm);
            var ec = EndpointConnected(w, w.EndXMm, w.EndYMm);
            if (((!sc && !ec) || ((!sc || !ec) && len <= 850.0 && !hostedWallIds.Contains(w.ElementId))) &&
                !(w.RectangularStructuralTypeId.HasValue && fullWalls.Any(other => StructuralButtContact(w, other))))
                stubs.Add(new IsolatedShortWallStubFinding(w.ElementId, Math.Round(len, 1), sc, ec));
        }

        // 2. Flag close parallel overlapping full-height walls (220..900mm apart, overlap >= 1000mm) forming accidental double-wall corridor boxes.
        for (int i = 0; i < fullWalls.Length; i++)
        {
            var a = fullWalls[i];
            var adx = a.EndXMm - a.StartXMm; var ady = a.EndYMm - a.StartYMm;
            var alen = Math.Sqrt(adx * adx + ady * ady);
            if (alen < 1000.0) continue;
            var ux = adx / alen; var uy = ady / alen;
            for (int j = i + 1; j < fullWalls.Length; j++)
            {
                var b = fullWalls[j];
                if (b.TopZMm <= a.BaseZMm + 50.0 || b.BaseZMm >= a.TopZMm - 50.0) continue;
                var bdx = b.EndXMm - b.StartXMm; var bdy = b.EndYMm - b.StartYMm;
                var blen = Math.Sqrt(bdx * bdx + bdy * bdy);
                if (blen < 1000.0) continue;
                if (Math.Abs((bdx / blen) * ux + (bdy / blen) * uy) < 0.995) continue;
                var perp = Math.Abs((b.StartXMm - a.StartXMm) * (-uy) + (b.StartYMm - a.StartYMm) * ux);
                if (perp < 220.0 || perp > 900.0) continue;
                var b0 = (b.StartXMm - a.StartXMm) * ux + (b.StartYMm - a.StartYMm) * uy;
                var b1 = (b.EndXMm - a.StartXMm) * ux + (b.EndYMm - a.StartYMm) * uy;
                var ov = Math.Min(alen, Math.Max(b0, b1)) - Math.Max(0.0, Math.Min(b0, b1));
                if (ov >= 1000.0 && (hostedWallIds.Contains(a.ElementId) || hostedWallIds.Contains(b.ElementId)))
                    doubleWalls.Add(new CloseParallelWallFinding(a.ElementId, b.ElementId, Math.Round(perp, 1), Math.Round(ov, 1)));
            }
        }
        return (stubs, doubleWalls);
    }

    private static List<UndersizedStairFinding> CheckStairRunMetrics(IReadOnlyList<AuditStairRunMetric>? stairRuns)
    {
        var findings = new List<UndersizedStairFinding>();
        if (stairRuns is null || stairRuns.Count == 0) return findings;
        foreach (var r in stairRuns)
        {
            if (!double.IsFinite(r.RunWidthMm) || r.RunWidthMm <= 0) continue;
            if (r.RunWidthMm < 1050.0)
                findings.Add(new UndersizedStairFinding(r.StairId, r.RunId, Math.Round(r.RunWidthMm, 1), Math.Round(r.TreadDepthMm, 1), "stair_run_width_below_1050mm_verify_against_cad"));
        }
        return findings;
    }

    private static (List<FloatingHostedWallFinding> FloatingWalls, List<OpeningCollisionFinding> Collisions) CheckHostedOpeningAlignment(
        IReadOnlyList<AuditWallGeometry> walls,
        IReadOnlyList<AuditColumnGeometry> columns,
        IReadOnlyList<AuditOpeningGeometry>? openings)
    {
        var floatingWalls = new List<FloatingHostedWallFinding>();
        var collisions = new List<OpeningCollisionFinding>();
        if (openings is null || openings.Count == 0 || walls.Count == 0) return (floatingWalls, collisions);

        var wallById = walls.Where(FiniteWall).ToDictionary(w => w.ElementId);
        var byHost = openings.Where(o => o.HostWallId > 0 && double.IsFinite(o.XMm) && double.IsFinite(o.YMm) && double.IsFinite(o.WidthMm) && o.WidthMm > 0)
            .GroupBy(o => o.HostWallId);

        foreach (var group in byHost)
        {
            if (!wallById.TryGetValue(group.Key, out var host)) continue;
            var dx = host.EndXMm - host.StartXMm;
            var dy = host.EndYMm - host.StartYMm;
            var len = Math.Sqrt(dx * dx + dy * dy);
            if (len < 1.0) continue;
            var ux = dx / len;
            var uy = dy / len;

            // 1. Check whether BOTH endpoints of this hosted wall float disconnected in mid-air.
            bool IsConnected(double px, double py)
            {
                foreach (var ow in walls)
                {
                    if (ow.ElementId == host.ElementId || !FiniteWall(ow)) continue;
                    if (ow.TopZMm <= host.BaseZMm + 50.0 || ow.BaseZMm >= host.TopZMm - 50.0) continue;
                    if (PointToSegmentDistMm(px, py, ow.StartXMm, ow.StartYMm, ow.EndXMm, ow.EndYMm) <= 260.0) return true;
                }
                foreach (var c in columns)
                {
                    if (!FiniteColumn(c)) continue;
                    if (c.TopZMm <= host.BaseZMm + 50.0 || c.BaseZMm >= host.TopZMm - 50.0) continue;
                    if (Math.Abs(px - c.CenterXMm) <= c.HalfWidthXMm + 150.0 && Math.Abs(py - c.CenterYMm) <= c.HalfWidthYMm + 150.0) return true;
                }
                return false;
            }
            if (!IsConnected(host.StartXMm, host.StartYMm) && !IsConnected(host.EndXMm, host.EndYMm))
                floatingWalls.Add(new FloatingHostedWallFinding(host.ElementId, group.Count(), Math.Round(len, 1)));

            // Nominal aperture conflict, not a solid/void boolean. Never use substitute dimensions.
            var intervals = group.Where(o => o.NominalWidthMm is > 0 && double.IsFinite(o.NominalWidthMm.Value)
                    && o.NominalSillZMm is double bottom && double.IsFinite(bottom)
                    && o.NominalHeadZMm is double top && double.IsFinite(top) && top > bottom)
                .Select(o =>
                {
                    var center = (o.XMm - host.StartXMm) * ux + (o.YMm - host.StartYMm) * uy;
                    var half = o.NominalWidthMm!.Value * 0.5;
                    return (Opening: o, Start: center - half, End: center + half,
                        Bottom: o.NominalSillZMm!.Value, Top: o.NominalHeadZMm!.Value);
                }).OrderBy(x => x.Start).ThenBy(x => x.Opening.ElementId).ToArray();
            const double numericalEpsilonMm = 1e-6; // Only absorbs floating-point roundoff at exact contact.
            for (var i = 0; i < intervals.Length; i++)
            {
                var a = intervals[i];
                for (var j = i + 1; j < intervals.Length && intervals[j].Start < a.End - numericalEpsilonMm; j++)
                {
                    var b = intervals[j];
                    if (a.Opening.ElementId == b.Opening.ElementId) continue;
                    var horizontal = Math.Min(a.End, b.End) - Math.Max(a.Start, b.Start);
                    var vertical = Math.Min(a.Top, b.Top) - Math.Max(a.Bottom, b.Bottom);
                    if (horizontal <= numericalEpsilonMm || vertical <= numericalEpsilonMm) continue;
                    var first = a.Opening.ElementId < b.Opening.ElementId ? a.Opening : b.Opening;
                    var second = first.ElementId == a.Opening.ElementId ? b.Opening : a.Opening;
                    collisions.Add(new OpeningCollisionFinding(first.ElementId, first.Category, host.ElementId,
                        second.ElementId, "same_host_nominal_opening_overlap", horizontal, vertical));
                }
            }

            // 2. Check each opening on this host wall for overhang, column overlap, or perpendicular wall collision.
            foreach (var op in group)
            {
                var pos = (op.XMm - host.StartXMm) * ux + (op.YMm - host.StartYMm) * uy;
                var lo = pos - op.WidthMm * 0.5;
                var hi = pos + op.WidthMm * 0.5;
                if (lo < -50.0 || hi > len + 50.0)
                {
                    var over = Math.Max(-lo, hi - len);
                    collisions.Add(new OpeningCollisionFinding(op.ElementId, op.Category, host.ElementId, host.ElementId, "opening_exceeds_host_wall_end", Math.Round(over, 1)));
                }
                foreach (var col in columns)
                {
                    if (!FiniteColumn(col)) continue;
                    if (col.TopZMm <= host.BaseZMm + 50.0 || col.BaseZMm >= host.TopZMm - 50.0) continue;
                    var perp = Math.Abs((col.CenterXMm - host.StartXMm) * (-uy) + (col.CenterYMm - host.StartYMm) * ux);
                    var colPerpHalf = Math.Abs(uy) * col.HalfWidthXMm + Math.Abs(ux) * col.HalfWidthYMm;
                    if (perp > colPerpHalf + host.ThicknessMm * 0.5 + 20.0) continue;
                    var colAlong = (col.CenterXMm - host.StartXMm) * ux + (col.CenterYMm - host.StartYMm) * uy;
                    var colAlongHalf = Math.Abs(ux) * col.HalfWidthXMm + Math.Abs(uy) * col.HalfWidthYMm;
                    var overlap = Math.Min(hi, colAlong + colAlongHalf) - Math.Max(lo, colAlong - colAlongHalf);
                    if (overlap > 50.0)
                        collisions.Add(new OpeningCollisionFinding(op.ElementId, op.Category, host.ElementId, col.ElementId, "opening_overlaps_column", Math.Round(overlap, 1)));
                }
                foreach (var ow in walls)
                {
                    if (ow.ElementId == host.ElementId || !FiniteWall(ow)) continue;
                    if (ow.TopZMm <= host.BaseZMm + 50.0 || ow.BaseZMm >= host.TopZMm - 50.0) continue;
                    var odx = ow.EndXMm - ow.StartXMm;
                    var ody = ow.EndYMm - ow.StartYMm;
                    var olen = Math.Sqrt(odx * odx + ody * ody);
                    if (olen < 1.0) continue;
                    if (Math.Abs((odx / olen) * ux + (ody / olen) * uy) > 0.3) continue; // perpendicular walls only
                    foreach (var (epx, epy) in new[] { (ow.StartXMm, ow.StartYMm), (ow.EndXMm, ow.EndYMm) })
                    {
                        var perp = Math.Abs((epx - host.StartXMm) * (-uy) + (epy - host.StartYMm) * ux);
                        if (perp <= host.ThicknessMm * 0.5 + 150.0)
                        {
                            var along = (epx - host.StartXMm) * ux + (epy - host.StartYMm) * uy;
                            if (along > lo + 40.0 && along < hi - 40.0)
                            {
                                var pen = Math.Min(along - lo, hi - along);
                                collisions.Add(new OpeningCollisionFinding(op.ElementId, op.Category, host.ElementId, ow.ElementId, "opening_overlaps_perpendicular_wall", Math.Round(pen, 1)));
                                break;
                            }
                        }
                    }
                }
            }
        }
        return (floatingWalls, collisions);
    }

    private static double PointToSegmentDistMm(double px, double py, double ax, double ay, double bx, double by)
    {
        var dx = bx - ax; var dy = by - ay;
        var len2 = dx * dx + dy * dy;
        if (len2 < 1e-9) return Math.Sqrt((px - ax) * (px - ax) + (py - ay) * (py - ay));
        var t = Math.Max(0.0, Math.Min(1.0, ((px - ax) * dx + (py - ay) * dy) / len2));
        var cx = ax + t * dx; var cy = ay + t * dy;
        return Math.Sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy));
    }

    private static readonly string[] SteelTemplateFamilyMarkers =
    [
        "型钢", "工字钢", "钢梁", "钢柱", "Wide Flange", "W-Wide", "I-Beam",
        "Universal Column", "Universal Beam", "H-Section"
    ];

    private static readonly Regex SteelSectionDesignation = new(
        @"(?<![A-Z0-9])(?:UC|UB|HW|HM|HN)(?![A-Z])", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static readonly string[] ExplicitSteelTypeMarkers =
    [
        "STEEL", "钢", "GJ", "GL", "GZ_STEEL", "HM", "HN", "HW", "TC", "SC", "CRANE", "SHED", "MAST", "塔吊", "钢柱", "钢梁"
    ];

    private static readonly string[] ConcreteMemberTypePrefixes =
    [
        "KZ", "GZ", "TZ", "XZ", "Z_", "KL", "WKL", "JKL", "JL", "LL", "DL", "QL", "L_", "RC_", "CONCRETE", "混凝土", "砼"
    ];

    private static readonly string[] AuxiliarySteelMemberMarkers =
        ["塔吊", "雨篷", "雨棚", "夹层", "Crane", "Mast", "Canopy", "Mezzanine"];

    private static readonly string[] CompositeOrPrecastFloorMarkers =
        ["组合", "楼承板", "压型钢板", "预制", "叠合", "Composite", "Metal Deck", "Steel Deck", "Precast", "Hollow Core", "Hollowcore"];

    private static bool HasConcreteName(string name) =>
        name.Contains("混凝土", StringComparison.OrdinalIgnoreCase) ||
        name.Contains("Concrete", StringComparison.OrdinalIgnoreCase) || name.Contains('砼');

    private static bool IsTemplateSteelSection(string name) =>
        !HasConcreteName(name) && (SteelSectionDesignation.IsMatch(name) ||
            SteelTemplateFamilyMarkers.Any(m => name.Contains(m, StringComparison.OrdinalIgnoreCase)));

    private static bool IsCastInPlaceStructuralFloor(AuditHorizontalSurface floor)
    {
        if (floor.IsStructural != true || floor.HasStructuralDeck || floor.LevelId <= 0) return false;
        var typeName = floor.TypeName ?? string.Empty;
        var material = floor.StructuralMaterialName ?? string.Empty;
        return (HasConcreteName(typeName) || HasConcreteName(material)) &&
            !CompositeOrPrecastFloorMarkers.Any(m => typeName.Contains(m, StringComparison.OrdinalIgnoreCase) ||
                material.Contains(m, StringComparison.OrdinalIgnoreCase)) &&
            !NonStructuralFloorNameMarkers.Any(m => typeName.Contains(m, StringComparison.OrdinalIgnoreCase));
    }

    private static (List<StructuralFamilyMismatchFinding> Findings, List<string> Warnings) CheckStructuralFamilyMismatches(
        IReadOnlyList<AuditStructuralMemberFamily>? members, IReadOnlyList<AuditHorizontalSurface> floors)
    {
        var findings = new List<StructuralFamilyMismatchFinding>();
        var warnings = new List<string>();
        if (members is null || members.Count == 0) return (findings, warnings);

        var defaultSteelMembers = new List<AuditStructuralMemberFamily>();
        var hasConcreteMember = false;
        var frameMemberCount = 0;
        foreach (var member in members)
        {
            var family = (member.FamilyName ?? string.Empty).Trim();
            var typeName = (member.TypeName ?? string.Empty).Trim();
            var isSteelTemplateFamily = IsTemplateSteelSection(family);
            var isConcreteMember = member.HasConcreteStructuralMaterial || HasConcreteName(family) ||
                (!isSteelTemplateFamily && HasConcreteName(typeName));
            hasConcreteMember |= isConcreteMember;
            if (!AuxiliarySteelMemberMarkers.Any(m => family.Contains(m, StringComparison.OrdinalIgnoreCase) ||
                typeName.Contains(m, StringComparison.OrdinalIgnoreCase)))
            {
                frameMemberCount++;
                if (!isConcreteMember && (isSteelTemplateFamily || IsTemplateSteelSection(typeName)))
                    defaultSteelMembers.Add(member);
            }

            if (!isSteelTemplateFamily || ExplicitSteelTypeMarkers.Any(m => typeName.Contains(m, StringComparison.OrdinalIgnoreCase)))
                continue;

            var looksLikeConcreteMember = HasConcreteName(typeName) ||
                ConcreteMemberTypePrefixes.Any(p => typeName.StartsWith(p, StringComparison.OrdinalIgnoreCase));

            if (looksLikeConcreteMember)
            {
                findings.Add(new StructuralFamilyMismatchFinding(
                    member.ElementId, member.Category, family, typeName,
                    "steel_template_family_used_for_concrete_member"));
            }
        }

        if (findings.Count > 0)
        {
            var grouped = findings
                .GroupBy(f => $"{f.Category}:{f.FamilyName}")
                .Select(g => $"{g.Key} (count={g.Count()})")
                .ToArray();
            warnings.Add($"steel_template_family_mismatch_on_concrete_members: {string.Join(", ", grouped)} — load true rectangular concrete families (e.g. 混凝土-矩形-柱 / 混凝土-矩形梁) matching CAD drawings instead of Revit template default steel families.");
        }

        if (!hasConcreteMember && defaultSteelMembers.Count > 0 && defaultSteelMembers.Count >= 0.8 * frameMemberCount &&
            floors.Where(IsCastInPlaceStructuralFloor).Select(f => f.LevelId).Distinct().Take(2).Count() == 2)
        {
            const string reason = "steel_structural_family_on_concrete_slab_building";
            var alreadyReported = findings.Select(f => f.ElementId).ToHashSet();
            foreach (var member in defaultSteelMembers.Where(m => !alreadyReported.Contains(m.ElementId)))
                findings.Add(new(member.ElementId, member.Category, member.FamilyName, member.TypeName, reason));
            warnings.Add($"{reason} (steelSectionMembers={defaultSteelMembers.Count}, frameMembers={frameMemberCount}): " +
                "Cast-in-place concrete structural slabs occur on multiple levels and no concrete beams or columns were identified. Verify the framing families against the structural drawings.");
        }

        return (findings, warnings);
    }

    private static void CheckEndpointGap(
        AuditWallGeometry wall, string endpointName,
        double ex, double ey, double outUx, double outUy,
        IReadOnlyList<AuditWallGeometry> walls,
        IReadOnlyList<AuditColumnGeometry> columns,
        List<WallColumnGapFinding> findings)
    {
        // Skip endpoints that are already seamlessly continued end-to-end by another collinear facade/pier wall toward the column.
        foreach (var other in walls)
        {
            if (other.ElementId == wall.ElementId || !FiniteWall(other)) continue;
            if (other.TopZMm <= wall.BaseZMm + 50.0 || other.BaseZMm >= wall.TopZMm - 50.0) continue;
            var odx = other.EndXMm - other.StartXMm;
            var ody = other.EndYMm - other.StartYMm;
            var olen = Math.Sqrt(odx * odx + ody * ody);
            if (olen < 1.0) continue;
            if (Math.Abs((odx / olen) * outUx + (ody / olen) * outUy) < 0.98) continue;
            var meetTol = Math.Max(55.0, Math.Max(wall.ThicknessMm, other.ThicknessMm) * 0.5 + 20.0);
            var dStart = Math.Sqrt(Math.Pow(other.StartXMm - ex, 2) + Math.Pow(other.StartYMm - ey, 2));
            var dEnd = Math.Sqrt(Math.Pow(other.EndXMm - ex, 2) + Math.Pow(other.EndYMm - ey, 2));
            if (dStart <= meetTol && (other.EndXMm - ex) * outUx + (other.EndYMm - ey) * outUy > 50.0) return;
            if (dEnd <= meetTol && (other.StartXMm - ex) * outUx + (other.StartYMm - ey) * outUy > 50.0) return;
        }

        double bestGap = double.PositiveInfinity;
        long bestColId = 0;

        foreach (var col in columns)
        {
            if (!FiniteColumn(col)) continue;
            if (col.TopZMm <= wall.BaseZMm + 50.0 || col.BaseZMm >= wall.TopZMm - 50.0) continue;

            var rx = col.CenterXMm - ex;
            var ry = col.CenterYMm - ey;
            var along = rx * outUx + ry * outUy;
            var perp = Math.Abs(-rx * outUy + ry * outUx);

            var colAlongHalf = Math.Abs(outUx) * col.HalfWidthXMm + Math.Abs(outUy) * col.HalfWidthYMm;
            var colPerpHalf = Math.Abs(outUy) * col.HalfWidthXMm + Math.Abs(outUx) * col.HalfWidthYMm;

            if (perp > colPerpHalf + wall.ThicknessMm * 0.5 + 50.0) continue;
            var gapToFace = along - colAlongHalf;
            if (gapToFace > MinWallColumnGapMm && gapToFace <= MaxWallColumnGapMm && gapToFace < bestGap)
            {
                bestGap = gapToFace;
                bestColId = col.ElementId;
            }
        }

        if (bestColId > 0)
            findings.Add(new WallColumnGapFinding(wall.ElementId, endpointName, bestColId, Math.Round(bestGap, 2)));
    }

    private static readonly string[] InteriorWallUseMarkers =
        ["内部", "内墙", "隔墙", "隔断", "Interior", "Partition"];

    private static readonly string[] InteriorPartitionTypeMarkers =
    [
        ..InteriorWallUseMarkers, "Gypsum", "Drywall", "Plaster", "石膏板"
    ];

    private static readonly string[] ExteriorWallTypeMarkers =
    [
        "外墙", "Exterior", "Curtain", "幕墙", "店面", "Storefront", "女儿墙", "Parapet", "挡土墙", "Retaining"
    ];

    private static List<UncoveredBeamFinding> CheckUncoveredStructuralBeams(
        IReadOnlyList<AuditBeamGeometry>? beams,
        IReadOnlyList<AuditHorizontalSurface> floorsAndRoofs)
    {
        var findings = new List<UncoveredBeamFinding>();
        if (beams is null || beams.Count == 0 || floorsAndRoofs.Count == 0) return findings;

        foreach (var b in beams)
        {
            if (!double.IsFinite(b.StartXMm) || !double.IsFinite(b.StartYMm) ||
                !double.IsFinite(b.EndXMm) || !double.IsFinite(b.EndYMm) || !double.IsFinite(b.ZMm))
                continue;
            // Skip ground/foundation-level tie beams (<= 500mm).
            if (b.ZMm <= 500.0) continue;

            var midX = (b.StartXMm + b.EndXMm) * 0.5;
            var midY = (b.StartYMm + b.EndYMm) * 0.5;
            var covered = floorsAndRoofs.Any(s =>
                PointInBox(midX, midY, s, 300.0) &&
                b.ZMm >= s.BaseZMm - 650.0 && b.ZMm <= s.TopZMm + 650.0);
            if (!covered)
                findings.Add(new UncoveredBeamFinding(b.ElementId, Math.Round(midX, 1), Math.Round(midY, 1), Math.Round(b.ZMm, 1), b.TypeName ?? string.Empty));
        }
        return findings;
    }

    private static List<BeamEndpointGapFinding> CheckBeamEndpointGaps(
        IReadOnlyList<AuditBeamGeometry>? beams,
        IReadOnlyList<AuditColumnGeometry> columns)
    {
        var findings = new List<BeamEndpointGapFinding>();
        if (beams is null || beams.Count == 0) return findings;

        foreach (var b in beams)
        {
            if (!double.IsFinite(b.StartXMm) || !double.IsFinite(b.StartYMm) ||
                !double.IsFinite(b.EndXMm) || !double.IsFinite(b.EndYMm) || !double.IsFinite(b.ZMm))
                continue;
            var dx = b.EndXMm - b.StartXMm;
            var dy = b.EndYMm - b.StartYMm;
            var len = Math.Sqrt(dx * dx + dy * dy);
            if (len < 200.0) continue;
            var ux = dx / len;
            var uy = dy / len;

            foreach (var (endpoint, ex, ey, outUx, outUy) in new[]
            {
                ("start", b.StartXMm, b.StartYMm, -ux, -uy),
                ("end", b.EndXMm, b.EndYMm, ux, uy)
            })
            {
                // Skip if already anchored inside a column or touching another beam at the same elevation.
                var anchoredCol = columns.Any(c =>
                    FiniteColumn(c) &&
                    c.BaseZMm <= b.ZMm + 400.0 && c.TopZMm >= b.ZMm - 900.0 &&
                    Math.Abs(ex - c.CenterXMm) <= c.HalfWidthXMm + 20.0 &&
                    Math.Abs(ey - c.CenterYMm) <= c.HalfWidthYMm + 20.0);
                if (anchoredCol) continue;

                var anchoredBeam = beams.Any(ob =>
                    ob.ElementId != b.ElementId &&
                    Math.Abs(ob.ZMm - b.ZMm) <= 600.0 &&
                    PointToSegmentDistMm(ex, ey, ob.StartXMm, ob.StartYMm, ob.EndXMm, ob.EndYMm) <= 20.0);
                if (anchoredBeam) continue;

                double bestGap = double.PositiveInfinity;
                string bestKind = string.Empty;
                long bestTargetId = 0;

                foreach (var c in columns)
                {
                    if (!FiniteColumn(c)) continue;
                    if (c.BaseZMm > b.ZMm + 400.0 || c.TopZMm < b.ZMm - 900.0) continue;
                    var rx = c.CenterXMm - ex;
                    var ry = c.CenterYMm - ey;
                    var along = rx * outUx + ry * outUy;
                    var perp = Math.Abs(-rx * outUy + ry * outUx);
                    var colAlongHalf = Math.Abs(outUx) * c.HalfWidthXMm + Math.Abs(outUy) * c.HalfWidthYMm;
                    var colPerpHalf = Math.Abs(outUy) * c.HalfWidthXMm + Math.Abs(outUx) * c.HalfWidthYMm;
                    if (perp > colPerpHalf + 250.0) continue;
                    var gapToFace = along - colAlongHalf;
                    if (gapToFace > MinWallColumnGapMm && gapToFace <= MaxWallColumnGapMm && gapToFace < bestGap)
                    {
                        bestGap = gapToFace;
                        bestKind = "Column";
                        bestTargetId = c.ElementId;
                    }
                }

                foreach (var ob in beams)
                {
                    if (ob.ElementId == b.ElementId) continue;
                    if (Math.Abs(ob.ZMm - b.ZMm) > 600.0) continue;
                    var dist = PointToSegmentDistMm(ex, ey, ob.StartXMm, ob.StartYMm, ob.EndXMm, ob.EndYMm);
                    if (dist > MinWallColumnGapMm && dist <= MaxWallColumnGapMm && dist < bestGap)
                    {
                        bestGap = dist;
                        bestKind = "Beam";
                        bestTargetId = ob.ElementId;
                    }
                }

                if (bestTargetId > 0)
                    findings.Add(new BeamEndpointGapFinding(b.ElementId, endpoint, bestKind, bestTargetId, Math.Round(bestGap, 2)));
            }
        }
        return findings;
    }

    private static List<UncappedRooftopEnclosureFinding> CheckUncappedRooftopEnclosures(
        IReadOnlyList<AuditWallGeometry> walls,
        IReadOnlyList<AuditHorizontalSurface> floorsAndRoofs,
        AuditHorizontalSurface[] roofs)
    {
        var findings = new List<UncappedRooftopEnclosureFinding>();
        if (walls.Count < 4 || roofs.Length == 0) return findings;

        var roofWalls = walls.Where(w =>
            FiniteWall(w) &&
            w.BaseZMm >= MinUpperRoofParapetCheckZMm - 200.0 &&
            (w.TopZMm - w.BaseZMm) >= 500.0 && (w.TopZMm - w.BaseZMm) <= 3200.0 &&
            roofs.Any(r =>
                r.BaseZMm >= MinUpperRoofParapetCheckZMm - 200.0 &&
                (Math.Abs(w.BaseZMm - r.BaseZMm) <= 500.0 || Math.Abs(w.BaseZMm - r.TopZMm) <= 350.0) &&
                PointInBox((w.StartXMm + w.EndXMm) * 0.5, (w.StartYMm + w.EndYMm) * 0.5, r, 350.0)))
            .ToArray();

        if (roofWalls.Length < 4) return findings;

        var visited = new bool[roofWalls.Length];
        for (int i = 0; i < roofWalls.Length; i++)
        {
            if (visited[i]) continue;
            var cluster = new List<AuditWallGeometry>();
            var queue = new Queue<int>();
            visited[i] = true;
            queue.Enqueue(i);
            while (queue.Count > 0)
            {
                var cur = roofWalls[queue.Dequeue()];
                cluster.Add(cur);
                for (int j = 0; j < roofWalls.Length; j++)
                {
                    if (visited[j]) continue;
                    var cand = roofWalls[j];
                    if (Math.Abs(cand.BaseZMm - cur.BaseZMm) > 400.0) continue;
                    if (WallsTouchOrOverlap(cur, cand, 350.0))
                    {
                        visited[j] = true;
                        queue.Enqueue(j);
                    }
                }
            }

            if (cluster.Count < 4) continue;
            var minX = cluster.Min(w => Math.Min(w.StartXMm, w.EndXMm));
            var maxX = cluster.Max(w => Math.Max(w.StartXMm, w.EndXMm));
            var minY = cluster.Min(w => Math.Min(w.StartYMm, w.EndYMm));
            var maxY = cluster.Max(w => Math.Max(w.StartYMm, w.EndYMm));
            var spanX = maxX - minX;
            var spanY = maxY - minY;
            var areaM2 = (spanX / 1000.0) * (spanY / 1000.0);
            // Compact rooftop shafts / skylight monitors (0.16..35 m²), excluding full-building roof parapets.
            if (spanX < 300.0 || spanY < 300.0 || spanX > 18000.0 || spanY > 18000.0 || areaM2 < 0.16 || areaM2 > 35.0)
                continue;

            var topZ = cluster.Max(w => w.TopZMm);
            var cx = (minX + maxX) * 0.5;
            var cy = (minY + maxY) * 0.5;
            var hasCap = floorsAndRoofs.Any(s =>
                PointInBox(cx, cy, s, 200.0) &&
                s.TopZMm >= topZ - 350.0 && s.BaseZMm <= topZ + 350.0);
            if (!hasCap)
            {
                findings.Add(new UncappedRooftopEnclosureFinding(
                    cluster.Select(w => w.ElementId).ToArray(),
                    Math.Round(minX, 1), Math.Round(minY, 1), Math.Round(maxX, 1), Math.Round(maxY, 1), Math.Round(topZ, 1)));
            }
        }
        return findings;
    }

    private static List<ExteriorInteriorWallFinding> CheckExteriorInteriorPartitionWalls(
        IReadOnlyList<AuditWallGeometry> walls,
        AuditHorizontalSurface[] roofs)
    {
        var findings = new List<ExteriorInteriorWallFinding>();
        if (walls.Count == 0) return findings;

        var enclosureWalls = walls.Where(w => FiniteWall(w) && w.TopZMm - w.BaseZMm >= 400.0).ToArray();

        var hasDedicatedExteriorWalls = enclosureWalls.Count(w =>
            !string.IsNullOrWhiteSpace(w.TypeName) &&
            (w.TypeName.Contains("外墙", StringComparison.OrdinalIgnoreCase) || w.TypeName.Contains("Exterior", StringComparison.OrdinalIgnoreCase))) >= 3;
        var wallsByProbeElevation = new Dictionary<double, AuditWallGeometry[]>();

        foreach (var w in enclosureWalls)
        {
            var typeName = w.TypeName ?? string.Empty;
            if (w.IsCurtainWall || w.IsFinishedExteriorType ||
                ExteriorWallTypeMarkers.Any(m => typeName.Contains(m, StringComparison.OrdinalIgnoreCase))) continue;

            var isInteriorType = w.IsInteriorFunction || InteriorPartitionTypeMarkers.Any(m => typeName.Contains(m, StringComparison.OrdinalIgnoreCase));
            var isGenericDefaultWall = !isInteriorType && hasDedicatedExteriorWalls && w.BaseZMm >= -100.0 &&
                (typeName.Contains("常规", StringComparison.OrdinalIgnoreCase) || typeName.Contains("Generic", StringComparison.OrdinalIgnoreCase) ||
                 typeName.Contains("砌块", StringComparison.OrdinalIgnoreCase) || typeName.Contains("加气", StringComparison.OrdinalIgnoreCase));

            if (!isInteriorType && !isGenericDefaultWall) continue;

            var height = w.TopZMm - w.BaseZMm;
            var midX = (w.StartXMm + w.EndXMm) * 0.5;
            var midY = (w.StartYMm + w.EndYMm) * 0.5;

            var onRooftop = isInteriorType && w.BaseZMm >= MinUpperRoofParapetCheckZMm - 200.0 && height <= 2600.0 &&
                roofs.Any(r =>
                    r.BaseZMm >= MinUpperRoofParapetCheckZMm - 200.0 &&
                    (Math.Abs(w.BaseZMm - r.BaseZMm) <= 450.0 || Math.Abs(w.BaseZMm - r.TopZMm) <= 350.0) &&
                    PointInBox(midX, midY, r, 350.0));
            if (onRooftop)
            {
                findings.Add(new ExteriorInteriorWallFinding(w.ElementId, typeName, Math.Round(w.BaseZMm, 1), Math.Round(height, 1), "interior_partition_type_on_rooftop"));
                continue;
            }

            var dx = w.EndXMm - w.StartXMm;
            var dy = w.EndYMm - w.StartYMm;
            var length = double.Hypot(dx, dy);
            if (length < 300.0) continue;
            var probeZ = w.BaseZMm + height * 0.5;
            if (!wallsByProbeElevation.TryGetValue(probeZ, out var sameStoryWalls))
                wallsByProbeElevation[probeZ] = sameStoryWalls = enclosureWalls.Where(o => o.BaseZMm < probeZ && o.TopZMm > probeZ).ToArray();

            // Repeated one-sided escape separates a perimeter from enclosed bays and free-standing partitions.
            var escape = MeasureWallEscape(w, dx, dy, -dy / length, dx / length, sameStoryWalls, faceClearanceMm: 50.0);
            var onPerimeter = (escape.PlusLeadStations >= 3 && escape.PlusTotal >= 2 * escape.MinusTotal + 5) ||
                (escape.MinusLeadStations >= 3 && escape.MinusTotal >= 2 * escape.PlusTotal + 5);
            if (onPerimeter)
            {
                var reason = isGenericDefaultWall ? "unmapped_generic_wall_on_exterior_perimeter" : "interior_partition_type_on_exterior_perimeter";
                findings.Add(new(w.ElementId, typeName, Math.Round(w.BaseZMm, 1), Math.Round(height, 1), reason));
            }
        }
        return findings;
    }

    private static readonly string[] NonStructuralFloorNameMarkers =
    [
        "室外", "铺装", "花岗岩", "台阶", "底板", "雨篷", "雨棚", "翻边", "压顶", "饰面", "帽",
        "Site", "Paving", "Step", "Canopy", "Soffit", "Finish", "Curb", "Cap"
    ];

    private static List<NonStructuralMainFloorFinding> CheckNonStructuralMainFloors(
        AuditHorizontalSurface[] floors,
        IReadOnlyList<AuditWallGeometry> walls)
    {
        var findings = new List<NonStructuralMainFloorFinding>();
        if (floors.Length == 0) return findings;

        var finiteWalls = walls.Where(FiniteWall).ToArray();
        var hasWalls = finiteWalls.Length >= 4;
        var bMinX = hasWalls ? finiteWalls.Min(w => Math.Min(w.StartXMm, w.EndXMm)) : 0;
        var bMaxX = hasWalls ? finiteWalls.Max(w => Math.Max(w.StartXMm, w.EndXMm)) : 0;
        var bMinY = hasWalls ? finiteWalls.Min(w => Math.Min(w.StartYMm, w.EndYMm)) : 0;
        var bMaxY = hasWalls ? finiteWalls.Max(w => Math.Max(w.StartYMm, w.EndYMm)) : 0;

        foreach (var f in floors)
        {
            if (f.IsStructural != false) continue;
            var typeName = f.TypeName ?? string.Empty;
            if (NonStructuralFloorNameMarkers.Any(m => typeName.Contains(m, StringComparison.OrdinalIgnoreCase)))
                continue;
            var areaM2 = f.NativeAreaM2 ??
                ((f.MaxXMm - f.MinXMm) / 1000.0) * ((f.MaxYMm - f.MinYMm) / 1000.0);
            if (!double.IsFinite(areaM2) || areaM2 < 20.0) continue;
            // Exclude exterior site ground aprons outside building footprint at grade.
            if (hasWalls && f.TopZMm <= 200.0 && f.BaseZMm >= -3000.0 &&
                (f.MinXMm < bMinX - 2000.0 || f.MaxXMm > bMaxX + 2000.0 || f.MinYMm < bMinY - 2000.0 || f.MaxYMm > bMaxY + 2000.0))
                continue;
            findings.Add(new NonStructuralMainFloorFinding(f.ElementId, f.LevelId, typeName, Math.Round(areaM2, 1), Math.Round(f.TopZMm, 1)));
        }
        return findings;
    }

    private static readonly string[] FinishedExteriorWallMarkers =
    [
        "外墙", "Exterior", "陶板", "铝单板", "涂料", "真石漆", "石材", "Cladding", "Facade"
    ];

    internal static bool IsFinishedFacadeType(string name, bool nativeExterior = false, bool hasExteriorFinish = false)
    {
        if (InteriorWallUseMarkers.Any(marker => name.Contains(marker, StringComparison.OrdinalIgnoreCase)))
            return false;
        return nativeExterior && hasExteriorFinish ||
            FinishedExteriorWallMarkers.Any(marker => name.Contains(marker, StringComparison.OrdinalIgnoreCase));
    }

    private static readonly (double Dx, double Dy)[] OutdoorEscapeRayDirs = BuildOutdoorEscapeRayDirs();

    private static (double Dx, double Dy)[] BuildOutdoorEscapeRayDirs()
    {
        var dirs = new (double Dx, double Dy)[16];
        for (var i = 0; i < 16; i++)
        {
            // Slightly offset from cardinal/45-degree angles to avoid grazing exact wall vertices.
            var rad = (i * 22.5 + 0.7) * (Math.PI / 180.0);
            dirs[i] = (Math.Cos(rad), Math.Sin(rad));
        }
        return dirs;
    }

    private static int CountEscapingRays(double px, double py, IReadOnlyList<AuditWallGeometry> sameStoryWalls)
    {
        var escapes = 0;
        for (var i = 0; i < OutdoorEscapeRayDirs.Length; i++)
        {
            var (dx, dy) = OutdoorEscapeRayDirs[i];
            var hit = false;
            for (var j = 0; j < sameStoryWalls.Count; j++)
            {
                var w = sameStoryWalls[j];
                var vx = w.EndXMm - w.StartXMm;
                var vy = w.EndYMm - w.StartYMm;
                var denom = dx * vy - dy * vx;
                if (Math.Abs(denom) < 1e-9) continue;
                var qx = w.StartXMm - px;
                var qy = w.StartYMm - py;
                var t = (qx * vy - qy * vx) / denom;
                if (t <= 1.0) continue;
                var u = (qx * dy - qy * dx) / denom;
                if (u >= -0.001 && u <= 1.001)
                {
                    hit = true;
                    break;
                }
            }
            if (!hit) escapes++;
        }
        return escapes;
    }

    private readonly record struct WallEscape(
        int PlusTotal, int MinusTotal, int PlusMax, int MinusMax, int PlusLeadStations, int MinusLeadStations);

    private static WallEscape MeasureWallEscape(
        AuditWallGeometry wall, double dx, double dy, double nx, double ny, IReadOnlyList<AuditWallGeometry> sameStoryWalls,
        double faceClearanceMm = 250.0)
    {
        ReadOnlySpan<double> stations = [0.15, 0.35, 0.50, 0.65, 0.85];
        var offset = wall.ThicknessMm * 0.5 + faceClearanceMm;
        WallEscape escape = default;
        foreach (var station in stations)
        {
            var x = wall.StartXMm + station * dx;
            var y = wall.StartYMm + station * dy;
            var plus = CountEscapingRays(x + nx * offset, y + ny * offset, sameStoryWalls);
            var minus = CountEscapingRays(x - nx * offset, y - ny * offset, sameStoryWalls);
            escape = new(escape.PlusTotal + plus, escape.MinusTotal + minus,
                Math.Max(escape.PlusMax, plus), Math.Max(escape.MinusMax, minus),
                escape.PlusLeadStations + (plus > minus ? 1 : 0), escape.MinusLeadStations + (minus > plus ? 1 : 0));
        }
        return escape;
    }

    private static int? MeasureBeyondOpposingWallEscape(
        AuditWallGeometry wall, AuditColumnGeometry column, double ux, double uy, double dirX, double dirY, double probeOffset,
        IReadOnlyList<AuditWallGeometry> sameStoryWalls)
    {
        const double maxSlotDistanceMm = 1500.0;
        var nearestDistance = double.PositiveInfinity;
        var nearestThickness = 0.0;
        foreach (var other in sameStoryWalls)
        {
            if (other.ElementId == wall.ElementId) continue;
            var dx = other.EndXMm - other.StartXMm;
            var dy = other.EndYMm - other.StartYMm;
            var along = dx * ux + dy * uy;
            if (Math.Abs(along) < 0.9 * Math.Sqrt(dx * dx + dy * dy) || Math.Abs(along) < 1e-6) continue;

            // Intersect the column's normal line with the opposing wall segment.
            var x = other.StartXMm - column.CenterXMm;
            var y = other.StartYMm - column.CenterYMm;
            var t = -(x * ux + y * uy) / along;
            if (t is < 0.0 or > 1.0) continue;
            var distance = (x + t * dx) * dirX + (y + t * dy) * dirY;
            if (distance < probeOffset || distance > maxSlotDistanceMm || distance >= nearestDistance) continue;
            nearestDistance = distance;
            nearestThickness = other.ThicknessMm;
        }

        if (double.IsPositiveInfinity(nearestDistance)) return null;
        var farProbeOffset = nearestDistance + nearestThickness * 0.5 + 300.0;
        return CountEscapingRays(
            column.CenterXMm + dirX * farProbeOffset, column.CenterYMm + dirY * farProbeOffset, sameStoryWalls);
    }

    private static List<ExposedFacadeColumnFinding> CheckExposedFacadeColumns(
        IReadOnlyList<AuditWallGeometry> walls,
        IReadOnlyList<AuditColumnGeometry> columns)
    {
        var findings = new List<ExposedFacadeColumnFinding>();
        if (walls.Count < 4 || columns.Count == 0) return findings;

        var finiteWalls = walls.Where(FiniteWall).ToArray();
        if (finiteWalls.Length < 4) return findings;
        var tallWalls = finiteWalls.Where(w => (w.TopZMm - w.BaseZMm) > MaxParapetWallHeightMm).ToArray();
        var centerX = (finiteWalls.Min(w => Math.Min(w.StartXMm, w.EndXMm)) + finiteWalls.Max(w => Math.Max(w.StartXMm, w.EndXMm))) * 0.5;
        var centerY = (finiteWalls.Min(w => Math.Min(w.StartYMm, w.EndYMm)) + finiteWalls.Max(w => Math.Max(w.StartYMm, w.EndYMm))) * 0.5;

        var extWalls = tallWalls.Where(w =>
            !w.IsCurtainWall &&
            (w.IsFacadeCandidate ?? IsFinishedFacadeType(w.TypeName ?? string.Empty))).ToArray();
        if (extWalls.Length == 0) return findings;

        var sameStoryCache = new Dictionary<(int BaseBucket, int TopBucket), AuditWallGeometry[]>();
        AuditWallGeometry[] GetSameStoryWalls(AuditWallGeometry target)
        {
            var key = ((int)Math.Round(target.BaseZMm / 200.0), (int)Math.Round(target.TopZMm / 200.0));
            if (sameStoryCache.TryGetValue(key, out var cached)) return cached;
            var list = tallWalls.Where(o =>
                Math.Min(target.TopZMm, o.TopZMm) - Math.Max(target.BaseZMm, o.BaseZMm) >= 500.0).ToArray();
            sameStoryCache[key] = list;
            return list;
        }

        var wallEscapeCache = new Dictionary<long, WallEscape>();
        WallEscape GetWallEscape(
            AuditWallGeometry wall, double dx, double dy, double nx, double ny, AuditWallGeometry[] sameStoryWalls)
        {
            if (wallEscapeCache.TryGetValue(wall.ElementId, out var cached)) return cached;
            var escape = MeasureWallEscape(wall, dx, dy, nx, ny, sameStoryWalls);
            wallEscapeCache[wall.ElementId] = escape;
            return escape;
        }

        var seenCols = new HashSet<long>();
        foreach (var col in columns)
        {
            if (!FiniteColumn(col) || seenCols.Contains(col.ElementId)) continue;
            foreach (var w in extWalls)
            {
                if (col.TopZMm <= w.BaseZMm + 200.0 || col.BaseZMm >= w.TopZMm - 200.0) continue;
                var dx = w.EndXMm - w.StartXMm;
                var dy = w.EndYMm - w.StartYMm;
                var len = Math.Sqrt(dx * dx + dy * dy);
                if (len < 300.0) continue;
                var ux = dx / len;
                var uy = dy / len;
                var nx = -uy;
                var ny = ux;

                var relX = col.CenterXMm - w.StartXMm;
                var relY = col.CenterYMm - w.StartYMm;
                var along = relX * ux + relY * uy;
                var colAlongHalf = Math.Abs(ux) * col.HalfWidthXMm + Math.Abs(uy) * col.HalfWidthYMm;
                if (along < -colAlongHalf * 0.5 || along > len + colAlongHalf * 0.5) continue;

                var colNormalHalf = Math.Abs(nx) * col.HalfWidthXMm + Math.Abs(ny) * col.HalfWidthYMm;

                // Use same-story ray escape at the column and across the facade to account for recesses and openings.
                var sameStoryWalls = GetSameStoryWalls(w);
                var probeOffset = Math.Max(colNormalHalf + 200.0, w.ThicknessMm * 0.5 + 250.0);
                var escPlus = CountEscapingRays(col.CenterXMm + nx * probeOffset, col.CenterYMm + ny * probeOffset, sameStoryWalls);
                var escMinus = CountEscapingRays(col.CenterXMm - nx * probeOffset, col.CenterYMm - ny * probeOffset, sameStoryWalls);
                var wallEscape = GetWallEscape(w, dx, dy, nx, ny, sameStoryWalls);
                var plusEscapes = escPlus > 0 || wallEscape.PlusMax > 0;
                var minusEscapes = escMinus > 0 || wallEscape.MinusMax > 0;
                if (!plusEscapes && !minusEscapes) continue;

                int outwardSign;
                if (plusEscapes != minusEscapes)
                {
                    outwardSign = plusEscapes ? 1 : -1;
                }
                else
                {
                    const int minOutdoorEscapeRays = 8;
                    var beyondPlus = MeasureBeyondOpposingWallEscape(w, col, ux, uy, nx, ny, probeOffset, sameStoryWalls);
                    var beyondMinus = MeasureBeyondOpposingWallEscape(w, col, ux, uy, -nx, -ny, probeOffset, sameStoryWalls);
                    // A screen can block even the wall-wide samples. Look for open space beyond a screen on just one side.
                    if (beyondMinus is null && beyondPlus >= minOutdoorEscapeRays && beyondPlus > escMinus)
                    {
                        outwardSign = 1;
                    }
                    else if (beyondPlus is null && beyondMinus >= minOutdoorEscapeRays && beyondMinus > escPlus)
                    {
                        outwardSign = -1;
                    }
                    else
                    {
                        outwardSign = wallEscape.PlusTotal.CompareTo(wallEscape.MinusTotal);
                        if (outwardSign == 0) outwardSign = wallEscape.PlusMax.CompareTo(wallEscape.MinusMax);
                        if (outwardSign == 0) outwardSign = escPlus.CompareTo(escMinus);
                    }
                }
                if (outwardSign == 0 && w.ExteriorFace is { } exteriorFace)
                {
                    var nativeAlignment = exteriorFace.NormalX * nx + exteriorFace.NormalY * ny;
                    outwardSign = Math.Abs(nativeAlignment) > 0.5 ? Math.Sign(nativeAlignment) : 0;
                }
                if (outwardSign == 0)
                {
                    // Resolve the remaining tie using the same-story wall extents.
                    var scx = sameStoryWalls.Length >= 3
                        ? (sameStoryWalls.Min(sw => Math.Min(sw.StartXMm, sw.EndXMm)) + sameStoryWalls.Max(sw => Math.Max(sw.StartXMm, sw.EndXMm))) * 0.5
                        : centerX;
                    var scy = sameStoryWalls.Length >= 3
                        ? (sameStoryWalls.Min(sw => Math.Min(sw.StartYMm, sw.EndYMm)) + sameStoryWalls.Max(sw => Math.Max(sw.StartYMm, sw.EndYMm))) * 0.5
                        : centerY;
                    var midX = (w.StartXMm + w.EndXMm) * 0.5;
                    var midY = (w.StartYMm + w.EndYMm) * 0.5;
                    outwardSign = (midX - scx) * nx + (midY - scy) * ny < 0 ? -1 : 1;
                }
                nx *= outwardSign;
                ny *= outwardSign;

                var signedOutward = relX * nx + relY * ny;
                var signedToFinish = signedOutward - w.ThicknessMm * 0.5;
                var usedNativeOutwardFace = false;
                if (w.ExteriorFace is { } face && face.NormalX * nx + face.NormalY * ny > 0.5)
                {
                    signedToFinish = (col.CenterXMm - face.X) * face.NormalX + (col.CenterYMm - face.Y) * face.NormalY;
                    colNormalHalf = Math.Abs(face.NormalX) * col.HalfWidthXMm + Math.Abs(face.NormalY) * col.HalfWidthYMm;
                    usedNativeOutwardFace = true;
                }
                if (signedToFinish - colNormalHalf >= -10.0 ||
                    signedToFinish + colNormalHalf <= -w.ThicknessMm + 10.0) continue;
                var protrusion = signedToFinish + colNormalHalf;
                if (protrusion > 25.0)
                {
                    var outNx = usedNativeOutwardFace ? w.ExteriorFace!.Value.NormalX : nx;
                    var outNy = usedNativeOutwardFace ? w.ExteriorFace!.Value.NormalY : ny;
                    var colOutwardCoord = col.CenterXMm * outNx + col.CenterYMm * outNy + colNormalHalf;
                    if (IsColumnShieldedByCladding(col, w.ElementId, extWalls, ux, uy, outNx, outNy, colOutwardCoord) ||
                        IsColumnOutwardFacePainted(col, outNx, outNy))
                        continue;
                    findings.Add(new ExposedFacadeColumnFinding(col.ElementId, w.ElementId, w.TypeName ?? string.Empty, Math.Round(protrusion, 1)));
                    seenCols.Add(col.ElementId);
                    break;
                }
            }
        }
        return findings;
    }

    private static bool IsColumnShieldedByCladding(
        AuditColumnGeometry col,
        long sourceWallId,
        AuditWallGeometry[] facadeWalls,
        double ux,
        double uy,
        double outNx,
        double outNy,
        double colOutwardCoord)
    {
        var colAlongCoord = col.CenterXMm * ux + col.CenterYMm * uy;
        var colAlongHalf = Math.Abs(ux) * col.HalfWidthXMm + Math.Abs(uy) * col.HalfWidthYMm;
        foreach (var other in facadeWalls)
        {
            if (other.ElementId == sourceWallId) continue;
            if (col.TopZMm <= other.BaseZMm + 200.0 || col.BaseZMm >= other.TopZMm - 200.0) continue;
            var odx = other.EndXMm - other.StartXMm;
            var ody = other.EndYMm - other.StartYMm;
            var olen = Math.Sqrt(odx * odx + ody * ody);
            if (olen < 200.0) continue;
            // Require roughly parallel cladding/facade wall spanning across the column's width.
            if (Math.Abs((odx / olen) * ux + (ody / olen) * uy) < 0.9) continue;
            var a0 = other.StartXMm * ux + other.StartYMm * uy;
            var a1 = other.EndXMm * ux + other.EndYMm * uy;
            if (Math.Min(a0, a1) > colAlongCoord - colAlongHalf + 50.0 ||
                Math.Max(a0, a1) < colAlongCoord + colAlongHalf - 50.0)
                continue;
            var midOut = ((other.StartXMm + other.EndXMm) * 0.5) * outNx + ((other.StartYMm + other.EndYMm) * 0.5) * outNy;
            var otherOuter = midOut + other.ThicknessMm * 0.5;
            if (otherOuter >= colOutwardCoord - 25.0 && otherOuter <= colOutwardCoord + 800.0)
                return true;
        }
        return false;
    }

    private static bool IsColumnOutwardFacePainted(AuditColumnGeometry col, double outNx, double outNy)
    {
        if (col.PaintedFinishNormals is null || col.PaintedFinishNormals.Length == 0) return false;
        foreach (var (pnx, pny) in col.PaintedFinishNormals)
        {
            var len = Math.Sqrt(pnx * pnx + pny * pny);
            if (len < 1e-6) continue;
            if ((pnx / len) * outNx + (pny / len) * outNy >= 0.85) return true;
        }
        return false;
    }

    private static bool IsCappedByOverheadWall(AuditWallGeometry wall, double upperSurfaceUndersideZMm, IReadOnlyList<AuditWallGeometry> walls)
    {
        foreach (var cap in walls)
        {
            if (cap.ElementId == wall.ElementId || !FiniteWall(cap)) continue;
            if (cap.BaseZMm < wall.TopZMm - 20.0 || cap.BaseZMm > wall.TopZMm + 20.0) continue;
            if (cap.TopZMm < upperSurfaceUndersideZMm - 200.0) continue;
            var xyTol = (Math.Max(0.0, wall.ThicknessMm) + Math.Max(0.0, cap.ThicknessMm)) * 0.5 + 300.0;
            if (WallsTouchOrOverlap(wall, cap, xyTol)) return true;
        }
        return false;
    }

    private static List<RailingCurbMismatchFinding> CheckRailingCurbMismatches(
        IReadOnlyList<AuditWallGeometry> walls,
        IReadOnlyList<AuditStairOrRailingGeometry> stairsAndRailings)
    {
        var findings = new List<RailingCurbMismatchFinding>();
        var curbs = walls.Where(w =>
            FiniteWall(w) && !w.IsCurtainWall &&
            (w.TopZMm - w.BaseZMm) is >= 100.0 and <= 1500.0).ToArray();
        if (curbs.Length == 0) return findings;

        var seen = new HashSet<(long, long)>();
        foreach (var r in stairsAndRailings)
        {
            if (!FiniteStair(r) || r.IsHostedOnStair || !string.Equals(r.Category, "OST_StairsRailing", StringComparison.OrdinalIgnoreCase))
                continue;
            var segs = r.PathSegments;
            if (segs is null || segs.Length == 0)
            {
                var rx = r.MaxXMm - r.MinXMm;
                var ry = r.MaxYMm - r.MinYMm;
                if (Math.Min(rx, ry) <= 300.0 && Math.Max(rx, ry) >= 300.0)
                {
                    segs = rx >= ry
                        ? [new AuditRailingSegment(r.MinXMm, (r.MinYMm + r.MaxYMm) * 0.5, r.MaxXMm, (r.MinYMm + r.MaxYMm) * 0.5)]
                        : [new AuditRailingSegment((r.MinXMm + r.MaxXMm) * 0.5, r.MinYMm, (r.MinXMm + r.MaxXMm) * 0.5, r.MaxYMm)];
                }
                else
                {
                    continue;
                }
            }

            foreach (var w in curbs)
            {
                if (w.BaseZMm > r.MinZMm + 200.0 || w.BaseZMm < r.MinZMm - 1600.0 || w.TopZMm < r.MinZMm - 350.0)
                    continue;
                var wdx = w.EndXMm - w.StartXMm;
                var wdy = w.EndYMm - w.StartYMm;
                var wLen = Math.Sqrt(wdx * wdx + wdy * wdy);
                if (wLen < 250.0) continue;
                var wux = wdx / wLen;
                var wuy = wdy / wLen;
                var perpLimit = Math.Max(0.0, w.ThicknessMm) * 0.5 + 120.0;

                foreach (var seg in segs)
                {
                    var sdx = seg.EndXMm - seg.StartXMm;
                    var sdy = seg.EndYMm - seg.StartYMm;
                    var sLen = Math.Sqrt(sdx * sdx + sdy * sdy);
                    if (sLen < 250.0) continue;
                    var dot = Math.Abs((sdx / sLen) * wux + (sdy / sLen) * wuy);
                    if (dot < 0.92) continue;

                    var smx = (seg.StartXMm + seg.EndXMm) * 0.5;
                    var smy = (seg.StartYMm + seg.EndYMm) * 0.5;
                    var perp = Math.Abs((smx - w.StartXMm) * (-wuy) + (smy - w.StartYMm) * wux);
                    if (perp > perpLimit) continue;

                    var p0 = (seg.StartXMm - w.StartXMm) * wux + (seg.StartYMm - w.StartYMm) * wuy;
                    var p1 = (seg.EndXMm - w.StartXMm) * wux + (seg.EndYMm - w.StartYMm) * wuy;
                    var overlap = Math.Min(wLen, Math.Max(p0, p1)) - Math.Max(0.0, Math.Min(p0, p1));
                    if (overlap < 300.0) continue;

                    var delta = w.TopZMm - r.MinZMm;
                    if (delta > 40.0 && w.TopZMm < r.MaxZMm - 80.0 && seen.Add((r.ElementId, w.ElementId)))
                    {
                        findings.Add(new RailingCurbMismatchFinding(
                            r.ElementId, w.ElementId, Math.Round(r.MinZMm, 1), Math.Round(w.TopZMm, 1),
                            Math.Round(delta, 1), "curb_buries_railing_base"));
                        break;
                    }
                    if (delta < -40.0 && delta >= -300.0 && seen.Add((r.ElementId, w.ElementId)))
                    {
                        findings.Add(new RailingCurbMismatchFinding(
                            r.ElementId, w.ElementId, Math.Round(r.MinZMm, 1), Math.Round(w.TopZMm, 1),
                            Math.Round(delta, 1), "railing_floating_above_curb"));
                        break;
                    }
                }
            }
        }
        return findings;
    }

    private static List<UnjoinedWallRoofOverlapFinding> CheckUnjoinedWallRoofOverlaps(IReadOnlyList<AuditWallRoofPair>? pairs)
    {
        var findings = new List<UnjoinedWallRoofOverlapFinding>();
        if (pairs is null || pairs.Count == 0) return findings;
        var seen = new HashSet<(long, long)>();
        foreach (var p in pairs)
        {
            if (p.IsJoined || !double.IsFinite(p.VerticalOverlapMm) || !double.IsFinite(p.HorizontalOverlapMm)) continue;
            if (p.VerticalOverlapMm >= 20.0 && p.HorizontalOverlapMm >= 300.0 && seen.Add((p.WallId, p.RoofId)))
                findings.Add(new UnjoinedWallRoofOverlapFinding(p.WallId, p.RoofId, Math.Round(p.VerticalOverlapMm, 1), Math.Round(p.HorizontalOverlapMm, 1)));
        }
        return findings;
    }

    private static readonly string[] FireShutterCurtainNameMarkers =
    [
        "防火卷帘", "卷帘", "FJM", "Fire Shutter", "Fire Curtain", "Roller Shutter"
    ];

    private static List<CurtainWallMissingMullionsFinding> CheckCurtainWallsMissingMullions(IReadOnlyList<AuditCurtainWall> walls)
    {
        const double minDimensionMm = 1000.0;
        var findings = new List<CurtainWallMissingMullionsFinding>();
        foreach (var w in walls)
        {
            var typeName = w.TypeName ?? string.Empty;
            if (w.MullionCount != 0 || FireShutterCurtainNameMarkers.Any(m => typeName.Contains(m, StringComparison.OrdinalIgnoreCase)))
                continue;

            var length = w.MeasuredLengthMm ?? w.Geometry?.AxisLengthMm;
            var height = w.MeasuredHeightMm ?? w.Geometry?.HeightParameterMm;
            var hasLength = length is double l && double.IsFinite(l);
            var hasHeight = height is double h && double.IsFinite(h);
            if ((hasLength && length < minDimensionMm) || (hasHeight && height < minDimensionMm)) continue;

            // Retain panel-based findings for inventories that do not provide both dimensions.
            if ((hasLength && hasHeight) || w.PanelCount > 1)
                findings.Add(new(w.ElementId, typeName, w.PanelCount, w.MullionCount, w.Geometry));
        }
        return findings;
    }

    private static List<UndersizedGuardrailFinding> CheckUndersizedStandaloneGuardrails(
        IReadOnlyList<AuditStairOrRailingGeometry> stairsAndRailings,
        IReadOnlyList<AuditHorizontalSurface> floorsAndRoofs)
    {
        var findings = new List<UndersizedGuardrailFinding>();
        foreach (var r in stairsAndRailings)
        {
            if (!FiniteStair(r) || r.IsHostedOnStair || !string.Equals(r.Category, "OST_StairsRailing", StringComparison.OrdinalIgnoreCase))
                continue;
            var cx = (r.MinXMm + r.MaxXMm) * 0.5;
            var cy = (r.MinYMm + r.MaxYMm) * 0.5;
            var refZ = r.MinZMm;
            var bestTopZ = double.NegativeInfinity;
            foreach (var s in floorsAndRoofs)
            {
                if (!PointInBox(cx, cy, s, 450.0)) continue;
                if (s.TopZMm <= r.MinZMm + 80.0 && s.TopZMm >= r.MinZMm - 900.0 && s.TopZMm > bestTopZ)
                    bestTopZ = s.TopZMm;
            }
            if (double.IsFinite(bestTopZ)) refZ = bestTopZ;
            var totalHeight = r.MaxZMm - refZ;
            if (totalHeight < 1045.0)
                findings.Add(new UndersizedGuardrailFinding(r.ElementId, r.TypeName ?? string.Empty, Math.Round(r.MinZMm, 1), Math.Round(r.MaxZMm, 1), Math.Round(totalHeight, 1)));
        }
        return findings;
    }

    internal static double? ResolveOpeningWidthMm(double? instanceWidthMm, double? symbolWidthMm)
    {
        if (instanceWidthMm is double instance && double.IsFinite(instance) && instance > 50.0) return instance;
        if (symbolWidthMm is double symbol && double.IsFinite(symbol) && symbol > 50.0) return symbol;
        return null;
    }

    private static List<WideSingleLeafDoorFinding> CheckWideSingleLeafDoors(IReadOnlyList<AuditDoorGeometry>? doors)
    {
        var findings = new List<WideSingleLeafDoorFinding>();
        if (doors is null || doors.Count == 0) return findings;
        foreach (var d in doors)
        {
            if (d.WidthMm < 1400.0 || string.IsNullOrWhiteSpace(d.FamilyName)) continue;
            var isSingle = (d.FamilyName.Contains("单扇", StringComparison.OrdinalIgnoreCase) ||
                            d.FamilyName.Contains("Single", StringComparison.OrdinalIgnoreCase)) &&
                           !d.FamilyName.Contains("双扇", StringComparison.OrdinalIgnoreCase) &&
                           !d.FamilyName.Contains("Double", StringComparison.OrdinalIgnoreCase);
            if (isSingle)
                findings.Add(new WideSingleLeafDoorFinding(d.ElementId, d.FamilyName, d.TypeName, Math.Round(d.WidthMm, 1)));
        }
        return findings;
    }

    private static List<MaterialAppearanceIssueFinding> CheckMaterialAppearanceIssues(IReadOnlyList<AuditMaterialAppearance>? activeMaterials)
    {
        var findings = new List<MaterialAppearanceIssueFinding>();
        if (activeMaterials is null || activeMaterials.Count == 0) return findings;
        var active = activeMaterials.Where(m => m.IsActiveInModel).ToArray();
        foreach (var m in active)
        {
            if (m.AppearanceAssetId <= 0)
                findings.Add(new MaterialAppearanceIssueFinding(m.MaterialId, m.Name, "missing_realistic_appearance_asset"));
        }
        foreach (var grp in active.Where(m => m.AppearanceAssetId > 0 && m.HasGraphicsColor).GroupBy(m => m.AppearanceAssetId))
        {
            var items = grp.ToArray();
            if (items.Length < 2) continue;
            var conflicting = new Dictionary<long, long>();
            for (var i = 0; i < items.Length; i++)
            {
                for (var j = i + 1; j < items.Length; j++)
                {
                    if (conflicting.ContainsKey(items[i].MaterialId) && conflicting.ContainsKey(items[j].MaterialId))
                        continue;
                    var diff = Math.Abs(items[i].Red - items[j].Red) + Math.Abs(items[i].Green - items[j].Green) + Math.Abs(items[i].Blue - items[j].Blue);
                    if (diff >= 60)
                    {
                        conflicting.TryAdd(items[i].MaterialId, items[j].MaterialId);
                        conflicting.TryAdd(items[j].MaterialId, items[i].MaterialId);
                    }
                }
            }
            foreach (var material in items)
                if (conflicting.TryGetValue(material.MaterialId, out var peer))
                    findings.Add(new MaterialAppearanceIssueFinding(material.MaterialId, material.Name, "shared_appearance_asset_color_conflict", peer));
        }
        return findings;
    }

    private static bool WallsTouchOrOverlap(AuditWallGeometry a, AuditWallGeometry b, double tolMm)
    {
        return PointToSegmentDistMm(a.StartXMm, a.StartYMm, b.StartXMm, b.StartYMm, b.EndXMm, b.EndYMm) <= tolMm ||
               PointToSegmentDistMm(a.EndXMm, a.EndYMm, b.StartXMm, b.StartYMm, b.EndXMm, b.EndYMm) <= tolMm ||
               PointToSegmentDistMm(b.StartXMm, b.StartYMm, a.StartXMm, a.StartYMm, a.EndXMm, a.EndYMm) <= tolMm ||
               PointToSegmentDistMm(b.EndXMm, b.EndYMm, a.StartXMm, a.StartYMm, a.EndXMm, a.EndYMm) <= tolMm;
    }

    private static bool PointInBox(double x, double y, AuditHorizontalSurface box, double toleranceMm) =>
        x >= box.MinXMm - toleranceMm && x <= box.MaxXMm + toleranceMm &&
        y >= box.MinYMm - toleranceMm && y <= box.MaxYMm + toleranceMm;

    private static bool FiniteWall(AuditWallGeometry w) =>
        double.IsFinite(w.BaseZMm) && double.IsFinite(w.TopZMm) && double.IsFinite(w.ThicknessMm) &&
        double.IsFinite(w.StartXMm) && double.IsFinite(w.StartYMm) && double.IsFinite(w.EndXMm) && double.IsFinite(w.EndYMm);

    private static bool FiniteColumn(AuditColumnGeometry c) =>
        double.IsFinite(c.BaseZMm) && double.IsFinite(c.TopZMm) &&
        double.IsFinite(c.CenterXMm) && double.IsFinite(c.CenterYMm) &&
        double.IsFinite(c.HalfWidthXMm) && double.IsFinite(c.HalfWidthYMm);

    private static bool FiniteStair(AuditStairOrRailingGeometry s) =>
        double.IsFinite(s.MinXMm) && double.IsFinite(s.MinYMm) && double.IsFinite(s.MinZMm) &&
        double.IsFinite(s.MaxXMm) && double.IsFinite(s.MaxYMm) && double.IsFinite(s.MaxZMm);
}
