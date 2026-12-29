using System.Text;
using System.Text.Json;

namespace RevitAutoV27;

internal static class StatusPanelStartup
{
    // A missing assembly or another file must not trigger a font retry.
    private static bool IsFontFailure(Exception error)
    {
        for (Exception? e = error; e != null; e = e.InnerException)
        {
            if (e is not (IOException or FormatException) || e.StackTrace is not { } trace) continue;
            // DirectWrite may fail on FontFamily lookup, cached Font face, or TextInterface native HRESULT mapping.
            if (trace.Contains("MS.Internal.Text.TextInterface.", StringComparison.Ordinal) ||
                trace.Contains("System.Windows.Media.GlyphTypeface.", StringComparison.Ordinal))
                return true;
        }
        return false;
    }

    internal static void Open(Action show, Action close, Func<bool> switchFonts, Action<Exception> logRecovery)
    {
        try { show(); }
        catch (Exception error) when (IsFontFailure(error))
        {
            close();
            if (!switchFonts()) throw;
            logRecovery(error);
            show();
        }
    }
}

public enum UiLanguage
{
    ZhCn,
    EnUs
}

public static class UiLanguagePreference
{
    internal const string FileName = "ui-language.json";

    public static string NormalizeCode(string? raw)
    {
        var trimmed = raw?.Trim();
        return string.Equals(trimmed, "en", StringComparison.OrdinalIgnoreCase) ||
               string.Equals(trimmed, "en-us", StringComparison.OrdinalIgnoreCase) ||
               string.Equals(trimmed, "en_us", StringComparison.OrdinalIgnoreCase)
            ? "en"
            : "zh";
    }

    public static UiLanguage Parse(string? raw) =>
        NormalizeCode(raw) == "en" ? UiLanguage.EnUs : UiLanguage.ZhCn;

    public static string ToCode(UiLanguage language) =>
        language == UiLanguage.EnUs ? "en" : "zh";

    public static UiLanguage Read(string runtimeDirectory)
    {
        if (ModelingModePreference.ReadJson(runtimeDirectory, FileName) is { } json &&
            json.TryGetProperty("language", out var value) &&
            value.ValueKind == JsonValueKind.String)
        {
            return Parse(value.GetString());
        }
        return UiLanguage.ZhCn;
    }

    public static bool Write(string runtimeDirectory, UiLanguage language) =>
        ModelingModePreference.Store(runtimeDirectory, FileName, new
        {
            schemaVersion = 1,
            language = ToCode(language)
        });
}

public enum EngineState
{
    Initializing,
    Running,
    Error
}

public sealed record PluginStatusSnapshot(
    EngineState State,
    string Version,
    string ShortBuildHash,
    string Protocol,
    int? Port,
    int ProcessId,
    string RevitVersion,
    string? DocumentTitle,
    long? DocumentRevision,
    bool? DocumentSaved,
    string RuntimeDirectory,
    string? ErrorMessage,
    string? DocumentPath = null)
{
    public string EndpointDisplay => GetEndpointDisplay(UiLanguage.ZhCn);

    public string GetEndpointDisplay(UiLanguage language) =>
        Port is int p ? $"127.0.0.1:{p}" : (language == UiLanguage.EnUs ? "Not listening" : "未监听");

    public string VersionDisplay => string.IsNullOrEmpty(ShortBuildHash)
        ? $"v{Version}"
        : $"v{Version} · {ShortBuildHash}";

    public string StateLabel => GetStateLabel(UiLanguage.ZhCn);

    public string GetStateLabel(UiLanguage language) => (State, language) switch
    {
        (EngineState.Running, UiLanguage.EnUs) => "Connected",
        (EngineState.Error, UiLanguage.EnUs) => "Error",
        (_, UiLanguage.EnUs) => "Initializing",
        (EngineState.Running, _) => "已连接",
        (EngineState.Error, _) => "连接异常",
        _ => "初始化中"
    };

    public string DocumentDisplay => GetDocumentDisplay(UiLanguage.ZhCn);

    public string GetDocumentDisplay(UiLanguage language) =>
        string.IsNullOrWhiteSpace(DocumentTitle)
            ? (language == UiLanguage.EnUs ? "No active project" : "未打开项目")
            : DocumentTitle;
}

