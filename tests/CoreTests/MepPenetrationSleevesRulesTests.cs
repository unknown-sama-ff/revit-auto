using System.Text.Json;
using RevitAutoV27;

internal static class MepPenetrationSleevesRulesTests
{
    internal static void Run(Action<string,Action> test)
    {
        test("verified tray crossing admits only its two elements against the exact linked host",()=>{
            var pair=new MepPenetrationSleevesRules.VerifiedTrayWallPair(11,12,13,14);
            if(!pair.Matches(11,13,14) || !pair.Matches(12,13,14) || pair.Matches(15,13,14) ||
                pair.Matches(11,null,14) || pair.Matches(11,14,13) || pair.Matches(11,15,14) ||
                pair.Matches(11,13,15) || (pair with { SleeveId=0 }).Matches(11,13,14))
                throw new Exception("Unexpected crossing exemption.");
        });
        test("structural sleeve preflight rejects positive native intersection above tolerance",()=>{
            if(MepPenetrationSleevesRules.IsStructuralClash(0) ||
               MepPenetrationSleevesRules.IsStructuralClash(1e-9) ||
               !MepPenetrationSleevesRules.IsStructuralClash(1.0001e-9)) throw new Exception("Wrong native clash threshold.");
            foreach(var invalid in new[]{double.NaN,double.NegativeInfinity,-1.0}) {
                try { MepPenetrationSleevesRules.IsStructuralClash(invalid); } catch(BridgeException){continue;}
                throw new Exception("Invalid measurement accepted.");
            }
        });
        test("sleeve vertical separation reports minimum Z translation including containment",()=>{
            foreach(var v in new[]{(10d,20d,20d,30d,0d),(10d,24d,20d,30d,4d),
                (13d,15d,10d,30d,5d),(50d,55d,10d,30d,0d)}) {
                if(MepPenetrationSleevesRules.VerticalSeparationDeficitMm(v.Item1,v.Item2,v.Item3,v.Item4)!=v.Item5)
                    throw new Exception("Wrong vertical clearance deficit.");
            }
        });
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
        test("tray sleeve uses an exclusive native tray identity",()=>{
            var tray=duct.Replace("ductId","cableTrayId");
            var r=Parse(tray).Rows.Single();
            if(r.CableTrayId!=5||r.CurveId!=5||r.DuctId.HasValue||r.PipeId.HasValue||r.WidthMm!=400||r.HeightMm!=250)
                throw new Exception("Lost native tray sleeve contract.");
            foreach(var bad in new[]{tray.Replace("\"cableTrayId\":5","\"ductId\":5,\"cableTrayId\":5"),tray.Replace(",\"heightMm\":250",""),duct+","+tray.Replace("S-2","S-3")}){
                try{Parse(bad);}catch(BridgeException){continue;}throw new Exception("Unsafe tray registration accepted.");}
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

        const string generationRound = """{"operationType":"generate_parametric_family","geometryKind":"mep_penetration_sleeve_round","familyName":"Sleeve-R","saveRfaPath":"out.rfa","loadIntoProject":false,"innerDiameterMm":85,"lengthMm":230}""";
        const string generationRect = """{"operationType":"generate_parametric_family","geometryKind":"mep_penetration_sleeve_rectangular","familyName":"Sleeve-Q","saveRfaPath":"out.rfa","templatePath":"Metric Generic Model.rft","loadIntoProject":false,"innerWidthMm":404,"innerHeightMm":255,"wallThicknessMm":4,"lengthMm":210}""";
        static (double, double, double, double) GenerationDimensions(string source)
        {
            using var doc = JsonDocument.Parse(source);
            ParametricFamilyGeneratorRules.Validate(doc.RootElement);
            return ParametricFamilyGeneratorRules.ReadSleeveDimensions(doc.RootElement);
        }
        test("round sleeve artifact uses clear bore and default shell thickness, with optional metric template", () =>
        {
            if (GenerationDimensions(generationRound) != (85, 85, 3, 230) ||
                !ParametricFamilyGeneratorRules.IsIsolatedArtifact("mep_penetration_sleeve_round"))
                throw new Exception("Unexpected round sleeve geometry contract.");
            var registration = Parse(row).Rows.Single();
            var d = GenerationDimensions(generationRound);
            if (d.Item1 < registration.DiameterMm || d.Item4 < registration.ThicknessMm)
                throw new Exception("Round generation clear opening cannot cover the placement fixture.");
        });
        test("rectangular sleeve preserves distinct net width and height required by placement", () =>
        {
            var d = GenerationDimensions(generationRect);
            var registered = Parse(duct).Rows.Single();
            if (d != (404, 255, 4, 210) || !ParametricFamilyGeneratorRules.IsIsolatedArtifact("mep_penetration_sleeve_rectangular") ||
                d.Item1 < registered.WidthMm || d.Item2 < registered.HeightMm || d.Item4 < registered.ThicknessMm)
                throw new Exception("Rectangular generation and registration are not size-compatible.");
        });
        test("sleeve generator bounds minimum, default and gross outside dimensions independently", () =>
        {
            if (GenerationDimensions(generationRound.Replace("85", "9999").Replace("230", "10000").Replace("\"lengthMm\"", "\"wallThicknessMm\":0.5,\"lengthMm\"")) != (9999, 9999, .5, 10000))
                throw new Exception("Inclusive upper outside diameter bound is not accepted.");
            foreach (var bad in new[]
            {
                generationRound.Replace("85", "9999"), generationRound.Replace("85", "0"),
                generationRound.Replace("85", "1e300"), generationRound.Replace("230", "0.99"),
                generationRect.Replace("\"wallThicknessMm\":4", "\"wallThicknessMm\":0.49"),
                generationRect.Replace("\"wallThicknessMm\":4", "\"wallThicknessMm\":100.1"),
                generationRect.Replace("\"wallThicknessMm\":4", "\"wallThicknessMm\":null")
            })
            {
                try { _ = GenerationDimensions(bad); } catch (BridgeException) { continue; }
                throw new Exception("Out-of-bounds sleeve was accepted.");
            }
        });
        test("sleeve artifact rejects mixed dimensions, opening properties, loading and missing output", () =>
        {
            foreach (var bad in new[]
            {
                generationRound.Replace("\"innerDiameterMm\":85", "\"innerDiameterMm\":85,\"innerWidthMm\":85"),
                generationRound.Replace("\"innerDiameterMm\":85", "\"innerDiameterMm\":85,\"holeCut\":true"),
                generationRound.Replace("\"innerDiameterMm\":85", "\"innerDiameterMm\":85,\"innerDiameterMm\":90"),
                generationRect.Replace(",\"innerHeightMm\":255", ""), generationRect.Replace("255", "\"255\""),
                generationRound.Replace("false", "true"), generationRound.Replace(",\"loadIntoProject\":false", ""),
                generationRound.Replace(",\"saveRfaPath\":\"out.rfa\"", ""),
                generationRect.Replace("Model.rft", "Model.rfa")
            })
            {
                try { _ = GenerationDimensions(bad); } catch (BridgeException) { continue; }
                throw new Exception("Unsafe or mixed sleeve generator request was accepted.");
            }
        });
        test("generated sleeve only accepts standalone atomic plan and separate load", () =>
        {
            using var one = JsonDocument.Parse("[" + generationRound + "]");
            var ops = PlanRules.Validate(one.RootElement);
            if (ops.Count != 1 || PlanExecutionRules.Groups(ops, PlanExecutionRules.Atomic).Length != 0)
                throw new Exception("Atomic sleeve planner failed to preserve the isolated operation.");
            var noGroup = false;
            try { _ = PlanExecutionRules.Groups(ops, PlanExecutionRules.GroupIsolated); }
            catch (BridgeException) { noGroup = true; }
            if (!noGroup) throw new Exception("Sleeve unexpectedly accepted group-isolated generation.");
            using var two = JsonDocument.Parse("[" + generationRound + "," + generationRect + "]");
            try { _ = PlanRules.Validate(two.RootElement); } catch (BridgeException) { return; }
            throw new Exception("Two irreversible artifact operations unexpectedly accepted in one plan.");
        });

    }
}

