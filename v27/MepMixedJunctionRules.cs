using System.Text.Json;

namespace RevitAutoV27;

internal static class MepMixedJunctionRules
{
    internal const string Field = "reducerSetbackMm";
    internal static double? Validate(JsonElement op)
    {
        if (!op.TryGetProperty(Field, out var value)) return null;
        if (JsonDefaults.String(op, "operationType") != "create_fitting" ||
            JsonDefaults.String(op, "fittingType") is not ("tee" or "cross") ||
            value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var setback) ||
            !double.IsFinite(setback) || setback <= 0 || setback > 10000)
            throw new BridgeException("invalid_mixed_junction", "reducerSetbackMm must be in (0, 10000] and is supported only for tee/cross pipe or rectangular duct fittings.");
        if (op.TryGetProperty("parameters", out _))
            throw new BridgeException("invalid_mixed_junction", "Mixed-junction creation does not support parameters; use a separate reviewed parameter operation.");
        return setback;
    }

    internal static bool IsRectangularDimensionReduced(double maxWidthMm, double maxHeightMm, double legWidthMm, double legHeightMm, double toleranceMm = 0.01) =>
        (maxWidthMm - legWidthMm) > toleranceMm || (maxHeightMm - legHeightMm) > toleranceMm;

    internal static double AdaptiveTrimMm(double gap, double takeout, double transition, double stock, double approvedTrim, double existingLength)
    {
        if(new[]{gap,takeout,transition,stock,approvedTrim,existingLength}.Any(v=>!double.IsFinite(v)||v<0)
            || gap<=0 || stock<=0 || approvedTrim<=0 || approvedTrim>2000)
            throw new BridgeException("adaptive_duct_junction_rejected","Invalid adaptive duct stock bounds.");
        var trim=Math.Max(0, takeout+2*stock+transition-gap);
        if(trim>approvedTrim || trim+stock>=existingLength)
            throw new BridgeException("adaptive_duct_junction_rejected",FormattableString.Invariant(
                $"Measured takeout {takeout:F3} mm needs trim {trim:F3} mm; limit {approvedTrim:F3} mm, original stock {existingLength:F3} mm."));
        return trim;
    }

    internal static void RequireSpace(int leg, double lengthMm, double setbackMm, double minimumMm)
    {
        if (!double.IsFinite(lengthMm) || !double.IsFinite(setbackMm) || !double.IsFinite(minimumMm) ||
            minimumMm <= 0 || setbackMm <= minimumMm || lengthMm - setbackMm <= minimumMm)
            throw new BridgeException("mixed_junction_insufficient_space",
                FormattableString.Invariant($"Leg {leg}: usable straight length {lengthMm:F3} mm, reducer setback {setbackMm:F3} mm, minimum straight length {minimumMm:F3} mm."));
    }
}
