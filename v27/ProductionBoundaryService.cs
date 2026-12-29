using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

/// <summary>
/// Revit API enforcer for P2 production deep-water boundaries:
/// Worksharing checkout/central staleness, Active Design Options, Model Groups,
/// Demolished Phases, and Unloaded Links. Executed at transaction entry BEFORE Start().
/// </summary>
internal static class ProductionBoundaryService
{
    public static DocumentBoundaryState ReadDocumentState(Document doc)
    {
        long? activeOptionId = null;
        string? activeOptionName = null;
        try
        {
            var optId = DesignOption.GetActiveDesignOptionId(doc);
            if (optId != ElementId.InvalidElementId)
            {
                activeOptionId = optId.Value;
                activeOptionName = doc.GetElement(optId)?.Name;
            }
        }
        catch { /* Family documents or restricted contexts do not expose active design options. */ }

        var unloadedLinks = 0;
        if (!doc.IsFamilyDocument)
        {
            unloadedLinks = NativeCollector.Run(doc, _c => _c
                .OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>()
                .Count(l => l.GetLinkDocument() is null));
        }

        return new DocumentBoundaryState(doc.IsWorkshared, activeOptionId, activeOptionName, unloadedLinks);
    }

    public static object ReadContextSummary(Document doc, View? activeView)
    {
        var state = ReadDocumentState(doc);
        var unloadedLinks = doc.IsFamilyDocument
            ? Array.Empty<object>()
            : NativeCollector.Run(doc, _c => _c
                .OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>()
                .Where(l => l.GetLinkDocument() is null)
                .Take(32)
                .Select(l => (object)new { linkInstanceId = l.Id.Value, name = l.Name })
                .ToArray());

        string? activeViewPhaseName = null;
        if (activeView is not null)
        {
            try
            {
                var phaseId = activeView.get_Parameter(BuiltInParameter.VIEW_PHASE)?.AsElementId();
                if (phaseId is not null && phaseId != ElementId.InvalidElementId)
                    activeViewPhaseName = doc.GetElement(phaseId)?.Name;
            }
            catch { }
        }

        return new
        {
            isWorkshared = state.IsWorkshared,
            activeDesignOptionId = state.ActiveDesignOptionId,
            activeDesignOptionName = state.ActiveDesignOptionName,
            unloadedLinkCount = state.UnloadedLinkCount,
            unloadedLinks,
            phaseCount = doc.IsFamilyDocument ? 0 : doc.Phases.Size,
            activeViewPhaseName
        };
    }

    public static void EnforcePreWrite(Document doc, IReadOnlyList<JsonElement> operations, JsonElement confirmParameters)
    {
        if (doc.IsFamilyDocument) return;

        var docState = ReadDocumentState(doc);
        var expectedDesignOptionId = JsonDefaults.Int64(confirmParameters, "expectedDesignOptionId");
        var allDesignOptionOps = operations.Count > 0 &&
            operations.All(op => ProductionBoundaryRules.IsDesignOptionOperation(JsonDefaults.String(op, "operationType")));

        ProductionBoundaryRules.ValidateDocumentContext(docState, expectedDesignOptionId, allDesignOptionOps);

        foreach (var op in operations)
        {
            if (op.ValueKind != JsonValueKind.Object) continue;
            var opType = JsonDefaults.String(op, "operationType");
            var allowDemolished = JsonDefaults.Bool(op, "allowDemolishedElement");

            // 1. Validate explicitly referenced RevitLinkInstances are loaded
            foreach (var linkField in new[] { "linkInstanceId", "wallLinkId", "slabLinkId" })
            {
                if (JsonDefaults.Int64(op, linkField) is long linkId && linkId > 0)
                {
                    var link = doc.GetElement(new ElementId(linkId)) as RevitLinkInstance;
                    ProductionBoundaryRules.ValidateReferencedLink(linkId, link is not null, link?.GetLinkDocument() is not null, link?.Name);
                }
            }

            // 2. Validate directly mutated/hosted existing target elements
            foreach (var targetId in ExtractMutableTargetElementIds(op))
            {
                var el = doc.GetElement(new ElementId(targetId));
                if (el is null || !el.IsValidObject) continue;
                // Only check model/annotative element instances (never ElementTypes, Levels, Views, or Worksets)
                if (el is ElementType or Level or View or Phase or DesignOption or RevitLinkInstance) continue;

                var wsState = ReadWorksharingState(doc, el);
                var groupId = el.GroupId != ElementId.InvalidElementId ? (long?)el.GroupId.Value : null;
                var groupName = groupId is long gid ? doc.GetElement(new ElementId(gid))?.Name : null;
                var elemDesignOptionId = el.DesignOption?.Id is { } optId && optId != ElementId.InvalidElementId ? (long?)optId.Value : null;
                var createdPhaseId = el.CreatedPhaseId != ElementId.InvalidElementId ? (long?)el.CreatedPhaseId.Value : null;
                var demolishedPhaseId = el.DemolishedPhaseId != ElementId.InvalidElementId ? (long?)el.DemolishedPhaseId.Value : null;

                var targetState = new TargetElementBoundaryState(
                    el.Id.Value,
                    el.UniqueId,
                    groupId,
                    groupName,
                    elemDesignOptionId,
                    createdPhaseId,
                    demolishedPhaseId,
                    wsState);

                ProductionBoundaryRules.ValidateTargetElement(targetState, docState, opType, allowDemolished);
            }
        }
    }

    private static WorksharingElementState? ReadWorksharingState(Document doc, Element el)
    {
        if (!doc.IsWorkshared) return null;
        try
        {
            var checkout = WorksharingUtils.GetCheckoutStatus(doc, el.Id);
            var updates = WorksharingUtils.GetModelUpdatesStatus(doc, el.Id);
            string? owner = null;
            if (checkout == CheckoutStatus.OwnedByOtherUser)
            {
                try { owner = WorksharingUtils.GetWorksharingTooltipInfo(doc, el.Id)?.Owner; }
                catch { }
            }
            var stale = updates is ModelUpdatesStatus.UpdatedInCentral or ModelUpdatesStatus.DeletedInCentral;
            return new WorksharingElementState(
                el.Id.Value,
                el.UniqueId,
                OwnedByOtherUser: checkout == CheckoutStatus.OwnedByOtherUser,
                Owner: owner,
                UpdatedOrDeletedInCentral: stale,
                CentralStatus: updates.ToString());
        }
        catch
        {
            return null;
        }
    }

    private static IEnumerable<long> ExtractMutableTargetElementIds(JsonElement op)
    {
        var seen = new HashSet<long>();
        foreach (var key in new[] { "elementId", "hostElementId", "firstElementId", "secondElementId", "wallId", "floorId", "targetFloorId", "toposolidId" })
        {
            if (JsonDefaults.Int64(op, key) is long id && id > 0 && seen.Add(id))
                yield return id;
        }
        foreach (var arrKey in new[] { "elementIds", "targetElementIds" })
        {
            if (op.TryGetProperty(arrKey, out var arr) && arr.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in arr.EnumerateArray())
                    if (item.ValueKind == JsonValueKind.Number && item.TryGetInt64(out var id) && id > 0 && seen.Add(id))
                        yield return id;
            }
        }
    }
}
