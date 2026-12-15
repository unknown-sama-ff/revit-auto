using System.Text.Json;
using System.Text.Json.Serialization;

namespace RevitAutoV27;

// Read-only, single horizontal run in a local right-handed (station, lateral, Z) frame.
// Bounds are measured OUTER dimensions, including insulation. The caller supplies a
// conservative corridor: highest floor, lowest soffit and all obstacles along the route.
internal static class CoordinationRoutingRules
{
    internal static readonly string[] DefaultPriority = ["gravity", "duct", "pressure", "tray", "branch"];
    private static readonly int[] DefaultAngles = [30, 45, 90];
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };

    internal sealed record Run(string Id, string Kind, [property: JsonRequired] bool Locked);
    internal sealed record Obstacle(string Id, string Kind, double[] MinMm, double[] MaxMm);
    internal sealed record Support(string Id, [property: JsonRequired] double StationMm,
        [property: JsonRequired] bool CanRelocate, [property: JsonRequired] double BottomDropMm);
    internal sealed record Input(Run Moving, double[] StartMm, double LengthMm, double WidthMm, double HeightMm,
        [property: JsonRequired] double FloorMm, [property: JsonRequired] double CeilingMm,
        [property: JsonRequired] double LateralMinMm, [property: JsonRequired] double LateralMaxMm,
        [property: JsonRequired] double ClearanceMm, double MinStraightMm, double TakeoutMm, double MaxOffsetMm, [property: JsonRequired] double FittingAllowanceMm,
        Support[] Supports, Obstacle[] Obstacles, int[]? Angles = null, string[]? Priority = null);
    internal sealed record Issue(string Code, string Id, double[] AtMm);
    internal sealed record Shift(string Id, double[] FromMm, double[] ToMm);
    internal sealed record Result(string Status, Issue[] Issues, double[][] PathMm, int? Angle,
        double[] ClearLengthsMm, double? HeadroomMm, Shift[] SupportMoves)
    {
        public bool ReadOnly => true;
        public bool WriteAuthorized => false;
        public bool NativeRecheckRequired => true;
        public bool SupportAnchorAndSolidRecheckRequired => SupportMoves.Length > 0;
    }

    internal static Result Preview(JsonElement parameters, CoordinationSettings settings)
    {
        try { return Solve(parameters.Deserialize<Input>(Json), settings); }
        catch (JsonException) { return Review(new Issue("invalid_input", "request", [])); }
    }

    private static Result Review(params Issue[] issues) => new("review", issues, [], null, [], null, []);
    private static bool Number(double n) => double.IsFinite(n) && Math.Abs(n) <= 1e8;
    private static bool Point(double[]? p) => p is { Length: 3 } && p.All(Number);
    private static bool Valid(Input? r)
    {
        if (r?.Moving is null || !Point(r.StartMm) || r.StartMm[0] != 0 ||
            !DefaultPriority.Contains(r.Moving.Kind) || r.Supports is not { Length: <= 256 } ||
            r.Obstacles is not { Length: > 0 and <= 256 }) return false;
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        bool Unique(string? id) => !string.IsNullOrWhiteSpace(id) && id.Length <= 80 &&
            id.Trim() == id && !id.Any(char.IsControl) && ids.Add(id);
        var priority = r.Priority ?? DefaultPriority;
        var angles = r.Angles ?? DefaultAngles;
        return Unique(r.Moving.Id) &&
            new[] {r.LengthMm, r.HeightMm, r.WidthMm, r.TakeoutMm, r.MaxOffsetMm, r.MinStraightMm}
                .All(n => Number(n) && n > 0) &&
            new[] {r.ClearanceMm, r.FittingAllowanceMm, r.FloorMm, r.CeilingMm, r.LateralMinMm, r.LateralMaxMm}.All(Number) &&
            r.CeilingMm > r.FloorMm && r.LateralMinMm < r.LateralMaxMm && r.ClearanceMm >= 0 && r.FittingAllowanceMm >= 0 &&
            priority.Length == DefaultPriority.Length && DefaultPriority.All(priority.Contains) &&
            angles.Length is > 0 and <= 3 && angles.Distinct().Count() == angles.Length &&
            angles.All(DefaultAngles.Contains) &&
            r.Obstacles.All(o => o is not null && Unique(o.Id) && (o.Kind == "fixed" || DefaultPriority.Contains(o.Kind)) &&
                Point(o.MinMm) && Point(o.MaxMm) && Enumerable.Range(0,3).All(i => o.MinMm[i] < o.MaxMm[i])) &&
            r.Supports.All(s => s is not null && Unique(s.Id) && Number(s.StationMm) && s.StationMm >= 0 &&
                s.StationMm <= r.LengthMm && Number(s.BottomDropMm) && s.BottomDropMm >= 0);
    }

    // Sweep the expanded box against the segment, not merely its endpoints.
    private static bool Hit(double[] a, double[] b, Obstacle o, double[] pad)
    {
        double lo = 0, hi = 1;
        for (int i = 0; i < 3; i++)
        {
            double delta = b[i] - a[i], min = o.MinMm[i] - pad[i], max = o.MaxMm[i] + pad[i];
            if (delta == 0)
            {
                if (a[i] < min || a[i] > max) return false;
                continue;
            }
            double u = (min - a[i]) / delta, v = (max - a[i]) / delta;
            lo = Math.Max(lo, Math.Min(u,v));
            hi = Math.Min(hi, Math.Max(u,v));
            if (hi < lo) return false;
        }
        return true;
    }

    internal static Result Solve(Input? input, CoordinationSettings settings)
    {
        if (!Valid(input)) return Review(new Issue("invalid_input", "request", []));
        var r = input!;
        var start = r.StartMm;
        Result Stop(string reason) => Review(new Issue(reason, r.Moving.Id, start));
        if (settings.Mode != "coordination" || !ModelingModePreference.Valid(settings.Mode,settings.MinClearanceMm))
            return Stop("coordination_required");
        if (r.Moving.Locked || r.Moving.Kind == "gravity") return Stop("protected_run");
         // Takeout is consumed stock. Allowance bounds the physical fitting protrusion
        // beyond the swept section (including corner bulge), not a second takeout.
        double w = r.WidthMm / 2 + r.FittingAllowanceMm, h = r.HeightMm / 2 + r.FittingAllowanceMm;
        double c = r.ClearanceMm, t = r.TakeoutMm;
        double y = start[1], z = start[2], length = r.LengthMm;
        double[] end = [length,y,z], straightPad = [c+r.FittingAllowanceMm,w+c,h+c];
        var conflicts = r.Obstacles.Where(o => Hit(start,end,o,straightPad)).ToArray();
        var order = r.Priority ?? DefaultPriority;
        int Rank(string kind) => Array.IndexOf(order,kind);
        var lower = conflicts.Where(o => o.Kind is not ("fixed" or "gravity") && Rank(o.Kind) > Rank(r.Moving.Kind))
            .Select(o => new Issue("lower_priority_obstacle_must_yield", o.Id, o.MinMm)).ToArray();
        if (lower.Length > 0) return Review(lower);
        double baseHeadroom = z - h - r.FloorMm;
        if (baseHeadroom < settings.MinClearanceMm) return Stop("headroom");
        if (z+h+c > r.CeilingMm || y-w-c < r.LateralMinMm || y+w+c > r.LateralMaxMm)
            return Stop("outside_corridor");

        // The bounding prism includes the cross section swept into X during a bend,
        // plus fitting stock. A flat bridge spans the full set of direct conflicts.
        var reasons = new Dictionary<string,Issue>();
        void Block(string code,string id,double[] p) => reasons.TryAdd(code, new(code,id,p));
        Result? Check(double[][] path, int? angle, double[] net, double dxPad)
        {
            var q = path[path.Length/2];
            double lowest = Math.Min(z,q[2]) - h - r.FloorMm;
            if (lowest < settings.MinClearanceMm) { Block("headroom",r.Moving.Id,q); return null; }
            if (Math.Max(z,q[2])+h+c > r.CeilingMm) { Block("soffit",r.Moving.Id,q); return null; }
            if (q[1]-w-c < r.LateralMinMm || q[1]+w+c > r.LateralMaxMm)
            { Block("lateral_limits",r.Moving.Id,q); return null; }
            if (net.Any(n => n < r.MinStraightMm)) { Block("insufficient_stock",r.Moving.Id,q); return null; }
            for (int i=1;i<path.Length;i++)
            {
                double[] pad = i is 2 or 4 ? [dxPad,w+c,h+c] : straightPad;
                foreach (var o in r.Obstacles)
                    if (Hit(path[i-1],path[i],o,pad))
                    { Block("swept_collision",o.Id,o.MinMm); return null; }
            }
            var moved = new List<Shift>();
            foreach (var s in r.Supports)
            {
                double x = s.StationMm;
                double[] p = [x,y,z];
                bool affected = angle.HasValue && x >= path[1][0]-t && x <= path[4][0]+t;
                if (affected && (!s.CanRelocate || x <= path[2][0]+t || x >= path[3][0]-t))
                { Block("support_relayout_required",s.Id,p); return null; }
                double[] to = affected ? [x,q[1],q[2]] : p;
                if (affected) moved.Add(new(s.Id,p,to));
                lowest = Math.Min(lowest,to[2]-h-s.BottomDropMm-r.FloorMm);
                if (lowest < settings.MinClearanceMm) { Block("support_headroom",s.Id,to); return null; }
                double[] bottom = [x,to[1],to[2]-s.BottomDropMm];
                foreach (var o in r.Obstacles)
                    if (Hit(to,bottom,o,straightPad))
                    { Block("support_collision",o.Id,to); return null; }
            }
            return new(angle.HasValue ? "candidate" : "clear",[],path,angle,net,lowest,moved.ToArray());
        }
        if (conflicts.Length == 0)
            return Check([start,end],null,[length],0) ?? Review(reasons.Values.ToArray());

        foreach (int axis in new[] {2,1})
        {
            double half = axis == 2 ? h : w, pad = half + c + t;
            double left = conflicts.Min(o=>o.MinMm[0])-pad-1;
            double right = conflicts.Max(o=>o.MaxMm[0])+pad+1;
            foreach (int sign in new[] {1,-1})
            {
                double Bound(Obstacle o) => sign > 0 ? o.MaxMm[axis] : -o.MinMm[axis];
                double need = conflicts.Max(Bound);
                // Also try the far edge of each additional obstacle if the nearest route is blocked.
                foreach (var level in r.Obstacles.Select(Bound).Where(n=>n >= need).Distinct().Order())
                {
                    double drop = axis == 2 && sign > 0 ? r.Supports.Where(s => s.StationMm >= left && s.StationMm <= right).Select(s=>s.BottomDropMm).DefaultIfEmpty().Max() : 0;
                    double delta = sign*(level + half + c + 1 + drop) - start[axis];
                    double[] raised = [left,y,z], lowered = [right,y,z];
                    raised[axis] += delta;
                    lowered[axis] += delta;
                    if (Math.Abs(delta) > r.MaxOffsetMm) { Block("offset_limit",r.Moving.Id,raised); break; }
                    foreach (var angle in r.Angles ?? DefaultAngles)
                    {
                        double run = angle == 90 ? 0 : Math.Abs(delta) / Math.Tan(angle*Math.PI/180);
                        double leg = Math.Sqrt(run*run+delta*delta)-2*t;
                        double a = left-run, b = right+run;
                        var result = Check([start,[a,y,z],raised,lowered,[b,y,z],end],
                            angle,[a-t,leg,right-left-2*t,leg,length-b-t],pad);
                        if (result != null) return result;
                    }
                }
            }
        }
        return Review(reasons.Values.Append(new Issue("no_clear_route",conflicts[0].Id,conflicts[0].MinMm)).ToArray());
    }
}
