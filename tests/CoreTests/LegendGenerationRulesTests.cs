using System.Text.Json;
using RevitAutoV27;

internal static class LegendGenerationRulesTests
{
    private const string Sample = """{"operationType":"create_family_legend","sourceLegendViewId":11,"templateComponentId":22,"newLegendName":"组件图例","familyTypeIds":[31,32,33]}""";

    private static LegendGenerationRules.Request Parse(string input)
    {
        using var json = JsonDocument.Parse(input);
        return LegendGenerationRules.Parse(json.RootElement);
    }

    private static void Reject(Action action)
    {
        try { action(); }
        catch (BridgeException ex) when (ex.Code == "invalid_family_legend") { return; }
        throw new Exception("Unsafe family legend input or readback was accepted.");
    }

    public static void Run(Action<string, Action> test)
    {
        test("legend template, explicit ids and deterministic grid defaults", () =>
        {
            var r = Parse(Sample);
            if (r.SourceLegendViewId != 11 || r.TemplateComponentId != 22 || r.TextTypeId != null ||
                r.Columns != 4 || r.ViewDirection != null || r.Center(0) != (0, 0) ||
                r.ColumnSpacingMm != 6000 || r.RowSpacingMm != 4000 || r.Center(2) != (12000, 0))
                throw new Exception("Unexpected legend defaults.");
            var grid = Parse(Sample[..^1] + ""","textTypeId":47,"columns":2,"columnSpacingMm":2400,"rowSpacingMm":1200,"originMm":{"xMm":-50,"yMm":10},"viewDirection":"front"}""");
            if (grid.Center(0) != (-50,10) || grid.Center(1) != (2350,10) || grid.Center(2) != (-50,-1190) ||
                grid.TextTypeId != 47 || grid.ViewDirection != "front")
                throw new Exception("Legend row/column coordinates are incorrect.");
        });

        test("legend requests reject invalid templates, names, types and unreviewed fields", () =>
        {
            foreach (var input in new[] {
                Sample.Replace(":11,", ":0,"), Sample.Replace(":11,", ":22,"), Sample.Replace(":22,", ":null,"),
                Sample.Replace("组件图例", "   "), Sample.Replace("组件图例", "bad:name"),
                Sample.Replace("组件图例", new string('x',256)), Sample.Replace("31,32,33", ""),
                Sample.Replace("31,32,33", "31,32,31"), Sample.Replace("31,32,33", "31,9007199254740992"),
                Sample.Replace("31,32,33", "31,1.2"), Sample.Replace("31,32,33", string.Join(",", Enumerable.Range(1,51)))
            }) Reject(() => Parse(input));
            foreach (var extra in new[] { """ "unknown":true """, """ "sourceLegendViewId":23 """,
                """ "originMm":{"xMm":1,"yMm":1,"zMm":0} """, """ "originMm":{"yMm":1} """,
                """ "originMm":null """, """ "textTypeId":0 """, """ "columns":0 """, """ "columns":11 """,
                """ "columnSpacingMm":-1 """, """ "rowSpacingMm":100001 """, """ "viewDirection":"diagonal" """,
                """ "viewDirection":null """, """ "rowSpacingMm":1e400 """ })
                Reject(() => Parse(Sample[..^1] + "," + extra + "}"));
        });

        test("legend maximum grid and supported native directions", () =>
        {
            var r = Parse(Sample.Replace("31,32,33", string.Join(",", Enumerable.Range(100,50)))[..^1] + ""","columns":10}""");
            if (r.FamilyTypeIds.Length != 50 || r.Center(49) != (54000,-16000) ||
                LegendGenerationRules.DirectionCode("plan") != -8 ||
                LegendGenerationRules.DirectionCode("front") != -7 ||
                LegendGenerationRules.DirectionCode("back") != -6)
                throw new Exception("Legend direction or grid boundary failed.");
        });

        test("legend bounds reject invalid or overlapping printed component and label extents", () =>
        {
            LegendGenerationRules.VerifyLayout([new(0,0,1,1),new(1,0,2,1)]);
            Reject(() => LegendGenerationRules.VerifyLayout([new(0,0,1,1),new(0.99,0,2,1)]));
            Reject(() => LegendGenerationRules.VerifyLayout([new(0,0,1,double.NaN)]));
            Reject(() => LegendGenerationRules.VerifyLayout([new(1,0,1,1)]));
        });

        test("legend readback detects extra template components, omitted labels and swapped types", () =>
        {
            var r = Parse(Sample);
            LegendGenerationRules.VerifyBindings(r, [31,32,33], 3, 0);
            LegendGenerationRules.VerifyBindings(r with { TextTypeId = 99 }, [31,32,33], 3, 3);
            Reject(() => LegendGenerationRules.VerifyBindings(r, [31,33,32], 3, 0));
            Reject(() => LegendGenerationRules.VerifyBindings(r, [31,32,33], 4, 0));
            Reject(() => LegendGenerationRules.VerifyBindings(r, [31,32], 3, 0));
            Reject(() => LegendGenerationRules.VerifyBindings(r with { TextTypeId = 99 }, [31,32,33], 3, 2));
        });
    }
}
