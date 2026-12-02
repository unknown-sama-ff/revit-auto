using System.Text.Json;

namespace RevitAutoV27;

internal sealed record RailingPathReadback(long TypeId, long LevelId, double OffsetMm, bool Flipped,
    IReadOnlyList<(double X, double Y)> Path);

internal static class RailingCreationRules
{
    private static readonly string[] AllowedFields =
    [
        "operationType", "id", "dependencies",
        "railingTypeId", "levelId", "path", "offsetMm", "flip"
    ];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static IReadOnlyList<(double X, double Y)> Validate(JsonElement op)
    {
        if (op.ValueKind != JsonValueKind.Object)
            throw Invalid("create_railing requires a JSON object.");
        if (JsonDefaults.String(op, "operationType") != "create_railing")
            throw Invalid("Expected operationType 'create_railing'.");

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var prop in op.EnumerateObject())
        {
            if (!AllowedFields.Contains(prop.Name, StringComparer.Ordinal) || !seen.Add(prop.Name))
                throw Invalid($"Unsupported or duplicate create_railing field '{prop.Name}'.");
        }

        if (!JsonDefaults.Has(op, "railingTypeId"))
            throw Invalid("create_railing requires railingTypeId.");
        if (!JsonDefaults.Has(op, "levelId"))
            throw Invalid("create_railing requires levelId.");
        if (op.TryGetProperty("offsetMm", out _))
            PlanRules.Number(op, "offsetMm");
        if (op.TryGetProperty("flip", out var flipEl) && flipEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("create_railing flip must be a boolean.");

        if (!op.TryGetProperty("path", out var pathEl) || pathEl.ValueKind != JsonValueKind.Array)
            throw Invalid("create_railing requires a path array of 2..128 points.");

        var pts = new List<(double X, double Y)>();
        foreach (var pt in pathEl.EnumerateArray())
        {
            PlanRules.Point(pt);
            pts.Add((PlanRules.Number(pt, "xMm"), PlanRules.Number(pt, "yMm")));
        }

        if (pts.Count is < 2 or > 128)
            throw Invalid("create_railing path requires 2..128 points.");

        for (var i = 0; i < pts.Count - 1; i++)
        {
            var dx = pts[i + 1].X - pts[i].X;
            var dy = pts[i + 1].Y - pts[i].Y;
            if (Math.Sqrt(dx * dx + dy * dy) < 1.0)
                throw Invalid($"create_railing path segment {i} is shorter than 1 mm.");
        }

        return pts;
    }

    internal static void RequireReadback(JsonElement operation, RailingPathReadback actual)
    {
        var expected = Validate(operation);
        var expectedOffset = JsonDefaults.Double(operation, "offsetMm") ?? 0;
        static bool Near((double X, double Y) a, (double X, double Y) b) =>
            double.IsFinite(b.X) && double.IsFinite(b.Y) &&
            Math.Abs(a.X - b.X) <= 0.01 && Math.Abs(a.Y - b.Y) <= 0.01;
        var points = actual.Path;
        var segmentCount = expected.Count - 1;
        var closed = Near(expected[0], expected[^1]);
        bool Matches(int start, bool reverse)
        {
            for (var i = 0; i < expected.Count; i++)
            {
                var next = reverse ? start - i : start + i;
                if (closed) next = (next + segmentCount * 2) % segmentCount;
                if (!Near(expected[i], points[next])) return false;
            }
            return true;
        }

        if (actual.TypeId != JsonDefaults.Int64(operation, "railingTypeId") ||
            actual.LevelId != JsonDefaults.Int64(operation, "levelId") ||
            actual.Flipped != JsonDefaults.Bool(operation, "flip") ||
            !double.IsFinite(actual.OffsetMm) || Math.Abs(actual.OffsetMm - expectedOffset) > 0.01 ||
            points.Count != expected.Count || (closed ? !Near(points[0], points[^1]) ||
                !Enumerable.Range(0, segmentCount).Any(i => Matches(i, false) || Matches(i, true)) :
                !Matches(0, false) && !Matches(segmentCount, true)))
            throw Invalid("Native railing type, level, offset, flip or XY path differs from the reviewed operation; roll back.");
    }
}
