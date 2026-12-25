using System.Text.Json;

namespace RevitAutoV27;

internal static class FamilyEditRules
{
    public const string Feature = "family-edit-and-reload-v1";
    public const string EditOperation = "edit_family_and_reload";

    public sealed record ParameterEdit(
        string ParameterName,
        string? TypeName,
        JsonElement? Value,
        string? Formula,
        bool AddIfMissing,
        string? SpecType,
        bool IsInstance);

    public sealed record FamilyEditRequest(
        long FamilyId,
        string[] NewTypeNames,
        ParameterEdit[] ParameterEdits,
        bool OverwriteParameterValues);

    public static FamilyEditRequest Parse(JsonElement op)
    {
        if (op.ValueKind != JsonValueKind.Object)
            throw new BridgeException("invalid_family_edit", "edit_family_and_reload payload must be an object.");

        var familyId = JsonDefaults.Int64(op, "familyId");
        if (familyId is not > 0)
            throw new BridgeException("invalid_family_edit", "edit_family_and_reload requires a positive familyId.");

        var newTypes = new List<string>();
        if (op.TryGetProperty("newTypeNames", out var typesProp) && typesProp.ValueKind != JsonValueKind.Null)
        {
            if (typesProp.ValueKind != JsonValueKind.Array || typesProp.GetArrayLength() > 50)
                throw new BridgeException("invalid_family_edit", "newTypeNames must be an array of at most 50 type names.");
            foreach (var t in typesProp.EnumerateArray())
            {
                if (t.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(t.GetString()))
                    throw new BridgeException("invalid_family_edit", "Every entry in newTypeNames must be a non-empty string.");
                var name = t.GetString()!.Trim();
                if (!newTypes.Contains(name, StringComparer.Ordinal)) newTypes.Add(name);
            }
        }

        var edits = new List<ParameterEdit>();
        if (op.TryGetProperty("parameterEdits", out var editsProp) && editsProp.ValueKind != JsonValueKind.Null)
        {
            if (editsProp.ValueKind != JsonValueKind.Array || editsProp.GetArrayLength() > 200)
                throw new BridgeException("invalid_family_edit", "parameterEdits must be an array of at most 200 edits.");
            foreach (var item in editsProp.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object)
                    throw new BridgeException("invalid_family_edit", "Each parameterEdit must be an object.");
                var paramName = JsonDefaults.String(item, "parameterName");
                if (string.IsNullOrWhiteSpace(paramName))
                    throw new BridgeException("invalid_family_edit", "Each parameterEdit requires parameterName.");
                var typeName = JsonDefaults.String(item, "typeName");
                JsonElement? val = item.TryGetProperty("value", out var vp) && vp.ValueKind != JsonValueKind.Undefined ? vp.Clone() : null;
                var formula = JsonDefaults.String(item, "formula");
                var addIfMissing = item.TryGetProperty("addIfMissing", out var addProp) && addProp.ValueKind == JsonValueKind.True;
                var specType = JsonDefaults.String(item, "specType");
                var isInstance = item.TryGetProperty("isInstance", out var instProp) && instProp.ValueKind == JsonValueKind.True;

                if (val is null && formula is null && !addIfMissing)
                    throw new BridgeException("invalid_family_edit", $"parameterEdit for '{paramName}' must set value, formula, or addIfMissing=true.");

                if (addIfMissing && specType is not (null or "length" or "string" or "integer" or "yesno" or "number"))
                    throw new BridgeException("invalid_family_edit", $"Unsupported specType '{specType}'. Use length, string, integer, yesno, or number.");

                edits.Add(new ParameterEdit(paramName.Trim(), typeName?.Trim(), val, formula, addIfMissing, specType ?? "string", isInstance));
            }
        }

        if (newTypes.Count == 0 && edits.Count == 0)
            throw new BridgeException("invalid_family_edit", "edit_family_and_reload requires at least one newTypeNames or parameterEdits entry.");

        var overwrite = !op.TryGetProperty("overwriteParameterValues", out var ovProp) || ovProp.ValueKind != JsonValueKind.False;
        return new FamilyEditRequest(familyId.Value, newTypes.ToArray(), edits.ToArray(), overwrite);
    }
}
