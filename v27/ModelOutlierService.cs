using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class ModelOutlierService
{
    private static BuiltInCategory[] Categories => new List<BuiltInCategory> {
        BuiltInCategory.OST_Walls, BuiltInCategory.OST_Floors, BuiltInCategory.OST_Roofs,
        BuiltInCategory.OST_StructuralColumns, BuiltInCategory.OST_StructuralFraming,
        BuiltInCategory.OST_StructuralFoundation, BuiltInCategory.OST_GenericModel
    }.ToArray();

    internal static object Read(Document doc, JsonElement parameters, CancellationToken cancellation)
    {
        const int gridCap = 128, modelCap = 1500;
        const string scope = "Bounded heuristic over local grids and selected physical categories; links, analytical elements and other disciplines are excluded. No output authorizes deletion.";
        var limitValue = JsonDefaults.Int64(parameters, "limit");
        var distanceValue = JsonDefaults.Double(parameters, "minimumDistanceMm");
        if ((JsonDefaults.Has(parameters, "limit") && limitValue is null)
            || limitValue is < 1 or > 100 || (JsonDefaults.Has(parameters, "minimumDistanceMm") && distanceValue is null)
            || distanceValue is < 1000 or > 1000000)
            throw new BridgeException("invalid_outlier_request", "limit 1..100 and minimumDistanceMm 1000..1000000 are required when supplied.");
        int limit = (int)(limitValue ?? 30);
        double threshold = (distanceValue ?? 3000) / 304.8;
        var grids = NativeCollector.Run(doc, c => c.OfClass(typeof(Grid)).Cast<Grid>().Take(gridCap + 1).ToArray());
        Element[] candidates;
        using (var catFilter = new ElementMulticategoryFilter(Categories.ToList()))
        using (var candidateCollector = new FilteredElementCollector(doc))
        {
            candidates = candidateCollector.WhereElementIsNotElementType()
                .WherePasses(catFilter).Take(modelCap + 1).ToArray();
        }
        var gridBounds = grids.Select(TryBounds).OfType<OutlierBounds>().ToArray();
        if (grids.Length < 2 || grids.Length > gridCap || gridBounds.Length != grids.Length
            || candidates.Length > modelCap)
            return new { status = "unknown", scope, reason = "insufficient, incomplete or capped grid/model baseline", gridCount = grids.Length,
                candidateCount = candidates.Length, hits = Array.Empty<object>() };

        var envelope = OutlierBounds.Envelope(gridBounds);
        if (Math.Min(envelope.MaxX-envelope.MinX, envelope.MaxY-envelope.MinY) <= 1.0 / 304.8)
            return new { status = "unknown", scope, reason = "degenerate grid envelope", hits = Array.Empty<object>() };
        var measured = candidates.Select(e => (Element: e, Bounds: TryBounds(e))).ToArray();
        var review = new List<object>();
        var unknown = measured.Where(e => e.Bounds is null).Select(e => e.Element.Id.Value).ToArray();
        int count = 0;
        foreach (var (element, bounds) in measured)
        {
            cancellation.ThrowIfCancellationRequested();
            if (bounds is not OutlierBounds box) continue;
            var gridGap = box.PlanGap(envelope);
            // One remote cluster can legitimately be a separate structure. Report isolated
            // evidence only if all within-scope peer bounding boxes were actually readable.
            if (unknown.Length != 0 || measured.Length < 2) continue;
            var peerGap = measured.Where(pair => pair.Element.Id.Value != element.Id.Value)
                .Min(pair => box.Gap(pair.Bounds!.Value));
            bool outside = gridGap >= threshold;
            bool verticallyDisjoint = peerGap >= threshold && measured.Where(pair => pair.Element.Id.Value != element.Id.Value)
                .Any(pair => box.PlanGap(pair.Bounds!.Value) <= threshold && box.VerticalGap(pair.Bounds!.Value) >= threshold);
            if (peerGap < threshold || (!outside && !verticallyDisjoint)) continue;
            count++;
            if (review.Count == limit) continue;
            review.Add(new { elementId = element.Id.Value, categoryId = element.Category?.Id.Value,
                reason = outside ? "isolated_outside_axis_envelope" : "isolated_vertical_gap",
                minMm = new[] { box.MinX*304.8, box.MinY*304.8, box.MinZ*304.8 },
                maxMm = new[] { box.MaxX*304.8, box.MaxY*304.8, box.MaxZ*304.8 },
                axisEnvelopeGapMm = gridGap * 304.8, nearestPeerBoundsGapMm = peerGap * 304.8 });
        }
        return new { status = unknown.Length == 0 && measured.Length >= 2 ? "review_candidates_only" : "unknown",
            scope, gridIds = grids.Select(e => e.Id.Value).ToArray(), candidateCount = candidates.Length,
            minimumDistanceMm = threshold * 304.8, resultCount = count, truncated = count > limit,
            unreadableCount = unknown.Length, unreadableElementIds = unknown.Take(limit).ToArray(), hits = review };
    }

    private static OutlierBounds? TryBounds(Element e)
    {
        try
        {
            if (e.get_BoundingBox(null) is not BoundingBoxXYZ b) return null;
            var points = (from x in new[]{b.Min.X,b.Max.X}
                          from y in new[]{b.Min.Y,b.Max.Y}
                          from z in new[]{b.Min.Z,b.Max.Z}
                          select b.Transform.OfPoint(new XYZ(x,y,z))).ToArray();
            if (!points.All(p => double.IsFinite(p.X) && double.IsFinite(p.Y) && double.IsFinite(p.Z))) return null;
            return new(points.Min(p=>p.X),points.Min(p=>p.Y),points.Min(p=>p.Z),
                points.Max(p=>p.X),points.Max(p=>p.Y),points.Max(p=>p.Z));
        }
        catch (Exception) { return null; }
    }
}
