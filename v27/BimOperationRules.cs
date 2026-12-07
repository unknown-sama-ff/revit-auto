using System.Text.Json;

namespace RevitAutoV27;

internal static class BimOperationRules
{
    internal static readonly Dictionary<string,string> Fields = new(StringComparer.Ordinal)
    {
        ["batch_rename_elements"]="elementIds find replace prefix suffix renumber",
        ["align_viewports"]="sheetId viewportIds referenceViewportId targetXmm targetYmm anchor axis",
        ["delete_unplaced_views"]="viewIds whitelistViewIds",
        ["wipe_empty_tags"]="tagIds",
        ["tag_elements_batch"]="viewId elementIds category tagTypeId",
        ["duplicate_view"]="viewId name mode",
        ["duplicate_schedule"]="scheduleId name",
        ["delete_schedule"]="scheduleId",
        ["create_revision"]="description revisionDate issuedBy issuedTo",
        ["create_array"]="viewId elementId mode count grouped total vectorMm centerMm axis angleDegrees",
        ["cleanup_cad_links"]="elementIds",
        ["override_element_graphics"]="viewId elementIds parameterName groups projectionFillColor cutFillColor projectionLineColor cutLineColor transparency clearOverrides",
        ["manage_selection_filter"]="action name elementIds",
        ["transfer_parameters"]="pairs mappings",
        ["create_workset"]="name",
        ["rename_workset"]="worksetId name",
        ["set_active_workset"]="worksetId",
        ["set_element_workset"]="worksetId elementIds",
        ["delete_workset"]="worksetId"
    };
    internal static bool IsOperation(string? name) => name is not null && Fields.ContainsKey(name);
    internal static bool IsDrawing(string name) => name is "batch_rename_elements" or "align_viewports" or "delete_unplaced_views" or "wipe_empty_tags" or "tag_elements_batch" or "duplicate_view" or "duplicate_schedule" or "delete_schedule" or "create_revision" or "create_array";
    internal static bool IsWorkset(string name) => name is "create_workset" or "rename_workset" or "set_active_workset" or "set_element_workset" or "delete_workset";

    internal static void Validate(JsonElement op, string name)
    {
        var allowed = Fields[name].Split(' ').Concat(new[] { "operationType", "id", "dependencies" }).ToHashSet(StringComparer.Ordinal);
        foreach (var p in op.EnumerateObject())
        {
            if (!allowed.Remove(p.Name)) throw Invalid($"Unexpected or duplicate field for {name}: {p.Name}.");
            if (p.Name == "worksetId") { _ = BimWorksetsRules.WorksetId(op); continue; }
            if (p.Name == "axis") continue;
            if (p.Name.EndsWith("Ids", StringComparison.Ordinal)) _ = Ids(op, p.Name, p.Name == "whitelistViewIds" || (name == "manage_selection_filter" && p.Name == "elementIds"));
            else if (p.Name.EndsWith("Id", StringComparison.Ordinal)) _ = PositiveId(p.Value, p.Name);
        }
    }

    internal static long PositiveId(JsonElement value, string field)
    {
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var id) || id <= 0 || id > 9007199254740991)
            throw Invalid($"{field} requires an explicit positive native integer ID.");
        return id;
    }
    internal static long[] Ids(JsonElement op, string field, bool allowEmpty = false)
    {
        if (!op.TryGetProperty(field, out var arr) || arr.ValueKind != JsonValueKind.Array ||
            arr.GetArrayLength() > 500 || (!allowEmpty && arr.GetArrayLength() == 0))
            throw Invalid($"{field} requires a bounded list of native IDs (maximum 500).");
        var ids = arr.EnumerateArray().Select(v => PositiveId(v,field)).ToArray();
        if (ids.Distinct().Count() != ids.Length) throw Invalid($"{field} contains duplicate IDs.");
        return ids;
    }
    internal static BridgeException Invalid(string message) => new("invalid_bim_operation", message);
}
