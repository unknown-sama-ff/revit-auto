using System.Text.Json;

namespace RevitAutoV27;

internal readonly record struct ArchitectureEdgeReadback(double StartXmm, double StartYmm, double StartZmm, double EndXmm, double EndYmm, double EndZmm);
internal readonly record struct ArchitectureWallReadback(long TypeId, long LevelId, double HeightMm, double OffsetMm, bool Flipped, bool Structural, ArchitectureEdgeReadback Location, long? TopLevelId = null, double TopOffsetMm = 0, IReadOnlyList<ArchitectureEdgeReadback>? Profile = null, int? LocationLine = null);
internal readonly record struct ArchitectureFloorReadback(long TypeId, long LevelId, IReadOnlyList<ArchitectureEdgeReadback> Boundary, double OffsetMm = 0, bool Structural = false, int InnerLoopCount = 0, IReadOnlyList<IReadOnlyList<ArchitectureEdgeReadback>>? InnerLoops = null);
internal readonly record struct ArchitectureHostedReadback(long TypeId, long HostId, long LevelId, long CategoryId, ArchitecturePlacementReadback Placement);
internal readonly record struct HostedOpeningTypeReadback(
    string UniqueId, ArchitectureHostedReadback Hosted, double WidthMm, double HeightMm,
    bool FacingFlipped, bool HandFlipped, bool Mirrored, string? Mark);

