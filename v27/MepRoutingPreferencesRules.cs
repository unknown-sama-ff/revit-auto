using System.Text.Json;

namespace RevitAutoV27;

internal static class MepRoutingPreferencesRules
{
    internal sealed record Input(bool Tray,long TypeId,Dictionary<string,long> Fittings);
    internal static BridgeException Invalid(string reason) => new("invalid_routing_preferences",reason);
    internal static Input Parse(JsonElement op)
    {
        var tray = JsonDefaults.String(op,"operationType") switch {
            "configure_cable_tray_type" => true, "configure_duct_type" => false, _ => throw Invalid("Unsupported routing operation.") };
        var allowed = new HashSet<string>(["operationType","id","dependencies","typeId","fittings"],StringComparer.Ordinal);
        foreach(var p in op.EnumerateObject()) if(!allowed.Remove(p.Name)) throw Invalid("Unexpected or duplicate field: "+p.Name);
        long Id(JsonElement v) => v.ValueKind==JsonValueKind.Number && v.TryGetInt64(out var n) && n>0 ? n : throw Invalid("Expected positive native id.");
        var type=Id(JsonDefaults.Get(op,"typeId"));
        var f=JsonDefaults.Get(op,"fittings"); if(f.ValueKind!=JsonValueKind.Object) throw Invalid("fittings must be an object.");
        var rules=new Dictionary<string,long>(StringComparer.Ordinal);
        foreach(var p in f.EnumerateObject())
            if(p.Name is not ("elbow" or "tee" or "cross" or "transition") || !rules.TryAdd(p.Name,Id(p.Value))) throw Invalid("Unknown or repeated fitting role.");
        if(rules.Count==0 || rules.Values.Distinct().Count()!=rules.Count) throw Invalid("Provide unique fittings for one or more roles.");
        return new(tray,type,rules);
    }
}
