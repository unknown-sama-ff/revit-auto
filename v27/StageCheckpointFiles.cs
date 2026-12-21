using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace RevitAutoV27;

internal sealed class StageCheckpointBackup(
    string modelPath, string backupPath, long bytes, string sha256, string stageId,
    DateTimeOffset createdUtc, FileStream lease) : IDisposable
{
    internal string ModelPath { get; } = modelPath;
    internal string BackupPath { get; } = backupPath;
    internal long Bytes { get; } = bytes;
    internal string Sha256 { get; } = sha256;
    internal string StageId { get; } = stageId;
    internal DateTimeOffset CreatedUtc { get; } = createdUtc;
    internal FileStream Lease { get; } = lease;
    public void Dispose() => Lease.Dispose();
}

internal sealed record StageCheckpointCleanup(bool MetadataWritten, int Removed, int Preserved, string? Warning);

internal static class StageCheckpointFiles
{
    private sealed record Entry(string StageId, DateTimeOffset CreatedUtc, DateTimeOffset SavedUtc,
        long Bytes, string Sha256, long LastWriteTicks, string FileId);

    internal static bool ValidStageId(string? id) =>
        id is { Length: > 0 and <= 48 } && id.All(c => char.IsLetterOrDigit(c) || c is '-' or '_');

    internal static bool StorageError(Exception e) =>
        e is IOException or UnauthorizedAccessException or BridgeException or ArgumentException or
            InvalidOperationException or NotSupportedException or JsonException or System.Security.SecurityException;

    private static string ModelPath(string path)
    {
        if (string.IsNullOrWhiteSpace(path) || !Path.IsPathFullyQualified(path) ||
            path.StartsWith('\\') || path.StartsWith("//", StringComparison.Ordinal) ||
            path.Split('/', '\\').Any(p => p is "." or "..") ||
            !string.Equals(Path.GetExtension(path), ".rvt", StringComparison.OrdinalIgnoreCase))
            throw new IOException("checkpoint_local_rvt_required");
        var full = Path.GetFullPath(path);
        var root = Path.GetPathRoot(full)!;
        if (full[root.Length..].Contains(':') || (OperatingSystem.IsWindows() && new DriveInfo(root).DriveType != DriveType.Fixed))
            throw new IOException("checkpoint_local_rvt_required");
        DocumentLifecycleStore.RequireNoAliases(full);
        return full;
    }

    private static string BackupName(string model, string stageId, DateTimeOffset createdUtc)
    {
        if (!ValidStageId(stageId)) throw new ArgumentException("checkpoint_invalid_stage");
        var timestamp = createdUtc.UtcDateTime.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
        return Path.Combine(Path.GetDirectoryName(model)!, "_checkpoints",
            $"{Path.GetFileNameWithoutExtension(model)}-{stageId}-{timestamp}.rvt");
    }

    private static string Digest(Stream stream) => Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();

