using System.Text.Json;
using RevitAutoV27;

internal static class BoqHealthCheckRulesTests
{
    private const string Door = "OST_Doors", Window = "OST_Windows", Wall = "OST_Walls",
        Floor = "OST_Floors", Roof = "OST_Roofs", Ceiling = "OST_Ceilings", Room = "OST_Rooms",
        Column = "OST_StructuralColumns", Beam = "OST_StructuralFraming", Foundation = "OST_StructuralFoundation";

    private static IReadOnlySet<string> AllCategories { get; } =
        new HashSet<string>([Door, Window, Wall, Floor, Roof, Ceiling, Room, Column, Beam, Foundation], StringComparer.Ordinal);

    private static void Check(bool ok, string error)
    {
        if (!ok) throw new Exception(error);
    }

    private static bool Near(double? actual, double expected) =>
        actual is { } value && Math.Abs(value - expected) < 1e-9;

    public static void Run(Action<string, Action> test)
    {
        test("BOQ opening calibration prefers positive matched native pairs, converting feet", () =>
        {
            var result = BoqExtractRules.CalibrateOpening(Door,
                [(0, 4), (double.NaN, 8), (3, 6), (4, 7)], "GFM1118", "GFM1224");
            Check(result.Source == "parameter" && Near(result.WidthM, 0.9144) &&
                Near(result.HeightM, 1.8288) && Near(result.AreaM2, 1.67225472), "Native unit conversion failed");
        });

        test("BOQ fallback uses exact decimetre codes in family and type names", () =>
        {
            (string category, string family, string type, double width, double height)[] examples =
            [
                (Window, "通用窗-C3024-标准", "通用", 3, 2.4),
                (Door, "通用", "甲级GFM1118乙", 1.1, 1.8),
                (Door, "通用", "BM0722", 0.7, 2.2)
            ];
            foreach (var (category, family, type, w, h) in examples)
            {
                var result = BoqExtractRules.CalibrateOpening(category, [(2, 0), (0, 3)], family, type);
                Check(result.Source == "code_fallback" && Near(result.WidthM, w) && Near(result.HeightM, h),
                    $"Fallback failed for {family} / {type}");
            }
        });

        test("BOQ fallback rejects partial pairs, invalid codes, embedded and contradictory tokens", () =>
        {
            foreach (var (family, type) in new[]
            {
                ("族", "普通门"), ("GFM1118", "BM0722"), ("C3024C", "C30240"),
                ("alphabetC3024", "GFM0018"), ("GFM0000", "GFM1118")
            })
            {
                var result = BoqExtractRules.CalibrateOpening(Door, [(4, 0), (0, 2), (-3, 1)], family, type);
                Check(result.Source == "unavailable" && result.WidthM is null && result.HeightM is null &&
                    result.AreaM2 == 0, $"Unproven dimensions: {family} / {type}");
            }
            Check(BoqExtractRules.CalibrateOpening(Window, [], "C3024", "C3024").Source == "code_fallback",
                "Repetition of the same valid size is not ambiguous");
            Check(BoqExtractRules.CalibrateOpening(Floor, [(3, 4)], "C3024", "C3024").AreaM2 == 0,
                "No opening calibration for non-openings");
        });

        test("BOQ aggregate source preserves mixed and partially unavailable provenance", () =>
        {
            Check(BoqExtractRules.SummarizeOpeningSource(2, 0, 0) == "parameter" &&
                BoqExtractRules.SummarizeOpeningSource(0, 2, 0) == "code_fallback" &&
                BoqExtractRules.SummarizeOpeningSource(2, 2, 0) == "mixed" &&
                BoqExtractRules.SummarizeOpeningSource(2, 0, 1) == "mixed" &&
                BoqExtractRules.SummarizeOpeningSource(0, 0, 1) == "unavailable", "Group source was lost");
        });

        test("BOQ surface/area calibration uses comparable pairs and retains raw totals", () =>
        {
            BoqHealthElement[] elements =
            [
                new(1, Door, 0, 3, 0, 10, new(1, 2, "parameter")),
                new(2, Door, 0, 9, 0, 10),
                new(3, Door, 0, 0, 0, 10, new(1, 1, "code_fallback")),
                new(10, Wall, 12, 40, 0), new(11, Ceiling, 0, 30, 0)
            ];
            var result = BoqExtractRules.EvaluateHealth(elements, AllCategories, hasPlacedRoom: true);
            var door = result.OpeningAreaCalibration.Doors;
            Check(door.Count == 3 && door.UncalibratedCount == 1 && Near(door.SurfaceAreaM2, 12) &&
                Near(door.OpeningAreaM2, 3) && Near(door.Ratio, 1.5) && door.Warning &&
                door.ComparableCount == 1 && Near(door.ComparableSurfaceAreaM2, 3) &&
                Near(door.ComparableOpeningAreaM2, 2), "Paired ratio mismatched");
            Check(result.OpeningAreaCalibration.Windows.Ratio is null && result.Summary.Status == "warnings" &&
                result.Summary.WarningCount == 2 && result.Summary.BlockerCount == 0, "Warning summary incorrect");
        });

        test("BOQ exact 15 percent calibration threshold is not a warning", () =>
        {
            var result = BoqExtractRules.EvaluateHealth(
                [new(1, Window, 0, 1.15, 0, 2, new(1, 1, "parameter"))], AllCategories, hasPlacedRoom: false);
            Check(Near(result.OpeningAreaCalibration.Windows.Ratio, 1.15) && result.Summary.Status == "clean",
                "Exact threshold should not be a warning");
        });

        test("BOQ missing hosts and measured zero quantities are blockers with bounded stable IDs", () =>
        {
            var elements = Enumerable.Range(1, 24).Reverse()
                .Select(id => new BoqHealthElement(id, Window, 0, 0, 0))
                .Concat([
                    new(101, Wall, 0, 0, 0), new(102, Column, 0, 0, 0),
                    new(103, Beam, 9, 0, 0), new(104, Foundation, 0, 0, 0), new(105, Roof, 0, 0, 0),
                    new(106, Floor, 0, 20, 0), new(107, "OST_Stairs", 0, 0, 0),
                    new(108, "OST_StairsRailing", 0, 0, 0), new(109, "OST_MechanicalEquipment", 0, 0, 0)
                ]).ToArray();
            var result = BoqExtractRules.EvaluateHealth(elements, AllCategories, hasPlacedRoom: false);
            Check(result.MissingHost.Count == 24 && result.MissingHost.ElementIds.SequenceEqual(Enumerable.Range(1, 20).Select(id => (long)id)),
                "Missing host population or bounded IDs failed");
            Check(result.ZeroQuantityElements.Count == 4 && result.ZeroQuantityElements.ElementIds.SequenceEqual([101L, 102L, 104L, 105L]),
                "Measured bodies and permitted count-only elements are conflated");
            Check(result.Summary.BlockerCount == 28 && result.Summary.Status == "blockers", "Blocker totals incorrect");
        });

        test("BOQ absence warnings require categories covered in the query", () =>
        {
            BoqHealthElement[] elements = [
                new(1, Wall, 10, 40, 0), new(2, Door, 0, 0, 0, 1), new(3, Column, 3, 0, 0)
            ];
            var broad = BoqExtractRules.EvaluateHealth(elements, AllCategories, hasPlacedRoom: false);
            Check(broad.CategoryPresenceWarnings.Select(w => w.Code).SequenceEqual(
                ["BOQ_MISSING_CEILINGS", "BOQ_MISSING_ROOMS", "BOQ_MISSING_FLOORS_AND_ROOFS"]) &&
                broad.Summary.WarningCount == 4 && broad.Summary.BlockerCount == 0, "Broad scan wrongly suppressed an absence");
            var filtered = BoqExtractRules.EvaluateHealth(elements,
                new HashSet<string>([Wall, Door, Column, Floor], StringComparer.Ordinal), hasPlacedRoom: false);
            Check(filtered.CategoryPresenceWarnings.Length == 0 && filtered.Summary.WarningCount == 1 &&
                filtered.Summary.Status == "warnings" && !filtered.OpeningAreaCalibration.Doors.Warning,
                "Excluded categories should not trigger absence warnings");
            var withRoof = BoqExtractRules.EvaluateHealth([.. elements, new(4, Roof, 0, 20, 0), new(5, Ceiling, 0, 20, 0)],
                AllCategories, hasPlacedRoom: true);
            Check(withRoof.CategoryPresenceWarnings.Length == 0, "A roof alone satisfies the floor-or-roof check");
        });

        test("BOQ wall ratio uses eligible hosted openings and strict 80 percent threshold", () =>
        {
            BoqHealthElement[] elements =
            [
                new(1, Wall, 10, 10, 0), new(2, Wall, 10, 0, 0),
                new(5, Door, 0, 0, 0, 1, new(2, 2, "parameter")),
                new(6, Window, 0, 0, 0, 1, new(2, 2, "parameter")),
                new(7, Door, 0, 0, 0, 2, new(10, 10, "parameter")),
                new(8, Door, 0, 0, 0, 999, new(10, 10, "parameter"))
            ];
            var at = BoqExtractRules.EvaluateHealth(elements, AllCategories, true);
            Check(at.RatioSanityWarnings.Length == 0, "80 percent or noncomparable hosts trigger a warning");
            var over = BoqExtractRules.EvaluateHealth([.. elements, new(9, Window, 0, 0, 0, 1, new(1, 1, "code_fallback"))],
                AllCategories, true);
            Check(over.RatioSanityWarnings.Select(w => w.Code).SequenceEqual(["BOQ_HIGH_OPENING_TO_WALL_RATIO"]),
                "80 percent strict warning missing");
        });

        test("BOQ overlay warning needs corresponding XY bounds, top elevation, area and thickness", () =>
        {
            var slab = new BoqSlabBounds(0, 0, 10, 10, 3, 0.25);
            var baseFloor = new BoqHealthElement(1, Floor, 0, 100, 25, Slab: slab);
            var thin = new BoqHealthElement(2, Floor, 0, 99.5, 4, Slab: slab with { TopM = 3.005, ThicknessM = 0.04 });
            var over = BoqExtractRules.EvaluateHealth([baseFloor, thin], AllCategories, false);
            Check(over.RatioSanityWarnings.Select(w => w.Code).SequenceEqual(["BOQ_POSSIBLE_THIN_SLAB_OVERLAY"]) &&
                over.Summary.Status == "warnings", "Possible overlay not reported as a warning");
            var remote = thin with { Slab = slab with { MinYM = 20, MaxYM = 30, ThicknessM = 0.04 } };
            var otherLevel = thin with { Slab = slab with { TopM = 6, ThicknessM = 0.04 } };
            Check(BoqExtractRules.EvaluateHealth([baseFloor, remote, otherLevel], AllCategories, false)
                .RatioSanityWarnings.Length == 0, "Spatially distinct equal-area slabs were conflated");
        });

        test("BOQ roof ratio uses largest level, not multi-floor accumulation", () =>
        {
            var floors = Enumerable.Range(1, 20)
                .Select(i => new BoqHealthElement(i, Floor, 0, 100, 20, Level: $"L{i}")).ToArray();
            var normal = BoqExtractRules.EvaluateHealth([.. floors, new(21, Roof, 0, 100, 5)],
                AllCategories, hasPlacedRoom: false);
            var high = BoqExtractRules.EvaluateHealth([.. floors, new(21, Roof, 0, 350, 5)],
                AllCategories, hasPlacedRoom: false);
            var partial = BoqExtractRules.EvaluateHealth([.. floors, new(21, Roof, 0, 350, 5)],
                AllCategories, hasPlacedRoom: false, compareRoofAreaScale: false);
            Check(normal.RatioSanityWarnings.Length == 0 && partial.RatioSanityWarnings.Length == 0 &&
                high.RatioSanityWarnings.Select(w => w.Code).SequenceEqual(["BOQ_EXTREME_ROOF_TO_FLOOR_RATIO"]),
                "Extreme roof ratio heuristic mismatched");
        });

        test("BOQ health result serializes stable camel-case report fields", () =>
        {
            var report = BoqExtractRules.EvaluateHealth([], AllCategories, hasPlacedRoom: false);
            using var doc = JsonDocument.Parse(JsonSerializer.Serialize(report));
            var health = doc.RootElement;
            Check(health.GetProperty("openingAreaCalibration").GetProperty("doors").GetProperty("ratio").ValueKind == JsonValueKind.Null &&
                health.GetProperty("missingHost").GetProperty("elementIds").GetArrayLength() == 0 &&
                health.GetProperty("zeroQuantityElements").GetProperty("count").GetInt32() == 0 &&
                health.GetProperty("categoryPresenceWarnings").GetArrayLength() == 0 &&
                health.GetProperty("ratioSanityWarnings").GetArrayLength() == 0 &&
                health.GetProperty("summary").GetProperty("status").GetString() == "clean", "Health JSON shape changed");
        });
    }
}
