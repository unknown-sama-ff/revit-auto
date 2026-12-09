using System.Text.Json;
namespace RevitAutoV27;

internal static class PlanLifetimePolicy
{
    public const int DefaultMinutes = 120;
    public const int MinMinutes = 15;
    public const int MaxMinutes = 480;
    public static DateTime Expires(DateTime now, int minutes = DefaultMinutes)
    {
        if (minutes < MinMinutes || minutes > MaxMinutes)
            throw new BridgeException("invalid_plan_lifetime", $"planLifetimeMinutes must be {MinMinutes}..{MaxMinutes}; document identity/revision checks are always required.");
        return now.AddMinutes(minutes);
    }
}

internal static class PlanLifecycle
{
    public static void ValidateConfirmation(ModelPlan plan, string documentIdentity, long revision, DateTime now)
    {
        if (plan.Status == "committed") return;
        if (plan.Status != "pending") throw new BridgeException("plan_not_pending", $"Plan is {plan.Status}.");
        if (now >= plan.ExpiresAtUtc) { plan.Status = "expired"; throw new BridgeException("plan_expired", "Plan expired. Re-preview."); }
        if (plan.DocumentIdentity != documentIdentity || plan.DocumentRevision != revision)
            throw new BridgeException("stale_plan", "The active project has changed since preview. Re-preview before modifying it.");
    }
}

internal sealed record IsolatedOperationGroup(string Key, (JsonElement Operation, int Index)[] Operations);
internal sealed record IsolatedGroupResult(string GroupKey, string Status, string? FailedOperationType = null,
    long? FailedElementId = null, string? ErrorCode = null, string? ErrorMessage = null);

internal static class PlanExecutionRules
{
    public const string Atomic = "atomic", GroupIsolated = "group_isolated";
    public static string Mode(JsonElement parameters)
    {
        if (!parameters.TryGetProperty("executionMode", out var raw)) return Atomic;
        if (raw.ValueKind == JsonValueKind.String && raw.GetString() is (Atomic or GroupIsolated))
            return raw.GetString()!;
        throw new BridgeException("invalid_execution_mode", "executionMode must be atomic or group_isolated.");
    }

    public static JsonElement StripMetadata(JsonElement operation) =>
        !operation.TryGetProperty("groupKey", out _) ? operation :
        JsonSerializer.SerializeToElement(operation.EnumerateObject().Where(p => p.Name != "groupKey")
            .ToDictionary(p => p.Name, p => p.Value, StringComparer.Ordinal), JsonDefaults.Options);

    public static IsolatedOperationGroup[] Groups(IReadOnlyList<JsonElement> operations, string mode)
    {
        var keys = operations.Select((op, i) =>
        {
            if (op.EnumerateObject().Count(p => p.Name == "groupKey") > 1)
                throw new BridgeException("invalid_group_key", "Duplicate groupKey.");
            if (!op.TryGetProperty("groupKey", out var raw)) return $"$ungrouped:{i + 1}";
            var key = raw.ValueKind == JsonValueKind.String ? raw.GetString() : null;
            if (key is null || key.Length is < 1 or > 80 || key != key.Trim() || key.StartsWith('$') || key.StartsWith('@') || key.Any(char.IsControl))
                throw new BridgeException("invalid_group_key", "groupKey must have 1..80 characters, with no surrounding whitespace, control characters, or reserved $/@ prefix.");
            return key;
        }).ToArray();
        if (mode == Atomic) return [];
        if (operations.Any(op => BimOperationRules.IsOperation(JsonDefaults.String(op, "operationType"))))
            throw new BridgeException("bim_requires_atomic", "BIM governance operations require atomic mode and exact plan approval.");
        if (operations.Any(op => JsonDefaults.String(op, "operationType") is "create_stair" or "generate_parametric_family" or "bind_shared_parameter"))
            throw new BridgeException("operation_requires_atomic", "Operations using special native edit scopes or external file/session effects require atomic mode.");
        var groups = operations.Select((op, i) => (Operation: op, Index: i + 1))
            .GroupBy(x => keys[x.Index - 1], StringComparer.Ordinal)
            .Select(g => new IsolatedOperationGroup(g.Key, g.ToArray())).ToArray();
        foreach (var group in groups)
        {
            var prior = new HashSet<string>(StringComparer.Ordinal);
            foreach (var (op, _) in group.Operations)
            {
                CheckLocalReferences(op, prior);
                foreach (var dep in JsonDefaults.Array(op, "dependencies"))
                    if (dep.ValueKind != JsonValueKind.String || !prior.Contains(dep.GetString()!))
                        throw new BridgeException("cross_group_reference", "A dependency must target an earlier operation in the same group.");
                if (JsonDefaults.String(op, "id") is { } id) prior.Add(id);
            }
        }
        return groups;
    }

    private static void CheckLocalReferences(JsonElement value, HashSet<string> prior)
    {
        if (value.ValueKind == JsonValueKind.String && value.GetString() is { } reference &&
            reference.StartsWith('@') && !prior.Contains(reference[1..]))
            throw new BridgeException("cross_group_reference", "An @operation reference must target an earlier operation in the same group.");
        if (value.ValueKind == JsonValueKind.Object)
            foreach (var property in value.EnumerateObject())
                CheckLocalReferences(property.Value, prior);
        if (value.ValueKind == JsonValueKind.Array)
            foreach (var child in value.EnumerateArray())
                CheckLocalReferences(child, prior);
    }

    public static IsolatedGroupResult[] ExecuteGroups(IReadOnlyList<IsolatedOperationGroup> groups,
        Func<IsolatedOperationGroup, IsolatedGroupResult> execute, CancellationToken cancellation)
    {
        var results = new List<IsolatedGroupResult>(groups.Count);
        foreach (var group in groups)
        {
            cancellation.ThrowIfCancellationRequested();
            results.Add(execute(group));
        }
        cancellation.ThrowIfCancellationRequested();
        return results.ToArray();
    }
}
