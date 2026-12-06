using System.Text.Json;

namespace RevitAutoV27;

internal sealed record PdfExportInput(
    string DocumentIdentity,
    long ExpectedRevision,
    string OutputDirectory,
    IReadOnlyList<long> ViewIds,
    string FileName,
    bool Combine,
    string ColorDepth,
    string RasterQuality,
    string PaperFormat,
    string PaperOrientation,
    bool HideCropBoundaries,
    bool HideScopeBoxes,
    bool HideReferencePlane);

internal sealed record DwgExportInput(
    string DocumentIdentity,
    long ExpectedRevision,
    string OutputDirectory,
    IReadOnlyList<long> ViewIds,
    string FileNamePrefix,
    string AcadVersion,
    bool MergedViews,
    string ExportOfSolids,
    string TargetUnit);

internal sealed record NwcExportInput(
    string DocumentIdentity,
    long ExpectedRevision,
    string OutputDirectory,
    string FileName,
    long? ViewId,
    string Coordinates,
    bool ConvertElementProperties,
    bool ExportLinks,
    bool ExportRoomGeometry);

// Pure validation rules for controlled non-mutating native PDF, DWG, and NWC exports.
internal static class NativeDeliveryExportRules
{
    public const long MaxSafeInteger = 9007199254740991;
    public const int MaxExportViews = 100;

    private static readonly string[] PdfAllowedFields =
    [
        "documentIdentity", "expectedRevision", "outputDirectory", "viewIds",
        "fileName", "combine", "colorDepth", "rasterQuality", "paperFormat",
        "paperOrientation", "hideCropBoundaries", "hideScopeBoxes", "hideReferencePlane"
    ];

    private static readonly string[] DwgAllowedFields =
    [
        "documentIdentity", "expectedRevision", "outputDirectory", "viewIds",
        "fileNamePrefix", "acadVersion", "mergedViews", "exportOfSolids", "targetUnit"
    ];

    private static readonly string[] NwcAllowedFields =
    [
        "documentIdentity", "expectedRevision", "outputDirectory", "fileName",
        "viewId", "coordinates", "convertElementProperties", "exportLinks", "exportRoomGeometry"
    ];

    private static readonly string[] AllowedColorDepths = ["Color", "GrayScale", "BlackLine"];
    private static readonly string[] AllowedRasterQualities = ["Low", "Medium", "High", "Presentation"];
    private static readonly string[] AllowedPaperFormats = ["Default", "ISO_A0", "ISO_A1", "ISO_A2", "ISO_A3", "ISO_A4"];
    private static readonly string[] AllowedOrientations = ["Auto", "Landscape", "Portrait"];
    private static readonly string[] AllowedAcadVersions = ["Default", "R2013", "R2018"];
    private static readonly string[] AllowedSolids = ["Polymesh", "ACIS"];
    private static readonly string[] AllowedUnits = ["Default", "Millimeter", "Meter"];
    private static readonly string[] AllowedCoordinates = ["Internal", "Shared"];

    internal static BridgeException InvalidPdf(string message) => new("invalid_pdf_export_request", message);
    internal static BridgeException InvalidDwg(string message) => new("invalid_dwg_export_request", message);
    internal static BridgeException InvalidNwc(string message) => new("invalid_nwc_export_request", message);

    public static PdfExportInput ParsePdf(JsonElement request)
    {
        EnsureAllowedObject(request, PdfAllowedFields, "PDF export", InvalidPdf);
        var identity = RequiredString(request, "documentIdentity", 200, InvalidPdf);
        var revision = RequiredNonNegativeLong(request, "expectedRevision", InvalidPdf);
        var outputDirectory = ArtifactPathRules.RequireAbsoluteLocalPath(RequiredString(request, "outputDirectory", 1024, InvalidPdf), InvalidPdf);
        var viewIds = RequiredViewIds(request, "viewIds", InvalidPdf);
        var combine = OptionalBool(request, "combine", true, InvalidPdf);
        var fileName = OptionalSafeFileName(request, "fileName", "delivery_sheets.pdf", ".pdf", InvalidPdf);
        var colorDepth = OptionalEnum(request, "colorDepth", "Color", AllowedColorDepths, InvalidPdf);
        var rasterQuality = OptionalEnum(request, "rasterQuality", "High", AllowedRasterQualities, InvalidPdf);
        var paperFormat = OptionalEnum(request, "paperFormat", "Default", AllowedPaperFormats, InvalidPdf);
        var paperOrientation = OptionalEnum(request, "paperOrientation", "Auto", AllowedOrientations, InvalidPdf);
        var hideCrop = OptionalBool(request, "hideCropBoundaries", true, InvalidPdf);
        var hideScope = OptionalBool(request, "hideScopeBoxes", true, InvalidPdf);
        var hideRef = OptionalBool(request, "hideReferencePlane", true, InvalidPdf);

        return new(identity, revision, outputDirectory, viewIds, fileName, combine, colorDepth, rasterQuality, paperFormat, paperOrientation, hideCrop, hideScope, hideRef);
    }

