using System.Text.Json;
using RevitAutoV27;
using static RevitAutoV27.CoordinationRoutingRules;

internal static class CoordinationRoutingRulesTests
{
    internal static void Scenarios()
    {
        var settings = new CoordinationSettings("coordination",2200);
        var crossing = new Obstacle("duct","duct",[4000,-500,2650],[5000,500,2950]);
        var r = new Input(new("tray","tray",false),[0,0,2800],9000,300,100,0,3600,
            -1200,1200,25,60,40,1100,10,[],[crossing]);
        static void Assert(bool valid,string name)
        {
            if (!valid) throw new Exception("Coordination routing: "+name);
        }
        Result Pass(Input request,string name)
        {
            var result = Solve(request,settings);
            Assert(result is { Status:"candidate", ReadOnly:true, WriteAuthorized:false, PathMm.Length:6, HeadroomMm:>=2200 }
                && result.ClearLengthsMm.All(x => x>=request.MinStraightMm),name);
            // Independent conservative prism check on every full leg of the synthetic routes.
            for(int i=1;i<result.PathMm.Length;i++)
            {
                var a=result.PathMm[i-1]; var b=result.PathMm[i];
                double[] pad=[request.ClearanceMm,request.WidthMm/2+request.ClearanceMm,request.HeightMm/2+request.ClearanceMm];
                foreach(var o in request.Obstacles)
                    Assert(Enumerable.Range(0,3).Any(k=> Math.Max(a[k],b[k])+pad[k]<o.MinMm[k] ||
                        Math.Min(a[k],b[k])-pad[k]>o.MaxMm[k]),name+" clearance");
                Assert(Math.Min(a[2],b[2])-request.HeightMm/2-request.FloorMm>=2200,name+" headroom");
            }
            return result;
        }
        void Reject(Input request,string reason)
        {
            var result=Solve(request,settings);
            Assert(result is {Status:"review",PathMm.Length:0} &&
                result.Issues.Any(x=>x.Code==reason && x.AtMm.Length==3),reason);
        }
        foreach(int angle in new[] {30,45,90})
            Assert(Pass(r with {Angles=[angle]},"crossing").Angle==angle,"angle");
        var tight = r with {CeilingMm=3000,FloorMm=500};
        Assert(Pass(tight,"horizontal escape").PathMm[2][1]>500,"lateral");
        Reject(tight with {LateralMinMm=-200,LateralMaxMm=200},"headroom");
        Reject(r with {Moving=new("drain","gravity",false)},"protected_run");
        Reject(r with {Moving=new("main","pressure",true)},"protected_run");
        var raised = Pass(r with {Supports=[new("rack",4500,true,20)]},"rack");
        Assert(raised.SupportMoves.Single().ToMm[2]>2950,"linked support");
        Reject(r with {Supports=[new("rack",4500,false,20)]},"support_relayout_required");
        Reject(r with {Supports=[new("rack",100,false,600)]},"support_headroom");
        Reject(r with {FittingAllowanceMm=600},"headroom");
        Reject(r with {TakeoutMm=700},"insufficient_stock");
        Reject(r with {MaxOffsetMm=50},"offset_limit");
        Reject(r with {Moving=new("other","pressure",false), Obstacles=[crossing with {Kind="tray"}]},
            "lower_priority_obstacle_must_yield");
        Pass(r with {Moving=new("other","pressure",false),Obstacles=[crossing with {Kind="tray"}],
            Priority=["gravity","duct","tray","pressure","branch"]},"priority override");
        var upper = new Obstacle("ceilingPipe","pressure",[3000,-1200,2980],[6000,1200,3600]);
        var lower = new Obstacle("lowerBank","fixed",[3000,-1200,2200],[6000,1200,2600]);
        Reject(r with {Obstacles=[crossing,upper,lower],LateralMinMm=-300,LateralMaxMm=300},"swept_collision");
        Assert(Pass(r with {Obstacles=[crossing,upper]},"downward").PathMm[2][2]<2650,"down");
        Assert(Solve(r,new()).Issues.Single().Code=="coordination_required","switch");
        Assert(Solve(r,new("coordination",2800)).Issues.Single().Code=="headroom","raised limit");
        var json=JsonSerializer.SerializeToElement(r,new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert(Preview(json,settings).Status=="candidate","native input");
        Assert(Preview(JsonSerializer.SerializeToElement(new {phantom=true}),settings).Status=="review","bad schema");
    }
}
