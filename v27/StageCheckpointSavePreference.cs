using System.Text.Json;

namespace RevitAutoV27;

internal sealed record StageCheckpointSaveSettings(bool Enabled = false, int MaxBackups = 10,
    string? LastBackupPath = null, DateTimeOffset? LastSavedUtc = null, string ModeScope = StageCheckpointSavePreference.FastOnly);

internal static class StageCheckpointSavePreference
{
    internal const string FileName = "stage-checkpoint-save.json";

    internal const string FastOnly = "fast_only";
    internal const string FastAndPrecision = "fast_and_precision";
    internal static bool ValidScope(string? scope) => scope is FastOnly or FastAndPrecision;

    // The switch is global. The last receipt is private to the active model.
    internal static StageCheckpointSaveSettings Read(string dir, string? modelPath = null)
    {
        var settings = new StageCheckpointSaveSettings();
        try
        {
            DocumentLifecycleStore.RequireNoAliases(Path.Combine(dir, FileName));
            if (ModelingModePreference.ReadJson(dir, FileName) is { } j &&
                j.EnumerateObject().Count() == (j.TryGetProperty("modeScope", out var scope) ? 4 : 3) &&
                (scope.ValueKind == JsonValueKind.Undefined || (scope.ValueKind == JsonValueKind.String && ValidScope(scope.GetString()))) &&
                j.TryGetProperty("enabled", out var enabled) && enabled.ValueKind is JsonValueKind.True or JsonValueKind.False &&
                j.TryGetProperty("maxBackups", out var limit) && limit.ValueKind == JsonValueKind.Number &&
                limit.TryGetInt32(out var count) && Valid(count))
                settings = new(enabled.GetBoolean(), count, ModeScope: scope.ValueKind == JsonValueKind.String ? scope.GetString()! : FastOnly);
        }
        catch (Exception e) when (StageCheckpointFiles.StorageError(e)) { return settings; }

        return string.IsNullOrWhiteSpace(modelPath) ? settings : StageCheckpointFiles.WithLastReceipt(dir, modelPath, settings);
    }

    internal static bool Valid(int maxBackups) => maxBackups is >= 1 and <= 50;

    internal static bool Write(string dir, bool enabled, int maxBackups = 10, string modeScope = FastOnly)
    {
        if (!Valid(maxBackups) || !ValidScope(modeScope)) return false;
        try
        {
            DocumentLifecycleStore.RequireNoAliases(Path.Combine(dir, FileName));
            // Old callers and on-disk preferences explicitly promised fast-only. Never expand their consent.
            return modeScope == FastOnly
                ? ModelingModePreference.Store(dir, FileName, new { schemaVersion = 1, enabled, maxBackups })
                : ModelingModePreference.Store(dir, FileName, new { schemaVersion = 1, enabled, maxBackups, modeScope });
        }
        catch (Exception e) when (StageCheckpointFiles.StorageError(e)) { return false; }
    }
}
