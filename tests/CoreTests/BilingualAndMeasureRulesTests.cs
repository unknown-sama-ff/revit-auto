using System.Text.Json;
using RevitAutoV27;

internal static class BilingualAndMeasureRulesTests
{
    internal static void Run(Action<string, Action> test)
    {
        test("bilingual Revit name map resolves Chinese and English categories and parameters canonically", () =>
        {
            void ExpectCat(string input, string expected)
            {
                if (!BilingualRevitNameMap.TryResolveBuiltInCategoryName(input, out var actual) || actual != expected)
                    throw new Exception($"Category '{input}' resolved to '{actual}', expected '{expected}'.");
            }
            void ExpectParam(string input, string expected)
            {
                if (!BilingualRevitNameMap.TryResolveBuiltInParameterName(input, out var actual) || actual != expected)
                    throw new Exception($"Parameter '{input}' resolved to '{actual}', expected '{expected}'.");
            }

            ExpectCat("墙", "OST_Walls");
            ExpectCat("Walls", "OST_Walls");
            ExpectCat("OST_Walls", "OST_Walls");
            ExpectCat("结构框架", "OST_StructuralFraming");
            ExpectCat("Structural Framing", "OST_StructuralFraming");
            ExpectCat("电缆桥架", "OST_CableTray");
            ExpectCat("照明设备", "OST_LightingFixtures");
            ExpectCat("地形实体", "OST_Toposolid");

            ExpectParam("底部偏移", "WALL_BASE_OFFSET");
            ExpectParam("Base Offset", "WALL_BASE_OFFSET");
            ExpectParam("BIP:WALL_BASE_OFFSET", "WALL_BASE_OFFSET");
            ExpectParam("标记", "ALL_MODEL_MARK");
            ExpectParam("Mark", "ALL_MODEL_MARK");
            ExpectParam("结构材质", "STRUCTURAL_MATERIAL_PARAM");
            ExpectParam("防火等级", "FIRE_RATING");

            if (BilingualRevitNameMap.TryResolveBuiltInCategoryName("未知类别XYZ", out _))
                throw new Exception("Unknown category should not resolve.");
            if (BilingualRevitNameMap.CategoryAliasCount < 100 || BilingualRevitNameMap.ParameterAliasCount < 100)
                throw new Exception("Bilingual alias coverage unexpectedly small.");
        });

        test("model relations and geometry measure rules validate bounds and compute exact box gap", () =>
        {
            var rel = ModelRelationsAndMeasureRules.Parse(JsonDocument.Parse("""{"mode":"relations","elementIds":[10,20,10],"nearRadiusMm":300,"maxNearPerElement":15}""").RootElement);
            if (rel.Mode != "relations" || rel.ElementIds.Length != 2 || rel.NearRadiusMm != 300 || rel.MaxNearPerElement != 15)
                throw new Exception("Relations request parse failed.");

            var meas = ModelRelationsAndMeasureRules.Parse(JsonDocument.Parse("""{"mode":"measure","elementIds":[42],"includeFaceNormals":false}""").RootElement);
            if (meas.Mode != "measure" || meas.IncludeFaceNormals)
                throw new Exception("Measure request parse failed.");

            // Overlapping boxes have 0 gap; separated by (300, 400, 0) mm have 500 mm gap.
            if (ModelRelationsAndMeasureRules.BoxGapMm(0, 0, 0, 1000, 1000, 1000, 500, 500, 500, 1500, 1500, 1500) != 0)
                throw new Exception("Overlapping box gap must be 0.");
            if (ModelRelationsAndMeasureRules.BoxGapMm(0, 0, 0, 100, 100, 100, 400, 500, 50, 600, 600, 200) != 500)
                throw new Exception("3-4-5 separated box gap must be 500 mm.");

            bool threwMode = false;
            try { ModelRelationsAndMeasureRules.Parse(JsonDocument.Parse("""{"mode":"bogus","elementIds":[1]}""").RootElement); }
            catch (BridgeException ex) when (ex.Code == "invalid_geometry_inspect_mode") { threwMode = true; }
            if (!threwMode) throw new Exception("Invalid mode must fail closed.");

            bool threwEmpty = false;
            try { ModelRelationsAndMeasureRules.Parse(JsonDocument.Parse("""{"mode":"measure","elementIds":[]}""").RootElement); }
            catch (BridgeException ex) when (ex.Code == "invalid_element_ids") { threwEmpty = true; }
            if (!threwEmpty) throw new Exception("Empty elementIds must fail closed.");
        });
    }
}
