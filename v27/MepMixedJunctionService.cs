using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

// Caller owns the model plan transaction. A failed readback must escape and roll back the whole plan.
internal static class MepMixedJunctionService
{
    private static double Mm(double mm) => UnitUtils.ConvertToInternalUnits(mm, UnitTypeId.Millimeters);
    private static double Metric(double feet) => UnitUtils.ConvertFromInternalUnits(feet, UnitTypeId.Millimeters);
    private static BridgeException Invalid(string why) => new("invalid_mixed_junction", why);

    private sealed record PipeLeg(Pipe Pipe, XYZ Near, XYZ Far, double Diameter, int NearIndex, ElementId SystemType,
        (long OwnerId, int PortId)[] FarPeers);

    private sealed record DuctLeg(Duct Duct, XYZ Near, XYZ Far, double Width, double Height, int NearIndex, ElementId SystemType,
        (long OwnerId, int PortId)[] FarPeers);

    private static Connector[] Ends(Element owner, Domain domain) =>
        (owner switch
        {
            Pipe p => p.ConnectorManager,
            Duct d => d.ConnectorManager,
            FamilyInstance f => f.MEPModel?.ConnectorManager,
            _ => null
        })?.Connectors.Cast<Connector>().Where(c => c.ConnectorType == ConnectorType.End &&
            c.Domain == domain).ToArray() ?? [];

    private static Connector EndAt(Element owner, XYZ point, Domain domain)
    {
        var ports = Ends(owner, domain).Where(x => x.Origin.DistanceTo(point) <= Mm(0.1)).ToArray();
        return ports.Length == 1 ? ports[0] : throw Invalid("An endpoint is missing or ambiguous.");
    }

    private static (long OwnerId, int PortId)[] Peers(Connector port, Domain domain) =>
        port.AllRefs.Cast<Connector>()
            .Where(c => c.Owner.Id != port.Owner.Id && c.ConnectorType != ConnectorType.Logical &&
                c.Domain == domain && port.IsConnectedTo(c) && c.IsConnectedTo(port))
            .Select(c => (OwnerId: c.Owner.Id.Value, PortId: c.Id)).OrderBy(c => c.OwnerId).ThenBy(c => c.PortId).ToArray();

    private static bool PairPipe(Connector left, Connector right) =>
        left.Shape == ConnectorProfileType.Round && right.Shape == ConnectorProfileType.Round &&
        Math.Abs(left.Radius - right.Radius) * 2 <= Mm(0.01) &&
        left.Origin.DistanceTo(right.Origin) <= Mm(0.1) &&
        left.CoordinateSystem.BasisZ.DotProduct(right.CoordinateSystem.BasisZ) <= -0.9999 &&
        left.IsConnectedTo(right) && right.IsConnectedTo(left) &&
        Peers(left, Domain.DomainPiping).SequenceEqual(new[] { (right.Owner.Id.Value, right.Id) }) &&
        Peers(right, Domain.DomainPiping).SequenceEqual(new[] { (left.Owner.Id.Value, left.Id) });

    private static bool PairRectDuct(Connector left, Connector right) =>
        left.Shape == ConnectorProfileType.Rectangular && right.Shape == ConnectorProfileType.Rectangular &&
        Math.Abs(left.Width - right.Width) <= Mm(0.01) &&
        Math.Abs(left.Height - right.Height) <= Mm(0.01) &&
        left.Origin.DistanceTo(right.Origin) <= Mm(0.1) &&
        left.CoordinateSystem.BasisZ.DotProduct(right.CoordinateSystem.BasisZ) <= -0.9999 &&
        left.IsConnectedTo(right) && right.IsConnectedTo(left) &&
        Peers(left, Domain.DomainHvac).SequenceEqual(new[] { (right.Owner.Id.Value, right.Id) }) &&
        Peers(right, Domain.DomainHvac).SequenceEqual(new[] { (left.Owner.Id.Value, left.Id) });

    private static Connector ReadEdgePipe(Element first, Element second)
    {
        var ports = (from a in Ends(first, Domain.DomainPiping) from b in Ends(second, Domain.DomainPiping) where PairPipe(a, b) select a).ToArray();
        return ports.Length == 1 ? ports[0] : throw Invalid("A physical fitting edge failed exact reciprocal port readback.");
    }