public static class StatusViewModel
{
    public static (string Version, string ShortHash) ParseBuildVersion(string? informationalVersion, string fallbackVersion = "0.5.1")
    {
        if (string.IsNullOrWhiteSpace(informationalVersion))
            return (fallbackVersion, string.Empty);

        var trimmed = informationalVersion.Trim();
        var plusIndex = trimmed.IndexOf('+');
        if (plusIndex < 0)
            return (trimmed, string.Empty);

        var version = trimmed[..plusIndex].Trim();
        var metadata = trimmed[(plusIndex + 1)..].Trim();
        var shortHash = metadata.Length > 7 ? metadata[..7] : metadata;
        return (string.IsNullOrEmpty(version) ? fallbackVersion : version, shortHash);
    }

    public static string UndoBatchLabel(string planId, int operationCount)
    {
        // Constrain labels shown in Revit's native Undo stack, even for future
        // plan identifiers originating outside the built-in plan factory.
        var shortId = new string(planId.Where(c => char.IsAsciiLetterOrDigit(c) || c == '-').Take(12).ToArray());
        if (shortId.Length == 0) shortId = "plan";
        return $"Revit-Auto · {operationCount} 步操作 · {shortId}";
    }

    public static string FormatModelingModeLabel(string mode, UiLanguage language = UiLanguage.ZhCn) =>
        language == UiLanguage.EnUs
            ? (mode == "precision" ? "Precision" : "Fast")
            : ModelingKickoff.Label(mode);

    public static string FormatModelingModeSummary(string mode, UiLanguage language = UiLanguage.ZhCn) =>
        language == UiLanguage.EnUs
            ? (mode == "precision"
                ? "Confirm drawing conflicts, family deviations, and samples item by item; formal issue requires full 5-dimension checks."
                : "Follow clear callouts and defaults to deliver a continuable base model quickly; defer deep checks and allow stage checkpoints when enabled.")
            : ModelingKickoff.Summary(mode);

    public static string FormatBatchChoiceLabel(
        long revision, string? undoLabel, int modelCount, int viewCount, int filterCount, int otherCount,
        UiLanguage language = UiLanguage.ZhCn)
    {
        if (language == UiLanguage.EnUs)
        {
            var enPrefix = $"#{revision} · {(string.IsNullOrWhiteSpace(undoLabel) ? "AI Batch" : undoLabel)}";
            var enParts = new List<string>();
            if (modelCount > 0)
            {
                enParts.Add($"{modelCount} {(modelCount == 1 ? "element" : "elements")}");
                if (viewCount > 0) enParts.Add($"{viewCount} {(viewCount == 1 ? "view" : "views")}");
                if (filterCount > 0) enParts.Add($"{filterCount} {(filterCount == 1 ? "filter" : "filters")}");
                return $"{enPrefix} ({string.Join(", ", enParts)})";
            }
            if (viewCount > 0 || filterCount > 0)
            {
                if (viewCount > 0) enParts.Add($"{viewCount} {(viewCount == 1 ? "view" : "views")}");
                if (filterCount > 0) enParts.Add($"{filterCount} {(filterCount == 1 ? "filter" : "filters")}");
                var scope = viewCount > 0 && filterCount > 0
                    ? "views & filters only"
                    : viewCount > 0 ? "views only" : "filters only";
                return $"{enPrefix} ({scope} · {string.Join(", ", enParts)})";
            }
            return otherCount > 0
                ? $"{enPrefix} (properties/settings only · {otherCount} {(otherCount == 1 ? "item" : "items")})"
                : $"{enPrefix} (no model element changes)";
        }

        var prefix = $"#{revision} · {(string.IsNullOrWhiteSpace(undoLabel) ? "AI 操作" : undoLabel)}";
        var parts = new List<string>();
        if (modelCount > 0)
        {
            parts.Add($"{modelCount} 个构件");
            if (viewCount > 0) parts.Add($"{viewCount} 个视图");
            if (filterCount > 0) parts.Add($"{filterCount} 个过滤器");
            return $"{prefix}（{string.Join("，", parts)}）";
        }
        if (viewCount > 0 || filterCount > 0)
        {
            if (viewCount > 0) parts.Add($"{viewCount} 个视图");
            if (filterCount > 0) parts.Add($"{filterCount} 个过滤器");
            var scope = viewCount > 0 && filterCount > 0
                ? "仅视图/过滤器"
                : viewCount > 0 ? "仅视图" : "仅过滤器";
            return $"{prefix}（{scope} · {string.Join("，", parts)}）";
        }
        return otherCount > 0
            ? $"{prefix}（仅属性/设置 · {otherCount} 项）"
            : $"{prefix}（无模型构件变更）";
    }

