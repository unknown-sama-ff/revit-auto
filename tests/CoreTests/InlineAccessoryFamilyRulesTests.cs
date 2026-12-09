using System.Text.Json;
using RevitAutoV27;

internal static class InlineAccessoryFamilyRulesTests
{
    private const string Pipe = """{"operationType":"generate_parametric_family","familyName":"PipeCoord","geometryKind":"mep_inline_pipe_accessory","lengthMm":240,"diameterMm":100,"systemType":"FireProtectWet","pressureClass":"PN16","templatePath":"template.rft","saveRfaPath":"family.rfa","loadIntoProject":false}""";
    private const string Duct = """{"operationType":"generate_parametric_family","familyName":"DuctCoord","geometryKind":"mep_inline_duct_accessory","lengthMm":250,"widthMm":600,"heightMm":300,"systemType":"ExhaustAir","templatePath":"template.rft","saveRfaPath":"family.rfa","loadIntoProject":false}""";

    private static void Validate(string input)
    {
        using var doc = JsonDocument.Parse(input);
        ParametricFamilyGeneratorRules.Validate(doc.RootElement);
    }

    internal static void Run(Action<string, Action> test)
    {
        test("inline coordination accessories accept exact pipe and duct profiles", () =>
        {
            Validate(Pipe);
            Validate(Duct);
            Validate(Pipe.Replace("FireProtectWet", "Sanitary"));
            Validate(Duct.Replace("ExhaustAir", "SupplyAir"));
        });
        test("inline coordination accessories reject wrong category fields, systems, implicit paths and loading", () =>
        {
            foreach (var json in new[]
            {
                Pipe.Replace("FireProtectWet","ExhaustAir"),
                Duct.Replace("ExhaustAir","Sanitary"),
                Duct.Replace("widthMm","diameterMm"),
                Pipe.Replace("diameterMm","widthMm"),
                Pipe.Replace("PN16","1.6 MPa certified"),
                Pipe.Replace("lengthMm","depthMm"),
                Duct.Replace("false","true"),
                Duct.Replace("templatePath","defaultTemplate"),
                Pipe.Replace("family.rfa","family.rvt")
            })
            {
                try { Validate(json); }
                catch (BridgeException e) when (e.Code == "invalid_operation") { continue; }
                throw new Exception("Unexpectedly accepted " + json);
            }
        });
    }
}
