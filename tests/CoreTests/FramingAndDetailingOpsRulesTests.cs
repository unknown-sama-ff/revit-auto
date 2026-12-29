using System.Text.Json;
using RevitAutoV27;

internal static class FramingAndDetailingOpsRulesTests
{
    internal static void Run(Action<string, Action> test)
    {
        test("framing and detailing operations pass PlanRules.Validate and reject malformed payloads", () =>
        {
            var validPlan = JsonDocument.Parse("""
            [
              {"operationType":"attach_wall_top_base","wallId":101,"targetId":201,"location":"top","action":"attach"},
              {"operationType":"fix_wall_corners","wallIds":[101,102],"maxGapMm":120},
              {"operationType":"set_polygonal_view_crop","viewId":301,"boundary":[{"xMm":0,"yMm":0},{"xMm":5000,"yMm":0},{"xMm":5000,"yMm":4000},{"xMm":0,"yMm":4000}]},
              {"operationType":"resolve_annotation_overlaps","viewId":301,"paddingMm":3,"maxDisplacementMm":100},
              {"operationType":"create_wall_stud_framing","wallId":101,"studSpacingMm":600,"groupTag":"RA_TestWall"},
              {"operationType":"create_ceiling_grid_framing","ceilingId":401,"mainRunnerSpacingMm":1200,"crossFurringSpacingMm":600}
            ]
            """).RootElement;

            var ops = PlanRules.Validate(validPlan);
            if (ops.Count != 6) throw new Exception("Expected all 6 ops validated.");

            bool rejected = false;
            try
            {
                PlanRules.Validate(JsonDocument.Parse("""[{"operationType":"attach_wall_top_base","wallId":101,"targetId":201,"location":"middle"}]""").RootElement);
            }
            catch (BridgeException ex) when (ex.Code == "invalid_operation") { rejected = true; }
            if (!rejected) throw new Exception("Invalid attach location must fail.");
        });

        test("wall corner fixer finds L-corner and T-junction near misses within maxGapMm", () =>
        {
            var walls = new[]
            {
                new FramingAndDetailingOpsRules.Segment2D(1, new(0, 0), new(2950, 0)),
                new FramingAndDetailingOpsRules.Segment2D(2, new(3000, 40), new(3000, 4000)),
                new FramingAndDetailingOpsRules.Segment2D(3, new(1500, 80), new(1500, 2000)),
            };
            var fixes = FramingAndDetailingOpsRules.FindCornerFixes(walls, 120.0);
            if (fixes.Length != 2) throw new Exception($"Expected 2 corner fixes (1 L + 1 T), got {fixes.Length}.");
            if (Math.Abs(fixes[0].Intersection.X - 3000) > 0.1 || Math.Abs(fixes[0].Intersection.Y) > 0.1)
                throw new Exception("L-corner intersection mismatch.");
            if (Math.Abs(fixes[1].Intersection.X - 1500) > 0.1 || Math.Abs(fixes[1].Intersection.Y) > 0.1)
                throw new Exception("T-junction intersection mismatch.");
        });

        test("annotation overlap resolver eliminates colliding boxes deterministically within maxDisplacementMm", () =>
        {
            var boxes = new[]
            {
                new FramingAndDetailingOpsRules.Box2D(10, 0, 0, 60, 20),
                new FramingAndDetailingOpsRules.Box2D(11, 10, 5, 70, 25),
            };
            var res = FramingAndDetailingOpsRules.ResolveBoxOverlaps(boxes, paddingMm: 2.0, maxDisplacementMm: 100.0);
            if (res.InitialOverlaps != 1 || res.RemainingOverlaps != 0 || res.Moves.Length != 2)
                throw new Exception($"Expected 1 -> 0 overlap with 2 moves, got {res.InitialOverlaps} -> {res.RemainingOverlaps} ({res.Moves.Length} moves).");
        });

        test("wall stud and ceiling grid planners respect openings and module spacing", () =>
        {
            var openings = new[] { new FramingAndDetailingOpsRules.Interval1D(1000, 2000) };
            var studPlan = FramingAndDetailingOpsRules.PlanWallStudStations(4000, 600, openings);
            if (studPlan.StudStationsMm.Any(x => x > 1001 && x < 1999))
                throw new Exception("Stud placed inside door/window opening.");
            if (!studPlan.JambStationsMm.Contains(1000) || !studPlan.JambStationsMm.Contains(2000))
                throw new Exception("Opening jamb studs missing.");

            var ceilPlan = FramingAndDetailingOpsRules.PlanCeilingGrid(3600, 2400, 1200, 600, 1200);
            if (ceilPlan.MainRunnerOffsetsMm.Length < 2 || ceilPlan.CrossFurringOffsetsMm.Length < 5 || ceilPlan.HangerPointsMm.Length < 4)
                throw new Exception("Ceiling grid member count unexpectedly low.");
        });
    }
}