    // Never lock a live Revit source for writing. Lock only the independently
    // verified copy through the native save and post-save receipt.
    internal static StageCheckpointBackup CreateVerified(string modelPath, string stageId, DateTimeOffset utcNow)
    {
        var model = ModelPath(modelPath);
        var target = BackupName(model, stageId, utcNow);
        var folder = Path.GetDirectoryName(target)!;
        var sourceInfo = new FileInfo(model);
        if (!sourceInfo.Exists || sourceInfo.IsReadOnly || sourceInfo.Length <= 0)
            throw new IOException("checkpoint_source_unavailable");
        DocumentLifecycleStore.RequireNoAliases(target);
        Directory.CreateDirectory(folder);
        DocumentLifecycleStore.RequireNoAliases(folder);
        using var source = new FileStream(model, FileMode.Open, FileAccess.Read, DocumentLifecycleRules.ModelReadSharing);
        var bytes = sourceInfo.Length;
        var hash = Digest(source);
        source.Position = 0;
        var temporary = Path.Combine(folder, $".checkpoint-{Guid.NewGuid():N}.tmp");
        using (var output = new FileStream(temporary, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
        {
            try
            {
                source.CopyTo(output);
                output.Flush(flushToDisk: true);
                output.Position = 0;
                if (output.Length != bytes || Digest(output) != hash)
                    throw new IOException("checkpoint_copy_mismatch");
            }
            catch
            {
                output.Dispose();
                File.Delete(temporary);
                throw;
            }
        }
        try
        {
            DocumentLifecycleStore.RequireNoAliases(target);
            File.Move(temporary, target, overwrite: false);
        }
        catch
        {
            File.Delete(temporary);
            throw;
        }

        DocumentLifecycleStore.RequireNoAliases(target);
        var lease = File.OpenRead(target);
        try
        {
            if (lease.Length != bytes || Digest(lease) != hash)
                throw new IOException("checkpoint_verification_failed");
            return new(model, target, bytes, hash, stageId, utcNow.ToUniversalTime(), lease);
        }
        catch { lease.Dispose(); throw; }
    }

    internal static bool SourceStillMatches(StageCheckpointBackup backup)
    {
        try
        {
            DocumentLifecycleStore.RequireNoAliases(backup.BackupPath);
            if (!backup.Lease.CanRead || !File.Exists(backup.BackupPath)) return false;
            var model = ModelPath(backup.ModelPath);
            using var source = new FileStream(model, FileMode.Open, FileAccess.Read, DocumentLifecycleRules.ModelReadSharing);
            return !new FileInfo(model).IsReadOnly && source.Length == backup.Bytes &&
                Digest(source) == backup.Sha256 && source.Length == backup.Bytes;
        }
        catch (Exception e) when (StorageError(e)) { return false; }
    }

    // Ownership is recorded in private runtime storage, never inferred from
    // project filenames, nearby sidecars or a directory wildcard.
    private static string Key(string model) => DocumentLifecycleStore.Sha(
        Encoding.UTF8.GetBytes(OperatingSystem.IsWindows() ? model.ToUpperInvariant() : model));

    private static string Journal(string model) => $"stage-checkpoints-{Key(model)}.json";

    private static Entry[] ReadEntries(string dir, string model)
    {
        var path = Path.Combine(dir, Journal(model));
        DocumentLifecycleStore.RequireNoAliases(path);
        if (!File.Exists(path)) return [];
        var json = DocumentLifecycleStore.ReadJson(path, budget: 65536);
        if (!json.TryGetProperty("schemaVersion", out var v) || !v.TryGetInt32(out var version) || version != 1 ||
            !json.TryGetProperty("modelKey", out var k) || k.GetString() != Key(model) ||
            !json.TryGetProperty("entries", out var list) || list.GetArrayLength() is < 1 or > 50 ||
            list.Deserialize<Entry[]>() is not { } entries ||
            entries.Any(e => e is null || !ValidStageId(e.StageId) || e.CreatedUtc == default ||
                e.SavedUtc == default || e.Bytes <= 0 || e.Sha256 is not { Length: 64 } || string.IsNullOrEmpty(e.FileId)) ||
            entries.Select(e => BackupName(model, e.StageId, e.CreatedUtc)).Distinct(StringComparer.OrdinalIgnoreCase).Count() != entries.Length)
            throw new IOException("checkpoint_journal_invalid");
        return entries;
    }

    internal static StageCheckpointSaveSettings WithLastReceipt(string dir, string modelPath, StageCheckpointSaveSettings settings)
    {
        try
        {
            var model = ModelPath(modelPath);
            if (ReadEntries(dir, model).FirstOrDefault() is not { } last) return settings;
            var target = BackupName(model, last.StageId, last.CreatedUtc);
            DocumentLifecycleStore.RequireNoAliases(target);
            return settings with { LastBackupPath = target, LastSavedUtc = last.SavedUtc };
        }
        catch (Exception e) when (StorageError(e)) { return settings; }
    }

    // Call only after confirmed native readback. A metadata or retention
    // problem is a post-save warning, never a reason to retry Document.Save.
    internal static StageCheckpointCleanup RecordAndPrune(string runtimeDirectory, StageCheckpointBackup backup,
        int maxBackups, DateTimeOffset savedUtc)
    {
        Entry[] expired;
        try
        {
            var model = ModelPath(backup.ModelPath);
            if (!StageCheckpointSavePreference.Valid(maxBackups) ||
                backup.BackupPath != BackupName(model, backup.StageId, backup.CreatedUtc))
                throw new IOException("checkpoint_retention_invalid");
            var old = ReadEntries(runtimeDirectory, model);
            var path = backup.BackupPath;
            DocumentLifecycleStore.RequireNoAliases(path);
            var current = new Entry(backup.StageId, backup.CreatedUtc, savedUtc.ToUniversalTime(), backup.Bytes,
                backup.Sha256, File.GetLastWriteTimeUtc(path).Ticks, Identity(backup.Lease, path));
            var entries = old.Where(e => !string.Equals(BackupName(model, e.StageId, e.CreatedUtc), path, StringComparison.OrdinalIgnoreCase))
                .Prepend(current).ToArray();
            expired = entries.Skip(maxBackups).ToArray();
            if (!ModelingModePreference.Store(runtimeDirectory, Journal(model),
                new { schemaVersion = 1, modelKey = Key(model), entries = entries.Take(maxBackups).ToArray() }))
                throw new IOException("checkpoint_receipt_not_written");
        }
        catch (Exception e) when (StorageError(e)) { return new(false, 0, 0, "checkpoint_receipt_not_written"); }

        int removed = 0, preserved = 0;
        foreach (var entry in expired)
        {
            try
            {
                var path = BackupName(backup.ModelPath, entry.StageId, entry.CreatedUtc);
                DocumentLifecycleStore.RequireNoAliases(path);
                if (!File.Exists(path)) continue;
                if (RemoveOwned(path, entry)) removed++;
                else preserved++;
            }
            catch (Exception e) when (StorageError(e)) { preserved++; }
        }
        return new(true, removed, preserved, preserved == 0 ? null : "checkpoint_retention_preserved");
    }

    private static string Identity(FileStream stream, string path)
    {
        if (!OperatingSystem.IsWindows()) return File.GetCreationTimeUtc(path).Ticks.ToString(CultureInfo.InvariantCulture);
        if (!GetFileInformationByHandle(stream.SafeFileHandle, out var info) || info.Links != 1 ||
            (info.Attributes & (uint)FileAttributes.ReparsePoint) != 0)
            throw new IOException("checkpoint_file_identity_unknown");
        return $"{info.Volume:x8}:{info.IdHigh:x8}{info.IdLow:x8}";
    }

    private static bool RemoveOwned(string path, Entry entry)
    {
        bool Matches(FileStream file) => file.Length == entry.Bytes && Identity(file, path) == entry.FileId &&
            File.GetLastWriteTimeUtc(path).Ticks == entry.LastWriteTicks && Digest(file) == entry.Sha256;

        if (!OperatingSystem.IsWindows()) // portable offline harness
        {
            using (var file = File.OpenRead(path))
                if (!Matches(file)) return false;
            File.Delete(path);
            return true;
        }

        // On Windows verify and mark the *same* exclusive handle for deletion.
        // A path swap between the hash check and deletion cannot target a user's copy.
        const uint readAndDelete = 0x80000000 | 0x00010000, openExisting = 3, openReparsePoint = 0x00200000;
        using var handle = CreateFileW(path, readAndDelete, 0, IntPtr.Zero, openExisting, openReparsePoint, IntPtr.Zero);
        if (handle.IsInvalid) return false;
        using var input = new FileStream(handle, FileAccess.Read);
        if (!Matches(input)) return false;
        const int fileDispositionInfo = 4;
        byte delete = 1;
        return SetFileInformationByHandle(handle, fileDispositionInfo, ref delete, 1);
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

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security,
        uint mode, uint flags, IntPtr template);

    [DllImport("kernel32.dll")]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref byte value, uint size);
}
