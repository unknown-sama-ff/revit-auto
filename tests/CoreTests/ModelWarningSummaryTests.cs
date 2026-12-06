using System.Text.Json;

namespace RevitAutoV27;

internal static class ModelWarningSummaryTests
{
    public static void Run(Action<string, Action> test)
    {
        static JsonElement Build(params ModelWarningSummary.Row[] rows) =>
            JsonSerializer.SerializeToElement(ModelWarningSummary.Build(rows),
                new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });

        test("warning summary uses stable definition and severity instead of translated description", () =>
        {
            var id = Guid.NewGuid();
            var other = Guid.NewGuid();
            var result = Build(new(id, "Warning", "One", () => [4]),
                new(id, "Warning", "Translated", () => [5]),
                new(id, "Error", "One", () => [6]),
                new(other, "Warning", "One", () => [7]));
            var groups = result.GetProperty("groups");
            if (result.GetProperty("totalWarnings").GetInt32() != 4 || groups.GetArrayLength() != 3 ||
                groups[0].GetProperty("failureDefinitionId").GetGuid() != id ||
                groups[0].GetProperty("severity").GetString() != "Warning" ||
                groups[0].GetProperty("count").GetInt32() != 2)
                throw new Exception("Grouping or ranking lost native warning identity.");
        });
        test("warning summary bounds groups, examples and IDs without reporting a partial count as total", () =>
        {
            var id = Guid.NewGuid();
            var calls = 0;
            var repeated = Enumerable.Repeat(new ModelWarningSummary.Row(id, "Warning", new string('x', 300),
                () => { calls++; return Enumerable.Range(0, 15).Select(i => (long)i); }), 5);
            var unique = Enumerable.Range(0, 35).Select(_ => new ModelWarningSummary.Row(Guid.NewGuid(),
                "Warning", "Other", () => []));
            var result = Build(repeated.Concat(unique).ToArray());
            var groups = result.GetProperty("groups");
            var first = groups[0];
            var examples = first.GetProperty("examples");
            if (result.GetProperty("totalWarnings").GetInt32() != 40 || result.GetProperty("uniqueTypes").GetInt32() != 36 ||
                groups.GetArrayLength() != 30 || !result.GetProperty("truncated").GetBoolean() ||
                first.GetProperty("count").GetInt32() != 5 || !first.GetProperty("examplesTruncated").GetBoolean() ||
                examples.GetArrayLength() != 3 || calls != 3 ||
                examples[0].GetProperty("failingElementIds").GetArrayLength() != 12 ||
                !examples[0].GetProperty("truncated").GetBoolean())
                throw new Exception("Warning summary collapsed counts or exceeded bounded evidence.");
        });
        test("no warnings returns an exact empty summary", () =>
        {
            var result = Build();
            if (result.GetProperty("totalWarnings").GetInt32() != 0 ||
                result.GetProperty("groups").GetArrayLength() != 0 || result.GetProperty("truncated").GetBoolean())
                throw new Exception("Empty warnings are not a truncated or unknown result.");
        });
    }
}
