using System.Text.Json;
using System.Text.Json.Nodes;

namespace RevitAutoV27;

internal static class ElementIdentityGuardRules
{
    public const string Feature = "element-identity-guard-v1";

    private static readonly HashSet<string> GuardKeys = new(StringComparer.Ordinal)
    {
        "identity",
        "expectedUniqueId",
        "expectedUniqueIds",
        "expectedCategory",
        "expectedType"
    };

    private static readonly HashSet<string> NearGuardKeyMisspellings = new(StringComparer.OrdinalIgnoreCase)
    {
        "unique_id", "unique_ids", "expected_unique_id", "expected_unique_ids",
        "expected_category", "expected_type", "elementIdentities", "element_identities"
    };

    private static readonly HashSet<string> DeletingOperations = new(StringComparer.Ordinal)
    {
        "delete_element",
        "rollback_ai_batch",
        "purge_unused_elements",
        "split_multilayer_wall",
        "split_multilayer_floor",
        "split_floor_loops",
        "split_by_level",
        "rectangularize_walls"
    };

    private static readonly string[] DefaultSingleIdKeys =
    [
        "elementId", "targetId", "hostElementId", "wallId", "floorId",
        "viewId", "sheetId", "viewportId", "sourceElementId", "firstElementId"
    ];

    private static readonly string[] DefaultListIdKeys =
    [
        "elementIds", "ids", "viewIds", "sheetIds", "viewportIds", "roomIds", "wallIds", "floorIds"
    ];

    public sealed record ElementExpectation(
        string Key,
        long ElementId,
        string? ExpectedUniqueId,
        string? ExpectedCategory,
        string? ExpectedType);

    public sealed record ObservedElementIdentity(
        long ElementId,
        bool Exists,
        string? UniqueId,
        string? CategoryName,
        string? BuiltInCategoryName,
        string? TypeName,
        string? FamilyAndTypeName);

    public sealed record GuardInspection(
        string OperationType,
        bool IsDeletingOperation,
        bool HasExplicitGuard,
        ElementExpectation[] Expectations,
        long[] UnprotectedDeleteIds);

    public static bool IsDeletingOperation(string operationType) =>
        DeletingOperations.Contains(operationType)
        || operationType.Contains("delete", StringComparison.OrdinalIgnoreCase)
        || operationType.Contains("remove", StringComparison.OrdinalIgnoreCase)
        || operationType.Contains("purge", StringComparison.OrdinalIgnoreCase)
        || operationType.Contains("ungroup", StringComparison.OrdinalIgnoreCase);

    public static bool HasGuardProperty(JsonElement op)
    {
        if (op.ValueKind != JsonValueKind.Object) return false;
        foreach (var prop in op.EnumerateObject())
        {
            if (GuardKeys.Contains(prop.Name)) return true;
        }
        return false;
    }

