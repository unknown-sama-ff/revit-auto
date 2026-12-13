using System.Text.Json;

namespace RevitAutoV27;

internal static class Wave2SpaceRules
{
    internal sealed record Valve(string LocalFace, double Depth, double Width, double Height, string Evidence);
    internal sealed record Input(string Check, long[] Ids, double? Floor, string? Hinge, string? HingeEvidence, Valve? ValveSpace,long[] SprinklerTypeIds);
    private static BridgeException Invalid(string text) => new("invalid_wave2_space_request",text);
    private static void Fields(JsonElement e, params string[] allow)
    {
        var seen=new HashSet<string>(StringComparer.Ordinal);
        if(e.ValueKind!=JsonValueKind.Object || e.EnumerateObject().Any(x=>!allow.Contains(x.Name) || !seen.Add(x.Name))) throw Invalid("Unknown or duplicate field.");
    }
    private static string Text(JsonElement e,string key)
    {
        if(!e.TryGetProperty(key,out var v)||v.ValueKind!=JsonValueKind.String||v.GetString()?.Trim() is not {Length: >0 and <=200} s) throw Invalid("Invalid "+key);
        return s;
    }
    private static double Number(JsonElement e,string key,double min,double max)
    {
        if(!e.TryGetProperty(key,out var v)||v.ValueKind!=JsonValueKind.Number||!v.TryGetDouble(out var n)||!double.IsFinite(n)||n<min||n>max) throw Invalid("Invalid "+key);
        return n;
    }
    internal static Input Parse(JsonElement e)
    {
        Fields(e,"kind","check","documentIdentity","expectedRevision","elementIds","hinge","hingeEvidence","finishedFloorZMm","valveSpace","sprinklerAssumptionSystemTypeIds");
        if(e.TryGetProperty("kind",out _) && Text(e,"kind")!="space") throw Invalid("Wrong audit kind.");
        _=Text(e,"documentIdentity");
        if(!e.TryGetProperty("expectedRevision",out var rev)||rev.ValueKind!=JsonValueKind.Number||!rev.TryGetInt64(out var rr)||rr<0||rr>9007199254740991) throw Invalid("Missing exact read revision.");
        var check=Text(e,"check");
        if(check is not ("panel" or "hydrant" or "valve" or "flange" or "wall" or "light")) throw Invalid("Unsupported check.");
        if(!e.TryGetProperty("elementIds",out var a)||a.ValueKind!=JsonValueKind.Array||a.GetArrayLength() is <1 or >50) throw Invalid("Specify 1..50 target element IDs.");
        var ids=a.EnumerateArray().Select(v=>v.ValueKind==JsonValueKind.Number&&v.TryGetInt64(out var i)&&i is >0 and <=9007199254740991?i:throw Invalid("Invalid ID.")).ToArray();
        if(ids.Distinct().Count()!=ids.Length) throw Invalid("Duplicate target.");
        string? hinge=null,source=null;
        if(e.TryGetProperty("hinge",out _)||e.TryGetProperty("hingeEvidence",out _))
        {hinge=Text(e,"hinge");source=Text(e,"hingeEvidence");if(check!="hydrant"||hinge is not ("left" or "right"))throw Invalid("Invalid hinge evidence.");}
        double? floor=null;
        if(e.TryGetProperty("finishedFloorZMm",out _))
        {if(check!="light")throw Invalid("Floor applies to light only.");floor=Number(e,"finishedFloorZMm",-10000000,10000000);}
        Valve? valve=null;
        if(e.TryGetProperty("valveSpace",out var v))
        {Fields(v,"localFace","depthMm","widthMm","heightMm","evidence");var face=Text(v,"localFace");
        if(check!="valve"||face is not ("x+" or "x-" or "y+" or "y-" or "z+" or "z-"))throw Invalid("Invalid valve face.");
        valve=new(face,Number(v,"depthMm",10,5000),Number(v,"widthMm",10,5000),Number(v,"heightMm",10,5000),Text(v,"evidence"));}
        long[] sprinklerTypes=[];
        if(e.TryGetProperty("sprinklerAssumptionSystemTypeIds",out var st))
        {
            if(check!="flange"||st.ValueKind!=JsonValueKind.Array||st.GetArrayLength() is <1 or >32)
                throw Invalid("Sprinkler joint assumptions require 1..32 reviewed system types for a flange check.");
            sprinklerTypes=st.EnumerateArray().Select(v=>v.ValueKind==JsonValueKind.Number&&v.TryGetInt64(out var i)&&i is >0 and <=9007199254740991?i:throw Invalid("Invalid system type.")).ToArray();
            if(sprinklerTypes.Distinct().Count()!=sprinklerTypes.Length)throw Invalid("Duplicate system type.");
        }
        return new(check,ids,floor,hinge,source,valve,sprinklerTypes);
    }
    // A handedness cannot be guessed from inlet position. The conclusion may be
    // unconditional only when both possible physical sweeps agree.
    internal static string DoorVerdict(string a,string b) => a==b ? a : "unverified";
    // Conservative box hits are candidate occlusion, never proof of an aperture hit.
    internal static string LightVerdict(int candidateOrUnknownCount)=>candidateOrUnknownCount==0?"pass":"unverified";
    internal static string FlangeApplicability(string? nativePartType, bool typedFlangeEvidence) =>
        nativePartType=="PipeFlange" || typedFlangeEvidence ? "flange_candidate" :
        nativePartType is "Elbow" or "Tee" or "Cross" or "Cap" or "EndCap" or "TapAdjustable" or "TapPerpendicular"
            ? "not_applicable" : "unverified";
    // A screened assumption is not a native joint observation or tool-clearance pass.
    internal static string? SprinklerJointAssumption(bool reviewedSprinkler,bool flange,double[] dn)
    {
        if(!reviewedSprinkler || flange || dn.Length is <2 or >4 ||
           dn.Any(x=>!double.IsFinite(x)||x<=0||x is >50.001 and <64.999))return null;
        return dn.All(x=>x<=50.001)?"assumed_threaded":
            dn.All(x=>x>=64.999)?"assumed_grooved":"assumed_threaded_and_grooved";
    }
    internal static bool OperatorEvidence(string? face,string? basis) =>
        face is ("x+" or "x-" or "y+" or "y-" or "z+" or "z-") && !string.IsNullOrWhiteSpace(basis);
    internal static string AssumedServiceVerdict(IEnumerable<string> trials)
    {
        var rows=trials.ToArray();
        return rows.Length>0 && rows.All(x=>x=="conflict") ? "assumed_conflict" :
            rows.Length>0 && rows.All(x=>x=="pass") ? "assumed_clear" : "assumed_inconclusive";
    }
    internal static string Verdict(int hitCount,int unknownCount)=>hitCount>0?"conflict":unknownCount>0?"unverified":"pass";
}
