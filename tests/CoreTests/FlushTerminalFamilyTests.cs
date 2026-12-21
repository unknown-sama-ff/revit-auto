using System.Text.Json;
using RevitAutoV27;

internal static class FlushTerminalFamilyTests
{
    internal static void Run(Action<string, Action> test)
    {
        foreach (var windowKind in new[]{"hosted_window","hosted_smoke_awning"})
            test($"Standalone hosted window validates {windowKind} geometry and refuses inline load",() =>
            {
                var op=Input("ExhaustAir");op.Remove("systemType");op["geometryKind"]=windowKind;
                op["familyName"]="RA_自建_测试窗";op["saveRfaPath"]="RA_自建_测试窗.rfa";
                op["widthMm"]=3000;op["heightMm"]=600;op["depthMm"]=80;op["count"]=3;
                Check(op);
                foreach (var (key,value) in new (string,object)[]{("count",0),("count",1),("depthMm",50),("heightMm",250),("loadIntoProject",true),("saveRfaPath","wrong.rfa")})
                {
                    try{Check(new Dictionary<string,object>(op){[key]=value});throw new Exception(key);}
                    catch(BridgeException){}
                }
            });
        test("Seismic support requires lateral side, open rise and explicit coordination artifact", () =>
        {
            var op=Input("ExhaustAir");op.Remove("systemType");
            op["familyName"]="RA_自建_抗震支吊架";op["saveRfaPath"]="RA_自建_抗震支吊架.rfa";
            op["geometryKind"]="mep_support_frame";op["frameWidthMm"]=15;op["depthMm"]=40;
            foreach (var side in new[]{"left","right"}) {op["seismicBrace"]=side;Check(op);}
            foreach(var (key,value) in new (string,object)[]{("seismicBrace","up"),("heightMm",239),("frameWidthMm",41),("loadIntoProject",true),("familyName","Other")})
            {
                try{Check(new Dictionary<string,object>(op){[key]=value});throw new Exception(key);}
                catch(BridgeException){}
            }
        });
        const string kind = "mep_duct_terminal_flush";
        static Dictionary<string, object> Input(string system) => new()
        {
            ["operationType"]="generate_parametric_family", ["geometryKind"]="mep_duct_terminal_flush",
            ["familyName"]="Terminal", ["widthMm"]=600, ["heightMm"]=400, ["depthMm"]=15,
            ["templatePath"]="metric.rft", ["saveRfaPath"]="terminal.rfa", ["loadIntoProject"]=false,
            ["systemType"]=system
        };
        static void Check(Dictionary<string, object> op) =>
            ParametricFamilyGeneratorRules.Validate(JsonSerializer.SerializeToElement(op));
        test("Mixed tray tee fits three independent rectangular profiles in isolated RFA", () =>
        {
            var q=Input("ExhaustAir");
            foreach(var k in new[]{"systemType","widthMm","heightMm","depthMm"})q.Remove(k);
            q["geometryKind"]="mep_mixed_tray_tee";
            q["familyName"]="RA_自建_桥架水平三通";
            q["westWidthMm"]=400;q["westHeightMm"]=150;
            q["eastWidthMm"]=600;q["eastHeightMm"]=200;
            q["branchWidthMm"]=800;q["branchHeightMm"]=200;q["armExtensionMm"]=100;
            Check(q);
            if(!ParametricFamilyGeneratorRules.IsIsolatedArtifact("mep_mixed_tray_tee"))throw new Exception("Artifact not isolated.");
            foreach(var k in new[]{"branchHeightMm","westWidthMm","armExtensionMm","loadIntoProject"}){
                var bad=new Dictionary<string,object>(q);
                bad[k]=k=="loadIntoProject"?(object)true:0;
                try{Check(bad);throw new Exception("Accepted invalid profile property "+k);}
                catch(BridgeException){}
            }
        });
        foreach (var system in new[] { "SupplyAir", "ExhaustAir", "ReturnAir" })
            test($"Flush terminal accepts {system}", () => Check(Input(system)));
        test("Flush terminal readback rejects an inward neck, reversed port and extra connectors", () =>
        {
            static bool Verify(double min=0, double max=15, double dist=0, double normal=-1, int count=1) =>
                ParametricFamilyGeneratorRules.FlushEnvelopeMatches(min,max,15,dist,normal,count);
            if (!Verify() || Verify(min:-.01) || Verify(max:14.9) || Verify(dist:.1) ||
                Verify(normal:1) || Verify(count:2) || Verify(min:double.NaN))
                throw new Exception("Invalid flush readback contract.");
        });
        test("Flush terminal is isolated from project operations", () =>
        {
            if (!ParametricFamilyGeneratorRules.IsIsolatedArtifact(kind)) throw new Exception("Expected isolation.");
        });
        foreach (var (field, value) in new (string, object)[] {
            ("depthMm",0), ("depthMm",501), ("heightMm",1), ("widthMm",0), ("systemType","Sanitary"),
            ("loadIntoProject",true), ("templatePath","template.rfa"), ("saveRfaPath","model.rvt"),
            ("pressureClass","PN16"), ("lengthMm",500) })
            test($"Flush terminal rejects {field}={value}", () =>
            {
                var input = Input("ExhaustAir"); input[field] = value;
                try { Check(input); } catch (BridgeException) { return; }
                throw new Exception("Invalid terminal configuration was accepted.");
            });
    }
}
