using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace RevitAutoV27;

internal static class RoomTopologyReadOnlyRules
{
    internal const string Feature="native-room-topology-read-v1";
    internal const long MaxSafeInteger=9007199254740991;
    internal const int MaxWalls = 64, MaxWallPairs = 128, MaxRooms = 64, MaxCircuits = 512, MaxBoundarySegments = 4096;
    internal readonly record struct P(double X, double Y);
    internal readonly record struct Pair(long FirstId,long SecondId);
    internal readonly record struct Pin(string Identity,long Revision);
    internal readonly record struct Request(Pin Expected,long LevelId,long ViewId,long PhaseId,long? ExpectedActiveOptionId,
        P Target,double TargetZAboveLevelMm,double ExpectedAreaM2,double AreaToleranceM2,long[] WallIds,Pair[] WallPairs,long[] RoomIds);
    internal readonly record struct CircuitObservation(int Index,double AreaM2,int SideNum,bool Located,P? Representative);
    internal readonly record struct CircuitSummary(CircuitObservation Observation,bool AreaWithinTolerance,double? RepresentativeDistanceMm);
    internal static Request Parse(JsonElement value)
    {
        static Dictionary<string,JsonElement> Object(JsonElement o,params string[] fields)
        {
            if(o.ValueKind!=JsonValueKind.Object)throw new ArgumentException("Expected a strict object.");
            var d=new Dictionary<string,JsonElement>(StringComparer.Ordinal);
            foreach(var p in o.EnumerateObject())if(!fields.Contains(p.Name,StringComparer.Ordinal)||!d.TryAdd(p.Name,p.Value))throw new ArgumentException("Unexpected or duplicate request field.");
            if(fields.Any(f=>!d.ContainsKey(f)))throw new ArgumentException("Missing required request fields.");
            return d;
        }
        static long Integer(JsonElement e)
        {
            if(e.ValueKind!=JsonValueKind.Number||!e.TryGetInt64(out long v)||v>MaxSafeInteger||v< -MaxSafeInteger)throw new ArgumentException("Expected safe integer.");
            return v;
        }
        static double Number(JsonElement e)
        {
            if(e.ValueKind!=JsonValueKind.Number||!e.TryGetDouble(out double v)||!double.IsFinite(v))throw new ArgumentException("Expected finite number.");
            return v;
        }
        static long[] Ids(JsonElement e,int limit)
        {
            if(e.ValueKind!=JsonValueKind.Array||e.GetArrayLength()>limit)throw new ArgumentException("Expected bounded ID array.");
            return e.EnumerateArray().Select(Integer).ToArray();
        }
        var q=Object(value,"documentIdentity","expectedRevision","levelId","viewId","phaseId","expectedActiveOptionId","targetXMm","targetYMm","targetZAboveLevelMm","expectedAreaM2","areaToleranceM2","wallIds","wallPairs","roomIds");
        if(q["documentIdentity"].ValueKind!=JsonValueKind.String)throw new ArgumentException("Expected document identity.");
        var pairJson=q["wallPairs"];
        if(pairJson.ValueKind!=JsonValueKind.Array||pairJson.GetArrayLength()>MaxWallPairs)throw new ArgumentException("Expected bounded wall pairs.");
        var pairs=pairJson.EnumerateArray().Select(e=>{var p=Object(e,"firstId","secondId");return new Pair(Integer(p["firstId"]),Integer(p["secondId"]));}).ToArray();
        var r=new Request(new Pin(q["documentIdentity"].GetString()!,Integer(q["expectedRevision"])),Integer(q["levelId"]),Integer(q["viewId"]),Integer(q["phaseId"]),
            q["expectedActiveOptionId"].ValueKind==JsonValueKind.Null?null:Integer(q["expectedActiveOptionId"]),new(Number(q["targetXMm"]),Number(q["targetYMm"])),
            Number(q["targetZAboveLevelMm"]),Number(q["expectedAreaM2"]),Number(q["areaToleranceM2"]),Ids(q["wallIds"],MaxWalls),pairs,Ids(q["roomIds"],MaxRooms));
        Validate(r,r.Expected);return r;
    }
    internal static void Validate(Request r, Pin current)
    {
        // Revit ElementId 0 can be a valid Phase. Never reject it by assuming IDs are strictly positive.
        if (string.IsNullOrWhiteSpace(r.Expected.Identity) || r.Expected.Identity.Length>200 || r.Expected != current || current.Revision < 0 || current.Revision>MaxSafeInteger)
            throw new ArgumentException("Exact document identity and revision required.");
        if (r.LevelId <= 0 || r.ViewId <= 0 || r.PhaseId < 0 || r.LevelId>MaxSafeInteger || r.ViewId>MaxSafeInteger || r.PhaseId>MaxSafeInteger || r.ExpectedActiveOptionId is <= 0 or >MaxSafeInteger)
            throw new ArgumentException("The level/view/phase/option pin is invalid.");
        if (!Finite(r.Target) || !double.IsFinite(r.TargetZAboveLevelMm) || r.TargetZAboveLevelMm < 0 || r.TargetZAboveLevelMm > 10000 ||
            !double.IsFinite(r.ExpectedAreaM2) || r.ExpectedAreaM2 <= 0 ||
            !double.IsFinite(r.AreaToleranceM2) || r.AreaToleranceM2 < 0 || r.AreaToleranceM2 > r.ExpectedAreaM2)
            throw new ArgumentException("Invalid finite diagnostic geometry or tolerance.");
        if (r.WallIds is null || r.RoomIds is null || r.WallPairs is null ||
            r.WallIds.Length > MaxWalls || r.RoomIds.Length > MaxRooms || r.WallPairs.Length > MaxWallPairs ||
            r.WallIds.Any(i=>i<=0||i>MaxSafeInteger) || r.RoomIds.Any(i=>i<=0||i>MaxSafeInteger) ||
            r.WallIds.Distinct().Count()!=r.WallIds.Length || r.RoomIds.Distinct().Count()!=r.RoomIds.Length)
            throw new ArgumentException("Explicit, bounded, unique native IDs required.");
        var wallSet = r.WallIds.ToHashSet();
        if (r.WallPairs.Any(p=>p.FirstId==p.SecondId || !wallSet.Contains(p.FirstId) || !wallSet.Contains(p.SecondId)) ||
            r.WallPairs.Select(p=>(Math.Min(p.FirstId,p.SecondId),Math.Max(p.FirstId,p.SecondId))).Distinct().Count()!=r.WallPairs.Length)
            throw new ArgumentException("Each explicit wall pair must be distinct and contained in the reviewed ID set.");
    }
    internal static bool Finite(P p)=>double.IsFinite(p.X)&&double.IsFinite(p.Y);
    internal static void RequireContext(long levelId,long viewLevelId,long requestedPhaseId,long viewPhaseId,long? expectedOption,long? activeOption)
    {
        if(levelId!=viewLevelId || requestedPhaseId!=viewPhaseId || expectedOption!=activeOption)
            throw new ArgumentException("Exact floor plan level/phase/current option mismatch.");
    }
    internal static CircuitSummary[] Summarize(IEnumerable<CircuitObservation> input,P target,double expected,double tolerance)
        =>input.Select(c=>new CircuitSummary(c,Math.Abs(c.AreaM2-expected)<=tolerance,
           c.Representative is P p&&Finite(p)?Distance(target,p):null)).OrderBy(c=>c.RepresentativeDistanceMm??double.PositiveInfinity).ThenBy(c=>c.Observation.Index).ToArray();