    public static string FormatActivityProgress(string stage, int current, int total, string? operation, TimeSpan elapsed, UiLanguage language = UiLanguage.ZhCn) =>
        language == UiLanguage.EnUs
            ? (total > 0 ? $"{stage} · Running {current}/{total}" : $"{stage} · Running") +
              (string.IsNullOrWhiteSpace(operation) ? "" : $": {operation}") + $" · {elapsed.TotalSeconds:F1} s"
            : (total > 0 ? $"{stage} · 执行中 {current}/{total}" : $"{stage} · 执行中") +
              (string.IsNullOrWhiteSpace(operation) ? "" : $": {operation}") + $" · {elapsed.TotalSeconds:F1} 秒";

    internal static string FormatBridgeHealthMetrics(BridgeHealthSnapshot health, UiLanguage language = UiLanguage.ZhCn)
    {
        if (language == UiLanguage.EnUs)
        {
            if (health.Completed <= 0)
                return "No requests yet";
            if (health.Failed == 0)
                return $"{health.Completed} calls · 0 failed · peak {health.RecentMaxDurationMs} ms";
            return $"{health.Completed} calls · {health.Failed} failed (last {health.RecentSampleCount}: {health.RecentFailures}) · peak {health.RecentMaxDurationMs} ms";
        }

        if (health.Completed <= 0)
            return "暂无请求";
        if (health.Failed == 0)
            return $"{health.Completed} 次 · 0 失败 · 峰值 {health.RecentMaxDurationMs} ms";
        return $"{health.Completed} 次 · {health.Failed} 失败（近{health.RecentSampleCount}: {health.RecentFailures}）· 峰值 {health.RecentMaxDurationMs} ms";
    }

    internal static string FormatBridgeHealthTooltip(BridgeHealthSnapshot health, UiLanguage language = UiLanguage.ZhCn)
    {
        if (language == UiLanguage.EnUs)
        {
            if (string.IsNullOrWhiteSpace(health.LastErrorCategory))
                return "Completed authenticated bridge commands in this core process (rolling window of up to 64 samples, reset on hot reload).";
            var enCategory = health.LastErrorCategory switch
            {
                "busy" => "Queue busy (busy)",
                "expired" => "Request timed out (expired)",
                "stopped" => "Host stopped (stopped)",
                "host_error" => "Host internal error (host_error)",
                _ => "Parameter or state rejected (rejected)"
            };
            var enTime = health.LastErrorUtc is DateTimeOffset utcEn
                ? $" ({utcEn.ToLocalTime():HH:mm:ss})"
                : string.Empty;
            return $"Rolling window stats (up to 64 samples, reset on hot reload)\nLast error category: {enCategory}{enTime}";
        }

        if (string.IsNullOrWhiteSpace(health.LastErrorCategory))
            return "当前核心进程已完成的鉴权桥接命令统计（最近窗口上限 64 条，热重载后重置）";
        var categoryLabel = health.LastErrorCategory switch
        {
            "busy" => "繁忙排队（busy）",
            "expired" => "请求超时（expired）",
            "stopped" => "宿主停止（stopped）",
            "host_error" => "宿主内部异常（host_error）",
            _ => "参数或状态拦截（rejected）"
        };
        var timeSuffix = health.LastErrorUtc is DateTimeOffset utc
            ? $"（{utc.ToLocalTime():HH:mm:ss}）"
            : string.Empty;
        return $"最近窗口统计（上限 64 条，热重载后重置）\n最近异常分类：{categoryLabel}{timeSuffix}";
    }

