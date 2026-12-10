using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;

namespace RevitAutoV27;

// This service runs in the caller's reviewed transaction. No family loading, CAD inference,
// saving, wall registration or link modification is permitted here.
internal static class AdaptiveDuctJunctionService
{
    const double U = 304.8, Tol = 0.1 / U;
    static BridgeException Stop(string why) => new("adaptive_duct_junction_rejected", why);
    sealed record Leg(ElementId Id, int NearPort, XYZ Near, XYZ Far, int NearIndex,
        XYZ Direction, double W, double H, ElementId Sys, ElementId Type, ElementId Level, HashSet<(long,int)> Remote);
    sealed record Layout(Leg[] Legs, XYZ J, double Limit, double MinStock, double Clearance);
    static Connector[] Physical(Element e) {
        var cm=e is Duct d?d.ConnectorManager:(e as FamilyInstance)?.MEPModel?.ConnectorManager;
        return cm?.Connectors.Cast<Connector>().Where(p=>p.Domain==Domain.DomainHvac &&
            p.ConnectorType!=ConnectorType.Logical && p.ConnectorType!=ConnectorType.Reference).ToArray() ?? [];
    }
    static Connector At(Element e,XYZ pos) => Physical(e).Single(p=>p.ConnectorType==ConnectorType.End && p.Origin.DistanceTo(pos)<=Tol);
    static Connector[] Peers(Connector p) => p.AllRefs.Cast<Connector>().Where(q=>q.Domain==Domain.DomainHvac &&
        q.ConnectorType!=ConnectorType.Logical && q.Owner.Id!=p.Owner.Id && p.IsConnectedTo(q) && q.IsConnectedTo(p)).ToArray();
    static HashSet<(long,int)> Keys(Connector c)=>Peers(c).Select(q=>(q.Owner.Id.Value,q.Id)).ToHashSet();
    static Layout Read(Document d,JsonElement op) {
        Leg Get(string k){
            var id=new ElementId(op.GetProperty(k+"Id").GetInt64()); var port=op.GetProperty(k+"Port").GetInt32();
            if(d.GetElement(id) is not Duct duct || duct.Pinned || duct.GroupId!=ElementId.InvalidElementId ||
                duct.ReferenceLevel is null || duct.Location is not LocationCurve {Curve:Line line} ||
                duct.ConnectorManager.Connectors.Size!=2 || duct.GetDependentElements(null).Any(i=>d.GetElement(i) is InsulationLiningBase or FamilyInstance))
                throw Stop(k+": not a free editable straight duct with exactly two end ports and no dependent branches/lining.");
            var c=duct.ConnectorManager.Lookup(port);
            if(c==null||c.Domain!=Domain.DomainHvac||c.ConnectorType!=ConnectorType.End||c.Shape!=ConnectorProfileType.Rectangular||
                c.IsConnected||Math.Abs(c.CoordinateSystem.BasisZ.Z)>1e-6||Math.Abs(c.CoordinateSystem.BasisY.Z)<.999999)
                throw Stop(k+": reviewed open horizontal unrolled rectangular end required.");
            var i=c.Origin.DistanceTo(line.GetEndPoint(0))<=Tol?0:1;
            if(c.Origin.DistanceTo(line.GetEndPoint(i))>Tol)throw Stop("End/axis mismatch.");
            var far=line.GetEndPoint(1-i);
            var sys=duct.get_Parameter(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM)?.AsElementId();
            if(sys==null||sys.Value<=0)throw Stop("Missing native mechanical system type.");
            return new(id,port,c.Origin,far,i,c.CoordinateSystem.BasisZ,c.Width,c.Height,sys,duct.GetTypeId(),duct.ReferenceLevel.Id,Keys(At(duct,far)));
        }
        var a=Get("mainIn");var b=Get("mainOut");var s=Get("branch");
        var l=new[]{a,b,s};
        if(l.Select(x=>x.Id.Value).Distinct().Count()!=3||l.Any(x=>x.Sys!=a.Sys||x.Level!=a.Level||x.Type!=a.Type)||
            a.Direction.DotProduct(b.Direction)>-.999999 || Math.Abs(b.Direction.DotProduct(s.Direction))>1e-6)
            throw Stop("Expected three distinct same-type and system runs; opposite main ends and orthogonal branch.");
        // Intersection of outlet centreline in plan and branch axis, at the existing branch elevation.
        var delta=s.Near-b.Near;
        var station=b.Near+b.Direction*delta.DotProduct(b.Direction);
        var j=new XYZ(station.X,station.Y,s.Near.Z);
        double advance(Leg x)=>(j-x.Near).DotProduct(x.Direction);
        if(l.Any(x=>advance(x)<=0||advance(x)*U>10000)||
            l.Take(2).Any(x=>Math.Abs((j-x.Near).DotProduct(s.Direction))>500/U ||Math.Abs(j.Z-x.Near.Z)>300/U)||
            (j-s.Near).CrossProduct(s.Direction).GetLength()>Tol)
            throw Stop("CAD legs do not face a bounded common junction (10 m approach, 500 mm lateral / 300 mm vertical limit).");
        double max=op.GetProperty("maxSetbackMm").GetDouble(),min=op.GetProperty("minClearanceMm").GetDouble();
        if(!double.IsFinite(max)||max<=0||max>2000||!double.IsFinite(min)||min<2200)throw Stop("Invalid setback or clearance limit.");
        return new(l,j,max/U,Math.Max(d.Application.ShortCurveTolerance*2,10/U),min);
    }
    internal static void Validate(Document d,JsonElement o)=>_=Read(d,o);
    static Duct Make(Document d,Leg l,XYZ a,XYZ b,double w,double h) {
        var run=Duct.Create(d,l.Sys,l.Type,l.Level,a,b);
        if(!run.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).Set(w)||!run.get_Parameter(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM).Set(h))throw Stop("Rectangular stock size rejected.");
        d.Regenerate();return run;
    }
    static FamilyInstance Need(FamilyInstance? f)=>f??throw Stop("Native fitting returned null.");
    // Measure the project's actual tee on temporary stock; only connector takeouts survive rollback.
    static double[] MeasureTee(Document d,Layout g) {
        using var tx=new SubTransaction(d);tx.Start();
        try {
            var b=g.Legs[1];var j=g.J;var stock=g.Legs.Select(l=>Make(d,l,j-l.Direction*Math.Max(10,5*Math.Max(l.W,l.H)),j,
                l==g.Legs[2]?l.W:b.W,l==g.Legs[2]?l.H:b.H)).ToArray();
            var tee=Need(d.Create.NewTeeFitting(At(stock[0],j),At(stock[1],j),At(stock[2],j)));d.Regenerate();
            return stock.Select(run=>{
                var p=Physical(run).Single(x=>Peers(x).Any(q=>q.Owner.Id==tee.Id));
                return p.Origin.DistanceTo(j);
            }).ToArray();
        } finally {if(tx.RollBack()!=TransactionStatus.RolledBack)throw Stop("Tee measurement rollback failed.");}
    }
    internal static (IReadOnlyList<ElementId> affected,Action verify) Execute(Document d,JsonElement op) => Execute(d,op,out _);
    internal static (IReadOnlyList<ElementId> affected,Action verify) Execute(Document d,JsonElement op,out object nativeEvidence) {
        var layout=Read(d,op);
        var reasons=new List<string>();
        foreach(bool tap in new[]{true,false}){
            using var tx=new SubTransaction(d);tx.Start();
            try {
                var result=Build(d,layout,tap,out var trialEvidence);
                result.verify(); if(d.GetWarnings().Count!=0)throw Stop("Native warning after junction assembly.");
                // Evaluate every candidate before accepting it; no contact exemptions between paired forms.
                _=MepCoordinationExecutionGuard.Verify(d,result.affected,layout.Clearance);
                if(tx.Commit()!=TransactionStatus.Committed)throw Stop("Junction trial did not commit.");
                nativeEvidence=trialEvidence;return result;
            } catch(Autodesk.Revit.Exceptions.RegenerationFailedException){throw;}
            catch(Exception ex) {
                var diagnostic=DescribeFailure(d,ex);
                if(tx.GetStatus()!=TransactionStatus.Started||tx.RollBack()!=TransactionStatus.RolledBack)throw;
                reasons.Add((tap?"takeoff: ":"measured-setback tee: ")+diagnostic);
            }
        }
        throw Stop(string.Join(" | ",reasons));
    }
    static string DescribeFailure(Document d,Exception error) {
        var msg=error.GetType().Name+": "+error.Message;
        var p=error.Message.Split(':');
        if(p.Length<5 || p[0]!="hard_collision" || !long.TryParse(p[1],out var a) ||
           !long.TryParse(p[2],out var link) || !long.TryParse(p[3],out var b))return msg;
        string Kind(Element? e)=>e==null?"unavailable":e is FamilyInstance f?
            e.Category?.BuiltInCategory+"/"+f.Symbol.FamilyName+"/"+f.Symbol.Name:
            e.Category?.BuiltInCategory+"/"+e.GetType().Name;
        try {
            var peer=link==0?d:(d.GetElement(new ElementId(link)) as RevitLinkInstance)?.GetLinkDocument();
            return msg+"; classes="+Kind(d.GetElement(new ElementId(a)))+" vs "+Kind(peer?.GetElement(new ElementId(b)));
        } catch (Autodesk.Revit.Exceptions.InvalidOperationException) {return msg;}
    }
    static (IReadOnlyList<ElementId> affected, Action verify) Build(Document d,Layout g,bool tap,out object nativeEvidence) {
        var a=g.Legs[0];var b=g.Legs[1];var s=g.Legs[2];var j=g.J;
        var take=tap?new[]{s.W/2,s.W/2,b.W/2}:MeasureTee(d,g);
        var all=g.Legs.Select(x=>x.Id).ToList();
        var edges=new List<(ElementId,ElementId)>();
        Duct Original(Leg x)=>(Duct)d.GetElement(x.Id);
        var originals=g.Legs.Select(Original).ToArray();
        var seats=new XYZ[2];var outer=new XYZ[2];var transition=new bool[2];
        for(int i=0;i<2;i++) {
            var l=g.Legs[i];var q=l.Direction;var dist=(j-l.Near).DotProduct(q);
            var projected=j-q*dist;
            double ecc=projected.DistanceTo(l.Near);
            transition[i]=ecc>Tol || Math.Abs(l.W-b.W)>Tol||Math.Abs(l.H-b.H)>Tol;
            // Reserve axial space on both sides of an eccentric fitting. No movement of the far connection.
            var lead=transition[i]?Math.Max(150/U,Math.Max(ecc,Math.Max(Math.Abs(b.W-l.W), Math.Abs(b.H-l.H))/2)):0;
            var trim=MepMixedJunctionRules.AdaptiveTrimMm(dist*U,take[i]*U,lead*U,g.MinStock*U,
                g.Limit*U,l.Far.DistanceTo(l.Near)*U)/U;
            outer[i]=l.Near-q*trim;
            if(trim>Tol){
                var lc=(LocationCurve)originals[i].Location!;
                lc.Curve=l.NearIndex==0?Line.CreateBound(outer[i],l.Far):Line.CreateBound(l.Far,outer[i]);d.Regenerate();
            } else outer[i]=l.Near;
            seats[i]=j-q*((j-outer[i]).DotProduct(q)-lead);
        }
        var run0=Make(d,b,seats[0],tap?seats[1]:j,b.W,b.H);
        var run1=tap?run0:Make(d,b,j,seats[1],b.W,b.H);
        all.Add(run0.Id);if(!tap)all.Add(run1.Id);
        var branch=Make(d,s,s.Near,j,s.W,s.H);all.Add(branch.Id);
        var junction=Need(tap?d.Create.NewTakeoffFitting(At(branch,j),run0):
            d.Create.NewTeeFitting(At(run0,j),At(run1,j),At(branch,j)));
        all.Add(junction.Id);edges.Add((branch.Id,junction.Id));edges.Add((run0.Id,junction.Id));if(!tap)edges.Add((run1.Id,junction.Id));
        d.Regenerate();
        for(int i=0;i<2;i++) {
            var run=i==0?run0:run1;
            var p=At(originals[i],outer[i]);var q=At(run,seats[i]);
            if(transition[i]) {
                var f=Need(d.Create.NewTransitionFitting(p,q));all.Add(f.Id);edges.Add((originals[i].Id,f.Id));edges.Add((run.Id,f.Id));
            } else {p.ConnectTo(q);edges.Add((originals[i].Id,run.Id));}
            d.Regenerate();
        }
        At(originals[2],s.Near).ConnectTo(At(branch,s.Near));edges.Add((s.Id,branch.Id));d.Regenerate();
        void Verify(){
            foreach(var leg in g.Legs){
                var orig=Original(leg);
                if(!Keys(At(orig,leg.Far)).SetEquals(leg.Remote)||
                    orig.GetTypeId()!=leg.Type||Math.Abs(orig.Width-leg.W)>Tol||Math.Abs(orig.Height-leg.H)>Tol)
                    throw Stop("Far end, original dimensions or native port peers changed: "+leg.Id.Value);
            }
            foreach(var id in all){
                var expected=edges.Where(e=>e.Item1==id||e.Item2==id).Select(e=>e.Item1==id?e.Item2.Value:e.Item1.Value).Order().ToArray();
                var leg=g.Legs.FirstOrDefault(x=>x.Id==id);
                var current=Physical(d.GetElement(id)).Where(c=>leg==null||c.Origin.DistanceTo(leg.Far)>Tol)
                    .Select(c=>Peers(c).Single().Owner.Id.Value).Order().ToArray();
                if(!current.SequenceEqual(expected))throw Stop("Native reciprocal junction graph mismatch: "+id.Value);
            }
        }
        static double[] Pos(XYZ p)=>new[]{p.X*U,p.Y*U,p.Z*U};
        nativeEvidence=new {strategy=tap?"eccentric_main_with_native_takeoff":"native_tee_measured_takeout",
            junctionId=junction.Id.Value, outletProfileMm=new[]{b.W*U,b.H*U}, junctionStationMm=Pos(j),
            measuredTeeTakeoutMm=tap?null:take.Select(x=>x*U).ToArray(),
            legs=g.Legs.Select((l,i)=>new {elementId=l.Id.Value,port=l.NearPort,originalMm=Pos(l.Near),originalWidthMm=l.W*U,originalHeightMm=l.H*U,
                remoteMm=Pos(l.Far), measuredRemoteDriftMm=At(Original(l),l.Far).Origin.DistanceTo(l.Far)*U,
                revisedNearMm=Pos(Physical(Original(l)).Single(c=>c.ConnectorType==ConnectorType.End && c.Origin.DistanceTo(l.Far)>Tol).Origin),
                trimMm=i<2?outer[i].DistanceTo(l.Near)*U:0, designTransitionSeatMm=i<2?Pos(seats[i]):null }).ToArray() };
        return(all,Verify);
    }
}

