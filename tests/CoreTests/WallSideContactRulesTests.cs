using RevitAutoV27;
using static RevitAutoV27.CompletenessAuditRules;

internal static class WallSideContactRulesTests
{
    private static void Check(bool b){if(!b)throw new InvalidOperationException("Side contact invariant.");}
    internal static void Run(Action<string,Action> test)
    {
var h=new WallRow(1,1,0,0,0,2000,200,0,2900);
var branch=new WallRow(2,1,100,1000,1200,1000,200,0,2900);
Polygon Rect(double x,double y,double X,double Y)=>new([new(x,y),new(X,y),new(X,Y),new(x,Y)]);
var c=WallSideContactRules.Get(h,branch)??throw new Exception("Expected T candidate");
test("true T: actual opposed full side faces required; proof only clears isolated host",()=>{
 Check(Math.Abs(c.AreaM2-.58)<1e-8);
 Check(CheckWalls([h,branch],[],[]).Any(i=>i.ElementId==1&&i.Code=="WALL_ISOLATED"));
 var proof=WallSideContactRules.Prove(c,[c.Rectangle],[c.Rectangle])??throw new Exception("Expected proof");
 Check(CheckWalls([h,branch],[],[],[],[proof]).All(i=>i.ElementId!=1||i.Code!="WALL_ISOLATED"));
 Check(CheckWalls([h,branch],[],[],[],[proof with{AreaM2=.001}]).Any(i=>i.ElementId==1&&i.Code=="WALL_ISOLATED"));
});
test("near, opposite direction crossing, corner and short branch do not prove contact",()=>{
 Check(WallSideContactRules.Get(h,branch with{StartXMm=100.3}) is null);
 Check(!WallSideContactRules.PlanesCoincident([0],[.01]));
 Check(WallSideContactRules.Get(h,branch with{StartYMm=100,EndYMm=100}) is null);
 Check(WallSideContactRules.Get(h,branch with{TopZMm=260}) is null);
 Check(WallSideContactRules.Get(h,branch with{EndXMm=-400}) is null);
 Check(WallSideContactRules.Get(h,branch with{LevelId=2}) is null);
 Check(!WallSideContactRules.CompatiblePhase(1,2,-1,1,3,-1));
 Check(!WallSideContactRules.CompatiblePhase(1,2,-1,2,2,-1));
 Check(!WallSideContactRules.CompatiblePhase(1,2,-1,1,2,3));
 Check(WallSideContactRules.CompatiblePhase(null,2,-1,null,2,-1));
});
test("missing face and hole or partial contact remain unproved",()=>{
 Check(WallSideContactRules.Prove(c!,[],[c.Rectangle]) is null);
 var hole=Rect(c.U0+10,c.Z0+10,c.U1-10,c.Z1-10);
 Check(WallSideContactRules.Prove(c,[c.Rectangle with{Holes=[hole.Outer]}],[c.Rectangle]) is null);
 Check(WallSideContactRules.Prove(c,[Rect(c.U0,c.Z0,c.U1,c.Z0+1)],[c.Rectangle]) is null);
 Check(WallSideContactRules.PlanesCoincident([.000001],[.000002]));
});
test("parallel offset end-butt with full opposed end face clears orphan only with proof",()=>{
 var shortWall=new WallRow(100,7,1000,50,1650,50,100,200,2440);
 var thickWall=new WallRow(101,7,-1050,0,1000,0,200,-60,2840);
 var cc=WallSideContactRules.Get(shortWall,thickWall)??throw new Exception("Expected end butt");
 Check(Math.Abs(cc.AreaM2-.224)<1e-10 && Math.Abs(cc.U0+50)<1e-10 && Math.Abs(cc.U1-50)<1e-10);
 Check(CheckWalls([shortWall,thickWall],[],[]).Any(i=>i.ElementId==100&&i.Code=="WALL_ISOLATED"));
 var bigFace=Rect(-50,-60,150,2840);
 var proof=WallSideContactRules.Prove(cc,[cc.Rectangle],[bigFace])??throw new Exception("Expected contained native end-face evidence");
 Check(CheckWalls([shortWall,thickWall],[],[],[],[proof]).All(i=>i.ElementId!=100||i.Code!="WALL_ISOLATED"));
 Check(WallSideContactRules.Get(thickWall,shortWall) is null); // not reciprocal full end containment
 Check(WallSideContactRules.Get(shortWall with{StartXMm=1650,EndXMm=1000},thickWall with{StartXMm=1000,EndXMm=-1050}) is not null);
 Check(WallSideContactRules.Prove(cc,[cc.Rectangle],[Rect(-49,-60,150,2840)]) is null);
 Check(WallSideContactRules.Prove(cc,[cc.Rectangle],[Rect(-50,201,150,2840)]) is null);
 Check(!WallSideContactRules.PlanesCoincident([0],[.05]));
 var hole=Rect(-25,400,25,600);
 Check(WallSideContactRules.Prove(cc,[cc.Rectangle],[bigFace with{Holes=[hole.Outer]}]) is null);
 Check(!WallSideContactRules.Verify(shortWall,thickWall,proof with{AreaM2=.22}));
});
test("end-butt preselection rejects real axial gap, partial end overlap, line and finish layers",()=>{
 var a=new WallRow(200,7,1000,50,1650,50,100,200,2440);
 var b=new WallRow(201,7,-1050,0,1000,0,200,-60,2840);
 Check(WallSideContactRules.Get(a,b with{EndXMm=950}) is null);
 Check(WallSideContactRules.Get(a,b with{EndXMm=1001}) is null);
 Check(WallSideContactRules.Get(a,b with{StartYMm=-1,EndYMm=-1}) is null);
 Check(WallSideContactRules.Get(a,b with{StartYMm=-100,EndYMm=-100}) is null);
 Check(WallSideContactRules.Get(a,b with{TopZMm=2439}) is null);
 Check(WallSideContactRules.Get(a,b with{LevelId=8}) is null);
 Check(WallSideContactRules.Get(a,b with{StartXMm=1000,EndXMm=1650,StartYMm=200,EndYMm=200}) is null);
 Check(WallSideContactRules.Get(a,b with{StartXMm=1000,EndXMm=1650,StartYMm=0,EndYMm=0}) is null);
 Check(!WallSideContactRules.CompatiblePhase(null,3,-1,null,4,-1));
 // wider end whose centerpoint is in the next bucket: full end still discoverable.
 var narrow=a with{StartYMm=900,EndYMm=900}; var wider=b with{StartYMm=1050,EndYMm=1050,ThicknessMm=400};
 var m=VerticalContactBatch.Build("doc",1,"scope",[narrow,wider],new HashSet<long>{narrow.Id});
 Check(m.Candidates.Count(x=>x.Kind=="side"&&x.LowerId==narrow.Id&&x.UpperId==wider.Id)==1);
});test("combined manifest has stable candidates and late side unknown blocks all-final",()=>{
 var m=VerticalContactBatch.Build("id",1,"scope",[h,branch],new HashSet<long>{1});
 Check(m.Candidates.Length==1&&m.Candidates[0].Kind=="side");
 Check(VerticalContactBatch.Build("id",1,"scope",[branch,h],new HashSet<long>{1}).Hash==m.Hash);
 var state=new VerticalContactBatch("id",1,m);
 var r=state.Check("id",1,m,state.Token,0,p=>new(p,"unknown",null),()=>false);
 Check(!r.Complete&&r.Unverified.Length==1&&r.SideContacts.Length==0);
 var another=new VerticalContactBatch("id",1,m);
 var proof=WallSideContactRules.Prove(c,[c.Rectangle],[c.Rectangle])!;
 var bad=another.Check("id",1,m,another.Token,0,p=>new(p,"contact",new(1,2,0,.58)),()=>false);
 Check(!bad.Complete&&bad.Next==0);
 var good=another.Check("id",1,m,another.Token,0,p=>new(p,"contact",null,proof),()=>false);
 Check(good.Complete&&good.ManifestVersion==2&&good.SideContacts.Length==1&&good.Contacts.Length==0);
 Check(System.Text.Json.JsonSerializer.Serialize(good).Contains("\"ManifestVersion\":2"));
});
    }
}
