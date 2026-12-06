using System.Text.Json;
using RevitAutoV27;

internal static class CommercialCadToBimRulesTests
{
    private static JsonElement Json(string s) => JsonDocument.Parse(s).RootElement.Clone();

    public static void Run(Action<string, Action> test)
    {
        test("native fill-pattern rules accept a horizontal model grid and a deferred material binding", () =>
        {
            SurfaceAndShapeRules.Validate(Json("""{"operationType":"create_fill_pattern","id":"stripe","name":"Horizontal stripes","target":"Model","gridSpacingMm":150,"angleDegrees":0}"""));
            SurfaceAndShapeRules.Validate(Json("""{"operationType":"set_material_appearance","materialId":42,"surfaceForegroundPatternId":"@stripe"}"""));
            SurfaceAndShapeRules.Validate(Json("""{"operationType":"set_material_appearance","materialId":42,"surfaceForegroundPatternId":-1}"""));
            foreach (var invalid in new[]
            {
                """{"operationType":"create_fill_pattern","name":"Horizontal stripes","target":"Model","gridSpacingMm":0}""",
                """{"operationType":"set_material_appearance","materialId":42,"surfaceForegroundPatternId":"@"}""",
                """{"operationType":"set_material_appearance","materialId":42,"surfaceForegroundPatternId":"@stripe","surfacePatternSpec":{"name":"Horizontal stripes","spacingMm":150}}"""
            })
            {
                try { SurfaceAndShapeRules.Validate(Json(invalid)); }
                catch (BridgeException) { continue; }
                throw new Exception("Invalid fill-pattern operation was accepted.");
            }
        });

        test("hosted opening replacement checks stable identity, host, size, handing and mark", () =>
        {
            var expected = new HostedOpeningTypeReadback("stable-opening", new(21, 31, 41, -2000023, new(100, 200, 0, 0)),
                1500, 2300, false, false, false, "D-01");
            ArchitecturePrimaryReadbackRules.RequireHostedOpeningType(expected, expected);
            var rejected = false;
            try { ArchitecturePrimaryReadbackRules.ExpectedHostedOpeningType(expected, 22, 1600, 2400); }
            catch (BridgeException) { rejected = true; }
            if (!rejected) throw new Exception("Default path accepted a dimension change.");
            var resized = ArchitecturePrimaryReadbackRules.ExpectedHostedOpeningType(expected, 22, 1600, 2400, true);
            if (resized != (expected with { Hosted = expected.Hosted with { TypeId = 22 }, WidthMm = 1600, HeightMm = 2400 }))
                throw new Exception("Opt-in did not preserve the reviewed identity and target size.");
            ArchitecturePrimaryReadbackRules.RequireHostedOpeningType(resized, resized);
            foreach (var invalidResize in new[]
            {
                resized with { UniqueId = "replaced" },
                resized with { Hosted = resized.Hosted with { HostId = 32 } },
                resized with { WidthMm = 1500 },
                resized with { HeightMm = 2398 }
            })
            {
                var rejectedResize = false;
                try { ArchitecturePrimaryReadbackRules.RequireHostedOpeningType(resized, invalidResize); }
                catch (BridgeException) { rejectedResize = true; }
                if (!rejectedResize) throw new Exception("Opt-in accepted changed identity, host or mismatched target size.");
            }
            foreach (var actual in new[]
            {
                expected with { UniqueId = "replacement" },
                expected with { Hosted = expected.Hosted with { HostId = 32 } },
                expected with { Hosted = expected.Hosted with { TypeId = 22 } },
                expected with { WidthMm = 1498 },
                expected with { HeightMm = double.NaN },
                expected with { HandFlipped = true },
                expected with { Mark = "D-02" }
            })
            {
                try { ArchitecturePrimaryReadbackRules.RequireHostedOpeningType(expected, actual); }
                catch (BridgeException) { continue; }
                throw new Exception("Hosted opening readback accepted changed reviewed evidence.");
            }
        });

        test("opening widths fall back to the native symbol when the instance value is unusable", () =>
        {
            foreach (var invalidWidth in new double?[] { null, 0, 50, double.NaN, double.PositiveInfinity })
            {
                if (ArchitecturalGeometryAuditRules.ResolveOpeningWidthMm(invalidWidth, 1500) != 1500 ||
                    ArchitecturalGeometryAuditRules.ResolveOpeningWidthMm(invalidWidth, invalidWidth) is not null)
                    throw new Exception("An unusable instance parameter must leave the symbol width eligible.");
            }
            if (ArchitecturalGeometryAuditRules.ResolveOpeningWidthMm(1200, 1500) != 1200)
                throw new Exception("A usable instance width must override the symbol width.");
        });

        test("facade column audit requires finish evidence beyond an exterior type flag", () =>
        {
            if (ArchitecturalGeometryAuditRules.IsFinishedFacadeType("Generic - 200 mm", nativeExterior: true) ||
                ArchitecturalGeometryAuditRules.IsFinishedFacadeType("内墙-白色涂料", nativeExterior: true, hasExteriorFinish: true) ||
                !ArchitecturalGeometryAuditRules.IsFinishedFacadeType("外墙-陶板") ||
                !ArchitecturalGeometryAuditRules.IsFinishedFacadeType("Exterior Plaster") ||
                !ArchitecturalGeometryAuditRules.IsFinishedFacadeType("Type X", nativeExterior: true, hasExteriorFinish: true))
                throw new Exception("Facade screening misclassified a wall type and its native finish evidence.");
        });

        test("railing readback rejects same-bounds route drift and validates native offset", () =>
        {
            var operation = Json("""
                {"operationType":"create_railing","railingTypeId":10,"levelId":11,"offsetMm":125,
                 "path":[{"xMm":0,"yMm":0},{"xMm":1000,"yMm":0},{"xMm":1000,"yMm":1500}]}
                """);
            var actual = new RailingPathReadback(10, 11, 125, false, [(1000, 1500), (1000, 0), (0, 0)]);
            RailingCreationRules.RequireReadback(operation, actual);
            foreach (var mismatch in new[]
            {
                actual with { OffsetMm = 126 },
                actual with { Path = [(0, 0), (0, 1500), (1000, 1500)] }
            })
            {
                try { RailingCreationRules.RequireReadback(operation, mismatch); }
                catch (BridgeException ex) when (ex.Code == "invalid_operation") { continue; }
                throw new Exception("Expected railing readback to reject the native mismatch.");
            }
        });

        test("commercial inputs reject unusable membranes and appearance sync without editable properties", () =>
        {
            foreach (var invalid in new[]
            {
                """[{"operationType":"set_compound_layers","typeId":10,"layers":[{"function":"Structure","widthMm":150},{"function":"Membrane","widthMm":5}]}]""",
                """[{"operationType":"create_material","name":"Example","syncAppearanceAsset":true}]"""
            })
            {
                try { PlanRules.Validate(Json(invalid)); }
                catch (BridgeException ex) when (ex.Code is "invalid_operation" or "invalid_material_creation") { continue; }
                throw new Exception("Expected the invalid commercial operation to be rejected.");
            }
        });

        test("floor cutout verification rejects disconnected loops and same-count geometry drift", () =>
        {
            (double, double)[] perimeter = [(0, 0), (800, 0), (800, 800), (0, 800)];
            (double, double)[] cutout = [(100, 100), (200, 100), (200, 200), (100, 200)];
            (double, double)[] outside = [(900, 100), (1000, 100), (1000, 200), (900, 200)];
            ArchitecturePrimaryReadbackRules.RequireFloorCutoutContainment(perimeter, [cutout]);
            try
            {
                ArchitecturePrimaryReadbackRules.RequireFloorCutoutContainment(perimeter, [outside]);
                throw new Exception("A disconnected loop must be rejected.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }

            static ArchitectureEdgeReadback[] Edges((double X, double Y)[] loop) => loop.Select((p, i) =>
            {
                var next = loop[(i + 1) % loop.Length];
                return new ArchitectureEdgeReadback(p.X, p.Y, 3000, next.X, next.Y, 3000);
            }).ToArray();
            var expected = new ArchitectureFloorReadback(10, 11, Edges(perimeter), InnerLoopCount: 1, InnerLoops: [Edges(cutout)]);
            ArchitecturePrimaryReadbackRules.RequireFloor(expected, expected);
            try
            {
                ArchitecturePrimaryReadbackRules.RequireFloor(expected, expected with { InnerLoops = [Edges(outside)] });
                throw new Exception("A matching cutout count must not hide moved geometry.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
        });

        test("configure_curtain_wall_type validates layouts, mullions, panel and join condition", () =>
        {
            PlanRules.Validate(Json("""
            [{
              "operationType": "configure_curtain_wall_type",
              "wallTypeId": 111,
              "verticalGridLayout": "fixed_distance",
              "verticalGridSpacingMm": 1500,
              "horizontalGridLayout": "fixed_distance",
              "horizontalGridSpacingMm": 2400,
              "verticalInteriorMullionTypeId": 113,
              "horizontalInteriorMullionTypeId": 113,
              "curtainPanelTypeId": 114,
              "automaticallyEmbed": true,
              "joinCondition": "border_and_vertical_continuous"
            }]
            """));
            try
            {
                PlanRules.Validate(Json("""[{"operationType":"configure_curtain_wall_type","wallTypeId":111}]"""));
                throw new Exception("Should require at least one setting.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
            try
            {
                PlanRules.Validate(Json("""[{"operationType":"configure_curtain_wall_type","wallTypeId":111,"verticalGridSpacingMm":50}]"""));
                throw new Exception("Should reject spacing < 100mm.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
        });

        test("configure_railing_type validates height, transitions, materials and subtype isolation", () =>
        {
            PlanRules.Validate(Json("""
            [{
              "operationType": "configure_railing_type",
              "railingTypeId": 112,
              "topRailHeightMm": 1100,
              "useTopRail": true,
              "topRailTransitions": "simple",
              "topRailMaterialId": 378493,
              "handRailMaterialId": 378493,
              "balusterMaterialId": 378493,
              "isolateSubTypes": true
            }]
            """));
            try
            {
                PlanRules.Validate(Json("""[{"operationType":"configure_railing_type","railingTypeId":112,"topRailHeightMm":200}]"""));
                throw new Exception("Should reject height < 300mm.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
            try
            {
                PlanRules.Validate(Json("""[{"operationType":"configure_railing_type","railingTypeId":112,"topRailTransitions":"miter"}]"""));
                throw new Exception("Should reject invalid transition style.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
        });

        test("set_compound_layers validates multi-layer wall assembly and contiguous core", () =>
        {
            PlanRules.Validate(Json("""
            [{
              "operationType": "set_compound_layers",
              "typeId": 398,
              "layers": [
                { "function": "Finish1", "widthMm": 30, "materialId": 378498, "isCore": false },
                { "function": "ThermalAir", "widthMm": 50, "materialId": 116, "isCore": false },
                { "function": "Structure", "widthMm": 200, "materialId": 116, "isCore": true },
                { "function": "Finish2", "widthMm": 20, "materialId": 116, "isCore": false }
              ]
            }]
            """));
            try
            {
                PlanRules.Validate(Json("""
                [{
                  "operationType": "set_compound_layers",
                  "typeId": 398,
                  "layers": [
                    { "function": "Structure", "widthMm": 100, "isCore": true },
                    { "function": "Finish1", "widthMm": 30, "isCore": false },
                    { "function": "Structure", "widthMm": 100, "isCore": true }
                  ]
                }]
                """));
                throw new Exception("Should reject non-contiguous core layers.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
        });

        test("create_wall supports locationLine and create_floor supports innerLoops + structural", () =>
        {
            PlanRules.Validate(Json("""
            [{
              "operationType": "create_wall",
              "wallTypeId": 398,
              "levelId": 311,
              "heightMm": 3600,
              "locationLine": "FinishFaceExterior",
              "start": {"xMm": 0, "yMm": 0},
              "end": {"xMm": 6000, "yMm": 0}
            },{
              "operationType": "create_floor",
              "floorTypeId": 339,
              "levelId": 311,
              "structural": true,
              "offsetMm": -50,
              "boundary": [{"xMm":0,"yMm":0},{"xMm":10000,"yMm":0},{"xMm":10000,"yMm":8000},{"xMm":0,"yMm":8000}],
              "innerLoops": [[{"xMm":2000,"yMm":2000},{"xMm":4000,"yMm":2000},{"xMm":4000,"yMm":5000},{"xMm":2000,"yMm":5000}]]
            }]
            """));
            if (ArchitecturePrimaryReadbackRules.WallLocationLine(Json("""{"locationLine":"FinishFaceExterior"}""")) != 2)
                throw new Exception("Expected FinishFaceExterior == 2.");
            try
            {
                PlanRules.Validate(Json("""[{"operationType":"create_wall","wallTypeId":398,"levelId":311,"heightMm":3000,"locationLine":"BadAlign","start":{"xMm":0,"yMm":0},"end":{"xMm":3000,"yMm":0}}]"""));
                throw new Exception("Should reject invalid locationLine.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
        });

        test("create_material and duplicate_material accept syncAppearanceAsset and color overrides", () =>
        {
            PlanRules.Validate(Json("""
            [{
              "operationType": "create_material",
              "id": "m1",
              "name": "Commercial Terracotta",
              "materialClass": "其他",
              "color": {"red": 214, "green": 116, "blue": 62},
              "transparency": 0,
              "syncAppearanceAsset": true
            },{
              "operationType": "duplicate_material",
              "id": "m2",
              "sourceMaterialId": 117,
              "name": "Commercial Dark Metal",
              "color": {"red": 56, "green": 60, "blue": 66},
              "syncAppearanceAsset": true
            }]
            """));
            var dupInput = MaterialCreationRules.Validate(Json("""{"operationType":"duplicate_material","sourceMaterialId":10,"name":"Dup","color":{"red":10,"green":20,"blue":30},"syncAppearanceAsset":true}"""));
            var src = new MaterialGraphics("金属", "金属", new(200, 200, 200), 0, 64, 50, false);
            var act = src with { Color = new(10, 20, 30) };
            MaterialCreationRules.Require(dupInput, "Dup", act, src);
        });

        AuditHorizontalSurface[] ConcreteStructuralFloors() =>
        [
            new(1, "Floor", 1, -225, 0, 0, 0, 6000, 8000, IsStructural: true, TypeName: "现场浇注混凝土 225mm"),
            new(2, "Floor", 2, 3775, 4000, 0, 0, 6000, 8000, IsStructural: true, TypeName: "现场浇注混凝土 225mm")
        ];
        AuditStructuralMemberFamily[] TemplateSteelFrame() =>
        [
            new(3, "OST_StructuralFraming", "热轧H型钢", "HN300x150"),
            new(4, "OST_StructuralColumns", "UC-普通柱-柱", "UC 254x254"),
            new(5, "OST_StructuralFraming", "Rolled Sections", "UB305x165"),
            new(6, "OST_StructuralColumns", "Wide Flange", "W 250x58")
        ];

        test("native audit flags a completely replaced frame on multiple cast-in-place concrete slab levels", () =>
        {
            var frame = TemplateSteelFrame();
            var report = ArchitecturalGeometryAuditRules.Analyze([], ConcreteStructuralFloors(), [], [], 0, 0, structuralMembers: frame);
            const string reason = "steel_structural_family_on_concrete_slab_building";
            if (report.StructuralFamilyMismatchTotalCount != frame.Length ||
                !report.StructuralFamilyMismatches.Select(f => f.ElementId).SequenceEqual(frame.Select(m => m.ElementId)) ||
                report.StructuralFamilyMismatches.Any(f => f.Reason != reason) ||
                !report.StructuralFamilyWarnings.Any(w => w.StartsWith(reason, StringComparison.Ordinal)))
                throw new Exception("Expected a concrete slab fallback finding for each template beam/column and an explanatory warning.");
        });

        test("native audit recognizes structural floor material and predominant template sections without matching fragments of words", () =>
        {
            var floors = ConcreteStructuralFloors().Select(f => f with { TypeName = "Structural slab", StructuralMaterialName = "Cast-in-Place Concrete" }).ToArray();
            var frame = TemplateSteelFrame();
            AuditStructuralMemberFamily unclassified = new(7, "OST_StructuralFraming", "Ductile Section", "Custom");
            var report = ArchitecturalGeometryAuditRules.Analyze([], floors, [], [], 0, 0, structuralMembers: [.. frame, unclassified]);
            if (report.StructuralFamilyMismatchTotalCount != frame.Length || report.StructuralFamilyMismatches.Any(f => f.ElementId == unclassified.ElementId))
                throw new Exception("Only the predominant template steel sections should be flagged for concrete slab material on multiple levels.");

            var singleMember = ArchitecturalGeometryAuditRules.Analyze([], floors, [], [], 0, 0, structuralMembers: [new(3, "OST_StructuralColumns", "UC", "254x254")]);
            if (singleMember.StructuralFamilyMismatchTotalCount != 1)
                throw new Exception("Expected the isolated beam/column inventory to recognize a standalone UC designation.");
        });

        test("native audit accepts concrete frames and concrete frames with localized steel", () =>
        {
            AuditStructuralMemberFamily[] concrete =
            [
                new(7, "OST_StructuralFraming", "混凝土-矩形梁", "KL_300x600"),
                new(8, "OST_StructuralColumns", "Rectangular column", "400x400", HasConcreteStructuralMaterial: true)
            ];
            foreach (var frame in new[] { concrete, [concrete[1], .. TemplateSteelFrame()] })
            {
                var report = ArchitecturalGeometryAuditRules.Analyze([], ConcreteStructuralFloors(), [], [], 0, 0, structuralMembers: frame);
                if (report.StructuralFamilyMismatchTotalCount != 0 || report.StructuralFamilyWarnings.Length != 0)
                    throw new Exception("Concrete members, including native concrete families with neutral names, should prevent the all-steel fallback.");
            }
        });

        test("native audit accepts steel framing without repeated cast-in-place structural concrete slabs", () =>
        {
            var concrete = ConcreteStructuralFloors();
            AuditHorizontalSurface[][] floorsToCheck =
            [
                [],
                [concrete[0], concrete[1] with { LevelId = concrete[0].LevelId, BaseZMm = concrete[0].BaseZMm, TopZMm = concrete[0].TopZMm }],
                concrete.Select(f => f with { IsStructural = false }).ToArray(),
                concrete.Select(f => f with { HasStructuralDeck = true }).ToArray(),
                concrete.Select(f => f with { TypeName = "Composite Concrete on Steel Deck" }).ToArray(),
                concrete.Select(f => f with { TypeName = "Precast Concrete" }).ToArray()
            ];
            foreach (var floors in floorsToCheck)
            {
                var report = ArchitecturalGeometryAuditRules.Analyze([], floors, [], [], 0, 0, structuralMembers: TemplateSteelFrame());
                if (report.StructuralFamilyMismatchTotalCount != 0 || report.StructuralFamilyWarnings.Length != 0)
                    throw new Exception("Steel framing should pass when structural concrete slabs are absent, single-level, composite, or precast.");
            }

            var canopy = TemplateSteelFrame()[0] with { TypeName = "Canopy - HN300x150" };
            var canopyReport = ArchitecturalGeometryAuditRules.Analyze([], concrete, [], [], 0, 0, structuralMembers: [canopy]);
            if (canopyReport.StructuralFamilyMismatchTotalCount != 0)
                throw new Exception("An explicitly identified steel canopy should not stand in for the building frame in the fallback check.");
        });

        test("native audit flags full-size zero-mullion curtain walls with zero or one panel", () =>
        {
            var geometry = new CurtainWallAuditGeometry(1, 0, 4000, "Line", 3000, null, null);
            AuditCurtainWall[] walls = [new(1, "幕墙", 0, 0, geometry), new(2, "Curtain Wall", 1, 0, geometry), new(3, "Curtain Wall", 2, 1, geometry)];
            var report = ArchitecturalGeometryAuditRules.Analyze([], [], [], [], 0, 0, curtainWalls: walls);
            if (report.CurtainWallsMissingMullionsTotalCount != 2 || report.ScannedCurtainWallCount != walls.Length ||
                !report.CurtainWallsMissingMullions!.Select(f => f.WallId).SequenceEqual([walls[0].ElementId, walls[1].ElementId]))
                throw new Exception("Expected both bare walls to be reported, including the curtain wall with no grid or panels.");
        });

        test("native curtain-wall audit uses measured size and exempts small transoms", () =>
        {
            var geometry = new CurtainWallAuditGeometry(1, 0, 4000, "Line", 3000, null, null);
            AuditCurtainWall[] inventory =
            [
                new(1, "Glass Transom", 2, 0, geometry, MeasuredHeightMm: 600),
                new(2, "Narrow Glazing", 0, 0, geometry with { AxisLengthMm = 999 }),
                new(3, "Curtain Wall", 0, 0, geometry with { AxisLengthMm = 1000 }, MeasuredHeightMm: 1000)
            ];
            var report = ArchitecturalGeometryAuditRules.Analyze([], [], [], [], 0, 0, curtainWalls: inventory);
            if (report.CurtainWallsMissingMullionsTotalCount != 1 || report.CurtainWallsMissingMullions![0].WallId != inventory[2].ElementId)
                throw new Exception("Only the curtain wall at the minimum length and height should be reported.");

            AuditWallGeometry wall = new(1, 1, 0, 4000, 100, 0, 0, 3000, 0, "幕墙", IsCurtainWall: true);
            if (ArchitecturalGeometryAuditRules.Analyze([wall], [], [], [], 0, 0).CurtainWallsMissingMullionsTotalCount != 1)
                throw new Exception("The fallback curtain inventory should screen wall geometry when no separate inventory was supplied.");
        });

        AuditWallGeometry[] EnclosedBays(string typeName) =>
        [
            new(1, 1, 0, 4000, 190, 0, 0, 6000, 0, typeName, ExteriorFace: (3000, 95, 0, 1)),
            new(2, 1, 0, 4000, 190, 6000, 0, 6000, 8000, typeName),
            new(3, 1, 0, 4000, 190, 6000, 8000, 0, 8000, typeName),
            new(4, 1, 0, 4000, 190, 0, 8000, 0, 0, typeName),
            new(5, 1, 0, 4000, 190, 3000, 0, 3000, 8000, "内部 - 砌块墙 190", IsInteriorFunction: true)
        ];

        test("native audit finds interior-type perimeter walls even when every wall is interior and the native face is reversed", () =>
        {
            var walls = EnclosedBays("内部 - 砌块墙 190");
            walls[1] = walls[1] with { TypeName = "Masonry", IsInteriorFunction = true };
            walls[2] = walls[2] with { TypeName = "内墙 - 混凝土" };
            walls[3] = walls[3] with { TypeName = "石膏板隔断" };
            var report = ArchitecturalGeometryAuditRules.Analyze(walls, [], [], [], 0, 0);
            if (report.ExteriorInteriorPartitionWallTotalCount != walls.Length - 1 ||
                !report.ExteriorInteriorPartitionWalls.Select(f => f.WallId).SequenceEqual(walls.Take(4).Select(w => w.ElementId)) ||
                report.ExteriorInteriorPartitionWalls.Any(f => f.Reason != "interior_partition_type_on_exterior_perimeter"))
                throw new Exception("Only the four perimeter walls should be flagged, including classification by native function or name alone.");
        });

        test("native audit clears an enclosed partition and legitimate exterior wall types", () =>
        {
            var walls = EnclosedBays("外墙 - 200mm");
            walls[0] = walls[0] with { IsInteriorFunction = true };
            walls[1] = walls[1] with { TypeName = "常规 - 200mm", IsFinishedExteriorType = true };
            walls[2] = walls[2] with { TypeName = "挡土墙 - 混凝土", IsInteriorFunction = true };
            walls[3] = walls[3] with { TypeName = "幕墙", IsCurtainWall = true, IsInteriorFunction = true };
            var report = ArchitecturalGeometryAuditRules.Analyze(walls, [], [], [], 0, 0);
            if (report.ExteriorInteriorPartitionWallTotalCount != 0)
                throw new Exception("An enclosed divider and explicit or properly finished exterior wall types should pass.");
        });

        test("native audit finds a recessed perimeter within the footprint of another story", () =>
        {
            var upper = EnclosedBays("Exterior - Masonry");
            for (var i = 0; i < upper.Length; i++)
                upper[i] = upper[i] with { ElementId = upper[i].ElementId + upper.Length, BaseLevelId = 2, BaseZMm = 4000, TopZMm = 8000 };
            upper[0] = upper[0] with { StartYMm = 2000, EndYMm = 2000, TypeName = "Interior - Partition" };
            upper[1] = upper[1] with { StartYMm = 2000 };
            upper[3] = upper[3] with { EndYMm = 2000 };
            upper[4] = upper[4] with { StartYMm = 2000 };
            var report = ArchitecturalGeometryAuditRules.Analyze([.. EnclosedBays("Exterior - Masonry"), .. upper], [], [], [], 0, 0);
            if (report.ExteriorInteriorPartitionWallTotalCount != 1 || report.ExteriorInteriorPartitionWalls[0].WallId != upper[0].ElementId)
                throw new Exception("The recessed exterior should be identified from its own story even when it is not on the global bounds.");
        });

        test("native audit keeps an interior service partition immediately behind a facade out of the perimeter findings", () =>
        {
            var walls = EnclosedBays("Exterior - Masonry");
            walls[4] = walls[4] with { StartXMm = 0, EndXMm = 6000, StartYMm = 250, EndYMm = 250 };
            var report = ArchitecturalGeometryAuditRules.Analyze(walls, [], [], [], 0, 0);
            if (report.ExteriorInteriorPartitionWallTotalCount != 0)
                throw new Exception("The wall probes should stay inside the narrow service cavity behind the exterior wall.");
        });

        test("commercial native audit catches non-structural floors, exposed columns, missing mullions, short guardrails, wide single doors, unmapped exterior walls, material asset conflicts, missing foundations/rooms", () =>
        {
            var walls = new AuditWallGeometry[]
            {
                new(1, 311, 0, 4000, 200, 0, 0, 20000, 0, "外墙-30厚橙色陶板 200mm"),
                new(2, 311, 0, 4000, 200, 20000, 0, 20000, 15000, "外墙-30厚橙色陶板 200mm"),
                new(3, 311, 0, 4000, 200, 20000, 15000, 0, 15000, "外墙-30厚橙色陶板 200mm"),
                new(4, 311, 0, 4000, 200, 0, 15000, 0, 0, "常规 - 200mm"),
                new(5, 311, 0, 4000, 200, 0, 5000, 10000, 5000, "常规 - 200mm"),
                new(6, 311, 0, 4000, 200, 10000, 0, 10000, 15000, "常规 - 200mm"),
                new(7, 311, 0, 4000, 200, 5000, 0, 5000, 15000, "常规 - 200mm"),
                new(8, 311, 0, 4000, 200, 15000, 0, 15000, 15000, "常规 - 200mm"),
                new(9, 311, 0, 4000, 200, 0, 10000, 20000, 10000, "常规 - 200mm"),
                new(10, 311, 0, 4000, 150, 2000, 0, 8000, 0, "店面", IsCurtainWall: true, CurtainPanelCount: 6, CurtainMullionCount: 0)
            };
            var floors = new AuditHorizontalSurface[]
            {
                new(100, "Floor", 311, -150, 0, 0, 0, 20000, 15000, IsStructural: false, TypeName: "常规 - 150mm"),
                new(101, "Floor", 312, 3850, 4000, 0, 0, 20000, 15000, IsStructural: true, TypeName: "常规 - 150mm"),
                new(102, "Floor", 310, -825, -600, -10000, -10000, 30000, 25000, IsStructural: false, TypeName: "室外硬质铺装-花岗岩 225mm"),
                new(103, "Floor", 310, 3850, 4000, 0, 0, 20000, 15000, IsStructural: false, NativeAreaM2: 8),
                new(104, "Floor", 312, 3650, 3800, 0, 0, 6000, 10000, IsStructural: false, TypeName: "入口雨棚 - 铝板"),
                new(105, "Floor", 312, 3650, 3800, 0, 0, 6000, 10000, IsStructural: false, TypeName: "入口雨篷 - 钢构")
            };
            var columns = new AuditColumnGeometry[]
            {
                // Centered at (10000, 0) with half-width 350mm -> protrudes 250mm outside 200mm exterior wall 1 (half=100mm)
                new(201, -5400, 8000, 10000, 0, 350, 350),
                new(202, -5400, 8000, 10000, 10000, 350, 350),
                new(203, -5400, 8000, 5000, 10000, 350, 350),
                new(204, -5400, 8000, 15000, 10000, 350, 350)
            };
            var railings = new AuditStairOrRailingGeometry[]
            {
                new(301, "OST_StairsRailing", 1000, 0, 4000, 6000, 100, 4900, IsHostedOnStair: false, TypeName: "900mm 圆管"),
                new(302, "OST_StairsRailing", 1000, 0, 4300, 6000, 100, 5200, IsHostedOnStair: false, TypeName: "900mm 圆管") // 1200mm above floor 4000 -> OK!
            };
            var doors = new AuditDoorGeometry[]
            {
                new(401, 1, 0, 5000, 0, "单扇 - 与墙齐", "M_1824 (1800x2400mm)", 1800),
                new(402, 1, 0, 12000, 0, "双扇平开门", "M_1824 (1800x2400mm)", 1800),
                new(403, 5, 0, 3000, 5000, "单扇 - 与墙齐", "M_0921", 900),
                new(404, 5, 0, 6000, 5000, "单扇 - 与墙齐", "M_0921", 900),
                new(405, 6, 0, 10000, 3000, "单扇 - 与墙齐", "M_0921", 900),
                new(406, 6, 0, 10000, 7000, "单扇 - 与墙齐", "M_0921", 900)
            };
            var mats = new AuditMaterialAppearance[]
            {
                new(501, "橙色陶板", -1, 214, 116, 62, true),
                new(502, "深灰铝单板", 9001, 60, 65, 70, true),
                new(503, "橙色铝单板", 9001, 222, 122, 58, true)
            };

            var curtainGeometry = new CurtainWallAuditGeometry(21, 100, 3100, "Arc", 4100,
                new(100, 200, 100), new(3800, 200, 100));
            var report = ArchitecturalGeometryAuditRules.Analyze(
                walls, floors, columns, railings, doors.Length, 4,
                doors, false, null, null, null, null,
                foundationCount: 0, roomCount: 0, activeMaterials: mats,
                curtainWalls: [new(10, "Divided glazing", 6, 0, curtainGeometry), new(11, "Single panel", 1, 0), new(12, "Curved", 4, 2)]);

            if (report.NonStructuralMainFloorTotalCount != 1 || report.NonStructuralMainFloors![0].FloorId != 100)
                throw new Exception($"Expected 1 non-structural main floor (100), got {report.NonStructuralMainFloorTotalCount}.");
            if (report.ExposedFacadeColumnTotalCount != 1 || report.ExposedFacadeColumns![0].ColumnId != 201)
                throw new Exception($"Expected 1 exposed facade column (201), got {report.ExposedFacadeColumnTotalCount}.");
            if (report.CurtainWallsMissingMullionsTotalCount != 1 || report.CurtainWallsMissingMullions![0].WallId != 10)
                throw new Exception($"Expected 1 curtain wall missing mullions (10), got {report.CurtainWallsMissingMullionsTotalCount}.");
            if (report.CurtainWallsMissingMullions[0].Geometry != curtainGeometry)
                throw new Exception("Curtain-wall screening must retain its native axis and level evidence.");
            if (report.UndersizedStandaloneGuardrailTotalCount != 1 || report.UndersizedStandaloneGuardrails![0].RailingId != 301)
                throw new Exception($"Expected 1 undersized standalone guardrail (301), got {report.UndersizedStandaloneGuardrailTotalCount}.");
            if (report.WideSingleLeafDoorTotalCount != 1 || report.WideSingleLeafDoors![0].DoorId != 401)
                throw new Exception($"Expected 1 wide single-leaf door (401), got {report.WideSingleLeafDoorTotalCount}.");
            if (!report.ExteriorInteriorPartitionWalls.Any(w => w.WallId == 4 && w.Reason == "unmapped_generic_wall_on_exterior_perimeter"))
                throw new Exception("Expected wall 4 to be flagged as unmapped_generic_wall_on_exterior_perimeter.");
            if (report.ScannedCurtainWallCount != 3 || report.ScannedCurtainMullionCount != 2)
                throw new Exception("Native curtain-grid inventory must include curtain walls outside the straight-wall geometry list.");
            if (report.MaterialAppearanceIssueTotalCount != 3 ||
                !report.MaterialAppearanceIssues!.Any(issue => issue.MaterialId == 503 && issue.PeerMaterialId == 502))
                throw new Exception("Expected missing asset and both materials involved in the shared appearance conflict.");
            if (!report.EnvelopeAndSiteWarnings.Contains("missing_structural_foundations_on_multi_story_or_basement_building"))
                throw new Exception("Expected missing_structural_foundations warning.");
            if (!report.EnvelopeAndSiteWarnings.Contains("missing_rooms_in_architectural_model"))
                throw new Exception("Expected missing_rooms warning.");
        });

        test("commercial audit excludes fire-shutter curtain assemblies, flipped-inward wall normals, and cladding-shielded columns", () =>
        {
            var walls = new AuditWallGeometry[]
            {
                // South perimeter wall at Y=-350..-150 with intentionally flipped INWARD native normal (0, +1):
                // column 701 sits at Y=-350..+350 (flush outside at Y=-350, protruding ONLY inward into room).
                new(1, 311, 0, 4000, 200, 0, -250, 20000, -250, "外墙-30厚橙色陶板 200mm",
                    ExteriorFace: (10000, -150, 0, 1), IsFacadeCandidate: true),
                // North perimeter wall at Y=15000..15200 with column 702 protruding to Y=15350, shielded by 30mm cladding at Y=15350..15380.
                new(2, 311, 0, 4000, 200, 0, 15100, 20000, 15100, "外墙-30厚橙色陶板 200mm", IsFacadeCandidate: true),
                new(3, 311, 0, 4000, 30, 8000, 15365, 12000, 15365, "陶板饰面收口 - 橙色槽板 30 mm", IsFacadeCandidate: true),
                // East & West perimeter walls to establish building bounding box & center (10000, 7500).
                new(4, 311, 0, 4000, 200, 20000, -250, 20000, 15100, "外墙-30厚橙色陶板 200mm", IsFacadeCandidate: true),
                new(5, 311, 0, 4000, 200, 0, 15100, 0, -250, "外墙-30厚橙色陶板 200mm", IsFacadeCandidate: true)
            };
            var columns = new AuditColumnGeometry[]
            {
                new(701, 0, 4000, 5000, 0, 350, 350),       // flush on south outer face Y=-350 -> NOT exposed
                new(702, 0, 4000, 10000, 15000, 350, 350),  // covered by 30mm cladding wall 3 at Y=15350..15380 -> NOT exposed
                new(703, 0, 4000, 20100, 7500, 350, 350)    // truly protrudes 350mm outside east wall 4 (X=20100) -> EXPOSED
            };
            var report = ArchitecturalGeometryAuditRules.Analyze(
                walls, [], columns, [], 2, 2,
                foundationCount: 1, roomCount: 1,
                curtainWalls:
                [
                    new(801, "特级防火卷帘 (FJM)", 12, 0),
                    new(802, "Fire Shutter Solid", 6, 0),
                    new(803, "店面", 6, 0)
                ]);

            if (report.CurtainWallsMissingMullionsTotalCount != 1 || report.CurtainWallsMissingMullions![0].WallId != 803)
                throw new Exception($"Expected only glass curtain wall 803 flagged (fire shutters excluded), got {report.CurtainWallsMissingMullionsTotalCount}.");
            if (report.ExposedFacadeColumnTotalCount != 1 || report.ExposedFacadeColumns![0].ColumnId != 703)
                throw new Exception($"Expected only truly exposed east column 703 flagged, got [{string.Join(",", report.ExposedFacadeColumns!.Select(c => c.ColumnId))}].");

            // Also verify PlanRules accepts deferred @alias in set_parameter value for ElementId assignments.
            PlanRules.Validate(Json("""
            [
              { "operationType": "duplicate_type", "id": "fjmType", "sourceTypeId": 29097, "name": "特级防火卷帘 (FJM)" },
              { "operationType": "set_parameter", "elementId": 366626, "parameter": "BIP:ELEM_TYPE_PARAM", "value": "@fjmType" }
            ]
            """));
        });

        test("paint_face validates skipUnpaintableFaces, defaults skip for all filter, and formats GeometryInstance hints", () =>
        {
            PlanRules.Validate(Json("""
            [
              { "operationType": "paint_face", "elementId": 1001, "materialId": 2001, "faceFilter": "all", "skipUnpaintableFaces": true },
              { "operationType": "paint_face", "elementId": 1001, "materialId": 2001, "faceFilter": "normal", "normal": {"x":1,"y":0,"z":0}, "skipUnpaintableFaces": false }
            ]
            """));
            try
            {
                PlanRules.Validate(Json("""[{"operationType":"paint_face","elementId":1001,"materialId":2001,"faceFilter":"all","skipUnpaintableFaces":"yes"}]"""));
                throw new Exception("Should reject non-boolean skipUnpaintableFaces.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }

            if (!SurfaceAndShapeRules.ResolveSkipUnpaintableFaces("all", null) ||
                SurfaceAndShapeRules.ResolveSkipUnpaintableFaces("all", false) ||
                SurfaceAndShapeRules.ResolveSkipUnpaintableFaces("normal", null) ||
                !SurfaceAndShapeRules.ResolveSkipUnpaintableFaces("normal", true))
                throw new Exception("Unexpected ResolveSkipUnpaintableFaces default or override behavior.");

            var instMsg = SurfaceAndShapeRules.BuildUnpaintableFaceMessage(101, "normal", 2, 2, sawInstanceGeometryOnly: true);
            if (!instMsg.Contains("join_geometry", StringComparison.Ordinal))
                throw new Exception("Unjoined FamilyInstance failure must direct caller to join_geometry.");
            var capMsg = SurfaceAndShapeRules.BuildUnpaintableFaceMessage(102, "all", 6, 6, sawInstanceGeometryOnly: false);
            if (!capMsg.Contains("faceFilter='normal'", StringComparison.Ordinal))
                throw new Exception("Unpaintable solid face failure must suggest explicit faceFilter='normal'.");
        });

        test("commercial audit recognizes painted column faces, overhead spandrel caps, railing-curb mismatches, and unjoined wall-roof overlaps", () =>
        {
            var walls = new AuditWallGeometry[]
            {
                // Perimeter walls establishing building center (10000, 7500)
                new(1, 311, 0, 4000, 200, 0, 0, 20000, 0, "外墙-陶板 200mm", IsFacadeCandidate: true),
                new(2, 311, 0, 4000, 200, 20000, 0, 20000, 15000, "外墙-陶板 200mm", IsFacadeCandidate: true),
                new(3, 311, 0, 4000, 200, 20000, 15000, 0, 15000, "外墙-陶板 200mm", IsFacadeCandidate: true),
                new(4, 311, 0, 4000, 200, 0, 15000, 0, 0, "外墙-陶板 200mm", IsFacadeCandidate: true),
                // Thin cladding jamb stopping at Z=3050 directly capped by overhead spandrel wall 11 (Z=3050..4000)
                new(10, 311, 0, 3050, 30, 19985, 4000, 19985, 6000, "陶板饰面收口 30mm", IsFacadeCandidate: true),
                new(11, 311, 3050, 4000, 100, 19800, 3800, 19800, 6200, "外墙-铝单板 100mm", IsFacadeCandidate: true),
                // Genuine short interior wall stopping 550mm below upper floor underside (3850) with no overhead cap
                new(12, 311, 0, 3300, 200, 6000, 6000, 12000, 6000, "内墙 200mm"),
                // Terrace curbs on 2F (Z=4000): 20=600mm (buries railing base at 4300), 21=300mm (aligned), 22=150mm (railing floats 150mm)
                new(20, 312, 4000, 4600, 200, 0, 0, 6000, 0, "外墙反坎 200mm"),
                new(21, 312, 4000, 4300, 200, 6000, 0, 12000, 0, "外墙反坎 200mm"),
                new(22, 312, 4000, 4150, 200, 12000, 0, 18000, 0, "外墙反坎 200mm")
            };
            var floorsAndRoofs = new AuditHorizontalSurface[]
            {
                new(100, "Floor", 312, 3850, 4000, 0, 0, 20000, 15000, IsStructural: true, TypeName: "结构楼板 150mm"),
                new(101, "Roof", 312, 3750, 4050, 0, 0, 18000, 5000, null, "保温屋顶 300mm")
            };
            var columns = new AuditColumnGeometry[]
            {
                // Protrudes outside east wall 2 (+X); painted on outward +X face -> CLEARED
                new(201, 0, 4000, 20100, 7500, 350, 350, PaintedFinishNormals: [(1.0, 0.0)]),
                // Protrudes outside south wall 1 (-Y); painted ONLY on +X side, NOT outward -Y face -> STILL EXPOSED
                new(202, 0, 4000, 10000, -100, 350, 350, PaintedFinishNormals: [(1.0, 0.0)]),
                // Protrudes outside west wall 4 (-X); unpainted -> STILL EXPOSED
                new(203, 0, 4000, -100, 7500, 350, 350)
            };
            var railings = new AuditStairOrRailingGeometry[]
            {
                // Spans curbs 20 (600mm -> buried +300), 21 (300mm -> aligned), 22 (150mm -> floating -150) at Z=4300..5200
                new(301, "OST_StairsRailing", 0, -50, 4300, 18000, 50, 5200, IsHostedOnStair: false, TypeName: "900mm 栏杆",
                    PathSegments: [new(0, 0, 18000, 0)]),
                // Perpendicular railing meeting curb 20 at X=0 -> must NOT be flagged
                new(302, "OST_StairsRailing", -50, 0, 4300, 50, 4000, 5200, IsHostedOnStair: false, TypeName: "900mm 栏杆",
                    PathSegments: [new(0, 0, 0, 4000)])
            };
            var wallRoofPairs = new AuditWallRoofPair[]
            {
                new(20, 101, IsJoined: false, VerticalOverlapMm: 50, HorizontalOverlapMm: 6000),
                new(21, 101, IsJoined: true, VerticalOverlapMm: 50, HorizontalOverlapMm: 6000)
            };

            var report = ArchitecturalGeometryAuditRules.Analyze(
                walls, floorsAndRoofs, columns, railings, 4, 4,
                foundationCount: 1, roomCount: 1, wallRoofPairs: wallRoofPairs);

            if (report.ExposedFacadeColumnTotalCount != 2 ||
                report.ExposedFacadeColumns!.Any(c => c.ColumnId == 201) ||
                !report.ExposedFacadeColumns!.Any(c => c.ColumnId == 202) ||
                !report.ExposedFacadeColumns!.Any(c => c.ColumnId == 203))
                throw new Exception($"Expected only columns 202 and 203 exposed (201 painted outward), got [{string.Join(",", report.ExposedFacadeColumns!.Select(c => c.ColumnId))}].");

            if (report.WallVerticalGapTotalCount != 1 || report.WallVerticalGaps[0].WallId != 12)
                throw new Exception($"Expected only uncapped wall 12 flagged (10 capped by spandrel 11), got [{string.Join(",", report.WallVerticalGaps.Select(g => g.WallId))}].");

            if (report.RailingCurbMismatchTotalCount != 2 ||
                !report.RailingCurbMismatches!.Any(m => m.WallId == 20 && m.Reason == "curb_buries_railing_base") ||
                !report.RailingCurbMismatches!.Any(m => m.WallId == 22 && m.Reason == "railing_floating_above_curb"))
                throw new Exception($"Unexpected railing-curb findings: count={report.RailingCurbMismatchTotalCount}.");

            if (report.UnjoinedWallRoofOverlapTotalCount != 1 || report.UnjoinedWallRoofOverlaps![0].WallId != 20)
                throw new Exception($"Expected only unjoined wall 20 <-> roof 101 flagged, got {report.UnjoinedWallRoofOverlapTotalCount}.");

            if (!report.EnvelopeAndSiteWarnings.Any(w => w.StartsWith("railing_curb_elevation_mismatches")) ||
                !report.EnvelopeAndSiteWarnings.Any(w => w.StartsWith("unjoined_wall_roof_perimeter_overlaps")))
                throw new Exception("Expected railing-curb and unjoined wall-roof warnings in envelopeAndSiteWarnings.");
        });

        test("exposed facade column check resolves true outdoor normals on L-shaped courtyards, enclosed interior partitions, and rooftop penthouses", () =>
        {
            // Non-convex L-shaped building on Level 1 (Z=0..4000):
            //   West wing X=[0..20000], Y=[0..40000]
            //   North wing X=[20000..60000], Y=[25000..40000]
            //   Open SE courtyard X=[20000..60000], Y=[0..25000] (global bbox center is (30000, 20000), right inside courtyard!)
            // Plus Level 2 rooftop penthouse (Z=4000..8000): X=[15000..30000], Y=[30000..40000].
            var walls = new AuditWallGeometry[]
            {
                // L-shaped Level 1 perimeter (6 walls)
                new(1, 311, 0, 4000, 200, 0, 0, 20000, 0, "外墙-陶板 200mm", IsFacadeCandidate: true),
                new(2, 311, 0, 4000, 200, 20000, 0, 20000, 25000, "外墙-陶板 200mm", IsFacadeCandidate: true),     // courtyard east-facing (+X outdoor, -X indoor!)
                new(3, 311, 0, 4000, 200, 20000, 25000, 60000, 25000, "外墙-陶板 200mm", IsFacadeCandidate: true), // courtyard south-facing (-Y outdoor, +Y indoor!)
                new(4, 311, 0, 4000, 200, 60000, 25000, 60000, 40000, "外墙-陶板 200mm", IsFacadeCandidate: true),
                new(5, 311, 0, 4000, 200, 60000, 40000, 0, 40000, "外墙-陶板 200mm", IsFacadeCandidate: true),
                new(6, 311, 0, 4000, 200, 0, 40000, 0, 0, "外墙-陶板 200mm", IsFacadeCandidate: true),
                // Interior continuation wall inside North wing (both sides enclosed indoors!)
                new(7, 311, 0, 4000, 200, 40000, 25000, 40000, 40000, "外墙-陶板 200mm", IsFacadeCandidate: true),
                // Level 2 rooftop penthouse (X=15000..30000, Y=30000..40000)
                new(11, 312, 4000, 8000, 200, 15000, 30000, 30000, 30000, "外墙-涂料 200mm", IsFacadeCandidate: true), // south (-Y outdoor!)
                new(12, 312, 4000, 8000, 200, 30000, 30000, 30000, 40000, "外墙-涂料 200mm", IsFacadeCandidate: true), // east (+X outdoor!)
                new(13, 312, 4000, 8000, 200, 30000, 40000, 15000, 40000, "外墙-涂料 200mm", IsFacadeCandidate: true),
                new(14, 312, 4000, 8000, 200, 15000, 40000, 15000, 30000, "外墙-涂料 200mm", IsFacadeCandidate: true)
            };
            var columns = new AuditColumnGeometry[]
            {
                // Courtyard wall 2 (X=20000): col 901 sits at X=20100 (protrudes +X into courtyard AND -X 150mm indoors).
                // Painted on TRUE outdoor +X face -> MUST BE CLEARED (not flagged for unpainted indoor -X face!).
                new(901, 0, 4000, 20100, 12000, 350, 350, PaintedFinishNormals: [(1.0, 0.0)]),
                // Courtyard wall 2 (X=20000): col 902 protrudes +X into courtyard and is UNPAINTED -> MUST BE FLAGGED!
                new(902, 0, 4000, 20100, 18000, 350, 350),
                // Interior continuation wall 7 (X=40000): col 903 protrudes both sides indoors -> MUST BE CLEARED!
                new(903, 0, 4000, 40200, 32000, 350, 350),
                // Penthouse south wall 11 (Y=30000): col 904 sits flush outside at Y=29900, protrudes +Y indoors -> MUST BE CLEARED!
                new(904, 4000, 8000, 22000, 30250, 350, 350, PaintedFinishNormals: [(0.0, -1.0)]),
                // Penthouse east wall 12 (X=30000): col 905 protrudes +X outdoors and is UNPAINTED -> MUST BE FLAGGED!
                new(905, 4000, 8000, 30150, 35000, 350, 350)
            };

            var report = ArchitecturalGeometryAuditRules.Analyze(walls, [], columns, [], 4, 4, foundationCount: 1, roomCount: 1);
            var flagged = report.ExposedFacadeColumns!.Select(c => c.ColumnId).OrderBy(id => id).ToArray();
            if (!flagged.SequenceEqual([902L, 905L]))
                throw new Exception($"Expected only genuinely exposed unpainted columns [902, 905], got [{string.Join(",", flagged)}].");
        });

        // The slot has 900 mm clear width. At the column, the north opening lets three
        // rays escape indoors, while the opposing wall leaves only two rays outdoors.
        AuditWallGeometry[] NarrowSlotWalls() =>
        [
            new(1, 1, 0, 4000, 200, 0, 0, 12000, 0, ExteriorFace: (0, -100, 0, -1), IsFacadeCandidate: true),
            new(2, 1, 0, 4000, 200, 0, 0, 0, 7000),
            new(3, 1, 0, 4000, 200, 12000, 0, 12000, 7000),
            new(4, 1, 0, 4000, 200, 0, 7000, 2000, 7000),
            new(5, 1, 0, 4000, 200, 10000, 7000, 12000, 7000),
            new(6, 1, 0, 4000, 200, 3000, -1100, 9000, -1100)
        ];
        var slotColumn = new AuditColumnGeometry(1, 0, 4000, 6000, 50, 250, 250);

        test("outward paint clears a column at a narrow facade slot despite the indoor opening", () =>
        {
            var painted = slotColumn with { PaintedFinishNormals = [(0, -1)] };
            var report = ArchitecturalGeometryAuditRules.Analyze(NarrowSlotWalls(), [], [painted], [], 4, 4);
            if (report.ExposedFacadeColumnTotalCount != 0)
                throw new Exception("Paint on the outdoor face should clear the finding at the narrow slot.");
        });

        void ExpectOutdoorProtrusion(AuditWallGeometry[] walls, AuditColumnGeometry column)
        {
            var report = ArchitecturalGeometryAuditRules.Analyze(walls, [], [column], [], 4, 4);
            if (report.ExposedFacadeColumnTotalCount != 1 || report.ExposedFacadeColumns![0].ProtrusionMm != 100.0)
                throw new Exception($"Expected one 100 mm outdoor protrusion, got [{string.Join(",", report.ExposedFacadeColumns!.Select(c => c.ProtrusionMm))}].");
        }

        test("narrow facade slot reports the 100 mm outdoor protrusion when only the indoor face is painted", () =>
        {
            ExpectOutdoorProtrusion(NarrowSlotWalls(), slotColumn with { PaintedFinishNormals = [(0, 1)] });
        });

        test("wall samples correct a native facade normal that faces a fully enclosed room", () =>
        {
            var walls = NarrowSlotWalls();
            walls[0] = walls[0] with { ExteriorFace = (0, 100, 0, 1) };
            ExpectOutdoorProtrusion([.. walls, new(7, 1, 0, 4000, 200, 2000, 7000, 10000, 7000)], slotColumn);
        });

        test("wall-wide escape consensus resolves a narrow slot without a native face", () =>
        {
            var walls = NarrowSlotWalls();
            walls[0] = walls[0] with { ExteriorFace = null };
            ExpectOutdoorProtrusion(walls, slotColumn);
        });

        AuditWallGeometry[] WideScreenWalls()
        {
            var walls = NarrowSlotWalls();
            // The end returns block all local outdoor rays, and the wall-wide samples favor the indoor side.
            return [
                walls[0], walls[1] with { EndYMm = 1200 }, walls[2] with { EndYMm = 1200 },
                walls[5] with { StartXMm = -5000, EndXMm = 17000 },
                new(7, 1, 0, 4000, 80, 3000, -1100, 3000, -250),
                new(8, 1, 0, 4000, 80, 9000, -1100, 9000, -250)
            ];
        }

        test("far-side escape resolves a wide facade screen when all local outdoor rays are blocked", () =>
        {
            ExpectOutdoorProtrusion(WideScreenWalls(), slotColumn);
        });

        AuditWallGeometry[] CornerDoorWalls() =>
        [
            new(1, 1, 0, 4000, 200, 0, 0, 12000, 0, ExteriorFace: (0, 100, 0, 1), IsFacadeCandidate: true),
            new(2, 1, 0, 4000, 200, 0, 0, 0, 900),
            new(3, 1, 0, 4000, 200, 0, 1800, 0, 7000),
            new(4, 1, 0, 4000, 200, 0, 7000, 12000, 7000),
            new(5, 1, 0, 4000, 200, 12000, 0, 12000, 7000)
        ];

        test("reversed native facade face does not flag a flush corner column beside an indoor opening", () =>
        {
            // The west door lets one ray escape from the indoor probe, compared with nine outdoors.
            // The south face is flush at Y=-100, and the north face extends 500 mm past the inside finish.
            var column = new AuditColumnGeometry(1, 0, 4000, 1200, 250, 250, 350);
            var report = ArchitecturalGeometryAuditRules.Analyze(CornerDoorWalls(), [], [column], [], 4, 4);
            if (report.ExposedFacadeColumnTotalCount != 0)
                throw new Exception("The flush outdoor face should clear the corner column.");
        });

        test("wall-wide escape resolves a 900 mm exterior recess with a reversed native face", () =>
        {
            var walls = new AuditWallGeometry[]
            {
                new(1, 1, 0, 4000, 200, 0, 0, 12000, 0, ExteriorFace: (0, 100, 0, 1), IsFacadeCandidate: true),
                new(2, 1, 0, 4000, 200, 0, 0, 0, 7000),
                new(3, 1, 0, 4000, 200, 12000, 0, 12000, 7000),
                new(4, 1, 0, 4000, 200, 0, 7000, 5550, 7000),
                new(5, 1, 0, 4000, 200, 6450, 7000, 12000, 7000),
                new(6, 1, 0, 4000, 100, 5500, 0, 5500, -4500),
                new(7, 1, 0, 4000, 100, 6500, 0, 6500, -4500)
            };
            // The north door and south recess each let one local ray escape.
            // This column extends 100 mm outdoors and 200 mm indoors.
            var painted = slotColumn with { PaintedFinishNormals = [(0, -1)] };
            var report = ArchitecturalGeometryAuditRules.Analyze(walls, [], [painted], [], 4, 4);
            if (report.ExposedFacadeColumnTotalCount != 0)
                throw new Exception("Paint on the south face should clear the column in the recess.");

            ExpectOutdoorProtrusion(walls, slotColumn);
        });

        test("far-side escape resolves a wide exterior screen with a reversed native face", () =>
        {
            var walls = WideScreenWalls();
            walls[0] = walls[0] with { ExteriorFace = (0, 100, 0, 1) };
            ExpectOutdoorProtrusion(walls, slotColumn);
        });

        test("an interior corridor wall with low far-side escape leaves the south side outward", () =>
        {
            // The corridor wall intersects the column normal 1000 mm north of the south facade.
            // The probe beyond it is still indoors and only one ray escapes through the west door.
            AuditWallGeometry[] walls = [.. CornerDoorWalls(), new(6, 1, 0, 4000, 200, 0, 1000, 12000, 1000)];
            ExpectOutdoorProtrusion(walls, slotColumn with { CenterXMm = 1200 });
        });
    }
}
