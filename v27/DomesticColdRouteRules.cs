namespace RevitAutoV27;
internal static class DomesticColdRouteRules
{
    internal const string Feature = "domestic-cold-route-gate-v1";
    internal sealed record PortEvidence(long ElementId,int ConnectorId,string ZoneKey,string CadReference,long SystemTypeId,long PipeTypeId);
    internal static void Validate(IReadOnlyList<PortEvidence> ports, string zoneKey, int expectedContinuationCount)
    {
        static bool Valid(string s) => s is { Length: >0 and <=120 } && s==s.Trim() && !s.Any(char.IsControl);
        if (!Valid(zoneKey) || ports.Count is <2 or >8 || expectedContinuationCount is <0 or >1 ||
            ports.Select(x=>x.ElementId).Distinct().Count()!=ports.Count ||
            ports.Any(x=>x.ElementId<=0||x.ElementId>9007199254740991L||x.ConnectorId<0||x.ZoneKey!=zoneKey||
                !Valid(x.CadReference)||x.SystemTypeId<=0||x.PipeTypeId<=0) ||
            ports.Select(x=>x.SystemTypeId).Distinct().Count()!=1 ||
            ports.Select(x=>x.PipeTypeId).Distinct().Count()!=1)
            throw new ArgumentException("Need 2..8 distinct reviewed cold branches with the same pressure-zone evidence and identical native routing types.");
    }
    // Connector ownership supplements PipingNetwork for inline fittings.
    internal static bool MergeProven(long expectedType,long actualType,long? source,long? currentSource,
        IEnumerable<long> before,IEnumerable<long> fresh,IEnumerable<long> reported,IEnumerable<long> connectorProven,
        IEnumerable<long>? verifiedNewPipeWraps=null)
    {
        var scope=before.Concat(fresh).ToHashSet();
        var actual=reported.ToHashSet();
        // Some Revit builds list each newly hosted insulation element in PipingNetwork.
        // It is not a flow member. The caller verifies exact new host, type and thickness.
        var allowedWraps=(verifiedNewPipeWraps??[]).ToHashSet();
        var flow=actual.Except(allowedWraps).ToHashSet();
        return expectedType>0 && expectedType==actualType && (!source.HasValue || currentSource==source)
            && scope.Count>0 && flow.Count>0 && !scope.Overlaps(allowedWraps) &&
            flow.IsSubsetOf(scope) && scope.SetEquals(flow.Concat(connectorProven));
    }
    internal static bool IsOwnedNewFittingWrap(long id,long host,long wrapType,double thickness,
        long expectedType,double expectedThickness,bool newlyAdded,bool freshFitting,bool nativeHostReference) =>
        id>0 && host>0 && id!=host && expectedType>0 && wrapType==expectedType &&
        double.IsFinite(thickness) && expectedThickness>0 && Math.Abs(thickness-expectedThickness)<=.01 &&
        newlyAdded && freshFitting && nativeHostReference;

    internal static void RequireScopeMerged(IEnumerable<long> nativeSystemIds,int actualOpen,int reviewedOpen)
    {
        var streams=nativeSystemIds.Distinct().ToArray();
        if(streams.Length!=1||streams[0]<=0||actualOpen!=reviewedOpen||reviewedOpen is <0 or >1)
            throw new InvalidOperationException("Native system did not merge, or planned continuation port count differs.");
    }
}
