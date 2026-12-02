using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class ElementTransformService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        ElementTransformRules.Validate(op);
        foreach (var item in JsonDefaults.Array(op, "elementIds"))
        {
            var el = checkElement(item);
            if (el is not null && el.Pinned)
                throw Invalid($"Element {el.Id.Value} is pinned; unpin before transforming.");
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        ElementTransformRules.Validate(op);
        var ids = JsonDefaults.Array(op, "elementIds").Select(resolveId).Distinct().ToList();
        foreach (var id in ids)
        {
            var el = doc.GetElement(id) ?? throw Invalid($"Element {id.Value} was not found.");
            if (el.Pinned) throw Invalid($"Element {id.Value} is pinned; unpin before transforming.");
        }

        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "move_elements":
            {
                var t = Vector(JsonDefaults.Get(op, "translation"));
                ElementTransformUtils.MoveElements(doc, ids, t);
                return new([], ids.Select(i => i.Value).ToList());
            }
            case "copy_elements":
            {
                var t = Vector(JsonDefaults.Get(op, "translation"));
                var copied = ElementTransformUtils.CopyElements(doc, ids, t);
                return new(copied.Select(i => i.Value).ToList(), []);
            }
            case "rotate_elements":
            {
                var origin = Point(JsonDefaults.Get(op, "origin"));
                var dir = op.TryGetProperty("axis", out var axisEl) ? Direction(axisEl) : XYZ.BasisZ;
                var angleRad = PlanRules.Number(op, "angleDegrees") * Math.PI / 180.0;
                var axisLine = Line.CreateUnbound(origin, dir);
                ElementTransformUtils.RotateElements(doc, ids, axisLine, angleRad);
                return new([], ids.Select(i => i.Value).ToList());
            }
            case "mirror_elements":
            {
                var origin = Point(JsonDefaults.Get(op, "planeOrigin"));
                var normal = Direction(JsonDefaults.Get(op, "planeNormal"));
                var copy = !op.TryGetProperty("copy", out var copyEl) || copyEl.GetBoolean();
                var plane = Plane.CreateByNormalAndOrigin(normal, origin);
                var mirrored = ElementTransformUtils.MirrorElements(doc, ids, plane, copy);
                return copy
                    ? new(mirrored.Select(i => i.Value).ToList(), [])
                    : new([], ids.Select(i => i.Value).ToList());
            }
            default:
                throw Invalid($"Unsupported transform operation '{kind}'.");
        }
    }

    private static XYZ Vector(JsonElement v) =>
        new(Mm(PlanRules.Number(v, "xMm")), Mm(PlanRules.Number(v, "yMm")), Mm(JsonDefaults.Double(v, "zMm") ?? 0));

    private static XYZ Point(JsonElement p) =>
        new(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), Mm(JsonDefaults.Double(p, "zMm") ?? 0));

    private static XYZ Direction(JsonElement d) =>
        new XYZ(PlanRules.Number(d, "x"), PlanRules.Number(d, "y"), PlanRules.Number(d, "z")).Normalize();
}
