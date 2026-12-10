using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class CoordinationDevicePlacementService
{
    private const double Foot = 304.8;
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private sealed record Seat(Reference Reference, string LocalStable, XYZ Point, XYZ Direction, XYZ Normal);
    internal static void Validate(Document d, FamilySymbol symbol, JsonElement op, XYZ point)
        => _ = Resolve(d, symbol, op, point);

    private static Seat Resolve(Document d, FamilySymbol symbol, JsonElement op, XYZ point)
    {
        if (symbol.Family.FamilyPlacementType is not (FamilyPlacementType.OneLevelBased or FamilyPlacementType.WorkPlaneBased))
            throw Invalid("coordinationHost requires a one-level or work-plane based device family.");
        if (!op.TryGetProperty("coordinationHost", out var h) || h.ValueKind != JsonValueKind.Object ||
            !h.TryGetProperty("linkInstanceId", out var l) || !l.TryGetInt64(out var linkId) ||
            !h.TryGetProperty("linkedWallId", out var w) || !w.TryGetInt64(out var wallId) ||
            linkId <= 0 || wallId <= 0 || d.GetElement(new ElementId(linkId)) is not RevitLinkInstance link ||
            link.GetLinkDocument() is not Document ld || ld.GetElement(new ElementId(wallId)) is not Wall wall)
            throw Invalid("coordinationHost must identify a loaded link and its exact native wall.");
        var t = link.GetTotalTransform();
        var local = t.Inverse.OfPoint(point);
        var candidates = new Dictionary<string, Seat>(StringComparer.Ordinal);
        foreach (var side in new[] { ShellLayerType.Interior, ShellLayerType.Exterior })
        foreach (var r in HostObjectUtils.GetSideFaces(wall, side))
        {
            if (wall.GetGeometryObjectFromReference(r) is not PlanarFace f) continue;
            var n = t.OfVector(f.FaceNormal).Normalize();
            if (Math.Abs(n.Z) > 1e-6) continue;
            var hit = f.Project(local);
            if (hit is null || !f.IsInside(hit.UVPoint)) continue;
            var at = t.OfPoint(hit.XYZPoint);
            var delta = point - at;
            if (delta.GetLength() > 35.0 / Foot || delta.DotProduct(n) < -0.1 / Foot) continue;
            var linked = r.CreateLinkReference(link);
            var stable = linked.ConvertToStableRepresentation(d);
            var parsed = Reference.ParseFromStableRepresentation(d, stable);
            if (parsed.ElementId != link.Id || parsed.LinkedElementId != wall.Id) continue;
            var direction = XYZ.BasisZ.CrossProduct(n).Normalize();
            candidates.TryAdd(stable, new(linked, r.ConvertToStableRepresentation(ld), at, direction, n));
        }
        if (candidates.Count != 1) throw Invalid($"coordinationHost requires exactly one bounded vertical side face at the requested point; found {candidates.Count}.");
        return candidates.Values.Single();
    }

    internal static (FamilyInstance instance, Action verify) Place(Document d, FamilySymbol symbol, JsonElement op, XYZ point)
    {
        if (symbol.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased)
            throw Invalid("Linked face placement requires a work-plane based family.");
        var seat = Resolve(d, symbol, op, point);
        var fi = d.Create.NewFamilyInstance(seat.Reference, seat.Point, seat.Direction, symbol);
        d.Regenerate();
        var rear=RearFace(fi,seat);
        if(rear < -0.05 / Foot && fi.CanFlipWorkPlane)
        {
            fi.IsWorkPlaneFlipped = !fi.IsWorkPlaneFlipped;
            d.Regenerate();
            var flipped=RearFace(fi,seat);
            if(flipped<rear)
            {
                fi.IsWorkPlaneFlipped=!fi.IsWorkPlaneFlipped;
                d.Regenerate();
            }
            rear=RearFace(fi,seat);
        }
        if(rear < -0.05 / Foot)
        {
            var required=-rear+0.1/Foot;
            var axis=fi.GetTransform().BasisZ.Normalize().DotProduct(seat.Normal);
            var offset=fi.get_Parameter(BuiltInParameter.INSTANCE_FREE_HOST_OFFSET_PARAM);
            if(required*Foot>300 || Math.Abs(axis)<1-1e-6 || offset is null || offset.IsReadOnly || offset.StorageType!=StorageType.Double ||
               !offset.Set(offset.AsDouble()+Math.Sign(axis)*required))
                throw Invalid($"Family body penetrates its native wall by {-rear*Foot:G6} mm; no bounded outward host-offset is available.");
            d.Regenerate();
        }
        return (fi, () =>
        {
            var actual=fi.HostFace;
            var link=d.GetElement(seat.Reference.ElementId) as RevitLinkInstance;
            var ld=link?.GetLinkDocument();
            var sameHost=actual!=null&&actual.ElementId==seat.Reference.ElementId&&actual.LinkedElementId==seat.Reference.LinkedElementId;
            var local=sameHost&&ld!=null?actual!.CreateReferenceInLink():null;
            var sameFace=local!=null&&ld!=null&&local.ElementId==seat.Reference.LinkedElementId&&
                StringComparer.Ordinal.Equals(local.ConvertToStableRepresentation(ld),seat.LocalStable);
            var displacement=fi.Location is LocationPoint loc?loc.Point-seat.Point:null;
            var travel=displacement?.DotProduct(seat.Normal)??double.PositiveInfinity;
            var dist=displacement is null?double.PositiveInfinity:(displacement-travel*seat.Normal).GetLength()*Foot;
            var measuredRear=RearFace(fi,seat)*Foot;
            var align=Math.Abs(fi.GetTransform().BasisX.Normalize().DotProduct(seat.Direction));
            if(fi.Symbol.Id!=symbol.Id || !sameFace || dist>0.1 || Math.Abs(travel)*Foot>301 || measuredRear < -0.05 || measuredRear > 2 || align<1-1e-6)
                throw Invalid($"Linked device native readback: sameHost={sameHost}, sameFace={sameFace}, pointErrorMm={dist:G8}, axisAbsDot={align:G8}, rearMm={measuredRear:G8}, offsetMm={travel*Foot:G8}.");
        });
    }

    private static double RearFace(FamilyInstance device,Seat seat)
    {
        using var opts=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var geometry=device.get_Geometry(opts);
        IEnumerable<XYZ> Points(GeometryElement value) {
            foreach(var g in value)
            {
                if(g is Solid solid && solid.Volume>1e-10)
                    foreach(Edge e in solid.Edges)foreach(var v in e.Tessellate())yield return v;
                else if(g is GeometryInstance instance)
                    foreach(var v in Points(instance.GetInstanceGeometry()))yield return v;
            }
        }
        var projections=Points(geometry).Select(v=>(v-seat.Point).DotProduct(seat.Normal)).ToArray();
        if(projections.Length==0)throw Invalid("No solid body for wall-mounted device; symbolic bounding boxes are not sufficient.");
        return projections.Min();
    }

    internal static void VerifyProximity(Document d, FamilyInstance instance, FamilySymbol symbol, JsonElement op, XYZ point)
    {
        var seat = Resolve(d, symbol, op, point);
        if (instance.Symbol.Id != symbol.Id || instance.Location is not LocationPoint at ||
            at.Point.DistanceTo(point) > 0.1 / Foot || at.Point.DistanceTo(seat.Point) > 35.0 / Foot)
            throw Invalid("Device wall proximity readback failed; wall proximity is not native face hosting.");
    }
}
