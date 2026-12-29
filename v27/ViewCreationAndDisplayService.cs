using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class ViewCreationAndDisplayService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        ViewCreationAndDisplayRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "create_view_3d":
                EnsureUniqueViewName(doc, JsonDefaults.String(op, "name")!);
                ResolveViewFamilyType(doc, op, ViewFamily.ThreeDimensional, checkElement);
                break;
            case "create_view_section":
                EnsureUniqueViewName(doc, JsonDefaults.String(op, "name")!);
                ResolveViewFamilyType(doc, op, ViewFamily.Section, checkElement);
                break;
            case "set_view_display":
                var v = checkElement(JsonDefaults.Get(op, "viewId"));
                if (v is not null)
                {
                    if (v is not View view) throw Invalid("set_view_display viewId must refer to a View.");
                    if (op.TryGetProperty("sectionBox", out _) && view is not View3D)
                        throw Invalid("sectionBox requires a View3D target.");
                }
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        ViewCreationAndDisplayRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "create_view_3d" => ExecuteCreateView3D(doc, op, resolveId),
            "create_view_section" => ExecuteCreateViewSection(doc, op, resolveId),
            "set_view_display" => ExecuteSetViewDisplay(doc, op, resolveId),
            _ => throw Invalid($"Unsupported view operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteCreateView3D(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var name = JsonDefaults.String(op, "name")!;
        EnsureUniqueViewName(doc, name);
        var vft = ResolveViewFamilyTypeExec(doc, op, ViewFamily.ThreeDimensional, resolveId);
        var view = JsonDefaults.Bool(op, "perspective")
            ? View3D.CreatePerspective(doc, vft.Id)
            : View3D.CreateIsometric(doc, vft.Id);
        view.Name = name;

        if (op.TryGetProperty("camera", out var cam))
        {
            var eye = Point3D(cam.GetProperty("eye"));
            var target = Point3D(cam.GetProperty("target"));
            var forward = (target - eye).Normalize();
            var upHint = cam.TryGetProperty("up", out var upEl)
                ? new XYZ(PlanRules.Number(upEl, "x"), PlanRules.Number(upEl, "y"), PlanRules.Number(upEl, "z")).Normalize()
                : XYZ.BasisZ;
            var right = forward.CrossProduct(upHint);
            if (right.GetLength() < 1e-6) right = forward.CrossProduct(XYZ.BasisY);
            right = right.Normalize();
            var orthoUp = right.CrossProduct(forward).Normalize();
            view.SetOrientation(new ViewOrientation3D(eye, orthoUp, forward));
        }

        if (op.TryGetProperty("sectionBox", out var sb))
        {
            view.SetSectionBox(ReadSectionBox(sb));
            view.IsSectionBoxActive = true;
        }

        ApplyCommonViewSettings(view, op);
        return new([view.Id.Value], []) { Evidence = new { viewId = view.Id.Value, name = view.Name, isPerspective = view.IsPerspective } };
    }

    private static OperationReceipt ExecuteCreateViewSection(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var name = JsonDefaults.String(op, "name")!;
        EnsureUniqueViewName(doc, name);
        var vft = ResolveViewFamilyTypeExec(doc, op, ViewFamily.Section, resolveId);
        var s = JsonDefaults.Get(op, "start");
        var e = JsonDefaults.Get(op, "end");
        var p1 = new XYZ(Mm(PlanRules.Number(s, "xMm")), Mm(PlanRules.Number(s, "yMm")), 0);
        var p2 = new XYZ(Mm(PlanRules.Number(e, "xMm")), Mm(PlanRules.Number(e, "yMm")), 0);
        var dir = p2 - p1;
        var halfLen = dir.GetLength() * 0.5;
        var right = dir.Normalize();
        var up = XYZ.BasisZ;
        var viewDir = right.CrossProduct(up).Normalize(); // right-handed: right x up = out-of-screen toward viewer

        var xform = Transform.Identity;
        xform.Origin = (p1 + p2) * 0.5;
        xform.BasisX = right;
        xform.BasisY = up;
        xform.BasisZ = viewDir;

        var bbox = new BoundingBoxXYZ
        {
            Transform = xform,
            Min = new XYZ(-halfLen, Mm(PlanRules.Number(op, "minZMm")), -Mm(PlanRules.Number(op, "depthMm"))),
            Max = new XYZ(halfLen, Mm(PlanRules.Number(op, "maxZMm")), 0)
        };

        var view = ViewSection.CreateSection(doc, vft.Id, bbox);
        view.Name = name;
        if (op.TryGetProperty("scale", out var scEl)) view.Scale = scEl.GetInt32();
        return new([view.Id.Value], []) { Evidence = new { viewId = view.Id.Value, name = view.Name, scale = view.Scale } };
    }

    private static OperationReceipt ExecuteSetViewDisplay(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var viewId = resolveId(JsonDefaults.Get(op, "viewId"));
        var view = doc.GetElement(viewId) as View ?? throw Invalid($"View {viewId.Value} was not found.");

        ApplyCommonViewSettings(view, op);

        if (op.TryGetProperty("sectionBox", out var sb))
        {
            if (view is not View3D v3d) throw Invalid("sectionBox requires a View3D.");
            if (sb.ValueKind == JsonValueKind.Null) v3d.IsSectionBoxActive = false;
            else { v3d.SetSectionBox(ReadSectionBox(sb)); v3d.IsSectionBoxActive = true; }
        }

        if (op.TryGetProperty("hideElementIds", out var hideArr))
        {
            var ids = hideArr.EnumerateArray().Select(resolveId).Where(id => view.CanCategoryBeHidden(doc.GetElement(id)?.Category?.Id ?? ElementId.InvalidElementId) || true).ToList();
            if (ids.Count > 0) view.HideElements(ids);
        }

        if (op.TryGetProperty("unhideElementIds", out var unhideArr))
        {
            var ids = unhideArr.EnumerateArray().Select(resolveId).ToList();
            if (ids.Count > 0) view.UnhideElements(ids);
        }

        if (op.TryGetProperty("elementOverrides", out var ovArr))
        {
            var solidFillId = NativeCollector.Run(doc,_c => _c.OfClass(typeof(FillPatternElement))
                .Cast<FillPatternElement>()
                .FirstOrDefault(fp => fp.GetFillPattern().IsSolidFill))?.Id ?? ElementId.InvalidElementId;

            foreach (var item in ovArr.EnumerateArray())
            {
                var targetId = resolveId(item.GetProperty("elementId"));
                if (JsonDefaults.Bool(item, "reset"))
                {
                    view.SetElementOverrides(targetId, new OverrideGraphicSettings());
                    continue;
                }
                var ogs = view.GetElementOverrides(targetId);
                if (item.TryGetProperty("surfaceColor", out var cEl))
                {
                    var color = new Color((byte)cEl.GetProperty("red").GetInt32(), (byte)cEl.GetProperty("green").GetInt32(), (byte)cEl.GetProperty("blue").GetInt32());
                    ogs.SetSurfaceForegroundPatternColor(color);
                    if (solidFillId != ElementId.InvalidElementId) ogs.SetSurfaceForegroundPatternId(solidFillId);
                    ogs.SetSurfaceForegroundPatternVisible(true);
                }
                if (item.TryGetProperty("transparency", out var trEl))
                    ogs.SetSurfaceTransparency(trEl.GetInt32());
                if (item.TryGetProperty("halftone", out var htEl))
                    ogs.SetHalftone(htEl.GetBoolean());
                view.SetElementOverrides(targetId, ogs);
            }
        }

        var clutter=JsonDefaults.Array(op,"hideClutterCategories").Select(x=>Enum.Parse<BuiltInCategory>(x.GetString()!)).ToArray();
        var hidden=new List<ElementId>();
        var unsupported=new List<string>();
        foreach(var category in clutter){
            var id=new ElementId(category);
            if(!view.CanCategoryBeHidden(id)){unsupported.Add(category.ToString());continue;}

            view.SetCategoryHidden(id,true);
            hidden.Add(id);
        }
        void VerifyClutter(){
            if(hidden.Any(id=>!view.GetCategoryHidden(id)))throw Invalid("Reviewed clutter visibility did not persist.");
        }
        VerifyClutter();
        return new([], [view.Id.Value]) { Evidence = new { viewId = view.Id.Value, displayStyle = view.DisplayStyle.ToString(), detailLevel = view.DetailLevel.ToString(), hiddenClutterCategoryIds=hidden.Select(x=>x.Value).ToArray(), unsupportedClutterCategories=unsupported }, VerifyBimReadback=hidden.Count>0?VerifyClutter:null };
    }

    private static void ApplyCommonViewSettings(View view, JsonElement op)
    {
        if (JsonDefaults.String(op, "displayStyle") is { } ds && Enum.TryParse<DisplayStyle>(ds, out var style))
            view.DisplayStyle = style;
        if (JsonDefaults.String(op, "detailLevel") is { } dl && Enum.TryParse<ViewDetailLevel>(dl, out var level))
            view.DetailLevel = level;
    }

    private static BoundingBoxXYZ ReadSectionBox(JsonElement sb) => new()
    {
        Min = Point3D(sb.GetProperty("min")),
        Max = Point3D(sb.GetProperty("max"))
    };

    private static XYZ Point3D(JsonElement p) =>
        new(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), Mm(PlanRules.Number(p, "zMm")));

    private static void EnsureUniqueViewName(Document doc, string name)
    {
        if (NativeCollector.Run(doc,_c => _c.OfClass(typeof(View)).Cast<View>().Any(v => v.Name == name)))
            throw Invalid($"View name '{name}' already exists.");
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
}
