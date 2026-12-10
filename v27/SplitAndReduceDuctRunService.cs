using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;

namespace RevitAutoV27;

internal static class SplitAndReduceDuctRunService
{
    const double Mm=304.8, Tol=0.1/Mm;
    static InvalidOperationException Bad(string m)=>new("split_and_reduce_duct_run: "+m);
    static Connector[] Ends(Duct c)=>c.ConnectorManager.Connectors.Cast<Connector>().Where(e=>e.ConnectorType==ConnectorType.End).ToArray();
    static Connector End(Duct c,XYZ p)=>Ends(c).Single(e=>e.Origin.DistanceTo(p)<=Tol);
    static Connector[] Peers(Connector c)=>c.AllRefs.Cast<Connector>().Where(r=>r.Owner.Id!=c.Owner.Id && r.ConnectorType!=ConnectorType.Logical && c.IsConnectedTo(r)).ToArray();
    static (Duct duct,XYZ[] points,double width,double height,double oldW,double oldH) Layout(Document d,JsonElement op)
    {
        double N(string k){var n=op.GetProperty(k).GetDouble(); if(!double.IsFinite(n)||n<=0) throw Bad("invalid "+k); return n/Mm;}
        if(d.GetElement(new ElementId(op.GetProperty("elementId").GetInt64())) is not Duct duct || duct.Pinned || duct.GroupId!=ElementId.InvalidElementId || duct.Location is not LocationCurve lc || lc.Curve is not Line l) throw Bad("requires editable straight ungrouped duct");
        var es=Ends(duct);
        if(es.Length!=2 || duct.ConnectorManager.Connectors.Size!=2 || es.Any(e=>e.Shape!=ConnectorProfileType.Rectangular || Math.Abs(e.CoordinateSystem.BasisY.Z)<0.999999) || duct.GetDependentElements(null).Any(i=>d.GetElement(i) is FamilyInstance or InsulationLiningBase)) throw Bad("branched, hosted, rolled or nonrectangular duct");
        var a=l.GetEndPoint(0);var b=l.GetEndPoint(1);var axis=(b-a).Normalize();
        if(Math.Abs(axis.Z)>1e-8) throw Bad("requires horizontal source");
        var w=N("widthMm");var h=N("heightMm");var ow=es[0].Width;var oh=es[0].Height;
        var s=N("startDistMm");var t=N("endDistMm");var run=N("transitionLengthMm");
        if(h>=oh-Tol || t>=l.Length || s<=d.Application.ShortCurveTolerance || l.Length-t<=d.Application.ShortCurveTolerance || run<=d.Application.ShortCurveTolerance || t-s-2*run<=d.Application.ShortCurveTolerance) throw Bad("invalid transition stock or reduced profile");
        var dz=XYZ.BasisZ*((h-oh)/2);
        return (duct,new[]{a,a+axis*s,a+axis*(s+run)+dz,a+axis*(t-run)+dz,a+axis*t,b},w,h,ow,oh);
    }
    public static void Validate(Document d,JsonElement op){_=Layout(d,op);}
    public static (IReadOnlyList<ElementId> affected,Action verify) Execute(Document d,JsonElement op)
    {
        var (src,p,w,h,ow,oh)=Layout(d,op);
        var system=End(src,p[0]).DuctSystemType;
        var leftPeers=Peers(End(src,p[0]));var rightPeers=Peers(End(src,p[5]));
        if(leftPeers.Length>1||rightPeers.Length>1) throw Bad("ambiguous anchor");
        var leftKeys=leftPeers.Select(e=>(e.Owner.Id.Value,e.Id)).ToArray();
        var rightKeys=rightPeers.Select(e=>(e.Owner.Id.Value,e.Id)).ToArray();
        Duct Copy(){var ids=ElementTransformUtils.CopyElement(d,src.Id,XYZ.Zero);if(ids.Count!=1 || d.GetElement(ids.Single()) is not Duct duct) throw Bad("unexpected dependent copies");return duct;}
        var right=Copy();var mid=Copy();
        foreach(var peer in rightPeers) End(src,p[5]).DisconnectFrom(peer);
        void LineAt(Duct x,int i)=>((LocationCurve)x.Location).Curve=Line.CreateBound(p[i],p[i+1]);
        LineAt(src,0);LineAt(right,4);LineAt(mid,2);
        if(!mid.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).Set(w)||!mid.get_Parameter(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM).Set(h))throw Bad("failed to set reduced profile");
        d.Regenerate();
        foreach(var peer in rightPeers) End(right,p[5]).ConnectTo(peer);
        var results=new List<ElementId>{src.Id,right.Id,mid.Id};
        var fittings=new FittingConnectionReadbackService();
        void Transition(Duct a,XYZ ap,Duct b,XYZ bp){
            var f=End(a,ap);var g=End(b,bp);if(f.IsConnected||g.IsConnected)throw Bad("transition ports occupied");
            var input=FittingConnectionReadbackService.CaptureInput(d,"transition",f,g);
            var fitting=d.Create.NewTransitionFitting(f,g)??throw Bad("native transition returned null");
            d.Regenerate();fittings.Remember(d,FittingConnectionReadbackService.Bind(d,fitting,input));results.Add(fitting.Id);
        }
        Transition(src,p[1],mid,p[2]);Transition(right,p[4],mid,p[3]);
        void Verify(){
            fittings.VerifyCompleted(d,"after-bottom-aligned-reduction");
            void Anchor(Duct x,XYZ pos,(long owner,int port)[] expected){
                var e=End(x,pos);var ps=Peers(e);
                if(ps.Length!=expected.Length||expected.Any(k=>!ps.Any(r=>r.Owner.Id.Value==k.owner && r.Id==k.port && r.IsConnectedTo(e))))throw Bad("outer anchor changed");
            }
            Anchor(src,p[0],leftKeys);Anchor(right,p[5],rightKeys);
            foreach(var x in new[]{src,right,mid})foreach(var port in Ends(x)){
                if(port.Shape!=ConnectorProfileType.Rectangular || port.DuctSystemType!=system || Math.Abs(port.Width-(x.Id==mid.Id?w:ow))>Tol || Math.Abs(port.Height-(x.Id==mid.Id?h:oh))>Tol || Math.Abs(port.CoordinateSystem.BasisY.Z)<0.999999 || Math.Abs(port.Origin.Z-port.Height/2-(p[0].Z-oh/2))>Tol)throw Bad("native rectangular section or bottom alignment changed");
            }
            // Native fittings may consume stock; reject any shortening of the protected middle interval.
            var axis=(p[5]-p[0]).Normalize();var stations=Ends(mid).Select(c=>(c.Origin-p[0]).DotProduct(axis)).OrderBy(s=>s).ToArray();
            if(stations[0]>(p[2]-p[0]).DotProduct(axis)+Tol || stations[1]<(p[3]-p[0]).DotProduct(axis)-Tol)throw Bad("transition encroaches on protected middle interval");
        }
        Verify();return(results,Verify);
    }
}
