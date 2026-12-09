using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #31:
// create_elevation_views, create_callout_view, apply_view_template, set_view_filter_override.
internal static class ViewDocumentationUpgradeRules
{
    public static readonly string[] ElevationDirections = ["North", "South", "East", "West"];
    public static readonly string[] FilterEvaluators = ["equals", "notEquals", "notContains", "contains", "beginsWith", "greater", "less"];
    public const int MaxFilterCategories = 20;

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "create_elevation_views":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "planViewId", "center", "offsetMm", "directions", "namePrefix", "viewFamilyTypeId", "scale"]);
                RequireIdOrRef(op, "planViewId");
                RequirePoint(op, "center");
                if (op.TryGetProperty("offsetMm", out _))
                {
                    var offset = PlanRules.Number(op, "offsetMm");
                    if (offset < 500.0 || offset > 500000.0)
                        throw Invalid("create_elevation_views offsetMm must be in [500, 500000].");
                }
                if (op.TryGetProperty("directions", out var dirs))
                {
                    if (dirs.ValueKind != JsonValueKind.Array)
                        throw Invalid("create_elevation_views directions must be an array.");
                    var seen = new HashSet<string>(StringComparer.Ordinal);
                    foreach (var d in dirs.EnumerateArray())
                    {
                        if (d.ValueKind != JsonValueKind.String || d.GetString() is not { } s || !ElevationDirections.Contains(s, StringComparer.Ordinal))
                            throw Invalid("create_elevation_views directions entries must be North, South, East, or West.");
                        if (!seen.Add(s))
                            throw Invalid($"Duplicate elevation direction '{s}'.");
                    }
                    if (seen.Count == 0)
                        throw Invalid("create_elevation_views directions must contain at least one direction.");
                }
                if (op.TryGetProperty("namePrefix", out var np) && (np.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(np.GetString()) || np.GetString()!.Length > 80))
                    throw Invalid("create_elevation_views namePrefix must be a nonblank string up to 80 chars.");
                if (op.TryGetProperty("viewFamilyTypeId", out _)) RequireIdOrRef(op, "viewFamilyTypeId");
                if (op.TryGetProperty("scale", out _)) ValidateScale(op, "create_elevation_views");
                break;

            case "create_callout_view":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "parentViewId", "name", "min", "max", "viewFamilyTypeId", "scale"]);
                RequireIdOrRef(op, "parentViewId");
                if (string.IsNullOrWhiteSpace(JsonDefaults.String(op, "name")))
                    throw Invalid("create_callout_view requires a non-empty name.");
                var mn = RequirePoint(op, "min");
                var mx = RequirePoint(op, "max");
                if (mx.X - mn.X < 50.0 || mx.Y - mn.Y < 50.0)
                    throw Invalid("create_callout_view max must exceed min by at least 50 mm in both X and Y.");
                if (op.TryGetProperty("viewFamilyTypeId", out _)) RequireIdOrRef(op, "viewFamilyTypeId");
                if (op.TryGetProperty("scale", out _)) ValidateScale(op, "create_callout_view");
                break;

            case "apply_view_template":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "viewId", "templateViewId", "templateName", "clear"]);
                RequireIdOrRef(op, "viewId");
                var hasId = op.TryGetProperty("templateViewId", out _);
                var hasName = op.TryGetProperty("templateName", out var tn);
                var hasClear = op.TryGetProperty("clear", out var cl);
                if (hasClear && cl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("apply_view_template clear must be a boolean.");
                var clearTrue = hasClear && cl.ValueKind == JsonValueKind.True;
                var selectorCount = (hasId ? 1 : 0) + (hasName ? 1 : 0) + (clearTrue ? 1 : 0);
                if (selectorCount != 1)
                    throw Invalid("apply_view_template requires exactly one of templateViewId, templateName, or clear=true.");
                if (hasId) RequireIdOrRef(op, "templateViewId");
                if (hasName && (tn.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(tn.GetString())))
                    throw Invalid("apply_view_template templateName must be a nonblank string.");
                break;

            case "set_view_filter_override":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "viewId", "filterName", "categories", "rule", "rules", "logicalOp", "removeFromView", "projectionLineColor", "cutLineColor", "visible", "surfaceColor", "cutColor", "transparency", "halftone"]);
                RequireIdOrRef(op, "viewId");
                var filterName = JsonDefaults.String(op, "filterName");
                if (string.IsNullOrWhiteSpace(filterName) || filterName.Length > 100)
                    throw Invalid("set_view_filter_override requires filterName (1..100 chars).");
                if (op.TryGetProperty("removeFromView", out var remove))
                {
                    if (remove.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw Invalid("removeFromView must be boolean.");
                    if (remove.GetBoolean())
                    {
                        ValidateAllowed(op, ["operationType", "id", "dependencies", "viewId", "filterName", "removeFromView"]);
                        break;
                    }
                }
                ValidateCategories(op);
                if (op.TryGetProperty("rules", out var rules))
                {
                    if (op.TryGetProperty("rule", out _) || rules.ValueKind != JsonValueKind.Array || rules.GetArrayLength() is < 1 or > 64)
                        throw Invalid("Specify either rule or 1..64 rules.");
                    foreach (var item in rules.EnumerateArray()) ValidateFilterRule(item);
                }
                if (op.TryGetProperty("logicalOp", out var logic) && (!op.TryGetProperty("rules", out _) || logic.ValueKind != JsonValueKind.String || logic.GetString() is not ("and" or "or")))
                    throw Invalid("logicalOp must be and/or with rules.");
                foreach (var key in new[] { "projectionLineColor", "cutLineColor" })
                    if (op.TryGetProperty(key, out var rgb)) ValidateRgb(rgb,key);
                if (op.TryGetProperty("rule", out var ruleEl)) ValidateFilterRule(ruleEl);
                if (op.TryGetProperty("visible", out var vis) && vis.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("set_view_filter_override visible must be a boolean.");
                if (op.TryGetProperty("surfaceColor", out var sc)) ValidateRgb(sc, "surfaceColor");
                if (op.TryGetProperty("cutColor", out var cc)) ValidateRgb(cc, "cutColor");
                if (op.TryGetProperty("transparency", out var tr))
                {
                    if (tr.ValueKind != JsonValueKind.Number || !tr.TryGetInt32(out var tv) || tv < 0 || tv > 100)
                        throw Invalid("set_view_filter_override transparency must be an integer in [0, 100].");
                }
                if (op.TryGetProperty("halftone", out var ht) && ht.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("set_view_filter_override halftone must be a boolean.");
                break;

            default:
                throw Invalid($"Unsupported view documentation operation '{type}'.");
        }
    }

    private static void ValidateAllowed(JsonElement op, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in op.EnumerateObject())
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
    }

    private static void RequireIdOrRef(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var val)) throw Invalid($"{field} is required.");
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }

    private static (double X, double Y) RequirePoint(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var pt) || pt.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} point is required.");
        PlanRules.Point(pt);
        return (PlanRules.Number(pt, "xMm"), PlanRules.Number(pt, "yMm"));
    }

    private static void ValidateScale(JsonElement op, string opName)
    {
        var scEl = op.GetProperty("scale");
        if (scEl.ValueKind != JsonValueKind.Number || !scEl.TryGetInt32(out var sc) || sc < 1 || sc > 24000)
            throw Invalid($"{opName} scale must be an integer in [1, 24000].");
    }

    private static void ValidateCategories(JsonElement op)
    {
        if (!op.TryGetProperty("categories", out var arr) || arr.ValueKind != JsonValueKind.Array)
            throw Invalid("set_view_filter_override categories must be a non-empty array of OST_* category names.");
        var count = 0;
        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String || item.GetString() is not { } cat || !cat.StartsWith("OST_", StringComparison.Ordinal) || cat.Length > 80)
                throw Invalid("Each category must be a BuiltInCategory name starting with 'OST_'.");
            count++;
            if (count > MaxFilterCategories)
                throw Invalid($"categories cannot exceed {MaxFilterCategories} entries.");
        }
        if (count == 0)
            throw Invalid("set_view_filter_override requires at least one category.");
    }

    private static void ValidateFilterRule(JsonElement rule)
    {
        if (rule.ValueKind != JsonValueKind.Object)
            throw Invalid("rule must be an object with parameterName, evaluator, and value.");
        ValidateAllowed(rule, ["parameterName", "evaluator", "value"]);
        var pName = JsonDefaults.String(rule, "parameterName");
        if (string.IsNullOrWhiteSpace(pName) || pName.Length > 100)
            throw Invalid("rule.parameterName must be a nonblank string up to 100 chars.");
        var eval = JsonDefaults.String(rule, "evaluator");
        if (eval is null || !FilterEvaluators.Contains(eval, StringComparer.Ordinal))
            throw Invalid($"rule.evaluator must be one of: {string.Join(", ", FilterEvaluators)}.");
        if (!rule.TryGetProperty("value", out var val) || val.ValueKind is not (JsonValueKind.String or JsonValueKind.Number))
            throw Invalid("rule.value must be a string or number.");
        if ((val.ValueKind == JsonValueKind.Number && (eval is "contains" or "notContains" or "beginsWith" || !double.IsFinite(val.GetDouble()))) ||
            (val.ValueKind == JsonValueKind.String && eval is "greater" or "less")) throw Invalid("rule.value type is incompatible with evaluator.");
    }

    private static void ValidateRgb(JsonElement c, string field)
    {
        if (c.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} must be an RGB object.");
        ValidateAllowed(c, ["red", "green", "blue"]);
        foreach (var ch in new[] { "red", "green", "blue" })
        {
            if (!c.TryGetProperty(ch, out var v) || v.ValueKind != JsonValueKind.Number || !v.TryGetInt32(out var iv) || iv < 0 || iv > 255)
                throw Invalid($"{field}.{ch} must be an integer in [0, 255].");
        }
    }
}
