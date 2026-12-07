using System.Text.Json;
using RevitAutoV27;

internal static class BimWorksetsRulesTests
{
    internal static void Run(Action<string, Action> test)
    {
        test("workset contract handles legal IDs and preserves explicit target order", () =>
        {
            using var json = JsonDocument.Parse("""{"worksetId":0,"elementIds":[4294967296,1],"name":"Architecture A"}""");
            var op = json.RootElement;
            if (BimWorksetsRules.WorksetId(op) != 0 || BimWorksetsRules.Name(op) != "Architecture A" ||
                !BimWorksetsRules.ElementIds(op).SequenceEqual(new long[] { 4294967296, 1 }))
                throw new Exception("The valid workset payload was not preserved.");
        });

        test("workset contract rejects invalid IDs, duplicate IDs and invalid names", () =>
        {
            foreach (var invalid in new[] {"-1", "2147483648", "1.5", "\"1\""})
                Reject("{\"worksetId\":" + invalid + "}", x => BimWorksetsRules.WorksetId(x));
            foreach (var invalid in new[] {"[]", "[1,1]", "[0]", "[9007199254740992]", "[1.5]"})
                Reject("{\"elementIds\":" + invalid + "}", x => BimWorksetsRules.ElementIds(x));
            foreach (var invalid in new[] {"", " Leading", "Trailing ", "Illegal{workset}", "tab\tname"})
                Reject(JsonSerializer.Serialize(new { name = invalid }), x => BimWorksetsRules.Name(x));
        });

        static void Reject(string input, Func<JsonElement, object> parse)
        {
            using var json = JsonDocument.Parse(input);
            try { parse(json.RootElement); }
            catch (BridgeException) { return; }
            throw new Exception("Expected a workset validation error.");
        }
    }
}