using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #44:
// create_mep_space, create_hvac_zone, create_mep_system.
internal static class MepSystemsAndSpacesRules
{
    public static readonly string[] SystemKinds = ["mechanical", "piping"];
    public static readonly string[] MechanicalSystemTypes = ["SupplyAir", "ReturnAir", "ExhaustAir"];
    public static readonly string[] PipingSystemTypes = ["SupplyHydronic", "ReturnHydronic", "DomesticColdWater", "DomesticHotWater", "Sanitary", "FireProtectWet"];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "create_mep_space":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "levelId", "point", "name", "number", "limitOffsetMm"]);
                RequireIdOrRef(op, "levelId");
                if (!op.TryGetProperty("point", out var pt) || pt.ValueKind != JsonValueKind.Object)
                    throw Invalid("create_mep_space requires point {xMm, yMm}.");
                PlanRules.Number(pt, "xMm"); PlanRules.Number(pt, "yMm");
                if (op.TryGetProperty("limitOffsetMm", out _)) PlanRules.Number(op, "limitOffsetMm");
                break;

            case "create_hvac_zone":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "levelId", "phaseId", "name", "spaceIds"]);
                RequireIdOrRef(op, "levelId");
                if (op.TryGetProperty("phaseId", out _)) RequireIdOrRef(op, "phaseId");
                if (!op.TryGetProperty("spaceIds", out var sids) || sids.ValueKind != JsonValueKind.Array || sids.GetArrayLength() == 0)
                    throw Invalid("create_hvac_zone requires at least one MEP spaceId.");
                var members = new HashSet<string>(StringComparer.Ordinal);
                foreach (var item in sids.EnumerateArray())
                {
                    RequireElementIdValue(item, "spaceIds[]");
                    var key = item.ValueKind == JsonValueKind.Number
                        ? item.GetInt64().ToString(System.Globalization.CultureInfo.InvariantCulture)
                        : item.GetString()!;
                    if (!members.Add(key)) throw Invalid("create_hvac_zone spaceIds must be unique.");
                }
                if (op.TryGetProperty("name", out var zoneName) &&
                    (zoneName.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(zoneName.GetString())))
                    throw Invalid("create_hvac_zone name must be nonblank when specified.");
                break;

            case "create_mep_system":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "kind", "systemType", "baseEquipmentId", "elementIds"]);
                var kind = JsonDefaults.String(op, "kind");
                if (kind is null || !SystemKinds.Contains(kind, StringComparer.Ordinal))
                    throw Invalid("create_mep_system kind must be 'mechanical' or 'piping'.");
                var sysType = JsonDefaults.String(op, "systemType");
                var allowedTypes = kind == "mechanical" ? MechanicalSystemTypes : PipingSystemTypes;
                if (sysType is null || !allowedTypes.Contains(sysType, StringComparer.Ordinal))
                    throw Invalid($"create_mep_system systemType '{sysType}' is invalid for kind '{kind}'.");
                if (op.TryGetProperty("baseEquipmentId", out _)) RequireIdOrRef(op, "baseEquipmentId");
                if (!op.TryGetProperty("elementIds", out var eids) || eids.ValueKind != JsonValueKind.Array)
                    throw Invalid("create_mep_system requires elementIds array.");
                var count = 0;
                foreach (var item in eids.EnumerateArray()) { RequireElementIdValue(item, "elementIds[]"); count++; }
                if (count < 1) throw Invalid("create_mep_system requires at least 1 elementId.");
                break;

            default:
                throw Invalid($"Unsupported MEP space/system operation '{type}'.");
        }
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
        RequireElementIdValue(val, field);
    }

    private static void RequireElementIdValue(JsonElement val, string field)
    {
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }
}
