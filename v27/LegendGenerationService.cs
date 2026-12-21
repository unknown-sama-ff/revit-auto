using System.Text.Json;
using Autodesk.Revit.DB;
using Request = RevitAutoV27.LegendGenerationRules.Request;

namespace RevitAutoV27;

// The router owns the transaction and outer rollback group. This service never
// activates a view, searches for an arbitrary sample, or creates family types.
internal sealed class LegendGenerationService
{
    private sealed record Inputs(View Source, Element Template, Request Request);
    private sealed record SourceStamp(string UniqueId, Guid Version, string Name, int Scale, long TemplateType,
        long Direction, double CenterX, double CenterY, string OwnedVersions);
    private sealed record Cell(long ComponentId, long? LabelId, string Label, XYZ Target);
    private sealed record Result(Document Doc, Request Request, SourceStamp Source, long ViewId, Cell[] Cells);
    private readonly List<Result> completed = [];

    private static BridgeException Invalid(string message) => new("invalid_family_legend", message);
    private static bool Component(Element? element) =>
        element?.Category?.Id.Value == (long)BuiltInCategory.OST_LegendComponents && element is not ElementType;

    private static View Legend(Document doc, long id) =>
        doc.GetElement(new ElementId(id)) is View { IsTemplate: false, ViewType: ViewType.Legend } view
            ? view : throw Invalid("An existing non-template legend view is required.");

    private static Element Sample(Document doc, View view, long id)
    {
        var element = doc.GetElement(new ElementId(id));
        if (element == null || !Component(element) || element.OwnerViewId != view.Id ||
            element.GroupId != ElementId.InvalidElementId || element.IsHidden(view))
            throw Invalid("Expected a visible, ungrouped LegendComponent owned by the specified legend.");
        return element;
    }

    private static Parameter Binding(Element element) =>
        element.get_Parameter(BuiltInParameter.LEGEND_COMPONENT) is { StorageType: StorageType.ElementId } p
            ? p : throw Invalid("The legend component has no native type binding.");

    private static long Direction(Element component, int? requested = null)
    {
        var p = component.get_Parameter(BuiltInParameter.LEGEND_COMPONENT_VIEW)
            ?? throw Invalid("The sample does not expose a native view direction.");
        long Read() => p.StorageType switch
        {
            StorageType.Integer => p.AsInteger(),
            StorageType.ElementId => p.AsElementId().Value,
            _ => throw Invalid("Unsupported legend view direction storage.")
        };
        if (requested is int code && Read() != code)
        {
            if (p.IsReadOnly || !(p.StorageType == StorageType.Integer ? p.Set(code) : p.Set(new ElementId((long)code))) ||
                Read() != code)
                throw Invalid("The selected family type cannot use the requested legend direction.");
        }
        return Read();
    }

    private static ElementType TargetType(Document doc, long id) =>
        doc.GetElement(new ElementId(id)) is ElementType { Category.CategoryType: CategoryType.Model } type
            ? type : throw Invalid("Use existing model family or system type ids.");

    private static Inputs Resolve(Document doc, JsonElement op)
    {
        var request = LegendGenerationRules.Parse(op);
        var source = Legend(doc, request.SourceLegendViewId);
        if (doc.IsReadOnly || doc.IsLinked || doc.IsFamilyDocument ||
            !source.CanViewBeDuplicated(ViewDuplicateOption.Duplicate))
            throw Invalid("Select a duplicable project legend in an editable document.");
        using var views = new FilteredElementCollector(doc).OfClass(typeof(View));
        if (views.Any(v => string.Equals(v.Name, request.NewLegendName, StringComparison.OrdinalIgnoreCase)))
            throw Invalid("The requested view name is already in use.");
        var sample = Sample(doc, source, request.TemplateComponentId);
        if (sample.Pinned || doc.GetElement(Binding(sample).AsElementId()) is not ElementType)
            throw Invalid("The legend sample must be unpinned with a valid type binding.");
        _ = Direction(sample);
        foreach (var id in request.FamilyTypeIds) _ = TargetType(doc, id);
        if (request.TextTypeId is long text && doc.GetElement(new ElementId(text)) is not TextNoteType)
            throw Invalid("textTypeId must refer to an existing TextNoteType.");
        return new(source, sample, request);
    }

    public static void Validate(Document doc, JsonElement op) => _ = Resolve(doc, op);

    private static Element[] Owned(View view)
    {
        using var elements = new FilteredElementCollector(view.Document).OwnedByView(view.Id).WhereElementIsNotElementType();
        return elements.OrderBy(e => e.Id.Value).ToArray();
    }

    private static XYZ Center(Element element, View view)
    {
        using var bounds = element.get_BoundingBox(view) ?? throw Invalid("Legend component has no visible bounds.");
        var center = bounds.Transform.OfPoint((bounds.Min + bounds.Max) * 0.5);
        return new XYZ(center.X, center.Y, 0);
    }

    private static SourceStamp Snapshot(View source, Element template)
    {
        var center = Center(template, source);
        return new(source.UniqueId, source.VersionGuid, source.Name, source.Scale,
            Binding(template).AsElementId().Value, Direction(template), center.X, center.Y,
            string.Join(";", Owned(source).Select(e => $"{e.Id.Value}:{e.VersionGuid:N}")));
    }

    private static void RemoveDuplicateSamples(Document doc, View target)
    {
        // Only artwork on the just-created copy, never in the source view.
        var residues = Owned(target).Where(e => Component(e) || e is TextNote).Select(e => e.Id).ToHashSet();
        if (residues.Count != 0 && !residues.SetEquals(doc.Delete(residues.ToList())))
            throw Invalid("Removing copied legend samples would affect additional elements.");
    }

