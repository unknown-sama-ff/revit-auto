using Autodesk.Revit.DB;

namespace RevitAutoV27;

/// <summary>
/// Single unified IFailuresPreprocessor and transaction runner for the entire Revit add-in.
/// Replaces all 11 scattered IFailuresPreprocessor implementations and eliminates blind DeleteWarning.
/// BuiltInFailures GUIDs are resolved lazily inside a Lazy&lt;FailurePolicyCatalog&gt; to guarantee
/// zero static-initializer (.cctor) crashes across Revit versions (AL-008).
/// </summary>
internal sealed class UnifiedFailureKernel : IFailuresPreprocessor
{
    private static readonly Lazy<FailurePolicyCatalog> Catalog = new(BuildNativeCatalog);

    private readonly FailurePolicyMode mode;
    private readonly IReadOnlySet<Guid>? explicitAllowedWarningGuids;
    private readonly List<FailureObservation> observations = [];
    private readonly List<string> messages = [];
    private readonly HashSet<string> distinctWarningKeys = new(StringComparer.Ordinal);
    private bool warningObservationFailed;

    public UnifiedFailureKernel(
        FailurePolicyMode mode = FailurePolicyMode.StrictZeroWarnings,
        IReadOnlySet<Guid>? explicitAllowedWarningGuids = null)
    {
        this.mode = mode;
        this.explicitAllowedWarningGuids = explicitAllowedWarningGuids;
    }

    public IReadOnlyList<FailureObservation> Observations => observations;
    public List<string> Messages => messages;
    public bool DocumentCorrupted { get; private set; }
    public bool Rejected { get; private set; }
    public int ObservedWarningCount => distinctWarningKeys.Count;
    public string WarningCount => warningObservationFailed ? "未知" : distinctWarningKeys.Count.ToString();

    public object Summary() => new
    {
        policyMode = mode.ToString(),
        documentCorrupted = DocumentCorrupted,
        rejected = Rejected,
        observationCount = observations.Count,
        dismissedAllowlistedCount = observations.Count(o => o.Disposition == "dismissed_allowlisted"),
        rejectedCount = observations.Count(o => o.Disposition.StartsWith("rollback_", StringComparison.Ordinal)),
        observations = observations.Take(64).ToArray(),
        truncated = observations.Count > 64
    };

    public FailureProcessingResult PreprocessFailures(FailuresAccessor accessor)
    {
        var failures = accessor.GetFailureMessages();
        if (failures.Count == 0) return FailureProcessingResult.Continue;

        var catalog = Catalog.Value;
        var shouldRollback = false;
        var toDismiss = new List<FailureMessageAccessor>();

        foreach (var failure in failures)
        {
            var nativeSeverity = failure.GetSeverity();
            var severity = nativeSeverity switch
            {
                FailureSeverity.DocumentCorruption => FailureSeverityKind.DocumentCorruption,
                FailureSeverity.Error => FailureSeverityKind.Error,
                FailureSeverity.Warning => FailureSeverityKind.Warning,
                _ => FailureSeverityKind.None
            };
            DocumentCorrupted |= severity == FailureSeverityKind.DocumentCorruption;

            var defId = failure.GetFailureDefinitionId().Guid;
            var description = failure.GetDescriptionText() ?? string.Empty;
            messages.Add(description);

            long[] failingIds = [];
            long[] additionalIds = [];
            try
            {
                failingIds = failure.GetFailingElementIds().Select(id => id.Value).Order().ToArray();
                additionalIds = failure.GetAdditionalElementIds().Select(id => id.Value).Order().ToArray();
                if (severity == FailureSeverityKind.Warning)
                    distinctWarningKeys.Add(defId + "|" + string.Join(",", failingIds));
            }
            catch (Exception)
            {
                warningObservationFailed = true;
            }

            var decision = FailurePolicyRules.Decide(mode, severity, defId, catalog, explicitAllowedWarningGuids);
            observations.Add(new FailureObservation(
                defId,
                decision.KnownFailureName,
                nativeSeverity.ToString(),
                FailurePolicyRules.FormatDisposition(decision.Disposition),
                failingIds,
                additionalIds,
                description));

            if (decision.RequiresRollback)
                shouldRollback = true;
            else if (decision.ShouldDeleteWarning)
                toDismiss.Add(failure);
        }

        if (shouldRollback)
        {
            Rejected = true;
            return FailureProcessingResult.ProceedWithRollBack;
        }

        // Only explicitly allowlisted benign warnings reach DeleteWarning; never blind.
        foreach (var dismissable in toDismiss)
            accessor.DeleteWarning(dismissable);

        return FailureProcessingResult.Continue;
    }

