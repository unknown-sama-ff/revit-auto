using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #38:
// create_spot_annotation, configure_color_fill_scheme, create_revision_cloud, configure_schedule_formatting.
internal static class DocumentationAdvancedRules
{
    public static readonly string[] SpotKinds = ["elevation", "coordinate", "slope"];
    public static readonly string[] ColorSchemeCategories = ["OST_Rooms", "OST_MEPSpaces", "OST_Areas"];
    public static readonly string[] ScheduleFilterTypes = ["Equal", "NotEqual", "GreaterThan", "LessThan", "Contains", "BeginsWith", "HasValue", "HasNoValue"];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "create_spot_annotation":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "kind", "viewId", "hostElementId", "origin", "bend", "end", "hasLeader"]);
                var kind = JsonDefaults.String(op, "kind");
                if (kind is null || !SpotKinds.Contains(kind, StringComparer.Ordinal))
                    throw Invalid("create_spot_annotation kind must be 'elevation' or 'slope'.");
                RequireIdOrRef(op, "viewId");
                RequireIdOrRef(op, "hostElementId");
                RequirePoint(op, "origin");
                if (op.TryGetProperty("bend", out _)) RequirePoint(op, "bend");
                if (op.TryGetProperty("end", out _)) RequirePoint(op, "end");
                if (op.TryGetProperty("hasLeader", out var hl) && hl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("create_spot_annotation hasLeader must be a boolean.");
                break;

            case "configure_color_fill_scheme":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "viewId", "category", "schemeName", "entries"]);
                RequireIdOrRef(op, "viewId");
                var cat = JsonDefaults.String(op, "category");
                if (cat is null || !ColorSchemeCategories.Contains(cat, StringComparer.Ordinal))
                    throw Invalid($"configure_color_fill_scheme category must be one of: {string.Join(", ", ColorSchemeCategories)}.");
                if (op.TryGetProperty("schemeName", out var sn) && (sn.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(sn.GetString())))
                    throw Invalid("configure_color_fill_scheme schemeName must be a nonblank string.");
                if (op.TryGetProperty("entries", out var entries))
                {
                    if (entries.ValueKind != JsonValueKind.Array) throw Invalid("entries must be an array.");
                    foreach (var entry in entries.EnumerateArray())
                    {
                        if (entry.ValueKind != JsonValueKind.Object) throw Invalid("entries items must be objects.");
                        if (string.IsNullOrWhiteSpace(JsonDefaults.String(entry, "value")))
                            throw Invalid("entries item requires nonblank value.");
                        if (!entry.TryGetProperty("color", out var col) || col.ValueKind != JsonValueKind.Object)
                            throw Invalid("entries item requires color {r,g,b}.");
                        ValidateByte(col, "r"); ValidateByte(col, "g"); ValidateByte(col, "b");
                    }
                }
                break;

            case "create_revision_cloud":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "viewId", "revisionId", "boundary", "comments"]);
                RequireIdOrRef(op, "viewId");
                if (op.TryGetProperty("revisionId", out _)) RequireIdOrRef(op, "revisionId");
                if (!op.TryGetProperty("boundary", out var bnd) || bnd.ValueKind != JsonValueKind.Array)
                    throw Invalid("create_revision_cloud requires a boundary array of 3+ points.");
                var ptCount = 0;
                foreach (var p in bnd.EnumerateArray())
                {
                    if (p.ValueKind != JsonValueKind.Object) throw Invalid("boundary points must be objects.");
                    PlanRules.Number(p, "xMm"); PlanRules.Number(p, "yMm");
                    ptCount++;
                }
                if (ptCount < 3) throw Invalid("create_revision_cloud boundary requires at least 3 points.");
                if (op.TryGetProperty("comments", out var cm) && cm.ValueKind != JsonValueKind.String)
                    throw Invalid("create_revision_cloud comments must be a string.");
                break;

            case "configure_schedule_formatting":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "scheduleId", "filters", "sortGroups", "showGrandTotal", "showGrandTotalCount", "itemizeEveryInstance", "calculateTotalsFields"]);
                RequireIdOrRef(op, "scheduleId");
                if (op.TryGetProperty("filters", out var filters))
                {
                    if (filters.ValueKind != JsonValueKind.Array) throw Invalid("filters must be an array.");
                    foreach (var f in filters.EnumerateArray())
                    {
                        if (string.IsNullOrWhiteSpace(JsonDefaults.String(f, "fieldName")))
                            throw Invalid("filters item requires fieldName.");
                        var ft = JsonDefaults.String(f, "filterType");
                        if (ft is null || !ScheduleFilterTypes.Contains(ft, StringComparer.Ordinal))
                            throw Invalid($"Invalid schedule filterType '{ft}'.");
                    }
                }
                if (op.TryGetProperty("sortGroups", out var sgs))
                {
                    if (sgs.ValueKind != JsonValueKind.Array) throw Invalid("sortGroups must be an array.");
                    foreach (var sg in sgs.EnumerateArray())
                    {
                        if (string.IsNullOrWhiteSpace(JsonDefaults.String(sg, "fieldName")))
                            throw Invalid("sortGroups item requires fieldName.");
                    }
                }
                if (op.TryGetProperty("calculateTotalsFields", out var ctf))
                {
                    if (ctf.ValueKind != JsonValueKind.Array) throw Invalid("calculateTotalsFields must be an array.");
                    foreach (var item in ctf.EnumerateArray())
                        if (item.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(item.GetString()))
                            throw Invalid("calculateTotalsFields entries must be nonblank strings.");
                }
                break;

            default:
                throw Invalid($"Unsupported advanced documentation operation '{type}'.");
        }
    }

    private static void RequirePoint(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var pt) || pt.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} must be an object with xMm, yMm.");
        PlanRules.Number(pt, "xMm");
        PlanRules.Number(pt, "yMm");
        if (pt.TryGetProperty("zMm", out _)) PlanRules.Number(pt, "zMm");
    }

    private static void ValidateByte(JsonElement obj, string field)
    {
        if (!obj.TryGetProperty(field, out var v) || v.ValueKind != JsonValueKind.Number || !v.TryGetInt32(out var iv) || iv < 0 || iv > 255)
            throw Invalid($"color.{field} must be an integer in [0, 255].");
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
