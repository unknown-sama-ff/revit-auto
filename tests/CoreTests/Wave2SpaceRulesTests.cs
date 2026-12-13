using System.Text.Json;
using RevitAutoV27;

internal static class Wave2SpaceRulesTests
{
    internal static void Run(Action<string,Action> test)
    {
        static Wave2SpaceRules.Input Parse(string extra,string check="panel",string ids="[7]")
        {
            using var j=JsonDocument.Parse("{\"documentIdentity\":\"demo\",\"expectedRevision\":3,\"elementIds\":"+ids+",\"check\":\""+check+"\""+extra+"}");
            return Wave2SpaceRules.Parse(j.RootElement);
        }
        static void Reject(Action f)
        {try{f();}catch(BridgeException){return;}throw new Exception("Invalid request passed.");}
        test("space audit is pinned, bounded and has no transaction or geometry-edit flags",()=>{
            if(Parse("").Ids.Single()!=7)throw new Exception();
            foreach(var bad in new[]{"[]","[7,7]","[0]","[-1]","[1.1]","[9007199254740992]","[null]","["+string.Join(",",Enumerable.Range(1,51))+"]"})Reject(()=>Parse("","panel",bad));
            if(Parse(",\"kind\":\"space\"").Check!="panel")throw new Exception();Reject(()=>Parse(",\"kind\":\"flow\""));
            Reject(()=>Parse(",\"save\":true"));Reject(()=>Parse(",\"check\":\"wall\""));
        });
        test("asymmetric 160-degree cabinet swing stays unverified without confirmed handedness",()=>{
            if(Wave2SpaceRules.DoorVerdict("pass","conflict")!="unverified"||Wave2SpaceRules.DoorVerdict("pass","pass")!="pass"||Wave2SpaceRules.DoorVerdict("conflict","conflict")!="conflict")throw new Exception();
            Reject(()=>Parse(",\"hinge\":\"left\"","hydrant"));
            if(Parse(",\"hinge\":\"right\",\"hingeEvidence\":\"approved elevation\"","hydrant").Hinge!="right")throw new Exception();
        });
        test("access reach and lamp target plane are evidence and rule specific",()=>{
            Reject(()=>Parse(",\"finishedFloorZMm\":0","wall"));
            if(Parse(",\"finishedFloorZMm\":-1025","light").Floor!=-1025)throw new Exception();
            const string valve=",\"valveSpace\":{\"localFace\":\"z+\",\"depthMm\":350,\"widthMm\":200,\"heightMm\":150,\"evidence\":\"manufacturer schedule\"}";
            if(Parse(valve,"valve").ValveSpace?.Depth!=350)throw new Exception();
            Reject(()=>Parse(valve.Replace("350","0"),"valve"));Reject(()=>Parse(valve.Replace("z+","auto"),"valve"));Reject(()=>Parse(valve,"flange"));
        });
        test("conservative lamp projection passes only with no candidate or unresolved obstructors",()=>{
            if(Wave2SpaceRules.LightVerdict(0)!="pass"||Wave2SpaceRules.LightVerdict(1)!="unverified"||Wave2SpaceRules.LightVerdict(2)!="unverified")throw new Exception();
        });
        test("flange triage separates ordinary fittings, possible joints and unknown styles",()=>{
            if(Wave2SpaceRules.FlangeApplicability("Elbow",false)!="not_applicable" ||
               Wave2SpaceRules.FlangeApplicability("PipeFlange",false)!="flange_candidate" ||
               Wave2SpaceRules.FlangeApplicability("Union",true)!="flange_candidate" ||
               Wave2SpaceRules.FlangeApplicability("Transition",false)!="unverified" ||
               Wave2SpaceRules.FlangeApplicability(null,false)!="unverified")throw new Exception();
        });
        test("sprinkler joint assumptions require explicit type scope and yield to flange evidence",()=>{
            if(Parse(",\"sprinklerAssumptionSystemTypeIds\":[2]","flange").SprinklerTypeIds.Single()!=2)throw new Exception();
            Reject(()=>Parse(",\"sprinklerAssumptionSystemTypeIds\":[2]"));
            Reject(()=>Parse(",\"sprinklerAssumptionSystemTypeIds\":[2,2]","flange"));
            Reject(()=>Parse(",\"sprinklerAssumptionSystemTypeIds\":[]","flange"));
            if(Wave2SpaceRules.SprinklerJointAssumption(false,false,[32,40])!=null ||
                Wave2SpaceRules.SprinklerJointAssumption(true,true,[65,80])!=null ||
                Wave2SpaceRules.SprinklerJointAssumption(true,false,[50,55])!=null ||
                Wave2SpaceRules.SprinklerJointAssumption(true,false,[double.NaN,65])!=null ||
                Wave2SpaceRules.SprinklerJointAssumption(true,false,[50,25])!="assumed_threaded" ||
                Wave2SpaceRules.SprinklerJointAssumption(true,false,[65,100])!="assumed_grooved" ||
                Wave2SpaceRules.SprinklerJointAssumption(true,false,[50,65])!="assumed_threaded_and_grooved")throw new Exception();
        });
        test("an assumed valve envelope is never a verified pass or clash",()=>{
            if(Wave2SpaceRules.OperatorEvidence("y+",null)||!Wave2SpaceRules.OperatorEvidence("z-","instance vendor drawing") ||
               Wave2SpaceRules.AssumedServiceVerdict(["pass","pass"])!="assumed_clear" ||
               Wave2SpaceRules.AssumedServiceVerdict(["conflict","unverified"])!="assumed_inconclusive" ||
               Wave2SpaceRules.AssumedServiceVerdict(["conflict","conflict"])!="assumed_conflict" ||
               Wave2SpaceRules.AssumedServiceVerdict([])!="assumed_inconclusive")throw new Exception();
        });
        test("known intrusions prevail and unsupported geometry cannot become a pass",()=>{
            if(Wave2SpaceRules.Verdict(1,1)!="conflict"||Wave2SpaceRules.Verdict(0,1)!="unverified"||Wave2SpaceRules.Verdict(0,0)!="pass")throw new Exception();
        });
    }
}
