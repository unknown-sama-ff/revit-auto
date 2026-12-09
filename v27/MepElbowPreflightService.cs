using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

// These read-only probes use native, already-placed elbows rather than nominal CLR or guessed radii.
internal static class MepElbowPreflightService
{
    internal sealed record EndReference(ElementId FittingId, int SegmentSideConnectorId, XYZ OutsideDirection);
    internal sealed record LengthResult(string Segment, double LengthMm, double StartTakeoutMm, double EndTakeoutMm,
        double MinimumMm, double RemainingMm, long StartSymbolId, long EndSymbolId);

    internal static LengthResult CheckPipe(Document doc, string segment, XYZ start, XYZ end, double diameterMm,
        EndReference startReference, EndReference endReference, PipeType pipeType)
    {
        var length = end.DistanceTo(start);
        if (!double.IsFinite(length) || length <= 0 || !double.IsFinite(diameterMm) || diameterMm <= 0)
            throw Unknown("Invalid straight segment or diameter.");
        var axis = (end - start).Normalize();
        var a = MeasurePipe(doc, startReference, axis, diameterMm);
        var b = MeasurePipe(doc, endReference, axis.Negate(), diameterMm);
        var conditions = new RoutingConditions(RoutingPreferenceErrorLevel.None);
        conditions.AppendCondition(new RoutingCondition(diameterMm / 304.8));
        var selected = pipeType.RoutingPreferenceManager.GetMEPPartId(RoutingPreferenceRuleGroupType.Elbows, conditions);
        if (selected == ElementId.InvalidElementId || selected.Value != a.symbolId || selected.Value != b.symbolId)
            throw Unknown("Both reference elbows must match the routing-rule-selected symbol for the pipe type and diameter.");
        var lengthMm = JsonDefaults.InternalToMm(length);
        // Pipe.Create requires at least one tenth of an inch even when the generic curve tolerance is smaller.
        var minimumMm = Math.Max(2.54, JsonDefaults.InternalToMm(doc.Application.ShortCurveTolerance));
        var remainingMm = MepElbowPreflightRules.RequireLength(segment, lengthMm, a.takeoutMm, b.takeoutMm, minimumMm);
        return new(segment, lengthMm, a.takeoutMm, b.takeoutMm, minimumMm, remainingMm, a.symbolId, b.symbolId);
    }

    internal static LengthResult CheckRectangularDuct(Document doc, string segment, XYZ start, XYZ end,
        double widthMm, double heightMm, EndReference startReference, EndReference endReference, DuctType ductType)
    {
        var length = end.DistanceTo(start);
        if (!double.IsFinite(length) || length <= 0 || !double.IsFinite(widthMm) || widthMm <= 0 || !double.IsFinite(heightMm) || heightMm <= 0)
            throw Unknown("Invalid straight rectangular duct segment or dimensions.");
        var axis = (end - start).Normalize();
        var a = MeasureRectDuct(doc, startReference, axis, widthMm, heightMm);
        var b = MeasureRectDuct(doc, endReference, axis.Negate(), widthMm, heightMm);
        var conditions = new RoutingConditions(RoutingPreferenceErrorLevel.None);
        conditions.AppendCondition(new RoutingCondition(Math.Max(widthMm, heightMm) / 304.8));
        var selected = ductType.RoutingPreferenceManager.GetMEPPartId(RoutingPreferenceRuleGroupType.Elbows, conditions);
        if (selected == ElementId.InvalidElementId || selected.Value != a.symbolId || selected.Value != b.symbolId)
            throw Unknown("Both reference duct elbows must match the routing-rule-selected symbol for the duct type and size.");
        var lengthMm = JsonDefaults.InternalToMm(length);
        var minimumMm = Math.Max(2.54, JsonDefaults.InternalToMm(doc.Application.ShortCurveTolerance));
        var remainingMm = MepElbowPreflightRules.RequireLength(segment, lengthMm, a.takeoutMm, b.takeoutMm, minimumMm);
        return new(segment, lengthMm, a.takeoutMm, b.takeoutMm, minimumMm, remainingMm, a.symbolId, b.symbolId);
    }

