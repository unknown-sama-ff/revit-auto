using System.Text.Json;
using RevitAutoV27;

internal static class HorizunAbsorptionRulesTests
{
    public static void Run(Action<string, Action> test)
    {
        static JsonElement Json(string s) => JsonDocument.Parse(s).RootElement.Clone();
        static void Throws(string code, Action action)
        {
            try { action(); }
            catch (BridgeException ex) when (ex.Code == code) { return; }
            throw new Exception($"Expected BridgeException '{code}'.");
        }

        test("ordinary deletion freezes preview roots before native return and checks pinned evidence", () => {
            var op = Json("""{"operationType":"delete_element","elementId":10}""");
            var strict = Json("""{"operationType":"delete_element","elementId":10,"allowedDeletionIds":[11,10]}""");
            var root=StrictDeletionRules.Intent(op);
            var exact=StrictDeletionRules.Intent(strict);
            StrictDeletionRules.RequireExact(root,[10]);
            Throws("strict_delete_set_mismatch",()=>StrictDeletionRules.RequireExact(root,[10,11]));
            Throws("strict_delete_set_mismatch",()=>StrictDeletionRules.RequireExact(exact,[10,11,12]));
            StrictDeletionRules.RequireExact(exact,[10,11]);
            var capture=new NativeChangeReceipt("doc",1);
            capture.Record("doc",2,"Commit",["test"],[],[],[10,11]);
            var good=capture.Snapshot(2,"pre",[],[10,11]);
            if(SideEffectReconciliationRules.Reconcile(good,[],[10,11],root).Passed ||
               !SideEffectReconciliationRules.Reconcile(good,[],[10,11],exact).Passed)
                throw new Exception("Changed IDs must never become approved deletion IDs.");
            StrictDeletionRules.VerifyIntent(exact,good,"doc",1,_=>true);
            StrictDeletionRules.VerifyEffects(exact,good,true,true);
            foreach(var bad in new[]{good with {DocumentIdentity="other"},good with {StartRevision=2},
                good with {CaptureComplete=false},good with {ObservedEventCount=0},
                good with {ObservedDeletedElementIds=[10]},good with {RevisionCoverageComplete=false}})
                Throws("delete_intent_unverified",()=>StrictDeletionRules.VerifyIntent(exact,bad,"doc",1,_=>true));
            Throws("delete_intent_unverified",()=>StrictDeletionRules.VerifyIntent(root,good,"doc",1,_=>false));
            var plan=new ModelPlan{DocumentIdentity="doc",DocumentRevision=1,Summary="synthetic",Operations=[strict]};
            Throws("stale_plan",()=>PlanLifecycle.ValidateConfirmation(plan,"doc",2,DateTime.UtcNow));
        });
        test("strict deletion is opt-in, rejects malformed or partial approval and exact set drift", () => {
            var op=Json("""{"operationType":"delete_element","elementId":10,"allowedDeletionIds":[12,10,11]}""");
            var allowed=StrictDeletionRules.Read(op);
            if(!allowed.SequenceEqual(new long[]{10,11,12})) throw new Exception("Wrong approval.");
            StrictDeletionRules.RequireExact(allowed,new long[]{12,11,10});
            foreach(var actual in new[]{new long[]{10,11},new long[]{10,11,12,13},new long[]{10,11,99}})
                Throws("strict_delete_set_mismatch",()=>StrictDeletionRules.RequireExact(allowed,actual));
            foreach(var ids in new[]{"[]","[11]","[10,10]","[10,0]","[10,1.5]","[10,\"11\"]","null"})
                Throws("invalid_strict_delete",()=>StrictDeletionRules.Read(Json("{\"operationType\":\"delete_element\",\"elementId\":10,\"allowedDeletionIds\":"+ids+"}")));
            if(StrictDeletionRules.Read(Json("""{"operationType":"delete_element","elementId":10}""")).Length!=0)
                throw new Exception("Legacy deletion changed.");
            Throws("invalid_strict_delete",()=>PlanRules.Validate(Json("["+op.GetRawText()+", "+op.GetRawText()+"]")));
        });
        test("strict deletion refuses incomplete audit, warnings and surviving side effects", () => {
            long[] ids=[10,11];
            var capture=new NativeChangeReceipt("synthetic",1);
            capture.Record("synthetic",2,"Commit",["test"],[],[],ids);
            var good=capture.Snapshot(2,"provisional",[],ids);
            StrictDeletionRules.VerifyEffects(ids,good,true,true);
            Throws("strict_delete_effect_unverified",()=>StrictDeletionRules.VerifyEffects(ids,good with {CaptureComplete=false},true,true));
            Throws("strict_delete_effect_unverified",()=>StrictDeletionRules.VerifyEffects(ids,good with {ObservedModifiedElementIds=[99]},true,true));
            Throws("strict_delete_effect_unverified",()=>StrictDeletionRules.VerifyEffects(ids,good with {ObservedAddedElementIds=[99]},true,true));
            Throws("strict_delete_effect_unverified",()=>StrictDeletionRules.VerifyEffects(ids,good,false,true));
            Throws("strict_delete_effect_unverified",()=>StrictDeletionRules.VerifyEffects(ids,good,true,false));
        });

        test("element identity guard verifies UniqueId/category/type, blocks workshared/delete without UniqueId, and strips guard fields", () =>
        {
            var op = Json("""{"operationType":"delete_element","elementId":101,"expectedUniqueId":"uid-101","expectedCategory":"OST_Walls"}""");
            var parsed = ElementIdentityGuardRules.Parse(op);
            if (!parsed.IsDeletingOperation || parsed.Expectations.Length != 1)
                throw new Exception("Expected deleting operation with 1 expectation.");

            ElementIdentityGuardRules.ValidateAgainstModel(parsed, isWorkshared: true, requireUniqueIdOnDelete: true,
                id => new(id, true, "uid-101", "Walls", "OST_Walls", "Basic 200mm", "Basic Wall: Basic 200mm"));

            Throws("element_identity_mismatch", () =>
                ElementIdentityGuardRules.ValidateAgainstModel(parsed, isWorkshared: true, requireUniqueIdOnDelete: true,
                    id => new(id, true, "uid-999", "Walls", "OST_Walls", "Basic 200mm", "Basic Wall: Basic 200mm")));

            var unguardedDelete = ElementIdentityGuardRules.Parse(Json("""{"operationType":"delete_element","elementId":101}"""));
            Throws("workshared_unique_id_required", () =>
                ElementIdentityGuardRules.ValidateAgainstModel(unguardedDelete, isWorkshared: true, requireUniqueIdOnDelete: false,
                    id => new(id, true, "uid-101", "Walls", "OST_Walls", "Basic 200mm", "Basic Wall: Basic 200mm")));

            var weakCategoryOnWorkshared = ElementIdentityGuardRules.Parse(Json("""{"operationType":"set_parameter","elementId":101,"parameter":"Mark","value":"A","expectedCategory":"OST_Walls"}"""));
            Throws("workshared_unique_id_required", () =>
                ElementIdentityGuardRules.ValidateAgainstModel(weakCategoryOnWorkshared, isWorkshared: true, requireUniqueIdOnDelete: false,
                    id => new(id, true, "uid-101", "Walls", "OST_Walls", "Basic 200mm", "Basic Wall: Basic 200mm")));

            Throws("invalid_identity_guard", () =>
                ElementIdentityGuardRules.Parse(Json("""{"operationType":"delete_element","elementId":101,"unique_id":"uid-101"}""")));

            var stripped = ElementIdentityGuardRules.StripGuardFields(op);
            if (stripped.TryGetProperty("expectedUniqueId", out _) || stripped.TryGetProperty("expectedCategory", out _) || !stripped.TryGetProperty("elementId", out _))
                throw new Exception("StripGuardFields failed to cleanly strip guard keys.");
        });

        test("unit sanity guard catches mm/m confusion and honors allowExtremeValue", () =>
        {
            var ok = UnitSanityRules.Validate("Height", Json("""{"value":3000,"unit":"mm"}"""));
            if (ok.Unit != "mm" || ok.Value != 3000) throw new Exception("Normal mm value rejected.");

            Throws("unit_sanity_rejected", () =>
                UnitSanityRules.Validate("Height", Json("""{"value":3000,"unit":"m"}""")));

            var forced = UnitSanityRules.Validate("SiteSpan", Json("""{"value":3000,"unit":"m","allowExtremeValue":true}"""));
            if (!forced.AllowExtremeValue) throw new Exception("allowExtremeValue did not bypass sanity ceiling.");
        });

        test("cooperative budget rules enforce maxUnits, uiBudgetMs, cancellation, cursor pins, and honest partial reporting", () =>
        {
            var opts = CooperativeBudgetRules.TryParse(Json("""{"cooperative":{"uiBudgetMs":2000,"maxUnits":2,"cursor":5,"documentIdentity":"doc-1","expectedRevision":7}}"""))
                ?? throw new Exception("Expected options.");
            CooperativeBudgetRules.ValidateCursorPin(opts, "doc-1", 7);
            Throws("cooperative_cursor_stale", () => CooperativeBudgetRules.ValidateCursorPin(opts, "doc-1", 8));

            var scope = new CooperativeBudgetRules.Scope(opts);
            if (!scope.CanContinue(0)) throw new Exception("Should continue on unit 0.");
            scope.RecordUnit();
            if (!scope.CanContinue(100)) throw new Exception("Should continue on unit 1.");
            scope.RecordUnit();
            if (scope.CanContinue(200) || scope.StoppedBecause != "max_units_exhausted")
                throw new Exception("Should stop on max_units_exhausted.");

            var summary = scope.Finish(["elements[5..6]"], ["elements[0..4]", "elements[7..9]"], nextCursor: 7);
            if (!summary.Partial || summary.CoverageComplete || summary.NextCursor != 7 || summary.MeasuredAccount.NotMeasured.Length != 2)
                throw new Exception("Partial cooperative summary contract failed.");

            using var cts = new CancellationTokenSource();
            cts.Cancel();
            var cancelScope = new CooperativeBudgetRules.Scope(new CooperativeBudgetRules.CooperativeBudgetOptions(5000, null, 0, null, null), cts.Token);
            if (cancelScope.CanContinue(0) || cancelScope.StoppedBecause != "client_abandoned")
                throw new Exception("Cancellation should stop with client_abandoned.");
        });

        test("never-started proof distinguishes proven queue-lock cancellation from started/unknown errors", () =>
        {
            var notStarted = NeverStartedProofRules.ProvenNotStarted("request_expired");
            var unknown = NeverStartedProofRules.StartedOrUnknown("host_error");
            if (!notStarted.NeverStarted || !notStarted.ProvenUnderQueueLock || notStarted.ExecutionState != "not_started")
                throw new Exception("ProvenNotStarted failed.");
            if (unknown.NeverStarted || unknown.ProvenUnderQueueLock || unknown.ExecutionState != "started_or_unknown")
                throw new Exception("StartedOrUnknown failed.");
        });

        test("document batch rules validate local .rvt paths, reject UNC/duplicates/open docs, and require detach on workshared", () =>
        {
            var req = DocumentBatchRules.Parse(Json("""{"models":[{"filePath":"C:\\Models\\A.rvt","reads":["document_info","warnings"]}]}"""));
            if (!req.DryRun || req.Models.Length != 1) throw new Exception("Expected dryRun default with 1 model.");

            Throws("invalid_document_batch", () =>
                DocumentBatchRules.Parse(Json("""{"models":[{"filePath":"\\\\server\\share\\A.rvt"}]}""")));

            Throws("invalid_document_batch", () =>
                DocumentBatchRules.Parse(Json("""{"models":[{"filePath":"C:\\Models\\A.rvt"},{"filePath":"c:\\models\\a.rvt"}]}""")));

            var (detach, assumptions, rej) = DocumentBatchRules.DecideOpenPolicy(req.Models[0], isWorkshared: true, isAlreadyOpen: false, observedFormatVersion: "2027");
            if (!detach || assumptions.Length != 1 || rej is not null)
                throw new Exception("Workshared model without explicit detach should default to detach=true with assumption.");

            var explicitNoDetach = DocumentBatchRules.Parse(Json("""{"models":[{"filePath":"C:\\Models\\B.rvt","detach":false}]}""")).Models[0];
            var (_, _, wsReject) = DocumentBatchRules.DecideOpenPolicy(explicitNoDetach, isWorkshared: true, isAlreadyOpen: false, observedFormatVersion: "2027");
            if (wsReject != "workshared_requires_detach") throw new Exception("Explicit detach=false on workshared must be rejected.");

            var (_, _, openReject) = DocumentBatchRules.DecideOpenPolicy(req.Models[0], isWorkshared: false, isAlreadyOpen: true, observedFormatVersion: "2027");
            if (openReject != "document_already_open") throw new Exception("Already-open document must be rejected.");
        });

        test("horizun-inspired geometry solvers plan non-overlapping viewport repair, orthogonal wall snap, and coplanar triangle dedup", () =>
        {
            var frame = new HorizunInspiredOpsRules.Box2D(0, 0, 800, 560);
            var vpInside = new HorizunInspiredOpsRules.ViewportRepairItem(1, new(40, 40, 300, 260));
            var vpOutside = new HorizunInspiredOpsRules.ViewportRepairItem(2, new(600, 40, 860, 260));
            var repaired = HorizunInspiredOpsRules.PlanViewportRepairOutside(frame, [vpInside, vpOutside]);
            if (!repaired.NeededRepair || !repaired.Feasible || repaired.Moves.Length != 1 || Math.Abs(repaired.Moves[0].ShiftXMm - (-60)) > 1e-6)
                throw new Exception("Viewport repair outside failed.");

            var vpAdjacent = new HorizunInspiredOpsRules.ViewportRepairItem(3, new(350, 40, 590, 260));
            var blockedNew = HorizunInspiredOpsRules.PlanViewportRepairOutside(frame, [vpAdjacent, vpOutside]);
            if (blockedNew.Feasible || blockedNew.RefusalReason != "repair_creates_new_overlap")
                throw new Exception("New overlap creation should refuse viewport repair.");

            var vpExisting = new HorizunInspiredOpsRules.ViewportRepairItem(4, new(550, 40, 790, 260));
            var blockedGrow = HorizunInspiredOpsRules.PlanViewportRepairOutside(frame, [vpExisting, vpOutside]);
            if (blockedGrow.Feasible || blockedGrow.RefusalReason != "repair_increases_existing_overlap")
                throw new Exception("Overlap area growth should refuse viewport repair.");

            var snap = HorizunInspiredOpsRules.ComputeOrthogonalSnap(0, 0, 5000, 120, maxAngleDeviationDeg: 3.0);
            if (!snap.ShouldSnap || snap.Axis != "X" || Math.Abs(snap.SnappedEndYMm) > 1e-6)
                throw new Exception("Orthogonal snap failed.");

            var noSnap = HorizunInspiredOpsRules.ComputeOrthogonalSnap(0, 0, 5000, 1000, maxAngleDeviationDeg: 3.0);
            if (noSnap.ShouldSnap) throw new Exception("Large angle should not snap.");

            var parentTri = new HorizunInspiredOpsRules.Triangle3D(0, 0, 0, 1, 0, 0, 0, 1, 0);
            var sameChildDifferentOrder = new HorizunInspiredOpsRules.Triangle3D(0, 1, 0, 0, 0, 0, 1, 0, 0);
            var uniqueChild = new HorizunInspiredOpsRules.Triangle3D(0, 0, 1, 1, 0, 1, 0, 1, 1);
            var deduped = HorizunInspiredOpsRules.DeduplicateCoplanarChildTriangles([parentTri], [sameChildDifferentOrder, uniqueChild]);
            if (deduped.Length != 1 || deduped[0].Az != 1)
                throw new Exception("Coplanar child triangle deduplication failed.");
        });

        test("family edit, federation alignment, access rules, and anti-swap validate_ids invariants hold", () =>
        {
            var famReq = FamilyEditRules.Parse(Json("""{"operationType":"edit_family_and_reload","familyId":55,"newTypeNames":["600x600"],"parameterEdits":[{"parameterName":"Width","typeName":"600x600","value":{"value":600,"unit":"mm"}}]}"""));
            if (famReq.FamilyId != 55 || famReq.NewTypeNames.Length != 1 || famReq.ParameterEdits.Length != 1)
                throw new Exception("FamilyEditRules parse failed.");
            Throws("invalid_family_edit", () => FamilyEditRules.Parse(Json("""{"operationType":"edit_family_and_reload","familyId":55}""")));

            var copyReq = FederationAndCoordRules.ParseCopyFromLink(Json("""{"operationType":"copy_elements_from_link","linkInstanceId":10,"sourceElementIds":[101,102]}"""));
            if (!copyReq.ApplyLinkTransform || copyReq.SourceElementIds.Length != 2)
                throw new Exception("CopyFromLink parse failed.");

            var levelCmp = FederationAndCoordRules.CompareLevels([("1F", 0), ("2F", 3600)], [("1F", 0.4), ("2F", 3615)], toleranceMm: 1.0);
            if (levelCmp.Length != 2 || !levelCmp[0].Aligned || levelCmp[1].Aligned)
                throw new Exception("Federation level comparison failed.");

            var narrowDoor = FederationAndCoordRules.EvaluateDoorWidth(88, 750, 800);
            if (narrowDoor.Passed) throw new Exception("Narrow door should fail access check.");

            // Anti-swap invariant: without expectedUniqueId, UniqueId MUST stay null and only HolderUniqueId is populated.
            var unverified = WorksharedAndValidateRules.EvaluateIdCheck(
                new WorksharedAndValidateRules.IdCheckInput(101, null, "OST_Walls"),
                idExists: true, holderUniqueId: "uid-swapped", holderCategory: "Walls", holderBuiltInCategory: "OST_Walls", relocatedIdForExpectedUniqueId: null);
            if (unverified.Identifies || unverified.UniqueId is not null || unverified.HolderUniqueId != "uid-swapped")
                throw new Exception("Anti-swap validate_ids invariant violated!");

            var renumbered = WorksharedAndValidateRules.EvaluateIdCheck(
                new WorksharedAndValidateRules.IdCheckInput(101, "uid-orig", null),
                idExists: true, holderUniqueId: "uid-other", holderCategory: "Walls", holderBuiltInCategory: "OST_Walls", relocatedIdForExpectedUniqueId: 505);
            if (!renumbered.Identifies || renumbered.Status != "renumbered" || renumbered.CurrentId != 505 || renumbered.UniqueId != "uid-orig")
                throw new Exception("Renumbered validate_ids check failed.");
        });

        test("PlanRules.Validate accepts all 13 extended write ops and identity guard fields without false rejection", () =>
        {
            var extendedOps = Json("""
            [
              {"operationType":"set_wall_curve","wallId":101,"start":{"xMm":0,"yMm":0},"end":{"xMm":3000,"yMm":0},"releaseEndJoins":true},
              {"operationType":"repair_sheet_viewports_outside","sheetId":102,"marginMm":10},
              {"operationType":"copy_view_graphics","sourceViewId":103,"targetViewIds":[104],"include":["filters"]},
              {"operationType":"rectangularize_walls","wallIds":[101],"maxAngleDeviationDeg":2.0},
              {"operationType":"split_by_level","elementIds":[101],"levelIds":[10,20]},
              {"operationType":"split_floor_loops","floorId":105},
              {"operationType":"embed_floors_in_toposolid","toposolidId":106,"floorIds":[105]},
              {"operationType":"edit_family_and_reload","familyId":107,"newTypeNames":["600x600"]},
              {"operationType":"copy_elements_from_link","linkInstanceId":108,"sourceElementIds":[201,202]},
              {"operationType":"grade_toposolid_around_floors","toposolidId":106,"floorIds":[105]},
              {"operationType":"copy_slab_elevations","sourceFloorId":105,"targetFloorId":109},
              {"operationType":"ungroup_and_mark","groupIds":[110]},
              {"operationType":"regroup_by_param","elementIds":[101,102],"parameter":"Mark"}
            ]
            """);
            var validatedExtended = PlanRules.Validate(extendedOps);
            if (validatedExtended.Count != 13)
                throw new Exception("Expected all 13 extended write operations to pass PlanRules.Validate.");

            var guardedOps = Json("""
            [
              {"operationType":"set_parameter","elementId":101,"expectedUniqueId":"289d6c16-ff46-4e79-b7c4-9d8f2e2a86be-000572a7","expectedCategory":"OST_Walls","parameter":"Comments","value":"ok"},
              {"operationType":"delete_element","elementId":102,"expectedUniqueId":"289d6c16-ff46-4e79-b7c4-9d8f2e2a86be-000572a8"},
              {"operationType":"rectangularize_walls","wallIds":[101,102],"expectedUniqueIds":["uid-101","uid-102"],"maxAngleDeviationDeg":2.0},
              {"operationType":"set_parameter","elementId":103,"identity":{"elementId":"uid-103"},"parameter":"Comments","value":"ok2"}
            ]
            """);
            var validatedGuarded = PlanRules.Validate(guardedOps);
            if (validatedGuarded.Count != 4 || !validatedGuarded[0].TryGetProperty("expectedUniqueId", out _))
                throw new Exception("PlanRules.Validate must accept and preserve identity guard fields for ModelExecutor verification.");

            Throws("invalid_identity_guard", () => PlanRules.Validate(Json("""[{"operationType":"delete_element","elementId":101,"unique_id":"uid-bad"}]""")));
        });
    }
}
