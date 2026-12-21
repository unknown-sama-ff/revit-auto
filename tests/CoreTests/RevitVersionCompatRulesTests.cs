using RevitAutoV27;
using static RevitAutoV27.RevitVersionCompatRules;

internal static class RevitVersionCompatRulesTests
{
    public static void Run(Action<string, Action> test)
    {
        static void Check(bool condition)
        {
            if (!condition) throw new Exception("Revit compatibility invariant failed.");
        }

        test("Revit compatibility: fixed three-year framework/API matrix, no fallback", () =>
        {
            Check(SupportedYears.SequenceEqual(new[] { 2025, 2026, 2027 }));
            foreach (var year in SupportedYears)
            {
                var target = Resolve(year);
                Check(target.Year == year && target.ApiMajor == year - 2000);
                Check(target.Framework == (year == 2027 ? "net10.0-windows" : "net8.0-windows"));
                Check(target.MatchesRuntime(year.ToString(), target.ApiMajor, target.ApiMajor));
                Check(!target.MatchesRuntime(year.ToString(), target.ApiMajor, target.ApiMajor + 1));
                Check(!target.MatchesRuntime(year.ToString(), null, target.ApiMajor));
                Check(!target.MatchesRuntime(null, target.ApiMajor, target.ApiMajor));
                Check(!target.MatchesRuntime((year - 1).ToString(), target.ApiMajor, target.ApiMajor));
            }
        });
        test("Revit compatibility: unsupported previous or future releases are rejected", () =>
        {
            foreach (var year in new[] { 0, 2023, 2024, 2028 })
            {
                try { Resolve(year); }
                catch (ArgumentOutOfRangeException) { continue; }
                throw new Exception($"Unexpected support for {year}.");
            }
        });
        test("Revit compatibility: output, slot and trigger are year-isolated; 2027 layout retained", () =>
        {
            foreach (var year in SupportedYears)
            {
                var target = Resolve(year);
                var suffix = year == 2027 ? "" : "-revit" + year;
                var folder = year == 2027 ? "net10.0-windows-v27-family-snapshot-0400" : "net8.0-windows" + suffix;
                Check(target.CoreOutput == Path.Combine("v27", "bin", "Release", folder));
                Check(target.HostOutput == Path.Combine("v27-hotload", "bin", "Release", "host" + suffix));
                Check(target.HotOutput == Path.Combine("v27", "bin", "Release", "hot-dev" + suffix));
                Check(target.Trigger == (year == 2027 ? "hot-reload.trigger" : $"hot-reload-{year}.trigger"));
            }
        });
        test("Revit compatibility: exact native probes and active dialog hook gate advertised features", () =>
        {
            var active = new Probes(true, true, true, true, true, true, true);
            foreach (var year in SupportedYears)
            {
                var target = Resolve(year);
                foreach (var feature in new[] { "local-test-copy-lifecycle", "controlled-rebar-creation",
                    "architecture-finish-site-v1", ModalDialogPolicyRules.Feature })
                {
                    Check(target.Allows(feature, active));
                    Check(!target.Allows(feature, default));
                }
                Check(target.Allows("build-fingerprint", default));
                Check(!target.Allows("local-test-copy-lifecycle", active with { NativeEditMode = false }));
                Check(!target.Allows("architecture-finish-site-v1", active with { CanExcavate = false }));
                Check(!target.Allows("architecture-finish-site-v1", active with { Excavate = false }));
                Check(!target.Allows(ModalDialogPolicyRules.Feature, active with { DialogHandlerConnected = false }));
                Check(!target.Allows(ModalDialogPolicyRules.Feature, active with { DialogOverride = false }));
                Check(target.Allows("controlled-rebar-creation", active with { TerminationsOverload = false }) == (year == 2025));
                Check(target.Allows("controlled-rebar-creation", active with { HooksOverload = false }) == (year >= 2026));
            }
        });
    }
}
