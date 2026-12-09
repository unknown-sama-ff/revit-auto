using System.Text.Json;
namespace RevitAutoV27;

internal static class MepCurveResizeRules
{
    internal sealed record Input(long[] Ids,string Anchor,double? Diameter,double? Width,double? Height);
    internal static BridgeException Invalid(string reason) => new("invalid_mep_resize",reason);
    internal static Input Parse(JsonElement op)
    {
        HashSet<string> allowed=new(StringComparer.Ordinal){"operationType","id","dependencies","elementId","elementIds","anchor","diameterMm","widthMm","heightMm"};
        foreach(var f in op.EnumerateObject()) if(!allowed.Remove(f.Name))throw Invalid("Unknown or duplicate field: "+f.Name);
        var one=op.TryGetProperty("elementId",out var single);var many=op.TryGetProperty("elementIds",out var array);
        if(one==many||many&&array.ValueKind!=JsonValueKind.Array)throw Invalid("Exactly one elementId or bounded elementIds list required.");
        static long Id(JsonElement v)=>v.ValueKind==JsonValueKind.Number&&v.TryGetInt64(out var id)&&id>0?id:throw Invalid("Positive integer element IDs required.");
        if(many && array.GetArrayLength() is <1 or >128)throw Invalid("One to 128 targets required.");
        long[] ids=one?[Id(single)]:array.EnumerateArray().Select(Id).ToArray();
        if(ids.Distinct().Count()!=ids.Length)throw Invalid("Repeated target ID.");
        double? Size(string name)=>!op.TryGetProperty(name,out var v)?null:
            v.ValueKind==JsonValueKind.Number&&v.TryGetDouble(out var x)&&double.IsFinite(x)&&x>0&&x<=50000?x:throw Invalid(name+" must be finite and positive.");
        var dia=Size("diameterMm");var w=Size("widthMm");var h=Size("heightMm");
        if(dia.HasValue?(w.HasValue||h.HasValue):(!w.HasValue||!h.HasValue))throw Invalid("Specify diameter or both width and height.");
        var anchor=op.TryGetProperty("anchor",out var av)?av.ValueKind==JsonValueKind.String?av.GetString():null:"center";
        if(anchor is not ("top" or "center" or "bottom"))throw Invalid("anchor requires top, center, or bottom.");
        return new(ids,anchor,dia,w,h);
    }
    internal static double Anchor(string anchor,double center,double halfHeight)=>anchor switch{"top"=>center+halfHeight,"center"=>center,"bottom"=>center-halfHeight,_=>throw Invalid("Invalid anchor.")};
}
