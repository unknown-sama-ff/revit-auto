using System.Security.Cryptography;
using System.Text;

namespace RevitAutoV27;

internal enum ModalDialogAction { LeaveOpen, OverrideResult }

internal sealed record ModalDialogDecision(ModalDialogAction Action, string Rule, int? OverrideValue = null);

internal static class ModalDialogPolicyRules
{
    internal const string Feature = "modal-dialog-policy-v1";
    // Exact task IDs from the 2025 and 2027 Revit dialog catalogs. Neither
    // translated text nor similarly named dialogs grant permission to dismiss.
    internal const string SaveReminder = "TaskDialog_Project_Not_Saved_Recently";
    internal const string ExternalToolFailure = "TaskDialog_External_Tools_External_Tool_Failure";
    internal const string TaskEvent = "TaskDialogShowingEventArgs";
    internal const int Cancel = 2, Close = 8;

    internal static ModalDialogDecision Decide(ModalDialogPolicySettings policy, string? id,
        string? eventType, bool leaseActive)
    {
        if (leaseActive) return new(ModalDialogAction.LeaveOpen, "lifecycle_lease");
        if (eventType != TaskEvent) return new(ModalDialogAction.LeaveOpen, "not_task_dialog");
        return id switch
        {
            SaveReminder when policy.AutoCloseSaveReminder =>
                new(ModalDialogAction.OverrideResult, "save_reminder_cancel", Cancel),
            ExternalToolFailure when policy.AutoCloseExternalToolFailure =>
                new(ModalDialogAction.OverrideResult, "external_tool_failure_close", Close),
            SaveReminder or ExternalToolFailure => new(ModalDialogAction.LeaveOpen, "policy_disabled"),
            _ => new(ModalDialogAction.LeaveOpen, "not_allowlisted")
        };
    }
}

internal sealed record ModalDialogClosed(DateTimeOffset TimestampUtc, string DialogId, string EventType,
    string Rule, int OverrideResult);
internal sealed record ModalDialogLeftOpen(DateTimeOffset TimestampUtc, string DialogId, string EventType,
    string MessageSummary, string Rule, string Action = "left_open");

// Revit may supply paths, project names, stack traces or arbitrary add-in text.
// Keep only a diagnostic category and a one-way identifier for unknown dialogs.
internal sealed class ModalDialogHistory
{
    internal const int Capacity = 20;
    private readonly object gate = new();
    private readonly Queue<ModalDialogClosed> closed = new(Capacity);
    private readonly Queue<ModalDialogLeftOpen> left = new(Capacity);
    private long closedCount, leftCount;
    private DateTimeOffset? lastLeftOpenUtc;
    private string? lastLeftOpenDiagnosticId;
    private string? lastLeftOpenRule;

    // Official Autodesk Revit TaskDialog IDs observed in real 2025/2027 journals that are safe
    // to surface in live stall diagnostics without ever leaking paths or user content.
    private static string? KnownCatalogDiagnosticId(string? id) => id switch
    {
        "TaskDialog_Unresolved_References" or
        "TaskDialog_Confirm_Level_Rename" or
        "TaskDialog_Model_From_Future" or
        "TaskDialog_Security_Unsigned_File_Loading" or
        "TaskDialog_Save_File" or
        "TaskDialog_Close_Project_Without_Saving" or
        ModalDialogPolicyRules.SaveReminder or
        ModalDialogPolicyRules.ExternalToolFailure => id,
        _ => null
    };

    private static string SafeId(string? id) => id switch
    {
        ModalDialogPolicyRules.SaveReminder or ModalDialogPolicyRules.ExternalToolFailure => id,
        null or "" => "unidentified",
        _ => "redacted:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(id)))[..16]
    };

    private static string Summary(string id, string? text)
    {
        if (id == ModalDialogPolicyRules.SaveReminder) return "Save reminder";
        if (id == ModalDialogPolicyRules.ExternalToolFailure) return "External tool failure";
        if (string.IsNullOrWhiteSpace(text)) return "Dialog without message";
        // Do not try to recognize all possible private data formats with regex.
        var category = text.Contains("permission", StringComparison.OrdinalIgnoreCase) || text.Contains("权限") ? "Permission"
            : text.Contains("overwrite", StringComparison.OrdinalIgnoreCase) || text.Contains("覆盖") ? "Overwrite"
            : text.Contains("save", StringComparison.OrdinalIgnoreCase) || text.Contains("保存") ? "Save"
            : text.Contains("error", StringComparison.OrdinalIgnoreCase) || text.Contains("错误") ? "Error"
            : "Other";
        return $"{category} dialog (text redacted, {text.Length} chars)";
    }

    internal void Record(string? dialogId, string eventType, string? message, ModalDialogDecision decision,
        bool overrideAccepted)
    {
        var id = SafeId(dialogId);
        var type = eventType is ModalDialogPolicyRules.TaskEvent or "MessageBoxShowingEventArgs" or
            "DialogBoxShowingEventArgs" ? eventType : "OtherDialog";
        lock (gate)
        {
            var now = DateTimeOffset.UtcNow;
            if (overrideAccepted && decision.Action == ModalDialogAction.OverrideResult &&
                decision.OverrideValue is int result)
            {
                if (closed.Count >= Capacity) closed.Dequeue();
                closed.Enqueue(new(now, id, type, decision.Rule, result));
                closedCount++;
            }
            else
            {
                var rule = decision.Action == ModalDialogAction.OverrideResult ? "override_rejected" : decision.Rule;
                if (left.Count >= Capacity) left.Dequeue();
                left.Enqueue(new(now, id, type, Summary(id, message), rule));
                leftCount++;
                lastLeftOpenUtc = now;
                lastLeftOpenDiagnosticId = KnownCatalogDiagnosticId(dialogId) ?? id;
                lastLeftOpenRule = rule;
            }
        }
    }

    internal object Snapshot(ModalDialogPolicySettings policy)
    {
        lock (gate)
        {
            return new
            {
                autoCloseSaveReminder = policy.AutoCloseSaveReminder,
                autoCloseExternalToolFailure = policy.AutoCloseExternalToolFailure,
                configStatus = policy.ConfigStatus,
                defaults = new { autoCloseSaveReminder = true, autoCloseExternalToolFailure = false },
                configured = new
                {
                    autoCloseSaveReminder = policy.ConfiguredAutoCloseSaveReminder,
                    autoCloseExternalToolFailure = policy.ConfiguredAutoCloseExternalToolFailure
                },
                environment = new
                {
                    allDisabled = policy.AllDisabledByEnvironment,
                    saveReminderDisabled = policy.SaveReminderDisabledByEnvironment,
                    externalToolFailureDisabled = policy.ExternalToolFailureDisabledByEnvironment
                },
                modalDialogsClosedCount = closedCount, revitSaidCount = leftCount,
                modalDialogsClosed = closed.ToArray(), revitSaid = left.ToArray()
            };
        }
    }

    internal (DateTimeOffset? TimestampUtc, string? DialogId, string? Rule) LastLeftOpen()
    {
        lock (gate) return (lastLeftOpenUtc, lastLeftOpenDiagnosticId, lastLeftOpenRule);
    }

    internal void Reset()
    {
        lock (gate)
        {
            closed.Clear();
            left.Clear();
            closedCount = leftCount = 0;
            lastLeftOpenUtc = null;
            lastLeftOpenDiagnosticId = null;
            lastLeftOpenRule = null;
        }
    }
}
