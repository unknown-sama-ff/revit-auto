using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static class MepSystemTypeConfigService
{
    private static MEPSystemType Target(Document doc, ElementId id) => doc.GetElement(id) switch
    {
        PipingSystemType p => p,
        MechanicalSystemType m => m,
        _ => throw MepSystemTypeConfigRules.Invalid("Target must be a native piping or mechanical system type.")
    };

    public static void Validate(Document doc, JsonElement op, ElementId id)
    {
        var input = MepSystemTypeConfigRules.Parse(op);
        MepSystemTypeConfigRules.ValidateCalculation(Target(doc, id).SystemClassification.ToString(), input.CalculationLevel);
        if (input.SystemTypeId.ValueKind == JsonValueKind.Number && input.SystemTypeId.GetInt64() != id.Value)
            throw MepSystemTypeConfigRules.Invalid("Resolved ID does not match the explicit target.");
        if (input.LinePatternId is {} pid && doc.GetElement(new ElementId(pid)) is not LinePatternElement)
            throw MepSystemTypeConfigRules.Invalid("linePatternId must identify an existing line pattern.");
        if (input.MaterialId is {} mid && doc.GetElement(new ElementId(mid)) is not Material)
            throw MepSystemTypeConfigRules.Invalid("materialId must identify an existing material.");
    }

    public static Dictionary<string, object?> Execute(Document doc, JsonElement op, ElementId id)
    {
        Validate(doc, op, id);
        var input = MepSystemTypeConfigRules.Parse(op);
        var target = Target(doc, id);
        if (input.Abbreviation is {} a) target.Abbreviation = a;
        if (input.CalculationLevel is {} l) target.CalculationLevel = Enum.Parse<SystemCalculationLevel>(l);
        if (input.LineColor is {} c) target.LineColor = new Color(c.R, c.G, c.B);
        if (input.LineWeight is {} w) target.LineWeight = w;
        if (input.LinePatternId is {} p) target.LinePatternId = new ElementId(p);
        if (input.MaterialId is {} m) target.MaterialId = new ElementId(m);
        doc.Regenerate();
        return Verify(doc, op, id);
    }

    public static Dictionary<string, object?> Verify(Document doc, JsonElement op, ElementId id)
    {
        var input = MepSystemTypeConfigRules.Parse(op);
        var t = Target(doc, id);
        var result = new Dictionary<string, object?> { ["systemTypeId"] = t.Id.Value, ["systemTypeName"] = t.Name,
            ["systemClassification"] = t.SystemClassification.ToString() };
        void Field<T>(string name, T expected, T actual)
        {
            if (!EqualityComparer<T>.Default.Equals(expected, actual))
                throw new BridgeException("mep_system_type_readback_mismatch", $"Native {name} differs on target {id.Value}.");
            result[name] = actual;
        }
        if (input.Abbreviation is {} a) Field("abbreviation", a, t.Abbreviation);
        if (input.CalculationLevel is {} l) Field("calculationLevel", l, t.CalculationLevel.ToString());
        if (input.LineColor is {} c)
        {
            var native = t.LineColor;
            if (!native.IsValid) throw new BridgeException("mep_system_type_readback_mismatch", "Native line color is invalid.");
            Field("lineColor", c, new SystemTypeRgb(native.Red, native.Green, native.Blue));
            result["lineColor"] = new { r = native.Red, g = native.Green, b = native.Blue };
        }
        if (input.LineWeight is {} w) Field("lineWeight", w, t.LineWeight);
        if (input.LinePatternId is {} p) Field("linePatternId", p, t.LinePatternId.Value);
        if (input.MaterialId is {} m) Field("materialId", m, t.MaterialId.Value);
        return result;
    }
}
