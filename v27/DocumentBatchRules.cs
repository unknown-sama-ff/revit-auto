using System.Text.Json;

namespace RevitAutoV27;

internal static class DocumentBatchRules
{
    public const string Feature = "document-batch-v1";
    public const int MaxModels = 100;

    private static readonly HashSet<string> AllowedReads = new(StringComparer.Ordinal)
    {
        "document_info",
        "counts",
        "warnings",
        "health_summary"
    };

    public sealed record BatchAssumption(string Flag, string What, string Why, string Override);

    public sealed record BatchModelRequest(
        string FilePath,
        string NormalizedPathKey,
        bool? ExplicitDetach,
        string? ExpectedVersion,
        string[] Reads,
        string CloseMode);

    public sealed record BatchRequest(
        BatchModelRequest[] Models,
        bool DryRun,
        int? UiBudgetMs);

    private static bool IsWindowsDriveAbsolutePath(string path) =>
        path.Length >= 3
        && char.IsAsciiLetter(path[0])
        && path[1] == ':'
        && (path[2] == '\\' || path[2] == '/');

    private static bool IsAbsoluteLocalPath(string path) =>
        IsWindowsDriveAbsolutePath(path) || (!OperatingSystem.IsWindows() && Path.IsPathFullyQualified(path));

    public static string NormalizePathKey(string filePath)
    {
        var trimmed = filePath.Trim();
        if (!OperatingSystem.IsWindows() && IsWindowsDriveAbsolutePath(trimmed))
        {
            var drive = char.ToLowerInvariant(trimmed[0]);
            var rest = trimmed[2..].Replace('\\', '/');
            var segments = new Stack<string>();
            foreach (var seg in rest.Split('/', StringSplitOptions.RemoveEmptyEntries))
            {
                if (seg == ".") continue;
                if (seg == "..") { if (segments.Count > 0) segments.Pop(); continue; }
                segments.Push(seg);
            }
            var parts = segments.Reverse().ToArray();
            return parts.Length == 0
                ? $"{drive}:\\"
                : $"{drive}:\\{string.Join('\\', parts).ToLowerInvariant()}";
        }

        var full = Path.GetFullPath(trimmed);
        return full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToLowerInvariant();
    }

