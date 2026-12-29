using System.Diagnostics;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static partial class CollisionCheckService
{
    const double SpaceFt=304.8;
    // No family edits, transactions, parameter enumeration, link writes or view edits.
    // Reuse collision engine clone/disposal and certified-distance routines.
    private sealed record SpaceHit(long? LinkInstanceId,long ElementId,string Category,string Evidence,double? Value);
    private sealed class SpaceFinding(string variant)
    {
        public string Variant { get; }=variant;
        public List<SpaceHit> Hits {get;}=[];
        public List<SpaceHit> Unresolved {get;}=[];
        public string Status => Wave2SpaceRules.Verdict(Hits.Count,Unresolved.Count);
        public int CandidateCount {get;set;}
    }
    private sealed record SpaceContext(Document Doc,long? Id,Transform IntoModel);
    private sealed record SpaceFrame(XYZ R,XYZ U,XYZ N,double L,double B,double F,double W,double H)
    {
        public XYZ At(double x,double y,double z)=>R*x+U*y+N*z;
        public XYZ Corner=>At(L,B,F);
    }
    private static XYZ[] SpaceVertices(GeometrySnapshot g)
    {
        // Exact extrema only for native planar bodies with straight edges.
        var points=new List<XYZ>();
        foreach(var solid in g.Solids) {
            foreach(Edge edge in solid.Solid.Edges) {
                using var c=edge.AsCurve();
                if(c is not Line || !c.IsBound)throw new InvalidOperationException("non_rectilinear_profile");
                points.Add(c.GetEndPoint(0));points.Add(c.GetEndPoint(1));
            }
            if(solid.Solid.Faces.Cast<Face>().Any(f=>f is not PlanarFace))throw new InvalidOperationException("non_planar_face");
        }
        if(points.Count==0)throw new InvalidOperationException("empty_profile");
        return points.ToArray();
    }
    private static XYZ[] SpaceBoundsVertices(GeometrySnapshot geo) => geo.Solids.SelectMany(s=> {
        using var box=s.Solid.GetBoundingBox();using var transform=box.Transform;
        return (from x in new[]{box.Min.X,box.Max.X}
                from y in new[]{box.Min.Y,box.Max.Y}
                from z in new[]{box.Min.Z,box.Max.Z}
                select transform.OfPoint(new XYZ(x,y,z))).ToArray();
    }).ToArray();
    private static SpaceFrame SpaceGetFrame(XYZ[] points,XYZ r,XYZ u,XYZ n)
    {
        r=r.Normalize();u=u.Normalize();n=n.Normalize();
        if(Math.Abs(r.DotProduct(u))+Math.Abs(r.DotProduct(n))+Math.Abs(u.DotProduct(n))>1e-7)throw new InvalidOperationException("orthogonal_frame_missing");
        var x=points.Select(p=>p.DotProduct(r)).ToArray();var y=points.Select(p=>p.DotProduct(u)).ToArray();
        return new(r,u,n,x.Min(),y.Min(),points.Max(p=>p.DotProduct(n)),x.Max()-x.Min(),y.Max()-y.Min());
    }
    private static SpaceFrame SpaceCabinet(FamilyInstance fi,XYZ[] points)
    {
        if(fi.HostFace is null || fi.Symbol.LookupParameter("CoordinationMountDatum")?.AsString()!="wall_back_bottom")
            throw new InvalidOperationException("verified_wall_back_datum_missing");
        using var t=fi.GetTransform();var n=t.BasisZ.Normalize();
        if(Math.Abs(n.Z)>1e-6 || t.BasisY.Normalize().DotProduct(XYZ.BasisZ)<1-1e-6)throw new InvalidOperationException("vertical_face_frame_unverified");
        return SpaceGetFrame(points,XYZ.BasisZ.CrossProduct(n),XYZ.BasisZ,n);
    }
    private static CurveLoop SpaceRectangle(XYZ p,XYZ a,XYZ b)
    {
        var loop=new CurveLoop();
        foreach(var (x,y) in new[]{(p,p+a),(p+a,p+a+b),(p+a+b,p+b),(p+b,p)}) {
            using var line=Line.CreateBound(x,y);loop.Append(line);
        }
        return loop;
    }
    private static Solid SpaceBox(XYZ p,XYZ a,XYZ b,XYZ dir,double depth)
    {
        using var loop=SpaceRectangle(p,a,b);
        return GeometryCreationUtilities.CreateExtrusionGeometry(new[]{loop},dir,depth);
    }
    private static Solid SpaceDoor(SpaceFrame f,bool left)
    {
        // 160 degree circular sector of a full-width leaf, face plane to face
        // plane, vertical extent of cabinet. Left/right as viewed from the front.
        var p=f.Corner+(left?XYZ.Zero:f.R*f.W);var along=(left?1:-1)*f.R;
        XYZ Tip(double degrees) {var rad=Math.PI*degrees/180;return p+(along*Math.Cos(rad)+f.N*Math.Sin(rad))*f.W;}
        using var a=Line.CreateBound(p,Tip(0));using var arc=Arc.Create(Tip(0),Tip(160),Tip(80));using var b=Line.CreateBound(Tip(160),p);
        using var loop=new CurveLoop();loop.Append(a);loop.Append(arc);loop.Append(b);
        return GeometryCreationUtilities.CreateExtrusionGeometry(new[]{loop},XYZ.BasisZ,f.H);
    }
    // Existing unrelated obstacles remain in the independent two-way door audit.
    internal static void RequireHydrantTraySweep(Document doc,long cabinetId,IReadOnlyCollection<ElementId> route)
    {
        if(route.Count!=9 || route.Distinct().Count()!=9 ||
           doc.GetElement(new ElementId(cabinetId)) is not FamilyInstance fi ||
           (fi.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!="RevitAuto_Coord_QuickDefault: wall_hydrant" &&
            !fi.Symbol.Family.Name.Contains("消火栓箱",StringComparison.Ordinal)))
            throw new BridgeException("tray_door_unverified","Hydrant or full 5-stock/4-elbow route missing.");
        var clock=Stopwatch.StartNew();
        using var cabinet=ReadGeometry(fi,clock,default);
        if(!cabinet.Complete)throw new BridgeException("tray_door_unverified","Cabinet solids not available.");
        var frame=SpaceCabinet(fi,SpaceVertices(cabinet));
        using var left=SpaceDoor(frame,true);using var right=SpaceDoor(frame,false);
        int pairs=0;
        foreach(var id in route) {
            var item=doc.GetElement(id);
            if(item is null || item.Category?.BuiltInCategory is not (BuiltInCategory.OST_CableTray or BuiltInCategory.OST_CableTrayFitting))
                throw new BridgeException("tray_door_unverified","Invalid tray route member.");
            using var geometry=ReadGeometry(item,clock,default);
            if(!geometry.Complete)throw new BridgeException("tray_door_unverified","Missing geometry on "+id.Value);
            foreach(var part in geometry.Solids)foreach(var door in new[]{left,right}) {
                CheckBudget(clock,default);
                if(++pairs>CollisionCheckRules.MaxSolidPairs)throw new BridgeException("tray_door_unverified","Solid pair budget exceeded.");
                using var intersection=BooleanOperationsUtils.ExecuteBooleanOperation(door,part.Solid,BooleanOperationsType.Intersect);
                double mm3=Math.Abs(intersection.Volume)*SpaceFt*SpaceFt*SpaceFt;
                if(!double.IsFinite(mm3)||mm3>1)
                    throw new BridgeException("tray_door_conflict","Full 160-degree door sweep failed for tray member "+id.Value,
                        new {cabinetId,trayMember=id.Value,leftHinge=ReferenceEquals(door,left),volumeMm3=double.IsFinite(mm3)?mm3:(double?)null});
            }
        }
    }
    private static BuiltInCategory[] SpaceWalls => new List<BuiltInCategory>{BuiltInCategory.OST_Walls,BuiltInCategory.OST_Columns,BuiltInCategory.OST_StructuralColumns}.ToArray();
    private static BuiltInCategory[] SpaceLightObstacles => new List<BuiltInCategory>{BuiltInCategory.OST_DuctCurves,BuiltInCategory.OST_DuctFitting,BuiltInCategory.OST_DuctAccessory,BuiltInCategory.OST_DuctInsulations,BuiltInCategory.OST_CableTray,BuiltInCategory.OST_CableTrayFitting}.ToArray();
    private static BuiltInCategory[] SpaceAll => NativeCategories.Values
        .Concat(new List<BuiltInCategory>{BuiltInCategory.OST_Doors,BuiltInCategory.OST_Windows,BuiltInCategory.OST_ElectricalEquipment,BuiltInCategory.OST_LightingFixtures,
                 BuiltInCategory.OST_Furniture,BuiltInCategory.OST_PipeInsulations,BuiltInCategory.OST_DuctInsulations,BuiltInCategory.OST_SpecialityEquipment,
                 BuiltInCategory.OST_Conduit,BuiltInCategory.OST_ConduitFitting,BuiltInCategory.OST_Stairs,BuiltInCategory.OST_Railings})
        .Distinct().ToArray();
    private static Outline SpaceBounds(CollisionBounds b,Transform inv,double expandMm)
    {
        XYZ[] p=(from x in new[]{b.MinX-expandMm,b.MaxX+expandMm} from y in new[]{b.MinY-expandMm,b.MaxY+expandMm} from z in new[]{b.MinZ-expandMm,b.MaxZ+expandMm}
                 select inv.OfPoint(new XYZ(x/SpaceFt,y/SpaceFt,z/SpaceFt))).ToArray();
        return new Outline(new XYZ(p.Min(v=>v.X),p.Min(v=>v.Y),p.Min(v=>v.Z)),new XYZ(p.Max(v=>v.X),p.Max(v=>v.Y),p.Max(v=>v.Z)));
    }
    private static SpaceFinding SpaceProbe(string label,Element subject,IReadOnlyList<Solid> probes,IReadOnlyList<SpaceContext> contexts,IReadOnlyList<long> unavailable,
        BuiltInCategory[] categories,double clearanceMm,Stopwatch clock,CancellationToken ct)
    {
        var result=new SpaceFinding(label);
        foreach(var link in unavailable)result.Unresolved.Add(new(link,link,"RevitLinkInstance","unloaded_link_scope_unknown",null));
        var b=probes.Select(s=>{using var bb=s.GetBoundingBox();return Box(bb)??throw new InvalidOperationException("probe_bounds_missing");}).ToArray();
        var bounds=new CollisionBounds(b.Min(x=>x.MinX),b.Min(x=>x.MinY),b.Min(x=>x.MinZ),b.Max(x=>x.MaxX),b.Max(x=>x.MaxY),b.Max(x=>x.MaxZ));
        int featureCount=0,checks=0;
        foreach(var context in contexts) {
            using var inv=context.IntoModel.Inverse;
            using var region=SpaceBounds(bounds,inv,clearanceMm);
            using var bbFilter=new BoundingBoxIntersectsFilter(region);
            using var catFilter=new ElementMulticategoryFilter(categories);
            using var collector=new FilteredElementCollector(context.Doc);
            foreach(var candidate in collector.WhereElementIsNotElementType().WherePasses(catFilter).WherePasses(bbFilter)) {
                CheckBudget(clock,ct);
                if(candidate.ViewSpecific || (context.Id is null && candidate.Id==subject.Id))continue;
                if(++result.CandidateCount>1000)throw new InvalidOperationException("candidate_limit_split_request");
                var id=candidate.Id.Value;var cat=candidate.Category?.BuiltInCategory.ToString()??"";
                using var cg=ReadGeometry(candidate,clock,ct,context.IntoModel);
                if(!cg.Complete)result.Unresolved.Add(new(context.Id,id,cat,cg.Error??"missing_solid",null));
                bool hit=false,unknown=false;double? nearest=null,vol=null;
                foreach(var (probe,i) in probes.Select((s,i)=>(s,i))) {
                    foreach(var cand in cg.Solids) {
                        CheckBudget(clock,ct);
                        var lower=ExactClearanceRules.BoundsLowerBound(b[i],cand.Bounds);
                        if(clearanceMm>0?lower>=clearanceMm-1e-7:!b[i].Intersects(cand.Bounds))continue;
                        if(++checks>CollisionCheckRules.MaxSolidPairs)throw new InvalidOperationException("solid_pair_budget");
                        try {
                            using var inter=BooleanOperationsUtils.ExecuteBooleanOperation(probe,cand.Solid,BooleanOperationsType.Intersect);
                            double v=inter.Volume*SpaceFt*SpaceFt*SpaceFt;
                            if(!double.IsFinite(v)){unknown=true;continue;}
                            if(Math.Abs(v)>1){vol=Math.Abs(v);hit=true;break;}
                            if(clearanceMm>0) {
                                var exact=MeasureCertifiedSolids(probe,cand.Solid,()=>CheckBudget(clock,ct),ref featureCount,out _);
                                if(exact is null){unknown=true;continue;}
                                var dm=exact.Value.Distance;
                                if(dm<clearanceMm-1e-7){nearest=Math.Min(nearest??double.PositiveInfinity,dm);hit=true;}
                            }
                        } catch(Exception ex) when(ex is not OperationCanceledException and not BridgeException){unknown=true;}
                    }
                    if(vol.HasValue)break;
                }
                if(hit)result.Hits.Add(new(context.Id,id,cat,vol.HasValue?"native_intersection_mm3":"certified_gap_mm",vol??nearest));
                else if(unknown)result.Unresolved.Add(new(context.Id,id,cat,"native_solid_distance_or_boolean_unresolved",null));
            }
        }
        return result;
    }

    private static Solid SpaceFlange(FamilyInstance fi,GeometrySnapshot g,bool nativeFlange)
    {
        var ports=fi.MEPModel!.ConnectorManager?.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End).ToArray();
        if(ports is not {Length:2})throw new InvalidOperationException("two_native_flange_ends_missing");
        using var t=ports[0].CoordinateSystem;using var t2=ports[1].CoordinateSystem;
        var n=t.BasisZ.Normalize();var u=t.BasisX.Normalize();var v=t.BasisY.Normalize();
        var delta=ports[1].Origin-ports[0].Origin;
        if(n.DotProduct(t2.BasisZ)>-0.99999 || delta.CrossProduct(n).GetLength()>0.1/SpaceFt || delta.GetLength()<1/SpaceFt ||
           ports.Any(c=>c.Domain is not (Domain.DomainPiping or Domain.DomainHvac)))
            throw new InvalidOperationException("opposed_coaxial_flange_ports_unproven");
        var p=ports[0].Origin;const double ext=50/SpaceFt;
        if(ports.Any(c=>c.Shape!=ports[0].Shape))throw new InvalidOperationException("mixed_flange_profiles");
        if(ports[0].Shape==ConnectorProfileType.Rectangular) {
            var vs=SpaceVertices(g);var f=SpaceGetFrame(vs,u,v,n);
            var lo=vs.Min(q=>q.DotProduct(n));var len=f.F-lo;
            if(!nativeFlange && (f.W<=ports.Max(c=>c.Width)+1/SpaceFt || f.H<=ports.Max(c=>c.Height)+1/SpaceFt))
                throw new InvalidOperationException("rectangular_flange_rim_not_distinguishable_from_connector_profile");
            var corner=f.At(f.L,f.B,lo-ext);
            using var outer=SpaceRectangle(corner-u*ext-v*ext,u*(f.W+2*ext),v*(f.H+2*ext));
            using var inner=SpaceRectangle(corner,v*f.H,u*f.W);
            return GeometryCreationUtilities.CreateExtrusionGeometry(new[]{outer,inner},n,len+2*ext);
        }
        if(ports[0].Shape!=ConnectorProfileType.Round)throw new InvalidOperationException("flange_profile_unproven");
        var curves=new List<XYZ>();var r=0d;
        foreach(var ns in g.Solids) {
            foreach(Face face in ns.Solid.Faces) {
                if(face is PlanarFace plane&& Math.Abs(plane.FaceNormal.DotProduct(n))>0.99999)continue;
                if(face is not CylindricalFace cy || Math.Abs(cy.Axis.Normalize().DotProduct(n))<0.99999)throw new InvalidOperationException("round_flange_profile_unproven");
                var d=cy.Origin-p; var radial=(d-n*d.DotProduct(n)).GetLength();
                if(radial>0.1/SpaceFt)throw new InvalidOperationException("noncoaxial_flange_geometry");
                var r0=cy.get_Radius(0).GetLength();var r1=cy.get_Radius(1).GetLength();if(Math.Abs(r0-r1)>0.1/SpaceFt)throw new InvalidOperationException("elliptic_flange_rim");r=Math.Max(r,r0);
            }
            foreach(Edge e in ns.Solid.Edges){using var c=e.AsCurve();curves.Add(c.GetEndPoint(0));curves.Add(c.GetEndPoint(1));}
        }
        if(r<=0 || curves.Count==0)throw new InvalidOperationException("native_outer_flange_radius_missing");
        if(!nativeFlange && r<=ports.Max(c=>c.Radius)+0.5/SpaceFt)
            throw new InvalidOperationException("round_flange_rim_not_distinguishable_from_connector_profile");
        var low=curves.Min(q=>(q-p).DotProduct(n));var high=curves.Max(q=>(q-p).DotProduct(n));
        var center=p+(low-ext)*n;
        CurveLoop Ring(double radius,bool reverse) {
            var loop=new CurveLoop();var x=radius*u;var y=(reverse?-1:1)*radius*v;
            using var a=Arc.Create(center+x,center-x,center+y);using var b=Arc.Create(center-x,center+x,center-y);
            loop.Append(a);loop.Append(b);return loop;
        }
        using var outside=Ring(r+ext,false);using var inside=Ring(r,true);
        return GeometryCreationUtilities.CreateExtrusionGeometry(new[]{outside,inside},n,high-low+2*ext);
    }
    private static string? SpaceHinge(FamilyInstance f) =>
        f.LookupParameter("CoordinationDoorHingeSide")?.AsString()?.Trim().ToLowerInvariant() switch
        {
            "left" or "左" => "left", "right" or "右" => "right", _ => null
        };
    private static bool SpaceFlangeTypeName(string family,string type)
    {
        var s=family+" "+type;
        return s.Contains("法兰",StringComparison.Ordinal) ||
            System.Text.RegularExpressions.Regex.IsMatch(s,@"(?<![A-Za-z])flang(?:e|ed|es)(?![A-Za-z])",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase|System.Text.RegularExpressions.RegexOptions.CultureInvariant);
    }
    private sealed record JointEnd(int Port, double NominalMm, long? PeerPipeId, long? SystemTypeId, string? PipeType, bool ReviewedSprinkler);
    private static JointEnd[] ReadJointEnds(FamilyInstance? fi,long[] reviewed)
    {
        if(fi?.Category?.Id.Value!=(long)BuiltInCategory.OST_PipeFitting || fi.MEPModel?.ConnectorManager is not {} cm)
            return [];
        var ends=new List<JointEnd>();
        foreach(Connector c in cm.Connectors)
        {
            if(c.ConnectorType!=ConnectorType.End || c.Domain!=Domain.DomainPiping || c.Shape!=ConnectorProfileType.Round)continue;
            var mm=2*c.Radius*SpaceFt;
            var peer=c.IsConnected ? c.AllRefs.Cast<Connector>()
                .Where(x=>x.ConnectorType!=ConnectorType.Logical&&x.Owner is Pipe).Select(x=>(Pipe)x.Owner).DistinctBy(x=>x.Id.Value).SingleOrDefault() : null;
            var type=peer is null?null:MepServiceIdentity.TypeId(peer);
            var pt=peer?.Document.GetElement(peer.GetTypeId())?.Name;
            var system=peer is null||type is null?null:peer.Document.GetElement(type) as PipingSystemType;
            bool sprinkler=peer is not null && system is not null && reviewed.Contains(system.Id.Value) &&
                system.SystemClassification is (MEPSystemClassification.FireProtectWet or MEPSystemClassification.FireProtectDry) &&
                MepServiceIdentityRules.Resolve("pipe",system.Name,MepServiceIdentity.SystemName(peer),MepServiceIdentity.Comments(peer)) is not ("hydrant" or "domestic");
            ends.Add(new(c.Id,Math.Round(mm,4),peer?.Id.Value,type?.Value,pt,sprinkler));
        }
        return ends.OrderBy(x=>x.Port).ToArray();
    }
    internal static object AuditSpace(Document doc,JsonElement request,CancellationToken ct)
    {
        var input=Wave2SpaceRules.Parse(request);var identity=RevitCommandRouter.Identity(doc);var revision=RevitCommandRouter.Revision(doc);
        DocumentReadPinRules.Validate(request,identity,revision);
        if(doc.IsFamilyDocument||doc.IsLinked||doc.IsModifiable)throw new BridgeException("invalid_wave2_space_context","Read a stable active project.");
        var clock=Stopwatch.StartNew();var contexts=new List<SpaceContext>{new(doc,null,Transform.Identity)};var unavailable=new List<long>();
        using var links=new FilteredElementCollector(doc);var rows=new List<object>();
        try {
            foreach(var li in links.OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>()) {
                if(contexts.Count+unavailable.Count>128)throw new BridgeException("wave2_links_unbounded","Too many links.");
                if(li.GetLinkDocument() is Document linked)contexts.Add(new(linked,li.Id.Value,li.GetTotalTransform()));else unavailable.Add(li.Id.Value);
            }
            foreach(var id in input.Ids) {
                CheckBudget(clock,ct);string? error=null;string basis="";var status="unverified";var variants=new List<SpaceFinding>();string? name=null;object? classification=null;
                try {
                    var e=doc.GetElement(new ElementId(id))??throw new InvalidOperationException("element_not_found");
                    if(e is ElementType||e.ViewSpecific)throw new InvalidOperationException("not_model_instance");
                    name=e.Name;
                    if(input.Check=="flange") {
                        var fi=e as FamilyInstance;
                        var part=(fi?.MEPModel as MechanicalFitting)?.PartType.ToString();
                        var family=fi?.Symbol.Family.Name??"";var type=fi?.Symbol.Name??"";
                        var named=SpaceFlangeTypeName(family,type);
                        var ends=ReadJointEnds(fi,input.SprinklerTypeIds);
                        var pipeFlange=ends.Any(x=>SpaceFlangeTypeName("",x.PipeType??""));
                        var applicability=Wave2SpaceRules.FlangeApplicability(part,named||pipeFlange);
                        var systemName=MepServiceIdentity.SystemName(e);
                        var reviewed=ends.Length>0 && ends.All(x=>x.ReviewedSprinkler) && ends.Select(x=>x.SystemTypeId).Distinct().Count()==1;
                        var assumption=applicability=="unverified" && part is ("Transition" or "Union" or "MultiPort") ?
                            Wave2SpaceRules.SprinklerJointAssumption(reviewed,named||pipeFlange,ends.Select(x=>x.NominalMm).ToArray()) : null;
                        classification=new {typeId=e.GetTypeId().Value,family,type,nativePartType=part,flangeTypeNameEvidence=named,pipeTypeFlangeEvidence=pipeFlange,applicability,systemName,ends,assumption};
                        if(assumption is not null) {
                            rows.Add(new {elementId=id,name,check=input.Check,status=assumption,
                                basis="Reviewed sprinkler system only: DN <= 50 threaded / DN >= 65 grooved by port. Assumed, not a verified joint or clear wrench band.",
                                variants,classification});
                            continue;
                        }
                        if(applicability!="flange_candidate") {
                            rows.Add(new{elementId=id,name,check=input.Check,status=applicability,
                                basis="Native fitting part classification; non-flange geometry is not a wrench-clearance failure.",
                                reason=applicability=="unverified"?"flange_joint_not_distinguished":null,variants,classification});
                            continue;
                        }
                    }
                    using var geo=ReadGeometry(e,clock,ct);
                    if(!geo.Complete)throw new InvalidOperationException(geo.Error??"native_target_geometry_missing");
                    SpaceFinding Probe(string tag,Solid s,BuiltInCategory[] cats)=>SpaceProbe(tag,e,[s],contexts,unavailable,cats,0,clock,ct);
                    switch(input.Check) {
                        case "panel": case "hydrant": {
                            if(e is not FamilyInstance fi || (input.Check=="panel"&&fi.MEPModel is not ElectricalEquipment) ||
                              (input.Check=="hydrant"&&fi.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!="RevitAuto_Coord_QuickDefault: wall_hydrant"&&
                               !fi.Symbol.Family.Name.Contains("消火栓箱",StringComparison.Ordinal)))throw new InvalidOperationException("cabinet_identity_unverified");
                            var f=SpaceCabinet(fi,SpaceVertices(geo));
                            if(input.Check=="panel") {
                                foreach(var depth in new[]{1000,1200}) {using var b=SpaceBox(f.Corner,f.R*f.W,f.U*f.H,f.N,depth/SpaceFt);variants.Add(Probe("panel_front_"+depth,b,SpaceAll));}
                                basis="Front prism across actual cabinet face width/height. 1000 mm acceptance; 1200 mm target reported separately. Does not check full-height egress.";
                                status=variants[0].Status;
                            }else{
                                var instanceHinge=SpaceHinge(fi);
                                var instanceBasis=fi.LookupParameter("CoordinationDoorHingeEvidence")?.AsString()?.Trim();
                                if(string.IsNullOrWhiteSpace(instanceBasis))instanceHinge=null;
                                var contradictory=input.Hinge is not null && instanceHinge is not null && input.Hinge!=instanceHinge;
                                var hinge=contradictory?null:input.Hinge??instanceHinge;
                                foreach(var h in hinge is null ? new[]{"left","right"}:new[]{hinge}) {
                                    using var door=SpaceDoor(f,h=="left");variants.Add(Probe("full_leaf_160_"+h,door,SpaceAll));
                                }
                                basis=contradictory?"Reviewed CAD and installed instance evidence disagree; both physical sweeps tested.":
                                    (input.HingeEvidence??(instanceHinge is null?null:"Installed instance CoordinationDoorHingeSide: "+instanceBasis))??
                                    "Hinge side not documented. Both full-width, full-height ideal leaf sweeps tested; no manufacturer door/handle certification.";
                                status=variants.Count==1?variants[0].Status:Wave2SpaceRules.DoorVerdict(variants[0].Status,variants[1].Status);
                                if(contradictory){status="unverified";error="conflicting_reviewed_hinge_evidence";}
                                else if(variants.Count==2&&status=="unverified"&&variants[0].Status!=variants[1].Status)error="handedness_changes_result";
                            }
                            break;
                        }
                        case "valve": {
                            if(e is not FamilyInstance fi || e.Category?.BuiltInCategory is not (BuiltInCategory.OST_PipeAccessory or BuiltInCategory.OST_DuctAccessory))
                                throw new InvalidOperationException("valve_or_damper_identity_unverified");
                            var def=input.ValveSpace;
                            var nativeFace=fi.LookupParameter("CoordinationOperatorFace")?.AsString()?.Trim().ToLowerInvariant();
                            var nativeBasis=fi.LookupParameter("CoordinationOperatorFaceEvidence")?.AsString()?.Trim();
                            if(!Wave2SpaceRules.OperatorEvidence(nativeFace,nativeBasis))nativeFace=null;
                            using var t=fi.GetTransform();
                            var vertices=SpaceBoundsVertices(geo);
                            var faces=def is not null?new[]{def.LocalFace}:nativeFace is not null?new[]{nativeFace}:new[]{"x+","x-","y+","y-","z+","z-"};
                            foreach(var face in faces) {
                                var n=t.OfVector(face[0]=='x'?XYZ.BasisX:face[0]=='y'?XYZ.BasisY:XYZ.BasisZ).Normalize()*(face[1]=='+'?1:-1);
                                var r=Math.Abs(n.Z)<0.99?XYZ.BasisZ.CrossProduct(n).Normalize():t.BasisX;
                                if(Math.Abs(r.DotProduct(n))>1e-6)r=XYZ.BasisX.CrossProduct(n).Normalize();
                                var u=n.CrossProduct(r).Normalize();var f=SpaceGetFrame(vertices,r,u,n);
                                double w=def is null?f.W+300/SpaceFt:def.Width/SpaceFt,h=def is null?f.H+300/SpaceFt:def.Height/SpaceFt;
                                using var s=SpaceBox(f.At(f.L+(f.W-w)/2,f.B+(f.H-h)/2,f.F),r*w,u*h,n,(def?.Depth??300)/SpaceFt);
                                variants.Add(Probe("operator_service_"+face,s,SpaceAll));
                            }
                            classification=new {operatorFace=def?.LocalFace??nativeFace,assessment=def is null?"screening_assumption":"reviewed_envelope",
                                outwardDepthMm=def?.Depth??300,lateralMarginMm=def is null?(int?)150:null,
                                faceEvidence=def?.Evidence??(nativeFace is not null?nativeBasis:null)};
                            basis=def?.Evidence??"Coordination assumption: 300 mm outward and 150 mm on each side of the projected component body. Unknown operator face: test all six directions separately. Not manufacturer/service certification.";
                            status=def is not null?variants[0].Status:Wave2SpaceRules.AssumedServiceVerdict(variants.Select(v=>v.Status));
                            if(def is null)error="review_assumed_envelope_against_actual_operator_face_and_vendor_dimensions";
                            break;
                        }
                        case "flange": {
                            if(e is not FamilyInstance fi)throw new InvalidOperationException("flange_instance_missing");
                            using var s=SpaceFlange(fi,geo,(fi.MEPModel as MechanicalFitting)?.PartType==PartType.PipeFlange);variants.Add(Probe("flange_rim_band_50mm",s,SpaceAll));
                            basis="Native part type or explicit flange family/type name corroborated by opposed native connectors and rim geometry: continuous 50 mm perimeter tool band across rim with 50 mm end allowances; wrench/tool-specific envelope requires product data.";
                            status=variants[0].Status;break;
                        }
                        case "wall": {
                            if(e is not MEPCurve && e.Category?.BuiltInCategory is not (BuiltInCategory.OST_PipeFitting or BuiltInCategory.OST_DuctFitting or BuiltInCategory.OST_CableTrayFitting or BuiltInCategory.OST_PipeAccessory or BuiltInCategory.OST_DuctAccessory or BuiltInCategory.OST_PipeInsulations or BuiltInCategory.OST_DuctInsulations))
                                throw new InvalidOperationException("wall_gap_target_not_an_installation_run");
                            variants.Add(SpaceProbe("wall_column_100mm",e,geo.Solids.Select(s=>s.Solid).ToArray(),contexts,unavailable,SpaceWalls,100,clock,ct));
                            basis="Native installed-body-to-wall/column clearance; include insulation as separate target where present. Registered penetrations remain listed for adjudication.";
                            status=variants[0].Status;break;
                        }
                        case "light": {
                            if(e is not FamilyInstance fi || e.Category?.BuiltInCategory!=BuiltInCategory.OST_LightingFixtures)throw new InvalidOperationException("not_a_lighting_fixture");
                            if(input.Floor is not double z)throw new InvalidOperationException("verified_finished_plane_elevation_missing");
                            using var t=fi.GetTransform();var r=t.BasisX;
                            if(Math.Abs(r.Z)>1e-6)throw new InvalidOperationException("horizontal_aperture_unproven");
                            var n=-XYZ.BasisZ;var u=n.CrossProduct(r).Normalize();
                            // Bounding-box corners in model coordinates conservatively enclose curved
                            // lenses. Start at the highest body bound to avoid skipping occluders
                            // alongside a raised portion of the actual lens.
                            var bounds=SpaceBoundsVertices(geo);
                            var f=SpaceGetFrame(bounds,r,u,n);
                            var start=bounds.Min(q=>q.DotProduct(n));
                            var distance=-z/SpaceFt-start;
                            if(-z/SpaceFt<=f.F || distance>100)throw new InvalidOperationException("invalid_finished_plane_distance");
                            if(fi.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!=CoordinationDevicePlacementService.LightingUpgradeMarker)
                                throw new InvalidOperationException("downward_lamp_orientation_unproven");
                            using var s=SpaceBox(f.At(f.L,f.B,start),f.R*f.W,f.U*f.H,f.N,distance);
                            var enclosure=Probe("downward_bounding_projection",s,SpaceLightObstacles);
                            foreach(var hit in enclosure.Hits)
                                enclosure.Unresolved.Add(hit with {Evidence="candidate_only_conservative_projection_intersection_mm3"});
                            enclosure.Hits.Clear();variants.Add(enclosure);
                            basis="Conservative vertical projection of native fixture bounds to the supplied floor; clear means no obstruction in this envelope. Intersections are candidate occluders, not proof of actual aperture overlap. No lux/beam-angle assessment.";
                            status=Wave2SpaceRules.LightVerdict(enclosure.Unresolved.Count);break;
                        }
                    }
                } catch(Exception ex) when(ex is not OperationCanceledException and not BridgeException) {
                    error=ex is System.InvalidOperationException ? ex.Message : "native_geometry_error:"+ex.GetType().Name;status="unverified";
                }
                rows.Add(new{elementId=id,name,check=input.Check,status,basis,reason=error,variants,classification});
            }
            return new{documentIdentity=identity,revision,check=input.Check,readOnly=true,modelEdited=false,rows,
                scannedCategories=(input.Check=="light"?SpaceLightObstacles:input.Check=="wall"?SpaceWalls:SpaceAll).Select(c=>c.ToString()).ToArray(),
                scope="Host and top-level linked model category inventory indexed by native element bounds. Unloaded links/unsupported relevant solids reported unresolved."};
        } finally {foreach(var c in contexts)c.IntoModel.Dispose();}
    }
}
