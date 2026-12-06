using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #45:
// set_element_phase, manage_design_option.
internal static class PhaseAndDesignOptionRules
{
    public const int MaxBatchElements = 500;

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "set_element_phase":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementId", "elementIds", "phaseCreatedId", "phaseCreatedName", "phaseDemolishedId", "phaseDemolishedName", "clearDemolished"]);
                ValidateSingleOrBatchIds(op);
                var hasAction = op.TryGetProperty("phaseCreatedId", out _) ||
                                op.TryGetProperty("phaseCreatedName", out _) ||
                                op.TryGetProperty("phaseDemolishedId", out _) ||
                                op.TryGetProperty("phaseDemolishedName", out _) ||
                                (op.TryGetProperty("clearDemolished", out var cd) && cd.ValueKind == JsonValueKind.True);
                if (!hasAction)
                    throw Invalid("set_element_phase requires at least one phaseCreated/phaseDemolished selector or clearDemolished=true.");
                if (op.TryGetProperty("phaseCreatedId", out _)) RequireIdOrRef(op, "phaseCreatedId");
                if (op.TryGetProperty("phaseDemolishedId", out _)) RequireIdOrRef(op, "phaseDemolishedId");
                break;

            case "manage_design_option":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "action", "designOptionId", "designOptionName", "elementIds"]);
                var action = JsonDefaults.String(op, "action") ?? "assign_elements";
                if (action != "assign_elements")
                    throw Invalid("manage_design_option currently supports action='assign_elements'.");
                var hasOptId = op.TryGetProperty("designOptionId", out _);
                var hasOptName = op.TryGetProperty("designOptionName", out var dn) && dn.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(dn.GetString());
                if (hasOptId == hasOptName)
                    throw Invalid("manage_design_option requires exactly one of designOptionId or designOptionName.");
                if (hasOptId) RequireIdOrRef(op, "designOptionId");
                if (!op.TryGetProperty("elementIds", out var eids) || eids.ValueKind != JsonValueKind.Array)
                    throw Invalid("manage_design_option requires elementIds array.");
                var count = 0;
                foreach (var item in eids.EnumerateArray())
                {
                    if (++count > MaxBatchElements) throw Invalid($"manage_design_option supports at most {MaxBatchElements} elementIds.");
                    RequireElementIdValue(item, "elementIds[]");
                }
                if (count < 1) throw Invalid("manage_design_option requires at least 1 elementId.");
                break;

            default:
                throw Invalid($"Unsupported phase/design-option operation '{type}'.");
        }
    }

    private static void ValidateSingleOrBatchIds(JsonElement op)
    {
        var hasSingle = op.TryGetProperty("elementId", out _);
        var hasBatch = op.TryGetProperty("elementIds", out var ids);
        if (hasSingle == hasBatch)
            throw Invalid("set_element_phase requires exactly one of elementId or elementIds.");
        if (hasSingle) RequireIdOrRef(op, "elementId");
        else
        {
            if (ids.ValueKind != JsonValueKind.Array) throw Invalid("elementIds must be an array.");
            var count = 0;
            foreach (var item in ids.EnumerateArray())
            {
                if (++count > MaxBatchElements) throw Invalid($"set_element_phase supports at most {MaxBatchElements} elementIds.");
                RequireElementIdValue(item, "elementIds[]");
            }
            if (count < 1) throw Invalid("elementIds must not be empty.");
        }
    }

    private static void ValidateAllowed(JsonElement obj, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in obj.EnumerateObject())
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
    }

    private static void RequireIdOrRef(JsonElement obj, string field)
    {
        if (!obj.TryGetProperty(field, out var val)) throw Invalid($"{field} is required.");
        RequireElementIdValue(val, field);
    }

    private static void RequireElementIdValue(JsonElement val, string field)
    {
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }
}
