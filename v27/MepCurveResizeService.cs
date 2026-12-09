using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
namespace RevitAutoV27;

internal static class MepCurveResizeService
{
    private const double Mm=304.8;
    private static BridgeException Bad(string why)=>MepCurveResizeRules.Invalid(why);
    internal sealed record State(long Id, XYZ Start, XYZ End, double HalfHeightMm, double? Diameter, double? Width, double? Height,string[] Peers);
    internal sealed record Binding(MepCurveResizeRules.Input Input,State[] Before);
    private static MEPCurve Target(Document doc,long id) => doc.GetElement(new ElementId(id)) is MEPCurve c && c is Pipe or Duct or CableTray && c.Location is LocationCurve {Curve: Line} ? c:throw Bad("Expected a straight pipe, rectangular duct, or cable tray.");
    private static double Size(Element e,BuiltInParameter bip)
    {
        var p=e.get_Parameter(bip);
        if(p is null||p.StorageType!=StorageType.Double||!p.HasValue||!(p.AsDouble()>0))throw Bad("Missing native section dimension: "+bip);
        return p.AsDouble()*Mm;
    }
    private static State Read(MEPCurve c)
    {
        var line=(Line)((LocationCurve)c.Location).Curve;
        var ends=c.ConnectorManager.Connectors.Cast<Connector>().Where(k=>k.ConnectorType==ConnectorType.End).ToArray();
        if(ends.Length!=2)throw Bad("Two native end connectors required.");
        var peers=new SortedSet<string>(StringComparer.Ordinal);
        // Include any branch ports/taps, not just the two end ports.
        foreach(var a in c.ConnectorManager.Connectors.Cast<Connector>().Where(a=>a.ConnectorType!=ConnectorType.Logical))
        foreach(var b in a.AllRefs.Cast<Connector>().Where(b=>b.Owner.Id!=c.Id&&b.ConnectorType!=ConnectorType.Logical&&b.Owner is not MEPSystem))
        {
            if(!a.IsConnectedTo(b)||!b.IsConnectedTo(a))throw Bad("Non-reciprocal physical connector reference.");
            peers.Add($"{a.Id}:{b.Owner.Id.Value}:{b.Id}");
        }
        var z=ends[0].CoordinateSystem;double? d=null,w=null,h=null;double half;
        if(c is Pipe)
        {
            d=Size(c,BuiltInParameter.RBS_PIPE_DIAMETER_PARAM);
            half=Size(c,BuiltInParameter.RBS_PIPE_OUTER_DIAMETER)*0.5*Math.Sqrt(z.BasisX.Z*z.BasisX.Z+z.BasisY.Z*z.BasisY.Z);
        }
        else
        {
            if(ends.Any(k=>k.Shape!=ConnectorProfileType.Rectangular))throw Bad("Nonrectangular section is unsupported.");
            w=Size(c,c is Duct?BuiltInParameter.RBS_CURVE_WIDTH_PARAM:BuiltInParameter.RBS_CABLETRAY_WIDTH_PARAM);
            h=Size(c,c is Duct?BuiltInParameter.RBS_CURVE_HEIGHT_PARAM:BuiltInParameter.RBS_CABLETRAY_HEIGHT_PARAM);
            half=0.5*(w.Value*Math.Abs(z.BasisX.Z)+h.Value*Math.Abs(z.BasisY.Z));
        }
        return new(c.Id.Value,line.GetEndPoint(0),line.GetEndPoint(1),half,d,w,h,peers.ToArray());
    }
    private static void RequireKind(State s,MepCurveResizeRules.Input i)
    {
        if(s.Diameter.HasValue!=i.Diameter.HasValue)throw Bad("Pipe needs diameter, duct/tray needs width and height.");
    }
    public static void Validate(Document doc,JsonElement op)
    {
        var i=MepCurveResizeRules.Parse(op);
        foreach(var id in i.Ids)RequireKind(Read(Target(doc,id)),i);
    }
    private static void Set(MEPCurve c,BuiltInParameter bip,double mm)
    {
        var p=c.get_Parameter(bip);
        if(p is null||p.IsReadOnly||!p.Set(mm/Mm))throw Bad("Native dimension was not set: "+bip);
    }
    internal static OperationReceipt Execute(Document doc,JsonElement op)
    {
        var i=MepCurveResizeRules.Parse(op);
        var before=i.Ids.Select(id=>Read(Target(doc,id))).ToArray();
        foreach(var s in before)
        {
            RequireKind(s,i);var c=Target(doc,s.Id);
            if(c is Pipe)Set(c,BuiltInParameter.RBS_PIPE_DIAMETER_PARAM,i.Diameter!.Value);
            else
            {
                Set(c,c is Duct?BuiltInParameter.RBS_CURVE_WIDTH_PARAM:BuiltInParameter.RBS_CABLETRAY_WIDTH_PARAM,i.Width!.Value);
                Set(c,c is Duct?BuiltInParameter.RBS_CURVE_HEIGHT_PARAM:BuiltInParameter.RBS_CABLETRAY_HEIGHT_PARAM,i.Height!.Value);
            }
        }
        doc.Regenerate();
        foreach(var s in before)
        {
            var current=Read(Target(doc,s.Id));
            double shift=MepCurveResizeRules.Anchor(i.Anchor,s.Start.Z*Mm,s.HalfHeightMm)-MepCurveResizeRules.Anchor(i.Anchor,current.Start.Z*Mm,current.HalfHeightMm);
            if(Math.Abs(shift)>0.00001){ElementTransformUtils.MoveElement(doc,new ElementId(s.Id),XYZ.BasisZ*(shift/Mm));doc.Regenerate();}
        }
        var binding=new Binding(i,before);var evidence=Verify(doc,binding);
        return new([],i.Ids.ToList()){Evidence=evidence,ReadbackBinding=binding};
    }
    internal static object Verify(Document doc,Binding binding)
    {
        var i=binding.Input;var receipts=new List<object>();
        foreach(var b in binding.Before)
        {
            var a=Read(Target(doc,b.Id));RequireKind(a,i);
            static void Close(double actual,double expected){if(!double.IsFinite(actual)||Math.Abs(actual-expected)>0.1)throw Bad("Native dimension, axis or anchor drift exceeded 0.1 mm.");}
            if(i.Diameter.HasValue)Close(a.Diameter!.Value,i.Diameter.Value);else{Close(a.Width!.Value,i.Width!.Value);Close(a.Height!.Value,i.Height!.Value);}
            foreach(var (oldPt,newPt) in new[]{(b.Start,a.Start),(b.End,a.End)})
            {
                Close(oldPt.X*Mm,newPt.X*Mm);Close(oldPt.Y*Mm,newPt.Y*Mm);
                Close(MepCurveResizeRules.Anchor(i.Anchor,newPt.Z*Mm,a.HalfHeightMm),MepCurveResizeRules.Anchor(i.Anchor,oldPt.Z*Mm,b.HalfHeightMm));
            }
            if(!a.Peers.SequenceEqual(b.Peers))throw Bad("Native physical connector identities or reciprocal connections changed.");
            double beforeBottom=Math.Min(b.Start.Z,b.End.Z)*Mm-b.HalfHeightMm,afterBottom=Math.Min(a.Start.Z,a.End.Z)*Mm-a.HalfHeightMm;
            receipts.Add(new{elementId=a.Id,diameterMm=a.Diameter,widthMm=a.Width,heightMm=a.Height,bottomElevationBeforeMm=beforeBottom,bottomElevationAfterMm=afterBottom,clearanceDeltaMm=afterBottom-beforeBottom,reciprocalConnectionCount=a.Peers.Length});
        }
        return new{nativeReadbackVerified=true,anchor=i.Anchor,segments=receipts};
    }
}
