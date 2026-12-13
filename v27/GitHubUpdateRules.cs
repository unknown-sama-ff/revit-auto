using System.Text.Json;

namespace RevitAutoV27;

internal sealed record ReleaseAssetInfo(string Name, string DownloadUrl, long SizeBytes, string? DigestSha256 = null);

internal sealed record ReleaseCheckResult(
    bool UpdateAvailable,
    string CurrentVersion,
    string LatestVersion,
    string ReleaseUrl,
    string? PublishedAt,
    string? Summary,
    ReleaseAssetInfo? CoreDllAsset,
    ReleaseAssetInfo? ChecksumsAsset);

internal static class GitHubUpdateRules
{
    internal const string Repository = "unknown-sama-ff/revit-auto";
    internal const string LatestReleaseApiUrl = $"https://api.github.com/repos/{Repository}/releases/latest";
    internal const string LatestReleasePageUrl = $"https://github.com/{Repository}/releases/latest";
    internal const string ChecksumsAssetName = "checksums.sha256";
    internal const string AltChecksumsAssetName = "SHA256SUMS.txt";
    internal const long MaxDllBytes = 32L * 1024 * 1024;
    internal const long MaxChecksumsBytes = 256L * 1024;
    internal const int MaxRedirects = 5;

    internal static string ExpectedCoreAssetName(string revitYear)
    {
        var year = NormalizeRevitYear(revitYear);
        return $"RevitAutoV27-{year}.dll";
    }

    internal static string NormalizeRevitYear(string? revitYear)
    {
        var trimmed = (revitYear ?? string.Empty).Trim();
        return trimmed is "2025" or "2026" or "2027" ? trimmed : "2027";
    }

    internal static bool TryParseSemVer(string? raw, out Version version)
    {
        version = new Version(0, 0, 0);
        if (string.IsNullOrWhiteSpace(raw)) return false;

        var s = raw.Trim();
        if (s.StartsWith('v') || s.StartsWith('V')) s = s[1..];

        var cut = s.IndexOfAny(['+', '-']);
        if (cut >= 0) s = s[..cut];

        var parts = s.Split('.');
        if (parts.Length is < 2 or > 4) return false;
        if (!int.TryParse(parts[0], out var major) || major < 0) return false;
        if (!int.TryParse(parts[1], out var minor) || minor < 0) return false;
        var patch = 0;
        if (parts.Length >= 3 && (!int.TryParse(parts[2], out patch) || patch < 0)) return false;
        var revision = 0;
        if (parts.Length == 4 && (!int.TryParse(parts[3], out revision) || revision < 0)) return false;

        version = parts.Length == 4
            ? new Version(major, minor, patch, revision)
            : new Version(major, minor, patch);
        return true;
    }

    internal static bool IsNewerVersion(string? currentRaw, string? latestRaw)
    {
        if (!TryParseSemVer(currentRaw, out var current)) return false;
        if (!TryParseSemVer(latestRaw, out var latest)) return false;
        return latest > current;
    }

