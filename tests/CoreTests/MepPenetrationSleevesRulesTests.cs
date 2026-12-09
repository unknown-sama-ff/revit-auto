using System.Text.Json;
using RevitAutoV27;

internal static class MepPenetrationSleevesRulesTests
{
    internal static void Run(Action<string,Action> test)
    {
        const string row="""{"registrationId":"S-1","pipeId":2,"linkInstanceId":3,"linkedHostId":4,"thicknessMm":200,"diameterMm":80,"center":{"xMm":45,"yMm":50,"zMm":-2500}}""";
        const string duct = """{"registrationId":"S-2","ductId":5,"linkInstanceId":3,"linkedHostId":4,"thicknessMm":200,"widthMm":400,"heightMm":250,"symbolId":9,"center":{"xMm":45,"yMm":50,"zMm":-2500}}""";
        static MepPenetrationSleevesRules.Input Parse(string rows){
            using var j=JsonDocument.Parse("{\"symbolId\":1,\"levelId\":7,\"penetrations\":["+rows+"]}");
            return MepPenetrationSleevesRules.Parse(j.RootElement); }
        test("sleeve registration binds pipe, link, host, native dimensions and mm center",()=>{
            var s=Parse(row); var r=s.Rows.Single(); if(s.SymbolId!=1||s.LevelId!=7||r.LinkedHostId!=4||r.Z!=-2500||r.ThicknessMm!=200||r.CurveId!=2||r.PipeId!=2||r.DiameterMm!=80||r.DuctId!=null||r.WidthMm!=null||r.HeightMm!=null||r.SymbolId!=null)throw new Exception("Wrong sleeve contract."); });
        test("sleeve rejects missing evidence, duplicate physical or ledger records and opening flags",()=>{
            foreach(var bad in new[]{"",row+","+row,row+","+row.Replace("S-1","S-2"),row.Replace("S-1"," "),row.Replace(":200",":0"),row.Replace("linkedHostId","unverifiedHost"),row.Replace("\"pipeId\":2","\"holeCut\":true,\"pipeId\":2"),row.Replace("-2500","1e300")}){
                try{Parse(bad);}catch(BridgeException){continue;}throw new Exception("Unsafe registration accepted."); }});
        test("rectangular sleeve preserves native duct dimensions and per-row symbol with top-level fallback", () =>
        {
            var input = Parse(row + "," + duct);
            var rect = input.Rows[1];
            if (rect.CurveId != 5 || rect.DuctId != 5 || rect.PipeId != null || rect.DiameterMm != null ||
                rect.WidthMm != 400 || rect.HeightMm != 250 || (rect.SymbolId ?? input.SymbolId) != 9 ||
                (input.Rows[0].SymbolId ?? input.SymbolId) != 1 ||
                Parse(duct.Replace(",\"symbolId\":9", "")).Rows[0].SymbolId != null)
                throw new Exception("Rectangular sleeve contract is not lossless.");
        });
        test("rectangle requires both dimensions and never accepts mixed round fields", () =>
        {
            foreach (var bad in new[]
            {
                duct.Replace(",\"widthMm\":400", ""), duct.Replace(",\"heightMm\":250", ""),
                duct.Replace(",\"ductId\":5", ""), duct.Replace("\"ductId\":5", "\"pipeId\":2,\"ductId\":5"),
                duct.Replace("\"heightMm\":250", "\"heightMm\":250,\"diameterMm\":80"),
                duct.Replace("\"heightMm\":250", "\"heightMm\":0"),
                duct.Replace("\"symbolId\":9", "\"symbolId\":null"),
                row.Replace("\"diameterMm\":80", "\"diameterMm\":80,\"widthMm\":null")
            })
            {
                try { Parse(bad); } catch (BridgeException) { continue; }
                throw new Exception("Incomplete or mixed sleeve row accepted.");
            }
        });
        test("a crossing cannot repeat with another receipt, shape or sleeve symbol", () =>
        {
            foreach (var docs in new[]
            {
                duct + "," + duct.Replace("S-2", "S-3").Replace("\"symbolId\":9", "\"symbolId\":10"),
                row + "," + duct.Replace("\"ductId\":5", "\"ductId\":2")
            })
            {
                try { Parse(docs); } catch (BridgeException) { continue; }
                throw new Exception("Duplicate physical crossing was accepted.");
            }
        });
    }
}
