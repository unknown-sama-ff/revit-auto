using System.Text.Json;
namespace RevitAutoV27;

internal static class MepSlopedPipeRules
{
    internal sealed record Spec(double Percent, double? StartInvert);
    internal static BridgeException Invalid(string message) => new("invalid_pipe_slope", message);
    internal static double? Number(JsonElement op,string key)
    {
        if (!op.TryGetProperty(key,out var v)) return null;
        return v.ValueKind==JsonValueKind.Number && v.TryGetDouble(out var n) && double.IsFinite(n)
            ? n : throw Invalid(key+" must be a finite number.");
    }
    internal static Spec? Parse(JsonElement op,double horizontalMm,double riseMm)
    {
        var p=Number(op,"slopePercent"); var inv=Number(op,"invertElevationMm"); bool verify=false;
        if(op.TryGetProperty("verifySlope",out var flag))
            verify=flag.ValueKind switch {JsonValueKind.True=>true,JsonValueKind.False=>false,_=>throw Invalid("verifySlope must be boolean.")};
        if(p is null && inv is null && !verify) return null;
        if(!double.IsFinite(horizontalMm)||horizontalMm<=0.001||!double.IsFinite(riseMm))throw Invalid("Slope requires finite rise and a nonzero horizontal run.");
        double actual=100*riseMm/horizontalMm;
        if (actual == 0 || p is double requested && (requested == 0 || Math.Sign(requested) != Math.Sign(actual)))
            throw Invalid("An explicit slope verification needs a nonzero grade in the requested direction.");
        RequireSlope(actual,p??actual);
        return new(p??actual,inv);
    }
    internal static void RequireSlope(double actual,double requested)
    {
        if(!double.IsFinite(actual)||!double.IsFinite(requested)||Math.Abs(actual-requested)>0.05+1e-10)
            throw Invalid("Signed slope differs from the request by more than 0.05 percentage points.");
    }
    internal static double EndInvert(double centerZ,double innerDiameterMm,double horizontalRatio)
    {
        if(!double.IsFinite(innerDiameterMm)||innerDiameterMm<=0||!double.IsFinite(horizontalRatio)||horizontalRatio<=0||horizontalRatio>1+1e-12)
            throw Invalid("Native inner diameter and nonvertical cross section required for invert.");
        return centerZ-innerDiameterMm*0.5*horizontalRatio;
    }
}
