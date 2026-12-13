using RevitAutoV27;
internal static class MepCoordinationPriorityRulesTests
{
    internal static void Run(Action<string,Action> test){test("local coordination keeps gravity, all checked clearances and native proof",()=>{
        if(MepCoordinationPriorityRules.AllowsLocalOffset("gravity",2600,2200,true,true) ||
           MepCoordinationPriorityRules.AllowsLocalOffset("duct",2250,2300,true,true) ||
           MepCoordinationPriorityRules.AllowsLocalOffset("tray",2600,2200,false,true) ||
           MepCoordinationPriorityRules.AllowsLocalOffset("pressure",2600,2200,true,false) ||
           !MepCoordinationPriorityRules.AllowsLocalOffset("duct",2200,2200,true,true)) throw new Exception();
    });
    test("paired tray checks conservative physical spacing without counting diagonal slack",()=>{
        double[] a=[0,0,0,100,100,100];
        if(MepCoordinationExecutionRules.ConservativeAxisSeparationMm(a,[0,0,150,10,10,160])!=50||
           MepCoordinationExecutionRules.ConservativeAxisSeparationMm(a,[140,140,0,160,160,10])!=40)
            throw new Exception("Unproven tray spacing.");
        try{MepCoordinationExecutionRules.ConservativeAxisSeparationMm(a,[0,0,0,1,2,double.NaN]);throw new Exception();}
        catch(ArgumentException){}
    });
    }
}

