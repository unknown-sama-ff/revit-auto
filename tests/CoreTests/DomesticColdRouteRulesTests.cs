using RevitAutoV27;
using P=RevitAutoV27.DomesticColdRouteRules.PortEvidence;

static class DomesticColdRouteRulesTests
{
    internal static void Run()
    {
        var a=new P(1,0,"zone-A","cad-port-a",10,20); var b=new P(2,1,"zone-A","cad-port-b",10,20);
        DomesticColdRouteRules.Validate([a,b],"zone-A",1);
        DomesticColdRouteRules.RequireScopeMerged([100L,100L,100L],1,1);
        static bool Proof(long? source,long? after,long type,long[] reported,long[] proven) =>
            DomesticColdRouteRules.MergeProven(10,type,source,after,[1,2],[3,4],reported,proven);
        if(!Proof(null,null,10,[1,2],[3,4]) || !Proof(9,9,10,[1,2,3,4],[]) ||
            Proof(9,null,10,[1,2],[3,4]) || Proof(null,null,11,[1,2],[3,4]) ||
            Proof(null,null,10,[1,2,88],[3,4]) || Proof(null,null,10,[1],[3,4]) ||
            Proof(null,null,10,[],[1,2,3,4])) throw new Exception("Cold merge evidence mismatch.");
        static bool WrapProof(long[] reported,long[] covered) =>
            DomesticColdRouteRules.MergeProven(10,10,null,null,[1,2],[3,4],reported,[3,4],covered);
        if(!WrapProof([1,2,30,31],[30,31]) || !WrapProof([1,2],[30,31]) ||
            WrapProof([1,2,30,88],[30,31]) || WrapProof([1,30],[30,31]) ||
            WrapProof([1,2,30],[2,30])) throw new Exception("Cold merge insulation evidence mismatch.");
        static bool FittingWrap(double thickness,bool added,bool fitting,bool host) =>
            DomesticColdRouteRules.IsOwnedNewFittingWrap(30,31,8,thickness,8,15,added,fitting,host);
        if(!FittingWrap(15,true,true,true) || FittingWrap(15,false,true,true) ||
            FittingWrap(15,true,false,true) || FittingWrap(15,true,true,false) ||
            FittingWrap(14.5,true,true,true)) throw new Exception("Derived insulation ownership mismatch.");
        static void Reject(Action a){try{a();}catch(ArgumentException){return;}catch(InvalidOperationException){return;}throw new Exception("Expected cold route rejection.");}
        Reject(()=>DomesticColdRouteRules.Validate([a,b with {ZoneKey="zone-B"}],"zone-A",1));
        Reject(()=>DomesticColdRouteRules.Validate([a,b with {CadReference=""}],"zone-A",1));
        Reject(()=>DomesticColdRouteRules.Validate([a,b with {SystemTypeId=11}],"zone-A",1));
        Reject(()=>DomesticColdRouteRules.Validate([a,b with {PipeTypeId=21}],"zone-A",1));
        Reject(()=>DomesticColdRouteRules.Validate([a,a],"zone-A",1));
        Reject(()=>DomesticColdRouteRules.Validate([a,b],"zone-A",2));
        Reject(()=>DomesticColdRouteRules.RequireScopeMerged([100L,101L],1,1));
        Reject(()=>DomesticColdRouteRules.RequireScopeMerged([100L],1,0));
        Reject(()=>DomesticColdRouteRules.RequireScopeMerged([],0,0));
    }
}