    internal static string ClassifyCircuitEvidence(bool observationComplete,IReadOnlyList<CircuitSummary> circuits)
    {
        if(!observationComplete)return "INCOMPLETE_NOT_PROOF";
        var matching = circuits.Where(c=>c.AreaWithinTolerance).ToArray();
        if(matching.Length==0)return "NO_AREA_MATCH_IN_CURRENT_NATIVE_TOPOLOGY";
        if(matching.All(c=>c.Observation.Located))return "AREA_MATCH_OCCUPIED_ONLY";
        return "UNLOCATED_AREA_MATCH_REQUIRES_CONTAINMENT_PROOF";
    }
    private static double Distance(P a,P b)=>Math.Sqrt((a.X-b.X)*(a.X-b.X)+(a.Y-b.Y)*(a.Y-b.Y));
    private static double Cross(P a,P b,P c)=>(b.X-a.X)*(c.Y-a.Y)-(b.Y-a.Y)*(c.X-a.X);
    private static double PointSegment(P p,P a,P b)
    {
        double dx=b.X-a.X,dy=b.Y-a.Y,t=(dx*dx+dy*dy)>0?Math.Clamp(((p.X-a.X)*dx+(p.Y-a.Y)*dy)/(dx*dx+dy*dy),0,1):0;
        return Distance(p,new P(a.X+t*dx,a.Y+t*dy));
    }
    private static bool OnSegment(P a,P b,P p)=>PointSegment(p,a,b)<=1e-8;
    internal static double? SegmentDistance(P a,P b,P c,P d)
    {
        if(!Finite(a)||!Finite(b)||!Finite(c)||!Finite(d)||Distance(a,b)<1e-8||Distance(c,d)<1e-8)return null;
        var abC=Cross(a,b,c);var abD=Cross(a,b,d);var cdA=Cross(c,d,a);var cdB=Cross(c,d,b);
        if((abC>0&&abD<0||abC<0&&abD>0)&&(cdA>0&&cdB<0||cdA<0&&cdB>0)||
           OnSegment(a,b,c)||OnSegment(a,b,d)||OnSegment(c,d,a)||OnSegment(c,d,b))return 0;
        return Math.Min(Math.Min(PointSegment(a,c,d),PointSegment(b,c,d)),Math.Min(PointSegment(c,a,b),PointSegment(d,a,b)));
    }
}
