using System.Text.Json;

namespace RevitAutoV27;

internal sealed record IfcExportInput(
    string DocumentIdentity,
    long ExpectedRevision,
    string OutputDirectory,
    string FileName,
    string IfcVersion,
    bool ExportBaseQuantities,
    int SpaceBoundaryLevel,
    long? FilterViewId,
    bool InventoryPset = false, string? ProbeDigest = null, int? ProbeCount = null, IfcInventoryIncrement? Increment = null, bool AllDisciplines = false);

internal sealed record IfcInventoryIncrement(long[] TargetIds,string ProtectedDigest);

// Pure validation rules for controlled non-mutating IFC delivery export.
internal static class IfcExportRules
{
    public const long MaxSafeInteger = 9007199254740991;
    private static readonly string[] AllowedFields =
    [
        "documentIdentity", "expectedRevision",
        "outputDirectory", "fileName", "ifcVersion",
        "exportBaseQuantities", "spaceBoundaryLevel", "filterViewId", "inventoryPset", "inventoryScope", "inventoryProbeDigest", "inventoryProbeCount", "inventoryIncrementIds", "inventoryProtectedDigest"
    ];
    private static readonly string[] AllowedVersions = ["IFC2x3CV2", "IFC4", "IFC4RV", "IFC4DTV"];

    internal static BridgeException Invalid(string message) => new("invalid_ifc_export_request", message);

    internal static bool AllDisciplines(JsonElement op)
    {
        if (!op.TryGetProperty("inventoryScope", out var scope)) return false;
        if (scope.ValueKind != JsonValueKind.String || scope.GetString() != "allDisciplines")
            throw Invalid("Unsupported inventoryScope; omit for legacy coordination scope.");
        return true;
    }

    internal static string InventoryCode(string? uniqueId)
    {
        if (uniqueId is null || uniqueId.Length != 45 ||
            !System.Text.RegularExpressions.Regex.IsMatch(uniqueId, @"\A[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}-[0-9A-Fa-f]{8}\z"))
            throw Invalid("Missing or unsupported native inventory UniqueId.");
        return "RA-" + uniqueId.ToUpperInvariant();
    }

    internal const string InventoryMapping = "PropertySet:\tRevitAuto_Identity\tI\tIfcElement\n\tInventoryCode\tText\tRevitAuto_InventoryCode\n";
    internal static readonly string[] InventoryEntities = [
        "IfcElement","IfcDuctSegment","IfcDuctFitting","IfcPipeSegment","IfcPipeFitting",
        "IfcFireSuppressionTerminal","IfcAlarm","IfcBuildingElementProxy","IfcCableCarrierSegment","IfcCableCarrierFitting",
        "IfcValve","IfcAirTerminal","IfcLightFixture","IfcDistributionElement","IfcCovering",
        "IfcDamper","IfcFan","IfcElectricDistributionBoard","IfcSanitaryTerminal",
        "IfcWall","IfcWallStandardCase","IfcDoor","IfcWindow","IfcSlab","IfcCurtainWall","IfcPlate","IfcMember",
        "IfcStair","IfcStairFlight","IfcRailing","IfcRamp","IfcRoof","IfcColumn","IfcBeam","IfcFooting",
        "IfcPile","IfcElementAssembly","IfcReinforcingBar","IfcFlowSegment","IfcFlowFitting"];

    public static IfcExportInput Parse(JsonElement request)
    {
        if (request.ValueKind != JsonValueKind.Object)
            throw Invalid("IFC export request must be a JSON object.");

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var prop in request.EnumerateObject())
        {
            if (!AllowedFields.Contains(prop.Name, StringComparer.Ordinal) || !seen.Add(prop.Name))
                throw Invalid($"Unsupported or duplicate IFC export field '{prop.Name}'.");
        }

        var identity = RequiredString(request, "documentIdentity", 200);
        var revision = RequiredNonNegativeLong(request, "expectedRevision");
        var outputDirectory = RequiredLocalDirectory(request, "outputDirectory");
        var fileName = RequiredIfcFileName(request, "fileName");

        var ifcVersion = "IFC4";
        if (request.TryGetProperty("ifcVersion", out var verEl))
        {
            if (verEl.ValueKind != JsonValueKind.String || verEl.GetString() is not { } v ||
                !AllowedVersions.Contains(v, StringComparer.Ordinal))
                throw Invalid("ifcVersion must be IFC2x3CV2, IFC4, IFC4RV, or IFC4DTV.");
            ifcVersion = v;
        }

        var exportBaseQuantities = true;
        if (request.TryGetProperty("exportBaseQuantities", out var qtyEl))
        {
            exportBaseQuantities = qtyEl.ValueKind switch
            {
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                _ => throw Invalid("exportBaseQuantities must be a boolean.")
            };
        }

        var spaceBoundaryLevel = 1;
        if (request.TryGetProperty("spaceBoundaryLevel", out var sbEl))
        {
            if (sbEl.ValueKind != JsonValueKind.Number || !sbEl.TryGetInt32(out var sb) || sb is < 0 or > 2)
                throw Invalid("spaceBoundaryLevel must be 0, 1, or 2.");
            spaceBoundaryLevel = sb;
        }

