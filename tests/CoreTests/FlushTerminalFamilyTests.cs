using System.Text.Json;
using RevitAutoV27;

internal static class FlushTerminalFamilyTests
{
    internal static void Run(Action<string, Action> test)
    {
        const string kind = "mep_duct_terminal_flush";
        static Dictionary<string, object> Input(string system) => new()
        {
            ["operationType"]="generate_parametric_family", ["geometryKind"]="mep_duct_terminal_flush",
            ["familyName"]="Terminal", ["widthMm"]=600, ["heightMm"]=400, ["depthMm"]=15,
            ["templatePath"]="metric.rft", ["saveRfaPath"]="terminal.rfa", ["loadIntoProject"]=false,
            ["systemType"]=system
        };
        static void Check(Dictionary<string, object> op) =>
            ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(op));
        foreach (var system in new[] { "SupplyAir", "ExhaustAir", "ReturnAir" })
            test($"Flush terminal accepts {system}", () => Check(Input(system)));
        test("Flush terminal readback rejects an inward neck, reversed port and extra connectors", () =>
        {
            static bool Verify(double min=0, double max=15, double dist=0, double normal=-1, int count=1) =>
                ParametricFamilyGeneratorRules.FlushEnvelopeMatches(min,max,15,dist,normal,count);
            if (!Verify() || Verify(min:-.01) || Verify(max:14.9) || Verify(dist:.1) ||
                Verify(normal:1) || Verify(count:2) || Verify(min:double.NaN))
                throw new Exception("Invalid flush readback contract.");
        });
        test("Flush terminal is isolated from project operations", () =>
        {
            if (!ParametricFamilyGeneratorRules.IsIsolatedArtifact(kind)) throw new Exception("Expected isolation.");
        });
        foreach (var (field, value) in new (string, object)[] {
            ("depthMm",0), ("depthMm",501), ("heightMm",1), ("widthMm",0), ("systemType","Sanitary"),
            ("loadIntoProject",true), ("templatePath","template.rfa"), ("saveRfaPath","model.rvt"),
            ("pressureClass","PN16"), ("lengthMm",500) })
            test($"Flush terminal rejects {field}={value}", () =>
            {
                var input = Input("ExhaustAir"); input[field] = value;
                try { Check(input); } catch (BridgeException) { return; }
                throw new Exception("Invalid terminal configuration was accepted.");
            });
    }
}
