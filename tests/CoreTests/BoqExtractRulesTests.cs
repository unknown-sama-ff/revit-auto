using System.Text.Json;
using RevitAutoV27;

internal static class BoqExtractRulesTests
{
    private static JsonElement Json(string s) => JsonDocument.Parse(s).RootElement.Clone();

    private static void Throws(string code, Action action)
    {
        try { action(); }
        catch (BridgeException e) when (e.Code == code) { return; }
        throw new Exception("Expected BridgeException code: " + code);
    }

    public static void Run(Action<string, Action> test)
    {
        test("BOQ railing attribution uses native hosts and refuses ambiguous or absent evidence", () =>
        {
            if (BoqExtractRules.ResolveRailingLevel(100, 200, [300]) != (100L, "native-railing-level") ||
                BoqExtractRules.ResolveRailingLevel(null, 200, [300]) != (200L, "native-host-level") ||
                BoqExtractRules.ResolveRailingLevel(null, null, [300, 300]) != (300L, "native-stair-association") ||
                BoqExtractRules.ResolveRailingLevel(null, null, [300, 400]).LevelId != null ||
                BoqExtractRules.ResolveRailingLevel(null, null, [300, -1]).LevelId != null ||
                BoqExtractRules.ResolveRailingLevel(null, null, []).LevelId != null)
                throw new Exception("Unexpected railing level or evidence.");
        });

        test("BoqExtractRules parses default and filtered requests", () =>
        {
            var def = BoqExtractRules.Parse(Json("{}"));
            if (!def.IncludeDetails || def.MaxDetailRows != BoqExtractRules.DefaultMaxDetailRows)
                throw new Exception("Default BOQ request mismatch.");

            var filtered = BoqExtractRules.Parse(Json("""
            {
              "disciplines": ["Architecture", "Structure"],
              "categories": ["OST_Walls", "OST_StructuralColumns"],
              "levels": ["1F", "2F"],
              "includeDetails": false,
              "maxDetailRows": 500
            }
            """));
            if (filtered.IncludeDetails || filtered.MaxDetailRows != 500 || filtered.Disciplines?.Count != 2 || filtered.Categories?.Count != 2 || filtered.Levels?.Count != 2)
                throw new Exception("Filtered BOQ request mismatch.");
        });

        test("BoqExtractRules rejects unknown fields, invalid disciplines, and out-of-range maxDetailRows", () =>
        {
            Throws("invalid_boq_extract_request", () => BoqExtractRules.Parse(Json("""{"unknownField": 1}""")));
            Throws("invalid_boq_extract_request", () => BoqExtractRules.Parse(Json("""{"disciplines": ["InvalidDisc"]}""")));
            Throws("invalid_boq_extract_request", () => BoqExtractRules.Parse(Json("""{"maxDetailRows": 99999}""")));
            Throws("invalid_boq_extract_request", () => BoqExtractRules.Parse(Json("""{"includeDetails": "yes"}""")));
        });

        test("BoqExtractRules classifies Architecture, Structure, MEP, Site, and Other categories", () =>
        {
            if (BoqExtractRules.ClassifyDiscipline("OST_Walls") != "Architecture") throw new Exception();
            if (BoqExtractRules.ClassifyDiscipline("OST_StructuralFraming") != "Structure") throw new Exception();
            if (BoqExtractRules.ClassifyDiscipline("OST_PipeCurves") != "MEP") throw new Exception();
            if (BoqExtractRules.ClassifyDiscipline("OST_Toposolid") != "Site") throw new Exception();
            if (BoqExtractRules.ClassifyDiscipline("OST_GenericModel") != "Other") throw new Exception();
        });
    }
}
