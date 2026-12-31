namespace RevitAutoV27;
internal static class RoomAreaNativeGuardRules
{
    internal static bool EvidenceSafe(bool complete,bool revisionCoverage,bool elementEvidenceComplete,bool idsTruncated,bool metadataTruncated,int events,int deletionCount,int declaredChangedCount)=>complete&&revisionCoverage&&elementEvidenceComplete&&!idsTruncated&&!metadataTruncated&&events>0&&deletionCount==0&&declaredChangedCount==0;
    internal static bool ExistingSealsMatch(IReadOnlyDictionary<long,string> before,IReadOnlyDictionary<long,string> after,IReadOnlySet<long> createdRooms)=>
        before.Keys.All(id=>!createdRooms.Contains(id))&&after.Count==before.Count+createdRooms.Count&&after.Keys.ToHashSet().SetEquals(before.Keys.Concat(createdRooms))&&before.All(q=>after.TryGetValue(q.Key,out var state)&&string.Equals(q.Value,state,StringComparison.Ordinal));
    internal static bool RelatedMetadata(bool exactNonphysical,bool isOldRoom,bool dependencyRelated)=>exactNonphysical&&!isOldRoom&&dependencyRelated;
}
