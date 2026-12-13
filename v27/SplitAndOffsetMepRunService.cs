using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static class SplitAndOffsetMepRunService
{
    const double Mm = 304.8;
    static InvalidOperationException Bad(string s) => new("split_and_offset_mep_run: "+s);
    static Connector[] Ends(MEPCurve c) => c.ConnectorManager.Connectors.Cast<Connector>().Where(x=>x.ConnectorType==ConnectorType.End).ToArray();
    static Connector End(MEPCurve c, XYZ p) => Ends(c).Single(x=>x.Origin.DistanceTo(p)<0.1/Mm);
    static Connector[] Peers(Connector c) => c.AllRefs.Cast<Connector>().Where(x=>x.Owner.Id!=c.Owner.Id && x.ConnectorType!=ConnectorType.Logical && c.IsConnectedTo(x)).ToArray();
    static (MEPCurve c, XYZ[] p) Layout(Document d, JsonElement op)
    {
        double N(string k,double def=0) => op.TryGetProperty(k,out var v)?v.GetDouble():def;
        var id=new ElementId(op.GetProperty("elementId").GetInt64());
        if(d.GetElement(id) is not MEPCurve c || c is not (Pipe or Duct or CableTray) || c.Pinned || c.GroupId!=ElementId.InvalidElementId || c.Location is not LocationCurve lc || lc.Curve is not Line l) throw Bad("requires editable straight ungrouped run");
        if(c.ConnectorManager.Connectors.Size!=2 || Ends(c).Length!=2 || c.GetDependentElements(null).Any(i=>d.GetElement(i) is InsulationLiningBase or FamilyInstance)) throw Bad("branches, hosted devices, insulation or lining require a separate plan");
        if(c is Pipe && Ends(c).Any(e=>e.PipeSystemType is PipeSystemType.Sanitary or PipeSystemType.Vent))
            throw Bad("gravity drainage and vent runs are protected");
        var a=l.GetEndPoint(0);var b=l.GetEndPoint(1);var x=(b-a).Normalize();
        if(Math.Abs(x.Z)>1e-7) throw Bad("only horizontal source runs supported");
        var start=N("startDistMm")/Mm;var end=N("endDistMm")/Mm;
        var dz=N("offsetZMm");var dy=N("offsetLateralMm");var angle=N("angleDegrees",45);
        if(Math.Abs(dz)>300 || Math.Abs(dy)>500 || (angle is not (22.5 or 45 or 90) || angle==22.5&&!MepCoordinationExecutionRules.PermitsShallowOffset(c is Duct,c is CableTray,dz,dy))) throw Bad("offset/angle outside coordination policy");
        var off=(XYZ.BasisZ*dz+XYZ.BasisZ.CrossProduct(x)*dy)/Mm;
        var advance=MepCoordinationExecutionRules.OffsetAdvanceMm(off.GetLength()*Mm,angle)/Mm;
        var p=new[]{a,a+x*start,a+x*(start+advance)+off,a+x*(end-advance)+off,a+x*end,b};
        if(start<=0 || end>=l.Length || end-start<=2*advance || Enumerable.Range(0,5).Any(i=>p[i].DistanceTo(p[i+1])<=d.Application.ShortCurveTolerance)) throw Bad("insufficient stock");
        return (c,p);
    }
    public static void Validate(Document d,JsonElement op) { _=Layout(d,op); }
    public static (IReadOnlyList<ElementId> affected, Action verify) Execute(Document d,JsonElement op)
    {
        var (src,p)=Layout(d,op);
        var shallowTray=src is CableTray && JsonDefaults.Double(op,"angleDegrees")==22.5;
        var bend=shallowTray ? d.GetElement(src.GetTypeId())?.get_Parameter(BuiltInParameter.RBS_CURVETYPE_DEFAULT_HORIZONTAL_BEND_PARAM)?.AsElementId() : null;
        if(shallowTray && (bend is null || d.GetElement(bend) is not FamilySymbol sym || sym.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting))
            throw Bad("missing configured horizontal tray elbow");
        var first=Peers(End(src,p[0]));var last=Peers(End(src,p[5]));
        var firstKeys=first.Select(q=>(q.Owner.Id.Value,q.Id)).ToArray(); var lastKeys=last.Select(q=>(q.Owner.Id.Value,q.Id)).ToArray(); if(first.Length>1 || last.Length>1) throw Bad("ambiguous anchor");
        var basePort=End(src,p[0]); var shape=basePort.Shape; var wAxis=basePort.CoordinateSystem.BasisX; var hAxis=basePort.CoordinateSystem.BasisY; var width=shape==ConnectorProfileType.Rectangular?basePort.Width:0; var height=shape==ConnectorProfileType.Rectangular?basePort.Height:0; var diameter=shape==ConnectorProfileType.Round?2*basePort.Radius:0; var classification=src is Pipe?basePort.PipeSystemType.ToString():src is Duct?basePort.DuctSystemType.ToString():"tray"; var curves=new MEPCurve[5];curves[0]=src;
        // Native copies retain type, offsets and section parameters. Clone before trimming.
        for(int i=1;i<5;i++){
            var ids=ElementTransformUtils.CopyElement(d,src.Id,XYZ.Zero);
            if(ids.Count!=1) throw Bad("unexpected dependent copies"); curves[i]=ids.Select(d.GetElement).OfType<MEPCurve>().Single();
        }
        foreach(var peer in last) End(src,p[5]).DisconnectFrom(peer);
        for(int i=0;i<5;i++) ((LocationCurve)curves[i].Location).Curve=Line.CreateBound(p[i],p[i+1]);
        d.Regenerate();
        foreach(var peer in last) End(curves[4],p[5]).ConnectTo(peer);
        var result=curves.Select(c=>c.Id).ToList();
        var fittings = new FittingConnectionReadbackService();
        for(int i=1;i<5;i++){
            var left=End(curves[i-1],p[i]); var right=End(curves[i],p[i]);
            var input=FittingConnectionReadbackService.CaptureInput(d,"elbow",left,right);
            var dot=left.CoordinateSystem.BasisZ.Normalize().DotProduct(right.CoordinateSystem.BasisZ.Normalize());
            try
            {
                if(left.IsConnected || right.IsConnected)throw Bad("A knee endpoint is already occupied.");
                var fitting=d.Create.NewElbowFitting(left,right) ?? throw Bad("Native elbow returned no element.");
                var binding=FittingConnectionReadbackService.Bind(d,fitting,input);
                fittings.Remember(d,binding);
                result.Add(fitting.Id);
            }
            catch (Exception e) when(e is not (OperationCanceledException or OutOfMemoryException))
            {
                throw new BridgeException("coordination_elbow_failed",$"Native elbow {i}/4: {e.Message}",new {
                    knee=i,firstElementId=curves[i-1].Id.Value,secondElementId=curves[i].Id.Value,
                    portAngleDegrees=Math.Acos(Math.Clamp(dot,-1,1))*180/Math.PI,innerError=(e as BridgeException)?.Details});
            }
        }
        void Verify(){
        fittings.VerifyCompleted(d,"after-offset-native-readback");
        if(shallowTray){
            if(result.Skip(5).Any(id=>d.GetElement(id)?.GetTypeId()!=bend)) throw Bad("unexpected horizontal elbow type");
            // Revit may snap to a different permitted angle. Check all five trimmed axes and stock.
            for(int i=0;i<5;i++){
                var axis=(p[i+1]-p[i]).Normalize();
                if(curves[i].Location is not LocationCurve lc || lc.Curve is not Line line ||
                   line.Direction.DotProduct(axis)<0.99999999 || line.Length<=d.Application.ShortCurveTolerance ||
                   line.GetEndPoint(0).DistanceTo(p[i])+line.Length+line.GetEndPoint(1).DistanceTo(p[i+1])>p[i].DistanceTo(p[i+1])+.1/Mm ||
                   line.GetEndPoint(0).Subtract(p[i]).CrossProduct(axis).GetLength()>.1/Mm ||
                   line.GetEndPoint(1).Subtract(p[i]).CrossProduct(axis).GetLength()>.1/Mm)
                    throw Bad("native horizontal elbow changed angle or exhausted tray stock");
            }
            MepCoordinationExecutionGuard.RequireTraySprinklerSpacing(d,result,50);
            if(JsonDefaults.Int64(op,"protectHydrantId") is long cabinetId)
                CollisionCheckService.RequireHydrantTraySweep(d,cabinetId,result);
        }
        void Anchor(MEPCurve c,XYZ at,(long owner,int port)[] expected){
            var e=End(c,at);var actual=Peers(e);
            if(actual.Length!=expected.Length || expected.Any(o=>!actual.Any(q=>q.Owner.Id.Value==o.owner && q.Id==o.port && q.IsConnectedTo(e)))) throw Bad("outer anchor changed");
        }
        foreach(var segment in curves) foreach(var cp in Ends(segment)) { if(cp.Shape!=shape || (shape==ConnectorProfileType.Round && Math.Abs(2*cp.Radius-diameter)>0.1/Mm)) throw Bad("profile changed"); var system=segment is Pipe?cp.PipeSystemType.ToString():segment is Duct?cp.DuctSystemType.ToString():"tray"; if(system!=classification) throw Bad("system classification changed"); if(shape==ConnectorProfileType.Rectangular){var normal=cp.CoordinateSystem.BasisZ; var expected=wAxis-normal*wAxis.DotProduct(normal); bool useHeight=expected.GetLength()<1e-8; if(useHeight) expected=hAxis-normal*hAxis.DotProduct(normal); if(Math.Abs((useHeight?cp.CoordinateSystem.BasisY:cp.CoordinateSystem.BasisX).DotProduct(expected.Normalize()))<0.99999 || Math.Abs(cp.Width-width)>0.1/Mm || Math.Abs(cp.Height-height)>0.1/Mm) throw Bad("rectangular section rotated or resized"); }} Anchor(curves[0],p[0],firstKeys);Anchor(curves[4],p[5],lastKeys); } Verify();
        return (result,Verify);
    }
}
