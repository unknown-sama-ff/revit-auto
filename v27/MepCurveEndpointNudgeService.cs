using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using System.Text.Json;
using static RevitAutoV27.MepCurveEndpointNudgeRules;

namespace RevitAutoV27;

internal sealed class MepCurveEndpointNudgeService
{
    private const double Mm = 304.8;
    private sealed record Binding(Input Request, string UniqueId, long TypeId, XYZ Before, XYZ Target, XYZ Far, XYZ FarPort, int FarId, int NearId, string[] Peers);
    private readonly List<Binding> completed = [];

    private static (MEPCurve Curve, LocationCurve Location, Line Axis) Resolve(Document doc, long id)
    {
        if (doc.GetElement(new ElementId(id)) is not MEPCurve c || c is not (Pipe or Duct or CableTray) ||
            c.Location is not LocationCurve l || l.Curve is not Line line || !line.IsBound)
            throw Invalid("Endpoint nudge requires a single unpinned, ungrouped straight native pipe, duct or cable tray.");
        CheckEditability(c.Pinned,c.GroupId != ElementId.InvalidElementId);
        return (c, l, line);
    }
    private static Connector[] Ports(MEPCurve c, Line line)
    {
        var ends = c.ConnectorManager.Connectors.Cast<Connector>().ToArray();
        // Reject takeoffs and extra connectors; changing the curve could drag another network.
        if (ends.Length != 2 || ends.Any(x => x.ConnectorType != ConnectorType.End)) throw Invalid("A two-end curve without intermediate takeoffs is required.");
        return Enumerable.Range(0, 2).Select(i =>
        {
            var hits = ends.Where(x => x.Origin.DistanceTo(line.GetEndPoint(i)) * Mm <= .01).ToArray();
            return hits.Length == 1 ? hits[0] : throw Invalid("Native endpoint connector is not unique or coincident.");
        }).ToArray();
    }
    private static string[] Peers(Connector port)
    {
        var peers = new HashSet<string>(StringComparer.Ordinal);
        foreach (Connector other in port.AllRefs)
        {
            if (other.ConnectorType == ConnectorType.Logical || other.Owner.Id == port.Owner.Id) continue;
            if (!port.IsConnectedTo(other) || !other.IsConnectedTo(port) ||
                !other.AllRefs.Cast<Connector>().Any(x => x.Owner.Id == port.Owner.Id && x.Id == port.Id))
                throw Invalid("Native connection is not reciprocal.");
            peers.Add($"{other.Owner.UniqueId}:{other.Id}");
        }
        if (port.IsConnected != (peers.Count != 0)) throw Invalid("Physical connector state conflicts with native references.");
        return peers.OrderBy(k => k, StringComparer.Ordinal).ToArray();
    }
    private static Binding Build(Document doc, JsonElement p)
    {
        var q = Parse(p);
        var (curve, _, line) = Resolve(doc, q.ElementId);
        var ports = Ports(curve, line);
        var n = ports[q.End]; var f = ports[1-q.End];
        if (Peers(n).Length != 0) throw Invalid("Requested endpoint must be open; connected endpoints cannot be nudged.");
        var start = line.GetEndPoint(q.End); var far = line.GetEndPoint(1-q.End);
        var v = new XYZ(q.Value.X / Mm, q.Value.Y / Mm, q.Value.Z / Mm);
        var target = q.IsOffset ? start + v : v;
        CheckDistance(q.IsOffset ? q.Value.Length : target.DistanceTo(start)*Mm, q.MaxMm);
        if (!XYZ.IsWithinLengthLimits(target) || target.DistanceTo(far) <= doc.Application.ShortCurveTolerance ||
            (target - far).DotProduct(start - far) <= 0) throw Invalid("The adjusted curve would collapse, reverse, or exceed native geometry limits.");
        return new(q,curve.UniqueId,curve.GetTypeId().Value,start,target,far,f.Origin,f.Id,n.Id,Peers(f));
    }
    internal static void Validate(Document doc, JsonElement p) => _ = Build(doc,p);
    internal OperationReceipt Apply(Document doc, JsonElement p)
    {
        var b = Build(doc,p); var q = b.Request;
        var (_, location, _) = Resolve(doc,q.ElementId);
        using var line = q.End == 0 ? Line.CreateBound(b.Target,b.Far) : Line.CreateBound(b.Far,b.Target);
        var stage="set_curve";
        try { location.Curve = line; stage="regenerate"; doc.Regenerate(); }
        catch (Autodesk.Revit.Exceptions.RegenerationFailedException ex) { throw Blocked(stage+": "+ex.Message); }
        catch (Autodesk.Revit.Exceptions.InvalidOperationException ex) { throw Blocked(stage+": "+ex.Message); }
        catch (Autodesk.Revit.Exceptions.ArgumentException ex) { throw Blocked(stage+": "+ex.Message); }
        catch (InvalidOperationException ex) { throw Blocked(stage+": "+ex.Message); }
        var evidence = VerifyOne(doc,b);
        completed.Add(b);
        return new OperationReceipt([], [q.ElementId]) { ResultingElementId = q.ElementId, Evidence = evidence };
    }
    internal object[] Verify(Document doc) => completed.Select(b => VerifyOne(doc,b)).ToArray();
    private static object VerifyOne(Document doc, Binding b)
    {
        var q = b.Request;
        var (curve, _, line) = Resolve(doc,q.ElementId);
        var ports = Ports(curve,line);
        var near = ports[q.End]; var far = ports[1-q.End];
        if (curve.UniqueId != b.UniqueId || curve.GetTypeId().Value != b.TypeId || near.Id != b.NearId || far.Id != b.FarId)
            throw Invalid("Curve identity, type or connector identity changed.");
        var targetErrorMm = Math.Max(line.GetEndPoint(q.End).DistanceTo(b.Target),near.Origin.DistanceTo(b.Target))*Mm;
        var farDriftMm = Math.Max(line.GetEndPoint(1-q.End).DistanceTo(b.Far),far.Origin.DistanceTo(b.FarPort))*Mm;
        string[] peers;
        try { peers = Peers(far); }
        catch (BridgeException ex) { throw Cause("far_connections_changed",ex.Message); }
        CheckReadback(targetErrorMm,farDriftMm,b.Peers,peers);
        static object Pt(XYZ v) => new { xMm = v.X*Mm, yMm = v.Y*Mm, zMm = v.Z*Mm };
        return new { elementId = q.ElementId, endpoint = q.End == 0 ? "start" : "end", before = Pt(b.Before), target = Pt(b.Target),
            measured = Pt(near.Origin), displacementMm = line.GetEndPoint(q.End).DistanceTo(b.Before)*Mm, targetErrorMm, farDriftMm,
            farPeerIdsBefore = b.Peers, farPeerIdsAfter = peers, farConnectionsPreserved = true };
    }
}