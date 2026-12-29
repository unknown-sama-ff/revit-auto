using RevitAutoV27;

internal static class P1KernelInvariantsTests
{
    public static void Run(Action<string, Action> test)
    {
        var fatalOverlap = Guid.NewGuid();
        var benignDuplicateMark = Guid.NewGuid();
        var unknownWarning = Guid.NewGuid();
        var anyError = Guid.NewGuid();

        var catalog = new FailurePolicyCatalog(
            FatalWarningNames: new Dictionary<Guid, string> { [fatalOverlap] = "OverlapFailures.WallsOverlap" },
            BenignAllowlistNames: new Dictionary<Guid, string> { [benignDuplicateMark] = "GeneralFailures.DuplicateValue" },
            KnownNames: new Dictionary<Guid, string>
            {
                [fatalOverlap] = "OverlapFailures.WallsOverlap",
                [benignDuplicateMark] = "GeneralFailures.DuplicateValue"
            });

        test("P1: UnifiedFailureKernel policy rejects Corruption, Error, FatalWarning, and unknown warnings (0 blind DeleteWarning)", () =>
        {
            var corr = FailurePolicyRules.Decide(FailurePolicyMode.GuardedCommit, FailureSeverityKind.DocumentCorruption, anyError, catalog, new HashSet<Guid> { anyError });
            if (!corr.RequiresRollback || corr.ShouldDeleteWarning || corr.Disposition != FailureDisposition.RollbackCorruption)
                throw new Exception("DocumentCorruption must always roll back even if GUID was passed in allowlist.");

            var err = FailurePolicyRules.Decide(FailurePolicyMode.GuardedCommit, FailureSeverityKind.Error, anyError, catalog, new HashSet<Guid> { anyError });
            if (!err.RequiresRollback || err.ShouldDeleteWarning || err.Disposition != FailureDisposition.RollbackError)
                throw new Exception("Error must always roll back even if GUID was passed in allowlist.");

            var fatal = FailurePolicyRules.Decide(FailurePolicyMode.GuardedCommit, FailureSeverityKind.Warning, fatalOverlap, catalog);
            if (!fatal.RequiresRollback || fatal.ShouldDeleteWarning || fatal.Disposition != FailureDisposition.RollbackFatalWarning)
                throw new Exception("Fatal silent-corruption warning (WallsOverlap) must roll back by default.");

            var unknown = FailurePolicyRules.Decide(FailurePolicyMode.GuardedCommit, FailureSeverityKind.Warning, unknownWarning, catalog);
            if (!unknown.RequiresRollback || unknown.ShouldDeleteWarning || unknown.Disposition != FailureDisposition.RollbackUnclassifiedWarning)
                throw new Exception("Unclassified warning must fail closed (never blind DeleteWarning).");

            var benign = FailurePolicyRules.Decide(FailurePolicyMode.GuardedCommit, FailureSeverityKind.Warning, benignDuplicateMark, catalog);
            if (benign.RequiresRollback || !benign.ShouldDeleteWarning || benign.Disposition != FailureDisposition.DismissAllowlisted)
                throw new Exception("Explicitly allowlisted benign warning should be dismissed and logged.");

            var strictBenign = FailurePolicyRules.Decide(FailurePolicyMode.StrictZeroWarnings, FailureSeverityKind.Warning, benignDuplicateMark, catalog);
            if (!strictBenign.RequiresRollback || strictBenign.ShouldDeleteWarning)
                throw new Exception("StrictZeroWarnings mode must reject even benign warnings.");

            var reviewedOverride = FailurePolicyRules.Decide(FailurePolicyMode.GuardedCommit, FailureSeverityKind.Warning, fatalOverlap, catalog, new HashSet<Guid> { fatalOverlap });
            if (reviewedOverride.RequiresRollback || !reviewedOverride.ShouldDeleteWarning)
                throw new Exception("Caller-reviewed warning GUID override should permit explicit warning dismissal.");
        });

        test("P1: SideEffectReconciliationRules blocks undeclared cascade deletions, phantom creates, and incomplete captures", () =>
        {
            // Case 1: Clean exact create -> SideEffectsVerified + NetModelDiffVerified
            var clean = new NativeChangeReceipt("doc-1", 10);
            clean.LoadDeletionBaseline(new NativeDeletionBaseline([], true));
            clean.Record("doc-1", 11, "TransactionCommitted", ["Create wall"], [101], [], []);
            var cleanSnap = clean.Snapshot(11, "pre-assimilate", [101], []);
            var rClean = SideEffectReconciliationRules.Reconcile(cleanSnap, [101], [], []);
            if (!rClean.Passed || !rClean.SideEffectsVerified || !rClean.NetModelDiffVerified)
                throw new Exception("Clean create should pass full reconciliation.");

            // Case 2: Undeclared cascade deletion (e.g. Revit silently deleted hosted door 205) -> MUST ROLL BACK
            var cascade = new NativeChangeReceipt("doc-1", 10);
            cascade.LoadDeletionBaseline(new NativeDeletionBaseline([new NativeDeletionFingerprint(205, true, "Autodesk.Revit.DB.FamilyInstance", true)], true));
            cascade.Record("doc-1", 11, "TransactionCommitted", ["Move wall"], [], [101], [205]);
            var cascadeSnap = cascade.Snapshot(11, "pre-assimilate", [], [101]);
            var rCascade = SideEffectReconciliationRules.Reconcile(cascadeSnap, [], [101], []);
            if (rCascade.Passed || rCascade.FailureCode != "undeclared_cascade_deletion" || !rCascade.UndeclaredDeletedElementIds.SequenceEqual([205]))
                throw new Exception("Undeclared cascade deletion must be rejected before Assimilate.");

            // Case 3: Proven AutomaticJoinTracker internal deletion + ephemeral temp element -> ALLOWED
            var internalOnly = new NativeChangeReceipt("doc-1", 10);
            internalOnly.LoadDeletionBaseline(new NativeDeletionBaseline([new NativeDeletionFingerprint(900, false, "Autodesk.Revit.DB.AutomaticJoinTracker", true)], true));
            internalOnly.Record("doc-1", 11, "TransactionCommitted", ["Create wall"], [101, 901], [], [900, 901]);
            var internalSnap = internalOnly.Snapshot(11, "pre-assimilate", [101], []);
            var rInternal = SideEffectReconciliationRules.Reconcile(internalSnap, [101], [], []);
            if (!rInternal.Passed || !rInternal.SideEffectsVerified)
                throw new Exception("AutomaticJoinTracker + ephemeral temp deletions should reconcile cleanly.");

            // Case 4: Declared deletion matches exact observed deleted ID -> ALLOWED
            var del = new NativeChangeReceipt("doc-1", 10);
            del.LoadDeletionBaseline(new NativeDeletionBaseline([new NativeDeletionFingerprint(300, true, "Autodesk.Revit.DB.Wall", true)], true));
            del.Record("doc-1", 11, "TransactionCommitted", ["Delete wall"], [], [], [300]);
            var delSnap = del.Snapshot(11, "pre-assimilate", [], [300]);
            var rDel = SideEffectReconciliationRules.Reconcile(delSnap, [], [300], [300]);
            if (!rDel.Passed || !rDel.DeclaredDeletedElementIds.SequenceEqual([300]))
                throw new Exception("Explicitly declared deletion should pass reconciliation.");

            // Case 5: Incomplete capture (revision gap) -> MUST ROLL BACK
            var gap = new NativeChangeReceipt("doc-1", 10);
            gap.Record("doc-1", 12, "TransactionCommitted", ["Create wall"], [101], [], []);
            var gapSnap = gap.Snapshot(12, "pre-assimilate", [101], []);
            var rGap = SideEffectReconciliationRules.Reconcile(gapSnap, [101], [], []);
            if (rGap.Passed || rGap.FailureCode != "native_change_evidence_incomplete")
                throw new Exception("Revision gap must fail closed.");
        });

        test("P1: UnitMath & CoordinateBoundsPolicy enforce finite strongly typed units and Revit 16 km origin wall", () =>
        {
            var mm = new Millimeters(3048.0);
            var ft = mm.ToInternalFeet();
            if (Math.Abs(ft.Value - 10.0) > 1e-12 || Math.Abs(ft.ToMillimeters().Value - 3048.0) > 1e-9)
                throw new Exception("Millimeters <-> InternalFeet roundtrip drifted.");

            // Real workspace dirty DWG coordinate from dwg_dimensions.json (~9 km from origin) -> Warning
            var dirty9Km = CoordinateBoundsPolicy.ClassifyDistanceMm(1_937_085.625, -8_794_570.309, 0);
            if (dirty9Km != CoordinateExtentStatus.LargeCoordinateWarning)
                throw new Exception($"Expected LargeCoordinateWarning for 9 km real DWG coord, got {dirty9Km}.");

            // > 16 km (~10 miles) -> Hard block
            try
            {
                CoordinateBoundsPolicy.RequireWithinRevitOriginLimitMm(20_000_000.0, 0, 0, "wall.start");
                throw new Exception("Expected >16 km coordinate to be rejected.");
            }
            catch (BridgeException ex) when (ex.Code == "coordinate_exceeds_revit_origin_limit") { }

            // Non-finite rejected
            try
            {
                _ = new ProjectPointMm(double.NaN, 0, 0);
                throw new Exception("Expected NaN ProjectPointMm to be rejected.");
            }
            catch (BridgeException ex) when (ex.Code == "non_finite_numeric_value") { }
        });
    }
}
