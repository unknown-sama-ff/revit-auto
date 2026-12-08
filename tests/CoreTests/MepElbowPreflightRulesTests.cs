using RevitAutoV27;

internal static class MepElbowPreflightRulesTests
{
    public static void Run(Action<string, Action> test)
    {
        test("Elbow clearance counts both independently measured takeouts", () =>
        {
            if (MepElbowPreflightRules.RequireLength("offset", 480, 152, 170, 1) != 158)
                throw new Exception("Wrong remaining segment length.");
        });
        test("Elbow clearance rejects the exact native minimum and identifies the segment", () =>
        {
            try { _ = MepElbowPreflightRules.RequireLength("leg-2", 323, 152, 170, 1); }
            catch (BridgeException e) when (e.Code == "elbow_segment_too_short" &&
                e.Message.Contains("leg-2", StringComparison.Ordinal) && e.Details is not null) { return; }
            throw new Exception("Undersized segment did not fail with evidence.");
        });
        test("Nonfinite elbow takeout is unknown, not zero", () =>
        {
            try { _ = MepElbowPreflightRules.RequireLength("offset", 480, double.NaN, 170, 1); }
            catch (BridgeException e) when (e.Code == "elbow_takeout_unknown") { return; }
            throw new Exception("Unknown elbow takeout passed.");
        });
    }
}
