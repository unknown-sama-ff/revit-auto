namespace RevitAutoV27;

internal static class NeverStartedProofRules
{
    public const string Feature = "never-started-proof-v1";

    public sealed record ExecutionProof(
        bool NeverStarted,
        bool ProvenUnderQueueLock,
        string ExecutionState,
        string ReasonCode);

    public static ExecutionProof ProvenNotStarted(string reasonCode) =>
        new(
            NeverStarted: true,
            ProvenUnderQueueLock: true,
            ExecutionState: "not_started",
            ReasonCode: reasonCode);

    public static ExecutionProof StartedOrUnknown(string reasonCode) =>
        new(
            NeverStarted: false,
            ProvenUnderQueueLock: false,
            ExecutionState: "started_or_unknown",
            ReasonCode: reasonCode);

    public static object FailureDetails(string reasonCode, bool provenNeverStarted, object? extra = null)
    {
        var proof = provenNeverStarted ? ProvenNotStarted(reasonCode) : StartedOrUnknown(reasonCode);
        return new
        {
            neverStarted = proof.NeverStarted,
            provenUnderQueueLock = proof.ProvenUnderQueueLock,
            executionState = proof.ExecutionState,
            reasonCode = proof.ReasonCode,
            extra
        };
    }
}