    public static DwgExportInput ParseDwg(JsonElement request)
    {
        EnsureAllowedObject(request, DwgAllowedFields, "DWG export", InvalidDwg);
        var identity = RequiredString(request, "documentIdentity", 200, InvalidDwg);
        var revision = RequiredNonNegativeLong(request, "expectedRevision", InvalidDwg);
        var outputDirectory = ArtifactPathRules.RequireAbsoluteLocalPath(RequiredString(request, "outputDirectory", 1024, InvalidDwg), InvalidDwg);
        var viewIds = RequiredViewIds(request, "viewIds", InvalidDwg);
        var prefix = OptionalSafeSegment(request, "fileNamePrefix", "delivery_dwg", InvalidDwg);
        var acadVersion = OptionalEnum(request, "acadVersion", "R2018", AllowedAcadVersions, InvalidDwg);
        var mergedViews = OptionalBool(request, "mergedViews", true, InvalidDwg);
        var solids = OptionalEnum(request, "exportOfSolids", "Polymesh", AllowedSolids, InvalidDwg);
        var targetUnit = OptionalEnum(request, "targetUnit", "Millimeter", AllowedUnits, InvalidDwg);

        return new(identity, revision, outputDirectory, viewIds, prefix, acadVersion, mergedViews, solids, targetUnit);
    }

    public static NwcExportInput ParseNwc(JsonElement request)
    {
        EnsureAllowedObject(request, NwcAllowedFields, "NWC export", InvalidNwc);
        var identity = RequiredString(request, "documentIdentity", 200, InvalidNwc);
        var revision = RequiredNonNegativeLong(request, "expectedRevision", InvalidNwc);
        var outputDirectory = ArtifactPathRules.RequireAbsoluteLocalPath(RequiredString(request, "outputDirectory", 1024, InvalidNwc), InvalidNwc);
        var fileName = OptionalSafeFileName(request, "fileName", "delivery_model.nwc", ".nwc", InvalidNwc);
        var viewId = OptionalPositiveId(request, "viewId", InvalidNwc);
        var coordinates = OptionalEnum(request, "coordinates", "Internal", AllowedCoordinates, InvalidNwc);
        var convertProps = OptionalBool(request, "convertElementProperties", true, InvalidNwc);
        var exportLinks = OptionalBool(request, "exportLinks", false, InvalidNwc);
        var exportRooms = OptionalBool(request, "exportRoomGeometry", false, InvalidNwc);

        return new(identity, revision, outputDirectory, fileName, viewId, coordinates, convertProps, exportLinks, exportRooms);
    }

    internal static string RequireExportDirectory(string packageRoot, string outputDirectory, Func<string, BridgeException> invalid) =>
        ArtifactPathRules.RequireExportDirectory(packageRoot, outputDirectory, invalid);

