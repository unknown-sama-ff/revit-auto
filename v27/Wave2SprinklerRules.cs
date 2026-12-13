namespace RevitAutoV27;

// Screening thresholds are project coordination inputs, not a certificate of full fire-code compliance.
internal static class Wave2SprinklerRules
{
    internal const double Pitch = 3400, Edge = 1700, Wide = 1200;
    // An unchanged public fingerprint alone does not establish a wet system owner.
    internal static bool HasReviewedWitnessOwners(long wetSystemId, IReadOnlyList<long> before,
        IReadOnlyList<long> after, Func<long,bool> isSealedMember) =>
        wetSystemId > 0 && before.Count > 0 && before.SequenceEqual(after) &&
        before.All(id => id > 0 && (id == wetSystemId || isSealedMember(id)));

    // Housekeeping is never attributed to a wet owner. Require both inert seals.
    internal static bool StableHousekeeping(string? before, string? after, int previousOwners,
        int currentOwners, bool added, bool deleted) =>
        !added && !deleted && previousOwners == 0 && currentOwners == 0 &&
        !string.IsNullOrWhiteSpace(before) && string.Equals(before, after, StringComparison.Ordinal);

    internal static bool NeedsUnderHead(double w) => double.IsFinite(w) && w > Wide + 0.000001;
    internal static double BeamAllowance(double horizontalMm) => horizontalMm switch
    {
        < 0 => double.NaN, < 300 => 0, < 600 => 60, < 900 => 140, < 1200 => 240,
        < 1500 => 350, < 1800 => 450, < 2100 => 600, _ => double.IsFinite(horizontalMm) ? 880 : double.NaN
    };
    internal static (double Start,double End)[] MissingIntervals(double length, IEnumerable<double> stations)
    {
        if(!double.IsFinite(length) || length <= 0) throw new ArgumentOutOfRangeException(nameof(length));
        double cursor=0;
        var gaps=new List<(double,double)>();
        foreach(var s in stations.Where(s=>double.IsFinite(s) && s>=0 && s<=length).OrderBy(s=>s)) {
            var a=Math.Max(0,s-Edge); var b=Math.Min(length,s+Edge);
            if(a>cursor+0.000001) gaps.Add((cursor,a));
            cursor=Math.Max(cursor,b);
        }
        if(cursor < length-0.000001) gaps.Add((cursor,length));
        return gaps.ToArray();
    }
    internal static double[] ProposalStations(double a,double b)
    {
        if(!double.IsFinite(a) || !double.IsFinite(b) || b <= a) return Array.Empty<double>();
        var n=(int)Math.Ceiling((b-a)/Pitch);
        return Enumerable.Range(0,n).Select(i=>a+(i+0.5)*(b-a)/n).ToArray();
    }
}
