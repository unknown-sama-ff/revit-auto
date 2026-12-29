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

                var mullionIds = new List<long>();
                if (addMullion)
                {
                    MullionType? mType = item.TryGetProperty("mullionTypeId", out var mtEl)
                        ? doc.GetElement(resolveId(mtEl)) as MullionType
                        : NativeCollector.Run(doc,_c => _c.OfClass(typeof(MullionType)).Cast<MullionType>().FirstOrDefault());
                    if (mType is null)
                        throw Invalid("No native mullion type is available for the requested grid line.");
                    doc.Regenerate();
                    var segments = gridLine.ExistingSegmentCurves.Cast<Curve>()
                        .OrderBy(segment => segment.Distance(point)).ToArray();
                    if (segments.Length == 0)
                        throw Invalid("The native grid line has no existing segments to host mullions.");
                    var requestedSegments = oneSeg ? segments.Take(1).ToArray() : segments;
                    var added = gridLine.AddMullions(requestedSegments[0], mType, oneSeg);
                    if (added is not null)
                        createdIds.AddRange(added.Cast<ElementId>().Select(mid => mid.Value));
                    doc.Regenerate();
                    var candidates = grid.GetMullionIds()
                        .Select(mid => doc.GetElement(mid)).OfType<Mullion>().ToArray();
                    foreach (var segment in requestedSegments)
                    {
                        var center = segment.Evaluate(0.5, true);
                        var matches = candidates.Where(m => m.LocationCurve is { } c && c.Distance(center) <= Mm(0.1)).ToArray();
                        if (matches.Length != 1 || matches[0].GetTypeId() != mType.Id)
                            throw Invalid($"Curtain grid line {gridLine.Id.Value} did not read back a unique mullion of type {mType.Id.Value} on each requested segment.");
                        mullionIds.Add(matches[0].Id.Value);
                    }
                }

                addedGridLines.Add(new { axis, gridLineId = gridLine.Id.Value, mullionCount = mullionIds.Distinct().Count(), mullionIds = mullionIds.Distinct().ToArray() });
            }
            doc.Regenerate();
        }

        if (op.TryGetProperty("replacePanels", out var panels))
        {
            foreach (var item in panels.EnumerateArray())
            {
                var panelIds = grid.GetPanelIds().ToList();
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
                if (!panelIds.Contains(panelId))
                    throw Invalid($"Panel {panelId.Value} does not belong to curtain wall {wallId.Value}.");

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
                var keepUnpinned = wasPinned && JsonDefaults.Bool(item, "allowUnpinForOverride");
                var finalId = panelId;
                if (wasPinned) panelEl.Pinned = false;
                try
                {
                    var newId = panelEl.ChangeTypeId(targetType.Id);
                    finalId = newId != ElementId.InvalidElementId ? newId : panelId;
                }
                finally
                {
                    if (wasPinned && !keepUnpinned && doc.GetElement(finalId) is { } stillThere)
                        stillThere.Pinned = true;
                }
                doc.Regenerate();
                if (!grid.GetPanelIds().Contains(finalId) || doc.GetElement(finalId)?.GetTypeId() != targetType.Id)
                    throw Invalid($"Curtain panel {finalId.Value} did not retain the requested host/type after regeneration. For a type-driven panel, explicitly allow unpinning to keep a local type override.");
                var isPinned = doc.GetElement(finalId)!.Pinned;
                if (isPinned != (wasPinned && !keepUnpinned))
                    throw Invalid($"Curtain panel {finalId.Value} did not retain the reviewed pin state.");
                changedIds.Add(finalId.Value);
                replacedPanels.Add(new { panelId = finalId.Value, targetTypeId = targetType.Id.Value, targetTypeName = targetType.Name, wasPinned, isPinned, unpinnedForOverride = keepUnpinned });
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
        return (level?.ProjectElevation ?? 0.0) + baseOffset;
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
        var candidates = NativeCollector.Run(doc,_c => _c            .OfClass(typeof(ElementType))
            .Cast<ElementType>()
            .Where(t => t.Category?.BuiltInCategory is BuiltInCategory.OST_CurtainWallPanels or BuiltInCategory.OST_Doors or BuiltInCategory.OST_Windows or BuiltInCategory.OST_Walls).ToList());

        return candidates.FirstOrDefault(t =>
            string.Equals(t.Name, typeName, StringComparison.OrdinalIgnoreCase) &&
            (familyName is null || string.Equals(t.FamilyName, familyName, StringComparison.OrdinalIgnoreCase)));
    }
}