    private static FailurePolicyCatalog BuildNativeCatalog()
    {
        var fatal = new Dictionary<Guid, string>();
        var benign = new Dictionary<Guid, string>();
        var known = new Dictionary<Guid, string>();

        void AddFatal(string name, Func<FailureDefinitionId> getter)
        {
            try
            {
                var id = getter().Guid;
                fatal[id] = name;
                known[id] = name;
            }
            catch { /* Guard against point-release failure definition differences. */ }
        }

        void AddBenign(string name, Func<FailureDefinitionId> getter)
        {
            try
            {
                var id = getter().Guid;
                benign[id] = name;
                known[id] = name;
            }
            catch { /* Guard against point-release failure definition differences. */ }
        }

        // Fatal silent-corruption warnings verified across Revit 2025 & Revit 2027 binaries
        AddFatal("OverlapFailures.WallsOverlap", () => BuiltInFailures.OverlapFailures.WallsOverlap);
        AddFatal("OverlapFailures.FloorsOverlap", () => BuiltInFailures.OverlapFailures.FloorsOverlap);
        AddFatal("OverlapFailures.LevelsOverlap", () => BuiltInFailures.OverlapFailures.LevelsOverlap);
        AddFatal("OverlapFailures.DuplicateInstances", () => BuiltInFailures.OverlapFailures.DuplicateInstances);
        AddFatal("OverlapFailures.DuplicateRebar", () => BuiltInFailures.OverlapFailures.DuplicateRebar);
        AddFatal("OverlapFailures.DuplicateFabricSheet", () => BuiltInFailures.OverlapFailures.DuplicateFabricSheet);
        AddFatal("OverlapFailures.ToposolidOverlap", () => BuiltInFailures.OverlapFailures.ToposolidOverlap);
        AddFatal("OverlapFailures.ToposolidFloorOverlap", () => BuiltInFailures.OverlapFailures.ToposolidFloorOverlap);
        AddFatal("OverlapFailures.CurvesOverlap", () => BuiltInFailures.OverlapFailures.CurvesOverlap);
        AddFatal("OverlapFailures.RoomSeparationLinesOverlap", () => BuiltInFailures.OverlapFailures.RoomSeparationLinesOverlap);
        AddFatal("OverlapFailures.AreaBoundaryLinesOverlap", () => BuiltInFailures.OverlapFailures.AreaBoundaryLinesOverlap);

        AddFatal("InaccurateFailures.InaccurateWall", () => BuiltInFailures.InaccurateFailures.InaccurateWall);
        AddFatal("InaccurateFailures.InaccurateBeamOrBrace", () => BuiltInFailures.InaccurateFailures.InaccurateBeamOrBrace);
        AddFatal("InaccurateFailures.InaccurateGrid", () => BuiltInFailures.InaccurateFailures.InaccurateGrid);
        AddFatal("InaccurateFailures.InaccurateLevel", () => BuiltInFailures.InaccurateFailures.InaccurateLevel);
        AddFatal("InaccurateFailures.InaccurateSketchLine", () => BuiltInFailures.InaccurateFailures.InaccurateSketchLine);
        AddFatal("InaccurateFailures.InaccurateLine", () => BuiltInFailures.InaccurateFailures.InaccurateLine);
        AddFatal("InaccurateFailures.InaccurateRefPlane", () => BuiltInFailures.InaccurateFailures.InaccurateRefPlane);
        AddFatal("InaccurateFailures.InaccurateCurveBasedFamily", () => BuiltInFailures.InaccurateFailures.InaccurateCurveBasedFamily);
        AddFatal("InaccurateFailures.InaccurateRoomSeparation", () => BuiltInFailures.InaccurateFailures.InaccurateRoomSeparation);

        AddFatal("RoomFailures.RoomNotEnclosed", () => BuiltInFailures.RoomFailures.RoomNotEnclosed);
        AddFatal("RoomFailures.RoomsInSameRegion", () => BuiltInFailures.RoomFailures.RoomsInSameRegion);
        AddFatal("RoomFailures.CannotMakeRoomsGeometry", () => BuiltInFailures.RoomFailures.CannotMakeRoomsGeometry);

        AddFatal("CutFailures.CannotCutGeometry", () => BuiltInFailures.CutFailures.CannotCutGeometry);
        AddFatal("CutFailures.CannotCutGeometryWarn", () => BuiltInFailures.CutFailures.CannotCutGeometryWarn);
        AddFatal("CutFailures.CannotCutJoinedElement", () => BuiltInFailures.CutFailures.CannotCutJoinedElement);
        AddFatal("CutFailures.CannotCutInstanceOutWarn", () => BuiltInFailures.CutFailures.CannotCutInstanceOutWarn);
        AddFatal("CutFailures.InstanceNotCuttingAnything", () => BuiltInFailures.CutFailures.InstanceNotCuttingAnything);
        AddFatal("CutFailures.HostCutoutForInsertionFailure", () => BuiltInFailures.CutFailures.HostCutoutForInsertionFailure);
        AddFatal("WallFailures.WallCutoutForInsertionFailure", () => BuiltInFailures.WallFailures.WallCutoutForInsertionFailure);

        AddFatal("JoinElementsFailures.CannotKeepJoined", () => BuiltInFailures.JoinElementsFailures.CannotKeepJoined);
        AddFatal("JoinElementsFailures.CannotCutJoinedGeometry", () => BuiltInFailures.JoinElementsFailures.CannotCutJoinedGeometry);
        AddFatal("JoinElementsFailures.CannotJoinElementsWarn", () => BuiltInFailures.JoinElementsFailures.CannotJoinElementsWarn);
        AddFatal("JoinElementsFailures.CannotJoinElementsStructural", () => BuiltInFailures.JoinElementsFailures.CannotJoinElementsStructural);
        AddFatal("JoinElementsFailures.JoiningDisjoint", () => BuiltInFailures.JoinElementsFailures.JoiningDisjoint);
        AddFatal("JoinElementsFailures.JoiningDisjointWarn", () => BuiltInFailures.JoinElementsFailures.JoiningDisjointWarn);

        AddFatal("AutoJoinFailures.DesignOptionAndWorksetViolation", () => BuiltInFailures.AutoJoinFailures.DesignOptionAndWorksetViolation);
        AddFatal("AutoJoinFailures.DesignOptionCannotReference", () => BuiltInFailures.AutoJoinFailures.DesignOptionCannotReference);
        AddFatal("AutoJoinFailures.WorksetJoinWarn", () => BuiltInFailures.AutoJoinFailures.WorksetJoinWarn);
        AddFatal("GroupFailures.AllElementsRemovedFromGroup", () => BuiltInFailures.GroupFailures.AllElementsRemovedFromGroup);
        AddFatal("GroupFailures.AtomViolationWhenMultiPlacedInstances", () => BuiltInFailures.GroupFailures.AtomViolationWhenMultiPlacedInstances);
        AddFatal("WorksharingFailures.SeriousElementReferenceCorruption", () => BuiltInFailures.WorksharingFailures.SeriousElementReferenceCorruption);

        // Strictly curated benign informational warnings (still recorded in structured failureEvidence)
        AddBenign("GeneralFailures.DuplicateValue", () => BuiltInFailures.GeneralFailures.DuplicateValue);
        AddBenign("GeneralFailures.ErrorInFamilyResolved", () => BuiltInFailures.GeneralFailures.ErrorInFamilyResolved);
        AddBenign("GeneralFailures.ErrorInSymbolFamilyResolved", () => BuiltInFailures.GeneralFailures.ErrorInSymbolFamilyResolved);
        AddBenign("GeneralFailures.WarningInFamilyDismissed", () => BuiltInFailures.GeneralFailures.WarningInFamilyDismissed);
        AddBenign("RoomFailures.RoomsCreatedAutomatically", () => BuiltInFailures.RoomFailures.RoomsCreatedAutomatically);
        AddBenign("GenericMEPFailures.CapWasAddedWarning", () => BuiltInFailures.GenericMEPFailures.CapWasAddedWarning);
        AddBenign("GenericMEPFailures.CapsWereAddedWarning", () => BuiltInFailures.GenericMEPFailures.CapsWereAddedWarning);

        return new FailurePolicyCatalog(fatal, benign, known);
    }
}

