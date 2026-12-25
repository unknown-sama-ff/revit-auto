using System.Text.Json;

namespace RevitAutoV27;

internal static class UnitSanityRules
{
    public const string Feature = "unit-sanity-guard-v1";

    // Building-scale sanity ceilings before requiring explicit allowExtremeValue=true.
    // Catches common LLM unit-confusion errors such as passing 3000 with unit "m" instead of "mm".
    public const double MaxReasonableLengthMeters = 500.0;
    public const double MaxReasonableLengthMillimeters = 500_000.0;
    public const double MaxReasonableAreaSquareMeters = 1_000_000.0;
    public const double MaxReasonableAngleDegrees = 3600.0;

    public sealed record UnitSanityResult(
        string Unit,
        double Value,
        bool AllowExtremeValue,
        string? SuggestedUnit);

    public static UnitSanityResult Validate(string parameterName, JsonElement valueObject)
    {
        if (valueObject.ValueKind != JsonValueKind.Object)
            throw new BridgeException("invalid_parameter_unit", $"Parameter '{parameterName}' requires an object {{ value, unit }}.");

        var unit = JsonDefaults.String(valueObject, "unit")
            ?? throw new BridgeException("invalid_parameter_unit", $"Parameter '{parameterName}' requires a string 'unit'.");

        if (!valueObject.TryGetProperty("value", out var valProp) || valProp.ValueKind != JsonValueKind.Number || !valProp.TryGetDouble(out var numeric) || !double.IsFinite(numeric))
            throw new BridgeException("invalid_parameter_unit", $"Parameter '{parameterName}' requires a finite numeric 'value'.");

        var allowExtreme = valueObject.TryGetProperty("allowExtremeValue", out var extProp)
            && extProp.ValueKind == JsonValueKind.True;

        var abs = Math.Abs(numeric);
        if (!allowExtreme)
        {
            if (unit == "m" && abs > MaxReasonableLengthMeters)
            {
                throw new BridgeException(
                    "unit_sanity_rejected",
                    $"Parameter '{parameterName}' received {numeric} m (exceeds {MaxReasonableLengthMeters} m building sanity limit). Did you mean unit 'mm'? Pass allowExtremeValue: true only if this magnitude is intentional.",
                    new { parameter = parameterName, value = numeric, unit, suggestedUnit = "mm", limit = MaxReasonableLengthMeters });
            }

            if (unit == "mm" && abs > MaxReasonableLengthMillimeters)
            {
                throw new BridgeException(
                    "unit_sanity_rejected",
                    $"Parameter '{parameterName}' received {numeric} mm (exceeds {MaxReasonableLengthMillimeters} mm building sanity limit). Pass allowExtremeValue: true only if this magnitude is intentional.",
                    new { parameter = parameterName, value = numeric, unit, limit = MaxReasonableLengthMillimeters });
            }

            if (unit == "m2" && abs > MaxReasonableAreaSquareMeters)
            {
                throw new BridgeException(
                    "unit_sanity_rejected",
                    $"Parameter '{parameterName}' received {numeric} m2 (exceeds {MaxReasonableAreaSquareMeters} m2 sanity limit). Pass allowExtremeValue: true if intentional.",
                    new { parameter = parameterName, value = numeric, unit, limit = MaxReasonableAreaSquareMeters });
            }

            if (unit == "deg" && abs > MaxReasonableAngleDegrees)
            {
                throw new BridgeException(
                    "unit_sanity_rejected",
                    $"Parameter '{parameterName}' received {numeric} deg (exceeds {MaxReasonableAngleDegrees} deg sanity limit). Pass allowExtremeValue: true if intentional.",
                    new { parameter = parameterName, value = numeric, unit, limit = MaxReasonableAngleDegrees });
            }
        }

        return new UnitSanityResult(unit, numeric, allowExtreme, null);
    }
}
