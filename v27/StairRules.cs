using System.Text.Json;
namespace RevitAutoV27;
internal static class StairRules
{
    private static BridgeException Invalid(string message)=>new("invalid_stair",message);
    public static void Validate(JsonElement op)
    {
        var allowed=new HashSet<string>(["operationType","id","dependencies","stairTypeId","baseLevelId","topLevelId","baseOffsetMm","topOffsetMm","desiredRisersNumber","treadDepthMm","geometryToleranceMm","landingMode","runs","landings"],StringComparer.Ordinal);
        var seen=new HashSet<string>();foreach(var field in op.EnumerateObject())if(!allowed.Contains(field.Name)||!seen.Add(field.Name))throw Invalid($"Unknown or duplicate stair field '{field.Name}'.");
        foreach(var field in new[]{"stairTypeId","baseLevelId","topLevelId"}){var n=JsonDefaults.Int64(op,field);if(n is null||n<=0||n>9007199254740991)throw Invalid($"Provide an explicit existing {field}, not a deferred reference or a default type.");}
        if(JsonDefaults.Int64(op,"baseLevelId")==JsonDefaults.Int64(op,"topLevelId"))throw Invalid("Base and top level must be different.");
        _=OffsetMm(op,"baseOffsetMm"); _=OffsetMm(op,"topOffsetMm");
        var desired=Count(op,"desiredRisersNumber");var tread=PlanRules.Number(op,"treadDepthMm");if(tread<=0)throw Invalid("treadDepthMm must be explicitly positive.");
        var tolerance=PlanRules.Number(op,"geometryToleranceMm");if(tolerance<=0||tolerance>100)throw Invalid("geometryToleranceMm must be explicit in (0,100] mm.");
        var mode=JsonDefaults.String(op,"landingMode");if(mode is not("none" or "automaticBetweenRuns" or "sketched"))throw Invalid("Specify none, automaticBetweenRuns or sketched landingMode.");
        var raw=JsonDefaults.Get(op,"runs");if(raw.ValueKind!=JsonValueKind.Array||raw.GetArrayLength()<1||raw.GetArrayLength()>8)throw Invalid("A stair requires 1..8 explicit straight runs.");
        if(mode=="automaticBetweenRuns"&&raw.GetArrayLength()<2)throw Invalid("automaticBetweenRuns needs at least two runs.");
        int sum=0;foreach(var run in raw.EnumerateArray())
        {
            Exact(run,run.TryGetProperty("sketch",out _)?["start","end","widthMm","risersNumber","sketch"]:["start","end","widthMm","risersNumber"]);var a=OpeningRules.Point(JsonDefaults.Get(run,"start"));var b=OpeningRules.Point(JsonDefaults.Get(run,"end"));
            if(Math.Abs(a.Z-b.Z)>0.01)throw Invalid("A straight run path must be horizontal with full absolute project XYZ; it is not a slope line.");
            if(Math.Sqrt((a.X-b.X)*(a.X-b.X)+(a.Y-b.Y)*(a.Y-b.Y))<1||PlanRules.Number(run,"widthMm")<=0)throw Invalid("Straight run needs positive length and width.");
            if(run.TryGetProperty("sketch",out _)) _=ParseSketch(run,tread);
            sum+=Count(run,"risersNumber");
        }
        if(sum!=desired)throw Invalid("Explicit per-run risersNumber sum must equal desiredRisersNumber.");
        if(mode=="sketched")
        {
            var landings=JsonDefaults.Get(op,"landings");if(landings.ValueKind!=JsonValueKind.Array||landings.GetArrayLength()<1||landings.GetArrayLength()>8)throw Invalid("Sketched mode needs 1..8 explicit landing profiles.");
            foreach(var landing in landings.EnumerateArray())
            {
                Exact(landing,["elevationMm","boundary"]);var z=PlanRules.Number(landing,"elevationMm");var profile=JsonDefaults.Get(landing,"boundary");if(profile.ValueKind!=JsonValueKind.Array||profile.GetArrayLength()<3||profile.GetArrayLength()>128)throw Invalid("Landing boundary needs 3..128 full XYZ vertices.");
                var points=profile.EnumerateArray().Select(OpeningRules.Point).ToArray();OpeningRules.ValidatePolygon(points,true);if(points.Any(p=>Math.Abs(p.Z-z)>0.01))throw Invalid("Landing elevationMm must equal every boundary's explicit absolute Z.");
            }
        }
        else if(op.TryGetProperty("landings",out _))throw Invalid("Explicit landings are only valid for sketched mode; no fields are silently ignored.");
    }
    private static void Exact(JsonElement value,string[] fields){if(value.ValueKind!=JsonValueKind.Object)throw Invalid("Stair run/landing input must be an object.");var names=value.EnumerateObject().Select(p=>p.Name).ToArray();if(names.Length!=fields.Length||names.Distinct().Count()!=fields.Length||fields.Any(field=>!names.Contains(field)))throw Invalid("Stair runs/landings require exactly their explicit geometry and count fields.");}
    internal sealed record Sketch(OpeningPoint[] Left,OpeningPoint[] Right,(OpeningPoint Start,OpeningPoint End)[] Risers,OpeningPoint Start,OpeningPoint End)
    {
        public double Length=>Math.Sqrt(Math.Pow(End.X-Start.X,2)+Math.Pow(End.Y-Start.Y,2));
        public double Station(OpeningPoint p)=>((p.X-Start.X)*(End.X-Start.X)+(p.Y-Start.Y)*(End.Y-Start.Y))/Length;
        public double Lateral(OpeningPoint p)=>(-(p.X-Start.X)*(End.Y-Start.Y)+(p.Y-Start.Y)*(End.X-Start.X))/Length;
        public OpeningPoint[] Footprint()=>Left.Concat(Enumerable.Reverse(Right)).Select(p=>p with {Z=0}).ToArray();
    }
    // Single straight walking line; right and left chains monotonically follow the stair direction.
    // First/last riser form the ends; this version intentionally excludes winders, slanted/curved
    // risers, nonplanar sketches, tread-size variation and ambiguous overlapping boundaries.
    public static Sketch ParseSketch(JsonElement run,double treadMm)
    {
        const double eps=0.01;
        var raw=JsonDefaults.Get(run,"sketch");
        Exact(raw,["leftBoundary","rightBoundary","risers"]);
        OpeningPoint Point(JsonElement p)=>OpeningRules.Point(p);
        var start=Point(JsonDefaults.Get(run,"start"));var end=Point(JsonDefaults.Get(run,"end"));
        OpeningPoint[] Boundary(string field)
        {
            var a=JsonDefaults.Get(raw,field);
            if(a.ValueKind!=JsonValueKind.Array||a.GetArrayLength()<2||a.GetArrayLength()>128)
                throw Invalid("Each sketched run side needs 2..128 points.");
            return a.EnumerateArray().Select(Point).ToArray();
        }
        var list=JsonDefaults.Get(raw,"risers");
        if(list.ValueKind!=JsonValueKind.Array||list.GetArrayLength()<2||list.GetArrayLength()!=Count(run,"risersNumber"))
            throw Invalid("Sketched run requires an ordered explicit line for every riser, including the first and last.");
        var risers=list.EnumerateArray().Select(r=>{Exact(r,["start","end"]);return (Point(JsonDefaults.Get(r,"start")),Point(JsonDefaults.Get(r,"end")));}).ToArray();
        var s=new Sketch(Boundary("leftBoundary"),Boundary("rightBoundary"),risers,start,end);
        if(s.Length<1||Math.Abs(s.Length-(risers.Length-1)*treadMm)>eps)
            throw Invalid("Sketched straight path length must equal (riser count - 1) times tread depth.");
        double Side(OpeningPoint p)=>s.Lateral(p);
        double Along(OpeningPoint p)=>s.Station(p);
        void Plane(OpeningPoint p){if(Math.Abs(p.Z-start.Z)>eps)throw Invalid("All sketch points must have the explicit absolute base Z.");}
        foreach(var (chain,sign) in new[]{(s.Left,1),(s.Right,-1)})
        {
            if(Math.Abs(Along(chain[0]))>eps||Math.Abs(Along(chain[^1])-s.Length)>eps)
                throw Invalid("Each boundary must start and end on the first and last riser station.");
            for(int i=0;i<chain.Length;i++)
            {
                Plane(chain[i]);
                if(sign*Side(chain[i])<=eps)throw Invalid("Boundary must remain strictly on its declared side of the walking path.");
                if(i==0)continue;
                var dx=Along(chain[i])-Along(chain[i-1]);var dy=Side(chain[i])-Side(chain[i-1]);
                if(dx< -eps || Math.Sqrt(dx*dx+dy*dy)<1)throw Invalid("Boundaries must advance monotonically without degenerate edges.");
                if(Math.Abs(dx)>eps&&Math.Abs(dy)>eps)throw Invalid("Only rectilinear sketched stair boundary chains are supported.");
            }
        }
        // Union endpoints into the full planar footprint; reject intersections and overlapping returns.
        OpeningRules.ValidatePolygon(s.Footprint(),true);
        double InsideOffset(OpeningPoint[] chain,double x)
        {
            var hits=new List<double>();
            for(int i=1;i<chain.Length;i++)
            {
                var a=Along(chain[i-1]);var b=Along(chain[i]);
                if(x<a-eps || x>b+eps)continue;
                if(Math.Abs(b-a)<=eps){hits.Add(Math.Abs(Side(chain[i-1])));hits.Add(Math.Abs(Side(chain[i])));}
                else hits.Add(Math.Abs(Side(chain[i])));
            }
            if(hits.Count==0)throw Invalid("Boundary has no unique path-normal intersection at a riser station.");
            // At a step in the side boundary the nearest hit prevents a riser overlapping a boundary.
            return hits.Min();
        }
        for(int i=0;i<risers.Length;i++)
        {
            var (a,b)=risers[i];Plane(a);Plane(b);
            var x=i*treadMm;
            if(Math.Abs(Along(a)-x)>eps||Math.Abs(Along(b)-x)>eps||Math.Abs(Side(a)-InsideOffset(s.Left,x))>eps||Math.Abs(-Side(b)-InsideOffset(s.Right,x))>eps)
                throw Invalid("Each ordered riser must connect left to right exactly once across the path, without boundary overlap.");
        }
        var stations=s.Left.Concat(s.Right).Select(Along).Order().ToArray();
        var minimum=stations.Concat(stations.Zip(stations.Skip(1),(a,b)=>(a+b)/2))
            .Min(x=>InsideOffset(s.Left,x)+InsideOffset(s.Right,x));
        if(Math.Abs(minimum-PlanRules.Number(run,"widthMm"))>eps)throw Invalid("For a sketched run, widthMm is the evidenced minimum clear width, not a uniform native width.");
        return s;
    }
    public static int Count(JsonElement op,string field){var raw=JsonDefaults.Get(op,field);if(raw.ValueKind!=JsonValueKind.Number||!raw.TryGetInt32(out var n)||n<1||n>1000)throw Invalid($"{field} must be an explicit integer in [1,1000].");return n;}
    public static void RequireTreadMinimum(double depthMm, double? minimumMm)
    {
        if (minimumMm is not double minimum || !double.IsFinite(minimum) || minimum < 0)
            throw Invalid("The selected native stair type has no readable minimum tread depth.");
        // Small allowance only for native feet-to-millimeter conversion noise.
        if (!double.IsFinite(depthMm) || depthMm + 0.000001 < minimum)
            throw Invalid(FormattableString.Invariant($"Tread depth {depthMm:0.###} mm is below the selected stair type minimum of {minimum:0.###} mm."));
    }

