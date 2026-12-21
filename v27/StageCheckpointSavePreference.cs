using System.Text.Json;

namespace RevitAutoV27;

internal sealed record StageCheckpointSaveSettings(bool Enabled = false, int MaxBackups = 10,
    string? LastBackupPath = null, DateTimeOffset? LastSavedUtc = null);

internal static class StageCheckpointSavePreference
{
    internal const string FileName = "stage-checkpoint-save.json";

    // The switch is global. The last receipt is private to the active model.
    internal static StageCheckpointSaveSettings Read(string dir, string? modelPath = null)
    {
        var settings = new StageCheckpointSaveSettings();
        try
        {
            DocumentLifecycleStore.RequireNoAliases(Path.Combine(dir, FileName));
            if (ModelingModePreference.ReadJson(dir, FileName) is { } j &&
                j.EnumerateObject().Count() == 3 &&
                j.TryGetProperty("enabled", out var enabled) && enabled.ValueKind is JsonValueKind.True or JsonValueKind.False &&
                j.TryGetProperty("maxBackups", out var limit) && limit.ValueKind == JsonValueKind.Number &&
                limit.TryGetInt32(out var count) && Valid(count))
                settings = new(enabled.GetBoolean(), count);
        }
        catch (Exception e) when (StageCheckpointFiles.StorageError(e)) { return settings; }

        return string.IsNullOrWhiteSpace(modelPath) ? settings : StageCheckpointFiles.WithLastReceipt(dir, modelPath, settings);
    }

    internal static bool Valid(int maxBackups) => maxBackups is >= 1 and <= 50;

    internal static bool Write(string dir, bool enabled, int maxBackups = 10)
    {
        if (!Valid(maxBackups)) return false;
        try
        {
            DocumentLifecycleStore.RequireNoAliases(Path.Combine(dir, FileName));
            return ModelingModePreference.Store(dir, FileName, new { schemaVersion = 1, enabled, maxBackups });
        }
        catch (Exception e) when (StageCheckpointFiles.StorageError(e)) { return false; }
    }
}
