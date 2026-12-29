using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

internal static class MepPenetrationSleevesService
{
    const double Mm=304.8, Tol=0.1/Mm;
    private static BridgeException Invalid(string s)=>MepPenetrationSleevesRules.Invalid(s);
    private sealed record Crossing(XYZ Center,XYZ Axis,double Bore,double Length,XYZ? WidthAxis=null,double Width=0,double Height=0);
    private sealed record Envelope(XYZ Center,XYZ Axis,double Bore,double Length,XYZ? WidthAxis=null,double Width=0,double Height=0);
    private static IEnumerable<Solid> Solids(GeometryElement geo) {
        foreach(var obj in geo) { if(obj is Solid s && s.Volume>1e-10) yield return s;
            else if(obj is GeometryInstance g) foreach(var child in Solids(g.GetInstanceGeometry())) yield return child; } }
    private static (FamilySymbol,Level) Assets(Document d,MepPenetrationSleevesRules.Input input,MepPenetrationSleevesRules.Row r) {
        if(d.GetElement(new ElementId(r.SymbolId ?? input.SymbolId)) is not FamilySymbol sym ||
            sym.Category?.Id.Value!=(long)BuiltInCategory.OST_GenericModel ||
            sym.Family.FamilyPlacementType is not (FamilyPlacementType.OneLevelBased or FamilyPlacementType.WorkPlaneBased) ||
            d.GetElement(new ElementId(input.LevelId)) is not Level level)
            throw Invalid("Specify an unhosted one-level or work-plane-based generic model sleeve symbol and a native level.");
        return (sym,level);
    }
    private static XYZ OrthogonalBasisX(XYZ axis) {
        var seed=Math.Abs(axis.DotProduct(XYZ.BasisZ))<0.9?XYZ.BasisZ:XYZ.BasisX;
        return seed.CrossProduct(axis).Normalize();
    }
    private static Crossing ReadCrossing(Document d,MepPenetrationSleevesRules.Row r) {
        if(d.GetElement(new ElementId(r.CurveId)) is not MEPCurve curve || curve.Location is not LocationCurve {Curve:Line axis} ||
            d.GetElement(new ElementId(r.LinkInstanceId)) is not RevitLinkInstance link ||
            link.GetLinkDocument()?.GetElement(new ElementId(r.LinkedHostId)) is not Element host ||
            host is not (Wall or Floor)) throw Invalid("Registered pipe and linked wall/floor must resolve.");
        double? thickness=host is Wall wall?wall.Width:(host as Floor)?.FloorType.get_Parameter(BuiltInParameter.FLOOR_ATTR_THICKNESS_PARAM)?.AsDouble();
        if(thickness==null || Math.Abs(thickness.Value-r.ThicknessMm/Mm)>Tol) throw Invalid("Registered host thickness mismatch.");
        double outer=0,width=0,height=0; XYZ? wx=null;
        if(r.PipeId is not null && curve is Pipe p) {
            if(r.DiameterMm is not double dn || Math.Abs(p.Diameter-dn/Mm)>Tol) throw Invalid("Registered pipe diameter mismatch.");
            outer=p.get_Parameter(BuiltInParameter.RBS_PIPE_OUTER_DIAMETER)?.AsDouble() ?? 0;
            if(outer<=0) throw Invalid("Native pipe outside diameter unavailable.");
        } else if((r.DuctId is not null && curve is Duct) || (r.CableTrayId is not null && curve is CableTray)) {
            if(r.CableTrayId is not null && (host is not Wall wallHost || wallHost.WallType.Kind!=WallKind.Basic ||
               wallHost.StructuralUsage!=StructuralWallUsage.NonBearing ||
               wallHost.get_Parameter(BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT)?.AsInteger()!=0))
                throw Invalid("Tray penetration requires a verified non-structural basic wall.");
            var domain=r.CableTrayId is not null ? Domain.DomainCableTrayConduit : Domain.DomainHvac;
            var ends=curve.ConnectorManager.Connectors.Cast<Connector>().Where(x=>x.ConnectorType==ConnectorType.End).ToArray();
            if(ends.Length!=2 || r.WidthMm is not double w || r.HeightMm is not double h ||
                ends.Any(e=>e.Shape!=ConnectorProfileType.Rectangular || e.Domain!=domain ||
                Math.Abs(e.Width-w/Mm)>Tol || Math.Abs(e.Height-h/Mm)>Tol ||
                Math.Abs(e.CoordinateSystem.BasisZ.DotProduct(axis.Direction))<1-1e-8) ||
                Math.Abs(ends[0].CoordinateSystem.BasisX.DotProduct(ends[1].CoordinateSystem.BasisX))<1-1e-8)
                throw Invalid("Registered duct sizes/roll/frame disagree with native rectangular connectors.");
            wx=ends[0].CoordinateSystem.BasisX.Normalize();width=ends[0].Width;height=ends[0].Height;
        } else throw Invalid("Registered curve class mismatch.");
        var transform=link.GetTotalTransform();
        var local=axis.CreateTransformed(transform.Inverse);
        var intervals=new List<(double a,double b)>();
        using var opts=new SolidCurveIntersectionOptions();
        using var geomOpts=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var geo=host.get_Geometry(geomOpts);
        foreach(var solid in Solids(geo)) {
            using var hit=solid.IntersectWithCurve(local,opts);
            for(int i=0;i<hit.SegmentCount;i++){using var c=hit.GetCurveSegment(i);
                double At(int n)=>(transform.OfPoint(c.GetEndPoint(n))-axis.GetEndPoint(0)).DotProduct(axis.Direction);
                var a=At(0);var b=At(1); intervals.Add((Math.Min(a,b),Math.Max(a,b))); } }
        if(intervals.Count==0) throw Invalid("No native crossing at registered element.");
        var sorted=intervals.OrderBy(v=>v.a).ToArray(); var start=sorted[0].a; var end=sorted[0].b;
        foreach(var next in sorted.Skip(1)){if(next.a>end+Tol) throw Invalid("Multiple distinct crossing solids; registration is ambiguous."); end=Math.Max(end,next.b);}
        if(start<=Tol || end>=axis.Length-Tol) throw Invalid("Pipe does not pass through both host faces.");
        var center=axis.GetEndPoint(0)+axis.Direction*((start+end)/2);
        if(center.DistanceTo(new XYZ(r.X/Mm,r.Y/Mm,r.Z/Mm))>Tol) throw Invalid("Registered center does not agree with actual native solid crossing midpoint.");
        return new(center,axis.Direction,outer,end-start,wx,width,height);
    }
    // Read the actual inner cylindrical face and physical axial extents, not a family transform or a name.
    private static Envelope ReadEnvelope(FamilyInstance instance) {
        using var geomOpts=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var geometry=instance.get_Geometry(geomOpts);
        return ReadRoundSolids(Solids(geometry).ToArray());
    }
    private static Envelope ReadRoundSolids(Solid[] solids) {
        var faces=solids.SelectMany(s=>s.Faces.Cast<Face>()).OfType<CylindricalFace>().ToArray();
        if(faces.Length<2) throw Invalid("Sleeve must have a native coaxial hollow cylinder.");
        var axis=faces[0].Axis.Normalize(); var origin=faces[0].Origin;
        foreach(var f in faces) if(Math.Abs(f.Axis.Normalize().DotProduct(axis))<1-1e-8 || (f.Origin-origin).CrossProduct(axis).GetLength()>Tol) throw Invalid("Ambiguous sleeve axis.");
        var boreFaces=faces.Where(f=>{var bb=f.GetBoundingBox(); var uv=new UV((bb.Min.U+bb.Max.U)/2,(bb.Min.V+bb.Max.V)/2); var radial=f.Evaluate(uv)-origin;
            radial-=axis*radial.DotProduct(axis); return radial.GetLength()>Tol && f.ComputeNormal(uv).DotProduct(radial.Normalize()) < -0.999;}).ToArray();
        if(boreFaces.Length==0) throw Invalid("No inner bore face.");
        double Radius(CylindricalFace f)=>f.get_Radius(0).GetLength();
        var bore=2*boreFaces.Min(Radius);
        var lengths=solids.SelectMany(s=>s.Edges.Cast<Edge>()).SelectMany(e=>e.Tessellate()).Select(p=>(p-origin).DotProduct(axis)).ToArray();
        var lo=lengths.Min();var hi=lengths.Max();
        if(hi-lo<=Tol || !faces.Any(f=>2*Radius(f)>bore+Tol)) throw Invalid("Invalid sleeve material envelope.");
        // Entire interval must have a physical bore: reject end caps and blind holes.
        using var line=Line.CreateBound(origin+axis*(lo-Tol),origin+axis*(hi+Tol));
        using var options=new SolidCurveIntersectionOptions(); foreach(var s in solids) { using var h=s.IntersectWithCurve(line,options); if(h.SegmentCount>0) throw Invalid("Sleeve bore is not open end to end."); }
        return new(origin+axis*((lo+hi)/2),axis,bore,hi-lo);
    }
    // A rectangular mouth is the inner loop of an annular native end face, never a bounding box.
    private sealed record Mouth(XYZ Center,XYZ X,double W,double H,XYZ Normal);
    private static Mouth? Rectangle(CurveLoop loop,XYZ normal) {
        var lines=loop.ToArray(); if(lines.Length!=4 || lines.Any(e=>e is not Line))return null;
        var pts=lines.Select(e=>e.GetEndPoint(0)).ToArray();
        var sides=Enumerable.Range(0,4).Select(i=>pts[(i+1)%4]-pts[i]).ToArray();
        if(sides.Any(v=>v.GetLength()<=Tol) || (sides[0]+sides[2]).GetLength()>Tol || (sides[1]+sides[3]).GetLength()>Tol ||
            Math.Abs(sides[0].Normalize().DotProduct(sides[1].Normalize()))>1e-8) return null;
        return new((pts[0]+pts[2])/2,sides[0].Normalize(),sides[0].GetLength(),sides[1].GetLength(),normal.Normalize());
    }
    private static Envelope RectEnvelope(FamilyInstance f,Crossing c) {
        using var geomOpts=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var geo=f.get_Geometry(geomOpts);
        return ReadRectSolids(Solids(geo).ToArray(),c);
    }
    private static Envelope ReadRectSolids(Solid[] solids,Crossing c) {
        var mouths=new List<Mouth>();
        foreach(var face in solids.SelectMany(s=>s.Faces.Cast<Face>()).OfType<PlanarFace>()) {
            var loops=face.GetEdgesAsCurveLoops();if(loops.Count!=2)continue;
            var rectangles=loops.Select(l=>Rectangle(l,face.FaceNormal)).ToArray();
            if(rectangles.Any(r=>r==null))continue;
            // Outer+inner boundaries on the same planar face. A closed inner wire on material is the aperture.
            var r=rectangles.OrderBy(v=>v!.W*v.H).First()!;mouths.Add(r);
        }
        if(mouths.Count!=2)throw Invalid("Expected two native annular rectangular end faces on a through sleeve.");
        var a=mouths[0];var b=mouths[1];var delta=b.Center-a.Center;
        if(delta.GetLength()<=Tol || Math.Abs(delta.Normalize().DotProduct(a.Normal))<1-1e-8 || a.Normal.DotProduct(b.Normal)>-1+1e-8)
            throw Invalid("Sleeve mouths are not coaxial/opposed.");
        var axis=delta.Normalize();var x=a.X;var y=axis.CrossProduct(x).Normalize();
        bool same=Math.Abs(x.DotProduct(b.X))>1-1e-8;
        if(!same && Math.Abs(y.DotProduct(b.X))<1-1e-8 || Math.Abs(a.W-(same?b.W:b.H))>Tol || Math.Abs(a.H-(same?b.H:b.W))>Tol)
            throw Invalid("Rectangular mouth dimensions or roll do not match at both ends.");
        // Deterministic assignment including symmetric/oversize apertures.
        var w=a.W;var h=a.H;
        bool fit=w+Tol>=c.Width && h+Tol>=c.Height,swapped=h+Tol>=c.Width && w+Tol>=c.Height;
        if(!fit && !swapped)throw Invalid("Rectangular aperture does not clear the registered duct.");
        if(swapped && (!fit || (w-h)*(c.Width-c.Height)<0)) { (w,h)=(h,w); x=y; }
        return new((a.Center+b.Center)/2,axis,0,delta.GetLength(),x,w,h);
    }
    private static void VerifyThroughPrism(FamilyInstance f,Envelope e,Crossing c) {
        var x=c.WidthAxis!;var y=c.Axis.CrossProduct(x).Normalize();var depth=e.Length+2*Tol;
        var origin=c.Center-c.Axis*(depth/2);var u=x*(c.Width/2);var v=y*(c.Height/2);
        var pts=new[]{origin-u-v,origin+u-v,origin+u+v,origin-u+v};
        using var loop=new CurveLoop();for(int i=0;i<4;i++)loop.Append(Line.CreateBound(pts[i],pts[(i+1)%4]));
        using var prism=GeometryCreationUtilities.CreateExtrusionGeometry(new[]{loop},c.Axis,depth);
        using var geomOpts=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var geometry=f.get_Geometry(geomOpts);
        foreach(var solid in Solids(geometry)) {using var hit=BooleanOperationsUtils.ExecuteBooleanOperation(solid,prism,BooleanOperationsType.Intersect);
            if(Math.Abs(hit.Volume)>1e-12)throw Invalid("Native full-width duct clearance prism intersects sleeve material.");}
    }
    private static Envelope Read(FamilyInstance f,Crossing c)=>c.WidthAxis is null?ReadEnvelope(f):RectEnvelope(f,c);
    private static string Mark(string id)=>"Sleeve registration: "+id;
    private static string RegistrationOnly(string? text)=> (text??"").Split(" "+MepServiceIdentityRules.Prefix,2,StringSplitOptions.None)[0];
    private static string Mark(Document d,MepPenetrationSleevesRules.Row r) {
        var mark=Mark(r.RegistrationId);
        if(d.GetElement(new ElementId(r.CurveId)) is {} e && MepServiceIdentity.Role(e) is string role)
            return MepServiceIdentityRules.Append(mark,role);
        return mark;
    }
    internal static FamilySymbol ValidateActivation(Document d,JsonElement op)
    {
        if (d.GetElement(new ElementId(op.GetProperty("symbolId").GetInt64())) is not FamilySymbol symbol ||
            symbol.Category?.Id.Value!=(long)BuiltInCategory.OST_GenericModel ||
            symbol.Family.FamilyPlacementType is not (FamilyPlacementType.OneLevelBased or FamilyPlacementType.WorkPlaneBased))
            throw Invalid("Only a previously loaded controlled Generic Model sleeve type can be prepared.");
        return symbol;
    }
    internal static OperationReceipt Activate(Document d,JsonElement op)
    {
        var symbol=ValidateActivation(d,op);
        if(!symbol.IsActive){symbol.Activate();d.Regenerate();}
        if(!symbol.IsActive)throw Invalid("The reviewed sleeve symbol did not activate.");
        return new([],[]) { Evidence=new { symbolId=symbol.Id.Value,active=true,modelInstancesCreated=0,projectSaved=false } };
    }

