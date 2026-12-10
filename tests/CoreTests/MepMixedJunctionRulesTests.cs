using System.Text.Json;
using RevitAutoV27;

internal static class MepMixedJunctionRulesTests
{
    private static JsonElement Op(string json) => JsonDocument.Parse(json).RootElement.Clone();
    private static void Reject(Action action)
    {
        try { action(); }
        catch (BridgeException) { return; }
        throw new Exception("Invalid mixed-junction input was accepted.");
    }

    public static void Run(Action<string, Action> test)
    {
        test("mixed reducers are explicitly enabled only for tees and crosses", () =>
        {
            if (MepMixedJunctionRules.Validate(Op("""{"operationType":"create_fitting","fittingType":"tee"}""")) is not null ||
                MepMixedJunctionRules.Validate(Op("""{"operationType":"create_fitting","fittingType":"cross","reducerSetbackMm":180}""")) != 180)
                throw new Exception("Explicit opt-in or default was not preserved.");
            foreach (var value in new[] { "true", "null", "-1", "10001", "1e999" })
                Reject(() => MepMixedJunctionRules.Validate(Op($$"""{"operationType":"create_fitting","fittingType":"cross","reducerSetbackMm":{{value}}}""")));
            Reject(() => MepMixedJunctionRules.Validate(Op("""{"operationType":"create_fitting","fittingType":"elbow","reducerSetbackMm":160}""")));
            Reject(() => MepMixedJunctionRules.Validate(Op("""{"operationType":"connect_elements","reducerSetbackMm":160}""")));
        });
        test("adaptive duct measured takeout trims only required stock and protects remote end", () =>
        {
            if(MepMixedJunctionRules.AdaptiveTrimMm(1000,400,180,10,300,600)!=0 ||
               MepMixedJunctionRules.AdaptiveTrimMm(500,400,180,10,100,600)!=100)
                throw new Exception("Incorrect minimum measured trim.");
            Reject(()=>MepMixedJunctionRules.AdaptiveTrimMm(500,400,180,10,99,600));
            Reject(()=>MepMixedJunctionRules.AdaptiveTrimMm(500,400,180,10,100,110));
            Reject(()=>MepMixedJunctionRules.AdaptiveTrimMm(500,double.NaN,180,10,100,600));
            Reject(()=>MepMixedJunctionRules.AdaptiveTrimMm(500,400,180,10,2001,600));
        });
        test("mixed junction rejects insufficient native or retained leg length", () =>
        {
            MepMixedJunctionRules.RequireSpace(1, 350, 180, 3);
            Reject(() => MepMixedJunctionRules.RequireSpace(2, 180, 178, 3));
            Reject(() => MepMixedJunctionRules.RequireSpace(3, 400, 3, 3));
            Reject(() => MepMixedJunctionRules.RequireSpace(1, double.NaN, 180, 3));
        });
    }
}
