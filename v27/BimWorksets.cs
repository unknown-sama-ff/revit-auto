using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class BimWorksets
{
    public static (bool IsWorkshared, int? ActiveWorksetId, object[] Worksets) Read(Document? doc)
    {
        if (doc?.IsWorkshared != true) return (false, null, []);
        var active = doc.GetWorksetTable().GetActiveWorksetId().IntegerValue;
        return (true, active, new FilteredWorksetCollector(doc).OfKind(WorksetKind.UserWorkset)
            .OrderBy(w => w.Id.IntegerValue)
            .Select(w => (object)new { id = w.Id.IntegerValue, name = w.Name, isOpen = w.IsOpen,
                isActive = w.Id.IntegerValue == active }).ToArray());
    }

    public static object Preview(Document doc, string kind, JsonElement op) => Review(doc, kind, op);

    public static OperationReceipt Execute(Document doc, string kind, JsonElement op)
    {
        var reviewed = Review(doc, kind, op);
        var table = doc.GetWorksetTable();
        var changed = new List<long>();
        int? resultId = reviewed.worksetId;
        string? nameAfter = reviewed.newName;
        var existedBefore = reviewed.oldName;
        if (kind == "create_workset")
            resultId = Workset.Create(doc, reviewed.newName!).Id.IntegerValue;

        var id = new WorksetId(resultId!.Value);
        switch (kind)
        {
            case "rename_workset":
                if (existedBefore != nameAfter) WorksetTable.RenameWorkset(doc, id, nameAfter!);
                break;
            case "set_active_workset":
                if (reviewed.activeBefore != resultId) table.SetActiveWorksetId(id);
                if (table.GetActiveWorksetId().IntegerValue != resultId) throw Failed();
                nameAfter = table.GetWorkset(id).Name;
                break;
            case "set_element_workset":
                foreach (var row in reviewed.elements)
                {
                    var element = doc.GetElement(new ElementId(row.elementId));
                    if (row.beforeWorksetId == resultId) continue;
                    if (!element.get_Parameter(BuiltInParameter.ELEM_PARTITION_PARAM).Set(resultId.Value))
                        throw Failed();
                    changed.Add(row.elementId);
                }
                if (changed.Count > 0) doc.Regenerate();
                foreach (var row in reviewed.elements)
                    if (doc.GetElement(new ElementId(row.elementId))?.WorksetId.IntegerValue != resultId) throw Failed();
                nameAfter = table.GetWorkset(id).Name;
                break;
            case "delete_workset":
                // Revit is instructed to move to the active workset rather than delete any member.
                using (var settings = new DeleteWorksetSettings(DeleteWorksetOption.MoveElementsToWorkset, table.GetActiveWorksetId()))
                    WorksetTable.DeleteWorkset(doc, id, settings);
                if (Find(doc, resultId.Value) != null) throw Failed();
                break;
        }
        if ((kind is "create_workset" or "rename_workset") && Find(doc, resultId.Value)?.Name != nameAfter)
            throw Failed();
        return new OperationReceipt([], changed)
        {
            VerifyBimReadback = () =>
            {
                if (kind == "delete_workset" ? Find(doc, id.IntegerValue) != null
                    : kind == "set_active_workset" ? table.GetActiveWorksetId().IntegerValue != id.IntegerValue
                    : kind == "set_element_workset" ? reviewed.elements.Any(r => doc.GetElement(new ElementId(r.elementId))?.WorksetId.IntegerValue != id.IntegerValue)
                    : Find(doc, id.IntegerValue)?.Name != nameAfter) throw Failed();
            },
            Evidence = new { kind, worksetId = resultId, oldName = existedBefore, nameAfter,
                reviewed.activeBefore, activeAfter = table.GetActiveWorksetId().IntegerValue,
                elements = reviewed.elements.Select(e => new { e.elementId, e.beforeWorksetId, afterWorksetId = resultId }).ToArray(),
                removed = kind == "delete_workset", nativeReadbackVerified = true, persistenceVerified = false }
        };
    }

    private sealed record Row(long elementId, int beforeWorksetId);
    private sealed record ReviewReceipt(string kind, int? worksetId, string? oldName, string? newName,
        int activeBefore, Row[] elements);

    private static Workset? Find(Document doc, int id) =>
        new FilteredWorksetCollector(doc).OfKind(WorksetKind.UserWorkset)
            .FirstOrDefault(w => w.Id.IntegerValue == id);

    private static ReviewReceipt Review(Document doc, string kind, JsonElement op)
    {
        if (!doc.IsWorkshared)
            throw new BridgeException("document_not_workshared", "This operation requires an already workshared project.");
        var table = doc.GetWorksetTable();
        var active = table.GetActiveWorksetId().IntegerValue;
        Workset? workset = null;
        int? id = null;
        string? proposed = null;
        if (kind != "create_workset")
        {
            id = BimWorksetsRules.WorksetId(op);
            workset = Find(doc, id.Value) ??
                throw new BridgeException("invalid_workset", "The reviewed ID must identify a user workset in this document.");
        }
        if (kind is "create_workset" or "rename_workset")
        {
            proposed = BimWorksetsRules.Name(op);
            if (workset?.Name != proposed && !WorksetTable.IsWorksetNameUnique(doc, proposed))
                throw new BridgeException("duplicate_workset_name", "The requested workset name is already used.");
        }

        Row[] rows = [];
        switch (kind)
        {
            case "delete_workset":
                if (id == active || !workset!.IsOpen)
                    throw new BridgeException("workset_delete_protected", "The active or a closed workset cannot be deleted.");
                using (var wsFilter = new ElementWorksetFilter(workset.Id))
                if (NativeCollector.Run(doc, _c => _c.WherePasses(wsFilter).FirstElementId()) != ElementId.InvalidElementId)
                    throw new BridgeException("workset_not_empty", "Only an empty user workset may be deleted.");
                using (var settings = new DeleteWorksetSettings(DeleteWorksetOption.MoveElementsToWorkset, table.GetActiveWorksetId()))
                    if (!WorksetTable.CanDeleteWorkset(doc, workset.Id, settings))
                        throw new BridgeException("workset_delete_not_available", "Revit cannot delete this workset with current ownership and settings. No ownership checkout was attempted.");
                break;
            case "set_active_workset":
            case "set_element_workset":
                if (!workset!.IsOpen)
                    throw new BridgeException("workset_closed", "The target workset must be open.");
                if (kind == "set_active_workset") break;
                rows = BimWorksetsRules.ElementIds(op).Select(elementId =>
                {
                    var element = doc.GetElement(new ElementId(elementId)) ??
                        throw new BridgeException("element_not_found", "A reviewed workset target is missing.", new { elementId });
                    var before = element.WorksetId.IntegerValue;
                    var p = element.get_Parameter(BuiltInParameter.ELEM_PARTITION_PARAM);
                    if (element is ElementType || (before != id && (p == null || p.IsReadOnly || p.StorageType != StorageType.Integer)))
                        throw new BridgeException("element_workset_not_writable", "The specified target does not have a writable instance workset.", new { elementId });
                    return new Row(elementId, before);
                }).ToArray();
                break;
        }
        return new ReviewReceipt(kind, id, workset?.Name, proposed, active, rows);
    }

    private static BridgeException Failed() =>
        new("workset_readback_mismatch", "Revit did not return the approved workset result.");
}
