namespace RevitAutoV27;

// Shared by the standard add-in, the collectible core and the hot host.
// No Autodesk types: SDK probes stay at the integration boundary.
internal static class RevitVersionCompatRules
{
    internal static IReadOnlyList<int> SupportedYears { get; } = Array.AsReadOnly(new[] { 2025, 2026, 2027 });

    internal sealed record Target(int Year, string Framework, int ApiMajor)
    {
        internal string CoreFolder => Year == 2027 ? "net10.0-windows-v27-family-snapshot-0400" : $"net8.0-windows-revit{Year}";
        internal string HostFolder => Year == 2027 ? "host" : $"host-revit{Year}";
        internal string HotFolder => Year == 2027 ? "hot-dev" : $"hot-dev-revit{Year}";
        internal string Trigger => Year == 2027 ? "hot-reload.trigger" : $"hot-reload-{Year}.trigger";
        internal string CoreOutput => Path.Combine("v27", "bin", "Release", CoreFolder);
        internal string HostOutput => Path.Combine("v27-hotload", "bin", "Release", HostFolder);
        internal string HotOutput => Path.Combine("v27", "bin", "Release", HotFolder);

        internal bool MatchesRuntime(string? year, int? api, int? ui) =>
            year == Year.ToString(System.Globalization.CultureInfo.InvariantCulture) && api == ApiMajor && ui == ApiMajor;

        // Never assume a supported year alone proves that a native API or a host hook is present.
        internal bool Allows(string feature, Probes probes) => feature switch
        {
            "local-test-copy-lifecycle" => probes.NativeEditMode,
            "architecture-finish-site-v1" => probes.CanExcavate && probes.Excavate,
            "controlled-rebar-creation" => Year == 2025 ? probes.HooksOverload : probes.TerminationsOverload,
            "modal-dialog-policy-v1" => probes.DialogHandlerConnected && probes.DialogOverride,
            _ => true
        };
    }

    internal readonly record struct Probes(bool NativeEditMode, bool CanExcavate, bool Excavate,
        bool HooksOverload, bool TerminationsOverload, bool DialogHandlerConnected, bool DialogOverride);

    internal static Target Resolve(int year)
    {
        if (!SupportedYears.Contains(year))
            throw new ArgumentOutOfRangeException(nameof(year), year, "Unsupported RevitYear. Use 2025, 2026 or 2027.");
        return new Target(year, year == 2027 ? "net10.0-windows" : "net8.0-windows", year - 2000);
    }

#if REVIT2025
    internal static Target Build { get; } = Resolve(2025);
#elif REVIT2026
    internal static Target Build { get; } = Resolve(2026);
#elif REVIT2027
    internal static Target Build { get; } = Resolve(2027);
#endif
}