    private static Connector ReadEdgeRectDuct(Element first, Element second)
    {
        var ports = (from a in Ends(first, Domain.DomainHvac) from b in Ends(second, Domain.DomainHvac) where PairRectDuct(a, b) select a).ToArray();
        return ports.Length == 1 ? ports[0] : throw Invalid("A rectangular duct fitting edge failed exact reciprocal port readback.");
    }

    private static (PipeLeg[] Legs, double Minimum, double Diameter) ReviewPipes(Document doc, IReadOnlyList<Connector> ports, double setbackMm)
    {
        var minimum = Math.Max(doc.Application.ShortCurveTolerance, Mm(2.54));

        var legs = ports.Select(p =>
        {
            if (p.Owner is not Pipe pipe || pipe.Pinned || p.IsConnected || p.ConnectorType != ConnectorType.End ||
                p.Shape != ConnectorProfileType.Round || pipe.Location is not LocationCurve location ||
                location.Curve is not Line line || !line.IsBound || pipe.ReferenceLevel is null)
                throw Invalid("Only unpinned straight native pipes with free, circular endpoint connectors are supported.");
            var n = p.Origin.DistanceTo(line.GetEndPoint(0)) <= Mm(0.1) ? 0 : 1;
            if (p.Origin.DistanceTo(line.GetEndPoint(n)) > Mm(0.1))
                throw Invalid("Selected port is not at the reviewed straight pipe endpoint.");
            var system = pipe.get_Parameter(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM)?.AsElementId();
            if (system is null || system.Value <= 0)
                throw Invalid("Each leg needs a resolved native piping system type.");
            return new PipeLeg(pipe, p.Origin, line.GetEndPoint(1 - n), p.Radius * 2, n, system,
                Peers(EndAt(pipe, line.GetEndPoint(1 - n), Domain.DomainPiping), Domain.DomainPiping));
        }).ToArray();
        var center = legs[0].Near;
        if (legs.Select(l => l.Pipe.Id.Value).Distinct().Count() != legs.Length ||
            legs.Any(l => l.Near.DistanceTo(center) > Mm(0.1) || l.SystemType != legs[0].SystemType ||
                l.Pipe.GetTypeId() != legs[0].Pipe.GetTypeId()))
            throw Invalid("Use distinct straight pipes of one type and system at a common junction point.");
        var diameter = legs.Max(l => l.Diameter);
        bool Reduced(PipeLeg l) => diameter - l.Diameter > Mm(0.01);
        if (!legs.Any(Reduced)) throw Invalid("The reducer option requires mixed diameters; use the standard fitting otherwise.");
        foreach (var (leg, index) in legs.Select((leg, i) => (leg, i)))
            if (Reduced(leg)) MepMixedJunctionRules.RequireSpace(index + 1, Metric(leg.Near.DistanceTo(leg.Far)), setbackMm, Metric(minimum));

        return (legs, minimum, diameter);
    }

