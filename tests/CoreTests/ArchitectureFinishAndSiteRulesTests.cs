using System.Text.Json;
using RevitAutoV27;
using R = RevitAutoV27.ArchitectureFinishAndSiteRules;

internal static class ArchitectureFinishAndSiteRulesTests
{
    private static JsonElement Op(string text) => JsonDocument.Parse(text).RootElement.Clone();
    private static void Reject(Action action)
    {
        try { action(); }
        catch (BridgeException ex) when (ex.Code == "invalid_operation") { return; }
        throw new Exception("Expected invalid_operation.");
    }

    public static void Run(Action<string, Action> test)
    {
        test("room finish needs an explicit room and at least one strict specification", () =>
        {
            R.Validate(Op("""{"operationType":"create_room_finishes","roomId":10,"floorFinish":{"floorTypeId":11,"heightOffsetMm":-15}}"""));
            R.Validate(Op("""{"operationType":"create_room_finishes","roomId":10,"wallFinish":{"wallTypeId":13,"baseOffsetMm":2,"heightMm":120,"joinToHostWall":true}}"""));
            foreach (var fields in new[] { "", ""","floorFinish":{"floorTypeId":0}""",
                ""","floorFinish":{"floorTypeId":11,"guess":true}""", ""","wallFinish":{"wallTypeId":11,"heightMm":0}""",
                ""","wallFinish":{"wallTypeId":11,"heightMm":10,"joinToHostWall":1}""",
                ""","floorFinish":{"floorTypeId":11,"heightOffsetMm":1e999}""" })
                Reject(() => R.Validate(Op("{\"operationType\":\"create_room_finishes\",\"roomId\":10" + fields + "}")));
        });
        const string wall = """
            {"operationType":"split_multilayer_wall","elementId":14,"coreTypeId":15,"joinFinishToCore":true,
             "finishLayers":[{"side":"exterior","typeId":16},{"side":"interior","typeId":17},
                            {"side":"exterior","typeId":18,"offsetFromCoreMm":10}]}
            """;
        R.Layer[] source = [new(25, 1), new(10, 2), new(180, 3), new(15, 4)];
        R.Layer[] Type(long type) => type switch
        {
            16 => [source[1]], 17 => [source[3]], 18 => [source[0]], _ => []
        };
        test("wall split preserves asymmetric core position and resolves shells core outwards", () =>
        {
            var result = R.Resolve(Op(wall), source, 2, 2, [source[2]], Type);
            if (result.WallCoreShiftMm != -10 || result.OuterMm != 35 || result.InnerMm != 15 ||
                result.Layers[2].GapMm != 10 || result.CoreMm != 180) throw new Exception("Incorrect asymmetric shell offsets.");
        });
        test("floor split validates positive IDs, layer side/count, exact source materials and widths", () =>
        {
            var floor = wall.Replace("multilayer_wall", "multilayer_floor").Replace("exterior", "top")
                .Replace("interior", "bottom").Replace(",\"joinFinishToCore\":true", "");
            var f = Op(floor);
            R.Resolve(f, source, 2, 2, [source[2]], Type);
            Reject(() => R.Resolve(f, source, 2, 2, [new(180, 99)], Type));
            Reject(() => R.Resolve(f, source, 2, 2, [source[2]], _ => [new(22, 2)]));
            Reject(() => R.Resolve(f, source, 2, 2, [source[2]], _ => [source[0], source[1]]));
            Reject(() => R.Resolve(f, source, -1, 2, [source[2]], Type));
            Reject(() => R.Resolve(Op(floor.Replace("Mm\":10", "Mm\":11")), source, 2, 2, [source[2]], Type));
            Reject(() => R.Validate(Op(floor.Replace("top", "exterior"))));
            Reject(() => R.Validate(Op(floor.Replace("Id\":15", "Id\":-1"))));
            Reject(() => R.Validate(Op(floor.Replace("typeId", "autoType"))));
            foreach (var count in new[] { 0, 7 })
            {
                var layers = Enumerable.Repeat(new { side = "top", typeId = 4 }, count);
                Reject(() => R.Validate(JsonSerializer.SerializeToElement(new
                    { operationType = R.SplitFloor, elementId = 2, coreTypeId = 3, finishLayers = layers })));
            }
        });
        test("host split never loses a layer or permits an unreviewed face gap", () =>
        {
            var missing = Op("""{"operationType":"split_multilayer_wall","elementId":14,"coreTypeId":15,"finishLayers":[{"side":"exterior","typeId":16}]}""");
            Reject(() => R.Resolve(missing, source, 2, 2, [source[2]], Type));
            Reject(() => R.Validate(Op(wall.Replace("Mm\":10", "Mm\":-10"))));
            Reject(() => R.Validate(Op(wall.Replace("true", "null"))));
            Reject(() => R.Validate(Op(wall.Replace("exterior", "top"))));
            Reject(() => R.Validate(Op(wall.Replace("elementId", "hostId"))));
        });
        test("excavation needs two distinct explicit native IDs and forbids extra fields", () =>
        {
            const string s = """{"operationType":"excavate_toposolid","toposolidId":31,"cutterElementId":32}""";
            R.Validate(Op(s));
            R.Validate(Op(s.Replace("32", "32,\"dependencies\":[\"source\"]")));
            Reject(() => R.Validate(Op(s.Replace("32", "32,\"dependencies\":[null]"))));
            foreach (var bad in new[] { "31", "0", "-3", "null", "\"@auto\"", "0.2", "32,\"force\":true", "32,\"cutterElementId\":33" })
                Reject(() => R.Validate(Op(s.Replace("32", bad))));
        });
    }
}
