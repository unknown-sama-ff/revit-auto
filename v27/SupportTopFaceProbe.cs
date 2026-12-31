using Autodesk.Revit.DB;
using System.Text.Json;

namespace RevitAutoV27;

// Isolated review-only native geometry diagnostic. No Transaction, family edit, or mutation.
internal static class SupportTopFaceProbe
{
    private const double Mm=304.8, ZTolMm=.001, PrismHeightMm=10, AreaTolMm2=SupportTopFaceRules.AreaTolMm2;
    private const int MaxElements=16, MaxRects=16, MaxSolids=64, MaxFaces=256, MaxLoops=256, MaxCurves=2048;
    internal sealed record Rect(double MinX,double MinY,double MaxX,double MaxY);
    private sealed record LoopEvidence(bool IsOuter,int CurveCount,object[] Edges);
    private sealed record FaceEvidence(long ElementId,int SolidIndex,double ZMm,double AreaMm2,LoopEvidence[] Loops);
    private sealed record RectEvidence(Rect Rect,double ExpectedMm2,double CoveredMm2,double UncoveredMm2,bool CompleteCoverage);
    private sealed record Result(string DocumentIdentity,long Revision,double TopZMm,string Method,bool Known,bool CompleteCoverage,
        long[] ElementIds,FaceEvidence[] Faces,RectEvidence[] Rects,string? Reason);
    private static double Ft(double x)=>x/Mm;
    private static XYZ P(double x,double y,double z)=>new(Ft(x),Ft(y),Ft(z));
    private static object Point(XYZ v)=>new { xMm=v.X*Mm,yMm=v.Y*Mm,zMm=v.Z*Mm };
    private static double AreaFromPrism(Solid s)=>s.Volume*Mm*Mm*Mm/PrismHeightMm;
    private static bool Finite(double x)=>double.IsFinite(x)&&Math.Abs(x)<=1e8;
    private static void ValidateRect(Rect r)
    {
        if (!Finite(r.MinX)||!Finite(r.MinY)||!Finite(r.MaxX)||!Finite(r.MaxY)||r.MaxX-r.MinX<2||r.MaxY-r.MinY<2)
            throw new ArgumentException("Each rectangle must be finite, ordered, and at least 2mm each side.");
    }
    internal static bool IsFullArea(double expected,double measured)=>SupportTopFaceRules.IsFullArea(expected,measured);
    internal static object Read(Document doc,JsonElement p,string currentIdentity,long currentRevision)
    {
        var keys=new HashSet<string>(StringComparer.Ordinal) { "documentIdentity","expectedRevision","elementIds","topZMm","rectangles" };
        if(p.ValueKind!=JsonValueKind.Object||p.EnumerateObject().Count()!=keys.Count||p.EnumerateObject().Select(k=>k.Name).Distinct().Count()!=keys.Count||p.EnumerateObject().Any(k=>!keys.Contains(k.Name)))
            throw new ArgumentException("Require exactly documentIdentity, expectedRevision, elementIds, topZMm, rectangles.");
        var ids=p.GetProperty("elementIds");var rr=p.GetProperty("rectangles");
        if(ids.ValueKind!=JsonValueKind.Array||ids.GetArrayLength()>MaxElements||rr.ValueKind!=JsonValueKind.Array||rr.GetArrayLength()>MaxRects)
            throw new ArgumentException("Invalid request arrays.");
        var rects=rr.EnumerateArray().Select(x=>{
            string[] required=["minXMm","minYMm","maxXMm","maxYMm"];
            if(x.ValueKind!=JsonValueKind.Object||x.EnumerateObject().Count()!=4||x.EnumerateObject().Any(k=>!required.Contains(k.Name))||x.EnumerateObject().Select(k=>k.Name).Distinct().Count()!=4)
                throw new ArgumentException("Rectangle requires exact minXMm,minYMm,maxXMm,maxYMm.");
            return new Rect(x.GetProperty(required[0]).GetDouble(),x.GetProperty(required[1]).GetDouble(),x.GetProperty(required[2]).GetDouble(),x.GetProperty(required[3]).GetDouble());
        }).ToArray();
        return Read(doc,currentIdentity,currentRevision,p.GetProperty("documentIdentity").GetString()??"",p.GetProperty("expectedRevision").GetInt64(),ids.EnumerateArray().Select(x=>x.GetInt64()).ToArray(),p.GetProperty("topZMm").GetDouble(),rects);
    }
    internal static object Read(Document doc,string currentIdentity,long currentRevision,string expectedIdentity,long expectedRevision,
        IReadOnlyList<long> elementIds,double topZMm,IReadOnlyList<Rect> rects)
    {
        if(doc.IsFamilyDocument||doc.IsModifiable||doc.IsReadOnly||string.IsNullOrEmpty(expectedIdentity)||expectedIdentity!=currentIdentity||expectedRevision!=currentRevision||expectedRevision<0)
            throw new ArgumentException("Require exact current native project pin in nonmodifiable writable project.");
        if(!Finite(topZMm)||elementIds.Count is <1 or >MaxElements||elementIds.Any(i=>i<=0)||elementIds.Distinct().Count()!=elementIds.Count||rects.Count is <1 or >MaxRects)
            throw new ArgumentException("Invalid ids, rectangles, or elevation.");
        foreach(var r in rects)ValidateRect(r);
        string method="native closed planar +Z face loops (holes preserved), GeometryCreationUtilities extrusion of 10mm, native union and intersection; no bbox or sampling; engineering compliance not determined";
        bool modified=doc.IsModified;var results=new List<RectEvidence>();var evid=new List<FaceEvidence>();var watch=System.Diagnostics.Stopwatch.StartNew();
        Solid? union=null;int solids=0,faces=0,loops=0,curves=0;
        void Budget(){if(watch.Elapsed>TimeSpan.FromSeconds(20)||solids>MaxSolids||faces>MaxFaces||loops>MaxLoops||curves>MaxCurves)throw new InvalidOperationException("Native evidence budget exceeded.");}
        void Consume(GeometryElement? geom,long id)
        {
            if(geom is null)throw new InvalidOperationException($"No geometry for {id}.");
            foreach(var obj in geom)
            {
                Budget();
                if(obj is GeometryInstance gi){using var ig=gi.GetInstanceGeometry();Consume(ig,id);continue;}
                if(obj is Mesh)throw new InvalidOperationException($"Unsupported mesh on {id}.");
                if(obj is not Solid solid||solid.Faces.Size==0)continue;
                if(!double.IsFinite(solid.Volume)||solid.Volume<0)throw new InvalidOperationException($"Invalid solid volume on {id}.");
                if(solid.Volume<=1e-9)continue;
                solids++;
                foreach(Face f in solid.Faces)
                {
                    faces++;Budget();
                    if(f is not PlanarFace pf||pf.FaceNormal.Normalize().DotProduct(XYZ.BasisZ)<1-1e-10||Math.Abs(pf.Origin.Z*Mm-topZMm)>ZTolMm)continue;
                    var native=pf.GetEdgesAsCurveLoops();
                    if(native.Count==0)throw new InvalidOperationException("Empty top face boundary.");
                    List<CurveLoop> shifted=[];List<LoopEvidence> le=[];
                    using var translation=Transform.CreateTranslation(new XYZ(0,0,Ft(topZMm)-pf.Origin.Z));
                    try
                    {
                        foreach(var lp in native)
                        {
                            loops++;Budget();if(lp.IsOpen())throw new InvalidOperationException("Open native top face loop.");
                            var edges=lp.ToArray();curves+=edges.Length;Budget();if(edges.Length<2||edges.Any(c=>!c.IsBound))throw new InvalidOperationException("Unsupported native boundary loop.");
                            foreach(var c in edges)if(c is not (Line or Arc))throw new InvalidOperationException("Unsupported native boundary curve.");
                            var edgeEvidence=edges.Select(c=>(object)new {kind=c.GetType().Name,start=Point(c.GetEndPoint(0)),end=Point(c.GetEndPoint(1)),arcCenter=c is Arc a?Point(a.Center):null,lengthMm=c.Length*Mm}).ToArray();
                            le.Add(new(lp.IsCounterclockwise(XYZ.BasisZ),edges.Length,edgeEvidence));
                            shifted.Add(CurveLoop.CreateViaTransform(lp,translation));
                        }
                        if(le.Count(l=>l.IsOuter)!=1)throw new InvalidOperationException("Unproven outer/inner loop classification.");
                        using var prism=GeometryCreationUtilities.CreateExtrusionGeometry(shifted,XYZ.BasisZ,Ft(PrismHeightMm));
                        if(!IsFullArea(pf.Area*Mm*Mm,AreaFromPrism(prism)))throw new InvalidOperationException("Extrusion area does not match native face area (holes/curve interpretation uncertain).");
                        var next=union is null?SolidUtils.Clone(prism):BooleanOperationsUtils.ExecuteBooleanOperation(union,prism,BooleanOperationsType.Union);
                        if(!double.IsFinite(next.Volume)||next.Volume<=0){next.Dispose();throw new InvalidOperationException("Native union volume invalid.");}
                        union?.Dispose();union=next;evid.Add(new(id,solids,pf.Origin.Z*Mm,pf.Area*Mm*Mm,le.ToArray()));
                    }
                    finally{foreach(var lp in native)lp.Dispose();foreach(var lp in shifted)lp.Dispose();}
                }
            }
        }
        try
        {
            using var opts=new Options{ComputeReferences=false,IncludeNonVisibleObjects=false,DetailLevel=ViewDetailLevel.Fine};
            foreach(long id in elementIds)
            {
                var el=doc.GetElement(new ElementId(id))??throw new InvalidOperationException($"Missing support {id}.");
                int prior=solids;using var geom=el.get_Geometry(opts);Consume(geom,id);
                if(solids==prior)throw new InvalidOperationException($"No positive-volume support solid on {id}.");
            }
            foreach(var r in rects)
            {
                Budget();XYZ[] pts=[P(r.MinX,r.MinY,topZMm),P(r.MaxX,r.MinY,topZMm),P(r.MaxX,r.MaxY,topZMm),P(r.MinX,r.MaxY,topZMm)];
                using var lp=CurveLoop.Create(Enumerable.Range(0,4).Select(i=>(Curve)Line.CreateBound(pts[i],pts[(i+1)%4])).ToList());
                using var prism=GeometryCreationUtilities.CreateExtrusionGeometry([lp],XYZ.BasisZ,Ft(PrismHeightMm));
                double expected=(r.MaxX-r.MinX)*(r.MaxY-r.MinY);
                if(!IsFullArea(expected,AreaFromPrism(prism)))throw new InvalidOperationException("Request rectangle native volume failed self-check.");
                double covered=0;
                if(union is not null){using var cut=BooleanOperationsUtils.ExecuteBooleanOperation(union,prism,BooleanOperationsType.Intersect);covered=AreaFromPrism(cut);}
                if(!double.IsFinite(covered)||covered<0||covered>expected+AreaTolMm2)throw new InvalidOperationException("Invalid native intersection area.");
                results.Add(new(r,expected,covered,Math.Max(0,expected-covered),IsFullArea(expected,covered)));
            }
            if(doc.IsModified!=modified)throw new InvalidOperationException("Document modified state changed unexpectedly.");
            return new Result(currentIdentity,currentRevision,topZMm,method,true,results.All(r=>r.CompleteCoverage),elementIds.ToArray(),evid.ToArray(),results.ToArray(),null);
        }
        catch(Exception x)
        {
            return new Result(currentIdentity,currentRevision,topZMm,method,false,false,elementIds.ToArray(),[],[],x.GetType().Name+": "+x.Message);
        }
        finally{union?.Dispose();}
    }
}
