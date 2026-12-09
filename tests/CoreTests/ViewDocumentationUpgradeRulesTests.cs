using System.Text.Json;
using RevitAutoV27;

internal static class ViewDocumentationUpgradeRulesTests
{
    public static void Run(Action<string, Action> test)
    {
        static JsonElement Json(string s) => JsonDocument.Parse(s).RootElement.Clone();

        test("Extended view filter composes negative rules and accepts detach-only requests", () =>
        {
            foreach (var join in new[] { "and", "or" })
                ViewDocumentationUpgradeRules.Validate(Json($$"""{"operationType":"set_view_filter_override","viewId":1,"filterName":"QA","categories":["OST_Walls"],"logicalOp":"{{join}}","rules":[{"parameterName":"Comments","evaluator":"notContains","value":"old"},{"parameterName":"Mark","evaluator":"notEquals","value":"X"}],"projectionLineColor":{"red":1,"green":2,"blue":3},"cutLineColor":{"red":4,"green":5,"blue":6} }"""));
            ViewDocumentationUpgradeRules.Validate(Json("""{"operationType":"set_view_filter_override","viewId":1,"filterName":"QA","removeFromView":true}"""));
        });
        test("Extended view filter rejects ambiguous, malformed, and destructive combinations", () =>
        {
            foreach (var suffix in new[] {
                """ "removeFromView":true,"visible":false """, """ "logicalOp":"or","categories":["OST_Walls"] """,
                """ "categories":["OST_Walls"],"rules":[] """, """ "categories":["OST_Walls"],"projectionLineColor":{"red":-1,"green":0,"blue":0} """,
                """ "categories":["OST_Walls"],"rules":[{"parameterName":"X","evaluator":"notContains","value":1}] """,
                """ "categories":["OST_Walls"],"rule":{"parameterName":"X","evaluator":"equals","value":"a"},"rules":[{"parameterName":"Y","evaluator":"equals","value":"b"}] """
            })
            {
                try { ViewDocumentationUpgradeRules.Validate(Json("""{"operationType":"set_view_filter_override","viewId":1,"filterName":"QA",""" + suffix + "}")); }
                catch (BridgeException ex) when (ex.Code == "invalid_operation") { continue; }
                throw new Exception("Invalid filter accepted: " + suffix);
            }
        });

        test("ViewDocumentationUpgradeRules accepts valid elevation, callout, template, and filter ops", () =>
        {
            var plan = Json("""
            [
              {"operationType":"create_elevation_views","id":"elev1","planViewId":101,"center":{"xMm":10000,"yMm":8000},"offsetMm":6000,"directions":["North","South","East","West"],"namePrefix":"Building Elev","scale":100},
              {"operationType":"create_callout_view","id":"call1","parentViewId":101,"name":"Stair Detail 1","min":{"xMm":0,"yMm":0},"max":{"xMm":3000,"yMm":2500},"scale":25},
              {"operationType":"apply_view_template","id":"tpl1","viewId":"@call1","templateName":"Architectural Plan"},
              {"operationType":"set_view_filter_override","id":"flt1","viewId":"@call1","filterName":"Fire Rated Walls","categories":["OST_Walls"],"rule":{"parameterName":"Comments","evaluator":"contains","value":"FIRE"},"visible":true,"surfaceColor":{"red":220,"green":40,"blue":40},"transparency":20,"halftone":false}
            ]
            """);
            if (PlanRules.Validate(plan).Count != 4)
                throw new Exception("Expected all 4 Slice #31 operations to validate.");
        });

        test("ViewDocumentationUpgradeRules rejects invalid elevation, callout, template, and filter inputs", () =>
        {
            foreach (var bad in new[]
            {
                """[{"operationType":"create_elevation_views","planViewId":101,"center":{"xMm":0,"yMm":0},"directions":["North","North"]}]""",
                """[{"operationType":"create_elevation_views","planViewId":101,"center":{"xMm":0,"yMm":0},"offsetMm":100}]""",
                """[{"operationType":"create_callout_view","parentViewId":101,"name":"Tiny","min":{"xMm":0,"yMm":0},"max":{"xMm":20,"yMm":20}}]""",
                """[{"operationType":"apply_view_template","viewId":101,"templateViewId":202,"templateName":"Dup"}]""",
                """[{"operationType":"apply_view_template","viewId":101}]""",
                """[{"operationType":"set_view_filter_override","viewId":101,"filterName":"BadCat","categories":["Walls"]}]""",
                """[{"operationType":"set_view_filter_override","viewId":101,"filterName":"BadColor","categories":["OST_Walls"],"surfaceColor":{"red":300,"green":0,"blue":0}}]"""
            })
            {
                try
                {
                    PlanRules.Validate(Json(bad));
                    throw new Exception("Expected rejection for: " + bad);
                }
                catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
            }
        });
    }
}
