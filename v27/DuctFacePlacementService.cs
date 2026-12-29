using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

internal static class DuctFacePlacementService
{
    private static double Mm(double n) => n / 304.8;
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    internal sealed record Seat(Reference Reference, string Stable, XYZ Point, XYZ Normal, XYZ Direction);

    internal static Seat Resolve(Document doc, Element? host, FamilySymbol? symbol, JsonElement op, XYZ target)
    {
        if (host is not Duct duct || symbol?.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased ||
            symbol.Category?.Id.Value != (long)BuiltInCategory.OST_DuctTerminal)
            throw Invalid("hostFace requires an existing native duct and a loaded work-plane-based duct terminal.");
        var ends = duct.ConnectorManager.Connectors.Cast<Connector>().Where(x => x.ConnectorType == ConnectorType.End).ToArray();
        if (ends.Length != 2 || ends.Any(x => x.Shape != ConnectorProfileType.Rectangular) ||
            duct.Location is not LocationCurve { Curve: Line { IsBound: true } axisLine })
            throw Invalid("hostFace requires a straight rectangular duct with two native rectangular end connectors.");
        var axis = axisLine.Direction.Normalize();
        // Signed sides are invariant to how the centerline was drawn.
        if (Math.Abs(axis.X) > 1e-8 ? axis.X < 0 : axis.Y < 0) axis = -axis;
        var up = XYZ.BasisZ - axis.Multiply(axis.Z);
        if (up.GetLength() < 1e-6) throw Invalid("A vertical duct has no unambiguous top/bottom/left/right frame.");
        up = up.Normalize();
        var left = up.CrossProduct(axis).Normalize();
        var normal = JsonDefaults.String(op, "hostFace") switch
        {
            "top" => up, "bottom" => -up, "left" => left, "right" => -left,
            _ => throw Invalid("hostFace must be bottom, top, left or right.")
        };
        var angle = (JsonDefaults.Double(op, "rotationDegrees") ?? 0) % 360 * Math.PI / 180;
        var across = normal.CrossProduct(axis).Normalize();
        var refDir = axis.Multiply(Math.Cos(angle)) + across.Multiply(Math.Sin(angle));
        var tolerance = JsonDefaults.Double(op, "hostToleranceMm") ?? 1;
        if (!double.IsFinite(tolerance) || tolerance <= 0 || tolerance > 50)
            throw Invalid("Duct hostToleranceMm must be greater than zero and no more than 50 mm.");

        using var options = new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine };
        var geometry = duct.get_Geometry(options);
        if (geometry is null) throw Invalid("Native duct face geometry is unavailable.");
        var seats = new Dictionary<string, Seat>(StringComparer.Ordinal);
        foreach (var solid in geometry.OfType<Solid>().Where(x => x.Volume > 0))
        foreach (var face in solid.Faces.OfType<PlanarFace>())
        {
            var reference = face.Reference;
            if (reference is null || reference.ElementId != duct.Id || face.FaceNormal.Normalize().DotProduct(normal) < 1 - 1e-8)
                continue;
            var distance = (target - face.Origin).DotProduct(normal);
            if (Math.Abs(distance) > Mm(tolerance)) continue;
            var point = target - normal.Multiply(distance);
            if (new[] { point, point + axis.Multiply(Mm(.1)), point - axis.Multiply(Mm(.1)),
                       point + across.Multiply(Mm(.1)), point - across.Multiply(Mm(.1)) }.Any(p => !Contains(face, p)))
                continue;
            var stable = reference.ConvertToStableRepresentation(doc);
            if (string.IsNullOrWhiteSpace(stable) || Reference.ParseFromStableRepresentation(doc, stable).ElementId != duct.Id)
                continue;
            seats.TryAdd(stable, new(reference, stable, point, normal, refDir));
        }
        if (seats.Count != 1)
            throw Invalid($"Duct hostFace must resolve to one bounded interior native planar face; found {seats.Count}.");
        return seats.Values.Single();
    }

    private static bool Contains(PlanarFace face, XYZ point)
    {
        var delta = point - face.Origin;
        return face.IsInside(new UV(delta.DotProduct(face.XVector), delta.DotProduct(face.YVector)));
    }

    internal static FamilyInstance Place(Document doc, Duct duct, FamilySymbol symbol, Seat seat)
    {
        var result = doc.Create.NewFamilyInstance(seat.Reference, seat.Point, seat.Direction, symbol)
            ?? throw Invalid("Native duct-face placement returned no family instance.");
        doc.Regenerate();
        Verify(doc, result, duct.Id, symbol.Id, seat);
        return result;
    }

    internal static void Verify(Document doc, FamilyInstance result, ElementId ductId, ElementId symbolId, Seat seat)
    {
        var native = result.GetTransform();
        if (result.Symbol.Id != symbolId || result.Host?.Id != ductId || result.HostFace is not Reference hostFace ||
            hostFace.ElementId != ductId || hostFace.ConvertToStableRepresentation(doc) != seat.Stable ||
            result.Location is not LocationPoint position || position.Point.DistanceTo(seat.Point) > Mm(.1) ||
            native.BasisZ.Normalize().DotProduct(seat.Normal) < 1 - 1e-8 ||
            native.BasisX.Normalize().DotProduct(seat.Direction) < 1 - 1e-8)
            throw Invalid("Native duct terminal did not preserve the exact stable host face, point, normal or in-plane direction; roll back.");
    }
}