    public static double OffsetMm(JsonElement op,string field)
    {
        if(!op.TryGetProperty(field,out var raw))return 0;
        if(raw.ValueKind!=JsonValueKind.Number || !raw.TryGetDouble(out var value) || !double.IsFinite(value) || Math.Abs(value)>1e8)
            throw Invalid($"{field} must be finite signed millimeters within the project coordinate range.");
        return value;
    }
    public static (double Base,double Top) Elevations(JsonElement op,double baseLevelMm,double topLevelMm)
    {
        double b=baseLevelMm+OffsetMm(op,"baseOffsetMm"), t=topLevelMm+OffsetMm(op,"topOffsetMm");
        if(!double.IsFinite(b)||!double.IsFinite(t)||topLevelMm<=baseLevelMm||t<=b)throw Invalid("Levels and offset stair elevations must both ascend.");
        return (b,t);
    }
    public static void RequireNativeMm(double actual,double expected,string field,double tolerance)
    {
        if(!double.IsFinite(actual)||!double.IsFinite(expected)||!double.IsFinite(tolerance)||tolerance<=0||Math.Abs(actual-expected)>Math.Min(0.01,tolerance))
            throw Invalid($"Native {field} differs from its reviewed stair value ({actual} vs {expected} mm).");
    }
    public static void VerifyRunElevations(JsonElement op,double baseLevelMm,double topLevelMm)
    {
        var (baseMm,topMm)=Elevations(op,baseLevelMm,topLevelMm);
        var riser=(topMm-baseMm)/Count(op,"desiredRisersNumber");int index=0;
        foreach(var run in JsonDefaults.Array(op,"runs")){var requested=OpeningRules.Point(JsonDefaults.Get(run,"start")).Z;var expected=baseMm+index*riser;if(Math.Abs(requested-expected)>PlanRules.Number(op,"geometryToleranceMm"))throw Invalid("Each run's absolute start Z must match the explicit preceding riser counts and selected base/top elevations.");index+=Count(run,"risersNumber");}
        if(JsonDefaults.String(op,"landingMode")=="sketched")foreach(var landing in JsonDefaults.Array(op,"landings")){var z=PlanRules.Number(landing,"elevationMm");var steps=(z-baseMm)/riser;if(z<=baseMm||z>=topMm||Math.Abs(steps-Math.Round(steps))*riser>PlanRules.Number(op,"geometryToleranceMm"))throw Invalid("Explicit landing elevation must be strictly inside the selected levels and align with the reviewed riser grid.");}
    }
}
