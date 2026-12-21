namespace RevitAutoV27;

internal static class StageCheckpointSaveRulesTests
{
    private sealed class VerifiedCopy(List<string> log) : IDisposable { public void Dispose()=>log.Add("dispose"); }
    public static void Run(Action<string,Action> test)
    {
        var clear = new StageCheckpointHealth(0,0,0,true,true,12,20,0);
        test("checkpoint is default-denied and explicit authorization is exact", ()=>{
            if(StageCheckpointSaveRules.Authorized(false,null) ||
               StageCheckpointSaveRules.Authorized(false,"true") ||
               !StageCheckpointSaveRules.Authorized(true,null) ||
               !StageCheckpointSaveRules.Authorized(false,StageCheckpointSaveRules.ExplicitAuthorization)) throw new Exception("Unexpected save authorization");
        });
        foreach(var (e,reason) in new (StageCheckpointHealth,string)[]{
            (clear with { Warnings=1 },"native_warnings"),
            (clear with { UnregisteredHardCollisions=1 },"unregistered_hard_collision"),
            (clear with { UnexplainedDeletions=1 },"unexplained_deletion"),
            (clear with { CollisionCoverageComplete=false },"collision_coverage_incomplete"),
            (clear with { DeletionHistoryComplete=false },"deletion_history_unverified")})
            test("checkpoint refuses "+reason, ()=>{
                if(StageCheckpointSaveRules.Blocker(e)!=reason || StageCheckpointSaveRules.Blocker(clear) is not null) throw new Exception("Health gate weakened");
            });
        foreach(var stop in new[]{"backup","recheck","attempt","save","native_readback",""})
            test("verified checkpoint order, stop at "+(stop==""?"none":stop), ()=>{
                var events=new List<string>();
                void Step(string s) { events.Add(s); if(stop==s) throw new IOException(s); }
                try {
                    using var b=StageCheckpointSaveRules.Run(
                        ()=>{Step("backup");return new VerifiedCopy(events);}, _=>Step("recheck"), _=>Step("attempt"),
                        ()=>Step("save"), ()=>Step("native_readback"));
                    if(stop!="")throw new Exception("Expected deliberate failure");
                } catch(IOException e) when(e.Message==stop) { }
                string[] expected=["backup","recheck","attempt","save","native_readback"];
                var count=stop==""?expected.Length:Array.IndexOf(expected,stop)+1;
                if(!events.SequenceEqual(expected.Take(count).Concat(count==1?[]:new[]{"dispose"}))) throw new Exception(string.Join(",",events));
            });
    }
}
