using System.Globalization;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class BimVisualOperations
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static BridgeException Readback() => new("readback_mismatch", "BIM visual operation did not match native readback.");
    private const int MaxIds = 2000;
    private static string Required(JsonElement x, string key) => x.TryGetProperty(key, out var e) && e.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(e.GetString()) ? e.GetString()! : throw Invalid($"{key} is required.");
    private static ElementId Id(JsonElement x) => x.ValueKind == JsonValueKind.Number && x.TryGetInt64(out var id) && id > 0 ? new(id) : throw Invalid("A positive native element ID is required.");
    private static List<ElementId> Ids(Document d, JsonElement x, bool allowEmpty)
    {
        var a = JsonDefaults.Get(x, "elementIds");
        if (a.ValueKind != JsonValueKind.Array || a.GetArrayLength() > MaxIds || (!allowEmpty && a.GetArrayLength() == 0))
            throw Invalid($"elementIds must contain at most {MaxIds} explicit IDs.");
        var ids = a.EnumerateArray().Select(Id).ToList();
        if (ids.Distinct().Count() != ids.Count || ids.Any(i => d.GetElement(i) is not { IsValidObject: true } or ElementType))
            throw Invalid("elementIds contains duplicate IDs, missing elements or element types.");
        return ids;
    }

    private static View ViewAt(Document d, JsonElement p) =>
        d.GetElement(Id(JsonDefaults.Get(p, "viewId"))) is View { IsTemplate: false } v ? v : throw Invalid("viewId must identify an existing non-template view in this document.");

    public static object NavigateView(UIDocument ui, JsonElement payload)
    {
        var doc = ui.Document;
        var view = ViewAt(doc, payload);
        if (doc.IsModifiable || doc.IsReadOnly || view is ViewSchedule { IsInternalKeynoteSchedule: true } or ViewSchedule { IsTitleblockRevisionSchedule: true })
            throw Invalid("Navigation is unavailable in the current document state or for this view.");
        var before = ViewInfo(ui.ActiveView);
        if (ui.ActiveView.Id != view.Id) ui.ActiveView = view;
        if (ui.ActiveView.Id != view.Id) throw Readback();
        return new { before, after = ViewInfo(ui.ActiveView) };
    }
    private static object ViewInfo(View v) => new { viewId = v.Id.Value, v.Name, viewType = v.ViewType.ToString() };

    private static SelectionFilterElement? Filter(Document doc, string name) =>
        new FilteredElementCollector(doc).OfClass(typeof(SelectionFilterElement)).Cast<SelectionFilterElement>()
            .SingleOrDefault(e => string.Equals(e.Name, name, StringComparison.OrdinalIgnoreCase));
    private static long[] Members(SelectionFilterElement filter) => filter.GetElementIds().Select(i => i.Value).Order().ToArray();

    public static object GetSelectionFilter(Document doc, JsonElement payload)
    {
        var name = payload.TryGetProperty("selectionFilterName", out _) ? Required(payload, "selectionFilterName") : Required(payload, "name");
        var filter = Filter(doc, name);
        return filter is null ? new { found = false, name } : new { found = true, name = filter.Name, filterId = filter.Id.Value, elementIds = Members(filter) };
    }

    private static (string Action, string Name, SelectionFilterElement? Existing, List<ElementId> Ids) Selection(Document d, JsonElement op)
    {
        var action = Required(op, "action");
        var name = Required(op, "name");
        var existing = Filter(d, name);
        if (action == "create")
        {
            if (new FilteredElementCollector(d).OfClass(typeof(FilterElement)).Cast<FilterElement>().Any(e => string.Equals(e.Name, name, StringComparison.OrdinalIgnoreCase)))
                throw Invalid("Filter name already exists.");
        }
        else if (action is "update" or "delete")
        {
            if (existing is null) throw Invalid("Selection filter was not found.");
            if (action == "delete" && new FilteredElementCollector(d).OfClass(typeof(View)).Cast<View>().Any(v => v.AreGraphicsOverridesAllowed() && v.GetFilters().Contains(existing.Id)))
                throw Invalid("Remove the filter from its views before deleting it.");
        }
        else throw Invalid("action must be create, update, or delete.");
        if (action == "delete" && op.TryGetProperty("elementIds", out _))
            throw Invalid("Deletion uses the named selection filter only.");
        return (action, name, existing, action == "delete" ? [] : Ids(d, op, true));
    }

    public static void Validate(Document d, JsonElement p) => _ = Preview(d, p);

    public static object Preview(Document d, JsonElement p)
    {
        if (Required(p, "operationType") == "manage_selection_filter")
        {
            var (action, name, filter, ids) = Selection(d, p);
            return new { action, name, filterId = filter?.Id.Value, before = filter is null ? [] : Members(filter), after = ids.Select(i => i.Value).Order().ToArray() };
        }
        var (view, clear, targets) = Graphics(d,p);
        _ = FillPattern(d, targets);
        return new { viewId = view.Id.Value, clearOverrides = clear, targets = targets.Select(t => new { elementId = t.Id.Value, parameterValue = t.Value, settings = t.Style }).ToArray() };
    }

    public static OperationReceipt Execute(Document d, JsonElement p)
    {
        if (Required(p, "operationType") == "manage_selection_filter")
        {
            var (action, name, previous, ids) = Selection(d,p);
            if (action == "delete")
            {
                var deleteId = previous!.Id;
                if (!d.Delete(deleteId).SequenceEqual(new[] { deleteId }) || d.GetElement(deleteId) is not null) throw Readback();
                return new([], []) { Evidence = new { deletedId = deleteId.Value, name },
                    VerifyBimReadback = () => { if (d.GetElement(deleteId) is not null) throw Readback(); } };
            }
            var filter = previous ?? SelectionFilterElement.Create(d, name);
            filter.SetElementIds(ids);
            var read = Members(filter);
            if (!read.SequenceEqual(ids.Select(i => i.Value).Order()) || !string.Equals(filter.Name, previous?.Name ?? name, StringComparison.Ordinal))
                throw Readback();
            var filterId = filter.Id;
            var filterName = filter.Name;
            return new(previous is null ? [filterId.Value] : [], previous is null ? [] : [filterId.Value]) {
                Evidence = new { action, name = filterName, filterId = filterId.Value, elementIds = read },
                VerifyBimReadback = () =>
                {
                    if (d.GetElement(filterId) is not SelectionFilterElement final || final.Name != filterName || !Members(final).SequenceEqual(read))
                        throw Readback();
                }
            };
        }

        var (view, clear, targets) = Graphics(d,p);
        var fillId = FillPattern(d, targets);
        var results = new List<object>();
        var fingerprints = new Dictionary<ElementId, string>();
        foreach (var t in targets)
        {
            using var expected = clear ? new OverrideGraphicSettings() : view.GetElementOverrides(t.Id);
            if (!clear) Apply(expected, t.Style, fillId);
            view.SetElementOverrides(t.Id, expected);
            using var actual = view.GetElementOverrides(t.Id);
            if (!Same(actual, expected)) throw Readback();
            fingerprints.Add(t.Id, Fingerprint(actual));
            results.Add(new { elementId = t.Id.Value, parameterValue = t.Value, settings = t.Style, cleared = clear });
        }
        return new([], [view.Id.Value]) {
            Evidence = new { viewId = view.Id.Value, targets = results },
            VerifyBimReadback = () =>
            {
                var final = ViewAt(d,p);
                foreach (var (id, expected) in fingerprints)
                {
                    using var item = final.GetElementOverrides(id);
                    if (Fingerprint(item) != expected) throw Readback();
                }
            }
        };
    }

    private sealed record Style(string? ProjectionFillColor, string? CutFillColor, string? ProjectionLineColor, string? CutLineColor, int? Transparency)
    {
        public bool Empty => ProjectionFillColor is null && CutFillColor is null && ProjectionLineColor is null && CutLineColor is null && Transparency is null;
    }
    private sealed record Target(ElementId Id, string? Value, Style Style);
    private static (View View, bool Clear, List<Target> Targets) Graphics(Document d, JsonElement p)
    {
        var v = ViewAt(d, p);
        if (!v.AreGraphicsOverridesAllowed()) throw Invalid("This view does not allow graphics overrides.");
        var ids = Ids(d, p, false);
        var clear = false;
        if (p.TryGetProperty("clearOverrides", out var c))
            clear = c.ValueKind is JsonValueKind.True or JsonValueKind.False ? c.GetBoolean() : throw Invalid("clearOverrides must be Boolean.");
        var global = ReadStyle(p);
        var grouped = p.TryGetProperty("groups", out var g);
        var named = p.TryGetProperty("parameterName", out _);
        if (grouped != named || clear && (grouped || !global.Empty) || grouped && !global.Empty || !clear && !grouped && global.Empty)
            throw Invalid("Specify exactly one of clearOverrides, graphics fields, or parameterName with groups.");
        if (!grouped) return (v, clear, ids.Select(id => new Target(id,null,global)).ToList());
        if (g.ValueKind != JsonValueKind.Array || g.GetArrayLength() is < 1 or > 100) throw Invalid("groups must contain 1 to 100 rules.");
        var group = new Dictionary<string, Style>(StringComparer.Ordinal);
        foreach (var entry in g.EnumerateArray())
        {
            var allowed = new[] { "value", "projectionFillColor", "cutFillColor", "projectionLineColor", "cutLineColor", "transparency" }.ToHashSet();
            if (entry.ValueKind != JsonValueKind.Object || entry.EnumerateObject().Any(p=>!allowed.Remove(p.Name)))
                throw Invalid("Unexpected or duplicate graphics group field.");
            var val = Required(entry, "value");
            var style = ReadStyle(entry);
            if (style.Empty || !group.TryAdd(val, style)) throw Invalid("Every group must have unique value and non-empty style.");
        }

        var parameter = Required(p, "parameterName");
        var targets = new List<Target>();
        foreach (var id in ids)
        {
            var parameters = d.GetElement(id)!.GetParameters(parameter);
            if (parameters.Count != 1 || !parameters[0].HasValue) throw Invalid($"Element {id.Value} has a missing or ambiguous parameter.");
            var par = parameters[0];
            var value = par.StorageType switch {
                StorageType.String => par.AsString(),
                StorageType.Integer => par.AsInteger().ToString(CultureInfo.InvariantCulture),
                StorageType.Double => par.AsDouble().ToString("R",CultureInfo.InvariantCulture),
                StorageType.ElementId => par.AsElementId().Value.ToString(CultureInfo.InvariantCulture),
                _ => null
            };
            if (value is null || !group.TryGetValue(value, out var style)) throw Invalid($"Element {id.Value} has no matching parameter group.");
            targets.Add(new(id,value,style));
        }
        return (v,false,targets);
    }
    private static ElementId FillPattern(Document d, IEnumerable<Target> targets) =>
        targets.Any(t => t.Style.ProjectionFillColor != null || t.Style.CutFillColor != null) ?
            new FilteredElementCollector(d).OfClass(typeof(FillPatternElement)).Cast<FillPatternElement>()
              .FirstOrDefault(f => f.GetFillPattern() is { IsSolidFill: true, Target: FillPatternTarget.Drafting })?.Id ??
              throw Invalid("No solid drafting fill pattern is available.") : ElementId.InvalidElementId;
    private static Style ReadStyle(JsonElement p)
    {
        string? Field(string key)
        {
            if (!p.TryGetProperty(key, out _)) return null;
            var value = Required(p,key);
            if (!BimVisualRules.ValidColor(value)) throw Invalid($"{key} must be #RRGGBB.");
            return value.ToUpperInvariant();
        }
        int? transparency = null;
        if (p.TryGetProperty("transparency", out var t))
            transparency = t.ValueKind == JsonValueKind.Number && t.TryGetInt32(out var n) && BimVisualRules.ValidTransparency(n) ? n : throw Invalid("transparency must be an integer from 0 through 100.");
        return new(Field("projectionFillColor"),Field("cutFillColor"),Field("projectionLineColor"),Field("cutLineColor"),transparency);
    }
    private static Color Parse(string value) => new(byte.Parse(value.AsSpan(1,2),NumberStyles.HexNumber), byte.Parse(value.AsSpan(3,2),NumberStyles.HexNumber), byte.Parse(value.AsSpan(5,2),NumberStyles.HexNumber));
    private static int ColorKey(Color c) => c is { IsValid: true } ? (c.Red << 16) | (c.Green << 8) | c.Blue : -1;
    private static string Fingerprint(OverrideGraphicSettings a) => string.Join(":", new object[] {
        a.CutBackgroundPatternId.Value, a.CutForegroundPatternId.Value, a.SurfaceBackgroundPatternId.Value, a.SurfaceForegroundPatternId.Value,
        ColorKey(a.CutBackgroundPatternColor), ColorKey(a.CutForegroundPatternColor), ColorKey(a.SurfaceBackgroundPatternColor), ColorKey(a.SurfaceForegroundPatternColor),
        a.IsCutBackgroundPatternVisible, a.IsCutForegroundPatternVisible, a.IsSurfaceBackgroundPatternVisible, a.IsSurfaceForegroundPatternVisible,
        a.CutLinePatternId.Value, ColorKey(a.CutLineColor), a.CutLineWeight, a.Transparency,
        a.ProjectionLinePatternId.Value, ColorKey(a.ProjectionLineColor), a.ProjectionLineWeight, a.DetailLevel, a.Halftone
    });
    private static bool Same(OverrideGraphicSettings a, OverrideGraphicSettings b) =>
        a.CutBackgroundPatternId == b.CutBackgroundPatternId &&
        a.CutForegroundPatternId == b.CutForegroundPatternId &&
        a.SurfaceBackgroundPatternId == b.SurfaceBackgroundPatternId &&
        a.SurfaceForegroundPatternId == b.SurfaceForegroundPatternId &&
        ColorKey(a.CutBackgroundPatternColor) == ColorKey(b.CutBackgroundPatternColor) &&
        ColorKey(a.CutForegroundPatternColor) == ColorKey(b.CutForegroundPatternColor) &&
        ColorKey(a.SurfaceBackgroundPatternColor) == ColorKey(b.SurfaceBackgroundPatternColor) &&
        ColorKey(a.SurfaceForegroundPatternColor) == ColorKey(b.SurfaceForegroundPatternColor) &&
        a.IsCutBackgroundPatternVisible == b.IsCutBackgroundPatternVisible &&
        a.IsCutForegroundPatternVisible == b.IsCutForegroundPatternVisible &&
        a.IsSurfaceBackgroundPatternVisible == b.IsSurfaceBackgroundPatternVisible &&
        a.IsSurfaceForegroundPatternVisible == b.IsSurfaceForegroundPatternVisible &&
        a.CutLinePatternId == b.CutLinePatternId &&
        ColorKey(a.CutLineColor) == ColorKey(b.CutLineColor) &&
        a.CutLineWeight == b.CutLineWeight &&
        a.Transparency == b.Transparency &&
        a.ProjectionLinePatternId == b.ProjectionLinePatternId &&
        ColorKey(a.ProjectionLineColor) == ColorKey(b.ProjectionLineColor) &&
        a.ProjectionLineWeight == b.ProjectionLineWeight &&
        a.DetailLevel == b.DetailLevel &&
        a.Halftone == b.Halftone;

    private static void Apply(OverrideGraphicSettings target, Style s, ElementId fill)
    {
        if (s.ProjectionFillColor is not null)
            target.SetSurfaceForegroundPatternColor(Parse(s.ProjectionFillColor)).SetSurfaceForegroundPatternId(fill).SetSurfaceForegroundPatternVisible(true);
        if (s.CutFillColor is not null)
            target.SetCutForegroundPatternColor(Parse(s.CutFillColor)).SetCutForegroundPatternId(fill).SetCutForegroundPatternVisible(true);
        if (s.ProjectionLineColor is not null) target.SetProjectionLineColor(Parse(s.ProjectionLineColor));
        if (s.CutLineColor is not null) target.SetCutLineColor(Parse(s.CutLineColor));
        if (s.Transparency is int t) target.SetSurfaceTransparency(t);
    }
}

