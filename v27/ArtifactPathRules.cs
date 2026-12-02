using System.Text.RegularExpressions;

namespace RevitAutoV27;

internal static class ArtifactPathRules
{
    public static string RequireAbsoluteLocalPath(string raw, Func<string, BridgeException> invalid)
    {
        if ((raw.Length >= 2 && raw[0] is ('\\' or '/') && raw[1] is ('\\' or '/')) || !Path.IsPathFullyQualified(raw))
            throw invalid("Artifact output requires a fully qualified local path.");
        var root = Path.GetPathRoot(raw)!;
        if (raw[root.Length..].Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries).Any(UnsafeSegment))
            throw invalid("Artifact output contains an unsafe path segment.");
        return raw;
    }

    public static string RequireExportDirectory(string packageRoot, string outputDirectory, Func<string, BridgeException> invalid)
    {
        var exportRoot = Path.GetFullPath(Path.Combine(packageRoot, "exports"));
        var target = Path.GetFullPath(outputDirectory);
        var relative = Path.GetRelativePath(exportRoot, target);
        if (relative == ".." || relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal)
            || Path.IsPathRooted(relative))
            throw invalid("Artifact output must stay inside the package exports directory.");
        var drive = new DriveInfo(Path.GetPathRoot(target)!);
        if (drive.DriveType is DriveType.Network or DriveType.Unknown or DriveType.NoRootDirectory)
            throw invalid("Artifact output requires a local filesystem.");
        if (!Directory.Exists(target)) throw invalid("Artifact output directory must already exist.");
        try { FamilyLibraryRules.EnsurePlainPath(target); }
        catch (BridgeException) { throw invalid("Artifact output directories cannot contain links or junctions."); }
        return target;
    }

    public static bool UnsafeSegment(string segment) =>
        segment.EndsWith('.') || segment.EndsWith(' ') || segment.Any(char.IsControl)
        || segment.IndexOfAny(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) >= 0
        || Regex.IsMatch(segment, @"^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
}
