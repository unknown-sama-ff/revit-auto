using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;

namespace RevitAutoV27;

internal static class GitHubUpdateService
{
    private static readonly HttpClient SharedHttp = CreateHttpClient();

    private static HttpClient CreateHttpClient()
    {
        var handler = new HttpClientHandler
        {
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate
        };
        var client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(20) };
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("Revit-Auto", "1.0"));
        client.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        return client;
    }

    internal static async Task<ReleaseCheckResult> CheckLatestAsync(
        string currentVersion,
        string revitYear,
        CancellationToken cancellationToken = default)
    {
        using var response = await SendTrustedGetAsync(
            GitHubUpdateRules.LatestReleaseApiUrl,
            HttpCompletionOption.ResponseContentRead,
            cancellationToken).ConfigureAwait(false);
        if ((int)response.StatusCode == 403 || (int)response.StatusCode == 429)
            throw new InvalidOperationException("GitHub API 请求频率受限，请稍后重试。");
        response.EnsureSuccessStatusCode();

        var json = await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
        return GitHubUpdateRules.ParseLatestReleaseJson(json, currentVersion, revitYear);
    }

    internal static async Task<string> DownloadAndTriggerHotReloadAsync(
        ReleaseCheckResult release,
        string packageRoot,
        string runtimeDirectory,
        string revitYear,
        Action<string>? onStage = null,
        CancellationToken cancellationToken = default)
    {
        if (!HotReloadPreference.HostAvailable)
            throw new InvalidOperationException("当前未通过热重载宿主启动，无法热更新。");
        if (!HotReloadPreference.Read(runtimeDirectory))
            throw new InvalidOperationException("热重载已关闭，请先在「设置」中开启热重载。");
        if (release.CoreDllAsset is null)
            throw new InvalidOperationException($"v{release.LatestVersion} 尚未附带 Revit {GitHubUpdateRules.NormalizeRevitYear(revitYear)} 预编译热更包。");
        if (!GitHubUpdateRules.IsAllowedGitHubUrl(release.CoreDllAsset.DownloadUrl))
            throw new InvalidOperationException("下载地址不在受信任的 GitHub 域名白名单内。");
        if (release.CoreDllAsset.SizeBytes > GitHubUpdateRules.MaxDllBytes)
            throw new InvalidOperationException("下载包体积超过安全上限。");

        // Resolve SHA-256 before writing anything to disk (GitHub asset.digest or checksums.sha256 / SHA256SUMS.txt).
        var expectedSha256 = release.CoreDllAsset.DigestSha256;
        if (expectedSha256 is null && release.ChecksumsAsset is not null)
        {
            onStage?.Invoke("下载校验清单…");
            var checksumsBytes = await DownloadBytesAsync(
                release.ChecksumsAsset.DownloadUrl,
                GitHubUpdateRules.MaxChecksumsBytes,
                cancellationToken).ConfigureAwait(false);
            var checksumsText = Encoding.UTF8.GetString(checksumsBytes);
            expectedSha256 = GitHubUpdateRules.FindSha256InChecksums(checksumsText, release.CoreDllAsset.Name);
        }
        if (expectedSha256 is null)
            throw new InvalidOperationException("缺少可信 SHA-256 校验值，已拒绝写入未验签组件。");

        onStage?.Invoke("下载热更组件…");
        var dllBytes = await DownloadBytesAsync(
            release.CoreDllAsset.DownloadUrl,
            GitHubUpdateRules.MaxDllBytes,
            cancellationToken).ConfigureAwait(false);

        if (dllBytes.Length < 1024 || dllBytes[0] != (byte)'M' || dllBytes[1] != (byte)'Z')
            throw new InvalidOperationException("下载的文件不是有效的 Windows PE/DLL 组件。");

        onStage?.Invoke("校验 SHA-256…");
        var actualSha256 = Convert.ToHexString(SHA256.HashData(dllBytes)).ToLowerInvariant();
        if (!string.Equals(actualSha256, expectedSha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("组件 SHA-256 校验失败，已中止更新。");

        onStage?.Invoke("写入并触发热重载…");
        var (coreDllPath, triggerPath) = GitHubUpdateRules.ResolveHotReloadTargets(packageRoot, revitYear);
        var targetDir = Path.GetDirectoryName(coreDllPath)!;
        Directory.CreateDirectory(targetDir);
        Directory.CreateDirectory(Path.GetDirectoryName(triggerPath)!);

        var tempDll = Path.Combine(targetDir, $".RevitAutoV27-{Guid.NewGuid():N}.tmp");
        try
        {
            await File.WriteAllBytesAsync(tempDll, dllBytes, cancellationToken).ConfigureAwait(false);
            File.Move(tempDll, coreDllPath, overwrite: true);
        }
        finally
        {
            try { if (File.Exists(tempDll)) File.Delete(tempDll); } catch { }
        }

        var stamp = DateTimeOffset.UtcNow.ToString("O");
        await File.WriteAllTextAsync(triggerPath, stamp, Encoding.UTF8, cancellationToken).ConfigureAwait(false);
        Log.Write($"[HotUpdate] staged v{release.LatestVersion} ({release.CoreDllAsset.Name}, sha256={actualSha256[..12]}...) -> {coreDllPath}; trigger={triggerPath}");
        return actualSha256;
    }

    private static async Task<HttpResponseMessage> SendTrustedGetAsync(
        string url,
        HttpCompletionOption completionOption,
        CancellationToken cancellationToken)
    {
        var currentUrl = url;
        for (var hops = 0; hops <= GitHubUpdateRules.MaxRedirects; hops++)
        {
            if (!GitHubUpdateRules.IsAllowedGitHubUrl(currentUrl))
                throw new InvalidOperationException("请求目标不在受信任的 GitHub 域名白名单内。");

            var response = await SharedHttp.GetAsync(currentUrl, completionOption, cancellationToken).ConfigureAwait(false);
            var code = (int)response.StatusCode;
            if (code is 301 or 302 or 303 or 307 or 308)
            {
                var location = response.Headers.Location;
                response.Dispose();
                if (location is null)
                    throw new InvalidOperationException("远端重定向缺少目标地址。");
                var nextUri = location.IsAbsoluteUri ? location : new Uri(new Uri(currentUrl), location);
                currentUrl = nextUri.AbsoluteUri;
                continue;
            }
            return response;
        }
        throw new InvalidOperationException("下载重定向次数过多，已中止更新。");
    }

    private static async Task<byte[]> DownloadBytesAsync(string url, long maxBytes, CancellationToken cancellationToken)
    {
        using var response = await SendTrustedGetAsync(url, HttpCompletionOption.ResponseHeadersRead, cancellationToken).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        if (response.Content.Headers.ContentLength is long len && len > maxBytes)
            throw new InvalidOperationException("远端文件体积超出安全限制。");

        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        using var ms = new MemoryStream();
        var buffer = new byte[16 * 1024];
        long total = 0;
        while (true)
        {
            var read = await stream.ReadAsync(buffer, cancellationToken).ConfigureAwait(false);
            if (read == 0) break;
            total += read;
            if (total > maxBytes)
                throw new InvalidOperationException("下载内容超出安全限制。");
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }
}