    private static (DuctLeg[] Legs, double Minimum, double MaxWidth, double MaxHeight) ReviewRectDucts(Document doc, IReadOnlyList<Connector> ports, double setbackMm)
    {
        var minimum = Math.Max(doc.Application.ShortCurveTolerance, Mm(2.54));

        var legs = ports.Select(p =>
        {
            if (p.Owner is not Duct duct || duct.Pinned || p.IsConnected || p.ConnectorType != ConnectorType.End ||
                p.Domain != Domain.DomainHvac || p.Shape != ConnectorProfileType.Rectangular ||
                duct.Location is not LocationCurve location || location.Curve is not Line line || !line.IsBound || duct.ReferenceLevel is null)
                throw Invalid("Only unpinned straight native rectangular ducts with free endpoint connectors are supported.");
            var n = p.Origin.DistanceTo(line.GetEndPoint(0)) <= Mm(0.1) ? 0 : 1;
            if (p.Origin.DistanceTo(line.GetEndPoint(n)) > Mm(0.1))
                throw Invalid("Selected port is not at the reviewed straight duct endpoint.");
            var system = duct.get_Parameter(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM)?.AsElementId();
            if (system is null || system.Value <= 0)
                throw Invalid("Each leg needs a resolved native mechanical system type.");
            return new DuctLeg(duct, p.Origin, line.GetEndPoint(1 - n), p.Width, p.Height, n, system,
                Peers(EndAt(duct, line.GetEndPoint(1 - n), Domain.DomainHvac), Domain.DomainHvac));
        }).ToArray();
        var center = legs[0].Near;
        if (legs.Select(l => l.Duct.Id.Value).Distinct().Count() != legs.Length ||
            legs.Any(l => l.Near.DistanceTo(center) > Mm(0.1) || l.SystemType != legs[0].SystemType ||
                l.Duct.GetTypeId() != legs[0].Duct.GetTypeId()))
            throw Invalid("Use distinct straight rectangular ducts of one type and system at a common junction point.");
        var maxWidth = legs.Max(l => l.Width);
        var maxHeight = legs.Max(l => l.Height);
        bool Reduced(DuctLeg l) => MepMixedJunctionRules.IsRectangularDimensionReduced(Metric(maxWidth), Metric(maxHeight), Metric(l.Width), Metric(l.Height));
        if (!legs.Any(Reduced)) throw Invalid("The reducer option requires mixed rectangular dimensions; use the standard fitting otherwise.");
        foreach (var (leg, index) in legs.Select((leg, i) => (leg, i)))
            if (Reduced(leg)) MepMixedJunctionRules.RequireSpace(index + 1, Metric(leg.Near.DistanceTo(leg.Far)), setbackMm, Metric(minimum));

        return (legs, minimum, maxWidth, maxHeight);
    }

    internal static void ValidatePorts(Document doc, IReadOnlyList<Connector> ports, double setbackMm)
    {
        if (ports.Count == 0) throw Invalid("Mixed junction requires tee or cross ports.");
        if (ports.All(p => p.Owner is Pipe)) _ = ReviewPipes(doc, ports, setbackMm);
        else if (ports.All(p => p.Owner is Duct)) _ = ReviewRectDucts(doc, ports, setbackMm);
        else throw Invalid("Mixed junction requires all legs to be native straight pipes or all native straight rectangular ducts.");
    }

    internal static OperationReceipt Execute(Document doc, string kind, IReadOnlyList<Connector> ports, double setbackMm)
    {
        if (!doc.IsModifiable || kind is not ("tee" or "cross") || ports.Count != (kind == "tee" ? 3 : 4))
            throw Invalid("A mixed junction needs a modifiable plan transaction and exact ordered tee/cross input.");
        if (ports.All(p => p.Owner is Pipe)) return ExecutePipes(doc, kind, ports, setbackMm);
        if (ports.All(p => p.Owner is Duct)) return ExecuteRectDucts(doc, kind, ports, setbackMm);
        throw Invalid("Mixed junction requires all legs to be native straight pipes or all native straight rectangular ducts.");
    }

