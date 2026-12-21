using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace RevitAutoV27;

internal sealed record ModalDialogPolicySettings(
    bool ConfiguredAutoCloseSaveReminder = true,
    bool ConfiguredAutoCloseExternalToolFailure = false,
    string ConfigStatus = "default",
    bool AllDisabledByEnvironment = false,
    bool SaveReminderDisabledByEnvironment = false,
    bool ExternalToolFailureDisabledByEnvironment = false)
{
    private bool Allowed => ConfigStatus is "default" or "loaded" && !AllDisabledByEnvironment;
    public bool AutoCloseSaveReminder =>
        Allowed && ConfiguredAutoCloseSaveReminder && !SaveReminderDisabledByEnvironment;
    public bool AutoCloseExternalToolFailure =>
        Allowed && ConfiguredAutoCloseExternalToolFailure && !ExternalToolFailureDisabledByEnvironment;
}

internal static class ModalDialogPolicyPreference
{
    internal const string FileName = "modal-dialog-policy.json";
    internal static readonly ModalDialogPolicySettings Invalid = new(false, false, "invalid_fail_closed");

    internal static ModalDialogPolicySettings Read(string dir) => Read(dir, Environment.GetEnvironmentVariable);

    // Never persist environment overrides. Removing a process restriction restores
    // the user's choices, and setting an environment variable cannot opt anyone in.
    internal static ModalDialogPolicySettings Read(string dir, Func<string,string?> environment)
    {
        static bool Off(string? value) => value?.Trim().ToLowerInvariant() is "false" or "0";
        try
        {
            var all = Off(environment("REVIT_AUTO_CLOSE_DIALOGS"));
            var settings = ReadDisk(dir);
            return settings with
            {
                AllDisabledByEnvironment = all,
                SaveReminderDisabledByEnvironment = all || Off(environment("REVIT_AUTO_CLOSE_SAVE_REMINDER")),
                ExternalToolFailureDisabledByEnvironment = all || Off(environment("REVIT_AUTO_CLOSE_EXTERNAL_TOOL_FAILURE"))
            };
        }
        catch (Exception e) when (StageCheckpointFiles.StorageError(e)) { return Invalid; }
    }

    private static ModalDialogPolicySettings ReadDisk(string dir)
    {
        if (!HasRegularFile(dir)) return new();
        if (ModelingModePreference.ReadJson(dir, FileName) is not { } json ||
            json.EnumerateObject().Count() != 3 ||
            !json.TryGetProperty("autoCloseSaveReminder", out var save) ||
            save.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
            !json.TryGetProperty("autoCloseExternalToolFailure", out var external) ||
            external.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            return Invalid;
        return new(save.GetBoolean(), external.GetBoolean(), "loaded");
    }

    internal static bool Write(string dir, bool autoCloseSaveReminder, bool autoCloseExternalToolFailure)
    {
        try
        {
            HasRegularFile(dir); // Also vet a not-yet-created target and its parent chain.
            return ModelingModePreference.Store(dir, FileName, new
                { schemaVersion = 1, autoCloseSaveReminder, autoCloseExternalToolFailure });
        }
        catch (Exception e) when (StageCheckpointFiles.StorageError(e)) { return false; }
    }

    // Missing file => defaults. Inaccessible file, broken link, directory or
    // malformed preferences must NOT be indistinguishable from first launch.
    private static bool HasRegularFile(string dir)
    {
        if (string.IsNullOrWhiteSpace(dir) || !Path.IsPathFullyQualified(dir) ||
            dir.StartsWith('\\') || dir.StartsWith("//", StringComparison.Ordinal) ||
            dir.Split('/', '\\').Any(p => p is "." or ".."))
            throw new IOException("modal_policy_invalid_path");
        var path = Path.Combine(dir, FileName);
        DocumentLifecycleStore.RequireNoAliases(path);
        var file = new FileInfo(path);
        for (var d = file.Directory; d is not null; d = d.Parent)
            if (d.LinkTarget is not null || File.Exists(d.FullName)) throw new IOException("modal_policy_invalid_parent");
        if (file.LinkTarget is not null) throw new IOException("modal_policy_link");
        FileAttributes attrs;
        try { attrs = File.GetAttributes(path); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) != 0)
            throw new IOException("modal_policy_not_regular");
        if (OperatingSystem.IsWindows())
        {
            using var handle = File.OpenHandle(path);
            if (!GetFileInformationByHandle(handle, out var info) || info.Links != 1)
                throw new IOException("modal_policy_file_alias");
        }
        return true;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfoNative
    {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
    }

    [DllImport("kernel32.dll")]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoNative info);
}
