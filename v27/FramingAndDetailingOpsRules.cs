using System.Text.Json;

namespace RevitAutoV27;

// Pure C# rules & deterministic geometry planners for 6 high-frequency framing/detailing operations:
// attach_wall_top_base, fix_wall_corners, set_polygonal_view_crop,
// resolve_annotation_overlaps, create_wall_stud_framing, create_ceiling_grid_framing.
// Zero Revit API dependencies so CoreTests runs offline.
internal static class FramingAndDetailingOpsRules
{
    internal const string Feature = "framing-and-detailing-ops-v1";

    internal const string AttachWallTopBase = "attach_wall_top_base";
    internal const string FixWallCorners = "fix_wall_corners";
    internal const string SetPolygonalViewCrop = "set_polygonal_view_crop";
    internal const string ResolveAnnotationOverlaps = "resolve_annotation_overlaps";
    internal const string CreateWallStudFraming = "create_wall_stud_framing";
    internal const string CreateCeilingGridFraming = "create_ceiling_grid_framing";

    private static readonly HashSet<string> WriteOps = new(StringComparer.Ordinal)
    {
        AttachWallTopBase,
        FixWallCorners,
        SetPolygonalViewCrop,
        ResolveAnnotationOverlaps,
        CreateWallStudFraming,
        CreateCeilingGridFraming
    };

    internal static bool IsWriteOperation(string? opType) => opType is not null && WriteOps.Contains(opType);

    internal readonly record struct Point2D(double X, double Y);
    internal readonly record struct Segment2D(long Id, Point2D Start, Point2D End);
    internal readonly record struct CornerFixCandidate(long WallAId, int EndIndexA, long WallBId, int EndIndexB, Point2D Intersection, double ShiftAMm, double ShiftBMm);
    internal readonly record struct Box2D(long Id, double MinX, double MinY, double MaxX, double MaxY)
    {
        internal double Width => MaxX - MinX;
        internal double Height => MaxY - MinY;
        internal double CenterX => (MinX + MaxX) * 0.5;
        internal double CenterY => (MinY + MaxY) * 0.5;
        internal Box2D Translate(double dx, double dy) => new(Id, MinX + dx, MinY + dy, MaxX + dx, MaxY + dy);
        internal bool Overlaps(Box2D other, double pad = 0) =>
            MinX - pad < other.MaxX && MaxX + pad > other.MinX &&
            MinY - pad < other.MaxY && MaxY + pad > other.MinY;
    }
    internal sealed record OverlapMove(long Id, double DxMm, double DyMm);
    internal sealed record OverlapResolution(OverlapMove[] Moves, int InitialOverlaps, int RemainingOverlaps, long[] UnresolvedIds);
    internal readonly record struct Interval1D(double StartMm, double EndMm);
    internal sealed record WallStudPlan(double[] StudStationsMm, double[] JambStationsMm, bool IncludeTracks);
    internal sealed record CeilingGridPlan(double[] MainRunnerOffsetsMm, double[] CrossFurringOffsetsMm, Point2D[] HangerPointsMm);