    private static void EnsureAllowedObject(JsonElement request, string[] allowed, string label, Func<string, BridgeException> invalid)
    {
        if (request.ValueKind != JsonValueKind.Object)
            throw invalid($"{label} request must be a JSON object.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var prop in request.EnumerateObject())
        {
            if (!allowed.Contains(prop.Name, StringComparer.Ordinal) || !seen.Add(prop.Name))
                throw invalid($"Unsupported or duplicate {label} field '{prop.Name}'.");
        }
    }

    private static string RequiredString(JsonElement obj, string field, int maxLen, Func<string, BridgeException> invalid)
    {
        if (!obj.TryGetProperty(field, out var el) || el.ValueKind != JsonValueKind.String)
            throw invalid($"{field} must be an explicit nonblank string.");
        var text = el.GetString();
        if (string.IsNullOrWhiteSpace(text) || text.Length > maxLen || text.Trim() != text || text.Any(char.IsControl))
            throw invalid($"{field} must be a trimmed nonblank string up to {maxLen} characters.");
        return text;
    }

    private static long RequiredNonNegativeLong(JsonElement obj, string field, Func<string, BridgeException> invalid)
    {
        if (!obj.TryGetProperty(field, out var el) || el.ValueKind != JsonValueKind.Number ||
            !el.TryGetInt64(out var val) || val < 0 || val > MaxSafeInteger)
            throw invalid($"{field} must be a nonnegative safe integer.");
        return val;
    }

    private static IReadOnlyList<long> RequiredViewIds(JsonElement obj, string field, Func<string, BridgeException> invalid)
    {
        if (!obj.TryGetProperty(field, out var el) || el.ValueKind != JsonValueKind.Array)
            throw invalid($"{field} must be a non-empty array of positive safe View/Sheet IDs.");
        var ids = new List<long>();
        var seen = new HashSet<long>();
        foreach (var item in el.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Number || !item.TryGetInt64(out var id) || id <= 0 || id > MaxSafeInteger)
                throw invalid($"{field} must contain only positive safe integer IDs.");
            if (seen.Add(id))
                ids.Add(id);
            if (ids.Count > MaxExportViews)
                throw invalid($"{field} cannot exceed {MaxExportViews} unique views per export.");
        }
        if (ids.Count == 0)
            throw invalid($"{field} must contain at least one View or Sheet ID.");
        return ids;
    }

    private static long? OptionalPositiveId(JsonElement obj, string field, Func<string, BridgeException> invalid)
    {
        if (!obj.TryGetProperty(field, out var el)) return null;
        if (el.ValueKind != JsonValueKind.Number || !el.TryGetInt64(out var id) || id <= 0 || id > MaxSafeInteger)
            throw invalid($"{field} must be a positive safe native View ID.");
        return id;
    }

    private static bool OptionalBool(JsonElement obj, string field, bool fallback, Func<string, BridgeException> invalid)
    {
        if (!obj.TryGetProperty(field, out var el)) return fallback;
        return el.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => throw invalid($"{field} must be a boolean.")
        };
    }

    private static string OptionalEnum(JsonElement obj, string field, string fallback, string[] allowed, Func<string, BridgeException> invalid)
    {
        if (!obj.TryGetProperty(field, out var el)) return fallback;
        if (el.ValueKind != JsonValueKind.String || el.GetString() is not { } v || !allowed.Contains(v, StringComparer.Ordinal))
            throw invalid($"{field} must be one of: {string.Join(", ", allowed)}.");
        return v;
    }

    private static string OptionalSafeFileName(JsonElement obj, string field, string fallback, string requiredExt, Func<string, BridgeException> invalid)
    {
        if (!obj.TryGetProperty(field, out var el)) return fallback;
        if (el.ValueKind != JsonValueKind.String || el.GetString() is not { } raw ||
            string.IsNullOrWhiteSpace(raw) || raw.Length > 200 || raw.Trim() != raw || raw.Any(char.IsControl))
            throw invalid($"{field} must be a trimmed nonblank filename up to 200 characters.");
        if (ArtifactPathRules.UnsafeSegment(raw) || raw.Contains("..", StringComparison.Ordinal))
            throw invalid($"{field} must be a single safe filename without path separators.");
        if (!raw.EndsWith(requiredExt, StringComparison.OrdinalIgnoreCase))
            throw invalid($"{field} must end with {requiredExt}.");
        return raw;
    }

    private static string OptionalSafeSegment(JsonElement obj, string field, string fallback, Func<string, BridgeException> invalid)
    {
        if (!obj.TryGetProperty(field, out var el)) return fallback;
        if (el.ValueKind != JsonValueKind.String || el.GetString() is not { } raw ||
            string.IsNullOrWhiteSpace(raw) || raw.Length > 120 || raw.Trim() != raw || raw.Any(char.IsControl))
            throw invalid($"{field} must be a trimmed nonblank prefix up to 120 characters.");
        if (ArtifactPathRules.UnsafeSegment(raw) || raw.Contains("..", StringComparison.Ordinal))
            throw invalid($"{field} must be a single safe filename prefix without path separators.");
        return raw;
    }
}
