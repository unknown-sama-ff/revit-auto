using System.Text.Json;
using RevitAutoV27;
internal static class QaCoordinationRulesTests {
    internal static void Run(Action<string,Action> test){
        const string valid="""{"operationType":"place_qa_issue_markers","viewId":4,"batchId":"QA_test","markers":[{"number":1,"reason":"clearance hold","xMm":-2,"yMm":0,"zMm":100}]}""";
        void Check(string s)=>QaCoordinationRules.Validate(JsonDocument.Parse(s).RootElement);
        test("QA marker preserves exact millimetre input",()=>Check(valid));
        foreach(var tuple in new[]{("unsafe batch",valid.Replace("QA_test","../a")),("invalid XYZ",valid.Replace("100","10000001")),("nonpositive issue",valid.Replace("number\":1","number\":0")),("unknown field",valid.Replace("reason","note")),("overlap","""{"operationType":"refresh_qa_coordination_view","mainElementIds":[1],"openElementIds":[1]}""")})
            test("QA rejects "+tuple.Item1,()=>{try{Check(tuple.Item2);}catch(BridgeException){return;}throw new Exception("Expected reject");});
        test("QA exact batch clear",()=>Check("""{"operationType":"clear_qa_issue_markers","viewId":7,"batchId":"s1"}"""));
    }
}
