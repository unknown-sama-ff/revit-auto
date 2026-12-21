using System.Buffers.Binary;
using System.Text.Json;

namespace RevitAutoV27;

internal static class ViewRegionInspectRules
{
    private const long MaxSafeInteger = 9007199254740991;
    internal sealed record Region(double MinU, double MinV, double MaxU, double MaxV);
    internal sealed record Crop(double MinX, double MinY, double MaxX, double MaxY);
    internal sealed record Request(string DocumentIdentity, long ExpectedRevision, long ViewId,
        Region Region, int PixelSize, int ResolutionDpi);

    // Value snapshots only: native geometry wrappers can become invalid after rollback.
    internal readonly record struct Point(double X, double Y, double Z);
    internal sealed record Insets(double Left, double Right, double Bottom, double Top);
    // Revit minimum on each side, in paper feet (1/8 inch), not model feet.
    internal const double AnnotationPadding = 1d / 96;
    internal sealed record State(string Identity, long Revision, string Path, bool Modified, string ViewUid,
        bool Active, bool Visible, int? AnnotationCrop, Point Min, Point Max, Point Origin, Point BasisX, Point BasisY, Point BasisZ, Insets? AnnotationInsets = null);

    internal static void VerifyRollback(State before, State after, bool rolledBack, bool emptyRollback = false)
    {
        var revisionOk = after.Revision == before.Revision ||
            (emptyRollback && after.Revision == before.Revision + 1);
        if (!rolledBack || !revisionOk || before != (after with { Revision = before.Revision }))
            throw new BridgeException("region_state_not_verified",
                "The temporary transaction or document/view state could not be verified after rollback.",
                new { stateVerified = false, savedModel = false, retryAutomatically = false });
    }

    // Revit may recenter the (view-local) frame while setting the crop. Compare the
    // projected corners in the original frame, not unrelated local coordinates.
    internal static bool MatchesCrop(State before, State actual, Crop expected)
    {
        if (before.AnnotationInsets != null)
        {
            if (actual.AnnotationCrop != 1 || actual.AnnotationInsets is not { } offsets ||
                new[] { offsets.Left, offsets.Right, offsets.Bottom, offsets.Top }
                    .Any(v => !double.IsFinite(v) || Math.Abs(v - AnnotationPadding) > 1e-9))
                return false;
        }
        else if (actual.AnnotationInsets != null || actual.AnnotationCrop != null) return false;
        if (!actual.Active || actual.Visible ||
            actual.BasisX != before.BasisX || actual.BasisY != before.BasisY || actual.BasisZ != before.BasisZ)
            return false;
        double Shift(Point axis) =>
            (actual.Origin.X - before.Origin.X) * axis.X +
            (actual.Origin.Y - before.Origin.Y) * axis.Y +
            (actual.Origin.Z - before.Origin.Z) * axis.Z;
        double dx = Shift(before.BasisX), dy = Shift(before.BasisY);
        const double toleranceFeet = 1e-7;
        return Math.Abs(actual.Min.X + dx - expected.MinX) <= toleranceFeet &&
            Math.Abs(actual.Min.Y + dy - expected.MinY) <= toleranceFeet &&
            Math.Abs(actual.Max.X + dx - expected.MaxX) <= toleranceFeet &&
            Math.Abs(actual.Max.Y + dy - expected.MaxY) <= toleranceFeet;
    }

    private static BridgeException Invalid(string message) => new("invalid_view_region", message);

    private static void Strict(JsonElement value, params string[] allowed)
    {
        if (value.ValueKind != JsonValueKind.Object) throw Invalid("Expected an object.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var field in value.EnumerateObject())
            if (!allowed.Contains(field.Name) || !seen.Add(field.Name))
                throw Invalid("Unknown or duplicate region inspection field.");
    }

    internal static Request Parse(JsonElement args)
    {
        Strict(args, "documentIdentity", "expectedRevision", "viewId", "region", "pixelSize", "resolutionDpi");
        var identity = JsonDefaults.String(args, "documentIdentity");
        if (string.IsNullOrWhiteSpace(identity) || identity.Length > 200 || identity.Trim() != identity ||
            JsonDefaults.Int64(args, "expectedRevision") is not long revision || revision is < 0 or > MaxSafeInteger ||
            JsonDefaults.Int64(args, "viewId") is not long viewId || viewId is <= 0 or > MaxSafeInteger)
            throw Invalid("Specify the exact document identity, nonnegative revision and positive view id.");
        var values = JsonDefaults.Get(args, "region");
        Strict(values, "minU", "minV", "maxU", "maxV");
        double Read(string key) => JsonDefaults.Double(values, key) ?? throw Invalid("Specify four finite region coordinates.");
        var region = new Region(Read("minU"), Read("minV"), Read("maxU"), Read("maxV"));
        Check(region);
        long Optional(string key, int fallback) => args.TryGetProperty(key, out _)
            ? JsonDefaults.Int64(args, key) ?? throw Invalid(key + " must be an integer.")
            : fallback;
        var pixels = Optional("pixelSize", 2048);
        var dpi = Optional("resolutionDpi", 300);
        if (pixels is < 600 or > 4096 || dpi is not (72 or 150 or 300 or 600))
            throw Invalid("Use pixelSize 600..4096 and resolutionDpi 72, 150, 300 or 600.");
        return new(identity, revision, viewId, region, (int)pixels, (int)dpi);
    }

    private static void Check(Region region)
    {
        // Subtracting two normalized coordinates can lose one ulp at exactly 5%.
        static bool Valid(double lo, double hi) => double.IsFinite(lo) && double.IsFinite(hi) &&
            lo >= 0 && hi <= 1 && hi - lo >= .05 - 1e-15;
        if (!Valid(region.MinU, region.MaxU) || !Valid(region.MinV, region.MaxV))
            throw Invalid("Use increasing normalized bounds [0,1] spanning at least 0.05 on both axes.");
    }

    // Lower-left origin, U right and V up. Input and output use the same view-local units.
    internal static Crop ComputeSubCrop(double minX, double minY, double maxX, double maxY, Region region)
    {
        Check(region);
        static bool Valid(double lo, double hi) => hi > lo && double.IsFinite(hi - lo);
        if (!Valid(minX, maxX) || !Valid(minY, maxY)) throw Invalid("View bounds are empty or invalid.");
        static double At(double lo, double hi, double t) => t == 1 ? hi : Math.Clamp(lo + (hi - lo) * t, lo, hi);
        var crop = new Crop(At(minX, maxX, region.MinU), At(minY, maxY, region.MinV),
            At(minX, maxX, region.MaxU), At(minY, maxY, region.MaxV));
        if (!Valid(crop.MinX, crop.MaxX) || !Valid(crop.MinY, crop.MaxY))
            throw Invalid("Mapped crop collapsed at this coordinate precision.");
        return crop;
    }

    internal static (int Width, int Height) ReadPngSize(ReadOnlySpan<byte> header)
    {
        if (header.Length < 33 || !header[..8].SequenceEqual(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }) ||
            BinaryPrimitives.ReadUInt32BigEndian(header[8..]) != 13 || !header[12..16].SequenceEqual("IHDR"u8))
            throw new BridgeException("export_failed", "Expected a PNG signature and a complete IHDR chunk.");
        int width = BinaryPrimitives.ReadInt32BigEndian(header[16..]);
        int height = BinaryPrimitives.ReadInt32BigEndian(header[20..]);
        if (width <= 0 || height <= 0) throw new BridgeException("export_failed", "Invalid PNG dimensions.");
        return (width, height);
    }
}
