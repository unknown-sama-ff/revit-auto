using RevitAutoV27;

internal static class MepV034RulesTests
{
    internal static void Run(Action<string, Action> test)
    {
        test("v0.3.4 rectangular duct mixed-junction reduced dimension detection", () =>
        {
            if (MepMixedJunctionRules.IsRectangularDimensionReduced(1250, 250, 1250, 250))
                throw new Exception("Equal dimensions must not be flagged as reduced.");
            if (!MepMixedJunctionRules.IsRectangularDimensionReduced(1250, 250, 800, 250))
                throw new Exception("Reduced width leg must be flagged.");
            if (!MepMixedJunctionRules.IsRectangularDimensionReduced(1600, 400, 1600, 250))
                throw new Exception("Reduced height leg must be flagged.");
        });

        test("v0.3.4 vertical probe summary classifies flat, stepped, overlapping, and foundation surfaces", () =>
        {
            var flat = LinkedVerticalProbeRules.Summarize([
                new(2637302, "OST_StructuralFoundation", "Structural Foundations", "known", null, [[-5650, -5150]])
            ]);
            if (flat.SurfaceClassification != "unique_flat_soffit" || flat.HighestFloorTopZMm != -5150 || !flat.IncludesStructuralFoundation)
                throw new Exception("Single structural foundation slab was not classified accurately.");

            var stepped = LinkedVerticalProbeRules.Summarize([
                new(10, "OST_Floors", "Floors", "known", null, [[-1200, -1000]]),
                new(11, "OST_Floors", "Floors", "known", null, [[-900, -700]])
            ]);
            if (stepped.SurfaceClassification != "local_stepped_slab" || stepped.LowestSoffitZMm != -1200)
                throw new Exception("Stepped slab classification failed.");

            var overlap = LinkedVerticalProbeRules.Summarize([
                new(10, "OST_Floors", "Floors", "known", null, [[-1200, -900]]),
                new(11, "OST_Floors", "Floors", "known", null, [[-950, -700]])
            ]);
            if (overlap.SurfaceClassification != "multi_solid_overlap")
                throw new Exception("Overlapping solids were not flagged.");

            var clearance = LinkedVerticalProbeRules.EvaluateFloorClearance(-2898, [
                new(2637302, "OST_StructuralFoundation", "Structural Foundations", "known", null, [[-5650, -5150]])
            ], 2200);
            if (!clearance.Passed || Math.Abs(clearance.NetClearanceMm - 2252) > 0.01 || clearance.FloorSourceCategory != "OST_StructuralFoundation")
                throw new Exception("StructuralFoundation clearance calculation mismatch.");
        });

        test("v0.3.4 non-load-bearing wall penetration registry splits collisions without exempting structure", () =>
        {
            var split = WallPenetrationRegistryRules.SplitCollisions(
                [
                    new(956800, 2001, 2639651, "OST_Walls", 42000),
                    new(956801, 2001, 3000001, "OST_StructuralFraming", 1500)
                ],
                [
                    new("B1-Z1-PEN-003", 956800, 2001, 2639651, "OST_Walls", true, false, false)
                ]);
            if (split.RegisteredPenetrations.Length != 1 || split.UnregisteredHardCollisions.Length != 1 ||
                split.UnregisteredHardCollisions[0].CandidateCategory != "OST_StructuralFraming")
                throw new Exception("Collision split did not isolate registered wall penetration from structural clash.");

            var rejected = false;
            try
            {
                WallPenetrationRegistryRules.ValidateEntry(
                    new("BAD-1", 1, 2, 3, "OST_StructuralFraming", true, false, false));
            }
            catch (BridgeException ex) when (ex.Code == "invalid_penetration_registration")
            {
                rejected = true;
            }
            if (!rejected) throw new Exception("Structural category was erroneously allowed in penetration registry.");
        });

        test("v0.3.4 sprinkler, smoke detector, and valve PN/face-to-face compliance guards", () =>
        {
            var okUpright = MepDeviceComplianceRules.CheckSprinkler(new(101, "upright", -1350, -1600, 1.0, -1250, null, 800));
            if (!okUpright.Passed) throw new Exception("Valid upright sprinkler failed compliance.");

            var badUpright = MepDeviceComplianceRules.CheckSprinkler(new(102, "upright", -1700, -1600, -1.0, -1250, null, 1250));
            if (badUpright.Passed || badUpright.Issues.Length < 4)
                throw new Exception("Inverted/out-of-range upright sprinkler under wide duct must report all issues.");

            var okPendent = MepDeviceComplianceRules.CheckSprinkler(new(103, "pendent", -2898, -2600, -1.0, null, -2750, 1250));
            if (!okPendent.Passed) throw new Exception("Valid supplemental pendent sprinkler below wide duct failed.");

            var okSmoke = MepDeviceComplianceRules.CheckSmokeDetector(new(201, -1250, -1250, -1.0));
            if (!okSmoke.Passed) throw new Exception("Valid soffit-mounted smoke detector failed.");

            MepDeviceComplianceRules.RequireValveCompliance(new("94AE", 16, 16, 190, 190));
            var blockedPn10 = false;
            try
            {
                MepDeviceComplianceRules.RequireValveCompliance(new("94AE", 16, 10, 190, 195));
            }
            catch (BridgeException ex) when (ex.Code == "valve_pressure_rating_insufficient")
            {
                blockedPn10 = true;
            }
            if (!blockedPn10) throw new Exception("PN10 substitution for PN16 valve was not blocked.");
        });
    }
}
