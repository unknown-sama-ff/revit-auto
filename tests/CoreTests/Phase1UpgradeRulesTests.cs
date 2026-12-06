using System.Text.Json;
using RevitAutoV27;

internal static class Phase1UpgradeRulesTests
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
        // Slice #32: edit_curtain_grid
        test("Slice32 edit_curtain_grid accepts valid gridlines and panel replacement", () =>
        {
            PlanRules.Validate(Json("""
            [
              {
                "operationType": "edit_curtain_grid",
                "wallId": 1001,
                "addGridLines": [
                  { "axis": "U", "positionMm": 1200, "addMullion": true },
                  { "axis": "V", "fraction": 0.5, "oneSegmentOnly": false }
                ],
                "replacePanels": [
                  { "panelIndex": 0, "targetTypeName": "Curtain Wall Door" }
                ]
              }
            ]
            """));
        });

        test("Slice32 edit_curtain_grid rejects invalid axis or missing edits", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"edit_curtain_grid","wallId":1001}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"edit_curtain_grid","wallId":1001,"addGridLines":[{"axis":"Z","fraction":0.5}]}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"edit_curtain_grid","wallId":1001,"addGridLines":[{"axis":"U","positionMm":1200,"fraction":0.5}]}]""")));
        });

        test("Curtain type-driven overrides require an explicit boolean unpin request", () =>
        {
            PlanRules.Validate(Json("""[{"operationType":"edit_curtain_grid","wallId":1001,"replacePanels":[{"panelId":1002,"targetTypeId":1003,"allowUnpinForOverride":true}]}]"""));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"edit_curtain_grid","wallId":1001,"replacePanels":[{"panelId":1002,"targetTypeId":1003,"allowUnpinForOverride":"true"}]}]""")));
        });

        // Slice #33: create_wall_sweep
        test("Controlled truss accepts native type and horizontal baseline only", () =>
        {
            PlanRules.Validate(Json("""[{"operationType":"create_structural_truss","trussTypeId":2,"start":{"xMm":0,"yMm":0,"zMm":300},"end":{"xMm":500,"yMm":0,"zMm":300}}]"""));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_structural_truss","trussTypeId":2,"start":{"xMm":0,"yMm":0,"zMm":300},"end":{"xMm":500,"yMm":0,"zMm":301}}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_structural_truss","symbolId":2,"start":{"xMm":0,"yMm":0,"zMm":300},"end":{"xMm":500,"yMm":0,"zMm":300}}]""")));
        });
        test("Slice33 create_wall_sweep accepts single and batch walls", () =>
        {
            PlanRules.Validate(Json("""[{"operationType":"create_wall_sweep","wallId":2001,"sweepType":"Sweep","orientation":"Horizontal","wallSide":"Exterior","distanceMm":300,"fromTop":true}]"""));
            PlanRules.Validate(Json("""[{"operationType":"create_wall_sweep","wallIds":[2001,2002],"sweepType":"Reveal","distanceMm":1500,"cutsWall":true}]"""));
        });

        test("Slice33 create_wall_sweep rejects both wallId and wallIds or invalid sweepType", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_wall_sweep","wallId":1,"wallIds":[2],"distanceMm":300}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_wall_sweep","wallId":1,"sweepType":"Groove","distanceMm":300}]""")));
        });

        // Slice #34: switch_join_order, unjoin_geometry, cut_geometry_void
        test("Slice34 geometry cut/join operations accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "switch_join_order", "firstElementId": 10, "secondElementId": 20, "autoJoinIfNeeded": true },
              { "operationType": "unjoin_geometry", "firstElementId": 10, "secondElementId": 20 },
              { "operationType": "cut_geometry_void", "hostElementId": 30, "cutterElementId": 40, "mode": "auto", "unbind": false }
            ]
            """));
        });

        test("Slice34 geometry cut/join rejects self-pair and invalid mode", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"switch_join_order","firstElementId":10,"secondElementId":10}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"cut_geometry_void","hostElementId":10,"cutterElementId":20,"mode":"boolean"}]""")));
        });

        // Slice #35: toposolid subdivision, stability, shared parameter, extensible storage
        test("Slice35 site & metadata operations accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              {
                "operationType": "create_toposolid_subdivision",
                "toposolidId": 500,
                "loops": [[{ "xMm": 0, "yMm": 0 }, { "xMm": 5000, "yMm": 0 }, { "xMm": 5000, "yMm": 3000 }, { "xMm": 0, "yMm": 3000 }]],
                "subdivideOffsetMm": 50
              },
              { "operationType": "set_toposolid_stability", "toposolidId": 500, "stable": true },
              { "operationType": "bind_shared_parameter", "parameterName": "CAD_Source_UID", "parameterType": "Text", "categories": ["OST_Walls", "OST_Doors"], "bindingType": "Instance" },
              { "operationType": "write_element_storage_metadata", "elementId": 501, "fields": { "cad_source_uid": "layer-wall-001", "cad_hash": "a1b2c3d4" } }
            ]
            """));
        });

        test("Slice35 site & metadata operations reject malformed inputs", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_toposolid_subdivision","toposolidId":500,"loops":[[{"xMm":0,"yMm":0},{"xMm":1000,"yMm":0}]]}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"set_toposolid_stability","toposolidId":500,"stable":"yes"}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"bind_shared_parameter","parameterName":"X","categories":[]}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"write_element_storage_metadata","elementId":10,"schemaGuid":"not-a-guid","fields":{"k":"v"}}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"write_element_storage_metadata","elementId":10,"fields":{}}]""")));
        });
    }
}
