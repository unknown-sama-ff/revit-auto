using RevitAutoV27;

internal static class P2ProductionBoundaryTests
{
    public static void Run(Action<string, Action> test)
    {
        test("P2: Worksharing guard rejects elements owned by other users or stale in central before transaction", () =>
        {
            var doc = new DocumentBoundaryState(IsWorkshared: true, ActiveDesignOptionId: null, ActiveDesignOptionName: null, UnloadedLinkCount: 0);

            var ownedByOther = new TargetElementBoundaryState(
                ElementId: 4001, UniqueId: "uid-4001", GroupId: null, GroupName: null,
                ElementDesignOptionId: null, CreatedPhaseId: 1, DemolishedPhaseId: null,
                Worksharing: new WorksharingElementState(4001, "uid-4001", OwnedByOtherUser: true, Owner: "alice", UpdatedOrDeletedInCentral: false, CentralStatus: "CurrentWithCentral"));
            try
            {
                ProductionBoundaryRules.ValidateTargetElement(ownedByOther, doc, "move_elements");
                throw new Exception("Expected worksharing_owned_by_other_user rejection.");
            }
            catch (BridgeException ex) when (ex.Code == "worksharing_owned_by_other_user") { }

            var staleInCentral = new TargetElementBoundaryState(
                ElementId: 4002, UniqueId: "uid-4002", GroupId: null, GroupName: null,
                ElementDesignOptionId: null, CreatedPhaseId: 1, DemolishedPhaseId: null,
                Worksharing: new WorksharingElementState(4002, "uid-4002", OwnedByOtherUser: false, Owner: null, UpdatedOrDeletedInCentral: true, CentralStatus: "UpdatedInCentral"));
            try
            {
                ProductionBoundaryRules.ValidateTargetElement(staleInCentral, doc, "set_parameter");
                throw new Exception("Expected worksharing_element_stale_in_central rejection.");
            }
            catch (BridgeException ex) when (ex.Code == "worksharing_element_stale_in_central") { }
        });

        test("P2: Active Design Option & element Design Option mismatch fail closed unless explicitly confirmed", () =>
        {
            var optDoc = new DocumentBoundaryState(IsWorkshared: false, ActiveDesignOptionId: 9001, ActiveDesignOptionName: "Option B", UnloadedLinkCount: 0);
            try
            {
                ProductionBoundaryRules.ValidateDocumentContext(optDoc, expectedDesignOptionId: null, allOperationsAreDesignOptionOps: false);
                throw new Exception("Expected active_design_option_mismatch.");
            }
            catch (BridgeException ex) when (ex.Code == "active_design_option_mismatch") { }

            // Matching explicit pin succeeds
            ProductionBoundaryRules.ValidateDocumentContext(optDoc, expectedDesignOptionId: 9001, allOperationsAreDesignOptionOps: false);

            // Element inside a different inactive Design Option fails closed
            var mainDoc = new DocumentBoundaryState(IsWorkshared: false, ActiveDesignOptionId: null, ActiveDesignOptionName: null, UnloadedLinkCount: 0);
            var inactiveOptEl = new TargetElementBoundaryState(5001, "uid-5001", null, null, ElementDesignOptionId: 9002, CreatedPhaseId: 1, DemolishedPhaseId: null, null);
            try
            {
                ProductionBoundaryRules.ValidateTargetElement(inactiveOptEl, mainDoc, "move_elements");
                throw new Exception("Expected element_in_inactive_design_option.");
            }
            catch (BridgeException ex) when (ex.Code == "element_in_inactive_design_option") { }
        });

        test("P2: Model Group and Demolished Phase guards fail closed on normal writes and allow explicit management ops", () =>
        {
            var doc = new DocumentBoundaryState(IsWorkshared: false, ActiveDesignOptionId: null, ActiveDesignOptionName: null, UnloadedLinkCount: 0);

            var groupedEl = new TargetElementBoundaryState(6001, "uid-6001", GroupId: 777, GroupName: "CoreUnit", null, 1, null, null);
            try
            {
                ProductionBoundaryRules.ValidateTargetElement(groupedEl, doc, "move_elements");
                throw new Exception("Expected element_in_model_group.");
            }
            catch (BridgeException ex) when (ex.Code == "element_in_model_group") { }
            // Explicit ungroup succeeds
            ProductionBoundaryRules.ValidateTargetElement(groupedEl, doc, "ungroup_elements");

            var demolishedEl = new TargetElementBoundaryState(6002, "uid-6002", null, null, null, CreatedPhaseId: 1, DemolishedPhaseId: 2, null);
            try
            {
                ProductionBoundaryRules.ValidateTargetElement(demolishedEl, doc, "create_opening");
                throw new Exception("Expected element_already_demolished.");
            }
            catch (BridgeException ex) when (ex.Code == "element_already_demolished") { }
            // Explicit phase edit or explicit allowDemolishedElement=true succeeds
            ProductionBoundaryRules.ValidateTargetElement(demolishedEl, doc, "set_element_phase");
            ProductionBoundaryRules.ValidateTargetElement(demolishedEl, doc, "move_elements", allowDemolishedElement: true);
        });

        test("P2: Unloaded link guard rejects unloaded links deterministically and modal block classifier tracks active dialogs", () =>
        {
            try
            {
                ProductionBoundaryRules.ValidateReferencedLink(888, exists: true, isLoaded: false, linkName: "Arch.rvt");
                throw new Exception("Expected link_not_loaded.");
            }
            catch (BridgeException ex) when (ex.Code == "link_not_loaded") { }

            var t0 = DateTimeOffset.UtcNow;
            var notBlocked = ProductionBoundaryRules.ClassifyBlockingModal(uiThreadBusy: true, activeCommandStartedUtc: t0, lastLeftOpenUtc: t0.AddSeconds(-5), "TaskDialog_Confirm_Level_Rename", "not_allowlisted");
            if (notBlocked.SuspectedModalDialogBlock)
                throw new Exception("Historical modal dialog before command start must not flag active block.");

            var blocked = ProductionBoundaryRules.ClassifyBlockingModal(uiThreadBusy: true, activeCommandStartedUtc: t0, lastLeftOpenUtc: t0.AddMilliseconds(40), "TaskDialog_Confirm_Level_Rename", "not_allowlisted");
            if (!blocked.SuspectedModalDialogBlock || blocked.DialogId != "TaskDialog_Confirm_Level_Rename")
                throw new Exception("Active modal dialog fired after command start must flag suspectedModalDialogBlock.");
        });
    }
}
