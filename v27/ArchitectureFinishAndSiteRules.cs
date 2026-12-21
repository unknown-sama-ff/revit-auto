using System.Text.Json;

namespace RevitAutoV27;

// Layer widths and face gaps use mm. The caller supplies every target type;
// the native service supplies the approved host's ordered layer evidence.
internal static class ArchitectureFinishAndSiteRules
{
    internal const string RoomFinishes = "create_room_finishes";
    internal const string SplitWall = "split_multilayer_wall";
    internal const string SplitFloor = "split_multilayer_floor";
    internal const string Excavate = "excavate_toposolid";
    internal sealed record Layer(double WidthMm, long MaterialId);
    internal sealed record Placement(string Side, long TypeId, double GapMm, double ThicknessMm);
    internal sealed record Stack(double OuterMm, double InnerMm, double CoreMm, Placement[] Layers)
    {
        public double WallCoreShiftMm => (InnerMm - OuterMm) / 2;
    }

    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static void Fields(JsonElement obj, params string[] keys)
    {
        if (obj.ValueKind != JsonValueKind.Object) throw Invalid("Expected an object.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in obj.EnumerateObject())
            if (!keys.Contains(p.Name) || !seen.Add(p.Name) || p.Value.ValueKind == JsonValueKind.Null)
                throw Invalid($"Unknown, duplicate or null finish/site field: {p.Name}.");
    }

    internal static long Id(JsonElement obj, string field) =>
        JsonDefaults.Int64(obj, field) is long id && id > 0 ? id : throw Invalid($"{field} requires a positive explicit integer ID.");

    private static double Mm(JsonElement obj, string field, double? fallback = null) =>
        obj.TryGetProperty(field, out _) ? JsonDefaults.Double(obj, field) ?? throw Invalid($"{field} must be finite.")
        : fallback ?? throw Invalid($"{field} is required.");

    private static void OptionalFlag(JsonElement obj, string field)
    {
        if (obj.TryGetProperty(field, out var value) && value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid($"{field} must be boolean.");
    }

    internal static void Validate(JsonElement op)
    {
        var kind = JsonDefaults.String(op, "operationType");
        if (op.ValueKind != JsonValueKind.Object || op.TryGetProperty("id", out var key) &&
            (key.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(key.GetString()) || key.GetString()!.Length > 80))
            throw Invalid("Invalid operation or id.");
        if (op.TryGetProperty("dependencies", out var deps) &&
            (deps.ValueKind != JsonValueKind.Array || deps.GetArrayLength() > 1000 ||
             deps.EnumerateArray().Any(x => x.ValueKind != JsonValueKind.String ||
                 string.IsNullOrWhiteSpace(x.GetString()) || x.GetString()!.Length > 80)))
            throw Invalid("Invalid dependencies.");
        switch (kind)
        {
            case RoomFinishes:
                Fields(op, "id", "dependencies", "operationType", "roomId", "floorFinish", "wallFinish");
                Id(op, "roomId");
                if (op.TryGetProperty("floorFinish", out var floor))
                {
                    Fields(floor, "floorTypeId", "heightOffsetMm");
                    Id(floor, "floorTypeId");
                    Mm(floor, "heightOffsetMm", 0);
                }
                if (op.TryGetProperty("wallFinish", out var wall))
                {
                    Fields(wall, "wallTypeId", "heightMm", "baseOffsetMm", "joinToHostWall");
                    Id(wall, "wallTypeId");
                    if (Mm(wall, "heightMm") <= 0) throw Invalid("Wall finish height must be positive.");
                    Mm(wall, "baseOffsetMm", 0);
                    OptionalFlag(wall, "joinToHostWall");
                }
                if (!JsonDefaults.Has(op, "floorFinish") && !JsonDefaults.Has(op, "wallFinish"))
                    throw Invalid("Specify at least one floorFinish or wallFinish.");
                break;
            case SplitWall:
            case SplitFloor:
                var isWall = kind == SplitWall;
                if (isWall) Fields(op, "id", "dependencies", "operationType", "elementId", "coreTypeId", "finishLayers", "joinFinishToCore");
                else Fields(op, "id", "dependencies", "operationType", "elementId", "coreTypeId", "finishLayers");
                OptionalFlag(op, "joinFinishToCore");
                Id(op, "elementId");
                Id(op, "coreTypeId");
                var layers = JsonDefaults.Get(op, "finishLayers");
                if (layers.ValueKind != JsonValueKind.Array || layers.GetArrayLength() is < 1 or > 6)
                    throw Invalid("Specify 1..6 finishLayers.");
                foreach (var layer in layers.EnumerateArray())
                {
                    Fields(layer, "side", "typeId", "offsetFromCoreMm");
                    Id(layer, "typeId");
                    var side = JsonDefaults.String(layer, "side");
                    if (isWall ? side is not ("exterior" or "interior") : side is not ("top" or "bottom"))
                        throw Invalid("Layer side does not belong to its host.");
                    if (Mm(layer, "offsetFromCoreMm", 0) < 0) throw Invalid("Face offset cannot be negative.");
                }
                break;
            case Excavate:
                Fields(op, "id", "dependencies", "operationType", "toposolidId", "cutterElementId");
                if (Id(op, "toposolidId") == Id(op, "cutterElementId")) throw Invalid("A Toposolid cannot excavate itself.");
                break;
            default:
                throw Invalid("Unrecognized finish/site operation.");
        }
    }

    private static bool Same(Layer a, Layer b) =>
        a.MaterialId == b.MaterialId && Math.Abs(a.WidthMm - b.WidthMm) <= 0.01;

    internal static Stack Resolve(JsonElement op, Layer[] source, int firstCore, int lastCore, Layer[] targetCore,
        Func<long, Layer[]> finishType)
    {
        Validate(op);
        if (JsonDefaults.String(op, "operationType") is not (SplitWall or SplitFloor) ||
            firstCore < 0 || lastCore < firstCore || lastCore >= source.Length ||
            targetCore.Length != lastCore - firstCore + 1 || source.Any(l => !double.IsFinite(l.WidthMm) || l.WidthMm <= 0))
            throw Invalid("Cannot determine a non-variable physical core and shells.");
        for (int i = 0; i < targetCore.Length; i++)
            if (!Same(source[firstCore + i], targetCore[i])) throw Invalid("Target core material/thickness mismatch.");

        bool wall = JsonDefaults.String(op, "operationType") == SplitWall;
        var result = new List<Placement>();
        double outer = 0, inner = 0;
        int a = firstCore - 1, b = lastCore + 1;
        foreach (var item in JsonDefaults.Array(op, "finishLayers"))
        {
            var side = JsonDefaults.String(item, "side")!;
            var outward = side == (wall ? "exterior" : "top");
            var index = outward ? a-- : b++;
            var typeId = Id(item, "typeId");
            var target = finishType(typeId);
            if (index < 0 || index >= source.Length || target.Length != 1 || !Same(source[index], target[0]))
                throw Invalid("Supply one matching single-layer type per source shell, core outwards.");
            var gap = outward ? outer : inner;
            if (Math.Abs(Mm(item, "offsetFromCoreMm", gap) - gap) > 0.01)
                throw Invalid("offsetFromCoreMm must agree with the source shell face gap.");
            var width = source[index].WidthMm;
            result.Add(new(side, typeId, gap, width));
            if (outward) outer += width; else inner += width;
        }
        if (a != -1 || b != source.Length) throw Invalid("The requested split would omit source layers.");
        return new(outer, inner, targetCore.Sum(l => l.WidthMm), result.ToArray());
    }
}