    internal static LengthResult? CheckPipeOperation(Document doc, JsonElement op, Line segment, PipeType pipeType)
    {
        if (!TryParseProof(op, out var startRef, out var endRef)) return null;
        return CheckPipe(doc, JsonDefaults.String(op, "id") ?? "create_pipe",
            segment.GetEndPoint(0), segment.GetEndPoint(1), PlanRules.Number(op, "diameterMm"),
            startRef, endRef, pipeType);
    }

    internal static LengthResult? CheckDuctOperation(Document doc, JsonElement op, Line segment, DuctType ductType)
    {
        if (!TryParseProof(op, out var startRef, out var endRef)) return null;
        if (JsonDefaults.Has(op, "diameterMm"))
            throw Unknown("Measured duct elbow preflight currently supports rectangular ducts with widthMm and heightMm.");
        return CheckRectangularDuct(doc, JsonDefaults.String(op, "id") ?? "create_duct",
            segment.GetEndPoint(0), segment.GetEndPoint(1),
            PlanRules.Number(op, "widthMm"), PlanRules.Number(op, "heightMm"),
            startRef, endRef, ductType);
    }

    private static bool TryParseProof(JsonElement op, out EndReference startRef, out EndReference endRef)
    {
        startRef = null!;
        endRef = null!;
        if (!op.TryGetProperty("elbowTakeoutPreflight", out var proof)) return false;
        if (proof.ValueKind != JsonValueKind.Object || proof.EnumerateObject().Count() != 2)
            throw Unknown("Provide exactly start and end elbow witnesses.");
        EndReference GetEnd(string side)
        {
            var end = JsonDefaults.Get(proof, side);
            var id = JsonDefaults.Int64(end, "fittingId");
            var port = JsonDefaults.Int64(end, "segmentSideConnectorId");
            var d = JsonDefaults.Get(end, "outsideDirection");
            if (end.ValueKind != JsonValueKind.Object || end.EnumerateObject().Count() != 3 ||
                d.ValueKind != JsonValueKind.Object || d.EnumerateObject().Count() != 3 ||
                id is null or <= 0 or > 9007199254740991L || port is null or < 0 or > int.MaxValue ||
                JsonDefaults.Double(d, "x") is not double x || JsonDefaults.Double(d, "y") is not double y ||
                JsonDefaults.Double(d, "z") is not double z)
                throw Unknown($"Provide a native fittingId, segmentSideConnectorId and finite outsideDirection for the {side} elbow.");
            return new(new ElementId(id.Value), (int)port.Value, new XYZ(x, y, z));
        }
        startRef = GetEnd("start");
        endRef = GetEnd("end");
        return true;
    }

    private static (double takeoutMm, long symbolId) MeasurePipe(Document doc, EndReference reference,
        XYZ runDirection, double diameterMm)
    {
        if (doc.GetElement(reference.FittingId) is not FamilyInstance fitting ||
            fitting.MEPModel is not MechanicalFitting model || model.PartType != PartType.Elbow)
            throw Unknown("The reference is not a native pipe elbow.");
        var ports = model.ConnectorManager?.Connectors.Cast<Connector>()
            .Where(c => c.ConnectorType == ConnectorType.End && c.Domain == Domain.DomainPiping &&
                c.Shape == ConnectorProfileType.Round).ToArray();
        if (ports is null || ports.Length != 2 ||
            ports.Any(p => Math.Abs(JsonDefaults.InternalToMm(2 * p.Radius) - diameterMm) > 0.1))
            throw Unknown("The reference needs two native round pipe ports at the planned diameter.");
        return MeasureElbowPorts(fitting, ports, reference, runDirection);
    }

