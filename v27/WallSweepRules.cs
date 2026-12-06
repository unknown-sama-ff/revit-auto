using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #33: create_wall_sweep (wall sweeps & reveals: copings, cornices, baseboards, facade grooves).
internal static class WallSweepRules
{
    public static readonly string[] SweepTypes = ["Sweep", "Reveal"];
    public static readonly string[] Orientations = ["Horizontal", "Vertical"];
    public static readonly string[] WallSides = ["Exterior", "Interior"];
    public const int MaxBatchWalls = 200;

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        if (type != "create_wall_sweep")
            throw Invalid($"Unsupported wall sweep operation '{type}'.");

        ValidateAllowed(op, [
            "operationType", "id", "dependencies", "wallId", "wallIds",
            "sweepType", "orientation", "wallSide", "distanceMm", "fromTop",
            "wallSweepTypeId", "profileId", "materialId",
            "cutsWall", "isCutByInserts", "defaultSetbackMm"
        ]);

        var hasSingle = op.TryGetProperty("wallId", out _);
        var hasBatch = op.TryGetProperty("wallIds", out var wallIds);
        if (hasSingle == hasBatch)
            throw Invalid("create_wall_sweep requires exactly one of wallId or wallIds.");
        if (hasSingle) RequireIdOrRef(op, "wallId");
        if (hasBatch)
        {
            if (wallIds.ValueKind != JsonValueKind.Array)
                throw Invalid("create_wall_sweep wallIds must be an array.");
            var count = 0;
            foreach (var item in wallIds.EnumerateArray())
            {
                if (++count > MaxBatchWalls)
                    throw Invalid($"create_wall_sweep supports at most {MaxBatchWalls} wallIds per operation.");
                RequireElementIdValue(item, "wallIds[]");
            }
            if (count == 0)
                throw Invalid("create_wall_sweep wallIds must not be empty.");
        }

        if (op.TryGetProperty("sweepType", out _))
        {
            var st = JsonDefaults.String(op, "sweepType");
            if (st is null || !SweepTypes.Contains(st, StringComparer.Ordinal))
                throw Invalid("create_wall_sweep sweepType must be 'Sweep' or 'Reveal'.");
        }
        if (op.TryGetProperty("orientation", out _))
        {
            var ori = JsonDefaults.String(op, "orientation");
            if (ori is null || !Orientations.Contains(ori, StringComparer.Ordinal))
                throw Invalid("create_wall_sweep orientation must be 'Horizontal' or 'Vertical'.");
        }
        if (op.TryGetProperty("wallSide", out _))
        {
            var side = JsonDefaults.String(op, "wallSide");
            if (side is null || !WallSides.Contains(side, StringComparer.Ordinal))
                throw Invalid("create_wall_sweep wallSide must be 'Exterior' or 'Interior'.");
        }

        var dist = PlanRules.Number(op, "distanceMm");
        if (dist < -50000.0 || dist > 200000.0)
            throw Invalid("create_wall_sweep distanceMm must be in [-50000, 200000].");

        if (op.TryGetProperty("fromTop", out var ft) && ft.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("create_wall_sweep fromTop must be a boolean.");
        if (op.TryGetProperty("cutsWall", out var cw) && cw.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("create_wall_sweep cutsWall must be a boolean.");
        if (op.TryGetProperty("isCutByInserts", out var ic) && ic.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("create_wall_sweep isCutByInserts must be a boolean.");
        if (op.TryGetProperty("defaultSetbackMm", out _))
        {
            var sb = PlanRules.Number(op, "defaultSetbackMm");
            if (sb < 0.0 || sb > 10000.0)
                throw Invalid("create_wall_sweep defaultSetbackMm must be in [0, 10000].");
        }

        if (op.TryGetProperty("wallSweepTypeId", out _)) RequireIdOrRef(op, "wallSweepTypeId");
        if (op.TryGetProperty("profileId", out _)) RequireIdOrRef(op, "profileId");
        if (op.TryGetProperty("materialId", out _)) RequireIdOrRef(op, "materialId");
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
