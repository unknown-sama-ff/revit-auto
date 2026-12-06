using System.Text.Json;
using RevitAutoV27;

internal static class Phase2BatchBRulesTests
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
        // Slice #39: coordinates, model groups, purge unused
        test("Slice39 coordination and purge operations accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "configure_project_coordinates", "eastWestMm": 10000, "northSouthMm": 20000, "elevationMm": 500, "angleToTrueNorthDeg": 15.5 },
              { "operationType": "create_model_group", "elementIds": [101, 102], "groupName": "Typical_Floor_Unit" },
              { "operationType": "place_model_group", "groupName": "Typical_Floor_Unit", "point": {"xMm": 6000, "yMm": 0, "zMm": 3000} },
              { "operationType": "purge_unused_elements", "dryRun": true, "maxDeleteCount": 50, "categories": ["OST_GenericModel"] }
            ]
            """));
        });

        test("Slice39 coordination and purge rejects invalid payloads", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"configure_project_coordinates"}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_model_group","elementIds":[]}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"place_model_group","groupTypeId":1,"groupName":"A","point":{"xMm":0,"yMm":0}}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"purge_unused_elements","maxDeleteCount":9999}]""")));
        });

        // Slice #40: structural reinforcement, beam system, brace
        test("Slice40 advanced structural operations accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "create_area_reinforcement", "hostElementId": 10, "boundary": [{"xMm":0,"yMm":0},{"xMm":4000,"yMm":0},{"xMm":4000,"yMm":4000},{"xMm":0,"yMm":4000}], "majorDirection": {"x":1,"y":0} },
              { "operationType": "create_path_reinforcement", "hostElementId": 10, "path": [{"xMm":0,"yMm":0},{"xMm":4000,"yMm":0}], "flip": false },
              { "operationType": "create_beam_system", "levelId": 5, "boundary": [{"xMm":0,"yMm":0},{"xMm":8000,"yMm":0},{"xMm":8000,"yMm":6000},{"xMm":0,"yMm":6000}], "spacingMm": 2000 },
              { "operationType": "create_structural_brace", "levelId": 5, "symbolId": 20, "start": {"xMm":0,"yMm":0,"zMm":0}, "end": {"xMm":3000,"yMm":0,"zMm":3000} }
            ]
            """));
        });

        test("Slice40 advanced structural rejects invalid spacing and degenerate brace", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_beam_system","levelId":5,"boundary":[{"xMm":0,"yMm":0},{"xMm":1000,"yMm":0},{"xMm":1000,"yMm":1000}],"spacingMm":50}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_structural_brace","levelId":5,"symbolId":20,"start":{"xMm":0,"yMm":0,"zMm":0},"end":{"xMm":10,"yMm":0,"zMm":0}}]""")));
        });

        // Slice #41: generate_parametric_family
        test("Slice41 generate_parametric_family accepts valid payloads and rejects bad names/dims", () =>
        {
            PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"Custom_Canopy_01","geometryKind":"canopy_extrusion","widthMm":3000,"depthMm":1500,"heightMm":200,"loadIntoProject":true}]"""));
            PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"Facade_Louver_01","geometryKind":"louver_array","widthMm":1200,"depthMm":80,"heightMm":40,"count":8,"spacingMm":150}]"""));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"Bad Name!","widthMm":1000,"depthMm":500,"heightMm":200}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"OK_Name","geometryKind":"sphere","widthMm":1000,"depthMm":500,"heightMm":200}]""")));
        });
    }
}
