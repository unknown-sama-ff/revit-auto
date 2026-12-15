using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #35:
// create_toposolid_subdivision, set_toposolid_stability, bind_shared_parameter, write_element_storage_metadata.
internal static class SiteAndMetadataUpgradeRules
{
    public static readonly string[] SharedParameterTypes = ["Text", "Length", "Area", "Volume", "Number", "Integer", "YesNo"];
    public static readonly string[] BindingTypes = ["Instance", "Type"];
    public static readonly string[] ParameterGroups = ["Data", "IdentityData", "General"];
    public const int MaxStorageFields = 32;
    public const int MaxSubdivisionLoops = 16;

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "create_toposolid_subdivision":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "toposolidId", "loops", "subdivideOffsetMm", "materialId"]);
                RequireIdOrRef(op, "toposolidId");
                ValidateLoops(op);
                if (op.TryGetProperty("subdivideOffsetMm", out _))
                {
                    var off = PlanRules.Number(op, "subdivideOffsetMm");
                    if (off < -5000.0 || off > 5000.0)
                        throw Invalid("create_toposolid_subdivision subdivideOffsetMm must be in [-5000, 5000].");
                }
                if (op.TryGetProperty("materialId", out _)) RequireIdOrRef(op, "materialId");
                break;

            case "set_toposolid_stability":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "toposolidId", "stable"]);
                RequireIdOrRef(op, "toposolidId");
                if (!op.TryGetProperty("stable", out var st) || st.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("set_toposolid_stability requires boolean stable.");
                break;

            case "bind_shared_parameter":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "parameterName", "groupName", "parameterType", "categories", "bindingType", "parameterGroup", "inventoryScope", "inventoryDigest", "inventoryCount", "inventoryIncrementIds", "inventoryProtectedDigest"]);
                if(op.TryGetProperty("inventoryDigest",out var digest) || op.TryGetProperty("inventoryCount",out _))
                {
                    if(digest.ValueKind!=JsonValueKind.String || !System.Text.RegularExpressions.Regex.IsMatch(digest.GetString()??"", "^[a-f0-9]{64}$") ||
                       JsonDefaults.Int64(op,"inventoryCount") is not (>0 and <=15000) || JsonDefaults.String(op,"parameterName")!="RevitAuto_InventoryCode" ||
                       JsonDefaults.String(op,"parameterType")!="Text" || JsonDefaults.String(op,"bindingType")!="Instance")
                        throw Invalid("Inventory requires exact digest/count and the reserved instance text parameter.");
                    _=IfcExportRules.AllDisciplines(op);
                    _=IfcExportRules.ReadIncrement(op,(int?)JsonDefaults.Int64(op,"inventoryCount"));
                    break;
                }
                if(op.TryGetProperty("inventoryScope",out _)||JsonDefaults.Has(op,"inventoryIncrementIds")||JsonDefaults.Has(op,"inventoryProtectedDigest"))
                    throw Invalid("The incremental inventory contract requires the reserved inventory operation.");
                if(JsonDefaults.String(op,"parameterName")=="RevitAuto_InventoryCode") throw Invalid("Reserved inventory parameter requires the scoped contract.");
                var paramName = JsonDefaults.String(op, "parameterName");
                if (string.IsNullOrWhiteSpace(paramName) || paramName.Length > 80)
                    throw Invalid("bind_shared_parameter requires parameterName (1..80 chars).");
                if (op.TryGetProperty("groupName", out var gn) && (gn.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(gn.GetString()) || gn.GetString()!.Length > 80))
                    throw Invalid("bind_shared_parameter groupName must be a nonblank string (<=80 chars).");
                if (op.TryGetProperty("parameterType", out _))
                {
                    var pt = JsonDefaults.String(op, "parameterType");
                    if (pt is null || !SharedParameterTypes.Contains(pt, StringComparer.Ordinal))
                        throw Invalid($"bind_shared_parameter parameterType must be one of: {string.Join(", ", SharedParameterTypes)}.");
                }
                if (op.TryGetProperty("bindingType", out _))
                {
                    var bt = JsonDefaults.String(op, "bindingType");
                    if (bt is null || !BindingTypes.Contains(bt, StringComparer.Ordinal))
                        throw Invalid("bind_shared_parameter bindingType must be 'Instance' or 'Type'.");
                }
                if (op.TryGetProperty("parameterGroup", out _))
                {
                    var pg = JsonDefaults.String(op, "parameterGroup");
                    if (pg is null || !ParameterGroups.Contains(pg, StringComparer.Ordinal))
                        throw Invalid("bind_shared_parameter parameterGroup must be 'Data', 'IdentityData', or 'General'.");
                }
                ValidateCategories(op);
                break;

            case "write_element_storage_metadata":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementId", "schemaGuid", "schemaName", "vendorId", "fields"]);
                RequireIdOrRef(op, "elementId");
                if (op.TryGetProperty("schemaGuid", out var sg))
                {
                    if (sg.ValueKind != JsonValueKind.String || !Guid.TryParse(sg.GetString(), out _))
                        throw Invalid("write_element_storage_metadata schemaGuid must be a valid GUID.");
                }
                if (op.TryGetProperty("schemaName", out var sn))
                {
                    var s = sn.ValueKind == JsonValueKind.String ? sn.GetString() : null;
                    if (string.IsNullOrWhiteSpace(s) || s.Length > 64 || !s.All(c => char.IsLetterOrDigit(c) || c == '_'))
                        throw Invalid("write_element_storage_metadata schemaName must be alphanumeric/underscore (1..64 chars).");
                }
                if (op.TryGetProperty("vendorId", out var vid))
                {
                    var s = vid.ValueKind == JsonValueKind.String ? vid.GetString() : null;
                    if (string.IsNullOrWhiteSpace(s) || s.Length > 32 || !s.All(c => char.IsLetterOrDigit(c) || c == '_'))
                        throw Invalid("write_element_storage_metadata vendorId must be alphanumeric/underscore (1..32 chars).");
                }
                if (!op.TryGetProperty("fields", out var fields) || fields.ValueKind != JsonValueKind.Object)
                    throw Invalid("write_element_storage_metadata requires a fields object.");
                var count = 0;
                foreach (var prop in fields.EnumerateObject())
                {
                    if (++count > MaxStorageFields)
                        throw Invalid($"write_element_storage_metadata supports at most {MaxStorageFields} fields.");
                    if (string.IsNullOrWhiteSpace(prop.Name) || prop.Name.Length > 64 || !prop.Name.All(c => char.IsLetterOrDigit(c) || c == '_'))
                        throw Invalid($"Invalid storage field name '{prop.Name}'.");
                    if (prop.Value.ValueKind != JsonValueKind.String || prop.Value.GetString()!.Length > 2048)
                        throw Invalid($"Storage field '{prop.Name}' must be a string up to 2048 chars.");
                }
                if (count == 0)
                    throw Invalid("write_element_storage_metadata fields must contain at least one key/value pair.");
                break;

            default:
                throw Invalid($"Unsupported site/metadata operation '{type}'.");
        }
    }

    private static void ValidateLoops(JsonElement op)
    {
        if (!op.TryGetProperty("loops", out var loops) || loops.ValueKind != JsonValueKind.Array)
            throw Invalid("create_toposolid_subdivision requires a loops array.");
        var loopCount = 0;
        foreach (var loop in loops.EnumerateArray())
        {
            if (++loopCount > MaxSubdivisionLoops)
                throw Invalid($"create_toposolid_subdivision supports at most {MaxSubdivisionLoops} loops.");
            if (loop.ValueKind != JsonValueKind.Array)
                throw Invalid("Each subdivision loop must be an array of points.");
            var ptCount = 0;
            foreach (var pt in loop.EnumerateArray())
            {
                if (pt.ValueKind != JsonValueKind.Object)
                    throw Invalid("Subdivision loop points must be objects with xMm and yMm.");
                PlanRules.Number(pt, "xMm");
                PlanRules.Number(pt, "yMm");
                ptCount++;
            }
            if (ptCount < 3)
                throw Invalid("Each subdivision loop requires at least 3 points.");
        }
        if (loopCount == 0)
            throw Invalid("create_toposolid_subdivision loops must not be empty.");
    }

    private static void ValidateCategories(JsonElement op)
    {
        if (!op.TryGetProperty("categories", out var cats) || cats.ValueKind != JsonValueKind.Array)
            throw Invalid("bind_shared_parameter requires a non-empty categories array.");
        var count = 0;
        foreach (var c in cats.EnumerateArray())
        {
            if (c.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(c.GetString()))
                throw Invalid("bind_shared_parameter categories entries must be nonblank strings.");
            count++;
        }
        if (count == 0 || count > 30)
            throw Invalid("bind_shared_parameter categories must contain 1..30 entries.");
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
