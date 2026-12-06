using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #33: create_wall_sweep.
internal static class WallSweepService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        WallSweepRules.Validate(op);
        if (op.TryGetProperty("wallId", out var wid))
        {
            var el = checkElement(wid);
            if (el is not null && el is not Wall)
                throw Invalid("create_wall_sweep wallId must refer to a Wall.");
        }
        else if (op.TryGetProperty("wallIds", out var wids))
        {
            foreach (var item in wids.EnumerateArray())
            {
                var el = checkElement(item);
                if (el is not null && el is not Wall)
                    throw Invalid("create_wall_sweep wallIds must refer to Walls.");
            }
        }
        if (op.TryGetProperty("profileId", out var pid))
        {
            var el = checkElement(pid);
            if (el is not null && el is not FamilySymbol)
                throw Invalid("create_wall_sweep profileId must refer to a profile FamilySymbol.");
        }
        if (op.TryGetProperty("materialId", out var mid))
        {
            var el = checkElement(mid);
            if (el is not null && el is not Material)
                throw Invalid("create_wall_sweep materialId must refer to a Material.");
        }
        ResolveSweepTypeId(doc, op, checkElement, isReveal: JsonDefaults.String(op, "sweepType") == "Reveal");
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        WallSweepRules.Validate(op);
        var isReveal = JsonDefaults.String(op, "sweepType") == "Reveal";
        var isVertical = JsonDefaults.String(op, "orientation") == "Vertical";
        var side = JsonDefaults.String(op, "wallSide") == "Interior" ? WallSide.Interior : WallSide.Exterior;
        var fromTop = op.TryGetProperty("fromTop", out var ft) && ft.GetBoolean();
        var distFt = Mm(PlanRules.Number(op, "distanceMm"));

        var sweepTypeId = ResolveSweepTypeIdExec(doc, op, resolveId, isReveal);

        var info = new WallSweepInfo(isVertical ? false : true, isReveal ? WallSweepType.Reveal : WallSweepType.Sweep)
        {
            WallSide = side,
            Distance = distFt,
            DistanceMeasuredFrom = fromTop ? DistanceMeasuredFrom.Top : DistanceMeasuredFrom.Base,
            CutsWall = op.TryGetProperty("cutsWall", out var cw) ? cw.GetBoolean() : isReveal,
            IsCutByInserts = op.TryGetProperty("isCutByInserts", out var ic) ? ic.GetBoolean() : true
        };

        if (op.TryGetProperty("defaultSetbackMm", out _))
            info.DefaultSetback = Mm(PlanRules.Number(op, "defaultSetbackMm"));
        if (op.TryGetProperty("profileId", out var pidEl))
            info.ProfileId = resolveId(pidEl);
        if (op.TryGetProperty("materialId", out var midEl))
            info.MaterialId = resolveId(midEl);

        var wallElements = new List<Wall>();
        if (op.TryGetProperty("wallId", out var wid))
        {
            var wId = resolveId(wid);
            wallElements.Add(doc.GetElement(wId) as Wall ?? throw Invalid($"wallId {wId.Value} is not a Wall."));
        }
        else
        {
            foreach (var item in op.GetProperty("wallIds").EnumerateArray())
            {
                var wId = resolveId(item);
                wallElements.Add(doc.GetElement(wId) as Wall ?? throw Invalid($"wallIds entry {wId.Value} is not a Wall."));
            }
        }

        var createdIds = new List<long>();
        var items = new List<object>();
        foreach (var wall in wallElements)
        {
            var sweep = WallSweep.Create(wall, sweepTypeId, info)
                ?? throw Invalid($"Failed to create wall {(isReveal ? "reveal" : "sweep")} on wall {wall.Id.Value}.");
            createdIds.Add(sweep.Id.Value);
            items.Add(new { wallId = wall.Id.Value, sweepId = sweep.Id.Value, sweepType = isReveal ? "Reveal" : "Sweep" });
        }

        return new(createdIds, [])
        {
            Evidence = new { count = createdIds.Count, sweepType = isReveal ? "Reveal" : "Sweep", orientation = isVertical ? "Vertical" : "Horizontal", items }
        };
    }

    private static void ResolveSweepTypeId(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement, bool isReveal)
    {
        if (op.TryGetProperty("wallSweepTypeId", out var stEl))
        {
            var el = checkElement(stEl);
            if (el is not null && el is not ElementType)
                throw Invalid("create_wall_sweep wallSweepTypeId must refer to an ElementType.");
            return;
        }
        var bic = isReveal ? BuiltInCategory.OST_Reveals : BuiltInCategory.OST_Cornices;
        var found = new FilteredElementCollector(doc).OfCategory(bic).WhereElementIsElementType().FirstElementId();
        if (found == ElementId.InvalidElementId)
            throw Invalid($"No {(isReveal ? "Wall Reveal" : "Wall Sweep")} type exists in the document.");
    }

    private static ElementId ResolveSweepTypeIdExec(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId, bool isReveal)
    {
        if (op.TryGetProperty("wallSweepTypeId", out var stEl))
            return resolveId(stEl);
        var bic = isReveal ? BuiltInCategory.OST_Reveals : BuiltInCategory.OST_Cornices;
        var found = new FilteredElementCollector(doc).OfCategory(bic).WhereElementIsElementType().FirstElementId();
        if (found == ElementId.InvalidElementId)
            throw Invalid($"No {(isReveal ? "Wall Reveal" : "Wall Sweep")} type exists in the document.");
        return found;
    }
}
