namespace RevitAutoV27;

internal sealed record WorksharingElementState(
    long ElementId,
    string? UniqueId,
    bool OwnedByOtherUser,
    string? Owner,
    bool UpdatedOrDeletedInCentral,
    string? CentralStatus);

internal sealed record DocumentBoundaryState(
    bool IsWorkshared,
    long? ActiveDesignOptionId,
    string? ActiveDesignOptionName,
    int UnloadedLinkCount);

internal sealed record TargetElementBoundaryState(
    long ElementId,
    string? UniqueId,
    long? GroupId,
    string? GroupName,
    long? ElementDesignOptionId,
    long? CreatedPhaseId,
    long? DemolishedPhaseId,
    WorksharingElementState? Worksharing);

internal sealed record BlockingModalStatus(
    bool SuspectedModalDialogBlock,
    string? DialogId,
    string? Rule,
    DateTimeOffset? ObservedAtUtc);

/// <summary>
/// Pure deterministic guard rules for production BIM deep-water boundaries:
/// Worksharing checkout/staleness, Active Design Options, Model Groups, Phases, Unloaded Links,
/// and live modal-dialog blocking detection. Zero RevitAPI dependency.
/// </summary>
internal static class ProductionBoundaryRules
{
    public static bool IsGroupManagementOperation(string? opType) => opType is
        "ungroup_elements" or "ungroup_and_mark" or "regroup_by_param" or "delete_group" or "create_group";

    public static bool IsDesignOptionOperation(string? opType) => opType is
        "manage_design_option";

    public static bool IsPhaseAllowedOnDemolishedOperation(string? opType) => opType is
        "set_element_phase" or "delete_element" or "rollback_ai_batch";

    public static void ValidateDocumentContext(
        DocumentBoundaryState doc,
        long? expectedDesignOptionId,
        bool allOperationsAreDesignOptionOps)
    {
        if (allOperationsAreDesignOptionOps) return;

        if (doc.ActiveDesignOptionId is long activeId && activeId > 0)
        {
            if (expectedDesignOptionId != activeId)
            {
                throw new BridgeException(
                    "active_design_option_mismatch",
                    $"Revit currently has active Design Option '{doc.ActiveDesignOptionName ?? activeId.ToString()}' ({activeId}) open for editing. Switch back to Main Model or pass explicit expectedDesignOptionId={activeId} to confirm targeting this option.",
                    new
                    {
                        activeDesignOptionId = activeId,
                        activeDesignOptionName = doc.ActiveDesignOptionName,
                        expectedDesignOptionId
                    });
            }
        }
        else if (expectedDesignOptionId is long requestedId && requestedId > 0)
        {
            throw new BridgeException(
                "active_design_option_mismatch",
                $"Plan requested Design Option {requestedId}, but Revit is currently editing Main Model.",
                new
                {
                    activeDesignOptionId = (long?)null,
                    expectedDesignOptionId = requestedId
                });
        }
    }

    public static void ValidateTargetElement(
        TargetElementBoundaryState target,
        DocumentBoundaryState doc,
        string? operationType,
        bool allowDemolishedElement = false)
    {
        // 1. Worksharing ownership & central freshness hard gate
        if (doc.IsWorkshared && target.Worksharing is { } ws)
        {
            if (ws.OwnedByOtherUser)
            {
                throw new BridgeException(
                    "worksharing_owned_by_other_user",
                    $"Element {target.ElementId} is checked out by another worksharing user ('{ws.Owner ?? "unknown"}'). Refusing edit before Revit opens a blocking borrow-request dialog.",
                    new
                    {
                        elementId = target.ElementId,
                        uniqueId = target.UniqueId,
                        owner = ws.Owner,
                        operationType
                    });
            }

            if (ws.UpdatedOrDeletedInCentral)
            {
                throw new BridgeException(
                    "worksharing_element_stale_in_central",
                    $"Element {target.ElementId} is out of date with Central ({ws.CentralStatus ?? "updated_or_deleted_in_central"}). Reload Latest / Synchronize with Central before mutating.",
                    new
                    {
                        elementId = target.ElementId,
                        uniqueId = target.UniqueId,
                        centralStatus = ws.CentralStatus,
                        operationType
                    });
            }
        }

        // 2. Model Group hard gate (prevents silent group explosion / AtomViolation failures)
        if (target.GroupId is long gid && gid > 0 && !IsGroupManagementOperation(operationType))
        {
            throw new BridgeException(
                "element_in_model_group",
                $"Element {target.ElementId} belongs to Model Group '{target.GroupName ?? gid.ToString()}' ({gid}). Ungroup explicitly or target a non-grouped element.",
                new
                {
                    elementId = target.ElementId,
                    uniqueId = target.UniqueId,
                    groupId = gid,
                    groupName = target.GroupName,
                    operationType
                });
        }

        // 3. Design Option membership boundary
        if (target.ElementDesignOptionId is long elemOptId && elemOptId > 0 &&
            !IsDesignOptionOperation(operationType) &&
            doc.ActiveDesignOptionId != elemOptId)
        {
            throw new BridgeException(
                "element_in_inactive_design_option",
                $"Element {target.ElementId} belongs to inactive Design Option {elemOptId} (active={doc.ActiveDesignOptionId?.ToString() ?? "Main Model"}). Activate that option explicitly before editing.",
                new
                {
                    elementId = target.ElementId,
                    uniqueId = target.UniqueId,
                    elementDesignOptionId = elemOptId,
                    activeDesignOptionId = doc.ActiveDesignOptionId,
                    operationType
                });
        }

        // 4. Demolished Phase protection
        if (target.DemolishedPhaseId is long demoId && demoId > 0 &&
            !allowDemolishedElement &&
            !IsPhaseAllowedOnDemolishedOperation(operationType))
        {
            throw new BridgeException(
                "element_already_demolished",
                $"Element {target.ElementId} is marked demolished in phase {demoId}. Refusing silent hosting/connection/mutation on a demolished element unless allowDemolishedElement=true is explicitly reviewed.",
                new
                {
                    elementId = target.ElementId,
                    uniqueId = target.UniqueId,
                    createdPhaseId = target.CreatedPhaseId,
                    demolishedPhaseId = demoId,
                    operationType
                });
        }
    }

    public static void ValidateReferencedLink(long linkInstanceId, bool exists, bool isLoaded, string? linkName)
    {
        if (!exists)
            throw new BridgeException("link_not_found", $"Referenced RevitLinkInstance {linkInstanceId} does not exist.", new { linkInstanceId });
        if (!isLoaded)
            throw new BridgeException("link_not_loaded", $"Referenced RevitLinkInstance '{linkName ?? linkInstanceId.ToString()}' ({linkInstanceId}) is unloaded. Load the link before referencing linked geometry or elements.", new { linkInstanceId, linkName });
    }

    public static BlockingModalStatus ClassifyBlockingModal(
        bool uiThreadBusy,
        DateTimeOffset? activeCommandStartedUtc,
        DateTimeOffset? lastLeftOpenUtc,
        string? lastLeftOpenDialogId,
        string? lastLeftOpenRule)
    {
        if (!uiThreadBusy || activeCommandStartedUtc is null || lastLeftOpenUtc is null)
            return new(false, null, null, null);
        // Allow small clock/event ordering tolerance (-250ms) because DialogBoxShowing
        // can fire immediately as a command enters the native UI handler.
        if (lastLeftOpenUtc.Value >= activeCommandStartedUtc.Value.AddMilliseconds(-250))
            return new(true, lastLeftOpenDialogId, lastLeftOpenRule, lastLeftOpenUtc);
        return new(false, null, null, null);
    }
}
