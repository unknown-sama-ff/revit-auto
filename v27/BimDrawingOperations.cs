using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;

namespace RevitAutoV27;

internal static class BimDrawingOperations
{
    internal static void Validate(Document doc, JsonElement a, ElementId activeViewId) => _ = Preview(doc, a, activeViewId);
    internal static object Preview(Document doc, JsonElement a, ElementId activeViewId) =>
        Run(doc, S(a, "operationType"), a, false, activeViewId);

    internal static OperationReceipt Execute(Document doc, JsonElement a, ElementId activeViewId)
    {
        var op = S(a, "operationType");
        var evidence = Run(doc, op, a, true, activeViewId);
        var json = JsonSerializer.SerializeToElement(evidence);
        var created = new List<long>();
        var changed = new List<long>();
        switch (op)
        {
            case "duplicate_view":
            case "duplicate_schedule":
                created.Add(json.GetProperty("newId").GetInt64());
                break;
            case "create_revision":
                created.Add(json.GetProperty("elementId").GetInt64());
                break;
            case "tag_elements_batch":
                created.AddRange(json.GetProperty("created").EnumerateArray().Select(t => t.GetProperty("tagId").GetInt64()));
                break;
            case "create_array":
                created.AddRange(json.GetProperty("generated").EnumerateArray().Select(t => t.GetInt64()));
                if (json.GetProperty("arrayId").ValueKind == JsonValueKind.Number) created.Add(json.GetProperty("arrayId").GetInt64());
                break;
            case "batch_rename_elements":
                changed.AddRange(json.GetProperty("targets").EnumerateArray().Where(t => t.GetProperty("before").GetString() != t.GetProperty("after").GetString()).Select(t => t.GetProperty("elementId").GetInt64()));
                break;
            case "align_viewports":
                changed.AddRange(json.GetProperty("targets").EnumerateArray().Select(t => t.GetProperty("elementId").GetInt64()));
                break;
        }
        return new OperationReceipt(created, changed) { Evidence = evidence,
            VerifyBimReadback = () => VerifyFinal(doc, op, a, json) };
    }
    private static void VerifyFinal(Document doc, string operation, JsonElement input, JsonElement result)
    {
        void Match(bool ok)
        {
            if (!ok) throw new BridgeException("bim_post_commit_readback", $"Final native readback differs for {operation}.");
        }
        ElementId RowId(JsonElement row, string key = "elementId") => new(row.GetProperty(key).GetInt64());
        switch (operation)
        {
            case "batch_rename_elements":
                foreach (var row in result.GetProperty("targets").EnumerateArray())
                    Match(doc.GetElement(RowId(row)) is { } e && ReadName(e) == S(row, "after"));
                break;
            case "align_viewports":
                foreach (var row in result.GetProperty("targets").EnumerateArray())
                {
                    var vp = Get<Viewport>(doc, RowId(row));
                    var p = Anchor(vp, S(input, "anchor", "center"));
                    Match(vp.SheetId == I(input, "sheetId") && Math.Abs(Mm(p.X)-D(row,"xMm")) <= 0.1 &&
                        Math.Abs(Mm(p.Y)-D(row,"yMm")) <= 0.1);
                }
                break;
            case "delete_unplaced_views":
            case "wipe_empty_tags":
                foreach (var row in result.GetProperty("targets").EnumerateArray()) Match(doc.GetElement(RowId(row)) is null);
                break;
            case "delete_schedule":
                Match(doc.GetElement(RowId(result)) is null); break;
            case "duplicate_schedule":
            case "duplicate_view":
                var copy = Get<View>(doc, RowId(result, "newId"));
                Match(copy.Name == S(result, "name") &&
                    (operation != "duplicate_schedule" || copy is ViewSchedule) &&
                    (S(result, "mode") != "AsDependent" || copy.GetPrimaryViewId() == RowId(result, "sourceId")));
                break;
            case "create_revision":
                var rev = Get<Revision>(doc, RowId(result));
                Match(rev.Description == S(result,"description") && rev.RevisionDate == S(result,"revisionDate") &&
                    rev.IssuedBy == S(result,"issuedBy") && rev.IssuedTo == S(result,"issuedTo")); break;
            case "tag_elements_batch":
                foreach (var row in result.GetProperty("created").EnumerateArray())
                {
                    var tag = Get<Element>(doc, RowId(row, "tagId"));
                    var targetId = RowId(row, "targetId");
                    Match(tag.OwnerViewId == I(input, "viewId") &&
                        (!input.TryGetProperty("tagTypeId", out _) || tag.GetTypeId() == I(input,"tagTypeId")) &&
                        (tag switch { IndependentTag it => !it.IsOrphaned && it.GetTaggedLocalElementIds().Contains(targetId),
                            RoomTag rt => !rt.IsOrphaned && rt.Room?.Id == targetId, _ => false }));
                }
                break;
            case "create_array":
                if (result.GetProperty("arrayId").ValueKind == JsonValueKind.Number)
                {
                    var array = Get<BaseArray>(doc, RowId(result, "arrayId"));
                    Match(array.NumMembers == N(result, "count") && array.GetCopiedMemberIds().Select(i=>i.Value).ToHashSet()
                        .SetEquals(result.GetProperty("generated").EnumerateArray().Select(i=>i.GetInt64())));
                }
                break;
        }
    }

