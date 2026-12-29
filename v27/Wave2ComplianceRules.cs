using System.Text.Json;

namespace RevitAutoV27;

// Consolidated pure validation and decision rules for Wave-2 coordination compliance audits
// (merged from Wave2HeatmapRules, Wave2HeatmapViewRules, Wave2FlowRules, and Wave2SpaceRules).

internal static class Wave2HeatmapRules
{
    internal const string Feature = "coordination-compliance-wave2-v1";
    internal const int MaxProbePoints = 512;

    internal static string Band(double? netMm, bool measuredFinishedFloor, bool hasUnresolvedGeometry)
    {
        if (hasUnresolvedGeometry || netMm is not double n || !double.IsFinite(n) || n < 0) return "unknown";
        if (!measuredFinishedFloor) return "structural_reference";
        return n < 2200 ? "red" : n <= 2400 ? "yellow" : "green";
    }

    internal static string ClassifyGrid(double? measured, double lowerBoundMm, bool finished, bool hasMep, bool uncertain)
    {
        if (uncertain) return "geometry_review";
        if (!finished) return "structural_reference";
        if (!hasMep && (measured ?? lowerBoundMm) >= 2200) return "no_mep";
        return Band(measured, finished, false);
    }

    internal static bool MatchesGrid(double coordMm) =>
        double.IsFinite(coordMm) && Math.Abs(coordMm) <= 1e7 &&
        Math.Abs((coordMm - 500) / 1000 - Math.Round((coordMm - 500) / 1000)) <= 1e-8;
}

internal static class Wave2HeatmapViewRules
{
    internal const string Operation = "create_coordination_heatmap_view";
    internal sealed record Row(int X, int Y, int Cells, string Band);

    internal static bool IsBand(string? band) =>
        band is "red" or "yellow" or "green" or "unknown" or "structural_reference" or "no_mep" or "geometry_review";

    internal static Row[] Parse(JsonElement op)
    {
        static BridgeException Invalid(string s) => new("invalid_wave2_heatmap_view", s);
        var allowed = new HashSet<string>(StringComparer.Ordinal) { "operationType", "rows", "name", "sourceRevision" };
        if (op.ValueKind != JsonValueKind.Object || op.EnumerateObject().Any(p => !allowed.Remove(p.Name)) ||
            JsonDefaults.String(op, "name") is not string name || name.Trim() != name || name.Length is < 1 or > 110 ||
            JsonDefaults.Int64(op, "sourceRevision") is not >= 0)
            throw Invalid("Expected a fresh view name and exact source revision.");
        var raw = JsonDefaults.Array(op, "rows").ToArray();
        if (raw.Length is < 1 or > 2500) throw Invalid("Supply 1..2500 disjoint horizontal grid runs.");
        var visits = new HashSet<(int, int)>();
        return raw.Select(r =>
        {
            var fields = new HashSet<string>(StringComparer.Ordinal) { "xMm", "yMm", "cells", "band" };
            if (r.ValueKind != JsonValueKind.Object || r.EnumerateObject().Any(p => !fields.Remove(p.Name)) || fields.Count != 0 ||
                JsonDefaults.Int64(r, "xMm") is not long x || JsonDefaults.Int64(r, "yMm") is not long y ||
                JsonDefaults.Int64(r, "cells") is not long count || count is < 1 or > 250 ||
                !Wave2HeatmapRules.MatchesGrid(x) || !Wave2HeatmapRules.MatchesGrid(y) || x + 1000 * (count - 1) > 1e7 ||
                JsonDefaults.String(r, "band") is not string b || !IsBand(b))
                throw Invalid("Invalid grid run.");
            for (var i = 0; i < count; i++)
                if (!visits.Add(((int)x + i * 1000, (int)y)) || visits.Count > 12000)
                    throw Invalid("Duplicate or excessive grid cells.");
            return new Row((int)x, (int)y, (int)count, b);
        }).ToArray();
    }
}

// SI only. A zero native flow is not evidence of a nonzero design duty.
internal static class Wave2FlowRules
{
    internal sealed record Input(long ElementId, long HostId, double M3s, string Source);

    internal static void ValidateProbe(bool rollbackOnly, Input[] inputs, long[] ducts)
    {
        static bool Id(long x) => x is > 0 and <= 9007199254740991;
        if (!rollbackOnly || inputs.Length is < 1 or > 32 || ducts.Length is < 1 or > 500 ||
            ducts.Any(d => !Id(d)) || ducts.Distinct().Count() != ducts.Length ||
            inputs.Select(x => x.ElementId).Distinct().Count() != inputs.Length ||
            inputs.Any(t => !Id(t.ElementId) || ducts.Contains(t.ElementId) || !ducts.Contains(t.HostId) ||
                !Positive(t.M3s) || t.M3s > 100 || string.IsNullOrWhiteSpace(t.Source) || t.Source.Length > 300))
            throw new ArgumentException("Rollback-only probe requires unique attached terminals and sourced positive airflow.");
    }