    internal static bool IsAllowedGitHubUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url) || url.Length > 4096) return false;
        if (!Uri.TryCreate(url.Trim(), UriKind.Absolute, out var uri)) return false;
        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) return false;
        if (!string.IsNullOrEmpty(uri.UserInfo)) return false;
        if (!uri.IsDefaultPort) return false;
        var host = uri.Host;
        return host.Equals("github.com", StringComparison.OrdinalIgnoreCase)
            || host.Equals("api.github.com", StringComparison.OrdinalIgnoreCase)
            || host.Equals("objects.githubusercontent.com", StringComparison.OrdinalIgnoreCase)
            || host.Equals("release-assets.githubusercontent.com", StringComparison.OrdinalIgnoreCase)
            || host.Equals("github-releases.githubusercontent.com", StringComparison.OrdinalIgnoreCase);
    }

    internal static string? ParseAssetDigestSha256(string? digest)
    {
        if (string.IsNullOrWhiteSpace(digest)) return null;
        var trimmed = digest.Trim();
        if (!trimmed.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase)) return null;
        var hex = trimmed[7..].Trim();
        return IsHexSha256(hex) ? hex.ToLowerInvariant() : null;
    }

    internal static ReleaseCheckResult ParseLatestReleaseJson(string json, string currentVersion, string revitYear)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;

        var tagName = root.TryGetProperty("tag_name", out var tagEl) && tagEl.ValueKind == JsonValueKind.String
            ? tagEl.GetString()?.Trim() ?? string.Empty
            : string.Empty;
        if (string.IsNullOrEmpty(tagName) || !TryParseSemVer(tagName, out var latestSemVer))
            throw new InvalidOperationException("GitHub 未返回有效的版本号标签。");

        var normalizedLatest = $"{latestSemVer.Major}.{latestSemVer.Minor}.{latestSemVer.Build}";
        var normalizedCurrent = TryParseSemVer(currentVersion, out var curSemVer)
            ? $"{curSemVer.Major}.{curSemVer.Minor}.{curSemVer.Build}"
            : currentVersion.Trim().TrimStart('v', 'V');

        var htmlUrl = root.TryGetProperty("html_url", out var urlEl) && urlEl.ValueKind == JsonValueKind.String
            ? urlEl.GetString()?.Trim() ?? LatestReleasePageUrl
            : LatestReleasePageUrl;
        if (!IsAllowedGitHubUrl(htmlUrl)) htmlUrl = LatestReleasePageUrl;

        var publishedAt = root.TryGetProperty("published_at", out var pubEl) && pubEl.ValueKind == JsonValueKind.String
            ? pubEl.GetString()?.Trim()
            : null;

        string? summary = null;
        if (root.TryGetProperty("name", out var nameEl) && nameEl.ValueKind == JsonValueKind.String)
            summary = nameEl.GetString()?.Trim();

        var expectedAsset = ExpectedCoreAssetName(revitYear);
        ReleaseAssetInfo? coreDll = null;
        ReleaseAssetInfo? checksums = null;

        if (root.TryGetProperty("assets", out var assetsEl) && assetsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var asset in assetsEl.EnumerateArray())
            {
                var name = asset.TryGetProperty("name", out var nEl) && nEl.ValueKind == JsonValueKind.String
                    ? nEl.GetString()?.Trim() ?? string.Empty
                    : string.Empty;
                var dlUrl = asset.TryGetProperty("browser_download_url", out var dEl) && dEl.ValueKind == JsonValueKind.String
                    ? dEl.GetString()?.Trim() ?? string.Empty
                    : string.Empty;
                var size = asset.TryGetProperty("size", out var sEl) && sEl.TryGetInt64(out var parsedSize)
                    ? parsedSize
                    : 0L;
                var digest = asset.TryGetProperty("digest", out var digEl) && digEl.ValueKind == JsonValueKind.String
                    ? ParseAssetDigestSha256(digEl.GetString())
                    : null;

                if (string.IsNullOrEmpty(name) || !IsAllowedGitHubUrl(dlUrl)) continue;

                if (name.Equals(expectedAsset, StringComparison.OrdinalIgnoreCase))
                    coreDll = new ReleaseAssetInfo(name, dlUrl, size, digest);
                else if (name.Equals(ChecksumsAssetName, StringComparison.OrdinalIgnoreCase)
                    || name.Equals(AltChecksumsAssetName, StringComparison.OrdinalIgnoreCase))
                    checksums = new ReleaseAssetInfo(name, dlUrl, size, digest);
            }
        }

        return new ReleaseCheckResult(
            UpdateAvailable: IsNewerVersion(normalizedCurrent, normalizedLatest),
            CurrentVersion: normalizedCurrent,
            LatestVersion: normalizedLatest,
            ReleaseUrl: htmlUrl,
            PublishedAt: publishedAt,
            Summary: summary,
            CoreDllAsset: coreDll,
            ChecksumsAsset: checksums);
    }

    internal static string? FindSha256InChecksums(string checksumsContent, string assetFileName)
    {
        if (string.IsNullOrWhiteSpace(checksumsContent) || string.IsNullOrWhiteSpace(assetFileName))
            return null;

        foreach (var rawLine in checksumsContent.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries))
        {
            var line = rawLine.Trim();
            if (line.Length == 0 || line.StartsWith('#')) continue;

            var parts = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2) continue;

            var candidateHash = parts[0].Trim();
            var candidateFile = parts[^1].Trim().TrimStart('*');
            var baseName = Path.GetFileName(candidateFile);

            if (baseName.Equals(assetFileName, StringComparison.OrdinalIgnoreCase) && IsHexSha256(candidateHash))
                return candidateHash.ToLowerInvariant();
        }
        return null;
    }

    internal static bool IsHexSha256(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length != 64) return false;
        foreach (var c in value)
        {
            var isHex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
            if (!isHex) return false;
        }
        return true;
    }

    internal static (string CoreDllPath, string TriggerFilePath) ResolveHotReloadTargets(string packageRoot, string revitYear)
    {
        var year = NormalizeRevitYear(revitYear);
        var isDefault2027 = year == "2027";
        var hotFolder = isDefault2027 ? "hot-dev" : $"hot-dev-revit{year}";
        var coreDllPath = Path.Combine(packageRoot, "v27", "bin", "Release", hotFolder, "RevitAutoV27.dll");
        var triggerName = isDefault2027 ? "hot-reload.trigger" : $"hot-reload-{year}.trigger";
        var triggerPath = Path.Combine(packageRoot, "runtime", triggerName);
        return (coreDllPath, triggerPath);
    }
}