    public static BatchRequest Parse(JsonElement parameters)
    {
        if (parameters.ValueKind != JsonValueKind.Object)
            throw new BridgeException("invalid_document_batch", "Document batch parameters must be an object.");

        if (!parameters.TryGetProperty("models", out var modelsProp) || modelsProp.ValueKind != JsonValueKind.Array)
            throw new BridgeException("invalid_document_batch", "models must be an array of 1..100 local .rvt entries.");

        var dryRun = !parameters.TryGetProperty("dryRun", out var dryProp) || dryProp.ValueKind != JsonValueKind.False;
        int? uiBudgetMs = null;
        if (parameters.TryGetProperty("uiBudgetMs", out var budgetProp) && budgetProp.ValueKind != JsonValueKind.Null)
        {
            if (budgetProp.ValueKind != JsonValueKind.Number || !budgetProp.TryGetInt32(out var b) || b < 1000 || b > 600_000)
                throw new BridgeException("invalid_document_batch", "uiBudgetMs must be an integer in [1000, 600000].");
            uiBudgetMs = b;
        }

        var items = new List<BatchModelRequest>();
        var seenPaths = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in modelsProp.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
                throw new BridgeException("invalid_document_batch", "Each model entry must be an object.");

            var filePath = JsonDefaults.String(item, "filePath")?.Trim();
            if (string.IsNullOrWhiteSpace(filePath))
                throw new BridgeException("invalid_document_batch", "Each model entry requires a non-empty local filePath.");

            if (filePath.StartsWith(@"\\", StringComparison.Ordinal) || filePath.StartsWith("//", StringComparison.Ordinal))
                throw new BridgeException("invalid_document_batch", $"Network/UNC paths are not allowed in document batch: '{filePath}'.");

            if (!IsAbsoluteLocalPath(filePath))
                throw new BridgeException("invalid_document_batch", $"filePath must be an absolute local path: '{filePath}'.");

            if (!filePath.EndsWith(".rvt", StringComparison.OrdinalIgnoreCase))
                throw new BridgeException("invalid_document_batch", $"Document batch supports .rvt files only: '{filePath}'.");

            var key = NormalizePathKey(filePath);
            if (!seenPaths.Add(key))
                throw new BridgeException("invalid_document_batch", $"Duplicate filePath in batch: '{filePath}'.");

            bool? explicitDetach = null;
            if (item.TryGetProperty("detach", out var detProp) && detProp.ValueKind != JsonValueKind.Null)
            {
                if (detProp.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    throw new BridgeException("invalid_document_batch", "detach must be a boolean.");
                explicitDetach = detProp.GetBoolean();
            }

            var expectedVersion = JsonDefaults.String(item, "expectedVersion");

            var reads = new List<string>();
            if (item.TryGetProperty("reads", out var readsProp) && readsProp.ValueKind != JsonValueKind.Null)
            {
                if (readsProp.ValueKind != JsonValueKind.Array)
                    throw new BridgeException("invalid_document_batch", "reads must be an array of supported read-only inspection names.");
                foreach (var r in readsProp.EnumerateArray())
                {
                    if (r.ValueKind != JsonValueKind.String || !AllowedReads.Contains(r.GetString()!))
                        throw new BridgeException("invalid_document_batch", $"Unsupported read inspection '{r}'. Allowed: {string.Join(", ", AllowedReads)}.");
                    var name = r.GetString()!;
                    if (!reads.Contains(name, StringComparer.Ordinal)) reads.Add(name);
                }
            }
            if (reads.Count == 0) reads.Add("document_info");

            var closeMode = JsonDefaults.String(item, "close") ?? "discard";
            if (closeMode != "discard")
                throw new BridgeException("invalid_document_batch", "Read-only document batch requires close='discard' so source files are never overwritten.");

            items.Add(new BatchModelRequest(filePath.Trim(), key, explicitDetach, expectedVersion, reads.ToArray(), closeMode));
        }

        if (items.Count is 0 or > MaxModels)
            throw new BridgeException("invalid_document_batch", $"models must contain between 1 and {MaxModels} entries.");

        return new BatchRequest(items.ToArray(), dryRun, uiBudgetMs);
    }

    public static (bool ShouldDetach, BatchAssumption[] Assumptions, string? RejectionReason) DecideOpenPolicy(
        BatchModelRequest req,
        bool isWorkshared,
        bool isAlreadyOpen,
        string? observedFormatVersion)
    {
        if (isAlreadyOpen)
            return (false, [], "document_already_open");

        if (!string.IsNullOrWhiteSpace(req.ExpectedVersion)
            && !string.IsNullOrWhiteSpace(observedFormatVersion)
            && !observedFormatVersion.Contains(req.ExpectedVersion, StringComparison.OrdinalIgnoreCase))
        {
            return (false, [], $"version_mismatch:expected={req.ExpectedVersion},actual={observedFormatVersion}");
        }

        var assumptions = new List<BatchAssumption>();
        if (isWorkshared)
        {
            if (req.ExplicitDetach == false)
                return (false, [], "workshared_requires_detach");
            if (req.ExplicitDetach is null)
            {
                assumptions.Add(new BatchAssumption(
                    "ASSUMPTION",
                    "Opened workshared model with detach=true.",
                    "Closed-document batch never attaches to or borrows from a central model.",
                    "Pass detach: true explicitly to silence this assumption."));
            }
            return (true, assumptions.ToArray(), null);
        }

        return (req.ExplicitDetach ?? false, assumptions.ToArray(), null);
    }
}
