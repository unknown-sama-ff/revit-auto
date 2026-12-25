using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class WorksharedAndValidateService
{
    public static object ValidateIds(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var inputs = WorksharedAndValidateRules.ParseValidateIds(parameters);

        var rows = new List<WorksharedAndValidateRules.IdValidationRow>(inputs.Length);
        foreach (var item in inputs)
        {
            var holder = doc.GetElement(new ElementId(item.ElementId));
            string? bicName = null;
            if (holder?.Category is { } cat)
            {
                try
                {
                    var bic = (BuiltInCategory)cat.Id.Value;
                    if (Enum.IsDefined(typeof(BuiltInCategory), bic)) bicName = bic.ToString();
                }
                catch { /* custom category */ }
            }

            long? relocatedId = null;
            if (!string.IsNullOrEmpty(item.ExpectedUniqueId))
            {
                var byUid = doc.GetElement(item.ExpectedUniqueId);
                if (byUid is { IsValidObject: true })
                    relocatedId = byUid.Id.Value;
            }

            rows.Add(WorksharedAndValidateRules.EvaluateIdCheck(
                item,
                holder is { IsValidObject: true },
                holder?.UniqueId,
                holder?.Category?.Name,
                bicName,
                relocatedId));
        }

        return new
        {
            feature = WorksharedAndValidateRules.Feature,
            readOnly = true,
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            isWorkshared = doc.IsWorkshared,
            checkedCount = rows.Count,
            identifiedCount = rows.Count(r => r.Identifies),
            rows
        };
    }

    public static object RelinquishBorrowed(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        if (!doc.IsWorkshared)
            throw new BridgeException("not_workshared", "Active document is not workshared; nothing to relinquish.");

        var dryRun = !parameters.TryGetProperty("dryRun", out var dProp) || dProp.ValueKind != JsonValueKind.False;
        if (dryRun)
        {
            return new
            {
                feature = WorksharedAndValidateRules.Feature,
                dryRun = true,
                documentIdentity = RevitCommandRouter.Identity(doc),
                documentRevision = RevitCommandRouter.Revision(doc),
                isWorkshared = true,
                action = "RelinquishOwnership(UserWorksets=true, CheckedOutElements=true)",
                note = "Rehearsal only. Repeat with dryRun=false after explicit operator approval to relinquish current user loans without syncing."
            };
        }

        using var opts = new RelinquishOptions(false)
        {
            UserWorksets = true,
            CheckedOutElements = true,
            StandardWorksets = false,
            ViewWorksets = false,
            FamilyWorksets = false
        };
        using var transOpts = new TransactWithCentralOptions();
        var result = WorksharingUtils.RelinquishOwnership(doc, opts, transOpts);
        return new
        {
            feature = WorksharedAndValidateRules.Feature,
            dryRun = false,
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            relinquishedWorksets = result.GetRelinquishedWorksets().Count,
            relinquishedElements = result.GetRelinquishedElements().Count
        };
    }

    public static void ValidateExtended(Document doc, JsonElement op, string kind)
    {
        WorksharedAndValidateRules.ValidateExtendedOp(kind, op);
        switch (kind)
        {
            case "grade_toposolid_around_floors":
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "toposolidId")!.Value)) is not Toposolid)
                    throw new BridgeException("element_not_found", "Toposolid not found.");
                foreach (var f in JsonDefaults.Array(op, "floorIds"))
                    if (doc.GetElement(new ElementId(f.GetInt64())) is not Floor)
                        throw new BridgeException("element_not_found", $"Floor {f.GetInt64()} not found.");
                break;
            case "copy_slab_elevations":
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "sourceFloorId")!.Value)) is not Floor)
                    throw new BridgeException("element_not_found", "Source floor not found.");
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "targetFloorId")!.Value)) is not Floor)
                    throw new BridgeException("element_not_found", "Target floor not found.");
                break;
            case "ungroup_and_mark":
                foreach (var g in JsonDefaults.Array(op, "groupIds"))
                    if (doc.GetElement(new ElementId(g.GetInt64())) is not Group)
                        throw new BridgeException("element_not_found", $"Group {g.GetInt64()} not found.");
                break;
            case "regroup_by_param":
                foreach (var e in JsonDefaults.Array(op, "elementIds"))
                    if (doc.GetElement(new ElementId(e.GetInt64())) is null)
                        throw new BridgeException("element_not_found", $"Element {e.GetInt64()} not found.");
                break;
        }
    }

    public static OperationReceipt ExecuteExtended(Document doc, JsonElement op, string kind)
    {
        return kind switch
        {
            "grade_toposolid_around_floors" => ExecuteGradeToposolid(doc, op),
            "copy_slab_elevations" => ExecuteCopySlabElevations(doc, op),
            "ungroup_and_mark" => ExecuteUngroupAndMark(doc, op),
            "regroup_by_param" => ExecuteRegroupByParam(doc, op),
            _ => throw new BridgeException("invalid_operation", $"Unsupported extended op '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteGradeToposolid(Document doc, JsonElement op)
    {
        var topo = (Toposolid)doc.GetElement(new ElementId(JsonDefaults.Int64(op, "toposolidId")!.Value))!;
        var editor = topo.GetSlabShapeEditor();
        if (!editor.IsEnabled) editor.Enable();

        var addedPoints = 0;
        foreach (var fEl in JsonDefaults.Array(op, "floorIds"))
        {
            var floor = (Floor)doc.GetElement(new ElementId(fEl.GetInt64()))!;
            var bb = floor.get_BoundingBox(null);
            if (bb is null) continue;
            var z = bb.Max.Z;
            var corners = new[]
            {
                new XYZ(bb.Min.X, bb.Min.Y, z),
                new XYZ(bb.Max.X, bb.Min.Y, z),
                new XYZ(bb.Max.X, bb.Max.Y, z),
                new XYZ(bb.Min.X, bb.Max.Y, z)
            };
            foreach (var pt in corners)
            {
                try { editor.AddPoint(pt); addedPoints++; }
                catch { /* Point outside toposolid boundary */ }
            }
        }
        doc.Regenerate();
        return new OperationReceipt([], [topo.Id.Value])
        {
            Evidence = new { toposolidId = topo.Id.Value, gradedControlPointsAdded = addedPoints }
        };
    }

    private static OperationReceipt ExecuteCopySlabElevations(Document doc, JsonElement op)
    {
        var src = (Floor)doc.GetElement(new ElementId(JsonDefaults.Int64(op, "sourceFloorId")!.Value))!;
        var dst = (Floor)doc.GetElement(new ElementId(JsonDefaults.Int64(op, "targetFloorId")!.Value))!;
        var srcEditor = src.GetSlabShapeEditor();
        var dstEditor = dst.GetSlabShapeEditor();
        if (!dstEditor.IsEnabled) dstEditor.Enable();

        var copied = 0;
        foreach (SlabShapeVertex v in srcEditor.SlabShapeVertices)
        {
            try { dstEditor.AddPoint(v.Position); copied++; }
            catch { /* Vertex outside target boundary */ }
        }
        doc.Regenerate();
        return new OperationReceipt([], [dst.Id.Value])
        {
            Evidence = new { sourceFloorId = src.Id.Value, targetFloorId = dst.Id.Value, copiedVertices = copied }
        };
    }

    private static OperationReceipt ExecuteUngroupAndMark(Document doc, JsonElement op)
    {
        var markParam = JsonDefaults.String(op, "markParameter") ?? "Comments";
        var ungroupedMembers = new List<long>();
        var deletedGroups = new List<long>();

        foreach (var gEl in JsonDefaults.Array(op, "groupIds"))
        {
            var group = (Group)doc.GetElement(new ElementId(gEl.GetInt64()))!;
            var groupName = group.GroupType?.Name ?? group.Name;
            var memberIds = group.UngroupMembers();
            deletedGroups.Add(group.Id.Value);
            foreach (var mid in memberIds)
            {
                var el = doc.GetElement(mid);
                if (el is null) continue;
                var p = el.LookupParameter(markParam);
                if (p is { IsReadOnly: false, StorageType: StorageType.String })
                    p.Set(groupName);
                ungroupedMembers.Add(mid.Value);
            }
        }
        doc.Regenerate();
        return new OperationReceipt([], ungroupedMembers)
        {
            Evidence = new { ungroupedGroupCount = deletedGroups.Count, markedMemberCount = ungroupedMembers.Count, markParameter = markParam }
        };
    }

    private static OperationReceipt ExecuteRegroupByParam(Document doc, JsonElement op)
    {
        var paramName = JsonDefaults.String(op, "parameter")!;
        var prefix = JsonDefaults.String(op, "groupNamePrefix") ?? "RG_";
        var buckets = new Dictionary<string, List<ElementId>>(StringComparer.Ordinal);

        foreach (var idEl in JsonDefaults.Array(op, "elementIds"))
        {
            var eid = new ElementId(idEl.GetInt64());
            var el = doc.GetElement(eid);
            if (el is null) continue;
            var p = el.LookupParameter(paramName);
            var key = p?.StorageType switch
            {
                StorageType.String => p.AsString(),
                StorageType.Integer => p.AsInteger().ToString(),
                StorageType.Double => p.AsValueString(),
                _ => null
            };
            if (string.IsNullOrWhiteSpace(key)) continue;
            if (!buckets.TryGetValue(key.Trim(), out var list)) buckets[key.Trim()] = list = [];
            list.Add(eid);
        }

        var createdGroups = new List<long>();
        foreach (var (key, ids) in buckets)
        {
            if (ids.Count == 0) continue;
            var grp = doc.Create.NewGroup(ids);
            try { grp.GroupType.Name = prefix + key; } catch { /* name collision fallback keeps Revit default */ }
            createdGroups.Add(grp.Id.Value);
        }
        doc.Regenerate();
        return new OperationReceipt(createdGroups, [])
        {
            Evidence = new { parameter = paramName, groupCount = createdGroups.Count, groupIds = createdGroups }
        };
    }
}
