namespace RevitAutoV27;

// Coordination ordering only: this does not declare a code-compliant route or authorize geometry edits.
internal static class MepCoordinationPriorityRules
{
    internal const double MinimumHeadroomMm=2200;
    internal static readonly string[] Advisories=["protect-gravity-slope","branch-yields-to-main","smaller-section-yields",
        "tray-above-water-if-verified","prefer-local-duct-drop-at-beam-if-clear","check-native-full-route"];
    internal static bool AllowsLocalOffset(string system,double clearanceMm,double configuredClearanceMm,bool clashesAbsent,bool topologyProved) =>
        system is ("pressure" or "duct" or "tray") && double.IsFinite(clearanceMm) && double.IsFinite(configuredClearanceMm) &&
        configuredClearanceMm >= MinimumHeadroomMm && clearanceMm >= configuredClearanceMm && clashesAbsent && topologyProved;
}

