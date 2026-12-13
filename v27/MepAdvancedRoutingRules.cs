using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #36:
// break_mep_curve, insert_inline_accessory, add_mep_insulation, create_flex_mep.
internal static class MepAdvancedRoutingRules
{
    public static readonly string[] InsulationModes = ["insulation", "lining"];
    public static readonly string[] FlexKinds = ["pipe", "duct"];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    internal static void RequireSplitIds(long originalId, long newId)
    {
        if (originalId <= 0 || newId <= 0 || originalId == newId)
            throw new BridgeException("mep_break_invalid_segment", "Native BreakCurve did not return a valid, distinct second segment.",
                new { originalSegmentId = originalId, nativeReturnedSegmentId = newId });
    }

    internal static void RequireDuctShape(string shape, bool hasDiameter)
    {
        if (shape is not ("Round" or "Rectangular" or "Oval") || (shape == "Round") != hasDiameter)
            throw new BridgeException("invalid_duct_dimensions", $"The native {shape} DuctType requires " +
                (shape == "Round" ? "diameterMm." : "a matching widthMm and heightMm; unknown native shapes cannot be used."));
    }
    internal static void RequireInlineFit(double leftSpan, double rightSpan, double leftTrim, double rightTrim, double minSegment)
    {
        if (!double.IsFinite(leftSpan) || !double.IsFinite(rightSpan) ||
            !double.IsFinite(leftTrim) || !double.IsFinite(rightTrim) ||
            !double.IsFinite(minSegment) || minSegment <= 0 ||
            leftTrim <= 0 || rightTrim <= 0 ||
            leftSpan - leftTrim <= minSegment || rightSpan - rightTrim <= minSegment)
            throw Invalid("Inline accessory does not leave two valid straight host segments.");
    }

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "place_duct_end_cap":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementId", "portIndex", "symbolId", "cadTerminalRef", "reviewedService", "expectedSystemTypeId", "sourceTerminalId"]);
                RequireIdOrRef(op, "elementId");
                RequireIdOrRef(op, "symbolId");
                if (JsonDefaults.Int64(op, "portIndex") is not long capPort || capPort < 0 || capPort > int.MaxValue ||
                    JsonDefaults.String(op, "cadTerminalRef") is not {Length: >0 and <=128} witness ||
                    string.IsNullOrWhiteSpace(witness) || witness.Any(char.IsControl))
                    throw Invalid("End cap requires an exact native connector and positive CAD terminal reference.");
                if(JsonDefaults.Has(op,"reviewedService") || JsonDefaults.Has(op,"expectedSystemTypeId") || JsonDefaults.Has(op,"sourceTerminalId")){
                    if(JsonDefaults.String(op,"reviewedService") is not ("smoke" or "ventilation")) throw Invalid("Unknown reviewed air service.");
                    RequireIdOrRef(op,"expectedSystemTypeId"); RequireIdOrRef(op,"sourceTerminalId");
                }
                break;

            case "break_mep_curve":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementId", "breakPoint", "fraction"]);
                RequireIdOrRef(op, "elementId");
                ValidatePointOrFraction(op, "breakPoint", "fraction");
                break;

