using System.Text.Json;
using Autodesk.Revit.DB;
namespace RevitAutoV27;

// Read-only: no view activation, transaction or temporary element is required.
internal static class Drawing040Source
{
    private static double[] Vec(XYZ p,double factor=1)=>[p.X*factor,p.Y*factor,p.Z*factor];
    private static object VisibleLinkedGrids(Document doc,View view)
    {
        var candidates=new List<object>();var unresolved=new List<object>();
        if(view is not ViewPlan)return new { candidates,unresolved };
        using var instances=new FilteredElementCollector(doc);
        foreach(var link in instances.OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().Take(64)){
            try {
                if(link.GetLinkDocument() is not { } linked)continue;
                using var transform=link.GetTotalTransform();
                using var visible=new FilteredElementCollector(doc,view.Id,link.Id);
                var grids=visible.OfClass(typeof(Grid)).Cast<Grid>().Take(201).ToArray();
                if(grids.Length>200){unresolved.Add(new {linkId=link.Id.Value,reason="linked_grid_count_unverified"});continue;}
                foreach(var grid in grids){
                    using var curve=grid.Curve;
                    if(curve is not Line line || !line.IsBound || !grid.Document.Equals(linked))continue;
                    using var local=new Reference(grid);
                    using var host=local.CreateLinkReference(link);
                    var token=host.ConvertToStableRepresentation(doc);
                    using var parsed=Reference.ParseFromStableRepresentation(doc,token);
                    if(parsed.ElementId!=link.Id||parsed.LinkedElementId!=grid.Id||
                       parsed.ConvertToStableRepresentation(doc)!=token||
                       parsed.ElementReferenceType!=host.ElementReferenceType)continue;
                    candidates.Add(new { linkId=link.Id.Value,gridId=grid.Id.Value,grid.Name,stableReference=token,
                       startMm=Vec(transform.OfPoint(line.GetEndPoint(0)),304.8),endMm=Vec(transform.OfPoint(line.GetEndPoint(1)),304.8),
                       dimensionSuitabilityVerified=false });
                }
            }catch(Exception ex)when(ex is not (OutOfMemoryException or OperationCanceledException)){
                unresolved.Add(new {linkId=link.Id.Value,reason=ex.GetType().Name});
            }
        }
        return new {candidates,unresolved};
    }
    // Coordinates are in the same paper-space basis as annotation rectangles.
    // Read only fixed built-ins, never enumerate instance parameters.
    private static object? PlanEvidence(Document doc, View view)
    {
        if(view is not ViewPlan || !view.CropBoxActive || view.Scale<=0)return null;
        using var crop=view.CropBox;
        if(crop==null)return null;
        var origin=view.Origin;
        var right=view.RightDirection;var up=view.UpDirection;
        double[] Paper(XYZ p)=>[(p-origin).DotProduct(right)*304.8/view.Scale,(p-origin).DotProduct(up)*304.8/view.Scale];
        using var tr=crop.Transform;
        if(tr.BasisX.DotProduct(right)<.999999 || tr.BasisY.DotProduct(up)<.999999)return null;
        var lo=Paper(tr.OfPoint(crop.Min));var hi=Paper(tr.OfPoint(crop.Max));
        using var manager=view.GetCropRegionShapeManager();
        if(manager.ShapeSet || manager.NumberOfSplitRegions!=1)return null;
        var ducts=new List<object>();
        using var collector=new FilteredElementCollector(doc,view.Id);
        foreach(var duct in collector.OfClass(typeof(Autodesk.Revit.DB.Mechanical.Duct))
            .Cast<Autodesk.Revit.DB.Mechanical.Duct>().OrderBy(x=>x.Id.Value).Take(500)){
            if(duct.Location is not LocationCurve {Curve:Line line} || Math.Abs(line.Direction.Z)>1e-6)continue;
            var bottom=duct.get_Parameter(BuiltInParameter.RBS_DUCT_BOTTOM_ELEVATION);
            var width=duct.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM);
            var height=duct.get_Parameter(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM);
            if(bottom?.HasValue!=true||width?.HasValue!=true||height?.HasValue!=true)continue;
            var mid=line.Evaluate(.5,true);var p=Paper(mid);
            if(p[0]<=lo[0]||p[1]<=lo[1]||p[0]>=hi[0]||p[1]>=hi[1])continue;
            ducts.Add(new {id=duct.Id.Value,anchor=p,centerMm=Vec(mid,304.8),widthMm=width.AsDouble()*304.8,
                heightMm=height.AsDouble()*304.8,bottomMm=bottom.AsDouble()*304.8});
        }
        return new {originMm=Vec(origin,304.8),right=Vec(right),up=Vec(up),bounds=new[]{lo[0],lo[1],hi[0],hi[1]},ducts};
    }
    private static object? ReviewExistingTag(Element e)
    {
        if(e is not IndependentTag tag)return null;
        try {
            var references=tag.GetTaggedReferences().Take(9).Select(r=>new { elementId=r.ElementId.Value,linkedElementId=r.LinkedElementId.Value }).ToArray();
            return new {supported=references.Length<=8,tag.HasLeader,text=tag.TagText,references};
        }catch(Exception ex)when(ex is not (OutOfMemoryException or OperationCanceledException)){
            return new {supported=false,reason=ex.GetType().Name};
        }
    }

    // Obtain model-space vertices only for genuine straight-edged solids. Curved and
    // mesh geometry falls back to conservative native boxes; do not invent diameters.
    private static List<double[]>? PolyhedronVertices(GeometryElement? geometry)
    {
        if(geometry==null)return null;
        var pts=new List<double[]>();var seen=new HashSet<(double,double,double)>();
        bool Walk(GeometryElement g,int depth){
            if(depth>4)return false;
            foreach(var item in g){
                if(item is GeometryInstance instance){using var ig=instance.GetInstanceGeometry(); if(ig==null||!Walk(ig,depth+1))return false;}
                else if(item is Mesh)return false;
                else if(item is Solid solid && solid.Faces.Size>0){
                    foreach(Edge edge in solid.Edges){
                        using var c=edge.AsCurve();if(c is not Line)return false;
                        for(var i=0;i<2;i++){
                            var v=c.GetEndPoint(i);
                            if(seen.Add((v.X,v.Y,v.Z)))pts.Add(Vec(v,304.8));
                            if(pts.Count>512)return false;
                        }
                    }
                }
            }return true;
        }
        return Walk(geometry,0)&&pts.Count>=4?pts:null;
    }
    private static object Row(Document d,Element e)
    {
        using var box=e.get_BoundingBox(null);
        if(box==null) throw new BridgeException("drawing_geometry_missing","No model bounding box for "+e.Id.Value);
        var t=box.Transform;
        var corners=(from x in new[]{box.Min.X,box.Max.X} from y in new[]{box.Min.Y,box.Max.Y} from z in new[]{box.Min.Z,box.Max.Z} select Vec(t.OfPoint(new XYZ(x,y,z)),304.8)).ToList();
        var axis=e.Location is LocationCurve {Curve:Line line}?line.Direction:e is FamilyInstance fi?fi.GetTransform().BasisX:null;
        var cm=e is MEPCurve curve?curve.ConnectorManager:(e as FamilyInstance)?.MEPModel?.ConnectorManager;
        var ends=new List<object>();
        if(cm!=null) foreach(Connector c in cm.Connectors)
        {
            if(c.ConnectorType!=ConnectorType.End) continue;
            var shape=c.Shape; var frame=c.CoordinateSystem;
            ends.Add(new{id=c.Id,originMm=Vec(c.Origin,304.8),outward=Vec(frame.BasisZ),widthAxis=Vec(frame.BasisX),domain=c.Domain.ToString(),shape=shape.ToString(),system=c.MEPSystem?.Name,diameterMm=shape==ConnectorProfileType.Round?(double?)(c.Radius*609.6):null,widthMm=shape is ConnectorProfileType.Rectangular or ConnectorProfileType.Oval?(double?)(c.Width*304.8):null,heightMm=shape is ConnectorProfileType.Rectangular or ConnectorProfileType.Oval?(double?)(c.Height*304.8):null});
        }
        var faces=new List<object>();
        using var opts=new Options{ComputeReferences=true,DetailLevel=ViewDetailLevel.Fine};
        using var geometry=e.get_Geometry(opts);
        if(geometry!=null) foreach(var solid in geometry.OfType<Solid>()) foreach(Face f in solid.Faces)
        {
            if(f is not PlanarFace pf || pf.Reference==null || pf.Reference.ElementId!=e.Id) continue;
            if(faces.Count>=256) throw new BridgeException("drawing_evidence_limit","Source exceeds 256 referenceable faces.");
            faces.Add(new{stable=pf.Reference.ConvertToStableRepresentation(d),normal=Vec(pf.FaceNormal),pointMm=Vec(pf.Origin,304.8)});
        }
        var materialNames=e.GetMaterialIds(false).Select(mid=>d.GetElement(mid) as Material).Where(m=>m!=null).Select(m=>m!.Name).Distinct().OrderBy(n=>n).ToArray();
        return new{nativeTypeName=d.GetElement(e.GetTypeId())?.Name,materialNames,categoryId=e.Category?.Id.Value,verticesMm=PolyhedronVertices(geometry),faces,id=e.Id.Value,uniqueId=e.UniqueId,category=e.Category?.Name,typeId=e.GetTypeId().Value,levelId=e.LevelId.Value,cornersMm=corners,axis=axis==null?null:Vec(axis),connectors=ends};
    }

    private static double? PaperDimension(ILookup<long,Element> frames,FamilySymbol s,BuiltInParameter key)
    {
        var value=s.get_Parameter(key)?.AsDouble();
        if(value>0)return value*304.8;
        var instances=frames[s.Id.Value];
        var samples=new List<double>();
        foreach(var inst in instances){
            var dim=inst.get_Parameter(key)?.AsDouble();
            if(dim>0){samples.Add(dim.Value*304.8);continue;}
            if(inst.Document.GetElement(inst.OwnerViewId) is not ViewSheet sh)continue;
            var sheet=sh.Outline;using var box=inst.get_BoundingBox(sh);if(box==null)continue;
            var a=box.Transform.OfPoint(box.Min);var b=box.Transform.OfPoint(box.Max);
            // Sheet.Outline can expand for off-sheet content. Accept only a frame corroborated by all native sheet edges.
            if(Math.Abs(a.X-sheet.Min.U)*304.8>1 || Math.Abs(a.Y-sheet.Min.V)*304.8>1 ||
                Math.Abs(b.X-sheet.Max.U)*304.8>1 || Math.Abs(b.Y-sheet.Max.V)*304.8>1)continue;
            samples.Add((key==BuiltInParameter.SHEET_WIDTH?sheet.Max.U-sheet.Min.U:sheet.Max.V-sheet.Min.V)*304.8);
        }
        return samples.Count>0 && samples.Max()-samples.Min()<=0.1?samples.Average():null;
    }
    internal static object Read(Document doc,JsonElement args)
    {
        if(!args.TryGetProperty("elementIds",out var a) || a.ValueKind!=JsonValueKind.Array || a.GetArrayLength() is <1 or >500) throw new BridgeException("invalid_input","Supply 1..500 explicit source element IDs.");
        var ids=a.EnumerateArray().Select(n=>n.TryGetInt64(out var i)&&i>0?i:throw new BridgeException("invalid_input","Invalid source ID.")).ToArray();
        if(ids.Distinct().Count()!=ids.Length) throw new BridgeException("invalid_input","Duplicate source IDs.");
        var elements=ids.Select(i=>Row(doc,doc.GetElement(new ElementId(i))??throw new BridgeException("element_not_found","Source not found: "+i))).ToArray();
        var floorPlanTypes=NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().Where(v=>v.ViewFamily==ViewFamily.FloorPlan).Select(v=>new{id=v.Id.Value,name=v.Name}).ToArray());
        var levels=NativeCollector.Run(doc,_c => _c.OfClass(typeof(Level)).Cast<Level>().Select(l=>new{id=l.Id.Value,name=l.Name,elevationMm=l.ProjectElevation*304.8}).ToArray());
        var sectionTypes=NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().Where(v=>v.ViewFamily==ViewFamily.Section).Select(v=>new{id=v.Id.Value,name=v.Name}).ToArray());
        var frames=NativeCollector.Run(doc,_c => _c.OfCategory(BuiltInCategory.OST_TitleBlocks).WhereElementIsNotElementType().ToLookup(e=>e.GetTypeId().Value));
        double[]? FrameOrigin(FamilySymbol symbol)
        {
            var points=new List<double[]>();
            foreach(var frame in frames[symbol.Id.Value])
            {
                if(doc.GetElement(frame.OwnerViewId) is not ViewSheet view)continue;
                using var box=frame.get_BoundingBox(view);
                if(box==null)continue;
                var pt=box.Transform.OfPoint(box.Min);
                points.Add([pt.X*304.8,pt.Y*304.8]);
            }
            if(points.Count==0 || points.Any(p=>Math.Abs(p[0]-points[0][0])>0.1||Math.Abs(p[1]-points[0][1])>0.1))return null;
            return points[0];
        }
        var titleBlocks=NativeCollector.Run(doc,_c => _c.OfCategory(BuiltInCategory.OST_TitleBlocks).WhereElementIsElementType().Cast<FamilySymbol>().Select(s=>new{id=s.Id.Value,name=s.Name,family=s.FamilyName,paperOriginMm=FrameOrigin(s),widthMm=PaperDimension(frames,s,BuiltInParameter.SHEET_WIDTH),heightMm=PaperDimension(frames,s,BuiltInParameter.SHEET_HEIGHT)}).ToArray());
        object? sheet=null;
        if(args.TryGetProperty("sheetId",out var sid)){
            var sh=doc.GetElement(new ElementId(sid.GetInt64())) as ViewSheet??throw new BridgeException("invalid_input","Sheet not found.");
            var rotations=sh.GetAllViewports().Select(i=>doc.GetElement(i)).OfType<Viewport>().ToDictionary(x=>x.ViewId,x=>x.Rotation.ToString());
              var views=sh.GetAllPlacedViews().Select(i=>doc.GetElement(i)).OfType<View>().Select(v=>{
                using var collector=new FilteredElementCollector(doc,v.Id).WhereElementIsNotElementType();
                var annotations=collector.Where(e=>e.OwnerViewId==v.Id && (e is TextNote || e is Dimension || e is IndependentTag)).Take(2001).ToArray();
                if(annotations.Length>2000)throw new BridgeException("drawing_evidence_limit","More than 2000 visible annotations in a view.");
                object? trueNorth=null;
                if(v is ViewPlan && doc.ActiveProjectLocation is ProjectLocation loc) {
                    var origin=loc.GetProjectPosition(XYZ.Zero);
                    var right=loc.GetProjectPosition(v.RightDirection);
                    var up=loc.GetProjectPosition(v.UpDirection);
                    var nr=right.NorthSouth-origin.NorthSouth;var nu=up.NorthSouth-origin.NorthSouth;
                    var length=Math.Sqrt(nr*nr+nu*nu);
                    if(double.IsFinite(length)&&Math.Abs(length-1)<.0001)
                        trueNorth=new {right=nr/length,up=nu/length,basis="active_project_location_northing_gradient_in_view"};
                }
                var solidFilterColors=v is ViewPlan?v.GetFilters().Select(id=>{
                    using var g=v.GetFilterOverrides(id);
                    var c=g.SurfaceForegroundPatternColor;
                    var solid=doc.GetElement(g.SurfaceForegroundPatternId) is FillPatternElement fill && fill.GetFillPattern().IsSolidFill;
                    return new {id=id.Value,name=doc.GetElement(id)?.Name,visible=v.GetFilterVisibility(id),enabled=v.GetIsFilterEnabled(id),
                       solid=solid&&g.IsSurfaceForegroundPatternVisible, rgb=c.IsValid?new[]{(int)c.Red,(int)c.Green,(int)c.Blue}:null};
                }).Where(f=>f.enabled&&f.visible&&f.solid&&f.rgb!=null).ToArray():null;
                return new{id=v.Id.Value,name=v.Name,scale=v.Scale,templateId=v.ViewTemplateId.Value,trueNorth,solidFilterColors,linkedGridEvidence=VisibleLinkedGrids(doc,v),planEvidence=PlanEvidence(doc,v),viewportRotation=rotations.GetValueOrDefault(v.Id),annotations=annotations.Select(e=>{using var b=e.get_BoundingBox(v); object? rect=null;
                    if(b!=null){var pts=from x in new[]{b.Min.X,b.Max.X} from y in new[]{b.Min.Y,b.Max.Y} from z in new[]{b.Min.Z,b.Max.Z} select b.Transform.OfPoint(new XYZ(x,y,z))-v.Origin;
                        var px=pts.Select(p=>p.DotProduct(v.RightDirection)*304.8/v.Scale).ToArray();var py=pts.Select(p=>p.DotProduct(v.UpDirection)*304.8/v.Scale).ToArray();rect=new[]{px.Min(),py.Min(),px.Max(),py.Max()};}
                    return new{id=e.Id.Value,kind=e.GetType().Name,typeId=e.GetTypeId().Value,text=(e as TextNote)?.Text,tagEvidence=ReviewExistingTag(e),referenceCount=(e as Dimension)?.References?.Size,areReferencesAvailable=(e as Dimension)?.AreReferencesAvailable,valueMm=(e as Dimension)?.Value*304.8,textSizeMm=doc.GetElement(e.GetTypeId())?.get_Parameter(BuiltInParameter.TEXT_SIZE)?.AsDouble()*304.8,rect};}).ToArray()};
            }).ToArray();
            using var visibleCollector=new FilteredElementCollector(doc,sh.Id);
            var sheetVisible=visibleCollector.WhereElementIsNotElementType().ToElementIds().ToHashSet();
            using var ownedCollector=new FilteredElementCollector(doc);
            var paperMetadata=ownedCollector.OwnedByView(sh.Id).WhereElementIsNotElementType().Where(e=>e.GetType()==typeof(Element)&&e.Category is null)
                .Take(256).Select(e=>new { id=e.Id.Value, visible=sheetVisible.Contains(e.Id), nativeNonPrintable=AnnotationCreationService.IsEmptySheetMetadata(e,sh,sheetVisible.Contains(e.Id)) }).ToArray();
            var noTitleViewportTypes=sh.GetAllViewports().Select(doc.GetElement).OfType<Viewport>().Take(20)
                .SelectMany(v=>v.GetValidTypes()).Distinct().Select(doc.GetElement).OfType<ElementType>()
                .Where(t=>t.get_Parameter(BuiltInParameter.VIEWPORT_ATTR_SHOW_LABEL)?.AsInteger()==0)
                .Select(t=> new {id=t.Id.Value,t.Name}).ToArray();
            sheet=new {id=sh.Id.Value,name=sh.Name,number=sh.SheetNumber,paperMetadata,noTitleViewportTypes,fields=new {drawnBy=sh.get_Parameter(BuiltInParameter.SHEET_DRAWN_BY)?.AsString(),checkedBy=sh.get_Parameter(BuiltInParameter.SHEET_CHECKED_BY)?.AsString(),issueDate=sh.get_Parameter(BuiltInParameter.SHEET_ISSUE_DATE)?.AsString()},views};
        }
        using var regionTypes=new FilteredElementCollector(doc);
        var filledRegionTypes=regionTypes.OfClass(typeof(FilledRegionType)).WhereElementIsElementType().Cast<FilledRegionType>()
            .Take(256).Select(t=>new {id=t.Id.Value,t.Name}).ToArray();
        using var draftingCollector=new FilteredElementCollector(doc);
        var draftingTypes=draftingCollector.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .Where(t=>t.ViewFamily==ViewFamily.Drafting).Select(t=>new {id=t.Id.Value,t.Name}).ToArray();
        return new{elements,floorPlanTypes,levels,sectionTypes,titleBlocks,filledRegionTypes,draftingTypes,sheet,readOnly=true};
    }
}