    internal static void ValidateOperationJson(string opType, JsonElement op)
    {
        switch (opType)
        {
            case AttachWallTopBase:
                RequirePositiveId(op, "wallId");
                RequirePositiveId(op, "targetId");
                var loc = (JsonDefaults.String(op, "location") ?? "").Trim().ToLowerInvariant();
                if (loc is not ("top" or "base"))
                    throw new BridgeException("invalid_operation", "attach_wall_top_base requires location='top' or 'base'.");
                var act = (JsonDefaults.String(op, "action") ?? "attach").Trim().ToLowerInvariant();
                if (act is not ("attach" or "detach"))
                    throw new BridgeException("invalid_operation", "attach_wall_top_base action must be 'attach' or 'detach'.");
                break;

            case FixWallCorners:
                bool hasWalls = op.TryGetProperty("wallIds", out var wIds) && wIds.ValueKind == JsonValueKind.Array;
                bool hasLevel = JsonDefaults.Int64(op, "levelId") is > 0;
                if (!hasWalls && !hasLevel)
                    throw new BridgeException("invalid_operation", "fix_wall_corners requires wallIds (2..200) or levelId.");
                if (hasWalls)
                {
                    var count = 0;
                    foreach (var item in wIds.EnumerateArray())
                    {
                        if (item.ValueKind != JsonValueKind.Number || !item.TryGetInt64(out var id) || id <= 0)
                            throw new BridgeException("invalid_operation", "wallIds must contain positive integers.");
                        count++;
                    }
                    if (count is < 2 or > 200)
                        throw new BridgeException("invalid_operation", "fix_wall_corners requires 2..200 wallIds.");
                }
                ValidateOptionalRange(op, "maxGapMm", 1, 300);
                break;

            case SetPolygonalViewCrop:
                RequirePositiveId(op, "viewId");
                bool reset = JsonDefaults.Bool(op, "reset");
                if (!reset)
                {
                    if (!op.TryGetProperty("boundary", out var bEl) || bEl.ValueKind != JsonValueKind.Array)
                        throw new BridgeException("invalid_operation", "set_polygonal_view_crop requires boundary polygon (3..128 points) or reset=true.");
                    var pts = ParsePolygon2D(bEl);
                    if (pts.Length is < 3 or > 128)
                        throw new BridgeException("invalid_operation", "Crop polygon needs 3..128 points.");
                    if (PolygonArea2D(pts) < 100.0)
                        throw new BridgeException("invalid_operation", "Crop polygon area is degenerate (< 100 mm^2).");
                }
                break;

            case ResolveAnnotationOverlaps:
                RequirePositiveId(op, "viewId");
                ValidateOptionalRange(op, "paddingMm", 0, 50);
                ValidateOptionalRange(op, "maxDisplacementMm", 5, 500);
                if (op.TryGetProperty("maxIterations", out var itEl) && itEl.ValueKind != JsonValueKind.Null)
                {
                    if (itEl.ValueKind != JsonValueKind.Number || !itEl.TryGetInt32(out var it) || it < 1 || it > 30)
                        throw new BridgeException("invalid_operation", "maxIterations must be 1..30.");
                }
                break;

            case CreateWallStudFraming:
                RequirePositiveId(op, "wallId");
                ValidateOptionalRange(op, "studSpacingMm", 200, 1200);
                ValidateOptionalRange(op, "studWidthMm", 25, 150);
                ValidateOptionalRange(op, "studDepthMm", 30, 250);
                ValidateOptionalGroupTag(op);
                break;

            case CreateCeilingGridFraming:
                RequirePositiveId(op, "ceilingId");
                ValidateOptionalRange(op, "mainRunnerSpacingMm", 600, 1800);
                ValidateOptionalRange(op, "crossFurringSpacingMm", 300, 1200);
                ValidateOptionalRange(op, "hangerSpacingMm", 600, 1800);
                ValidateOptionalRange(op, "plenumHeightMm", 100, 4000);
                ValidateOptionalGroupTag(op);
                break;

            default:
                throw new BridgeException("unsupported_operation", $"Unsupported framing/detailing operation '{opType}'.");
        }
    }

    private static void RequirePositiveId(JsonElement op, string field)
    {
        if (JsonDefaults.Int64(op, field) is not > 0)
            throw new BridgeException("invalid_operation", $"{field} must be a positive element ID.");
    }

    private static void ValidateOptionalRange(JsonElement op, string field, double min, double max)
    {
        if (!op.TryGetProperty(field, out var el) || el.ValueKind == JsonValueKind.Null) return;
        if (el.ValueKind != JsonValueKind.Number || !el.TryGetDouble(out var v) || !double.IsFinite(v) || v < min || v > max)
            throw new BridgeException("invalid_operation", $"{field} must be between {min} and {max}.");
    }

