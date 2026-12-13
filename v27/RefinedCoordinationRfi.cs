using System.Text.Json;
namespace RevitAutoV27;
internal static class RefinedCoordinationRfi
{
    internal const string Feature = "refined-coordination-rfi-v1";
    internal const string AdaptiveJunction = "connect_adaptive_duct_junction";
    private static readonly string[] Fields = ["reference", "original", "adjusted", "basis"];
    internal static bool SeismicArtifact(JsonElement op) =>
        JsonDefaults.String(op,"operationType")=="generate_parametric_family" &&
        JsonDefaults.String(op,"geometryKind")=="mep_support_frame" && JsonDefaults.Has(op,"seismicBrace");
    internal static bool Required(JsonElement op) =>
        SeismicArtifact(op) ||
        MepCoordinationExecutionRules.IsOperation(JsonDefaults.String(op,"operationType")) ||
        JsonDefaults.String(op,"operationType")=="connect_mixed_tray_tee_outward" ||
        JsonDefaults.Has(JsonDefaults.Get(op,"coordinationHost"),"searchAlongFace") ||
        JsonDefaults.String(op,"operationType")=="place_penetration_sleeves" && JsonDefaults.Array(op,"penetrations").Any(r=>JsonDefaults.Has(r,"cableTrayId"));
    internal static JsonElement? Read(JsonElement value, bool required)
    {
        if(value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
        {
            if(required) throw Invalid();
            return null;
        }
        if(value.ValueKind!=JsonValueKind.Array || value.GetArrayLength() is <1 or >100) throw Invalid();
        foreach(var row in value.EnumerateArray())
        {
            if(row.ValueKind!=JsonValueKind.Object || row.EnumerateObject().Count()!=Fields.Length ||
                Fields.Any(k=>JsonDefaults.String(row,k) is not string x || string.IsNullOrWhiteSpace(x) ||
                x.Length>1000 || x.Any(char.IsControl))) throw Invalid();
        }
        return value.Clone();
    }
    private static BridgeException Invalid() => new("refined_coordination_rfi_required",
        "Refined coordination requires structured source reference, original value, adjusted proposal and basis for design review.");
}


