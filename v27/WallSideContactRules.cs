using static RevitAutoV27.CompletenessAuditRules;
namespace RevitAutoV27;

internal static class WallSideContactRules
{
    private const double Tol=.1;
    internal sealed record Candidate(long HostId,long BranchId,Point PlaneOrigin,Point Tangent,Point Outward,
        double U0,double U1,double Z0,double Z1)
    {
        internal Polygon Rectangle=>new([new(U0,Z0),new(U1,Z0),new(U1,Z1),new(U0,Z1)]);
        internal double AreaM2=>(U1-U0)*(Z1-Z0)/1e6;
    }
    internal sealed record Proof(long HostId,long BranchId,double U0,double U1,double Z0,double Z1,double AreaM2);
    internal static Candidate? Get(WallRow host,WallRow branch)
    {
        if(host.Id==branch.Id || host.LevelId!=branch.LevelId)return null;
        var a=new Point(host.StartXMm,host.StartYMm);var b=new Point(host.EndXMm,host.EndYMm);
        var x=new Point(branch.StartXMm,branch.StartYMm);var y=new Point(branch.EndXMm,branch.EndYMm);
        var len=(b-a).Length();var bl=(y-x).Length();var z0=Math.Max(host.BaseZMm,branch.BaseZMm);var z1=Math.Min(host.TopZMm,branch.TopZMm);
        if(!(len>2&&bl>2&&host.ThicknessMm>2&&branch.ThicknessMm>2&&z1-z0>2))return null;
        // A short curb/partial-height branch must not clear a full-height orphan.
        if(Math.Abs(z0-host.BaseZMm)>1e-5 || Math.Abs(z1-host.TopZMm)>1e-5)return null;
        var t=(b-a)*(1/len);var perp=new Point(-t.YMm,t.XMm);
        var branchAxis=(y-x)*(1/bl);
        // Offset parallel end-butt contact is distinct from overlapping side finish layers.
        // Only a terminating end face may be proved, never overlapping parallel long faces.
        if(Math.Abs(t.Cross(branchAxis))<=1e-8)
        {
            foreach(var (end,n) in new[]{(a,t*(-1)),(b,t)})
            {
                var tangent=new Point(-n.YMm,n.XMm);
                foreach(var (other,away) in new[]{(x,y),(y,x)})
                {
                    if(Math.Abs((other-end).Dot(n))>Tol || (away-other).Dot(n)<=2)continue;
                    var u=(other-end).Dot(tangent);
                    var half=host.ThicknessMm/2;
                    var otherHalf=branch.ThicknessMm/2;
                    // Full width of the isolated end, including edge-aligned unequal widths.
                    // Native opposed-plane full polygon coverage remains mandatory.
                    if(u-otherHalf > -half+1e-5 || u+otherHalf < half-1e-5)continue;
                    return new(host.Id,branch.Id,end,tangent,n,-half,half,z0,z1);
                }
            }
            return null;
        }
        if(Math.Abs(t.Dot(branchAxis))>1e-8)return null;
        foreach(var sign in new[]{-1,1})
        {
            var n=perp*sign;var plane=a+n*(host.ThicknessMm/2);
            foreach(var (end,away) in new[]{(x,y),(y,x)})
            {
                if(Math.Abs((end-plane).Dot(n))>Tol || (away-end).Dot(n)<=2)continue;
                var u=(end-plane).Dot(t);var u0=u-branch.ThicknessMm/2;var u1=u+branch.ThicknessMm/2;
                // Strictly interior T: don't use side/corner candidates to erase actual endpoint flaws.
                if(u0<=Tol||u1>=len-Tol)continue;
                return new(host.Id,branch.Id,plane,t,n,u0,u1,z0,z1);
            }
        }
        return null;
    }
    internal static IEnumerable<Candidate> Candidates(IReadOnlyList<WallRow> walls,IReadOnlySet<long> isolated)
    {
        const double bucketMm=1000;
        long Bucket(double x)=>checked((long)Math.Floor(x/bucketMm));
        var index=new Dictionary<(long,long,long),List<WallRow>>();
        foreach(var w in walls)
            foreach(var p in new[]{new Point(w.StartXMm,w.StartYMm),new Point(w.EndXMm,w.EndYMm)})
            {
                var key=(w.LevelId,Bucket(p.XMm),Bucket(p.YMm));
                if(!index.TryGetValue(key,out var l))index[key]=l=[];
                l.Add(w);
            }
        // A wider partner may have its endpoint outside the isolated wall's footprint.
        // Expand the existing bounded endpoint index so those fully containing faces
        // are not missed at a bucket boundary; exact candidate and native checks still apply.
        var maximumHalfWidth=walls.Count==0?0:walls.Max(w=>w.ThicknessMm)/2;
        long work=0;int hits=0;
        foreach(var host in walls.Where(w=>isolated.Contains(w.Id)).OrderBy(w=>w.Id))
        {
            var seen=new HashSet<long>();
            var a=Math.Min(host.StartXMm,host.EndXMm)-Math.Max(host.ThicknessMm/2,maximumHalfWidth)-Tol;
            var b=Math.Max(host.StartXMm,host.EndXMm)+Math.Max(host.ThicknessMm/2,maximumHalfWidth)+Tol;
            var c=Math.Min(host.StartYMm,host.EndYMm)-Math.Max(host.ThicknessMm/2,maximumHalfWidth)-Tol;
            var d=Math.Max(host.StartYMm,host.EndYMm)+Math.Max(host.ThicknessMm/2,maximumHalfWidth)+Tol;
            for(long x=Bucket(a);x<=Bucket(b);x++)
            for(long y=Bucket(c);y<=Bucket(d);y++)
            {
                if(++work>12000000)throw new ArgumentException("Side contact index budget.");
                if(!index.TryGetValue((host.LevelId,x,y),out var entries))continue;
                foreach(var branch in entries)
                {
                    if(++work>12000000)throw new ArgumentException("Side contact index budget.");
                    if(!seen.Add(branch.Id))continue;
                    if(Get(host,branch) is not {} candidate)continue;
                    if(++hits>12000)throw new ArgumentException("Side contact manifest budget.");
                    yield return candidate;
                }
            }
        }
    }
    internal static bool CompatiblePhase(long? hostOption,long hostCreated,long hostDemolished,long? branchOption,long branchCreated,long branchDemolished)=>
        hostOption==branchOption&&hostCreated==branchCreated&&hostDemolished==branchDemolished;
    internal static bool PlanesCoincident(double[] a,double[] b)=>a.Length>0&&b.Length>0&&
        a.All(double.IsFinite)&&b.All(double.IsFinite)&&a.Max()-a.Min()<=1e-5&&
        b.Max()-b.Min()<=1e-5&&Math.Abs(a[0]-b[0])<=1e-5;
    internal static Proof? Prove(Candidate c,Polygon[] hostFaces,Polygon[] branchFaces)
    {
        if(hostFaces.Length==0||branchFaces.Length==0)return null;
        var a=Coverage([c.Rectangle],hostFaces,[]);
        var b=Coverage([c.Rectangle],branchFaces,[]);
        if(a.ExpectedM2-a.CoveredM2>1e-6||b.ExpectedM2-b.CoveredM2>1e-6||
            Math.Abs(a.ExpectedM2-c.AreaM2)>1e-6||Math.Abs(b.ExpectedM2-c.AreaM2)>1e-6)return null;
        return new(c.HostId,c.BranchId,c.U0,c.U1,c.Z0,c.Z1,c.AreaM2);
    }
    internal static bool Verify(WallRow host,WallRow branch,Proof p)
    {
        var c=Get(host,branch);
        return c is not null&&p.HostId==host.Id&&p.BranchId==branch.Id&&
            Math.Abs(p.U0-c.U0)<=1e-6&&Math.Abs(p.U1-c.U1)<=1e-6&&Math.Abs(p.Z0-c.Z0)<=1e-6&&
            Math.Abs(p.Z1-c.Z1)<=1e-6&&Math.Abs(p.AreaM2-c.AreaM2)<=1e-6;
    }
}