internal static class ArchitecturePrimaryReadbackRules
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private const double ToleranceMm = 0.01;

    public static (IReadOnlyList<(double X, double Y, double Z)> Points, double NormalX, double NormalY) ValidateWallProfile(JsonElement op)
    {
        foreach (var forbidden in new[] { "start", "end", "heightMm", "offsetMm", "topLevelId", "topOffsetMm", "locationLine" })
        {
            if (JsonDefaults.Has(op, forbidden))
                throw Invalid($"create_wall profile mode cannot be combined with '{forbidden}'.");
        }
        if (!op.TryGetProperty("profile", out var profileEl) || profileEl.ValueKind != JsonValueKind.Array)
            throw Invalid("create_wall profile must be an array of 3..256 XYZ points.");

        var raw = new List<(double X, double Y, double Z)>();
        foreach (var pt in profileEl.EnumerateArray())
        {
            PlanRules.Point(pt);
            if (!JsonDefaults.Has(pt, "zMm"))
                throw Invalid("Every create_wall profile point requires explicit xMm, yMm, and zMm.");
            raw.Add((PlanRules.Number(pt, "xMm"), PlanRules.Number(pt, "yMm"), PlanRules.Number(pt, "zMm")));
        }
        if (raw.Count is < 3 or > 256)
            throw Invalid("create_wall profile requires 3..256 points.");
        if (raw.Count > 3 && ClosePoint(raw[0].X, raw[0].Y, raw[0].Z, raw[^1].X, raw[^1].Y, raw[^1].Z))
            raw.RemoveAt(raw.Count - 1);
        if (raw.Count < 3)
            throw Invalid("create_wall profile requires at least 3 distinct vertices.");

        for (var i = 0; i < raw.Count; i++)
        {
            var a = raw[i];
            var b = raw[(i + 1) % raw.Count];
            var len = Math.Sqrt(Math.Pow(b.X - a.X, 2) + Math.Pow(b.Y - a.Y, 2) + Math.Pow(b.Z - a.Z, 2));
            if (!double.IsFinite(len) || len < 1.0)
                throw Invalid($"create_wall profile edge {i} is shorter than 1 mm.");
        }

        // Find the widest horizontal XY pair to anchor the vertical wall plane cleanly.
        var maxDistSq = -1.0;
        var p0 = raw[0];
        var p1 = raw[0];
        for (var i = 0; i < raw.Count; i++)
        {
            for (var j = i + 1; j < raw.Count; j++)
            {
                var dx = raw[j].X - raw[i].X;
                var dy = raw[j].Y - raw[i].Y;
                var dSq = dx * dx + dy * dy;
                if (dSq > maxDistSq) { maxDistSq = dSq; p0 = raw[i]; p1 = raw[j]; }
            }
        }
        var dXY = Math.Sqrt(maxDistSq);
        if (!double.IsFinite(dXY) || dXY < 1.0)
            throw Invalid("create_wall profile must span at least 1 mm horizontally.");

        var ux = (p1.X - p0.X) / dXY;
        var uy = (p1.Y - p0.Y) / dXY;
        var nx = -uy;
        var ny = ux;

        var proj = new (double S, double Z)[raw.Count];
        var minZ = double.PositiveInfinity;
        var maxZ = double.NegativeInfinity;
        for (var i = 0; i < raw.Count; i++)
        {
            var dx = raw[i].X - p0.X;
            var dy = raw[i].Y - p0.Y;
            var offPlane = Math.Abs(dx * nx + dy * ny);
            if (!double.IsFinite(offPlane) || offPlane > 0.5)
                throw Invalid($"create_wall profile vertex {i} deviates {offPlane:F2} mm from the vertical wall plane (max 0.5 mm).");
            proj[i] = (dx * ux + dy * uy, raw[i].Z);
            if (raw[i].Z < minZ) minZ = raw[i].Z;
            if (raw[i].Z > maxZ) maxZ = raw[i].Z;
        }
        if (maxZ - minZ < 1.0)
            throw Invalid("create_wall profile must span at least 1 mm vertically.");

        double area2 = 0;
        for (var i = 0; i < proj.Length; i++)
        {
            var a = proj[i];
            var b = proj[(i + 1) % proj.Length];
            area2 += a.S * b.Z - b.S * a.Z;
        }
        if (!double.IsFinite(area2) || Math.Abs(area2) * 0.5 < 1.0)
            throw Invalid("create_wall profile must enclose a non-degenerate vertical area (>= 1 mm^2).");

        // Reject self-intersecting non-adjacent edges in the vertical (s, z) plane.
        for (var i = 0; i < proj.Length; i++)
        {
            var a1 = proj[i];
            var a2 = proj[(i + 1) % proj.Length];
            for (var j = i + 2; j < proj.Length; j++)
            {
                if (i == 0 && j == proj.Length - 1) continue;
                var b1 = proj[j];
                var b2 = proj[(j + 1) % proj.Length];
                if (SegmentsIntersect2D(a1, a2, b1, b2))
                    throw Invalid($"create_wall profile edges {i} and {j} self-intersect.");
            }
        }

        return (raw, nx, ny);
    }

    public static void RequireProfiledWall(JsonElement op, ArchitectureWallReadback actual)
    {
        var (expectedPoints, _, _) = ValidateWallProfile(op);
        var expectedEdges = expectedPoints.Select((pt, index) =>
        {
            var next = expectedPoints[(index + 1) % expectedPoints.Count];
            return new ArchitectureEdgeReadback(pt.X, pt.Y, pt.Z, next.X, next.Y, next.Z);
        }).ToArray();
        var expectedTypeId = JsonDefaults.Int64(op, "wallTypeId") ?? throw Invalid("Wall type readback requires wallTypeId.");
        var expectedLevelId = JsonDefaults.Int64(op, "levelId") ?? throw Invalid("Wall level readback requires levelId.");
        var expectedStructural = JsonDefaults.Bool(op, "structural");
        var boundaryOk = actual.Profile is not null && SameBoundary(expectedEdges, actual.Profile);
        if (expectedTypeId <= 0 || expectedLevelId <= 0 ||
            actual.TypeId != expectedTypeId || actual.LevelId != expectedLevelId ||
            actual.Structural != expectedStructural || !boundaryOk)
        {
            var actualEdgeCount = actual.Profile?.Count ?? 0;
            var expectedSample = expectedEdges.Length > 0
                ? $"({expectedEdges[0].StartXmm:F1},{expectedEdges[0].StartYmm:F1},{expectedEdges[0].StartZmm:F1})->({expectedEdges[0].EndXmm:F1},{expectedEdges[0].EndYmm:F1},{expectedEdges[0].EndZmm:F1})"
                : "none";
            var actualSample = actual.Profile is { Count: > 0 }
                ? $"({actual.Profile[0].StartXmm:F1},{actual.Profile[0].StartYmm:F1},{actual.Profile[0].StartZmm:F1})->({actual.Profile[0].EndXmm:F1},{actual.Profile[0].EndYmm:F1},{actual.Profile[0].EndZmm:F1})"
                : "none";
            throw Invalid(
                $"Native profiled wall type, level, structural flag or sketch boundary differs from the reviewed operation; roll back. " +
                $"Expected type={expectedTypeId} level={expectedLevelId} structural={expectedStructural} edges={expectedEdges.Length} first={expectedSample}; " +
                $"actual type={actual.TypeId} level={actual.LevelId} structural={actual.Structural} edges={actualEdgeCount} first={actualSample}.");
        }
    }

    // Revit may anchor the profile minimum Z to the selected level on creation. Only compensate
    // a proven uniform translation anchored to the native WALL_BASE_OFFSET; never reshape a profile.
    internal static double? ProfileBaseOffsetCorrection(JsonElement op, ArchitectureWallReadback actual,double levelMm)
    {
        var (points,_,_)=ValidateWallProfile(op);
        if(actual.Profile is not {Count:>=3} edges || !double.IsFinite(levelMm) ||
            !double.IsFinite(actual.OffsetMm) || edges.Any(e=>!double.IsFinite(e.StartZmm)||!double.IsFinite(e.EndZmm)))
            throw Invalid("Native profiled wall base offset or sketch is unreadable.");
        double expectedBottom=points.Min(p=>p.Z), nativeBottom=edges.Min(e=>Math.Min(e.StartZmm,e.EndZmm));
        double delta=expectedBottom-nativeBottom;
        if(Math.Abs(delta)<=ToleranceMm)
        {
            RequireProfiledWall(op,actual);
            return null;
        }
        var translated=edges.Select(e=>e with {StartZmm=e.StartZmm+delta,EndZmm=e.EndZmm+delta}).ToArray();
        RequireProfiledWall(op,actual with {Profile=translated});
        double targetOffset=expectedBottom-levelMm;
        if(Math.Abs(nativeBottom-(levelMm+actual.OffsetMm))>ToleranceMm ||
            Math.Abs(actual.OffsetMm+delta-targetOffset)>ToleranceMm || !double.IsFinite(targetOffset))
            throw Invalid("Native profiled wall has an unexplained level/offset relationship; no corrective write allowed.");
        return targetOffset;
    }

    private static bool SegmentsIntersect2D((double S, double Z) a1, (double S, double Z) a2, (double S, double Z) b1, (double S, double Z) b2)
    {
        static double Cross((double S, double Z) o, (double S, double Z) p, (double S, double Z) q) =>
            (p.S - o.S) * (q.Z - o.Z) - (p.Z - o.Z) * (q.S - o.S);
        static bool OnSeg((double S, double Z) p, (double S, double Z) q, (double S, double Z) r) =>
            r.S <= Math.Max(p.S, q.S) + 1e-6 && r.S >= Math.Min(p.S, q.S) - 1e-6 &&
            r.Z <= Math.Max(p.Z, q.Z) + 1e-6 && r.Z >= Math.Min(p.Z, q.Z) - 1e-6;
        var d1 = Cross(a1, a2, b1);
        var d2 = Cross(a1, a2, b2);
        var d3 = Cross(b1, b2, a1);
        var d4 = Cross(b1, b2, a2);
        if (((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) &&
            ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6))) return true;
        if (Math.Abs(d1) <= 1e-6 && OnSeg(a1, a2, b1)) return true;
        if (Math.Abs(d2) <= 1e-6 && OnSeg(a1, a2, b2)) return true;
        if (Math.Abs(d3) <= 1e-6 && OnSeg(b1, b2, a1)) return true;
        if (Math.Abs(d4) <= 1e-6 && OnSeg(b1, b2, a2)) return true;
        return false;
    }

    public static void RequireWall(JsonElement op, ArchitectureWallReadback actual)
    {
        var start = Point(JsonDefaults.Get(op, "start"));
        var end = Point(JsonDefaults.Get(op, "end"));
        var topLevelId = JsonDefaults.Int64(op, "topLevelId");
        var topOffsetMm = JsonDefaults.Double(op, "topOffsetMm") ?? 0;
        var expected = new ArchitectureWallReadback(
            JsonDefaults.Int64(op, "wallTypeId") ?? throw Invalid("Wall type readback requires wallTypeId."),
            JsonDefaults.Int64(op, "levelId") ?? throw Invalid("Wall level readback requires levelId."),
            PlanRules.Number(op, "heightMm"), JsonDefaults.Double(op, "offsetMm") ?? 0,
            JsonDefaults.Bool(op, "flip"), JsonDefaults.Bool(op, "structural"),
            new(start.X, start.Y, start.Z, end.X, end.Y, end.Z),
            topLevelId, topOffsetMm, LocationLine: WallLocationLine(op));
        RequireWall(expected, actual);
    }

    public static void RequireWall(ArchitectureWallReadback expected, ArchitectureWallReadback actual)
    {
        var direct = SameSegment(expected.Location, actual.Location);
        var reverse = SameSegment(expected.Location, Reverse(actual.Location));
        var topOk = expected.TopLevelId is long expectedTop
            ? expectedTop > 0 && actual.TopLevelId == expectedTop && Close(actual.TopOffsetMm, expected.TopOffsetMm)
            : actual.TopLevelId is null;
        if (expected.TypeId <= 0 || expected.LevelId <= 0 || actual.TypeId != expected.TypeId || actual.LevelId != expected.LevelId ||
            !topOk || !Close(actual.HeightMm, expected.HeightMm) || !Close(actual.OffsetMm, expected.OffsetMm) ||
            actual.Structural != expected.Structural ||
            (expected.LocationLine is int locationLine && actual.LocationLine != locationLine) ||
            !(direct && actual.Flipped == expected.Flipped || reverse && actual.Flipped != expected.Flipped))
            throw Invalid(
                $"Native wall type, level, height, offset, flags or location differs from the reviewed operation; roll back. " +
                $"Expected start=({expected.Location.StartXmm:F2},{expected.Location.StartYmm:F2},{expected.Location.StartZmm:F2}) " +
                $"end=({expected.Location.EndXmm:F2},{expected.Location.EndYmm:F2},{expected.Location.EndZmm:F2}) H={expected.HeightMm:F2} topLevel={expected.TopLevelId?.ToString() ?? "unconnected"}; " +
                $"actual start=({actual.Location.StartXmm:F2},{actual.Location.StartYmm:F2},{actual.Location.StartZmm:F2}) " +
                $"end=({actual.Location.EndXmm:F2},{actual.Location.EndYmm:F2},{actual.Location.EndZmm:F2}) H={actual.HeightMm:F2} topLevel={actual.TopLevelId?.ToString() ?? "unconnected"}.");
    }

    internal static int? WallLocationLine(JsonElement operation)
    {
        if (!operation.TryGetProperty("locationLine", out var val)) return null;
        if (val.ValueKind != JsonValueKind.String || val.GetString() is not { } name)
            throw Invalid("create_wall locationLine must be a string.");
        return name switch
        {
            "WallCenterline" => 0,
            "CoreCenterline" => 1,
            "FinishFaceExterior" => 2,
            "FinishFaceInterior" => 3,
            "CoreFaceExterior" => 4,
            "CoreFaceInterior" => 5,
            _ => throw Invalid($"Unsupported create_wall locationLine '{name}'. Expected WallCenterline, CoreCenterline, FinishFaceExterior, FinishFaceInterior, CoreFaceExterior, or CoreFaceInterior.")
        };
    }

    internal static IReadOnlyList<IReadOnlyList<(double X, double Y)>> FloorInnerLoops(JsonElement operation)
    {
        if (!operation.TryGetProperty("innerLoops", out var loopsEl))
            return [];
        if (loopsEl.ValueKind != JsonValueKind.Array)
            throw Invalid("create_floor innerLoops must be an array of closed point loops.");
        var result = new List<IReadOnlyList<(double X, double Y)>>();
        var loopIndex = 0;
        foreach (var loopEl in loopsEl.EnumerateArray())
        {
            if (loopEl.ValueKind != JsonValueKind.Array)
                throw Invalid($"create_floor innerLoops[{loopIndex}] must be an array of 3+ points.");
            var pts = new List<(double X, double Y)>();
            foreach (var p in loopEl.EnumerateArray())
            {
                PlanRules.Point(p);
                pts.Add((PlanRules.Number(p, "xMm"), PlanRules.Number(p, "yMm")));
            }
            if (pts.Count > 3 && Close(pts[0].X, pts[^1].X) && Close(pts[0].Y, pts[^1].Y))
                pts.RemoveAt(pts.Count - 1);
            if (pts.Count < 3)
                throw Invalid($"create_floor innerLoops[{loopIndex}] requires at least 3 distinct points.");
            result.Add(pts);
            loopIndex++;
            if (result.Count > 32)
                throw Invalid("create_floor innerLoops supports at most 32 cutout loops.");
        }
        return result;
    }

    // Revit's horizontal-boundary validator already checks curve intersections.
    internal static void RequireFloorCutoutContainment(IReadOnlyList<(double X, double Y)> boundary,
        IReadOnlyList<IReadOnlyList<(double X, double Y)>> innerLoops)
    {
        static bool Contains(IReadOnlyList<(double X, double Y)> loop, (double X, double Y) point)
        {
            var inside = false;
            for (var i = 0; i < loop.Count; i++)
            {
                var a = loop[i];
                var b = loop[(i + 1) % loop.Count];
                if ((a.Y > point.Y) != (b.Y > point.Y) &&
                    point.X < a.X + (b.X - a.X) * (point.Y - a.Y) / (b.Y - a.Y))
                    inside = !inside;
            }
            return inside;
        }

        for (var i = 0; i < innerLoops.Count; i++)
        {
            var point = innerLoops[i][0];
            if (!Contains(boundary, point) ||
                innerLoops.Where((_, index) => index != i).Any(loop => Contains(loop, point)))
                throw Invalid($"Floor innerLoops[{i}] must be a cutout inside the outer boundary and outside every other cutout.");
        }
    }

    internal static bool FloorStructural(JsonElement operation) =>
        JsonDefaults.Get(operation, "structural").ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False or JsonValueKind.Undefined => false,
            _ => throw Invalid("create_floor structural must be a boolean.")
        };

    internal static double FloorOffsetMm(JsonElement operation)
    {
        var value = JsonDefaults.Get(operation, "offsetMm");
        if (value.ValueKind == JsonValueKind.Undefined) return 0;
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var offsetMm) || !double.IsFinite(offsetMm))
            throw Invalid("create_floor offsetMm must be a finite number.");
        return offsetMm;
    }

    public static void RequireFloor(JsonElement op, ArchitectureFloorReadback actual)
    {
        var expectedPoints = JsonDefaults.Array(op, "boundary").Select(Point).ToArray();
        // FloorLoop already accepts and removes an explicitly repeated closing point.
        if (expectedPoints.Length > 3 && expectedPoints[0] == expectedPoints[^1]) expectedPoints = expectedPoints[..^1];
        if (expectedPoints.Length < 3) throw Invalid("Floor readback requires at least three boundary points.");
        var expected = expectedPoints.Select((point, index) =>
        {
            var next = expectedPoints[(index + 1) % expectedPoints.Length];
            return new ArchitectureEdgeReadback(point.X, point.Y, point.Z, next.X, next.Y, next.Z);
        }).ToArray();
        var typeId = JsonDefaults.Int64(op, "floorTypeId") ?? throw Invalid("Floor type readback requires floorTypeId.");
        var levelId = JsonDefaults.Int64(op, "levelId") ?? throw Invalid("Floor level readback requires levelId.");
        var z = expectedPoints[0].Z;
        var innerLoops = FloorInnerLoops(op).Select(loop => (IReadOnlyList<ArchitectureEdgeReadback>)loop.Select((p, i) =>
        {
            var next = loop[(i + 1) % loop.Count];
            return new ArchitectureEdgeReadback(p.X, p.Y, z, next.X, next.Y, z);
        }).ToArray()).ToArray();
        RequireFloor(new ArchitectureFloorReadback(typeId, levelId, expected, OffsetMm: FloorOffsetMm(op),
            Structural: FloorStructural(op), InnerLoopCount: innerLoops.Length, InnerLoops: innerLoops), actual);
    }

    public static void RequireFloor(ArchitectureFloorReadback expected, ArchitectureFloorReadback actual)
    {
        if (expected.TypeId <= 0 || expected.LevelId <= 0 || actual.TypeId != expected.TypeId || actual.LevelId != expected.LevelId ||
            !Close(expected.OffsetMm, actual.OffsetMm) || actual.Structural != expected.Structural ||
            actual.InnerLoopCount != expected.InnerLoopCount || !SameBoundary(expected.Boundary, actual.Boundary) ||
            expected.InnerLoopCount > 0 && !SameFloorCutouts(expected, actual))
            throw Invalid("Native floor type, level, offset, structural flag, boundary or cutout geometry differs from the reviewed operation; roll back.");
    }

    private static bool SameFloorCutouts(ArchitectureFloorReadback expected, ArchitectureFloorReadback actual)
    {
        if (expected.InnerLoops is null || actual.InnerLoops is null ||
            expected.InnerLoops.Count != expected.InnerLoopCount || actual.InnerLoops.Count != expected.InnerLoopCount)
            return false;
        var unmatched = actual.InnerLoops.ToList();
        foreach (var loop in expected.InnerLoops)
        {
            var index = unmatched.FindIndex(candidate => SameBoundary(loop, candidate));
            if (index < 0) return false;
            unmatched.RemoveAt(index);
        }
        return true;
    }

    public static void RequireHosted(ArchitectureHostedReadback expected, ArchitectureHostedReadback actual)
    {
        if (expected.TypeId <= 0 || expected.HostId <= 0 || expected.LevelId <= 0 || expected.CategoryId >= 0 ||
            actual.TypeId != expected.TypeId || actual.HostId != expected.HostId || actual.LevelId != expected.LevelId || actual.CategoryId != expected.CategoryId)
            throw Invalid("Native door/window type, wall host, level or category differs from the reviewed placement; roll back.");
        ArchitecturePlacementReadbackRules.Require(expected.Placement, actual.Placement);
    }

    internal static IReadOnlyList<(double Left, double Right, double Bottom, double Top)> ReadWallEndNotches(
        IReadOnlyList<(double X, double Z)> ring, double wallLength, double station, double width, double height)
    {
        const double tolerance = .10;
        var result = new List<(double, double, double, double)>();
        bool Near(double a, double b) => Math.Abs(a - b) <= tolerance;
        if (!double.IsFinite(wallLength) || !double.IsFinite(station) || !double.IsFinite(width) ||
            !double.IsFinite(height) || wallLength <= 0 || width <= .2 || height <= .2 || ring.Count < 8 ||
            ring.Any(p => !double.IsFinite(p.X) || !double.IsFinite(p.Z))) return result;
        (double X, double Z) P(int i) => ring[(i + ring.Count) % ring.Count];
        for (var i = 0; i < ring.Count; i++)
        {
            var a=P(i); var b=P(i+1); var c=P(i+2); var d=P(i+3);
            var previous=P(i-1); var next=P(i+4);
            if (!Near(a.X,d.X) || !Near(b.X,c.X) || !Near(a.Z,b.Z) || !Near(c.Z,d.Z) ||
                !Near(previous.X,a.X) || !Near(next.X,d.X) ||
                (previous.Z-a.Z)*(d.Z-a.Z) >= 0 || (next.Z-d.Z)*(a.Z-d.Z) >= 0 ||
                (!Near(a.X,0) && !Near(a.X,wallLength))) continue;
            var left=Math.Min(a.X,b.X); var right=Math.Max(a.X,b.X);
            var bottom=Math.Min(a.Z,d.Z); var top=Math.Max(a.Z,d.Z);
            if (left < -tolerance || right > wallLength+tolerance || !Near(right-left,width) ||
                !Near(top-bottom,height) || Math.Abs((left+right)/2-station)>2) continue;
            result.Add((left,right,bottom,top));
        }
        return result;
    }

    internal static bool SameOpeningSize(double widthMm, double heightMm, double otherWidthMm, double otherHeightMm) =>
        widthMm > 0 && heightMm > 0 && otherWidthMm > 0 && otherHeightMm > 0 &&
        Math.Abs(widthMm - otherWidthMm) <= 1.0 && Math.Abs(heightMm - otherHeightMm) <= 1.0;

    internal static HostedOpeningTypeReadback ExpectedHostedOpeningType(HostedOpeningTypeReadback before,
        long typeId, double widthMm, double heightMm, bool allowSizeChange = false)
    {
        if (!SameOpeningSize(widthMm, heightMm, widthMm, heightMm) ||
            (!allowSizeChange && !SameOpeningSize(before.WidthMm, before.HeightMm, widthMm, heightMm)))
            throw new BridgeException("invalid_hosted_opening_type_change",
                "The target must have finite positive nominal dimensions and match the original within 1 mm unless allowSizeChange is true.");
        return before with { Hosted = before.Hosted with { TypeId = typeId }, WidthMm = widthMm, HeightMm = heightMm };
    }

    internal static bool IsFlushFrame(double hostFaceA, double hostFaceB, double frameMin, double frameMax,
        double hostStart, double hostEnd, double bodyStart, double bodyEnd, double toleranceMm = .5) =>
        new[] {hostFaceA, hostFaceB, frameMin, frameMax, hostStart, hostEnd, bodyStart, bodyEnd, toleranceMm}.All(double.IsFinite)
        && toleranceMm is > 0 and <= 1 && Math.Abs(hostFaceA-hostFaceB)>toleranceMm
        && frameMax>frameMin && hostEnd>hostStart && bodyEnd>bodyStart
        && Math.Abs(frameMin-Math.Min(hostFaceA,hostFaceB))<=toleranceMm
        && Math.Abs(frameMax-Math.Max(hostFaceA,hostFaceB))<=toleranceMm
        && bodyStart >= hostStart-toleranceMm && bodyEnd <= hostEnd+toleranceMm;

    internal static void RequireHostedOpeningType(HostedOpeningTypeReadback expected, HostedOpeningTypeReadback actual)
    {
        RequireHosted(expected.Hosted, actual.Hosted);
        if (string.IsNullOrEmpty(expected.UniqueId) || actual.UniqueId != expected.UniqueId ||
            !SameOpeningSize(expected.WidthMm, expected.HeightMm, actual.WidthMm, actual.HeightMm) ||
            expected.FacingFlipped != actual.FacingFlipped || expected.HandFlipped != actual.HandFlipped ||
            expected.Mirrored != actual.Mirrored || expected.Mark != actual.Mark)
            throw Invalid("Hosted opening identity, nominal size, orientation or mark changed during type replacement; roll back.");
    }

    private static bool SameBoundary(IReadOnlyList<ArchitectureEdgeReadback> expected, IReadOnlyList<ArchitectureEdgeReadback> actual)
    {
        if (expected is null || actual is null || expected.Count != actual.Count || expected.Count < 3 ||
            expected.Any(edge => !Finite(edge)) || actual.Any(edge => !Finite(edge))) return false;
        for (var offset = 0; offset < actual.Count; offset++)
        {
            if (MatchesDirection(expected, actual, offset, false) || MatchesDirection(expected, actual, offset, true)) return true;
        }
        return false;
    }

    private static bool MatchesDirection(IReadOnlyList<ArchitectureEdgeReadback> expected, IReadOnlyList<ArchitectureEdgeReadback> actual, int offset, bool reverse)
    {
        for (var i = 0; i < expected.Count; i++)
        {
            var index = reverse ? (offset - i + actual.Count * 2) % actual.Count : (offset + i) % actual.Count;
            var edge = reverse ? Reverse(actual[index]) : actual[index];
            if (!SameSegment(expected[i], edge)) return false;
        }
        return true;
    }

    private static ArchitectureEdgeReadback Reverse(ArchitectureEdgeReadback edge) => new(edge.EndXmm, edge.EndYmm, edge.EndZmm, edge.StartXmm, edge.StartYmm, edge.StartZmm);
    private static bool SameSegment(ArchitectureEdgeReadback expected, ArchitectureEdgeReadback actual) =>
        Finite(actual) && ClosePoint(expected.StartXmm, expected.StartYmm, expected.StartZmm, actual.StartXmm, actual.StartYmm, actual.StartZmm) &&
        ClosePoint(expected.EndXmm, expected.EndYmm, expected.EndZmm, actual.EndXmm, actual.EndYmm, actual.EndZmm);
    private static bool ClosePoint(double ax, double ay, double az, double bx, double by, double bz)
    {
        var distance = Math.Sqrt(Math.Pow(ax - bx, 2) + Math.Pow(ay - by, 2) + Math.Pow(az - bz, 2));
        return double.IsFinite(distance) && distance <= ToleranceMm;
    }
    private static bool Close(double expected, double actual) => double.IsFinite(expected) && double.IsFinite(actual) && Math.Abs(expected - actual) <= ToleranceMm;
    private static bool Finite(ArchitectureEdgeReadback edge) => new[] { edge.StartXmm, edge.StartYmm, edge.StartZmm, edge.EndXmm, edge.EndYmm, edge.EndZmm }.All(double.IsFinite);
    private static (double X, double Y, double Z) Point(JsonElement point)
    {
        PlanRules.Point(point);
        return (PlanRules.Number(point, "xMm"), PlanRules.Number(point, "yMm"), JsonDefaults.Double(point, "zMm") ?? 0);
    }
}
