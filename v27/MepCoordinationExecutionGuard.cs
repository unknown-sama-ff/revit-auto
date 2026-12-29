using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Structure;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using System.Text.Json;
namespace RevitAutoV27;

internal static class MepCoordinationExecutionGuard
{
    const double Mm=304.8;
    static BuiltInCategory[] Checked => new List<BuiltInCategory> {
        BuiltInCategory.OST_PipeCurves,BuiltInCategory.OST_PipeFitting,BuiltInCategory.OST_PipeAccessory,
        BuiltInCategory.OST_DuctCurves,BuiltInCategory.OST_DuctFitting,BuiltInCategory.OST_DuctAccessory,BuiltInCategory.OST_DuctTerminal,
        BuiltInCategory.OST_CableTray,BuiltInCategory.OST_CableTrayFitting,BuiltInCategory.OST_Conduit,BuiltInCategory.OST_ConduitFitting,
        BuiltInCategory.OST_MechanicalEquipment,BuiltInCategory.OST_PlumbingFixtures,BuiltInCategory.OST_Sprinklers,
        BuiltInCategory.OST_GenericModel,BuiltInCategory.OST_StructuralFraming,BuiltInCategory.OST_StructuralColumns,
        BuiltInCategory.OST_Columns,BuiltInCategory.OST_Walls,BuiltInCategory.OST_Floors,BuiltInCategory.OST_StructuralFoundation,
        BuiltInCategory.OST_PipeInsulations,BuiltInCategory.OST_DuctInsulations,
        BuiltInCategory.OST_Ceilings,BuiltInCategory.OST_ElectricalEquipment,BuiltInCategory.OST_LightingFixtures,BuiltInCategory.OST_FireAlarmDevices }.ToArray();
    static BuiltInCategory[] WallDeviceChecked => Checked.Concat(new List<BuiltInCategory> { BuiltInCategory.OST_Doors, BuiltInCategory.OST_Windows }).ToArray();
    static IEnumerable<Solid> Solids(GeometryElement geometry){
        foreach(var o in geometry){if(o is Solid s && s.Faces.Size>0 && s.Volume>1e-10) yield return s;
            if(o is GeometryInstance i) foreach(var child in Solids(i.GetInstanceGeometry())) yield return child;}
    }
    static IEnumerable<XYZ> Corners(BoundingBoxXYZ box){
        foreach(var x in new[]{box.Min.X,box.Max.X})foreach(var y in new[]{box.Min.Y,box.Max.Y})
        foreach(var z in new[]{box.Min.Z,box.Max.Z}) yield return box.Transform.OfPoint(new XYZ(x,y,z));
    }
    static Outline Bounds(IEnumerable<XYZ> points){var a=points.ToArray();return new Outline(
        new XYZ(a.Min(p=>p.X),a.Min(p=>p.Y),a.Min(p=>p.Z)),new XYZ(a.Max(p=>p.X),a.Max(p=>p.Y),a.Max(p=>p.Z)));}
    internal sealed record WallTransfer(string Registration, ElementId LinkId, ElementId WallId, string WallUniqueId, XYZ OriginalCenter, double OriginalLength);
    internal static WallTransfer? ReadWallTransfer(Document doc,JsonElement operation)
    {
        if(!operation.TryGetProperty("wallRegistration",out var value)) return null;
        var linkId=new ElementId(operation.GetProperty("wallLinkId").GetInt64());
        var wallId=new ElementId(operation.GetProperty("wallElementId").GetInt64());
        var source=doc.GetElement(new ElementId(operation.GetProperty("elementId").GetInt64()));
        if(source?.Location is not LocationCurve {Curve:Line axis}) throw new InvalidOperationException("wall_transfer_requires_straight_axis");
        var (wall,center,length)=Crossing(doc,linkId,wallId,axis);
        return new(value.GetString()!,linkId,wallId,wall.UniqueId,center,length);
    }

