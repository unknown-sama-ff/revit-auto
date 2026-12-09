using System.Text.Json;
using RevitAutoV27;
internal static class MepSlopeResizeTests
{
    internal static void Run(Action<string,Action> test)
    {
        static JsonElement J(string json){using var doc=JsonDocument.Parse(json);return doc.RootElement.Clone();}
        static void Assert(bool value){if(!value)throw new Exception("Contract mismatch.");}
        static void Reject(Action work){try{work();}catch(BridgeException){return;}throw new Exception("Expected validation failure.");}
        test("sloped pipe preserves legacy geometry unless explicitly requested",()=>{
            Assert(MepSlopedPipeRules.Parse(J("{}"),0,1234)==null);
            Assert(MepSlopedPipeRules.Parse(J("""{"verifySlope":false}"""),1000,20)==null);
        });
        test("sloped pipe signed grade, invert and tolerances",()=>{
            Assert(MepSlopedPipeRules.Parse(J("""{"verifySlope":true}"""),2000,-30)?.Percent==-1.5);
            var plan=MepSlopedPipeRules.Parse(J("""{"slopePercent":-1.54,"invertElevationMm":-25}"""),1000,-15);
            Assert(plan?.StartInvert==-25);Assert(MepSlopedPipeRules.EndInvert(30,50,0.8)==10);
            Reject(()=>MepSlopedPipeRules.Parse(J("""{"slopePercent":1}"""),1000,-10));
            Reject(()=>MepSlopedPipeRules.Parse(J("""{"verifySlope":true}"""),0,150));
            Reject(()=>MepSlopedPipeRules.Parse(J("""{"invertElevationMm":null}"""),100,10));
            Reject(()=>MepSlopedPipeRules.RequireSlope(1.051,1));
            Reject(()=>MepSlopedPipeRules.EndInvert(0,0,1));
        });
        test("resize requires bounded explicit straight-curve targets and appropriate sections",()=>{
            Assert(MepCurveResizeRules.Parse(J("""{"elementId":1,"diameterMm":25}""")).Anchor=="center");
            var r=MepCurveResizeRules.Parse(J("""{"elementIds":[4,5],"widthMm":500,"heightMm":250,"anchor":"top"}"""));
            Assert(r.Ids.SequenceEqual(new long[]{4,5})&&r.Height==250);
            foreach(var text in new[]{"""{"elementIds":[],"diameterMm":25}""","""{"elementIds":[4,4],"diameterMm":25}""","""{"elementId":1,"diameterMm":0}""","""{"elementId":1,"diameterMm":5,"widthMm":4}""","""{"elementId":1,"heightMm":4}""","""{"elementId":1,"diameterMm":4,"anchor":"side"}"""})
                Reject(()=>MepCurveResizeRules.Parse(J(text)));
        });
        test("MEP section anchor defines independent top center and bottom elevations",()=>{
            Assert(MepCurveResizeRules.Anchor("top",50,20)==70);
            Assert(MepCurveResizeRules.Anchor("center",50,20)==50);
            Assert(MepCurveResizeRules.Anchor("bottom",50,20)==30);
        });
    }
}