internal static class RevitTransactionRunner
{
    public static UnifiedFailureKernel Attach(
        Transaction transaction,
        FailurePolicyMode mode = FailurePolicyMode.StrictZeroWarnings,
        IReadOnlySet<Guid>? explicitAllowedWarningGuids = null,
        bool clearAfterRollback = true,
        bool forcedModalHandling = true)
    {
        var kernel = new UnifiedFailureKernel(mode, explicitAllowedWarningGuids);
        var options = transaction.GetFailureHandlingOptions()
            .SetFailuresPreprocessor(kernel)
            .SetClearAfterRollback(clearAfterRollback)
            .SetForcedModalHandling(forcedModalHandling);
        transaction.SetFailureHandlingOptions(options);
        return kernel;
    }

    public static UnifiedFailureKernel Start(
        Transaction transaction,
        UnifiedFailureKernel kernel,
        string? startFailureMessage = null)
    {
        if (transaction.Start() != TransactionStatus.Started)
            throw new InvalidOperationException(startFailureMessage ?? $"Unable to start Revit transaction '{transaction.GetName()}'.");
        var options = transaction.GetFailureHandlingOptions()
            .SetFailuresPreprocessor(kernel)
            .SetClearAfterRollback(true)
            .SetForcedModalHandling(true);
        transaction.SetFailureHandlingOptions(options);
        return kernel;
    }

