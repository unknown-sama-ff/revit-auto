using System.Text.Json;

namespace RevitAutoV27;

internal static class HorizunInspiredOpsRules
{
    public const string Feature = "horizun-inspired-ops-v1";

    public static readonly string[] WriteOperations =
    [
        "set_wall_curve",
        "repair_sheet_viewports_outside",
        "copy_view_graphics",
        "rectangularize_walls",
        "split_by_level",
        "split_floor_loops",
        "embed_floors_in_toposolid"
    ];

    public static bool IsWriteOperation(string kind) =>
        Array.IndexOf(WriteOperations, kind) >= 0;

    public sealed record Box2D(double MinX, double MinY, double MaxX, double MaxY)
    {
        public double Width => MaxX - MinX;
        public double Height => MaxY - MinY;
        public double Area => Math.Max(0, Width) * Math.Max(0, Height);

        public Box2D Translate(double dx, double dy) => new(MinX + dx, MinY + dy, MaxX + dx, MaxY + dy);

        public Box2D Inset(double marginLeft, double marginRight, double marginTop, double marginBottom) =>
            new(MinX + marginLeft, MinY + marginBottom, MaxX - marginRight, MaxY - marginTop);
    }

    public sealed record ViewportRepairItem(long ViewportId, Box2D Bounds);

    public sealed record ViewportShiftPlan(long ViewportId, double ShiftXMm, double ShiftYMm, Box2D Before, Box2D After);

    public sealed record ViewportRepairSolution(
        bool NeededRepair,
        bool Feasible,
        string? RefusalReason,
        long? BlockingViewportId,
        ViewportShiftPlan[] Moves);

    // Pure geometry solver for minimal axis-aligned shift into titleblock drawing frame
    // with zero newly created overlaps (> 0.5 mm on both axes) and no overlap area growth.
    public static ViewportRepairSolution PlanViewportRepairOutside(
        Box2D usableFrameMm,
        IReadOnlyList<ViewportRepairItem> viewports,
        double toleranceMm = 0.5)
    {
        if (usableFrameMm.Width <= toleranceMm || usableFrameMm.Height <= toleranceMm)
            return new(false, false, "usable_frame_collapsed", null, []);

        var moves = new List<ViewportShiftPlan>();
        var afterBoxes = new Dictionary<long, Box2D>();

        foreach (var vp in viewports)
        {
            var b = vp.Bounds;
            if (b.Width > usableFrameMm.Width + toleranceMm || b.Height > usableFrameMm.Height + toleranceMm)
                return new(true, false, "viewport_larger_than_frame", vp.ViewportId, []);

            var dx = 0.0;
            var dy = 0.0;
            if (b.MinX < usableFrameMm.MinX - toleranceMm) dx = usableFrameMm.MinX - b.MinX;
            else if (b.MaxX > usableFrameMm.MaxX + toleranceMm) dx = usableFrameMm.MaxX - b.MaxX;

            if (b.MinY < usableFrameMm.MinY - toleranceMm) dy = usableFrameMm.MinY - b.MinY;
            else if (b.MaxY > usableFrameMm.MaxY + toleranceMm) dy = usableFrameMm.MaxY - b.MaxY;

            if (Math.Abs(dx) > 1e-6 || Math.Abs(dy) > 1e-6)
            {
                var moved = b.Translate(dx, dy);
                moves.Add(new ViewportShiftPlan(vp.ViewportId, dx, dy, b, moved));
                afterBoxes[vp.ViewportId] = moved;
            }
            else
            {
                afterBoxes[vp.ViewportId] = b;
            }
        }

        if (moves.Count == 0)
            return new(false, true, null, null, []);

        var beforeMap = viewports.ToDictionary(v => v.ViewportId, v => v.Bounds);
        for (var i = 0; i < viewports.Count; i++)
        {
            for (var j = i + 1; j < viewports.Count; j++)
            {
                var idA = viewports[i].ViewportId;
                var idB = viewports[j].ViewportId;
                var beforeOverlap = ComputeOverlap(beforeMap[idA], beforeMap[idB]);
                var afterOverlap = ComputeOverlap(afterBoxes[idA], afterBoxes[idB]);

                var hadOverlap = beforeOverlap.OverlapX > toleranceMm && beforeOverlap.OverlapY > toleranceMm;
                var hasOverlap = afterOverlap.OverlapX > toleranceMm && afterOverlap.OverlapY > toleranceMm;

                if (!hadOverlap && hasOverlap)
                    return new(true, false, "repair_creates_new_overlap", idA, []);

                if (hadOverlap && hasOverlap && afterOverlap.Area > beforeOverlap.Area + toleranceMm * toleranceMm)
                    return new(true, false, "repair_increases_existing_overlap", idA, []);
            }
        }

        return new(true, true, null, null, moves.ToArray());
    }

