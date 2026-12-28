using RevitAutoV27;

static class StatusViewModelTests
{
    public static void Run(Action<string, Action> test)
    {
        test("status startup closes a failed WPF window before one font fallback", () =>
        {
            var calls = new List<string>();
            // Simulate the DirectWrite frame even on a console-only test runner.
            var missing = System.Runtime.ExceptionServices.ExceptionDispatchInfo.SetRemoteStackTrace(
                new FileNotFoundException("font"), "   at MS.Internal.Text.TextInterface.Font.GetFontFace()");
            StatusPanelStartup.Open(() =>
            {
                calls.Add("show");
                if (calls.Count == 1) throw new InvalidOperationException("layout", missing);
            }, () => calls.Add("close"), () => { calls.Add("fonts"); return true; }, _ => calls.Add("log"));
            if (string.Join(",", calls) != "show,close,fonts,log,show")
                throw new Exception("Wrong recovery order or more than one retry.");
        });
        test("status startup never retries a missing dependency or swallows a persistent failure", () =>
        {
            void Reject(Exception failure, bool allow, int attempts)
            {
                var count = 0;
                try
                {
                    StatusPanelStartup.Open(() => { count++; throw failure; }, () => { }, () => allow, _ => { });
                }
                catch (Exception actual) when (ReferenceEquals(failure, actual) && count == attempts) { return; }
                throw new Exception("Expected the original startup failure.");
            }
            Reject(new FileNotFoundException("missing dependency", "RevitAPIUI.dll"), true, 1);
            Reject(System.Runtime.ExceptionServices.ExceptionDispatchInfo.SetRemoteStackTrace(
                new FileNotFoundException(), "   at MS.Internal.Text.TextInterface.FontFamily.GetFirstMatchingFont()"), true, 2);
            Reject(System.Runtime.ExceptionServices.ExceptionDispatchInfo.SetRemoteStackTrace(
                new IOException(), "   at System.Windows.Media.GlyphTypeface..ctor(Font font)"), false, 1);
            Reject(System.Runtime.ExceptionServices.ExceptionDispatchInfo.SetRemoteStackTrace(
                new FileNotFoundException(), "   at MS.Internal.Text.TextInterface.Font.AddFontFaceToCache()"), true, 2);
        });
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

        test("StatusViewModel formats read-only bridge health metrics, tooltip, hot-reload readiness, and clipboard line", () =>
        {
            var empty = new BridgeHealthSnapshot(0, 0, 0, 0, 0, null, null);
            if (StatusViewModel.FormatBridgeHealthMetrics(empty) != "暂无请求")
                throw new Exception("Unexpected empty health label");
            if (!StatusViewModel.FormatBridgeHealthTooltip(empty).Contains("64 条"))
                throw new Exception("Unexpected empty health tooltip");

            var clean = new BridgeHealthSnapshot(128, 0, 64, 0, 42, null, null);
            if (StatusViewModel.FormatBridgeHealthMetrics(clean) != "128 次 · 0 失败 · 峰值 42 ms")
                throw new Exception("Unexpected clean health label");

            var errored = new BridgeHealthSnapshot(90, 3, 64, 1, 145, "busy", DateTimeOffset.Parse("2026-12-13T10:00:00Z"));
            var errLabel = StatusViewModel.FormatBridgeHealthMetrics(errored);
            if (errLabel != "90 次 · 3 失败（近64: 1）· 峰值 145 ms")
                throw new Exception("Unexpected errored health label: " + errLabel);
            var errTip = StatusViewModel.FormatBridgeHealthTooltip(errored);
            if (!errTip.Contains("繁忙排队（busy）"))
                throw new Exception("Unexpected errored health tooltip: " + errTip);

            if (StatusViewModel.FormatHotReloadReadiness(true, true) != "已就绪" ||
                StatusViewModel.FormatHotReloadReadiness(true, false) != "已关闭" ||
                StatusViewModel.FormatHotReloadReadiness(false, true) != "未由热重载宿主启动")
                throw new Exception("Unexpected hot-reload readiness label");

            var snapshot = new PluginStatusSnapshot(
                State: EngineState.Running,
                Version: "0.6.1",
                ShortBuildHash: "0f73d5b",
                Protocol: "revit-auto-2027-v2",
                Port: 51927,
                ProcessId: 4321,
                RevitVersion: "2027",
                DocumentTitle: "项目1",
                DocumentRevision: 2,
                DocumentSaved: true,
                RuntimeDirectory: Path.Combine("runtime", "demo"),
                ErrorMessage: null);
            var withHealth = StatusViewModel.FormatClipboardSummary(snapshot, clean, true);
            if (!withHealth.Contains("Health: 128 次 · 0 失败 · 峰值 42 ms | HotReload: ready"))
                throw new Exception("Unexpected clipboard health line: " + withHealth);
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

        test("UiLanguagePreference defaults to Chinese and persists switched language across sessions", () =>
        {
            var tempDir = Path.Combine(Path.GetTempPath(), "revit-auto-lang-" + Guid.NewGuid().ToString("N"));
            try
            {
                if (UiLanguagePreference.Read(tempDir) != UiLanguage.ZhCn)
                    throw new Exception("Missing preference must default to Chinese");

                if (!UiLanguagePreference.Write(tempDir, UiLanguage.EnUs))
                    throw new Exception("Failed to persist English preference");
                if (UiLanguagePreference.Read(tempDir) != UiLanguage.EnUs)
                    throw new Exception("Persisted English preference did not round-trip");

                if (!UiLanguagePreference.Write(tempDir, UiLanguage.ZhCn))
                    throw new Exception("Failed to persist Chinese preference");
                if (UiLanguagePreference.Read(tempDir) != UiLanguage.ZhCn)
                    throw new Exception("Persisted Chinese preference did not round-trip");

                if (UiLanguagePreference.Parse("en-US") != UiLanguage.EnUs ||
                    UiLanguagePreference.Parse("EN") != UiLanguage.EnUs ||
                    UiLanguagePreference.Parse("invalid") != UiLanguage.ZhCn ||
                    UiLanguagePreference.Parse(null) != UiLanguage.ZhCn)
                    throw new Exception("Unexpected language code parsing behavior");
            }
            finally
            {
                try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true); } catch { }
            }
        });

        test("StatusViewModel formats English UI labels, metrics, batch labels, and clipboard summary", () =>
        {
            var snapshot = new PluginStatusSnapshot(
                State: EngineState.Running,
                Version: "0.6.1",
                ShortBuildHash: "0f73d5b",
                Protocol: "revit-auto-2027-v2",
                Port: null,
                ProcessId: 4321,
                RevitVersion: "2027",
                DocumentTitle: null,
                DocumentRevision: null,
                DocumentSaved: null,
                RuntimeDirectory: Path.Combine("runtime", "demo"),
                ErrorMessage: null);

            if (snapshot.GetStateLabel(UiLanguage.EnUs) != "Connected" ||
                snapshot.GetEndpointDisplay(UiLanguage.EnUs) != "Not listening" ||
                snapshot.GetDocumentDisplay(UiLanguage.EnUs) != "No active project")
                throw new Exception("Unexpected English snapshot displays");

            var batch = StatusViewModel.FormatBatchChoiceLabel(5, null, 0, 2, 1, 0, UiLanguage.EnUs);
            if (batch != "#5 · AI Batch (views & filters only · 2 views, 1 filter)")
                throw new Exception("Unexpected English batch label: " + batch);

            var clean = new BridgeHealthSnapshot(12, 0, 12, 0, 18, null, null);
            if (StatusViewModel.FormatBridgeHealthMetrics(clean, UiLanguage.EnUs) != "12 calls · 0 failed · peak 18 ms" ||
                StatusViewModel.FormatHotReloadReadiness(true, true, UiLanguage.EnUs) != "Ready" ||
                StatusViewModel.FormatHotReloadReadiness(false, true, UiLanguage.EnUs) != "Not launched by hot-reload host")
                throw new Exception("Unexpected English health/hot-reload strings");

            if (StatusViewModel.TranslateUpdateStage("校验 SHA-256…", UiLanguage.EnUs) != "Verifying SHA-256…")
                throw new Exception("Unexpected English update stage translation");

            var summary = StatusViewModel.FormatClipboardSummary(snapshot, clean, true, UiLanguage.EnUs);
            if (!summary.Contains("(Connected)") ||
                !summary.Contains("Document: No active project") ||
                !summary.Contains("Checkpoint save: off (max 10)") ||
                !summary.Contains("Health: 12 calls · 0 failed · peak 18 ms | HotReload: ready"))
                throw new Exception("Unexpected English clipboard summary: " + summary);
        });

        test("StatusViewModel formats stage checkpoint summary in Chinese and English with and without receipt", () =>
        {
            var empty = new StageCheckpointSaveSettings(Enabled: false, MaxBackups: 10);
            if (StatusViewModel.FormatStageCheckpointSummary(empty, UiLanguage.ZhCn) != "保留上限 10 份 · 当前模型尚无检查点记录" ||
                StatusViewModel.FormatStageCheckpointSummary(empty, UiLanguage.EnUs) != "Keep up to 10 · No checkpoint yet for active model")
                throw new Exception("Unexpected empty stage checkpoint summary");

            var savedUtc = DateTimeOffset.Parse("2026-12-15T08:30:00Z");
            var withReceipt = new StageCheckpointSaveSettings(
                Enabled: true,
                MaxBackups: 15,
                LastBackupPath: Path.Combine("D:", "models", "_checkpoints", "demo-stage1-20261215-163000.rvt"),
                LastSavedUtc: savedUtc);
            var zh = StatusViewModel.FormatStageCheckpointSummary(withReceipt, UiLanguage.ZhCn);
            var en = StatusViewModel.FormatStageCheckpointSummary(withReceipt, UiLanguage.EnUs);
            if (!zh.Contains("保留上限 15 份") || !zh.Contains("demo-stage1-20261215-163000.rvt") ||
                !en.Contains("Keep up to 15") || !en.Contains("demo-stage1-20261215-163000.rvt"))
                throw new Exception($"Unexpected stage checkpoint receipt summary: {zh} / {en}");
        });
    }
}
