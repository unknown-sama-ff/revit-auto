using System.Text.Json;
using RevitAutoV27;

internal static class MepRoutingPreferencesRulesTests
{
    internal static void Run(Action<string,Action> test)
    {
        static MepRoutingPreferencesRules.Input Parse(string op,string type,string fittings) {
            using var j=JsonDocument.Parse("{\"operationType\":\""+op+"\",\"typeId\":"+type+",\"fittings\":"+fittings+"}");
            return MepRoutingPreferencesRules.Parse(j.RootElement); }
        test("routing defaults preserve distinct explicit native ids and roles",()=>{
            foreach(var op in new[]{"configure_duct_type","configure_cable_tray_type"}){
                var p=Parse(op,"2","{\"elbow\":10,\"tee\":11,\"cross\":12,\"transition\":13}");
                if(p.TypeId!=2||p.Fittings["cross"]!=12||p.Tray!=(op=="configure_cable_tray_type"))throw new Exception("Wrong routing contract."); }});
        test("routing defaults reject invalid target, aliases, duplicate or unknown fitting roles",()=>{
            foreach(var (op,id,f) in new[]{("configure_pipe_type","2","{\"elbow\":3}"),("configure_duct_type","0","{\"elbow\":3}"),
                ("configure_duct_type","2","{}"),("configure_cable_tray_type","2","{\"bogus\":3}"),("configure_duct_type","2","{\"tee\":3,\"tee\":4}"),
                ("configure_duct_type","2","{\"tee\":3,\"elbow\":3}"),("configure_duct_type","2","{\"tee\":\"@part\"}")}){
                try{Parse(op,id,f);}catch(BridgeException){continue;}throw new Exception("Unsafe routing input accepted."); }});
    }
}