    private static object Run(Document doc, string op, JsonElement a, bool execute, ElementId activeViewId) => op switch
    {
        "batch_rename_elements" => Rename(doc, a, execute),
        "align_viewports" => Align(doc, a, execute),
        "delete_unplaced_views" => DeleteViews(doc, a, execute, activeViewId),
        "wipe_empty_tags" => WipeTags(doc, a, execute),
        "tag_elements_batch" => Tag(doc, a, execute),
        "duplicate_view" => Duplicate(doc, a, execute, false),
        "duplicate_schedule" => Duplicate(doc, a, execute, true),
        "delete_schedule" => DeleteSchedule(doc, a, execute, activeViewId),
        "create_revision" => RevisionOp(doc, a, execute),
        "create_array" => ArrayOp(doc, a, execute),
        _ => throw new BridgeException("invalid_operation", "Unknown BIM drawing operation.")
    };

    static string S(JsonElement a, string key, string fallback = "") => a.TryGetProperty(key, out var v) ? v.GetString() ?? fallback : fallback;
    static long N(JsonElement a, string key, long fallback = 0) => a.TryGetProperty(key, out var v) ? v.GetInt64() : fallback;
    static double D(JsonElement a, string key) => a.GetProperty(key).GetDouble();
    static ElementId I(JsonElement a, string key) => new(N(a, key));
    static ElementId[] Ids(JsonElement a, string key, bool required = true)
    {
        if (!a.TryGetProperty(key, out var v) && !required) return [];
        var ids = v.EnumerateArray().Select(x => new ElementId(x.GetInt64())).ToArray();
        if ((required && ids.Length == 0) || ids.Length > 500 || ids.Any(i => i.Value <= 0) || ids.Distinct().Count() != ids.Length)
            throw new BridgeException("invalid_operation", $"{key} requires 1–500 distinct positive element IDs.");
        return ids;
    }
    static T Get<T>(Document doc, ElementId id) where T : Element => doc.GetElement(id) as T ?? throw new BridgeException("invalid_operation", $"Element {id.Value} is not a {typeof(T).Name}.");
    static IEnumerable<T> All<T>(Document doc) where T : Element => NativeCollector.Run(doc,_c => _c.OfClass(typeof(T)).Cast<T>().ToList());
    static double Ft(double mm) => UnitUtils.ConvertToInternalUnits(mm, UnitTypeId.Millimeters);
    static double Mm(double ft) => UnitUtils.ConvertFromInternalUnits(ft, UnitTypeId.Millimeters);

