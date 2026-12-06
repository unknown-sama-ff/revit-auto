using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #45:
// set_element_phase, manage_design_option.
internal static class PhaseAndDesignOptionService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        PhaseAndDesignOptionRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        if (kind == "set_element_phase")
        {
            if (JsonDefaults.String(op, "phaseCreatedName") is { } pc && FindPhaseByName(doc, pc) is null)
                throw Invalid($"Phase '{pc}' was not found.");
            if (JsonDefaults.String(op, "phaseDemolishedName") is { } pd && FindPhaseByName(doc, pd) is null)
                throw Invalid($"Phase '{pd}' was not found.");
        }
        else if (kind == "manage_design_option")
        {
            if (op.TryGetProperty("designOptionId", out var oid))
            {
                var opt = checkElement(oid);
                if (opt is not null && opt is not DesignOption)
                    throw Invalid("manage_design_option designOptionId must refer to a DesignOption.");
            }
            else if (JsonDefaults.String(op, "designOptionName") is { } name && FindDesignOptionByName(doc, name) is null)
            {
                throw Invalid($"DesignOption '{name}' was not found.");
            }
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        PhaseAndDesignOptionRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "set_element_phase" => ExecuteSetPhase(doc, op, resolveId),
            "manage_design_option" => ExecuteManageDesignOption(doc, op, resolveId),
            _ => throw Invalid($"Unsupported phase/design-option operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteSetPhase(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        ElementId? createdPhaseId = null;
        if (op.TryGetProperty("phaseCreatedId", out var pcIdEl)) createdPhaseId = resolveId(pcIdEl);
        else if (JsonDefaults.String(op, "phaseCreatedName") is { } pcName)
            createdPhaseId = (FindPhaseByName(doc, pcName) ?? throw Invalid($"Phase '{pcName}' was not found.")).Id;

        ElementId? demolishedPhaseId = null;
        if (op.TryGetProperty("clearDemolished", out var cd) && cd.ValueKind == JsonValueKind.True)
            demolishedPhaseId = ElementId.InvalidElementId;
        else if (op.TryGetProperty("phaseDemolishedId", out var pdIdEl))
            demolishedPhaseId = resolveId(pdIdEl);
        else if (JsonDefaults.String(op, "phaseDemolishedName") is { } pdName)
            demolishedPhaseId = (FindPhaseByName(doc, pdName) ?? throw Invalid($"Phase '{pdName}' was not found.")).Id;

        var targets = new List<Element>();
        if (op.TryGetProperty("elementId", out var eid))
            targets.Add(doc.GetElement(resolveId(eid)) ?? throw Invalid("elementId was not found."));
        else
            foreach (var item in op.GetProperty("elementIds").EnumerateArray())
                targets.Add(doc.GetElement(resolveId(item)) ?? throw Invalid("elementIds entry was not found."));

        var changed = new List<long>();
        foreach (var el in targets)
        {
            var touched = false;
            if (createdPhaseId is not null)
            {
                var p = el.get_Parameter(BuiltInParameter.PHASE_CREATED);
                if (p is not null && !p.IsReadOnly) { p.Set(createdPhaseId); touched = true; }
            }
            if (demolishedPhaseId is not null)
            {
                var p = el.get_Parameter(BuiltInParameter.PHASE_DEMOLISHED);
                if (p is not null && !p.IsReadOnly) { p.Set(demolishedPhaseId); touched = true; }
            }
            if (touched) changed.Add(el.Id.Value);
        }

        return new([], changed)
        {
            Evidence = new { updatedCount = changed.Count, elementIds = changed }
        };
    }

    private static OperationReceipt ExecuteManageDesignOption(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        DesignOption option = op.TryGetProperty("designOptionId", out var oidEl)
            ? doc.GetElement(resolveId(oidEl)) as DesignOption ?? throw Invalid("designOptionId is not a DesignOption.")
            : FindDesignOptionByName(doc, JsonDefaults.String(op, "designOptionName")!)
              ?? throw Invalid("DesignOption was not found.");

        var changed = new List<long>();
        foreach (var item in op.GetProperty("elementIds").EnumerateArray())
        {
            var el = doc.GetElement(resolveId(item)) ?? throw Invalid("elementIds entry was not found.");
            var p = el.get_Parameter(BuiltInParameter.DESIGN_OPTION_ID);
            if (p is not null && !p.IsReadOnly)
            {
                p.Set(option.Id);
                changed.Add(el.Id.Value);
            }
        }

        return new([], changed)
        {
            Evidence = new { designOptionId = option.Id.Value, designOptionName = option.Name, updatedCount = changed.Count }
        };
    }

    private static Phase? FindPhaseByName(Document doc, string name) =>
        doc.Phases.Cast<Phase>().FirstOrDefault(p => string.Equals(p.Name, name, StringComparison.OrdinalIgnoreCase));

    private static DesignOption? FindDesignOptionByName(Document doc, string name) =>
        new FilteredElementCollector(doc).OfClass(typeof(DesignOption)).Cast<DesignOption>()
            .FirstOrDefault(o => string.Equals(o.Name, name, StringComparison.OrdinalIgnoreCase));
}