    internal static bool CanProbeExhaustFamily(long[] all, long[] requested) =>
        all.Length is > 0 and <= 32 && all.All(x => x > 0) && all.Distinct().Count() == all.Length &&
        all.OrderBy(x => x).SequenceEqual(requested.OrderBy(x => x));

    internal static bool Positive(double? v) => v.HasValue && double.IsFinite(v.Value) && v.Value > 0;

    internal static double? Section(string shape, double? widthM, double? heightM, double? boreM, double? liningM = 0)
    {
        if (liningM is not double t || !double.IsFinite(t) || t < 0) return null;
        if (shape == "Round" && boreM is double d && Positive(d - 2 * t))
            return Math.PI * Math.Pow(d - 2 * t, 2) / 4;
        if (shape == "Rectangular" && widthM is double w && heightM is double h && Positive(w - 2 * t) && Positive(h - 2 * t))
            return (w - 2 * t) * (h - 2 * t);
        return null; // Flat oval is not an ellipse. Do not invent inner dimensions.
    }

    internal static (double? Speed, string Status) Check(double? flowM3s, double? areaM2, double? limitMps)
    {
        if (!Positive(flowM3s)) return (null, "unverified_flow");
        if (!Positive(areaM2)) return (null, "unverified_section");
        double v = flowM3s!.Value / areaM2!.Value;
        if (!Positive(v)) return (null, "unverified_velocity");
        if (!Positive(limitMps)) return (v, "unverified_design_limit");
        return (v, v > limitMps!.Value ? "over_design_limit" : "within_design_limit");
    }

    // Native values describe the modeled state, not approved demand. Use them only with native system membership.
    internal static (double? Flow, string Evidence) NativeDuty(double? runFlow, bool hasSystem,
        IReadOnlyCollection<double?> reciprocallyConnectedPortFlows, int endpointCount)
    {
        if (!hasSystem || reciprocallyConnectedPortFlows.Count == 0 || endpointCount < 2)
            return (null, "native_missing_system_or_physical_connection");
        var positives = reciprocallyConnectedPortFlows.Where(Positive).Select(v => v!.Value).ToArray();
        var evidence = new List<double>(positives);
        if (Positive(runFlow)) evidence.Add(runFlow!.Value);
        if (evidence.Count > 1 && evidence.Max() - evidence.Min() > Math.Max(1e-8, evidence.Max() * .005))
            return (null, "native_curve_connector_flow_conflict");
        if (Positive(runFlow)) return (runFlow, "native_curve_parameter");
        if (positives.Length == endpointCount && endpointCount == 2) return (positives.Average(), "native_both_reciprocal_end_connectors");
        return (null, "native_absent_zero_or_single_ports");
    }

    // Directions are read from opposite *curve* connectors, not the fitting's coordinate vectors.
    internal static int Direction(string? a, string? b) => (a, b) switch
    {
        ("Out", "In") => 1,
        ("In", "Out") => -1,
        _ => 0
    };

    internal static string SizeReview(int direction, double? areaA, double? areaB)
    {
        if (direction == 0) return "unverified_flow_direction";
        if (!Positive(areaA) || !Positive(areaB)) return "unverified_section";
        double up = direction > 0 ? areaA!.Value : areaB!.Value, down = direction > 0 ? areaB!.Value : areaA!.Value;
        return down > up * 1.000001 ? "downstream_enlargement_review" : "no_downstream_enlargement";
    }
}

internal static class Wave2SpaceRules
{
    internal sealed record Valve(string LocalFace, double Depth, double Width, double Height, string Evidence);
    internal sealed record Input(string Check, long[] Ids, double? Floor, string? Hinge, string? HingeEvidence, Valve? ValveSpace, long[] SprinklerTypeIds);

    private static BridgeException Invalid(string text) => new("invalid_wave2_space_request", text);