    internal static string FormatHotReloadReadiness(bool hostAvailable, bool enabled, UiLanguage language = UiLanguage.ZhCn) =>
        language == UiLanguage.EnUs
            ? (!hostAvailable ? "Not launched by hot-reload host" : (enabled ? "Ready" : "Disabled"))
            : (!hostAvailable ? "未由热重载宿主启动" : (enabled ? "已就绪" : "已关闭"));

    internal static string FormatStageCheckpointSummary(StageCheckpointSaveSettings settings, UiLanguage language = UiLanguage.ZhCn)
    {
        var cap = language == UiLanguage.EnUs
            ? $"Keep up to {settings.MaxBackups}"
            : $"保留上限 {settings.MaxBackups} 份";
        if (!string.IsNullOrWhiteSpace(settings.LastBackupPath) && settings.LastSavedUtc is DateTimeOffset savedUtc)
        {
            var fileName = Path.GetFileName(settings.LastBackupPath);
            var localTime = savedUtc.ToLocalTime().ToString("MM-dd HH:mm");
            return language == UiLanguage.EnUs
                ? $"{cap} · Last backup: {fileName} ({localTime})"
                : $"{cap} · 最近备份：{fileName}（{localTime}）";
        }
        return language == UiLanguage.EnUs
            ? $"{cap} · No checkpoint yet for active model"
            : $"{cap} · 当前模型尚无检查点记录";
    }

    internal static string TranslateUpdateStage(string stage, UiLanguage language)
    {
        if (language != UiLanguage.EnUs)
            return stage;
        return stage switch
        {
            "下载校验清单…" => "Downloading checksums…",
            "下载热更组件…" => "Downloading update package…",
            "校验 SHA-256…" => "Verifying SHA-256…",
            "写入并触发热重载…" => "Staging & triggering reload…",
            _ => stage
        };
    }

    internal static string FormatClipboardSummary(
        PluginStatusSnapshot snapshot,
        BridgeHealthSnapshot? health = null,
        bool? hotReloadReady = null,
        UiLanguage language = UiLanguage.ZhCn)
    {
        var sb = new StringBuilder();
        sb.AppendLine($"Revit-Auto {snapshot.VersionDisplay} ({snapshot.GetStateLabel(language)})");
        sb.AppendLine($"Bridge: {snapshot.GetEndpointDisplay(language)} | Protocol: {snapshot.Protocol} | Revit {snapshot.RevitVersion} | PID {snapshot.ProcessId}");
        var docLine = snapshot.DocumentTitle is null
            ? $"Document: {snapshot.GetDocumentDisplay(language)}"
            : $"Document: {snapshot.DocumentTitle}" +
              (snapshot.DocumentRevision is long rev ? $" (Rev #{rev})" : string.Empty) +
              (snapshot.DocumentSaved is bool saved
                  ? (language == UiLanguage.EnUs ? (saved ? " [Saved]" : " [Unsaved]") : (saved ? " [已保存]" : " [未保存]"))
                  : string.Empty);
        sb.AppendLine(docLine);
        var settings = ModelingModePreference.Read(snapshot.RuntimeDirectory);
        var checkpoint = StageCheckpointSavePreference.Read(snapshot.RuntimeDirectory, snapshot.DocumentPath);
        sb.AppendLine($"Coordination: {settings.Mode} | Min clearance: {settings.MinClearanceMm} mm | Autonomous RA_Gen families: {AutonomousFamilyPreference.Read(snapshot.RuntimeDirectory)} | Checkpoint save: {(checkpoint.Enabled ? "on" : "off")} (max {checkpoint.MaxBackups})");
        if (health is not null || hotReloadReady is not null)
        {
            var healthParts = new List<string>();
            if (health is not null)
                healthParts.Add(FormatBridgeHealthMetrics(health, language));
            if (hotReloadReady is bool ready)
                healthParts.Add($"HotReload: {(ready ? "ready" : "inactive")}");
            sb.AppendLine($"Health: {string.Join(" | ", healthParts)}");
        }
        sb.Append($"Runtime: {snapshot.RuntimeDirectory}");
        if (!string.IsNullOrWhiteSpace(snapshot.ErrorMessage))
        {
            sb.AppendLine();
            sb.Append($"Error: {snapshot.ErrorMessage}");
        }
        return sb.ToString();
    }
}
