using RevitAutoV27;
internal static class MepCoordinationPriorityRulesTests
{
    internal static void Run(Action<string,Action> test)=>test("local coordination keeps gravity, all checked clearances and native proof",()=>{
        if(MepCoordinationPriorityRules.AllowsLocalOffset("gravity",2600,2200,true,true) ||
           MepCoordinationPriorityRules.AllowsLocalOffset("duct",2250,2300,true,true) ||
           MepCoordinationPriorityRules.AllowsLocalOffset("tray",2600,2200,false,true) ||
           MepCoordinationPriorityRules.AllowsLocalOffset("pressure",2600,2200,true,false) ||
           !MepCoordinationPriorityRules.AllowsLocalOffset("duct",2200,2200,true,true)) throw new Exception();
    });
}

