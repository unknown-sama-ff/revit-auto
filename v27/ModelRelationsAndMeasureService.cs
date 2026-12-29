using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

// Native read-only service implementing revit.geometry.inspect:
// 1) mode="relations": joined, solid-cut, void-cut, host, hosted dependents, and bounded spatial neighbors.
// 2) mode="measure": exact solid volume (m3), surface area (m2), bbox (mm), curve endpoints, primary planar face normals;
//    unreadable elements are explicitly named and never silently coerced to 0.
internal static class ModelRelationsAndMeasureService
{
    private const double FeetPerMm = 1.0 / 304.8;
    private const double MmPerFoot = 304.8;
    private const double SqMPerSqFoot = 0.09290304;
    private const double CuMPerCuFoot = 0.028316846592;

    public static object Inspect(Document doc, JsonElement parameters)
    {
        var req = ModelRelationsAndMeasureRules.Parse(parameters);
        return req.Mode == "relations"
            ? QueryRelations(doc, req)
            : MeasureGeometry(doc, req);
    }

    internal static string? BuiltInCategoryName(Category? cat)
    {
        if (cat is null) return null;
        var bic = (BuiltInCategory)cat.Id.Value;
        return Enum.IsDefined(typeof(BuiltInCategory), bic) ? bic.ToString() : null;
    }

    private static object RefSummary(Document doc, ElementId id, string relation, object? extra = null)
    {
        var el = doc.GetElement(id);
        return new
        {
            elementId = id.Value,
            uniqueId = el?.UniqueId,
            name = el?.Name,
            category = el?.Category?.Name,
            builtInCategory = BuiltInCategoryName(el?.Category),
            relation,
            extra
        };
    }

    private static object QueryRelations(Document doc, ModelRelationsAndMeasureRules.Request req)
    {
        var items = new List<object>();
        var missingIds = new List<long>();

        foreach (var rawId in req.ElementIds)
        {
            var el = doc.GetElement(new ElementId(rawId));
            if (el is null)
            {
                missingIds.Add(rawId);
                items.Add(new { elementId = rawId, found = false, reason = "element_not_found" });
                continue;
            }

            var joined = new List<object>();
            var directIds = new HashSet<long> { rawId };
            try
            {
                foreach (var jid in JoinGeometryUtils.GetJoinedElements(doc, el))
                {
                    if (jid.Value == rawId) continue;
                    directIds.Add(jid.Value);
                    bool isCutting = false;
                    try
                    {
                        var other = doc.GetElement(jid);
                        if (other is not null) isCutting = JoinGeometryUtils.IsCuttingElementInJoin(doc, el, other);
                    }
                    catch { }
                    joined.Add(RefSummary(doc, jid, "joined", new { thisElementCutsPeer = isCutting }));
                }
            }
            catch { }

            var cutBy = new List<object>();
            var cutting = new List<object>();
            try
            {
                foreach (var cid in SolidSolidCutUtils.GetCuttingSolids(el))
                {
                    directIds.Add(cid.Value);
                    cutBy.Add(RefSummary(doc, cid, "solid_cut_by"));
                }
                foreach (var bid in SolidSolidCutUtils.GetSolidsBeingCut(el))
                {
                    directIds.Add(bid.Value);
                    cutting.Add(RefSummary(doc, bid, "solid_cutting"));
                }
            }
            catch { }
            try
            {
                foreach (var vid in InstanceVoidCutUtils.GetCuttingVoidInstances(el))
                {
                    directIds.Add(vid.Value);
                    cutBy.Add(RefSummary(doc, vid, "void_cut_by"));
                }
                foreach (var bid in InstanceVoidCutUtils.GetElementsBeingCut(el))
                {
                    directIds.Add(bid.Value);
                    cutting.Add(RefSummary(doc, bid, "void_cutting"));
                }
            }
            catch { }

            object? host = null;
            ElementId? hostId = el switch
            {
                FamilyInstance fi when fi.Host is not null => fi.Host.Id,
                Opening op when op.Host is not null => op.Host.Id,
                Rebar rb => rb.GetHostId(),
                _ => null
            };
            if (hostId is not null && hostId != ElementId.InvalidElementId && hostId.Value > 0)
            {
                directIds.Add(hostId.Value);
                host = RefSummary(doc, hostId, "host");
            }

            var hosted = new List<object>();
            bool hostedTruncated = false;
            try
            {
                var deps = el.GetDependentElements(null);
                foreach (var depId in deps)
                {
                    if (depId.Value == rawId || depId.Value <= 0) continue;
                    var dep = doc.GetElement(depId);
                    if (dep is null || dep.Category is null) continue;
                    if (dep is Sketch or SketchPlane) continue;
                    if (hosted.Count >= 50) { hostedTruncated = true; break; }
                    directIds.Add(depId.Value);
                    hosted.Add(RefSummary(doc, depId, "hosted_dependent"));
                }
            }
            catch { }

            var near = new List<object>();
            bool nearTruncated = false;
            var bb = el.get_BoundingBox(null);
            if (bb is not null && req.NearRadiusMm > 0)
            {
                var padFt = req.NearRadiusMm * FeetPerMm;
                using var outline = new Outline(
                    new XYZ(bb.Min.X - padFt, bb.Min.Y - padFt, bb.Min.Z - padFt),
                    new XYZ(bb.Max.X + padFt, bb.Max.Y + padFt, bb.Max.Z + padFt));
                using var bbFilter = new BoundingBoxIntersectsFilter(outline);
                using var candidateCollector = new FilteredElementCollector(doc);
                var candidates = candidateCollector
                    .WhereElementIsNotElementType()
                    .WherePasses(bbFilter)
                    .ToElements();

                var nearScored = new List<(double GapMm, Element Peer)>();
                foreach (var peer in candidates)
                {
                    if (directIds.Contains(peer.Id.Value) || peer.Category is null) continue;
                    var pbb = peer.get_BoundingBox(null);
                    if (pbb is null) continue;
                    var gap = ModelRelationsAndMeasureRules.BoxGapMm(
                        bb.Min.X * MmPerFoot, bb.Min.Y * MmPerFoot, bb.Min.Z * MmPerFoot,
                        bb.Max.X * MmPerFoot, bb.Max.Y * MmPerFoot, bb.Max.Z * MmPerFoot,
                        pbb.Min.X * MmPerFoot, pbb.Min.Y * MmPerFoot, pbb.Min.Z * MmPerFoot,
                        pbb.Max.X * MmPerFoot, pbb.Max.Y * MmPerFoot, pbb.Max.Z * MmPerFoot);
                    if (gap <= req.NearRadiusMm + 0.01)
                        nearScored.Add((gap, peer));
                }
                nearScored.Sort((a, b) => a.GapMm.CompareTo(b.GapMm));
                nearTruncated = nearScored.Count > req.MaxNearPerElement;
                foreach (var (gap, peer) in nearScored.Take(req.MaxNearPerElement))
                    near.Add(RefSummary(doc, peer.Id, "near", new { bboxGapMm = gap }));
            }

            items.Add(new
            {
                elementId = rawId,
                found = true,
                uniqueId = el.UniqueId,
                name = el.Name,
                category = el.Category?.Name,
                builtInCategory = BuiltInCategoryName(el.Category),
                joined,
                cutBy,
                cutting,
                host,
                hostedDependents = hosted,
                hostedDependentsTruncated = hostedTruncated,
                near,
                nearRadiusMm = req.NearRadiusMm,
                nearTruncated
            });
        }

