namespace RevitAutoV27;

internal static class MepServiceIdentityRules
{
    internal const string Prefix = "RA-SERVICE:";
    internal static string? Resolve(string discipline, params string?[] clues)
    {
        var tokens = discipline switch {
            "tray" => new (string Role,string[] Names)[] {
                ("powerTray",["强电桥架","CABLETRAY_DLZZ","residential power","power tray"]),
                ("fireTray",["消防桥架","火灾报警桥架","CABLETRAY_bAOJING","fire alarm","fire service tray"]),
                ("weakTray",["弱电桥架","CABLETRAY_RUODIAN","weak-current","weak current"]) },
            "pipe" => new (string Role,string[] Names)[] {
                ("hydrant",["消火栓","hydrant"]),
                ("sprinkler",["自动喷淋","喷淋","sprinkler","B1 SP coordination"]),
                ("domestic",["生活给水","生活冷水","DomesticColdWater","domestic cold water","coordination cold water"]) },
            "duct" => new (string Role,string[] Names)[] {
                ("smoke",["排烟","防烟","加压送风","smoke exhaust","smoke extract","pressurization"]),
                ("ventilation",["普通通风","普通送排风","ventilation"]) },
            _ => []
        };
        var explicitRoles = tokens.Where(r => clues.Any(c => c?.Contains(Marker(r.Role), StringComparison.OrdinalIgnoreCase) == true)).Select(r => r.Role).ToArray();
        if (explicitRoles.Length != 0) return Agree(explicitRoles);
        return Agree(tokens.Where(r => r.Names.Any(n => clues.Any(c => c?.Contains(n,StringComparison.OrdinalIgnoreCase)==true))).Select(r=>r.Role));
    }
    internal static string? Agree(IEnumerable<string?> values)
    {
        var found = values.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.Ordinal).Take(2).ToArray();
        return found.Length == 1 ? found[0] : null;
    }
    internal static string Marker(string role) => Prefix + role + ";";
    internal static string Append(string? existing, string role) {
        var marker = Marker(role);
        if (existing?.Contains(marker,StringComparison.OrdinalIgnoreCase)==true) return existing;
        return string.IsNullOrEmpty(existing) ? marker : existing + " " + marker;
    }
}
