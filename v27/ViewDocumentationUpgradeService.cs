using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #31:
// create_elevation_views, create_callout_view, apply_view_template, set_view_filter_override.
internal static class ViewDocumentationUpgradeService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        ViewDocumentationUpgradeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "create_elevation_views":
                var planEl = checkElement(JsonDefaults.Get(op, "planViewId"));
                if (planEl is not null && planEl is not ViewPlan)
                    throw Invalid("create_elevation_views planViewId must refer to a ViewPlan.");
                ResolveViewFamilyType(doc, op, ViewFamily.Elevation, checkElement);
                break;

            case "create_callout_view":
                var parentEl = checkElement(JsonDefaults.Get(op, "parentViewId"));
                if (parentEl is not null && (parentEl is not View parentView || parentView.IsTemplate))
                    throw Invalid("create_callout_view parentViewId must refer to a non-template View.");
                EnsureUniqueViewName(doc, JsonDefaults.String(op, "name")!);
                ResolveCalloutViewFamilyType(doc, op, checkElement);
                break;

            case "apply_view_template":
                var targetView = checkElement(JsonDefaults.Get(op, "viewId"));
                if (targetView is not null && (targetView is not View tv || tv.IsTemplate))
                    throw Invalid("apply_view_template viewId must refer to a non-template View.");
                if (op.TryGetProperty("templateViewId", out var tIdEl))
                {
                    var tpl = checkElement(tIdEl);
                    if (tpl is not null && (tpl is not View tplView || !tplView.IsTemplate))
                        throw Invalid("apply_view_template templateViewId must refer to a View template.");
                }
                else if (JsonDefaults.String(op, "templateName") is { } tplName)
                {
                    var exists = new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>()
                        .Any(v => v.IsTemplate && string.Equals(v.Name, tplName, StringComparison.OrdinalIgnoreCase));
                    if (!exists)
                        throw Invalid($"View template '{tplName}' was not found.");
                }
                break;

            case "set_view_filter_override":
                var fView = checkElement(JsonDefaults.Get(op, "viewId"));
                if (fView is not null && fView is not View)
                    throw Invalid("set_view_filter_override viewId must refer to a View.");
                ParseBuiltInCategories(op);
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        ViewDocumentationUpgradeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "create_elevation_views" => ExecuteCreateElevationViews(doc, op, resolveId),
            "create_callout_view" => ExecuteCreateCalloutView(doc, op, resolveId),
            "apply_view_template" => ExecuteApplyViewTemplate(doc, op, resolveId),
            "set_view_filter_override" => ExecuteSetViewFilterOverride(doc, op, resolveId),
            _ => throw Invalid($"Unsupported view documentation operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteCreateElevationViews(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var planId = resolveId(JsonDefaults.Get(op, "planViewId"));
        if (doc.GetElement(planId) is not ViewPlan planView)
            throw Invalid($"planViewId {planId.Value} is not a ViewPlan.");
        var vft = ResolveViewFamilyTypeExec(doc, op, ViewFamily.Elevation, resolveId);
        var centerEl = JsonDefaults.Get(op, "center");
        var cx = Mm(PlanRules.Number(centerEl, "xMm"));
        var cy = Mm(PlanRules.Number(centerEl, "yMm"));
        var offset = Mm(op.TryGetProperty("offsetMm", out _) ? PlanRules.Number(op, "offsetMm") : 5000.0);
        var scale = op.TryGetProperty("scale", out var scEl) ? scEl.GetInt32() : 100;
        var prefix = JsonDefaults.String(op, "namePrefix") ?? "AI Elevation";

        var directions = op.TryGetProperty("directions", out var dArr)
            ? dArr.EnumerateArray().Select(e => e.GetString()!).ToList()
            : ViewDocumentationUpgradeRules.ElevationDirections.ToList();

        var createdIds = new List<long>();
        var createdViews = new List<object>();

        foreach (var dir in directions)
        {
            // Place one marker per requested exterior side, facing toward the building center.
            // Default Revit ElevationMarker slot indices: 0=West(-X), 1=North(+Y), 2=East(+X), 3=South(-Y).
            var (dx, dy, slotIndex) = dir switch
            {
                "North" => (0.0, offset, 3),  // marker at +Y looking South (-Y) toward center
                "South" => (0.0, -offset, 1), // marker at -Y looking North (+Y) toward center
                "East" => (offset, 0.0, 0),   // marker at +X looking West (-X) toward center
                "West" => (-offset, 0.0, 2),  // marker at -X looking East (+X) toward center
                _ => throw Invalid($"Unsupported direction '{dir}'.")
            };

            var markerPt = new XYZ(cx + dx, cy + dy, 0);
            var marker = ElevationMarker.CreateElevationMarker(doc, vft.Id, markerPt, scale);
            var elevView = marker.CreateElevation(doc, planView.Id, slotIndex);
            var targetName = UniqueViewName(doc, $"{prefix} - {dir}");
            elevView.Name = targetName;
            elevView.Scale = scale;

            createdIds.Add(elevView.Id.Value);
            createdViews.Add(new { direction = dir, viewId = elevView.Id.Value, markerId = marker.Id.Value, name = elevView.Name, scale = elevView.Scale });
        }

        return new(createdIds, []) { Evidence = new { count = createdViews.Count, views = createdViews } };
    }

    private static OperationReceipt ExecuteCreateCalloutView(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var parentId = resolveId(JsonDefaults.Get(op, "parentViewId"));
        if (doc.GetElement(parentId) is not View parentView || parentView.IsTemplate)
            throw Invalid($"parentViewId {parentId.Value} is not a valid non-template View.");
        var name = JsonDefaults.String(op, "name")!;
        EnsureUniqueViewName(doc, name);
        var vft = ResolveCalloutViewFamilyTypeExec(doc, op, resolveId);

        var mn = JsonDefaults.Get(op, "min");
        var mx = JsonDefaults.Get(op, "max");
        var p1 = new XYZ(Mm(PlanRules.Number(mn, "xMm")), Mm(PlanRules.Number(mn, "yMm")), 0);
        var p2 = new XYZ(Mm(PlanRules.Number(mx, "xMm")), Mm(PlanRules.Number(mx, "yMm")), 0);

        var callout = ViewSection.CreateCallout(doc, parentView.Id, vft.Id, p1, p2);
        callout.Name = name;
        if (op.TryGetProperty("scale", out var scEl))
            callout.Scale = scEl.GetInt32();

        return new([callout.Id.Value], []) { Evidence = new { viewId = callout.Id.Value, parentViewId = parentView.Id.Value, name = callout.Name, scale = callout.Scale } };
    }

    private static OperationReceipt ExecuteApplyViewTemplate(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var viewId = resolveId(JsonDefaults.Get(op, "viewId"));
        if (doc.GetElement(viewId) is not View view || view.IsTemplate)
            throw Invalid($"viewId {viewId.Value} is not a valid non-template View.");

        var previousTemplateId = view.ViewTemplateId.Value;
        ElementId newTemplateId;
        string? newTemplateName = null;

        if (JsonDefaults.Bool(op, "clear"))
        {
            newTemplateId = ElementId.InvalidElementId;
        }
        else if (op.TryGetProperty("templateViewId", out var tIdEl))
        {
            var tid = resolveId(tIdEl);
            if (doc.GetElement(tid) is not View tpl || !tpl.IsTemplate)
                throw Invalid($"templateViewId {tid.Value} is not a View template.");
            newTemplateId = tpl.Id;
            newTemplateName = tpl.Name;
        }
        else
        {
            var tplName = JsonDefaults.String(op, "templateName")!;
            var tpl = new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>()
                .FirstOrDefault(v => v.IsTemplate && string.Equals(v.Name, tplName, StringComparison.OrdinalIgnoreCase))
                ?? throw Invalid($"View template '{tplName}' was not found.");
            newTemplateId = tpl.Id;
            newTemplateName = tpl.Name;
        }

        view.ViewTemplateId = newTemplateId;
        return new([], [view.Id.Value])
        {
            Evidence = new
            {
                viewId = view.Id.Value,
                previousTemplateId,
                templateViewId = view.ViewTemplateId.Value,
                templateName = newTemplateName
            }
        };
    }

    private static OperationReceipt ExecuteSetViewFilterOverride(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var viewId = resolveId(JsonDefaults.Get(op, "viewId"));
        if (doc.GetElement(viewId) is not View view)
            throw Invalid($"viewId {viewId.Value} is not a valid View.");

        var filterName = JsonDefaults.String(op, "filterName")!;
        var categoryIds = ParseBuiltInCategories(op);

        var createdIds = new List<long>();
        var filter = new FilteredElementCollector(doc).OfClass(typeof(ParameterFilterElement))
            .Cast<ParameterFilterElement>()
            .FirstOrDefault(f => string.Equals(f.Name, filterName, StringComparison.Ordinal));

        if (filter is null)
        {
            filter = ParameterFilterElement.Create(doc, filterName, categoryIds);
            createdIds.Add(filter.Id.Value);
        }
        else
        {
            filter.SetCategories(categoryIds);
        }

        if (op.TryGetProperty("rule", out var ruleEl))
        {
            var paramName = JsonDefaults.String(ruleEl, "parameterName")!;
            var evaluator = JsonDefaults.String(ruleEl, "evaluator")!;
            var valEl = ruleEl.GetProperty("value");
            var paramId = ResolveFilterParameterId(doc, categoryIds, paramName);
            var filterRule = BuildFilterRule(paramId, evaluator, valEl);
            filter.SetElementFilter(new ElementParameterFilter(filterRule));
        }

        if (!view.IsFilterApplied(filter.Id))
            view.AddFilter(filter.Id);

        if (op.TryGetProperty("visible", out var visEl))
            view.SetFilterVisibility(filter.Id, visEl.GetBoolean());

        var solidFillId = new FilteredElementCollector(doc).OfClass(typeof(FillPatternElement))
            .Cast<FillPatternElement>()
            .FirstOrDefault(fp => fp.GetFillPattern().IsSolidFill)?.Id ?? ElementId.InvalidElementId;

        var ogs = view.GetFilterOverrides(filter.Id);
        if (op.TryGetProperty("surfaceColor", out var scEl))
        {
            var c = ReadColor(scEl);
            ogs.SetSurfaceForegroundPatternColor(c);
            if (solidFillId != ElementId.InvalidElementId) ogs.SetSurfaceForegroundPatternId(solidFillId);
            ogs.SetSurfaceForegroundPatternVisible(true);
        }
        if (op.TryGetProperty("cutColor", out var ccEl))
        {
            var c = ReadColor(ccEl);
            ogs.SetCutForegroundPatternColor(c);
            if (solidFillId != ElementId.InvalidElementId) ogs.SetCutForegroundPatternId(solidFillId);
            ogs.SetCutForegroundPatternVisible(true);
        }
        if (op.TryGetProperty("transparency", out var trEl))
            ogs.SetSurfaceTransparency(trEl.GetInt32());
        if (op.TryGetProperty("halftone", out var htEl))
            ogs.SetHalftone(htEl.GetBoolean());

        view.SetFilterOverrides(filter.Id, ogs);

        return new(createdIds, [view.Id.Value])
        {
            Evidence = new
            {
                viewId = view.Id.Value,
                filterId = filter.Id.Value,
                filterName = filter.Name,
                categoryCount = categoryIds.Count,
                visible = view.GetFilterVisibility(filter.Id)
            }
        };
    }

    private static IList<ElementId> ParseBuiltInCategories(JsonElement op)
    {
        var ids = new List<ElementId>();
        foreach (var item in op.GetProperty("categories").EnumerateArray())
        {
            var raw = item.GetString()!;
            if (!Enum.TryParse<BuiltInCategory>(raw, ignoreCase: false, out var bic))
                throw Invalid($"Unknown BuiltInCategory '{raw}'.");
            ids.Add(new ElementId(bic));
        }
        return ids;
    }

    private static ElementId ResolveFilterParameterId(Document doc, IList<ElementId> categoryIds, string paramName)
    {
        if (Enum.TryParse<BuiltInParameter>(paramName, ignoreCase: false, out var bip))
            return new ElementId(bip);

        var filterable = ParameterFilterUtilities.GetFilterableParametersInCommon(doc, categoryIds);
        foreach (var pid in filterable)
        {
            if (pid.Value < 0 && Enum.IsDefined(typeof(BuiltInParameter), (int)pid.Value))
            {
                var label = LabelUtils.GetLabelFor((BuiltInParameter)(int)pid.Value);
                if (string.Equals(label, paramName, StringComparison.OrdinalIgnoreCase))
                    return pid;
            }
            if (doc.GetElement(pid) is ParameterElement pe && string.Equals(pe.Name, paramName, StringComparison.OrdinalIgnoreCase))
                return pid;
        }
        throw Invalid($"Filterable parameter '{paramName}' was not found for the selected categories.");
    }

    private static FilterRule BuildFilterRule(ElementId paramId, string evaluator, JsonElement valEl)
    {
        if (valEl.ValueKind == JsonValueKind.Number)
        {
            var num = valEl.GetDouble();
            return evaluator switch
            {
                "equals" => ParameterFilterRuleFactory.CreateEqualsRule(paramId, num, 1e-6),
                "greater" => ParameterFilterRuleFactory.CreateGreaterRule(paramId, num, 1e-6),
                "less" => ParameterFilterRuleFactory.CreateLessRule(paramId, num, 1e-6),
                _ => throw Invalid($"Numeric rule.value does not support evaluator '{evaluator}'.")
            };
        }

        var text = valEl.GetString() ?? "";
        return evaluator switch
        {
            "equals" => ParameterFilterRuleFactory.CreateEqualsRule(paramId, text),
            "contains" => ParameterFilterRuleFactory.CreateContainsRule(paramId, text),
            "beginsWith" => ParameterFilterRuleFactory.CreateBeginsWithRule(paramId, text),
            _ => throw Invalid($"String rule.value does not support evaluator '{evaluator}'.")
        };
    }

    private static Color ReadColor(JsonElement cEl) =>
        new((byte)cEl.GetProperty("red").GetInt32(), (byte)cEl.GetProperty("green").GetInt32(), (byte)cEl.GetProperty("blue").GetInt32());

    private static void EnsureUniqueViewName(Document doc, string name)
    {
        if (new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>().Any(v => v.Name == name))
            throw Invalid($"View name '{name}' already exists.");
    }

    private static string UniqueViewName(Document doc, string baseName)
    {
        var existing = new HashSet<string>(
            new FilteredElementCollector(doc).OfClass(typeof(View)).Cast<View>().Select(v => v.Name),
            StringComparer.OrdinalIgnoreCase);
        if (!existing.Contains(baseName)) return baseName;
        for (var i = 2; i < 1000; i++)
        {
            var candidate = $"{baseName} ({i})";
            if (!existing.Contains(candidate)) return candidate;
        }
        return $"{baseName} {Guid.NewGuid().ToString("N")[..6]}";
    }

    private static ViewFamilyType? ResolveViewFamilyType(Document doc, JsonElement op, ViewFamily family, Func<JsonElement, Element?> checkElement)
    {
        if (JsonDefaults.Has(op, "viewFamilyTypeId"))
        {
            var el = checkElement(JsonDefaults.Get(op, "viewFamilyTypeId"));
            if (el is not null && (el is not ViewFamilyType vft || vft.ViewFamily != family))
                throw Invalid($"viewFamilyTypeId must refer to a {family} ViewFamilyType.");
            return el as ViewFamilyType;
        }
        return new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .FirstOrDefault(v => v.ViewFamily == family)
            ?? throw Invalid($"No {family} ViewFamilyType exists in this document.");
    }

    private static ViewFamilyType ResolveViewFamilyTypeExec(Document doc, JsonElement op, ViewFamily family, Func<JsonElement, ElementId> resolveId)
    {
        if (JsonDefaults.Has(op, "viewFamilyTypeId"))
        {
            var id = resolveId(JsonDefaults.Get(op, "viewFamilyTypeId"));
            return doc.GetElement(id) is ViewFamilyType vft && vft.ViewFamily == family
                ? vft : throw Invalid($"viewFamilyTypeId {id.Value} is not a {family} ViewFamilyType.");
        }
        return new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .FirstOrDefault(v => v.ViewFamily == family)
            ?? throw Invalid($"No {family} ViewFamilyType exists in this document.");
    }

    private static ViewFamilyType? ResolveCalloutViewFamilyType(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        if (JsonDefaults.Has(op, "viewFamilyTypeId"))
        {
            var el = checkElement(JsonDefaults.Get(op, "viewFamilyTypeId"));
            if (el is not null && el is not ViewFamilyType)
                throw Invalid("viewFamilyTypeId must refer to a ViewFamilyType.");
            return el as ViewFamilyType;
        }
        return new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .FirstOrDefault(v => v.ViewFamily is ViewFamily.Detail or ViewFamily.FloorPlan or ViewFamily.Section)
            ?? throw Invalid("No callout-compatible ViewFamilyType exists in this document.");
    }

    private static ViewFamilyType ResolveCalloutViewFamilyTypeExec(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        if (JsonDefaults.Has(op, "viewFamilyTypeId"))
        {
            var id = resolveId(JsonDefaults.Get(op, "viewFamilyTypeId"));
            return doc.GetElement(id) is ViewFamilyType vft
                ? vft : throw Invalid($"viewFamilyTypeId {id.Value} is not a ViewFamilyType.");
        }
        return new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .FirstOrDefault(v => v.ViewFamily == ViewFamily.Detail)
            ?? new FilteredElementCollector(doc).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
                .FirstOrDefault(v => v.ViewFamily is ViewFamily.FloorPlan or ViewFamily.Section)
            ?? throw Invalid("No callout-compatible ViewFamilyType exists in this document.");
    }
}