    private static void Fields(JsonElement e, params string[] allow)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (e.ValueKind != JsonValueKind.Object || e.EnumerateObject().Any(x => !allow.Contains(x.Name) || !seen.Add(x.Name)))
            throw Invalid("Unknown or duplicate field.");
    }

    private static string Text(JsonElement e, string key)
    {
        if (!e.TryGetProperty(key, out var v) || v.ValueKind != JsonValueKind.String || v.GetString()?.Trim() is not { Length: > 0 and <= 200 } s)
            throw Invalid("Invalid " + key);
        return s;
    }

    private static double Number(JsonElement e, string key, double min, double max)
    {
        if (!e.TryGetProperty(key, out var v) || v.ValueKind != JsonValueKind.Number || !v.TryGetDouble(out var n) || !double.IsFinite(n) || n < min || n > max)
            throw Invalid("Invalid " + key);
        return n;
    }

    internal static Input Parse(JsonElement e)
    {
        Fields(e, "kind", "check", "documentIdentity", "expectedRevision", "elementIds", "hinge", "hingeEvidence", "finishedFloorZMm", "valveSpace", "sprinklerAssumptionSystemTypeIds");
        if (e.TryGetProperty("kind", out _) && Text(e, "kind") != "space") throw Invalid("Wrong audit kind.");
        _ = Text(e, "documentIdentity");
        if (!e.TryGetProperty("expectedRevision", out var rev) || rev.ValueKind != JsonValueKind.Number || !rev.TryGetInt64(out var rr) || rr < 0 || rr > 9007199254740991)
            throw Invalid("Missing exact read revision.");
        var check = Text(e, "check");
        if (check is not ("panel" or "hydrant" or "valve" or "flange" or "wall" or "light")) throw Invalid("Unsupported check.");
        if (!e.TryGetProperty("elementIds", out var a) || a.ValueKind != JsonValueKind.Array || a.GetArrayLength() is < 1 or > 50)
            throw Invalid("Specify 1..50 target element IDs.");
        var ids = a.EnumerateArray().Select(v => v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var i) && i is > 0 and <= 9007199254740991 ? i : throw Invalid("Invalid ID.")).ToArray();
        if (ids.Distinct().Count() != ids.Length) throw Invalid("Duplicate target.");
        string? hinge = null, source = null;
        if (e.TryGetProperty("hinge", out _) || e.TryGetProperty("hingeEvidence", out _))
        {
            hinge = Text(e, "hinge");
            source = Text(e, "hingeEvidence");
            if (check != "hydrant" || hinge is not ("left" or "right")) throw Invalid("Invalid hinge evidence.");
        }
        double? floor = null;
        if (e.TryGetProperty("finishedFloorZMm", out _))
        {
            if (check != "light") throw Invalid("Floor applies to light only.");
            floor = Number(e, "finishedFloorZMm", -10000000, 10000000);
        }
        Valve? valve = null;
        if (e.TryGetProperty("valveSpace", out var v))
        {
            Fields(v, "localFace", "depthMm", "widthMm", "heightMm", "evidence");
            var face = Text(v, "localFace");
            if (check != "valve" || face is not ("x+" or "x-" or "y+" or "y-" or "z+" or "z-")) throw Invalid("Invalid valve face.");
            valve = new(face, Number(v, "depthMm", 10, 5000), Number(v, "widthMm", 10, 5000), Number(v, "heightMm", 10, 5000), Text(v, "evidence"));
        }
        long[] sprinklerTypes = [];
        if (e.TryGetProperty("sprinklerAssumptionSystemTypeIds", out var st))
        {
            if (check != "flange" || st.ValueKind != JsonValueKind.Array || st.GetArrayLength() is < 1 or > 32)
                throw Invalid("Sprinkler joint assumptions require 1..32 reviewed system types for a flange check.");
            sprinklerTypes = st.EnumerateArray().Select(v => v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var i) && i is > 0 and <= 9007199254740991 ? i : throw Invalid("Invalid system type.")).ToArray();
            if (sprinklerTypes.Distinct().Count() != sprinklerTypes.Length) throw Invalid("Duplicate system type.");
        }
        return new(check, ids, floor, hinge, source, valve, sprinklerTypes);
    }

    // A handedness cannot be guessed from inlet position. The conclusion may be
    // unconditional only when both possible physical sweeps agree.
    internal static string DoorVerdict(string a, string b) => a == b ? a : "unverified";

    // Conservative box hits are candidate occlusion, never proof of an aperture hit.
    internal static string LightVerdict(int candidateOrUnknownCount) => candidateOrUnknownCount == 0 ? "pass" : "unverified";

    internal static string FlangeApplicability(string? nativePartType, bool typedFlangeEvidence) =>
        nativePartType == "PipeFlange" || typedFlangeEvidence ? "flange_candidate" :
        nativePartType is "Elbow" or "Tee" or "Cross" or "Cap" or "EndCap" or "TapAdjustable" or "TapPerpendicular"
            ? "not_applicable" : "unverified";

    // A screened assumption is not a native joint observation or tool-clearance pass.
    internal static string? SprinklerJointAssumption(bool reviewedSprinkler, bool flange, double[] dn)
    {
        if (!reviewedSprinkler || flange || dn.Length is < 2 or > 4 ||
            dn.Any(x => !double.IsFinite(x) || x <= 0 || x is > 50.001 and < 64.999)) return null;
        return dn.All(x => x <= 50.001) ? "assumed_threaded" :
            dn.All(x => x >= 64.999) ? "assumed_grooved" : "assumed_threaded_and_grooved";
    }

    internal static bool OperatorEvidence(string? face, string? basis) =>
        face is ("x+" or "x-" or "y+" or "y-" or "z+" or "z-") && !string.IsNullOrWhiteSpace(basis);

    internal static string AssumedServiceVerdict(IEnumerable<string> trials)
    {
        var rows = trials.ToArray();
        return rows.Length > 0 && rows.All(x => x == "conflict") ? "assumed_conflict" :
            rows.Length > 0 && rows.All(x => x == "pass") ? "assumed_clear" : "assumed_inconclusive";
    }

    internal static string Verdict(int hitCount, int unknownCount) => hitCount > 0 ? "conflict" : unknownCount > 0 ? "unverified" : "pass";
}
