using System.Text.Json;
namespace RevitAutoV27;

internal static class Drawing040Rules
{
    private static BridgeException Bad(string s) => new("invalid_operation", s);
    internal static double[] Triple(JsonElement op, string key)
    {
        if (!op.TryGetProperty(key, out var a) || a.ValueKind != JsonValueKind.Array || a.GetArrayLength()!=3)
            throw Bad(key+" must be an explicit vector of three numbers.");
        return a.EnumerateArray().Select(v => v.ValueKind==JsonValueKind.Number && v.TryGetDouble(out var n) && double.IsFinite(n) && Math.Abs(n)<=1e8 ? n : throw Bad("Invalid "+key)).ToArray();
    }
    internal static double Dot(double[] a,double[] b)=>a.Zip(b,(x,y)=>x*y).Sum();
    private static void ValidateIds(JsonElement op,string field)
    {
        if(!op.TryGetProperty(field,out var a)||a.ValueKind!=JsonValueKind.Array||a.GetArrayLength() is <1 or >500)throw Bad(field+" requires 1..500 element IDs.");
        var seen=new HashSet<long>();
        foreach(var i in a.EnumerateArray()) if(i.ValueKind!=JsonValueKind.Number||!i.TryGetInt64(out var id)||id<=0||!seen.Add(id))throw Bad(field+" requires distinct positive element IDs.");
    }
    internal static void ValidateDimension(JsonElement op)
    {
        if(JsonDefaults.String(op,"axis") is not ("right" or "up"))throw Bad("Dimension axis must be right or up.");
        if(op.TryGetProperty("geometryReferenceKind",out _) && JsonDefaults.String(op,"geometryReferenceKind") is not ("face" or "edge"))throw Bad("Dimension geometry reference kind must be face or edge.");
        ValidateIds(op,"sourceElementIds");
        var keys=new HashSet<string>(["operationType","id","dependencies","viewId","axis","geometryReferenceKind","sourceElementIds","start","end","dimensionTypeId"]);
        foreach(var x in op.EnumerateObject())if(!keys.Remove(x.Name))throw Bad("Unexpected dimension key: "+x.Name);
        foreach(var k in new[]{"start","end"})foreach(var a in new[]{"xMm","yMm","zMm"})if(Math.Abs(PlanRules.Number(op.GetProperty(k),a))>1e8)throw Bad("Dimension point out of range.");
    }
    internal static void Validate(JsonElement op)
    {
        var keys=new HashSet<string>(["operationType","id","dependencies","name","viewFamilyTypeId","scale","originMm","right","up","spanMm","planLevelId","isolateElementIds"]);
        foreach(var x in op.EnumerateObject()) if (!keys.Remove(x.Name)) throw Bad("Unexpected or duplicate projection key: "+x.Name);
        if(JsonDefaults.String(op,"operationType")!="create_drawing_projection" || string.IsNullOrWhiteSpace(JsonDefaults.String(op,"name")) || JsonDefaults.String(op,"name")!.Length>150) throw Bad("Invalid projection name or kind.");
        if(!(JsonDefaults.Int64(op,"viewFamilyTypeId") is >0) || !(JsonDefaults.Int64(op,"scale") is >=1 and <=24000)) throw Bad("Invalid section type or scale.");
        _=Triple(op,"originMm"); var xAxis=Triple(op,"right"); var yAxis=Triple(op,"up");
        if(Math.Abs(Dot(xAxis,xAxis)-1)>1e-9 || Math.Abs(Dot(yAxis,yAxis)-1)>1e-9 || Math.Abs(Dot(xAxis,yAxis))>1e-9) throw Bad("Projection axes must be orthonormal.");
        if(op.TryGetProperty("planLevelId",out _) && (!(JsonDefaults.Int64(op,"planLevelId") is >0) || xAxis[0]<1-1e-9 || yAxis[1]<1-1e-9)) throw Bad("Floor plans require an explicit level and project XY axes.");
        if(op.TryGetProperty("isolateElementIds",out _))ValidateIds(op,"isolateElementIds");
        if(Triple(op,"spanMm").Any(v=>v<10 || v>1e6)) throw Bad("Projection spans must be 10..1000000 mm.");
    }
}