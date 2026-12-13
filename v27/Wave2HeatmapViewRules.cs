using System.Text.Json;
namespace RevitAutoV27;

internal static class Wave2HeatmapViewRules
{
    internal const string Operation = "create_coordination_heatmap_view";
    internal sealed record Row(int X, int Y, int Cells, string Band);
    internal static bool IsBand(string? band) => band is "red" or "yellow" or "green" or "unknown" or "structural_reference" or "no_mep" or "geometry_review";
    internal static Row[] Parse(JsonElement op)
    {
        static BridgeException Invalid(string s) => new("invalid_wave2_heatmap_view",s);
        var allowed=new HashSet<string>(StringComparer.Ordinal){"operationType","rows","name","sourceRevision"};
        if (op.ValueKind!=JsonValueKind.Object || op.EnumerateObject().Any(p=>!allowed.Remove(p.Name)) ||
            JsonDefaults.String(op,"name") is not string name || name.Trim()!=name || name.Length is <1 or >110 ||
            JsonDefaults.Int64(op,"sourceRevision") is not >=0)
            throw Invalid("Expected a fresh view name and exact source revision.");
        var raw=JsonDefaults.Array(op,"rows").ToArray();
        if(raw.Length is <1 or >2500)throw Invalid("Supply 1..2500 disjoint horizontal grid runs.");
        var visits=new HashSet<(int,int)>();
        return raw.Select(r=>{
            var fields=new HashSet<string>(StringComparer.Ordinal){"xMm","yMm","cells","band"};
            if(r.ValueKind!=JsonValueKind.Object||r.EnumerateObject().Any(p=>!fields.Remove(p.Name))||fields.Count!=0||
                JsonDefaults.Int64(r,"xMm") is not long x||JsonDefaults.Int64(r,"yMm") is not long y||
                JsonDefaults.Int64(r,"cells") is not long count||count is <1 or >250||
                !Wave2HeatmapRules.MatchesGrid(x)||!Wave2HeatmapRules.MatchesGrid(y)||x+1000*(count-1)>1e7||
                JsonDefaults.String(r,"band") is not string b || !IsBand(b))throw Invalid("Invalid grid run.");
            for(var i=0;i<count;i++)if(!visits.Add(((int)x+i*1000,(int)y))||visits.Count>12000)throw Invalid("Duplicate or excessive grid cells.");
            return new Row((int)x,(int)y,(int)count,b);
        }).ToArray();
    }
}
