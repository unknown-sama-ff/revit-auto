using System.Text.Json;

namespace RevitAutoV27;

internal static class LegendGenerationRules
{
    internal const string Operation = "create_family_legend";
    private const long MaxId = 9007199254740991;
    internal sealed record Request(long SourceLegendViewId, long TemplateComponentId, string NewLegendName,
        long[] FamilyTypeIds, long? TextTypeId, int Columns, double ColumnSpacingMm, double RowSpacingMm,
        double OriginX, double OriginY, string? ViewDirection)
    {
        internal (double X, double Y) Center(int index) =>
            (OriginX + index % Columns * ColumnSpacingMm, OriginY - index / Columns * RowSpacingMm);
    }

    private static BridgeException Invalid(string message) => new("invalid_family_legend", message);

    private static void Strict(JsonElement obj, params string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (obj.ValueKind != JsonValueKind.Object ||
            obj.EnumerateObject().Any(p => !seen.Add(p.Name) || !allowed.Contains(p.Name)))
            throw Invalid("Unknown or duplicate legend field.");
    }

    private static long Id(JsonElement value) =>
        value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var id) && id is > 0 and <= MaxId
            ? id : throw Invalid("Explicit positive safe integer ids are required.");

    // LEGEND_COMPONENT_VIEW uses signed native representation codes, not ViewType.
    internal static int DirectionCode(string direction) => direction switch
    {
        "plan" => -8, "front" => -7, "back" => -6,
        _ => throw Invalid("Use plan, front or back, or omit viewDirection to retain the template direction.")
    };

    internal static Request Parse(JsonElement op)
    {
        Strict(op, "operationType", "id", "sourceLegendViewId", "templateComponentId", "newLegendName",
            "familyTypeIds", "textTypeId", "columns", "columnSpacingMm", "rowSpacingMm", "originMm", "viewDirection");
        if (JsonDefaults.String(op, "operationType") != Operation ||
            op.TryGetProperty("id", out _) && (JsonDefaults.String(op, "id") is not { Length: > 0 and <= 80 } key || string.IsNullOrWhiteSpace(key)))
            throw Invalid("A family legend operation and valid optional operation id are required.");
        var source = Id(JsonDefaults.Get(op, "sourceLegendViewId"));
        var sample = Id(JsonDefaults.Get(op, "templateComponentId"));
        if (source == sample) throw Invalid("The source view and template component must be distinct.");
        var name = JsonDefaults.String(op, "newLegendName");
        if (string.IsNullOrWhiteSpace(name) || name != name.Trim() || name.Length > 255 || name.Any(char.IsControl) ||
            name.IndexOfAny("{}[]|;<>?`~:\\".ToCharArray()) >= 0)
            throw Invalid("Provide a non-empty valid Revit view name, up to 255 characters.");
        var types = JsonDefaults.Get(op, "familyTypeIds");
        if (types.ValueKind != JsonValueKind.Array || types.GetArrayLength() is < 1 or > 50)
            throw Invalid("Supply 1 to 50 family type ids.");
        var ids = types.EnumerateArray().Select(Id).ToArray();
        if (ids.Distinct().Count() != ids.Length) throw Invalid("Duplicate family types are not permitted.");
        long? note = op.TryGetProperty("textTypeId", out var textType) ? Id(textType) : null;
        long columns = op.TryGetProperty("columns", out var count) ? Id(count) : 4;
        if (columns > 10) throw Invalid("Use 1 to 10 columns.");
        double Spacing(string field, double fallback) => !op.TryGetProperty(field, out _) ? fallback :
            JsonDefaults.Double(op, field) is double value && value is > 0 and <= 100000 ? value :
                throw Invalid("Legend spacing must be positive and at most 100000 mm.");
        double x = 0, y = 0;
        if (op.TryGetProperty("originMm", out var origin))
        {
            Strict(origin, "xMm", "yMm");
            x = JsonDefaults.Double(origin, "xMm") ?? throw Invalid("A finite xMm is required.");
            y = JsonDefaults.Double(origin, "yMm") ?? throw Invalid("A finite yMm is required.");
            if (Math.Abs(x) > 1e6 || Math.Abs(y) > 1e6) throw Invalid("Legend origin is outside the allowed range.");
        }
        string? direction = null;
        if (op.TryGetProperty("viewDirection", out _))
        {
            direction = JsonDefaults.String(op, "viewDirection") ?? throw Invalid("Invalid viewDirection.");
            _ = DirectionCode(direction);
        }
        return new(source, sample, name, ids, note, (int)columns, Spacing("columnSpacingMm", 6000),
            Spacing("rowSpacingMm", 4000), x, y, direction);
    }

    internal readonly record struct Footprint(double Left, double Bottom, double Right, double Top);
    internal static void VerifyLayout(IReadOnlyList<Footprint> bounds)
    {
        for (int i = 0; i < bounds.Count; i++)
        {
            var a = bounds[i];
            if (!(a.Left < a.Right && a.Bottom < a.Top) ||
                !double.IsFinite(a.Right - a.Left) || !double.IsFinite(a.Top - a.Bottom))
                throw Invalid("Legend content has no measurable extent.");
            for (int j = 0; j < i; j++)
            {
                var b = bounds[j];
                if (a.Left < b.Right && a.Right > b.Left && a.Bottom < b.Top && a.Top > b.Bottom)
                    throw Invalid("Legend components or labels overlap. Increase the reviewed grid spacing.");
            }
        }
    }

    // Compare by creation order, not as sets: swapping two grid cells is a readback failure.
    internal static void VerifyBindings(Request request, IReadOnlyList<long> typeIds, int componentCount, int labelCount)
    {
        if (componentCount != request.FamilyTypeIds.Length || !request.FamilyTypeIds.SequenceEqual(typeIds) ||
            labelCount != (request.TextTypeId.HasValue ? componentCount : 0))
            throw Invalid("Legend count, labels or component type bindings changed; roll back.");
    }
}
