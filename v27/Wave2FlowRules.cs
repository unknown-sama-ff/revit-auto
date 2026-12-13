namespace RevitAutoV27;

// SI only. A zero native flow is not evidence of a nonzero design duty.
internal static class Wave2FlowRules
{
    internal sealed record Input(long ElementId,long HostId,double M3s,string Source);
    internal static void ValidateProbe(bool rollbackOnly,Input[] inputs,long[] ducts)
    {
        static bool Id(long x) => x is >0 and <=9007199254740991;
        if(!rollbackOnly || inputs.Length is <1 or >32 || ducts.Length is <1 or >500 ||
           ducts.Any(d=>!Id(d)) || ducts.Distinct().Count()!=ducts.Length ||
           inputs.Select(x=>x.ElementId).Distinct().Count()!=inputs.Length ||
           inputs.Any(t=>!Id(t.ElementId) || ducts.Contains(t.ElementId) || !ducts.Contains(t.HostId) ||
               !Positive(t.M3s) || t.M3s>100 || string.IsNullOrWhiteSpace(t.Source) || t.Source.Length>300))
            throw new ArgumentException("Rollback-only probe requires unique attached terminals and sourced positive airflow.");
    }
    internal static bool CanProbeExhaustFamily(long[] all,long[] requested) =>
        all.Length is >0 and <=32 && all.All(x=>x>0) && all.Distinct().Count()==all.Length &&
        all.OrderBy(x=>x).SequenceEqual(requested.OrderBy(x=>x));
    internal static bool Positive(double? v) => v.HasValue && double.IsFinite(v.Value) && v.Value > 0;
    internal static double? Section(string shape, double? widthM, double? heightM, double? boreM, double? liningM = 0)
    {
        if (liningM is not double t || !double.IsFinite(t) || t < 0) return null;
        if (shape == "Round" && boreM is double d && Positive(d-2*t))
            return Math.PI * Math.Pow(d-2*t, 2) / 4;
        if (shape == "Rectangular" && widthM is double w && heightM is double h && Positive(w-2*t) && Positive(h-2*t))
            return (w-2*t)*(h-2*t);
        return null; // Flat oval is not an ellipse. Do not invent inner dimensions.
    }

    internal static (double? Speed, string Status) Check(double? flowM3s, double? areaM2, double? limitMps)
    {
        if (!Positive(flowM3s)) return (null,"unverified_flow");
        if (!Positive(areaM2)) return (null,"unverified_section");
        double v = flowM3s!.Value / areaM2!.Value;
        if (!Positive(v)) return (null,"unverified_velocity");
        if (!Positive(limitMps)) return (v,"unverified_design_limit");
        return (v, v > limitMps!.Value ? "over_design_limit" : "within_design_limit");
    }

    // Native values describe the modeled state, not approved demand. Use them only with native system membership.
    internal static (double? Flow, string Evidence) NativeDuty(double? runFlow, bool hasSystem,
        IReadOnlyCollection<double?> reciprocallyConnectedPortFlows, int endpointCount)
    {
        if(!hasSystem || reciprocallyConnectedPortFlows.Count==0 || endpointCount<2)
            return (null,"native_missing_system_or_physical_connection");
        var positives=reciprocallyConnectedPortFlows.Where(Positive).Select(v=>v!.Value).ToArray();
        var evidence=new List<double>(positives);
        if(Positive(runFlow)) evidence.Add(runFlow!.Value);
        if(evidence.Count>1 && evidence.Max()-evidence.Min()>Math.Max(1e-8,evidence.Max()*.005))
            return (null,"native_curve_connector_flow_conflict");
        if(Positive(runFlow)) return (runFlow,"native_curve_parameter");
        if(positives.Length==endpointCount && endpointCount==2) return (positives.Average(),"native_both_reciprocal_end_connectors");
        return (null,"native_absent_zero_or_single_ports");
    }

    // Directions are read from opposite *curve* connectors, not the fitting's coordinate vectors.
    internal static int Direction(string? a, string? b) => (a,b) switch
    {
        ("Out","In") => 1, ("In","Out") => -1, _ => 0
    };

    internal static string SizeReview(int direction, double? areaA, double? areaB)
    {
        if(direction == 0) return "unverified_flow_direction";
        if(!Positive(areaA) || !Positive(areaB)) return "unverified_section";
        double up = direction > 0 ? areaA!.Value : areaB!.Value, down = direction > 0 ? areaB!.Value : areaA!.Value;
        return down > up * 1.000001 ? "downstream_enlargement_review" : "no_downstream_enlargement";
    }
}
