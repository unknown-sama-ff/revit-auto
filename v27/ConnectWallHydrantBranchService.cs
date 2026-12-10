using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
using System.Text.Json;

namespace RevitAutoV27;

internal static class ConnectWallHydrantBranchService
{
    const double Mm=304.8, Tol=0.1/Mm;
    static BridgeException Bad(string why)=>new("wall_hydrant_branch_failed",why);
    static Connector[] Ports(ConnectorManager m)=>m.Connectors.Cast<Connector>().Where(x=>x.ConnectorType==ConnectorType.End && x.Domain==Domain.DomainPiping).ToArray();
    static Connector[] Peers(Connector c)=>c.AllRefs.Cast<Connector>().Where(x=>x.Owner.Id!=c.Owner.Id&&x.ConnectorType!=ConnectorType.Logical).ToArray();
    static bool Round65(Connector c)=>c.Shape==ConnectorProfileType.Round&&Math.Abs(c.Radius*2*Mm-65)<=.1;
    static bool Wet65(Connector c)=>Round65(c)&&c.PipeSystemType==PipeSystemType.FireProtectWet;
    // A new leg or fitting can report UndefinedSystemType before calculated membership exists.
    // Only infer its wet classification from native type and the exact verified wet chain.
    static bool CompatibleChainPort(Connector c, ElementId system)
    {
        if(!Round65(c)||c.PipeSystemType is not (PipeSystemType.FireProtectWet or PipeSystemType.UndefinedSystemType))
            return false;
        if(c.MEPSystem is { } assigned && assigned.GetTypeId()!=system) return false;
        return c.Owner is not Pipe pipe ||
            pipe.get_Parameter(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM)?.AsElementId()==system;
    }
    static bool Reciprocal(Connector a,Connector b)=>a.IsConnectedTo(b)&&b.IsConnectedTo(a);
    static Connector At(Pipe p,XYZ x)=>Ports(p.ConnectorManager).Single(c=>c.Origin.DistanceTo(x)<=Tol);
    static (FamilyInstance Fixture, Pipe Source, int Inlet, XYZ A, XYZ B, XYZ Knee, XYZ Far, bool Trim, ElementId System) Resolve(Document d,JsonElement op)
    {
        long Id(string k)=>op.GetProperty(k).GetInt64();
        if(d.GetElement(new ElementId(Id("hydrantId"))) is not FamilyInstance f||
            f.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!="RevitAuto_Coord_QuickDefault: wall_hydrant" ||
            f.MEPModel?.ConnectorManager is not ConnectorManager m||
            Ports(m) is not [var inlet] || inlet.Id!=Id("hydrantConnectorId") || inlet.IsConnected || !Wet65(inlet) ||
            d.GetElement(new ElementId(Id("pipeId"))) is not Pipe p ||
            p.Location is not LocationCurve {Curve:Line line} ||
            p.get_Parameter(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM)?.AsElementId() is not ElementId sys ||
            d.GetElement(sys) is not PipingSystemType pst || pst.SystemClassification!=MEPSystemClassification.FireProtectWet)
            throw Bad("Expected a marked wall hydrant with a single open native DN65 wet outlet and a straight wet branch.");
        var end=p.ConnectorManager.Lookup((int)Id("pipeConnectorId"));
        if(end is null || end.ConnectorType!=ConnectorType.End||end.IsConnected||!Wet65(end)||p.ReferenceLevel is null)
            throw Bad("Expected the specified open DN65 wet pipe end and a valid reference level.");
        var a=inlet.Origin;var b=end.Origin; var u=inlet.CoordinateSystem.BasisZ.Normalize();var v=end.CoordinateSystem.BasisZ.Normalize();
        var origin0=line.GetEndPoint(0);var origin1=line.GetEndPoint(1);
        var far=b.DistanceTo(origin0)<=Tol?origin1:b.DistanceTo(origin1)<=Tol?origin0:throw Bad("Source connector is not at an endpoint.");
        if(Math.Abs(u.Z)>1e-6 || Math.Abs(v.Z)>1e-6 || Math.Abs(u.DotProduct(v))>1e-6 || Math.Abs(a.Z-b.Z)>Tol || (b-far).Normalize().DotProduct(v)<.999999)
            throw Bad("A same-level orthogonal side inlet and forward pipe ray are required.");
        var trim=(JsonDefaults.Double(op,"trimMm")??0)/Mm;
        if(trim>0&&(p.Pinned||p.GroupId!=ElementId.InvalidElementId||p.GetDependentElements(null).Any(i=>d.GetElement(i) is InsulationLiningBase or FamilyInstance)))
            throw Bad("Unsafe trim: source pinned, grouped, insulated, or hosts dependents.");
        b-=v*trim;
        var k=a+u*(b-a).DotProduct(u);
        var stock=Math.Max(65/Mm,d.Application.ShortCurveTolerance*2);
        if((k-a).DotProduct(u)<stock || (k-b).DotProduct(v)<stock ||
           (b-far).DotProduct(v)<stock || (k-(b+v*(k-b).DotProduct(v))).GetLength()>Tol)
            throw Bad("Insufficient forward axial stock for DN65 native elbow.");
        return(f,p,inlet.Id,a,b,k,far,trim>0,sys);
    }
    internal static void Validate(Document d,JsonElement op)=>_=Resolve(d,op);
    internal static (IReadOnlyList<ElementId> affected,Action verify) Execute(Document d,JsonElement op)
    {
        var g=Resolve(d,op);
        var existing=At(g.Source,g.Far);
        var farRefs=Peers(existing).Select(x=>(x.Owner.UniqueId,x.Id)).ToHashSet();
        if(g.Trim){
            var lc=(LocationCurve)g.Source.Location;
            bool farFirst=lc.Curve.GetEndPoint(0).DistanceTo(g.Far)<=Tol;
            lc.Curve=farFirst?Line.CreateBound(g.Far,g.B):Line.CreateBound(g.B,g.Far);
            d.Regenerate();
        }
        Pipe Make(XYZ a,XYZ b){
            var pipe=Pipe.Create(d,g.System,g.Source.GetTypeId(),g.Source.ReferenceLevel.Id,a,b);
            if(!pipe.get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).Set(65/Mm))throw Bad("Cannot set native DN65.");
            return pipe;
        }
        var inletLeg=Make(g.A,g.Knee);var pipeLeg=Make(g.B,g.Knee);
        d.Regenerate();
        var fitting=d.Create.NewElbowFitting(At(inletLeg,g.Knee),At(pipeLeg,g.Knee))??throw Bad("Native elbow failed.");
        d.Regenerate();
        Connector Inlet()=>g.Fixture.MEPModel!.ConnectorManager.Lookup(g.Inlet);
        At(inletLeg,g.A).ConnectTo(Inlet());
        At(pipeLeg,g.B).ConnectTo(At(g.Source,g.B));
        d.Regenerate();
        void Verify(){
            var f=At(g.Source,g.Far);if(f.Origin.DistanceTo(g.Far)>0.01/Mm || !Peers(f).Select(x=>(x.Owner.UniqueId,x.Id)).ToHashSet().SetEquals(farRefs)||Peers(f).Any(x=>!Reciprocal(f,x)))throw Bad("Far end or its native peers changed.");
            if(Inlet().Origin.DistanceTo(g.A)>Tol||!Wet65(Inlet())||!Reciprocal(At(inletLeg,g.A),Inlet())||!Reciprocal(At(pipeLeg,g.B),At(g.Source,g.B)))
                throw Bad("Fixture or branch endpoint failed reciprocal readback.");
            foreach(var (manager,owner,neighbors) in new[]{(inletLeg.ConnectorManager,inletLeg.Id,new[]{g.Fixture.Id,fitting.Id}),(pipeLeg.ConnectorManager,pipeLeg.Id,new[]{g.Source.Id,fitting.Id}),(fitting.MEPModel!.ConnectorManager,fitting.Id,new[]{inletLeg.Id,pipeLeg.Id})}){
                var ends=Ports(manager);if(ends.Length!=2||ends.Any(end=>end.Owner.Id!=owner||!CompatibleChainPort(end,g.System)||Peers(end).Length!=1||!Reciprocal(end,Peers(end)[0]))||
                !ends.Select(e=>Peers(e)[0].Owner.Id).ToHashSet().SetEquals(neighbors)){
                    var detail=string.Join("; ",ends.Select(e=>$"port={e.Id},shape={e.Shape},diameterMm={(e.Shape==ConnectorProfileType.Round?e.Radius*2*Mm:0):F3},system={e.PipeSystemType},peers=[{string.Join(",",Peers(e).Select(q=>$"{q.Owner.Id.Value}:{q.Id}/{q.ConnectorType}/{Reciprocal(e,q)}"))}]"));
                    throw Bad($"Inconsistent native wet DN65 elbow chain: role={(owner==fitting.Id?"elbow":owner==inletLeg.Id?"fixture_leg":"source_leg")}, ends={ends.Length}, {detail}.");
                  }
            }
        }
        Verify();
        // The cabinet is unchanged and remains a collision candidate, not an overhead object.
        return (g.Trim?[g.Source.Id,inletLeg.Id,pipeLeg.Id,fitting.Id]:[inletLeg.Id,pipeLeg.Id,fitting.Id],Verify);
    }
}
