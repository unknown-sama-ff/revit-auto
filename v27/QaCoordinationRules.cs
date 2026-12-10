using System.Text.Json;
namespace RevitAutoV27;
internal static class QaCoordinationRules
{
    internal const string LegacyViewName="RevitAuto - QA Coordination 3D";
    internal const string ViewName="机电综合协调复核三维图";
    internal static readonly string[] Groups=["mainElementIds","sleeveElementIds","newElementIds","openElementIds"];
    internal static BridgeException Bad(string s)=>new("invalid_qa_operation",s);
    internal static string Op(JsonElement j)=>j.GetProperty("operationType").GetString()!;
    internal static void Validate(JsonElement j){
        var kind=Op(j); string[] allowed=kind switch {
            "refresh_qa_coordination_view"=>Groups,
            "clear_qa_issue_markers"=>["viewId","batchId"],
            "place_qa_issue_markers"=>["viewId","batchId","markers"],
            _=>throw Bad("Unknown QA operation.")};
        foreach(var p in j.EnumerateObject())if(!allowed.Contains(p.Name)&&p.Name is not ("operationType" or "id" or "dependencies"))throw Bad("Unexpected field: "+p.Name);
        if(kind=="refresh_qa_coordination_view"){var ids=new HashSet<long>();foreach(var g in Groups)if(j.TryGetProperty(g,out var a)){
            if(a.ValueKind!=JsonValueKind.Array||a.GetArrayLength()>2000)throw Bad("Invalid QA group.");
            foreach(var x in a.EnumerateArray())if(!x.TryGetInt64(out var id)||id<=0||!ids.Add(id))throw Bad("Invalid or overlapping QA element ID.");}return;}
        if(!j.TryGetProperty("viewId",out var v)||!v.TryGetInt64(out var vid)||vid<=0)throw Bad("Explicit QA view required.");
        if(!j.TryGetProperty("batchId",out var b)||b.ValueKind!=JsonValueKind.String||!System.Text.RegularExpressions.Regex.IsMatch(b.GetString()!,@"\A[A-Za-z0-9_-]{1,64}\z"))throw Bad("Invalid QA batch.");
        if(kind=="clear_qa_issue_markers")return;
        if(!j.TryGetProperty("markers",out var m)||m.ValueKind!=JsonValueKind.Array||m.GetArrayLength() is <1 or >200)throw Bad("Expected 1..200 markers.");
        var nums=new HashSet<int>();foreach(var x in m.EnumerateArray()){
            if(x.ValueKind!=JsonValueKind.Object||x.EnumerateObject().Any(p=>p.Name is not ("number" or "reason" or "xMm" or "yMm" or "zMm")))throw Bad("Unknown marker field.");
            if(!x.TryGetProperty("number",out var n)||!n.TryGetInt32(out var k)||k<=0||!nums.Add(k))throw Bad("Duplicate or invalid marker number.");
            if(!x.TryGetProperty("reason",out var r)||r.ValueKind!=JsonValueKind.String||string.IsNullOrWhiteSpace(r.GetString())||r.GetString()!.Length>256||r.GetString()!.Any(char.IsControl))throw Bad("Invalid marker reason.");
            foreach(var axis in new[]{"xMm","yMm","zMm"})if(!x.TryGetProperty(axis,out var d)||!d.TryGetDouble(out var val)||!double.IsFinite(val)||Math.Abs(val)>1e7)throw Bad("Invalid marker coordinate.");
        }
    }
}
