namespace RevitAutoV27;

internal enum FailurePolicyMode
{
    /// <summary>Rejects every Revit failure including any warning (rolls back).</summary>
    StrictZeroWarnings,

    /// <summary>
    /// Rejects DocumentCorruption, Error, FatalIntegrity warnings, and unclassified warnings;
    /// dismisses ONLY explicitly allowlisted benign warnings (built-in catalog or caller-reviewed GUIDs).
    /// </summary>
    GuardedCommit
}

internal enum FailureSeverityKind
{
    None,
    Warning,
    Error,
    DocumentCorruption
}

internal enum FailureDisposition
{
    Continue,
    DismissAllowlisted,
    RollbackCorruption,
    RollbackError,
    RollbackFatalWarning,
    RollbackUnclassifiedWarning
}

internal sealed record FailureObservation(
    Guid FailureDefinitionId,
    string? FailureName,
    string Severity,
    string Disposition,
    long[] FailingElementIds,
    long[] AdditionalElementIds,
    string Description);

internal sealed record FailurePolicyCatalog(
    IReadOnlyDictionary<Guid, string> FatalWarningNames,
    IReadOnlyDictionary<Guid, string> BenignAllowlistNames,
    IReadOnlyDictionary<Guid, string> KnownNames);

internal sealed record FailureDecision(
    FailureDisposition Disposition,
    string? KnownFailureName,
    bool ShouldDeleteWarning,
    bool RequiresRollback);

/// <summary>
/// Pure deterministic adjudication kernel for Revit FailuresAccessor events.
/// Zero RevitAPI dependencies so every branch is directly unit- and fuzz-testable in CoreTests.
/// </summary>
internal static class FailurePolicyRules
{
    public static FailureDecision Decide(
        FailurePolicyMode mode,
        FailureSeverityKind severity,
        Guid failureDefinitionId,
        FailurePolicyCatalog catalog,
        IReadOnlySet<Guid>? explicitAllowedWarningGuids = null)
    {
        catalog.KnownNames.TryGetValue(failureDefinitionId, out var knownName);

        if (severity == FailureSeverityKind.DocumentCorruption)
            return new(FailureDisposition.RollbackCorruption, knownName, ShouldDeleteWarning: false, RequiresRollback: true);

        if (severity == FailureSeverityKind.Error)
            return new(FailureDisposition.RollbackError, knownName, ShouldDeleteWarning: false, RequiresRollback: true);

        if (severity == FailureSeverityKind.None)
            return new(FailureDisposition.Continue, knownName, ShouldDeleteWarning: false, RequiresRollback: false);

        // Warning severity adjudication:
        if (mode == FailurePolicyMode.StrictZeroWarnings)
        {
            var disp = catalog.FatalWarningNames.ContainsKey(failureDefinitionId)
                ? FailureDisposition.RollbackFatalWarning
                : FailureDisposition.RollbackUnclassifiedWarning;
            return new(disp, knownName, ShouldDeleteWarning: false, RequiresRollback: true);
        }

        // GuardedCommit mode:
        // 1. Caller-reviewed explicit GUID override takes precedence only for warnings (never Error/Corruption).
        if (explicitAllowedWarningGuids is not null && explicitAllowedWarningGuids.Contains(failureDefinitionId))
            return new(FailureDisposition.DismissAllowlisted, knownName, ShouldDeleteWarning: true, RequiresRollback: false);

        // 2. Known high-risk silent-corruption warnings ALWAYS roll back.
        if (catalog.FatalWarningNames.TryGetValue(failureDefinitionId, out var fatalName))
            return new(FailureDisposition.RollbackFatalWarning, fatalName, ShouldDeleteWarning: false, RequiresRollback: true);

        // 3. Strictly curated benign informational warnings may be dismissed and recorded.
        if (catalog.BenignAllowlistNames.TryGetValue(failureDefinitionId, out var benignName))
            return new(FailureDisposition.DismissAllowlisted, benignName, ShouldDeleteWarning: true, RequiresRollback: false);

        // 4. Unknown warnings fail closed — zero blind DeleteWarning anywhere.
        return new(FailureDisposition.RollbackUnclassifiedWarning, knownName, ShouldDeleteWarning: false, RequiresRollback: true);
    }

    public static string FormatDisposition(FailureDisposition disposition) => disposition switch
    {
        FailureDisposition.Continue => "continue",
        FailureDisposition.DismissAllowlisted => "dismissed_allowlisted",
        FailureDisposition.RollbackCorruption => "rollback_document_corruption",
        FailureDisposition.RollbackError => "rollback_error",
        FailureDisposition.RollbackFatalWarning => "rollback_fatal_warning",
        FailureDisposition.RollbackUnclassifiedWarning => "rollback_unclassified_warning",
        _ => "rollback_unknown"
    };
}