        long? filterViewId = null;
        if (request.TryGetProperty("filterViewId", out var viewEl))
        {
            if (viewEl.ValueKind != JsonValueKind.Number || !viewEl.TryGetInt64(out var vid) || vid <= 0 || vid > MaxSafeInteger)
                throw Invalid("filterViewId must be a positive safe native View ID.");
            filterViewId = vid;
        }

        string? probeDigest=null;int? probeCount=null;
        if(request.TryGetProperty("inventoryProbeDigest",out var h) || request.TryGetProperty("inventoryProbeCount",out _))
        {
            if(h.ValueKind!=JsonValueKind.String || !System.Text.RegularExpressions.Regex.IsMatch(h.GetString()??"","^[a-f0-9]{64}$") ||
               !request.TryGetProperty("inventoryProbeCount",out var n) || !n.TryGetInt32(out var count) || count is <1 or >15000 ||
               !request.TryGetProperty("inventoryPset",out var on) || on.ValueKind!=JsonValueKind.True)
                throw Invalid("Rollback inventory probe requires exact digest/count and requested Pset.");
            probeDigest=h.GetString();probeCount=count;
        }
        var allDisciplines = AllDisciplines(request);
        if (allDisciplines && (ifcVersion == "IFC2x3CV2" || filterViewId is null ||
            !request.TryGetProperty("inventoryPset", out var pset) || pset.ValueKind != JsonValueKind.True))
            throw Invalid("All-discipline inventory requires IFC4, filterViewId and inventoryPset.");
        var increment=ReadIncrement(request,probeCount);
        return new(identity, revision, outputDirectory, fileName, ifcVersion, exportBaseQuantities, spaceBoundaryLevel, filterViewId,
            request.TryGetProperty("inventoryPset",out var include) ? (include.ValueKind is JsonValueKind.True or JsonValueKind.False ? include.GetBoolean() : throw Invalid("inventoryPset must be boolean.")) : false,probeDigest,probeCount,increment,allDisciplines);
    }

    internal static IfcInventoryIncrement? ReadIncrement(JsonElement request,int? total)
    {
        var hasIds=request.TryGetProperty("inventoryIncrementIds",out var ids);
        var hasDigest=request.TryGetProperty("inventoryProtectedDigest",out var digest);
        if(!hasIds&&!hasDigest)return null;
        if(!hasIds||!hasDigest||!total.HasValue||ids.ValueKind!=JsonValueKind.Array ||
            ids.GetArrayLength() is <1 or >2000 || ids.GetArrayLength()>=total.Value ||
            digest.ValueKind!=JsonValueKind.String ||
            !System.Text.RegularExpressions.Regex.IsMatch(digest.GetString()??"","^[a-f0-9]{64}$"))
            throw Invalid("Increment correction requires a bounded exact ID list, protected digest and pinned full inventory count.");
        var targets=ids.EnumerateArray().Select(x=>x.ValueKind==JsonValueKind.Number&&x.TryGetInt64(out var id)&&id>0&&id<=MaxSafeInteger?id:0).ToArray();
        if(targets.Contains(0)||targets.Distinct().Count()!=targets.Length)
            throw Invalid("Increment IDs must be unique positive safe element IDs.");
        return new(targets,digest.GetString()!);
    }

    internal static bool CanPopulateIncrement(string? prior,IReadOnlySet<string> verifiedProtectedCodes) =>
        string.IsNullOrEmpty(prior) || verifiedProtectedCodes.Contains(prior);

    private static string RequiredString(JsonElement obj, string field, int maxLen)
    {
        if (!obj.TryGetProperty(field, out var el) || el.ValueKind != JsonValueKind.String)
            throw Invalid($"{field} must be an explicit nonblank string.");
        var text = el.GetString();
        if (string.IsNullOrWhiteSpace(text) || text.Length > maxLen || text.Trim() != text || text.Any(char.IsControl))
            throw Invalid($"{field} must be a trimmed nonblank string up to {maxLen} characters.");
        return text;
    }

    private static long RequiredNonNegativeLong(JsonElement obj, string field)
    {
        if (!obj.TryGetProperty(field, out var el) || el.ValueKind != JsonValueKind.Number ||
            !el.TryGetInt64(out var val) || val < 0 || val > MaxSafeInteger)
            throw Invalid($"{field} must be a nonnegative safe integer.");
        return val;
    }

    private static string RequiredLocalDirectory(JsonElement obj, string field) =>
        ArtifactPathRules.RequireAbsoluteLocalPath(RequiredString(obj, field, 1024), Invalid);

    internal static string RequireExportDirectory(string packageRoot, string outputDirectory) =>
        ArtifactPathRules.RequireExportDirectory(packageRoot, outputDirectory, Invalid);

    private static string RequiredIfcFileName(JsonElement obj, string field)
    {
        var raw = RequiredString(obj, field, 200);
        if (ArtifactPathRules.UnsafeSegment(raw) || raw.Contains("..", StringComparison.Ordinal))
            throw Invalid($"{field} must be a single safe filename without path separators.");
        if (!raw.EndsWith(".ifc", StringComparison.OrdinalIgnoreCase))
            throw Invalid($"{field} must end with .ifc.");
        return raw;
    }
}
