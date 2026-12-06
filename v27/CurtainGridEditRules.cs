using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #32: edit_curtain_grid (U/V gridlines, mullions, panel replacement).
internal static class CurtainGridEditRules
{
    public static readonly string[] Axes = ["U", "V"];
    public const int MaxGridEdits = 200;
    public const int MaxPanelReplacements = 200;

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        if (type != "edit_curtain_grid")
            throw Invalid($"Unsupported curtain grid operation '{type}'.");

        ValidateAllowed(op, ["operationType", "id", "dependencies", "wallId", "addGridLines", "replacePanels"]);
        RequireIdOrRef(op, "wallId");

        var hasGrids = op.TryGetProperty("addGridLines", out var grids);
        var hasPanels = op.TryGetProperty("replacePanels", out var panels);
        if (!hasGrids && !hasPanels)
            throw Invalid("edit_curtain_grid requires at least one of addGridLines or replacePanels.");

        var totalOps = 0;
        if (hasGrids)
        {
            if (grids.ValueKind != JsonValueKind.Array)
                throw Invalid("edit_curtain_grid addGridLines must be an array.");
            var count = 0;
            foreach (var item in grids.EnumerateArray())
            {
                if (++count > MaxGridEdits)
                    throw Invalid($"edit_curtain_grid supports at most {MaxGridEdits} addGridLines entries.");
                if (item.ValueKind != JsonValueKind.Object)
                    throw Invalid("Each addGridLines entry must be an object.");
                ValidateAllowed(item, ["axis", "positionMm", "fraction", "oneSegmentOnly", "addMullion", "mullionTypeId"]);
                var axis = JsonDefaults.String(item, "axis");
                if (axis is null || !Axes.Contains(axis, StringComparer.Ordinal))
                    throw Invalid("addGridLines.axis must be 'U' or 'V'.");

                var hasPos = item.TryGetProperty("positionMm", out _);
                var hasFrac = item.TryGetProperty("fraction", out _);
                if (hasPos == hasFrac)
                    throw Invalid("addGridLines entry requires exactly one of positionMm or fraction.");
                if (hasPos)
                {
                    var pos = PlanRules.Number(item, "positionMm");
                    if (pos <= 0.0 || pos > 200000.0)
                        throw Invalid("addGridLines.positionMm must be in (0, 200000].");
                }
                if (hasFrac)
                {
                    var frac = PlanRules.Number(item, "fraction");
                    if (frac <= 0.01 || frac >= 0.99)
                        throw Invalid("addGridLines.fraction must be in (0.01, 0.99).");
                }
                if (item.TryGetProperty("oneSegmentOnly", out var oso) && oso.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("addGridLines.oneSegmentOnly must be a boolean.");
                if (item.TryGetProperty("addMullion", out var am) && am.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("addGridLines.addMullion must be a boolean.");
                if (item.TryGetProperty("mullionTypeId", out _))
                    RequireIdOrRef(item, "mullionTypeId");
            }
            totalOps += count;
        }

        if (hasPanels)
        {
            if (panels.ValueKind != JsonValueKind.Array)
                throw Invalid("edit_curtain_grid replacePanels must be an array.");
            var count = 0;
            foreach (var item in panels.EnumerateArray())
            {
                if (++count > MaxPanelReplacements)
                    throw Invalid($"edit_curtain_grid supports at most {MaxPanelReplacements} replacePanels entries.");
                if (item.ValueKind != JsonValueKind.Object)
                    throw Invalid("Each replacePanels entry must be an object.");
                ValidateAllowed(item, ["panelId", "panelIndex", "targetTypeId", "targetFamilyName", "targetTypeName", "allowUnpinForOverride"]);
                if (item.TryGetProperty("allowUnpinForOverride", out var allowUnpin) &&
                    allowUnpin.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("replacePanels.allowUnpinForOverride must be a boolean.");

                var hasPanelId = item.TryGetProperty("panelId", out _);
                var hasPanelIdx = item.TryGetProperty("panelIndex", out var idxEl);
                if (hasPanelId == hasPanelIdx)
                    throw Invalid("replacePanels entry requires exactly one of panelId or panelIndex.");
                if (hasPanelId) RequireIdOrRef(item, "panelId");
                if (hasPanelIdx && (idxEl.ValueKind != JsonValueKind.Number || !idxEl.TryGetInt32(out var idx) || idx < 0))
                    throw Invalid("replacePanels.panelIndex must be a non-negative integer.");

                var hasTargetId = item.TryGetProperty("targetTypeId", out _);
                var hasTargetName = item.TryGetProperty("targetTypeName", out var tnEl);
                if (!hasTargetId && !hasTargetName)
                    throw Invalid("replacePanels entry requires targetTypeId or targetTypeName.");
                if (hasTargetId) RequireIdOrRef(item, "targetTypeId");
                if (hasTargetName && (tnEl.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(tnEl.GetString())))
                    throw Invalid("replacePanels.targetTypeName must be a nonblank string.");
                if (item.TryGetProperty("targetFamilyName", out var fnEl) && (fnEl.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(fnEl.GetString())))
                    throw Invalid("replacePanels.targetFamilyName must be a nonblank string.");
            }
            totalOps += count;
        }

        if (totalOps == 0)
            throw Invalid("edit_curtain_grid requires at least one non-empty grid or panel edit.");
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
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }
}
