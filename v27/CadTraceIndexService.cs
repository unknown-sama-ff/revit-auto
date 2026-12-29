using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.ExtensibleStorage;

namespace RevitAutoV27;

// Read-only index service for R20 Slice #46: revit.cad.trace_index.
// Scans elements carrying RevitAutoCadTraceMetadata (cad_source_uid, cad_hash, cad_layer)
// to power CAD v1->v2 incremental Diff synchronization.
internal static class CadTraceIndexService
{
    private static readonly Guid DefaultCadTraceSchemaGuid = new("8b4d7c12-5e31-4a9b-9c2d-7e6f1a0b3c5d");
    private const int DefaultLimit = 2000;
    private const int MaxLimit = 10000;

    private static BridgeException Invalid(string message) => new("invalid_cad_trace_index_request", message);

    public static object Read(Document doc, JsonElement parameters)
    {
        var schemaGuid = DefaultCadTraceSchemaGuid;
        if (parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("schemaGuid", out var sgEl))
        {
            if (sgEl.ValueKind != JsonValueKind.String || !Guid.TryParse(sgEl.GetString(), out schemaGuid))
                throw Invalid("schemaGuid must be a valid GUID string.");
        }

        var limit = DefaultLimit;
        if (parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("limit", out var limEl))
        {
            if (limEl.ValueKind != JsonValueKind.Number || !limEl.TryGetInt32(out limit) || limit < 1 || limit > MaxLimit)
                throw Invalid($"limit must be an integer in [1, {MaxLimit}].");
        }

        BuiltInCategory? categoryFilter = null;
        if (parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("category", out var catEl))
        {
            var raw = catEl.ValueKind == JsonValueKind.String ? catEl.GetString() : null;
            if (string.IsNullOrWhiteSpace(raw) || !Enum.TryParse<BuiltInCategory>(raw, true, out var parsed))
                throw Invalid($"Unknown BuiltInCategory '{raw}'.");
            categoryFilter = parsed;
        }

        var schema = Schema.Lookup(schemaGuid);
        if (schema is null)
        {
            return new
            {
                schemaGuid = schemaGuid.ToString(),
                schemaRegistered = false,
                totalMatched = 0,
                truncated = false,
                items = Array.Empty<object>()
            };
        }

        using var collector = new FilteredElementCollector(doc).WhereElementIsNotElementType();
        if (categoryFilter.HasValue)
            collector.OfCategory(categoryFilter.Value);
        using var storageFilter = new ExtensibleStorageFilter(schemaGuid);
        collector.WherePasses(storageFilter);

        var items = new List<object>();
        var totalMatched = 0;
        var truncated = false;

        foreach (var el in collector)
        {
            var entity = el.GetEntity(schema);
            if (!entity.IsValid()) continue;

            IDictionary<string, string>? map = null;
            try { map = entity.Get<IDictionary<string, string>>("entries"); } catch { continue; }
            if (map is null || map.Count == 0) continue;

            totalMatched++;
            if (items.Count >= limit)
            {
                truncated = true;
                continue;
            }

            map.TryGetValue("cad_source_uid", out var uid);
            map.TryGetValue("cad_hash", out var hash);
            map.TryGetValue("cad_layer", out var layer);

            items.Add(new
            {
                elementId = el.Id.Value,
                uniqueId = el.UniqueId,
                category = el.Category?.BuiltInCategory.ToString() ?? "Unknown",
                categoryName = el.Category?.Name ?? string.Empty,
                name = el.Name,
                typeId = el.GetTypeId().Value,
                levelId = el.LevelId.Value,
                cadSourceUid = uid ?? string.Empty,
                cadHash = hash ?? string.Empty,
                cadLayer = layer ?? string.Empty,
                metadata = map
            });
        }

        return new
        {
            schemaGuid = schemaGuid.ToString(),
            schemaRegistered = true,
            totalMatched,
            returnedCount = items.Count,
            truncated,
            items
        };
    }
}
