using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Structure;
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
    // Reviewed waypoints run from source to the cabinet. Each crossing is bound to
    // one fresh leg, with native structure/through-bore verification in this transaction.
    internal static (IReadOnlyList<ElementId> affected, Func<object> verify) ExecuteReviewedRoute(
        Document d, FamilyInstance cabinet, Connector inlet, JsonElement spec, double clearance)
    {
        var sourceId=spec.GetProperty("pipeId").GetInt64();
        if(!MepCoordinationExecutionRules.IsHydrantRouteInputValid(spec)||!Wet65(inlet)||inlet.IsConnected||
           cabinet.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!="RevitAuto_Coord_QuickDefault: wall_hydrant"||
           d.GetElement(new ElementId(sourceId)) is not Pipe source||
           source.Location is not LocationCurve {Curve:Line line}||source.ReferenceLevel is not Level level||
           source.get_Parameter(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM)?.AsElementId() is not ElementId system||
           d.GetElement(system) is not PipingSystemType {SystemClassification:MEPSystemClassification.FireProtectWet}||
           Ports(source.ConnectorManager) is not [_,_]||
           source.ConnectorManager.Lookup(spec.GetProperty("pipeConnectorId").GetInt32()) is not Connector initial||
           initial.IsConnected||initial.ConnectorType!=ConnectorType.End||initial.Shape!=ConnectorProfileType.Round||
           initial.PipeSystemType!=PipeSystemType.FireProtectWet||initial.Radius*2*Mm is <64.9 or >100.1||
           source.Pinned||source.GroupId!=ElementId.InvalidElementId)
            throw Bad("Reviewed route requires an exact unprotected open wet pipe port (DN65–DN100) and one open wet DN65 cabinet inlet.");
        var far=Ports(source.ConnectorManager).Single(x=>x.Id!=initial.Id);
        var farId=far.Id;var farPosition=far.Origin;var farAxis=far.CoordinateSystem.BasisZ;
        var farPeers=Peers(far).Select(x=>(x.Owner.UniqueId,x.Id)).ToHashSet();
        var sourcePort=initial.Id; var cabinetPort=inlet.Id;
        XYZ Pt(JsonElement v)=>new(v.GetProperty("xMm").GetDouble()/Mm,v.GetProperty("yMm").GetDouble()/Mm,v.GetProperty("zMm").GetDouble()/Mm);
        XYZ? tap=spec.TryGetProperty("tapPoint",out var tj)?Pt(tj):null;
        if(tap!=null && (line.Distance(tap)>Tol||tap.DistanceTo(initial.Origin)*Mm<400||tap.DistanceTo(farPosition)*Mm<400||
           source.GetDependentElements(null).Any(id=>d.GetElement(id) is InsulationLiningBase or FamilyInstance)))
            throw Bad("Takeoff station needs reviewed straight stock of at least 400 mm on both sides and no hosted branch or insulation.");
        var originalOpen=initial.Origin;
        XYZ[] nodes=[tap??initial.Origin,..spec.GetProperty("waypoints").EnumerateArray().Select(Pt),inlet.Origin];
        var axes=nodes.Zip(nodes.Skip(1),(a,b)=>b-a).ToArray();
        if(axes.Any(v=>v.GetLength()*Mm<80)||axes.Sum(v=>v.GetLength())*Mm>60000||
           (tap==null?axes[0].Normalize().DotProduct(initial.CoordinateSystem.BasisZ)<.999999:
               Math.Abs(axes[0].Normalize().DotProduct(line.Direction))>1e-5)||
           axes[^1].Normalize().DotProduct(inlet.CoordinateSystem.BasisZ)>-.999999||
           axes.Zip(axes.Skip(1),(a,b)=>a.Normalize().DotProduct(b.Normalize())).Any(dot=>Math.Abs(dot)>.002&&Math.Abs(dot-Math.Sqrt(.5))>.002))
            throw Bad("Insufficient route stock, invalid terminal tangents, or turn not supported (45°/90°).");
        var nominal=source.Diameter*Mm;
        if(Math.Abs(nominal-65)>.1&&Math.Abs(nominal-100)>.1)throw Bad("Reviewed source nominal size must be DN65 or DN100.");
        var pipes=new List<Pipe>();var fittings=new List<FamilyInstance>();
        foreach(var (a,b) in nodes.Zip(nodes.Skip(1))){
            var p=Pipe.Create(d,system,source.GetTypeId(),level.Id,a,b);
            if(!p.get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM).Set(65/Mm))throw Bad("Cannot set native DN65 route.");
            pipes.Add(p);
        }
        d.Regenerate();
        for(int i=1;i<pipes.Count;i++){
            fittings.Add(d.Create.NewElbowFitting(At(pipes[i-1],nodes[i]),At(pipes[i],nodes[i]))??throw Bad("Native reviewed-route elbow failed at leg "+i));
            d.Regenerate();
        }
        var first=At(pipes[0],nodes[0]);
        Pipe? split=null; FamilyInstance? tapFitting=null;
        if(tap is {} station){
            split=d.GetElement(PlumbingUtils.BreakCurve(d,source.Id,station)) as Pipe??throw Bad("Native wet main split failed.");
            d.Regenerate();
            tapFitting=d.Create.NewTeeFitting(At(source,station),At(split,station),At(pipes[0],station))
                ??throw Bad("Native wet main tee failed.");
            fittings.Add(tapFitting);
        }else if(Math.Abs(nominal-65)<=.1)first.ConnectTo(source.ConnectorManager.Lookup(sourcePort));
        else fittings.Add(d.Create.NewTransitionFitting(source.ConnectorManager.Lookup(sourcePort),first)??throw Bad("Native DN100 to DN65 transition failed."));
        At(pipes[^1],nodes[^1]).ConnectTo(cabinet.MEPModel!.ConnectorManager.Lookup(cabinetPort));
        d.Regenerate();
        var acks=new List<OperationReceipt>();
        var walls=new List<MepPenetrationSleevesRules.VerifiedTrayWallPair>();
        if(spec.TryGetProperty("wallSleeves",out var crossings)){
            foreach(var row in crossings.EnumerateArray()){
                long N(string k)=>row.GetProperty(k).GetInt64();
                if(d.GetElement(new ElementId(N("linkInstanceId"))) is not RevitLinkInstance l||
                   l.GetLinkDocument()?.GetElement(new ElementId(N("linkedHostId"))) is not Wall w||w.WallType.Kind!=WallKind.Basic||
                   w.StructuralUsage!=StructuralWallUsage.NonBearing||w.get_Parameter(BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT)?.AsInteger()!=0)
                    throw Bad("Registered route crossing is not a native linked non-bearing basic wall.");
                var leg=pipes[(int)N("legIndex")];
                var r=MepPenetrationSleevesService.Apply(d,JsonSerializer.SerializeToElement(new {operationType="place_penetration_sleeves",
                    symbolId=N("symbolId"),levelId=level.Id.Value,penetrations=new[]{new {
                        registrationId=row.GetProperty("registrationId").GetString(),pipeId=leg.Id.Value,linkInstanceId=N("linkInstanceId"),
                        linkedHostId=N("linkedHostId"),center=row.GetProperty("center"),thicknessMm=row.GetProperty("thicknessMm").GetDouble(),diameterMm=65
                    }}}));
                walls.Add(new(leg.Id.Value,r.Created.Single(),N("linkInstanceId"),N("linkedHostId")));
                acks.Add(r);
            }
        }
        var route=pipes.Select(p=>p.Id).Concat(fittings.Select(f=>f.Id)).ToHashSet();
        if(tapFitting is not null && split is not null) {
            var permitted=route.Append(source.Id).Append(split.Id).Append(cabinet.Id).ToHashSet();
            var extra=Ports(tapFitting.MEPModel!.ConnectorManager).SelectMany(Peers).Select(q=>q.Owner)
                .Where(e=>!permitted.Contains(e.Id)).DistinctBy(e=>e.Id).ToArray();
            if(extra.Length>3)throw Bad("Too many unreported native tee adapters.");
            foreach(var e in extra){
                if(e is not FamilyInstance f||e.Category?.BuiltInCategory!=BuiltInCategory.OST_PipeFitting||
                   f.MEPModel?.ConnectorManager is not ConnectorManager manager||Ports(manager) is not [var a,var b]||
                   new[]{a,b}.Any(q=>Peers(q) is not [var peer]||!Reciprocal(q,peer)||!permitted.Contains(peer.Owner.Id))||
                   !new[]{a,b}.Any(q=>Peers(q).Any(peer=>peer.Owner.Id==tapFitting.Id)))
                    throw Bad("An implicit tee adapter was not an exact reciprocal two-port pipe fitting.");
                route.Add(f.Id);
            }
        }
        var affected=route.Concat(walls.Select(w=>new ElementId(w.SleeveId))).Append(source.Id)
            .Concat(split is null?Array.Empty<ElementId>():new[]{split.Id}).ToArray();
        object Verify(){
            var f=split is null?source.ConnectorManager.Lookup(farId):
                Ports(source.ConnectorManager).Concat(Ports(split.ConnectorManager)).Single(q=>q.Origin.DistanceTo(farPosition)<=Tol);
            if(f.Origin.DistanceTo(farPosition)>0.01/Mm||f.CoordinateSystem.BasisZ.DotProduct(farAxis)<.999999||
               !Peers(f).Select(x=>(x.Owner.UniqueId,x.Id)).ToHashSet().SetEquals(farPeers)||Peers(f).Any(q=>!Reciprocal(f,q)))
                throw Bad("Source far end changed.");
            var ends=new List<Connector>{cabinet.MEPModel!.ConnectorManager.Lookup(cabinetPort)};
            if(split is null)ends.Add(source.ConnectorManager.Lookup(sourcePort));
            else{
                var paired=Ports(source.ConnectorManager).Concat(Ports(split.ConnectorManager)).ToArray();
                if(paired.SingleOrDefault(q=>q.Origin.DistanceTo(originalOpen)<=Tol) is not {IsConnected:false}||
                   paired.Count(q=>Peers(q).Any(peer=>route.Contains(peer.Owner.Id)))!=2)
                    throw Bad("Native tee failed to retain both outer main ends.");
                ends.AddRange(paired.Where(q=>Peers(q).Any(peer=>route.Contains(peer.Owner.Id))));
            }
            if(ends.Any(x=>Peers(x) is not [var next]||!route.Contains(next.Owner.Id)||!Reciprocal(x,next))||
               ends[0].Origin.DistanceTo(nodes[^1])>Tol||ends.Skip(1).Any(x=>x.Origin.DistanceTo(nodes[0])*Mm>300))
                throw Bad("Both reviewed route ends must join reciprocally within the approved station.");
            var network=route.Append(source.Id).Append(cabinet.Id).ToHashSet();
            if(split is not null)network.Add(split.Id);
            foreach(var id in route){
                var p=d.GetElement(id);
                var m=p is Pipe pp?pp.ConnectorManager:(p as FamilyInstance)?.MEPModel?.ConnectorManager;
                if(m is null||Ports(m).Length!=(id==tapFitting?.Id?3:2)||Ports(m).Any(q=>Peers(q) is not [var peer]||!network.Contains(peer.Owner.Id)||!Reciprocal(q,peer)||
                    q.MEPSystem is { } s && s.GetTypeId()!=system)){
                    var detail=m is null?"no connector manager":string.Join("; ",Ports(m).Select(q=>$"{q.Id}=>{string.Join(",",Peers(q).Select(peer=>$"{peer.Owner.Id.Value}:{peer.Id}/{Reciprocal(q,peer)}"))}, type={q.MEPSystem?.GetTypeId().Value}"));
                    throw Bad($"Route contains an open, foreign, or one-way connection: {id.Value}, {detail}.");
                }
            }
            foreach(var a in acks)a.VerifyBimReadback?.Invoke();
            var geometry=MepCoordinationExecutionGuard.Verify(d,affected,clearance,verifiedPipeWalls:walls);
            return new {geometry,sourceNominalMm=nominal,fixtureInletDiameterMm=65,sleeves=acks.Select(a=>a.Evidence).ToArray(),
                holeCut=false,linkedModelModified=false};
        }
        return (affected,Verify);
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
