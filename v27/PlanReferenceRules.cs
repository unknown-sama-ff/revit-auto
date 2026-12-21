using System.Buffers;
using System.Globalization;
using System.Text.Json;

namespace RevitAutoV27;

// A structured reference is always an exact singleton object. Never interpret user text
// or follow a JSON property path into a native object, a verifier or a readback binding.
internal static class PlanReferenceRules
{
    internal const int MaxIndex = 9999, MaxDepth = 12;
    internal readonly record struct Reference(string Step, string Output, int Index = 0);
    private static readonly HashSet<string> EvidenceKeys = new(StringComparer.Ordinal)
    {
        "elementId", "viewId", "sheetId", "viewportId", "typeId", "roomId", "levelId",
        "materialId", "fittingId", "scheduleId"
    };

    // Explicit element positions; not a suffix wildcard (e.g. a connector ID is local
    // to its owner, a category can be negative, and workset IDs are not ElementIds).
    private static readonly HashSet<string> ElementFields = new(EvidenceKeys, StringComparer.Ordinal)
    {
        "sourceTypeId", "sourceMaterialId", "sourceElementId", "targetElementId", "sourceViewId",
        "familyId", "symbolId", "wallId", "wallTypeId", "floorTypeId", "ceilingTypeId",
        "beamTypeId", "baseLevelId", "topLevelId", "baseEquipmentId", "hostElementId",
        "hostId", "ownerId", "firstElementId", "secondElementId", "thirdElementId", "fourthElementId",
        "pipeId", "pipeTypeId", "systemTypeId", "ductId", "ductTypeId", "cableTrayId",
        "cableTrayTypeId", "wireTypeId", "conduitTypeId", "insulationTypeId", "mepCurveId",
        "viewFamilyTypeId", "parentViewId", "referenceViewId", "viewportTypeId", "titleBlockId",
        "tagTypeId", "dimensionTypeId", "textTypeId", "panelId", "filterId", "phaseId",
        "roofTypeId", "railingTypeId", "roofId", "stairId", "stairTypeId"
    };
    private static BridgeException Invalid(string reason) => new("invalid_plan_reference", reason);
    private static BridgeException Unresolved(Reference r) =>
        new("unresolved_plan_reference", "No positive ElementId at the requested step output.",
            new { stepId = r.Step, output = r.Output, index = r.Index });

