using System.Text.Json;
namespace RevitAutoV27;
internal static class FloorProfileRepairRules
{
    public const string Operation="repair_floor_profile_join";
    public const double GeometryToleranceMm=0.001;
    public const double AreaToleranceM2=0.000001;
    public const double VolumeToleranceM3=0.000001;
    public sealed record Cutter(long ElementId,string UniqueId);
    public sealed record Target(long FloorId,string UniqueId,OpeningPoint[] Before,OpeningPoint[] After,long[] DependencyIds,Cutter[] Cutters);
    internal static BridgeException Invalid(string message)=>new("floor_profile_repair_blocked",message);
    private static void Exact(JsonElement el,string[] allowed)
    {
        if(el.ValueKind!=JsonValueKind.Object)throw Invalid("Expected object.");
        var names=el.EnumerateObject().Select(p=>p.Name).ToArray();
        if(names.Length!=names.Distinct().Count()||names.Any(x=>!allowed.Contains(x)))throw Invalid("Unknown or duplicate repair field.");
    }
    private static long Id(JsonElement el,string name)=>JsonDefaults.Int64(el,name) is long n && n>0&&n<=9007199254740991?n:throw Invalid($"Require native {name}.");
    private static string Unique(JsonElement el)=>JsonDefaults.String(el,"uniqueId") is string s&&!string.IsNullOrWhiteSpace(s)&&s.Length<=128?s:throw Invalid("Require exact UniqueId.");
    private static JsonElement[] Items(JsonElement obj,string name,int min,int max)
    {
        var a=JsonDefaults.Get(obj,name);if(a.ValueKind!=JsonValueKind.Array||a.GetArrayLength()<min||a.GetArrayLength()>max)throw Invalid($"Invalid {name} count.");
        return a.EnumerateArray().ToArray();
    }
    public static Target[] Parse(JsonElement op)
    {
        Exact(op,["operationType","id","dependencies","targets"]);
        if(JsonDefaults.String(op,"operationType")!=Operation)throw Invalid("Unexpected operation.");
        var result=Items(op,"targets",1,4).Select(t=>{
            Exact(t,["floorId","uniqueId","beforeBoundary","afterBoundary","expectedDependencyIds","cutters"]);
            var id=Id(t,"floorId");
            OpeningPoint[] Profile(string field){var p=Items(t,field,3,256).Select(OpeningRules.Point).ToArray();OpeningRules.ValidatePolygon(p,true);if(p.Any(v=>Math.Abs(v.Z-p[0].Z)>GeometryToleranceMm))throw Invalid("Sketch must be exactly horizontal.");return p;}
            var before=Profile("beforeBoundary");var after=Profile("afterBoundary");
            if(Math.Abs(before[0].Z-after[0].Z)>GeometryToleranceMm)throw Invalid("Repair may not move the sketch elevation.");
            // Repair is limited to filling a notch, not cropping previously reviewed material.
            if(AreaMm2(after)<=AreaMm2(before)+1)throw Invalid("The replacement gross sketch must strictly add area.");
            var deps=Items(t,"expectedDependencyIds",1,1024).Select(e=>e.ValueKind==JsonValueKind.Number&&e.TryGetInt64(out var n)&&n>0&&n<=9007199254740991?n:throw Invalid("Invalid dependency ID.")).Order().ToArray();
            if(deps.Distinct().Count()!=deps.Length)throw Invalid("Duplicate dependency ID.");
            var cutters=Items(t,"cutters",1,8).Select(c=>{Exact(c,["elementId","uniqueId"]);return new Cutter(Id(c,"elementId"),Unique(c));}).ToArray();
            if(cutters.Select(c=>c.ElementId).Distinct().Count()!=cutters.Length||cutters.Any(c=>c.ElementId==id))throw Invalid("Duplicate or self cutter.");
            return new Target(id,Unique(t),before,after,deps,cutters);
        }).ToArray();
        if(result.Select(t=>t.FloorId).Distinct().Count()!=result.Length||result.SelectMany(t=>t.Cutters).Any(c=>result.Any(t=>t.FloorId==c.ElementId)))throw Invalid("Floor targets and cutters must be distinct.");
        return result;
    }
    public const string ReplaceOperation="replace_floor_profile_join";
    internal sealed record ReplacementTarget(Target Repair,IReadOnlyDictionary<long,string> ApprovedDeletionDependencies);
    internal static bool IsReplacementDiagnostic(JsonElement op)
    {
        if(!op.TryGetProperty("diagnosticOnly",out var diagnostic))return false;
        if(diagnostic.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("diagnosticOnly must be an explicit boolean.");
        return diagnostic.GetBoolean();
    }
    internal static ReplacementTarget[] ParseReplacement(JsonElement op)
    {
        Exact(op,["operationType","id","dependencies","allowIdentityReplacement","diagnosticOnly","targets"]);
        _=IsReplacementDiagnostic(op);
        if(JsonDefaults.String(op,"operationType")!=ReplaceOperation||
           JsonDefaults.Get(op,"allowIdentityReplacement").ValueKind!=JsonValueKind.True)
            throw Invalid("Floor identity replacement requires explicit true allowIdentityReplacement and exact plan approval.");
        var targets=Items(op,"targets",1,4);
        var approvals=new Dictionary<long,string>[targets.Length];var normalized=new object[targets.Length];
        for(int i=0;i<targets.Length;i++)
        {
            var t=targets[i];Exact(t,["floorId","uniqueId","beforeBoundary","afterBoundary","approvedDeletionDependencies","cutters"]);
            var floorId=Id(t,"floorId");var unique=Unique(t);
            var dep=new Dictionary<long,string>();
            foreach(var x in Items(t,"approvedDeletionDependencies",1,1024))
            {
                Exact(x,["elementId","uniqueId"]);
                if(!dep.TryAdd(Id(x,"elementId"),Unique(x)))throw Invalid("Duplicate deletion approval ID.");
            }
            if(!dep.TryGetValue(floorId,out var floorUnique)||floorUnique!=unique)throw Invalid("Approval must include exact old floor identity.");
            approvals[i]=dep;
            normalized[i]=new{floorId,uniqueId=unique,beforeBoundary=JsonDefaults.Get(t,"beforeBoundary"),afterBoundary=JsonDefaults.Get(t,"afterBoundary"),expectedDependencyIds=dep.Keys.ToArray(),cutters=JsonDefaults.Get(t,"cutters")};
        }
        var repairs=Parse(JsonSerializer.SerializeToElement(new{operationType=Operation,targets=normalized}));
        var allDeleted=approvals.SelectMany(a=>a.Keys).ToArray();
        if(allDeleted.Distinct().Count()!=allDeleted.Length||repairs.SelectMany(r=>r.Cutters).Any(c=>allDeleted.Contains(c.ElementId)))
            throw Invalid("Replacement deletion sets cannot overlap or contain reviewed cutters.");
        return repairs.Select((repair,i)=>new ReplacementTarget(repair,approvals[i])).ToArray();
    }
    // A structural floor may expose one root-owned base Element as a native sketch
    // artifact. Bare Element by itself is never sufficient: prove the unique role,
    // exact parent set, empty geometry, and no outward dependent or host relationship.
    internal sealed record RootArtifactRole(long Id,string UniqueId,long FloorId,long SketchId,long PlaneId,bool Structural,
        string RuntimeType,bool NonPhysicalAndUnbound,long[] Children,long[] Parents,bool Complete);
    internal static bool IsExactStructuralRootArtifact(RootArtifactRole role)
    {
        var ids=new[]{role.Id,role.FloorId,role.SketchId,role.PlaneId};
        return role.Structural&&role.Complete&&role.NonPhysicalAndUnbound&&role.RuntimeType=="Autodesk.Revit.DB.Element"&&
            !string.IsNullOrWhiteSpace(role.UniqueId)&&ids.All(i=>i>0)&&ids.Distinct().Count()==4&&
            role.Children.SequenceEqual(new[]{role.Id})&&role.Parents.Order().SequenceEqual(ids.Order());
    }
    internal static bool IsUniqueApprovedRootCounterpart(IReadOnlyList<RootArtifactRole> oldRoles,RootArtifactRole next,
        IReadOnlyDictionary<long,string> approved)
    {
        var candidates=oldRoles.Where(IsExactStructuralRootArtifact).ToArray();
        return IsExactStructuralRootArtifact(next)&&candidates.Length==1&&
            candidates[0].Id!=next.Id&&candidates[0].UniqueId!=next.UniqueId&&
            approved.TryGetValue(candidates[0].Id,out var uid)&&uid==candidates[0].UniqueId;
    }
    // IFC GlobalId encoding of the actual native export GUID (ISO 10303/base-64 alphabet).
    // No inferred UniqueId arithmetic is used to approve identity replacement.
    internal static string CompressExportGuid(Guid guid)
    {
        if(guid==Guid.Empty)throw Invalid("Native export GUID unavailable.");
        const string alphabet="0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";
        var number=new System.Numerics.BigInteger(Convert.FromHexString(guid.ToString("N")),isUnsigned:true,isBigEndian:true);
        var chars=new char[22];for(int i=21;i>=0;i--){chars[i]=alphabet[(int)(number&63)];number>>=6;}
        return new string(chars);
    }
    internal sealed record WritableValue(long Id,string Name,string Storage,string Spec,string? SharedGuid,bool HasValue,string? Raw,string? ReferenceUniqueId);
    internal static bool SameDefinition(WritableValue a,WritableValue b)=>
        a.Id==b.Id&&a.Storage==b.Storage&&a.Spec==b.Spec&&a.SharedGuid==b.SharedGuid&&a.Name==b.Name;
    internal static bool SameValue(WritableValue a,WritableValue b)=>SameDefinition(a,b)&&
        a.HasValue==b.HasValue&&a.Raw==b.Raw&&a.ReferenceUniqueId==b.ReferenceUniqueId;
    internal static string ParameterDifference(WritableValue? a,WritableValue? b,string? cause=null)
    {
        static string Bounded(string? s)
        {
            if(s is null)return "<null>";
            if(s.Length<=160)return JsonSerializer.Serialize(s);
            return JsonSerializer.Serialize(s[..160])+"... length="+s.Length+" sha256="+Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(s)));
        }
        static string State(WritableValue? v)=>v is null?"<missing>":$"{v.Storage}, spec={v.Spec}, shared={v.SharedGuid??"-"}, hasValue={v.HasValue}, value={Bounded(v.Raw)}, refUid={v.ReferenceUniqueId??"-"}";
        var item=a??b??throw Invalid("Parameter difference unavailable.");
        return $"parameter ID={item.Id} name={item.Name} category={cause??(a is null?"extra":b is null?"missing":!SameDefinition(a,b)?"definition_changed":"value_changed")} old=[{State(a)}] new=[{State(b)}]";
    }
    public static double AreaMm2(OpeningPoint[] p)
    {
        double sum=0;var o=p[0];for(int i=0;i<p.Length;i++){var a=p[i];var b=p[(i+1)%p.Length];sum+=(a.X-o.X)*(b.Y-o.Y)-(a.Y-o.Y)*(b.X-o.X);}return Math.Abs(sum)/2;
    }
    public static bool EdgeMatches((OpeningPoint A,OpeningPoint B) a,(OpeningPoint A,OpeningPoint B) b)
    {
        static bool Near(OpeningPoint p,OpeningPoint q)=>Math.Sqrt(Math.Pow(p.X-q.X,2)+Math.Pow(p.Y-q.Y,2)+Math.Pow(p.Z-q.Z,2))<=GeometryToleranceMm;
        return Near(a.A,b.A)&&Near(a.B,b.B)||Near(a.A,b.B)&&Near(a.B,b.A);
    }
    public static (OpeningPoint A,OpeningPoint B)[] Edges(OpeningPoint[] p)=>p.Select((a,i)=>(a,p[(i+1)%p.Length])).ToArray();
    // Native curve identity can be preserved when one reviewed straight edge replaces a
    // single unbranched open chain. Subdivision adds no geometric meaning: its exact union
    // is the requested edge. Never guess a mapping for multiple replacement edges or forks.
    internal sealed record PreservedChain(IReadOnlyDictionary<long,(OpeningPoint A,OpeningPoint B)> Replacements,OpeningPoint[] OrderedVertices);
    internal static PreservedChain? TryPreserveChain(IReadOnlyList<(long Id,(OpeningPoint A,OpeningPoint B) Edge)> retired,
        IReadOnlyList<(OpeningPoint A,OpeningPoint B)> added)
    {
        if(added.Count!=1||retired.Count<1||retired.Count>256||retired.Select(r=>r.Id).Distinct().Count()!=retired.Count)return null;
        var edge=added[0];
        static bool Near(OpeningPoint a,OpeningPoint b)=>Math.Sqrt(Math.Pow(a.X-b.X,2)+Math.Pow(a.Y-b.Y,2)+Math.Pow(a.Z-b.Z,2))<=GeometryToleranceMm;
        var remaining=retired.ToList();var ordered=new List<(long Id,bool Forward)>();var cursor=edge.A;
        while(remaining.Count>0)
        {
            var matches=remaining.Where(r=>Near(cursor,r.Edge.A)||Near(cursor,r.Edge.B)).ToArray();
            if(matches.Length!=1)return null;
            var match=matches[0];bool forward=Near(cursor,match.Edge.A);
            if(forward&&Near(cursor,match.Edge.B))return null;
            cursor=forward?match.Edge.B:match.Edge.A;
            ordered.Add((match.Id,forward));remaining.Remove(match);
        }
        if(!Near(cursor,edge.B))return null;
        var vertices=Enumerable.Range(0,ordered.Count+1).Select(i=>{
            if(i==0)return edge.A;if(i==ordered.Count)return edge.B;
            var t=(double)i/ordered.Count;
            return new OpeningPoint(edge.A.X+(edge.B.X-edge.A.X)*t,edge.A.Y+(edge.B.Y-edge.A.Y)*t,edge.A.Z+(edge.B.Z-edge.A.Z)*t);
        }).ToArray();
        for(int i=1;i<vertices.Length;i++)
        {
            var a=vertices[i-1];var b=vertices[i];
            if(Math.Sqrt(Math.Pow(a.X-b.X,2)+Math.Pow(a.Y-b.Y,2)+Math.Pow(a.Z-b.Z,2))<1)return null;
        }
        var replacements=ordered.Select((r,i)=>(r.Id,Geometry:r.Forward?(vertices[i],vertices[i+1]):(vertices[i+1],vertices[i]))).ToDictionary(r=>r.Id,r=>r.Geometry);
        return new(replacements,vertices);
    }
    internal static OpeningPoint[] ExpandBoundary(OpeningPoint[] requested,PreservedChain chain)
    {
        var start=chain.OrderedVertices[0];var end=chain.OrderedVertices[^1];
        var result=new List<OpeningPoint>();int matched=0;
        foreach(var e in Edges(requested))
        {
            result.Add(e.A);
            if(EdgeMatches(e,(start,end)))
            {
                if(e.A!=start||e.B!=end)throw Invalid("Replacement chain direction differs from reviewed polygon edge.");
                result.AddRange(chain.OrderedVertices.Skip(1).SkipLast(1));matched++;
            }
        }
        if(matched!=1)throw Invalid("Replacement chain not uniquely matched to the reviewed outer boundary.");
        return result.ToArray();
    }
    public static void RequireQuantities(double oldArea,double newArea,double oldVolume,double newVolume,double uncutVolume,double overlapVolume)
    {
        if(new[]{oldArea,newArea,oldVolume,newVolume,uncutVolume,overlapVolume}.Any(x=>!double.IsFinite(x)||x<=0)||
           Math.Abs(oldArea-newArea)>AreaToleranceM2||Math.Abs(oldVolume-newVolume)>VolumeToleranceM3||
           Math.Abs(uncutVolume-overlapVolume-newVolume)>VolumeToleranceM3)
            throw Invalid("Native floor net area/volume or independent gross minus cutter volume fails conservation.");
    }
    public static void RequireExactSet(IEnumerable<long> expected,IEnumerable<long> actual,string label)
    {
        if(!expected.Order().SequenceEqual(actual.Order()))throw Invalid(label+" differs from reviewed native IDs.");
    }
}
