using System.Text.Json;

namespace RevitAutoV27;

internal sealed record ModelAuditScope(string Name, bool BimHealth, bool DeepSteelGeometry)
{
    internal const string Feature = "scoped-model-audit-v1";
    internal bool Full => Name == "full";
    internal bool Overview => Name != "completeness";
    internal bool Architecture => Name is "full" or "architecture";
    internal bool Completeness => Name is "full" or "completeness";
    internal object Coverage => new
    {
        countsAndWarnings = Overview, electricalMarks = Full, equipmentPorts = Full,
        architectureGeometry = Architecture, completeness = Completeness,
        bimHealth = BimHealth, deepSteelGeometry = DeepSteelGeometry
    };

    internal static ModelAuditScope Read(JsonElement parameters)
    {
        var name = JsonDefaults.Has(parameters, "auditScope") ? JsonDefaults.String(parameters, "auditScope") : "full";
        if (name is not ("full" or "overview" or "architecture" or "completeness"))
            throw new BridgeException("invalid_audit_scope", "Expected full, overview, architecture or completeness.");
        var result = new ModelAuditScope(name, JsonDefaults.Bool(parameters, "includeBimHealth"),
            JsonDefaults.Bool(parameters, "deepSteelGeometry"));
        if ((!result.Completeness && JsonDefaults.Has(parameters, "completenessOptions")) ||
            (!result.Architecture && result.DeepSteelGeometry) ||
            (!result.Full && (result.BimHealth || JsonDefaults.Has(parameters, "bimHealthTopN"))))
            throw new BridgeException("invalid_audit_scope", "Audit options require a scan excluded by the selected scope.");
        return result;
    }
}
