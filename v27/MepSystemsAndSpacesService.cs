using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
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
                if (op.TryGetProperty("baseEquipmentId", out var be)) _ = checkElement(be);
                foreach (var item in op.GetProperty("elementIds").EnumerateArray()) _ = checkElement(item);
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
        Phase phase = op.TryGetProperty("phaseId", out var pidEl)
            ? doc.GetElement(resolveId(pidEl)) as Phase ?? throw Invalid("phaseId is not a Phase.")
            : doc.Phases.Cast<Phase>().LastOrDefault() ?? throw Invalid("No Phase found in document.");

        var newZoneMethod = doc.Create.GetType().GetMethod("NewZone", [typeof(Level), typeof(Phase)]);
        if (newZoneMethod is null)
            throw Invalid("Legacy Document.Create.NewZone is not available in this Revit version.");
        var zone = (Zone)(newZoneMethod.Invoke(doc.Create, [level, phase]) ?? throw Invalid("Failed to create HVAC Zone."));
        if (JsonDefaults.String(op, "name") is { } name) zone.Name = name;

        var addedSpaces = 0;
        if (op.TryGetProperty("spaceIds", out var sids))
        {
            var set = new SpaceSet();
            foreach (var item in sids.EnumerateArray())
            {
                if (doc.GetElement(resolveId(item)) is Space sp)
                {
                    set.Insert(sp);
                    addedSpaces++;
                }
            }
            if (addedSpaces > 0)
            {
                var addMethod = zone.GetType().GetMethod("AddSpaces", [typeof(SpaceSet)]);
                if (addMethod is not null) addMethod.Invoke(zone, [set]);
                else addedSpaces = 0;
            }
        }

        return new([zone.Id.Value], [])
        {
            Evidence = new { zoneId = zone.Id.Value, name = zone.Name, addedSpaces }
        };
    }

    private static OperationReceipt ExecuteCreateSystem(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var kind = JsonDefaults.String(op, "kind")!;
        var sysTypeStr = JsonDefaults.String(op, "systemType")!;

        Connector? baseConnector = null;
        if (op.TryGetProperty("baseEquipmentId", out var beEl))
        {
            var eq = doc.GetElement(resolveId(beEl));
            baseConnector = GetFirstConnector(eq, kind == "mechanical" ? Domain.DomainHvac : Domain.DomainPiping);
        }

        var connSet = new ConnectorSet();
        var domain = kind == "mechanical" ? Domain.DomainHvac : Domain.DomainPiping;
        foreach (var item in op.GetProperty("elementIds").EnumerateArray())
        {
            var el = doc.GetElement(resolveId(item));
            var c = GetFirstConnector(el, domain);
            if (c is not null) connSet.Insert(c);
        }
        if (connSet.IsEmpty)
            throw Invalid("No compatible MEP connectors found on elementIds.");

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

    private static double? SafeGet(Func<double> getter)
    {
        try { return getter(); } catch { return null; }
    }

    private static Connector? GetFirstConnector(Element? el, Domain domain)
    {
        if (el is null) return null;
        ConnectorManager? cm = el switch
        {
            FamilyInstance fi => fi.MEPModel?.ConnectorManager,
            MEPCurve mc => mc.ConnectorManager,
            _ => null
        };
        return cm?.Connectors.Cast<Connector>().FirstOrDefault(c => c.Domain == domain);
    }
}
