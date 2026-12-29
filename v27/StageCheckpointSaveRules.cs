namespace RevitAutoV27;

internal sealed record StageCheckpointHealth(int Warnings, int UnregisteredHardCollisions, int UnexplainedDeletions,
    bool CollisionCoverageComplete, bool DeletionHistoryComplete, int CheckedTargets, int ScannedPairs, int CheckedLinks, string? CoverageReason = null,
    int InventoryTargets = 0, int InventoryLinkedElements = 0, int CheckedLinkedElements = 0,
    int ExpectedBroadPairs = 0, int ExemptHostShellPairs = 0, int CompletedPages = 0,
    string? CollisionScope = null);

internal sealed record CheckpointCollisionItem(long LinkId,long ElementId,CollisionBounds Bounds,long HostInsulationOwnerId=0)
{
    internal (long Link,long Element) Key => (LinkId,ElementId);
}
internal sealed record CheckpointCollisionPair(CheckpointCollisionItem Target,CheckpointCollisionItem Candidate);
internal sealed record CheckpointCollisionStep(CheckpointCollisionItem Item,CheckpointCollisionPair[] Pairs);

// One immutable, globally ordered inventory. Pages are processing units only: the
// active sweep remains global, therefore overlaps spanning page boundaries cannot disappear.
internal static class CheckpointCollisionSweep
{
    internal const double ToleranceMm=.1;
    internal const int PageSize=64;
    internal const string Scope="host_host_and_host_loaded_link";
    internal static IEnumerable<CheckpointCollisionStep> Steps(IReadOnlyList<CheckpointCollisionItem> inventory,Action budget)
    {
        var seen=new HashSet<(long,long)>();
        foreach(var item in inventory)
        {
            budget();
            if(item.LinkId<0||item.ElementId<=0||!item.Bounds.Valid||!seen.Add(item.Key))
                throw new BridgeException("checkpoint_inventory_invalid","Duplicate, invalid or unbounded collision inventory item.");
        }
        // Choose the least crowded sweep dimension by exact 1D interval overlap counts.
        // Dense tall models often have far fewer active Z intervals than X intervals.
        double Min(CheckpointCollisionItem item,int axis)=>axis==0?item.Bounds.MinX:axis==1?item.Bounds.MinY:item.Bounds.MinZ;
        double Max(CheckpointCollisionItem item,int axis)=>axis==0?item.Bounds.MaxX:axis==1?item.Bounds.MaxY:item.Bounds.MaxZ;
        CheckpointCollisionItem[] sorted=[];int bestAxis=0;long bestCost=long.MaxValue;
        for(int axis=0;axis<3;axis++)
        {
            var dimension=axis;
            var ordered=inventory.OrderBy(x=>Min(x,dimension)).ThenBy(x=>x.LinkId).ThenBy(x=>x.ElementId).ToArray();
            var endings=new PriorityQueue<double,double>();long cost=0;
            foreach(var item in ordered)
            {
                budget();
                var low=Min(item,axis);
                while(endings.TryPeek(out _,out var ending)&&ending+ToleranceMm<low)endings.Dequeue();
                checked{cost+=endings.Count;}
                double high=Max(item,axis);endings.Enqueue(high,high);
            }
            if(cost<bestCost){bestCost=cost;bestAxis=axis;sorted=ordered;}
        }
        static bool Overlaps(CollisionBounds a,CollisionBounds b)=>
            a.MaxX+ToleranceMm>=b.MinX&&a.MinX-ToleranceMm<=b.MaxX&&
            a.MaxY+ToleranceMm>=b.MinY&&a.MinY-ToleranceMm<=b.MaxY&&
            a.MaxZ+ToleranceMm>=b.MinZ&&a.MinZ-ToleranceMm<=b.MaxZ;
        var active=new List<CheckpointCollisionItem>();
        foreach(var current in sorted)
        {
            budget();
            var pairs=new List<CheckpointCollisionPair>();
            // Remove only prior boxes disjoint on the selected sweep axis. All remaining candidates are tested in
            // all three axes at the unchanged tolerance, regardless of page assignment.
            for(int i=active.Count-1;i>=0;i--)
            {
                budget();
                var earlier=active[i];
                if(Max(earlier,bestAxis)+ToleranceMm<Min(current,bestAxis))
                {
                    // swap removal avoids O(n) shifts; native result ordering is deterministic.
                    active[i]=active[^1];active.RemoveAt(active.Count-1);continue;
                }
                if(earlier.LinkId!=0&&current.LinkId!=0)continue; // unchanged host-linked audit scope
                if(!Overlaps(earlier.Bounds,current.Bounds))continue;
                pairs.Add(current.LinkId==0?new(current,earlier):new(earlier,current));
            }
            // The reverse walk above only swaps a previously visited surviving element.
            // Therefore it cannot lose an unvisited item or compare a surviving item twice.
            active.Add(current);
            yield return new(current,pairs.ToArray());
        }
    }
}

