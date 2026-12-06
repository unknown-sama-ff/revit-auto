using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #41: generate_parametric_family.
internal static class ParametricFamilyGeneratorRules
{
    public static readonly string[] GeometryKinds = ["box_extrusion", "canopy_extrusion", "louver_array"];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        if (type != "generate_parametric_family")
            throw Invalid($"Unsupported parametric family operation '{type}'.");

        ValidateAllowed(op, [
            "operationType", "id", "dependencies", "familyName", "templatePath",
            "geometryKind", "widthMm", "depthMm", "heightMm", "count", "spacingMm", "loadIntoProject"
        ]);

        var name = JsonDefaults.String(op, "familyName");
        if (string.IsNullOrWhiteSpace(name) || name.Length > 64 || !name.All(c => char.IsLetterOrDigit(c) || c is '_' or '-'))
            throw Invalid("generate_parametric_family familyName must be 1..64 chars of letters, digits, '_', or '-'.");

        var geomKind = JsonDefaults.String(op, "geometryKind") ?? "box_extrusion";
        if (!GeometryKinds.Contains(geomKind, StringComparer.Ordinal))
            throw Invalid($"generate_parametric_family geometryKind must be one of: {string.Join(", ", GeometryKinds)}.");

        ValidateDimension(op, "widthMm", 20.0, 50000.0);
        ValidateDimension(op, "depthMm", 20.0, 50000.0);
        ValidateDimension(op, "heightMm", 20.0, 50000.0);

        if (op.TryGetProperty("templatePath", out var tp))
        {
            var s = tp.ValueKind == JsonValueKind.String ? tp.GetString() : null;
            if (string.IsNullOrWhiteSpace(s) || !s.EndsWith(".rft", StringComparison.OrdinalIgnoreCase))
                throw Invalid("generate_parametric_family templatePath must end with .rft.");
        }
        if (op.TryGetProperty("count", out var cnt))
        {
            if (cnt.ValueKind != JsonValueKind.Number || !cnt.TryGetInt32(out var cv) || cv < 1 || cv > 50)
                throw Invalid("generate_parametric_family count must be an integer in [1, 50].");
        }
        if (op.TryGetProperty("spacingMm", out _))
            ValidateDimension(op, "spacingMm", 20.0, 10000.0);
        if (op.TryGetProperty("loadIntoProject", out var lip) && lip.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("generate_parametric_family loadIntoProject must be a boolean.");
    }

    private static void ValidateDimension(JsonElement op, string field, double min, double max)
    {
        var v = PlanRules.Number(op, field);
        if (v < min || v > max)
            throw Invalid($"generate_parametric_family {field} must be in [{min}, {max}].");
    }

    private static void ValidateAllowed(JsonElement obj, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in obj.EnumerateObject())
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
    }
}
