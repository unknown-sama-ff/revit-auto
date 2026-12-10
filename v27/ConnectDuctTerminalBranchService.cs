using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;

namespace RevitAutoV27;

internal static class ConnectDuctTerminalBranchService
{
    const double Tol = 0.1 / 304.8;
    static BridgeException Fail(string reason) => new("duct_terminal_branch_rejected",reason);
    static double Size(JsonElement o,string key) {
        var n=o.GetProperty(key).GetDouble();
        if(!double.IsFinite(n)||n<=0||n>10000) throw Fail(key+" outside supported dimensions.");
        return n/304.8;
    }
    static Connector End(Duct d, XYZ p) => d.ConnectorManager.Connectors.Cast<Connector>()
        .Single(c=>c.ConnectorType==ConnectorType.End && c.Origin.DistanceTo(p)<=Tol);
    static bool Linked(Connector a,Connector b) => a.IsConnectedTo(b) && b.IsConnectedTo(a);
    static (Duct host,FamilyInstance terminal,Connector port,XYZ foot,XYZ dir,double distance) Resolve(Document d,JsonElement o) {
        var clearance=o.GetProperty("minClearanceMm").GetDouble(); if(!double.IsFinite(clearance)||clearance<2200 || o.GetProperty("hostDuctId").GetInt64()<=0 || o.GetProperty("terminalId").GetInt64()<=0 || o.GetProperty("terminalConnectorId").GetInt32()<0) throw Fail("Invalid target or clearance floor.");
        var h=d.GetElement(new ElementId(o.GetProperty("hostDuctId").GetInt64())) as Duct;
        var t=d.GetElement(new ElementId(o.GetProperty("terminalId").GetInt64())) as FamilyInstance;
        if(h?.Location is not LocationCurve { Curve: Line axis } || t?.Category?.Id.Value!=(long)BuiltInCategory.OST_DuctTerminal || t.MEPModel?.ConnectorManager is not ConnectorManager m)
            throw Fail("Expected straight native host duct and duct terminal.");
        var c=m.Lookup(o.GetProperty("terminalConnectorId").GetInt32());
        if(c==null || c.Domain!=Domain.DomainHvac || c.Shape!=ConnectorProfileType.Rectangular || c.IsConnected || c.DuctSystemType!=DuctSystemType.ExhaustAir)
            throw Fail("Expected open rectangular exhaust connector.");
        if(h.MEPSystem is not MechanicalSystem || h.ConnectorManager.Connectors.Cast<Connector>().Where(e=>e.ConnectorType==ConnectorType.End).Any(e=>e.Shape!=ConnectorProfileType.Rectangular || e.DuctSystemType!=DuctSystemType.ExhaustAir))
            throw Fail("Unverified host exhaust system/profile.");
        var projection=axis.Project(c.Origin);
        if(projection==null || !axis.IsInside(projection.Parameter)) throw Fail("Station not inside host.");
        var p=projection.XYZPoint; var v=c.Origin-p;
        var w=Size(o,"branchWidthMm"); var ht=Size(o,"branchHeightMm");var len=Size(o,"transitionLengthMm");
        if(v.GetLength() <= Math.Max(h.Width,h.Height)/2+len+2*d.Application.ShortCurveTolerance ||
           Math.Min(p.DistanceTo(axis.GetEndPoint(0)),p.DistanceTo(axis.GetEndPoint(1)))<=Math.Max(w,ht)/2)
            throw Fail("Insufficient straight stock for takeoff/transition.");
        if(c.CoordinateSystem.BasisZ.DotProduct(v.Normalize())> -0.999999) throw Fail("Terminal axis does not face the proposed branch.");
        return(h,t,c,p,v.Normalize(),v.GetLength());
    }
    internal static void Validate(Document d,JsonElement o) => _=Resolve(d,o);
    internal static (IReadOnlyList<ElementId> affected,Action verify) Execute(Document d,JsonElement o) {
        var (host,t,port,p,dir,dist)=Resolve(d,o);
        var anchors=host.ConnectorManager.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End)
            .Select(c=>(c.Origin, peers:c.AllRefs.Cast<Connector>().Where(x=>x.ConnectorType!=ConnectorType.Logical && x.Owner.Id!=host.Id && Linked(c,x)).Select(x=>(x.Owner.UniqueId,x.Id)).ToHashSet())).ToArray();
        var target=port.Origin; var w=Size(o,"branchWidthMm");var h=Size(o,"branchHeightMm");
        var reduced=Math.Abs(w-port.Width)>Tol || Math.Abs(h-port.Height)>Tol;
        var list=new List<ElementId>{host.Id,t.Id};
        Duct Make(XYZ a,XYZ b,double width,double height) {
            var seg=Duct.Create(d,host.MEPSystem!.GetTypeId(),host.GetTypeId(),host.ReferenceLevel.Id,a,b);
            if(!seg.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).Set(width) || !seg.get_Parameter(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM).Set(height))throw Fail("Cannot set branch size.");
            list.Add(seg.Id);d.Regenerate();return seg;
        }
        var len=Size(o,"transitionLengthMm");
        var aEnd=reduced?p+dir*((dist-len+Math.Max(host.Width,host.Height)/2)/2):target;
        var a=Make(p,aEnd,w,h);
        var tap=d.Create.NewTakeoffFitting(End(a,p),host) ?? throw Fail("Native takeoff failed.");
        list.Add(tap.Id);d.Regenerate();
        var tail=a; ElementId? reducerId=null;
        if(reduced) {
            var bStart=aEnd+dir*len;
            tail=Make(bStart,target,port.Width,port.Height);
            var transition=d.Create.NewTransitionFitting(End(a,aEnd),End(tail,bStart)) ?? throw Fail("Native transition failed.");
            reducerId=transition.Id;list.Add(transition.Id);d.Regenerate();
        }
        var end=End(tail,target);
        if(end.CoordinateSystem.BasisZ.DotProduct(port.CoordinateSystem.BasisZ)>-0.999999 ||
           Math.Abs(end.CoordinateSystem.BasisX.DotProduct(port.CoordinateSystem.BasisX))<0.999999)
            throw Fail("Terminal and branch profiles not opposed/aligned.");
        end.ConnectTo(port); d.Regenerate();
        void Verify() { foreach(var snapshot in anchors) { var anchor=End(host,snapshot.Origin); var current=anchor.AllRefs.Cast<Connector>().Where(x=>x.ConnectorType!=ConnectorType.Logical && x.Owner.Id!=host.Id && Linked(anchor,x)).Select(x=>(x.Owner.UniqueId,x.Id)).ToHashSet(); if(!current.SetEquals(snapshot.peers))throw Fail("Host end changed."); }
        var currentPort=t.MEPModel!.ConnectorManager.Lookup(o.GetProperty("terminalConnectorId").GetInt32()); if(!Linked(End(tail,target),currentPort))throw Fail("Terminal connection not reciprocal.");
        foreach(var id in list.Skip(2)) {
            var elem=d.GetElement(id);
            var cm=elem is Duct du?du.ConnectorManager:(elem as FamilyInstance)?.MEPModel?.ConnectorManager;
            var ends=cm?.Connectors.Cast<Connector>().Where(c=>c.Domain==Domain.DomainHvac && c.ConnectorType!=ConnectorType.Logical).ToArray();
            if(ends==null || ends.Length!=2)throw Fail("Unexpected branch port count.");
            var expected=id==tap.Id?new[]{host.Id,a.Id}:id==a.Id?new[]{tap.Id,reducerId??t.Id}:id==tail.Id?new[]{reducerId!,t.Id}:new[]{a.Id,tail.Id};
            var actual=ends.Select(c=>c.AllRefs.Cast<Connector>().Where(other=>other.Owner.Id!=id && other.ConnectorType!=ConnectorType.Logical && Linked(c,other)).Single().Owner.Id).ToHashSet();
            if(!actual.SetEquals(expected))throw Fail("Unexpected native branch peer.");
        }
        } Verify(); return (list,Verify);
    }
}



