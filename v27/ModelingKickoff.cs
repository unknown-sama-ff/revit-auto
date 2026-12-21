using System.IO;

namespace RevitAutoV27;

public sealed class ModelingKickoff
{
    public sealed record Request(string Id, string DocumentIdentity, long Revision, string CurrentMode, string RequestedMode, string Scope, DateTime ExpiresAtUtc, string State)
    {
        public string? StrategyPreset { get; init; }
        public ModePolicy ModelingPolicy => Policy(RequestedMode);
    }
    public sealed record ModePolicy(
        string Mode, string Label, string Summary, bool RequiresKickoffConfirmation,
        string AmbiguityHandling, string SampleApproval, string MepCoordination,
        string[] ArchitectureStructurePriorities, string DrawingReview, string[] DeferredChecks,
        string[] StageGates, string[] FormalIssueGates, bool FormalIssueRequiresPrecision,
        bool AutomaticCheckpointRequiresOptIn, bool AutomaticCheckpointAtHealthyStage,
        bool RefineInSameDocument, bool RequiresFreshKickoffOnModeChange)
    {
        public string StageCompleteness => "always_report_nonblocking";
        public string PrecisionCompleteness => "same_revision_zero_omission";
    }

    // A policy describes workflow, never a grant to edit, save, or issue.
    public static ModePolicy Policy(string mode)
    {
        if (!IsMode(mode)) throw new ArgumentException("Invalid modeling mode.", nameof(mode));
        var fast = mode == "fast";
        return new(mode, Label(mode), Summary(mode), true,
            fast ? "recommend_and_log_noncritical" : "confirm_critical_with_evidence",
            fast ? "validate_first_article_then_batch" : "operator_confirm_each_sample",
            fast ? "controlled_auto_if_coordination_enabled" : "detailed_if_coordination_enabled",
            new[] { "primary_structure", "main_envelope", "standard_openings", "room_boundaries" },
            fast ? "basic_layout" : "all_sheet_visual_declutter",
            fast ? new[] { "iterative_png_datum_cleanup", "special_family_normal_mm", "deep_endpoint_review" }
                 : Array.Empty<string>(),
            new[] { "no_native_warnings", "no_unregistered_hard_clashes", "no_unexplained_deletions" },
            new[] { "full_clashes_and_warnings", "special_family_fit", "endpoint_construction_audit",
                    "all_sheet_visual_declutter", "boq_ifc4_one_to_one", "same_revision_zero_omission" },
            FormalIssueRequiresPrecision: true, AutomaticCheckpointRequiresOptIn: true,
            AutomaticCheckpointAtHealthyStage: fast, RefineInSameDocument: true, RequiresFreshKickoffOnModeChange: true);
    }

    private readonly Func<string, bool> persist;
    private Request? request;
    public ModelingKickoff(string? mode, Func<string, bool> persist)
    {
        Mode = IsMode(mode) ? mode! : "fast";
        this.persist = persist;
    }
    public string Mode { get; private set; }
    public static bool IsMode(string? mode) => mode is "fast" or "precision";
    public static string Label(string mode) => mode == "precision" ? "精细建模" : "快速出模";
    public static string Summary(string mode) => mode == "precision"
        ? "图纸冲突、原族偏差、缺省参数和单类样板均逐项确认。"
        : "优先采用明确图纸标注，小项按常规构造，样板通过后批量推进；精度与碰撞门禁不变。";
    public Request ConfirmFromChat(string identity, long revision, string expectedMode, string requestedMode, string scope, DateTime utcNow, string? strategyPreset = null)
    {
        if (!IsMode(requestedMode) || string.IsNullOrWhiteSpace(identity) || revision < 0 || string.IsNullOrWhiteSpace(scope) || scope.Length > 120 || scope.Any(char.IsControl))
            throw new ArgumentException("Invalid document, mode or scope.");
        if (strategyPreset is not (null or "standard_coordination" or "strict_cad_only"))
            throw new ArgumentException("Invalid kickoff strategy preset.");
        if (Mode != expectedMode) throw new InvalidOperationException("The modeling mode changed; read context again.");
        if (!Choose(requestedMode)) throw new InvalidOperationException("The modeling mode could not be saved.");
        return request = new(Guid.NewGuid().ToString("N"), identity, revision, expectedMode, requestedMode, scope.Trim(),
            utcNow.AddMinutes(120), "approved") { StrategyPreset = strategyPreset };
    }
    public Request? Get(string id, string identity, DateTime utcNow)
    {
        if (request is not { } current || current.Id != id || current.DocumentIdentity != identity) return null;
        return current.ExpiresAtUtc <= utcNow ? current with { State = "expired" } : current;
    }
    public bool Choose(string mode)
    {
        if (!IsMode(mode)) return false;
        if (!persist(mode)) return false;
        if (mode != Mode) request = null;
        Mode = mode;
        return true;
    }
    public bool IsApproved(string id, string documentIdentity, string scope, DateTime utcNow) =>
        Get(id, documentIdentity, utcNow) is { State: "approved" } approved && approved.RequestedMode == Mode && approved.Scope == scope;
}
internal static class ModelingModeLocal
{
    private static string FilePath => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "RevitAuto", "modeling-mode.txt");
    internal static ModelingKickoff Session { get; } = new(Read(), Save);
    private static string? Read()
    {
        try { return File.Exists(FilePath) ? File.ReadAllText(FilePath).Trim() : null; }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }
    private static bool Save(string mode)
    {
        var temp = FilePath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!);
            File.WriteAllText(temp, mode);
            File.Move(temp, FilePath, true);
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
        finally
        {
            try { File.Delete(temp); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}
