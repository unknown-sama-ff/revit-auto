using RevitAutoV27;

static class StatusViewModelTests
{
    public static void Run(Action<string, Action> test)
    {
        test("StatusViewModel parses semver and truncates long build hash to 7 chars", () =>
        {
            var (version, hash) = StatusViewModel.ParseBuildVersion("0.4.0+87f30e41121eb53ad78f3accb918273b3abcde");
            if (version != "0.4.0" || hash != "87f30e4")
                throw new Exception($"Unexpected parsed version: {version} / {hash}");
        });

        test("StatusViewModel handles plain semver and empty build metadata", () =>
        {
            var (v1, h1) = StatusViewModel.ParseBuildVersion("0.4.0");
            if (v1 != "0.4.0" || h1 != "") throw new Exception("Plain semver mismatch");

            var (v2, h2) = StatusViewModel.ParseBuildVersion(null);
            if (v2 != "0.5.1" || h2 != "") throw new Exception("Null fallback mismatch");
        });

        test("StatusViewModel native Undo label carries batch count and bounded plan identifier", () =>
        {
            var label = StatusViewModel.UndoBatchLabel("abcdef0123456789\nprivate", 12);
            if (label != "Revit-Auto · 12 步操作 · abcdef012345")
                throw new Exception("Unexpected native Undo label: " + label);
            if (StatusViewModel.UndoBatchLabel("☃", 1) != "Revit-Auto · 1 步操作 · plan")
                throw new Exception("An empty safe plan prefix must be replaced");
        });

        test("StatusViewModel formats batch choice labels by element, view, filter, and attribute changes", () =>
        {
            var modelOnly = StatusViewModel.FormatBatchChoiceLabel(3, "Revit-Auto · 2 步操作 · abc", 15, 0, 0, 0);
            if (modelOnly != "#3 · Revit-Auto · 2 步操作 · abc（15 个构件）")
                throw new Exception("Unexpected model-only batch label: " + modelOnly);

            var viewOnly = StatusViewModel.FormatBatchChoiceLabel(4, "Revit-Auto · 12 步操作 · def", 0, 12, 0, 0);
            if (viewOnly != "#4 · Revit-Auto · 12 步操作 · def（仅视图 · 12 个视图）")
                throw new Exception("Unexpected view-only batch label: " + viewOnly);

            var viewAndFilter = StatusViewModel.FormatBatchChoiceLabel(5, null, 0, 2, 15, 0);
            if (viewAndFilter != "#5 · AI 操作（仅视图/过滤器 · 2 个视图，15 个过滤器）")
                throw new Exception("Unexpected view+filter batch label: " + viewAndFilter);

            var mixed = StatusViewModel.FormatBatchChoiceLabel(6, "Revit-Auto · 3 步操作 · ghi", 10, 2, 1, 0);
            if (mixed != "#6 · Revit-Auto · 3 步操作 · ghi（10 个构件，2 个视图，1 个过滤器）")
                throw new Exception("Unexpected mixed batch label: " + mixed);

            var attrOnly = StatusViewModel.FormatBatchChoiceLabel(7, "Revit-Auto · 1 步操作 · jkl", 0, 0, 0, 3);
            if (attrOnly != "#7 · Revit-Auto · 1 步操作 · jkl（仅属性/设置 · 3 项）")
                throw new Exception("Unexpected attribute-only batch label: " + attrOnly);
        });

        test("StatusViewModel displays progress stage, operation and elapsed time", () =>
        {
            var label = StatusViewModel.FormatActivityProgress("批量建模", 3, 12, "create_duct", TimeSpan.FromSeconds(2));
            if (!label.StartsWith("批量建模 · 执行中 3/12: create_duct · ") || !label.EndsWith(" 秒"))
                throw new Exception("Unexpected live progress label: " + label);
        });

        test("StatusViewModel formats concise clipboard summary without legacy confirmation fluff", () =>
        {
            var snapshot = new PluginStatusSnapshot(
                State: EngineState.Running,
                Version: "0.4.0",
                ShortBuildHash: "87f30e4",
                Protocol: "revit-auto-2027-v2",
                Port: 51927,
                ProcessId: 4321,
                RevitVersion: "2027",
                DocumentTitle: "项目1",
                DocumentRevision: 2,
                DocumentSaved: false,
                RuntimeDirectory: @"D:\runtime",
                ErrorMessage: null);

            var text = StatusViewModel.FormatClipboardSummary(snapshot);
            if (!text.Contains("Revit-Auto v0.4.0 · 87f30e4 (已连接)") ||
                !text.Contains("127.0.0.1:51927") ||
                !text.Contains("项目1 (Rev #2) [未保存]"))
                throw new Exception("Unexpected summary: " + text);

            if (text.Contains("二次确认") || text.Contains("revit.context.get"))
                throw new Exception("Legacy verbose wording leaked into summary");
        });

        test("GitHubUpdateRules compares semver, parses release digest/assets, and enforces trusted GitHub hosts", () =>
        {
            if (!GitHubUpdateRules.IsNewerVersion("0.5.1", "v0.6.0"))
                throw new Exception("Expected v0.6.0 > 0.5.1");
            if (GitHubUpdateRules.IsNewerVersion("0.5.1", "v0.5.1"))
                throw new Exception("Same version must not report update");
            if (GitHubUpdateRules.IsNewerVersion("0.6.0", "v0.5.1"))
                throw new Exception("Older version must not report update");

            if (!GitHubUpdateRules.IsAllowedGitHubUrl("https://objects.githubusercontent.com/revit-auto/RevitAutoV27-2027.dll"))
                throw new Exception("Trusted GitHub asset host rejected");
            if (GitHubUpdateRules.IsAllowedGitHubUrl("http://github.com/unknown-sama-ff/revit-auto"))
                throw new Exception("Non-HTTPS URL must be rejected");
            if (GitHubUpdateRules.IsAllowedGitHubUrl("https://evil.example.com/RevitAutoV27-2027.dll"))
                throw new Exception("Untrusted host must be rejected");

            const string digest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
            var json = $$"""
            {
              "tag_name": "v0.6.0",
              "name": "RevitAuto v0.6.0",
              "html_url": "https://github.com/unknown-sama-ff/revit-auto/releases/tag/v0.6.0",
              "published_at": "2026-12-11T08:00:00Z",
              "assets": [
                {
                  "name": "RevitAutoV27-2027.dll",
                  "browser_download_url": "https://github.com/unknown-sama-ff/revit-auto/releases/download/v0.6.0/RevitAutoV27-2027.dll",
                  "size": 312000,
                  "digest": "sha256:{{digest}}"
                },
                {
                  "name": "checksums.sha256",
                  "browser_download_url": "https://github.com/unknown-sama-ff/revit-auto/releases/download/v0.6.0/checksums.sha256",
                  "size": 128
                }
              ]
            }
            """;

            var parsed = GitHubUpdateRules.ParseLatestReleaseJson(json, "0.5.1", "2027");
            if (!parsed.UpdateAvailable || parsed.LatestVersion != "0.6.0" || parsed.CoreDllAsset is null ||
                parsed.CoreDllAsset.DigestSha256 != digest || parsed.ChecksumsAsset is null)
                throw new Exception("Parsed release result mismatch");

            var found = GitHubUpdateRules.FindSha256InChecksums($"{digest}  RevitAutoV27-2027.dll\n", "RevitAutoV27-2027.dll");
            if (found != digest)
                throw new Exception("Checksum lookup failed");

            var (dll27, trig27) = GitHubUpdateRules.ResolveHotReloadTargets("pkg", "2027");
            if (!dll27.EndsWith(Path.Combine("hot-dev", "RevitAutoV27.dll"), StringComparison.OrdinalIgnoreCase) ||
                !trig27.EndsWith(Path.Combine("runtime", "hot-reload.trigger"), StringComparison.OrdinalIgnoreCase))
                throw new Exception($"Unexpected 2027 hot-reload targets: {dll27} / {trig27}");

            var (dll25, trig25) = GitHubUpdateRules.ResolveHotReloadTargets("pkg", "2025");
            if (!dll25.EndsWith(Path.Combine("hot-dev-revit2025", "RevitAutoV27.dll"), StringComparison.OrdinalIgnoreCase) ||
                !trig25.EndsWith(Path.Combine("runtime", "hot-reload-2025.trigger"), StringComparison.OrdinalIgnoreCase))
                throw new Exception($"Unexpected 2025 hot-reload targets: {dll25} / {trig25}");
        });
    }
}
