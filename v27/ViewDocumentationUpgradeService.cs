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
                    var exists = NativeCollector.Run(doc,_c => _c.OfClass(typeof(View)).Cast<View>()
                        .Any(v => v.IsTemplate && string.Equals(v.Name, tplName, StringComparison.OrdinalIgnoreCase)));
                    if (!exists)
                        throw Invalid($"View template '{tplName}' was not found.");
                }
                break;

            case "set_view_filter_override":
                var fView = checkElement(JsonDefaults.Get(op, "viewId"));
                if (fView is not null && fView is not View)
                    throw Invalid("set_view_filter_override viewId must refer to a View.");
                if (!JsonDefaults.Bool(op, "removeFromView")) ParseBuiltInCategories(op);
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
            var tpl = NativeCollector.Run(doc,_c => _c.OfClass(typeof(View)).Cast<View>()
                .FirstOrDefault(v => v.IsTemplate && string.Equals(v.Name, tplName, StringComparison.OrdinalIgnoreCase))
)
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


        var createdIds = new List<long>();
        var filter = NativeCollector.Run(doc,_c => _c.OfClass(typeof(ParameterFilterElement))
            .Cast<ParameterFilterElement>()
            .FirstOrDefault(f => string.Equals(f.Name, filterName, StringComparison.Ordinal)));

        if (JsonDefaults.Bool(op, "removeFromView"))
        {
            if (filter is null) throw Invalid("Named parameter filter does not exist.");
            var wasApplied = view.IsFilterApplied(filter.Id);
            if (wasApplied) view.RemoveFilter(filter.Id);
            doc.Regenerate();
            void VerifyRemoved()
            {
                if (view.IsFilterApplied(filter.Id) || doc.GetElement(filter.Id) is not ParameterFilterElement)
                    throw Invalid("Filter removal readback mismatch.");
            }
            VerifyRemoved();
            return new([], wasApplied ? [view.Id.Value] : []) { VerifyBimReadback = VerifyRemoved, Evidence = new { viewId = view.Id.Value, filterId = filter.Id.Value, filterName = filter.Name, wasApplied, applied = false } };
        }
        var categoryIds = ParseBuiltInCategories(op);
        ElementFilter BuildLeaf(JsonElement rule)
        {
            var paramId = ResolveFilterParameterId(doc, categoryIds, JsonDefaults.String(rule, "parameterName")!);
            return new ElementParameterFilter(BuildFilterRule(paramId, JsonDefaults.String(rule, "evaluator")!, rule.GetProperty("value")));
        }

        using ElementFilter? requestedFilter = op.TryGetProperty("rule", out var ruleEl) ? BuildLeaf(ruleEl)
            : op.TryGetProperty("rules", out var rules) ? BuildExpression(rules) : null;
        ElementFilter BuildExpression(JsonElement array)
        {
            var leaves = array.EnumerateArray().Select(BuildLeaf).ToList();
            return leaves.Count == 1 ? leaves[0] : JsonDefaults.String(op, "logicalOp") == "or"
                ? new LogicalOrFilter(leaves) : new LogicalAndFilter(leaves);
        }
        string? expectedTree = requestedFilter == null ? null : RuleTreeKey(requestedFilter);
        if (filter is null)
        {
            filter = ParameterFilterElement.Create(doc, filterName, categoryIds);
            createdIds.Add(filter.Id.Value);
            if(requestedFilter is not null) filter.SetElementFilter(requestedFilter);
        }
        else
        {
            var sameCategories = filter.GetCategories().ToHashSet().SetEquals(categoryIds);
            using var priorRules = expectedTree is null ? null : filter.GetElementFilter();
            var sameRules = expectedTree is null || RuleTreeKey(priorRules!) == expectedTree;
            if(!sameCategories)
            {
                if(requestedFilter is not null) filter.ClearRules();
                filter.SetCategories(categoryIds);
            }
            if(requestedFilter is not null && (!sameCategories || !sameRules)) filter.SetElementFilter(requestedFilter);
        }

        if (!view.IsFilterApplied(filter.Id))
            view.AddFilter(filter.Id);

        if (op.TryGetProperty("visible", out var visEl))
            view.SetFilterVisibility(filter.Id, visEl.GetBoolean());

        var needsSolid = op.TryGetProperty("surfaceColor", out _) || op.TryGetProperty("cutColor", out _);
        var solidFillId = !needsSolid ? ElementId.InvalidElementId : NativeCollector.Run(doc,_c => _c.OfClass(typeof(FillPatternElement))
            .Cast<FillPatternElement>()
            .FirstOrDefault(fp => fp.GetFillPattern() is { IsSolidFill: true, Target: FillPatternTarget.Drafting }))?.Id
            ?? throw Invalid("No solid drafting fill pattern is available for the requested view filter.");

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

        if (op.TryGetProperty("projectionLineColor", out var plc)) ogs.SetProjectionLineColor(ReadColor(plc));
        if (op.TryGetProperty("cutLineColor", out var clc)) ogs.SetCutLineColor(ReadColor(clc));
        view.SetFilterOverrides(filter.Id, ogs);
        // These metadata setters are immediately readable. The router regenerates
        // once before commit and repeats the native verification after commit.
        void VerifyApplied()
        {
            using var checkedRules=expectedTree is null?null:filter.GetElementFilter();
            if (expectedTree != null && RuleTreeKey(checkedRules!) != expectedTree)
                throw Invalid("Native filter expression did not match the requested expression.");
            var checkedGraphics = view.GetFilterOverrides(filter.Id);
            var checkedVisibility = view.GetFilterVisibility(filter.Id);
            bool ColorMatches(string field, Color color) => !op.TryGetProperty(field, out var c) ||
                (color.IsValid && color.Red == c.GetProperty("red").GetInt32() && color.Green == c.GetProperty("green").GetInt32() && color.Blue == c.GetProperty("blue").GetInt32());
            if (!view.IsFilterApplied(filter.Id) || !filter.GetCategories().ToHashSet().SetEquals(categoryIds) ||
                (visEl.ValueKind != JsonValueKind.Undefined && checkedVisibility != visEl.GetBoolean()) ||
                (trEl.ValueKind != JsonValueKind.Undefined && checkedGraphics.Transparency != trEl.GetInt32()) ||
                (htEl.ValueKind != JsonValueKind.Undefined && checkedGraphics.Halftone != htEl.GetBoolean()) ||
                !ColorMatches("projectionLineColor", checkedGraphics.ProjectionLineColor) || !ColorMatches("cutLineColor", checkedGraphics.CutLineColor) ||
                (scEl.ValueKind != JsonValueKind.Undefined && (!checkedGraphics.IsSurfaceForegroundPatternVisible || checkedGraphics.SurfaceForegroundPatternId != solidFillId)) ||
                (ccEl.ValueKind != JsonValueKind.Undefined && (!checkedGraphics.IsCutForegroundPatternVisible || checkedGraphics.CutForegroundPatternId != solidFillId)) ||
                !ColorMatches("surfaceColor", checkedGraphics.SurfaceForegroundPatternColor) || !ColorMatches("cutColor", checkedGraphics.CutForegroundPatternColor))
                throw Invalid("Native view filter readback mismatch.");
        }
        VerifyApplied();
        var actual = view.GetFilterOverrides(filter.Id);
        var visible = view.GetFilterVisibility(filter.Id);
        static object? Rgb(Color c) => c.IsValid ? new { red = c.Red, green = c.Green, blue = c.Blue } : null;
        long[] matched = [];
        if (needsSolid && requestedFilter != null && filterName.StartsWith("RA MEP Palette - ", StringComparison.Ordinal))
        {
            var relevant = new[]
            {
                BuiltInCategory.OST_DuctFitting, BuiltInCategory.OST_PipeFitting, BuiltInCategory.OST_CableTrayFitting,
                BuiltInCategory.OST_DuctAccessory, BuiltInCategory.OST_PipeAccessory
            }.Where(cat => categoryIds.Contains(new ElementId(cat))).ToList();
            if (relevant.Count != 0)
            {
                using var multiCategory = new ElementMulticategoryFilter(relevant);
                using var candidates = new FilteredElementCollector(doc);
                matched = candidates.WhereElementIsNotElementType().WherePasses(multiCategory)
                    .WherePasses(filter.GetElementFilter()).Take(128).Select(e => e.Id.Value).ToArray();
            }
        }

        return new(createdIds, createdIds.Count == 0 ? [view.Id.Value, filter.Id.Value] : [view.Id.Value])
        {
            VerifyBimReadback = VerifyApplied,
            Evidence = new
            {
                viewId = view.Id.Value,
                filterId = filter.Id.Value,
                filterName = filter.Name,
                categoryCount = categoryIds.Count,
                applied = true, visible, halftone = actual.Halftone, transparency = actual.Transparency,
                projectionLineColor = Rgb(actual.ProjectionLineColor), cutLineColor = Rgb(actual.CutLineColor),
                surfaceColor = Rgb(actual.SurfaceForegroundPatternColor), cutColor = Rgb(actual.CutForegroundPatternColor),
                categoryIds = filter.GetCategories().Select(id => id.Value).OrderBy(id => id).ToArray(),
                surfaceSolidFill = needsSolid && actual.IsSurfaceForegroundPatternVisible && actual.SurfaceForegroundPatternId == solidFillId,
                cutSolidFill = needsSolid && actual.IsCutForegroundPatternVisible && actual.CutForegroundPatternId == solidFillId,
                matchedFittingAccessoryIds = matched
            }
        };
    }

    // Native logical filters may reorder their children. Canonicalize commutative
    // groups and collapse one-child containers, but never conflate AND with OR.
    private static string RuleTreeKey(ElementFilter filter)
    {
        string Group(string op, IEnumerable<string> children)
        {
            var ordered = children.OrderBy(x => x, StringComparer.Ordinal).ToArray();
            return ordered.Length == 1 ? ordered[0] : JsonSerializer.Serialize(new { op, ordered });
        }
        string Leaf(FilterRule r) => r switch
        {
            FilterInverseRule inv => "!" + Leaf(inv.GetInnerRule()),
            FilterStringRule str => JsonSerializer.Serialize(new { id = r.GetRuleParameter().Value, ev = str.GetEvaluator().GetType().Name, str.RuleString }),
            FilterDoubleRule num => JsonSerializer.Serialize(new { id = r.GetRuleParameter().Value, ev = num.GetEvaluator().GetType().Name, num.RuleValue, num.Epsilon }),
            _ => throw Invalid("Unexpected native filter rule in readback.")
        };
        string key = filter switch
        {
            ElementParameterFilter e => Group("and", e.GetRules().Select(Leaf)),
            LogicalAndFilter a => Group("and", a.GetFilters().Select(RuleTreeKey)),
            LogicalOrFilter o => Group("or", o.GetFilters().Select(RuleTreeKey)),
            _ => throw Invalid("Unexpected native filter expression in readback.")
        };
        return filter.Inverted ? "!" + key : key;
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
                "notEquals" => new FilterInverseRule(ParameterFilterRuleFactory.CreateEqualsRule(paramId, num, 1e-6)),
                "greater" => ParameterFilterRuleFactory.CreateGreaterRule(paramId, num, 1e-6),
                "less" => ParameterFilterRuleFactory.CreateLessRule(paramId, num, 1e-6),
                _ => throw Invalid($"Numeric rule.value does not support evaluator '{evaluator}'.")
            };
        }

        var text = valEl.GetString() ?? "";
        return evaluator switch
        {
            "equals" => ParameterFilterRuleFactory.CreateEqualsRule(paramId, text),
            "notEquals" => new FilterInverseRule(ParameterFilterRuleFactory.CreateEqualsRule(paramId, text)),
            "notContains" => new FilterInverseRule(ParameterFilterRuleFactory.CreateContainsRule(paramId, text)),
            "contains" => ParameterFilterRuleFactory.CreateContainsRule(paramId, text),
            "beginsWith" => ParameterFilterRuleFactory.CreateBeginsWithRule(paramId, text),
            _ => throw Invalid($"String rule.value does not support evaluator '{evaluator}'.")
        };
    }

    private static Color ReadColor(JsonElement cEl) =>
        new((byte)cEl.GetProperty("red").GetInt32(), (byte)cEl.GetProperty("green").GetInt32(), (byte)cEl.GetProperty("blue").GetInt32());

    private static void EnsureUniqueViewName(Document doc, string name)
    {
        if (NativeCollector.Run(doc,_c => _c.OfClass(typeof(View)).Cast<View>().Any(v => v.Name == name)))
            throw Invalid($"View name '{name}' already exists.");
    }

    private static string UniqueViewName(Document doc, string baseName)
    {
        var existing = new HashSet<string>(
            NativeCollector.Run(doc,_c => _c.OfClass(typeof(View)).Cast<View>().Select(v => v.Name).ToList()),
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
        return NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .FirstOrDefault(v => v.ViewFamily == family)
)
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
        return NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .FirstOrDefault(v => v.ViewFamily == family)
)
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
        return NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .FirstOrDefault(v => v.ViewFamily is ViewFamily.Detail or ViewFamily.FloorPlan or ViewFamily.Section)
)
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
        return NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
            .FirstOrDefault(v => v.ViewFamily == ViewFamily.Detail)
)
            ?? NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>()
                .FirstOrDefault(v => v.ViewFamily is ViewFamily.FloorPlan or ViewFamily.Section)
)
            ?? throw Invalid("No callout-compatible ViewFamilyType exists in this document.");
    }
}
