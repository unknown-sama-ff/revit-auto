using System.Text.Json;

namespace RevitAutoV27;

internal static class WorksharedAndValidateRules
{
    public const string Feature = "validate-ids-and-workshared-v1";

    public static readonly string[] ExtendedOps =
    [
        "grade_toposolid_around_floors",
        "copy_slab_elevations",
        "ungroup_and_mark",
        "regroup_by_param"
    ];

    public static bool IsExtendedOp(string kind) => Array.IndexOf(ExtendedOps, kind) >= 0;

    public sealed record IdCheckInput(long ElementId, string? ExpectedUniqueId, string? ExpectedCategory);

    public sealed record IdValidationRow(
        long ElementId,
        string Status,
        bool Identifies,
        string? UniqueId,
        string? HolderUniqueId,
        long? CurrentId,
        string? CategoryName,
        string? Warning);

    public static IdCheckInput[] ParseValidateIds(JsonElement parameters)
    {
        if (parameters.ValueKind != JsonValueKind.Object || !parameters.TryGetProperty("items", out var itemsProp) || itemsProp.ValueKind != JsonValueKind.Array)
            throw new BridgeException("invalid_validate_ids", "items must be an array of 1..500 { elementId, expectedUniqueId?, expectedCategory? } objects.");

        var list = new List<IdCheckInput>();
        foreach (var item in itemsProp.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
                throw new BridgeException("invalid_validate_ids", "Each item must be an object.");
            var id = JsonDefaults.Int64(item, "elementId");
            if (id is not > 0)
                throw new BridgeException("invalid_validate_ids", "Each item requires a positive elementId.");
            var uid = JsonDefaults.String(item, "expectedUniqueId")?.Trim();
            var cat = JsonDefaults.String(item, "expectedCategory")?.Trim();
            list.Add(new IdCheckInput(id.Value, string.IsNullOrEmpty(uid) ? null : uid, string.IsNullOrEmpty(cat) ? null : cat));
        }
        if (list.Count is 0 or > 500)
            throw new BridgeException("invalid_validate_ids", "items must contain 1..500 entries.");
        return list.ToArray();
    }

    // Anti-swap security invariant (inspired by Horizun ValidateIds):
    // When caller did NOT send expectedUniqueId, NEVER return `UniqueId` as an identity!
    // Return `HolderUniqueId` + `Identifies=false` + warning so an agent cannot blindly
    // resend the swapped occupant's UniqueId after a workshared sync.
    public static IdValidationRow EvaluateIdCheck(
        IdCheckInput input,
        bool idExists,
        string? holderUniqueId,
        string? holderCategory,
        string? holderBuiltInCategory,
        long? relocatedIdForExpectedUniqueId)
    {
        if (!string.IsNullOrEmpty(input.ExpectedUniqueId))
        {
            if (idExists && string.Equals(holderUniqueId, input.ExpectedUniqueId, StringComparison.Ordinal))
            {
                return new IdValidationRow(input.ElementId, "match", true, holderUniqueId, null, input.ElementId, holderCategory, null);
            }
            if (relocatedIdForExpectedUniqueId.HasValue)
            {
                return new IdValidationRow(
                    input.ElementId,
                    "renumbered",
                    true,
                    input.ExpectedUniqueId,
                    idExists ? holderUniqueId : null,
                    relocatedIdForExpectedUniqueId.Value,
                    holderCategory,
                    idExists ? "ElementId now holds a different element; use currentId." : "Element was renumbered to currentId.");
            }
            if (idExists)
            {
                return new IdValidationRow(
                    input.ElementId,
                    "reassigned",
                    false,
                    null,
                    holderUniqueId,
                    null,
                    holderCategory,
                    "ElementId now belongs to a different element (holderUniqueId) and expectedUniqueId no longer exists.");
            }
            return new IdValidationRow(input.ElementId, "missing", false, null, null, null, null, "Element no longer exists.");
        }

        if (!idExists)
            return new IdValidationRow(input.ElementId, "missing", false, null, null, null, null, "Element does not exist.");

        var catMatches = string.IsNullOrEmpty(input.ExpectedCategory)
            || string.Equals(holderCategory, input.ExpectedCategory, StringComparison.OrdinalIgnoreCase)
            || string.Equals(holderBuiltInCategory, input.ExpectedCategory, StringComparison.OrdinalIgnoreCase);

        var status = string.IsNullOrEmpty(input.ExpectedCategory) ? "no_expectation" : (catMatches ? "category_match_only" : "category_mismatch");
        return new IdValidationRow(
            input.ElementId,
            status,
            Identifies: false,
            UniqueId: null,
            HolderUniqueId: holderUniqueId,
            CurrentId: null,
            CategoryName: holderCategory,
            Warning: "id_not_revalidated_without_unique_id: holderUniqueId identifies the current occupant only, never proves identity across a sync.");
    }

    public static void ValidateExtendedOp(string kind, JsonElement op)
    {
        switch (kind)
        {
            case "grade_toposolid_around_floors":
                if (JsonDefaults.Int64(op, "toposolidId") is not > 0)
                    throw new BridgeException("invalid_operation", "grade_toposolid_around_floors requires positive toposolidId.");
                var fls = JsonDefaults.Array(op, "floorIds").ToArray();
                if (fls.Length is 0 or > 50)
                    throw new BridgeException("invalid_operation", "grade_toposolid_around_floors requires 1..50 floorIds.");
                break;
            case "copy_slab_elevations":
                if (JsonDefaults.Int64(op, "sourceFloorId") is not > 0 || JsonDefaults.Int64(op, "targetFloorId") is not > 0)
                    throw new BridgeException("invalid_operation", "copy_slab_elevations requires positive sourceFloorId and targetFloorId.");
                break;
            case "ungroup_and_mark":
                var gIds = JsonDefaults.Array(op, "groupIds").ToArray();
                if (gIds.Length is 0 or > 100)
                    throw new BridgeException("invalid_operation", "ungroup_and_mark requires 1..100 groupIds.");
                break;
            case "regroup_by_param":
                var eIds = JsonDefaults.Array(op, "elementIds").ToArray();
                if (eIds.Length is 0 or > 500)
                    throw new BridgeException("invalid_operation", "regroup_by_param requires 1..500 elementIds.");
                if (string.IsNullOrWhiteSpace(JsonDefaults.String(op, "parameter")))
                    throw new BridgeException("invalid_operation", "regroup_by_param requires parameter name.");
                break;
            default:
                throw new BridgeException("invalid_operation", $"Unsupported extended operation '{kind}'.");
        }
    }
}
