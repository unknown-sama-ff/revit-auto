using R=RevitAutoV27.RoomTopologyReadOnlyRules;
using static RevitAutoV27.RoomTopologyReadOnlyRules;

using System.Text.Json;
internal static class RoomTopologyReadOnlyRulesTests
{
    private const string ValidJson="""{"documentIdentity": "synthetic-doc", "expectedRevision": 12, "levelId": 10, "viewId": 20, "phaseId": 0, "expectedActiveOptionId": null,"targetXMm": 1000,"targetYMm": 1000,"targetZAboveLevelMm": 100,"expectedAreaM2": 4.36,"areaToleranceM2":0.0551,"wallIds":[100,101],"wallPairs":[{"firstId":100,"secondId":101}],"roomIds": []}""";
    private static JsonElement Json(string s)=>JsonDocument.Parse(s).RootElement.Clone();
    public static void Run(Action<string,Action> test)
    {
var pin=new Pin("synthetic-doc",12);
var input=new Request(pin,10,20,0,null,new(1000,1000),100,4.36,.0551,new long[]{100,101,102},new Pair[]{new(100,101),new(101,102)},new long[]{300});
var cases=new (string,Action)[]
{
 ("phase element id zero accepted",()=>Validate(input,pin)),
 ("stale revision rejected",()=>Reject(()=>Validate(input,pin with{Revision=13}))),
 ("wrong identity rejected",()=>Reject(()=>Validate(input,pin with{Identity="other"}))),
 ("negative phase rejected",()=>Reject(()=>Validate(input with{PhaseId=-1},pin))),
 ("nonfinite target rejected",()=>Reject(()=>Validate(input with{Target=new(double.NaN,0)},pin))),
 ("negative sample elevation rejected",()=>Reject(()=>Validate(input with{TargetZAboveLevelMm=-1},pin))),
 ("invalid area tolerance rejected",()=>Reject(()=>Validate(input with{AreaToleranceM2=4.5},pin))),
 ("duplicate wall ids rejected",()=>Reject(()=>Validate(input with{WallIds=new long[]{100,100}},pin))),
 ("unlisted pair endpoint rejected",()=>Reject(()=>Validate(input with{WallPairs=new Pair[]{new(100,999)}},pin))),
 ("reverse duplicate pair rejected",()=>Reject(()=>Validate(input with{WallPairs=new Pair[]{new(100,101),new(101,100)}},pin))),
 ("oversize request rejected",()=>Reject(()=>Validate(input with{WallIds=Enumerable.Range(1,65).Select(x=>(long)x).ToArray()},pin))),
 ("level/phase/current design option matching",()=>RequireContext(10,10,0,0,null,null)),
 ("wrong level rejected",()=>Reject(()=>RequireContext(10,11,0,0,null,null))),
 ("wrong phase rejected",()=>Reject(()=>RequireContext(10,10,0,1,null,null))),
 ("wrong option rejected",()=>Reject(()=>RequireContext(10,10,0,0,null,9))),
 ("offset end-butt distance 50mm",()=>Near(50,SegmentDistance(new(0,0),new(0,100),new(50,50),new(100,50)))),
 ("orthogonal centerline separation 100mm",()=>Near(100,SegmentDistance(new(0,0),new(200,0),new(100,100),new(100,300)))),
 ("crossing centerlines intersect",()=>Near(0,SegmentDistance(new(0,0),new(200,0),new(100,-100),new(100,100)))),
 ("collinear endpoints touching",()=>Near(0,SegmentDistance(new(0,0),new(100,0),new(100,0),new(200,0)))),
 ("disjoint collinear segment",()=>Near(20,SegmentDistance(new(0,0),new(100,0),new(120,0),new(200,0)))),
 ("nonfinite/degenerate axis unknown",()=>{if(SegmentDistance(new(0,0),new(0,0),new(0,0),new(1,1))!=null)throw new Exception("Degenerate axis must be unknown.");}),
 ("circuit representative never substitutes target containment",()=>{
  var rows=Summarize([new(0,4.36,8,false,new P(5000,5000))],input.Target,4.36,.0551);
  Equal("UNLOCATED_AREA_MATCH_REQUIRES_CONTAINMENT_PROOF",ClassifyCircuitEvidence(true,rows));}),
 ("representative unavailable preserves area match",()=>{
  var rows=Summarize([new(0,4.36,4,false,null)],input.Target,4.36,.0551);
  if(rows[0].RepresentativeDistanceMm!=null)throw new Exception("Unavailable representative cannot acquire false distance.");
  Equal("UNLOCATED_AREA_MATCH_REQUIRES_CONTAINMENT_PROOF",ClassifyCircuitEvidence(true,rows));}),
 ("occupied area match not unoccupied proof",()=>Equal("AREA_MATCH_OCCUPIED_ONLY",ClassifyCircuitEvidence(true,Summarize([new(0,4.36,4,true,new P(1000,1000))],input.Target,4.36,.0551)))),
 ("no match for positive area difference",()=>Equal("NO_AREA_MATCH_IN_CURRENT_NATIVE_TOPOLOGY",ClassifyCircuitEvidence(true,Summarize([new(0,7,4,false,new P(1000,1000))],input.Target,4.36,.0551)))),
 ("truncated count never produces negative conclusion",()=>Equal("INCOMPLETE_NOT_PROOF",ClassifyCircuitEvidence(false,[]))),
 ("ambiguous area matches never produce positive conclusion",()=>Equal("UNLOCATED_AREA_MATCH_REQUIRES_CONTAINMENT_PROOF",ClassifyCircuitEvidence(true,Summarize([new(0,4.32,8,false,new P(900,900)),new(1,4.36,6,false,new P(1000,1500))],input.Target,4.36,.0551)))),
 ("zero circuits is explicitly current topology only",()=>Equal("NO_AREA_MATCH_IN_CURRENT_NATIVE_TOPOLOGY",ClassifyCircuitEvidence(true,[]))),
 ("strict JSON request",()=>{var r=Parse(Json(ValidJson));if(r.Expected!=pin||r.PhaseId!=0||r.ExpectedActiveOptionId is not null||r.WallPairs.Length!=1)throw new Exception("Parse mismatch");}),
 ("native JSON unknown field rejected",()=>Reject(()=>Parse(Json(ValidJson.Replace("\"roomIds\": []","\"roomIds\": [],\"path\":\"x\""))))),
 ("native JSON duplicate field rejected",()=>Reject(()=>Parse(Json(ValidJson.Replace("\"phaseId\": 0","\"phaseId\": 0,\"phaseId\": 1"))))),
 ("native JSON missing option pin rejected",()=>Reject(()=>Parse(Json(ValidJson.Replace("\"expectedActiveOptionId\": null,",""))))),
 ("native JSON unsafe integer rejected",()=>Reject(()=>Parse(Json(ValidJson.Replace("\"levelId\": 10","\"levelId\": 9007199254740992"))))),
};
foreach(var c in cases)test(c.Item1,c.Item2);
    }
static void Near(double expected,double? actual){if(actual is null||Math.Abs(expected-actual.Value)>1e-7)throw new Exception($"Expected {expected}; got {actual}");}
static void Equal(string expected,string actual){if(expected!=actual)throw new Exception($"Expected {expected}; got {actual}");}
static void Reject(Action a){try{a();}catch(ArgumentException){return;}throw new Exception("Request was accepted unexpectedly.");}

}
