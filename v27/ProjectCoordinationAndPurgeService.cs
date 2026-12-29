using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #39:
// configure_project_coordinates, create_model_group, place_model_group, purge_unused_elements.
internal static class ProjectCoordinationAndPurgeService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        ProjectCoordinationAndPurgeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "create_model_group":
                foreach (var item in op.GetProperty("elementIds").EnumerateArray())
                    _ = checkElement(item);
                break;

            case "place_model_group":
                if (op.TryGetProperty("groupTypeId", out var gtid))
                {
                    var gt = checkElement(gtid);
                    if (gt is not null && gt is not GroupType)
                        throw Invalid("place_model_group groupTypeId must refer to a GroupType.");
                }
                else if (JsonDefaults.String(op, "groupName") is { } name)
                {
                    var exists = NativeCollector.Run(doc,_c => _c.OfClass(typeof(GroupType)).Cast<GroupType>()
                        .Any(g => string.Equals(g.Name, name, StringComparison.OrdinalIgnoreCase)));
                    if (!exists)
                        throw Invalid($"GroupType '{name}' was not found.");
                }
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        ProjectCoordinationAndPurgeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "configure_project_coordinates" => ExecuteConfigureCoordinates(doc, op),
            "create_model_group" => ExecuteCreateGroup(doc, op, resolveId),
            "place_model_group" => ExecutePlaceGroup(doc, op, resolveId),
            "purge_unused_elements" => ExecutePurgeUnused(doc, op),
            _ => throw Invalid($"Unsupported coordination/purge operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteConfigureCoordinates(Document doc, JsonElement op)
    {
        var location = doc.ActiveProjectLocation;
        var current = location.GetProjectPosition(XYZ.Zero);

        var ew = op.TryGetProperty("eastWestMm", out _) ? Mm(PlanRules.Number(op, "eastWestMm")) : current.EastWest;
        var ns = op.TryGetProperty("northSouthMm", out _) ? Mm(PlanRules.Number(op, "northSouthMm")) : current.NorthSouth;
        var elev = op.TryGetProperty("elevationMm", out _) ? Mm(PlanRules.Number(op, "elevationMm")) : current.Elevation;
        var angle = op.TryGetProperty("angleToTrueNorthDeg", out _)
            ? PlanRules.Number(op, "angleToTrueNorthDeg") * Math.PI / 180.0
            : current.Angle;

        var updated = new ProjectPosition(ew, ns, elev, angle);
        location.SetProjectPosition(XYZ.Zero, updated);

        return new([], [location.Id.Value])
        {
            Evidence = new
            {
                projectLocationId = location.Id.Value,
                eastWestMm = UnitUtils.ConvertFromInternalUnits(ew, UnitTypeId.Millimeters),
                northSouthMm = UnitUtils.ConvertFromInternalUnits(ns, UnitTypeId.Millimeters),
                elevationMm = UnitUtils.ConvertFromInternalUnits(elev, UnitTypeId.Millimeters),
                angleToTrueNorthDeg = angle * 180.0 / Math.PI
            }
        };
    }

    private static OperationReceipt ExecuteCreateGroup(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var ids = new List<ElementId>();
        foreach (var item in op.GetProperty("elementIds").EnumerateArray())
            ids.Add(resolveId(item));

        var group = doc.Create.NewGroup(ids) ?? throw Invalid("Failed to create model group.");
        if (JsonDefaults.String(op, "groupName") is { } name)
            group.GroupType.Name = name;

        return new([group.Id.Value], [])
        {
            Evidence = new { groupId = group.Id.Value, groupTypeId = group.GroupType.Id.Value, groupName = group.GroupType.Name, memberCount = ids.Count }
        };
    }

    private static OperationReceipt ExecutePlaceGroup(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        GroupType groupType;
        if (op.TryGetProperty("groupTypeId", out var gtid))
        {
            groupType = doc.GetElement(resolveId(gtid)) as GroupType
                ?? throw Invalid("groupTypeId did not resolve to a GroupType.");
        }
        else
        {
            var name = JsonDefaults.String(op, "groupName")!;
            groupType = NativeCollector.Run(doc,_c => _c.OfClass(typeof(GroupType)).Cast<GroupType>()
                .FirstOrDefault(g => string.Equals(g.Name, name, StringComparison.OrdinalIgnoreCase))
)
                ?? throw Invalid($"GroupType '{name}' was not found.");
        }

        var ptEl = op.GetProperty("point");
        var pt = new XYZ(
            Mm(PlanRules.Number(ptEl, "xMm")),
            Mm(PlanRules.Number(ptEl, "yMm")),
            ptEl.TryGetProperty("zMm", out _) ? Mm(PlanRules.Number(ptEl, "zMm")) : 0.0);

        var placed = doc.Create.PlaceGroup(pt, groupType) ?? throw Invalid("Failed to place model group.");
        return new([placed.Id.Value], [])
        {
            Evidence = new { groupId = placed.Id.Value, groupTypeId = groupType.Id.Value, groupName = groupType.Name }
        };
    }

    private static OperationReceipt ExecutePurgeUnused(Document doc, JsonElement op)
    {
        var dryRun = !op.TryGetProperty("dryRun", out var dr) || dr.GetBoolean();
        var maxDelete = op.TryGetProperty("maxDeleteCount", out var mc) ? mc.GetInt32() : 100;

        HashSet<BuiltInCategory>? allowedCats = null;
        if (op.TryGetProperty("categories", out var catsEl))
        {
            allowedCats = new HashSet<BuiltInCategory>();
            foreach (var c in catsEl.EnumerateArray())
                if (Enum.TryParse<BuiltInCategory>(c.GetString(), true, out var bic))
                    allowedCats.Add(bic);
        }

        var unused = doc.GetUnusedElements(new HashSet<ElementId>());
        var candidates = new List<ElementId>();
        foreach (var id in unused)
        {
            var el = doc.GetElement(id);
            if (el is null) continue;
            if (allowedCats is not null)
            {
                if (el.Category is null || !allowedCats.Contains(el.Category.BuiltInCategory))
                    continue;
            }
            candidates.Add(id);
            if (candidates.Count >= maxDelete) break;
        }

        var deletedCount = 0;
        if (!dryRun && candidates.Count > 0)
        {
            var deleted = doc.Delete(candidates);
            deletedCount = deleted.Count;
        }

        return new([], [])
        {
            Evidence = new { dryRun, totalUnusedDetected = unused.Count, candidateCount = candidates.Count, deletedCount }
        };
    }
}
