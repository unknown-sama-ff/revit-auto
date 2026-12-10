using System.Text.Json;
namespace RevitAutoV27;

internal static class MepPenetrationSleevesRules
{
    internal sealed record Row(string RegistrationId, long? PipeId, long? DuctId, long? CableTrayId,
        long LinkInstanceId, long LinkedHostId, double X, double Y, double Z, double ThicknessMm,
        double? DiameterMm, double? WidthMm, double? HeightMm, long? SymbolId)
    {
        internal long CurveId => PipeId ?? DuctId ?? CableTrayId!.Value;
    }
    // Valid only after native sleeve placement and readback in the same transaction.
    internal sealed record VerifiedTrayWallPair(long TrayId,long SleeveId,long LinkId,long WallId)
    {
        internal bool Matches(long subjectId,long? linkId,long obstacleId) =>
            TrayId>0 && SleeveId>0 && TrayId!=SleeveId && LinkId>0 && WallId>0 &&
            (subjectId==TrayId || subjectId==SleeveId) && linkId==LinkId && obstacleId==WallId;
    }
    internal sealed record Input(long SymbolId,long LevelId,Row[] Rows);
    internal static BridgeException Invalid(string message)=>new("invalid_penetration_sleeve",message);
    internal const double StructuralIntersectionToleranceFt3 = 1e-9;
    internal static bool IsStructuralClash(double volumeFt3) =>
        double.IsFinite(volumeFt3) && volumeFt3 >= 0 ? volumeFt3 > StructuralIntersectionToleranceFt3 :
            throw Invalid("Invalid native structural intersection volume.");
    internal static double VerticalSeparationDeficitMm(double lowerA, double upperA, double lowerB, double upperB) =>
        Math.Max(0, Math.Min(upperA - lowerB, upperB - lowerA));
    private static void Fields(JsonElement o,params string[] names) {
        if(o.ValueKind!=JsonValueKind.Object) throw Invalid("Object required.");
        var allowed=names.ToHashSet(StringComparer.Ordinal);
        foreach(var p in o.EnumerateObject()) if(!allowed.Remove(p.Name)) throw Invalid("Unexpected or duplicate field: "+p.Name); }
    private static long Id(JsonElement o,string key)=>JsonDefaults.Get(o,key) is { ValueKind:JsonValueKind.Number } v && v.TryGetInt64(out var n) && n>0 ? n : throw Invalid("Positive id required: "+key);
    private static double Number(JsonElement o,string key,bool dimension=false) => JsonDefaults.Get(o,key) is { ValueKind:JsonValueKind.Number } v && v.TryGetDouble(out var n) && double.IsFinite(n) && (dimension?n is >0 and <=10000:Math.Abs(n)<=1e8) ? n : throw Invalid("Invalid finite mm: "+key);
    internal static Input Parse(JsonElement op)
    {
        Fields(op,"operationType","dependencies","id","levelId","symbolId","penetrations");
        var items=JsonDefaults.Get(op,"penetrations"); if(items.ValueKind!=JsonValueKind.Array || items.GetArrayLength() is <1 or >100) throw Invalid("Supply 1..100 registrations.");
        var keys=new HashSet<string>(StringComparer.OrdinalIgnoreCase); var physical=new HashSet<(long,long,long)>();
        var rows=new List<Row>(); foreach(var item in items.EnumerateArray()) {
            Fields(item,"registrationId","pipeId","ductId","cableTrayId","linkInstanceId","linkedHostId","center","thicknessMm",
                "diameterMm","widthMm","heightMm","symbolId");
            bool hasPipe = item.TryGetProperty("pipeId", out _),
                 hasDuct = item.TryGetProperty("ductId", out _),
                 hasTray = item.TryGetProperty("cableTrayId", out _),
                 hasDiameter = item.TryGetProperty("diameterMm", out _),
                 hasWidth = item.TryGetProperty("widthMm", out _),
                 hasHeight = item.TryGetProperty("heightMm", out _);
            if (!(hasPipe && hasDiameter && !hasDuct && !hasTray && !hasWidth && !hasHeight ||
                  (hasDuct ^ hasTray) && hasWidth && hasHeight && !hasPipe && !hasDiameter))
                throw Invalid("Each crossing requires exactly pipeId + diameterMm or one ductId/cableTrayId + widthMm + heightMm.");
            var id=JsonDefaults.String(item,"registrationId");
            if(id is not {Length:>0 and <=100} || id!=id.Trim() || id.Any(char.IsControl) || !keys.Add(id)) throw Invalid("Invalid or duplicate registration id.");
            var c=JsonDefaults.Get(item,"center"); Fields(c,"xMm","yMm","zMm");
            var row = new Row(id, hasPipe ? Id(item, "pipeId") : null, hasDuct ? Id(item, "ductId") : null, hasTray ? Id(item, "cableTrayId") : null,
                Id(item, "linkInstanceId"), Id(item, "linkedHostId"), Number(c, "xMm"), Number(c, "yMm"),
                Number(c, "zMm"), Number(item, "thicknessMm", true),
                hasDiameter ? Number(item, "diameterMm", true) : null,
                hasWidth ? Number(item, "widthMm", true) : null,
                hasHeight ? Number(item, "heightMm", true) : null,
                item.TryGetProperty("symbolId", out _) ? Id(item, "symbolId") : null);
            if (!physical.Add((row.CurveId, row.LinkInstanceId, row.LinkedHostId)))
                throw Invalid("Duplicate physical crossing.");
            rows.Add(row); }
        return new(Id(op,"symbolId"),Id(op,"levelId"),rows.ToArray());
    }
}