    private static (double takeoutMm, long symbolId) MeasureRectDuct(Document doc, EndReference reference,
        XYZ runDirection, double widthMm, double heightMm)
    {
        if (doc.GetElement(reference.FittingId) is not FamilyInstance fitting ||
            fitting.MEPModel is not MechanicalFitting model || model.PartType != PartType.Elbow)
            throw Unknown("The reference is not a native duct elbow.");
        var ports = model.ConnectorManager?.Connectors.Cast<Connector>()
            .Where(c => c.ConnectorType == ConnectorType.End && c.Domain == Domain.DomainHvac &&
                c.Shape == ConnectorProfileType.Rectangular).ToArray();
        if (ports is null || ports.Length != 2 ||
            ports.Any(p => Math.Abs(JsonDefaults.InternalToMm(p.Width) - widthMm) > 0.1 ||
                           Math.Abs(JsonDefaults.InternalToMm(p.Height) - heightMm) > 0.1))
            throw Unknown("The reference needs two native rectangular duct ports at the planned width and height.");
        return MeasureElbowPorts(fitting, ports, reference, runDirection);
    }

    private static (double takeoutMm, long symbolId) MeasureElbowPorts(FamilyInstance fitting, Connector[] ports,
        EndReference reference, XYZ runDirection)
    {
        var a = ports.SingleOrDefault(p => p.Id == reference.SegmentSideConnectorId)
            ?? throw Unknown("The reference segment-side connector was not found.");
        var b = ports.Single(p => p.Id != a.Id);
        var u = a.CoordinateSystem.BasisZ.Normalize();
        var v = b.CoordinateSystem.BasisZ.Normalize();
        var cos = u.DotProduct(v);
        if (reference.OutsideDirection.GetLength() <= 1e-9 ||
            Math.Abs(cos - runDirection.DotProduct(reference.OutsideDirection.Normalize())) > 1e-6)
            throw Unknown("The reference fitting angle does not match the proposed route.");
        var denominator = 1 - cos * cos;
        if (denominator <= 1e-9)
            throw Unknown("The reference connector axes are parallel.");
        var d = b.Origin - a.Origin;
        var t = (d.DotProduct(u) - cos * d.DotProduct(v)) / denominator;
        var s = cos * t - d.DotProduct(v);
        if (t > 0 || s > 0 ||
            JsonDefaults.InternalToMm((a.Origin + u * t).DistanceTo(b.Origin + v * s)) > 0.1)
            throw Unknown("Reference connector axes do not meet behind both ports within 0.1 mm.");
        return (JsonDefaults.InternalToMm(-t), fitting.Symbol.Id.Value);
    }

    internal static void VerifyInstalledElbow(FamilyInstance fitting, Connector segmentPort, XYZ knee,
        XYZ inwardAxis, double expectedTakeoutMm, long expectedSymbolId)
    {
        if (fitting.Symbol.Id.Value != expectedSymbolId ||
            fitting.MEPModel is not MechanicalFitting model || model.PartType != PartType.Elbow ||
            !double.IsFinite(expectedTakeoutMm) || expectedTakeoutMm < 0 || inwardAxis.GetLength() <= 1e-9)
            throw new BridgeException("elbow_takeout_readback_mismatch", "Installed elbow does not match the confirmed preflight reference.");
        var axis = inwardAxis.Normalize();
        var expectedPort = knee + axis * (expectedTakeoutMm / 304.8);
        var errorMm = JsonDefaults.InternalToMm(segmentPort.Origin.DistanceTo(expectedPort));
        var domain = segmentPort.Domain;
        var matches = model.ConnectorManager.Connectors.Cast<Connector>().Count(p =>
            p.ConnectorType == ConnectorType.End && p.Domain == domain &&
            p.CoordinateSystem.BasisZ.Normalize().DotProduct(axis) >= 0.999999 &&
            p.IsConnectedTo(segmentPort) && segmentPort.IsConnectedTo(p) &&
            JsonDefaults.InternalToMm(p.Origin.DistanceTo(expectedPort)) <= 0.1);
        if (errorMm > 0.1 || matches != 1)
            throw new BridgeException("elbow_takeout_readback_mismatch",
                "Installed elbow does not have a unique reciprocal connection at the confirmed segment port.",
                new { fittingId = fitting.Id.Value, segmentId = segmentPort.Owner.Id.Value, expectedTakeoutMm, errorMm });
    }

    private static BridgeException Unknown(string message) => new("elbow_takeout_unknown", message);
}
