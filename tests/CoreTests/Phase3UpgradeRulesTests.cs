using System.Text.Json;
using RevitAutoV27;

internal static class Phase3UpgradeRulesTests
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
        // Slice #42: Slanted/tapered walls & coreless compound layers
        test("Slice42 wall cross-section and coreless layers accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "configure_wall_cross_section", "wallId": 100, "crossSection": "Slanted", "angleFromVerticalDeg": 12.5 },
              { "operationType": "set_coreless_compound_layers", "wallTypeId": 200, "layers": [{"function":"Finish1","widthMm":20},{"function":"ThermalAir","widthMm":50}] }
            ]
            """));
        });

        test("Slice42 rejects invalid angle or empty layers", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"configure_wall_cross_section","wallId":100,"crossSection":"Slanted","angleFromVerticalDeg":95}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"set_coreless_compound_layers","wallTypeId":200,"layers":[]}]""")));
        });

        // Slice #43: Structural analytical model
        test("Slice43 analytical member and panel accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "create_analytical_member", "start": {"xMm":0,"yMm":0,"zMm":0}, "end": {"xMm":6000,"yMm":0,"zMm":0}, "structuralRole": "Beam" },
              { "operationType": "create_analytical_panel", "boundary": [{"xMm":0,"yMm":0,"zMm":3000},{"xMm":6000,"yMm":0,"zMm":3000},{"xMm":6000,"yMm":6000,"zMm":3000},{"xMm":0,"yMm":6000,"zMm":3000}], "structuralRole": "Floor", "thicknessMm": 150 }
            ]
            """));
        });

        test("Slice43 analytical rejects degenerate member and invalid role", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_analytical_member","start":{"xMm":0,"yMm":0,"zMm":0},"end":{"xMm":10,"yMm":0,"zMm":0}}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_analytical_panel","boundary":[{"xMm":0,"yMm":0},{"xMm":1000,"yMm":0},{"xMm":1000,"yMm":1000}],"structuralRole":"Roof"}]""")));
        });

        // Slice #44: MEP spaces, HVAC zones, MEP systems
        test("Slice44 MEP spaces, zones, and systems accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "create_mep_space", "levelId": 10, "point": {"xMm":2000,"yMm":2000}, "name": "Office Space", "number": "S101", "limitOffsetMm": 3200 },
              { "operationType": "create_hvac_zone", "levelId": 10, "name": "North Zone", "spaceIds": [101, 102] },
              { "operationType": "create_mep_system", "kind": "mechanical", "systemType": "SupplyAir", "elementIds": [201, 202] }
            ]
            """));
        });

        test("Slice44 MEP spaces/systems rejects mismatched kind/systemType", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_mep_system","kind":"mechanical","systemType":"Sanitary","elementIds":[201]}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"create_mep_system","kind":"piping","systemType":"SupplyAir","elementIds":[201]}]""")));
        });

        // Slice #45: Phases & Design Options
        test("Slice45 phase and design option operations accept valid payloads", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "set_element_phase", "elementIds": [301, 302], "phaseCreatedName": "Existing", "phaseDemolishedName": "New Construction" },
              { "operationType": "manage_design_option", "action": "assign_elements", "designOptionName": "Option 1", "elementIds": [301, 302] }
            ]
            """));
        });

        test("Slice45 rejects missing phase selectors or invalid design option action", () =>
        {
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"set_element_phase","elementId":301}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"manage_design_option","action":"delete_all","designOptionId":1,"elementIds":[301]}]""")));
        });
    }
}
