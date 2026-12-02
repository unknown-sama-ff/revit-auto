using System.Text.Json;

namespace RevitAutoV27;

internal static class CurtainAndRailingRules
{
    private static readonly string[] GridLayouts = ["none", "fixed_distance", "fixed_number", "maximum_spacing", "minimum_spacing"];
    private static readonly string[] JoinConditions = ["not_defined", "vertical_continuous", "horizontal_continuous", "border_and_vertical_continuous", "border_and_horizontal_continuous"];
    private static readonly string[] RailTransitions = ["none", "gooseneck", "simple"];

    private static readonly string[] CurtainAllowedFields =
    [
        "operationType", "id", "dependencies", "wallTypeId",
        "verticalGridLayout", "verticalGridSpacingMm",
        "horizontalGridLayout", "horizontalGridSpacingMm",
        "verticalInteriorMullionTypeId", "verticalBorder1MullionTypeId", "verticalBorder2MullionTypeId",
        "horizontalInteriorMullionTypeId", "horizontalBorder1MullionTypeId", "horizontalBorder2MullionTypeId",
        "curtainPanelTypeId", "automaticallyEmbed", "joinCondition"
    ];

    private static readonly string[] RailingAllowedFields =
    [
        "operationType", "id", "dependencies", "railingTypeId",
        "topRailHeightMm", "useTopRail", "topRailTransitions",
        "topRailMaterialId", "handRailMaterialId", "balusterMaterialId",
        "isolateSubTypes"
    ];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "configure_curtain_wall_type":
                ValidateCurtainWallType(op);
                break;
            case "configure_railing_type":
                ValidateRailingType(op);
                break;
            default:
                throw Invalid($"Unsupported curtain/railing operation '{type}'.");
        }
    }

    public static int ParseGridLayout(string value) => value switch
    {
        "none" => 0,
        "fixed_distance" => 1,
        "fixed_number" => 2,
        "maximum_spacing" => 3,
        "minimum_spacing" => 4,
        _ => throw Invalid($"Unsupported curtain grid layout '{value}'. Expected one of: {string.Join(", ", GridLayouts)}.")
    };

    public static int ParseJoinCondition(string value) => value switch
    {
        "not_defined" => 0,
        "vertical_continuous" => 1,
        "horizontal_continuous" => 2,
        "border_and_vertical_continuous" => 3,
        "border_and_horizontal_continuous" => 4,
        _ => throw Invalid($"Unsupported curtain joinCondition '{value}'. Expected one of: {string.Join(", ", JoinConditions)}.")
    };

    public static string NormalizeRailTransition(string value) =>
        RailTransitions.Contains(value, StringComparer.Ordinal)
            ? value
            : throw Invalid($"Unsupported topRailTransitions '{value}'. Expected one of: {string.Join(", ", RailTransitions)}.");

    private static void ValidateCurtainWallType(JsonElement op)
    {
        ValidateAllowed(op, CurtainAllowedFields);
        RequireIdOrRef(op, "wallTypeId");

        var hasAnySetting = false;
        foreach (var layoutField in new[] { "verticalGridLayout", "horizontalGridLayout" })
        {
            if (op.TryGetProperty(layoutField, out var el))
            {
                if (el.ValueKind != JsonValueKind.String || el.GetString() is not { } s)
                    throw Invalid($"configure_curtain_wall_type {layoutField} must be a string.");
                _ = ParseGridLayout(s);
                hasAnySetting = true;
            }
        }
        foreach (var spacingField in new[] { "verticalGridSpacingMm", "horizontalGridSpacingMm" })
        {
            if (op.TryGetProperty(spacingField, out _))
            {
                var mm = PlanRules.Number(op, spacingField);
                if (mm < 100.0 || mm > 30000.0)
                    throw Invalid($"configure_curtain_wall_type {spacingField} must be in [100, 30000] mm.");
                hasAnySetting = true;
            }
        }
        foreach (var idField in new[]
        {
            "verticalInteriorMullionTypeId", "verticalBorder1MullionTypeId", "verticalBorder2MullionTypeId",
            "horizontalInteriorMullionTypeId", "horizontalBorder1MullionTypeId", "horizontalBorder2MullionTypeId",
            "curtainPanelTypeId"
        })
        {
            if (op.TryGetProperty(idField, out var val))
            {
                if (val.ValueKind != JsonValueKind.Null) RequireIdOrRef(op, idField);
                hasAnySetting = true;
            }
        }
        if (op.TryGetProperty("automaticallyEmbed", out var embed))
        {
            if (embed.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw Invalid("configure_curtain_wall_type automaticallyEmbed must be a boolean.");
            hasAnySetting = true;
        }
        if (op.TryGetProperty("joinCondition", out var jc))
        {
            if (jc.ValueKind != JsonValueKind.String || jc.GetString() is not { } s)
                throw Invalid("configure_curtain_wall_type joinCondition must be a string.");
            _ = ParseJoinCondition(s);
            hasAnySetting = true;
        }
        if (!hasAnySetting)
            throw Invalid("configure_curtain_wall_type requires at least one grid, mullion, panel, embed or join setting.");
    }

    private static void ValidateRailingType(JsonElement op)
    {
        ValidateAllowed(op, RailingAllowedFields);
        RequireIdOrRef(op, "railingTypeId");

        var hasAnySetting = false;
        if (op.TryGetProperty("topRailHeightMm", out _))
        {
            var h = PlanRules.Number(op, "topRailHeightMm");
            if (h < 300.0 || h > 3000.0)
                throw Invalid("configure_railing_type topRailHeightMm must be in [300, 3000] mm.");
            hasAnySetting = true;
        }
        if (op.TryGetProperty("useTopRail", out var utr))
        {
            if (utr.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw Invalid("configure_railing_type useTopRail must be a boolean.");
            hasAnySetting = true;
        }
        if (op.TryGetProperty("topRailTransitions", out var tr))
        {
            if (tr.ValueKind != JsonValueKind.String || tr.GetString() is not { } s)
                throw Invalid("configure_railing_type topRailTransitions must be a string.");
            _ = NormalizeRailTransition(s);
            hasAnySetting = true;
        }
        foreach (var matField in new[] { "topRailMaterialId", "handRailMaterialId", "balusterMaterialId" })
        {
            if (op.TryGetProperty(matField, out _))
            {
                RequireIdOrRef(op, matField);
                hasAnySetting = true;
            }
        }
        if (op.TryGetProperty("isolateSubTypes", out var iso) && iso.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("configure_railing_type isolateSubTypes must be a boolean.");
        if (!hasAnySetting)
            throw Invalid("configure_railing_type requires at least one height, transition, useTopRail or material setting.");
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
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id is > 0 and <= 9007199254740991) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }
}
