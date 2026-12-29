using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

// Controlled execution service for Slice #36:
// break_mep_curve, insert_inline_accessory, add_mep_insulation, create_flex_mep.
internal static class MepAdvancedRoutingService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        MepAdvancedRoutingRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "place_duct_end_cap":
            {
                var host = checkElement(JsonDefaults.Get(op, "elementId"));
                var symbol = checkElement(JsonDefaults.Get(op, "symbolId"));
                if (symbol is not null && (symbol is not FamilySymbol f || f.Category?.BuiltInCategory != BuiltInCategory.OST_DuctFitting ||
                    f.Family.FamilyPlacementType != FamilyPlacementType.OneLevelBased))
                    throw Invalid("End cap requires a standalone native duct fitting symbol.");
                if (host is not null) _ = DuctCapEnd(host, op);
                break;
            }
            case "break_mep_curve":
            {
                var el = checkElement(JsonDefaults.Get(op, "elementId"));
                if (el is not null && el is not Pipe && el is not Duct)
                    throw Invalid("break_mep_curve elementId must refer to a Pipe or Duct.");
                break;
            }
            case "insert_inline_accessory":
            {
                var el = checkElement(JsonDefaults.Get(op, "mepCurveId"));
                if (el is not null && el is not Pipe && el is not Duct)
                    throw Invalid("insert_inline_accessory mepCurveId must refer to a Pipe or Duct.");
                if (op.TryGetProperty("symbolId", out var symEl))
                {
                    var sym = checkElement(symEl);
                    if (sym is not null && sym is not FamilySymbol)
                        throw Invalid("insert_inline_accessory symbolId must refer to a FamilySymbol.");
                }
                else
                {
                    var fam = JsonDefaults.String(op, "family")!;
                    var typ = JsonDefaults.String(op, "type")!;
                    if (FindSymbol(doc, fam, typ) is null)
                        throw Invalid($"Inline accessory symbol '{fam}:{typ}' was not found.");
                }
                break;
            }
            case "duplicate_mep_insulation_type":
            {
                var source = checkElement(JsonDefaults.Get(op, "sourceTypeId"));
                if (source is not PipeInsulationType and not DuctInsulationType)
                    throw Invalid("Source must be a native pipe or duct insulation type.");
                _ = InsulationMaterialParameter((ElementType)source);
                var material = checkElement(JsonDefaults.Get(op, "materialId"));
                if (material is not null and not Material)
                    throw Invalid("materialId must resolve to a native material.");
                break;
            }
            case "add_mep_insulation":
            {
                var el = checkElement(JsonDefaults.Get(op, "elementId"));
                if (el is not null && el is not Pipe and not Duct)
                    throw Invalid("add_mep_insulation elementId must refer to a Pipe or Duct MEPCurve.");
                var insType = checkElement(JsonDefaults.Get(op, "insulationTypeId"));
                if (el is MEPCurve host && insType is ElementType layerType)
                    RequireInsulationType(host, layerType, JsonDefaults.String(op, "mode") ?? "insulation");
                if (el is MEPCurve existingHost)
                    RequireNoInsulation(doc, existingHost, JsonDefaults.String(op, "mode") ?? "insulation");
                break;
            }
            case "create_flex_mep":
            {
                var lvl = checkElement(JsonDefaults.Get(op, "levelId"));
                if (lvl is not null && lvl is not Level)
                    throw Invalid("create_flex_mep levelId must refer to a Level.");
                break;
            }
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        MepAdvancedRoutingRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "place_duct_end_cap" => ExecuteDuctEndCap(doc, op, resolveId),
            "break_mep_curve" => ExecuteBreakCurve(doc, op, resolveId),
            "insert_inline_accessory" => ExecuteInsertInlineAccessory(doc, op, resolveId),
            "duplicate_mep_insulation_type" => ExecuteDuplicateInsulationType(doc, op, resolveId),
            "add_mep_insulation" => ExecuteAddInsulation(doc, op, resolveId),
            "create_flex_mep" => ExecuteCreateFlexMep(doc, op, resolveId),
            _ => throw Invalid($"Unsupported MEP advanced routing operation '{kind}'.")
        };
    }

    private static Connector DuctCapEnd(Element host, JsonElement op)
    {
        if(host is not Duct duct || duct.Location is not LocationCurve {Curve:Line} ||
           duct.ConnectorManager.Lookup((int)JsonDefaults.Int64(op,"portIndex")!.Value) is not Connector port ||
           port.Domain!=Domain.DomainHvac || port.ConnectorType!=ConnectorType.End || port.IsConnected ||
           port.Shape is not (ConnectorProfileType.Round or ConnectorProfileType.Rectangular) ||
           duct.Pinned || duct.GroupId!=ElementId.InvalidElementId)
            throw Invalid("Reviewed cap location must be the selected open physical end of an editable straight duct.");
        return port;
    }
    private static OperationReceipt ExecuteDuctEndCap(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var duct=doc.GetElement(resolveId(op.GetProperty("elementId"))) as Duct ?? throw Invalid("Duct not found.");
        var port=DuctCapEnd(duct,op);
        var symbol=doc.GetElement(resolveId(op.GetProperty("symbolId"))) as FamilySymbol ?? throw Invalid("Cap symbol not found.");
        if (symbol.Category?.BuiltInCategory!=BuiltInCategory.OST_DuctFitting ||
            symbol.Family.FamilyPlacementType!=FamilyPlacementType.OneLevelBased ||
            duct.ReferenceLevel is not Level level)
            throw Invalid("Expected an unhosted native duct fitting and the duct's actual reference level.");
        var origin=port.Origin; var axis=port.CoordinateSystem.BasisZ; var widthAxis=port.CoordinateSystem.BasisX;
        var original=SplitEndPorts(duct,Domain.DomainHvac).ToDictionary(c=>c.Id,c=>(Origin:c.Origin,Peers:PhysicalPeerOwners(c)));
        var shape=port.Shape;
        var w=shape==ConnectorProfileType.Round?port.Radius:port.Width;
        var h=shape==ConnectorProfileType.Round?0:port.Height;
        var role=MepServiceIdentity.Role(duct);
        if(JsonDefaults.String(op,"reviewedService") is string reviewed){
            var typeId=resolveId(op.GetProperty("expectedSystemTypeId"));
            if(MepServiceIdentity.TypeId(duct)!=typeId || doc.GetElement(typeId) is not MechanicalSystemType ||
                doc.GetElement(resolveId(op.GetProperty("sourceTerminalId"))) is not FamilyInstance terminal ||
                terminal.Category?.BuiltInCategory!=BuiltInCategory.OST_DuctTerminal ||
                terminal.MEPModel?.ConnectorManager is not ConnectorManager manager ||
                !manager.Connectors.Cast<Connector>().Any(t=>t.Domain==Domain.DomainHvac && t.IsConnected &&
                    t.AllRefs.Cast<Connector>().Any(q=>q.Owner.Id==duct.Id && q.ConnectorType!=ConnectorType.Logical &&
                        t.IsConnectedTo(q) && q.IsConnectedTo(t))) ||
                (role is not null && role!=reviewed))
                throw Invalid("Reviewed air service requires the exact duct type, a reciprocal existing side terminal, and no conflicting native role.");
            role=reviewed;
        }
        if(role is null)throw Invalid("End cap requires a verified source service.");
        if(!symbol.IsActive){symbol.Activate();doc.Regenerate();}
        var fitting=doc.Create.NewFamilyInstance(new XYZ(origin.X,origin.Y,origin.Z-level.ProjectElevation),symbol,level,StructuralType.NonStructural);
        doc.Regenerate();
        Connector Seat(){
            if(fitting.MEPModel is not MechanicalFitting model || model.PartType!=PartType.Cap ||
               model.ConnectorManager.Connectors.Cast<Connector>().Where(c=>c.Domain==Domain.DomainHvac && c.ConnectorType==ConnectorType.End).ToArray()
                   is not [var candidate] || candidate.Shape!=shape)
                throw Invalid("Expected a true native cap with exactly one matching physical HVAC connector.");
            return candidate;
        }
        var cap=Seat();
        if(shape==ConnectorProfileType.Round){if(Math.Abs(cap.Radius-w)>Mm(.1))cap.Radius=w;}
        else {if(Math.Abs(cap.Width-w)>Mm(.1))cap.Width=w;if(Math.Abs(cap.Height-h)>Mm(.1))cap.Height=h;}
        doc.Regenerate();cap=Seat();
        var facing=cap.CoordinateSystem.BasisZ;
        var goal=axis.Negate();
        if(facing.DotProduct(goal)<.9999999){
            var turn=facing.CrossProduct(goal);
            if(turn.GetLength()<1e-7)turn=cap.CoordinateSystem.BasisX;
            using var line=Line.CreateUnbound(cap.Origin,turn.Normalize());
            ElementTransformUtils.RotateElement(doc,fitting.Id,line,facing.AngleTo(goal));
            doc.Regenerate();cap=Seat();
        }
        if(shape==ConnectorProfileType.Rectangular){
            var actual=cap.CoordinateSystem.BasisX;
            var angle=Math.Atan2(goal.DotProduct(actual.CrossProduct(widthAxis)),actual.DotProduct(widthAxis));
            if(Math.Abs(angle)>1e-7){
                using var spin=Line.CreateUnbound(cap.Origin,goal);
                ElementTransformUtils.RotateElement(doc,fitting.Id,spin,angle);
                doc.Regenerate();cap=Seat();
            }
        }
        var shift=origin-cap.Origin;
        if(shift.GetLength()>Mm(.001)){ElementTransformUtils.MoveElement(doc,fitting.Id,shift);doc.Regenerate();}
        cap=Seat();port=DuctCapEnd(duct,op);
        RequireInlinePair(port,cap);
        if(shape==ConnectorProfileType.Rectangular && Math.Abs(cap.CoordinateSystem.BasisX.DotProduct(widthAxis))<.999999)
            throw Invalid("Cap width axis does not follow the source duct.");
        port.ConnectTo(cap);doc.Regenerate();
        port=duct.ConnectorManager.Lookup((int)JsonDefaults.Int64(op,"portIndex")!.Value);
        cap=Seat();
        if(!port.IsConnectedTo(cap)||!cap.IsConnectedTo(port)||cap.Origin.DistanceTo(origin)>Mm(.1)||
            SplitEndPorts(duct,Domain.DomainHvac).Any(p=>!original.TryGetValue(p.Id,out var prior) || p.Origin.DistanceTo(prior.Origin)>Mm(.01) ||
               (p.Id!=port.Id&&!PhysicalPeerOwners(p).SequenceEqual(prior.Peers))))
            throw Invalid("End cap failed reciprocal or unchanged-source readback.");
        MepServiceIdentity.WriteString(fitting,BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS,
            MepServiceIdentityRules.Append(MepServiceIdentity.Comments(fitting),role));
        var geometry=MepCoordinationExecutionGuard.Verify(doc,[fitting.Id],2200);
        return new([fitting.Id.Value],[duct.Id.Value]){ Evidence=new {ductId=duct.Id.Value,portIndex=port.Id,
            capElementId=fitting.Id.Value,cadTerminalRef=JsonDefaults.String(op,"cadTerminalRef"),reciprocal=true,sourceUnchanged=true,geometry}};
    }

    private static OperationReceipt ExecuteBreakCurve(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var elId = resolveId(JsonDefaults.Get(op, "elementId"));
        var curveEl = doc.GetElement(elId) as MEPCurve
            ?? throw Invalid($"elementId {elId.Value} is not a Pipe or Duct.");
        var pt = ResolvePointOnCurve(curveEl, op, "breakPoint", "fraction");

        var split = BreakAndVerify(doc, curveEl, pt);
        return new([split.Second.Id.Value], [split.First.Id.Value])
        {
            Evidence = new
            {
                originalId = split.First.Id.Value,
                newSegmentId = split.Second.Id.Value,
                cutPortIds = new[] { split.FirstPortId, split.SecondPortId },
                verifiedOpenEnds = 2
            }
        };
    }

    private static (MEPCurve First, MEPCurve Second, int FirstPortId, int SecondPortId) BreakAndVerify(
        Document doc, MEPCurve curve, XYZ point)
    {
        var originalId = curve.Id;
        var domain = curve is Pipe ? Domain.DomainPiping : Domain.DomainHvac;
        if (curve is not (Pipe or Duct))
            throw Invalid("Only a Pipe or Duct can be split.");
        var ports = SplitEndPorts(curve, domain);
        if (ports.Length != 2)
            throw new BridgeException("mep_break_unverified", "The original curve does not have exactly two physical end ports.");
        var outer = ports.Select(c => (c.Origin, Peers: PhysicalPeerOwners(c))).ToArray();
        var newId = curve is Pipe
            ? PlumbingUtils.BreakCurve(doc, originalId, point)
            : MechanicalUtils.BreakCurve(doc, originalId, point);
        MepAdvancedRoutingRules.RequireSplitIds(originalId.Value, newId.Value);
        doc.Regenerate();
        if (doc.GetElement(originalId) is not MEPCurve first ||
            doc.GetElement(newId) is not MEPCurve second ||
            first.GetType() != curve.GetType() || second.GetType() != curve.GetType())
            throw new BridgeException("mep_break_unverified", "The native split did not produce two live curves of the original kind.");

        var firstEnds = SplitEndPorts(first, domain);
        var secondEnds = SplitEndPorts(second, domain);
        var tolerance = Mm(0.1);
        var firstCut = firstEnds.Where(c => c.Origin.DistanceTo(point) <= tolerance).ToArray();
        var secondCut = secondEnds.Where(c => c.Origin.DistanceTo(point) <= tolerance).ToArray();
        if (firstEnds.Length != 2 || secondEnds.Length != 2 ||
            firstCut.Length != 1 || secondCut.Length != 1 ||
            firstCut[0].IsConnected || secondCut[0].IsConnected ||
            firstCut[0].Origin.DistanceTo(secondCut[0].Origin) > tolerance ||
            firstCut[0].CoordinateSystem.BasisZ.DotProduct(secondCut[0].CoordinateSystem.BasisZ) > -0.999999)
            throw new BridgeException("mep_break_unverified", "The split did not yield two opposed, open physical end ports at the requested point.");

        var firstOuter = firstEnds.Single(c => c.Id != firstCut[0].Id);
        var secondOuter = secondEnds.Single(c => c.Id != secondCut[0].Id);
        bool SameOuter(Connector c, int i) => c.Origin.DistanceTo(outer[i].Origin) <= tolerance &&
            PhysicalPeerOwners(c).SequenceEqual(outer[i].Peers);
        if (!(SameOuter(firstOuter, 0) && SameOuter(secondOuter, 1)) &&
            !(SameOuter(firstOuter, 1) && SameOuter(secondOuter, 0)))
            throw new BridgeException("mep_break_unverified", "The split changed an original endpoint or its physical connections.");

        return (first, second, firstCut[0].Id, secondCut[0].Id);
    }

    private static Connector[] SplitEndPorts(MEPCurve curve, Domain domain) =>
        curve.ConnectorManager.Connectors.Cast<Connector>()
            .Where(c => c.ConnectorType == ConnectorType.End && c.Domain == domain).ToArray();

    private static long[] PhysicalPeerOwners(Connector port) => port.AllRefs.Cast<Connector>()
        .Where(peer => peer.Owner.Id != port.Owner.Id && peer.Domain == port.Domain &&
            (peer.ConnectorType is ConnectorType.End or ConnectorType.Curve or ConnectorType.Physical))
        .Select(peer => peer.Owner.Id.Value).OrderBy(value => value).ToArray();

    private static OperationReceipt ExecuteInsertInlineAccessory(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var curveId = resolveId(JsonDefaults.Get(op, "mepCurveId"));
        var curveEl = doc.GetElement(curveId) as MEPCurve
            ?? throw Invalid($"mepCurveId {curveId.Value} is not a Pipe or Duct.");
        var pt = ResolvePointOnCurve(curveEl, op, "position", "fraction");
        var level = doc.GetElement(curveEl.ReferenceLevel?.Id ?? ElementId.InvalidElementId) as Level
            ?? NativeCollector.Run(doc,_c => _c.OfClass(typeof(Level)).Cast<Level>().FirstOrDefault()
)
            ?? throw Invalid("No Level found for inline accessory placement.");

        FamilySymbol symbol = op.TryGetProperty("symbolId", out var symEl)
            ? doc.GetElement(resolveId(symEl)) as FamilySymbol ?? throw Invalid("symbolId did not resolve to a FamilySymbol.")
            : FindSymbol(doc, JsonDefaults.String(op, "family")!, JsonDefaults.String(op, "type")!)
              ?? throw Invalid("Inline accessory symbol was not found.");

        if (!symbol.IsActive)
        {
            symbol.Activate();
            doc.Regenerate();
        }

        var split = BreakAndVerify(doc, curveEl, pt);
        var secondCurveId = split.Second.Id;

        var instance = doc.Create.NewFamilyInstance(
            new XYZ(pt.X, pt.Y, pt.Z - level.ProjectElevation), symbol, level, StructuralType.NonStructural);
        var connectEnds = !op.TryGetProperty("connectEnds", out var ce) || ce.GetBoolean();
        var connectedCount = 0;
        if (connectEnds)
        {
            var first = (MEPCurve)doc.GetElement(curveId);
            var second = (MEPCurve)doc.GetElement(secondCurveId);
            doc.Regenerate();
            var domain = first is Pipe ? Domain.DomainPiping : Domain.DomainHvac;
            var ports = AccessoryPorts(instance, domain);
            var firstOuter = OuterEnd(first, pt);
            var secondOuter = OuterEnd(second, pt);
            var axis = (secondOuter.Origin - firstOuter.Origin).Normalize();
            var from = (ports[1].Origin - ports[0].Origin).Normalize();
            // Port pairs are unordered. Align the physical centerline with the least rotation.
            if (from.DotProduct(axis) < 0) from = from.Negate();
            var normal = from.CrossProduct(axis);
            if (normal.GetLength() > 1e-9)
            {
                ElementTransformUtils.RotateElement(doc, instance.Id,
                    Line.CreateUnbound(ports[0].Origin, normal.Normalize()), from.AngleTo(axis));
                doc.Regenerate();
            }
            ports = AccessoryPorts(instance, domain);
            var center = (ports[0].Origin + ports[1].Origin) * 0.5;
            ElementTransformUtils.MoveElement(doc, instance.Id, pt - center);
            doc.Regenerate();
            ports = AccessoryPorts(instance, domain).OrderBy(c => (c.Origin - pt).DotProduct(axis)).ToArray();
            var firstPort = ports[0].Origin;
            var secondPort = ports[1].Origin;
            var left = firstOuter.Origin;
            var right = secondOuter.Origin;
            MepAdvancedRoutingRules.RequireInlineFit(
                (pt - left).DotProduct(axis), (right - pt).DotProduct(axis),
                (pt - firstPort).DotProduct(axis), (secondPort - pt).DotProduct(axis),
                doc.Application.ShortCurveTolerance);
            if (firstPort.DistanceTo(pt + axis * (firstPort - pt).DotProduct(axis)) > Mm(0.1) ||
                secondPort.DistanceTo(pt + axis * (secondPort - pt).DotProduct(axis)) > Mm(0.1))
                throw Invalid("Accessory ports are off the host centerline; insertion rolled back.");

            TrimAtBreak(first, pt, firstPort);
            TrimAtBreak(second, pt, secondPort);
            doc.Regenerate();
            var p1 = OpenEndAt(first, firstPort);
            var p2 = OpenEndAt(second, secondPort);
            ports = AccessoryPorts(instance, domain).OrderBy(c => (c.Origin - pt).DotProduct(axis)).ToArray();
            RequireInlinePair(p1, ports[0]);
            RequireInlinePair(p2, ports[1]);
            p1.ConnectTo(ports[0]);
            p2.ConnectTo(ports[1]);
            doc.Regenerate();
            if (!p1.IsConnectedTo(ports[0]) || !ports[0].IsConnectedTo(p1) ||
                !p2.IsConnectedTo(ports[1]) || !ports[1].IsConnectedTo(p2) ||
                p1.Origin.DistanceTo(ports[0].Origin) > Mm(0.1) || p2.Origin.DistanceTo(ports[1].Origin) > Mm(0.1) ||
                (OuterEnd(first, firstPort).Origin.DistanceTo(left) > Mm(0.1)) ||
                (OuterEnd(second, secondPort).Origin.DistanceTo(right) > Mm(0.1)))
                throw Invalid("Inline insertion failed reciprocal connector or original endpoint readback; insertion rolled back.");
            connectedCount = 2;
        }

        return new([secondCurveId.Value, instance.Id.Value], [curveId.Value])
        {
            Evidence = new { accessoryId = instance.Id.Value, firstSegmentId = curveId.Value, secondSegmentId = secondCurveId.Value,
                connectedEnds = connectedCount, originalEndpointsPreserved = connectedCount == 2 }
        };
    }

    private static Connector[] AccessoryPorts(FamilyInstance instance, Domain domain)
    {
        var ports = instance.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>()
            .Where(c => c.ConnectorType == ConnectorType.End && c.Domain == domain).ToArray();
        if (ports?.Length != 2 || ports[0].Origin.DistanceTo(ports[1].Origin) <= Mm(0.1))
            throw Invalid("Inline accessory requires exactly two distinct physical end ports in the host domain.");
        return ports;
    }

    private static Connector OuterEnd(MEPCurve curve, XYZ split) => curve.ConnectorManager.Connectors.Cast<Connector>()
        .Where(c => c.ConnectorType == ConnectorType.End).OrderByDescending(c => c.Origin.DistanceTo(split)).First();

    private static void TrimAtBreak(MEPCurve curve, XYZ split, XYZ target)
    {
        if (curve.Location is not LocationCurve loc || loc.Curve is not Line line)
            throw Invalid("Inline insertion requires a straight host.");
        var a = line.GetEndPoint(0);
        var b = line.GetEndPoint(1);
        if (a.DistanceTo(split) <= Mm(0.1)) loc.Curve = Line.CreateBound(target,b);
        else if (b.DistanceTo(split) <= Mm(0.1)) loc.Curve = Line.CreateBound(a,target);
        else throw Invalid("Split endpoint changed before inline trim.");
    }

    private static Connector OpenEndAt(MEPCurve curve, XYZ point) => curve.ConnectorManager.Connectors.Cast<Connector>()
        .Single(c => c.ConnectorType == ConnectorType.End && !c.IsConnected && c.Origin.DistanceTo(point) <= Mm(0.1));

    private static void RequireInlinePair(Connector host, Connector accessory)
    {
        var fit = host.Shape == accessory.Shape && (host.Shape switch
        {
            ConnectorProfileType.Round => Math.Abs(host.Radius - accessory.Radius) * 2 <= Mm(0.1),
            ConnectorProfileType.Rectangular or ConnectorProfileType.Oval => Math.Abs(host.Width - accessory.Width) <= Mm(0.1) &&
                Math.Abs(host.Height - accessory.Height) <= Mm(0.1),
            _ => false
        });
        if (!fit || accessory.IsConnected || host.Origin.DistanceTo(accessory.Origin) > Mm(0.1) ||
            host.CoordinateSystem.BasisZ.DotProduct(accessory.CoordinateSystem.BasisZ) > -0.9999)
            throw Invalid("Inline accessory ports do not match the size, position or opposing axes of the host.");
    }

    private static Parameter InsulationMaterialParameter(ElementType type)
    {
        var parameter = type.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM);
        if (parameter is null || parameter.IsReadOnly || parameter.Definition.GetDataType() != SpecTypeId.Reference.Material)
            throw Invalid("Native insulation type has no writable, typed Material parameter.");
        return parameter;
    }

    private static OperationReceipt ExecuteDuplicateInsulationType(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var source = doc.GetElement(resolveId(JsonDefaults.Get(op, "sourceTypeId"))) as ElementType;
        if (source is not PipeInsulationType and not DuctInsulationType)
            throw Invalid("Source must be a native pipe or duct insulation type.");
        var sourceValue = InsulationMaterialParameter(source).AsElementId();
        var materialId = resolveId(JsonDefaults.Get(op, "materialId"));
        if (doc.GetElement(materialId) is not Material)
            throw Invalid("materialId must resolve to a native material.");
        var name = JsonDefaults.String(op, "name")!;
        var duplicate = source.Duplicate(name);
        if (duplicate is null || duplicate.Id == source.Id || duplicate.GetType() != source.GetType() ||
            !InsulationMaterialParameter(duplicate).Set(materialId))
            throw Invalid("Failed to assign material to a new isolated insulation type.");
        doc.Regenerate();
        if (duplicate.Name != name || InsulationMaterialParameter(duplicate).AsElementId() != materialId ||
            InsulationMaterialParameter(source).AsElementId() != sourceValue)
            throw Invalid("Insulation type material native readback mismatched.");
        return new([duplicate.Id.Value], []) { Evidence = new { sourceTypeId = source.Id.Value, insulationTypeId = duplicate.Id.Value, materialId = materialId.Value, nativeReadbackVerified = true } };
    }

    private static void RequireInsulationType(MEPCurve host, ElementType layerType, string mode)
    {
        var valid = (host, layerType, mode) switch
        {
            (Pipe, PipeInsulationType, "insulation") => true,
            (Duct, DuctInsulationType, "insulation") => true,
            (Duct, DuctLiningType, "lining") => true,
            _ => false
        };
        if (!valid) throw Invalid("Layer type is incompatible with host discipline or layer mode.");
    }

    private static void RequireNoInsulation(Document doc, MEPCurve host, string mode)
    {
        var existing = mode == "lining" ? InsulationLiningBase.GetLiningIds(doc, host.Id)
            : InsulationLiningBase.GetInsulationIds(doc, host.Id);
        if (existing.Count != 0) throw Invalid("Host already has a native layer of this mode; duplicate placement refused.");
    }

    private static OperationReceipt ExecuteAddInsulation(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var elId = resolveId(JsonDefaults.Get(op, "elementId"));
        var curveEl = doc.GetElement(elId) as MEPCurve
            ?? throw Invalid($"elementId {elId.Value} is not an MEPCurve.");
        var typeId = resolveId(JsonDefaults.Get(op, "insulationTypeId"));
        var thicknessFt = Mm(PlanRules.Number(op, "thicknessMm"));
        var mode = JsonDefaults.String(op, "mode") ?? "insulation";

        RequireInsulationType(curveEl, doc.GetElement(typeId) as ElementType ?? throw Invalid("Layer type missing."), mode);
        RequireNoInsulation(doc, curveEl, mode);

        Element created;
        if (curveEl is Pipe)
        {
            if (mode == "lining")
                throw Invalid("Pipe elements do not support internal lining; use mode='insulation'.");
            created = PipeInsulation.Create(doc, elId, typeId, thicknessFt);
        }
        else if (curveEl is Duct)
        {
            created = mode == "lining"
                ? DuctLining.Create(doc, elId, typeId, thicknessFt)
                : DuctInsulation.Create(doc, elId, typeId, thicknessFt);
        }
        else
        {
            throw Invalid($"add_mep_insulation only supports Pipe or Duct (got {curveEl.GetType().Name}).");
        }

        doc.Regenerate();
        var layer = doc.GetElement(created.Id) as InsulationLiningBase;
        if (layer is null || layer.HostElementId != elId || layer.GetTypeId() != typeId ||
            !double.IsFinite(layer.Thickness) || Math.Abs(layer.Thickness - thicknessFt) > Mm(0.01))
            throw Invalid("Insulation native host, type or thickness differs from the reviewed operation.");
        var bounds = layer.get_BoundingBox(null) ?? throw Invalid("Insulation geometry has no native bounds.");
        var geometry = mode == "insulation" ? MepCoordinationExecutionGuard.Verify(doc, [created.Id], 2200) : null;
        return new([created.Id.Value], [elId.Value])
        {
            Evidence = new { hostId = layer.HostElementId.Value, insulationId = layer.Id.Value, insulationTypeId = layer.GetTypeId().Value, mode, thicknessMm = JsonDefaults.InternalToMm(layer.Thickness), boundsMinZMm = JsonDefaults.InternalToMm(bounds.Min.Z), boundsMaxZMm = JsonDefaults.InternalToMm(bounds.Max.Z), nativeReadbackVerified = true, geometry }
        };
    }

    private static OperationReceipt ExecuteCreateFlexMep(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var kind = JsonDefaults.String(op, "kind")!;
        var typeId = resolveId(JsonDefaults.Get(op, "typeId"));
        var sysTypeId = resolveId(JsonDefaults.Get(op, "systemTypeId"));
        var levelId = resolveId(JsonDefaults.Get(op, "levelId"));
        var level = doc.GetElement(levelId) as Level ?? throw Invalid($"levelId {levelId.Value} is not a Level.");

        var pts = new List<XYZ>();
        foreach (var p in op.GetProperty("points").EnumerateArray())
        {
            var x = Mm(PlanRules.Number(p, "xMm"));
            var y = Mm(PlanRules.Number(p, "yMm"));
            var z = p.TryGetProperty("zMm", out _) ? Mm(PlanRules.Number(p, "zMm")) : level.Elevation;
            pts.Add(new XYZ(x, y, z));
        }

        MEPCurve created = kind == "pipe"
            ? FlexPipe.Create(doc, sysTypeId, typeId, levelId, pts)
            : FlexDuct.Create(doc, sysTypeId, typeId, levelId, pts);

        if (op.TryGetProperty("diameterMm", out _))
        {
            var dParam = created.get_Parameter(BuiltInParameter.RBS_PIPE_DIAMETER_PARAM)
                      ?? created.get_Parameter(BuiltInParameter.RBS_CURVE_DIAMETER_PARAM);
            if (dParam is not null && !dParam.IsReadOnly) dParam.Set(Mm(PlanRules.Number(op, "diameterMm")));
        }
        if (op.TryGetProperty("widthMm", out _))
        {
            var wParam = created.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM);
            if (wParam is not null && !wParam.IsReadOnly) wParam.Set(Mm(PlanRules.Number(op, "widthMm")));
        }
        if (op.TryGetProperty("heightMm", out _))
        {
            var hParam = created.get_Parameter(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM);
            if (hParam is not null && !hParam.IsReadOnly) hParam.Set(Mm(PlanRules.Number(op, "heightMm")));
        }

        return new([created.Id.Value], [])
        {
            Evidence = new { flexId = created.Id.Value, kind, pointCount = pts.Count }
        };
    }

    private static XYZ ResolvePointOnCurve(MEPCurve curveEl, JsonElement op, string pointField, string fracField)
    {
        var curve = (curveEl.Location as LocationCurve)?.Curve
            ?? throw Invalid($"MEPCurve {curveEl.Id.Value} has no LocationCurve.");
        if (op.TryGetProperty(pointField, out var ptEl))
        {
            var raw = new XYZ(
                Mm(PlanRules.Number(ptEl, "xMm")),
                Mm(PlanRules.Number(ptEl, "yMm")),
                ptEl.TryGetProperty("zMm", out _) ? Mm(PlanRules.Number(ptEl, "zMm")) : curve.Evaluate(0.5, true).Z);
            var proj = curve.Project(raw);
            return proj is not null ? proj.XYZPoint : raw;
        }
        var frac = PlanRules.Number(op, fracField);
        return curve.Evaluate(frac, true);
    }

    private static FamilySymbol? FindSymbol(Document doc, string family, string type) =>
        NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilySymbol)).Cast<FamilySymbol>()
            .FirstOrDefault(s => string.Equals(s.FamilyName, family, StringComparison.OrdinalIgnoreCase) &&
                                 string.Equals(s.Name, type, StringComparison.OrdinalIgnoreCase)));
}
