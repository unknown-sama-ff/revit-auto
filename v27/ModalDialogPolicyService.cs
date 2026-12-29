using Autodesk.Revit.UI;
using Autodesk.Revit.UI.Events;

namespace RevitAutoV27;

internal static class ModalDialogPolicyService
{
    private static readonly ModalDialogHistory History = new();

    private static bool Protected => DocumentLifecycleService.LeaseActive ||
        DocumentLifecycleService.ExitPosted || DocumentLifecycleService.ShuttingDown;

    private static ModalDialogPolicySettings Settings()
    {
        try { return ModalDialogPolicyPreference.Read(RuntimeFiles.DirectoryPath); }
        catch (Exception) { return ModalDialogPolicyPreference.Invalid; }
    }

    internal static object Snapshot() => History.Snapshot(Settings());
    internal static (DateTimeOffset? TimestampUtc, string? DialogId, string? Rule) LastLeftOpen() => History.LastLeftOpen();
    internal static void Reset() => History.Reset();

    internal static void HandleDialog(object? sender, DialogBoxShowingEventArgs e)
    {
        var protectedAtEntry = Protected;
        string? id = null, text = null;
        var type = nameof(DialogBoxShowingEventArgs);
        var decision = new ModalDialogDecision(ModalDialogAction.LeaveOpen, "event_unavailable");
        var accepted = false;
        try
        {
            // The existing lifecycle observer owns dialog_shown. Never consume
            // or suppress a leased dialog, even if recording it ends the lease.
            DocumentLifecycleEvents.OnDialog(sender, e);
            type = e.GetType().Name;
            id = e.DialogId;
            if (protectedAtEntry || Protected)
            {
                decision = new(ModalDialogAction.LeaveOpen, "lifecycle_lease");
                return;
            }

            text = e switch
            {
                TaskDialogShowingEventArgs task => task.Message,
                MessageBoxShowingEventArgs box => box.Message,
                _ => null
            };
            decision = ModalDialogPolicyRules.Decide(Settings(), id, type, Protected);
            if (decision.Action != ModalDialogAction.OverrideResult ||
                e.GetType() != typeof(TaskDialogShowingEventArgs)) return;

            // Never fall back to OK, Yes, command links, or a default button.
            // OverrideResult returns false when the native dialog rejects a code.
            int? code = id switch
            {
                ModalDialogPolicyRules.SaveReminder => (int)TaskDialogResult.Cancel,
                ModalDialogPolicyRules.ExternalToolFailure => (int)TaskDialogResult.Close,
                _ => null
            };
            if (code is int result && result == decision.OverrideValue && !Protected)
                accepted = e.OverrideResult(result);
        }
        catch (Exception)
        {
            // An unreadable dialog or native refusal is not evidence of dismissal.
            decision = new(ModalDialogAction.LeaveOpen, "event_or_override_failed");
        }
        finally
        {
            History.Record(id, type, text, decision, accepted);
        }
    }
}
