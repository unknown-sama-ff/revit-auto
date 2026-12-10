using Autodesk.Revit.DB;
using System.Text.Json;
using System.Text.Json.Nodes;
namespace RevitAutoV27;

internal static class Drawing040Projection
{
    internal static void Validate(JsonElement op)=>Drawing040Rules.Validate(op);
    private static long[] HideViewMarks(View view)
    {
        var hidden=new List<long>();
        foreach(var category in new[]{BuiltInCategory.OST_Sections,BuiltInCategory.OST_Viewers,BuiltInCategory.OST_Cameras}){
            var id=new ElementId(category);
            if(!view.CanCategoryBeHidden(id))continue;
            view.SetCategoryHidden(id,true);
            if(!view.GetCategoryHidden(id))throw new BridgeException("drawing_mark_visibility_mismatch","Native view mark category did not hide: "+category);
            hidden.Add(id.Value);
        }
        return hidden.ToArray();
    }
    private static OperationReceipt FloorPlan(Document d,JsonElement op,ElementId type,ElementId levelId)
    {
        if(d.GetElement(levelId) is not Level level || d.GetElement(type) is not ViewFamilyType {ViewFamily:ViewFamily.FloorPlan})
            throw new BridgeException("invalid_operation","Floor plan requires a real floor plan type and level.");
        var o=Drawing040Rules.Triple(op,"originMm"); var span=Drawing040Rules.Triple(op,"spanMm");
        var v=ViewPlan.Create(d,type,levelId);
        if(v.ViewTemplateId!=ElementId.InvalidElementId)v.ViewTemplateId=ElementId.InvalidElementId;
        v.Name=JsonDefaults.String(op,"name")!;v.Scale=(int)JsonDefaults.Int64(op,"scale")!.Value;
        if(v.CanModifyDetailLevel())v.DetailLevel=ViewDetailLevel.Fine;
        v.CropBoxActive=true;v.CropBoxVisible=true;d.Regenerate();
        using var crop=v.CropBox;using var inverse=crop.Transform.Inverse;
        var center=inverse.OfPoint(new XYZ(o[0]/304.8,o[1]/304.8,o[2]/304.8));
        if(Math.Abs(inverse.BasisX.X-1)>1e-8 || Math.Abs(inverse.BasisY.Y-1)>1e-8)
            throw new BridgeException("drawing_plan_axis_mismatch","Rotated floor plan requires separately reviewed project axes.");
        crop.Min=new XYZ(center.X-span[0]/609.6,center.Y-span[1]/609.6,crop.Min.Z);
        crop.Max=new XYZ(center.X+span[0]/609.6,center.Y+span[1]/609.6,crop.Max.Z);v.CropBox=crop;
        using var range=v.GetViewRange();
        foreach(var plane in new[]{PlanViewPlane.ViewDepthPlane,PlanViewPlane.BottomClipPlane,PlanViewPlane.CutPlane,PlanViewPlane.TopClipPlane}){
            range.SetLevelId(plane,levelId);var shift=plane==PlanViewPlane.TopClipPlane?span[2]/2:plane==PlanViewPlane.CutPlane?0:-span[2]/2;
            range.SetOffset(plane,(o[2]+shift)/304.8-level.ProjectElevation);}
        v.SetViewRange(range);var hiddenMarkCategoryIds=HideViewMarks(v);d.Regenerate();
        using var actual=v.CropBox;using var measured=v.GetViewRange();
        var lo=actual.Transform.OfPoint(actual.Min);var hi=actual.Transform.OfPoint(actual.Max);
        bool incorrect=false;
        foreach(var plane in new[]{PlanViewPlane.ViewDepthPlane,PlanViewPlane.BottomClipPlane,PlanViewPlane.CutPlane,PlanViewPlane.TopClipPlane})
            incorrect|=measured.GetLevelId(plane)!=levelId || Math.Abs(measured.GetOffset(plane)-range.GetOffset(plane))*304.8>0.1;
        if(incorrect || !v.CropBoxVisible || v.ViewTemplateId!=ElementId.InvalidElementId || !v.CropBoxActive || v.Scale!=JsonDefaults.Int64(op,"scale") || Math.Abs((hi.X-lo.X)*304.8-span[0])>0.1 || Math.Abs((hi.Y-lo.Y)*304.8-span[1])>0.1 || Math.Abs((hi.X+lo.X)*152.4-o[0])>0.1 || Math.Abs((hi.Y+lo.Y)*152.4-o[1])>0.1)
            throw new BridgeException("drawing_plan_readback_failed","Floor plan native crop or level-relative vertical range differs.");
        return new([v.Id.Value],[]) {Evidence=new{viewId=v.Id.Value,levelId=levelId.Value,scale=v.Scale,hiddenMarkCategoryIds,detailLevel=v.DetailLevel.ToString(),detailLevelEditable=v.CanModifyDetailLevel(),nativeReadbackVerified=true}};
    }
    internal static JsonElement ResolveDimension(Document d,View view,JsonElement op)
    {
        Drawing040Rules.ValidateDimension(op);
        var axis=JsonDefaults.String(op,"axis")=="right"?view.RightDirection:view.UpDirection;
        var n=view.ViewDirection;
        var useEdge=JsonDefaults.String(op,"geometryReferenceKind")=="edge";
        var samples=new List<(double coordinate,double depth,double length,string reference)>();
        using var opts=new Options{ComputeReferences=true,View=view,IncludeNonVisibleObjects=false};
        var visible=new FilteredElementCollector(d,view.Id).WhereElementIsNotElementType().ToElementIds().ToHashSet();
        foreach(var el in op.GetProperty("sourceElementIds").EnumerateArray()){
            var id=new ElementId(el.GetInt64());
            if(!visible.Contains(id))throw new BridgeException("drawing_dimension_source_hidden","Source is not in the target view: "+id.Value);
            var e=d.GetElement(id)??throw new BridgeException("element_not_found","Dimension source element not found.");
            using var geo=e.get_Geometry(opts);
            if(geo==null)continue;
            foreach(var solid in geo.OfType<Solid>()){
                if(useEdge){
                    foreach(Edge edge in solid.Edges){
                        if(edge.Reference is not { } er || er.ElementId!=id)continue;
                        using var curve=edge.AsCurve();
                        if(curve is not Line line || !line.IsBound || Math.Abs(line.Direction.DotProduct(axis))>1e-6 ||
                           Math.Abs(line.Direction.DotProduct(n))>1e-6)continue;
                        var mid=(line.GetEndPoint(0)+line.GetEndPoint(1))*0.5;
                        samples.Add((mid.DotProduct(axis),mid.DotProduct(n),line.Length,er.ConvertToStableRepresentation(d)));
                    }
                }else foreach(Face f in solid.Faces){
                    if(f is not PlanarFace pf || pf.Reference==null || pf.Reference.ElementId!=id
                       || Math.Abs(pf.FaceNormal.DotProduct(axis))<=0.999)continue;
                    samples.Add((pf.Origin.DotProduct(axis),pf.Origin.DotProduct(n),0,pf.Reference.ConvertToStableRepresentation(d)));
                }
            }
        }
        XYZ InputPoint(string key){
            var q=op.GetProperty(key);
            return new XYZ(PlanRules.Number(q,"xMm")/304.8,PlanRules.Number(q,"yMm")/304.8,PlanRules.Number(q,"zMm")/304.8);
        }
        var a=InputPoint("start");var b=InputPoint("end");
        var expected=new[]{a.DotProduct(axis),b.DotProduct(axis)};Array.Sort(expected);
        var tolerance=0.1/304.8;
        if(samples.Count<2 || expected[1]-expected[0]<d.Application.ShortCurveTolerance)
            throw new BridgeException("drawing_dimension_reference_unavailable","No distinct referenceable extreme geometry in the target view.");
        var choices=expected.Select(v=>samples.Where(s=>Math.Abs(s.coordinate-v)<=tolerance)
            .OrderByDescending(s=>s.depth).ThenByDescending(s=>s.length).ThenBy(s=>s.reference,StringComparer.Ordinal).FirstOrDefault()).ToArray();
        if(choices.Any(s=>s.reference==null) || choices[0].reference==choices[1].reference)
            throw new BridgeException("drawing_dimension_reference_unavailable","Native view references do not reach both reviewed outer extremes.");
        // Keep the requested lane; align it to the actual view plane and proven extremes.
        var origin=view is ViewPlan vp && vp.GenLevel is Level lev
            ? new XYZ(0,0,lev.ProjectElevation) : view.Origin;
        var baseline=a-n*(a-origin).DotProduct(n);
        object Endpoint(double u){var pt=baseline+axis*(u-baseline.DotProduct(axis));return new{xMm=pt.X*304.8,yMm=pt.Y*304.8,zMm=pt.Z*304.8};}
        var mapped=JsonNode.Parse(op.GetRawText())!.AsObject();
        mapped.Remove("axis");mapped.Remove("sourceElementIds");mapped.Remove("geometryReferenceKind");mapped["operationType"]="create_dimension";
        mapped["start"]=JsonSerializer.SerializeToNode(Endpoint(choices[0].coordinate));
        mapped["end"]=JsonSerializer.SerializeToNode(Endpoint(choices[1].coordinate));
        mapped["references"]=JsonSerializer.SerializeToNode(new[]{choices[0].reference,choices[1].reference});
        return JsonSerializer.SerializeToElement(mapped);
    }
    internal static OperationReceipt Execute(Document doc,JsonElement op)
    {
        Validate(op);
        var typeId=new ElementId(JsonDefaults.Int64(op,"viewFamilyTypeId")!.Value);
        if(JsonDefaults.Int64(op,"planLevelId") is long levelId)return FloorPlan(doc,op,typeId,new ElementId(levelId));
        if(doc.GetElement(typeId) is not ViewFamilyType {ViewFamily:ViewFamily.Section}) throw new BridgeException("invalid_operation","Projection requires an existing section ViewFamilyType.");
        XYZ Vector(string key,double factor=1){var s=Drawing040Rules.Triple(op,key);return new XYZ(s[0]*factor,s[1]*factor,s[2]*factor);}
        var x=Vector("right"); var y=Vector("up");var z=x.CrossProduct(y);
        using var tr=Transform.Identity;tr.BasisX=x.Negate();tr.BasisY=y;tr.BasisZ=z.Negate();tr.Origin=Vector("originMm",1/304.8);
        var half=Vector("spanMm",0.5/304.8);
        using var bounds=new BoundingBoxXYZ {Transform=tr,Min=half.Negate(),Max=half};
        var v=ViewSection.CreateSection(doc,typeId,bounds);
        v.Name=JsonDefaults.String(op,"name")!;v.Scale=(int)JsonDefaults.Int64(op,"scale")!.Value;if(v.CanModifyDetailLevel())v.DetailLevel=ViewDetailLevel.Fine;
        var hiddenMarkCategoryIds=HideViewMarks(v);doc.Regenerate();
        if(op.TryGetProperty("isolateElementIds",out var requested)){
            var keep=requested.EnumerateArray().Select(i=>new ElementId(i.GetInt64())).ToHashSet();
            bool Scoped(Element e)=>e.Category?.CategoryType==CategoryType.Model || e is RevitLinkInstance;
            var elements=new FilteredElementCollector(doc,v.Id).WhereElementIsNotElementType().Where(Scoped).ToArray();
            if(!keep.IsSubsetOf(elements.Select(e=>e.Id)))throw new BridgeException("drawing_isolation_missing_source","Requested component not visible in projection.");
            var hide=elements.Where(e=>!keep.Contains(e.Id)&&e.CanBeHidden(v)).Select(e=>e.Id).ToList();
            if(hide.Count>0)v.HideElements(hide);
            doc.Regenerate();
            var visible=new FilteredElementCollector(doc,v.Id).WhereElementIsNotElementType().Where(Scoped).Where(e=>!e.IsHidden(v)).Select(e=>e.Id).ToHashSet();
            if(!visible.SetEquals(keep))throw new BridgeException("drawing_isolation_incomplete","Could not permanently isolate exactly the requested visible components.");
        }
        using var crop=v.CropBox;
        var rightDot=v.RightDirection.DotProduct(x); var upDot=v.UpDirection.DotProduct(y);
        var directionDot=v.ViewDirection.DotProduct(z);
        if(!v.CropBoxActive || v.Scale!=JsonDefaults.Int64(op,"scale") || Math.Abs(directionDot)<1-1e-8 || upDot<1-1e-8 || rightDot<1-1e-8 || v.Name!=JsonDefaults.String(op,"name")) throw new BridgeException("drawing_projection_readback_failed",$"Native projection frame mismatch: crop={v.CropBoxActive}, scale={v.Scale}, rightDot={rightDot:G17}, upDot={upDot:G17}, directionDot={directionDot:G17}.");
        var points=(from xx in new[]{crop.Min.X,crop.Max.X} from yy in new[]{crop.Min.Y,crop.Max.Y} from zz in new[]{crop.Min.Z,crop.Max.Z} select crop.Transform.OfPoint(new XYZ(xx,yy,zz))-tr.Origin).ToArray();
        var far=v.get_Parameter(BuiltInParameter.VIEWER_BOUND_OFFSET_FAR)?.AsDouble();
        var xMin=points.Min(p=>p.DotProduct(x)); var xMax=points.Max(p=>p.DotProduct(x));
        var yMin=points.Min(p=>p.DotProduct(y)); var yMax=points.Max(p=>p.DotProduct(y));
        if(far==null || new[]{xMin+half.X,xMax-half.X,yMin+half.Y,yMax-half.Y,far.Value-2*half.Z}.Any(e=>Math.Abs(e)*304.8>0.1)) throw new BridgeException("drawing_projection_readback_failed",$"Native section extents mismatch: U=[{xMin*304.8:G17},{xMax*304.8:G17}], V=[{yMin*304.8:G17},{yMax*304.8:G17}], farMm={far*304.8:G17}.");

        return new([v.Id.Value],[]) {Evidence=new {viewId=v.Id.Value,name=v.Name,scale=v.Scale,detailLevel=v.DetailLevel.ToString(),detailLevelEditable=v.CanModifyDetailLevel(),nativeReadbackVerified=true,actualRight=new[]{v.RightDirection.X,v.RightDirection.Y,v.RightDirection.Z}}};
    }
}