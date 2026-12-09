using System.Text.Json;
using RevitAutoV27;

internal static class MepSystemTypeConfigTests
{
    public static void Run(Action<string, Action> test)
    {
        static MepSystemTypeConfigInput Parse(string json)
        {
            using var doc = JsonDocument.Parse(json);
            return MepSystemTypeConfigRules.Parse(doc.RootElement);
        }
        test("MEP system type accepts explicit target, RGB boundaries and named settings", () =>
        {
            var v = Parse("""{"systemTypeId":12,"abbreviation":"A","lineColor":{"r":0,"g":10,"b":255},"lineWeight":16,"linePatternId":8,"materialId":7}""");
            if (v.SystemTypeId.GetInt64() != 12 || v.Abbreviation != "A" || v.LineColor != new SystemTypeRgb(0,10,255) ||
                v.LineWeight != 16 || v.LinePatternId != 8 || v.MaterialId != 7 || v.CalculationLevel != null)
                throw new Exception("Parsed explicit edits differ.");
        });
        test("MEP system type accepts duplicate aliases and only requested fields", () =>
        {
            foreach (var level in new[] {"None","Flow","Performance","All"})
            {
                var v = Parse(JsonSerializer.Serialize(new { systemTypeId = "@clone", calculationLevel = level }));
                if (v.SystemTypeId.GetString() != "@clone" || v.CalculationLevel != level || v.LineColor != null ||
                    v.MaterialId != null || v.LineWeight != null || v.LinePatternId != null || v.Abbreviation != null)
                    throw new Exception("An omitted edit was materialized.");
            }
        });
        test("MEP calculation settings respect native classification rather than only enum membership", () =>
        {
            MepSystemTypeConfigRules.ValidateCalculation("SupplyAir", "All");
            MepSystemTypeConfigRules.ValidateCalculation("DomesticColdWater", "None");
            MepSystemTypeConfigRules.ValidateCalculation("Sanitary", "Flow");
            MepSystemTypeConfigRules.ValidateCalculation("FireProtectWet", "Performance");
            MepSystemTypeConfigRules.ValidateCalculation("Unknown", null);
            foreach (var pair in new[] { ("FireProtectWet", "Flow"), ("Sanitary", "All"), ("Vent", "All"), ("Unknown", "None") })
            {
                try { MepSystemTypeConfigRules.ValidateCalculation(pair.Item1, pair.Item2); }
                catch (BridgeException e) when (e.Code == "invalid_mep_system_type_config") { continue; }
                throw new Exception("Invalid calculation classification pair passed.");
            }
        });
        test("MEP system type rejects ambiguous targets, invalid values and unknown or duplicate input", () =>
        {
            foreach (var bad in new[]{ "{}", """{"systemTypeId":1}""", """{"calculationLevel":"None"}""",
                """{"systemTypeId":0,"calculationLevel":"None"}""", """{"systemTypeId":"@","calculationLevel":"Flow"}""",
                """{"systemTypeId":3,"calculationLevel":"Volume"}""", """{"systemTypeId":3,"calculationLevel":"0"}""",
                """{"systemTypeId":3,"lineColor":{"r":0,"g":1,"b":256}}""", """{"systemTypeId":3,"lineColor":{"r":1,"r":2,"b":0}}""",
                """{"systemTypeId":3,"lineWeight":17}""", """{"systemTypeId":3,"linePatternId":0}""",
                """{"systemTypeId":3,"materialId":null}""", """{"systemTypeId":3,"abbreviation":" "}""",
                """{"systemTypeId":3,"lineWeight":2,"lineWeight":3}""", """{"systemTypeId":3,"guess":true}""" })
            {
                try { Parse(bad); } catch (BridgeException e) when (e.Code == "invalid_mep_system_type_config") { continue; }
                throw new Exception("Invalid input passed: " + bad);
            }
        });
    }
}