            case "insert_inline_accessory":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "mepCurveId", "symbolId", "family", "type", "position", "fraction", "connectEnds"]);
                RequireIdOrRef(op, "mepCurveId");
                var hasSym = op.TryGetProperty("symbolId", out _);
                var hasFam = op.TryGetProperty("family", out var famEl) && famEl.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(famEl.GetString());
                var hasTyp = op.TryGetProperty("type", out var typEl) && typEl.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(typEl.GetString());
                if (!hasSym && !(hasFam && hasTyp))
                    throw Invalid("insert_inline_accessory requires symbolId or both family and type.");
                if (hasSym) RequireIdOrRef(op, "symbolId");
                ValidatePointOrFraction(op, "position", "fraction");
                if (op.TryGetProperty("connectEnds", out var ce) && ce.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw Invalid("insert_inline_accessory connectEnds must be a boolean.");
                break;

            case "duplicate_mep_insulation_type":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "sourceTypeId", "materialId", "name"]);
                if (JsonDefaults.Int64(op, "sourceTypeId") is not > 0)
                    throw Invalid("Insulation duplicate source must be an existing native type.");
                RequireIdOrRef(op, "materialId");
                var newName = JsonDefaults.String(op, "name");
                if (string.IsNullOrWhiteSpace(newName) || newName.Length > 120 || newName.Trim() != newName || newName.Any(char.IsControl))
                    throw Invalid("Insulation duplicate type requires an explicit valid name.");
                break;

            case "add_mep_insulation":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "elementId", "insulationTypeId", "thicknessMm", "mode"]);
                RequireIdOrRef(op, "elementId");
                RequireIdOrRef(op, "insulationTypeId");
                var thk = PlanRules.Number(op, "thicknessMm");
                if (thk <= 0.0 || thk > 500.0)
                    throw Invalid("add_mep_insulation thicknessMm must be in (0, 500].");
                if (op.TryGetProperty("mode", out _))
                {
                    var mode = JsonDefaults.String(op, "mode");
                    if (mode is null || !InsulationModes.Contains(mode, StringComparer.Ordinal))
                        throw Invalid("add_mep_insulation mode must be 'insulation' or 'lining'.");
                }
                break;

            case "create_flex_mep":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "kind", "typeId", "systemTypeId", "levelId", "points", "diameterMm", "widthMm", "heightMm"]);
                var kind = JsonDefaults.String(op, "kind");
                if (kind is null || !FlexKinds.Contains(kind, StringComparer.Ordinal))
                    throw Invalid("create_flex_mep kind must be 'pipe' or 'duct'.");
                RequireIdOrRef(op, "typeId");
                RequireIdOrRef(op, "systemTypeId");
                RequireIdOrRef(op, "levelId");
                if (!op.TryGetProperty("points", out var pts) || pts.ValueKind != JsonValueKind.Array)
                    throw Invalid("create_flex_mep requires a points array.");
                var ptCount = 0;
                foreach (var p in pts.EnumerateArray())
                {
                    if (p.ValueKind != JsonValueKind.Object) throw Invalid("create_flex_mep points must be objects.");
                    PlanRules.Number(p, "xMm");
                    PlanRules.Number(p, "yMm");
                    if (p.TryGetProperty("zMm", out _)) PlanRules.Number(p, "zMm");
                    ptCount++;
                }
                if (ptCount < 2 || ptCount > 64)
                    throw Invalid("create_flex_mep points must contain 2..64 points.");
                if (op.TryGetProperty("diameterMm", out _))
                {
                    var d = PlanRules.Number(op, "diameterMm");
                    if (d <= 0.0 || d > 5000.0) throw Invalid("create_flex_mep diameterMm must be in (0, 5000].");
                }
                if (op.TryGetProperty("widthMm", out _))
                {
                    var w = PlanRules.Number(op, "widthMm");
                    if (w <= 0.0 || w > 5000.0) throw Invalid("create_flex_mep widthMm must be in (0, 5000].");
                }
                if (op.TryGetProperty("heightMm", out _))
                {
                    var h = PlanRules.Number(op, "heightMm");
                    if (h <= 0.0 || h > 5000.0) throw Invalid("create_flex_mep heightMm must be in (0, 5000].");
                }
                break;

            default:
                throw Invalid($"Unsupported MEP advanced routing operation '{type}'.");
        }
    }

    private static void ValidatePointOrFraction(JsonElement op, string pointField, string fracField)
    {
        var hasPt = op.TryGetProperty(pointField, out var pt);
        var hasFrac = op.TryGetProperty(fracField, out _);
        if (hasPt == hasFrac)
            throw Invalid($"Requires exactly one of {pointField} or {fracField}.");
        if (hasPt)
        {
            if (pt.ValueKind != JsonValueKind.Object) throw Invalid($"{pointField} must be an object.");
            PlanRules.Number(pt, "xMm");
            PlanRules.Number(pt, "yMm");
            if (pt.TryGetProperty("zMm", out _)) PlanRules.Number(pt, "zMm");
        }
        else
        {
            var f = PlanRules.Number(op, fracField);
            if (f <= 0.02 || f >= 0.98)
                throw Invalid($"{fracField} must be in (0.02, 0.98).");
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
        var ok = (val.ValueKind == JsonValueKind.Number && val.TryGetInt64(out var id) && id > 0) ||
                 (val.ValueKind == JsonValueKind.String && val.GetString() is { } s && s.StartsWith('@') && s.Length > 1);
        if (!ok) throw Invalid($"{field} must be a positive element ID or @reference.");
    }
}