    public static GuardInspection Parse(JsonElement op)
    {
        if (op.ValueKind != JsonValueKind.Object)
            throw new BridgeException("invalid_identity_guard", "Operation payload must be a JSON object.");

        var operationType = op.TryGetProperty("operationType", out var opProp) && opProp.ValueKind == JsonValueKind.String
            ? opProp.GetString()!
            : string.Empty;

        foreach (var prop in op.EnumerateObject())
        {
            if (!GuardKeys.Contains(prop.Name) && NearGuardKeyMisspellings.Contains(prop.Name))
            {
                throw new BridgeException(
                    "invalid_identity_guard",
                    $"Unknown identity guard field '{prop.Name}'. Use 'identity', 'expectedUniqueId', 'expectedUniqueIds', 'expectedCategory', or 'expectedType'.",
                    new { field = prop.Name });
            }
        }

        var isDeleting = IsDeletingOperation(operationType);
        var hasExplicit = HasGuardProperty(op);
        var expectations = new List<ElementExpectation>();
        var coveredKeys = new HashSet<string>(StringComparer.Ordinal);

        if (op.TryGetProperty("identity", out var identityMap))
        {
            if (identityMap.ValueKind != JsonValueKind.Object)
                throw new BridgeException("invalid_identity_guard", "'identity' must be a JSON object mapping id fields to uniqueId strings or expectation objects.");

            foreach (var entry in identityMap.EnumerateObject())
            {
                var key = entry.Name;
                if (!op.TryGetProperty(key, out var targetVal))
                    throw new BridgeException("invalid_identity_guard", $"Identity guard names '{key}', which is absent from the operation.", new { key });
                coveredKeys.Add(key);
                ParseKeyExpectation(key, targetVal, entry.Value, expectations);
            }
        }

        var hasBareSingle = op.TryGetProperty("expectedUniqueId", out var bareSingle);
        var hasBareList = op.TryGetProperty("expectedUniqueIds", out var bareList);
        var hasBareCat = op.TryGetProperty("expectedCategory", out var bareCat);
        var hasBareType = op.TryGetProperty("expectedType", out var bareType);

        if (hasBareSingle && hasBareList)
            throw new BridgeException("invalid_identity_guard", "Supply either 'expectedUniqueId' or 'expectedUniqueIds', not both.");

        string? catText = hasBareCat ? ReadNonBlankString(bareCat, "expectedCategory") : null;
        string? typeText = hasBareType ? ReadNonBlankString(bareType, "expectedType") : null;

        if (hasBareSingle || hasBareList || hasBareCat || hasBareType)
        {
            var singleKey = DefaultSingleIdKeys.FirstOrDefault(k => op.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number);
            var listKey = DefaultListIdKeys.FirstOrDefault(k => op.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Array);

            if (hasBareSingle)
            {
                var uid = ReadNonBlankString(bareSingle, "expectedUniqueId");
                if (singleKey is null)
                    throw new BridgeException("invalid_identity_guard", "'expectedUniqueId' requires a numeric element ID field on the operation (or use 'identity' map).");
                if (!coveredKeys.Add(singleKey))
                    throw new BridgeException("invalid_identity_guard", $"Identity for '{singleKey}' was declared in both 'identity' and 'expectedUniqueId'.");
                expectations.Add(new ElementExpectation(singleKey, ReadPositiveId(op.GetProperty(singleKey), singleKey), uid, catText, typeText));
            }
            else if (hasBareList)
            {
                if (listKey is null)
                    throw new BridgeException("invalid_identity_guard", "'expectedUniqueIds' requires an element ID array field on the operation (or use 'identity' map).");
                if (!coveredKeys.Add(listKey))
                    throw new BridgeException("invalid_identity_guard", $"Identity for '{listKey}' was declared in both 'identity' and 'expectedUniqueIds'.");
                var ids = ReadPositiveIdArray(op.GetProperty(listKey), listKey);
                var uids = ReadStringArray(bareList, "expectedUniqueIds");
                if (ids.Length != uids.Length)
                    throw new BridgeException("invalid_identity_guard", $"'expectedUniqueIds' length ({uids.Length}) must match '{listKey}' length ({ids.Length}).");
                for (var i = 0; i < ids.Length; i++)
                    expectations.Add(new ElementExpectation($"{listKey}[{i}]", ids[i], uids[i], catText, typeText));
            }
            else
            {
                if (singleKey is not null && coveredKeys.Add(singleKey))
                {
                    expectations.Add(new ElementExpectation(singleKey, ReadPositiveId(op.GetProperty(singleKey), singleKey), null, catText, typeText));
                }
                else if (listKey is not null && coveredKeys.Add(listKey))
                {
                    var ids = ReadPositiveIdArray(op.GetProperty(listKey), listKey);
                    for (var i = 0; i < ids.Length; i++)
                        expectations.Add(new ElementExpectation($"{listKey}[{i}]", ids[i], null, catText, typeText));
                }
                else
                {
                    throw new BridgeException("invalid_identity_guard", "Identity guard fields were provided without any numeric target element ID.");
                }
            }
        }

        var unprotectedDeleteIds = new List<long>();
        if (isDeleting)
        {
            foreach (var key in DefaultSingleIdKeys)
            {
                if (!coveredKeys.Contains(key) && op.TryGetProperty(key, out var val) && val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0)
                    unprotectedDeleteIds.Add(id);
            }
            foreach (var key in DefaultListIdKeys)
            {
                if (!coveredKeys.Contains(key) && op.TryGetProperty(key, out var val) && val.ValueKind == JsonValueKind.Array)
                {
                    foreach (var item in val.EnumerateArray())
                        if (item.ValueKind == JsonValueKind.Number && item.TryGetInt64(out var id) && id > 0)
                            unprotectedDeleteIds.Add(id);
                }
            }
        }

        return new GuardInspection(operationType, isDeleting, hasExplicit, expectations.ToArray(), unprotectedDeleteIds.ToArray());
    }

