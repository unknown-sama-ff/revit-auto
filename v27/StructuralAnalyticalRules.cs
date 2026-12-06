using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #43:
// create_analytical_member, create_analytical_panel.
internal static class StructuralAnalyticalRules
{
    public static readonly string[] MemberRoles = ["Beam", "Column", "Girder", "Member"];
    public static readonly string[] PanelRoles = ["Floor", "Wall", "Panel"];

    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        switch (type)
        {
            case "create_analytical_member":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "start", "end", "structuralRole"]);
                var s = RequirePoint3D(op, "start");
                var e = RequirePoint3D(op, "end");
                if (Math.Sqrt(Math.Pow(e.X - s.X, 2) + Math.Pow(e.Y - s.Y, 2) + Math.Pow(e.Z - s.Z, 2)) < 50.0)
                    throw Invalid("create_analytical_member start and end must be at least 50 mm apart.");
                if (op.TryGetProperty("structuralRole", out _))
                {
                    var role = JsonDefaults.String(op, "structuralRole");
                    if (role is null || !MemberRoles.Contains(role, StringComparer.Ordinal))
                        throw Invalid($"create_analytical_member structuralRole must be one of: {string.Join(", ", MemberRoles)}.");
                }
                break;

            case "create_analytical_panel":
                ValidateAllowed(op, ["operationType", "id", "dependencies", "boundary", "structuralRole", "thicknessMm"]);
                if (!op.TryGetProperty("boundary", out var bnd) || bnd.ValueKind != JsonValueKind.Array)
                    throw Invalid("create_analytical_panel requires a boundary array of 3+ points.");
                var count = 0;
                foreach (var p in bnd.EnumerateArray())
                {
                    if (p.ValueKind != JsonValueKind.Object) throw Invalid("boundary points must be objects.");
                    PlanRules.Number(p, "xMm"); PlanRules.Number(p, "yMm");
                    if (p.TryGetProperty("zMm", out _)) PlanRules.Number(p, "zMm");
                    count++;
                }
                if (count < 3) throw Invalid("create_analytical_panel boundary requires at least 3 points.");
                if (op.TryGetProperty("structuralRole", out _))
                {
                    var role = JsonDefaults.String(op, "structuralRole");
                    if (role is null || !PanelRoles.Contains(role, StringComparer.Ordinal))
                        throw Invalid($"create_analytical_panel structuralRole must be one of: {string.Join(", ", PanelRoles)}.");
                }
                if (op.TryGetProperty("thicknessMm", out _))
                {
                    var thk = PlanRules.Number(op, "thicknessMm");
                    if (thk <= 0.0 || thk > 5000.0)
                        throw Invalid("create_analytical_panel thicknessMm must be in (0, 5000].");
                }
                break;

            default:
                throw Invalid($"Unsupported analytical operation '{type}'.");
        }
    }

    private static (double X, double Y, double Z) RequirePoint3D(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var pt) || pt.ValueKind != JsonValueKind.Object)
            throw Invalid($"{field} must be an object with xMm, yMm, zMm.");
        return (PlanRules.Number(pt, "xMm"), PlanRules.Number(pt, "yMm"), PlanRules.Number(pt, "zMm"));
    }

    private static void ValidateAllowed(JsonElement obj, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in obj.EnumerateObject())
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
    }
}
