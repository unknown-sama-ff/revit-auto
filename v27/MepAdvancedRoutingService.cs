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
            case "add_mep_insulation":
            {
                var el = checkElement(JsonDefaults.Get(op, "elementId"));
                if (el is not null && el is not MEPCurve)
                    throw Invalid("add_mep_insulation elementId must refer to a Pipe or Duct MEPCurve.");
                var insType = checkElement(JsonDefaults.Get(op, "insulationTypeId"));
                if (insType is not null && insType is not ElementType)
                    throw Invalid("add_mep_insulation insulationTypeId must refer to an ElementType.");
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
            "break_mep_curve" => ExecuteBreakCurve(doc, op, resolveId),
            "insert_inline_accessory" => ExecuteInsertInlineAccessory(doc, op, resolveId),
            "add_mep_insulation" => ExecuteAddInsulation(doc, op, resolveId),
            "create_flex_mep" => ExecuteCreateFlexMep(doc, op, resolveId),
            _ => throw Invalid($"Unsupported MEP advanced routing operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteBreakCurve(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var elId = resolveId(JsonDefaults.Get(op, "elementId"));
        var curveEl = doc.GetElement(elId) as MEPCurve
            ?? throw Invalid($"elementId {elId.Value} is not a Pipe or Duct.");
        var pt = ResolvePointOnCurve(curveEl, op, "breakPoint", "fraction");

        ElementId newCurveId = curveEl switch
        {
            Pipe => PlumbingUtils.BreakCurve(doc, elId, pt),
            Duct => MechanicalUtils.BreakCurve(doc, elId, pt),
            _ => throw Invalid($"break_mep_curve only supports Pipe or Duct (got {curveEl.GetType().Name}).")
        };

        return new([newCurveId.Value], [elId.Value])
        {
            Evidence = new { originalId = elId.Value, newSegmentId = newCurveId.Value }
        };
    }

    private static OperationReceipt ExecuteInsertInlineAccessory(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var curveId = resolveId(JsonDefaults.Get(op, "mepCurveId"));
        var curveEl = doc.GetElement(curveId) as MEPCurve
            ?? throw Invalid($"mepCurveId {curveId.Value} is not a Pipe or Duct.");
        var pt = ResolvePointOnCurve(curveEl, op, "position", "fraction");
        var level = doc.GetElement(curveEl.ReferenceLevel?.Id ?? ElementId.InvalidElementId) as Level
            ?? new FilteredElementCollector(doc).OfClass(typeof(Level)).Cast<Level>().FirstOrDefault()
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

        ElementId secondCurveId = curveEl switch
        {
            Pipe => PlumbingUtils.BreakCurve(doc, curveId, pt),
            Duct => MechanicalUtils.BreakCurve(doc, curveId, pt),
            _ => throw Invalid($"insert_inline_accessory only supports Pipe or Duct.")
        };

        var instance = doc.Create.NewFamilyInstance(pt, symbol, level, StructuralType.NonStructural);
        var connectEnds = !op.TryGetProperty("connectEnds", out var ce) || ce.GetBoolean();
        var connectedCount = 0;

        if (connectEnds && instance.MEPModel?.ConnectorManager?.Connectors is { } accConnectors)
        {
            var seg1 = doc.GetElement(curveId) as MEPCurve;
            var seg2 = doc.GetElement(secondCurveId) as MEPCurve;
            var accList = accConnectors.Cast<Connector>().ToList();
            if (seg1 is not null) connectedCount += TryConnectNearest(seg1, accList, pt) ? 1 : 0;
            if (seg2 is not null) connectedCount += TryConnectNearest(seg2, accList, pt) ? 1 : 0;
        }

        return new([secondCurveId.Value, instance.Id.Value], [curveId.Value])
        {
            Evidence = new { accessoryId = instance.Id.Value, firstSegmentId = curveId.Value, secondSegmentId = secondCurveId.Value, connectedEnds = connectedCount }
        };
    }

    private static OperationReceipt ExecuteAddInsulation(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var elId = resolveId(JsonDefaults.Get(op, "elementId"));
        var curveEl = doc.GetElement(elId) as MEPCurve
            ?? throw Invalid($"elementId {elId.Value} is not an MEPCurve.");
        var typeId = resolveId(JsonDefaults.Get(op, "insulationTypeId"));
        var thicknessFt = Mm(PlanRules.Number(op, "thicknessMm"));
        var mode = JsonDefaults.String(op, "mode") ?? "insulation";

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

        return new([created.Id.Value], [elId.Value])
        {
            Evidence = new { hostId = elId.Value, insulationId = created.Id.Value, mode, thicknessMm = PlanRules.Number(op, "thicknessMm") }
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

    private static bool TryConnectNearest(MEPCurve seg, List<Connector> accConnectors, XYZ targetPt)
    {
        var segConn = seg.ConnectorManager?.Connectors.Cast<Connector>()
            .Where(c => !c.IsConnected)
            .OrderBy(c => c.Origin.DistanceTo(targetPt))
            .FirstOrDefault();
        if (segConn is null) return false;
        var accConn = accConnectors
            .Where(c => !c.IsConnected && c.Domain == segConn.Domain)
            .OrderBy(c => c.Origin.DistanceTo(segConn.Origin))
            .FirstOrDefault();
        if (accConn is null) return false;
        try
        {
            segConn.ConnectTo(accConn);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static FamilySymbol? FindSymbol(Document doc, string family, string type) =>
        new FilteredElementCollector(doc).OfClass(typeof(FamilySymbol)).Cast<FamilySymbol>()
            .FirstOrDefault(s => string.Equals(s.FamilyName, family, StringComparison.OrdinalIgnoreCase) &&
                                 string.Equals(s.Name, type, StringComparison.OrdinalIgnoreCase));
}
