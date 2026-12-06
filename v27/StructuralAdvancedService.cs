using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

// Controlled execution service for Slice #40:
// create_area_reinforcement, create_path_reinforcement, create_beam_system, create_structural_brace.
internal static class StructuralAdvancedService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        StructuralAdvancedRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "create_area_reinforcement":
            case "create_path_reinforcement":
                _ = checkElement(JsonDefaults.Get(op, "hostElementId"));
                break;

            case "create_beam_system":
            {
                var lvl = checkElement(JsonDefaults.Get(op, "levelId"));
                if (lvl is not null && lvl is not Level) throw Invalid("create_beam_system levelId must refer to a Level.");
                if (op.TryGetProperty("beamTypeId", out var btEl))
                {
                    var bt = checkElement(btEl);
                    if (bt is not null && bt is not FamilySymbol) throw Invalid("create_beam_system beamTypeId must refer to a FamilySymbol.");
                }
                break;
            }
            case "create_structural_brace":
            {
                var lvl = checkElement(JsonDefaults.Get(op, "levelId"));
                if (lvl is not null && lvl is not Level) throw Invalid("create_structural_brace levelId must refer to a Level.");
                var sym = checkElement(JsonDefaults.Get(op, "symbolId"));
                if (sym is not null && sym is not FamilySymbol) throw Invalid("create_structural_brace symbolId must refer to a FamilySymbol.");
                break;
            }
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        StructuralAdvancedRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "create_area_reinforcement" => ExecuteCreateAreaReinforcement(doc, op, resolveId),
            "create_path_reinforcement" => ExecuteCreatePathReinforcement(doc, op, resolveId),
            "create_beam_system" => ExecuteCreateBeamSystem(doc, op, resolveId),
            "create_structural_brace" => ExecuteCreateStructuralBrace(doc, op, resolveId),
            _ => throw Invalid($"Unsupported advanced structural operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteCreateAreaReinforcement(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var host = doc.GetElement(resolveId(JsonDefaults.Get(op, "hostElementId"))) ?? throw Invalid("hostElementId was not found.");
        var hostZ = GetHostElevation(host);
        var curves = BuildClosedCurves(op.GetProperty("boundary"), hostZ);

        var majorDir = XYZ.BasisX;
        if (op.TryGetProperty("majorDirection", out var md))
            majorDir = new XYZ(PlanRules.Number(md, "x"), PlanRules.Number(md, "y"), 0.0).Normalize();

        var areaTypeId = op.TryGetProperty("areaTypeId", out var at)
            ? resolveId(at)
            : new FilteredElementCollector(doc).OfClass(typeof(AreaReinforcementType)).FirstElementId();
        var barTypeId = op.TryGetProperty("rebarBarTypeId", out var bt)
            ? resolveId(bt)
            : new FilteredElementCollector(doc).OfClass(typeof(RebarBarType)).FirstElementId();
        var hookTypeId = op.TryGetProperty("rebarHookTypeId", out var ht)
            ? resolveId(ht)
            : ElementId.InvalidElementId;

        if (areaTypeId == ElementId.InvalidElementId || barTypeId == ElementId.InvalidElementId)
            throw Invalid("Missing AreaReinforcementType or RebarBarType in document.");

        var created = AreaReinforcement.Create(doc, host, curves, majorDir, areaTypeId, barTypeId, hookTypeId);
        return new([created.Id.Value], [host.Id.Value])
        {
            Evidence = new { areaReinforcementId = created.Id.Value, hostElementId = host.Id.Value }
        };
    }

    private static OperationReceipt ExecuteCreatePathReinforcement(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var host = doc.GetElement(resolveId(JsonDefaults.Get(op, "hostElementId"))) ?? throw Invalid("hostElementId was not found.");
        var hostZ = GetHostElevation(host);
        var pts = op.GetProperty("path").EnumerateArray()
            .Select(p => new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), hostZ))
            .ToList();
        var curves = new List<Curve>();
        for (var i = 0; i < pts.Count - 1; i++)
            if (pts[i].DistanceTo(pts[i + 1]) > 1e-4) curves.Add(Line.CreateBound(pts[i], pts[i + 1]));

        var flip = op.TryGetProperty("flip", out var fl) && fl.GetBoolean();
        var pathTypeId = op.TryGetProperty("pathTypeId", out var pt)
            ? resolveId(pt)
            : new FilteredElementCollector(doc).OfClass(typeof(PathReinforcementType)).FirstElementId();
        var barTypeId = op.TryGetProperty("rebarBarTypeId", out var bt)
            ? resolveId(bt)
            : new FilteredElementCollector(doc).OfClass(typeof(RebarBarType)).FirstElementId();
        var startHookId = op.TryGetProperty("startHookTypeId", out var sh) ? resolveId(sh) : ElementId.InvalidElementId;
        var endHookId = op.TryGetProperty("endHookTypeId", out var eh) ? resolveId(eh) : ElementId.InvalidElementId;

        if (pathTypeId == ElementId.InvalidElementId || barTypeId == ElementId.InvalidElementId)
            throw Invalid("Missing PathReinforcementType or RebarBarType in document.");

        var created = PathReinforcement.Create(doc, host, curves, flip, pathTypeId, barTypeId, startHookId, endHookId);
        return new([created.Id.Value], [host.Id.Value])
        {
            Evidence = new { pathReinforcementId = created.Id.Value, hostElementId = host.Id.Value }
        };
    }

    private static OperationReceipt ExecuteCreateBeamSystem(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var level = doc.GetElement(resolveId(JsonDefaults.Get(op, "levelId"))) as Level ?? throw Invalid("levelId is not a Level.");
        var curves = BuildClosedCurves(op.GetProperty("boundary"), level.Elevation);
        var plane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, new XYZ(0, 0, level.Elevation));
        var sketchPlane = SketchPlane.Create(doc, plane);

        var dir = XYZ.BasisX;
        if (op.TryGetProperty("direction", out var dEl))
            dir = new XYZ(PlanRules.Number(dEl, "x"), PlanRules.Number(dEl, "y"), 0.0).Normalize();

        var system = BeamSystem.Create(doc, curves, sketchPlane, dir, is3d: false)
            ?? throw Invalid("Failed to create BeamSystem.");

        if (op.TryGetProperty("beamTypeId", out var btEl))
        {
            var sym = doc.GetElement(resolveId(btEl)) as FamilySymbol ?? throw Invalid("beamTypeId is not a FamilySymbol.");
            if (!sym.IsActive) { sym.Activate(); doc.Regenerate(); }
            system.BeamType = sym;
        }
        if (op.TryGetProperty("spacingMm", out _))
        {
            var rule = system.LayoutRule;
            if (rule is LayoutRuleFixedDistance fixedDist)
                fixedDist.Spacing = Mm(PlanRules.Number(op, "spacingMm"));
            else if (rule is LayoutRuleMaximumSpacing maxSp)
                maxSp.Spacing = Mm(PlanRules.Number(op, "spacingMm"));
        }

        return new([system.Id.Value], [])
        {
            Evidence = new { beamSystemId = system.Id.Value, levelId = level.Id.Value }
        };
    }

    private static OperationReceipt ExecuteCreateStructuralBrace(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var level = doc.GetElement(resolveId(JsonDefaults.Get(op, "levelId"))) as Level ?? throw Invalid("levelId is not a Level.");
        var symbol = doc.GetElement(resolveId(JsonDefaults.Get(op, "symbolId"))) as FamilySymbol ?? throw Invalid("symbolId is not a FamilySymbol.");
        if (!symbol.IsActive) { symbol.Activate(); doc.Regenerate(); }

        var sEl = op.GetProperty("start");
        var eEl = op.GetProperty("end");
        var s = new XYZ(Mm(PlanRules.Number(sEl, "xMm")), Mm(PlanRules.Number(sEl, "yMm")), Mm(PlanRules.Number(sEl, "zMm")));
        var e = new XYZ(Mm(PlanRules.Number(eEl, "xMm")), Mm(PlanRules.Number(eEl, "yMm")), Mm(PlanRules.Number(eEl, "zMm")));
        var line = Line.CreateBound(s, e);

        var brace = doc.Create.NewFamilyInstance(line, symbol, level, StructuralType.Brace)
            ?? throw Invalid("Failed to create structural brace.");

        return new([brace.Id.Value], [])
        {
            Evidence = new { braceId = brace.Id.Value, levelId = level.Id.Value, symbolId = symbol.Id.Value }
        };
    }

    private static List<Curve> BuildClosedCurves(JsonElement boundary, double zFt)
    {
        var pts = boundary.EnumerateArray()
            .Select(p => new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), zFt))
            .ToList();
        var curves = new List<Curve>();
        for (var i = 0; i < pts.Count; i++)
        {
            var a = pts[i];
            var b = pts[(i + 1) % pts.Count];
            if (a.DistanceTo(b) > 1e-4) curves.Add(Line.CreateBound(a, b));
        }
        return curves;
    }

    private static double GetHostElevation(Element host)
    {
        var bb = host.get_BoundingBox(null);
        return bb is not null ? (bb.Min.Z + bb.Max.Z) * 0.5 : 0.0;
    }
}
