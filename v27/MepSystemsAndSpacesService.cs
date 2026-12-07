using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Analysis;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

// Controlled execution + read-only balance audit service for Slice #44:
// create_mep_space, create_hvac_zone, create_mep_system, revit.mep.system_balance.
internal static class MepSystemsAndSpacesService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        MepSystemsAndSpacesRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "create_mep_space":
            case "create_hvac_zone":
            {
                var lvl = checkElement(JsonDefaults.Get(op, "levelId"));
                if (lvl is not null && lvl is not Level) throw Invalid($"{kind} levelId must refer to a Level.");
                break;
            }
            case "create_mep_system":
                var mechanical = JsonDefaults.String(op, "kind") == "mechanical";
                if (op.TryGetProperty("baseEquipmentId", out var be) && checkElement(be) is { } equipment)
                    RequireSystemFamily(equipment, mechanical, isBase: true);
                foreach (var item in op.GetProperty("elementIds").EnumerateArray())
                    if (checkElement(item) is { } member)
                        RequireSystemFamily(member, mechanical, isBase: false);
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        MepSystemsAndSpacesRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "create_mep_space" => ExecuteCreateSpace(doc, op, resolveId),
            "create_hvac_zone" => ExecuteCreateZone(doc, op, resolveId),
            "create_mep_system" => ExecuteCreateSystem(doc, op, resolveId),
            _ => throw Invalid($"Unsupported MEP space/system operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteCreateSpace(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var level = doc.GetElement(resolveId(JsonDefaults.Get(op, "levelId"))) as Level ?? throw Invalid("levelId is not a Level.");
        var pt = op.GetProperty("point");
        var uv = new UV(Mm(PlanRules.Number(pt, "xMm")), Mm(PlanRules.Number(pt, "yMm")));
        var space = doc.Create.NewSpace(level, uv) ?? throw Invalid("Failed to create MEP Space.");

        if (JsonDefaults.String(op, "name") is { } name) space.Name = name;
        if (JsonDefaults.String(op, "number") is { } number) space.Number = number;
        if (op.TryGetProperty("limitOffsetMm", out _))
            space.LimitOffset = Mm(PlanRules.Number(op, "limitOffsetMm"));

        return new([space.Id.Value], [])
        {
            Evidence = new { spaceId = space.Id.Value, name = space.Name, number = space.Number, levelId = level.Id.Value }
        };
    }

    private static OperationReceipt ExecuteCreateZone(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var level = doc.GetElement(resolveId(JsonDefaults.Get(op, "levelId"))) as Level ?? throw Invalid("levelId is not a Level.");
        doc.Regenerate();
        var expectedPhase = op.TryGetProperty("phaseId", out var pidEl)
            ? (doc.GetElement(resolveId(pidEl)) as Phase ?? throw Invalid("phaseId is not a Phase.")).Id
            : null;
        var spaceIds = new HashSet<ElementId>();
        foreach (var item in op.GetProperty("spaceIds").EnumerateArray())
        {
            var id = resolveId(item);
            if (doc.GetElement(id) is not Space space || space.LevelId != level.Id ||
                !double.IsFinite(space.Area) || space.Area <= 0)
                throw Invalid("Each zone member must be a bounded MEP Space on the requested level.");
            var phaseId = space.get_Parameter(BuiltInParameter.ROOM_PHASE_ID)?.AsElementId() ?? space.CreatedPhaseId;
            if (phaseId == ElementId.InvalidElementId || (expectedPhase is not null && phaseId != expectedPhase))
                throw Invalid("Zone member phases must match the requested phase or one another.");
            expectedPhase ??= phaseId;
            if (!spaceIds.Add(id)) throw Invalid("Zone spaceIds must resolve to distinct spaces.");
        }

#if REVIT2025
        var name = JsonDefaults.String(op, "name") ?? $"HVAC Zone {spaceIds.Min(id => id.Value)}";
        var phase = doc.GetElement(expectedPhase!) as Phase ?? throw Invalid("Zone phase no longer resolves.");
        var spaces = new SpaceSet();
        foreach (var id in spaceIds)
        {
            var space = (Space)doc.GetElement(id);
            if (space.Zone is { IsDefaultZone: false })
                throw Invalid("Legacy Revit will not move a space out of an existing explicitly assigned zone.");
            spaces.Insert(space);
        }
        var zone = doc.Create.NewZone(level, phase) ?? throw Invalid("Revit returned no HVAC zone.");
        zone.Name = name;
        if (!zone.AddSpaces(spaces)) throw Invalid("Revit was unable to add the reviewed spaces.");
        doc.Regenerate();
        if (zone.Name != name || zone.LevelId != level.Id || !spaceIds.SetEquals(zone.Spaces.Cast<Space>().Select(space => space.Id)))
            throw Invalid("Native Legacy Revit HVAC zone readback did not match the requested name, level and spaces.");
        return new([zone.Id.Value], [])
        {
            Evidence = new { zoneId = zone.Id.Value, name = zone.Name, typeId = zone.GetTypeId().Value, createdType = false,
                addedSpaces = spaceIds.Count, spaceIds = spaceIds.Select(id => id.Value).Order().ToArray(),
                levelId = level.Id.Value, phaseId = phase.Id.Value, nativeReadbackVerified = true }
        };
#else
        const string typeName = "RevitAuto Space-Based HVAC Zone";
        var type = new FilteredElementCollector(doc).OfClass(typeof(SystemZoneElementType))
            .Cast<SystemZoneElementType>().SingleOrDefault(t => t.Name == typeName);
        var createdType = type is null;
        type ??= SystemZoneElementType.CreateSpaceBased(doc, typeName);
        if (type.GeometricDefinition != ZoneGeometricDefinition.Spaces)
            throw Invalid("The dedicated HVAC zone type is not space-based.");
        var name = JsonDefaults.String(op, "name") ?? $"HVAC Zone {spaceIds.Min(id => id.Value)}";
        var zone = GenericZone.CreateSpaceBased(doc, type.Id, name, SystemZoneData.Create(), level.Id, spaceIds);
        doc.Regenerate();
        if (zone is null || zone.Name != name || zone.LevelId != level.Id || zone.GetTypeId() != type.Id ||
            zone.GetDomainData() is not SystemZoneData || !spaceIds.SetEquals(zone.GetSpaceIds()))
            throw Invalid("Native HVAC zone readback did not match the requested name, level, type and spaces.");

        return new([zone.Id.Value], [])
        {
            Evidence = new { zoneId = zone.Id.Value, name = zone.Name, typeId = type.Id.Value, createdType,
                addedSpaces = spaceIds.Count, spaceIds = spaceIds.Select(id => id.Value).Order().ToArray(),
                levelId = level.Id.Value, phaseId = expectedPhase!.Value, nativeReadbackVerified = true }
        };
#endif
    }

    private static OperationReceipt ExecuteCreateSystem(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var kind = JsonDefaults.String(op, "kind")!;
        var sysTypeStr = JsonDefaults.String(op, "systemType")!;

        doc.Regenerate();
        var mechanical = kind == "mechanical";
        var baseId = op.TryGetProperty("baseEquipmentId", out var beEl) ? resolveId(beEl) : null;
        var baseConnector = baseId is null ? null :
            GetSystemConnector(RequireSystemFamily(doc.GetElement(baseId), mechanical, isBase: true), mechanical, sysTypeStr);
        var connSet = new ConnectorSet();
        var memberIds = new HashSet<ElementId>();
        foreach (var item in op.GetProperty("elementIds").EnumerateArray())
        {
            var id = resolveId(item);
            if (id == baseId || !memberIds.Add(id))
                throw Invalid("System members must be distinct and must not include base equipment.");
            connSet.Insert(GetSystemConnector(RequireSystemFamily(doc.GetElement(id), mechanical, isBase: false),
                mechanical, sysTypeStr));
        }

        MEPSystem created;
        if (kind == "mechanical")
        {
            var dt = Enum.Parse<DuctSystemType>(sysTypeStr, ignoreCase: true);
            created = doc.Create.NewMechanicalSystem(baseConnector, connSet, dt)
                ?? throw Invalid("Failed to create MechanicalSystem.");
        }
        else
        {
            var pt = Enum.Parse<PipeSystemType>(sysTypeStr, ignoreCase: true);
            created = doc.Create.NewPipingSystem(baseConnector, connSet, pt)
                ?? throw Invalid("Failed to create PipingSystem.");
        }

        return new([created.Id.Value], [])
        {
            Evidence = new { systemId = created.Id.Value, systemName = created.Name, kind, systemType = sysTypeStr }
        };
    }

    public static object SystemBalanceAudit(Document doc)
    {
        var mech = new FilteredElementCollector(doc).OfClass(typeof(MechanicalSystem)).Cast<MechanicalSystem>().ToList();
        var pipe = new FilteredElementCollector(doc).OfClass(typeof(PipingSystem)).Cast<PipingSystem>().ToList();

        var mechanicalSummary = mech.Select(s => new
        {
            id = s.Id.Value,
            name = s.Name,
            systemType = s.SystemType.ToString(),
            elementCount = s.Elements?.Size ?? 0,
            hasBaseEquipment = s.BaseEquipment is not null,
            flow = SafeGet(() => s.GetFlow())
        }).ToList();

        var pipingSummary = pipe.Select(s => new
        {
            id = s.Id.Value,
            name = s.Name,
            systemType = s.SystemType.ToString(),
            elementCount = s.Elements?.Size ?? 0,
            hasBaseEquipment = s.BaseEquipment is not null,
            flow = SafeGet(() => s.GetFlow()),
            staticPressure = SafeGet(() => s.GetStaticPressure())
        }).ToList();

        return new
        {
            mechanicalSystemCount = mechanicalSummary.Count,
            pipingSystemCount = pipingSummary.Count,
            unassignedBaseEquipmentCount = mechanicalSummary.Count(x => !x.hasBaseEquipment) + pipingSummary.Count(x => !x.hasBaseEquipment),
            mechanicalSystems = mechanicalSummary.Take(50).ToArray(),
            pipingSystems = pipingSummary.Take(50).ToArray()
        };
    }

    internal static object MechanicalSystemSnapshot(MechanicalSystem system)
    {
        var members = system.Elements?.Cast<Element>().Select(e => e.Id.Value).Order().Take(501).ToArray() ?? [];
        var flow = SafeGet(() => UnitUtils.ConvertFromInternalUnits(system.GetFlow(), UnitTypeId.LitersPerSecond));
        return new { systemType = system.SystemType.ToString(), system.Name, baseEquipmentId = system.BaseEquipment?.Id.Value,
            memberIds = members.Take(500).ToArray(), membersTruncated = members.Length > 500,
            flowLitersPerSecond = flow is double value && double.IsFinite(value) ? flow : null,
            readbackScope = "native-system-aggregate-not-branch-balance-certification" };
    }
    private static double? SafeGet(Func<double> getter)
    {
        try { return getter(); } catch { return null; }
    }

    private static FamilyInstance RequireSystemFamily(Element? element, bool mechanical, bool isBase)
    {
        if (element is not FamilyInstance family)
            throw Invalid("System connectors must belong to native family instances, not MEP curves.");
        if (mechanical && family.Category?.Id.Value != (long)BuiltInCategory.OST_MechanicalEquipment &&
            (isBase || family.Category?.Id.Value != (long)BuiltInCategory.OST_DuctTerminal))
            throw Invalid(isBase ? "The base of a mechanical system must be mechanical equipment."
                : "A mechanical system member must be mechanical equipment or an air terminal.");
        return family;
    }

    private static Connector GetSystemConnector(FamilyInstance family, bool mechanical, string systemType)
    {
        var domain = mechanical ? Domain.DomainHvac : Domain.DomainPiping;
        var matches = family.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>()
            .Where(c => c.Domain == domain && c.ConnectorType == ConnectorType.End && c.MEPSystem is null &&
                        (mechanical ? c.DuctSystemType.ToString() : c.PipeSystemType.ToString()) == systemType)
            .Take(2).ToArray();
        if (matches is not { Length: 1 })
            throw Invalid($"Family instance {family.Id.Value} has no unique unassigned {systemType} end connector.");
        return matches[0];
    }
}
