using RevitAutoV27;
internal static class BatchRollbackRulesTests
{
    internal static void Run(Action<string,Action> test) {
        var a=new BatchRollbackRules.Stamp(1,"example",Guid.NewGuid());
        test("batch rollback requires complete creation-only native delta",()=>{
            if(!BatchRollbackRules.CanOfferRollback(true,[a],[1],[1],[]) ||
                BatchRollbackRules.CanOfferRollback(false,[a],[1],[],[]) ||
                BatchRollbackRules.CanOfferRollback(true,[a],[1],[2],[]) ||
                BatchRollbackRules.CanOfferRollback(true,[a],[1],[],[2]))throw new Exception();
        });
        test("rollback refuses stale versions and dependent cascade effects",()=>{
            if(BatchRollbackRules.MatchesCurrent([a],[a with {Version=Guid.NewGuid()}]) ||
                BatchRollbackRules.SafeDeleteEffect([a],[1,2],[],[],true) ||
                BatchRollbackRules.SafeDeleteEffect([a],[1],[2],[],true) ||
                !BatchRollbackRules.SafeDeleteEffect([a],[1],[],[],true))throw new Exception();
        });
    }
}