    private static (double OverlapX, double OverlapY, double Area) ComputeOverlap(Box2D a, Box2D b)
    {
        var ox = Math.Min(a.MaxX, b.MaxX) - Math.Max(a.MinX, b.MinX);
        var oy = Math.Min(a.MaxY, b.MaxY) - Math.Max(a.MinY, b.MinY);
        if (ox <= 0 || oy <= 0) return (0, 0, 0);
        return (ox, oy, ox * oy);
    }

    public sealed record OrthogonalSnapResult(
        bool ShouldSnap,
        double DeviationDegrees,
        double SnappedEndXMm,
        double SnappedEndYMm,
        string Axis);

    // Pure geometry solver for snapping nearly-horizontal or nearly-vertical wall segments.
    public static OrthogonalSnapResult ComputeOrthogonalSnap(
        double startXMm,
        double startYMm,
        double endXMm,
        double endYMm,
        double maxAngleDeviationDeg)
    {
        if (maxAngleDeviationDeg <= 0 || maxAngleDeviationDeg > 15)
            throw new BridgeException("invalid_rectangularize_tolerance", "maxAngleDeviationDeg must be in (0, 15].");

        var dx = endXMm - startXMm;
        var dy = endYMm - startYMm;
        var length = Math.Sqrt(dx * dx + dy * dy);
        if (length < 1e-3)
            return new(false, 0, endXMm, endYMm, "degenerate");

        var angleDeg = Math.Atan2(dy, dx) * 180.0 / Math.PI;
        var nearestRightAngle = Math.Round(angleDeg / 90.0) * 90.0;
        var deviation = Math.Abs(angleDeg - nearestRightAngle);

        if (deviation <= 1e-6 || deviation > maxAngleDeviationDeg)
            return new(false, deviation, endXMm, endYMm, "none");

        var rad = nearestRightAngle * Math.PI / 180.0;
        var snappedX = startXMm + length * Math.Cos(rad);
        var snappedY = startYMm + length * Math.Sin(rad);
        var axis = Math.Abs(Math.Cos(rad)) > 0.5 ? "X" : "Y";
        return new(true, deviation, snappedX, snappedY, axis);
    }

    public sealed record Triangle3D(
        double Ax, double Ay, double Az,
        double Bx, double By, double Bz,
        double Cx, double Cy, double Cz);

    // Canonical geometric key for coplanar parent/child triangle deduplication at 1e-6 m precision.
    public static string CanonicalTriangleKey(Triangle3D t, double quantizeMeters = 1e-6)
    {
        static string Q(double x, double y, double z, double q) =>
            $"{Math.Round(x / q):0},{Math.Round(y / q):0},{Math.Round(z / q):0}";

        var verts = new[]
        {
            Q(t.Ax, t.Ay, t.Az, quantizeMeters),
            Q(t.Bx, t.By, t.Bz, quantizeMeters),
            Q(t.Cx, t.Cy, t.Cz, quantizeMeters)
        };
        Array.Sort(verts, StringComparer.Ordinal);
        return string.Join("|", verts);
    }

    public static Triangle3D[] DeduplicateCoplanarChildTriangles(
        IReadOnlyList<Triangle3D> parentTriangles,
        IReadOnlyList<Triangle3D> childTriangles)
    {
        var parentKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var pt in parentTriangles)
            parentKeys.Add(CanonicalTriangleKey(pt));

