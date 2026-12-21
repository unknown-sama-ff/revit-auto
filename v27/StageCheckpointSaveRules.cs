namespace RevitAutoV27;

internal sealed record StageCheckpointHealth(int Warnings, int UnregisteredHardCollisions, int UnexplainedDeletions,
    bool CollisionCoverageComplete, bool DeletionHistoryComplete, int CheckedTargets, int ScannedPairs, int CheckedLinks, string? CoverageReason = null);

internal static class StageCheckpointSaveRules
{
    public const string Feature = "stage-checkpoint-save-v1";
    public const string ExplicitAuthorization = "CONFIRM_STAGE_CHECKPOINT_SAVE";
    internal static bool Authorized(bool enabled, string? authorization) => enabled || authorization == ExplicitAuthorization;
    internal static string? Blocker(StageCheckpointHealth health) =>
        health.Warnings != 0 ? "native_warnings" :
        health.UnexplainedDeletions != 0 ? "unexplained_deletion" :
        !health.DeletionHistoryComplete ? "deletion_history_unverified" :
        health.UnregisteredHardCollisions != 0 ? "unregistered_hard_collision" :
        !health.CollisionCoverageComplete ? "collision_coverage_incomplete" : null;

    // Once the backup is verified, recheck the bound input and persist the
    // attempt before calling the irreversible native operation. There is no retry.
    internal static T Run<T>(Func<T> backup, Action<T> recheck, Action<T> recordAttempt,
        Action save, Action readBack) where T : IDisposable
    {
        var verified = backup();
        try
        {
            recheck(verified);
            recordAttempt(verified);
            save();
            readBack();
            return verified;
        }
        catch
        {
            verified.Dispose();
            throw;
        }
    }
}
