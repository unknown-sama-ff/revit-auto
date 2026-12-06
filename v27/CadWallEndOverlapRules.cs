namespace RevitAutoV27;

internal static class CadWallEndOverlapRules
{
    // All inputs are native model millimeters. This permits only short, unambiguous
    // opposed end overlap; it is not a wall merge or general intersection repair.
    internal static double Parallel(double ax,double ay,double bx,double by,double w,
        double cx,double cy,double dx,double dy,double v)
    {
        static BridgeException Reject() => new("unsafe_cad_wall_overlap",
            "Expected a short parallel partial overlap at opposite ends, not containment, side-by-side contact, or an ambiguous pair.");
        if(new[]{ax,ay,bx,by,w,cx,cy,dx,dy,v}.Any(n=>!double.IsFinite(n)) || w<=0 || v<=0) throw Reject();
        var al=Math.Sqrt((bx-ax)*(bx-ax)+(by-ay)*(by-ay));
        var bl=Math.Sqrt((dx-cx)*(dx-cx)+(dy-cy)*(dy-cy));
        if(!double.IsFinite(al)||!double.IsFinite(bl)||al<10||bl<10)throw Reject();
        var ux=(bx-ax)/al;var uy=(by-ay)/al;
        var qx=(dx-cx)/bl;var qy=(dy-cy)/bl;
        if(Math.Abs(ux*qy-uy*qx)>0.001)throw Reject();
        var off1=Math.Abs((cx-ax)*uy-(cy-ay)*ux);
        var off2=Math.Abs((dx-ax)*uy-(dy-ay)*ux);
        if(Math.Max(off1,off2)>=Math.Min((w+v)/2,100))throw Reject();
        var c=(cx-ax)*ux+(cy-ay)*uy;var d=(dx-ax)*ux+(dy-ay)*uy;
        var lo=Math.Min(c,d);var hi=Math.Max(c,d);
        const double e=0.1;
        if(!((lo>e && lo<al-e && hi>al+e)||(lo< -e && hi>e && hi<al-e)))throw Reject();
        var overlap=Math.Min(al,hi)-Math.Max(0,lo);
        if(overlap<1||overlap>Math.Min(250,Math.Min(al,bl)*0.6))throw Reject();
        return overlap;
    }
}