    static string Scope(Element e) => e switch
    {
        View => "View",
        Family => "Family:" + e.Category?.Id.Value,
        FamilySymbol s => "Symbol:" + s.Family.Id.Value,
        ElementType => "Type:" + e.GetType().FullName + ":" + e.Category?.Id.Value,
        _ => "Element:" + e.GetType().FullName + ":" + e.Category?.Id.Value
    };
    static bool NativeName(Element e) => e is View or Family or ElementType;
    static string ReadName(Element e) => NativeName(e) ? e.Name : e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() ?? "";
    static void WriteName(Element e, string name)
    {
        if (NativeName(e)) { e.Name = name; return; }
        var mark = e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK);
        if (mark == null || mark.IsReadOnly || mark.StorageType != StorageType.String || !mark.Set(name))
            throw new BridgeException("invalid_operation", $"Element {e.Id.Value} cannot write its instance Mark.");
    }

    static object Rename(Document doc, JsonElement a, bool exec)
    {
        var ids = Ids(a, "elementIds");
        var items = ids.Select(id => Get<Element>(doc, id)).ToArray();
        if (items.Any(e => e is ElementType t && !t.CanBeRenamed || !NativeName(e) && (e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK) is not Parameter mark || mark.IsReadOnly || mark.StorageType != StorageType.String))) throw new BridgeException("invalid_operation", "A target has neither a renameable type/name nor a writable instance Mark.");
        var find = S(a, "find");
        var renumber = a.TryGetProperty("renumber", out var rule);
        if (renumber && (rule.ValueKind != JsonValueKind.Object || rule.EnumerateObject().Select(p=>p.Name).Distinct().Count() != rule.EnumerateObject().Count()
            || rule.EnumerateObject().Any(p=>p.Name is not ("start" or "width"))))
            throw new BridgeException("invalid_operation", "renumber accepts only start and width.");
        if ((renumber && (a.TryGetProperty("find",out _) || a.TryGetProperty("replace",out _))) ||
            (a.TryGetProperty("replace",out _) && string.IsNullOrEmpty(find)))
            throw new BridgeException("invalid_operation", "Use nonempty find for replace, or separate explicit renumbering.");
        long start = renumber ? N(rule, "start", 1) : 0;
        int width = renumber ? checked((int)N(rule, "width", 1)) : 1;
        if (start < 0 || start > int.MaxValue - 500 || width is < 1 or > 12) throw new BridgeException("invalid_operation", "Invalid numbering start or width.");
        var names = items.Select((e, index) =>
        {
            var value = renumber ? (start + index).ToString("D" + width, System.Globalization.CultureInfo.InvariantCulture) :
                find.Length == 0 ? ReadName(e) : ReadName(e).Replace(find, S(a, "replace"), StringComparison.Ordinal);
            value = S(a, "prefix") + value + S(a, "suffix");
            if (string.IsNullOrWhiteSpace(value)) throw new BridgeException("invalid_operation", "Empty target name.");
            return (Element: e, Scope: Scope(e), Before: ReadName(e), After: value);
        }).ToArray();
        var scopes = names.Select(x => x.Scope).ToHashSet(StringComparer.Ordinal);
        var occupied = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        foreach (var scope in scopes) occupied.Add(scope, new(StringComparer.OrdinalIgnoreCase));
        using (var isTypeFilter = new ElementIsElementTypeFilter())
        using (var isNotTypeFilter = new ElementIsElementTypeFilter(true))
        using (var allFilter = new LogicalOrFilter(isTypeFilter, isNotTypeFilter))
        using (var allCollector = new FilteredElementCollector(doc))
        foreach (var e in allCollector.WherePasses(allFilter))
            if (!ids.Contains(e.Id) && occupied.TryGetValue(Scope(e), out var taken)) taken.Add(ReadName(e));
        foreach (var n in names)
            if (!occupied[n.Scope].Add(n.After)) throw new BridgeException("invalid_operation", $"Name conflict: {n.After}");
        if (exec)
        {
            foreach (var n in names.Where(n => n.Before != n.After)) WriteName(n.Element, "revit-auto-" + Guid.NewGuid().ToString("N"));
            foreach (var n in names.Where(n => n.Before != n.After)) WriteName(n.Element, n.After);
            if (names.Any(n => ReadName(n.Element) != n.After)) throw new BridgeException("invalid_operation", "Rename readback mismatch.");
        }
        return new { targets = names.Select(n => new { elementId = n.Element.Id.Value, before = n.Before, after = n.After, field = NativeName(n.Element) ? "Name" : "Mark" }).ToArray() };
    }

    static XYZ Anchor(Viewport v, string anchor)
    {
        if (anchor == "center") return v.GetBoxCenter();
        var box = v.GetBoxOutline();
        if (anchor == "bottom_left") return box.MinimumPoint;
        if (anchor == "top_left") return new XYZ(box.MinimumPoint.X, box.MaximumPoint.Y, 0);
        throw new BridgeException("invalid_operation", "Unknown viewport anchor.");
    }
    static object Align(Document doc, JsonElement a, bool exec)
    {
        var sheetId = Get<ViewSheet>(doc, I(a, "sheetId")).Id;
        var vps = Ids(a, "viewportIds").Select(i => Get<Viewport>(doc, i)).ToArray();
        var anchor = S(a, "anchor", "center");
        var axis = S(a, "axis", "both");
        if (axis is not ("x" or "y" or "both")) throw new BridgeException("invalid_operation", "Unknown alignment axis.");
        if (vps.Any(v => v.SheetId != sheetId || v.Pinned)) throw new BridgeException("invalid_operation", "All target viewports must be unpinned and on the selected sheet.");
        var reference = a.TryGetProperty("referenceViewportId", out _) ? Get<Viewport>(doc, I(a, "referenceViewportId")) : null;
        if (reference != null && (a.TryGetProperty("targetXmm",out _) || a.TryGetProperty("targetYmm",out _)))
            throw new BridgeException("invalid_operation", "Choose either a reference viewport or explicit coordinates.");
        if (reference != null && reference.SheetId != sheetId) throw new BridgeException("invalid_operation", "Reference viewport on a different sheet.");
        XYZ target = reference == null ? new XYZ(axis != "y" ? Ft(D(a,"targetXmm")) : 0, axis != "x" ? Ft(D(a,"targetYmm")) : 0, 0) : Anchor(reference, anchor);
        var moves = vps.Select(v =>
        {
            var p = Anchor(v, anchor);
            var end = new XYZ(axis == "y" ? p.X : target.X, axis == "x" ? p.Y : target.Y, p.Z);
            return (V: v, P: p, End: end);
        }).ToArray();
        if (exec)
        {
            foreach (var m in moves) m.V.SetBoxCenter(m.V.GetBoxCenter() + (m.End - m.P));
            doc.Regenerate();
            if (moves.Any(m => Mm(Anchor(m.V, anchor).DistanceTo(m.End)) > 0.1)) throw new BridgeException("invalid_operation", "Viewport alignment readback mismatch.");
        }
        return new { targets = moves.Select(m => new { elementId = m.V.Id.Value, beforeXmm = Mm(m.P.X), beforeYmm = Mm(m.P.Y), xMm = Mm(m.End.X), yMm = Mm(m.End.Y) }).ToArray() };
    }

    static void DeleteExact(Document doc, ElementId[] ids)
    {
        if (ids.Length == 0) return;
        if (!doc.Delete(ids).ToHashSet().SetEquals(ids) || ids.Any(id => doc.GetElement(id) != null))
            throw new BridgeException("invalid_operation", "Deletion would remove an unapproved dependent element or did not remove all targets.");
    }
    static object DeleteViews(Document doc, JsonElement a, bool exec, ElementId active)
    {
        var ids = Ids(a, "viewIds");
        var white = Ids(a, "whitelistViewIds", false).ToHashSet();
        var placed = All<Viewport>(doc).Select(x => x.ViewId).ToHashSet();
        var targets = ids.Select(id => Get<View>(doc, id)).ToArray();
        if (targets.Any(v => v.IsTemplate || v.Id == active || white.Contains(v.Id) || placed.Contains(v.Id) ||
            v is ViewSheet or ViewSchedule || v.ViewType is ViewType.ProjectBrowser or ViewType.SystemBrowser or ViewType.Internal || v.GetPrimaryViewId() != ElementId.InvalidElementId || v.GetDependentViewIds().Count > 0))
            throw new BridgeException("invalid_operation", "A selected view is protected, placed, dependent, schedule, or sheet.");
        var rows = targets.Select(v => new { elementId = v.Id.Value, name = v.Name }).ToArray();
        if (exec) DeleteExact(doc, ids);
        return new { targets = rows };
    }
    static object WipeTags(Document doc, JsonElement a, bool exec)
    {
        var ids = Ids(a, "tagIds");
        var tags = ids.Select(id => Get<Element>(doc, id)).Select(e => (Id: e.Id.Value, Reason: e switch
        {
            IndependentTag t when t.IsOrphaned => "orphaned",
            IndependentTag t when string.IsNullOrWhiteSpace(t.TagText) => "empty",
            RoomTag t when t.IsOrphaned => "orphaned",
            RoomTag t when string.IsNullOrWhiteSpace(t.TagText) => "empty",
            _ => throw new BridgeException("invalid_operation", $"Element {e.Id.Value} is not a verified empty or orphaned tag.")
        })).ToArray();
        if (exec) DeleteExact(doc, ids);
        return new { targets = tags.Select(t => new { elementId = t.Id, reason = t.Reason }).ToArray() };
    }

    static object Tag(Document doc, JsonElement a, bool exec)
    {
        var view = Get<View>(doc, I(a, "viewId"));
        if (view.IsTemplate) throw new BridgeException("invalid_operation", "Cannot tag in a view template.");
        using var visible = new FilteredElementCollector(doc, view.Id).WhereElementIsNotElementType();
        var category = S(a, "category");
        if (category.Length > 0)
        {
            if (!Enum.TryParse<BuiltInCategory>(category, false, out var c) || !Enum.IsDefined(c))
                throw new BridgeException("invalid_operation", "Unknown built-in category.");
            visible.OfCategory(c);
        }
        else if (!a.TryGetProperty("elementIds", out _)) throw new BridgeException("invalid_operation", "Specify elementIds or category.");
        var existing = visible.ToElementIds().ToHashSet();
        var targets = a.TryGetProperty("elementIds", out _) ? Ids(a, "elementIds") : existing.OrderBy(i => i.Value).ToArray();
        if (targets.Length > 500 || targets.Any(i => !existing.Contains(i)))
            throw new BridgeException("invalid_operation", "At most 500 targets in the specified view/category are permitted.");
        var marked = All<IndependentTag>(doc).Where(t => t.OwnerViewId == view.Id && !t.IsOrphaned)
            .SelectMany(t => t.GetTaggedLocalElementIds()).ToHashSet();
        using (var _fec = new FilteredElementCollector(doc, view.Id))
        foreach (var t in _fec.OfCategory(BuiltInCategory.OST_RoomTags).OfType<RoomTag>())
            if (!t.IsOrphaned && t.Room is Room room) marked.Add(room.Id);
        var tagType = a.TryGetProperty("tagTypeId", out _) ? Get<FamilySymbol>(doc, I(a, "tagTypeId")) : null;
        var added = new List<object>();
        var candidates = targets.Where(i => !marked.Contains(i)).Select(i =>
        {
            var e = Get<Element>(doc, i);
            XYZ? point = (e.Location as LocationPoint)?.Point ?? (e.Location as LocationCurve)?.Curve.Evaluate(0.5, true);
            var b = e.get_BoundingBox(view);
            if (point == null && b != null) point = b.Transform.OfPoint((b.Min + b.Max) / 2);
            return (Element: e, Point: point ?? throw new BridgeException("invalid_operation", $"No stable tag point for {i.Value}."));
        }).ToArray();
        if (exec)
        {
            foreach (var (element, p) in candidates)
            {
                Element? created;
                if (element is Room)
                {
                    var tag = doc.Create.NewRoomTag(new LinkElementId(element.Id), new UV(p.X, p.Y), view.Id);
                    if (tag is null) throw new BridgeException("invalid_operation", "Room tag creation failed.");
                    if (tagType != null) tag.ChangeTypeId(tagType.Id);
                    if (tag.Room?.Id != element.Id || tag.IsOrphaned) throw new BridgeException("invalid_operation", "Room tag readback mismatch.");
                    created = tag;
                }
                else
                {
                    var tag = tagType == null
                        ? IndependentTag.Create(doc, view.Id, new Reference(element), false, TagMode.TM_ADDBY_CATEGORY, TagOrientation.Horizontal, p)
                        : IndependentTag.Create(doc, tagType.Id, view.Id, new Reference(element), false, TagOrientation.Horizontal, p);
                    if (!tag.GetTaggedLocalElementIds().Contains(element.Id)) throw new BridgeException("invalid_operation", "Tag target readback mismatch.");
                    created = tag;
                }
                if (created.OwnerViewId != view.Id || (tagType != null && created.GetTypeId() != tagType.Id))
                    throw new BridgeException("invalid_operation", "Tag owner or type readback mismatch.");
                added.Add(new { targetId = element.Id.Value, tagId = created.Id.Value });
            }
        }
        return new { viewId = view.Id.Value, tagTypeId = tagType?.Id.Value,
            plannedElementIds = candidates.Select(t => t.Element.Id.Value).ToArray(),
            locations = candidates.Select(t => new { elementId = t.Element.Id.Value, xMm = Mm(t.Point.X), yMm = Mm(t.Point.Y), zMm = Mm(t.Point.Z) }).ToArray(),
            skippedElementIds = targets.Where(marked.Contains).Select(i => i.Value).ToArray(), created = added };
    }
    static object Duplicate(Document doc, JsonElement a, bool exec, bool schedule)
    {
        var v = Get<View>(doc, I(a, schedule ? "scheduleId" : "viewId"));
        if (schedule != (v is ViewSchedule) || v.IsTemplate)
            throw new BridgeException("invalid_operation", "Invalid source view.");
        var opt = S(a, "mode", "Duplicate") switch
        {
            "Duplicate" => ViewDuplicateOption.Duplicate,
            "WithDetailing" when !schedule => ViewDuplicateOption.WithDetailing,
            "AsDependent" when !schedule => ViewDuplicateOption.AsDependent,
            _ => throw new BridgeException("invalid_operation", "Unknown duplication mode.")
        };
        var name = S(a, "name");
        if (string.IsNullOrWhiteSpace(name) || All<View>(doc).Any(x => string.Equals(x.Name, name, StringComparison.OrdinalIgnoreCase)))
            throw new BridgeException("invalid_operation", "Empty or duplicate view name.");
        if (!v.CanViewBeDuplicated(opt)) throw new BridgeException("invalid_operation", "The selected view cannot be duplicated in this mode.");
        long? newId = null;
        if (exec)
        {
            var copy = Get<View>(doc, v.Duplicate(opt));
            copy.Name = name;
            if (copy.Name != name || (copy is ViewSchedule) != schedule ||
                (opt == ViewDuplicateOption.AsDependent && copy.GetPrimaryViewId() != v.Id))
                throw new BridgeException("invalid_operation", "Duplicate view readback mismatch.");
            newId = copy.Id.Value;
        }
        return new { sourceId = v.Id.Value, name, mode = opt.ToString(), newId };
    }
    static object DeleteSchedule(Document doc, JsonElement a, bool exec, ElementId active)
    {
        var schedule = Get<ViewSchedule>(doc, I(a, "scheduleId"));
        if (schedule.IsTemplate || schedule.IsInternalKeynoteSchedule || schedule.IsTitleblockRevisionSchedule || schedule.Id == active ||
            All<ScheduleSheetInstance>(doc).Any(i => i.ScheduleId == schedule.Id))
            throw new BridgeException("invalid_operation", "Cannot delete active, template, or placed schedule.");
        var receipt = new { elementId = schedule.Id.Value, name = schedule.Name };
        if (exec) DeleteExact(doc, [schedule.Id]);
        return receipt;
    }

    static object RevisionOp(Document doc, JsonElement a, bool exec)
    {
        var description = S(a, "description");
        if (string.IsNullOrWhiteSpace(description)) throw new BridgeException("invalid_operation", "Revision description is required.");
        var revisionDate = S(a, "revisionDate");
        var issuedBy = S(a, "issuedBy");
        var issuedTo = S(a, "issuedTo");
        long? elementId = null;
        if (exec)
        {
            var r = Revision.Create(doc);
            r.Description = description;
            r.RevisionDate = revisionDate;
            r.IssuedBy = issuedBy;
            r.IssuedTo = issuedTo;
            if (r.Description != description || r.RevisionDate != revisionDate || r.IssuedBy != issuedBy || r.IssuedTo != issuedTo)
                throw new BridgeException("invalid_operation", "Revision readback mismatch.");
            elementId = r.Id.Value;
        }
        return new { elementId, description, revisionDate, issuedBy, issuedTo };
    }

    static XYZ Vector(JsonElement a, string key, bool mm)
    {
        var v = a.GetProperty(key).EnumerateArray().Select(x => x.GetDouble()).ToArray();
        if (v.Length != 3 || v.Any(x => !double.IsFinite(x))) throw new BridgeException("invalid_operation", $"{key} requires a finite 3D vector.");
        return new XYZ(mm ? Ft(v[0]) : v[0], mm ? Ft(v[1]) : v[1], mm ? Ft(v[2]) : v[2]);
    }
    static object ArrayOp(Document doc, JsonElement a, bool exec)
    {
        var view = Get<View>(doc, I(a, "viewId"));
        var element = Get<Element>(doc, I(a, "elementId"));
        var count = checked((int)N(a, "count"));
        if (count is < 2 or > 200 || view.IsTemplate || element.Pinned)
            throw new BridgeException("invalid_operation", "Array requires 2–200 copies, a usable view and an unpinned element.");
        var mode = S(a, "mode");
        var grouped = a.TryGetProperty("grouped", out var b) && b.GetBoolean();
        var total = a.TryGetProperty("total", out b) && b.GetBoolean();
        var anchor = total ? ArrayAnchorMember.Last : ArrayAnchorMember.Second;
        var delta = XYZ.Zero;
        Line? axis = null;
        double angle = 0;
        if (mode == "linear")
        {
            delta = Vector(a, "vectorMm", true);
            if (delta.GetLength() <= Ft(0.1)) throw new BridgeException("invalid_operation", "Array vector is too short.");
        }
        else if (mode == "radial")
        {
            if (grouped && !doc.IsFamilyDocument && count < 3) throw new BridgeException("invalid_operation", "Associated radial arrays in projects require at least 3 members.");
            var c = Vector(a, "centerMm", true);
            var direction = a.TryGetProperty("axis", out _) ? Vector(a, "axis", false) : view.ViewDirection;
            angle = D(a, "angleDegrees") * Math.PI / 180;
            if (direction.GetLength() < 1e-9 || !double.IsFinite(angle) || Math.Abs(angle) < 1e-9 ||
                (total ? Math.Abs(angle) : Math.Abs(angle) * (count - 1)) >= 2 * Math.PI)
                throw new BridgeException("invalid_operation", "Invalid radial direction or span (must be less than 360 degrees).");
            axis = Line.CreateUnbound(c, direction.Normalize());
        }
        else throw new BridgeException("invalid_operation", "Unknown array mode.");
        var generated = new List<long>();
        long? arrayId = null;
        if (exec)
        {
            if (grouped)
            {
                BaseArray array = mode == "linear"
                    ? LinearArray.Create(doc, view, element.Id, count, delta, anchor)
                    : RadialArray.Create(doc, view, element.Id, count, axis!, angle, anchor);
                if (array.NumMembers != count) throw new BridgeException("readback_mismatch", "Native array member count differs from plan.");
                arrayId = array.Id.Value;
                generated.AddRange(array.GetCopiedMemberIds().Select(i => i.Value));
            }
            else
            {
                var ids = mode == "linear"
                    ? LinearArray.ArrayElementsWithoutAssociation(doc, view, new[] { element.Id }, count, delta, anchor)
                    : RadialArray.ArrayElementsWithoutAssociation(doc, view, new[] { element.Id }, count, axis!, angle, anchor);
                generated.AddRange(ids.Select(i => i.Value));
            }
            if (generated.Distinct().Count() != count - 1 || generated.Any(id => id == element.Id.Value || doc.GetElement(new ElementId(id)) == null))
                throw new BridgeException("invalid_operation", "Array generated-element readback mismatch.");
        }
        return new { sourceId = element.Id.Value, viewId = view.Id.Value, count, mode, grouped, total,
            vectorMm = mode == "linear" ? new[] { Mm(delta.X), Mm(delta.Y), Mm(delta.Z) } : null,
            angleDegrees = mode == "radial" ? angle * 180 / Math.PI : (double?)null,
            arrayId, generated };
    }
}




