using System.Text.Json;

namespace RevitAutoV27;

internal sealed record SystemTypeRgb(byte R, byte G, byte B);
internal sealed record MepSystemTypeConfigInput(JsonElement SystemTypeId, string? Abbreviation,
    string? CalculationLevel, SystemTypeRgb? LineColor, int? LineWeight, long? LinePatternId, long? MaterialId);

internal static class MepSystemTypeConfigRules
{
    internal static BridgeException Invalid(string message) => new("invalid_mep_system_type_config", message);

    // Supported native calculation modes for published duct/piping classifications.
    // For unlisted classifications fail closed, rather than assuming hydronic semantics.
    internal static void ValidateCalculation(string classification, string? level)
    {
        if (level is null) return;
        bool allowed = classification switch
        {
            "SupplyAir" or "ReturnAir" or "ExhaustAir" or "DomesticColdWater" or "DomesticHotWater"
                or "SupplyHydronic" or "ReturnHydronic" => level is "None" or "Performance" or "Flow" or "All",
            "Sanitary" => level is "None" or "Performance" or "Flow",
            "Vent" or "OtherPipe" or "OtherAir" or "FireProtectWet" or "FireProtectDry" or "FireProtectPreaction"
                or "FireProtectOther" => level is "None" or "Performance",
            _ => false
        };
        if (!allowed) throw Invalid($"calculationLevel {level} is not supported for {classification}.");
    }

    public static MepSystemTypeConfigInput Parse(JsonElement op)
    {
        if (op.ValueKind != JsonValueKind.Object) throw Invalid("Expected a system type configuration object.");
        var allowed = new HashSet<string>(StringComparer.Ordinal) { "operationType", "id", "dependencies", "systemTypeId",
            "abbreviation", "calculationLevel", "lineColor", "lineWeight", "linePatternId", "materialId" };
        foreach (var field in op.EnumerateObject())
            if (!allowed.Remove(field.Name)) throw Invalid($"Unknown or duplicate field: {field.Name}.");
        if (!op.TryGetProperty("systemTypeId", out var target) ||
            !(target.ValueKind == JsonValueKind.Number && target.TryGetInt64(out var tid) && tid > 0) &&
            !(target.ValueKind == JsonValueKind.String && target.GetString() is {Length: > 1 and <= 81} alias &&
              alias.StartsWith('@') && !alias.Any(c => char.IsWhiteSpace(c) || char.IsControl(c))))
            throw Invalid("systemTypeId must be a positive element ID or a previous @operation ID.");

        string? Text(string key)
        {
            if (!op.TryGetProperty(key, out var v)) return null;
            if (v.ValueKind != JsonValueKind.String || v.GetString() is not {Length: > 0 and <= 255} s ||
                s != s.Trim() || s.Any(char.IsControl)) throw Invalid($"Invalid {key}.");
            return s;
        }
        long? Integer(string key, long min, long max)
        {
            if (!op.TryGetProperty(key, out var v)) return null;
            if (v.ValueKind != JsonValueKind.Number || !v.TryGetInt64(out var n) || n < min || n > max)
                throw Invalid($"Invalid {key}.");
            return n;
        }
        var abbr = Text("abbreviation");
        var level = Text("calculationLevel");
        if (level is not (null or "None" or "Flow" or "Performance" or "All"))
            throw Invalid("Unknown or obsolete calculationLevel.");
        SystemTypeRgb? color = null;
        if (op.TryGetProperty("lineColor", out var rgb))
        {
            var values = new Dictionary<string, byte>(StringComparer.Ordinal);
            if (rgb.ValueKind != JsonValueKind.Object) throw Invalid("lineColor requires {r,g,b}.");
            foreach (var channel in rgb.EnumerateObject())
                if (channel.Name is not ("r" or "g" or "b") || channel.Value.ValueKind != JsonValueKind.Number ||
                    !channel.Value.TryGetByte(out var v) || !values.TryAdd(channel.Name, v)) throw Invalid("Invalid RGB channel.");
            if (values.Count != 3) throw Invalid("lineColor requires three byte channels.");
            color = new(values["r"], values["g"], values["b"]);
        }
        var weight = (int?)Integer("lineWeight", 1, 16);
        var pattern = Integer("linePatternId", 1, long.MaxValue);
        var material = Integer("materialId", 1, long.MaxValue);
        if (abbr is null && level is null && color is null && weight is null && pattern is null && material is null)
            throw Invalid("At least one explicit property is required.");
        return new(target.Clone(), abbr, level, color, weight, pattern, material);
    }
}
