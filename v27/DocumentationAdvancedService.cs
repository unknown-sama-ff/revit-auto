using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #38:
// create_spot_annotation, configure_color_fill_scheme, create_revision_cloud, configure_schedule_formatting.
internal static class DocumentationAdvancedService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        DocumentationAdvancedRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "create_spot_annotation":
            {
                var v = checkElement(JsonDefaults.Get(op, "viewId"));
                if (v is not null && v is not View) throw Invalid("create_spot_annotation viewId must refer to a View.");
                _ = checkElement(JsonDefaults.Get(op, "hostElementId"));
                break;
            }
            case "configure_color_fill_scheme":
            {
                var v = checkElement(JsonDefaults.Get(op, "viewId"));
                if (v is not null && v is not View) throw Invalid("configure_color_fill_scheme viewId must refer to a View.");
                break;
            }
            case "create_revision_cloud":
            {
                var v = checkElement(JsonDefaults.Get(op, "viewId"));
                if (v is not null && v is not View) throw Invalid("create_revision_cloud viewId must refer to a View.");
                if (op.TryGetProperty("revisionId", out var rid))
                {
                    var rev = checkElement(rid);
                    if (rev is not null && rev is not Revision) throw Invalid("create_revision_cloud revisionId must refer to a Revision.");
                }
                break;
            }
            case "configure_schedule_formatting":
            {
                var s = checkElement(JsonDefaults.Get(op, "scheduleId"));
                if (s is not null && s is not ViewSchedule) throw Invalid("configure_schedule_formatting scheduleId must refer to a ViewSchedule.");
                break;
            }
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        DocumentationAdvancedRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "create_spot_annotation" => ExecuteCreateSpotAnnotation(doc, op, resolveId),
            "configure_color_fill_scheme" => ExecuteConfigureColorFillScheme(doc, op, resolveId),
            "create_revision_cloud" => ExecuteCreateRevisionCloud(doc, op, resolveId),
            "configure_schedule_formatting" => ExecuteConfigureScheduleFormatting(doc, op, resolveId),
            _ => throw Invalid($"Unsupported advanced documentation operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteCreateSpotAnnotation(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var view = doc.GetElement(resolveId(JsonDefaults.Get(op, "viewId"))) as View ?? throw Invalid("viewId is not a View.");
        var host = doc.GetElement(resolveId(JsonDefaults.Get(op, "hostElementId"))) ?? throw Invalid("hostElementId was not found.");
        var kind = JsonDefaults.String(op, "kind")!;
        var origin = ReadXyz(op.GetProperty("origin"));
        var bend = op.TryGetProperty("bend", out var bEl) ? ReadXyz(bEl) : origin + new XYZ(Mm(500), Mm(500), 0);
        var end = op.TryGetProperty("end", out var eEl) ? ReadXyz(eEl) : bend + new XYZ(Mm(500), 0, 0);
        var hasLeader = !op.TryGetProperty("hasLeader", out var hl) || hl.GetBoolean();

        var faceRef = FindTopFaceReference(host, view)
            ?? throw Invalid($"Could not resolve a reference face on host element {host.Id.Value}.");

        SpotDimension spot;
        if (kind == "elevation")
        {
            spot = doc.Create.NewSpotElevation(view, faceRef, origin, bend, end, origin, hasLeader);
        }
        else if (kind == "coordinate")
        {
            spot = doc.Create.NewSpotCoordinate(view, faceRef, origin, bend, end, origin, hasLeader);
        }
        else
        {
            var slopeMethod = doc.Create.GetType().GetMethod("NewSpotSlope");
            if (slopeMethod is not null)
            {
                spot = (SpotDimension)(slopeMethod.Invoke(doc.Create, [view, faceRef, origin, bend, end, origin, hasLeader])
                    ?? throw Invalid("NewSpotSlope returned null."));
            }
            else
            {
                spot = doc.Create.NewSpotElevation(view, faceRef, origin, bend, end, origin, hasLeader);
            }
        }

        return new([spot.Id.Value], [])
        {
            Evidence = new { spotId = spot.Id.Value, kind, viewId = view.Id.Value, hostElementId = host.Id.Value }
        };
    }

    private static OperationReceipt ExecuteConfigureColorFillScheme(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var view = doc.GetElement(resolveId(JsonDefaults.Get(op, "viewId"))) as View ?? throw Invalid("viewId is not a View.");
        var catName = JsonDefaults.String(op, "category")!;
        var bic = Enum.Parse<BuiltInCategory>(catName, ignoreCase: true);
        var catId = new ElementId(bic);

        var schemes = NativeCollector.Run(doc,_c => _c.OfClass(typeof(ColorFillScheme)).Cast<ColorFillScheme>()
            .Where(s => s.CategoryId == catId).ToList());
        var schemeName = JsonDefaults.String(op, "schemeName");
        var scheme = (schemeName is not null
            ? schemes.FirstOrDefault(s => string.Equals(s.Name, schemeName, StringComparison.OrdinalIgnoreCase))
            : schemes.FirstOrDefault())
            ?? throw Invalid($"No ColorFillScheme found for category '{catName}'.");

        var updatedEntries = 0;
        if (op.TryGetProperty("entries", out var entriesEl))
        {
            var existing = scheme.GetEntries().ToList();
            foreach (var item in entriesEl.EnumerateArray())
            {
                var val = JsonDefaults.String(item, "value")!;
                var col = item.GetProperty("color");
                var rgb = new Color((byte)col.GetProperty("r").GetInt32(), (byte)col.GetProperty("g").GetInt32(), (byte)col.GetProperty("b").GetInt32());
                var match = existing.FirstOrDefault(e => string.Equals(e.Caption, val, StringComparison.OrdinalIgnoreCase) || string.Equals(e.GetStringValue(), val, StringComparison.OrdinalIgnoreCase));
                if (match is not null)
                {
                    match.Color = rgb;
                    scheme.UpdateEntry(match);
                    updatedEntries++;
                }
            }
        }

        view.SetColorFillSchemeId(catId, scheme.Id);

        return new([], [view.Id.Value, scheme.Id.Value])
        {
            Evidence = new { viewId = view.Id.Value, schemeId = scheme.Id.Value, schemeName = scheme.Name, updatedEntries }
        };
    }

    private static OperationReceipt ExecuteCreateRevisionCloud(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var view = doc.GetElement(resolveId(JsonDefaults.Get(op, "viewId"))) as View ?? throw Invalid("viewId is not a View.");
        ElementId revId;
        if (op.TryGetProperty("revisionId", out var ridEl))
        {
            revId = resolveId(ridEl);
        }
        else
        {
            var existingRev = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Revision)).FirstElementId());
            revId = existingRev != ElementId.InvalidElementId ? existingRev : Revision.Create(doc).Id;
        }

        var pts = op.GetProperty("boundary").EnumerateArray()
            .Select(p => new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), 0.0))
            .ToList();
        var curves = new List<Curve>();
        for (var i = 0; i < pts.Count; i++)
        {
            var a = pts[i];
            var b = pts[(i + 1) % pts.Count];
            if (a.DistanceTo(b) > 1e-4) curves.Add(Line.CreateBound(a, b));
        }

        var cloud = RevisionCloud.Create(doc, view, revId, curves);
        if (JsonDefaults.String(op, "comments") is { } comments)
        {
            var p = cloud.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS);
            if (p is not null && !p.IsReadOnly) p.Set(comments);
        }

        return new([cloud.Id.Value], [])
        {
            Evidence = new { revisionCloudId = cloud.Id.Value, viewId = view.Id.Value, revisionId = revId.Value }
        };
    }

    private static OperationReceipt ExecuteConfigureScheduleFormatting(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var schedule = doc.GetElement(resolveId(JsonDefaults.Get(op, "scheduleId"))) as ViewSchedule
            ?? throw Invalid("scheduleId is not a ViewSchedule.");
        var def = schedule.Definition;

        var fieldsByName = new Dictionary<string, ScheduleField>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < def.GetFieldCount(); i++)
        {
            var f = def.GetField(i);
            fieldsByName[f.GetName()] = f;
        }

        if (op.TryGetProperty("filters", out var filtersEl))
        {
            def.ClearFilters();
            foreach (var fEl in filtersEl.EnumerateArray())
            {
                var fname = JsonDefaults.String(fEl, "fieldName")!;
                if (!fieldsByName.TryGetValue(fname, out var field))
                    throw Invalid($"Schedule field '{fname}' was not found.");
                var ftStr = JsonDefaults.String(fEl, "filterType")!;
                var ft = Enum.Parse<ScheduleFilterType>(ftStr, ignoreCase: true);
                ScheduleFilter filter = fEl.TryGetProperty("value", out var valEl)
                    ? valEl.ValueKind switch
                    {
                        JsonValueKind.Number => new ScheduleFilter(field.FieldId, ft, valEl.GetDouble()),
                        _ => new ScheduleFilter(field.FieldId, ft, valEl.GetString() ?? string.Empty)
                    }
                    : new ScheduleFilter(field.FieldId, ft);
                def.AddFilter(filter);
            }
        }

        if (op.TryGetProperty("sortGroups", out var sgEl))
        {
            def.ClearSortGroupFields();
            foreach (var sEl in sgEl.EnumerateArray())
            {
                var fname = JsonDefaults.String(sEl, "fieldName")!;
                if (!fieldsByName.TryGetValue(fname, out var field))
                    throw Invalid($"Schedule field '{fname}' was not found.");
                var sg = new ScheduleSortGroupField(field.FieldId)
                {
                    SortOrder = !sEl.TryGetProperty("ascending", out var asc) || asc.GetBoolean()
                        ? ScheduleSortOrder.Ascending : ScheduleSortOrder.Descending,
                    ShowHeader = sEl.TryGetProperty("header", out var hdr) && hdr.GetBoolean(),
                    ShowFooter = sEl.TryGetProperty("footer", out var ftr) && ftr.GetBoolean(),
                    ShowBlankLine = sEl.TryGetProperty("blankLine", out var bl) && bl.GetBoolean()
                };
                def.AddSortGroupField(sg);
            }
        }

        if (op.TryGetProperty("showGrandTotal", out var sgt)) def.ShowGrandTotal = sgt.GetBoolean();
        if (op.TryGetProperty("showGrandTotalCount", out var sgtc)) def.ShowGrandTotalCount = sgtc.GetBoolean();
        if (op.TryGetProperty("itemizeEveryInstance", out var iei)) def.IsItemized = iei.GetBoolean();

        if (op.TryGetProperty("calculateTotalsFields", out var ctfEl))
        {
            foreach (var item in ctfEl.EnumerateArray())
            {
                var fname = item.GetString()!;
                if (fieldsByName.TryGetValue(fname, out var field) && field.CanDisplayMinMax())
                    field.DisplayType = ScheduleFieldDisplayType.Totals;
            }
        }

        return new([], [schedule.Id.Value])
        {
            Evidence = new { scheduleId = schedule.Id.Value, filterCount = def.GetFilterCount(), sortGroupCount = def.GetSortGroupFieldCount(), showGrandTotal = def.ShowGrandTotal }
        };
    }

    private static XYZ ReadXyz(JsonElement pt) => new(
        Mm(PlanRules.Number(pt, "xMm")),
        Mm(PlanRules.Number(pt, "yMm")),
        pt.TryGetProperty("zMm", out _) ? Mm(PlanRules.Number(pt, "zMm")) : 0.0);

    private static Reference? FindTopFaceReference(Element host, View view)
    {
        using var opt = new Options { ComputeReferences = true, View = view };
        var geom = host.get_Geometry(opt);
        if (geom is null) return null;
        PlanarFace? best = null;
        foreach (var obj in geom)
        {
            if (obj is not Solid solid) continue;
            foreach (Face f in solid.Faces)
            {
                if (f is PlanarFace pf && pf.FaceNormal.Z > 0.5)
                {
                    if (best is null || pf.Origin.Z > best.Origin.Z) best = pf;
                }
            }
        }
        return best?.Reference;
    }
}
