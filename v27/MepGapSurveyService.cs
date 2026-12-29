using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Electrical;
using System.Text.Json;

namespace RevitAutoV27;

internal static partial class MepGapSurveyService
{
    const double Mm=304.8;
    static BuiltInCategory[] Categories => new List<BuiltInCategory>{BuiltInCategory.OST_PipeCurves,BuiltInCategory.OST_DuctCurves,BuiltInCategory.OST_CableTray,BuiltInCategory.OST_Conduit,BuiltInCategory.OST_Sprinklers,BuiltInCategory.OST_DuctFitting,BuiltInCategory.OST_PipeFitting,BuiltInCategory.OST_CableTrayFitting,BuiltInCategory.OST_DuctAccessory,BuiltInCategory.OST_PipeAccessory,BuiltInCategory.OST_DuctTerminal,BuiltInCategory.OST_MechanicalEquipment,BuiltInCategory.OST_ElectricalEquipment,BuiltInCategory.OST_LightingFixtures,BuiltInCategory.OST_Walls,BuiltInCategory.OST_StructuralFraming,BuiltInCategory.OST_Columns,BuiltInCategory.OST_StructuralColumns,BuiltInCategory.OST_Floors,BuiltInCategory.OST_StructuralFoundation,BuiltInCategory.OST_GenericModel,BuiltInCategory.OST_Doors,BuiltInCategory.OST_Windows,BuiltInCategory.OST_Ceilings}.ToArray();
    static Connector? Lookup(Document d,long id,int port)=>(d.GetElement(new ElementId(id)) as MEPCurve)?.ConnectorManager.Lookup(port);
    internal static MepGapPairRules.Port? ReadPort(Document d,long id,int port) => ReadConnector(d,id,port,true);
    static MepGapPairRules.Port? ReadConnector(Document d,long id,int port,bool requireOpen)
    {
        var e=d.GetElement(new ElementId(id));var c=Lookup(d,id,port);
        if(c==null || c.ConnectorType!=ConnectorType.End || (requireOpen && c.IsConnected) || e is not (Pipe or CableTray or Duct))return null;
        var k=e is Pipe?BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM:BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM;
        string sys="";
        if(e is CableTray){
            var note=e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()??"";
            // Distinguish explicitly named routes; never infer tray service from its family/type or dimensions.
            var m=System.Text.RegularExpressions.Regex.Match(note,@"\bCABLETRAY_[A-Z0-9_]+\b",System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            var known=MepServiceIdentity.Role(e);
            if(known is not null)
                sys=known switch {"powerTray"=>"CABLETRAY_DLZZ","fireTray"=>"CABLETRAY_BAOJING","weakTray"=>"CABLETRAY_RUODIAN",_=>""};
            else if(m.Success)sys=m.Value.ToUpperInvariant();
            else {var n=System.Text.RegularExpressions.Regex.Match(note,@"\b(fire alarm|residential power|weak current|emergency power)\b",System.Text.RegularExpressions.RegexOptions.IgnoreCase);if(n.Success)sys=n.Value.ToUpperInvariant();}
        } else if(e.get_Parameter(k)?.AsElementId() is ElementId sid && sid.Value>0)sys="type:"+sid.Value;
        var p=c.Origin;var z=c.CoordinateSystem.BasisZ;
        if(c.Shape is not (ConnectorProfileType.Round or ConnectorProfileType.Rectangular))return null;
        double w=c.Shape==ConnectorProfileType.Round?2*c.Radius:c.Width,h=c.Shape==ConnectorProfileType.Round?w:c.Height;
        return new(id,port,c.Domain.ToString(),sys,c.Shape.ToString(),w*Mm,h*Mm,p.X*Mm,p.Y*Mm,p.Z*Mm,z.X,z.Y,z.Z);
    }
    static IEnumerable<Solid> Bodies(GeometryElement geo){foreach(var o in geo){if(o is Solid s && s.Volume>1e-12)yield return s;else if(o is GeometryInstance g){using var sub=g.GetInstanceGeometry();foreach(var child in Bodies(sub))yield return child;}}}
    static XYZ[] Corners(BoundingBoxXYZ b,Transform t)=>(from x in new[]{b.Min.X,b.Max.X} from y in new[]{b.Min.Y,b.Max.Y} from z in new[]{b.Min.Z,b.Max.Z} select t.OfPoint(b.Transform.OfPoint(new XYZ(x,y,z)))).ToArray();
    static Outline Box(XYZ[] pts)=>new(new XYZ(pts.Min(v=>v.X),pts.Min(v=>v.Y),pts.Min(v=>v.Z)),new XYZ(pts.Max(v=>v.X),pts.Max(v=>v.Y),pts.Max(v=>v.Z)));
    static double[] V(XYZ p)=>[p.X*Mm,p.Y*Mm,p.Z*Mm];
    internal sealed record Blocker(long? LinkInstanceId,long ElementId,string Category,double VolumeMm3,double[] MinMm,double[] MaxMm,object? WallEvidence=null);
    internal static (List<Blocker> blockers,List<object> unknown) Corridor(Document d,Connector a,Connector b,XYZ? routeStart=null,XYZ? routeEnd=null,ElementId? otherAnchor=null,bool includeInsulation=false,bool alignProfileToRoute=false){
        var hits=new List<Blocker>();var unknown=new List<object>();
        var p=routeStart??a.Origin;var delta=(routeEnd??b.Origin)-p;var axis=delta.Normalize();var f=a.CoordinateSystem;var projection=f.BasisX-axis*f.BasisX.DotProduct(axis);
        if(projection.GetLength()<1e-8)projection=f.BasisY-axis*f.BasisY.DotProduct(axis);
        var routeWidth=XYZ.BasisZ.CrossProduct(axis);
        var x=alignProfileToRoute && routeWidth.GetLength()>1e-9 ? routeWidth.Normalize() : projection.Normalize();
        var y=axis.CrossProduct(x);
        using var loop=new CurveLoop();
        if(a.Shape==ConnectorProfileType.Round){
            double Outer(Connector c)=>c.Owner is Pipe pipe?Math.Max(c.Radius,(pipe.get_Parameter(BuiltInParameter.RBS_PIPE_OUTER_DIAMETER)?.AsDouble()??0)/2):c.Radius; double r=Math.Max(Outer(a),Outer(b));loop.Append(Arc.Create(p,r,0,Math.PI,x,y));loop.Append(Arc.Create(p,r,Math.PI,2*Math.PI,x,y));
        }else{
            var q=b.CoordinateSystem;
            double ex=(alignProfileToRoute?a.Width:Math.Max(a.Width,Math.Abs(q.BasisX.DotProduct(x))*b.Width+Math.Abs(q.BasisY.DotProduct(x))*b.Height))/2;
            double ey=(alignProfileToRoute?a.Height:Math.Max(a.Height,Math.Abs(q.BasisX.DotProduct(y))*b.Width+Math.Abs(q.BasisY.DotProduct(y))*b.Height))/2;
            var pts=new[]{p-x*ex-y*ey,p+x*ex-y*ey,p+x*ex+y*ey,p-x*ex+y*ey};
            for(int i=0;i<4;i++)loop.Append(Line.CreateBound(pts[i],pts[(i+1)%4]));
        }
        using var body=GeometryCreationUtilities.CreateExtrusionGeometry(new[]{loop},axis,delta.GetLength());
        void Scan(Document src,Transform transform,long? link){
            using var local=SolidUtils.CreateTransformed(body,transform.Inverse);using var bounds=Box(Corners(local.GetBoundingBox(),Transform.Identity));
            using var boxFilter=new BoundingBoxIntersectsFilter(bounds);using var catFilter=new ElementMulticategoryFilter(includeInsulation ? [..Categories,BuiltInCategory.OST_PipeInsulations,BuiltInCategory.OST_DuctInsulations] : Categories);
            using var coll=new FilteredElementCollector(src);using var opts=new Options{DetailLevel=ViewDetailLevel.Fine};
            var candidates=coll.WhereElementIsNotElementType().WherePasses(catFilter).WherePasses(boxFilter).Take(1001).ToArray();
            if(candidates.Length>1000){unknown.Add(new{linkInstanceId=link,reason="native_corridor_budget_exceeded"});return;}
            foreach(var el in candidates){
                if(link==null && (el.Id==a.Owner.Id || el.Id==b.Owner.Id || el.Id==otherAnchor))continue;
                try{using var geom=el.get_Geometry(opts);var count=0;double vol=0;
                    if(geom!=null)foreach(var s in Bodies(geom)){count++;using var hit=BooleanOperationsUtils.ExecuteBooleanOperation(local,s,BooleanOperationsType.Intersect);vol+=hit.Volume;}
                    if(count==0)unknown.Add(new{link,elementId=el.Id.Value,reason="no_native_solid"});
                    if(vol>1e-9){using var ob=Box(Corners(el.get_BoundingBox(null),transform));hits.Add(new(link,el.Id.Value,((BuiltInCategory)el.Category.Id.Value).ToString(),vol*Mm*Mm*Mm,V(ob.MinimumPoint),V(ob.MaximumPoint),el is Wall wall ? TrayRegisteredPartitionService.WallEvidence(wall) : null));}
                }catch(Exception ex)when(ex is not (OutOfMemoryException or OperationCanceledException)){unknown.Add(new{link,elementId=el.Id.Value,reason=ex.Message});}
            }
        }
        Scan(d,Transform.Identity,null);using var links=new FilteredElementCollector(d);
        foreach(var link in links.OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>()){
            if(link.GetLinkDocument() is Document ld)Scan(ld,link.GetTotalTransform(),link.Id.Value);
            else unknown.Add(new{linkInstanceId=link.Id.Value,reason="unloaded_link"});
        }
        return(hits,unknown);
    }
    internal static object Read(Document d,JsonElement p,JsonElement scan){
        var identity=RevitCommandRouter.Identity(d);var rev=RevitCommandRouter.Revision(d);
        if(JsonDefaults.String(p,"documentIdentity")!=identity || JsonDefaults.Int64(p,"expectedRevision")!=rev)throw new InvalidOperationException("Crossing survey requires matching document identity and revision.");
        JsonElement keys;if(!scan.TryGetProperty("portKeys",out keys)){using var all=new FilteredElementCollector(d);var open=all.OfClass(typeof(MEPCurve)).OfType<MEPCurve>().Where(e=>e is Pipe or CableTray or Duct).SelectMany(e=>e.ConnectorManager.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End && !c.IsConnected).Select(c=>$"{e.Id.Value}:{c.Id}")).Take(513).ToArray();if(open.Length>512)throw new ArgumentException("Open-port limit exceeded; supply an explicit scope.");keys=JsonSerializer.SerializeToElement(open);}if(keys.GetArrayLength()>512)throw new ArgumentException("Specify 1..512 unique open port keys.");
        var ports=new List<MepGapPairRules.Port>();var missing=new List<object>();var seen=new HashSet<(long,int)>();
        foreach(var key in keys.EnumerateArray()){var s=key.GetString()?.Split(':');if(s?.Length!=2||!long.TryParse(s[0],out var id)||id<=0||!int.TryParse(s[1],out var i)||i<0||!seen.Add((id,i)))throw new ArgumentException("Invalid or repeated port key.");
            var port=ReadPort(d,id,i);if(port!=null)ports.Add(port);else missing.Add(new{key=key.GetString(),reason="not_open_supported_curve_endpoint"});}
        var runs=new List<MepGapPairRules.Port>();
        if(scan.TryGetProperty("runIds",out var runIds)){if(runIds.GetArrayLength()>80)throw new ArgumentException("Run scope limit exceeded."); foreach(var value in runIds.EnumerateArray()){var id=value.GetInt64(); if(id<=0)throw new ArgumentException("Invalid run ID."); if(d.GetElement(new ElementId(id)) is MEPCurve curve && curve.Location is LocationCurve lc && lc.Curve is Line){var port=curve.ConnectorManager.Connectors.Cast<Connector>().FirstOrDefault(c=>c.ConnectorType==ConnectorType.End);if(port!=null && ReadConnector(d,id,port.Id,false) is {} result)runs.Add(result);}}}
        var pairs=new List<object>();
        var matching=MepGapPairRules.Find(ports);
        if(matching.Length>96)throw new BridgeException("crossing_survey_budget","More than 96 facing-pair candidates. Narrow the scan before starting native solid probes.");
        foreach(var q in matching){var a=Lookup(d,q.A.Owner,q.A.Id)!;var b=Lookup(d,q.B.Owner,q.B.Id)!;
            try{var rr=Corridor(d,a,b);pairs.Add(new{a=q.A,b=q.B,q.Reason,q.GapMm,rr.blockers,rr.unknown});}
            catch(Exception ex)when(ex is not (OperationCanceledException or OutOfMemoryException)){pairs.Add(new{a=q.A,b=q.B,q.Reason,q.GapMm,unknown=new[]{ex.Message}});}
        }
        return new{documentIdentity=identity,revision=rev,ports,missing,pairs,runs,readOnly=true};
    }
}
