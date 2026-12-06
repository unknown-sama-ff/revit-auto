using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #34:
// switch_join_order, unjoin_geometry, cut_geometry_void.
internal static class GeometryCutAndJoinService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        GeometryCutAndJoinRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "switch_join_order":
            case "unjoin_geometry":
                _ = checkElement(JsonDefaults.Get(op, "firstElementId"));
                _ = checkElement(JsonDefaults.Get(op, "secondElementId"));
                break;

            case "cut_geometry_void":
                _ = checkElement(JsonDefaults.Get(op, "hostElementId"));
                _ = checkElement(JsonDefaults.Get(op, "cutterElementId"));
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        GeometryCutAndJoinRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "switch_join_order" => ExecuteSwitchJoinOrder(doc, op, resolveId),
            "unjoin_geometry" => ExecuteUnjoinGeometry(doc, op, resolveId),
            "cut_geometry_void" => ExecuteCutGeometryVoid(doc, op, resolveId),
            _ => throw Invalid($"Unsupported geometry cut/join operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteSwitchJoinOrder(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var first = GetRequiredElement(doc, resolveId(JsonDefaults.Get(op, "firstElementId")), "firstElementId");
        var second = GetRequiredElement(doc, resolveId(JsonDefaults.Get(op, "secondElementId")), "secondElementId");
        var autoJoin = op.TryGetProperty("autoJoinIfNeeded", out var aj) && aj.GetBoolean();

        var joinedNow = false;
        if (!JoinGeometryUtils.AreElementsJoined(doc, first, second))
        {
            if (!autoJoin)
                throw Invalid($"Elements {first.Id.Value} and {second.Id.Value} are not joined; set autoJoinIfNeeded=true to join first.");
            JoinGeometryUtils.JoinGeometry(doc, first, second);
            joinedNow = true;
        }

        JoinGeometryUtils.SwitchJoinOrder(doc, first, second);
        var firstCutting = JoinGeometryUtils.IsCuttingElementInJoin(doc, first, second);
        return new([], [first.Id.Value, second.Id.Value])
        {
            Evidence = new { firstElementId = first.Id.Value, secondElementId = second.Id.Value, joinedNow, firstIsCutting = firstCutting }
        };
    }

    private static OperationReceipt ExecuteUnjoinGeometry(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var first = GetRequiredElement(doc, resolveId(JsonDefaults.Get(op, "firstElementId")), "firstElementId");
        var second = GetRequiredElement(doc, resolveId(JsonDefaults.Get(op, "secondElementId")), "secondElementId");

        var wasJoined = JoinGeometryUtils.AreElementsJoined(doc, first, second);
        if (wasJoined)
            JoinGeometryUtils.UnjoinGeometry(doc, first, second);

        return new([], wasJoined ? [first.Id.Value, second.Id.Value] : [])
        {
            Evidence = new { firstElementId = first.Id.Value, secondElementId = second.Id.Value, wasJoined, unjoined = wasJoined }
        };
    }

    private static OperationReceipt ExecuteCutGeometryVoid(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var host = GetRequiredElement(doc, resolveId(JsonDefaults.Get(op, "hostElementId")), "hostElementId");
        var cutter = GetRequiredElement(doc, resolveId(JsonDefaults.Get(op, "cutterElementId")), "cutterElementId");
        var mode = JsonDefaults.String(op, "mode") ?? "auto";
        var unbind = op.TryGetProperty("unbind", out var ub) && ub.GetBoolean();

        var useInstanceVoid = mode == "instance_void" ||
                              (mode == "auto" && InstanceVoidCutUtils.CanBeCutWithVoid(host) && InstanceVoidCutUtils.IsVoidInstanceCuttingElement(cutter));

        string appliedMode;
        if (useInstanceVoid)
        {
            appliedMode = "instance_void";
            if (unbind)
            {
                if (InstanceVoidCutUtils.InstanceVoidCutExists(host, cutter))
                    InstanceVoidCutUtils.RemoveInstanceVoidCut(doc, host, cutter);
            }
            else
            {
                if (!InstanceVoidCutUtils.InstanceVoidCutExists(host, cutter))
                    InstanceVoidCutUtils.AddInstanceVoidCut(doc, host, cutter);
            }
        }
        else
        {
            appliedMode = "solid_solid";
            if (unbind)
            {
                if (SolidSolidCutUtils.CutExistsBetweenElements(host, cutter, out _))
                    SolidSolidCutUtils.RemoveCutBetweenSolids(doc, host, cutter);
            }
            else
            {
                if (!SolidSolidCutUtils.CutExistsBetweenElements(host, cutter, out _))
                    SolidSolidCutUtils.AddCutBetweenSolids(doc, host, cutter);
            }
        }

        return new([], [host.Id.Value, cutter.Id.Value])
        {
            Evidence = new { hostElementId = host.Id.Value, cutterElementId = cutter.Id.Value, mode = appliedMode, unbind }
        };
    }

    private static Element GetRequiredElement(Document doc, ElementId id, string field) =>
        doc.GetElement(id) ?? throw Invalid($"{field} element {id.Value} was not found.");
}
