using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

// Read-only civil reservation evidence. Never exemption by category, registration label or link alone.
internal static class TrayRegisteredPartitionService
{
    const double Mm = 304.8, Tol = 0.1 / Mm;
    internal sealed record PointMm(double X, double Y, double Z);
    internal sealed record GridOffset(long GridId, string GridName, long? LinkInstanceId, double SignedOffsetMm, double NormalX, double NormalY);
    internal sealed record Verified(string Registration, long TrayId, long LinkId, long WallId, string TrayUniqueId,
        string LinkUniqueId, string WallUniqueId, PointMm CenterMm, double OuterWidthMm, double OuterHeightMm,
        double SleeveWidthMm, double SleeveHeightMm, double ThicknessMm, IReadOnlyList<GridOffset> GridOffsets,object WallEvidence)
    {
        public bool Matches(long trayId, long linkId, long wallId) => TrayId == trayId && LinkId == linkId && WallId == wallId;
        public bool HoleCut => false;
        public bool LinkedModelModified => false;
        public bool SleevePlaced => false;
        public string GridEvidence => GridOffsets.Count == 2 ? "two_native_axes" : "incomplete_grid_evidence";
    }
    internal static object WallEvidence(Wall wall)=>new {
        typeId=wall.WallType.Id.Value,typeName=wall.WallType.Name,function=wall.WallType.Function.ToString(),
        kind=wall.WallType.Kind.ToString(),structuralUsage=wall.StructuralUsage.ToString(),
        structuralFlag=wall.get_Parameter(BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT)?.AsInteger(),
        thicknessMm=wall.Width*Mm
    };
    static BridgeException Invalid(string s) => new("invalid_registered_tray_partition", s);
    static IEnumerable<Solid> Solids(GeometryElement ge)
    {
        foreach (GeometryObject obj in ge)
            if (obj is Solid s && s.Faces.Size > 0 && s.Volume > 1e-10) yield return s;
            else if (obj is GeometryInstance gi)
                foreach (var child in Solids(gi.GetInstanceGeometry())) yield return child;
    }
    static (double lo, double hi) Traverse(Solid[] solids, XYZ a, XYZ b)
    {
        using var line = Line.CreateBound(a, b);
        var dir = line.Direction;
        using var opts = new SolidCurveIntersectionOptions();
        var hits = new List<(double lo, double hi)>();
        foreach (var solid in solids)
        {
            using var result = solid.IntersectWithCurve(line, opts);
            for (int i = 0; i < result.SegmentCount; i++)
            {
                using var seg = result.GetCurveSegment(i);
                var x = (seg.GetEndPoint(0) - a).DotProduct(dir);
                var y = (seg.GetEndPoint(1) - a).DotProduct(dir);
                if (Math.Abs(x-y) > Tol) hits.Add((Math.Min(x,y),Math.Max(x,y)));
            }
        }
        if (hits.Count == 0) throw Invalid("No continuous through-wall solid interval.");
        hits.Sort((x,y) => x.lo.CompareTo(y.lo));
        var (lo,hi) = hits[0];
        foreach (var h in hits.Skip(1))
        {
            if (h.lo > hi + Tol) throw Invalid("Multiple disjoint wall intersections.");
            hi = Math.Max(hi,h.hi);
        }
        if (lo <= Tol || hi >= a.DistanceTo(b) - Tol) throw Invalid("Tray ends do not project fully beyond both wall faces.");
        return (lo, hi);
    }
    internal static Verified Verify(Document d, long trayId, long linkId, long wallId, string reg)
    {
        if (string.IsNullOrWhiteSpace(reg) || reg.Length > 100 || reg.Trim() != reg || reg.Any(char.IsControl)) throw Invalid("Invalid registration label.");
        if (d.GetElement(new ElementId(trayId)) is not CableTray tray || tray.Location is not LocationCurve { Curve: Line axis }
            || d.GetElement(new ElementId(linkId)) is not RevitLinkInstance link || link.GetLinkDocument() is not Document ld
            || ld.GetElement(new ElementId(wallId)) is not Wall wall || wall.WallType.Kind != WallKind.Basic
            || wall.StructuralUsage != StructuralWallUsage.NonBearing || wall.get_Parameter(BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT)?.AsInteger() != 0
            || wall.Location is not LocationCurve { Curve: Line }) throw Invalid("Expected straight cable tray and positively identified basic non-bearing linked partition.");
        var t = link.GetTotalTransform();
        var inverse = t.Inverse;
        if (Math.Abs(t.OfVector(wall.Orientation).Normalize().DotProduct(axis.Direction)) < 0.9999)
            throw Invalid("Crossing is not normal to partition faces.");
        var ends = tray.ConnectorManager.Connectors.Cast<Connector>().Where(e => e.ConnectorType == ConnectorType.End).ToArray();
        if (ends.Length != 2 || ends.Any(e => e.Domain != Domain.DomainCableTrayConduit || e.Shape != ConnectorProfileType.Rectangular ||
            Math.Abs(e.CoordinateSystem.BasisZ.DotProduct(axis.Direction)) < .9999) || Math.Abs(ends[0].Width-ends[1].Width)>Tol ||
            Math.Abs(ends[0].Height-ends[1].Height)>Tol || Math.Abs(ends[0].CoordinateSystem.BasisX.DotProduct(ends[1].CoordinateSystem.BasisX))<.9999)
            throw Invalid("Inconsistent cable tray connector frame or dimensions.");
        var e0=ends[0]; double w=e0.Width, h=e0.Height;
        if (!(w>0 && h>0)) throw Invalid("Invalid measured tray dimensions.");
        var a = inverse.OfPoint(axis.GetEndPoint(0)); var b = inverse.OfPoint(axis.GetEndPoint(1));
        using var opts=new Options{DetailLevel=ViewDetailLevel.Fine};
        var ge=wall.get_Geometry(opts) ?? throw Invalid("Wall has no native geometry.");
        var solids=Solids(ge).ToArray();
        var interval=Traverse(solids,a,b);
        if(Math.Abs((interval.hi-interval.lo)-wall.Width)>Math.Max(1/Mm,wall.Width*.001)) throw Invalid("Not a full nominal wall thickness crossing.");
        var dx=inverse.OfVector(e0.CoordinateSystem.BasisX).Normalize()*(w/2+50/Mm);
        var dy=inverse.OfVector(e0.CoordinateSystem.BasisY).Normalize()*(h/2+50/Mm);
        foreach(int i in new[]{-1,0,1}) foreach(int j in new[]{-1,0,1})
        {
            if(i==0 && j==0) continue;
            var shift=dx*i+dy*j; var edge=Traverse(solids,a+shift,b+shift);
            if(Math.Abs(edge.lo-interval.lo)>Tol || Math.Abs(edge.hi-interval.hi)>Tol) throw Invalid("Reserved outline crosses a wall edge, opening, or variable thickness region.");
        }
        var center=t.OfPoint(a+(b-a).Normalize()*((interval.lo+interval.hi)/2));
        var grids=new List<GridOffset>();
        void AddGrids(Document gd, Transform gt,long? owner)
        {
            using (var _fec = new FilteredElementCollector(gd))
            foreach(Grid g in _fec.OfClass(typeof(Grid)))
            {
                if(g.Curve is not Line l) continue;
                var v=gt.OfVector(l.Direction); if(Math.Abs(v.Z)>.0001) continue;
                var n=new XYZ(-v.Y,v.X,0).Normalize();
                if(n.X < -1e-9 || Math.Abs(n.X)<=1e-9 && n.Y<0) n=-n;
                grids.Add(new(g.Id.Value,g.Name,owner,(center-gt.OfPoint(l.GetEndPoint(0))).DotProduct(n)*Mm,n.X,n.Y));
            }
        }
        AddGrids(d,Transform.Identity,null); AddGrids(ld,t,linkId);
        var selected=new List<GridOffset>();
        foreach(var g in grids.OrderBy(g=>Math.Abs(g.SignedOffsetMm)).ThenBy(g=>g.LinkInstanceId.HasValue).ThenBy(g=>g.GridId))
        {
            if(selected.All(old=>Math.Abs(old.NormalX*g.NormalX+old.NormalY*g.NormalY)<.98)) selected.Add(g);
            if(selected.Count==2) break;
        }
        if(selected.Count!=2) throw Invalid("Two distinct native grid directions are required to record the station offsets.");
        return new(reg,trayId,linkId,wallId,tray.UniqueId,link.UniqueId,wall.UniqueId,new(center.X*Mm,center.Y*Mm,center.Z*Mm),
            w*Mm,h*Mm,w*Mm+100,h*Mm+100,(interval.hi-interval.lo)*Mm,selected.AsReadOnly(),WallEvidence(wall));
    }
}
