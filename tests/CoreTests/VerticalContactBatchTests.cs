using RevitAutoV27;
using static RevitAutoV27.CompletenessAuditRules;

internal static class VerticalContactBatchTests
{
    private static void Check(bool b) { if(!b) throw new InvalidOperationException("Vertical contact batch invariant."); }
    private static WallRow[] TallPairs(int count) => Enumerable.Range(0,count).SelectMany(i=>new[]{
        new WallRow(2*i+1,1,2000*i,0,2000*i+1000,0,200,0,300),
        new WallRow(2*i+2,1,2000*i,0,2000*i+1000,0,200,300,3100)}).ToArray();
    private static VerticalContactBatch.Row Neg(VerticalContactBatch.Pair p)=>new(p,"noncontact",null);

    internal static void Run(Action<string,Action> test)
    {
        test("wall contact batch: large complete coverage and same native identities across wrappers",()=>
        {
            var walls=TallPairs(757);
            var manifest=VerticalContactBatch.Build("doc",42,"scope",walls);
            Check(manifest.Candidates.Length==757);
            Check(VerticalContactBatch.Build("doc",42,"scope",walls.Reverse().ToArray()).Hash==manifest.Hash);
            var store=new VerticalContactBatchStore();
            var id1=new string("doc".ToCharArray());var id2=new string("doc".ToCharArray());
            var b=store.Start(id1,42,manifest)!;
            Check(!ReferenceEquals(id1,id2)&&ReferenceEquals(store.Find(id2),b));
            var r=b.Check(id2,42,manifest,b.Token,0,Neg,()=>false);
            Check(!r.Complete&&r.Next==96);
            int calls=1;
            while(r.Next<757){int prev=r.Next;r=b.Check(id2,42,manifest,b.Token,prev,Neg,()=>false);Check(r.Next>prev&&r.Next-prev<=96);calls++;}
            Check(r.Complete&&calls==8&&r.Unverified.Length==0);
        });
        test("wall contact batch: missing, duplicate, wrong pin, deadline and malformed proof fail closed",()=>
        {
            var m=VerticalContactBatch.Build("doc",42,"scope",TallPairs(97));
            var b=new VerticalContactBatch("doc",42,m);
            Check(b.Check("doc",42,m,b.Token,0,Neg,()=>false).Next==96);
            foreach(var bad in new[]{
                b.Check("doc",42,m,b.Token,0,Neg,()=>false),
                b.Check("doc",42,m,b.Token,97,Neg,()=>false),
                b.Check("doc",43,m,b.Token,96,Neg,()=>false),
                b.Check("other",42,m,b.Token,96,Neg,()=>false),
                b.Check("doc",42,m with{Hash="bad"},b.Token,96,Neg,()=>false),
                b.Check("doc",42,m with{Candidates=[..m.Candidates.Skip(1),m.Candidates[1]]},b.Token,96,Neg,()=>false),
                b.Check("doc",42,m,"bad",96,Neg,()=>false),
                b.Check("doc",42,m,b.Token,96,p=>Neg(m.Candidates[0]),()=>false),
                b.Check("doc",42,m,b.Token,96,p=>new(p,"contact",new(10000,20000,300,.2)),()=>false),
                b.Check("doc",42,m,b.Token,96,Neg,()=>true)})
                Check(!bad.Complete&&bad.Next==96);
            var r=b.Check("doc",42,m,b.Token,96,p=>new(p,"unknown",null),()=>false);
            Check(!r.Complete&&r.Next==97&&r.Unverified.Length==1);
        });
        test("wall contact store: identity isolation, capacity and new token after restart",()=>
        {
            var m=VerticalContactBatch.Build("doc",42,"scope",TallPairs(1));
            var store=new VerticalContactBatchStore();
            var b=store.Start("doc",42,m)!;
            Check(store.Find("different") is null);
            for(int i=0;i<7;i++)Check(store.Start($"other-{i}",42,m) is not null);
            Check(store.Start("over-capacity",42,m) is null&&store.Find("doc")==b);
            var fresh=store.Start("doc",43,m)!;
            Check(fresh!=b&&fresh.Token!=b.Token);
        });
        test("wall topology index: 4800 walls preserve per-story endpoint diagnostics and cross-level support",()=>
        {
            var big=Enumerable.Range(0,4800).Select(i=>{
                var level=i/160;var local=i%160;double x=(local%20)*1300,y=(local/20)*1600,z=level*2900;
                return new WallRow(i+1,level,x,y,x+1000,y,200,z,z+2900);
            }).ToArray();
            var expected=big.GroupBy(w=>w.LevelId).SelectMany(g=>CheckWalls(g.ToArray(),[],[])).ToArray();
            Check(CheckWalls(big,[],[]).SequenceEqual(expected));
            var wall=new WallRow(6000,5,0,0,1000,0,200,0,2900);
            var crossLevel=new ColumnRow(6001,6,1000,-100,1300,100,100,2200);
            Check(CheckWalls([wall],[crossLevel],[]).All(i=>i.Code!="WALL_ISOLATED"));
        });
        test("wall topology index: dense exhausted search never silently certifies",()=>
        {
            var dense=Enumerable.Range(0,5000).Select(i=>new WallRow(i+1,0,0,0,1000,0,200,0,2000)).ToArray();
            try { _=CheckWalls(dense,[],[]).ToArray(); }
            catch(ArgumentException) { return; }
            throw new InvalidOperationException("Dense budget silently accepted.");
        });
    }
}