    internal static Reference Parse(string text)
    {
        var dot = text.IndexOf('.');
        if (dot is < 1 or > 80 || text.Length > 120 ||
            text[..dot].Any(c => !char.IsLetterOrDigit(c) && c != '_' && c != '-'))
            throw Invalid("Use a 1..80 character step id (letters, digits, underscore or hyphen) and one output selector.");
        var step = text[..dot];
        var path = text[(dot + 1)..];
        if (path == "elementId") return new(step, path);
        if (path.StartsWith("evidence.", StringComparison.Ordinal) && EvidenceKeys.Contains(path[9..]))
            return new(step, path);
        if ((path.StartsWith("created[", StringComparison.Ordinal) || path.StartsWith("changed[", StringComparison.Ordinal))
            && path.EndsWith(']'))
        {
            var digits = path.AsSpan(8, path.Length - 9);
            if (digits.Length is >= 1 and <= 4 && (digits.Length == 1 || digits[0] != '0') &&
                digits.IndexOfAnyExceptInRange('0', '9') < 0 &&
                int.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out var index) && index <= MaxIndex)
                return new(step, path[..7], index);
        }
        throw Invalid("Expected elementId, created[0..9999], changed[0..9999] or an allowlisted scalar evidence ID.");
    }

    // One instance per ModelExecutor, hence one lifetime per atomic or isolated group.
    internal sealed class Outputs
    {
        private sealed record Snapshot(long[] Created, long[] Changed, IReadOnlyDictionary<string,long> Evidence);
        private readonly Dictionary<string, Snapshot> prior = new(StringComparer.Ordinal);

        internal void Record(string step, OperationReceipt receipt)
        {
            var ids = new Dictionary<string,long>(StringComparer.Ordinal);
            if (receipt.Evidence is not null)
            {
                var data = receipt.Evidence is JsonElement raw ? raw : JsonSerializer.SerializeToElement(receipt.Evidence, JsonDefaults.Options);
                if (data.ValueKind == JsonValueKind.Object)
                {
                    var seen = new HashSet<string>(StringComparer.Ordinal);
                    foreach (var p in data.EnumerateObject())
                    {
                        if (!EvidenceKeys.Contains(p.Name)) continue;
                        if (!seen.Add(p.Name)) { ids.Remove(p.Name); continue; }
                        if (p.Value.ValueKind == JsonValueKind.Number && p.Value.TryGetInt64(out var id) && id > 0)
                            ids.Add(p.Name, id);
                    }
                }
            }
            var output = new Snapshot(receipt.Created.Take(MaxIndex + 1).ToArray(), receipt.Changed.Take(MaxIndex + 1).ToArray(), ids);
            if (!prior.TryAdd(step, output)) throw Invalid("Cannot replace a named step receipt.");
        }

        private long Read(Reference r)
        {
            if (!prior.TryGetValue(r.Step, out var s)) throw Unresolved(r);
            var n = r.Output switch
            {
                "elementId" => s.Created.Length > 0 ? s.Created[0] : s.Changed.Length == 1 ? s.Changed[0] : 0,
                "created" => s.Created.ElementAtOrDefault(r.Index),
                "changed" => s.Changed.ElementAtOrDefault(r.Index),
                _ => s.Evidence.GetValueOrDefault(r.Output[9..])
            };
            return n > 0 ? n : throw Unresolved(r);
        }

        internal JsonElement Resolve(JsonElement operation, Func<long,bool>? stillExists = null) =>
            Rewrite(operation, r =>
            {
                var id = Read(r);
                if (stillExists is not null && !stillExists(id)) throw Unresolved(r);
                return id;
            }, null);
    }

    internal static bool IsReference(JsonElement value) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty("$ref", out _);

    // Existing schemas still validate a deferred @alias, including connector reservations
    // and type restrictions. This projection is never saved in the plan or executed.
    internal static JsonElement Preview(JsonElement operation) => Rewrite(operation, null, null);

    internal static List<JsonElement> ValidateOrder(IReadOnlyList<JsonElement> operations, string executionMode)
    {
        var groups = new Dictionary<string, string?>(StringComparer.Ordinal);
        var projected = new List<JsonElement>(operations.Count);
        foreach (var op in operations)
        {
            var group = JsonDefaults.String(op, "groupKey");
            projected.Add(Rewrite(op, null, r =>
            {
                if (!groups.TryGetValue(r.Step, out var priorGroup))
                    throw Invalid("A structured reference must point to a named earlier operation.");
                if (executionMode == PlanExecutionRules.GroupIsolated && (group is null || group != priorGroup))
                    throw new BridgeException("cross_group_reference", "A structured reference cannot cross isolated transaction groups.");
            }));
            if (JsonDefaults.String(op, "id") is { } key && !groups.TryAdd(key, group))
                throw new BridgeException("invalid_operation_id", "Duplicate operation id.");
        }
        return projected;
    }

    internal static bool ContainsReference(JsonElement node)
    {
        var pending = new Stack<JsonElement>();
        pending.Push(node);
        while (pending.TryPop(out var item))
        {
            if (item.ValueKind == JsonValueKind.Object)
            {
                foreach (var p in item.EnumerateObject())
                {
                    if (p.NameEquals("$ref")) return true;
                    if (p.Value.ValueKind is JsonValueKind.Object or JsonValueKind.Array) pending.Push(p.Value);
                }
            }
            else if (item.ValueKind == JsonValueKind.Array)
                foreach (var child in item.EnumerateArray())
                    if (child.ValueKind is JsonValueKind.Object or JsonValueKind.Array) pending.Push(child);
        }
        return false;
    }

    private enum Slot { None, Id, IdList, Parameters, Literal }

    private static JsonElement Rewrite(JsonElement op, Func<Reference,long>? read, Action<Reference>? check)
    {
        if (!ContainsReference(op)) return op;
        var kind = JsonDefaults.String(op, "operationType");
        if (kind == "delete_element" || BimOperationRules.IsOperation(kind))
            throw Invalid("This operation must use explicit, reviewed IDs.");
        var buffer = new ArrayBufferWriter<byte>();
        using var writer = new Utf8JsonWriter(buffer);
        void Write(JsonElement node, int depth, Slot slot)
        {
            if (depth > MaxDepth) throw Invalid("Reference scan depth exceeds 12.");
            if (node.ValueKind == JsonValueKind.Object)
            {
                if (node.TryGetProperty("$ref", out var token))
                {
                    if (slot != Slot.Id || token.ValueKind != JsonValueKind.String || node.EnumerateObject().Count() != 1)
                        throw Invalid("Use exactly one $ref string in an ElementId position.");
                    var r = Parse(token.GetString()!);
                    check?.Invoke(r);
                    if (read is null) writer.WriteStringValue("@" + r.Step);
                    else writer.WriteNumberValue(read(r));
                    return;
                }
                writer.WriteStartObject();
                var keys = new HashSet<string>(StringComparer.Ordinal);
                foreach (var p in node.EnumerateObject())
                {
                    if (!keys.Add(p.Name)) throw Invalid("Duplicate field in an operation using structured references.");
                    writer.WritePropertyName(p.Name);
                    var child = slot switch
                    {
                        Slot.Literal => Slot.Literal,
                        _ when p.Name is "batchId" or "worksetId" or "expectedCategoryId" or "connectorId" ||
                               p.Name.EndsWith("ConnectorId", StringComparison.Ordinal) => Slot.Literal,
                        Slot.Parameters => IsReference(p.Value) ? Slot.Id : Slot.Literal,
                        _ when depth == 0 && kind == "set_parameter" && p.Name == "value" => IsReference(p.Value) ? Slot.Id : Slot.Literal,
                        _ when depth == 0 && p.Name == "parameters" => Slot.Parameters,
                        _ when ElementFields.Contains(p.Name) => Slot.Id,
                        _ when p.Name.EndsWith("Ids", StringComparison.Ordinal) && ElementFields.Contains(p.Name[..^1]) => Slot.IdList,
                        _ when p.Name is "value" or "parameters" or "metadata" or "dependencies" or "id" or "groupKey" => Slot.Literal,
                        _ => Slot.None
                    };
                    Write(p.Value, depth + 1, child);
                }
                writer.WriteEndObject();
            }
            else if (node.ValueKind == JsonValueKind.Array)
            {
                writer.WriteStartArray();
                foreach (var item in node.EnumerateArray())
                    Write(item, depth + 1, slot == Slot.IdList ? Slot.Id : slot == Slot.None ? Slot.None : Slot.Literal);
                writer.WriteEndArray();
            }
            else node.WriteTo(writer);
        }
        Write(op, 0, Slot.None);
        writer.Flush();
        using var result = JsonDocument.Parse(buffer.WrittenMemory);
        return result.RootElement.Clone();
    }
}
