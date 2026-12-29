namespace RevitAutoV27;

internal sealed record SideEffectReconciliationResult(
    bool Passed,
    bool NetModelDiffVerified,
    bool SideEffectsVerified,
    long[] UndeclaredDeletedElementIds,
    long[] MissingPrimaryCreatedIds,
    long[] DeclaredDeletedElementIds,
    long[] AdditionalAddedElementIds,
    long[] UnreportedModifiedElementIds,
    string? FailureCode,
    string? FailureReason);

/// <summary>
/// Universal post-commit / pre-assimilate reconciliation between claimed operation receipts
/// and Revit's native DocumentChanged stream. Enforces fail-closed rejection of undeclared
/// cascading deletions and incomplete native evidence before TransactionGroup.Assimilate().
/// </summary>
internal static class SideEffectReconciliationRules
{
    public static SideEffectReconciliationResult Reconcile(
        NativeChangeEvidence evidence,
        IEnumerable<long> primaryCreated,
        IEnumerable<long> primaryChanged,
        IEnumerable<long>? declaredDeleted = null)
    {
        var created = primaryCreated.Distinct().Order().ToArray();
        var changed = primaryChanged.Distinct().Order().ToArray();
        var declared = (declaredDeleted ?? []).Distinct().Order().ToArray();
        var declaredSet = declared.ToHashSet();
        var ephemeralSet = evidence.ObservedThenDeletedElementIds.ToHashSet();
        var internalDerivedSet = evidence.DeletionClassification.InternalDerivedElementIds.ToHashSet();

        var observedAddedSet = evidence.ObservedAddedElementIds.ToHashSet();
        var missingPrimaryCreated = created
            .Where(id => !observedAddedSet.Contains(id) && !ephemeralSet.Contains(id))
            .ToArray();

        // Any observed native deletion that was NOT:
        //  (a) explicitly declared by a deleting operation,
        //  (b) created and retired within this same transaction (ephemeral helper/sketch), or
        //  (c) proven to be Revit's categoryless AutomaticJoinTracker
        // is an undeclared cascade deletion and must fail closed before Assimilate().
        var undeclaredDeleted = evidence.ObservedDeletedElementIds
            .Where(id => !declaredSet.Contains(id) && !ephemeralSet.Contains(id) && !internalDerivedSet.Contains(id))
            .Order()
            .ToArray();

        if (!evidence.CaptureComplete)
        {
            return new(
                Passed: false,
                NetModelDiffVerified: false,
                SideEffectsVerified: false,
                UndeclaredDeletedElementIds: undeclaredDeleted,
                MissingPrimaryCreatedIds: missingPrimaryCreated,
                DeclaredDeletedElementIds: declared,
                AdditionalAddedElementIds: evidence.AdditionalAddedElementIds,
                UnreportedModifiedElementIds: evidence.UnreportedModifiedElementIds,
                FailureCode: "native_change_evidence_incomplete",
                FailureReason: "Native DocumentChanged capture was incomplete, truncated, or had non-sequential revisions; rolling back enclosing TransactionGroup.");
        }

        if (undeclaredDeleted.Length > 0)
        {
            return new(
                Passed: false,
                NetModelDiffVerified: false,
                SideEffectsVerified: false,
                UndeclaredDeletedElementIds: undeclaredDeleted,
                MissingPrimaryCreatedIds: missingPrimaryCreated,
                DeclaredDeletedElementIds: declared,
                AdditionalAddedElementIds: evidence.AdditionalAddedElementIds,
                UnreportedModifiedElementIds: evidence.UnreportedModifiedElementIds,
                FailureCode: "undeclared_cascade_deletion",
                FailureReason: $"Revit deleted {undeclaredDeleted.Length} element(s) outside declared deletion scope ({string.Join(",", undeclaredDeleted.Take(16))}); rolling back enclosing TransactionGroup.");
        }

        if (missingPrimaryCreated.Length > 0)
        {
            return new(
                Passed: false,
                NetModelDiffVerified: false,
                SideEffectsVerified: false,
                UndeclaredDeletedElementIds: [],
                MissingPrimaryCreatedIds: missingPrimaryCreated,
                DeclaredDeletedElementIds: declared,
                AdditionalAddedElementIds: evidence.AdditionalAddedElementIds,
                UnreportedModifiedElementIds: evidence.UnreportedModifiedElementIds,
                FailureCode: "receipt_native_created_mismatch",
                FailureReason: $"Operation receipt claimed created element(s) absent from Revit DocumentChanged ({string.Join(",", missingPrimaryCreated.Take(16))}); rolling back enclosing TransactionGroup.");
        }

        var exactDiff = evidence.AdditionalAddedElementIds.Length == 0 && evidence.UnreportedModifiedElementIds.Length == 0;
        return new(
            Passed: true,
            NetModelDiffVerified: exactDiff,
            SideEffectsVerified: true,
            UndeclaredDeletedElementIds: [],
            MissingPrimaryCreatedIds: [],
            DeclaredDeletedElementIds: declared,
            AdditionalAddedElementIds: evidence.AdditionalAddedElementIds,
            UnreportedModifiedElementIds: evidence.UnreportedModifiedElementIds,
            FailureCode: null,
            FailureReason: null);
    }
}
