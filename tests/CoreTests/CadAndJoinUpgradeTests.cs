using System.Text.Json;
using RevitAutoV27;

internal static class CadAndJoinUpgradeTests
{
    private static JsonElement Parse(string json) => JsonDocument.Parse(json).RootElement.Clone();

    public static void Run(Action<string, Action> test)
    {
        test("Coincident-axis broad phase preserves reversed axes and excludes disjoint storeys", () =>
        {
            var a = new SteelMemberProfile(1,7,"Framing","Beam","Steel","beam","T",100,180,
                null,null,null,null,null,null,null,new(0,0,115),new(1000,0,115),FineSolidCount:1);
            var near = a with { ElementId=2, StartMm=new(900,1,115), EndMm=new(100,1,115) };
            var high = near with { StartMm=new(900,0,4115), EndMm=new(100,0,4115) };
            if (!ArchitecturalGeometryAuditRules.CanHaveCoincidentAxes(a,near) ||
                !ArchitecturalGeometryAuditRules.CanHaveCoincidentAxes(near,a) ||
                ArchitecturalGeometryAuditRules.CanHaveCoincidentAxes(a,high) ||
                ArchitecturalGeometryAuditRules.CanHaveCoincidentAxes(a,near with { StartMm = null }))
                throw new Exception("Axis range prefilter lost a valid pair or retained a disjoint pair.");
        });
        test("Pile heads need an upright solid cylinder before testing same-face contact", () =>
        {
            var top = new SteelPoint(15000,-64000,-5500);
            var bottom = top + new SteelPoint(0,0,-35000);
            var volume = Math.PI*400*400*35000;
            var points = ArchitecturalGeometryAuditRules.FoundationHeadSamples(bottom,top,400,volume);
            if (points.Length != 9 || points[0] != top || points.Distinct().Count() != 9 ||
                points.Skip(1).Any(p => p.Z != top.Z || Math.Abs((p-top).Length-380) > 1e-6) ||
                !points.SequenceEqual(ArchitecturalGeometryAuditRules.FoundationHeadSamples(top,bottom,400,volume)) ||
                ArchitecturalGeometryAuditRules.FoundationHeadSamples(top,bottom,400,volume*0.99998).Length != 9 ||
                ArchitecturalGeometryAuditRules.FoundationHeadSamples(top,bottom,400,volume*0.999).Length != 0 ||
                ArchitecturalGeometryAuditRules.FoundationHeadSamples(top,bottom,400,volume*0.8).Length != 0 ||
                ArchitecturalGeometryAuditRules.FoundationHeadSamples(top,bottom+new SteelPoint(2,0,0),400,volume).Length != 0 ||
                ArchitecturalGeometryAuditRules.FoundationHeadSamples(top,bottom,400,double.NaN).Length != 0)
                throw new Exception("Unverified pile shapes must not be promoted to a solid round head.");
        });
        test("Steel tip evidence rejects edge-only samples on sloped or vertical cuts", () =>
        {
            var origin = new SteelPoint(1000000, 800000, 15000);
            var axis = new SteelPoint(3,0,4);
            var across = new SteelPoint(0,160,0);
            var depth = new SteelPoint(400,0,-300);
            if (!ArchitecturalGeometryAuditRules.HasTipArea([origin, origin+across, origin+depth],axis) ||
                !ArchitecturalGeometryAuditRules.HasTipArea([origin, origin+across, origin+depth],axis * -1) ||
                !ArchitecturalGeometryAuditRules.HasTipArea([new(0,0,10),new(0,4,10),new(5,2,10)],new(0,0,1)) ||
                ArchitecturalGeometryAuditRules.HasTipArea([origin,origin+across],axis) ||
                ArchitecturalGeometryAuditRules.HasTipArea([origin,origin+across,origin+across*2+axis*0.1],axis) ||
                ArchitecturalGeometryAuditRules.HasTipArea([origin,origin+across,origin+depth],new(0,0,0)) ||
                ArchitecturalGeometryAuditRules.HasTipArea([origin,origin+across,origin+depth,new(double.NaN,0,1)],axis))
                throw new Exception("Only a two-dimensional cross-section can provide face-contact evidence.");
        });
        test("Steel gap screening includes the full 100 mm search envelope", () =>
        {
            if (ArchitecturalGeometryAuditRules.EndpointSearchMm != 100 ||
                !ArchitecturalGeometryAuditRules.IsSteelEndpointGap(75) ||
                !ArchitecturalGeometryAuditRules.IsSteelEndpointGap(100) ||
                ArchitecturalGeometryAuditRules.IsSteelEndpointGap(100.1))
                throw new Exception("Candidate search and end gap classification must cover the same range.");
        });
        test("Complete endpoint contact outranks an earlier corner hit within tolerance", () =>
        {
            if (!ArchitecturalGeometryAuditRules.PreferEndpointProjection(0.01,0.02,0,null,0.05) ||
                !ArchitecturalGeometryAuditRules.PreferEndpointProjection(0,0,0,12,0.05) ||
                ArchitecturalGeometryAuditRules.PreferEndpointProjection(0,null,0.01,0.02,0.05) ||
                ArchitecturalGeometryAuditRules.PreferEndpointProjection(0,12,0,0,0.05) ||
                ArchitecturalGeometryAuditRules.PreferEndpointProjection(3,3,0,null,0.05) ||
                ArchitecturalGeometryAuditRules.PreferEndpointProjection(double.NaN,null,0,null,0.05))
                throw new Exception("Contact selection depends on enumeration order or invalid distance.");
        });
        test("Steel splice uses fine underside and reversed adjacent axes without treating overlapping runs as joints", () =>
        {
            var a = new SteelMemberProfile(1,7,"Framing","Beam","Steel","channel","C",100,180,
                null,null,null,null,null,null,null,new(0,0,115),new(1000,0,115),FineSolidCount:1);
            var b = a with { ElementId=2, StartMm=new(2010,33,115), EndMm=new(1010,33,115),
                BottomZMm=90, TopZMm=170 };
            if (ArchitecturalGeometryAuditRules.ScreenSteelSplice(a,b) is not
                { AxisLateralOffsetMm:33, UndersideStepMm:10, JointStationGapMm:10 } ||
                ArchitecturalGeometryAuditRules.ScreenSteelSplice(b,a) is null) throw new Exception("missed splice");
            var aligned = a with { ElementId=3, StartMm=new(1000,0,115), EndMm=new(2000,0,115) };
            foreach (var skip in new[]{aligned, b with { FineSolidCount=0 }, b with { TypeId=8 },
                b with { EndMm=new(800,33,115) }, b with { EndMm=new(1010,33,145) },
                b with { BottomZMm=null }, b with { EndMm=new(1050,33,115) }})
                if (ArchitecturalGeometryAuditRules.ScreenSteelSplice(a,skip)!=null) throw new Exception("false splice");
        });
        test("Steel overlap uses 3D projection and does not collapse slope, level or end-to-end joints", () =>
        {
            var zero = new SteelPoint(0,0,0);
            var end = new SteelPoint(1000,0,100);
            var (offset, length) = ArchitecturalGeometryAuditRules.SteelAxisOverlap(zero,end,
                new SteelPoint(1500,0,150),new SteelPoint(500,0,50));
            if (offset > 0.0001 || Math.Abs(length - Math.Sqrt(252500)) > 0.001)
                throw new Exception($"Expected reverse partial overlap, got {offset}/{length}.");
            var samePlanDifferentHeight = ArchitecturalGeometryAuditRules.SteelAxisOverlap(zero,end,
                new SteelPoint(0,0,100), new SteelPoint(1000,0,200));
            if (samePlanDifferentHeight.OffsetMm < 99) throw new Exception("Different Z collapsed.");
            if (ArchitecturalGeometryAuditRules.SteelAxisOverlap(zero,end,end,new SteelPoint(2000,0,200)).OverlapMm > 1)
                throw new Exception("End-to-end joint was reported as overlap.");
            if (ArchitecturalGeometryAuditRules.SteelAxisOverlap(zero,end,zero,new SteelPoint(1000,0,-100)).OverlapMm != 0)
                throw new Exception("Opposite roof slope was treated as parallel.");
            if (ArchitecturalGeometryAuditRules.IsSteelEndpointGap(2.0) ||
                !ArchitecturalGeometryAuditRules.IsSteelEndpointGap(2.01) ||
                ArchitecturalGeometryAuditRules.IsSteelEndpointGap(double.NaN))
                throw new Exception("Strict steel gap threshold is wrong.");
        });
        test("Steel splice detects gently sloped end-bay transitions and skips steep slopes", () =>
        {
            var sloped = new SteelMemberProfile(10, 7, "Framing", "Beam", "Steel", "channel", "C", 6562, 6827,
                null, null, null, null, null, null, null, new(0, 0, 6573.25), new(7600, 0, 6562.911), FineSolidCount: 1);
            var flat = sloped with { ElementId = 11, StartMm = new(7600, 0, 6562.911), EndMm = new(16300, 0, 6562.911) };
            if (ArchitecturalGeometryAuditRules.ScreenSteelSplice(sloped, flat) is not null)
                throw new Exception("Aligned sloped-to-flat joint should not flag a splice step.");
            var stepped = sloped with { ElementId = 12, StartMm = new(7600, 0, 6573.25), EndMm = new(16300, 0, 6573.25) };
            if (ArchitecturalGeometryAuditRules.ScreenSteelSplice(sloped, stepped) is not { Evidence: "sloped_facing_endpoint_axis_step" } hit ||
                Math.Abs(hit.UndersideStepMm - 10.339) > 0.01)
                throw new Exception("Missed stepped sloped-to-flat joint.");
            var steep = sloped with { ElementId = 13, StartMm = new(7600, 0, 6573.25), EndMm = new(16300, 0, 7200) };
            if (ArchitecturalGeometryAuditRules.ScreenSteelSplice(sloped, steep) is not null)
                throw new Exception("Steeply sloped member should be skipped.");
        });
        test("ScreenSteelFrameDatumSteps flags mismatched primary frames including custom Other/NonStructural families and skips secondary runs", () =>
        {
            var f1 = new SteelMemberProfile(1, 100, "Framing", "NonStructural", "Other", "Frame-A", "T1", 6000, 7248.25,
                null, null, null, null, null, null, null, null, null, FineSolidCount: 19,
                MinXMm: -100, MaxXMm: 100, MinYMm: 0, MaxYMm: 29000);
            var f2 = f1 with { ElementId = 2, TypeId = 101, Family = "Frame-B", TopZMm = 7237.911,
                MinXMm = 7500, MaxXMm = 7700, FineSolidCount = 31 };
            var f3 = f1 with { ElementId = 3, TypeId = 102, Family = "Frame-C", TopZMm = 7248.0,
                MinXMm = 15100, MaxXMm = 15300 };
            var tie = f1 with { ElementId = 4, TypeId = 200, Role = "Beam", Material = "Steel", Family = "PipeTie",
                TopZMm = 7140, MinXMm = 0, MaxXMm = 8500, MinYMm = 0, MaxYMm = 120, FineSolidCount = 1 };
            var purlin = tie with { ElementId = 5, TypeId = 201, Family = "Purlin", TopZMm = 7040,
                MinYMm = 6000, MaxYMm = 6100 };
            var steps = ArchitecturalGeometryAuditRules.ScreenSteelFrameDatumSteps([f1, f2, f3, tie, purlin]);
            if (steps.Length != 2 || Math.Abs(steps[0].TopElevationStepMm - 10.339) > 0.01)
                throw new Exception($"Expected 2 cross-bay frame datum step candidates, got {steps.Length}.");
            var report = ArchitecturalGeometryAuditRules.Analyze([], [], [], [], 0, 0,
                steelGeometry: new SteelGeometryAudit([], [], [], [], [], [f1, f2], false, FrameDatumStepCandidates: steps));
            if (!report.EnvelopeAndSiteWarnings.Contains("steel_frame_datum_step (count=2)"))
                throw new Exception("Missing steel_frame_datum_step warning in audit report.");
        });
        test("SelectBoundedTipSamples deduplicates jitter and bounds dense cross-sections while preserving extrema", () =>
        {
            var rect = new SteelPoint[] { new(0, 0, 0), new(0, 0.04, 0), new(0, 100, 0), new(0, 100, 50), new(0, 0, 50) };
            var rectOut = ArchitecturalGeometryAuditRules.SelectBoundedTipSamples(rect, new(1, 0, 0), 16);
            if (rectOut.Length != 4) throw new Exception($"Expected 4 deduplicated rect vertices, got {rectOut.Length}.");

            var circle = Enumerable.Range(0, 32).Select(i =>
            {
                var ang = i * (2 * Math.PI / 32);
                return new SteelPoint(0, 15 * Math.Cos(ang), 15 * Math.Sin(ang));
            }).ToArray();
            var circOut = ArchitecturalGeometryAuditRules.SelectBoundedTipSamples(circle, new(1, 0, 0), 16);
            if (circOut.Length != 16) throw new Exception($"Expected 16 bounded tip samples, got {circOut.Length}.");
            if (circOut.Max(p => p.Y) < 14.99 || circOut.Min(p => p.Y) > -14.99 ||
                circOut.Max(p => p.Z) < 14.99 || circOut.Min(p => p.Z) > -14.99)
                throw new Exception("Circle extrema were not preserved by SelectBoundedTipSamples.");
        });
        test("HasInteriorMidSpanSupport clears free-ended purlins on seat brackets without hiding truly floating beams", () =>
        {
            var seat = (MinX: 925d, MaxX: 1075d, MinY: -180d, MaxY: 0d, MinZ: 1300d, MaxZ: 1400d, Category: "GenericModel");
            if (!ArchitecturalGeometryAuditRules.HasInteriorMidSpanSupport(
                new(0, -100, 1410), new(2000, -100, 1410), 1400, [seat]))
                throw new Exception("Expected mid-span seat bracket to support free-ended purlin.");
            var floating = (MinX: 925d, MaxX: 1075d, MinY: -180d, MaxY: 0d, MinZ: 1200d, MaxZ: 1290d, Category: "GenericModel");
            if (ArchitecturalGeometryAuditRules.HasInteriorMidSpanSupport(
                new(0, -100, 1410), new(2000, -100, 1410), 1400, [floating]))
                throw new Exception("Disconnected bracket 110 mm below purlin must not clear orphan.");
            var atEnd = (MinX: -50d, MaxX: 50d, MinY: -180d, MaxY: 0d, MinZ: 1300d, MaxZ: 1400d, Category: "GenericModel");
            if (ArchitecturalGeometryAuditRules.HasInteriorMidSpanSupport(
                new(0, -100, 1410), new(2000, -100, 1410), 1400, [atEnd]))
                throw new Exception("End-only box should not count as interior mid-span support.");
        });
        test("Live steel evidence never substitutes planar guesses and exposes unresolved coverage", () =>
        {
            var steel = new SteelGeometryAudit([], [], [], [], [new(7, "MemberAxis", "point family")], [], true);
            var report = ArchitecturalGeometryAuditRules.Analyze([], [], [], [], 0, 0,
                beams: [new(7,0,0,1000,0,0,"a"),new(8,1015,0,2000,0,0,"b")], steelGeometry: steel);
            if (report.SteelGeometry != steel || report.BeamEndpointGapTotalCount != 0 || !report.HasIssues ||
                !report.EnvelopeAndSiteWarnings.Contains("steel_geometry_unknown (count=1)") ||
                !report.EnvelopeAndSiteWarnings.Contains("steel_geometry_truncated"))
                throw new Exception("Native unresolved evidence was silently replaced or treated as a pass.");
        });
        test("Surrounding surfaces and uneven tip projections are not counted as open beam ends", () =>
        {
            if (!ArchitecturalGeometryAuditRules.IsEndpointReferenceOnly("Framing","Floor",false) ||
                !ArchitecturalGeometryAuditRules.IsEndpointReferenceOnly("Framing","Roof",false) ||
                !ArchitecturalGeometryAuditRules.IsEndpointReferenceOnly("Column","Wall",true) ||
                ArchitecturalGeometryAuditRules.IsEndpointReferenceOnly("Column","Floor",false) ||
                ArchitecturalGeometryAuditRules.IsEndpointReferenceOnly("Framing","Wall",false) ||
                ArchitecturalGeometryAuditRules.IsEndpointReferenceOnly("Framing","Connection",false))
                throw new Exception("Endpoint reference roles are inconsistent.");
            var steel = new SteelGeometryAudit([], [], [], [], [], [], false,
                UnevenFaceContacts: [new(1, "start", "Column", 2, 0, "UnevenFaceContactCandidate", 35)]);
            var report = ArchitecturalGeometryAuditRules.Analyze([], [], [], [], 0, 0, steelGeometry: steel);
            if (!report.HasIssues || report.BeamEndpointGapTotalCount != 0 ||
                !report.EnvelopeAndSiteWarnings.Contains("uneven_structural_endpoint_contact (count=1)"))
                throw new Exception("Local contact was hidden or treated as a complete separation.");
        });

        test("GeometryJoinRules validates join/unjoin/switch_order and rejects same or unknown targets", () =>
        {
            var g1 = GeometryJoinRules.Validate(Parse("""{"operationType":"join_geometry","firstElementId":10,"secondElementId":20}"""));
            if (g1.Action != "join" || !g1.IgnoreAlreadyJoined || g1.FirstId != 10 || g1.SecondId != 20)
                throw new Exception("Unexpected defaults for join_geometry.");

            var g2 = GeometryJoinRules.Validate(Parse("""{"operationType":"join_geometry","firstElementId":"@wall1","secondElementId":"@col1","action":"switch_order","ignoreAlreadyJoined":false}"""));
            if (g2.Action != "switch_order" || g2.IgnoreAlreadyJoined)
                throw new Exception("Unexpected explicit join_geometry fields.");

            foreach (var bad in new[]
            {
                """{"operationType":"join_geometry","firstElementId":10,"secondElementId":10}""",
                """{"operationType":"join_geometry","firstElementId":"@w1","secondElementId":"@w1"}""",
                """{"operationType":"join_geometry","firstElementId":10,"secondElementId":20,"action":"merge"}""",
                """{"operationType":"join_geometry","firstElementId":10,"secondElementId":20,"ignoreAlreadyJoined":"yes"}""",
                """{"operationType":"join_geometry","firstElementId":10,"secondElementId":20,"extra":1}"""
            })
            {
                try { GeometryJoinRules.Validate(Parse(bad)); throw new Exception("Expected rejection: " + bad); }
                catch (BridgeException ex) when (ex.Code == "invalid_geometry_join") { }
            }
        });

        test("GeometryJoinRules readback enforces post-join state and cut order flip", () =>
        {
            GeometryJoinRules.Require(new(10, 20, "join", false, true, null, true, false));
            GeometryJoinRules.Require(new(10, 20, "unjoin", true, false, true, null, false));
            GeometryJoinRules.Require(new(10, 20, "switch_order", true, true, true, false, false));
            GeometryJoinRules.Require(new(10, 20, "ensure_first_cuts", false, true, null, true, false, EnsureFirstCutting: true, SwitchedOrder: true));
            GeometryJoinRules.Require(new(10, 20, "ensure_first_cuts", true, true, true, true, true, EnsureFirstCutting: true, SwitchedOrder: false));
            GeometryJoinRules.Require(new(10, 20, "join", false, true, null, true, false, EnsureFirstCutting: true, SwitchedOrder: true));
            GeometryJoinRules.Require(new(10, 20, "ensure_first_cuts", false, false, null, null, true, SkippedUnjoinable: true, SkippedReason: "no overlap", EnsureFirstCutting: true));

            foreach (var bad in new[]
            {
                new GeometryJoinReadback(10, 20, "join", false, false, null, null, false),
                new GeometryJoinReadback(10, 20, "unjoin", true, true, true, true, false),
                new GeometryJoinReadback(10, 20, "switch_order", true, true, true, true, false),
                new GeometryJoinReadback(10, 20, "ensure_first_cuts", false, false, null, null, false, EnsureFirstCutting: true),
                new GeometryJoinReadback(10, 20, "ensure_first_cuts", true, true, false, false, false, EnsureFirstCutting: true),
                new GeometryJoinReadback(10, 20, "join", true, true, false, false, false, EnsureFirstCutting: true)
            })
            {
                try { GeometryJoinRules.Require(bad); throw new Exception("Expected readback failure."); }
                catch (BridgeException ex) when (ex.Code == "invalid_geometry_join") { }
            }
        });

        test("GeometryJoinRules validates deterministic ensure_first_cuts and ensureFirstCutting combinations", () =>
        {
            var g1 = GeometryJoinRules.Validate(Parse("""{"operationType":"join_geometry","firstElementId":"@wall1","secondElementId":"@roof1","action":"ensure_first_cuts","skipIfUnjoinable":true}"""));
            if (g1.Action != "ensure_first_cuts" || !g1.EnsureFirstCutting || !g1.SkipIfUnjoinable)
                throw new Exception("ensure_first_cuts should default EnsureFirstCutting to true.");

            var g2 = GeometryJoinRules.Validate(Parse("""{"operationType":"join_geometry","firstElementId":"@col1","secondElementId":"@wall1","action":"join","ensureFirstCutting":true}"""));
            if (g2.Action != "join" || !g2.EnsureFirstCutting)
                throw new Exception("join with ensureFirstCutting=true should pass validation.");

            foreach (var bad in new[]
            {
                """{"operationType":"join_geometry","firstElementId":10,"secondElementId":20,"action":"unjoin","ensureFirstCutting":true}""",
                """{"operationType":"join_geometry","firstElementId":10,"secondElementId":20,"action":"switch_order","ensureFirstCutting":true}""",
                """{"operationType":"join_geometry","firstElementId":10,"secondElementId":20,"action":"ensure_first_cuts","ensureFirstCutting":false}""",
                """{"operationType":"join_geometry","firstElementId":10,"secondElementId":20,"ensureFirstCutting":"yes"}"""
            })
            {
                try { GeometryJoinRules.Validate(Parse(bad)); throw new Exception("Expected rejection: " + bad); }
                catch (BridgeException ex) when (ex.Code == "invalid_geometry_join") { }
            }
        });

        test("PlanRules supports per-end wall and beam disallowJoin plus join_geometry references", () =>
        {
            var plan = Parse("""
            [
              {"operationType":"create_wall","id":"w1","wallTypeId":100,"levelId":1,"heightMm":3000,"start":{"xMm":0,"yMm":0},"end":{"xMm":6000,"yMm":0},"disallowJoinStart":true,"disallowJoinEnd":false,"joinTypeEnd":"miter"},
              {"operationType":"create_wall","id":"w2","wallTypeId":100,"levelId":1,"heightMm":3000,"start":{"xMm":6000,"yMm":0},"end":{"xMm":6000,"yMm":4000},"joinTypeStart":"miter"},
              {"operationType":"create_structural_beam","id":"b1","symbolId":50,"levelId":1,"start":{"xMm":0,"yMm":0,"zMm":3000},"end":{"xMm":6000,"yMm":0,"zMm":3000},"disallowJoinStart":true,"disallowJoinEnd":false},
              {"operationType":"join_geometry","firstElementId":"@w1","secondElementId":"@w2","action":"join"}
            ]
            """);
            var ops = PlanRules.Validate(plan);
            if (ops.Count != 4) throw new Exception("Expected 4 valid operations.");

            var (d0, d1) = GeometryJoinRules.ResolveEndDisallow(ops[0]);
            if (!d0 || d1) throw new Exception("Expected start disallowed and end allowed.");

            try
            {
                PlanRules.Validate(Parse("""[{"operationType":"create_wall","wallTypeId":100,"levelId":1,"heightMm":3000,"start":{"xMm":0,"yMm":0},"end":{"xMm":1000,"yMm":0},"joinTypeStart":"invalid"}]"""));
                throw new Exception("Expected invalid joinTypeStart rejection.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
        });

        test("WallTopologyOrderRules orders structural and join-enabled long walls before short stubs without breaking dependencies", () =>
        {
            var ops = PlanRules.Validate(Parse("""
            [
              {"operationType":"create_level","id":"L1","name":"1F","elevationMm":0},
              {"operationType":"create_wall","id":"stub","wallTypeId":1,"levelId":"@L1","heightMm":3000,"start":{"xMm":0,"yMm":0},"end":{"xMm":600,"yMm":0},"disallowJoin":true},
              {"operationType":"create_wall","id":"part","wallTypeId":1,"levelId":"@L1","heightMm":3000,"start":{"xMm":0,"yMm":0},"end":{"xMm":3000,"yMm":0},"structural":false},
              {"operationType":"create_wall","id":"core","wallTypeId":1,"levelId":"@L1","heightMm":3000,"start":{"xMm":0,"yMm":0},"end":{"xMm":9000,"yMm":0},"structural":true},
              {"operationType":"join_geometry","firstElementId":"@core","secondElementId":"@part"}
            ]
            """));
            var ordered = WallTopologyOrderRules.ReorderOperationsSafely(ops);
            var ids = ordered.Select(o => JsonDefaults.String(o, "id") ?? JsonDefaults.String(o, "operationType")).ToArray();
            if (ids[0] != "L1" || ids[1] != "core" || ids[2] != "part" || ids[3] != "stub" || ids[4] != "join_geometry")
                throw new Exception("Unexpected topological wall order: " + string.Join(", ", ids));
        });

        test("CadGeometryReadRules validates request parameters and Liang-Barsky crop intersection", () =>
        {
            var parsed = CadGeometryReadRules.Parse(JsonSerializer.SerializeToElement(new
            {
                documentIdentity = "doc-1", expectedRevision = 2, cadInstanceId = 456,
                layers = new[] { "WALL", "WINDOW" },
                cropBounds = new { min = new { xMm = 0, yMm = 0 }, max = new { xMm = 10000, yMm = 8000 } },
                outputJsonlPath = Path.Combine(Path.GetTempPath(), "cad.jsonl")
            }));
            if (parsed.CadInstanceId != 456 || parsed.Layers?.Length != 2 || parsed.CropBounds is null)
                throw new Exception("Failed to parse valid CAD geometry read input.");

            var box = new CadCropBoxMm(0, 0, 1000, 1000);
            if (!CadGeometryReadRules.SegmentIntersectsCrop(-500, 500, 1500, 500, box))
                throw new Exception("Line crossing crop box must intersect.");
            if (CadGeometryReadRules.SegmentIntersectsCrop(-500, 1500, 1500, 1500, box))
                throw new Exception("Line outside crop box must not intersect.");

            foreach (var bad in new[]
            {
                """{"documentIdentity":"doc-1","expectedRevision":0,"cadInstanceId":456,"cropBounds":{"min":{"xMm":0,"yMm":0},"max":{"xMm":10,"yMm":10}},"cropViewId":99}""",
                """{"documentIdentity":"doc-1","expectedRevision":0,"cadInstanceId":456,"outputJsonlPath":"C:\\Example\\..\\escape.jsonl"}""",
                """{"documentIdentity":"doc-1","expectedRevision":0,"cadInstanceId":456,"outputJsonlPath":"C:\\Example\\file.txt"}"""
            })
            {
                try { CadGeometryReadRules.Parse(Parse(bad)); throw new Exception("Expected rejection: " + bad); }
                catch (BridgeException ex) when (ex.Code == "invalid_cad_geometry_request") { }
            }
        });

        test("Native stair tread depth must satisfy the selected type minimum", () =>
        {
            StairRules.RequireTreadMinimum(280, 280.0000001);
            StairRules.RequireTreadMinimum(300, 280);
            foreach (var minimum in new double?[] { 280, null, double.NaN })
            {
                try { StairRules.RequireTreadMinimum(200, minimum); throw new Exception("Invalid stair tread depth accepted."); }
                catch (BridgeException ex) when (ex.Code == "invalid_stair") { }
            }
        });

        test("IfcExportRules validates IFC export contract and blocks path traversal", () =>
        {
            var valid = IfcExportRules.Parse(JsonSerializer.SerializeToElement(new
            {
                documentIdentity = "doc-1", expectedRevision = 5, outputDirectory = Path.GetTempPath(),
                fileName = "building_v1.ifc", ifcVersion = "IFC4RV", exportBaseQuantities = true, spaceBoundaryLevel = 2
            }));
            if (valid.IfcVersion != "IFC4RV" || valid.SpaceBoundaryLevel != 2)
                throw new Exception("Unexpected IFC export parsed values.");

            foreach (var bad in new[]
            {
                """{"documentIdentity":"doc-1","expectedRevision":5,"outputDirectory":"D:\\exports","fileName":"bad.rvt"}""",
                """{"documentIdentity":"doc-1","expectedRevision":5,"outputDirectory":"D:\\exports","fileName":"..\\evil.ifc"}""",
                """{"documentIdentity":"doc-1","expectedRevision":5,"outputDirectory":"\\\\server\\share","fileName":"a.ifc"}""",
                """{"documentIdentity":"doc-1","expectedRevision":5,"outputDirectory":"D:\\exports","fileName":"a.ifc","ifcVersion":"IFC99"}"""
            })
            {
                try { IfcExportRules.Parse(Parse(bad)); throw new Exception("Expected IFC rejection: " + bad); }
                catch (BridgeException ex) when (ex.Code == "invalid_ifc_export_request") { }
            }
        });

        test("IfcExportRules confines native output to an existing package export directory", () =>
        {
            var fixture = Directory.CreateTempSubdirectory("revit-ifc-test-");
            try
            {
                var allowed = Directory.CreateDirectory(Path.Combine(fixture.FullName, "exports", "delivery-run")).FullName;
                var outside = Directory.CreateDirectory(Path.Combine(fixture.FullName, "exports-other")).FullName;
                if (IfcExportRules.RequireExportDirectory(fixture.FullName, allowed) != allowed)
                    throw new Exception("Expected a normalized output directory.");
                foreach (var target in new[] { outside, Path.Combine(allowed, "missing") })
                {
                    try { IfcExportRules.RequireExportDirectory(fixture.FullName, target); throw new Exception("Unexpected output directory accepted."); }
                    catch (BridgeException ex) when (ex.Code == "invalid_ifc_export_request") { }
                }
                foreach (var name in new[] { "CON.ifc", "file.ifc:hidden" })
                {
                    try
                    {
                        IfcExportRules.Parse(JsonSerializer.SerializeToElement(new
                        {
                            documentIdentity = "doc-1", expectedRevision = 5, outputDirectory = allowed, fileName = name
                        }));
                        throw new Exception("Unexpected unsafe IFC name accepted.");
                    }
                    catch (BridgeException ex) when (ex.Code == "invalid_ifc_export_request") { }
                }
            }
            finally { fixture.Delete(recursive: true); }
        });

        test("GeometryJoinRules supports skipIfUnjoinable and multi-discipline ReorderBuildOperationsSafely orders Arch+Struct+MEP", () =>
        {
            var gSkip = GeometryJoinRules.Validate(Parse("""{"operationType":"join_geometry","firstElementId":"@b1","secondElementId":"@c1","skipIfUnjoinable":true}"""));
            if (!gSkip.SkipIfUnjoinable) throw new Exception("Expected skipIfUnjoinable=true.");
            GeometryJoinRules.Require(new(10, 20, "join", false, false, null, null, true, SkippedUnjoinable: true, SkippedReason: "no overlap"));

            var mixed = PlanRules.Validate(Parse("""
            [
              {"operationType":"create_structural_column","id":"c1","symbolId":50,"baseLevelId":1,"topLevelId":2,"baseOffsetMm":0,"topOffsetMm":0,"point":{"xMm":0,"yMm":0}},
              {"operationType":"create_isolated_foundation","id":"f1","symbolId":60,"levelId":1,"point":{"xMm":0,"yMm":0,"zMm":-500}},
              {"operationType":"create_structural_beam","id":"sec","symbolId":70,"levelId":2,"start":{"xMm":0,"yMm":3000,"zMm":3600},"end":{"xMm":3000,"yMm":3000,"zMm":3600},"topologyPriority":1200},
              {"operationType":"create_structural_beam","id":"pri","symbolId":70,"levelId":2,"start":{"xMm":0,"yMm":0,"zMm":3600},"end":{"xMm":6000,"yMm":0,"zMm":3600},"topologyPriority":2350},
              {"operationType":"join_geometry","id":"j1","firstElementId":"@pri","secondElementId":"@c1","skipIfUnjoinable":true},
              {"operationType":"create_wall","id":"w1","wallTypeId":10,"levelId":1,"heightMm":3600,"start":{"xMm":0,"yMm":0},"end":{"xMm":6000,"yMm":0},"structural":true},
              {"operationType":"create_cable_tray","id":"ct1","cableTrayTypeId":80,"levelId":1,"start":{"xMm":0,"yMm":0,"zMm":3000},"end":{"xMm":3000,"yMm":0,"zMm":3000},"widthMm":300,"heightMm":100},
              {"operationType":"create_cable_tray","id":"ct2","cableTrayTypeId":80,"levelId":1,"start":{"xMm":3000,"yMm":0,"zMm":3000},"end":{"xMm":3000,"yMm":2000,"zMm":3000},"widthMm":300,"heightMm":100},
              {"operationType":"create_fitting","id":"fit1","fittingType":"elbow","firstElementId":"@ct1","firstConnector":{"domain":"DomainCableTrayConduit","shape":"Rectangular","point":{"xMm":3000,"yMm":0,"zMm":3000},"toleranceMm":10},"secondElementId":"@ct2","secondConnector":{"domain":"DomainCableTrayConduit","shape":"Rectangular","point":{"xMm":3000,"yMm":0,"zMm":3000},"toleranceMm":10}}
            ]
            """));

            var ordered = WallTopologyOrderRules.ReorderBuildOperationsSafely(mixed);
            var ids = ordered.Select(o => JsonDefaults.String(o, "id")).ToArray();
            var idxF = Array.IndexOf(ids, "f1");
            var idxC = Array.IndexOf(ids, "c1");
            var idxW = Array.IndexOf(ids, "w1");
            var idxPri = Array.IndexOf(ids, "pri");
            var idxSec = Array.IndexOf(ids, "sec");
            var idxJ = Array.IndexOf(ids, "j1");
            var idxCt1 = Array.IndexOf(ids, "ct1");
            var idxFit = Array.IndexOf(ids, "fit1");
            if (!(idxF < idxC && idxC < idxW && idxW < idxPri && idxPri < idxSec && idxSec < idxJ && idxJ < idxCt1 && idxCt1 < idxFit))
                throw new Exception("Unexpected multi-discipline topological order: " + string.Join(", ", ids));
        });

        test("CableTray/Conduit fittings support DomainCableTrayConduit readback and post-fitting axis-preserved trimming", () =>
        {
            var e1 = new FittingEndpointBinding(10, "u10", 0, "DomainCableTrayConduit", "End");
            var e2 = new FittingEndpointBinding(11, "u11", 1, "DomainCableTrayConduit", "End");
            var e3 = new FittingEndpointBinding(12, "u12", 0, "DomainCableTrayConduit", "End");
            var binding = new FittingCreationBinding(90, "u90", 900, "OST_CableTrayFitting", "elbow", e1, e2);
            var readback = new FittingConnectionReadback(90, "u90", 900, "OST_CableTrayFitting",
                [new(0, "DomainCableTrayConduit", "End"), new(1, "DomainCableTrayConduit", "End")],
                new(e1, [new(0, true, true)]),
                new(e2, [new(1, true, true)]));
            FittingConnectionReadbackRules.Require(binding, readback);

            var teeBinding = new MultiportFittingCreationBinding(91, "u91", 901, "OST_ConduitFitting", "tee", [e1, e2, e3]);
            var teeReadback = new MultiportFittingConnectionReadback(91, "u91", 901, "OST_ConduitFitting",
                [new(0, "DomainCableTrayConduit", "End"), new(1, "DomainCableTrayConduit", "End"), new(2, "DomainCableTrayConduit", "End")],
                [new(e1, [new(0, true, true)]), new(e2, [new(1, true, true)]), new(e3, [new(2, true, true)])]);
            MultiportFittingReadbackRules.Require(teeBinding, teeReadback);

            var trayInput = new CableTrayInput(80, 1, new(0, 0, 3000), new(3000, 0, 3000), 300, 100);
            // Trimmed back by 200mm for elbow radius on original axis must pass when allowFittingTrim=true.
            ElectricalRunRules.RequireCableTray(trayInput, "u-ct", new(10, "u-ct", "create_cable_tray", 80, 1, new(0, 0, 3000), new(2800, 0, 3000), 2800, 300, 100, null, []), allowFittingTrim: true);
            // Displaced laterally off original axis must still fail even when allowFittingTrim=true.
            try
            {
                ElectricalRunRules.RequireCableTray(trayInput, "u-ct", new(10, "u-ct", "create_cable_tray", 80, 1, new(0, 50, 3000), new(2800, 50, 3000), 2800, 300, 100, null, []), allowFittingTrim: true);
                throw new Exception("Expected lateral drift rejection on trimmed cable tray.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_electrical_run") { }
        });

        test("ArchitecturalGeometryAuditRules detects structural beam-to-column and beam-to-beam endpoint gaps", () =>
        {
            var col = new AuditColumnGeometry(501, 0, 4000, 6000, 0, 300, 300);
            var col2 = new AuditColumnGeometry(502, 0, 4000, 0, 0, 300, 300);
            var col3 = new AuditColumnGeometry(503, 0, 4000, 0, 4000, 300, 300);
            var col4 = new AuditColumnGeometry(504, 0, 4000, 6000, 4000, 300, 300);
            var girderNorth = new AuditBeamGeometry(601, 0, 4000, 6000, 4000, 3600, "KL_300x600");
            var gappedBeamSouth = new AuditBeamGeometry(602, 0, 0, 5550, 0, 3600, "KL_300x600"); // 150mm clear gap to col 501 face (5700)
            var gappedSec = new AuditBeamGeometry(603, 3000, 0, 3000, 3800, 3600, "L_250x500"); // 200mm clear gap to north girder (4000)
            var slab = new AuditHorizontalSurface(701, "Floor", 2, 3450, 3600, -500, -500, 7000, 5000);

            var bad = ArchitecturalGeometryAuditRules.Analyze([], [slab], [col, col2, col3, col4], [], 0, 0, null, false, null, null, null, [girderNorth, gappedBeamSouth, gappedSec]);
            if (bad.ScannedBeamCount != 3 || bad.BeamEndpointGapTotalCount != 2 || !bad.HasIssues)
                throw new Exception($"Expected 2 structural beam endpoint gaps, got {bad.BeamEndpointGapTotalCount}.");

            var fixedBeamSouth = new AuditBeamGeometry(602, 0, 0, 6000, 0, 3600, "KL_300x600");
            var fixedSec = new AuditBeamGeometry(603, 3000, 0, 3000, 4000, 3600, "L_250x500");
            var clean = ArchitecturalGeometryAuditRules.Analyze([], [slab], [col, col2, col3, col4], [], 0, 0, null, false, null, null, null, [girderNorth, fixedBeamSouth, fixedSec]);
            if (clean.BeamEndpointGapTotalCount != 0 || clean.HasIssues)
                throw new Exception($"Expected 0 beam endpoint gaps after snapping, got {clean.BeamEndpointGapTotalCount}.");
        });

        test("SurfaceAndShapeRules validates set_material_appearance FillPattern IDs and surfacePatternSpec", () =>
        {
            SurfaceAndShapeRules.Validate(Parse("""{"operationType":"set_material_appearance","materialId":300,"surfacePatternSpec":{"name":"Louver_Horizontal_75mm","target":"model","angleDegrees":0,"spacingMm":75},"surfacePatternColor":{"red":28,"green":30,"blue":34}}"""));
            SurfaceAndShapeRules.Validate(Parse("""{"operationType":"set_material_appearance","materialId":300,"surfaceForegroundPatternId":6,"cutForegroundPatternId":-1}"""));
            try
            {
                SurfaceAndShapeRules.Validate(Parse("""{"operationType":"set_material_appearance","materialId":300,"surfaceForegroundPatternId":6,"surfacePatternSpec":{"name":"Dup","target":"model","spacingMm":75}}"""));
                throw new Exception("Expected conflict error between surfaceForegroundPatternId and surfacePatternSpec.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
            try
            {
                SurfaceAndShapeRules.Validate(Parse("""{"operationType":"set_material_appearance","materialId":300,"surfacePatternSpec":{"name":"BadSpacing","target":"model","spacingMm":0}}"""));
                throw new Exception("Expected spacing range validation error.");
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { }
        });
    }
}
