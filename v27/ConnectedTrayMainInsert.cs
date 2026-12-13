using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;

namespace RevitAutoV27;

// Candidate isolated helper. The caller owns and rolls back the enclosing
// top-level transaction group, including tee placement and branch stock.
internal static class ConnectedTrayMainInsert
{
    private const double FeetToMm = 304.8;
    private const double PositionTolerance = .01 / FeetToMm;
    private const double PortSeatTolerance = .1 / FeetToMm;
    private const double AxisTolerance = .999999;
    private sealed record Far(long OwnerId, int PortId, XYZ Origin);
    private static BridgeException Fail(string why) => new("connected_tray_tee_guard", why);
    private static Connector[] Ends(Element owner) =>
        (owner is CableTray t ? t.ConnectorManager : (owner as FamilyInstance)?.MEPModel?.ConnectorManager)?
        .Connectors.Cast<Connector>().Where(c => c.ConnectorType == ConnectorType.End).ToArray() ?? [];
    private static Connector Port(Element e, int id) => Ends(e).SingleOrDefault(q => q.Id == id)
        ?? throw Fail("Reviewed native connector disappeared.");
    private static Connector At(Element e, XYZ point)
    {
        var matches = Ends(e).Where(c => c.Origin.DistanceTo(point) <= PositionTolerance).ToArray();
        return matches.Length == 1 ? matches[0] : throw Fail("Native end is missing or ambiguous at the reviewed station.");
    }
    private static Connector[] Peers(Connector c) => c.AllRefs.Cast<Connector>()
        .Where(n => n.Owner.Id != c.Owner.Id && n.ConnectorType == ConnectorType.End).ToArray();
    private static bool Reciprocal(Connector a, Connector b) => a.IsConnectedTo(b) && b.IsConnectedTo(a);
    private static void RequirePeer(Connector c, Connector peer)
    {
        var all = Peers(c);
        if (all.Length != 1 || all[0].Owner.Id != peer.Owner.Id || all[0].Id != peer.Id || !Reciprocal(c,peer))
            throw Fail("Reviewed far endpoint is not exclusively bidirectional.");
    }
    private static bool SameProfile(Connector a,Connector b) =>
        a.Domain == Domain.DomainCableTrayConduit && a.Domain == b.Domain &&
        a.Shape == ConnectorProfileType.Rectangular && a.Shape == b.Shape &&
        Math.Abs(a.Width-b.Width) <= PortSeatTolerance && Math.Abs(a.Height-b.Height) <= PortSeatTolerance &&
        Math.Abs(a.CoordinateSystem.BasisY.Normalize().DotProduct(b.CoordinateSystem.BasisY.Normalize())) >= AxisTolerance;
    private static void Join(Connector a, Connector b)
    {
        if (a.IsConnected || b.IsConnected || !SameProfile(a,b) ||
            a.Origin.DistanceTo(b.Origin) > PortSeatTolerance ||
            a.CoordinateSystem.BasisZ.Normalize().DotProduct(b.CoordinateSystem.BasisZ.Normalize()) > -AxisTolerance)
            throw Fail("Native seats, direction, profile, or open status do not match.");
        a.ConnectTo(b);
        RequirePeer(a,b); RequirePeer(b,a);
    }
    internal static (ElementId NewStockId, Action Verify) Apply(
        Document doc, CableTray main, FamilyInstance tee, int retainPort, int movedPort,
        long retainedPeer, int retainedPeerPort, long movedPeer, int movedPeerPort,
        int teeRetainedPort, int teeMovedPort, double minStockMm = 150)
    {
        if(!doc.IsModifiable)throw Fail("Document is not modifiable in caller-owned transaction.");
        // Work with native IDs and stable UniqueIds, not CLR Document wrapper identity:
        // Element.Document and the transaction owner can wrap the same native project.
        if(doc.GetElement(main.Id) is not CableTray scopedMain||
           !string.Equals(scopedMain.UniqueId,main.UniqueId,StringComparison.Ordinal))
            throw Fail("The reviewed main is not owned by the caller document: "+main.Id.Value);
        if(doc.GetElement(tee.Id) is not FamilyInstance scopedTee||
           !string.Equals(scopedTee.UniqueId,tee.UniqueId,StringComparison.Ordinal))
            throw Fail("The reviewed tee is not owned by the caller document: "+tee.Id.Value);
        main=scopedMain;tee=scopedTee;
        if(main.Pinned)throw Fail("Reviewed tray main is pinned: "+main.Id.Value);
        if(main.GroupId!=ElementId.InvalidElementId)throw Fail("Reviewed tray main is grouped: "+main.GroupId.Value);
        if(main.Location is not LocationCurve { Curve:Line line })throw Fail("Reviewed tray main is not a native straight curve.");
        if(tee.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting)
            throw Fail("Placed tee category is not OST_CableTrayFitting.");
        var part=tee.Symbol.Family.get_Parameter(BuiltInParameter.FAMILY_CONTENT_PART_TYPE)?.AsInteger();
        if(part!=(int)PartType.Tee)throw Fail("Placed family PartType is not native Tee: "+part);
        if(Ends(tee).Length!=3)throw Fail("Placed tee does not expose exactly three native end ports.");
        if(retainPort==movedPort||teeRetainedPort==teeMovedPort||retainedPeer==movedPeer)
            throw Fail("Original retaining/moving ports and peers must be distinct.");
        if(!double.IsFinite(minStockMm)||minStockMm<150)throw Fail("Connected main requires at least 150 mm of remaining stock.");
        var mainId=main.Id;var teeId=tee.Id;var level=main.LevelId;var type=main.GetTypeId();
        var role=MepServiceIdentity.Role(main) ?? throw Fail("No classified service on reviewed main.");
        Element Read(long id)=>doc.GetElement(new ElementId(id)) ?? throw Fail("Reviewed owner no longer exists.");
        Connector Get(Far f)
        {
            var p=Port(Read(f.OwnerId),f.PortId);
            if(p.Origin.DistanceTo(f.Origin)>PositionTolerance) throw Fail("A far peer moved.");
            return p;
        }
        var keep=Port(main,retainPort);var move=Port(main,movedPort);
        var p0=Port(Read(retainedPeer),retainedPeerPort);var p1=Port(Read(movedPeer),movedPeerPort);
        if(new[]{p0,p1}.Any(p=>p.Owner.Id==mainId||p.Owner.Id==teeId||
           !string.Equals(MepServiceIdentity.Role(p.Owner),role,StringComparison.Ordinal)))
            throw Fail("Reviewed peers must belong to this tray service.");
        RequirePeer(keep,p0);RequirePeer(move,p1);RequirePeer(p0,keep);RequirePeer(p1,move);
        var a=keep.Origin;var b=move.Origin;var u=(b-a).Normalize();
        var f0=new Far(retainedPeer,retainedPeerPort,p0.Origin);
        var f1=new Far(movedPeer,movedPeerPort,p1.Origin);
        var t0=Port(tee,teeRetainedPort);var t1=Port(tee,teeMovedPort);
        var s0=t0.Origin;var s1=t1.Origin;
        var width=keep.Width;var height=keep.Height;
        double Station(XYZ x)=> (x-a).DotProduct(u);
        if(new[]{s0,s1}.Any(x=>(x-a-u*Station(x)).GetLength()>PositionTolerance) ||
           Station(s0)*FeetToMm<minStockMm || Station(s1)<=Station(s0) ||
           (a.DistanceTo(b)-Station(s1))*FeetToMm<minStockMm ||
           !SameProfile(keep,t0)||!SameProfile(move,t1)||!SameProfile(move,p1)||
           t0.IsConnected||t1.IsConnected||t0.CoordinateSystem.BasisZ.Normalize().DotProduct(u)>-AxisTolerance||
           t1.CoordinateSystem.BasisZ.Normalize().DotProduct(u)<AxisTolerance)
            throw Fail("Actual tee orientation and takeout do not fit the original stock.");
        var keepIsStart=line.GetEndPoint(0).DistanceTo(a)<=PositionTolerance;
        if(!keepIsStart&&line.GetEndPoint(1).DistanceTo(a)>PositionTolerance)throw Fail("Retained end does not identify native line orientation.");
        move.DisconnectFrom(p1);
        ((LocationCurve)main.Location).Curve=keepIsStart?Line.CreateBound(a,s0):Line.CreateBound(s0,a);
        doc.Regenerate();
        main=(CableTray)Read(mainId.Value);
        RequirePeer(At(main,a),Get(f0));RequirePeer(Get(f0),At(main,a));
        var stock=CableTray.Create(doc,type,s1,b,level);
        var stockId=stock.Id;
        foreach(var (parameter,value) in new[]{(BuiltInParameter.RBS_CABLETRAY_WIDTH_PARAM,width),(BuiltInParameter.RBS_CABLETRAY_HEIGHT_PARAM,height)})
        {
            var p=stock.get_Parameter(parameter);
            if(p==null||p.IsReadOnly||Math.Abs(p.AsDouble()-value)>PositionTolerance&&!p.Set(value))
                throw Fail("Could not set new stock to exact native dimensions.");
        }
        doc.Regenerate();
        Join(At(main,s0),Port(Read(teeId.Value),teeRetainedPort));
        Join(At(stock,s1),Port(Read(teeId.Value),teeMovedPort));
        Join(At(stock,b),Get(f1));
        void Verify()
        {
            var retained=Read(mainId.Value);var newStock=Read(stockId.Value);var placed=Read(teeId.Value);
            if(retained is not CableTray r||newStock is not CableTray n||r.GetTypeId()!=type||n.GetTypeId()!=type||
               r.LevelId!=level||n.LevelId!=level||MepServiceIdentity.Role(r)!=role||
               r.Location is not LocationCurve { Curve:Line }||n.Location is not LocationCurve { Curve:Line })
                throw Fail("Native type, service, level, or straightness changed.");
            foreach(var (x,y) in new[]{(At(retained,a),Get(f0)),(At(retained,s0),Port(placed,teeRetainedPort)),
                (At(newStock,s1),Port(placed,teeMovedPort)),(At(newStock,b),Get(f1))})
            {
                if(!SameProfile(x,y)||x.Origin.DistanceTo(y.Origin)>PortSeatTolerance)
                    throw Fail("Native connected seats changed profile or moved.");
                RequirePeer(x,y);RequirePeer(y,x);
            }
        }
        Verify();
        return (stockId,Verify);
    }
}
