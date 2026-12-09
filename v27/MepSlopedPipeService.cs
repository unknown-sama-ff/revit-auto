using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
namespace RevitAutoV27;

internal static class MepSlopedPipeService
{
    private static double Horizontal(XYZ d) => Math.Sqrt(d.X*d.X+d.Y*d.Y);
    internal static MepSlopedPipeRules.Spec? Preflight(JsonElement op,Line line)
    {
        var d=line.GetEndPoint(1)-line.GetEndPoint(0);
        return MepSlopedPipeRules.Parse(op,Horizontal(d)*304.8,d.Z*304.8);
    }
    internal static object? Verify(JsonElement op,Line line,Pipe pipe)
    {
        var spec=Preflight(op,line); if(spec is null)return null;
        if(pipe.Location is not LocationCurve lc || lc.Curve is not Line native) throw MepSlopedPipeRules.Invalid("Native pipe is not straight.");
        var a=native.GetEndPoint(0);var b=native.GetEndPoint(1);
        if(b.DistanceTo(line.GetEndPoint(0))<a.DistanceTo(line.GetEndPoint(0))) (a,b)=(b,a);
        if(a.DistanceTo(line.GetEndPoint(0))*304.8>0.1||b.DistanceTo(line.GetEndPoint(1))*304.8>0.1) throw MepSlopedPipeRules.Invalid("Native pipe endpoints differ from request.");
        var delta=b-a;var h=Horizontal(delta);double percent=100*delta.Z/h;
        MepSlopedPipeRules.RequireSlope(percent,spec.Percent);
        var inner=pipe.get_Parameter(BuiltInParameter.RBS_PIPE_INNER_DIAM_PARAM);
        if(inner is null||!inner.HasValue||inner.StorageType!=StorageType.Double) throw MepSlopedPipeRules.Invalid("No native inner diameter.");
        double id=inner.AsDouble()*304.8,ratio=h/delta.GetLength();
        var start=MepSlopedPipeRules.EndInvert(a.Z*304.8,id,ratio);var end=MepSlopedPipeRules.EndInvert(b.Z*304.8,id,ratio);
        if(spec.StartInvert.HasValue&&Math.Abs(start-spec.StartInvert.Value)>0.1) throw MepSlopedPipeRules.Invalid("Native start invert differs by more than 0.1 mm.");
        return new { pipeId=pipe.Id.Value,slopePercent=percent,startInvertElevationMm=start,endInvertElevationMm=end,innerDiameterMm=id,nativeReadbackVerified=true };
    }
}
