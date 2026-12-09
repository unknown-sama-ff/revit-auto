using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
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
        } else if(r.DuctId is not null && curve is Duct duct) {
            var ends=duct.ConnectorManager.Connectors.Cast<Connector>().Where(x=>x.ConnectorType==ConnectorType.End).ToArray();
            if(ends.Length!=2 || r.WidthMm is not double w || r.HeightMm is not double h ||
                ends.Any(e=>e.Shape!=ConnectorProfileType.Rectangular || e.Domain!=Domain.DomainHvac ||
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
        using var geo=host.get_Geometry(new Options{DetailLevel=ViewDetailLevel.Fine});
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
        using var geometry=instance.get_Geometry(new Options{DetailLevel=ViewDetailLevel.Fine});
        var solids=Solids(geometry).ToArray(); var faces=solids.SelectMany(s=>s.Faces.Cast<Face>()).OfType<CylindricalFace>().ToArray();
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
        using var geo=f.get_Geometry(new Options{DetailLevel=ViewDetailLevel.Fine});
        var solids=Solids(geo).ToArray();var mouths=new List<Mouth>();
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
        using var geometry=f.get_Geometry(new Options{DetailLevel=ViewDetailLevel.Fine});
        foreach(var solid in Solids(geometry)) {using var hit=BooleanOperationsUtils.ExecuteBooleanOperation(solid,prism,BooleanOperationsType.Intersect);
            if(Math.Abs(hit.Volume)>1e-12)throw Invalid("Native full-width duct clearance prism intersects sleeve material.");}
    }
    private static Envelope Read(FamilyInstance f,Crossing c)=>c.WidthAxis is null?ReadEnvelope(f):RectEnvelope(f,c);
    private static string Mark(string id)=>"Sleeve registration: "+id;
    internal static void Validate(Document d,JsonElement op) {
        var input=MepPenetrationSleevesRules.Parse(op);
        var marks=new FilteredElementCollector(d).OfClass(typeof(FamilyInstance)).OfCategory(BuiltInCategory.OST_GenericModel)
            .Select(e=>e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()).Where(t=>t!=null).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach(var r in input.Rows){_=Assets(d,input,r);if(marks.Contains(Mark(r.RegistrationId)))throw Invalid("Sleeve already registered."); _=ReadCrossing(d,r);}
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



    internal static OperationReceipt Apply(Document d,JsonElement op) {
        var input=MepPenetrationSleevesRules.Parse(op); Validate(d,op);
        var rows=new List<(long id,MepPenetrationSleevesRules.Row r,string placementPath,long? datumId)>();
        foreach(var r in input.Rows){var(sym,level)=Assets(d,input,r);if(!sym.IsActive){sym.Activate();d.Regenerate();} var c=ReadCrossing(d,r);
            var (f,placementPath,datumId)=sym.Family.FamilyPlacementType==FamilyPlacementType.WorkPlaneBased
                ?PlaceOnControlledPlane(d,sym,c)
                :(d.Create.NewFamilyInstance(c.Center,sym,level,StructuralType.NonStructural),"level-based",(long?)null);
            if(placementPath=="level-based") Align(d,f,c);
            if(f.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS) is not Parameter comment || comment.IsReadOnly || !comment.Set(Mark(r.RegistrationId))) throw Invalid("Cannot persist registration marker.");
            rows.Add((f.Id.Value,r,placementPath,datumId)); }
        d.Regenerate();
        object[] Verify(){return rows.Select(row=>{var c=ReadCrossing(d,row.r);
            if(d.GetElement(new ElementId(row.id)) is not FamilyInstance f || (f.Host!=null && (f.Host is not (SketchPlane or ReferencePlane) || f.Host.Id.Value!=row.datumId)) || f.Symbol.Id.Value!=(row.r.SymbolId ?? input.SymbolId) ||
                f.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!=Mark(row.r.RegistrationId)) throw Invalid("Native sleeve identity/host mismatch.");
            CheckGeometry(f,c);
            var e=Read(f,c); var delta=e.Center.DistanceTo(c.Center)*Mm; var dot=Math.Abs(e.Axis.DotProduct(c.Axis));
            if(c.WidthAxis!=null) {
                var roll=Math.Abs(c.WidthAxis.DotProduct(e.WidthAxis!));
                return (object)new{registrationId=row.r.RegistrationId,sleeveId=row.id,placementPath=row.placementPath,datumId=row.datumId,ductId=row.r.DuctId,symbolId=f.Symbol.Id.Value,
                    centerErrorMm=delta,axisAbsDot=dot,widthAxisAbsDot=roll,apertureWidthMm=e.Width*Mm,apertureHeightMm=e.Height*Mm,
                    ductWidthMm=c.Width*Mm,ductHeightMm=c.Height*Mm,actualLengthMm=e.Length*Mm,crossingLengthMm=c.Length*Mm,throughPrismVerified=true};
            }
            return (object)new{registrationId=row.r.RegistrationId,sleeveId=row.id,placementPath=row.placementPath,datumId=row.datumId,centerErrorMm=delta,axisAbsDot=dot,innerDiameterMm=e.Bore*Mm,actualLengthMm=e.Length*Mm,pipeOuterDiameterMm=c.Bore*Mm,crossingLengthMm=c.Length*Mm};}).ToArray();}
        var evidence=Verify();
        return new(rows.Select(x=>x.id).ToList(),[]) {Evidence=new{ sleeves=evidence,holeCut=false,linkedModelModified=false,nativeReadbackVerified=true},VerifyBimReadback=()=>{_=Verify();}};
    }
}
