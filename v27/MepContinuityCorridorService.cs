using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static partial class MepGapSurveyService
{
    internal const string ContinuityCorridorFeature="mep-continuity-corridor-preview-v1";

    internal static object PreviewContinuityCorridor(Document doc,JsonElement request,CancellationToken ct)
    {
        static BridgeException Invalid(string description)=>new("invalid_continuity_corridor",description);
        var known=new HashSet<string>(StringComparer.Ordinal){"documentIdentity","expectedRevision","sourceElementId","sourceConnectorId","route","minClearanceMm"};
                var seen=new HashSet<string>(StringComparer.Ordinal);
        if(request.ValueKind!=JsonValueKind.Object||request.EnumerateObject().Any(x=>
            !seen.Add(x.Name)||!known.Remove(x.Name)&&x.Name!="sourceStockSetbackMm")||known.Count!=0)
            throw Invalid("Use exact pin, one open native anchor, and a bounded translated centerline.");
        if(JsonDefaults.String(request,"documentIdentity")!=RevitCommandRouter.Identity(doc)||
           JsonDefaults.Int64(request,"expectedRevision")!=RevitCommandRouter.Revision(doc)||doc.IsFamilyDocument)
            throw new BridgeException("invalid_document_read_pin","Read the exact active project before corridor assessment.");
        if(ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw new BridgeException("coordination_required","Enable Detailed Coordination before assessing modeled bypass alternatives.");
        double min=PlanRules.Number(request,"minClearanceMm");
        if(min<2200||min<ModelingModePreference.Read(RuntimeFiles.DirectoryPath).MinClearanceMm||min>5000)
            throw Invalid("Clearance must not be below the active coordination gate.");
        long id=JsonDefaults.Int64(request,"sourceElementId")??0;
        long raw=JsonDefaults.Int64(request,"sourceConnectorId")??-1;
        if(id<=0||id>9007199254740991L||raw is <0 or > int.MaxValue||
           ReadPort(doc,id,(int)raw) is not { } source || string.IsNullOrWhiteSpace(source.System) ||
           Lookup(doc,id,(int)raw) is not Connector connector || connector.Owner is not (Autodesk.Revit.DB.Electrical.CableTray or Autodesk.Revit.DB.Plumbing.Pipe))
            throw Invalid("Source must be an open, classified native tray or pressure pipe connector.");
        if(connector.Domain==Domain.DomainPiping && connector.PipeSystemType is PipeSystemType.Sanitary or PipeSystemType.Vent)
            throw Invalid("Gravity and vent routing are excluded.");
        if(!request.TryGetProperty("route",out var list)||list.ValueKind!=JsonValueKind.Array||list.GetArrayLength() is <2 or >9)
            throw Invalid("Use 2..9 reviewed points.");
        var points=list.EnumerateArray().Select(p=>{
            if(p.ValueKind!=JsonValueKind.Array||p.GetArrayLength()!=3)throw Invalid("Point must be [X,Y,Z] in mm.");
            var values=p.EnumerateArray().Select(q=>q.ValueKind==JsonValueKind.Number&&q.TryGetDouble(out var v)&&double.IsFinite(v)&&Math.Abs(v)<=1e7?v:throw Invalid("Point coordinates are nonfinite or out of range.")).ToArray();
            return new XYZ(values[0]/Mm,values[1]/Mm,values[2]/Mm);
        }).ToArray();
        double stockMm=JsonDefaults.Has(request,"sourceStockSetbackMm")?PlanRules.Number(request,"sourceStockSetbackMm"):0;
        if(stockMm is <0 or >6000 ||
            stockMm>0 && (connector.Owner is not MEPCurve {Location:LocationCurve {Curve:Line stock}} ||
                stock.Length*Mm-stockMm<800 || Math.Abs(source.Dz)>1e-7))
            throw Invalid("Borrowing stock requires an aligned horizontal straight run with reserve. No stock was changed.");
        var start=connector.Origin-connector.CoordinateSystem.BasisZ*(stockMm/Mm);
        if(points[0].DistanceTo(start)>0.1/Mm||points.Zip(points.Skip(1),(a,b)=>a.DistanceTo(b)*Mm).Any(mm=>mm<20||mm>25000))
            throw Invalid("Route must start at the live connector with measured non-degenerate legs.");
        var check=points.SelectMany((p,i)=>i+1<points.Length?Enumerable.Range(0,Math.Max(1,(int)Math.Ceiling(p.DistanceTo(points[i+1])*Mm/500)))
            .Select(k=>p+(points[i+1]-p)*(k/(double)Math.Max(1,(int)Math.Ceiling(p.DistanceTo(points[i+1])*Mm/500)))):new[]{p}).ToArray();
        // Native corridor checks stock sweep only. Bounding certified entirely by existing no-write planning and executor.
        var rows=new List<object>();var open=0;
        for(int i=0;i+1<points.Length;i++)
        {
            ct.ThrowIfCancellationRequested();
            var result=Corridor(doc,connector,connector,points[i],points[i+1],null,true,true);
            if(result.blockers.Count==0&&result.unknown.Count==0)open++;
            rows.Add(new{segment=i+1,startMm=V(points[i]),endMm=V(points[i+1]),result.blockers,result.unknown});
        }
        return NativeReadSnapshot.Freeze(new { documentIdentity=RevitCommandRouter.Identity(doc),revision=RevitCommandRouter.Revision(doc),
            readOnly=true,sourceElementId=id,sourceConnectorId=raw,source,sourceStockSetbackMm=stockMm,segments=rows,clearStockSegments=open,
            sampleCoordinates=check.Select(V).ToArray(),requiredMinimumMm=min,
            verifiedFittings=false,verifiedHeadroom=false,writeAuthorized=false,
            note="Stock preview only. Reuse independently measured finished-floor inputs and native fitting proofs per candidate; no horizontal return or branch is approved by this result." });
    }
}
