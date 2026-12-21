using System.Text.Json;
using static RevitAutoV27.ModalDialogPolicyRules;

namespace RevitAutoV27;

internal static class ModalDialogPolicyRulesTests
{
    private static void Check(bool ok)
    {
        if (!ok) throw new InvalidOperationException("Modal dialog policy assertion failed.");
    }

    private static void InTemp(Action<string> run)
    {
        var dir = Directory.CreateTempSubdirectory("dialog-policy-");
        try { run(dir.FullName); }
        finally { dir.Delete(true); }
    }

    private static JsonElement State(ModalDialogHistory history) =>
        JsonSerializer.SerializeToElement(history.Snapshot(new()), DocumentLifecycleRules.Json);

    public static void Run(Action<string,Action> test)
    {
        var both = new ModalDialogPolicySettings(true, true, "loaded");
        test("modal whitelist: reminder can only return Cancel, never a save or affirmative code", () =>
        {
            var decision = Decide(new(), SaveReminder, TaskEvent, false);
            Check(decision is { Action: ModalDialogAction.OverrideResult, OverrideValue: 2 });
            Check(Decide(new(false), SaveReminder, TaskEvent, false).OverrideValue is null);
        });
        test("modal whitelist: external tool failure is opt-in and returns only Close", () =>
        {
            Check(Decide(new(), ExternalToolFailure, TaskEvent, false).Action == ModalDialogAction.LeaveOpen);
            Check(Decide(both, ExternalToolFailure, TaskEvent, false) is
                { Action: ModalDialogAction.OverrideResult, OverrideValue: 8 });
        });
        test("modal whitelist: match exact task IDs, never ordinary dialogs, text or prefixes", () =>
        {
            foreach (var id in new[] { null, "", "TaskDialog_Save_File", "TaskDialog_Changes_Not_Saved",
                "TaskDialog_Confirm_Save_Location", "TaskDialog_Close_Project_Without_Saving",
                "TaskDialog_External_Tools_Invalid_Format_AddIn_File", "TaskDialog_New_File",
                "TaskDialog_Serious_Error_Occurred_Save_Recovery_File", "TaskDialog_Family_Conflict",
                "TaskDialog_Permission", "Save Reminder", "TaskDialog_Save_Reminder",
                SaveReminder + "_1001", " " + SaveReminder, ExternalToolFailure.ToUpperInvariant() })
                Check(Decide(both, id, TaskEvent, false) is { Action: ModalDialogAction.LeaveOpen, OverrideValue: null });
            foreach (var type in new[] { null, "DialogBoxShowingEventArgs", "MessageBoxShowingEventArgs", "custom" })
                Check(Decide(both, SaveReminder, type, false).Action == ModalDialogAction.LeaveOpen);
        });
        test("modal lifecycle lease always takes priority over both overrides", () =>
        {
            foreach (var id in new[] { SaveReminder, ExternalToolFailure })
                Check(Decide(both, id, TaskEvent, true) is
                    { Action: ModalDialogAction.LeaveOpen, Rule: "lifecycle_lease", OverrideValue: null });
        });
        test("modal preferences missing means defaults; explicit settings round-trip atomically", () => InTemp(dir =>
        {
            var fresh = ModalDialogPolicyPreference.Read(dir, _ => null);
            Check(fresh.ConfigStatus == "default" && fresh.AutoCloseSaveReminder && !fresh.AutoCloseExternalToolFailure);
            Check(!Directory.EnumerateFiles(dir).Any());
            Check(ModalDialogPolicyPreference.Write(dir, false, true));
            var loaded = ModalDialogPolicyPreference.Read(dir, _ => "true");
            Check(loaded.ConfigStatus == "loaded" && !loaded.AutoCloseSaveReminder && loaded.AutoCloseExternalToolFailure);
            Check(ModalDialogPolicyPreference.Write(dir, false, false));
            Check(Directory.EnumerateFiles(dir).Count() == 1);
            Check(!ModalDialogPolicyPreference.Read(dir, _ => "1").AutoCloseExternalToolFailure);
        }));
        test("modal configuration corruption and unknown or duplicate fields fail closed", () => InTemp(dir =>
        {
            const string valid = """{"schemaVersion":1,"autoCloseSaveReminder":true,"autoCloseExternalToolFailure":true}""";
            foreach (var json in new[] { "", "{", "[]", "null", "{}", new string(' ', 8193) + valid,
                valid.Replace("1", "2"), valid.Replace("true", "1"),
                valid.Replace("Reminder", "ReminderX"), valid.Replace("true", "null"),
                valid[..^1] + ",\"unknown\":true}", valid[..^1] + ",\"schemaVersion\":1}" })
            {
                File.WriteAllText(Path.Combine(dir, ModalDialogPolicyPreference.FileName), json);
                var s = ModalDialogPolicyPreference.Read(dir, _ => "true");
                Check(s.ConfigStatus == "invalid_fail_closed" && !s.AutoCloseSaveReminder && !s.AutoCloseExternalToolFailure);
            }
        }));
        test("modal preferences refuse directory aliases, file collisions and link traversal", () => InTemp(dir =>
        {
            void Reject(string path)
            {
                var s = ModalDialogPolicyPreference.Read(path, _ => null);
                Check(!s.AutoCloseSaveReminder && !s.AutoCloseExternalToolFailure && s.ConfigStatus == "invalid_fail_closed");
                Check(!ModalDialogPolicyPreference.Write(path, true, true));
            }
            Reject(Path.Combine(dir, "child", ".."));
            var file = Path.Combine(dir, ModalDialogPolicyPreference.FileName);
            Directory.CreateDirectory(file);
            Reject(dir);
            Directory.Delete(file);
            var target = Path.Combine(dir, "absent.json");
            try { File.CreateSymbolicLink(file, target); }
            catch (UnauthorizedAccessException) when (OperatingSystem.IsWindows()) { return; }
            catch (IOException e) when (OperatingSystem.IsWindows() && (e.HResult & 0xffff) == 1314) { return; }
            Reject(dir);
            Check(!File.Exists(target));
            File.WriteAllText(target, "{}");
            Reject(dir);
            Check(File.ReadAllText(target) == "{}");
        }));
        test("modal environment restrictions cannot enable user-disabled policies or persist overrides", () => InTemp(dir =>
        {
            Check(ModalDialogPolicyPreference.Write(dir, true, true));
            foreach (var disabled in new[] { "0", "false", " FALSE " })
            {
                ModalDialogPolicySettings Read(string name) =>
                    ModalDialogPolicyPreference.Read(dir, key => key == name ? disabled : "true");
                var all = Read("REVIT_AUTO_CLOSE_DIALOGS");
                Check(all.AllDisabledByEnvironment && !all.AutoCloseSaveReminder && !all.AutoCloseExternalToolFailure);
                var save = Read("REVIT_AUTO_CLOSE_SAVE_REMINDER");
                Check(!save.AutoCloseSaveReminder && save.AutoCloseExternalToolFailure);
                var external = Read("REVIT_AUTO_CLOSE_EXTERNAL_TOOL_FAILURE");
                Check(external.AutoCloseSaveReminder && !external.AutoCloseExternalToolFailure);
            }
            Check(ModalDialogPolicyPreference.Read(dir, _ => null) == both);
            Check(ModalDialogPolicyPreference.Write(dir, false, false));
            var off = ModalDialogPolicyPreference.Read(dir, _ => "true");
            Check(!off.AutoCloseSaveReminder && !off.AutoCloseExternalToolFailure);
        }));
        test("modal refused native result is left open, not counted as closed", () =>
        {
            var history = new ModalDialogHistory();
            history.Record(SaveReminder, TaskEvent, null, Decide(both, SaveReminder, TaskEvent, false), false);
            var state = State(history);
            Check(state.GetProperty("modalDialogsClosedCount").GetInt32() == 0);
            var entry = state.GetProperty("revitSaid")[0];
            Check(entry.GetProperty("action").GetString() == "left_open" &&
                entry.GetProperty("rule").GetString() == "override_rejected");
        });
        test("modal independent bounded histories sanitize untrusted text, preserve counts and reset", () =>
        {
            var history = new ModalDialogHistory();
            var decision = Decide(both, SaveReminder, TaskEvent, false);
            Parallel.For(0, 65, i =>
            {
                history.Record(SaveReminder, TaskEvent, null, decision, true);
                history.Record("private-id-" + i, TaskEvent, "secret=" + new string('x', 4096),
                    Decide(both, null, TaskEvent, false), false);
            });
            var state = State(history);
            Check(state.GetProperty("modalDialogsClosedCount").GetInt32() == 65 &&
                state.GetProperty("revitSaidCount").GetInt32() == 65);
            Check(state.GetProperty("modalDialogsClosed").GetArrayLength() == 20 &&
                state.GetProperty("revitSaid").GetArrayLength() == 20);
            Check(!state.GetRawText().Contains("secret") && !state.GetRawText().Contains("private-id"));
            foreach (var entry in state.GetProperty("revitSaid").EnumerateArray())
                Check(entry.GetProperty("messageSummary").GetString()!.Length is > 0 and <= 240);
            history.Reset();
            var empty = State(history);
            Check(empty.GetProperty("modalDialogsClosedCount").GetInt32() == 0 &&
                empty.GetProperty("revitSaid").GetArrayLength() == 0);
            Check(state.GetProperty("modalDialogsClosed").GetArrayLength() == 20);
        });
    }
}
