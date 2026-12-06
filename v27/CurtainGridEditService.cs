using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #32: edit_curtain_grid.
internal static class CurtainGridEditService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        CurtainGridEditRules.Validate(op);
        var wallEl = checkElement(JsonDefaults.Get(op, "wallId"));
        if (wallEl is not null)
        {
            if (wallEl is not Wall wall || wall.CurtainGrid is null)
                throw Invalid("edit_curtain_grid wallId must refer to a Curtain Wall with an active CurtainGrid.");
        }

        if (op.TryGetProperty("addGridLines", out var grids))
        {
            foreach (var g in grids.EnumerateArray())
            {
                if (g.TryGetProperty("mullionTypeId", out var mtEl))
                {
                    var mt = checkElement(mtEl);
                    if (mt is not null && mt is not MullionType)
                        throw Invalid("addGridLines.mullionTypeId must refer to a MullionType.");
                }
            }
        }

        if (op.TryGetProperty("replacePanels", out var panels))
        {
            foreach (var p in panels.EnumerateArray())
            {
                if (p.TryGetProperty("targetTypeId", out var ttEl))
                {
                    var tt = checkElement(ttEl);
                    if (tt is not null && tt is not ElementType)
                        throw Invalid("replacePanels.targetTypeId must refer to an ElementType.");
                }
                else if (JsonDefaults.String(p, "targetTypeName") is { } typeName)
                {
                    var famName = JsonDefaults.String(p, "targetFamilyName");
                    if (FindPanelTypeByName(doc, famName, typeName) is null)
                        throw Invalid($"Panel type '{(famName is null ? typeName : $"{famName}:{typeName}")}' was not found.");
                }
            }
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        CurtainGridEditRules.Validate(op);
        var wallId = resolveId(JsonDefaults.Get(op, "wallId"));
        if (doc.GetElement(wallId) is not Wall wall || wall.CurtainGrid is not { } grid)
            throw Invalid($"wallId {wallId.Value} is not a Curtain Wall with a CurtainGrid.");

        var locCurve = (wall.Location as LocationCurve)?.Curve
            ?? throw Invalid($"Curtain wall {wallId.Value} has no LocationCurve.");
        var baseElevation = GetWallBaseElevation(doc, wall);
        var wallHeight = GetWallHeight(wall);
        var wallLength = locCurve.Length;

        var createdIds = new List<long>();
        var changedIds = new List<long> { wall.Id.Value };
        var addedGridLines = new List<object>();
        var replacedPanels = new List<object>();

        if (op.TryGetProperty("addGridLines", out var grids))
        {
            foreach (var item in grids.EnumerateArray())
            {
                var axis = JsonDefaults.String(item, "axis")!;
                var isU = axis == "U"; // In Revit CurtainWall: U lines are horizontal (varying Z), V lines are vertical (varying along wall curve).
                var oneSeg = item.TryGetProperty("oneSegmentOnly", out var oso) && oso.GetBoolean();
                var addMullion = item.TryGetProperty("addMullion", out var am) && am.GetBoolean();

                XYZ point;
                if (isU)
                {
                    var zOffset = item.TryGetProperty("positionMm", out _)
                        ? Mm(PlanRules.Number(item, "positionMm"))
                        : wallHeight * PlanRules.Number(item, "fraction");
                    var mid = locCurve.Evaluate(0.5, true);
                    point = new XYZ(mid.X, mid.Y, baseElevation + zOffset);
                }
                else
                {
                    var frac = item.TryGetProperty("positionMm", out _)
                        ? Math.Clamp(Mm(PlanRules.Number(item, "positionMm")) / Math.Max(wallLength, 1e-6), 0.01, 0.99)
                        : PlanRules.Number(item, "fraction");
                    var ptOnCurve = locCurve.Evaluate(frac, true);
                    point = new XYZ(ptOnCurve.X, ptOnCurve.Y, baseElevation + wallHeight * 0.5);
                }

                var gridLine = grid.AddGridLine(isU, point, oneSeg);
                if (gridLine is null)
                    throw Invalid($"Failed to add {axis} curtain grid line on wall {wallId.Value}.");
                createdIds.Add(gridLine.Id.Value);

                var mullionCount = 0;
                if (addMullion)
                {
                    MullionType? mType = item.TryGetProperty("mullionTypeId", out var mtEl)
                        ? doc.GetElement(resolveId(mtEl)) as MullionType
                        : new FilteredElementCollector(doc).OfClass(typeof(MullionType)).Cast<MullionType>().FirstOrDefault();
                    if (mType is not null)
                    {
                        var mullions = gridLine.AddMullions(gridLine.FullCurve, mType, oneSeg);
                        if (mullions is not null)
                        {
                            foreach (ElementId mid in mullions)
                            {
                                createdIds.Add(mid.Value);
                                mullionCount++;
                            }
                        }
                    }
                }

                addedGridLines.Add(new { axis, gridLineId = gridLine.Id.Value, mullionCount });
            }
            doc.Regenerate();
        }

        if (op.TryGetProperty("replacePanels", out var panels))
        {
            var panelIds = grid.GetPanelIds().ToList();
            foreach (var item in panels.EnumerateArray())
            {
                ElementId panelId;
                if (item.TryGetProperty("panelId", out var pidEl))
                {
                    panelId = resolveId(pidEl);
                }
                else
                {
                    var idx = item.GetProperty("panelIndex").GetInt32();
                    if (idx < 0 || idx >= panelIds.Count)
                        throw Invalid($"replacePanels.panelIndex {idx} is out of range (wall has {panelIds.Count} panels).");
                    panelId = panelIds[idx];
                }

                var panelEl = doc.GetElement(panelId)
                    ?? throw Invalid($"Panel element {panelId.Value} was not found.");

                ElementType targetType;
                if (item.TryGetProperty("targetTypeId", out var ttEl))
                {
                    targetType = doc.GetElement(resolveId(ttEl)) as ElementType
                        ?? throw Invalid("replacePanels.targetTypeId did not resolve to an ElementType.");
                }
                else
                {
                    var famName = JsonDefaults.String(item, "targetFamilyName");
                    var typeName = JsonDefaults.String(item, "targetTypeName")!;
                    targetType = FindPanelTypeByName(doc, famName, typeName)
                        ?? throw Invalid($"Panel type '{typeName}' was not found.");
                }

                if (targetType is FamilySymbol fs && !fs.IsActive)
                {
                    fs.Activate();
                    doc.Regenerate();
                }

                var wasPinned = panelEl.Pinned;
                if (wasPinned) panelEl.Pinned = false;
                try
                {
                    var newId = panelEl.ChangeTypeId(targetType.Id);
                    var finalId = newId != ElementId.InvalidElementId ? newId : panelEl.Id;
                    changedIds.Add(finalId.Value);
                    replacedPanels.Add(new { panelId = finalId.Value, targetTypeId = targetType.Id.Value, targetTypeName = targetType.Name });
                }
                finally
                {
                    if (wasPinned && doc.GetElement(panelEl.Id) is { } stillThere)
                        stillThere.Pinned = true;
                }
            }
        }

        return new(createdIds, changedIds.Distinct().ToList())
        {
            Evidence = new { wallId = wall.Id.Value, addedGridLines, replacedPanels }
        };
    }

    private static double GetWallBaseElevation(Document doc, Wall wall)
    {
        var level = doc.GetElement(wall.LevelId) as Level;
        var baseOffset = wall.get_Parameter(BuiltInParameter.WALL_BASE_OFFSET)?.AsDouble() ?? 0.0;
        return (level?.Elevation ?? 0.0) + baseOffset;
    }

    private static double GetWallHeight(Wall wall)
    {
        var h = wall.get_Parameter(BuiltInParameter.WALL_USER_HEIGHT_PARAM)?.AsDouble() ?? 0.0;
        if (h > 1e-4) return h;
        var bb = wall.get_BoundingBox(null);
        return bb is not null ? Math.Max(bb.Max.Z - bb.Min.Z, 1.0) : UnitUtils.ConvertToInternalUnits(3000.0, UnitTypeId.Millimeters);
    }

    private static ElementType? FindPanelTypeByName(Document doc, string? familyName, string typeName)
    {
        var candidates = new FilteredElementCollector(doc)
            .OfClass(typeof(ElementType))
            .Cast<ElementType>()
            .Where(t => t.Category?.BuiltInCategory is BuiltInCategory.OST_CurtainWallPanels or BuiltInCategory.OST_Doors or BuiltInCategory.OST_Windows or BuiltInCategory.OST_Walls);

        return candidates.FirstOrDefault(t =>
            string.Equals(t.Name, typeName, StringComparison.OrdinalIgnoreCase) &&
            (familyName is null || string.Equals(t.FamilyName, familyName, StringComparison.OrdinalIgnoreCase)));
    }
}
