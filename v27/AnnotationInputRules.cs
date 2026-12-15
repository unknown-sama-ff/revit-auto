using System.Text.Json;

namespace RevitAutoV27;

internal static class AnnotationInputRules
{
    private static readonly HashSet<string> TagFields = new(StringComparer.Ordinal)
    { "operationType", "id", "dependencies", "parameters", "mark", "elementId", "viewId", "tagTypeId", "xMm", "yMm", "zMm", "leader", "reviewedMepLeader" };
    private static readonly HashSet<string> DimensionFields = new(StringComparer.Ordinal)
    { "operationType", "id", "dependencies", "parameters", "mark", "viewId", "dimensionTypeId", "start", "end", "references" };
    private static BridgeException Invalid(string message) => new("invalid_annotation_input", message);

    internal static void Validate(JsonElement op)
    {
        var kind = JsonDefaults.String(op, "operationType");
        var allowed = kind == "create_tag" ? TagFields : DimensionFields;
        if (op.EnumerateObject().Any(property => !allowed.Contains(property.Name)))
            throw Invalid("Annotation operation has unsupported fields; use its documented case-sensitive fields.");
        var typeField = kind == "create_tag" ? "tagTypeId" : "dimensionTypeId";
        if (op.TryGetProperty(typeField, out var type) &&
            !(type.ValueKind == JsonValueKind.Number && type.TryGetInt64(out var id) && id > 0) &&
            !(type.ValueKind == JsonValueKind.String && type.GetString() is { Length: > 1 } reference && reference[0] == '@'))
            throw Invalid("An optional annotation type must be a positive id or a prior @reference when supplied.");
        if(kind=="create_tag" && op.TryGetProperty("reviewedMepLeader",out var request)){
            if(request.ValueKind!=JsonValueKind.Object) throw Invalid("Invalid reviewed MEP leader.");
            var bent=request.TryGetProperty("elbowMm",out var elbow);
            if(bent && (elbow.ValueKind!=JsonValueKind.Object || elbow.EnumerateObject().Count()!=3 ||
               new[]{"xMm","yMm","zMm"}.Any(key=>!elbow.TryGetProperty(key,out var p) || p.ValueKind!=JsonValueKind.Number ||
                   !p.TryGetDouble(out var v) || !double.IsFinite(v) || Math.Abs(v)>1e7)))
                throw Invalid("Invalid reviewed leader elbow.");
            if(request.EnumerateObject().Count()!=(bent?3:2) || !JsonDefaults.Bool(op,"leader") ||
               !JsonDefaults.Has(op,"tagTypeId") || !request.TryGetProperty("sizeText",out var size) || !request.TryGetProperty("elevationText",out var elev) ||
               size.ValueKind!=JsonValueKind.String || elev.ValueKind!=JsonValueKind.String || size.GetString() is not {Length:>1 and <=50} s ||
               elev.GetString() is not {Length:>1 and <=50} z || string.IsNullOrWhiteSpace(s) || string.IsNullOrWhiteSpace(z) ||
               s.Contains(z,StringComparison.Ordinal) || z.Contains(s,StringComparison.Ordinal) ||
               s.Any(char.IsControl) || z.Any(char.IsControl))throw Invalid("Native MEP leader requires a reviewed type and two separate size/elevation tokens.");
        }
        if (kind != "create_dimension") return;
        if (!op.TryGetProperty("references", out var references) || references.ValueKind != JsonValueKind.Array ||
            references.GetArrayLength() < 2 || references.GetArrayLength() > DimensionCreationReadbackRules.MaxReferences)
            throw Invalid("Dimension references require 2..128 distinct nonblank stable-reference strings.");
        var known = new HashSet<string>(StringComparer.Ordinal);
        foreach (var value in references.EnumerateArray())
            if (value.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(value.GetString()) ||
                value.GetString()!.Length > DimensionCreationReadbackRules.MaxStableReferenceLength || !known.Add(value.GetString()!))
                throw Invalid("Dimension references require distinct nonblank stable-reference strings of at most 4096 characters.");
    }
}