    internal static void Validate(Document d,JsonElement op) {
        var input=MepPenetrationSleevesRules.Parse(op);
        if(input.Rows.Any(r=>r.CableTrayId.HasValue) && ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw Invalid("Cable tray wall sleeves require detailed coordination.");
        var marks=NativeCollector.Run(d,_c => _c.OfClass(typeof(FamilyInstance)).OfCategory(BuiltInCategory.OST_GenericModel)
            .Select(e=>e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()).Where(t=>t!=null).ToHashSet(StringComparer.OrdinalIgnoreCase));
        foreach(var r in input.Rows) {
            var (symbol,_)=Assets(d,input,r);
            if(marks.Any(m=>RegistrationOnly(m)==Mark(r.RegistrationId)))throw Invalid("Sleeve already registered.");
            var c=ReadCrossing(d,r);
            EnsureStructureClear(d,r,stage=>PreviewMaterial(d,symbol,c,stage));
        }
    }
    private static BuiltInCategory[] StructureCategories => new List<BuiltInCategory> {
        BuiltInCategory.OST_StructuralFraming, BuiltInCategory.OST_StructuralColumns,
        BuiltInCategory.OST_Floors, BuiltInCategory.OST_StructuralFoundation }.ToArray();

    // Own only detached copies, never geometry supplied by a project element.
    private sealed class OwnedBodies(Solid[] bodies) : IDisposable {
        public void Dispose() { foreach(var body in bodies) body.Dispose(); }
    }
    private static Solid[] MaterialOf(Element element)
    {
        using var options = new Options { DetailLevel=ViewDetailLevel.Fine };
        var geometry = element.get_Geometry(options);
        return geometry == null ? [] : Solids(geometry).Select(s=>SolidUtils.Clone(s)).ToArray();
    }
    // Both frames are right-handed: map the measured aperture (not the family origin) to the crossing.
    private static Transform Frame(XYZ center, XYZ axis, XYZ? width)
    {
        var x=width ?? OrthogonalBasisX(axis);
        var result=Transform.CreateTranslation(XYZ.Zero);
        result.Origin=center; result.BasisX=x; result.BasisY=axis.CrossProduct(x).Normalize(); result.BasisZ=axis;
        return result;
    }
    private sealed record PreviewBody(Solid[] Solids,string GeometryBasis,string? ExactGeometryFailure=null);
    private static PreviewBody PreviewMaterial(Document d, FamilySymbol symbol, Crossing c, Action<string> stage) {
        try {return new(ExactMaterial(d,symbol,c,stage),"native_hollow_material");}
        catch(Exception err) {
            // If native face traversal fails, never infer material or certify a clear route.
            // For a centered, local +Z tube use the measured type box as a REJECTION-ONLY envelope.
            stage("conservative_type_box");
            var b=symbol.get_BoundingBox(null) ?? throw Invalid("Native type has no measurable fallback bounds.");
            var points=BoxCorners(b).ToArray();
            var lo=new XYZ(points.Min(p=>p.X),points.Min(p=>p.Y),points.Min(p=>p.Z));
            var hi=new XYZ(points.Max(p=>p.X),points.Max(p=>p.Y),points.Max(p=>p.Z));
            var span=hi-lo;
            if(((hi+lo)/2).GetLength()>Tol || span.Z+Tol<c.Length || Math.Min(span.X,span.Y)<=Tol)
                throw Invalid("Type bounds do not support the centered local-Z sleeve convention.");
            var x=c.WidthAxis??OrthogonalBasisX(c.Axis); var y=c.Axis.CrossProduct(x).Normalize();
            var boxes=new List<Solid>();
            void Box(double w,double h) {
                var o=c.Center-c.Axis*(span.Z/2); var u=x*(w/2); var v=y*(h/2);
                var pts=new[]{o-u-v,o+u-v,o+u+v,o-u+v};
                using var loop=new CurveLoop();
                for(int i=0;i<4;i++)loop.Append(Line.CreateBound(pts[i],pts[(i+1)%4]));
                boxes.Add(GeometryCreationUtilities.CreateExtrusionGeometry(new[]{loop},c.Axis,span.Z));
            }
            if(c.WidthAxis==null) {
                if(Math.Min(span.X,span.Y)+Tol<c.Bore) throw Invalid("Type bounds do not cover the pipe OD.");
                var diagonal=Math.Sqrt(span.X*span.X+span.Y*span.Y);Box(diagonal,diagonal);
            } else {
                if(span.X+Tol>=c.Width && span.Y+Tol>=c.Height) Box(span.X,span.Y);
                if(Math.Abs(span.X-span.Y)>Tol && span.Y+Tol>=c.Width && span.X+Tol>=c.Height) Box(span.Y,span.X);
            }
            if(boxes.Count==0)throw Invalid("Type bounds do not cover the registered duct dimensions.");
            return new(boxes.ToArray(),"conservative_type_box_reject_only",err.GetType().Name+": "+err.Message);
        }
    }
    private static Solid[] ExactMaterial(Document d, FamilySymbol symbol, Crossing c, Action<string> stage)
    {
        stage("read_type_geometry");
        var solids=Array.Empty<Solid>(); string? typeError=null;
        try { solids=MaterialOf(symbol); }
        catch(Exception ex) { typeError=ex.GetType().Name+": "+ex.Message; }
        if(solids.Length==0) {
            // Recover type geometry, not instance geometry (which can have instance-specific cuts).
            stage("read_same_type_exemplar");
            var exemplar=NativeCollector.Run(d,_c => _c.OfClass(typeof(FamilyInstance))
                .OfCategory(BuiltInCategory.OST_GenericModel).Cast<FamilyInstance>()
                .FirstOrDefault(f=>f.GetTypeId()==symbol.Id));
            if(exemplar!=null) {
                using var options=new Options { DetailLevel=ViewDetailLevel.Fine };
                var inst=exemplar.get_Geometry(options)?.OfType<GeometryInstance>()
                    .FirstOrDefault(g=>g.GetSymbolGeometryId().SymbolId==symbol.Id);
                if(inst!=null) solids=Solids(inst.GetSymbolGeometry()).Select(s=>SolidUtils.Clone(s)).ToArray();
            }
        }
        if(solids.Length==0) throw Invalid($"Native sleeve type {symbol.Id.Value} geometry unavailable (active={symbol.IsActive}; read={typeError ?? "empty"}); cannot certify structural clearance.");
        using var localBodies=new OwnedBodies(solids);
        stage("measure_type_aperture");
        var e=c.WidthAxis==null ? ReadRoundSolids(solids) : ReadRectSolids(solids,c);
        stage("construct_local_frame");
        var local=Frame(e.Center,e.Axis,e.WidthAxis).Inverse;
        if(c.WidthAxis==null) {
            // An axial tube can roll arbitrarily in placement. Only certify a fully axisymmetric
            // native shell (opposed annular ends and two coaxial cylindrical radii).
            var faces=solids.SelectMany(s=>s.Faces.Cast<Face>()).ToArray();
            var ends=faces.OfType<PlanarFace>().ToArray();
            var sides=faces.OfType<CylindricalFace>().ToArray();
            var radii=sides.Select(f=>f.get_Radius(0).GetLength()).ToArray();
            if(solids.Length!=1 || ends.Length!=2 || sides.Length+2!=faces.Length || radii.Length<2 ||
               ends.Any(f=>Math.Abs(f.FaceNormal.DotProduct(e.Axis))<1-1e-8 ||
                   Math.Abs(Math.Abs((f.Origin-e.Center).DotProduct(e.Axis))-e.Length/2)>Tol ||
                   f.GetEdgesAsCurveLoops().Count!=2) ||
               radii.Any(r=>Math.Abs(r-radii.Min())>1e-8 && Math.Abs(r-radii.Max())>1e-8))
                throw Invalid("Cannot prove circular sleeve symmetry under placement roll.");
            stage("transform_round_sleeve");
            var pose=Frame(c.Center,c.Axis,null).Multiply(local);
            return solids.Select(s=>SolidUtils.CreateTransformed(s,pose)).ToArray();
        }
        // Native Align accepts both axial and width signs. Test their union rather than assuming
        // an asymmetric fitting takes one pose. Square apertures can also be quarter-turned.
        stage("transform_rectangular_sleeve");
        var width=c.WidthAxis;
        var widths=Math.Abs(e.Width-e.Height)<=Tol ? new[]{width,c.Axis.CrossProduct(width).Normalize()} : new[]{width};
        var result=new List<Solid>();
        foreach(var w in widths) foreach(var axial in new[]{c.Axis,-c.Axis}) foreach(var roll in new[]{w,-w}) {
            var pose=Frame(c.Center,axial,roll).Multiply(local);
            result.AddRange(solids.Select(s=>SolidUtils.CreateTransformed(s,pose)));
        }
        return result.ToArray();
    }
    private static IEnumerable<XYZ> BoxCorners(BoundingBoxXYZ b)
    {
        foreach(var x in new[]{b.Min.X,b.Max.X})
        foreach(var y in new[]{b.Min.Y,b.Max.Y})
        foreach(var z in new[]{b.Min.Z,b.Max.Z}) yield return b.Transform.OfPoint(new XYZ(x,y,z));
    }
    private static void EnsureStructureClear(Document doc,MepPenetrationSleevesRules.Row row,Func<Action<string>,PreviewBody> material)
    {
        long? linkId=null, candidateId=null; string phase="read_material";
        try {
            var preview=material(value=>phase=value); var sleeve=preview.Solids;
            using var sleeveBodies=new OwnedBodies(sleeve);
            phase="sleeve_world_bounds";
            if(sleeve.Length==0) throw Invalid("Cannot verify empty sleeve geometry.");
            var corners=sleeve.SelectMany(s=>BoxCorners(s.GetBoundingBox())).ToArray();
            var slo=corners.Min(p=>p.Z)*Mm; var shi=corners.Max(p=>p.Z)*Mm;
            void Scan(Document source,Transform toHost,long? id) {
                linkId=id; candidateId=null; phase="structure_broad_phase";
                var inv=toHost.Inverse;
                var local=corners.Select(p=>inv.OfPoint(p)).ToArray();
                using var box=new Outline(new XYZ(local.Min(p=>p.X)-Tol,local.Min(p=>p.Y)-Tol,local.Min(p=>p.Z)-Tol),
                    new XYZ(local.Max(p=>p.X)+Tol,local.Max(p=>p.Y)+Tol,local.Max(p=>p.Z)+Tol));
                using var cats=new ElementMulticategoryFilter(row.CableTrayId.HasValue ? StructureCategories.Append(BuiltInCategory.OST_Walls).ToArray() : StructureCategories);
                using var nearby=new BoundingBoxIntersectsFilter(box);
                using var collector=new FilteredElementCollector(source);
                foreach(var candidate in collector.WhereElementIsNotElementType().WherePasses(cats).WherePasses(nearby)) {
                    candidateId=candidate.Id.Value;
                    if(id==row.LinkInstanceId && candidateId==row.LinkedHostId) continue;
                    phase="structure_geometry"; var parts=MaterialOf(candidate);
                    using var localParts=new OwnedBodies(parts);
                    if(parts.Length==0) throw Invalid("No measurable solid in structural broad-phase candidate.");
                    var world=id==null ? parts : parts.Select(s=>SolidUtils.CreateTransformed(s,toHost)).ToArray();
                    using var transformedParts=new OwnedBodies(id==null ? [] : world);
                    // Report the measured native material-pair intersection, never AABB overlap.
                    foreach(var structure in world) foreach(var shell in sleeve) {
                        phase="native_boolean_intersection"; using var hit=BooleanOperationsUtils.ExecuteBooleanOperation(shell,structure,BooleanOperationsType.Intersect);
                        double volume=Math.Abs(hit.Volume);
                        if(!MepPenetrationSleevesRules.IsStructuralClash(volume)) continue;
                        var zs=world.SelectMany(s=>BoxCorners(s.GetBoundingBox())).Select(p=>p.Z*Mm).ToArray();
                        double blo=zs.Min(),bhi=zs.Max();
                        var detail=new { registrationId=row.RegistrationId,structuralElementId=candidateId,
                            linkInstanceId=id,category=((BuiltInCategory)candidate.Category.Id.Value).ToString(),
                            geometryBasis=preview.GeometryBasis,materialIntersectionVerified=preview.ExactGeometryFailure==null,
                            exactGeometryFailure=preview.ExactGeometryFailure,overlapVolumeMm3=volume*Mm*Mm*Mm,structuralBottomZMm=blo,structuralTopZMm=bhi,
                            sleeveBottomZMm=slo,sleeveTopZMm=shi,
                            clearanceDeficitMm=MepPenetrationSleevesRules.VerticalSeparationDeficitMm(slo,shi,blo,bhi),
                            toleranceFt3=MepPenetrationSleevesRules.StructuralIntersectionToleranceFt3 };
                        throw new BridgeException(preview.ExactGeometryFailure==null ? "sleeve_structural_clash":"sleeve_structural_envelope_clash",
                            preview.ExactGeometryFailure==null ? "Sleeve intersects structural material.":"Conservative sleeve envelope intersects structure; material overlap is unverified.",detail);
                    }
                }
            }
            Scan(doc,Transform.Identity,null);
            using (var _fec = new FilteredElementCollector(doc))
            foreach(var link in _fec.OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>())
                if(link.GetLinkDocument() is Document linked) Scan(linked,link.GetTotalTransform(),link.Id.Value);
            if(preview.ExactGeometryFailure!=null) {phase="uncertified_envelope_only"; throw Invalid("No native material proof: "+preview.ExactGeometryFailure);}
        } catch(BridgeException ex) when(ex.Code is "sleeve_structural_clash" or "sleeve_structural_envelope_clash") {throw;}
        catch(Exception ex) {
            throw new BridgeException("sleeve_structural_preflight_unverified","Structural preflight could not certify clearance.",
                new {registrationId=row.RegistrationId,linkInstanceId=linkId,structuralElementId=candidateId,phase,exceptionType=ex.GetType().FullName,reason=ex.Message,
                    methods=new System.Diagnostics.StackTrace(ex,false).GetFrames()?.Take(8).Select(f=>f.GetMethod()?.Name).ToArray()});
        }
    }
    private static void CheckGeometry(FamilyInstance instance, Crossing c)
    {
        var e=Read(instance,c);
        var delta=e.Center.DistanceTo(c.Center)*Mm;
        var dot=Math.Abs(e.Axis.DotProduct(c.Axis));
        if(!double.IsFinite(delta) || !double.IsFinite(dot) || delta>0.1 || dot<1-1e-8 ||
            e.Bore+Tol<c.Bore || e.Length+Tol<c.Length)
            throw Invalid($"Native sleeve geometry readback mismatch (centerErrMm={delta:F3}, axisAbsDot={dot:F6}, eAxis=({e.Axis.X:F4},{e.Axis.Y:F4},{e.Axis.Z:F4}), cAxis=({c.Axis.X:F4},{c.Axis.Y:F4},{c.Axis.Z:F4}), eBoreMm={e.Bore*Mm:F2}, cBoreMm={c.Bore*Mm:F2}, eLenMm={e.Length*Mm:F2}, cLenMm={c.Length*Mm:F2}).");
        if(c.WidthAxis is not null) {
            var roll=Math.Abs(c.WidthAxis.DotProduct(e.WidthAxis!));
            if(!double.IsFinite(roll) || (roll<1-1e-8 && !(Math.Abs(e.Width-e.Height)<=Tol && roll<1e-8)))
                throw Invalid($"Rectangular sleeve roll mismatch (widthAxisAbsDot={roll:F6}, apertureWidthMm={e.Width*Mm:F2}, apertureHeightMm={e.Height*Mm:F2}).");
            VerifyThroughPrism(instance,e,c);
        }
    }

    private static void Align(Document d,FamilyInstance f,Crossing c)
    {
        d.Regenerate(); var e=Read(f,c);
        var axis=e.Axis.DotProduct(c.Axis)<0?-c.Axis:c.Axis;
        var normal=e.Axis.CrossProduct(axis);
        if(normal.GetLength()>1e-9) {
            using var rot=Line.CreateBound(e.Center,e.Center+normal.Normalize());
            ElementTransformUtils.RotateElement(d,f.Id,rot,e.Axis.AngleTo(axis)); d.Regenerate();
        }
        if(c.WidthAxis is XYZ widthAxis) {
            var aligned=Read(f,c);var current=aligned.WidthAxis!;
            var desired=current.DotProduct(widthAxis)<0?-widthAxis:widthAxis;
            var angle=Math.Atan2(c.Axis.DotProduct(current.CrossProduct(desired)),current.DotProduct(desired));
            if(Math.Abs(angle)>1e-9) {
                using var around=Line.CreateBound(aligned.Center,aligned.Center+c.Axis);
                ElementTransformUtils.RotateElement(d,f.Id,around,angle);d.Regenerate();
            }
        }
        var move=c.Center-Read(f,c).Center;
        if(move.GetLength()>1e-9) { ElementTransformUtils.MoveElement(d,f.Id,move);d.Regenerate(); }
    }

    private static (FamilyInstance Instance,string Path,long? DatumId) PlaceOnControlledPlane(Document d,FamilySymbol sym,Crossing c)
    {
        var failures=new List<string>();
        var basisX=(c.WidthAxis ?? OrthogonalBasisX(c.Axis)).Normalize();
        var basisY=c.Axis.CrossProduct(basisX).Normalize();
        foreach(var method in new[]{"unhosted","reference-plane-reference","reference-plane-element"})
        {
            using var sub=new SubTransaction(d);
            if(sub.Start()!=TransactionStatus.Started) throw Invalid("Could not start sleeve creation subtransaction.");
            try
            {
                ReferencePlane? datum=null;
                FamilyInstance? instance;
                if(method=="unhosted")
                    instance=d.Create.NewFamilyInstance(c.Center,sym,StructuralType.NonStructural);
                else
                {
                    // This local datum is never a physical/link host or a cut target.
                    datum=d.Create.NewReferencePlane(c.Center+basisX,c.Center-basisX,basisY,d.ActiveView);
                    d.Regenerate();
                    var plane=datum.GetPlane();
                    if(Math.Abs(plane.Normal.DotProduct(c.Axis))<1-1e-8 ||
                        Math.Abs((plane.Origin-c.Center).DotProduct(c.Axis))>Tol)
                        throw Invalid("Native reference datum orientation or origin disagrees with the registered crossing.");
                    instance=method=="reference-plane-reference"
                        ?d.Create.NewFamilyInstance(datum.GetReference(),c.Center,basisX,sym)
                        :d.Create.NewFamilyInstance(c.Center,sym,basisX,datum,StructuralType.NonStructural);
                }
                if(instance is null) throw Invalid("Native placement returned no instance.");
                if(instance.Host is not null && (datum is null || instance.Host.Id!=datum.Id))
                    throw Invalid("Native placement resolved to an unapproved host: "+instance.Host.GetType().Name);
                Align(d,instance,c);
                CheckGeometry(instance,c);
                if(sub.Commit()!=TransactionStatus.Committed)
                    throw Invalid("Could not commit verified sleeve creation subtransaction.");
                return (instance,method,datum?.Id.Value);
            }
            catch(Exception ex) when(ex is BridgeException or ArgumentException or InvalidOperationException or
                Autodesk.Revit.Exceptions.ArgumentException or Autodesk.Revit.Exceptions.InvalidOperationException)
            {
                if(sub.GetStatus()==TransactionStatus.Started && sub.RollBack()!=TransactionStatus.RolledBack)
                    throw Invalid("Could not roll back rejected sleeve placement.");
                if(sub.GetStatus()!=TransactionStatus.RolledBack) throw;
                failures.Add(method+": "+ex.Message);
            }
        }
        throw Invalid("No supported native WorkPlaneBased sleeve placement path. "+string.Join(" | ",failures));
    }



    // Caller owns the provisional transaction. Inputs are the approved registration, not inferred replacements.
    internal static (OperationReceipt Sleeve,MepPenetrationSleevesRules.VerifiedTrayWallPair Pair)
        PlaceForNewTray(Document d,CableTray tray,long symbolId,long levelId,string registrationId,
            long linkInstanceId,long linkedHostId,double xMm,double yMm,double zMm,double thicknessMm,double widthMm,double heightMm)
    {
        if(!d.IsModifiable || !tray.IsValidObject || !tray.Document.Equals(d))
            throw Invalid("A live tray in the caller's open project transaction is required.");
        d.Regenerate();
        var op=JsonSerializer.SerializeToElement(new {operationType="place_penetration_sleeves", symbolId,levelId,
            penetrations=new[]{new {registrationId,cableTrayId=tray.Id.Value,linkInstanceId,linkedHostId,
                center=new{xMm,yMm,zMm},thicknessMm,widthMm,heightMm}}});
        var receipt=Apply(d,op);
        return (receipt,new(tray.Id.Value,receipt.Created.Single(),linkInstanceId,linkedHostId));
    }
    internal static (OperationReceipt Sleeve,MepPenetrationSleevesRules.VerifiedTrayWallPair Pair)
        PlaceForNewWetPipe(Document d,Pipe pipe,long symbolId,long levelId,string registrationId,long linkInstanceId,
            long linkedHostId,double xMm,double yMm,double zMm,double thicknessMm,double diameterMm)
    {
        if(!d.IsModifiable||!pipe.IsValidObject||!pipe.Document.Equals(d)||
           pipe.get_Parameter(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM)?.AsElementId() is not ElementId st||
           d.GetElement(st) is not PipingSystemType {SystemClassification:MEPSystemClassification.FireProtectWet}||
           d.GetElement(new ElementId(linkInstanceId)) is not RevitLinkInstance l||
           l.GetLinkDocument()?.GetElement(new ElementId(linkedHostId)) is not Wall w||w.WallType.Kind!=WallKind.Basic||
           w.StructuralUsage!=StructuralWallUsage.NonBearing||w.get_Parameter(BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT)?.AsInteger()!=0)
            throw Invalid("Round wall route sleeve requires an exact wet pipe and verified linked non-bearing basic wall.");
        var receipt=Apply(d,JsonSerializer.SerializeToElement(new {operationType="place_penetration_sleeves",symbolId,levelId,
            penetrations=new[]{new {registrationId,pipeId=pipe.Id.Value,linkInstanceId,linkedHostId,center=new{xMm,yMm,zMm},thicknessMm,diameterMm}}}));
        return (receipt,new(pipe.Id.Value,receipt.Created.Single(),linkInstanceId,linkedHostId));
    }
    internal static OperationReceipt Apply(Document d,JsonElement op) {
        var input=MepPenetrationSleevesRules.Parse(op); Validate(d,op);
        var rows=new List<(long id,MepPenetrationSleevesRules.Row r,string placementPath,long? datumId)>();
        foreach(var r in input.Rows){var(sym,level)=Assets(d,input,r);if(!sym.IsActive){sym.Activate();d.Regenerate();} var c=ReadCrossing(d,r);
            var (f,placementPath,datumId)=sym.Family.FamilyPlacementType==FamilyPlacementType.WorkPlaneBased
                ?PlaceOnControlledPlane(d,sym,c)
                :(d.Create.NewFamilyInstance(c.Center,sym,level,StructuralType.NonStructural),"level-based",(long?)null);
            if(placementPath=="level-based") Align(d,f,c);
            if(f.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS) is not Parameter comment || comment.IsReadOnly || !comment.Set(Mark(d,r))) throw Invalid("Cannot persist registration marker.");
            rows.Add((f.Id.Value,r,placementPath,datumId)); }
        d.Regenerate();
        object[] Verify(){return rows.Select(row=>{var c=ReadCrossing(d,row.r);
            if(d.GetElement(new ElementId(row.id)) is not FamilyInstance f || (f.Host!=null && (f.Host is not (SketchPlane or ReferencePlane) || f.Host.Id.Value!=row.datumId)) || f.Symbol.Id.Value!=(row.r.SymbolId ?? input.SymbolId) ||
                f.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!=Mark(d,row.r)) throw Invalid("Native sleeve identity/host mismatch.");
            CheckGeometry(f,c);
            EnsureStructureClear(d,row.r,_=>new PreviewBody(MaterialOf(f),"native_instance_material"));
            var e=Read(f,c); var delta=e.Center.DistanceTo(c.Center)*Mm; var dot=Math.Abs(e.Axis.DotProduct(c.Axis));
            if(c.WidthAxis!=null) {
                var roll=Math.Abs(c.WidthAxis.DotProduct(e.WidthAxis!));
                if(row.r.CableTrayId is long cableTrayId) return (object)new {registrationId=row.r.RegistrationId,sleeveId=row.id,placementPath=row.placementPath,datumId=row.datumId,cableTrayId,symbolId=f.Symbol.Id.Value,
                    centerErrorMm=delta,axisAbsDot=dot,widthAxisAbsDot=roll,apertureWidthMm=e.Width*Mm,apertureHeightMm=e.Height*Mm,
                    trayWidthMm=c.Width*Mm,trayHeightMm=c.Height*Mm,actualLengthMm=e.Length*Mm,crossingLengthMm=c.Length*Mm,throughPrismVerified=true};
                return (object)new{registrationId=row.r.RegistrationId,sleeveId=row.id,placementPath=row.placementPath,datumId=row.datumId,ductId=row.r.DuctId,symbolId=f.Symbol.Id.Value,
                    centerErrorMm=delta,axisAbsDot=dot,widthAxisAbsDot=roll,apertureWidthMm=e.Width*Mm,apertureHeightMm=e.Height*Mm,
                    ductWidthMm=c.Width*Mm,ductHeightMm=c.Height*Mm,actualLengthMm=e.Length*Mm,crossingLengthMm=c.Length*Mm,throughPrismVerified=true};
            }
            return (object)new{registrationId=row.r.RegistrationId,sleeveId=row.id,placementPath=row.placementPath,datumId=row.datumId,centerErrorMm=delta,axisAbsDot=dot,innerDiameterMm=e.Bore*Mm,actualLengthMm=e.Length*Mm,pipeOuterDiameterMm=c.Bore*Mm,crossingLengthMm=c.Length*Mm};}).ToArray();}
        var evidence=Verify();
        return new(rows.Select(x=>x.id).ToList(),[]) {Evidence=new{ sleeves=evidence,holeCut=false,linkedModelModified=false,nativeReadbackVerified=true},VerifyBimReadback=()=>{_=Verify();}};
    }
}
