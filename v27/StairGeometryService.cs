using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
namespace RevitAutoV27;
internal static class StairGeometryService
{
    private static BridgeException Invalid(string message)=>new("invalid_stair",message);
    private static double Mm(double value)=>UnitUtils.ConvertToInternalUnits(value,UnitTypeId.Millimeters);
    private static double ToMm(double value)=>JsonDefaults.InternalToMm(value);
    private static T Existing<T>(Document doc,JsonElement op,string field)where T:Element=>doc.GetElement(new ElementId(JsonDefaults.Int64(op,field)??throw Invalid($"Missing {field}.")))as T??throw Invalid($"{field} is not an existing {typeof(T).Name} in the current document.");
    private static double? MinimumTreadDepthMm(StairsType type)
    {
        // Revit 2027 project StairsType exposes this as STAIRS_ATTR_MINIMUM_TREAD_DEPTH.
        var minimum = type.get_Parameter(BuiltInParameter.STAIRS_ATTR_MINIMUM_TREAD_DEPTH);
        return minimum is { StorageType: StorageType.Double, HasValue: true } ? ToMm(minimum.AsDouble()) : null;
    }

    private static readonly (string Field,BuiltInParameter Id)[] OffsetParameters =
        [("baseOffsetMm",BuiltInParameter.STAIRS_BASE_OFFSET),("topOffsetMm",BuiltInParameter.STAIRS_TOP_OFFSET)];
    private static void StairOffsets(Stairs stair,JsonElement op,bool write)
    {
        foreach(var (field,id) in OffsetParameters)
        {
            var expected=StairRules.OffsetMm(op,field);
            var p=stair.get_Parameter(id);
            // A legacy plan without this field is still checked against the native absolute elevation.
            if(p is null && !op.TryGetProperty(field,out _)) continue;
            if(p is not { StorageType:StorageType.Double,HasValue:true })throw Invalid($"Cannot read native {field}.");
            if(write && Math.Abs(ToMm(p.AsDouble())-expected)>0.000001 && (p.IsReadOnly || !p.Set(Mm(expected))))
                throw Invalid($"Could not set native {field}.");
            StairRules.RequireNativeMm(ToMm(p.AsDouble()),expected,field,PlanRules.Number(op,"geometryToleranceMm"));
        }
    }
    public static void Validate(Document doc,JsonElement op)
    {
        StairRules.Validate(op);var bottom=Existing<Level>(doc,op,"baseLevelId");var top=Existing<Level>(doc,op,"topLevelId");var type=Existing<StairsType>(doc,op,"stairTypeId");
        StairRules.RequireTreadMinimum(PlanRules.Number(op,"treadDepthMm"), MinimumTreadDepthMm(type));
        if(doc.GetElement(type.RunType) is not StairsRunType)throw Invalid("The reviewed stairs type does not define a usable native run type.");
        if(JsonDefaults.String(op,"landingMode")!="none"&&doc.GetElement(type.LandingType) is not StairsLandingType)throw Invalid("The reviewed stairs type does not define a usable native landing type.");
        StairRules.VerifyRunElevations(op,ToMm(bottom.ProjectElevation),ToMm(top.ProjectElevation));
        foreach(var run in JsonDefaults.Array(op,"runs")){var a=OpeningRules.Point(JsonDefaults.Get(run,"start"));var b=OpeningRules.Point(JsonDefaults.Get(run,"end"));if(Mm(Math.Sqrt((a.X-b.X)*(a.X-b.X)+(a.Y-b.Y)*(a.Y-b.Y)))<doc.Application.ShortCurveTolerance)throw Invalid("Straight run path is shorter than native ShortCurveTolerance.");}
        if(JsonDefaults.String(op,"landingMode")=="sketched")foreach(var landing in JsonDefaults.Array(op,"landings"))LandingLoop(doc,landing);
    }
    public static void Configure(Document doc,ElementId stairId,JsonElement op)
    {
        var stair=doc.GetElement(stairId)as Stairs??throw Invalid("No native stair exists inside the active edit scope.");var requested=new ElementId(JsonDefaults.Int64(op,"stairTypeId")!.Value);
        if(stair.GetTypeId()!=requested){var replacement=stair.ChangeTypeId(requested);if(replacement!=ElementId.InvalidElementId&&replacement!=stairId)throw Invalid("Changing to the selected type replaced the scope target; refuse rather than adopting an unverified stair.");}
        stair=doc.GetElement(stairId)as Stairs??throw Invalid("The configured stair is not readable.");
        if(stair.GetTypeId()!=requested)throw Invalid("The selected stair type was not applied before generating components.");
        StairOffsets(stair,op,true); doc.Regenerate();
        stair.DesiredRisersNumber=StairRules.Count(op,"desiredRisersNumber");stair.ActualTreadDepth=Mm(PlanRules.Number(op,"treadDepthMm"));doc.Regenerate();
        if(stair.DesiredRisersNumber!=StairRules.Count(op,"desiredRisersNumber")||Math.Abs(ToMm(stair.ActualTreadDepth)-PlanRules.Number(op,"treadDepthMm"))>PlanRules.Number(op,"geometryToleranceMm"))throw Invalid("Native stair riser/tread configuration differs from the reviewed values.");
        var bottom=Existing<Level>(doc,op,"baseLevelId");
        StairOffsets(stair,op,false);
        StairRules.RequireNativeMm(ToMm(stair.BaseElevation),ToMm(bottom.ProjectElevation)+StairRules.OffsetMm(op,"baseOffsetMm"),"baseElevationMm",PlanRules.Number(op,"geometryToleranceMm"));
    }
    public static StairsRun CreateSketchedRun(Document doc,ElementId stairId,JsonElement op,JsonElement request)
    {
        var sketch=StairRules.ParseSketch(request,PlanRules.Number(op,"treadDepthMm"));
        // Sketch curves are planar XY; the native method separately receives the elevation
        // relative to the stair base (not the project absolute Z or shared-coordinate elevation).
        XYZ P(OpeningPoint p)=>new(Mm(p.X),Mm(p.Y),0);
        Curve Edge(OpeningPoint a,OpeningPoint b)
        {
            if(P(a).DistanceTo(P(b))<doc.Application.ShortCurveTolerance)throw Invalid("Sketch edge below native short-curve tolerance.");
            return Line.CreateBound(P(a),P(b));
        }
        List<Curve> Chain(OpeningPoint[] p)=>p.Zip(p.Skip(1),Edge).ToList();
        var boundary=Chain(sketch.Left);boundary.AddRange(Chain(sketch.Right));
        var risers=sketch.Risers.Select(r=>Edge(r.Start,r.End)).ToList();
        var stair=(Stairs)doc.GetElement(stairId);
        return StairsRun.CreateSketchedRun(doc,stairId,Mm(sketch.Start.Z)-stair.BaseElevation,boundary,risers,[Edge(sketch.Start,sketch.End)]);
    }
    private static void VerifySketch(StairsRun run,Stairs stair,JsonElement op,JsonElement request)
    {
        var sketch=StairRules.ParseSketch(request,PlanRules.Number(op,"treadDepthMm"));
        var tolerance=Math.Min(PlanRules.Number(op,"geometryToleranceMm"),1d);
        if(run.StairsRunStyle!=StairsRunStyle.Sketched||!run.BeginsWithRiser||!run.EndsWithRiser||run.ActualTreadsNumber!=sketch.Risers.Length-1)
            throw Invalid("Native run style or first/last riser and tread count differ from the reviewed sketch.");
        var native=run.GetFootprintBoundary().ToArray();
        if(native.Any(c=>c is not Line))throw Invalid("Native sketched run footprint has an unreviewed curved edge.");
        var actual=OpeningRules.SimplifyCollinearLoop(native.Select(c=>(PlanPoint(c.GetEndPoint(0)),PlanPoint(c.GetEndPoint(1)))).ToArray(),tolerance);
        var footprint=sketch.Footprint();
        var expectedEdges=OpeningRules.SimplifyCollinearLoop(footprint.Select((p,i)=>(p,footprint[(i+1)%footprint.Length])).ToArray(),tolerance);
        if(!OpeningRules.EdgesMatch(expectedEdges.Select(e=>e.Start).ToArray(),actual,tolerance))
            throw Invalid("Native sketched run footprint differs from the reviewed side chains and end widths.");
        // There is no native StairsRun.GetRisers method. Check actual planar riser faces at
        // each explicit station and height; absent, joined-away or unrecognizable evidence blocks.
        var faces=new List<(double MinStation,double MaxStation,double MinSide,double MaxSide,double MinZ,double MaxZ)>();
        void Collect(GeometryElement g)
        {
            foreach(var obj in g)
            {
                if(obj is GeometryInstance gi){Collect(gi.GetInstanceGeometry());continue;}
                if(obj is not Solid solid||solid.Volume<=0)continue;
                foreach(Face face in solid.Faces)
                {
                    if(face is not PlanarFace pf||Math.Abs(pf.FaceNormal.Z)>0.001)continue;
                    var mesh=face.Triangulate();var points=mesh.Vertices.Select(v=>new OpeningPoint(ToMm(v.X),ToMm(v.Y),ToMm(v.Z))).ToArray();
                    if(points.Length<3)continue;
                    faces.Add((points.Min(sketch.Station),points.Max(sketch.Station),points.Min(sketch.Lateral),points.Max(sketch.Lateral),points.Min(p=>p.Z),points.Max(p=>p.Z)));
                }
            }
        }
        using var geomOpts=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var geometry=run.get_Geometry(geomOpts);
        if(geometry is null)throw Invalid("Native sketched run has no readable solid.");
        Collect(geometry);
        var height=ToMm(stair.ActualRiserHeight);
        for(int i=0;i<sketch.Risers.Length;i++)
        {
            var (a,b)=sketch.Risers[i];double station=sketch.Station(a),left=sketch.Lateral(a),right=sketch.Lateral(b),z=sketch.Start.Z+(i+1)*height;
            if(!faces.Any(f=>Math.Abs(f.MinStation-station)<=tolerance&&Math.Abs(f.MaxStation-station)<=tolerance&&Math.Abs(f.MinSide-right)<=tolerance&&Math.Abs(f.MaxSide-left)<=tolerance&&Math.Abs(f.MaxZ-z)<=tolerance&&f.MinZ<=z-height+tolerance))
                throw Invalid($"Cannot verify actual native sketched riser face {i+1} at the reviewed station, clear width and elevation.");
        }
    }
    public static CurveLoop LandingLoop(Document doc,JsonElement landing)
    {
        var points=JsonDefaults.Array(landing,"boundary").Select(p=>{var v=OpeningRules.Point(p);return new XYZ(Mm(v.X),Mm(v.Y),Mm(v.Z));}).ToArray();var loop=new CurveLoop();
        for(int i=0;i<points.Length;i++){if(points[i].DistanceTo(points[(i+1)%points.Length])<doc.Application.ShortCurveTolerance)throw Invalid("Landing edge is shorter than native ShortCurveTolerance.");loop.Append(Line.CreateBound(points[i],points[(i+1)%points.Length]));}
        return loop;
    }
    public static long[] CreateSketchedLandings(Document doc,ElementId stairId,JsonElement op,CancellationToken cancellation)
    {
        var stair=(Stairs)doc.GetElement(stairId);var ids=new List<long>();
        foreach(var landing in JsonDefaults.Array(op,"landings")){cancellation.ThrowIfCancellationRequested();ids.Add(StairsLanding.CreateSketchedLanding(doc,stairId,LandingLoop(doc,landing),Mm(PlanRules.Number(landing,"elevationMm"))-stair.BaseElevation).Id.Value);}
        return ids.ToArray();
    }
    public static object Preview(Document doc,JsonElement op)
    {
        Validate(doc,op);var type=Existing<StairsType>(doc,op,"stairTypeId");var bottom=Existing<Level>(doc,op,"baseLevelId");var top=Existing<Level>(doc,op,"topLevelId");
        var (baseMm,topMm)=StairRules.Elevations(op,ToMm(bottom.ProjectElevation),ToMm(top.ProjectElevation));
        return new{baseOffsetMm=StairRules.OffsetMm(op,"baseOffsetMm"),topOffsetMm=StairRules.OffsetMm(op,"topOffsetMm"),baseElevationMm=baseMm,topElevationMm=topMm,stairTypeId=type.Id.Value,stairTypeName=type.Name,nativeRunTypeId=type.RunType.Value,nativeLandingTypeId=type.LandingType.Value,desiredRisersNumber=StairRules.Count(op,"desiredRisersNumber"),treadDepthMm=PlanRules.Number(op,"treadDepthMm"),minimumTreadDepthMm=MinimumTreadDepthMm(type),requestedRiserHeightMm=(topMm-baseMm)/StairRules.Count(op,"desiredRisersNumber"),landingMode=JsonDefaults.String(op,"landingMode"),typeMutated=false,
            note="The native scope initially creates a default empty stair, but the instance must be rebound to the reviewed type before any component creation. Type-defined supports/railings may be generated; inspect native change receipts. No guessed engineering standard.",nativeGeometryVerified=false,engineeringComplianceVerified=false};
    }
    private static OpeningPoint PlanPoint(XYZ point)=>new(ToMm(point.X),ToMm(point.Y),0);
    private static object ProjectedPoint(XYZ point)=>new{xMm=ToMm(point.X),yMm=ToMm(point.Y)};
    public static void Verify(Document doc,Stairs stair,JsonElement op,long[] runIds,long[] landingIds)
    {
        var tolerance=PlanRules.Number(op,"geometryToleranceMm");var expectedType=Existing<StairsType>(doc,op,"stairTypeId");
        StairRules.RequireTreadMinimum(ToMm(stair.ActualTreadDepth), MinimumTreadDepthMm(expectedType));
        if(stair.GetTypeId()!=expectedType.Id||stair.DesiredRisersNumber!=StairRules.Count(op,"desiredRisersNumber")||Math.Abs(ToMm(stair.ActualTreadDepth)-PlanRules.Number(op,"treadDepthMm"))>tolerance)throw Invalid("Native stair type/riser/tread readback differs from the approved values.");
        var (baseMm,topMm)=StairRules.Elevations(op,ToMm(Existing<Level>(doc,op,"baseLevelId").ProjectElevation),ToMm(Existing<Level>(doc,op,"topLevelId").ProjectElevation));
        StairOffsets(stair,op,false);
        StairRules.RequireNativeMm(ToMm(stair.BaseElevation),baseMm,"baseElevationMm",tolerance);
        StairRules.RequireNativeMm(ToMm(stair.TopElevation),topMm,"topElevationMm",tolerance);
        var requests=JsonDefaults.Array(op,"runs").ToArray();if(runIds.Length!=requests.Length||!stair.GetStairsRuns().Select(id=>id.Value).Order().SequenceEqual(runIds.Order()))throw Invalid("Native stair run set differs from the planned component set.");
        for(int i=0;i<runIds.Length;i++)
        {
            var run=doc.GetElement(new ElementId(runIds[i]))as StairsRun??throw Invalid("A created run is unreadable.");var request=requests[i];var point=OpeningRules.Point(JsonDefaults.Get(request,"start"));
            if(run.GetTypeId()!=expectedType.RunType||run.ActualRisersNumber!=StairRules.Count(request,"risersNumber")||(!request.TryGetProperty("sketch",out _)&&Math.Abs(ToMm(run.ActualRunWidth)-PlanRules.Number(request,"widthMm"))>tolerance)||Math.Abs(ToMm(stair.BaseElevation+run.BaseElevation)-point.Z)>tolerance)throw Invalid($"Native run {i+1} type/count/width/base differs; do not silently accept native rounding.");
            if(request.TryGetProperty("sketch",out _))VerifySketch(run,stair,op,request);
            var expectedHeight=StairRules.Count(request,"risersNumber")*stair.ActualRiserHeight;if(Math.Abs(ToMm(run.TopElevation-run.BaseElevation-expectedHeight))>tolerance)throw Invalid("Native run top elevation does not match its reviewed riser count.");
            var path=run.GetStairsPath().ToArray();var end=OpeningRules.Point(JsonDefaults.Get(request,"end"));var a=new OpeningPoint(point.X,point.Y,0);var b=new OpeningPoint(end.X,end.Y,0);
            if(path.Length!=1||path[0] is not Line||!OpeningRules.EdgesMatch([a,b],[(PlanPoint(path[0].GetEndPoint(0)),PlanPoint(path[0].GetEndPoint(1))),(PlanPoint(path[0].GetEndPoint(1)),PlanPoint(path[0].GetEndPoint(0)))],tolerance))throw Invalid("Native straight path was shortened or changed beyond the reviewed tolerance.");
        }
        if(stair.ActualRisersNumber!=StairRules.Count(op,"desiredRisersNumber"))throw Invalid("Native stair actual riser total does not match the approved total.");
        var landings=stair.GetStairsLandings().Select(id=>(StairsLanding)doc.GetElement(id)).ToList();var mode=JsonDefaults.String(op,"landingMode");
        if(!landings.Select(landing=>landing.Id.Value).Order().SequenceEqual(landingIds.Order()))throw Invalid("Native platform set differs from the actual reviewed-mode creation results.");
        if(mode=="none"&&landings.Count!=0)throw Invalid("Native landings were generated although none was requested.");
        if(mode=="automaticBetweenRuns"&&landings.Count==0)throw Invalid("Requested automatic landings are absent.");
        if(landings.Any(landing=>landing.GetTypeId()!=expectedType.LandingType))throw Invalid("Native landing type differs from the reviewed stair type definition.");
        if(mode=="sketched")
        {
            var requested=JsonDefaults.Array(op,"landings").ToArray();if(landings.Count!=requested.Length)throw Invalid("Native landing set differs from the explicit sketched profiles.");
            foreach(var profile in requested)
            {
                var expected=JsonDefaults.Array(profile,"boundary").Select(p=>{var point=OpeningRules.Point(p);return new OpeningPoint(point.X,point.Y,0);}).ToArray();var match=landings.FindIndex(landing=>Math.Abs(ToMm(stair.BaseElevation+landing.BaseElevation)-PlanRules.Number(profile,"elevationMm"))<=tolerance&&OpeningRules.EdgesMatch(expected,OpeningRules.SimplifyCollinearLoop(landing.GetFootprintBoundary().Select(curve=>(PlanPoint(curve.GetEndPoint(0)),PlanPoint(curve.GetEndPoint(1)))).ToArray(),tolerance),tolerance));
                if(match<0)throw Invalid("Native sketched landing elevation or boundary differs from the approved profile.");landings.RemoveAt(match);
            }
        }
    }
    private static double? NativeOffsetMm(Stairs stair,BuiltInParameter id)=>stair.get_Parameter(id) is { StorageType:StorageType.Double, HasValue:true } p ? ToMm(p.AsDouble()) : null;
    public static object Snapshot(Document doc,Stairs stair)
    {
        var runs=stair.GetStairsRuns().Select(id=>(StairsRun)doc.GetElement(id)).Select(run=>new{runId=run.Id.Value,typeId=run.GetTypeId().Value,actualRisersNumber=run.ActualRisersNumber,widthMm=ToMm(run.ActualRunWidth),nativeRunStyle=run.StairsRunStyle.ToString(),actualTreadsNumber=run.ActualTreadsNumber,beginsWithRiser=run.BeginsWithRiser,endsWithRiser=run.EndsWithRiser,projectedFootprint=run.GetFootprintBoundary().Select(curve=>new{start=ProjectedPoint(curve.GetEndPoint(0)),end=ProjectedPoint(curve.GetEndPoint(1))}).ToArray(),baseElevationMm=ToMm(stair.BaseElevation+run.BaseElevation),topElevationMm=ToMm(stair.BaseElevation+run.TopElevation),projectedStairPath=run.GetStairsPath().Select(curve=>new{start=ProjectedPoint(curve.GetEndPoint(0)),end=ProjectedPoint(curve.GetEndPoint(1)),zEvidence="XY projection only; actual run elevations are reported separately"}).ToArray()}).ToArray();
        var landings=stair.GetStairsLandings().Select(id=>(StairsLanding)doc.GetElement(id)).Select(landing=>new{landingId=landing.Id.Value,typeId=landing.GetTypeId().Value,elevationMm=ToMm(stair.BaseElevation+landing.BaseElevation),projectedFootprint=landing.GetFootprintBoundary().Select(curve=>new{start=ProjectedPoint(curve.GetEndPoint(0)),end=ProjectedPoint(curve.GetEndPoint(1))}).ToArray()}).ToArray();
        return NativeReadSnapshot.Freeze(new{stairId=stair.Id.Value,stairTypeId=stair.GetTypeId().Value,baseElevationMm=ToMm(stair.BaseElevation),topElevationMm=ToMm(stair.TopElevation),baseOffsetMm=NativeOffsetMm(stair,BuiltInParameter.STAIRS_BASE_OFFSET),topOffsetMm=NativeOffsetMm(stair,BuiltInParameter.STAIRS_TOP_OFFSET),desiredRisersNumber=stair.DesiredRisersNumber,actualRisersNumber=stair.ActualRisersNumber,treadDepthMm=ToMm(stair.ActualTreadDepth),riserHeightMm=ToMm(stair.ActualRiserHeight),runs,landings,supportIds=stair.GetStairsSupports().Select(id=>id.Value).ToArray(),associatedRailingIds=stair.GetAssociatedRailings().Select(id=>id.Value).ToArray(),engineeringComplianceVerified=false});
    }
}
