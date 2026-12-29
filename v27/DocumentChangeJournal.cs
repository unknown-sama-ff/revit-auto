namespace RevitAutoV27;

internal sealed record DocumentChangeRecord(long Revision, DateTimeOffset TimestampUtc, string Operation, string[] TransactionNames, long[] AddedElementIds, long[] ModifiedElementIds, long[] DeletedElementIds, int AddedCount, int ModifiedCount, int DeletedCount, bool ElementIdsTruncated,
    bool? AddedElementIdsTruncated = null, bool? ModifiedElementIdsTruncated = null, bool? DeletedElementIdsTruncated = null);
// Keep the history response as a named DTO instead of an anonymous object.  The
// bridge serializes responses on a different boundary from the Revit UI thread;
// a concrete contract makes the empty-history/no-op shape deterministic for every
// client, including Claude Code and Codex.
internal sealed record DocumentChangeHistory(
    long SinceRevision,
    long CurrentRevision,
    bool HistoryComplete,
    DocumentChangeRecord[] Changes,
    bool HasMore,
    long RetainedFromRevision,
    string Note);
internal sealed class DocumentChangeJournal(int capacity = 128, int elementLimit = 500)
{
    private readonly Queue<DocumentChangeRecord> records = new();
    public void Record(long revision, string operation, IEnumerable<string> names, IEnumerable<long> added, IEnumerable<long> modified, IEnumerable<long> deleted)
    {
        var a=added.Distinct().ToArray();var m=modified.Distinct().ToArray();var d=deleted.Distinct().ToArray();
        var at=a.Length>elementLimit;var mt=m.Length>elementLimit;var dt=d.Length>elementLimit;
        records.Enqueue(new(revision,DateTimeOffset.UtcNow,operation,names.ToArray(),a.Take(elementLimit).ToArray(),m.Take(elementLimit).ToArray(),d.Take(elementLimit).ToArray(),a.Length,m.Length,d.Length,at||mt||dt,at,mt,dt));
        while(records.Count>capacity)records.Dequeue();
    }
    // A rollback may raise DocumentChanged even when it leaves no native delta.
    // This receipt is only for local non-mutating exports; it never revalidates a stale plan.
    internal static bool ProvesSingleEmptyRollback(DocumentChangeHistory history, string transactionName)
        => history.HistoryComplete && !history.HasMore && history.CurrentRevision == history.SinceRevision + 1
           && history.Changes is [var change] && change.Revision == history.CurrentRevision
           && change.Operation == "TransactionRolledBack" && change.TransactionNames is [var name] && name == transactionName
           && !change.ElementIdsTruncated && change.AddedCount == 0 && change.ModifiedCount == 0 && change.DeletedCount == 0
           && change.AddedElementIds.Length == 0 && change.ModifiedElementIds.Length == 0 && change.DeletedElementIds.Length == 0;
    public DocumentChangeHistory Since(long sinceRevision, long currentRevision, int limit=40)
    {
        if(sinceRevision<0||sinceRevision>currentRevision)throw new ArgumentOutOfRangeException(nameof(sinceRevision));
        var matching=records.Where(r=>r.Revision>sinceRevision&&r.Revision<=currentRevision).ToArray();
        var first=records.TryPeek(out var record)?record.Revision:currentRevision+1;
        var historyComplete=sinceRevision==currentRevision || first<=sinceRevision+1 && matching.LongLength==currentRevision-sinceRevision &&
            matching.Select((entry,index)=>entry.Revision==sinceRevision+index+1).All(x=>x);
        return new DocumentChangeHistory(
            sinceRevision,
            currentRevision,
            historyComplete,
            matching.Take(limit).ToArray(),
            matching.Length > limit,
            first,
            "Any document transaction still invalidates a preview. History explains the rejection; it does not bypass validation.");
    }
}