    public static UnifiedFailureKernel Start(
        Transaction transaction,
        FailurePolicyMode mode = FailurePolicyMode.StrictZeroWarnings,
        IReadOnlySet<Guid>? explicitAllowedWarningGuids = null,
        string? startFailureMessage = null)
    {
        if (transaction.Start() != TransactionStatus.Started)
            throw new InvalidOperationException(startFailureMessage ?? $"Unable to start Revit transaction '{transaction.GetName()}'.");
        return Attach(transaction, mode, explicitAllowedWarningGuids);
    }

    public static string WarningKey(FailureMessage warning) =>
        warning.GetFailureDefinitionId().Guid + "|" +
        string.Join(",", warning.GetFailingElements().Select(id => id.Value).Order()) + "|" +
        string.Join(",", warning.GetAdditionalElements().Select(id => id.Value).Order());

    public static HashSet<string> SnapshotDocumentWarningKeys(Document doc)
    {
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var w in doc.GetWarnings())
            keys.Add(WarningKey(w));
        return keys;
    }

    public static object[] FindNewPersistentWarnings(Document doc, IReadOnlySet<string> beforeKeys)
    {
        var added = new List<object>();
        foreach (var w in doc.GetWarnings())
        {
            if (beforeKeys.Contains(WarningKey(w))) continue;
            added.Add(new
            {
                failureDefinitionId = w.GetFailureDefinitionId().Guid,
                severity = w.GetSeverity().ToString(),
                failingElementIds = w.GetFailingElements().Select(id => id.Value).Order().ToArray(),
                additionalElementIds = w.GetAdditionalElements().Select(id => id.Value).Order().ToArray(),
                description = w.GetDescriptionText()
            });
        }
        return added.ToArray();
    }
}