internal sealed class CheckpointCoverageTracker(IReadOnlyList<CheckpointCollisionItem> inventory,string identity,long revision)
{
    private readonly HashSet<(long,long)> expected=inventory.Select(x=>x.Key).ToHashSet();
    private readonly HashSet<(long,long)> covered=[];
    private CheckpointCollisionStep? current;
    private int completed,expectedPairs,scanned,exempt;
    internal int CheckedTargets=>covered.Count(k=>k.Item1==0);
    internal int CheckedLinkedElements=>covered.Count(k=>k.Item1!=0);
    internal int ExpectedPairs=>expectedPairs;
    internal int ScannedPairs=>scanned;
    internal int ExemptPairs=>exempt;
    internal int CompletedPages=>covered.Count/CheckpointCollisionSweep.PageSize+
        (covered.Count==expected.Count&&current is null&&covered.Count%CheckpointCollisionSweep.PageSize!=0?1:0);
    internal void Begin(CheckpointCollisionStep step)
    {
        if(current is not null||!expected.Contains(step.Item.Key)||covered.Contains(step.Item.Key))
            throw new BridgeException("checkpoint_coverage_mismatch","Unexpected/duplicate target page or incomplete previous page.");
        current=step;completed=0;checked{expectedPairs+=step.Pairs.Length;}
    }
    internal void PairCompleted(CheckpointCollisionPair pair,bool shellExempt)
    {
        if(current is null||completed>=current.Pairs.Length||current.Pairs[completed]!=pair)
            throw new BridgeException("checkpoint_coverage_mismatch","Collision pair order or identity changed; incomplete coverage.");
        completed++;
        checked{if(shellExempt)exempt++;else scanned++;}
    }
    internal void End()
    {
        if(current is null||completed!=current.Pairs.Length||!covered.Add(current.Item.Key))
            throw new BridgeException("checkpoint_coverage_mismatch","Missing pairs or duplicate target completion.");
        current=null;
    }
    internal bool Complete(string activeIdentity,long activeRevision,bool inventoryRevalidated)
        => inventoryRevalidated&&identity==activeIdentity&&revision==activeRevision&&current is null&&
           expected.Count==inventory.Count&&covered.SetEquals(expected)&&expectedPairs==scanned+exempt;
}

