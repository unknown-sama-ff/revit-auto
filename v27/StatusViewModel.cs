using System.Text;

namespace RevitAutoV27;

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
    string? ErrorMessage)
{
    public string EndpointDisplay => Port is int p ? $"127.0.0.1:{p}" : "未监听";

    public string VersionDisplay => string.IsNullOrEmpty(ShortBuildHash)
        ? $"v{Version}"
        : $"v{Version} · {ShortBuildHash}";

    public string StateLabel => State switch
    {
        EngineState.Running => "已连接",
        EngineState.Error => "连接异常",
        _ => "初始化中"
    };

    public string DocumentDisplay => string.IsNullOrWhiteSpace(DocumentTitle)
        ? "未打开项目"
        : DocumentTitle;
}

public static class StatusViewModel
{
    public static (string Version, string ShortHash) ParseBuildVersion(string? informationalVersion, string fallbackVersion = "0.3.9")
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
        return $"Revit-Auto · {operationCount} 项 · {shortId}";
    }

    public static string FormatActivityProgress(string stage, int current, int total, string? operation, TimeSpan elapsed) =>
        (total > 0 ? $"{stage} · 执行中 {current}/{total}" : $"{stage} · 执行中") +
        (string.IsNullOrWhiteSpace(operation) ? "" : $": {operation}") + $" · {elapsed.TotalSeconds:F1} 秒";

    public static string FormatClipboardSummary(PluginStatusSnapshot snapshot)
    {
        var sb = new StringBuilder();
        sb.AppendLine($"Revit-Auto {snapshot.VersionDisplay} ({snapshot.StateLabel})");
        sb.AppendLine($"Bridge: {snapshot.EndpointDisplay} | Protocol: {snapshot.Protocol} | Revit {snapshot.RevitVersion} | PID {snapshot.ProcessId}");
        var docLine = snapshot.DocumentTitle is null
            ? "Document: 未打开项目"
            : $"Document: {snapshot.DocumentTitle}" +
              (snapshot.DocumentRevision is long rev ? $" (Rev #{rev})" : string.Empty) +
              (snapshot.DocumentSaved is bool saved ? (saved ? " [已保存]" : " [未保存]") : string.Empty);
        sb.AppendLine(docLine);
        var settings = ModelingModePreference.Read(snapshot.RuntimeDirectory);
        sb.AppendLine($"Coordination: {settings.Mode} | Min clearance: {settings.MinClearanceMm} mm | Autonomous RA_Gen families: {AutonomousFamilyPreference.Read(snapshot.RuntimeDirectory)}");
        sb.Append($"Runtime: {snapshot.RuntimeDirectory}");
        if (!string.IsNullOrWhiteSpace(snapshot.ErrorMessage))
        {
            sb.AppendLine();
            sb.Append($"Error: {snapshot.ErrorMessage}");
        }
        return sb.ToString();
    }
}
