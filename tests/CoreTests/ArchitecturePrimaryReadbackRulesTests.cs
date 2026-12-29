using RevitAutoV27;
using System.Text.Json;

internal static class ArchitecturePrimaryReadbackRulesTests
{
    private static JsonElement Json(string text) => JsonDocument.Parse(text).RootElement.Clone();
    private static void Reject(Action action)
    {
        try { action(); }
        catch (BridgeException error) when (error.Code == "invalid_operation") { return; }
        throw new Exception("Expected invalid_operation.");
    }

    public static void Run(Action<string, Action> test)
    {
        test("native wall-end cut requires a three-edge notch at the true axis endpoint", () =>
        {
            (double X,double Z)[] ring = [(0,0),(4200,0),(4200,2400),(1200,2400),
                (1200,3000),(4200,3000),(4200,4300),(0,4300)];
            var match = ArchitecturePrimaryReadbackRules.ReadWallEndNotches(ring,4200,2700,3000,600);
            if (match.Count != 1 || match[0] != (1200,4200,2400,3000))
                throw new Exception("Exact native end notch was not reconstructed.");
            if (ArchitecturePrimaryReadbackRules.ReadWallEndNotches(ring,4500,2700,3000,600).Count != 0 ||
                ArchitecturePrimaryReadbackRules.ReadWallEndNotches(ring,4200,2703,3000,600).Count != 0 ||
                ArchitecturePrimaryReadbackRules.ReadWallEndNotches(ring,4200,2700,3000,601).Count != 0)
                throw new Exception("An unproven wall endpoint, station or dimension was accepted.");
        });
        test("wall readback compares type level geometry height offset and flags", () =>
        {
            var op = Json("""{"operationType":"create_wall","wallTypeId":10,"levelId":20,"start":{"xMm":0,"yMm":0,"zMm":0},"end":{"xMm":3000,"yMm":0,"zMm":0},"heightMm":3000,"offsetMm":100,"flip":false,"structural":true}""");
            var native = new ArchitectureWallReadback(10, 20, 3000, 100, false, true, new(0, 0, 0, 3000, 0, 0));
            ArchitecturePrimaryReadbackRules.RequireWall(op, native);
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, native with { TypeId = 11 }));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, native with { HeightMm = 2990 }));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, native with { Structural = false }));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, native with { Location = native.Location with { EndXmm = 3001 } }));
        });
        test("wall readback verifies optional topLevelId topOffsetMm and disallowJoin constraints", () =>
        {
            var op = Json("""{"operationType":"create_wall","wallTypeId":10,"levelId":20,"topLevelId":30,"topOffsetMm":-50,"start":{"xMm":0,"yMm":0,"zMm":0},"end":{"xMm":6000,"yMm":0,"zMm":0},"heightMm":3950,"disallowJoin":true}""");
            PlanRules.Validate(Json("[" + op.GetRawText() + "]"));
            var native = new ArchitectureWallReadback(10, 20, 3950, 0, false, false, new(0, 0, 0, 6000, 0, 0), 30, -50);
            ArchitecturePrimaryReadbackRules.RequireWall(op, native);
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, native with { TopLevelId = null }));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, native with { TopLevelId = 31 }));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, native with { TopOffsetMm = 0 }));
            // Plan validation permits omitting heightMm when topLevelId is provided, and rejects non-boolean disallowJoin.
            PlanRules.Validate(Json("""[{"operationType":"create_wall","wallTypeId":10,"levelId":20,"topLevelId":30,"start":{"xMm":0,"yMm":0},"end":{"xMm":6000,"yMm":0}}]"""));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_wall","wallTypeId":10,"levelId":20,"heightMm":3000,"start":{"xMm":0,"yMm":0},"end":{"xMm":6000,"yMm":0},"disallowJoin":"yes"}]""")));
        });
        test("wall readback rejects nonfinite evidence and reversed line with the wrong physical side", () =>
        {
            var op = Json("""{"operationType":"create_wall","wallTypeId":10,"levelId":20,"start":{"xMm":0,"yMm":0},"end":{"xMm":3000,"yMm":0},"heightMm":3000}""");
            ArchitecturePrimaryReadbackRules.RequireWall(op, new(10, 20, 3000, 0, true, false, new(3000, 0, 0, 0, 0, 0)));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, new(10, 20, 3000, 0, false, false, new(3000, 0, 0, 0, 0, 0))));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(op, new(10, 20, 3000, 0, false, false, new(double.NaN, 0, 0, 0, 0, 0))));
        });
        test("floor readback compares cyclic boundary edges and rejects topology drift", () =>
        {
            var op = Json("""{"operationType":"create_floor","floorTypeId":30,"levelId":20,"boundary":[{"xMm":0,"yMm":0,"zMm":0},{"xMm":1000,"yMm":0,"zMm":0},{"xMm":1000,"yMm":800,"zMm":0},{"xMm":0,"yMm":800,"zMm":0}]}""");
            var native = new ArchitectureFloorReadback(30, 20, [new(1000,0,0,1000,800,0),new(1000,800,0,0,800,0),new(0,800,0,0,0,0),new(0,0,0,1000,0,0)]);
            ArchitecturePrimaryReadbackRules.RequireFloor(op, native);
            var structural = Json(op.GetRawText().Replace("\"floorTypeId\"", "\"structural\":true,\"floorTypeId\""));
            PlanRules.Validate(Json("[" + structural.GetRawText() + "]"));
            ArchitecturePrimaryReadbackRules.RequireFloor(structural, native with { Structural = true });
            Reject(() => ArchitecturePrimaryReadbackRules.RequireFloor(structural, native));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireFloor(op, native with { Structural = true }));
            Reject(() => PlanRules.Validate(Json("[" + structural.GetRawText().Replace("\"structural\":true", "\"structural\":\"true\"") + "]")));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireFloor(op, native with { Boundary = native.Boundary.Take(3).ToArray() }));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireFloor(op, native with { Boundary = [native.Boundary[0], native.Boundary[1], new(1000,800,0,0,0,1), native.Boundary[3]] }));
            // Optional floor offsetMm validates finite numbers and rejects native offset drift.
            var offsetFloor = Json(op.GetRawText().Replace("\"floorTypeId\"", "\"offsetMm\":200,\"floorTypeId\""));
            PlanRules.Validate(Json("[" + offsetFloor.GetRawText() + "]"));
            ArchitecturePrimaryReadbackRules.RequireFloor(offsetFloor, native with { OffsetMm = 200 });
            Reject(() => ArchitecturePrimaryReadbackRules.RequireFloor(offsetFloor, native));
            Reject(() => PlanRules.Validate(Json("[" + offsetFloor.GetRawText().Replace("\"offsetMm\":200", "\"offsetMm\":\"200\"") + "]")));
        });
        test("floor readback preserves accepted explicit closing point and rejects missing native boundary", () =>
        {
            var op = Json("""{"operationType":"create_floor","floorTypeId":30,"levelId":20,"boundary":[{"xMm":0,"yMm":0},{"xMm":1000,"yMm":0},{"xMm":1000,"yMm":800},{"xMm":0,"yMm":0}]}""");
            ArchitecturePrimaryReadbackRules.RequireFloor(op, new(30, 20, [new(0,0,0,1000,0,0),new(1000,0,0,1000,800,0),new(1000,800,0,0,0,0)]));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireFloor(op, new(30, 20, null!)));
        });
        test("primary wall readback rejects every independent constraint drift and unknown IDs", () =>
        {
            var expected = new ArchitectureWallReadback(10,20,3000,100,false,true,new(0,0,4100,3000,0,4100));
            ArchitecturePrimaryReadbackRules.RequireWall(expected, expected);
            foreach (var actual in new[] { expected with { TypeId = 0 }, expected with { LevelId = 21 }, expected with { OffsetMm = 101 },
                expected with { Flipped = true }, expected with { HeightMm = double.NaN }, expected with { Location = expected.Location with { StartZmm = 4101 } } })
                Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(expected, actual));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireWall(expected with { TypeId = 0 }, expected with { TypeId = 0 }));
        });
        test("primary floor readback allows cyclic start and full reversal without sorting edges", () =>
        {
            ArchitectureEdgeReadback[] edges = [new(0,0,4000,1000,0,4000),new(1000,0,4000,1000,800,4000),new(1000,800,4000,0,800,4000),new(0,800,4000,0,0,4000)];
            var expected = new ArchitectureFloorReadback(30,20,edges);
            var reversed = edges.Reverse().Select(e => new ArchitectureEdgeReadback(e.EndXmm,e.EndYmm,e.EndZmm,e.StartXmm,e.StartYmm,e.StartZmm)).ToArray();
            ArchitecturePrimaryReadbackRules.RequireFloor(expected, expected with { Boundary = reversed });
            foreach (var actual in new[] { expected with { TypeId = 0 }, expected with { LevelId = 21 }, expected with { OffsetMm = 1 }, expected with { Structural = true },
                expected with { Boundary = [edges[0],edges[2],edges[1],edges[3]] }, expected with { Boundary = [edges[0] with { StartZmm = double.NaN },..edges.Skip(1)] } })
                Reject(() => ArchitecturePrimaryReadbackRules.RequireFloor(expected, actual));
        });
        test("hosted door window readback verifies resolved identity full XYZ and relative native rotation", () =>
        {
            var expected = new ArchitectureHostedReadback(10,50,20,-2000014,new(1000,2000,900,Math.PI));
            ArchitecturePrimaryReadbackRules.RequireHosted(expected, expected with { Placement = expected.Placement with { RotationRadians = -Math.PI } });
            foreach (var actual in new[] { expected with { TypeId = 11 }, expected with { HostId = 51 }, expected with { LevelId = 21 }, expected with { CategoryId = -2000016 },
                expected with { Placement = expected.Placement with { Zmm = 1200 } }, expected with { Placement = expected.Placement with { RotationRadians = Math.PI/2 } },
                expected with { Placement = expected.Placement with { Xmm = double.NaN } } })
                Reject(() => ArchitecturePrimaryReadbackRules.RequireHosted(expected, actual));
        });
        test("profiled create_wall validates vertical coplanar polygons and verifies sketch boundary readback", () =>
        {
            var op = Json("""{"operationType":"create_wall","wallTypeId":10,"levelId":20,"disallowJoin":true,"profile":[{"xMm":0,"yMm":-275,"zMm":0},{"xMm":6000,"yMm":-275,"zMm":0},{"xMm":6000,"yMm":-275,"zMm":1500},{"xMm":0,"yMm":-275,"zMm":4500}]}""");
            PlanRules.Validate(Json("[" + op.GetRawText() + "]"));
            ArchitectureEdgeReadback[] edges = [new(0,-275,0,6000,-275,0), new(6000,-275,0,6000,-275,1500), new(6000,-275,1500,0,-275,4500), new(0,-275,4500,0,-275,0)];
            var native = new ArchitectureWallReadback(10, 20, 4500, 0, false, false, new(0,-275,0,6000,-275,0), null, 0, edges);
            ArchitecturePrimaryReadbackRules.RequireProfiledWall(op, native);
            var correct=ArchitecturePrimaryReadbackRules.ProfileBaseOffsetCorrection(op,native,0);
            if(correct is not null)throw new Exception("Already aligned profile must not be changed.");
            ArchitectureEdgeReadback[] Shift(double z)=>edges.Select(e=>e with {StartZmm=e.StartZmm+z,EndZmm=e.EndZmm+z}).ToArray();
            foreach(var levelMm in new[]{ 74d,-83d })
            {
                var anchored=native with {Profile=Shift(levelMm)};
                if(ArchitecturePrimaryReadbackRules.ProfileBaseOffsetCorrection(op,anchored,levelMm)!=-levelMm)
                    throw new Exception("Expected signed, exact native base offset.");
                var after=native with {OffsetMm=-levelMm};
                if(ArchitecturePrimaryReadbackRules.ProfileBaseOffsetCorrection(op,after,levelMm) is not null)
                    throw new Exception("Exact absolute profile must not move twice.");
                Reject(()=>ArchitecturePrimaryReadbackRules.ProfileBaseOffsetCorrection(op,anchored with {OffsetMm=13},levelMm));
            }
            var shifted=Shift(41);
            shifted[1]=shifted[1] with {EndZmm=shifted[1].EndZmm+12};
            Reject(()=>ArchitecturePrimaryReadbackRules.ProfileBaseOffsetCorrection(op,native with {Profile=shifted},41));
            var xy=Shift(41).Select(e=>e with {StartXmm=e.StartXmm+3,EndXmm=e.EndXmm+3}).ToArray();
            Reject(()=>ArchitecturePrimaryReadbackRules.ProfileBaseOffsetCorrection(op,native with {Profile=xy},41));
            Reject(() => ArchitecturePrimaryReadbackRules.RequireProfiledWall(op, native with { Profile = null }));
            try
            {
                ArchitecturePrimaryReadbackRules.RequireProfiledWall(op, native with { Profile = [edges[0], edges[1], new(6000,-275,1500,0,-275,4510), edges[3]] });
                throw new Exception("Expected diagnostic profiled wall mismatch.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation" && ex.Message.Contains("Expected type=10 level=20") && ex.Message.Contains("actual type=10 level=20")) { }
            // Reject mixing profile with heightMm / start / end, non-coplanar vertices, missing zMm, or self-intersection.
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_wall","wallTypeId":10,"levelId":20,"heightMm":3000,"profile":[{"xMm":0,"yMm":0,"zMm":0},{"xMm":3000,"yMm":0,"zMm":0},{"xMm":3000,"yMm":0,"zMm":2000}]}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_wall","wallTypeId":10,"levelId":20,"profile":[{"xMm":0,"yMm":0,"zMm":0},{"xMm":3000,"yMm":0,"zMm":0},{"xMm":3000,"yMm":50,"zMm":2000},{"xMm":0,"yMm":0,"zMm":2000}]}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_wall","wallTypeId":10,"levelId":20,"profile":[{"xMm":0,"yMm":0},{"xMm":3000,"yMm":0,"zMm":0},{"xMm":3000,"yMm":0,"zMm":2000}]}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_wall","wallTypeId":10,"levelId":20,"profile":[{"xMm":0,"yMm":0,"zMm":0},{"xMm":3000,"yMm":0,"zMm":3000},{"xMm":0,"yMm":0,"zMm":3000},{"xMm":3000,"yMm":0,"zMm":0}]}]""")));
        });
        test("create_railing validates path points, offsetMm, flip and rejects unsupported fields", () =>
        {
            PlanRules.Validate(Json("""[{"operationType":"create_railing","railingTypeId":25223,"levelId":311,"offsetMm":400,"flip":false,"path":[{"xMm":0,"yMm":0},{"xMm":6000,"yMm":0},{"xMm":6000,"yMm":3000}]}]"""));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_railing","railingTypeId":25223,"levelId":311,"path":[{"xMm":0,"yMm":0}]}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_railing","railingTypeId":25223,"levelId":311,"path":[{"xMm":0,"yMm":0},{"xMm":0.2,"yMm":0}]}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_railing","railingTypeId":25223,"levelId":311,"path":[{"xMm":0,"yMm":0},{"xMm":2000,"yMm":0}],"extra":1}]""")));
        });
        test("element transforms, surface/shape, and view creation/display rules validate and fail closed", () =>
        {
            PlanRules.Validate(Json("""
                [
                    {"operationType":"move_elements","elementIds":[10,11],"translation":{"xMm":100,"yMm":0,"zMm":0}},
                    {"operationType":"copy_elements","elementIds":[10],"translation":{"xMm":0,"yMm":500,"zMm":0}},
                    {"operationType":"rotate_elements","elementIds":[10],"origin":{"xMm":0,"yMm":0},"angleDegrees":90},
                    {"operationType":"mirror_elements","elementIds":[10],"planeOrigin":{"xMm":0,"yMm":0},"planeNormal":{"x":1,"y":0,"z":0},"copy":true},
                    {"operationType":"paint_face","elementId":10,"action":"paint","faceFilter":"exterior","materialId":20},
                    {"operationType":"set_material_appearance","materialId":20,"color":{"red":180,"green":90,"blue":50},"transparency":10,"syncAppearanceAsset":true},
                    {"operationType":"set_compound_layer_width","typeId":30,"layerIndex":0,"widthMm":250},
                    {"operationType":"create_direct_shape","category":"OST_GenericModel","name":"Box","boundary":[{"xMm":0,"yMm":0,"zMm":0},{"xMm":1000,"yMm":0,"zMm":0},{"xMm":1000,"yMm":1000,"zMm":0}],"extrusionDepthMm":200},
                    {"operationType":"edit_slab_shape","elementId":40,"points":[{"xMm":0,"yMm":0,"zMm":0},{"xMm":3000,"yMm":0,"zMm":-150}]},
                    {"operationType":"create_toposolid","toposolidTypeId":50,"levelId":311,"boundary":[{"xMm":0,"yMm":0},{"xMm":5000,"yMm":0},{"xMm":5000,"yMm":5000}],"points":[{"xMm":2500,"yMm":2500,"zMm":-600}]},
                    {"operationType":"create_room_separation","viewId":60,"path":[{"xMm":0,"yMm":0},{"xMm":3000,"yMm":0}]},
                    {"operationType":"create_model_line","start":{"xMm":0,"yMm":0,"zMm":0},"end":{"xMm":1000,"yMm":0,"zMm":500}},
                    {"operationType":"create_filled_region","viewId":60,"filledRegionTypeId":70,"boundary":[{"xMm":0,"yMm":0},{"xMm":1000,"yMm":0},{"xMm":1000,"yMm":1000}]},
                    {"operationType":"create_view_3d","name":"V3D","perspective":false,"displayStyle":"ShadingWithEdges","sectionBox":{"min":{"xMm":0,"yMm":0,"zMm":0},"max":{"xMm":1000,"yMm":1000,"zMm":1000}}},
                    {"operationType":"create_view_section","name":"VSec","start":{"xMm":0,"yMm":0},"end":{"xMm":5000,"yMm":0},"minZMm":-500,"maxZMm":5000,"depthMm":3000,"scale":100},
                    {"operationType":"set_view_display","viewId":60,"displayStyle":"Realistic","detailLevel":"Fine","sectionBox":null}
                ]
                """));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"move_elements","elementIds":[10],"translation":{"xMm":0,"yMm":0,"zMm":0}}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"rotate_elements","elementIds":[10],"origin":{"xMm":0,"yMm":0},"angleDegrees":0}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"paint_face","elementId":10,"faceFilter":"normal","materialId":20}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"set_compound_layer_width","typeId":30,"layerIndex":0,"widthMm":0}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"set_view_display","viewId":60}]""")));
            Reject(() => PlanRules.Validate(Json("""[{"operationType":"create_view_section","name":"Bad","start":{"xMm":0,"yMm":0},"end":{"xMm":5000,"yMm":0},"minZMm":5000,"maxZMm":1000,"depthMm":3000}]""")));
        });
    }
}
