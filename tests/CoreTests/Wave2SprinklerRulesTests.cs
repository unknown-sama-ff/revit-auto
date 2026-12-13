using RevitAutoV27;
internal static class Wave2SprinklerRulesTests
{
    internal static void Run(Action<string,Action> test)
    {
        test("sprinkler metadata requires an unchanged native owner relationship",()=>{
            const long system=30, member=70, unrelated=80;
            bool Sealed(long id)=>id==member;
            bool Check(long[] before,long[] after)=>Wave2SprinklerRules.HasReviewedWitnessOwners(system,before,after,Sealed);
            if(!Check([system],[system])||!Check([system,member],[system,member])||
               Check([],[])||Check([unrelated],[unrelated])||Check([member],[system])||
               Check([system,unrelated],[system,unrelated])) throw new Exception();
        });
        test("sprinkler internal housekeeping requires two identical explicit seals and no add/delete or owner",()=>{
            static bool Check(string? a,string? b,int x=0,int y=0,bool add=false,bool del=false)=>
                Wave2SprinklerRules.StableHousekeeping(a,b,x,y,add,del);
            if(!Check("seal","seal")||Check(null,null)||Check(" "," ")||Check("seal",null)||
               Check("seal","diff")||Check("s","s",1)||Check("s","s",0,1)||
               Check("s","s",add:true)||Check("s","s",del:true)) throw new Exception();
        });
        test("sprinkler wide duct threshold is strictly greater than 1200 mm",()=>{
            if(Wave2SprinklerRules.NeedsUnderHead(1200)||!Wave2SprinklerRules.NeedsUnderHead(1200.01)) throw new Exception();
        });
        test("sprinkler under-duct projection does not accept a single head as covering an arbitrarily long duct",()=>{
            var g=Wave2SprinklerRules.MissingIntervals(9000,new[]{1700d,5100d});
            if(g.Length!=1 || g[0]!=(6800d,9000d)) throw new Exception();
        });
        test("sprinkler proposal ignores off-footprint heads and tiles the entire missing interval",()=>{
            var g=Wave2SprinklerRules.MissingIntervals(7000,new[]{-1d,7001d,double.NaN});
            var s=Wave2SprinklerRules.ProposalStations(g.Single().Start,g.Single().End);
            if(s.Length!=3 || s[0]>1700 || 7000-s[^1]>1700 || s[1]-s[0]>3400) throw new Exception();
        });
        test("sprinkler standard-coverage beam limits use the correct boundary bin",()=>{
            if(Wave2SprinklerRules.BeamAllowance(299.99)!=0 || Wave2SprinklerRules.BeamAllowance(300)!=60 || Wave2SprinklerRules.BeamAllowance(2100)!=880 || !double.IsNaN(Wave2SprinklerRules.BeamAllowance(double.NaN))) throw new Exception();
        });
    }
}