    public static void ValidateAgainstModel(
        GuardInspection inspection,
        bool isWorkshared,
        bool requireUniqueIdOnDelete,
        Func<long, ObservedElementIdentity> lookup)
    {
        if (inspection.IsDeletingOperation && (isWorkshared || requireUniqueIdOnDelete))
        {
            if (inspection.UnprotectedDeleteIds.Length > 0)
            {
                throw new BridgeException(
                    "workshared_unique_id_required",
                    isWorkshared
                        ? $"Deleting elements in a workshared model requires explicit UniqueId identity verification (missing for elementIds: {string.Join(", ", inspection.UnprotectedDeleteIds)})."
                        : $"Policy requires explicit UniqueId identity verification before deleting elements (missing for elementIds: {string.Join(", ", inspection.UnprotectedDeleteIds)}).",
                    new { operationType = inspection.OperationType, isWorkshared, missingElementIds = inspection.UnprotectedDeleteIds });
            }
        }

        foreach (var exp in inspection.Expectations)
        {
            if (string.IsNullOrWhiteSpace(exp.ExpectedUniqueId) && (inspection.IsDeletingOperation || isWorkshared))
            {
                throw new BridgeException(
                    "workshared_unique_id_required",
                    $"expectedCategory/expectedType alone cannot safely identify element {exp.ElementId} during {(inspection.IsDeletingOperation ? "deletion" : "workshared edits")}. Provide expectedUniqueId or identity.{exp.Key}.",
                    new { key = exp.Key, elementId = exp.ElementId, isWorkshared, isDeleting = inspection.IsDeletingOperation });
            }

            var actual = lookup(exp.ElementId);
            if (!actual.Exists)
            {
                throw new BridgeException(
                    "element_identity_mismatch",
                    $"Element {exp.ElementId} ({exp.Key}) no longer exists in the active document. Nothing was written.",
                    new { key = exp.Key, elementId = exp.ElementId, expectedUniqueId = exp.ExpectedUniqueId, writeStarted = false });
            }

            if (!string.IsNullOrWhiteSpace(exp.ExpectedUniqueId)
                && !string.Equals(actual.UniqueId, exp.ExpectedUniqueId, StringComparison.Ordinal))
            {
                throw new BridgeException(
                    "element_identity_mismatch",
                    $"ElementId {exp.ElementId} ({exp.Key}) now refers to a different element (expected UniqueId '{exp.ExpectedUniqueId}', found '{actual.UniqueId}'). A sync or edit may have renumbered IDs. Nothing was written.",
                    new
                    {
                        key = exp.Key,
                        elementId = exp.ElementId,
                        expectedUniqueId = exp.ExpectedUniqueId,
                        actualUniqueId = actual.UniqueId,
                        actualCategory = actual.CategoryName,
                        writeStarted = false
                    });
            }

            if (!string.IsNullOrWhiteSpace(exp.ExpectedCategory))
            {
                var catMatch = string.Equals(actual.CategoryName, exp.ExpectedCategory, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(actual.BuiltInCategoryName, exp.ExpectedCategory, StringComparison.OrdinalIgnoreCase);
                if (!catMatch)
                {
                    throw new BridgeException(
                        "element_identity_mismatch",
                        $"Element {exp.ElementId} ({exp.Key}) category mismatch: expected '{exp.ExpectedCategory}', found '{actual.CategoryName}' ({actual.BuiltInCategoryName}). Nothing was written.",
                        new
                        {
                            key = exp.Key,
                            elementId = exp.ElementId,
                            expectedCategory = exp.ExpectedCategory,
                            actualCategory = actual.CategoryName,
                            actualBuiltInCategory = actual.BuiltInCategoryName,
                            writeStarted = false
                        });
                }
            }

            if (!string.IsNullOrWhiteSpace(exp.ExpectedType))
            {
                var typeMatch = string.Equals(actual.TypeName, exp.ExpectedType, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(actual.FamilyAndTypeName, exp.ExpectedType, StringComparison.OrdinalIgnoreCase);
                if (!typeMatch)
                {
                    throw new BridgeException(
                        "element_identity_mismatch",
                        $"Element {exp.ElementId} ({exp.Key}) type mismatch: expected '{exp.ExpectedType}', found '{actual.FamilyAndTypeName ?? actual.TypeName}'. Nothing was written.",
                        new
                        {
                            key = exp.Key,
                            elementId = exp.ElementId,
                            expectedType = exp.ExpectedType,
                            actualType = actual.TypeName,
                            actualFamilyAndType = actual.FamilyAndTypeName,
                            writeStarted = false
                        });
                }
            }
        }
    }

    public static JsonElement StripGuardFields(JsonElement op)
    {
        if (!HasGuardProperty(op)) return op;
        var obj = new JsonObject();
        foreach (var prop in op.EnumerateObject())
        {
            if (GuardKeys.Contains(prop.Name)) continue;
            obj[prop.Name] = JsonNode.Parse(prop.Value.GetRawText());
        }
        using var doc = JsonDocument.Parse(obj.ToJsonString());
        return doc.RootElement.Clone();
    }

    private static void ParseKeyExpectation(string key, JsonElement targetVal, JsonElement spec, List<ElementExpectation> output)
    {
        if (targetVal.ValueKind == JsonValueKind.Number)
        {
            var id = ReadPositiveId(targetVal, key);
            output.Add(ParseSingleSpec(key, id, spec));
            return;
        }
        if (targetVal.ValueKind == JsonValueKind.Array)
        {
            var ids = ReadPositiveIdArray(targetVal, key);
            if (spec.ValueKind == JsonValueKind.Array)
            {
                var specs = spec.EnumerateArray().ToArray();
                if (specs.Length != ids.Length)
                    throw new BridgeException("invalid_identity_guard", $"identity.{key} array length ({specs.Length}) must match {key} length ({ids.Length}).");
                for (var i = 0; i < ids.Length; i++)
                    output.Add(ParseSingleSpec($"{key}[{i}]", ids[i], specs[i]));
                return;
            }
            if (spec.ValueKind == JsonValueKind.Object)
            {
                string[]? uids = spec.TryGetProperty("uniqueIds", out var uProp) ? ReadStringArray(uProp, $"identity.{key}.uniqueIds") : null;
                if (uids is not null && uids.Length != ids.Length)
                    throw new BridgeException("invalid_identity_guard", $"identity.{key}.uniqueIds length ({uids.Length}) must match {key} length ({ids.Length}).");
                var cat = spec.TryGetProperty("expectedCategory", out var cProp) ? ReadNonBlankString(cProp, $"identity.{key}.expectedCategory") : null;
                var type = spec.TryGetProperty("expectedType", out var tProp) ? ReadNonBlankString(tProp, $"identity.{key}.expectedType") : null;
                if (uids is null && cat is null && type is null)
                    throw new BridgeException("invalid_identity_guard", $"identity.{key} must specify uniqueIds, expectedCategory, or expectedType.");
                for (var i = 0; i < ids.Length; i++)
                    output.Add(new ElementExpectation($"{key}[{i}]", ids[i], uids?[i], cat, type));
                return;
            }
            throw new BridgeException("invalid_identity_guard", $"identity.{key} must be an array or expectation object for array ID field '{key}'.");
        }
        throw new BridgeException("invalid_identity_guard", $"Identity guard cannot verify deferred or non-numeric target '{key}'.");
    }

    private static ElementExpectation ParseSingleSpec(string key, long id, JsonElement spec)
    {
        if (spec.ValueKind == JsonValueKind.String)
            return new ElementExpectation(key, id, ReadNonBlankString(spec, $"identity.{key}"), null, null);
        if (spec.ValueKind == JsonValueKind.Object)
        {
            var uid = spec.TryGetProperty("uniqueId", out var uProp) ? ReadNonBlankString(uProp, $"identity.{key}.uniqueId") : null;
            var cat = spec.TryGetProperty("expectedCategory", out var cProp) ? ReadNonBlankString(cProp, $"identity.{key}.expectedCategory") : null;
            var type = spec.TryGetProperty("expectedType", out var tProp) ? ReadNonBlankString(tProp, $"identity.{key}.expectedType") : null;
            if (uid is null && cat is null && type is null)
                throw new BridgeException("invalid_identity_guard", $"identity.{key} must specify uniqueId, expectedCategory, or expectedType.");
            return new ElementExpectation(key, id, uid, cat, type);
        }
        throw new BridgeException("invalid_identity_guard", $"identity.{key} must be a uniqueId string or expectation object.");
    }

    private static long ReadPositiveId(JsonElement el, string field)
    {
        if (el.ValueKind != JsonValueKind.Number || !el.TryGetInt64(out var id) || id <= 0)
            throw new BridgeException("invalid_identity_guard", $"Field '{field}' must be a positive integer element ID when guarded by identity.");
        return id;
    }

    private static long[] ReadPositiveIdArray(JsonElement el, string field)
    {
        if (el.ValueKind != JsonValueKind.Array)
            throw new BridgeException("invalid_identity_guard", $"Field '{field}' must be an array of positive integer element IDs.");
        var list = new List<long>();
        foreach (var item in el.EnumerateArray())
            list.Add(ReadPositiveId(item, field));
        return list.ToArray();
    }

    private static string ReadNonBlankString(JsonElement el, string field)
    {
        if (el.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(el.GetString()))
            throw new BridgeException("invalid_identity_guard", $"Field '{field}' must be a non-empty string.");
        return el.GetString()!.Trim();
    }

    private static string[] ReadStringArray(JsonElement el, string field)
    {
        if (el.ValueKind != JsonValueKind.Array)
            throw new BridgeException("invalid_identity_guard", $"Field '{field}' must be an array of non-empty strings.");
        var list = new List<string>();
        foreach (var item in el.EnumerateArray())
            list.Add(ReadNonBlankString(item, field));
        return list.ToArray();
    }
}