        var kept = new List<Triangle3D>();
        foreach (var ct in childTriangles)
        {
            if (!parentKeys.Contains(CanonicalTriangleKey(ct)))
                kept.Add(ct);
        }
        return kept.ToArray();
    }

    public static void ValidateOperationJson(string kind, JsonElement op)
    {
        switch (kind)
        {
            case "set_wall_curve":
                if (JsonDefaults.Int64(op, "wallId") is not > 0)
                    throw new BridgeException("invalid_operation", "set_wall_curve requires a positive wallId.");
                ValidatePointMm(op, "start");
                ValidatePointMm(op, "end");
                if (op.TryGetProperty("releaseEndJoins", out var rej) && rej.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw new BridgeException("invalid_operation", "set_wall_curve.releaseEndJoins must be boolean.");
                break;

            case "repair_sheet_viewports_outside":
                if (JsonDefaults.Int64(op, "sheetId") is not > 0)
                    throw new BridgeException("invalid_operation", "repair_sheet_viewports_outside requires a positive sheetId.");
                if (op.TryGetProperty("marginMm", out var mProp) && (mProp.ValueKind != JsonValueKind.Number || mProp.GetDouble() < 0 || mProp.GetDouble() > 200))
                    throw new BridgeException("invalid_operation", "marginMm must be in [0, 200].");
                if (op.TryGetProperty("notesWidthMm", out var nProp) && (nProp.ValueKind != JsonValueKind.Number || nProp.GetDouble() < 0 || nProp.GetDouble() > 500))
                    throw new BridgeException("invalid_operation", "notesWidthMm must be in [0, 500].");
                break;

            case "copy_view_graphics":
                if (JsonDefaults.Int64(op, "sourceViewId") is not > 0)
                    throw new BridgeException("invalid_operation", "copy_view_graphics requires a positive sourceViewId.");
                var targets = JsonDefaults.Array(op, "targetViewIds").ToArray();
                if (targets.Length is 0 or > 50)
                    throw new BridgeException("invalid_operation", "copy_view_graphics requires 1..50 targetViewIds.");
                if (op.TryGetProperty("include", out var incProp))
                {
                    if (incProp.ValueKind != JsonValueKind.Array || incProp.GetArrayLength() == 0)
                        throw new BridgeException("invalid_operation", "copy_view_graphics.include must be a non-empty array of filters|categories|elements.");
                    foreach (var x in incProp.EnumerateArray())
                        if (x.ValueKind != JsonValueKind.String || x.GetString() is not ("filters" or "categories" or "elements"))
                            throw new BridgeException("invalid_operation", "copy_view_graphics.include only allows filters, categories, elements.");
                }
                break;

            case "rectangularize_walls":
                var wallIds = JsonDefaults.Array(op, "wallIds").ToArray();
                if (wallIds.Length is 0 or > 200)
                    throw new BridgeException("invalid_operation", "rectangularize_walls requires 1..200 wallIds.");
                if (op.TryGetProperty("maxAngleDeviationDeg", out var degProp))
                {
                    if (degProp.ValueKind != JsonValueKind.Number || degProp.GetDouble() <= 0 || degProp.GetDouble() > 15)
                        throw new BridgeException("invalid_operation", "maxAngleDeviationDeg must be in (0, 15].");
                }
                break;

            case "split_by_level":
                var elemIds = JsonDefaults.Array(op, "elementIds").ToArray();
                var lvlIds = JsonDefaults.Array(op, "levelIds").ToArray();
                if (elemIds.Length is 0 or > 100)
                    throw new BridgeException("invalid_operation", "split_by_level requires 1..100 elementIds.");
                if (lvlIds.Length is < 2 or > 50)
                    throw new BridgeException("invalid_operation", "split_by_level requires 2..50 ordered levelIds.");
                break;

            case "split_floor_loops":
                if (JsonDefaults.Int64(op, "floorId") is not > 0)
                    throw new BridgeException("invalid_operation", "split_floor_loops requires a positive floorId.");
                break;

            case "embed_floors_in_toposolid":
                if (JsonDefaults.Int64(op, "toposolidId") is not > 0)
                    throw new BridgeException("invalid_operation", "embed_floors_in_toposolid requires a positive toposolidId.");
                var floorIds = JsonDefaults.Array(op, "floorIds").ToArray();
                if (floorIds.Length is 0 or > 50)
                    throw new BridgeException("invalid_operation", "embed_floors_in_toposolid requires 1..50 floorIds.");
                break;

            default:
                throw new BridgeException("invalid_operation", $"Unsupported Horizun-inspired operation '{kind}'.");
        }
    }

    private static void ValidatePointMm(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var pt) || pt.ValueKind != JsonValueKind.Object)
            throw new BridgeException("invalid_operation", $"{field} must be an object with xMm and yMm.");
        if (!pt.TryGetProperty("xMm", out var x) || x.ValueKind != JsonValueKind.Number || !double.IsFinite(x.GetDouble())
            || !pt.TryGetProperty("yMm", out var y) || y.ValueKind != JsonValueKind.Number || !double.IsFinite(y.GetDouble()))
            throw new BridgeException("invalid_operation", $"{field} requires finite xMm and yMm numbers.");
    }
}
