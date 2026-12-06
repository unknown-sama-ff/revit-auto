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
            if (v2 != "0.4.0" || h2 != "") throw new Exception("Null fallback mismatch");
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
    }
}