        return new
        {
            mode = "relations",
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            requestedCount = req.ElementIds.Length,
            missingIds,
            items
        };
    }

    private static void CollectSolids(GeometryElement? geom, List<Solid> solids)
    {
        if (geom is null) return;
        foreach (var obj in geom)
        {
            if (obj is Solid s && s.Volume > 1e-9 && s.Faces.Size > 0)
            {
                solids.Add(s);
            }
            else if (obj is GeometryInstance gi)
            {
                CollectSolids(gi.GetInstanceGeometry(), solids);
            }
        }
    }

    private static object MeasureGeometry(Document doc, ModelRelationsAndMeasureRules.Request req)
    {
        using var opts = new Options
        {
            ComputeReferences = false,
            DetailLevel = ViewDetailLevel.Fine,
            IncludeNonVisibleObjects = false
        };

        var items = new List<object>();
        var unreadable = new List<object>();
        double totalVolM3 = 0;
        double totalAreaM2 = 0;
        int measuredCount = 0;

        foreach (var rawId in req.ElementIds)
        {
            var el = doc.GetElement(new ElementId(rawId));
            if (el is null)
            {
                unreadable.Add(new { elementId = rawId, reason = "element_not_found" });
                items.Add(new { elementId = rawId, readable = false, unreadableReason = "element_not_found" });
                continue;
            }

            var solids = new List<Solid>();
            try { CollectSolids(el.get_Geometry(opts), solids); }
            catch (Exception ex)
            {
                var reason = "geometry_read_exception:" + ex.GetType().Name;
                unreadable.Add(new { elementId = rawId, uniqueId = el.UniqueId, name = el.Name, reason });
                items.Add(new { elementId = rawId, uniqueId = el.UniqueId, name = el.Name, readable = false, unreadableReason = reason });
                continue;
            }

            var bb = el.get_BoundingBox(null);
            object? curveInfo = null;
            if (el.Location is LocationCurve lc && lc.Curve is { } crv)
            {
                var p0 = crv.GetEndPoint(0);
                var p1 = crv.GetEndPoint(1);
                curveInfo = new
                {
                    kind = crv.GetType().Name,
                    lengthMm = Math.Round(crv.Length * MmPerFoot, 2),
                    startMm = new { xMm = Math.Round(p0.X * MmPerFoot, 2), yMm = Math.Round(p0.Y * MmPerFoot, 2), zMm = Math.Round(p0.Z * MmPerFoot, 2) },
                    endMm = new { xMm = Math.Round(p1.X * MmPerFoot, 2), yMm = Math.Round(p1.Y * MmPerFoot, 2), zMm = Math.Round(p1.Z * MmPerFoot, 2) }
                };
            }
            object? pointInfo = null;
            if (el.Location is LocationPoint lp && lp.Point is { } pt)
            {
                pointInfo = new { xMm = Math.Round(pt.X * MmPerFoot, 2), yMm = Math.Round(pt.Y * MmPerFoot, 2), zMm = Math.Round(pt.Z * MmPerFoot, 2) };
            }

            if (solids.Count == 0)
            {
                const string reason = "no_solid_geometry";
                unreadable.Add(new { elementId = rawId, uniqueId = el.UniqueId, name = el.Name, category = el.Category?.Name, reason });
                items.Add(new
                {
                    elementId = rawId,
                    uniqueId = el.UniqueId,
                    name = el.Name,
                    category = el.Category?.Name,
                    builtInCategory = BuiltInCategoryName(el.Category),
                    readable = false,
                    unreadableReason = reason,
                    curve = curveInfo,
                    locationPointMm = pointInfo
                });
                continue;
            }

            double volCuFt = 0;
            double areaSqFt = 0;
            var faceNormals = new List<(double AreaM2, double Nx, double Ny, double Nz)>();
            foreach (var s in solids)
            {
                volCuFt += s.Volume;
                areaSqFt += s.SurfaceArea;
                if (req.IncludeFaceNormals)
                {
                    foreach (Face f in s.Faces)
                    {
                        if (f is PlanarFace pf && f.Area > 1e-6)
                        {
                            var n = pf.FaceNormal;
                            faceNormals.Add((Math.Round(f.Area * SqMPerSqFoot, 4), Math.Round(n.X, 4), Math.Round(n.Y, 4), Math.Round(n.Z, 4)));
                        }
                    }
                }
            }

            double volM3 = Math.Round(volCuFt * CuMPerCuFoot, 6);
            double areaM2 = Math.Round(areaSqFt * SqMPerSqFoot, 4);
            totalVolM3 += volM3;
            totalAreaM2 += areaM2;
            measuredCount++;

            faceNormals.Sort((a, b) => b.AreaM2.CompareTo(a.AreaM2));
            object? bboxMm = bb is null ? null : new
            {
                min = new { xMm = Math.Round(bb.Min.X * MmPerFoot, 2), yMm = Math.Round(bb.Min.Y * MmPerFoot, 2), zMm = Math.Round(bb.Min.Z * MmPerFoot, 2) },
                max = new { xMm = Math.Round(bb.Max.X * MmPerFoot, 2), yMm = Math.Round(bb.Max.Y * MmPerFoot, 2), zMm = Math.Round(bb.Max.Z * MmPerFoot, 2) },
                size = new { dxMm = Math.Round((bb.Max.X - bb.Min.X) * MmPerFoot, 2), dyMm = Math.Round((bb.Max.Y - bb.Min.Y) * MmPerFoot, 2), dzMm = Math.Round((bb.Max.Z - bb.Min.Z) * MmPerFoot, 2) }
            };

            items.Add(new
            {
                elementId = rawId,
                uniqueId = el.UniqueId,
                name = el.Name,
                category = el.Category?.Name,
                builtInCategory = BuiltInCategoryName(el.Category),
                readable = true,
                solidCount = solids.Count,
                volumeM3 = volM3,
                surfaceAreaM2 = areaM2,
                bboxMm,
                curve = curveInfo,
                locationPointMm = pointInfo,
                primaryFaceNormals = req.IncludeFaceNormals
                    ? faceNormals.Take(8).Select(fn => new { areaM2 = fn.AreaM2, normal = new { x = fn.Nx, y = fn.Ny, z = fn.Nz } }).ToArray()
                    : null
            });
        }

        return new
        {
            mode = "measure",
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            requestedCount = req.ElementIds.Length,
            measuredCount,
            unreadableCount = unreadable.Count,
            unreadable,
            totalVolumeM3 = Math.Round(totalVolM3, 6),
            totalSurfaceAreaM2 = Math.Round(totalAreaM2, 4),
            items
        };
    }
}
