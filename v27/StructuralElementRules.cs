using System.Text.Json;

namespace RevitAutoV27;

internal sealed record StructuralPointReadback(double XMm, double YMm, double ZMm);
internal sealed record FoundationPlanSize(double WidthMm, double DepthMm);
internal sealed record FoundationVerticalExtent(double TopMm, double BottomMm, double DepthMm);
internal sealed record StructuralElementReadback(long ElementId, string UniqueId, long SymbolId, long LevelId,
    long CategoryId, string CategoryKind, string StructuralType, string PlacementType, bool SymbolIsActive,
    StructuralPointReadback? Start, StructuralPointReadback? End, StructuralPointReadback? Point, double RotationRadians,
    FoundationPlanSize? PlanSize = null, FoundationVerticalExtent? VerticalExtent = null, IReadOnlyDictionary<string, double>? BeamEndControls = null,
    long? StructuralMaterialId = null);

// Pure validation and comparison; no Revit API references, inference, or deferred IDs.
internal static class StructuralElementRules
{
    internal const double PositionToleranceMm = 0.01;
    internal const double RotationToleranceRadians = 1e-6;
    internal static BridgeException Invalid(string message) => new("invalid_structural_element", message);
    public static bool IsBeam(JsonElement op) => JsonDefaults.String(op, "operationType") == "create_structural_beam";

