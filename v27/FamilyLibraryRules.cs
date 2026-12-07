using System.Globalization;
using System.Text;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace RevitAutoV27;

internal sealed record FamilyAsset(string FamilyKey, string RelativePath, string Sha256, string ExpectedFamilyName,
    long ExpectedCategoryId, string[] RequiredTypes, string? TypeCatalogSha256 = null);
internal sealed record FamilyLoadInput(string FamilyKey, string Sha256, string ExpectedFamilyName,
    long ExpectedCategoryId, string[] RequiredTypes, string ConflictPolicy, bool OverwriteTypeParameters, string CatalogSha256, bool AllowTypeCatalogFallback = false);

internal static class FamilyLibraryRules
{
    internal const long MaxFileBytes = 100 * 1024 * 1024;
    private static BridgeException Invalid(string message) => new("invalid_family_library", message);
    private static string Text(JsonElement input, string field, int max = 200)
    {
        if (!input.TryGetProperty(field, out var value) || value.ValueKind != JsonValueKind.String
            || string.IsNullOrWhiteSpace(value.GetString()) || value.GetString()!.Length > max)
            throw Invalid($"{field} must be a nonblank string of at most {max} characters.");
        return value.GetString()!;
    }
    private static void ExactFields(JsonElement input, params string[] fields)
    {
        if (input.ValueKind != JsonValueKind.Object) throw Invalid("Expected a catalog object.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var field in input.EnumerateObject())
            if (!fields.Contains(field.Name, StringComparer.Ordinal) || !seen.Add(field.Name)) throw Invalid($"Unknown or repeated catalog field '{field.Name}'.");
    }
    internal static void Key(string key)
    {
        if (!Regex.IsMatch(key, "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$", RegexOptions.CultureInvariant)) throw Invalid("familyKey must be a registered ASCII asset key, not a path.");
    }
    internal static void Hash(string hash)
    {
        if (!Regex.IsMatch(hash, "^[0-9a-fA-F]{64}$", RegexOptions.CultureInvariant)) throw Invalid("SHA-256 must contain 64 hexadecimal characters.");
    }
    private static long Category(JsonElement input)
    {
        if (!input.TryGetProperty("expectedCategoryId", out var value) || value.ValueKind != JsonValueKind.Number
            || !value.TryGetInt64(out var id) || id >= 0 || id < -10000000) throw Invalid("expectedCategoryId must be an explicit built-in family category ID.");
        return id;
    }
    private static string[] Types(JsonElement input)
    {
        if (!input.TryGetProperty("requiredTypes", out var value) || value.ValueKind != JsonValueKind.Array || value.GetArrayLength() > 200)
            throw Invalid("Specify 1–200 reviewed required type names.");
        var names = value.EnumerateArray().Select(v => v.ValueKind == JsonValueKind.String ? v.GetString() : null).ToArray();
        if (names.Any(n => string.IsNullOrWhiteSpace(n) || n!.Length > 200) || names.Distinct(StringComparer.Ordinal).Count() != names.Length)
            throw Invalid("Required types must be distinct exact nonblank names.");
        return names.Select(n => n!).ToArray();
    }
    internal static List<FamilyAsset> Catalog(JsonElement input)
    {
        ExactFields(input, "schemaVersion", "assets");
        if (!input.TryGetProperty("schemaVersion", out var version) || version.ValueKind != JsonValueKind.Number || !version.TryGetInt32(out var v) || v != 1
            || !input.TryGetProperty("assets", out var assets) || assets.ValueKind != JsonValueKind.Array || assets.GetArrayLength() > 1000)
            throw Invalid("Catalog requires schemaVersion=1 and at most 1000 assets.");
        var result = new List<FamilyAsset>();
        foreach (var row in assets.EnumerateArray())
        {
            ExactFields(row, "familyKey", "relativePath", "sha256", "expectedFamilyName", "expectedCategoryId", "requiredTypes", "typeCatalogSha256");
            var key = Text(row, "familyKey", 80); Key(key);
            var relative = Text(row, "relativePath", 500); Relative(relative);
            var hash = Text(row, "sha256", 64); Hash(hash);
            string? sidecar = null;
            if (row.TryGetProperty("typeCatalogSha256", out _))
            {
                sidecar = Text(row, "typeCatalogSha256", 64);
                Hash(sidecar);
            }
            var types = Types(row);
            if (types.Length == 0 && sidecar is not null) throw Invalid("A type catalog requires explicit named types.");
            result.Add(new(key, relative, hash.ToLowerInvariant(), Text(row, "expectedFamilyName"), Category(row), types, sidecar?.ToLowerInvariant()));
        }
        if (result.Select(a => a.FamilyKey).Distinct(StringComparer.Ordinal).Count() != result.Count) throw Invalid("Duplicate familyKey in trusted catalog.");
        return result;
    }
    internal static FamilyLoadInput Operation(JsonElement op)
    {
        ExactFields(op, "operationType", "familyKey", "sha256", "expectedFamilyName", "expectedCategoryId", "requiredTypes", "conflictPolicy", "overwriteTypeParameters", "catalogSha256", "allowTypeCatalogFallback");
        if (Text(op, "operationType") != "load_family") throw Invalid("Expected load_family operation.");
        var key = Text(op, "familyKey", 80); Key(key);
        var hash = Text(op, "sha256", 64); Hash(hash);
        var catalogHash = Text(op, "catalogSha256", 64); Hash(catalogHash);
        var policy = Text(op, "conflictPolicy");
        if (policy is not ("reject" or "keep_existing" or "replace")) throw Invalid("Explicit conflictPolicy must be reject, keep_existing or replace.");
        if (!op.TryGetProperty("overwriteTypeParameters", out var overwrite) || overwrite.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("overwriteTypeParameters must be explicitly true or false.");
        if (overwrite.GetBoolean() && policy != "replace") throw Invalid("Only replace can overwrite existing type parameters.");
        var fallback = false;
        if (op.TryGetProperty("allowTypeCatalogFallback", out var flag))
        {
            if (flag.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw Invalid("allowTypeCatalogFallback must be boolean.");
            fallback = flag.GetBoolean();
        }
        var types = Types(op);
        if (fallback && (policy != "reject" || types.Length == 0))
            throw Invalid("Type catalog fallback requires a strictly additive load and reviewed named types.");
        if (types.Length == 0 && policy != "reject") throw Invalid("Single native default discovery is allowed only for an additive load with reject conflict policy.");
        return new(key, hash.ToLowerInvariant(), Text(op, "expectedFamilyName"), Category(op), types, policy, overwrite.GetBoolean(), catalogHash.ToLowerInvariant(), fallback);
    }
    internal static void Match(FamilyAsset catalog, FamilyLoadInput op)
    {
        if (op.AllowTypeCatalogFallback && catalog.TypeCatalogSha256 is null)
            throw Invalid("Type catalog fallback requires a pinned sidecar.");
        if (catalog.FamilyKey != op.FamilyKey || catalog.Sha256 != op.Sha256 || catalog.ExpectedFamilyName != op.ExpectedFamilyName
            || catalog.ExpectedCategoryId != op.ExpectedCategoryId || !catalog.RequiredTypes.SequenceEqual(op.RequiredTypes))
            throw new BridgeException("family_asset_changed", "Family asset metadata changed after review. Obtain a new catalog and preview; no file is loaded.");
    }
    internal static void MatchCatalogHash(string current, string reviewed)
    {
        Hash(current); Hash(reviewed);
        if (!string.Equals(current, reviewed, StringComparison.OrdinalIgnoreCase))
            throw new BridgeException("family_catalog_changed", "The approved family catalog changed after preview. Read the catalog and review a new plan; no RFA is loaded.");
    }
    internal static List<long> ReplacementChangedIds(long? existingFamilyId, IEnumerable<long> originalTypeIds, IReadOnlySet<long> survivingIds)
    {
        if (!existingFamilyId.HasValue) return [];
        return originalTypeIds.Append(existingFamilyId.Value).Where(survivingIds.Contains).Distinct().ToList();
    }
    internal static void Relative(string relative) => Relative(relative, ".rfa");
    // Audit callers must supply the exact registered kind; loading wrappers stay RFA-only.
    internal static void Relative(string relative, string expectedExtension)
    {
        if (expectedExtension is not (".rfa" or ".rte" or ".txt")) throw Invalid("Unsupported registered asset extension.");
        var parts = relative.Split(['/', '\\']);
        if (Path.IsPathRooted(relative) || relative.Contains(':') || relative.Contains('*') || relative.Contains('?')
            || parts.Any(p => p.Length == 0 || p is "." or ".." || p.EndsWith(' ') || p.EndsWith('.'))
            || !string.Equals(Path.GetExtension(relative), expectedExtension, StringComparison.OrdinalIgnoreCase))
            throw Invalid("Registered relativePath must stay inside the local family library and end in " + expectedExtension + ".");
    }
    internal static string Resolve(string root, string relative) => Resolve(root, relative, ".rfa");
    internal static string Resolve(string root, string relative, string expectedExtension)
    {
        Relative(relative, expectedExtension);
        var fullRoot = Path.GetFullPath(root);
        var path = Path.GetFullPath(Path.Combine(fullRoot, relative));
        if (!path.StartsWith(fullRoot.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw Invalid("Family path escapes the approved library.");
        EnsurePlainPath(path);
        return path;
    }
    internal static void EnsurePlainPath(string path)
    {
        var full = Path.GetFullPath(path);
        var current = Path.GetPathRoot(full)!;
        foreach (var part in full[current.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, part);
            if (File.Exists(current) || Directory.Exists(current))
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw Invalid("Junctions/symbolic links are not allowed in approved library paths.");
        }
    }
    internal static FileStream OpenVerified(string root, FamilyAsset asset)
        => OpenVerified(root, asset.RelativePath, asset.Sha256);
    internal static FileStream? OpenVerifiedTypeCatalog(string root, FamilyAsset asset)
    {
        if (asset.TypeCatalogSha256 is null) return null;
        var sidecar = Path.ChangeExtension(asset.RelativePath, ".txt");
        var stream = OpenVerified(root, sidecar, asset.TypeCatalogSha256, ".txt");
        if (stream.Length <= 1024 * 1024) return stream;
        stream.Dispose();
        throw Invalid("Approved type catalog may not exceed 1 MB.");
    }
    // Read-only metadata consumers reuse the same path/hash guard without inventing
    // expected native family metadata or changing any loading policy.
    internal static FileStream OpenVerified(string root, string relativePath, string sha256)
        => OpenVerified(root, relativePath, sha256, ".rfa");
    internal static FileStream OpenVerified(string root, string relativePath, string sha256, string expectedExtension)
    {
        var path = Resolve(root, relativePath, expectedExtension);
        if (!File.Exists(path)) throw new BridgeException("family_asset_missing", "Registered asset is missing from the local family library.");
        FileStream? stream = null;
        try
        {
            stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (stream.Length is <= 0 or > MaxFileBytes) throw Invalid("Approved asset must be nonempty and at most 100 MB.");
            var hash = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
            if (hash != sha256) throw new BridgeException("family_asset_changed", "Registered asset bytes no longer match the reviewed SHA-256.");
            stream.Position = 0;
            return stream;
        }
        catch { stream?.Dispose(); throw; }
    }

    internal sealed record CatalogColumn(string Name, bool Length);
    internal sealed record CatalogRow(string Name, string[] Values);
    internal static BridgeException UnsupportedCatalog() => new("type_catalog_fallback_unsupported",
        "Fallback supports bounded unquoted catalogs with millimeter lengths and explicit named materials only.");

    internal static (CatalogColumn[] Columns, CatalogRow[] Rows) ReadFallback(Stream file, string[] required)
    {
        file.Position = 0;
        var bytes = new byte[checked((int)file.Length)];
        file.ReadExactly(bytes);
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        var utf8 = new UTF8Encoding(false, true);
        string decoded;
        try
        {
            if (bytes.AsSpan().StartsWith(new byte[] { 255, 254 }))
                decoded = new UnicodeEncoding(false, true, true).GetString(bytes);
            else if (bytes.AsSpan().StartsWith(new byte[] { 254, 255 }))
                decoded = new UnicodeEncoding(true, true, true).GetString(bytes);
            else
            {
                try { decoded = utf8.GetString(bytes); }
                catch (DecoderFallbackException) when (!bytes.AsSpan().StartsWith(new byte[] { 239, 187, 191 }))
                {
                    decoded = Encoding.GetEncoding(936, EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback).GetString(bytes);
                }
            }
        }
        catch (DecoderFallbackException) { throw UnsupportedCatalog(); }
        var lines = decoded.TrimStart('\uFEFF').Split(['\r','\n'], StringSplitOptions.RemoveEmptyEntries);
        if (lines.Length is < 2 or > 201 || lines.Any(l => l.Contains('"'))) throw UnsupportedCatalog();
        var headers = lines[0].Split(',');
        if (headers.Length is < 2 or > 33 || headers[0] != "") throw UnsupportedCatalog();
        var columns = headers.Skip(1).Select(h =>
        {
            var f = h.Split("##", StringSplitOptions.None);
            if (f.Length != 3 || string.IsNullOrWhiteSpace(f[0]) || f[0].Length > 200 ||
                !((f[1] == "LENGTH" && f[2] == "MILLIMETERS") || (f[1] == "OTHER" && f[2] == "")))
                throw UnsupportedCatalog();
            return new CatalogColumn(f[0], f[1] == "LENGTH");
        }).ToArray();
        if (!columns.Any(c => c.Length) || columns.Select(c => c.Name).Distinct(StringComparer.Ordinal).Count() != columns.Length)
            throw UnsupportedCatalog();
        var rows = lines.Skip(1).Select(l =>
        {
            var fields = l.Split(',');
            if (fields.Length != headers.Length || fields.Any(f => string.IsNullOrWhiteSpace(f) || f.Length > 200)) throw UnsupportedCatalog();
            var vals = fields.Skip(1).ToArray();
            for (var i = 0; i < vals.Length; ++i) if (columns[i].Length) CatalogMillimeters(vals[i]);
            return new CatalogRow(fields[0], vals);
        }).ToArray();
        if (!rows.Select(r => r.Name).Order(StringComparer.Ordinal).SequenceEqual(required.Order(StringComparer.Ordinal))) throw UnsupportedCatalog();
        return (columns, rows);
    }

    internal static double CatalogMillimeters(string input)
    {
        if (!double.TryParse(input, NumberStyles.Float, CultureInfo.InvariantCulture, out var value) ||
            !double.IsFinite(value) || Math.Abs(value) > 10000000) throw UnsupportedCatalog();
        return value;
    }

}
