namespace RevitAutoV27;

internal static class StageCheckpointSaveRulesTests
{
    private sealed class VerifiedCopy(List<string> log) : IDisposable { public void Dispose()=>log.Add("dispose"); }
    public static void Run(Action<string,Action> test)
    {
        var clear = new StageCheckpointHealth(0,0,0,true,true,12,20,0);
        test("checkpoint is default-denied and explicit authorization is exact", ()=>{
            foreach (var mode in new[] { "fast", "precision" })
            foreach (var enabled in new[] { false, true })
            foreach (var scope in new[] { "fast_only", "fast_and_precision" }) {
                var settings = new StageCheckpointSaveSettings(enabled, ModeScope: scope);
                if (StageCheckpointSaveRules.Authorized(settings,mode,null) != (enabled && (mode == "fast" || scope == "fast_and_precision")) ||
                    StageCheckpointSaveRules.Authorized(settings,mode,"true") ||
                    !StageCheckpointSaveRules.Authorized(settings,mode,StageCheckpointSaveRules.ExplicitAuthorization))
                    throw new Exception("Unexpected save authorization");
            }
        });
        test("checkpoint broad phase matches independent brute force across pages and linked scope",()=>{
            // Several pages of mixed host/link items, with Y/Z intersections and touching tolerance.
            var random=new Random(101);var inventory=new List<CheckpointCollisionItem>();
            for(int i=0;i<200;i++)
            {
                double a=random.Next(0,30), b=random.Next(0,30), c=random.Next(0,30);
                inventory.Add(new(i%11==0?1:i%17==0?2:0,i+1,new(a,b,c,a+3,b+4,c+5)));
            }
            static ((long,long),(long,long)) Key(CheckpointCollisionItem a,CheckpointCollisionItem b) =>
                a.Key.CompareTo(b.Key)<0?(a.Key,b.Key):(b.Key,a.Key);
            var expected=new HashSet<((long,long),(long,long))>();
            for(int i=0;i<inventory.Count;i++)
            for(int j=i+1;j<inventory.Count;j++)
                if((inventory[i].LinkId==0||inventory[j].LinkId==0)&& inventory[i].Bounds.Intersects(inventory[j].Bounds,.1))
                    expected.Add(Key(inventory[i],inventory[j]));
            var observed=new HashSet<((long,long),(long,long))>();
            var tracker=new CheckpointCoverageTracker(inventory,"doc",10);
            foreach(var step in CheckpointCollisionSweep.Steps(inventory,()=>{}))
            {
                tracker.Begin(step);
                foreach(var pair in step.Pairs){
                    if(pair.Target.LinkId!=0||!observed.Add(Key(pair.Target,pair.Candidate)))throw new Exception("Wrong or duplicate cross-page candidate.");
                    tracker.PairCompleted(pair,false);
                }
                tracker.End();
            }
            if(!observed.SetEquals(expected)||!tracker.Complete("doc",10,true)||tracker.CheckedTargets!=inventory.Count(x=>x.LinkId==0)||
               tracker.ExpectedPairs!=expected.Count||tracker.ScannedPairs!=expected.Count||tracker.CompletedPages<2)
                throw new Exception("Global candidate or target conservation failed.");
        });
        test("checkpoint full inventory exceeds original 5000 target cap and detects a distant-index overlapping pair",()=>{
            const int n=6200;var items=Enumerable.Range(0,n).Select(i=>new CheckpointCollisionItem(0,i+1,new(i*10,0,0,i*10+2,1,1))).ToList();
            // One late ID overlaps the first; sorting/pagination cannot lose it.
            items.Add(new(0,n+1,new(1,0,0,3,1,1)));
            var tracker=new CheckpointCoverageTracker(items,"doc",3);int overlaps=0;
            foreach(var step in CheckpointCollisionSweep.Steps(items,()=>{}))
            {
                tracker.Begin(step);foreach(var pair in step.Pairs){overlaps++;tracker.PairCompleted(pair,false);}
                tracker.End();
            }
            if(overlaps!=1||tracker.CheckedTargets!=6201||!tracker.Complete("doc",3,true))
                throw new Exception("Large inventory was truncated or missed its cross-index pair.");
            // Genuine cross-PAGE overlap in a deterministic ordered sweep regardless of chosen dimension.
            var dense=Enumerable.Range(0,80).Select(i=>new CheckpointCollisionItem(0,i+1,new(i,i,i,i+.1,i+.1,i+.1))).ToList();
            dense.Add(new(0,81,new(0,0,0,80,80,80)));
            var pairs=CheckpointCollisionSweep.Steps(dense,()=>{}).SelectMany(s=>s.Pairs).ToArray();
            if(pairs.Count(p=>p.Target.ElementId==81||p.Candidate.ElementId==81)!=80)
                throw new Exception("Long envelope could not survive page boundary.");
        });
        test("checkpoint collision proof refuses missing pages, omitted pairs, stale pin and unverified inventory",()=>{
            CheckpointCollisionItem[] items=[new(0,1,new(0,0,0,10,10,10)),new(0,2,new(5,5,5,12,12,12))];
            var steps=CheckpointCollisionSweep.Steps(items,()=>{}).ToArray();var tracker=new CheckpointCoverageTracker(items,"doc",2);
            tracker.Begin(steps[0]);tracker.End();
            if(tracker.Complete("doc",2,true))throw new Exception("Missing inventory page accepted.");
            tracker.Begin(steps[1]);
            try{tracker.End();throw new Exception("Missing pair accepted.");}catch(BridgeException e) when(e.Code=="checkpoint_coverage_mismatch"){}
            tracker.PairCompleted(steps[1].Pairs.Single(),false);tracker.End();
            if(!tracker.Complete("doc",2,true)||tracker.Complete("other",2,true)||tracker.Complete("doc",3,true)||tracker.Complete("doc",2,false))
                throw new Exception("Stale pin or unknown inventory accepted.");
            try{tracker.Begin(steps[0]);throw new Exception("Duplicate page accepted.");}catch(BridgeException e) when(e.Code=="checkpoint_coverage_mismatch"){}
            try{_ =CheckpointCollisionSweep.Steps([items[0],items[0]],()=>{}).ToArray();throw new Exception("Duplicate inventory accepted.");}catch(BridgeException e) when(e.Code=="checkpoint_inventory_invalid"){}
            try{_ =CheckpointCollisionSweep.Steps(items,()=>throw new OperationCanceledException()).ToArray();throw new Exception("Cancellation ignored.");}catch(OperationCanceledException){}
        });
        test("checkpoint deletion gate allows large modified-only events with independently complete added/deleted lists",()=>{
            var journal=new DocumentChangeJournal();
            journal.Record(1,"TransactionCommitted",["material update"],[],Enumerable.Range(1,911).Select(i=>(long)i),[]);
            var h=journal.Since(0,1,128);var c=h.Changes.Single();
            if(!c.ElementIdsTruncated || c.ModifiedElementIdsTruncated!=true || c.AddedElementIdsTruncated!=false ||
                c.DeletedElementIdsTruncated!=false || c.ModifiedCount!=911 || c.ModifiedElementIds.Length!=500 ||
                StageCheckpointSaveRules.EvaluateDeletionHistory(h,0,1)!=(true,0))throw new Exception("Modified-only truncation incorrectly blocked deletion health.");
            var json=System.Text.Json.JsonSerializer.SerializeToElement(c,JsonDefaults.Options);
            if(!json.GetProperty("elementIdsTruncated").GetBoolean()||!json.GetProperty("modifiedElementIdsTruncated").GetBoolean()||
               json.GetProperty("addedElementIdsTruncated").GetBoolean()||json.GetProperty("deletedElementIdsTruncated").GetBoolean())
                throw new Exception("Additive per-list flags failed native serialization.");
            journal.Record(2,"TransactionCommitted",["add temporary"],[2001],[],[]);
            journal.Record(3,"TransactionUndone",["remove same temporary"],[],Enumerable.Range(1,600).Select(i=>(long)i),[2001]);
            if(StageCheckpointSaveRules.EvaluateDeletionHistory(journal.Since(0,3,128),0,3)!=(true,0))
                throw new Exception("A verified within-stage creation and deletion was not recognized.");
            journal.Record(4,"TransactionCommitted",["delete baseline"],[],[],[100]);
            if(StageCheckpointSaveRules.EvaluateDeletionHistory(journal.Since(0,4,128),0,4)!=(true,1))
                throw new Exception("Real baseline deletion was hidden.");
            journal.Record(5,"TransactionGroupRolledBack",["rollback"],[],[],[]);
            if(StageCheckpointSaveRules.EvaluateDeletionHistory(journal.Since(0,5,128),0,5)!=(true,1))
                throw new Exception("An empty rollback falsely erased a previous deletion.");
        });
        test("checkpoint deletion gate rejects truncated delete/add lists, legacy unknown flags, stale/missing/duplicate events",()=>{
            var journal=new DocumentChangeJournal(128,2);
            journal.Record(1,"TransactionCommitted",["delete"],[],[],[1,2,3]);
            var history=journal.Since(0,1,128);
            if(StageCheckpointSaveRules.EvaluateDeletionHistory(history,0,1).Complete)throw new Exception("Truncated deletion list accepted.");
            journal.Record(2,"TransactionCommitted",["add"],[4,5,6],[],[]);
            if(StageCheckpointSaveRules.EvaluateDeletionHistory(journal.Since(1,2,128),1,2).Complete)throw new Exception("Truncated creation list accepted.");
            var fresh=new DocumentChangeJournal();
            fresh.Record(3,"TransactionCommitted",["simple"],[],[10],[]);
            var full=fresh.Since(2,3,128);var row=full.Changes.Single();
            foreach(var corrupt in new[]{
                row with {DeletedElementIdsTruncated=null},row with {AddedElementIdsTruncated=null},row with {ModifiedElementIdsTruncated=null},
                row with {DeletedCount=1},row with {ElementIdsTruncated=true},row with {ModifiedCount=2},
                row with {Operation="UnknownOperation"},row with {Operation="TransactionRolledBack"},
                row with {AddedElementIds=[10],AddedCount=1,DeletedElementIds=[10],DeletedCount=1},
                row with {DeletedElementIds=[0],DeletedCount=1}})
                if(StageCheckpointSaveRules.EvaluateDeletionHistory(full with {Changes=[corrupt]},2,3).Complete)
                    throw new Exception("Unverified native history was accepted: "+corrupt.Operation);
            if(StageCheckpointSaveRules.EvaluateDeletionHistory(full,1,3).Complete||
               StageCheckpointSaveRules.EvaluateDeletionHistory(full,2,4).Complete||
               StageCheckpointSaveRules.EvaluateDeletionHistory(full with {HasMore=true},2,3).Complete||
               StageCheckpointSaveRules.EvaluateDeletionHistory(full with {Changes=[]},2,3).Complete)
                throw new Exception("Stale or incomplete history accepted.");
            var duplicate=new DocumentChangeJournal();duplicate.Record(1,"TransactionCommitted",["a"],[],[],[]);
            duplicate.Record(1,"TransactionCommitted",["b"],[],[],[]);
            if(duplicate.Since(0,2).HistoryComplete)throw new Exception("Duplicate revision hid a history gap.");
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
