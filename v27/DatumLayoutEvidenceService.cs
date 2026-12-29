using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class DatumLayoutEvidenceService
{
    public static object Get(UIApplication app, JsonElement p, CancellationToken cancellation)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document","Open the reviewed project.");
        var identity = RevitCommandRouter.Identity(doc);
        var revision = RevitCommandRouter.Revision(doc);
        if (JsonDefaults.String(p,"documentIdentity") != identity || JsonDefaults.Int64(p,"expectedRevision") != revision)
            throw new BridgeException("drawing_context_changed","Re-read document identity and revision.");
        var modified = doc.IsModified;
        var started = System.Diagnostics.Stopwatch.StartNew();
        void Check()
        {
            cancellation.ThrowIfCancellationRequested();
            if (started.Elapsed.TotalSeconds > 20) throw new BridgeException("datum_layout_timeout","Datum inspection exceeded its read-only time budget.");
            if (!doc.IsValidObject || doc.IsModifiable || doc.IsFamilyDocument || doc.IsModified != modified ||
                !doc.Equals(app.ActiveUIDocument?.Document) || RevitCommandRouter.Revision(doc) != revision)
                throw new BridgeException("drawing_context_changed","Document is unsuitable or changed during inspection.");
        }
        Check();
        if (JsonDefaults.Int64(p,"viewId") is not long id || id <= 0 ||
            doc.GetElement(new ElementId(id)) is not View view || view.IsTemplate ||
            view.ViewType is not (ViewType.FloorPlan or ViewType.CeilingPlan or ViewType.EngineeringPlan or ViewType.Section or ViewType.Elevation) ||
            view.Scale <= 0 || !FilteredElementCollector.IsViewValidForElementIteration(doc,view.Id))
            throw new BridgeException("datum_view_unsupported","Select an eligible native plan, section or elevation.");
        var origin = view.Origin;
        var right = view.RightDirection;
        var up = view.UpDirection;
        var scale = view.Scale;
        object Project(XYZ point)
        {
            var xy = point - origin;
            return new { xMm=JsonDefaults.InternalToMm(xy.DotProduct(right))/scale, yMm=JsonDefaults.InternalToMm(xy.DotProduct(up))/scale };
        }
        var records = new List<object>();
        var truncated = false;
        using var datumFilter = new ElementMulticlassFilter([typeof(Grid), typeof(Level)]);
        using var visible = new FilteredElementCollector(doc,view.Id).WherePasses(datumFilter);
        foreach (var datum in visible.Cast<DatumPlane>())
        {
            Check();
            if (datum is not (Grid or Level) || datum.IsHidden(view)) continue;
            if (records.Count >= 1000) { truncated = true; break; }
            foreach (var end in new[] { DatumEnds.End0, DatumEnds.End1 })
            {
                Check();
                try
                {
                    if (!datum.IsBubbleVisibleInView(end,view)) continue;
                    var extent = datum.GetDatumExtentTypeInView(end,view);
                    var curves = datum.GetCurvesInView(extent,view);
                    var leader = datum.GetLeader(end,view);
                    var index = end == DatumEnds.End0 ? 0 : 1;
                    var endpoint = curves.Count == 1 && curves[0] is Line line && line.IsBound
                        ? Project(line.GetEndPoint(index)) : null;
                    records.Add(new { elementId=datum.Id.Value, datumType=datum is Grid ? "grid" : "level",
                        name=datum.Name, end=index, visibility="bubble_enabled", extent=extent.ToString(),
                        curveCount=curves.Count, displayedStraightCurveEndpoint=endpoint,
                        leader=leader is null ? null : new { anchor=Project(leader.Anchor), elbow=Project(leader.Elbow), end=Project(leader.End) },
                        glyphBoundsStatus="unknown", glyphBoundsReason="native_datum_glyph_bounds_unavailable" });
                }
                catch (Autodesk.Revit.Exceptions.ArgumentException)
                {
                    records.Add(new { elementId=datum.Id.Value, end=(int)end, visibility="unknown", glyphBoundsStatus="unknown", reason="native_datum_end_unsupported" });
                }
                catch (Autodesk.Revit.Exceptions.InvalidOperationException)
                {
                    records.Add(new { elementId=datum.Id.Value, end=(int)end, visibility="unknown", glyphBoundsStatus="unknown", reason="native_datum_end_unavailable" });
                }
            }
        }
        Check();
        return new { documentIdentity=identity, documentRevision=revision, viewId=id, scale, truncated, items=records,
            coordinateSpace="view_origin_right_up_paper_mm", usedSheetTransform=false, measuredGlyphBounds=false,
            nativeCollisionCertification=false, readOnly=true };
    }
}