    public static void Validate(JsonElement op)
    {
        if (op.ValueKind != JsonValueKind.Object) throw Invalid("An explicit structural operation object is required.");
        var kind = JsonDefaults.String(op, "operationType");
        if (kind is not ("create_structural_beam" or "create_isolated_foundation")) throw Invalid("Unsupported structural operationType.");
        var beam = IsBeam(op);
        Shape(op, beam ? ["operationType", "id", "dependencies", "symbolId", "levelId", "start", "end", "rotationDegrees", "structuralMaterialId", "disallowJoin", "disallowJoinStart", "disallowJoinEnd", "topologyPriority", "allowOverlap", "startJoinCutbackMm", "endJoinCutbackMm", "startExtensionMm", "endExtensionMm", "yJustification", "zJustification"] :
            ["operationType", "id", "dependencies", "symbolId", "levelId", "point", "rotationDegrees", "expectedPlanSize", "expectedVerticalExtent"]);
        Id(op, "symbolId"); Id(op, "levelId");
        if (beam)
        {
            if (op.TryGetProperty("structuralMaterialId", out _)) Id(op, "structuralMaterialId");
            var start = Point(op, "start"); var end = Point(op, "end");
            var dx = end.XMm - start.XMm; var dy = end.YMm - start.YMm; var dz = end.ZMm - start.ZMm;
            var projection = Math.Sqrt(dx * dx + dy * dy);
            if (!double.IsFinite(projection) || !double.IsFinite(dz) || !double.IsFinite(dx * dx + dy * dy + dz * dz) || projection < 1)
                throw Invalid("Beam endpoints require a finite horizontal projection of at least 1 mm; vertical beams are unsupported.");
            foreach (var joinField in new[] { "disallowJoin", "disallowJoinStart", "disallowJoinEnd", "allowOverlap" })
                if (op.TryGetProperty(joinField, out var dj) && dj.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid($"{joinField} must be a boolean.");
            if (op.TryGetProperty("topologyPriority", out _)) Number(op, "topologyPriority");
            _ = BeamEndControls(op);
        }
        else
        {
            Point(op, "point");
            _ = ExpectedPlanSize(op);
            _ = ExpectedVerticalExtent(op);
        }
        if (op.TryGetProperty("rotationDegrees", out _) && Math.Abs(Number(op, "rotationDegrees")) > 360)
            throw Invalid("rotationDegrees must be a finite number in [-360,360].");
    }

    internal static IReadOnlyDictionary<string, double> BeamEndControls(JsonElement op)
    {
        var controls = new Dictionary<string, double>(StringComparer.Ordinal);
        foreach (var key in new[] { "startJoinCutbackMm", "endJoinCutbackMm", "startExtensionMm", "endExtensionMm" })
        {
            if (!op.TryGetProperty(key, out _)) continue;
            var value = Number(op, key);
            if (key.EndsWith("JoinCutbackMm", StringComparison.Ordinal) && value < 0)
                throw Invalid($"{key} must be non-negative.");
            controls.Add(key, value);
        }
        // Autodesk Revit API Structure.YJustification/ZJustification integer values.
        foreach (var (key, choices) in new[] { ("yJustification", new[] { "left", "center", "origin", "right" }),
            ("zJustification", new[] { "top", "center", "origin", "bottom" }) })
        {
            if (!op.TryGetProperty(key, out var input)) continue;
            var value = input.ValueKind == JsonValueKind.String ? Array.IndexOf(choices, input.GetString()) : -1;
            if (value < 0) throw Invalid($"{key} must be one of {string.Join(", ", choices)}.");
            controls.Add(key, value);
        }
        return controls;
    }

    internal static bool AllowOverlap(JsonElement op) =>
        op.TryGetProperty("allowOverlap", out var value) && value.ValueKind == JsonValueKind.True;

    // Compare only the shared longitudinal interval, so end-to-end joins and intersecting axes are not duplicates.
    internal static double CoincidentOverlapMm(StructuralPointReadback a, StructuralPointReadback b,
        StructuralPointReadback c, StructuralPointReadback d)
    {
        static (double X, double Y, double Z) Sub(StructuralPointReadback l, StructuralPointReadback r) =>
            (l.XMm-r.XMm, l.YMm-r.YMm, l.ZMm-r.ZMm);
        static double Dot((double X,double Y,double Z) l, (double X,double Y,double Z) r) => l.X*r.X+l.Y*r.Y+l.Z*r.Z;
        var u = Sub(b,a); var v = Sub(d,c);
        var ul = Math.Sqrt(Dot(u,u)); var vl = Math.Sqrt(Dot(v,v));
        if (!double.IsFinite(ul) || !double.IsFinite(vl) || ul <= PositionToleranceMm || vl <= PositionToleranceMm) return 0;
        var uv = Dot(u,v)/(ul*vl);
        if (Math.Abs(uv) < Math.Cos(Math.PI/1800)) return 0;
        var p = Sub(c,a); var q = Sub(d,a);
        var s = Dot(p,u)/ul; var t = Dot(q,u)/ul;
        var lo = Math.Max(0,Math.Min(s,t)); var hi = Math.Min(ul,Math.Max(s,t));
        if (hi-lo <= PositionToleranceMm) return 0;
        double Offset(double x)
        {
            var f=(x-s)/(t-s);
            var w=(p.X+f*v.X-x*u.X/ul,p.Y+f*v.Y-x*u.Y/ul,p.Z+f*v.Z-x*u.Z/ul);
            return Math.Sqrt(Dot(w,w));
        }
        return Math.Max(Offset(lo),Offset(hi)) <= 1 ? hi-lo : 0;
    }

    internal static long Id(JsonElement op, string field)
    {
        var value = JsonDefaults.Get(op, field);
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var id) || id <= 0 || id > 9007199254740991)
            throw Invalid($"{field} must be an explicit existing positive safe native ID; deferred references are unsupported.");
        return id;
    }
    internal static double Number(JsonElement value, string field)
    {
        var item = JsonDefaults.Get(value, field);
        if (item.ValueKind != JsonValueKind.Number || !item.TryGetDouble(out var number) || !double.IsFinite(number) || Math.Abs(number) > 1e8)
            throw Invalid($"{field} requires an explicit finite JSON number with absolute value at most 100000000.");
        return number;
    }
    internal static double Rotation(JsonElement op) => op.TryGetProperty("rotationDegrees", out _) ? Number(op, "rotationDegrees") * Math.PI / 180 : 0;
    internal static double LevelOffsetMm(double absoluteZMm, double levelProjectElevationMm)
    {
        if (!double.IsFinite(absoluteZMm) || !double.IsFinite(levelProjectElevationMm) ||
            Math.Abs(absoluteZMm) > 1e8 || Math.Abs(levelProjectElevationMm) > 1e8)
            throw Invalid("Structural Z and level elevation must be finite bounded numbers in millimeters.");
        var offsetMm = absoluteZMm - levelProjectElevationMm;
        if (!double.IsFinite(offsetMm) || Math.Abs(offsetMm) > 1e8)
            throw Invalid("Structural level height offset exceeds the finite millimeter bound.");
        return offsetMm;
    }

    internal static StructuralPointReadback Point(JsonElement op, string field)
    {
        var point = JsonDefaults.Get(op, field); Shape(point, ["xMm", "yMm", "zMm"]);
        return new(Number(point, "xMm"), Number(point, "yMm"), Number(point, "zMm"));
    }
    internal static FoundationPlanSize? ExpectedPlanSize(JsonElement op)
    {
        if (!op.TryGetProperty("expectedPlanSize", out var size)) return null;
        Shape(size, ["widthMm", "depthMm"]);
        var width = Number(size, "widthMm"); var depth = Number(size, "depthMm");
        if (width <= 0 || depth <= 0) throw Invalid("Foundation plan width and depth must both be positive millimeters.");
        return new(width, depth);
    }
    internal static void RequirePlanSize(FoundationPlanSize? expected, FoundationPlanSize? actual)
    {
        if (expected is null) return;
        if (actual is null || !double.IsFinite(actual.WidthMm) || !double.IsFinite(actual.DepthMm) ||
            actual.WidthMm <= 0 || actual.DepthMm <= 0 ||
            Math.Abs(expected.WidthMm - actual.WidthMm) > 1 || Math.Abs(expected.DepthMm - actual.DepthMm) > 1)
        {
            var actualDesc = actual is null ? "null" : $"{actual.WidthMm:F2} × {actual.DepthMm:F2} mm";
            throw Invalid($"Native foundation width and length must match the reviewed {expected.WidthMm} × {expected.DepthMm} mm in order, within 1 mm (actual: {actualDesc}).");
        }
    }
    internal static FoundationVerticalExtent? ExpectedVerticalExtent(JsonElement op)
    {
        if (!op.TryGetProperty("expectedVerticalExtent", out var value)) return null;
        Shape(value, ["topMm", "bottomMm", "depthMm"]);
        var extent = new FoundationVerticalExtent(Number(value, "topMm"), Number(value, "bottomMm"), Number(value, "depthMm"));
        if (!ValidVerticalExtent(extent)) throw Invalid("Foundation vertical extent requires topMm > bottomMm, positive depthMm and consistency within 0.01 mm.");
        return extent;
    }
    private static bool ValidVerticalExtent(FoundationVerticalExtent value) =>
        double.IsFinite(value.TopMm) && double.IsFinite(value.BottomMm) && double.IsFinite(value.DepthMm) &&
        value.TopMm > value.BottomMm && value.DepthMm > 0 && Math.Abs(value.TopMm - value.BottomMm - value.DepthMm) <= PositionToleranceMm;

    internal static void RequireVerticalExtent(FoundationVerticalExtent? expected, FoundationVerticalExtent? actual)
    {
        if (expected is null) return;
        if (actual is null || !ValidVerticalExtent(actual) || Math.Abs(expected.TopMm - actual.TopMm) > 1 ||
            Math.Abs(expected.BottomMm - actual.BottomMm) > 1 || Math.Abs(expected.DepthMm - actual.DepthMm) > 1)
            throw Invalid($"Native foundation solid top, bottom and depth must match reviewed values individually within 1 mm. Expected {expected}; actual {actual}.");
    }
    private static void Shape(JsonElement value, string[] allowed)
    {
        if (value.ValueKind != JsonValueKind.Object) throw Invalid("Explicit structural object inputs are required.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in value.EnumerateObject())
            if (!allowed.Contains(property.Name, StringComparer.Ordinal) || !seen.Add(property.Name))
                throw Invalid($"Unsupported or duplicate structural field '{property.Name}'.");
    }

    // Only endpoint order may reverse. Z and cross-section rotation remain fully checked.
    public static void Require(JsonElement op, StructuralElementReadback actual, string expectedUniqueId, long expectedCategoryId)
    {
        Validate(op);
        var beam = IsBeam(op);
        if (actual.ElementId <= 0 || string.IsNullOrWhiteSpace(expectedUniqueId) || actual.UniqueId != expectedUniqueId ||
            actual.SymbolId != Id(op, "symbolId") || actual.LevelId != Id(op, "levelId") || expectedCategoryId >= 0 || actual.CategoryId != expectedCategoryId ||
            actual.CategoryKind != (beam ? "OST_StructuralFraming" : "OST_StructuralFoundation") ||
            actual.StructuralType != (beam ? "Beam" : "Footing") ||
            actual.PlacementType != (beam ? "CurveDrivenStructural" : "OneLevelBased") || !actual.SymbolIsActive ||
            !double.IsFinite(actual.RotationRadians) ||
            Math.Abs(Math.Atan2(Math.Sin(actual.RotationRadians - Rotation(op)), Math.Cos(actual.RotationRadians - Rotation(op)))) > RotationToleranceRadians)
            throw Invalid($"Native structural readback differs: elementId={actual.ElementId}, identityMatches={actual.UniqueId == expectedUniqueId}, " +
                $"symbol={actual.SymbolId}/{Id(op, "symbolId")}, level={actual.LevelId}/{Id(op, "levelId")}, " +
                $"category={actual.CategoryId}/{expectedCategoryId} ({actual.CategoryKind}), role={actual.StructuralType}, " +
                $"placement={actual.PlacementType}, active={actual.SymbolIsActive}, " +
                $"rotationRad={actual.RotationRadians:R}/{Rotation(op):R} (native/reviewed).");
        if (beam)
        {
            var start = Point(op, "start"); var end = Point(op, "end");
            if (op.TryGetProperty("structuralMaterialId", out _) && actual.StructuralMaterialId != Id(op, "structuralMaterialId"))
                throw Invalid("Native beam structural material differs from the reviewed material.");
            var direct = Matches(start, actual.Start) && Matches(end, actual.End);
            var reversed = Matches(start, actual.End) && Matches(end, actual.Start);
            if (actual.Point is not null || !(direct || reversed))
            {
                var actualStart = actual.Start is null ? "null" : $"({actual.Start.XMm:F2},{actual.Start.YMm:F2},{actual.Start.ZMm:F2})";
                var actualEnd = actual.End is null ? "null" : $"({actual.End.XMm:F2},{actual.End.YMm:F2},{actual.End.ZMm:F2})";
                throw Invalid($"Native beam complete XYZ endpoints differ from the reviewed input; only endpoint order may reverse. Expected ({start.XMm:F2},{start.YMm:F2},{start.ZMm:F2})->({end.XMm:F2},{end.YMm:F2},{end.ZMm:F2}) mm, actual {actualStart}->{actualEnd} mm.");
            }
            foreach (var (key, expected) in BeamEndControls(op))
            {
                if (actual.BeamEndControls is null || !actual.BeamEndControls.TryGetValue(key, out var observed) ||
                    !double.IsFinite(observed) || Math.Abs(observed - expected) > (key.EndsWith("Mm", StringComparison.Ordinal) ? PositionToleranceMm : 0))
                    throw Invalid($"Native beam {key} differs from reviewed value {expected:R} (elementId={actual.ElementId}).");
            }
        }
        else if (actual.Start is not null || actual.End is not null || !Matches(Point(op, "point"), actual.Point))
        {
            var expected = Point(op, "point");
            var actualPoint = actual.Point is null ? "null" : $"({actual.Point.XMm:F3}, {actual.Point.YMm:F3}, {actual.Point.ZMm:F3})";
            throw Invalid($"Native isolated foundation complete XYZ point differs from the reviewed input: expected ({expected.XMm:F3}, {expected.YMm:F3}, {expected.ZMm:F3}) mm, actual {actualPoint} mm.");
        }
        if (!beam)
        {
            RequirePlanSize(ExpectedPlanSize(op), actual.PlanSize);
            RequireVerticalExtent(ExpectedVerticalExtent(op), actual.VerticalExtent);
        }
    }
    private static bool Matches(StructuralPointReadback expected, StructuralPointReadback? actual) => actual is not null &&
        double.IsFinite(actual.XMm) && double.IsFinite(actual.YMm) && double.IsFinite(actual.ZMm) &&
        Math.Sqrt(Math.Pow(expected.XMm - actual.XMm, 2) + Math.Pow(expected.YMm - actual.YMm, 2) + Math.Pow(expected.ZMm - actual.ZMm, 2)) <= PositionToleranceMm;
}