    public OperationReceipt Apply(Document doc, JsonElement op)
    {
        var (source, template, r) = Resolve(doc, op);
        var before = Snapshot(source, template);
        var id = source.Duplicate(ViewDuplicateOption.Duplicate);
        if (id == ElementId.InvalidElementId || id == source.Id) throw Invalid("Legend duplication failed.");
        var target = Legend(doc, id.Value);
        target.Name = r.NewLegendName;
        doc.Regenerate();
        RemoveDuplicateSamples(doc, target);
        var cells = new List<Cell>();
        var created = new List<long> { target.Id.Value };
        using var options = new CopyPasteOptions();
        foreach (var familyTypeId in r.FamilyTypeIds)
        {
            var type = TargetType(doc, familyTypeId);
            var copied = ElementTransformUtils.CopyElements(source, new[] { template.Id }, target, Transform.Identity, options);
            if (copied.Count != 1 || copied.Contains(template.Id))
                throw Invalid("Expected exactly one independently copied legend component.");
            var component = Sample(doc, target, copied.Single().Value);
            var binding = Binding(component);
            if (binding.AsElementId() != type.Id && (binding.IsReadOnly || !binding.Set(type.Id)))
                throw Invalid("Cannot bind the copied legend component to the requested type.");
            if (r.ViewDirection != null) { doc.Regenerate(); Direction(component, LegendGenerationRules.DirectionCode(r.ViewDirection)); }
            doc.Regenerate();
            var (x, y) = r.Center(cells.Count);
            var point = new XYZ(x / 304.8, y / 304.8, 0);
            var translation = point - Center(component, target);
            if (!translation.IsZeroLength()) ElementTransformUtils.MoveElement(doc, component.Id, translation);
            created.Add(component.Id.Value);
            var label = $"{type.FamilyName} : {type.Name}";
            long? noteId = null;
            if (r.TextTypeId is long textType)
            {
                doc.Regenerate();
                using var bounds = component.get_BoundingBox(target) ?? throw Invalid("Cannot locate the legend label.");
                var corner = bounds.Transform.OfPoint(bounds.Min);
                var pos = new XYZ(corner.X, corner.Y - 3 * target.Scale / 304.8, 0);
                var note = TextNote.Create(doc, target.Id, pos, label, new ElementId(textType));
                noteId = note.Id.Value;
                created.Add(noteId.Value);
            }
            cells.Add(new(component.Id.Value, noteId, label, point));
        }
        doc.Regenerate();
        var result = new Result(doc, r, before, id.Value, cells.ToArray());
        Verify(result);
        completed.Add(result);
        return new(created, []) { Evidence = new
        {
            r.SourceLegendViewId, r.TemplateComponentId, legendViewId = id.Value, r.NewLegendName,
            r.ViewDirection, r.FamilyTypeIds, r.TextTypeId, r.Columns, r.ColumnSpacingMm, r.RowSpacingMm,
            cells = cells.Select((cell, i) => new { cell.ComponentId, cell.LabelId, familyTypeId = r.FamilyTypeIds[i],
                xMm = r.Center(i).X, yMm = r.Center(i).Y }).ToArray(),
            sourceUnchanged = true, requiresRenderedReview = true
        }};
    }

    private static void Verify(Result result)
    {
        var (doc, request, before, viewId, cells) = result;
        var source = Legend(doc, request.SourceLegendViewId);
        if (Snapshot(source, Sample(doc, source, request.TemplateComponentId)) != before)
            throw Invalid("Source legend or its owned elements changed; roll back.");
        var target = Legend(doc, viewId);
        if (target.Name != request.NewLegendName || target.Scale != before.Scale)
            throw Invalid("Legend name or scale differs from the reviewed result.");
        var owned = Owned(target);
        var ids = new List<long>();
        var expectedDirection = request.ViewDirection == null ? before.Direction :
            LegendGenerationRules.DirectionCode(request.ViewDirection);
        foreach (var cell in cells)
        {
            var component = Sample(doc, target, cell.ComponentId);
            var typeId = Binding(component).AsElementId().Value;
            _ = TargetType(doc, typeId);
            ids.Add(typeId);
            if (Direction(component) != expectedDirection || Center(component, target).DistanceTo(cell.Target) * 304.8 > 0.1)
                throw Invalid("Legend grid position or view direction failed native readback.");
            if (cell.LabelId is long labelId && (doc.GetElement(new ElementId(labelId)) is not TextNote note ||
                note.OwnerViewId != target.Id || note.GetTypeId().Value != request.TextTypeId ||
                note.Text.TrimEnd('\r', '\n') != cell.Label))
                throw Invalid("Legend text label changed; roll back.");
        }
        var extents = new List<LegendGenerationRules.Footprint>();
        foreach (var item in owned.Where(e => Component(e) || e is TextNote))
        {
            using var box = item.get_BoundingBox(target) ?? throw Invalid("Legend content has no bounds.");
            // The native Element.get_BoundingBox contract returns model-axis aligned bounds.
            if (!box.Transform.IsIdentity) throw Invalid("Cannot verify non-axis-aligned legend content.");
            extents.Add(new(box.Min.X, box.Min.Y, box.Max.X, box.Max.Y));
        }
        LegendGenerationRules.VerifyLayout(extents);
        LegendGenerationRules.VerifyBindings(request, ids, owned.Count(Component), owned.Count(e => e is TextNote));
    }

    public void VerifyCompleted()
    {
        foreach (var result in completed) Verify(result);
    }
}
