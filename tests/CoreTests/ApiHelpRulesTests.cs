using RevitAutoV27;
using System.Text.Json;

namespace HelpOne
{
    public class Sample
    {
        public Sample(int id) => throw new InvalidOperationException();
        public int? Size => throw new InvalidOperationException();
        public List<T?>[] Find<T>(ref int id, out string label) where T : struct => throw new InvalidOperationException();
        public void Find(int id) => throw new InvalidOperationException();
        private void Hidden() { }
    }
    public enum Codes : long { Zero = 0, Minus = -3, Other = -3, Large = long.MaxValue }
    internal class Hidden { }
}

namespace HelpTwo
{
    public class Sample { }
}

internal static class ApiHelpRulesTests
{
    private static ApiHelpRequest Parse(object input) => ApiHelpRules.Parse(JsonSerializer.SerializeToElement(input));

    internal static void Run(Action<string, Action> test)
    {
        static void Check(bool ok) { if (!ok) throw new Exception("Incorrect API help result."); }
        Type[] fixtures = [typeof(HelpTwo.Sample), typeof(HelpOne.Hidden), typeof(HelpOne.Sample), typeof(HelpOne.Codes)];
        ApiHelpPage RunQuery(object input) => ApiHelpRules.Describe(Parse(input), fixtures);
        test("API help validates defaults, query bounds, exact fields and mode-specific options", () =>
        {
            var search = Parse(new { mode = "search", query = " X " });
            Check(search is { Limit: 20, Offset: 0, Query: "X", Assembly: "all" });
            Check(Parse(new { mode = "type", query = "X" }).Limit == 50);
            Check(Parse(new { mode = "type", query = new string('x', 200), limit = 100 }).Limit == 100);
            Check(Parse(new { mode = "search", query = new string('x', 120), limit = 50 }).Limit == 50);
            object[] invalid = [new { mode = "search" }, new { query = "a" }, new { mode = "type", query = " " },
                new { mode = "search", query = new string('x', 121) }, new { mode = "type", query = new string('x', 201) },
                new { mode = "search", query = "a", memberKind = "all" }, new { mode = "search", query = "a", memberFilter = "x" },
                new { mode = "type", query = "a", memberFilter = "" }, new { mode = "type", query = "a", memberKind = "fields" },
                new { mode = "type", query = "a", limit = 101 }, new { mode = "search", query = "a", limit = 51 },
                new { mode = "type", query = "a", offset = -1 }, new { mode = "type", query = "a", limit = 1.5 },
                new { mode = "type", query = "a", assembly = "Other" }, new { mode = "type", query = "a", extra = true }];
            foreach (var input in invalid)
            {
                try { Parse(input); throw new Exception("Expected rejection."); }
                catch (BridgeException e) when (e.Code == "invalid_api_help_request") { }
            }
        });
        test("API help search pages exported types deterministically without internal types", () =>
        {
            var first = RunQuery(new { mode = "search", query = "HELP", limit = 2 });
            Check(first.TotalCount == 3 && first.Truncated && first.Types![0].FullName == "HelpOne.Codes");
            var last = RunQuery(new { mode = "search", query = "help", offset = 2, limit = 2 });
            Check(!last.Truncated && last.Types!.Single().FullName == "HelpTwo.Sample");
            var empty = RunQuery(new { mode = "search", query = "help", offset = int.MaxValue });
            Check(!empty.Truncated && empty.Types!.Length == 0);
        });
        test("API help resolves exact qualified types, not ambiguous or missing simple names", () =>
        {
            var ambiguous = RunQuery(new { mode = "type", query = "Sample", limit = 1 });
            Check(ambiguous is { Status: "ambiguous", TotalCount: 2, Truncated: true, Members: null } &&
                ambiguous.Candidates!.Single().FullName == "HelpOne.Sample");
            Check(RunQuery(new { mode = "type", query = "HelpOne.Hidden" }).Status == "not_found");
            Check(RunQuery(new { mode = "type", query = "System.String" }).Status == "not_found");
            Check(RunQuery(new { mode = "type", query = "HelpTwo.Sample" }).Type!.FullName == "HelpTwo.Sample");
        });
        test("API help lists constructors, properties, generic overloads and ref/out without executing code", () =>
        {
            var all = RunQuery(new { mode = "type", query = "HelpOne.Sample" });
            Check(all.Status == "ok" && all.TotalCount == 4 && !all.Truncated);
            Check(all.Members![0].Signature == "public Sample(int id)");
            Check(all.Members![3].Signature == "public int? Size { get; }");
            var page = RunQuery(new { mode = "type", query = "HelpOne.Sample", memberFilter = "fin",
                memberKind = "methods", limit = 1 });
            Check(page.Truncated && page.TotalCount == 2 &&
                page.Members!.Single().Signature == "public List<T?>[] Find<T>(ref int id, out string label)");
            var tail = RunQuery(new { mode = "type", query = "HelpOne.Sample", memberKind = "methods", offset = 1 });
            Check(!tail.Truncated && tail.Members!.Single().Signature == "public void Find(int id)");
        });
        test("API help keeps enum aliases, signed values and exact 64-bit constants", () =>
        {
            var result = RunQuery(new { mode = "type", query = "Codes", memberKind = "enumValues" });
            Check(result.Type!.EnumUnderlyingType == "long" && result.TotalCount == 4);
            Check(result.Members!.Select(m => m.Value).SequenceEqual(["9223372036854775807", "-3", "-3", "0"]));
        });
    }
}
