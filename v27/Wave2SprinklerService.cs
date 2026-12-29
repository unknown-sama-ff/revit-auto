using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;

namespace RevitAutoV27;

// Read-only, bounded, and deliberately separate from placement. All distances in the receipt are mm.
internal static class Wave2SprinklerService
{
    const double M=304.8, Reach=8500/M, LaneTolerance=100/M;
    record Head(long Id,XYZ P,double Zlo,double Zhi,string Kind,bool Connected,long Level);
    record Obstacle(Element E,long Link,Transform ToHost,XYZ Lo,XYZ Hi);
    record Row(string check,long elementId,long? relatedId,long? linkId,string status,double? xMm,double? yMm,double? zMm,
        double? measuredMm,double? limitMm,string detail);
    static double R(double ft)=>Math.Round(ft*M,3);
    static Row At(string check,long id,long? other,long? link,string status,XYZ p,double? measured,double? limit,string detail)=>
        new(check,id,other,link,status,R(p.X),R(p.Y),R(p.Z),measured,limit,detail);
    static (XYZ Lo,XYZ Hi) Bounds(BoundingBoxXYZ box,Transform tx)
    {
        var tr=tx.Multiply(box.Transform);var p=new List<XYZ>(8);
        foreach(var x in new[]{box.Min.X,box.Max.X}) foreach(var y in new[]{box.Min.Y,box.Max.Y}) foreach(var z in new[]{box.Min.Z,box.Max.Z}) p.Add(tr.OfPoint(new XYZ(x,y,z)));
        return (new XYZ(p.Min(q=>q.X),p.Min(q=>q.Y),p.Min(q=>q.Z)),new XYZ(p.Max(q=>q.X),p.Max(q=>q.Y),p.Max(q=>q.Z)));
    }
    static IEnumerable<Solid> Solids(GeometryElement? g)
    {
        if(g==null) yield break;
        foreach(var o in g) {
            if(o is Solid s && s.Faces.Size>0 && s.Volume>1e-10) yield return s;
            else if(o is GeometryInstance i) foreach(var child in Solids(i.GetInstanceGeometry())) yield return child;
        }
    }
    sealed class Index
    {
        const double Size=10000/M;
        readonly Dictionary<(int,int),List<Obstacle>> cells=new();
        static int C(double v)=>(int)Math.Floor(v/Size);
        internal void Add(Obstacle o)
        {
            for(var x=C(o.Lo.X);x<=C(o.Hi.X);x++) for(var y=C(o.Lo.Y);y<=C(o.Hi.Y);y++) {
                if(!cells.TryGetValue((x,y),out var list)) cells[(x,y)]=list=new();list.Add(o);
            }
        }
        internal IEnumerable<Obstacle> Near(XYZ p,double radius)
        {
            var seen=new HashSet<(long,long)>();
            for(var x=C(p.X-radius);x<=C(p.X+radius);x++) for(var y=C(p.Y-radius);y<=C(p.Y+radius);y++)
                if(cells.TryGetValue((x,y),out var list)) foreach(var o in list)
                    if(seen.Add((o.Link,o.E.Id.Value)) && o.Lo.X<=p.X+radius && o.Hi.X>=p.X-radius && o.Lo.Y<=p.Y+radius && o.Hi.Y>=p.Y-radius) yield return o;
        }
    }
    static bool Overlaps(XYZ a,XYZ b,Obstacle o)=>Math.Min(a.X,b.X)<=o.Hi.X && Math.Max(a.X,b.X)>=o.Lo.X &&
        Math.Min(a.Y,b.Y)<=o.Hi.Y && Math.Max(a.Y,b.Y)>=o.Lo.Y && Math.Min(a.Z,b.Z)<=o.Hi.Z && Math.Max(a.Z,b.Z)>=o.Lo.Z;
    static bool Reciprocal(Connector c)
    {
        if(!c.IsConnected) return false;
        return c.AllRefs.Cast<Connector>().Any(r=>r.Owner.Id!=c.Owner.Id && r.ConnectorType==ConnectorType.End &&
            r.IsConnected && r.IsConnectedTo(c) && c.IsConnectedTo(r));
    }
    internal static object Analyze(Document doc,IReadOnlyCollection<long> scopedHostIds)
    {
        if(scopedHostIds.Count==0 || scopedHostIds.Count>100000) throw new ArgumentException("An explicit bounded set of host element IDs is required.");
        var rows=new List<Row>();var candidates=new List<object>();var issues=new List<string>();
        var elems=scopedHostIds.Distinct().Select(i=>doc.GetElement(new ElementId(i))).Where(e=>e!=null).ToArray();
        var heads=new List<Head>();var ducts=elems.OfType<Duct>().ToList();
        foreach(var f in elems.OfType<FamilyInstance>().Where(f=>f.Category?.Id.Value==(long)BuiltInCategory.OST_Sprinklers)) {
            var p=(f.Location as LocationPoint)?.Point; var box=f.get_BoundingBox(null);
            if(p==null || box==null) { rows.Add(new Row("head_input",f.Id.Value,null,null,"unknown",null,null,null,null,null,"Missing insertion point or native geometry bounds."));continue; }
            var kind="unknown";bool conn=false;
            try {
                var cons=f.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End && c.Domain==Domain.DomainPiping).ToArray();
                if(cons?.Length==1) {
                    var c=cons[0]; var dz=c.CoordinateSystem.BasisZ.Z; var label=(f.Symbol.Family.Name+" "+f.Symbol.Name).ToUpperInvariant();
                    if(dz>0.98 && new[]{"下垂","下喷","PENDENT","PENDANT","ZSTX"}.Any(label.Contains)) kind="down";
                    else if(dz< -0.98 && new[]{"直立","上喷","UPRIGHT","ZSTZ"}.Any(label.Contains)) kind="up";
                    conn=Reciprocal(c);
                }
            } catch(Autodesk.Revit.Exceptions.InvalidOperationException) {kind="unknown";}
            var (lo,hi)=Bounds(box,Transform.Identity);
            heads.Add(new(f.Id.Value,p,lo.Z,hi.Z,kind,conn,f.LevelId.Value));
            if(kind=="unknown"||!conn) rows.Add(At("head_input",f.Id.Value,null,null,"unknown",p,null,null,$"type+connector inferred orientation={kind}; reciprocal physical connection={conn}."));
        }
        var walls=new Index();var beams=new Index();var collectionUnknown=false;
        var sources=new List<(Document D,long Id,Transform T)>{(doc,0,Transform.Identity)};
        using (var _fec = new FilteredElementCollector(doc))
        foreach(var l in _fec.OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>()){
            if(l.GetLinkDocument() is Document d) sources.Add((d,l.Id.Value,l.GetTotalTransform()));
            else {issues.Add($"Unloaded link: {l.Id.Value}");collectionUnknown=true;}
        }
        foreach(var source in sources) foreach(var cat in new[]{BuiltInCategory.OST_Walls,BuiltInCategory.OST_StructuralFraming}) {
            using (var _fec2 = new FilteredElementCollector(source.D))
            foreach(var e in _fec2.OfCategory(cat).WhereElementIsNotElementType()) {
                var bb=e.get_BoundingBox(null);
                if(bb==null){issues.Add($"No bounds: {source.Id}/{e.Id.Value}");collectionUnknown=true;continue;}
                var (lo,hi)=Bounds(bb,source.T);(cat==BuiltInCategory.OST_Walls?walls:beams).Add(new(e,source.Id,source.T,lo,hi));
            }
        }
        using var options=new Options{DetailLevel=ViewDetailLevel.Fine,IncludeNonVisibleObjects=false};
        var geometry=new Dictionary<(long,long),Solid[]>();
        Solid[] Get(Obstacle o) {
            var key=(o.Link,o.E.Id.Value);
            if(!geometry.TryGetValue(key,out var solids)) geometry[key]=solids=Solids(o.E.get_Geometry(options)).ToArray();
            return solids;
        }
        // Orthogonal project-axis lanes: rotated/staggered and scope-edge cases without a supported neighbour stay unverified.
        var dirs=new[]{XYZ.BasisX,-XYZ.BasisX,XYZ.BasisY,-XYZ.BasisY};
        string[] names={"+X","-X","+Y","-Y"};
        foreach(var h in heads.Where(h=>h.Kind!="down")) {
            var nearWalls=walls.Near(h.P,Reach).Where(w=>w.Lo.Z<=h.P.Z && w.Hi.Z>=h.P.Z).ToArray();
            for(int k=0;k<4;k++){
                var dir=dirs[k];var end=h.P+dir*Reach;
                var mate=heads.Where(q=>q.Id!=h.Id && q.Kind!="down" && q.Level==h.Level && Math.Abs(q.P.Z-h.P.Z)<=500/M)
                   .Select(q=>(q,delta:q.P-h.P)).Select(t=>(t.q,along:t.delta.DotProduct(dir),across:Math.Abs(t.delta.DotProduct(dir.CrossProduct(XYZ.BasisZ)))))
                   .Where(t=>t.along>1/M && t.along<=Reach && t.across<=LaneTolerance).OrderBy(t=>t.along).FirstOrDefault();
                double wallDist=double.PositiveInfinity;Obstacle? wall=null;bool unknown=collectionUnknown;
                foreach(var w in nearWalls.Where(w=>Overlaps(h.P,end,w))) {
                    try {
                        var inv=w.ToHost.Inverse;using var ray=Line.CreateBound(inv.OfPoint(h.P),inv.OfPoint(end)); using var io=new SolidCurveIntersectionOptions();
                        var ws=Get(w); if(ws.Length==0) unknown=true;
                        foreach(var s in ws) {
                            using var hit=s.IntersectWithCurve(ray,io);
                            for(int j=0;j<hit.SegmentCount;j++) {using var seg=hit.GetCurveSegment(j);var d=Math.Min(h.P.DistanceTo(w.ToHost.OfPoint(seg.GetEndPoint(0))),h.P.DistanceTo(w.ToHost.OfPoint(seg.GetEndPoint(1))));if(d<wallDist){wallDist=d;wall=w;}}
                        }
                    } catch(Exception ex) when(ex is Autodesk.Revit.Exceptions.ApplicationException or ArgumentException or InvalidOperationException) {unknown=true;}
                }
                if(wall!=null && (mate.q==null || wallDist<=mate.along)) {
                    var mm=R(wallDist);
                    rows.Add(At("end_wall",h.Id,wall.E.Id.Value,wall.Link,unknown || h.Kind=="unknown"?"unknown":mm>1700?"review":"within_screen",h.P,mm,1700,names[k]+" nearest wall solid on axial ray before aligned head; review whether wall is actual design boundary."));
                } else if(mate.q!=null) {
                    var mm=R(new XYZ(mate.q.P.X, mate.q.P.Y,h.P.Z).DistanceTo(h.P));
                    rows.Add(At("head_pitch",h.Id,mate.q.Id,null,unknown || h.Kind=="unknown" || mate.q.Kind=="unknown"?"unknown":mm>3400?"review":"within_screen",h.P,mm,3400,names[k]+" same-level axial row; 100 mm lateral search tolerance, no wall hit before neighbour."));
                } else rows.Add(At("row_boundary",h.Id,null,null,"unknown",h.P,null,null,names[k]+" no aligned head or wall in 8.5 m; check rotated/staggered row, zone boundary, or coverage gap."));
            }
            // Broad-phase bounds may include empty space. Measure horizontal clearance to real lower faces
            // including trimmed face boundaries. Report geometry as conditional: deflector/product data matter.
            var nearby=beams.Near(h.P,2100/M).Where(b=>b.Lo.Z<=h.Zhi && b.Hi.Z>=h.Zlo-880/M).ToArray();
            var tested=0;var flagged=0;
            foreach(var b in nearby){
                var dx=Math.Max(0, Math.Max(b.Lo.X-h.P.X,h.P.X-b.Hi.X));var dy=Math.Max(0,Math.Max(b.Lo.Y-h.P.Y,h.P.Y-b.Hi.Y));
                var approx=Math.Sqrt(dx*dx+dy*dy)*M;
                if(approx>2100 || (h.Zhi-b.Lo.Z)*M<=Wave2SprinklerRules.BeamAllowance(approx)) continue;
                bool found=false;
                try {
                    foreach(var solid in Get(b))foreach(Face face in solid.Faces){
                        if(face is not PlanarFace pf || b.ToHost.OfVector(pf.FaceNormal).Z> -0.999999)continue;
                        var bz=b.ToHost.OfPoint(pf.Origin).Z;var q=b.ToHost.Inverse.OfPoint(new XYZ(h.P.X,h.P.Y,bz));
                        var hit=pf.Project(q); double dist;
                        if(hit!=null && pf.IsInside(hit.UVPoint) && hit.XYZPoint.DistanceTo(q)<0.00001) dist=0;
                        else {
                            dist=double.PositiveInfinity;
                            foreach(EdgeArray loop in pf.EdgeLoops) foreach(Edge edge in loop){
                                using var c=edge.AsCurve();var pr=c.Project(q);
                                var d=Math.Min(c.GetEndPoint(0).DistanceTo(q),c.GetEndPoint(1).DistanceTo(q));
                                if(pr!=null && c.IsInside(pr.Parameter)) d=Math.Min(d,pr.XYZPoint.DistanceTo(q));
                                dist=Math.Min(dist,d);
                            }
                        }
                        if(!double.IsFinite(dist)) continue;
                        found=true; tested++;
                        var a=R(dist);var maxB=R(h.Zhi-bz);var allow=Wave2SprinklerRules.BeamAllowance(a);
                        if(maxB>allow){flagged++;
                            rows.Add(At("beam_obstruction",h.Id,b.E.Id.Value,b.Link,"review",h.P,maxB,allow,
                              $"True horizontal beam underside, aMm={a}, beamBottomMm={R(bz)}, headEnvelopeTopMm={R(h.Zhi)}; conservative vertical bound. Confirm deflector datum and standard-coverage family before GB 50084 Table 7.2.1 finding."));
                        }
                    }
                } catch(Exception ex) when(ex is Autodesk.Revit.Exceptions.ApplicationException or ArgumentException or InvalidOperationException){found=false;}
                if(!found){flagged++; rows.Add(At("beam_obstruction",h.Id,b.E.Id.Value,b.Link,"unknown",h.P,null,null,"No validated horizontal underside face; inclined or unreadable framing requires section review."));}
            }
            if(flagged==0) rows.Add(At("beam_obstruction",h.Id,null,null,collectionUnknown?"unknown":"within_screen",h.P,null,null,
                $"Local 2.1 m standard-coverage beam screen only; {tested} horizontal bottom faces measured after conservative bounds rejection. Not full obstruction certification."));
        }
        foreach(var duct in ducts){
            var ends=duct.ConnectorManager.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End).ToArray();
            if(ends.Length!=2){rows.Add(new Row("duct_input",duct.Id.Value,null,null,"unknown",null,null,null,null,null,"Two physical end connectors required."));continue;}
            var ec=ends[0];double width=ec.Shape==ConnectorProfileType.Round?ec.Radius*2:ec.Width;
            if(!Wave2SprinklerRules.NeedsUnderHead(width*M))continue;
            var a=ends[0].Origin;var b=ends[1].Origin;var line=b-a;var length=line.GetLength();if(length<1e-6)continue;
            var axis=line.Normalize();
            if(Math.Abs(axis.Z)>1e-5 || duct.Location is not LocationCurve {Curve:Line} || ec.Shape!=ConnectorProfileType.Rectangular ||
               Math.Abs(ec.CoordinateSystem.BasisY.Z)<0.999){
                rows.Add(At("wide_duct",duct.Id.Value,null,null,"unknown",a,R(width),1200,"Non-horizontal, non-rectangular or rotated section; exact projected underside needed."));continue;
            }
            var side=XYZ.BasisZ.CrossProduct(axis); var bottom=a.Z-ec.Height/2;
            var matches=heads.Select(h=>(h,along:(h.P-a).DotProduct(axis),across:(h.P-a).DotProduct(side)))
                .Where(v=>v.along>=0 && v.along<=length && Math.Abs(v.across)<=width/2 && v.h.P.Z<bottom && bottom-v.h.P.Z<3000/M).ToArray();
            var proven=matches.Where(v=>v.h.Kind=="down" && v.h.Connected && v.h.Zhi<=bottom+1e-6 && bottom-v.h.Zlo<=450/M).ToArray();
            var gaps=Wave2SprinklerRules.MissingIntervals(length*M,proven.Select(v=>v.along*M));
            rows.Add(At("wide_duct",duct.Id.Value,null,null,gaps.Length==0?"within_screen":"review",(a+b)/2,R(width),1200,
                $"LengthMm={R(length)}; bottomMm={R(bottom)}; connected pendent stations={string.Join(';',proven.Select(v=>v.h.Id))}; ambiguous/ineligible footprint heads={string.Join(';',matches.Except(proven).Select(v=>v.h.Id))}; 450 mm association gate (not a design tolerance); axial intervals only, not hydraulic or area certification."));
            foreach(var g in gaps)foreach(var s in Wave2SprinklerRules.ProposalStations(g.Start,g.End)){
                var p=a+axis*(s/M); candidates.Add(new{ductId=duct.Id.Value,xMm=R(p.X),yMm=R(p.Y),ductBottomMm=R(bottom),targetDeflectorZMm=(double?)null,uncoveredStartMm=Math.Round(g.Start,3),uncoveredEndMm=Math.Round(g.End,3),status="concept_only",reason="Confirm actual protected footprint, adjacent segment end coverage, design deflector drop, obstacles, native branch and floor clearance before placement."});
            }
        }
        return new {feature="sprinkler-coordination-screen-v1",headCount=heads.Count,ductCount=ducts.Count,readOnly=true,results=rows,candidates,issues,
            limitations="Project screening thresholds 3400/1700/1200 mm. Geometric row adjacency is not proof of CAD design or sprinkler coverage. Read back horizontal beam faces; head envelope elevation is a conservative bound, not verified deflector geometry. Under-duct proposals are XY only, with no invented elevation or supply path."};
    }
}