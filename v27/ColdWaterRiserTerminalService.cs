using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

// Caller owns the atomic transaction, CAD/map evidence and untouched far-port/model QA.
internal static class ColdWaterRiserTerminalService
{
    const double F=304.8, Tol=.1/F;
    internal sealed record Receipt(long SourceId,long? ExtensionId,long RiserId,long ElbowId,long CapId,long? UnionId,long LinkId,long SlabId,
        string CadHandle,string RiserLabel,double SlabBottomMm,double RiserTopMm);
    static BridgeException Invalid(string s)=>new("invalid_cold_water_riser_terminal",s);
    static Connector[] Ends(ConnectorManager m)=>m.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End && c.Domain==Domain.DomainPiping).ToArray();
    static Connector At(Pipe p,XYZ q)=>Ends(p.ConnectorManager).OrderBy(c=>c.Origin.DistanceTo(q)).First();
    static bool Reciprocal(Connector c,ElementId peer)=>c.IsConnected && c.AllRefs.Cast<Connector>().Any(q=>q.Owner.Id==peer &&
        q.ConnectorType==ConnectorType.End && c.IsConnectedTo(q)&&q.IsConnectedTo(c));
    static IEnumerable<Solid> Solids(GeometryElement g)
    {
        foreach(var e in g)
            if(e is Solid s && s.Faces.Size>0 && s.Volume>1e-10)yield return s;
            else if(e is GeometryInstance i)foreach(var child in Solids(i.GetInstanceGeometry()))yield return child;
    }
    internal static Receipt Execute(Document d,long sourceId,int sourceEnd,double xMm,double yMm,long slabLinkId,long slabId,string cadHandle,string riserLabel)
    {
        ColdWaterRiserTerminalRules.Validate(xMm,yMm,cadHandle,riserLabel);
        if(!d.IsModifiable || sourceEnd is <0 or >1 || d.GetElement(new ElementId(sourceId)) is not Pipe source ||
            source.Location is not LocationCurve { Curve:Line l } || Math.Abs(l.Direction.Z)>1e-6 ||
            d.GetElement(source.get_Parameter(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM)?.AsElementId() ?? ElementId.InvalidElementId) is not PipingSystemType sys ||
            sys.SystemClassification!=MEPSystemClassification.DomesticColdWater ||
            d.GetElement(new ElementId(slabLinkId)) is not RevitLinkInstance link ||
            link.GetLinkDocument()?.GetElement(new ElementId(slabId)) is not Element slab ||
            slab.Category?.BuiltInCategory is not (BuiltInCategory.OST_Floors or BuiltInCategory.OST_StructuralFoundation))
            throw Invalid("Expected an atomic transaction, a level cold-water pipe, and an exact loaded linked slab.");
        var p=l.GetEndPoint(sourceEnd); var q=new XYZ(xMm/F,yMm/F,p.Z); var from=At(source,p);
        if(from.Origin.DistanceTo(p)>Tol || from.IsConnected) throw Invalid("Source endpoint must be precisely open.");
        var forward=(p-l.GetEndPoint(1-sourceEnd)).Normalize(); var delta=q-p;
        if(delta.GetLength()<=Tol)q=p;
        else if(delta.DotProduct(forward)<=Tol || delta.CrossProduct(forward).GetLength()>Tol)
            throw Invalid("Riser station would require an unapproved turn or backtrack.");
        var inverse=link.GetTotalTransform().Inverse;
        using var opt=new Options{DetailLevel=ViewDetailLevel.Fine};
        var geo=slab.get_Geometry(opt)??throw Invalid("No slab solid evidence.");
        var solids=Solids(geo).ToArray();
        double FindBottom(XYZ xy)
        {
            using var probe=Line.CreateBound(inverse.OfPoint(xy),inverse.OfPoint(xy+XYZ.BasisZ*(4000/F)));
            using var opts=new SolidCurveIntersectionOptions();
            var cuts=new List<double>();
            foreach(var solid in solids){using var hit=solid.IntersectWithCurve(probe,opts);
                for(var i=0;i<hit.SegmentCount;i++){using var s=hit.GetCurveSegment(i);
                    cuts.Add(Math.Min(s.GetEndPoint(0).DistanceTo(probe.GetEndPoint(0)),s.GetEndPoint(1).DistanceTo(probe.GetEndPoint(0))));}}
            if(cuts.Count!=1 || cuts[0]<200/F)throw Invalid("Missing, ambiguous or too-low slab underside at the approved riser station.");
            return xy.Z+cuts[0];
        }
        var radius=source.Diameter/2+50/F;
        var z=new[]{q,q+XYZ.BasisX*radius,q-XYZ.BasisX*radius,q+XYZ.BasisY*radius,q-XYZ.BasisY*radius}.Select(FindBottom).Min();
        var top=new XYZ(q.X,q.Y,z-100/F);
        var level=source.ReferenceLevel?.Id??throw Invalid("Source has no level.");
        var type=source.GetTypeId();
        Pipe Make(XYZ a,XYZ b){
            var n=Pipe.Create(d,sys.Id,type,level,a,b);
            if(n.get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM)?.Set(source.Diameter)!=true)throw Invalid("Native pipe diameter could not be inherited.");
            return n;
        }
        Pipe? extension=null;FamilyInstance? union=null;
        if(q.DistanceTo(p)>Tol){
            extension=Make(p,q);d.Regenerate();
            union=d.Create.NewUnionFitting(At(source,p),At(extension,p));
        }
        var vertical=Make(q,top);d.Regenerate();
        var elbow=d.Create.NewElbowFitting(At(extension??source,q),At(vertical,q));
        d.Regenerate();
        var opens=Ends(vertical.ConnectorManager).Where(c=>!c.IsConnected).ToArray();
        if(opens.Length!=1||opens[0].Origin.DistanceTo(top)>Tol||!Reciprocal(At(vertical,q),elbow.Id)||
            !Reciprocal(At(extension??source,q),elbow.Id)||
            (extension is not null && (union is null || !Reciprocal(At(source,p),union.Id)||!Reciprocal(At(extension,p),union.Id))))
            throw Invalid("Native elbow/union verification failed before capping the sole riser top.");
        PlumbingUtils.PlaceCapOnOpenEnds(d,vertical.Id,ElementId.InvalidElementId);d.Regenerate();
        var end=At(vertical,top);
        if(end.Origin.DistanceTo(top)>Tol || !end.IsConnected ||
            end.AllRefs.Cast<Connector>().Where(c=>c.Owner is FamilyInstance f && f.MEPModel is MechanicalFitting mf && mf.PartType==PartType.Cap &&
                mf.ConnectorManager is ConnectorManager manager && Ends(manager).Length==1 && Reciprocal(end,f.Id)).ToArray() is not [var capPort])
            throw Invalid("No uniquely verified native cap. Check the source pipe type cap routing preferences.");
        var cap=capPort.Owner;
        if(cap.get_BoundingBox(null) is not BoundingBoxXYZ cb || cb.Max.Z>=z-Tol) throw Invalid("Cap does not clear the surveyed slab underside.");
        foreach(var e in new[]{ (Element)vertical,cap })
            if(e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set("接上层立管 "+riserLabel+" | CAD "+cadHandle)!=true)
                throw Invalid("Could not mark legal riser terminal.");
        return new(sourceId,extension?.Id.Value,vertical.Id.Value,elbow.Id.Value,cap.Id.Value,union?.Id.Value,slabLinkId,slabId,cadHandle,riserLabel,z*F,top.Z*F);
    }
}
