using RevitAutoV27;

internal static class ModelingKickoffTests
{
    internal static void Run(Action<string, Action> test)
    {
        var now = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        static void Check(bool value) { if (!value) throw new Exception("Unexpected model kickoff state."); }

        test("fast is a staged base model, not implicit save or issue authority", () =>
        {
            var policy = ModelingKickoff.Policy(new ModelingKickoff(null, _ => true).Mode);
            Check(policy.Mode == "fast" && policy.RequiresKickoffConfirmation && policy.FormalIssueRequiresPrecision);
            Check(policy.AutomaticCheckpointAtHealthyStage && policy.AutomaticCheckpointRequiresOptIn);
            Check(policy.ArchitectureStructurePriorities.Length == 4 && policy.DeferredChecks.Length == 3);
            Check(policy.AmbiguityHandling == "recommend_and_log_noncritical" && policy.StageGates.Length == 3);
            Check(policy.StageCompleteness == "always_report_nonblocking");
        });
        test("precision resumes the same model under a new grant with five mandatory issue checks", () =>
        {
            var session = new ModelingKickoff("fast", _ => true);
            var a = session.ConfirmFromChat("doc", 1, "fast", "fast", "base", now);
            var b = session.ConfirmFromChat("doc", 2, "fast", "precision", "details", now);
            Check(!session.IsApproved(a.Id, "doc", "base", now));
            var p = b.ModelingPolicy;
            Check(p.RefineInSameDocument && p.RequiresFreshKickoffOnModeChange && b.DocumentIdentity == a.DocumentIdentity);
            Check(p.Mode == "precision" && p.DeferredChecks.Length == 0 && p.FormalIssueGates.Contains(p.PrecisionCompleteness));
            Check(p.AutomaticCheckpointAtHealthyStage && p.AutomaticCheckpointRequiresOptIn && p.SampleApproval == "operator_confirm_each_sample");
            Check(p.StageGates.SequenceEqual(a.ModelingPolicy.StageGates) && p.DrawingReview == "all_sheet_visual_declutter");
        });
        test("chat-confirmed mode grants a scoped credential immediately, panel choices never grant it", () =>
        {
            string? saved = null;
            var mode = new ModelingKickoff("invalid", value => { saved = value; return true; });
            Check(mode.Mode == "fast" && mode.Choose("fast") && saved == "fast");
            Check(!mode.IsApproved("not-a-grant", "doc", "scope", now));
            var r = mode.ConfirmFromChat("doc", 3, "fast", "precision", "scope", now);
            Check(r.State == "approved" && saved == "precision" && mode.Mode == "precision");
            Check(mode.IsApproved(r.Id, "doc", "scope", now));
            Check(!mode.IsApproved(r.Id, "doc", "other", now));
            Check(!mode.IsApproved(r.Id, "other", "scope", now));
            Check(!mode.IsApproved(r.Id, "doc", "scope", now.AddHours(2)));
            Check(new ModelingKickoff(saved, _ => false).Mode == "precision");
            Check(mode.Choose("fast") && saved == "fast" && !mode.IsApproved(r.Id, "doc", "scope", now));
        });
        test("chat-confirmed mode refuses stale choices and persistence failures", () =>
        {
            var transient = new ModelingKickoff("precision", _ => false);
            Check(!transient.Choose("fast") && transient.Mode == "precision");
            static void Refused(Action action)
            {
                try { action(); }
                catch (InvalidOperationException) { return; }
                throw new Exception("Expected to reject modeling kickoff.");
            }
            Refused(() => transient.ConfirmFromChat("doc", 3, "fast", "precision", "scope", now));
            Refused(() => transient.ConfirmFromChat("doc", 3, "precision", "fast", "scope", now));
            Check(transient.Mode == "precision" && !transient.IsApproved("not-a-grant", "doc", "scope", now));
        });
    }
}
