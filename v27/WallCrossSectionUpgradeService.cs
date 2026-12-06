using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #42:
// configure_wall_cross_section, set_coreless_compound_layers.
internal static class WallCrossSectionUpgradeService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        WallCrossSectionUpgradeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        if (kind == "configure_wall_cross_section")
        {
            var el = checkElement(JsonDefaults.Get(op, "wallId"));
            if (el is not null && el is not Wall) throw Invalid("configure_wall_cross_section wallId must refer to a Wall.");
        }
        else if (kind == "set_coreless_compound_layers")
        {
            var el = checkElement(JsonDefaults.Get(op, "wallTypeId"));
            if (el is not null && el is not WallType) throw Invalid("set_coreless_compound_layers wallTypeId must refer to a WallType.");
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        WallCrossSectionUpgradeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "configure_wall_cross_section" => ExecuteConfigureCrossSection(doc, op, resolveId),
            "set_coreless_compound_layers" => ExecuteSetCorelessLayers(doc, op, resolveId),
            _ => throw Invalid($"Unsupported wall cross-section operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteConfigureCrossSection(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var wall = doc.GetElement(resolveId(JsonDefaults.Get(op, "wallId"))) as Wall
            ?? throw Invalid("wallId is not a Wall.");
        var csName = JsonDefaults.String(op, "crossSection")!;
        var csEnum = csName switch
        {
            "Slanted" => WallCrossSection.SingleSlanted,
            "Tapered" => WallCrossSection.Tapered,
            _ => WallCrossSection.Vertical
        };

        var csParam = wall.get_Parameter(BuiltInParameter.WALL_CROSS_SECTION);
        if (csParam is not null && !csParam.IsReadOnly)
            csParam.Set((int)csEnum);

        if (op.TryGetProperty("angleFromVerticalDeg", out _))
        {
            var p = wall.get_Parameter(BuiltInParameter.WALL_SINGLE_SLANT_ANGLE_FROM_VERTICAL);
            if (p is not null && !p.IsReadOnly) p.Set(PlanRules.Number(op, "angleFromVerticalDeg") * Math.PI / 180.0);
        }
        if (op.TryGetProperty("exteriorAngleDeg", out _))
        {
            var p = wall.get_Parameter(BuiltInParameter.WALL_TAPERED_EXTERIOR_INWARD_ANGLE);
            if (p is not null && !p.IsReadOnly) p.Set(PlanRules.Number(op, "exteriorAngleDeg") * Math.PI / 180.0);
        }
        if (op.TryGetProperty("interiorAngleDeg", out _))
        {
            var p = wall.get_Parameter(BuiltInParameter.WALL_TAPERED_INTERIOR_INWARD_ANGLE);
            if (p is not null && !p.IsReadOnly) p.Set(PlanRules.Number(op, "interiorAngleDeg") * Math.PI / 180.0);
        }

        return new([], [wall.Id.Value])
        {
            Evidence = new { wallId = wall.Id.Value, crossSection = csName }
        };
    }

    private static OperationReceipt ExecuteSetCorelessLayers(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var wallType = doc.GetElement(resolveId(JsonDefaults.Get(op, "wallTypeId"))) as WallType
            ?? throw Invalid("wallTypeId is not a WallType.");
        var cs = wallType.GetCompoundStructure()
            ?? throw Invalid($"WallType {wallType.Id.Value} does not have a CompoundStructure.");

        var newLayers = new List<CompoundStructureLayer>();
        foreach (var l in op.GetProperty("layers").EnumerateArray())
        {
            var fn = JsonDefaults.String(l, "function")! switch
            {
                "Structure" => MaterialFunctionAssignment.Structure,
                "Substrate" => MaterialFunctionAssignment.Substrate,
                "ThermalAir" => MaterialFunctionAssignment.Insulation,
                "Membrane" => MaterialFunctionAssignment.Membrane,
                "Finish1" => MaterialFunctionAssignment.Finish1,
                "Finish2" => MaterialFunctionAssignment.Finish2,
                _ => MaterialFunctionAssignment.Finish1
            };
            var widthFt = Mm(PlanRules.Number(l, "widthMm"));
            var matId = l.TryGetProperty("materialId", out var mEl) ? resolveId(mEl) : ElementId.InvalidElementId;
            newLayers.Add(new CompoundStructureLayer(widthFt, fn, matId));
        }

        cs.SetLayers(newLayers);
        var corelessApplied = false;
        try
        {
            // Revit 2026+ permits 0 core layers (all layers placed in exterior shell).
            cs.SetNumberOfShellLayers(ShellLayerType.Exterior, newLayers.Count);
            cs.SetNumberOfShellLayers(ShellLayerType.Interior, 0);
            corelessApplied = true;
        }
        catch
        {
            // Fallback for templates/versions requiring at least 1 core layer.
            cs.SetNumberOfShellLayers(ShellLayerType.Exterior, 0);
            cs.SetNumberOfShellLayers(ShellLayerType.Interior, 0);
        }

        wallType.SetCompoundStructure(cs);
        return new([], [wallType.Id.Value])
        {
            Evidence = new { wallTypeId = wallType.Id.Value, layerCount = newLayers.Count, corelessApplied }
        };
    }
}
