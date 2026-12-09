using System.Text.Json;

namespace RevitAutoV27;

internal sealed record ConfigurePipeTypeInput(JsonElement PipeTypeId, long? SegmentId, string? SegmentName,
    long? SourceSegmentId, long? MaterialId, long? ScheduleTypeId, string? NewSegmentName);

internal static class ConfigurePipeTypeRules
{
    private static BridgeException Invalid(string message) => new("invalid_pipe_type_config", message);

    public static ConfigurePipeTypeInput Parse(JsonElement op)
    {
        var fields = new HashSet<string>(StringComparer.Ordinal) { "operationType", "id", "dependencies", "pipeTypeId",
            "segmentId", "segmentName", "sourceSegmentId", "materialId", "scheduleTypeId", "newSegmentName" };
        foreach (var property in op.EnumerateObject())
            if (!fields.Remove(property.Name)) throw Invalid($"Unknown or duplicate pipe type field: {property.Name}.");
        var type = JsonDefaults.Get(op, "pipeTypeId");
        if (!(type.ValueKind == JsonValueKind.Number && type.TryGetInt64(out var id) && id > 0)
            && !(type.ValueKind == JsonValueKind.String && type.GetString() is { Length: > 1 and <= 81 } alias
                && alias.StartsWith('@') && !string.IsNullOrWhiteSpace(alias[1..]) && alias == alias.Trim()))
            throw Invalid("pipeTypeId must be a positive native ID or an earlier @operation id.");
        long? Positive(string field)
        {
            if (!op.TryGetProperty(field, out var value)) return null;
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var n) || n <= 0)
                throw Invalid($"{field} must be a positive existing native element ID.");
            return n;
        }
        string? Name(string field)
        {
            if (!op.TryGetProperty(field, out var value)) return null;
            if (value.ValueKind != JsonValueKind.String || value.GetString() is not { Length: > 0 and <= 255 } s
                || s != s.Trim() || s.Any(char.IsControl))
                throw Invalid($"{field} must be the exact nonblank native segment name.");
            return s;
        }
        var segmentId = Positive("segmentId");
        var name = Name("segmentName");
        var source = Positive("sourceSegmentId");
        var material = Positive("materialId");
        var schedule = Positive("scheduleTypeId");
        var newName = Name("newSegmentName");
        var clone = source.HasValue || material.HasValue || schedule.HasValue || newName is not null;
        if ((segmentId.HasValue ? 1 : 0) + (name is null ? 0 : 1) + (clone ? 1 : 0) != 1
            || (clone && (source is null || material is null || schedule is null || newName is null)))
            throw Invalid("Specify exactly segmentId, exact segmentName, or all four clone fields.");
        return new(type, segmentId, name, source, material, schedule, newName);
    }
}