internal static class StageCheckpointSaveRules
{
    public const string Feature = "stage-checkpoint-save-v1";
    public const string ExplicitAuthorization = "CONFIRM_STAGE_CHECKPOINT_SAVE";
    internal static bool Authorized(StageCheckpointSaveSettings settings, string mode, string? authorization) =>
        (mode is "fast" or "precision") && (authorization == ExplicitAuthorization ||
        (authorization is null && settings.Enabled && StageCheckpointSavePreference.ValidScope(settings.ModeScope) &&
         (mode == "fast" || settings.ModeScope == StageCheckpointSavePreference.FastAndPrecision)));
    // Only private, native journal records are supplied by the save service; no caller
    // can assert list completeness. Keep the legacy aggregate field for all other audits.
    internal static (bool Complete,int Deleted) EvaluateDeletionHistory(DocumentChangeHistory history,long savedRevision,long currentRevision)
    {
        var observedDeleteCount=history.Changes.Aggregate(0L,(sum,c)=>Math.Min(int.MaxValue,sum+Math.Max(0,c.DeletedCount)));
        (bool,int) Incomplete()=>(false,(int)observedDeleteCount);
        if(savedRevision<0||savedRevision>currentRevision||history.SinceRevision!=savedRevision||history.CurrentRevision!=currentRevision||
           !history.HistoryComplete||history.HasMore||history.Changes.LongLength!=currentRevision-savedRevision||
           (savedRevision<currentRevision&&history.RetainedFromRevision>savedRevision+1))
            return Incomplete();
        static bool ListValid(long[] ids,int count,bool? truncated)
        {
            if(truncated is null||ids is null||count<0||ids.Distinct().Count()!=ids.Length||
               ids.Any(id=>id<=0||id>9007199254740991L))return false;
            return truncated.Value?count>ids.Length:count==ids.Length;
        }
        var addedSinceBaseline=new HashSet<long>();var unexplained=0;
        for(int i=0;i<history.Changes.Length;i++)
        {
            var c=history.Changes[i];
            if(c.Revision!=savedRevision+i+1||
               !ListValid(c.AddedElementIds,c.AddedCount,c.AddedElementIdsTruncated)||
               !ListValid(c.ModifiedElementIds,c.ModifiedCount,c.ModifiedElementIdsTruncated)||
               !ListValid(c.DeletedElementIds,c.DeletedCount,c.DeletedElementIdsTruncated)||
               c.ElementIdsTruncated!=(c.AddedElementIdsTruncated==true||c.ModifiedElementIdsTruncated==true||c.DeletedElementIdsTruncated==true)||
               c.AddedElementIdsTruncated!=false||c.DeletedElementIdsTruncated!=false||
               c.AddedElementIds.Intersect(c.DeletedElementIds).Any())
                return Incomplete();
            // The previous rule never treated rollback as evidence that a preceding deletion
            // was undone. Keep that conservative behavior. Only an empty rollback event is
            // safe to include; unknown native operations and nonempty rollback remain blocked.
            if(c.Operation is "TransactionRolledBack" or "TransactionGroupRolledBack")
            {
                if(c.AddedCount!=0||c.ModifiedCount!=0||c.DeletedCount!=0)return Incomplete();
                continue;
            }
            if(c.Operation is not ("TransactionCommitted" or "TransactionUndone" or "TransactionRedone"))
                return Incomplete();
            foreach(var id in c.AddedElementIds)addedSinceBaseline.Add(id);
            foreach(var id in c.DeletedElementIds)if(!addedSinceBaseline.Remove(id))unexplained++;
        }
        return (true,unexplained);
    }

    internal static string? Blocker(StageCheckpointHealth health) =>
        health.Warnings != 0 ? "native_warnings" :
        health.UnexplainedDeletions != 0 ? "unexplained_deletion" :
        !health.DeletionHistoryComplete ? "deletion_history_unverified" :
        health.UnregisteredHardCollisions != 0 ? "unregistered_hard_collision" :
        !health.CollisionCoverageComplete ? "collision_coverage_incomplete" : null;

    // Once the backup is verified, recheck the bound input and persist the
    // attempt before calling the irreversible native operation. There is no retry.
    internal static T Run<T>(Func<T> backup, Action<T> recheck, Action<T> recordAttempt,
        Action save, Action readBack) where T : IDisposable
    {
        var verified = backup();
        try
        {
            recheck(verified);
            recordAttempt(verified);
            save();
            readBack();
            return verified;
        }
        catch
        {
            verified.Dispose();
            throw;
        }
    }
}
