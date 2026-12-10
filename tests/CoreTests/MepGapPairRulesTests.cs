using RevitAutoV27;
internal static class MepGapPairRulesTests{
 internal static void Run(Action<string,Action> test){
 test("RFI rejects missing and incomplete refinement evidence",()=>{
   foreach(var value in new[]{"[]","[{}]","[{\"reference\":\"A\",\"original\":\"B\",\"adjusted\":\"C\",\"basis\":\" \"}]"}) {
      using var json=System.Text.Json.JsonDocument.Parse(value);
      try { RefinedCoordinationRfi.Read(json.RootElement,true); } catch(BridgeException){continue;}
      throw new Exception("Invalid evidence was accepted.");
   }
   using var valid=System.Text.Json.JsonDocument.Parse("[{\"reference\":\"A\",\"original\":\"B\",\"adjusted\":\"C\",\"basis\":\"D\"}]");
   if(RefinedCoordinationRfi.Read(valid.RootElement,true)?.GetArrayLength()!=1)throw new Exception();
 });
 var a=new MepGapPairRules.Port(1,0,"duct","system-1","rect",200,100,0,0,0,1,0,0);
 var b=a with {Owner=2,X=1000,Dx=-1};
 test("corner requires exact service, forward rays, a horizontal intersection, and stock",()=>{
    var e=b with {X=1800,Y=1600,Dx=0,Dy=-1};
    if(MepGapPairRules.Corner(a,e,600)!=(1800d,0d,0d))throw new Exception("Clear 90 degree geometry was lost.");
    foreach(var bad in new[]{e with {System="other"},e with {Y=500},e with {Dy=1},e with {Z=1},e with {H=120},e with {Open=false}})
        if(MepGapPairRules.Corner(a,bad,600)!=null)throw new Exception("Unsafe corner was accepted.");
 });
 test("gap facing exact pair",()=>{if(MepGapPairRules.Find([a,b]).Single().Reason!="unique_exact")throw new Exception();});
 test("gap ambiguous pairs never authorize",()=>{var r=MepGapPairRules.Find([a,b,b with {Owner=3,X=2000}]);if(r.Length!=2||r.Any(e=>e.Reason!="ambiguous"))throw new Exception();});
 test("gap different sizes require review",()=>{if(MepGapPairRules.Find([a,b with {H=120}]).Single().Reason!="transition_review")throw new Exception();});
 test("gap rejects incompatible or malformed ports",()=>{foreach(var bad in new[]{b with {System=""},b with {System="system-2"},b with {Open=false},b with {X=-1000},b with {Dx=1},b with {Y=6},b with {Dx=double.NaN}})if(MepGapPairRules.Find([a,bad]).Length!=0)throw new Exception();});
 }
}
