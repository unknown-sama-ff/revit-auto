namespace RevitAutoV27;

// Caller supplies native document-wide deltas, not the operation's self-reported IDs.
internal static class BatchRollbackRules
{
    internal sealed record Stamp(long Id,string UniqueId,Guid Version);
    internal static bool CanOfferRollback(bool completeNativeDelta,IReadOnlyList<Stamp> owned,
        IReadOnlyCollection<long> added,IReadOnlyCollection<long> modified,IReadOnlyCollection<long> deleted)
    {
        var ids=owned.Select(x=>x.Id).ToHashSet();
        return completeNativeDelta && owned.Count>0 && ids.Count==owned.Count &&
            owned.All(x=>x.Id>0&&!string.IsNullOrWhiteSpace(x.UniqueId)&&x.Version!=Guid.Empty) &&
            owned.Select(x=>x.UniqueId).Distinct(StringComparer.Ordinal).Count()==owned.Count &&
            ids.SetEquals(added) && modified.All(ids.Contains) && deleted.Count==0;
    }
    internal static bool MatchesCurrent(IReadOnlyList<Stamp> owned,IReadOnlyList<Stamp> current) =>
        owned.Count>0 && owned.Count==current.Count && owned.Distinct().Count()==owned.Count &&
        owned.ToHashSet().SetEquals(current);
    internal static bool SafeDeleteEffect(IReadOnlyList<Stamp> owned,IReadOnlyCollection<long> deleted,
        IReadOnlyCollection<long> modified,IReadOnlyCollection<long> added,bool completeNativeDelta) =>
        completeNativeDelta && owned.Count>0 && owned.Select(x=>x.Id).ToHashSet().SetEquals(deleted) &&
        added.Count==0 && modified.Count==0;
}
