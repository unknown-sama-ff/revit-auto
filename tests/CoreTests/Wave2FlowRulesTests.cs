using RevitAutoV27;

internal static class Wave2FlowRulesTests
{
    internal static void Run(Action<string,Action> test)
    {
        test("exhaust probe only reloads a completely scoped family in rollback",()=>{
            if(!Wave2FlowRules.CanProbeExhaustFamily([1,2],[2,1]) ||
                Wave2FlowRules.CanProbeExhaustFamily([1,2],[1]) ||
                Wave2FlowRules.CanProbeExhaustFamily([1,1],[1,1]) ||
                Wave2FlowRules.CanProbeExhaustFamily([],[]) ||
                Wave2FlowRules.CanProbeExhaustFamily([1],[2])) throw new Exception("Family scope mismatch.");
        });
        test("airflow probe requires a bounded evidenced rollback-only scope",()=>{
            var t=new Wave2FlowRules.Input(1,2,.75,"case");
            Wave2FlowRules.ValidateProbe(true,[t],[2]);
            void Reject(bool mode,Wave2FlowRules.Input[] inputs,long[] ids) {
                try { Wave2FlowRules.ValidateProbe(mode,inputs,ids); }
                catch (ArgumentException) {return;}
                throw new Exception("Unsafe probe accepted.");
            }
            Reject(false,[t],[2]); Reject(true,[t,t],[2]); Reject(true,[t],[3]);
            Reject(true,[t with {Source=" "}],[2]); Reject(true,[t],[2,2]);
            foreach(var q in new[]{0,-1,101,double.NaN,double.PositiveInfinity})
                Reject(true,[t with {M3s=q}],[2]);
        });
        test("wave2 rectangular clear area excludes interior lining but not exterior wrap",()=>{
            double? a=Wave2FlowRules.Section("Rectangular",1.04,0.54,null,0.02);
            if(a is null || Math.Abs(a.Value-.5)>1e-10) throw new Exception("Clear area mismatch.");});
        test("wave2 round liquid area uses clear inner diameter",()=>{
            var a=Wave2FlowRules.Section("Round",1,1,.1);
            if(a is null || Math.Abs(a.Value-Math.PI*.1*.1/4)>1e-10) throw new Exception("Bore area mismatch.");});
        test("wave2 invalid or unknown section cannot get a velocity pass",()=>{
            foreach(var a in new[]{Wave2FlowRules.Section("Oval",.3,.4,null),Wave2FlowRules.Section("Rectangular",.2,.1,null,.05),
                                         Wave2FlowRules.Section("Round",null,null,null),Wave2FlowRules.Section("Rectangular",1,1,null,null)})
                if(a.HasValue || Wave2FlowRules.Check(.05,a,3).Status!="unverified_section") throw new Exception("Invalid section.");});
        test("wave2 no assumed design velocity or zero-design-flow passes",()=>{
            foreach(var q in new double?[]{null,0,-.1,double.NaN,double.PositiveInfinity})
                if(Wave2FlowRules.Check(q,.1,5).Status!="unverified_flow") throw new Exception("Invalid duty."); 
            if(Wave2FlowRules.Check(.4,.1,null)!=(4.0,"unverified_design_limit")) throw new Exception("Unsourced limit.");});
        test("wave2 velocity at design limit passes and exceeding flags",()=>{
            if(Wave2FlowRules.Check(.6,.3,2)!=(2.0,"within_design_limit") ||
                Wave2FlowRules.Check(.61,.3,2).Status!="over_design_limit") throw new Exception("Threshold comparison.");});
        test("wave2 native flow needs physical system evidence and conflicts fail closed",()=>{
            if(Wave2FlowRules.NativeDuty(.04,false,new double?[]{.04,.04},2).Flow.HasValue ||
               Wave2FlowRules.NativeDuty(.04,true,Array.Empty<double?>(),2).Flow.HasValue ||
               Wave2FlowRules.NativeDuty(.04,true,new double?[]{.033,.04},2).Evidence!="native_curve_connector_flow_conflict")
                throw new Exception("Native duty not justified.");});
        test("wave2 connector fallback needs two agreeing reciprocal physical run ends",()=>{
            if(Wave2FlowRules.NativeDuty(null,true,new double?[]{.04},2).Flow.HasValue ||
               Wave2FlowRules.NativeDuty(0,true,new double?[]{0,0},2).Flow.HasValue ||
               Wave2FlowRules.NativeDuty(null,true,new double?[]{.04,.04},2)!=(.04,"native_both_reciprocal_end_connectors"))
                throw new Exception("Connector fallback not justified.");});
        test("wave2 PEN-like duct with equal duty shows real clear-area sensitivity",()=>{
            var vp=Wave2FlowRules.Check(31000d/3600,Wave2FlowRules.Section("Rectangular",2,.35,null),null);
            var vf=Wave2FlowRules.Check(31000d/3600,Wave2FlowRules.Section("Rectangular",2,.3,null),null);
            if(vp.Speed is null || vf.Speed is null || Math.Abs(vf.Speed.Value/vp.Speed.Value-7d/6)>1e-9 ||
               vf.Status!="unverified_design_limit") throw new Exception("Case incorrectly passed or wrong velocity.");});
        test("wave2 direction requires complementary connector flows; reverse is symmetric",()=>{
            if(Wave2FlowRules.Direction("Out","In")!=1 || Wave2FlowRules.Direction("In","Out")!=-1 ||
                Wave2FlowRules.Direction("Bidirectional","In")!=0 || Wave2FlowRules.Direction("Out","Out")!=0 ||
                Wave2FlowRules.Direction(null,"In")!=0) throw new Exception("Unproven direction.");});
        test("wave2 downstream increase is a review flag only and cannot be inferred on unknown edge",()=>{
            if(Wave2FlowRules.SizeReview(1,.2,.3)!="downstream_enlargement_review" ||
                Wave2FlowRules.SizeReview(-1,.3,.2)!="downstream_enlargement_review" ||
                Wave2FlowRules.SizeReview(1,.2,.2)!="no_downstream_enlargement" ||
                Wave2FlowRules.SizeReview(0,.2,.3)!="unverified_flow_direction" ||
                Wave2FlowRules.SizeReview(1,.2,null)!="unverified_section") throw new Exception("Size review mismatch.");});
    }
}