    private static OperationReceipt ExecutePipes(Document doc, string kind, IReadOnlyList<Connector> ports, double setbackMm)
    {
        var (legs, minimum, diameter) = ReviewPipes(doc, ports, setbackMm);
        var setback = Mm(setbackMm);
        bool Reduced(PipeLeg leg) => diameter - leg.Diameter > Mm(0.01);
        var stubs = new Dictionary<int, Pipe>();
        var reducers = new Dictionary<int, FamilyInstance>();
        var seats = new XYZ[legs.Length];
        for (var i = 0; i < legs.Length; i++)
        {
            var leg = legs[i];
            if (!Reduced(leg)) continue;
            var seat = leg.Near + (leg.Far - leg.Near).Normalize() * setback;
            seats[i] = seat;
            var location = (LocationCurve)leg.Pipe.Location!;
            location.Curve = leg.NearIndex == 0 ? Line.CreateBound(seat, leg.Far) : Line.CreateBound(leg.Far, seat);
            var level = leg.Pipe.ReferenceLevel ?? throw Invalid("The pipe level disappeared.");
            var stub = Pipe.Create(doc, leg.SystemType, leg.Pipe.GetTypeId(), level.Id, leg.Near, seat);
            if (stub.get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM)?.Set(diameter) != true)
                throw Invalid("Revit refused the equal-size junction stub diameter.");
            stubs.Add(i, stub);
        }
        doc.Regenerate();
        var junctionPorts = legs.Select((leg, i) => EndAt(stubs.TryGetValue(i, out var stub) ? stub : leg.Pipe, leg.Near, Domain.DomainPiping)).ToArray();
        var junction = (kind == "tee"
            ? doc.Create.NewTeeFitting(junctionPorts[0], junctionPorts[1], junctionPorts[2])
            : doc.Create.NewCrossFitting(junctionPorts[0], junctionPorts[1], junctionPorts[2], junctionPorts[3]))
            ?? throw Invalid("Revit did not create the equal-size junction.");
        doc.Regenerate();
        foreach (var (i, stub) in stubs)
        {
            ReadEdgePipe(stub, junction);
            var stubFree = EndAt(stub, seats[i], Domain.DomainPiping);
            if (stubFree.IsConnected || Ends(stub, Domain.DomainPiping).Max(x => x.Origin.DistanceTo(stubFree.Origin)) <= minimum)
                throw Invalid($"Leg {i + 1} has insufficient usable stub after the actual junction takeout.");
            var reducer = doc.Create.NewTransitionFitting(stubFree, EndAt(legs[i].Pipe, seats[i], Domain.DomainPiping))
                ?? throw Invalid($"Revit did not create the independent reducer for leg {i + 1}.");
            reducers.Add(i, reducer);
            doc.Regenerate();
        }
        static (ElementId Id, string UniqueId, ElementId TypeId) Bind(Element element)
            => (element.Id, element.UniqueId, element.GetTypeId());
        var junctionBinding = Bind(junction);
        var originalBindings = legs.Select(l => Bind(l.Pipe)).ToArray();
        var stubBindings = stubs.ToDictionary(x => x.Key, x => Bind(x.Value));
        var reducerBindings = reducers.ToDictionary(x => x.Key, x => Bind(x.Value));
        T Actual<T>((ElementId Id, string UniqueId, ElementId TypeId) binding) where T : Element
        {
            if (doc.GetElement(binding.Id) is not T actual || actual.UniqueId != binding.UniqueId ||
                actual.GetTypeId() != binding.TypeId)
                throw Invalid($"A reviewed mixed-junction element {binding.Id.Value} disappeared or changed identity/type.");
            return actual;
        }

