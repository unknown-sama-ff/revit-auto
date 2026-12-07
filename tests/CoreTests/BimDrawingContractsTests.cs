using System.Text.Json;
using RevitAutoV27;

internal static class BimDrawingContractsTests
{
    internal static void Run(Action<string, Action> test)
    {
        test("drawing BIM operation allowlist includes every native drawing operation", () =>
        {
            foreach (var name in new[] { "batch_rename_elements", "align_viewports", "delete_unplaced_views",
                "wipe_empty_tags", "tag_elements_batch", "duplicate_view", "duplicate_schedule",
                "delete_schedule", "create_revision", "create_array" })
                if (!BimOperationRules.IsDrawing(name) || !BimOperationRules.IsOperation(name))
                    throw new Exception("Drawing operation contract is missing: " + name);
            if (BimOperationRules.IsOperation("send_code_to_revit"))
                throw new Exception("Dynamic code execution must not be a BIM operation.");
        });
        test("drawing BIM contract keeps explicit deletion review boundaries", () =>
        {
            using var allowed = JsonDocument.Parse("""{"operationType":"delete_unplaced_views","viewIds":[42,4294967297],"whitelistViewIds":[]}""");
            BimOperationRules.Validate(allowed.RootElement, "delete_unplaced_views");
            foreach (var input in new[]
            {
                """{"viewIds":[42,42]}""",
                """{"viewIds":[0]}""",
                """{"viewIds":[9007199254740992]}""",
                """{"viewIds":[42],"includeDependents":true}""",
                """{"viewIds":[42],"viewIds":[43]}"""
            })
            {
                using var z = JsonDocument.Parse(input);
                try { BimOperationRules.Validate(z.RootElement, "delete_unplaced_views"); }
                catch (BridgeException) { continue; }
                throw new Exception("Unreviewable delete payload accepted: " + input);
            }
        });
    }
}