    private static (Wall wall,XYZ center,double length) Crossing(Document doc,ElementId linkId,ElementId wallId,Line axis)
    {
        if(doc.GetElement(linkId) is not RevitLinkInstance link ||
           link.GetLinkDocument()?.GetElement(wallId) is not Wall wall || wall.WallType.Kind!=WallKind.Basic ||
           wall.StructuralUsage!=StructuralWallUsage.NonBearing || wall.Width*Mm>250 ||
           wall.get_Parameter(BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT)?.AsInteger()!=0)
            throw new InvalidOperationException("wall_transfer_not_verified_non_structural_wall");
        var frame=link.GetTotalTransform();
        using var local=axis.CreateTransformed(frame.Inverse);
        using var geomOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
        using var geometry = wall.get_Geometry(geomOpts);
        using var settings=new SolidCurveIntersectionOptions();
        var hits=new List<(XYZ first,XYZ last)>();
        foreach(var solid in Solids(geometry)){
            using var trace=solid.IntersectWithCurve(local,settings);
            for(int i=0;i<trace.SegmentCount;i++){
                using var line=trace.GetCurveSegment(i);
                hits.Add((frame.OfPoint(line.GetEndPoint(0)),frame.OfPoint(line.GetEndPoint(1))));
            }
        }
        if(hits.Count!=1) throw new InvalidOperationException("wall_transfer_missing_or_ambiguous_crossing");
        var (a,b)=hits[0]; var start=axis.GetEndPoint(0); var end=axis.GetEndPoint(1);
        if(new[]{a,b}.Any(p=>Math.Min(p.DistanceTo(start),p.DistanceTo(end))*Mm<1) ||
           a.DistanceTo(b)>wall.Width*1.5 || a.DistanceTo(b)<wall.Width-0.1/Mm)
            throw new InvalidOperationException("wall_transfer_requires_full_perpendicular_crossing");
        return(wall,(a+b)/2,a.DistanceTo(b));
    }
    static double[] BoxMm(Outline a)=>[a.MinimumPoint.X*Mm,a.MinimumPoint.Y*Mm,a.MinimumPoint.Z*Mm,
        a.MaximumPoint.X*Mm,a.MaximumPoint.Y*Mm,a.MaximumPoint.Z*Mm];
    static double[] SprinklerEnvelopeMm(FamilyInstance instance)
    {
        var points=new List<XYZ>();bool physical=false;
        void Visit(GeometryElement geometry){
            foreach(var o in geometry){
                if(o is Solid s && s.Faces.Size>0){
                    using var box=s.GetBoundingBox();
                    points.AddRange(Corners(box));physical|=s.Volume>1e-10;
                }else if(o is GeometryInstance gi){
                    using var nested=gi.GetInstanceGeometry();Visit(nested);
                }else if(o is Mesh mesh)points.AddRange(mesh.Vertices);
                else if(o is not (Solid or Curve or PolyLine or Autodesk.Revit.DB.Point))
                    throw new InvalidOperationException("unverified_sprinkler_geometry");
            }
        }
        using var options=new Options {DetailLevel=ViewDetailLevel.Fine,IncludeNonVisibleObjects=true};
        using var geo=instance.get_Geometry(options)??throw new InvalidOperationException("missing_sprinkler_geometry");
        Visit(geo);
        if(!physical)throw new InvalidOperationException("missing_sprinkler_solid");
        using var bounds=Bounds(points);return BoxMm(bounds);
    }
    internal static void RequireTraySprinklerSpacing(Document doc,IEnumerable<ElementId> ids,double marginMm,List<object>? physicalWitnesses=null)
    {
        using var source = new FilteredElementCollector(doc);
        var stock = source.OfCategory(BuiltInCategory.OST_Sprinklers).WhereElementIsNotElementType().Select(e=>{
            var bbox=e.get_BoundingBox(null)??throw new BridgeException("tray_sprinkler_clearance_unknown","Sprinkler body has no native extent: "+e.Id.Value);
            return (e.Id,Bounds(Corners(bbox)));
        }).ToArray();
        try {
            foreach(var id in ids)
            {
                var e=doc.GetElement(id);
                if(e?.Category?.BuiltInCategory is not (BuiltInCategory.OST_CableTray or BuiltInCategory.OST_CableTrayFitting))continue;
                using var bbox=e.get_BoundingBox(null)??throw new BridgeException("tray_sprinkler_clearance_unknown","Tray body lacks native bounds.");
                using var a=Bounds(Corners(bbox));
                foreach(var (head,b) in stock)
                    if(a.Intersects(b,marginMm/Mm)){
                        if(physicalWitnesses!=null&&doc.GetElement(head) is FamilyInstance sprinkler&&marginMm>=50){
                            var body=SprinklerEnvelopeMm(sprinkler);var tray=BoxMm(a);
                            var gap=MepCoordinationExecutionRules.ConservativeAxisSeparationMm(body,tray);
                            var proof=new{sprinklerId=head.Value,trayId=id.Value,marginMm,lowerBoundMm=gap,
                                sprinklerModelBoxMm=BoxMm(b),sprinklerSolidBoxMm=body,trayBoxMm=tray,hydraulicCoverageVerified=false};
                            if(gap>=marginMm){physicalWitnesses.Add(proof);continue;}
                            throw new BridgeException("tray_sprinkler_clearance_hold","Solid envelope sprinkler spacing not proven.",proof);
                        }
                        throw new BridgeException("tray_sprinkler_clearance_hold",$"Conservative sprinkler coordination space could not be proven: tray {id.Value}, sprinkler {head.Value}, margin {marginMm} mm.");
                    }
            }
        } finally {foreach(var (_,b) in stock)b.Dispose();}
    }
    internal static object Verify(Document doc,IEnumerable<ElementId> affectedIds,double minClearanceMm,WallTransfer? crossing=null,ElementId? middleId=null,string? deviceRole=null,MepPenetrationSleevesRules.VerifiedTrayWallPair? verifiedTrayWall=null,IReadOnlyList<MepPenetrationSleevesRules.VerifiedTrayWallPair>? verifiedPipeWalls=null,IReadOnlyList<TrayRegisteredPartitionService.Verified>? registeredPartitions=null,IReadOnlySet<long>? verifiedPipeFittingWrapIds=null){
        if(!double.IsFinite(minClearanceMm)||minClearanceMm<2200||doc.GetWarnings().Count!=0)throw new InvalidOperationException("quality_guard_warning_or_invalid_clearance");
        var ids=affectedIds.Distinct().ToArray();if(ids.Length==0)throw new InvalidOperationException("quality_guard_empty");
        var contexts=new List<(Document d,Transform t,long link)>{(doc,Transform.Identity,0)};
        using (var _fec = new FilteredElementCollector(doc))
        foreach(RevitLinkInstance l in _fec.OfClass(typeof(RevitLinkInstance))) {
            var d=l.GetLinkDocument();if(d!=null)contexts.Add((d,l.GetTotalTransform(),l.Id.Value));}
        if(crossing is not null){
            if(middleId is null || !ids.Contains(middleId) || doc.GetElement(middleId)?.Location is not LocationCurve {Curve:Line shifted})
                throw new InvalidOperationException("wall_transfer_bad_replacement");
            var (wall,center,length)=Crossing(doc,crossing.LinkId,crossing.WallId,shifted);
            var drift=center-crossing.OriginalCenter;
            if(wall.UniqueId!=crossing.WallUniqueId || Math.Sqrt(drift.X*drift.X+drift.Y*drift.Y)*Mm>0.1 || Math.Abs(drift.Z)*Mm>300.01 ||
               Math.Abs(length-crossing.OriginalLength)*Mm>0.1)
                throw new InvalidOperationException("wall_transfer_registration_station_changed");
        }
        using var opts=new Options{DetailLevel=ViewDetailLevel.Fine};
        double min=double.PositiveInfinity; int sampleCount=0;
        foreach(var id in ids){
            var e=doc.GetElement(id)??throw new InvalidOperationException("affected_element_missing");
            var connectors=e is MEPCurve c?c.ConnectorManager:(e as FamilyInstance)?.MEPModel?.ConnectorManager;
            ElementId? insulationHost = e is PipeInsulation or DuctInsulation ? ((InsulationLiningBase)e).HostElementId : null;
            if(insulationHost is not null && doc.GetElement(insulationHost) is not MEPCurve){
                // Narrow exception for insulation that the route gate proved is attached to a newly created native pipe fitting.
                // It remains an affected solid, with its own clearance samples and all collisions except its own host.
                if(e is not PipeInsulation || verifiedPipeFittingWrapIds?.Contains(id.Value)!=true ||
                    !ids.Contains(insulationHost) || doc.GetElement(insulationHost) is not FamilyInstance fitting ||
                    fitting.Category?.BuiltInCategory!=BuiltInCategory.OST_PipeFitting ||
                    !InsulationLiningBase.GetInsulationIds(doc,insulationHost).Contains(id))
                    throw new InvalidOperationException($"insulation_host_not_verified:{id.Value}:{insulationHost.Value}");
            }
            if(connectors==null && insulationHost==null && deviceRole==null && id.Value!=verifiedTrayWall?.SleeveId && verifiedPipeWalls?.Any(pair=>pair.SleeveId==id.Value)!=true)throw new InvalidOperationException("affected_connectors_unknown");
            foreach(Connector port in connectors?.Connectors.Cast<Connector>() ?? Enumerable.Empty<Connector>()){if(port.ConnectorType!=ConnectorType.End && port.ConnectorType!=ConnectorType.Curve)continue;
                foreach(Connector other in port.AllRefs){if(other.Owner.Id==id||other.ConnectorType==ConnectorType.Logical)continue;
                    if(!port.IsConnectedTo(other)||!other.IsConnectedTo(port))throw new InvalidOperationException("one_way_connector:"+id.Value);}}
            var bb=e.get_BoundingBox(null)??throw new InvalidOperationException("missing_geometry_bounds");
            using var world=Bounds(Corners(bb));var lo=world.MinimumPoint;var hi=world.MaximumPoint;
            var own=Solids(e.get_Geometry(opts)).ToArray();if(own.Length==0)throw new InvalidOperationException("missing_geometry_solids");
            // Fine grid over the entire conservative footprint, not just endpoints.
            int nx=Math.Max(1,(int)Math.Ceiling((hi.X-lo.X)*Mm/500)),ny=Math.Max(1,(int)Math.Ceiling((hi.Y-lo.Y)*Mm/500));
            if((long)nx*ny>10000)throw new InvalidOperationException("quality_guard_sample_limit");
            var points=(from i in Enumerable.Range(0,nx+1) from j in Enumerable.Range(0,ny+1) select new XYZ(lo.X+(hi.X-lo.X)*i/nx,lo.Y+(hi.Y-lo.Y)*j/ny,lo.Z)).ToArray();
            var tops=Enumerable.Repeat(double.NegativeInfinity,points.Length).ToArray();
            foreach(var ctx in contexts){
                var inv=ctx.t.Inverse;
                var corners=Corners(bb).ToArray();using var search=Bounds(corners.Concat(corners.Select(p=>p-XYZ.BasisZ*50)).Select(inv.OfPoint));
                using var near=new BoundingBoxIntersectsFilter(search);using var types=new ElementMulticategoryFilter(deviceRole=="wall"?WallDeviceChecked:Checked);
                using (var _fec2 = new FilteredElementCollector(ctx.d))
                foreach(var other in _fec2.WhereElementIsNotElementType().WherePasses(types).WherePasses(near)){
                    // Only the native layer and its own host are an intentional material pair.
                    if(ctx.link==0 && (other.Id==id || other.Id==insulationHost ||
                        (other is PipeInsulation or DuctInsulation) && ((InsulationLiningBase)other).HostElementId==id))continue;
                    var cat=(BuiltInCategory)other.Category.Id.Value;
                    bool floor=cat==BuiltInCategory.OST_Floors||cat==BuiltInCategory.OST_StructuralFoundation;
                    var ob=other.get_BoundingBox(null)??throw new InvalidOperationException("candidate_bounds_missing");using var ow=Bounds(Corners(ob).Select(ctx.t.OfPoint));
                    bool overlaps=world.Intersects(ow,0);if(!overlaps&&!floor)continue;
                    var raw=Solids(other.get_Geometry(opts)).ToArray();if(raw.Length==0)throw new InvalidOperationException("candidate_solid_missing:"+other.Id.Value);
                    foreach(var s in raw){using var ws=SolidUtils.CreateTransformed(s,ctx.t);
                        var approvedExistingWall = crossing is not null && id==middleId && ctx.link==crossing.LinkId.Value &&
                            other.Id==crossing.WallId && cat==BuiltInCategory.OST_Walls;
                        if(overlaps&&!approvedExistingWall&&!(cat==BuiltInCategory.OST_Walls && (verifiedTrayWall?.Matches(id.Value,ctx.link,other.Id.Value)==true || verifiedPipeWalls?.Any(pair=>pair.Matches(id.Value,ctx.link,other.Id.Value))==true || registeredPartitions?.Any(pair=>pair.Matches(id.Value,ctx.link,other.Id.Value))==true)))foreach(var a in own){using var clash=BooleanOperationsUtils.ExecuteBooleanOperation(a,ws,BooleanOperationsType.Intersect);if(clash.Volume>1e-9)throw new InvalidOperationException($"hard_collision:{id.Value}:{ctx.link}:{other.Id.Value}:{clash.Volume*Mm*Mm*Mm:F3}mm3");}
                        if(!floor)continue;
                        for(int k=0;k<points.Length;k++){var p=points[k]; if(p.X<ow.MinimumPoint.X||p.X>ow.MaximumPoint.X||p.Y<ow.MinimumPoint.Y||p.Y>ow.MaximumPoint.Y)continue;
                            using var line=Line.CreateBound(p-XYZ.BasisZ*50,p);using var opt=new SolidCurveIntersectionOptions();using var inter=ws.IntersectWithCurve(line,opt);
                            for(int n=0;n<inter.SegmentCount;n++){using var seg=inter.GetCurveSegment(n);tops[k]=Math.Max(tops[k],Math.Max(seg.GetEndPoint(0).Z,seg.GetEndPoint(1).Z));}}
                    }
                }
            }
            if(tops.Any(t=>!double.IsFinite(t)))throw new InvalidOperationException("clearance_floor_sample_missing:"+id.Value);
            if(deviceRole=="wall" &&
                MepCoordinationExecutionRules.WallDeviceDatumMm(e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()) is double bottom &&
                tops.Any(t=>Math.Abs((lo.Z-t)*Mm-bottom)>1))
                throw new InvalidOperationException($"wall_device_bottom_datum_mismatch:{id.Value}:expected={bottom:F3}mm;measured={(lo.Z-tops.Max())*Mm:F3}mm");
            min=Math.Min(min,(lo.Z-tops.Max())*Mm);sampleCount+=points.Length;if(deviceRole!="wall" && min<minClearanceMm)throw new InvalidOperationException($"clearance_below_limit:{id.Value}:{min:F3}mm");
        }
        return new {nativeWarnings=0,oneWayConnections=0,hardCollisions=0,overheadClearanceVerified=deviceRole!="wall",minMeasuredClearanceMm=min,clearanceSamples=sampleCount,transferredWallRegistration=crossing is null ? null : new {registration=crossing.Registration, replacementElementId=middleId!.Value, linkInstanceId=crossing.LinkId.Value, linkedWallId=crossing.WallId.Value, holeCut=false, linkedModelModified=false}};
    }
}