    private static void ValidateOptionalGroupTag(JsonElement op)
    {
        if (!op.TryGetProperty("groupTag", out var el) || el.ValueKind == JsonValueKind.Null) return;
        var s = el.ValueKind == JsonValueKind.String ? el.GetString()?.Trim() : null;
        if (string.IsNullOrEmpty(s) || s.Length > 64)
            throw new BridgeException("invalid_operation", "groupTag must be a string of 1..64 characters.");
    }

    internal static Point2D[] ParsePolygon2D(JsonElement arr)
    {
        var pts = new List<Point2D>();
        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object ||
                !item.TryGetProperty("xMm", out var xEl) || !xEl.TryGetDouble(out var x) || !double.IsFinite(x) ||
                !item.TryGetProperty("yMm", out var yEl) || !yEl.TryGetDouble(out var y) || !double.IsFinite(y))
                throw new BridgeException("invalid_operation", "Each polygon point requires finite xMm and yMm.");
            pts.Add(new Point2D(x, y));
        }
        // Drop closing duplicate point if identical to first
        if (pts.Count >= 4 && Distance(pts[0], pts[^1]) < 1e-6) pts.RemoveAt(pts.Count - 1);
        return pts.ToArray();
    }

    internal static double PolygonArea2D(Point2D[] pts)
    {
        double area2 = 0;
        for (int i = 0; i < pts.Length; i++)
        {
            var a = pts[i];
            var b = pts[(i + 1) % pts.Length];
            area2 += a.X * b.Y - b.X * a.Y;
        }
        return Math.Abs(area2) * 0.5;
    }

    internal static double Distance(Point2D a, Point2D b) => double.Hypot(a.X - b.X, a.Y - b.Y);

    // Find open L/T wall corners where extending wall endpoints <= maxGapMm meets cleanly.
    internal static CornerFixCandidate[] FindCornerFixes(Segment2D[] walls, double maxGapMm)
    {
        var fixes = new List<CornerFixCandidate>();
        var claimedEnds = new HashSet<(long, int)>();

        for (int i = 0; i < walls.Length; i++)
        {
            var a = walls[i];
            double ax = a.End.X - a.Start.X, ay = a.End.Y - a.Start.Y;
            double lenA = double.Hypot(ax, ay);
            if (lenA < 10.0) continue;

            for (int j = i + 1; j < walls.Length; j++)
            {
                var b = walls[j];
                double bx = b.End.X - b.Start.X, by = b.End.Y - b.Start.Y;
                double lenB = double.Hypot(bx, by);
                if (lenB < 10.0) continue;

                double det = ax * by - ay * bx;
                double sinAngle = Math.Abs(det) / (lenA * lenB);
                if (sinAngle < 0.15) continue; // Nearly parallel; skip

                double dx = b.Start.X - a.Start.X;
                double dy = b.Start.Y - a.Start.Y;
                double t = (dx * by - dy * bx) / det;
                double u = (dx * ay - dy * ax) / det;
                var ix = new Point2D(a.Start.X + t * ax, a.Start.Y + t * ay);

                // Closest endpoint on A
                double da0 = Distance(a.Start, ix), da1 = Distance(a.End, ix);
                int endA = da0 <= da1 ? 0 : 1;
                double shiftA = Math.Min(da0, da1);

                // Closest endpoint on B
                double db0 = Distance(b.Start, ix), db1 = Distance(b.End, ix);
                int endB = db0 <= db1 ? 0 : 1;
                double shiftB = Math.Min(db0, db1);

                // Case 1: L-corner (both endpoints near intersection, at least one gap > 0.5 mm)
                bool isL = shiftA <= maxGapMm && shiftB <= maxGapMm && (shiftA > 0.5 || shiftB > 0.5);
                // Case 2: T-junction (one wall's endpoint falls just short of the other wall's interior)
                bool aMeetsBInterior = shiftA > 0.5 && shiftA <= maxGapMm && u >= 0.0 && u <= 1.0 && shiftB > maxGapMm;
                bool bMeetsAInterior = shiftB > 0.5 && shiftB <= maxGapMm && t >= 0.0 && t <= 1.0 && shiftA > maxGapMm;

                if (isL && !claimedEnds.Contains((a.Id, endA)) && !claimedEnds.Contains((b.Id, endB)))
                {
                    claimedEnds.Add((a.Id, endA));
                    claimedEnds.Add((b.Id, endB));
                    fixes.Add(new CornerFixCandidate(a.Id, endA, b.Id, endB, ix, Math.Round(shiftA, 2), Math.Round(shiftB, 2)));
                }
                else if (aMeetsBInterior && !claimedEnds.Contains((a.Id, endA)))
                {
                    claimedEnds.Add((a.Id, endA));
                    fixes.Add(new CornerFixCandidate(a.Id, endA, b.Id, -1, ix, Math.Round(shiftA, 2), 0));
                }
                else if (bMeetsAInterior && !claimedEnds.Contains((b.Id, endB)))
                {
                    claimedEnds.Add((b.Id, endB));
                    fixes.Add(new CornerFixCandidate(b.Id, endB, a.Id, -1, ix, Math.Round(shiftB, 2), 0));
                }
            }
        }
        return fixes.ToArray();
    }

    // Deterministic bounded repulsion solver for overlapping annotation bounding boxes.
    internal static OverlapResolution ResolveBoxOverlaps(Box2D[] boxes, double paddingMm = 2.0, double maxDisplacementMm = 150.0, int maxIterations = 12)
    {
        if (boxes.Length < 2) return new OverlapResolution([], 0, 0, []);
        var current = (Box2D[])boxes.Clone();
        var dx = new double[boxes.Length];
        var dy = new double[boxes.Length];

        int CountOverlaps(Box2D[] arr)
        {
            int c = 0;
            for (int i = 0; i < arr.Length; i++)
            for (int j = i + 1; j < arr.Length; j++)
                if (arr[i].Overlaps(arr[j], paddingMm)) c++;
            return c;
        }

        int initial = CountOverlaps(current);
        if (initial == 0) return new OverlapResolution([], 0, 0, []);

        for (int iter = 0; iter < maxIterations; iter++)
        {
            bool any = false;
            for (int i = 0; i < current.Length; i++)
            {
                for (int j = i + 1; j < current.Length; j++)
                {
                    if (!current[i].Overlaps(current[j], paddingMm)) continue;
                    any = true;
                    double ox = Math.Min(current[i].MaxX, current[j].MaxX) - Math.Max(current[i].MinX, current[j].MinX) + paddingMm;
                    double oy = Math.Min(current[i].MaxY, current[j].MaxY) - Math.Max(current[i].MinY, current[j].MinY) + paddingMm;
                    double sx = 0, sy = 0;
                    if (oy <= ox)
                    {
                        double dir = current[j].CenterY >= current[i].CenterY ? 1.0 : -1.0;
                        sy = (oy * 0.5 + 0.5) * dir;
                    }
                    else
                    {
                        double dir = current[j].CenterX >= current[i].CenterX ? 1.0 : -1.0;
                        sx = (ox * 0.5 + 0.5) * dir;
                    }

                    ApplyClamped(i, -sx, -sy);
                    ApplyClamped(j, sx, sy);
                }
            }
            if (!any) break;
        }

        void ApplyClamped(int idx, double addX, double addY)
        {
            double nx = dx[idx] + addX;
            double ny = dy[idx] + addY;
            double mag = double.Hypot(nx, ny);
            if (mag > maxDisplacementMm && mag > 1e-9)
            {
                nx = nx / mag * maxDisplacementMm;
                ny = ny / mag * maxDisplacementMm;
            }
            dx[idx] = nx;
            dy[idx] = ny;
            current[idx] = boxes[idx].Translate(nx, ny);
        }

        int remaining = CountOverlaps(current);
        var unresolved = new HashSet<long>();
        for (int i = 0; i < current.Length; i++)
        for (int j = i + 1; j < current.Length; j++)
            if (current[i].Overlaps(current[j], paddingMm))
            {
                unresolved.Add(current[i].Id);
                unresolved.Add(current[j].Id);
            }

        var moves = new List<OverlapMove>();
        for (int i = 0; i < boxes.Length; i++)
        {
            if (double.Hypot(dx[i], dy[i]) > 0.05)
                moves.Add(new OverlapMove(boxes[i].Id, Math.Round(dx[i], 2), Math.Round(dy[i], 2)));
        }
        return new OverlapResolution(moves.ToArray(), initial, remaining, unresolved.Order().ToArray());
    }

    // Deterministic wall stud spacing planner (excludes interior of door/window openings & adds jamb studs).
    internal static WallStudPlan PlanWallStudStations(double wallLengthMm, double studSpacingMm, Interval1D[] openings, bool includeTracks = true, double endMarginMm = 40.0)
    {
        if (wallLengthMm < 100.0)
            throw new BridgeException("invalid_wall_geometry", "Wall length must be at least 100 mm for stud framing.");

        var regular = new SortedSet<double>();
        var jambs = new SortedSet<double>();

        bool InsideOpening(double x) => openings.Any(o => x > o.StartMm + 1.0 && x < o.EndMm - 1.0);

        double start = Math.Min(endMarginMm, wallLengthMm * 0.25);
        double end = Math.Max(wallLengthMm - endMarginMm, wallLengthMm * 0.75);
        if (!InsideOpening(start)) regular.Add(Math.Round(start, 2));
        if (!InsideOpening(end)) regular.Add(Math.Round(end, 2));

        for (double x = studSpacingMm; x < wallLengthMm - endMarginMm; x += studSpacingMm)
        {
            if (!InsideOpening(x)) regular.Add(Math.Round(x, 2));
        }

        foreach (var o in openings)
        {
            if (o.StartMm >= 20 && o.StartMm <= wallLengthMm - 20) jambs.Add(Math.Round(o.StartMm, 2));
            if (o.EndMm >= 20 && o.EndMm <= wallLengthMm - 20) jambs.Add(Math.Round(o.EndMm, 2));
        }

        return new WallStudPlan(regular.ToArray(), jambs.ToArray(), includeTracks);
    }

    // Deterministic suspended ceiling framing grid planner.
    internal static CeilingGridPlan PlanCeilingGrid(double widthXMm, double lengthYMm, double mainSpacingMm, double crossSpacingMm, double hangerSpacingMm)
    {
        if (widthXMm < 200.0 || lengthYMm < 200.0)
            throw new BridgeException("invalid_ceiling_geometry", "Ceiling footprint must be at least 200 x 200 mm.");

        var mains = new List<double>();
        for (double y = Math.Min(300.0, lengthYMm * 0.5); y <= lengthYMm - 100.0; y += mainSpacingMm)
            mains.Add(Math.Round(y, 2));
        if (mains.Count == 0) mains.Add(Math.Round(lengthYMm * 0.5, 2));

        var crosses = new List<double>();
        for (double x = Math.Min(300.0, widthXMm * 0.5); x <= widthXMm - 100.0; x += crossSpacingMm)
            crosses.Add(Math.Round(x, 2));
        if (crosses.Count == 0) crosses.Add(Math.Round(widthXMm * 0.5, 2));

        var hangers = new List<Point2D>();
        foreach (var y in mains)
        {
            for (double x = Math.Min(300.0, widthXMm * 0.5); x <= widthXMm - 100.0; x += hangerSpacingMm)
                hangers.Add(new Point2D(Math.Round(x, 2), y));
        }
        return new CeilingGridPlan(mains.ToArray(), crosses.ToArray(), hangers.ToArray());
    }
}
