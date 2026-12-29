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

        test("Hosted specialty door is standalone, fixed size, intent-specific and non-certifying", () =>
        {
            var root = "Q" + ":/synthetic/";
            var valid = new Dictionary<string, object>
            {
                ["operationType"] = "generate_parametric_family", ["geometryKind"] = "hosted_specialty_door",
                ["familyName"] = "RA_自建_协调样门", ["templatePath"] = root + "blank.rft",
                ["saveRfaPath"] = root + "RA_自建_协调样门.rfa", ["loadIntoProject"] = false,
                ["widthMm"] = 1250, ["heightMm"] = 2100, ["depthMm"] = 95, ["frameWidthMm"] = 32,
                ["leafThicknessMm"] = 12, ["doorIntent"] = "frosted_shower", ["leafCount"] = 1
            };
            var fire = new Dictionary<string,object>(valid) { ["doorIntent"]="steel_fire_coordination", ["fireClass"]="乙", ["leafCount"]=2 };
            foreach (var op in new[]{ valid, fire, new Dictionary<string,object>(valid) { ["doorIntent"]="steel_exterior", ["leafCount"]=2, ["frameNormalOffsetMm"]=-75 },
                new Dictionary<string,object>(valid) { ["doorIntent"]="accessible_swing", ["hingeSide"]="right", ["swingDirection"]="negative" } })
                PlanRules.Validate(JsonSerializer.SerializeToElement(new[] { op }));
            foreach (var (field, value) in new (string,object)[]{
                ("loadIntoProject",true), ("doorIntent","steel_fire_coordination"), ("fireClass","甲"), ("leafCount",2),
                ("widthMm",1900), ("leafThicknessMm",96), ("frameNormalOffsetMm",201), ("frameNormalOffsetMm","75"), ("saveRfaPath",root+"wrong.rfa"),
                ("templatePath",root+"../unsafe.rft"), ("swingDirection","both"), ("productCertified",true) })
                Throws("invalid_operation", () => ParametricFamilyGeneratorRules.Validate(
                    JsonSerializer.SerializeToElement(new Dictionary<string,object>(valid){ [field]=value })));
            Throws("invalid_operation", () => ParametricFamilyGeneratorRules.Validate(
                JsonSerializer.SerializeToElement(new Dictionary<string,object>(fire){ ["hingeSide"]="left" })));
            Throws("invalid_operation", () => ParametricFamilyGeneratorRules.Validate(
                Json(JsonSerializer.Serialize(fire).Insert(1, "\"leafCount\":1,"))));
            Throws("invalid_plan", () => PlanRules.Validate(JsonSerializer.SerializeToElement(new[] { valid, fire })));
        });

        test("Explicit sliding door layout: equal overlap, distinct centered tracks, motion and frame fit", () =>
        {
            var root="Q"+":/synthetic/";
            var valid=new Dictionary<string,object>{
                ["operationType"]="generate_parametric_family",["geometryKind"]="hosted_specialty_door",["familyName"]="RA_Gen_SlidingFixture",
                ["templatePath"]=root+"blank.rft",["saveRfaPath"]=root+"RA_Gen_SlidingFixture.rfa",["loadIntoProject"]=false,
                ["doorIntent"]="sliding",["widthMm"]=2180,["heightMm"]=2120,["depthMm"]=120,["frameWidthMm"]=36,["leafThicknessMm"]=36,
                ["leafCount"]=2,["trackCount"]=2,["trackSpacingMm"]=48,["leafOverlapMm"]=24,["trackHeightMm"]=18,["glassThicknessMm"]=8,
                ["leafTrackIndices"]=new[]{0,1},["slideDirections"]=new[]{"right","fixed"},["frameNormalOffsetMm"]=0 };
            var op=JsonSerializer.SerializeToElement(valid);
            ParametricFamilyGeneratorRules.Validate(op);
            var layout=ParametricFamilyGeneratorRules.ReadSlidingDoor(op);
            if(layout.Leaves.Length!=2||layout.Leaves[0].StationMm!=-24||layout.Leaves[1].StationMm!=24||
               layout.Leaves[0].LeftMm!=36||layout.Leaves[1].RightMm!=2144||layout.Leaves[0].RightMm-layout.Leaves[1].LeftMm!=24||
               layout.Leaves[0].Direction!="right"||layout.Leaves[1].Direction!="fixed")throw new Exception("Sliding layout lost explicit evidence.");
            foreach((string key,object value) in new (string,object)[]{("hingeSide","left"),("swingDirection","positive"),("doorIntent","steel_exterior"),
                ("trackCount",3),("leafTrackIndices",new[]{0,0}),("slideDirections",new[]{"left","fixed"}),("slideDirections",new[]{"fixed","fixed"}),
                ("trackSpacingMm",36),("depthMm",60),("glassThicknessMm",40)})
                Throws("invalid_operation",()=>ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(new Dictionary<string,object>(valid){[key]=value})));
            var missing=new Dictionary<string,object>(valid);missing.Remove("slideDirections");
            Throws("invalid_operation",()=>ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(missing)));
            var multiple=new Dictionary<string,object>(valid){["widthMm"]=2900,["leafCount"]=3,["trackCount"]=3,["depthMm"]=150,
                ["leafTrackIndices"]=new[]{0,1,2},["slideDirections"]=new[]{"right","right","left"}};
            ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(multiple));
        });

        test("Hosted window normal setback defaults to zero and preserves an explicit signed value", () =>
        {
            const string fields = """
              {"operationType":"generate_parametric_family","familyName":"RA_Gen_TestWindow","geometryKind":"kind_marker",
               "templatePath":"Q:/templates/window.rft","saveRfaPath":"Q:/test/RA_Gen_TestWindow.rfa","loadIntoProject":false,
               "widthMm":1200,"heightMm":800,"depthMm":90,"count":2}
              """;
            foreach (var kind in new[] { "hosted_window", "hosted_smoke_awning" })
            {
                var fixedForm = fields.Replace("kind_marker", kind);
                var missing = Json(fixedForm);
                ParametricFamilyGeneratorRules.Validate(missing);
                if (ParametricFamilyGeneratorRules.ReadWindowNormalOffsetMm(missing) != 0) throw new Exception("Expected zero.");
                foreach (var (text, expected) in new[] { ("0", 0d), ("-100", -100d), ("25", 25d), ("100", 100d) })
                {
                    var operation = Json(fixedForm.Insert(1, "\"frameNormalOffsetMm\":" + text + ","));
                    ParametricFamilyGeneratorRules.Validate(operation);
                    if (ParametricFamilyGeneratorRules.ReadWindowNormalOffsetMm(operation) != expected) throw new Exception("Offset changed.");
                }
                foreach (var text in new[] { "-100.01", "100.01", "null", "\"25\"", "true", "1e309" })
                    Throws("invalid_operation", () => ParametricFamilyGeneratorRules.Validate(
                        Json(fixedForm.Insert(1, "\"frameNormalOffsetMm\":" + text + ","))));
            }
        });

        test("Window host faces establish a center independent of aperture depth", () =>
        {
            foreach (var (interior, exterior, center, offset, expected) in new (double[], double[], double[], double, double)[]
            {
                ([0],[200],[100],0,100), ([-103, -103], [97, 97], [-3], -25, -28),
                ([400], [620], [510], 25, 535), ([400], [820], [610], 25, 635)
            })
            {
                var actual = ParametricFamilyGeneratorRules.RequireWindowFrameCenterMm(interior, exterior, center, offset);
                if (Math.Abs(actual - expected) > .001) throw new Exception("Wrong wall-midpoint setback.");
            }
            foreach (var (a,b,c) in new (double[], double[], double[])[]
            {
                ([],[200],[100]), ([0],[],[100]), ([0],[200],[]), ([0],[200],[100,100]),
                ([0,5],[200],[100]), ([0],[200],[99]), ([200],[0],[100]), ([0],[0],[0]), ([0],[double.NaN],[0])
            })
                Throws("invalid_operation", () => ParametricFamilyGeneratorRules.RequireWindowFrameCenterMm(a,b,c,0));
        });

        test("Window generation creates a missing reference at the measured host midpoint only", () =>
        {
            foreach (var (interior, exterior, offset, midpoint) in new[]
            {
                (0d, 200d, 0d, 100d), (-130d, 110d, -25d, -10d),
                (410d, 830d, 37d, 620d), (-830d, -410d, -37d, -620d)
            })
            {
                var result = ParametricFamilyGeneratorRules.ResolveWindowCenter([interior], [exterior], [], offset);
                if (!result.CreateCenterReference || Math.Abs(result.HostCenterMm - midpoint) > 1e-9 ||
                    Math.Abs(result.FrameCenterMm - midpoint - offset) > 1e-9)
                    throw new Exception("Missing center must use host-face midpoint without folding the intentional setback into the reference.");
            }
        });

        test("Window generation preserves a unique existing reference for either normal orientation", () =>
        {
            foreach (var normal in new[]{1d, -1d, .999999d, -.999999d})
            {
                var result = ParametricFamilyGeneratorRules.ResolveWindowCenter([-100.01d, -99.99d],
                    [100d, 100d], [new(0.08d, normal)], -20d);
                if (result.CreateCenterReference || Math.Abs(result.HostCenterMm) > 1e-9 ||
                    Math.Abs(result.FrameCenterMm + 20d) > 1e-9)
                    throw new Exception("An existing verified plane must be reused, but the measured midpoint controls the frame.");
            }
        });

        test("Rotated and mirrored window host evidence gives signed midpoint and intentional setback", () =>
        {
            foreach (var angle in new[] { 0d, .72d, 1.57d, 2.6d })
            foreach (var reflect in new[] { -1d, 1d })
            foreach (var thickness in new[] { 125d, 240d, 510d })
            {
                var (sn, cs) = Math.SinCos(angle);
                var nx = reflect * cs;
                var ny = reflect * sn;
                // Global reference location is unchanged. The mirrored wall flips its
                // exterior direction, not the positive meaning of an exterior setback.
                double Project(double delta) => (470d + delta * nx) * nx + (-120d + delta * ny) * ny;
                var midpoint = Project(0);
                var a = Project(-thickness / 2);
                var b = Project(thickness / 2);
                var result = ParametricFamilyGeneratorRules.ResolveWindowCenter([a], [b], [], 29d);
                if (!result.CreateCenterReference || Math.Abs(result.HostCenterMm - midpoint) > 1e-9 ||
                    Math.Abs(result.FrameCenterMm - midpoint - 29d) > 1e-9)
                    throw new Exception("Plane station changed with host orientation or thickness.");
            }
        });

        test("Window center fallback refuses missing, duplicate, nonfinite, reversed or thin side evidence", () =>
        {
            foreach (var (a,b) in new (double[], double[])[]
            {
                ([],[200]), ([0],[]), ([0,0],[200]), ([0],[200,200]), ([0,5],[200]), ([200],[0]),
                ([100],[100]), ([100],[100.05]), ([0],[double.NaN]), ([double.NegativeInfinity],[200]),
                ([double.MinValue],[double.MaxValue])
            })
                Throws("window_host_faces_invalid", () => ParametricFamilyGeneratorRules.ResolveWindowCenter(a,b,[],0));
            foreach (var offset in new[] { -100.01d, 100.01d, double.PositiveInfinity, double.NaN })
                Throws("window_frame_offset_invalid", () => ParametricFamilyGeneratorRules.ResolveWindowCenter([0],[200],[],offset));
        });

        test("Window center fallback cannot replace ambiguous, tilted or non-bisecting named references", () =>
        {
            Throws("window_center_ambiguous", () => ParametricFamilyGeneratorRules.ResolveWindowCenter(
                [0],[200],[new(100,1), new(100,-1)],0));
            foreach (var dot in new[] { -.999998d, 0d, .999998d, 1.1d, double.NaN })
                Throws("window_center_nonparallel", () => ParametricFamilyGeneratorRules.ResolveWindowCenter(
                    [0],[200],[new(100,dot)],0));
            foreach (var station in new[] { 99.89d, 100.11d, double.PositiveInfinity })
                Throws("window_center_not_bisecting", () => ParametricFamilyGeneratorRules.ResolveWindowCenter(
                    [0],[200],[new(station,1)],0));
        });

        test("Native jambs must be centered within 2 mm, not merely inside wall faces", () =>
        {
            foreach (var (center, min, max, valid) in new[]
            {
                (100d, 60d, 140d, true), (100d, 62d, 142d, true), (100d, 62.01d, 142.01d, false),
                (100d, 80d, 159d, false), (100d, 140d, 60d, false), (100d, double.NaN, 141d, false)
            })
                if (ParametricFamilyGeneratorRules.MatchesWindowFrameCenter(center, min, max) != valid)
                    throw new Exception("Invalid aperture-based substitute or missing frame readback passed.");
        });

        test("Flush door frame uses two measured planes and both longitudinal ends", () =>
        {
            if (!ArchitecturePrimaryReadbackRules.IsFlushFrame(60,-60,-60,60,0,930,50,750) ||
                ArchitecturePrimaryReadbackRules.IsFlushFrame(-60,60,15,135,0,930,50,750) ||
                ArchitecturePrimaryReadbackRules.IsFlushFrame(-60,60,-60,60,0,930,-1,700) ||
                ArchitecturePrimaryReadbackRules.IsFlushFrame(-60,60,-60,double.NaN,0,930,50,750))
                throw new Exception("Invalid flush door frame classification.");
        });

        // Slice #41: generate_parametric_family
        test("Slice41 generate_parametric_family accepts valid payloads and rejects bad names/dims", () =>
        {
            PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"Custom_Canopy_01","geometryKind":"canopy_extrusion","widthMm":3000,"depthMm":1500,"heightMm":200,"loadIntoProject":true}]"""));
            PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"Facade_Louver_01","geometryKind":"louver_array","widthMm":1200,"depthMm":80,"heightMm":40,"count":8,"spacingMm":150}]"""));
            PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"双扇平开门_标准","geometryKind":"double_door","widthMm":1500,"depthMm":200,"heightMm":2300,"frameWidthMm":50,"leafThicknessMm":45,"saveRfaPath":"C:\\temp\\double-door.rfa","types":[{"name":"1500x2300","widthMm":1500,"heightMm":2300},{"name":"1800x2400","widthMm":1800,"heightMm":2400}]}]"""));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"Bad Name!","widthMm":1000,"depthMm":500,"heightMm":200}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"OK_Name","geometryKind":"sphere","widthMm":1000,"depthMm":500,"heightMm":200}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"OK_Door","geometryKind":"double_door","widthMm":1500,"depthMm":200,"heightMm":2300,"saveRfaPath":"C:\\temp\\bad.txt"}]""")));
            Throws("invalid_operation", () => PlanRules.Validate(Json("""[{"operationType":"generate_parametric_family","familyName":"OK_Door","geometryKind":"double_door","widthMm":1500,"depthMm":200,"heightMm":2300,"types":[{"name":"dup","widthMm":1500,"heightMm":2300},{"name":"dup","widthMm":1800,"heightMm":2400}]}]""")));
        });

        test("Hollow square piles require an evidenced true hole and explicit prestress semantics", () =>
        {
            var root="Q"+":/synthetic/";
            var valid=new Dictionary<string,object>{
                ["operationType"]="generate_parametric_family",["geometryKind"]="hollow_square_pile",["familyName"]="RA_Gen_HollowFixture",
                ["widthMm"]=620,["depthMm"]=620,["heightMm"]=41800,["holeDiameterMm"]=280,["pilePrestressed"]=true,
                ["templatePath"]=root+"empty.rft",["saveRfaPath"]=root+"RA_Gen_HollowFixture.rfa",["loadIntoProject"]=false};
            var op=JsonSerializer.SerializeToElement(valid);ParametricFamilyGeneratorRules.Validate(op);
            var section=ParametricFamilyGeneratorRules.HollowPileSection(op);
            if(Math.Abs(section.VolumeM3(41800)-(620d*620-Math.PI*140*140)*41800/1e9)>1e-10||!section.Prestressed)
                throw new Exception("Circular hollow net volume or prestress intent wrong.");
            foreach((string key,object value) in new (string,object)[]{("depthMm",621),("holeDiameterMm",620),("holeDiameterMm",0),("pilePrestressed","true"),
                ("geometryKind","round_pile"),("loadIntoProject",true)})
                Throws("invalid_operation",()=>ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(new Dictionary<string,object>(valid){[key]=value})));
            var missing=new Dictionary<string,object>(valid);missing.Remove("holeDiameterMm");
            Throws("invalid_operation",()=>ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(missing)));
            var squareHole=new[]{new{xMm=-90,yMm=-70},new{xMm=100,yMm=-70},new{xMm=100,yMm=100},new{xMm=-90,yMm=100}};
            var polygon=new Dictionary<string,object>(missing){["holeProfileMm"]=squareHole};
            var profile=JsonSerializer.SerializeToElement(polygon);ParametricFamilyGeneratorRules.Validate(profile);
            if(Math.Abs(ParametricFamilyGeneratorRules.HollowPileSection(profile).NetAreaMm2-(620d*620-190*170))>1e-8)
                throw new Exception("Polygon hollow net area wrong.");
            Throws("invalid_operation",()=>ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(new Dictionary<string,object>(valid){["holeProfileMm"]=squareHole})));
            foreach(var invalid in new[]{new[]{squareHole[0],squareHole[2],squareHole[1],squareHole[3]},
                new[]{new{xMm=-310,yMm=-100},squareHole[1],squareHole[2],squareHole[3]}})
                Throws("invalid_operation",()=>ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(new Dictionary<string,object>(polygon){["holeProfileMm"]=invalid})));
        });

        test("Foundation family request validates long round pile, rectangular cap and exact concave cap offline", () =>
        {
            const string shape = "\"operationType\":\"generate_parametric_family\",\"familyName\":\"Synthetic_Foundation\",\"templatePath\":\"foundation.rft\",\"saveRfaPath\":\"fixture.rfa\",\"loadIntoProject\":false";
            JsonElement Foundation(string fields) => Json("{" + shape + "," + fields + "}");
            ParametricFamilyGeneratorRules.Validate(Foundation(""" "geometryKind":"round_pile","widthMm":600,"depthMm":600,"heightMm":53000 """));
            ParametricFamilyGeneratorRules.Validate(Foundation(""" "geometryKind":"rectangular_cap","widthMm":1200,"depthMm":900,"heightMm":650 """));
            ParametricFamilyGeneratorRules.Validate(Foundation(""" "geometryKind":"polygon_cap","widthMm":1200,"depthMm":900,"heightMm":650,"profileMm":[{"xMm":0,"yMm":0},{"xMm":1200,"yMm":0},{"xMm":1200,"yMm":900},{"xMm":600,"yMm":400},{"xMm":0,"yMm":900}] """));
            Throws("invalid_operation", () => ParametricFamilyGeneratorRules.Validate(Foundation(""" "geometryKind":"round_pile","widthMm":600,"depthMm":650,"heightMm":53000 """)));
            Throws("invalid_operation", () => ParametricFamilyGeneratorRules.Validate(Foundation(""" "geometryKind":"polygon_cap","widthMm":1200,"depthMm":900,"heightMm":650,"profileMm":[{"xMm":0,"yMm":0},{"xMm":1200,"yMm":900},{"xMm":1200,"yMm":0},{"xMm":0,"yMm":900}] """)));
            Throws("invalid_operation", () => ParametricFamilyGeneratorRules.Validate(Foundation(""" "geometryKind":"rectangular_cap","widthMm":1200,"depthMm":900,"heightMm":650,"count":2 """)));
            Throws("invalid_operation", () => ParametricFamilyGeneratorRules.Validate(Json("""{"operationType":"generate_parametric_family","familyName":"Unsafe","geometryKind":"round_pile","widthMm":600,"depthMm":600,"heightMm":53000}""")));
        });
    }
}
