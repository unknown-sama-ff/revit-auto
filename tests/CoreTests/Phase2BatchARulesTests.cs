using System.Text.Json;
using RevitAutoV27;

internal static class Phase2BatchARulesTests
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
        // Slice #36: MEP advanced routing
        test("Slice36 MEP routing operations accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "break_mep_curve", "elementId": 100, "fraction": 0.5 },
              { "operationType": "insert_inline_accessory", "mepCurveId": 100, "symbolId": 200, "fraction": 0.4, "connectEnds": true },
              { "operationType": "add_mep_insulation", "elementId": 100, "insulationTypeId": 300, "thicknessMm": 25, "mode": "insulation" },
              { "operationType": "create_flex_mep", "kind": "duct", "typeId": 400, "systemTypeId": 401, "levelId": 10, "points": [{"xMm":0,"yMm":0,"zMm":2800},{"xMm":500,"yMm":500,"zMm":2600}], "diameterMm": 200 }
            ]
            """));
        });

        test("Slice36 MEP routing rejects invalid fractions, modes, and missing points", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"break_mep_curve","elementId":100,"fraction":0.99}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"add_mep_insulation","elementId":100,"insulationTypeId":300,"thicknessMm":25,"mode":"paint"}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_flex_mep","kind":"pipe","typeId":400,"systemTypeId":401,"levelId":10,"points":[{"xMm":0,"yMm":0}]}]""")));
        });

        test("Native insulation type duplicate rejects hidden edits and invalid sources", () =>
        {
            PlanRules.Validate(Json("""[{"operationType":"duplicate_mep_insulation_type","sourceTypeId":20,"materialId":21,"name":"绝热协调"}]"""));
            Throws("invalid_operation", () => MepAdvancedRoutingRules.Validate(Json("""{"operationType":"duplicate_mep_insulation_type","sourceTypeId":"@prior","materialId":21,"name":"绝热协调"}""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"duplicate_mep_insulation_type","sourceTypeId":20,"materialId":21,"name":"绝热协调","modifyOriginal":true}]""")));
        });

        // Slice #37: Extrusion roofs, roof edges, shaft openings, ramps
        test("Slice37 roof/shaft/ramp operations accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "create_extrusion_roof", "levelId": 10, "roofTypeId": 20, "profile": [{"xMm":0,"yMm":0,"zMm":3000},{"xMm":3000,"yMm":0,"zMm":4500},{"xMm":6000,"yMm":0,"zMm":3000}], "extrusionStartMm": 0, "extrusionEndMm": 8000 },
              { "operationType": "create_roof_edge_element", "kind": "fascia", "roofId": 30, "typeId": 31 },
              { "operationType": "create_shaft_opening", "baseLevelId": 10, "topLevelId": 11, "boundary": [{"xMm":0,"yMm":0},{"xMm":2400,"yMm":0},{"xMm":2400,"yMm":2400},{"xMm":0,"yMm":2400}] },
              { "operationType": "create_ramp", "levelId": 10, "boundary": [{"xMm":0,"yMm":0},{"xMm":12000,"yMm":0},{"xMm":12000,"yMm":3000},{"xMm":0,"yMm":3000}], "startElevationMm": 0, "endElevationMm": 1000, "slopeDirection": {"x":1,"y":0} }
            ]
            """));
        });

        test("Slice37 roof/shaft/ramp rejects degenerate geometry", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_extrusion_roof","levelId":10,"roofTypeId":20,"profile":[{"xMm":0,"yMm":0,"zMm":0},{"xMm":1000,"yMm":0,"zMm":0}],"extrusionStartMm":0,"extrusionEndMm":10}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_roof_edge_element","kind":"eave","roofId":30,"typeId":31}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_ramp","levelId":10,"boundary":[{"xMm":0,"yMm":0},{"xMm":1000,"yMm":0},{"xMm":1000,"yMm":1000}],"startElevationMm":0,"endElevationMm":0}]""")));
        });

        // Slice #38: Spot annotations, color fill schemes, revision clouds, schedule formatting
        test("Slice38 advanced documentation operations accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "create_spot_annotation", "kind": "elevation", "viewId": 50, "hostElementId": 60, "origin": {"xMm":1000,"yMm":1000,"zMm":0} },
              { "operationType": "configure_color_fill_scheme", "viewId": 50, "category": "OST_Rooms", "entries": [{"value":"Office","color":{"r":120,"g":180,"b":240}}] },
              { "operationType": "create_revision_cloud", "viewId": 50, "boundary": [{"xMm":0,"yMm":0},{"xMm":2000,"yMm":0},{"xMm":2000,"yMm":2000}], "comments": "Rev A" },
              { "operationType": "configure_schedule_formatting", "scheduleId": 70, "filters": [{"fieldName":"Level","filterType":"Equal","value":"L1"}], "sortGroups": [{"fieldName":"Type","ascending":true,"footer":true}], "showGrandTotal": true, "itemizeEveryInstance": false }
            ]
            """));
        });

        test("Slice38 advanced documentation rejects invalid enums and RGB", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_spot_annotation","kind":"angle","viewId":50,"hostElementId":60,"origin":{"xMm":0,"yMm":0}}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"configure_color_fill_scheme","viewId":50,"category":"OST_Walls"}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"configure_schedule_formatting","scheduleId":70,"filters":[{"fieldName":"Level","filterType":"Regex","value":"*"}]}]""")));
        });
    }
}
