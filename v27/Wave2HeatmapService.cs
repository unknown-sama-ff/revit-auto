using System.Diagnostics;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static partial class CollisionCheckService
{
    private static readonly BuiltInCategory[] HeatFloorCategories =
        [BuiltInCategory.OST_Floors, BuiltInCategory.OST_StructuralFoundation];
    private static readonly BuiltInCategory[] HeatObstructionCategories =
        [BuiltInCategory.OST_PipeCurves, BuiltInCategory.OST_PipeFitting, BuiltInCategory.OST_PipeAccessory,
        BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_DuctFitting, BuiltInCategory.OST_DuctAccessory,
        BuiltInCategory.OST_DuctTerminal, BuiltInCategory.OST_CableTray, BuiltInCategory.OST_CableTrayFitting,
        BuiltInCategory.OST_PipeInsulations, BuiltInCategory.OST_DuctInsulations, BuiltInCategory.OST_Sprinklers,
        BuiltInCategory.OST_StructConnections, BuiltInCategory.OST_StructuralFraming, BuiltInCategory.OST_Ceilings];
    private sealed record HeatCandidate(Element Element, long LinkId, Transform Frame, CollisionBounds Bounds, bool Floor, bool Mep);

    internal static object ProbeHeatmap(Document doc, JsonElement request, CancellationToken cancellation)
    {
        static BridgeException Invalid(string text) => new("invalid_wave2_heatmap", text);
        var raw = JsonDefaults.Array(request, "points").ToArray();
        if (raw.Length is < 1 or > Wave2HeatmapRules.MaxProbePoints)
            throw Invalid("Supply 1..512 unique grid centers or reference points.");
        double low = PlanRules.Number(request, "minZMm"), split = PlanRules.Number(request, "floorSearchTopZMm"),
            high = PlanRules.Number(request, "maxZMm");
        if (Math.Abs(low) > 1e7 || Math.Abs(high) > 1e7 || split <= low || split >= high || high - low > 30000)
            throw Invalid("Supply ordered, bounded measurement elevations.");
        var grid = JsonDefaults.String(request, "sampleKind") is not "reference";
        var points = raw.Select(r => (X: PlanRules.Number(r, "xMm"), Y: PlanRules.Number(r, "yMm"),
            Owner: JsonDefaults.Int64(r, "obstructionId") ?? 0)).ToArray();
        if (points.Distinct().Count() != points.Length || points.Any(p => Math.Abs(p.X) > 1e7 || Math.Abs(p.Y) > 1e7 ||
            (grid && (!Wave2HeatmapRules.MatchesGrid(p.X) || !Wave2HeatmapRules.MatchesGrid(p.Y) || p.Owner != 0)) || p.Owner < 0))
            throw Invalid("Invalid grid alignment, coordinate, obstruction ID, or duplicate point.");
        var finished = new HashSet<(long Link, long Id)>();
        foreach (var r in JsonDefaults.Array(request, "finishedFloorSources"))
        {
            var lid = JsonDefaults.Int64(r, "linkInstanceId") ?? -1;
            var id = JsonDefaults.Int64(r, "elementId") ?? 0;
            var source = lid == 0 ? doc : (doc.GetElement(new ElementId(lid)) as RevitLinkInstance)?.GetLinkDocument();
            if (lid < 0 || id <= 0 || source?.GetElement(new ElementId(id)) is not Element e ||
                e is ElementType || e.Category is null || !HeatFloorCategories.Contains((BuiltInCategory)e.Category.Id.Value)
                || !finished.Add((lid, id)) || finished.Count > 256)
                throw Invalid("Finished floor references must be explicit, existing, unique floor/foundation instances.");
        }
        var supportIds = JsonDefaults.Array(request, "supportIds").Select(r => r.GetInt64()).ToHashSet();
        if (supportIds.Count > 1024 || supportIds.Any(id => id <= 0 || doc.GetElement(new ElementId(id)) is not FamilyInstance))
            throw Invalid("Support IDs must be existing native family instances.");
        var snapshot = new Dictionary<(long Link, long Id), GeometrySnapshot>();
        var candidates = new List<HeatCandidate>();
        var gaps = new List<object>();
        var clock = Stopwatch.StartNew();
        var minx = points.Min(p => p.X); var maxx = points.Max(p => p.X);
        var miny = points.Min(p => p.Y); var maxy = points.Max(p => p.Y);
        void Add(Element e, long link, Transform frame, bool floor, bool upperFloorOnly = false)
        {
            CheckBudget(clock, cancellation);
            using var bbox = e.get_BoundingBox(null);
            var b = bbox is null ? null : Box(bbox, frame);
            if (b is null) { gaps.Add(new { elementId = e.Id.Value, linkInstanceId = link }); return; }
            if (b.MaxX < minx || b.MinX > maxx || b.MaxY < miny || b.MinY > maxy ||
                b.MaxZ < low || b.MinZ > high || floor && b.MinZ > split || upperFloorOnly && b.MinZ <= split) return;
            if (candidates.Count >= 14000) throw Invalid("Heatmap geometry inventory exceeded bounds; reduce the tiled request extent.");
            bool isMep=!floor&&link==0&&e.Category?.BuiltInCategory is not (BuiltInCategory.OST_Floors or
                BuiltInCategory.OST_StructuralFoundation or BuiltInCategory.OST_StructuralFraming or BuiltInCategory.OST_Ceilings);
            candidates.Add(new(e, link, frame, b, floor, isMep));
        }
        using var floorsFilter = new ElementMulticategoryFilter(HeatFloorCategories);
        using var overheadFilter = new ElementMulticategoryFilter(HeatObstructionCategories);
        using var structureFilter = new ElementMulticategoryFilter([BuiltInCategory.OST_StructuralFraming, BuiltInCategory.OST_Ceilings]);
        void CollectFloors(Document source, long link, Transform frame)
        {
            using var fc = new FilteredElementCollector(source);
            foreach (var e in fc.WhereElementIsNotElementType().WherePasses(floorsFilter)) { Add(e, link, frame, true); Add(e,link,frame,false,true); }
        }
        CollectFloors(doc, 0, Transform.Identity);
        using (var hc = new FilteredElementCollector(doc))
            foreach (var e in hc.WhereElementIsNotElementType().WherePasses(overheadFilter)) Add(e, 0, Transform.Identity, false);
        foreach (var id in supportIds)
            if (doc.GetElement(new ElementId(id)) is FamilyInstance e &&
                (e.Category is null || !HeatObstructionCategories.Contains((BuiltInCategory)e.Category.Id.Value)))
                Add(e, 0, Transform.Identity, false);
                foreach(var id in points.Where(p=>p.Owner!=0).Select(p=>p.Owner).Distinct())
        {
            if(doc.GetElement(new ElementId(id)) is not Element e || e is ElementType || e.ViewSpecific)
                throw Invalid("Reference obstruction must be an existing physical instance.");
            if(!candidates.Any(c=>!c.Floor&&c.LinkId==0&&c.Element.Id.Value==id))
                Add(e,0,Transform.Identity,false);
        }
        var loadedLinks = new List<long>();
        var unloadedLinks = new List<long>();
        using (var lc = new FilteredElementCollector(doc))
            foreach (RevitLinkInstance link in lc.OfClass(typeof(RevitLinkInstance)))
            {
                if (link.GetLinkDocument() is not Document source) { unloadedLinks.Add(link.Id.Value); continue; }
                var frame = link.GetTotalTransform();
                loadedLinks.Add(link.Id.Value);
                CollectFloors(source, link.Id.Value, frame);
                using var sc = new FilteredElementCollector(source);
                foreach (var e in sc.WhereElementIsNotElementType().WherePasses(structureFilter))
                    Add(e, link.Id.Value, frame, false);
            }
        var rows = new List<object>();
        static XYZ Pt(double x, double y, double z) => new(x / 304.8, y / 304.8, z / 304.8);
        try
        {
            using var native = new SolidCurveIntersectionOptions { ResultType = SolidCurveIntersectionMode.CurveSegmentsInside };
            foreach (var p in points)
            {
                CheckBudget(clock, cancellation);
                (double Z, long Id, long Link)? finishTop = null, structureTop = null, obstruction = null;
                var uncertainty = new HashSet<long>(); var encountered=new List<(double low,double high,long id,long link,bool mep)>();
                using var floorRay = Line.CreateBound(Pt(p.X,p.Y,low), Pt(p.X,p.Y,split));
                using var upperRay = Line.CreateBound(Pt(p.X,p.Y,low), Pt(p.X,p.Y,high));
                foreach (var q in candidates)
                {
                    if (p.X < q.Bounds.MinX-0.001 || p.X > q.Bounds.MaxX+0.001 ||
                        p.Y < q.Bounds.MinY-0.001 || p.Y > q.Bounds.MaxY+0.001 ||
                        !q.Floor && (q.Bounds.MaxZ < low || p.Owner != 0 && (q.LinkId != 0 || q.Element.Id.Value != p.Owner)))
                        continue;
                    var key = (q.LinkId, q.Element.Id.Value);
                    if (!snapshot.TryGetValue(key, out var geometry))
                        snapshot.Add(key, geometry = ReadGeometry(q.Element, clock, cancellation, q.Frame));
                    if (!geometry.Complete) { uncertainty.Add(key.Item2); continue; }
                    foreach (var item in geometry.Solids)
                    {
                        if (p.X < item.Bounds.MinX-0.001 || p.X > item.Bounds.MaxX+0.001 ||
                            p.Y < item.Bounds.MinY-0.001 || p.Y > item.Bounds.MaxY+0.001) continue;
                        try
                        {
                            using var hit = item.Solid.IntersectWithCurve(q.Floor ? floorRay : upperRay, native);
                            for (var i = 0; i < hit.SegmentCount; ++i)
                            {
                                using var seg = hit.GetCurveSegment(i);
                                var a = seg.GetEndPoint(0).Z*304.8; var b = seg.GetEndPoint(1).Z*304.8;
                                if (q.Floor)
                                {
                                    double top = Math.Max(a,b);
                                    if (top >= split-0.001) { uncertainty.Add(key.Item2); continue; }
                                    if (finished.Contains(key))
                                    { if (finishTop is null || finishTop.Value.Z < top) finishTop = (top,key.Item2,q.LinkId); }
                                    else if (structureTop is null || structureTop.Value.Z < top) structureTop = (top,key.Item2,q.LinkId);
                                }
                                else
                                {
                                    encountered.Add((Math.Min(a,b),Math.Max(a,b),key.Item2,q.LinkId,q.Mep));
                                }
                            }
                        }
                        catch (Autodesk.Revit.Exceptions.InvalidOperationException) { uncertainty.Add(key.Item2); }
                    }
                }
                var floor = finishTop ?? structureTop;
                if(floor is { } datum)
                    foreach(var span in encountered.Where(x=>x.high>datum.Z+0.001))
                    {
                        var bottom=Math.Max(span.low,datum.Z);
                        if(obstruction is null||obstruction.Value.Z>bottom) obstruction=(bottom,span.id,span.link);
                    }
                var ambiguousFloor = finishTop.HasValue && structureTop.HasValue && structureTop.Value.Z > finishTop.Value.Z+1;
                double? clearance = obstruction?.Z - floor?.Z;
                var unknown = uncertainty.Count > 0 || gaps.Count > 0 || ambiguousFloor || unloadedLinks.Count > 0;
                var hasMep = floor is { } surface && encountered.Any(q=>q.mep&&q.high>surface.Z+0.001);
                var roofLimit = obstruction?.Z ?? high;
                var inferredBand = grid && floor is { } basis
                    ? Wave2HeatmapRules.ClassifyGrid(clearance,roofLimit-basis.Z,finishTop.HasValue,hasMep,unknown)
                    : Wave2HeatmapRules.Band(clearance,finishTop.HasValue,unknown);
                rows.Add(new { hasMepOverhead=floor.HasValue&&!unknown?(bool?)hasMep:null,
                    certifiedLowerBoundMm=obstruction is null&&floor is not null&&!unknown ? high-floor.Value.Z : (double?)null, xMm = p.X,yMm = p.Y, requestedObstructionId = p.Owner == 0 ? (long?)null : p.Owner,
                    band = inferredBand,
                    reason = unknown ? "incomplete_or_ambiguous_geometry" : floor is null ? "no_floor_hit" : obstruction is null
                        ? "no_overhead_hit_within_probe_window" : finishTop is null ? "finished_floor_not_evidenced" : null,
                    netMm = clearance, floorZMm = floor?.Z, floorElementId = floor?.Id, floorLinkInstanceId = floor?.Link,
                    floorBasis = finishTop.HasValue ? "reviewed_finished_surface" : floor.HasValue ? "structural_proxy" : "unknown",
                    obstructionZMm = obstruction?.Z, obstructionElementId = obstruction?.Id, obstructionLinkInstanceId = obstruction?.Link,
                    uncertaintyIds = uncertainty.Order().ToArray() });
            }
        }
        finally { foreach (var item in snapshot.Values) item.Dispose(); }
        return new { readOnly = true, samplingsAreNotContinuousClearance = true, sampleKind = grid ? "grid" : "reference",
            spacingMm = grid ? 1000 : (int?)null, zWindowMm = new[] {low,split,high}, loadedLinks,unloadedLinks,
            elementBoundsMissing = gaps.Take(50).ToArray(), missingBoundsCount = gaps.Count, rows };
    }
}