        object Readback()
        {
            var actualJunction = Actual<FamilyInstance>(junctionBinding);
            if (Ends(actualJunction, Domain.DomainPiping).Length != legs.Length ||
                Ends(actualJunction, Domain.DomainPiping).Any(x => Math.Abs(x.Radius * 2 - diameter) > Mm(0.01)))
                throw Invalid("The native junction does not have the expected number of equal-diameter physical ports.");
            return legs.Select((leg, i) =>
            {
                var original = Actual<Pipe>(originalBindings[i]);
                var stub = stubBindings.TryGetValue(i, out var stubBinding) ? Actual<Pipe>(stubBinding) : null;
                var junctionSide = stub ?? original;
                var junctionPort = ReadEdgePipe(junctionSide, actualJunction);
                if (stub is not null)
                {
                    var reducer = Actual<FamilyInstance>(reducerBindings[i]);
                    if (Ends(reducer, Domain.DomainPiping).Length != 2) throw Invalid($"Leg {i + 1} reducer has unexpected physical ports.");
                    var stubReducerPort = ReadEdgePipe(stub, reducer);
                    var reducedPipePort = ReadEdgePipe(original, reducer);
                    var axis = (leg.Far - leg.Near).Normalize();
                    if ((stubReducerPort.Origin - junctionPort.Origin).DotProduct(axis) <= minimum ||
                        (stubReducerPort.Origin - leg.Near).CrossProduct(axis).GetLength() > Mm(0.1) ||
                        (reducedPipePort.Origin - leg.Near).CrossProduct(axis).GetLength() > Mm(0.1) ||
                        (leg.Far - reducedPipePort.Origin).DotProduct(axis) <= minimum)
                        throw Invalid($"Leg {i + 1} reducer left an undersized, reversed or off-axis equal-size straight segment.");
                }
                var far = EndAt(original, leg.Far, Domain.DomainPiping);
                if (!Peers(far, Domain.DomainPiping).SequenceEqual(leg.FarPeers) ||
                    Ends(original, Domain.DomainPiping).Any(p => Math.Abs(p.Radius * 2 - leg.Diameter) > Mm(0.01)))
                    throw Invalid($"Leg {i + 1} lost its original remote connection, endpoint or diameter.");
                return new
                {
                    leg = i + 1,
                    pipeId = original.Id.Value,
                    stubId = stub?.Id.Value,
                    reducerId = reducerBindings.TryGetValue(i, out var reducerResult) ? reducerResult.Id.Value : (long?)null,
                    diameterMm = Metric(leg.Diameter),
                    reciprocal = true
                };
            }).ToArray();
        }
        var evidence = Readback();
        return new([junction.Id.Value, .. stubs.Values.Select(x => x.Id.Value), .. reducers.Values.Select(x => x.Id.Value)],
            legs.Select(l => l.Pipe.Id.Value).ToList())
        {
            Evidence = new { junctionId = junction.Id.Value, domain = "DomainPiping", diameterMm = Metric(diameter), setbackMm, legs = evidence },
            VerifyBimReadback = () => { _ = Readback(); }
        };
    }

    private static OperationReceipt ExecuteRectDucts(Document doc, string kind, IReadOnlyList<Connector> ports, double setbackMm)
    {
        var (legs, minimum, maxWidth, maxHeight) = ReviewRectDucts(doc, ports, setbackMm);
        var setback = Mm(setbackMm);
        bool Reduced(DuctLeg leg) => MepMixedJunctionRules.IsRectangularDimensionReduced(Metric(maxWidth), Metric(maxHeight), Metric(leg.Width), Metric(leg.Height));
        var stubs = new Dictionary<int, Duct>();
        var reducers = new Dictionary<int, FamilyInstance>();
        var seats = new XYZ[legs.Length];
        for (var i = 0; i < legs.Length; i++)
        {
            var leg = legs[i];
            if (!Reduced(leg)) continue;
            var seat = leg.Near + (leg.Far - leg.Near).Normalize() * setback;
            seats[i] = seat;
            var location = (LocationCurve)leg.Duct.Location!;
            location.Curve = leg.NearIndex == 0 ? Line.CreateBound(seat, leg.Far) : Line.CreateBound(leg.Far, seat);
            var level = leg.Duct.ReferenceLevel ?? throw Invalid("The duct level disappeared.");
            var stub = Duct.Create(doc, leg.SystemType, leg.Duct.GetTypeId(), level.Id, leg.Near, seat);
            if (stub.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM)?.Set(maxWidth) != true ||
                stub.get_Parameter(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM)?.Set(maxHeight) != true)
                throw Invalid("Revit refused the equal-size rectangular duct stub dimensions.");
            stubs.Add(i, stub);
        }
        doc.Regenerate();
        var junctionPorts = legs.Select((leg, i) => EndAt(stubs.TryGetValue(i, out var stub) ? stub : leg.Duct, leg.Near, Domain.DomainHvac)).ToArray();
        var junction = (kind == "tee"
            ? doc.Create.NewTeeFitting(junctionPorts[0], junctionPorts[1], junctionPorts[2])
            : doc.Create.NewCrossFitting(junctionPorts[0], junctionPorts[1], junctionPorts[2], junctionPorts[3]))
            ?? throw Invalid("Revit did not create the equal-size rectangular duct junction.");
        doc.Regenerate();
        foreach (var (i, stub) in stubs)
        {
            ReadEdgeRectDuct(stub, junction);
            var stubFree = EndAt(stub, seats[i], Domain.DomainHvac);
            if (stubFree.IsConnected || Ends(stub, Domain.DomainHvac).Max(x => x.Origin.DistanceTo(stubFree.Origin)) <= minimum)
                throw Invalid($"Leg {i + 1} has insufficient usable duct stub after the actual junction takeout.");
            var reducer = doc.Create.NewTransitionFitting(stubFree, EndAt(legs[i].Duct, seats[i], Domain.DomainHvac))
                ?? throw Invalid($"Revit did not create the independent rectangular duct transition for leg {i + 1}.");
            reducers.Add(i, reducer);
            doc.Regenerate();
        }
        static (ElementId Id, string UniqueId, ElementId TypeId) Bind(Element element)
            => (element.Id, element.UniqueId, element.GetTypeId());
        var junctionBinding = Bind(junction);
        var originalBindings = legs.Select(l => Bind(l.Duct)).ToArray();
        var stubBindings = stubs.ToDictionary(x => x.Key, x => Bind(x.Value));
        var reducerBindings = reducers.ToDictionary(x => x.Key, x => Bind(x.Value));
        T Actual<T>((ElementId Id, string UniqueId, ElementId TypeId) binding) where T : Element
        {
            if (doc.GetElement(binding.Id) is not T actual || actual.UniqueId != binding.UniqueId ||
                actual.GetTypeId() != binding.TypeId)
                throw Invalid($"A reviewed mixed-junction duct element {binding.Id.Value} disappeared or changed identity/type.");
            return actual;
        }

        object Readback()
        {
            var actualJunction = Actual<FamilyInstance>(junctionBinding);
            var jEnds = Ends(actualJunction, Domain.DomainHvac);
            if (jEnds.Length != legs.Length || jEnds.Any(x =>
                x.Shape != ConnectorProfileType.Rectangular ||
                Math.Abs(x.Width - maxWidth) > Mm(0.01) ||
                Math.Abs(x.Height - maxHeight) > Mm(0.01)))
                throw Invalid("The native duct junction does not have the expected equal-size rectangular physical ports.");
            return legs.Select((leg, i) =>
            {
                var original = Actual<Duct>(originalBindings[i]);
                var stub = stubBindings.TryGetValue(i, out var stubBinding) ? Actual<Duct>(stubBinding) : null;
                var junctionSide = stub ?? original;
                var junctionPort = ReadEdgeRectDuct(junctionSide, actualJunction);
                if (stub is not null)
                {
                    var reducer = Actual<FamilyInstance>(reducerBindings[i]);
                    if (Ends(reducer, Domain.DomainHvac).Length != 2) throw Invalid($"Leg {i + 1} duct transition has unexpected physical ports.");
                    var stubReducerPort = ReadEdgeRectDuct(stub, reducer);
                    var reducedDuctPort = ReadEdgeRectDuct(original, reducer);
                    var axis = (leg.Far - leg.Near).Normalize();
                    if ((stubReducerPort.Origin - junctionPort.Origin).DotProduct(axis) <= minimum ||
                        (stubReducerPort.Origin - leg.Near).CrossProduct(axis).GetLength() > Mm(0.1) ||
                        (reducedDuctPort.Origin - leg.Near).CrossProduct(axis).GetLength() > Mm(0.1) ||
                        (leg.Far - reducedDuctPort.Origin).DotProduct(axis) <= minimum)
                        throw Invalid($"Leg {i + 1} duct transition left an undersized, reversed or off-axis straight segment.");
                }
                var far = EndAt(original, leg.Far, Domain.DomainHvac);
                if (!Peers(far, Domain.DomainHvac).SequenceEqual(leg.FarPeers) ||
                    Ends(original, Domain.DomainHvac).Any(p => Math.Abs(p.Width - leg.Width) > Mm(0.01) || Math.Abs(p.Height - leg.Height) > Mm(0.01)))
                    throw Invalid($"Leg {i + 1} lost its original remote connection, endpoint or rectangular dimensions.");
                return new
                {
                    leg = i + 1,
                    ductId = original.Id.Value,
                    stubId = stub?.Id.Value,
                    reducerId = reducerBindings.TryGetValue(i, out var reducerResult) ? reducerResult.Id.Value : (long?)null,
                    widthMm = Metric(leg.Width),
                    heightMm = Metric(leg.Height),
                    reciprocal = true
                };
            }).ToArray();
        }
        var evidence = Readback();
        return new([junction.Id.Value, .. stubs.Values.Select(x => x.Id.Value), .. reducers.Values.Select(x => x.Id.Value)],
            legs.Select(l => l.Duct.Id.Value).ToList())
        {
            Evidence = new { junctionId = junction.Id.Value, domain = "DomainHvac", widthMm = Metric(maxWidth), heightMm = Metric(maxHeight), setbackMm, legs = evidence },
            VerifyBimReadback = () => { _ = Readback(); }
        };
    }
}
