using System.Text.Json;
using RevitAutoV27;

internal static class PlanReferenceRulesTests
{
    private static JsonElement Read(string text) => JsonDocument.Parse(text).RootElement.Clone();
    private static void Reject(string code, Action run)
    {
        try { run(); }
        catch (BridgeException ex) when (ex.Code == code) { return; }
        throw new Exception("Expected " + code);
    }

    public static void Run(Action<string, Action> test)
    {
        test("structured references: static validation preserves exact reviewed JSON and legacy @ aliases", () =>
        {
            var plan = Read("""
                [{"operationType":"copy_elements","id":"copy","elementIds":[1,2],"translation":{"xMm":10,"yMm":0}},
                 {"operationType":"move_elements","elementIds":["@copy",{"$ref":"copy.created[1]"}],"translation":{"xMm":20,"yMm":0}},
                 {"operationType":"set_parameter","elementId":{"$ref":"copy.elementId"},"parameter":"Material","value":{"$ref":"copy.evidence.materialId"}}]
                """);
            var result = PlanRules.Validate(plan);
            if (result[1].GetRawText() != plan[1].GetRawText() || result[2].GetRawText() != plan[2].GetRawText())
                throw new Exception("Preview mutated reviewed operations.");
            var table = new PlanReferenceRules.Outputs();
            table.Record("copy", new([21,22], []) { Evidence = new { materialId = 61L } });
            var ids = table.Resolve(result[1]).GetProperty("elementIds");
            if (ids[0].GetString() != "@copy" || ids[1].GetInt64() != 22 ||
                table.Resolve(result[2]).GetProperty("value").GetInt64() != 61) throw new Exception();
        });
        test("structured references: bounded selectors, paths and evidence allowlist", () =>
        {
            foreach (var field in new[] { "elementId","viewId","sheetId","viewportId","typeId","roomId","levelId","materialId","fittingId","scheduleId" })
                _ = PlanReferenceRules.Parse("步骤_1-2.evidence." + field);
            if (PlanReferenceRules.Parse("x.changed[9999]").Index != 9999) throw new Exception();
            foreach (var bad in new[] { "a", "a.", ".elementId", "@x.elementId", "x y.elementId",
                "a.b.elementId","a.changed[-1]", "a.created[1.0]", "a.created[]", "a.created[ 1]", "a.created[01]",
                "a.created[10000]", "a.created[0].Id", "a.evidence.__proto__", "a.evidence.constructor",
                "a.evidence.elementId.value", "a.evidence.batchId", "a.evidence.unknownId", "a.changed[+1]",
                new string('a',81) + ".elementId" })
                Reject("invalid_plan_reference", () => PlanReferenceRules.Parse(bad));
        });
        test("structured references: forward, unknown, self and references across isolated groups rejected", () =>
        {
            var step = Read("""{"operationType":"create_level","id":"a","groupKey":"g","name":"L1","elevationMm":100}""");
            var use = Read("""{"operationType":"set_parameter","groupKey":"g","elementId":{"$ref":"a.elementId"},"parameter":"Label","value":"ok"}""");
            var cross = Read("""{"operationType":"set_parameter","groupKey":"h","elementId":{"$ref":"a.elementId"},"parameter":"Label","value":"ok"}""");
            static void Validate(string mode, params JsonElement[] ops) => PlanRules.Validate(JsonSerializer.SerializeToElement(ops), mode);
            Validate(PlanExecutionRules.GroupIsolated, step, use);
            Validate(PlanExecutionRules.Atomic, step, cross);
            Reject("cross_group_reference", () => Validate(PlanExecutionRules.GroupIsolated, step, cross));
            Reject("cross_group_reference", () => Validate(PlanExecutionRules.GroupIsolated,
                PlanExecutionRules.StripMetadata(step), PlanExecutionRules.StripMetadata(use)));
            Reject("invalid_plan_reference", () => Validate(PlanExecutionRules.Atomic, use));
            Reject("invalid_plan_reference", () => Validate(PlanExecutionRules.Atomic, use, step));
            Reject("invalid_plan_reference", () => Validate(PlanExecutionRules.Atomic,
                Read("""{"operationType":"set_parameter","id":"a","elementId":{"$ref":"a.created[0]"},"parameter":"Label","value":"ok"}""")));
        });
        test("structured references: reject non-ElementId fields, mixed keys, malformed tokens and deep input", () =>
        {
            foreach (var field in new[] { "id","worksetId","batchId","expectedCategoryId","firstConnectorId","connectorId","elementIds","uniqueId","offsetMm","value","mark","privateId" })
                Reject("invalid_plan_reference", () => PlanReferenceRules.Preview(Read("{\"" + field + "\":{\"$ref\":\"x.elementId\"}}")));
            foreach (var bad in new[] {
                """{"elementId":{"$ref":"a.created[0]","other":1}}""",
                """{"elementId":{"$ref":"a.created[0]","$ref":"b.created[0]"}}""",
                """{"elementId":{"$ref":42}}""",
                """{"operationType":"delete_element","elementId":{"$ref":"x.elementId"}}""",
                """{"operationType":"set_parameter","value":{"value":{"$ref":"x.elementId"},"unit":"mm"}}""",
                """{"parameters":{"Width":{"value":{"$ref":"x.elementId"},"unit":"mm"}}}""",
                """{"parameters":{"worksetId":{"$ref":"x.elementId"}}}""",
                """{"operationType":"set_parameter","value":{"elementId":{"$ref":"x.elementId"}}}""",
                """{"elementId":1,"elementId":{"$ref":"a.elementId"}}""",
                new string('[',13) + """{"elementId":{"$ref":"x.elementId"}}""" + new string(']',13)
            }) Reject("invalid_plan_reference", () => PlanReferenceRules.Preview(Read(bad)));
        });
        test("structured references: nested lists, typed parameter slots, evidence and snapshot isolation", () =>
        {
            var original = Read("""
                {"connections":[{"elementId":{"$ref":"a.created[1]"},"host":{"elementIds":[3,{"$ref":"a.changed[0]"}]}}],
                 "parameters":{"Material":{"$ref":"a.evidence.materialId"}},"note":"a.created[2]","levelId":{"$ref":"b.elementId"}}
                """);
            var a = new OperationReceipt([11,12], [13,14]) { Evidence = new { materialId = 15, other = 9 } };
            var table = new PlanReferenceRules.Outputs();
            table.Record("a", a);
            table.Record("b", new([], [16]));
            a.Created[1] = 1234;
            var resolved = table.Resolve(original);
            var nested = resolved.GetProperty("connections")[0];
            if (nested.GetProperty("elementId").GetInt64() != 12 ||
                nested.GetProperty("host").GetProperty("elementIds")[1].GetInt64() != 13 ||
                resolved.GetProperty("parameters").GetProperty("Material").GetInt64() != 15 ||
                resolved.GetProperty("levelId").GetInt64() != 16 || resolved.GetProperty("note").GetString() != "a.created[2]" ||
                !original.GetRawText().Contains("$ref")) throw new Exception();
            Reject("unresolved_plan_reference", () => new PlanReferenceRules.Outputs().Resolve(original));
            Reject("unresolved_plan_reference", () => table.Resolve(original, id => id != 15));
        });
        test("structured references: missing or ambiguous outputs never fall back to another element", () =>
        {
            var table = new PlanReferenceRules.Outputs();
            table.Record("a", new([], [11,12]) { Evidence = Read("""{"elementId":0,"typeId":"1","levelId":-1,"viewId":1.5,"roomId":2,"roomId":3,"sheetId":[7]}""") });
            table.Record("b", new([0], [42]));
            table.Record("c", new([], []));
            foreach (var bad in new[] { "a.elementId", "a.created[0]", "a.changed[2]", "a.evidence.elementId",
                "a.evidence.typeId", "a.evidence.levelId", "a.evidence.viewId", "a.evidence.roomId", "a.evidence.sheetId",
                "a.evidence.materialId", "b.elementId", "b.created[0]", "c.elementId", "missing.elementId" })
                Reject("unresolved_plan_reference", () => table.Resolve(Read("{\"elementId\":{\"$ref\":\"" + bad + "\"}}")));
        });
    }
}
