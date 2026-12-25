using System.Diagnostics;
using System.Text.Json;

namespace RevitAutoV27;

internal static class CooperativeBudgetRules
{
    public const string Feature = "cooperative-budget-v1";
    public const int DefaultUiBudgetMs = 20_000;
    public const int MinUiBudgetMs = 1_000;
    public const int MaxUiBudgetMs = 600_000;
    public const int MaxUnitsCeiling = 500_000;
    public const string HonestReadingRule = "Unmeasured items were never inspected and must never be treated as clean, empty, or zero.";

    public sealed record CooperativeBudgetOptions(
        int UiBudgetMs,
        int? MaxUnits,
        int StartOffset,
        string? ExpectedDocumentIdentity,
        long? ExpectedRevision);

    public sealed record MeasuredAccount(
        string[] Measured,
        string[] NotMeasured,
        string ReadingRule);

    public sealed record CooperativeSummary(
        bool Complete,
        bool Partial,
        bool CoverageComplete,
        string? StoppedBecause,
        int UnitsDone,
        long ElapsedMs,
        int? NextCursor,
        MeasuredAccount MeasuredAccount,
        string? PartialNote);

    public static CooperativeBudgetOptions? TryParse(JsonElement parameters)
    {
        if (parameters.ValueKind != JsonValueKind.Object || !parameters.TryGetProperty("cooperative", out var coop) || coop.ValueKind == JsonValueKind.Null)
            return null;

        if (coop.ValueKind != JsonValueKind.Object)
            throw new BridgeException("invalid_cooperative_budget", "'cooperative' must be an object with optional uiBudgetMs, maxUnits, and cursor.");

        var uiBudgetMs = DefaultUiBudgetMs;
        if (coop.TryGetProperty("uiBudgetMs", out var budgetProp) && budgetProp.ValueKind != JsonValueKind.Null)
        {
            if (budgetProp.ValueKind != JsonValueKind.Number || !budgetProp.TryGetInt32(out uiBudgetMs) || uiBudgetMs < MinUiBudgetMs || uiBudgetMs > MaxUiBudgetMs)
                throw new BridgeException("invalid_cooperative_budget", $"cooperative.uiBudgetMs must be an integer in [{MinUiBudgetMs}, {MaxUiBudgetMs}].");
        }

        int? maxUnits = null;
        if (coop.TryGetProperty("maxUnits", out var maxProp) && maxProp.ValueKind != JsonValueKind.Null)
        {
            if (maxProp.ValueKind != JsonValueKind.Number || !maxProp.TryGetInt32(out var parsedMax) || parsedMax < 1 || parsedMax > MaxUnitsCeiling)
                throw new BridgeException("invalid_cooperative_budget", $"cooperative.maxUnits must be an integer in [1, {MaxUnitsCeiling}].");
            maxUnits = parsedMax;
        }

        var startOffset = 0;
        if (coop.TryGetProperty("cursor", out var cursorProp) && cursorProp.ValueKind != JsonValueKind.Null)
        {
            if (cursorProp.ValueKind == JsonValueKind.Number && cursorProp.TryGetInt32(out var numericCursor) && numericCursor >= 0)
            {
                startOffset = numericCursor;
            }
            else if (cursorProp.ValueKind == JsonValueKind.String && int.TryParse(cursorProp.GetString(), out var strCursor) && strCursor >= 0)
            {
                startOffset = strCursor;
            }
            else
            {
                throw new BridgeException("invalid_cooperative_budget", "cooperative.cursor must be a non-negative integer offset.");
            }
        }

        string? expectedIdentity = coop.TryGetProperty("documentIdentity", out var idProp) && idProp.ValueKind == JsonValueKind.String
            ? idProp.GetString()
            : null;
        long? expectedRevision = coop.TryGetProperty("expectedRevision", out var revProp) && revProp.ValueKind == JsonValueKind.Number && revProp.TryGetInt64(out var rev)
            ? rev
            : null;

        return new CooperativeBudgetOptions(uiBudgetMs, maxUnits, startOffset, expectedIdentity, expectedRevision);
    }

    public static void ValidateCursorPin(CooperativeBudgetOptions options, string currentIdentity, long currentRevision)
    {
        if (!string.IsNullOrWhiteSpace(options.ExpectedDocumentIdentity)
            && !string.Equals(options.ExpectedDocumentIdentity, currentIdentity, StringComparison.Ordinal))
        {
            throw new BridgeException("cooperative_cursor_stale", "Document changed between cooperative pages; restart from cursor 0.",
                new { expectedDocumentIdentity = options.ExpectedDocumentIdentity, currentDocumentIdentity = currentIdentity });
        }

        if (options.ExpectedRevision.HasValue && options.ExpectedRevision.Value != currentRevision)
        {
            throw new BridgeException("cooperative_cursor_stale", "Model revision changed between cooperative pages; restart from cursor 0 so results are consistent.",
                new { expectedRevision = options.ExpectedRevision.Value, currentRevision });
        }
    }

    public sealed class Scope
    {
        private readonly CooperativeBudgetOptions options;
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private readonly CancellationToken cancellation;

        public Scope(CooperativeBudgetOptions options, CancellationToken cancellation = default)
        {
            this.options = options;
            this.cancellation = cancellation;
        }

        public int UnitsDone { get; private set; }
        public string? StoppedBecause { get; private set; }
        public long ElapsedMs => clock.ElapsedMilliseconds;
        public int StartOffset => options.StartOffset;
        public int? MaxUnits => options.MaxUnits;
        public int UiBudgetMs => options.UiBudgetMs;

        public bool CanContinue(long? simulatedElapsedMs = null)
        {
            if (StoppedBecause is not null) return false;
            if (cancellation.IsCancellationRequested)
            {
                StoppedBecause = "client_abandoned";
                return false;
            }
            if (options.MaxUnits.HasValue && UnitsDone >= options.MaxUnits.Value)
            {
                StoppedBecause = "max_units_exhausted";
                return false;
            }
            var elapsed = simulatedElapsedMs ?? clock.ElapsedMilliseconds;
            if (elapsed >= options.UiBudgetMs)
            {
                StoppedBecause = "ui_budget_exhausted";
                return false;
            }
            return true;
        }

        public void RecordUnit() => UnitsDone++;

        public CooperativeSummary Finish(IReadOnlyList<string> measured, IReadOnlyList<string> notMeasured, int? nextCursor = null)
        {
            clock.Stop();
            var complete = StoppedBecause is null && notMeasured.Count == 0 && nextCursor is null;
            var partialNote = complete
                ? null
                : $"Partial cooperative result ({StoppedBecause ?? "paged"}): {measured.Count} measured, {notMeasured.Count} not measured. {HonestReadingRule}";
            return new CooperativeSummary(
                Complete: complete,
                Partial: !complete,
                CoverageComplete: complete,
                StoppedBecause: StoppedBecause,
                UnitsDone: UnitsDone,
                ElapsedMs: clock.ElapsedMilliseconds,
                NextCursor: complete ? null : nextCursor,
                MeasuredAccount: new MeasuredAccount(measured.ToArray(), notMeasured.ToArray(), HonestReadingRule),
                PartialNote: partialNote);
        }
    }
}
