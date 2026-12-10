using System.Text.Json;
using RevitAutoV27;
using static RevitAutoV27.MepCurveEndpointNudgeRules;

internal static class MepCurveEndpointNudgeTests
{
    private const string V = """{"xMm":0,"yMm":0.35,"zMm":0}""";
    private static JsonElement P(string args) => JsonDocument.Parse("{\"elementId\":17,\"endpoint\":\"end\"," + args + "}").RootElement.Clone();
    private static void Reject(Action action, string code = "invalid_operation")
    {
        try { action(); }
        catch (BridgeException e) when (e.Code == code) { return; }
        throw new Exception($"Expected {code}.");
    }
    internal static void Run(Action<string,Action> test)
    {
        test("MEP endpoint accepts a single lateral offset and defaults to 10 mm", () =>
        {
            var q = Parse(P("\"offset\":" + V));
            if (q.End != 1 || !q.IsOffset || q.Value.Length != .35 || q.MaxMm != 10) throw new Exception();
            if (Parse(P("\"target\":" + V + ",\"maxDisplacementMm\":50")).IsOffset) throw new Exception();
        });
        test("MEP endpoint rejects ambiguous and incomplete endpoint requests", () =>
        {
            Reject(() => Parse(P("\"target\":" + V + ",\"offset\":" + V)));
            Reject(() => Parse(P("\"offset\":{\"xMm\":0,\"yMm\":0}")));
            Reject(() => Parse(P("\"offset\":{\"xMm\":0,\"yMm\":0,\"zMm\":0}")));
            Reject(() => Parse(P("\"target\":" + V + ",\"endpoint\":\"start\"")));
            Reject(() => Parse(P("\"unknown\":1")));
        });
        test("MEP endpoint rejects invalid id, endpoint selector and nonnumeric coordinates", () =>
        {
            JsonElement Read(string s) => JsonDocument.Parse(s).RootElement.Clone();
            var start = P("\"target\":" + V).GetRawText().Replace("\"end\"","\"start\"");
            if (Parse(Read(start)).End != 0) throw new Exception();
            Reject(() => Parse(Read(start.Replace("\"start\"","\"both\""))));
            Reject(() => Parse(Read(start.Replace(":17,",":0,"))));
            Reject(() => Parse(Read(start.Replace("0.35","\"0.35\""))));
        });
        test("MEP endpoint enforces 3D displacement and user limit", () =>
        {
            Reject(() => Parse(P("\"offset\":{\"xMm\":7,\"yMm\":7,\"zMm\":7}")));
            Reject(() => Parse(P("\"target\":" + V + ",\"maxDisplacementMm\":50.001")));
            Reject(() => Parse(P("\"target\":" + V + ",\"maxDisplacementMm\":0")));
            CheckDistance(50,50); Reject(() => CheckDistance(50.001,50)); Reject(() => CheckDistance(double.NaN,10));
        });
        test("MEP endpoint differentiates pinned and grouped", () =>
        {
            CheckEditability(false,false);
            Reject(() => CheckEditability(true,false), "element_pinned");
            Reject(() => CheckEditability(false,true), "element_grouped");
        });
        test("MEP endpoint identifies the failing native constraint stage", () =>
        {
            foreach (var stage in new[] { "set_curve", "regenerate" })
            {
                var e = Blocked(stage + ": native lock");
                if (e.Code != "constraint_blocked" || !e.Message.Contains(stage) || !e.Message.Contains("native lock")) throw new Exception();
            }
        });
        test("MEP endpoint readback verifies far peer identities not just the count", () =>
        {
            CheckReadback(.1,.01,["a:1","b:0"],["b:0","a:1"]);
            Reject(() => CheckReadback(.10001,0,[],[]), "target_not_reached"); Reject(() => CheckReadback(0,.01001,[],[]), "far_end_drifted");
            Reject(() => CheckReadback(0,0,["a:1"],["a:0"]), "far_connections_changed"); Reject(() => CheckReadback(0,0,["a:1"],[]), "far_connections_changed");
            Reject(() => CheckReadback(double.NaN,0,[],[]), "target_not_reached");
        });
    }
}
