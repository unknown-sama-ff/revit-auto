using RevitAutoV27;

static class StatusViewModelTests
{
    public static void Run(Action<string, Action> test)
    {
        test("StatusViewModel parses semver and truncates long build hash to 7 chars", () =>
        {
            var (version, hash) = StatusViewModel.ParseBuildVersion("0.3.6+87f30e41121eb53ad78f3accb918273b3abcde");
            if (version != "0.3.6" || hash != "87f30e4")
                throw new Exception($"Unexpected parsed version: {version} / {hash}");
        });

        test("StatusViewModel handles plain semver and empty build metadata", () =>
        {
            var (v1, h1) = StatusViewModel.ParseBuildVersion("0.3.6");
            if (v1 != "0.3.6" || h1 != "") throw new Exception("Plain semver mismatch");

            var (v2, h2) = StatusViewModel.ParseBuildVersion(null);
            if (v2 != "0.3.6" || h2 != "") throw new Exception("Null fallback mismatch");
        });

        test("StatusViewModel native Undo label carries batch count and bounded plan identifier", () =>
        {
            var label = StatusViewModel.UndoBatchLabel("abcdef0123456789\nprivate", 12);
            if (label != "Revit-Auto · 12 项 · abcdef012345")
                throw new Exception("Unexpected native Undo label: " + label);
            if (StatusViewModel.UndoBatchLabel("☃", 1) != "Revit-Auto · 1 项 · plan")
                throw new Exception("An empty safe plan prefix must be replaced");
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
                Version: "0.3.6",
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
            if (!text.Contains("Revit-Auto v0.3.6 · 87f30e4 (已连接)") ||
                !text.Contains("127.0.0.1:51927") ||
                !text.Contains("项目1 (Rev #2) [未保存]"))
                throw new Exception("Unexpected summary: " + text);

            if (text.Contains("二次确认") || text.Contains("revit.context.get"))
                throw new Exception("Legacy verbose wording leaked into summary");
        });
    }
}
