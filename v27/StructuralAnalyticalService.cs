using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

// Controlled execution + read-only audit service for Slice #43:
// create_analytical_member, create_analytical_panel, revit.structural.analytical_audit.
internal static class StructuralAnalyticalService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        StructuralAnalyticalRules.Validate(op);
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        StructuralAnalyticalRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "create_analytical_member" => ExecuteCreateMember(doc, op),
            "create_analytical_panel" => ExecuteCreatePanel(doc, op),
            _ => throw Invalid($"Unsupported analytical operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteCreateMember(Document doc, JsonElement op)
    {
        var sEl = op.GetProperty("start");
        var eEl = op.GetProperty("end");
        var s = new XYZ(Mm(PlanRules.Number(sEl, "xMm")), Mm(PlanRules.Number(sEl, "yMm")), Mm(PlanRules.Number(sEl, "zMm")));
        var e = new XYZ(Mm(PlanRules.Number(eEl, "xMm")), Mm(PlanRules.Number(eEl, "yMm")), Mm(PlanRules.Number(eEl, "zMm")));

        var member = AnalyticalMember.Create(doc, Line.CreateBound(s, e))
            ?? throw Invalid("Failed to create AnalyticalMember.");

        if (JsonDefaults.String(op, "structuralRole") is { } roleName)
        {
            member.StructuralRole = roleName switch
            {
                "Beam" => AnalyticalStructuralRole.StructuralRoleBeam,
                "Column" => AnalyticalStructuralRole.StructuralRoleColumn,
                "Girder" => AnalyticalStructuralRole.StructuralRoleGirder,
                _ => AnalyticalStructuralRole.StructuralRoleMember
            };
        }

        return new([member.Id.Value], [])
        {
            Evidence = new { analyticalMemberId = member.Id.Value, structuralRole = member.StructuralRole.ToString() }
        };
    }

    private static OperationReceipt ExecuteCreatePanel(Document doc, JsonElement op)
    {
        var pts = op.GetProperty("boundary").EnumerateArray()
            .Select(p => new XYZ(
                Mm(PlanRules.Number(p, "xMm")),
                Mm(PlanRules.Number(p, "yMm")),
                p.TryGetProperty("zMm", out _) ? Mm(PlanRules.Number(p, "zMm")) : 0.0))
            .ToList();
        var loop = new CurveLoop();
        for (var i = 0; i < pts.Count; i++)
        {
            var a = pts[i];
            var b = pts[(i + 1) % pts.Count];
            if (a.DistanceTo(b) > 1e-4) loop.Append(Line.CreateBound(a, b));
        }

        var panel = AnalyticalPanel.Create(doc, loop)
            ?? throw Invalid("Failed to create AnalyticalPanel.");

        if (JsonDefaults.String(op, "structuralRole") is { } roleName)
        {
            panel.StructuralRole = roleName switch
            {
                "Floor" => AnalyticalStructuralRole.StructuralRoleFloor,
                "Wall" => AnalyticalStructuralRole.StructuralRoleWall,
                _ => AnalyticalStructuralRole.StructuralRolePanel
            };
        }
        if (op.TryGetProperty("thicknessMm", out _))
            panel.Thickness = Mm(PlanRules.Number(op, "thicknessMm"));

        return new([panel.Id.Value], [])
        {
            Evidence = new { analyticalPanelId = panel.Id.Value, structuralRole = panel.StructuralRole.ToString() }
        };
    }

    public static object Audit(Document doc)
    {
        var members = new FilteredElementCollector(doc).OfClass(typeof(AnalyticalMember)).Cast<AnalyticalMember>().ToList();
        var panels = new FilteredElementCollector(doc).OfClass(typeof(AnalyticalPanel)).Cast<AnalyticalPanel>().ToList();

        // Cluster member endpoints within 25 mm tolerance to detect connected vs dangling analytical nodes.
        var tolFt = Mm(25.0);
        var endpoints = new List<(long MemberId, XYZ Pt)>();
        foreach (var m in members)
        {
            var c = m.GetCurve();
            if (c is null) continue;
            endpoints.Add((m.Id.Value, c.GetEndPoint(0)));
            endpoints.Add((m.Id.Value, c.GetEndPoint(1)));
        }

        var connectedEndpoints = 0;
        var danglingMemberIds = new HashSet<long>();
        for (var i = 0; i < endpoints.Count; i++)
        {
            var hasNeighbor = false;
            for (var j = 0; j < endpoints.Count; j++)
            {
                if (i == j || endpoints[i].MemberId == endpoints[j].MemberId) continue;
                if (endpoints[i].Pt.DistanceTo(endpoints[j].Pt) <= tolFt)
                {
                    hasNeighbor = true;
                    break;
                }
            }
            if (hasNeighbor) connectedEndpoints++;
            else danglingMemberIds.Add(endpoints[i].MemberId);
        }

        return new
        {
            analyticalMemberCount = members.Count,
            analyticalPanelCount = panels.Count,
            totalMemberEndpoints = endpoints.Count,
            connectedEndpoints,
            danglingEndpoints = endpoints.Count - connectedEndpoints,
            danglingMemberSampleIds = danglingMemberIds.Take(20).ToArray()
        };
    }
}
