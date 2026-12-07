namespace RevitAutoV27;

// The host and collectible core use the same atomic local preference, not static cross-ALC state.
internal static class HotReloadPreference
{
    internal const string FileName = "hot-reload.enabled";
    internal static bool HostAvailable { get; set; }

    internal static bool Read(string directory)
    {
        var path = Path.Combine(directory, FileName);
        try { return File.ReadAllText(path).Trim() == "true"; }
        catch (FileNotFoundException) { return true; } // preserves explicit opt-in via hot host installation
        catch (DirectoryNotFoundException) { return true; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    internal static bool Write(string directory, bool enabled)
    {
        var temporary = Path.Combine(directory, ".hot-reload-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            Directory.CreateDirectory(directory);
            File.WriteAllText(temporary, enabled ? "true" : "false");
            File.Move(temporary, Path.Combine(directory, FileName), overwrite: true);
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
        finally
        {
            try { File.Delete(temporary); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
