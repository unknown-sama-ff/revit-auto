using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Native Revit execution service for the 6 framing & detailing operations validated by FramingAndDetailingOpsRules.
internal static class FramingAndDetailingOpsService
{
    private const double FeetPerMm = 1.0 / 304.8;
    private const double MmPerFoot = 304.8;

    public static void Validate(Document doc, JsonElement op, string kind)
    {
        FramingAndDetailingOpsRules.ValidateOperationJson(kind, op);
        switch (kind)
        {
            case FramingAndDetailingOpsRules.AttachWallTopBase:
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "wallId")!.Value)) is not Wall)
                    throw new BridgeException("element_not_found", "wallId does not refer to a Wall.");
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "targetId")!.Value)) is null)
                    throw new BridgeException("element_not_found", "targetId element not found.");
                break;

            case FramingAndDetailingOpsRules.FixWallCorners:
                if (op.TryGetProperty("wallIds", out var wIds) && wIds.ValueKind == JsonValueKind.Array)
                {
                    foreach (var el in wIds.EnumerateArray())
                        if (doc.GetElement(new ElementId(el.GetInt64())) is not Wall)
                            throw new BridgeException("element_not_found", $"Wall {el.GetInt64()} not found.");
                }
                else if (JsonDefaults.Int64(op, "levelId") is long lid && doc.GetElement(new ElementId(lid)) is not Level)
                {
                    throw new BridgeException("element_not_found", $"Level {lid} not found.");
                }
                break;

            case FramingAndDetailingOpsRules.SetPolygonalViewCrop:
            case FramingAndDetailingOpsRules.ResolveAnnotationOverlaps:
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "viewId")!.Value)) is not View v || v.IsTemplate)
                    throw new BridgeException("element_not_found", "viewId must refer to a non-template graphical View.");
                break;

            case FramingAndDetailingOpsRules.CreateWallStudFraming:
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "wallId")!.Value)) is not Wall w || w.Location is not LocationCurve)
                    throw new BridgeException("element_not_found", "wallId must refer to a curve-based Wall.");
                break;

            case FramingAndDetailingOpsRules.CreateCeilingGridFraming:
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "ceilingId")!.Value)) is not Ceiling)
                    throw new BridgeException("element_not_found", "ceilingId must refer to a Ceiling.");
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, string kind) => kind switch
    {
        FramingAndDetailingOpsRules.AttachWallTopBase => ExecuteAttachWall(doc, op),
        FramingAndDetailingOpsRules.FixWallCorners => ExecuteFixWallCorners(doc, op),
        FramingAndDetailingOpsRules.SetPolygonalViewCrop => ExecuteSetPolygonalCrop(doc, op),
        FramingAndDetailingOpsRules.ResolveAnnotationOverlaps => ExecuteResolveAnnotationOverlaps(doc, op),
        FramingAndDetailingOpsRules.CreateWallStudFraming => ExecuteWallStudFraming(doc, op),
        FramingAndDetailingOpsRules.CreateCeilingGridFraming => ExecuteCeilingGridFraming(doc, op),
        _ => throw new BridgeException("unsupported_operation", $"Unsupported framing/detailing op '{kind}'.")
    };

    private static OperationReceipt ExecuteAttachWall(Document doc, JsonElement op)
    {
        var wallId = new ElementId(JsonDefaults.Int64(op, "wallId")!.Value);
        var targetId = new ElementId(JsonDefaults.Int64(op, "targetId")!.Value);
        var wall = doc.GetElement(wallId) as Wall ?? throw new BridgeException("element_not_found", "Wall not found.");
        var locStr = (JsonDefaults.String(op, "location") ?? "top").Trim().ToLowerInvariant();
        var action = (JsonDefaults.String(op, "action") ?? "attach").Trim().ToLowerInvariant();

        // Wall.AddAttachment / RemoveAttachment / GetAttachmentIds were introduced in Revit 2026+ API.
        // Resolve dynamically via reflection so Revit 2025 (net8.0-windows) and Revit 2026/2027 compile cleanly.
        var locEnumType = typeof(Wall).Assembly.GetType("Autodesk.Revit.DB.AttachmentLocation");
        var addMethod = locEnumType is null ? null : typeof(Wall).GetMethod("AddAttachment", [typeof(ElementId), locEnumType]);
        var removeMethod = locEnumType is null ? null : typeof(Wall).GetMethod("RemoveAttachment", [typeof(ElementId), locEnumType]);
        var getMethod = locEnumType is null ? null : typeof(Wall).GetMethod("GetAttachmentIds", [locEnumType]);
        if (locEnumType is null || addMethod is null || removeMethod is null || getMethod is null)
            throw new BridgeException("unsupported_revit_version",
                "Native Wall.AddAttachment / RemoveAttachment API requires Revit 2026 or newer; on Revit 2025 adjust wall top/base constraints or offsets.");

        var locValue = Enum.Parse(locEnumType, locStr == "base" ? "Base" : "Top");
        try
        {
            if (action == "attach")
                addMethod.Invoke(wall, [targetId, locValue]);
            else
                removeMethod.Invoke(wall, [targetId, locValue]);
        }
        catch (System.Reflection.TargetInvocationException tie) when (tie.InnerException is not null)
        {
            throw new BridgeException("wall_attachment_failed", tie.InnerException.Message);
        }

        doc.Regenerate();
        var rawAttached = getMethod.Invoke(wall, [locValue]) as IEnumerable<ElementId> ?? [];
        var attachedIds = rawAttached.Select(x => x.Value).ToArray();
        bool isAttached = attachedIds.Contains(targetId.Value);
        if ((action == "attach" && !isAttached) || (action == "detach" && isAttached))
            throw new BridgeException("attachment_verification_failed",
                $"Wall {wallId.Value} {action} {locStr} to {targetId.Value} did not verify on readback.");

        return new OperationReceipt([], [wallId.Value])
        {
            Evidence = new { wallId = wallId.Value, targetId = targetId.Value, location = locStr, action, verifiedAttachedIds = attachedIds }
        };
    }

    private static OperationReceipt ExecuteFixWallCorners(Document doc, JsonElement op)
    {
        var maxGapMm = op.TryGetProperty("maxGapMm", out var gEl) && gEl.TryGetDouble(out var g) ? g : 150.0;
        var walls = new List<Wall>();
        if (op.TryGetProperty("wallIds", out var wIds) && wIds.ValueKind == JsonValueKind.Array)
        {
            foreach (var el in wIds.EnumerateArray())
                if (doc.GetElement(new ElementId(el.GetInt64())) is Wall w) walls.Add(w);
        }
        else if (JsonDefaults.Int64(op, "levelId") is long lid)
        {
            walls.AddRange(NativeCollector.Run(doc,_c => _c.OfClass(typeof(Wall)).Cast<Wall>()
                .Where(w => w.LevelId.Value == lid).Take(200).ToList()));
        }

        var wallById = new Dictionary<long, Wall>();
        var segments = new List<FramingAndDetailingOpsRules.Segment2D>();
        foreach (var w in walls)
        {
            if (w.Location is not LocationCurve lc || lc.Curve is not Line line) continue;
            var p0 = line.GetEndPoint(0);
            var p1 = line.GetEndPoint(1);
            wallById[w.Id.Value] = w;
            segments.Add(new FramingAndDetailingOpsRules.Segment2D(
                w.Id.Value,
                new FramingAndDetailingOpsRules.Point2D(p0.X * MmPerFoot, p0.Y * MmPerFoot),
                new FramingAndDetailingOpsRules.Point2D(p1.X * MmPerFoot, p1.Y * MmPerFoot)));
        }

        var fixes = FramingAndDetailingOpsRules.FindCornerFixes(segments.ToArray(), maxGapMm);
        var modified = new HashSet<long>();
        var applied = new List<object>();

        void AdjustEnd(Wall w, int endIdx, FramingAndDetailingOpsRules.Point2D target)
        {
            if (w.Location is not LocationCurve lc || lc.Curve is not Line line) return;
            var p0 = line.GetEndPoint(0);
            var p1 = line.GetEndPoint(1);
            var newPt = new XYZ(target.X * FeetPerMm, target.Y * FeetPerMm, endIdx == 0 ? p0.Z : p1.Z);
            var nextLine = endIdx == 0 ? Line.CreateBound(newPt, p1) : Line.CreateBound(p0, newPt);
            lc.Curve = nextLine;
            WallUtils.AllowWallJoinAtEnd(w, endIdx);
            modified.Add(w.Id.Value);
        }

        foreach (var fix in fixes)
        {
            if (wallById.TryGetValue(fix.WallAId, out var wa) && fix.EndIndexA >= 0)
                AdjustEnd(wa, fix.EndIndexA, fix.Intersection);
            if (wallById.TryGetValue(fix.WallBId, out var wb) && fix.EndIndexB >= 0)
                AdjustEnd(wb, fix.EndIndexB, fix.Intersection);
            applied.Add(new
            {
                wallAId = fix.WallAId,
                endIndexA = fix.EndIndexA,
                wallBId = fix.WallBId,
                endIndexB = fix.EndIndexB,
                intersectionMm = new { xMm = Math.Round(fix.Intersection.X, 2), yMm = Math.Round(fix.Intersection.Y, 2) },
                shiftAMm = fix.ShiftAMm,
                shiftBMm = fix.ShiftBMm
            });
        }

        doc.Regenerate();
        var modList = modified.Order().ToList();
        return new OperationReceipt([], modList)
        {
            Evidence = new { scannedWalls = segments.Count, fixedCornerCount = applied.Count, modifiedWallIds = modList, fixes = applied }
        };
    }

    private static OperationReceipt ExecuteSetPolygonalCrop(Document doc, JsonElement op)
    {
        var viewId = new ElementId(JsonDefaults.Int64(op, "viewId")!.Value);
        var view = doc.GetElement(viewId) as View ?? throw new BridgeException("element_not_found", "View not found.");
        var mgr = view.GetCropRegionShapeManager();
        if (mgr is null || !mgr.CanHaveShape)
            throw new BridgeException("unsupported_view_crop", $"View '{view.Name}' does not support polygonal crop shapes.");

        if (JsonDefaults.Bool(op, "reset"))
        {
            mgr.RemoveCropRegionShape();
            doc.Regenerate();
            return new OperationReceipt([], [viewId.Value])
            {
                Evidence = new { viewId = viewId.Value, reset = true, shapeSet = mgr.ShapeSet }
            };
        }

        var pts2d = FramingAndDetailingOpsRules.ParsePolygon2D(op.GetProperty("boundary"));
        double zFt = view is ViewPlan vp && vp.GenLevel is { } lvl ? lvl.Elevation : view.Origin.Z;
        var xyz = pts2d.Select(p => new XYZ(p.X * FeetPerMm, p.Y * FeetPerMm, zFt)).ToArray();

        var loop = new CurveLoop();
        for (int i = 0; i < xyz.Length; i++)
        {
            var a = xyz[i];
            var b = xyz[(i + 1) % xyz.Length];
            if (a.DistanceTo(b) < 1e-4)
                throw new BridgeException("invalid_operation", "Polygonal crop has duplicate adjacent vertices.");
            loop.Append(Line.CreateBound(a, b));
        }

        view.CropBoxActive = true;
        if (!mgr.IsCropRegionShapeValid(loop))
            throw new BridgeException("invalid_crop_shape", "Revit rejected the polygonal crop loop (must be planar, closed, non-self-intersecting).");
        mgr.SetCropShape(loop);
        doc.Regenerate();

        return new OperationReceipt([], [viewId.Value])
        {
            Evidence = new { viewId = viewId.Value, vertexCount = xyz.Length, cropBoxActive = view.CropBoxActive, shapeSet = mgr.ShapeSet, loopCount = mgr.GetCropShape().Count }
        };
    }

    private static OperationReceipt ExecuteResolveAnnotationOverlaps(Document doc, JsonElement op)
    {
        var viewId = new ElementId(JsonDefaults.Int64(op, "viewId")!.Value);
        var view = doc.GetElement(viewId) as View ?? throw new BridgeException("element_not_found", "View not found.");
        var paddingMm = op.TryGetProperty("paddingMm", out var pEl) && pEl.TryGetDouble(out var pm) ? pm : 2.0;
        var maxDispMm = op.TryGetProperty("maxDisplacementMm", out var dEl) && dEl.TryGetDouble(out var dm) ? dm : 150.0;
        var maxIter = op.TryGetProperty("maxIterations", out var iEl) && iEl.TryGetInt32(out var mi) ? mi : 12;

        var elements = new List<Element>();
        if (op.TryGetProperty("elementIds", out var idsEl) && idsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in idsEl.EnumerateArray())
                if (doc.GetElement(new ElementId(item.GetInt64())) is Element el and (IndependentTag or TextNote))
                    elements.Add(el);
        }
        else
        {
            elements.AddRange(NativeCollector.Run(doc,viewId,_c => _c.OfClass(typeof(IndependentTag)).ToElements()));
            elements.AddRange(NativeCollector.Run(doc,viewId,_c => _c.OfClass(typeof(TextNote)).ToElements()));
        }

        // Project boxes into view-right / view-up mm coordinates so it works on plans, sections, and elevations!
        var right = view.RightDirection;
        var up = view.UpDirection;
        var origin = view.Origin;

        var boxes = new List<FramingAndDetailingOpsRules.Box2D>();
        var elById = new Dictionary<long, Element>();
        foreach (var el in elements.Take(200))
        {
            var bb = el.get_BoundingBox(view);
            if (bb is null) continue;
            var corners = new[]
            {
                bb.Min,
                bb.Max,
                new XYZ(bb.Min.X, bb.Max.Y, bb.Min.Z),
                new XYZ(bb.Max.X, bb.Min.Y, bb.Max.Z)
            };
            double minX = double.PositiveInfinity, maxX = double.NegativeInfinity;
            double minY = double.PositiveInfinity, maxY = double.NegativeInfinity;
            foreach (var c in corners)
            {
                var rel = c - origin;
                var rx = rel.DotProduct(right) * MmPerFoot;
                var ry = rel.DotProduct(up) * MmPerFoot;
                if (rx < minX) minX = rx;
                if (rx > maxX) maxX = rx;
                if (ry < minY) minY = ry;
                if (ry > maxY) maxY = ry;
            }
            boxes.Add(new FramingAndDetailingOpsRules.Box2D(el.Id.Value, minX, minY, maxX, maxY));
            elById[el.Id.Value] = el;
        }

        var res = FramingAndDetailingOpsRules.ResolveBoxOverlaps(boxes.ToArray(), paddingMm, maxDispMm, maxIter);
        if (res.RemainingOverlaps > res.InitialOverlaps)
            throw new BridgeException("overlap_resolution_regressed", "Annotation overlap resolution did not improve overlap count; rolled back.");

        var movedIds = new List<long>();
        foreach (var mv in res.Moves)
        {
            if (!elById.TryGetValue(mv.Id, out var el)) continue;
            var delta = right.Multiply(mv.DxMm * FeetPerMm) + up.Multiply(mv.DyMm * FeetPerMm);
            if (el is IndependentTag tag)
            {
                tag.TagHeadPosition = tag.TagHeadPosition + delta;
                movedIds.Add(el.Id.Value);
            }
            else if (el is TextNote tn)
            {
                tn.Coord = tn.Coord + delta;
                movedIds.Add(el.Id.Value);
            }
        }
        doc.Regenerate();

        return new OperationReceipt([], movedIds)
        {
            Evidence = new
            {
                viewId = viewId.Value,
                inspectedCount = boxes.Count,
                initialOverlaps = res.InitialOverlaps,
                remainingOverlaps = res.RemainingOverlaps,
                movedCount = movedIds.Count,
                movedIds,
                unresolvedIds = res.UnresolvedIds
            }
        };
    }

    private static List<long> RemoveExistingFraming(Document doc, string marker)
    {
        var ids = NativeCollector.Run(doc,_c => _c            .OfClass(typeof(DirectShape))
            .Cast<DirectShape>()
            .Where(ds => string.Equals(ds.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString(), marker, StringComparison.Ordinal))
            .Select(ds => ds.Id)
            .ToList());
        if (ids.Count > 0) doc.Delete(ids);
        return ids.Select(i => i.Value).ToList();
    }

    private static DirectShape CreateBoxShape(Document doc, BuiltInCategory cat, XYZ origin, XYZ dirX, XYZ dirY, XYZ dirZ, double lenXFt, double lenYFt, double lenZFt, string name, string marker)
    {
        var p0 = origin;
        var p1 = origin + dirX.Multiply(lenXFt);
        var p2 = p1 + dirY.Multiply(lenYFt);
        var p3 = origin + dirY.Multiply(lenYFt);
        var loop = new CurveLoop();
        loop.Append(Line.CreateBound(p0, p1));
        loop.Append(Line.CreateBound(p1, p2));
        loop.Append(Line.CreateBound(p2, p3));
        loop.Append(Line.CreateBound(p3, p0));
        var solid = GeometryCreationUtilities.CreateExtrusionGeometry(new List<CurveLoop> { loop }, dirZ, lenZFt);
        var ds = DirectShape.CreateElement(doc, new ElementId(cat));
        ds.SetShape(new GeometryObject[] { solid });
        ds.Name = name;
        ds.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.Set(marker);
        return ds;
    }

    private static OperationReceipt ExecuteWallStudFraming(Document doc, JsonElement op)
    {
        var wallId = new ElementId(JsonDefaults.Int64(op, "wallId")!.Value);
        var wall = doc.GetElement(wallId) as Wall ?? throw new BridgeException("element_not_found", "Wall not found.");
        if (wall.Location is not LocationCurve lc || lc.Curve is not Line line)
            throw new BridgeException("invalid_wall_geometry", "Wall stud framing currently supports straight curve-based walls.");

        var spacingMm = op.TryGetProperty("studSpacingMm", out var sEl) && sEl.TryGetDouble(out var sp) ? sp : 600.0;
        var studWidthMm = op.TryGetProperty("studWidthMm", out var wEl) && wEl.TryGetDouble(out var sw) ? sw : 50.0;
        var studDepthMm = op.TryGetProperty("studDepthMm", out var dEl) && dEl.TryGetDouble(out var sd) ? sd : Math.Min(Math.Max(wall.Width * MmPerFoot * 0.6, 50.0), 150.0);
        var includeTracks = !op.TryGetProperty("includeTracks", out var tEl) || tEl.ValueKind != JsonValueKind.False;
        var groupTag = JsonDefaults.String(op, "groupTag")?.Trim();
        if (string.IsNullOrEmpty(groupTag)) groupTag = "RA_WallStudFraming";
        var marker = $"{groupTag}:wall={wallId.Value}";

        var removed = JsonDefaults.Bool(op, "removeExisting") ? RemoveExistingFraming(doc, marker) : new List<long>();

        var p0 = line.GetEndPoint(0);
        var p1 = line.GetEndPoint(1);
        double wallLenFt = line.Length;
        double wallLenMm = wallLenFt * MmPerFoot;
        var bb = wall.get_BoundingBox(null) ?? throw new BridgeException("invalid_wall_geometry", "Cannot read wall bounding box.");
        double baseZFt = bb.Min.Z;
        double heightFt = Math.Max(0.5, bb.Max.Z - bb.Min.Z);
        var dirX = (p1 - p0).Normalize();
        var dirZ = XYZ.BasisZ;
        var dirY = dirZ.CrossProduct(dirX).Normalize();

        // Detect hosted inserts (doors/windows) along wall X axis
        var openings = new List<FramingAndDetailingOpsRules.Interval1D>();
        foreach (var insId in wall.FindInserts(true, false, false, false))
        {
            var ins = doc.GetElement(insId);
            var ibb = ins?.get_BoundingBox(null);
            if (ibb is null) continue;
            var c0 = (new XYZ(ibb.Min.X, ibb.Min.Y, p0.Z) - p0).DotProduct(dirX) * MmPerFoot;
            var c1 = (new XYZ(ibb.Max.X, ibb.Max.Y, p0.Z) - p0).DotProduct(dirX) * MmPerFoot;
            var lo = Math.Min(c0, c1);
            var hi = Math.Max(c0, c1);
            if (hi - lo > 100.0) openings.Add(new FramingAndDetailingOpsRules.Interval1D(lo, hi));
        }

        var plan = FramingAndDetailingOpsRules.PlanWallStudStations(wallLenMm, spacingMm, openings.ToArray(), includeTracks);
        var createdIds = new List<long>();
        double wFt = studWidthMm * FeetPerMm;
        double dFt = studDepthMm * FeetPerMm;
        double trackHeightFt = Math.Min(40.0 * FeetPerMm, heightFt * 0.1);
        double totalLinearM = 0;

        if (includeTracks)
        {
            var baseOrigin = new XYZ(p0.X, p0.Y, baseZFt) - dirY.Multiply(dFt * 0.5);
            createdIds.Add(CreateBoxShape(doc, BuiltInCategory.OST_GenericModel, baseOrigin, dirX, dirY, dirZ, wallLenFt, dFt, trackHeightFt, $"{groupTag}_BottomTrack", marker).Id.Value);
            var topOrigin = new XYZ(p0.X, p0.Y, baseZFt + heightFt - trackHeightFt) - dirY.Multiply(dFt * 0.5);
            createdIds.Add(CreateBoxShape(doc, BuiltInCategory.OST_GenericModel, topOrigin, dirX, dirY, dirZ, wallLenFt, dFt, trackHeightFt, $"{groupTag}_TopTrack", marker).Id.Value);
            totalLinearM += 2.0 * wallLenMm / 1000.0;
        }

        double studBaseZ = includeTracks ? baseZFt + trackHeightFt : baseZFt;
        double studHeightFt = Math.Max(0.1, includeTracks ? heightFt - 2 * trackHeightFt : heightFt);
        var allStations = plan.StudStationsMm.Concat(plan.JambStationsMm).Distinct().Order().ToArray();
        foreach (var stationMm in allStations)
        {
            var studOrigin = new XYZ(p0.X, p0.Y, studBaseZ) + dirX.Multiply(stationMm * FeetPerMm - wFt * 0.5) - dirY.Multiply(dFt * 0.5);
            createdIds.Add(CreateBoxShape(doc, BuiltInCategory.OST_GenericModel, studOrigin, dirX, dirY, dirZ, wFt, dFt, studHeightFt, $"{groupTag}_Stud_{Math.Round(stationMm)}", marker).Id.Value);
            totalLinearM += (studHeightFt * MmPerFoot) / 1000.0;
        }

        doc.Regenerate();
        return new OperationReceipt(createdIds, [])
        {
            Evidence = new
            {
                wallId = wallId.Value,
                marker,
                removedPriorCount = removed.Count,
                studCount = allStations.Length,
                jambStudCount = plan.JambStationsMm.Length,
                trackCount = includeTracks ? 2 : 0,
                totalLinearMeters = Math.Round(totalLinearM, 2),
                createdElementIds = createdIds
            }
        };
    }

    private static OperationReceipt ExecuteCeilingGridFraming(Document doc, JsonElement op)
    {
        var ceilingId = new ElementId(JsonDefaults.Int64(op, "ceilingId")!.Value);
        var ceiling = doc.GetElement(ceilingId) as Ceiling ?? throw new BridgeException("element_not_found", "Ceiling not found.");
        var bb = ceiling.get_BoundingBox(null) ?? throw new BridgeException("invalid_ceiling_geometry", "Cannot read ceiling bounding box.");

        var mainSp = op.TryGetProperty("mainRunnerSpacingMm", out var mEl) && mEl.TryGetDouble(out var ms) ? ms : 1200.0;
        var crossSp = op.TryGetProperty("crossFurringSpacingMm", out var cEl) && cEl.TryGetDouble(out var cs) ? cs : 600.0;
        var hangerSp = op.TryGetProperty("hangerSpacingMm", out var hEl) && hEl.TryGetDouble(out var hs) ? hs : 1200.0;
        var plenumMm = op.TryGetProperty("plenumHeightMm", out var pEl) && pEl.TryGetDouble(out var pm) ? pm : 600.0;
        var groupTag = JsonDefaults.String(op, "groupTag")?.Trim();
        if (string.IsNullOrEmpty(groupTag)) groupTag = "RA_CeilingFraming";
        var marker = $"{groupTag}:ceiling={ceilingId.Value}";

        var removed = JsonDefaults.Bool(op, "removeExisting") ? RemoveExistingFraming(doc, marker) : new List<long>();

        double widthXMm = (bb.Max.X - bb.Min.X) * MmPerFoot;
        double lengthYMm = (bb.Max.Y - bb.Min.Y) * MmPerFoot;
        var plan = FramingAndDetailingOpsRules.PlanCeilingGrid(widthXMm, lengthYMm, mainSp, crossSp, hangerSp);

        double topZFt = bb.Max.Z;
        double runnerW = 38.0 * FeetPerMm, runnerH = 50.0 * FeetPerMm;
        double furringW = 50.0 * FeetPerMm, furringH = 20.0 * FeetPerMm;
        double hangerSize = 10.0 * FeetPerMm, hangerHeightFt = plenumMm * FeetPerMm;
        double lenXFt = bb.Max.X - bb.Min.X;
        double lenYFt = bb.Max.Y - bb.Min.Y;

        var createdIds = new List<long>();
        double totalLinearM = 0;

        foreach (var yMm in plan.MainRunnerOffsetsMm)
        {
            var origin = new XYZ(bb.Min.X, bb.Min.Y + yMm * FeetPerMm - runnerW * 0.5, topZFt + furringH);
            createdIds.Add(CreateBoxShape(doc, BuiltInCategory.OST_GenericModel, origin, XYZ.BasisX, XYZ.BasisY, XYZ.BasisZ, lenXFt, runnerW, runnerH, $"{groupTag}_MainRunner", marker).Id.Value);
            totalLinearM += widthXMm / 1000.0;
        }
        foreach (var xMm in plan.CrossFurringOffsetsMm)
        {
            var origin = new XYZ(bb.Min.X + xMm * FeetPerMm - furringW * 0.5, bb.Min.Y, topZFt);
            createdIds.Add(CreateBoxShape(doc, BuiltInCategory.OST_GenericModel, origin, XYZ.BasisX, XYZ.BasisY, XYZ.BasisZ, furringW, lenYFt, furringH, $"{groupTag}_CrossFurring", marker).Id.Value);
            totalLinearM += lengthYMm / 1000.0;
        }
        foreach (var pt in plan.HangerPointsMm)
        {
            var origin = new XYZ(bb.Min.X + pt.X * FeetPerMm - hangerSize * 0.5, bb.Min.Y + pt.Y * FeetPerMm - hangerSize * 0.5, topZFt + furringH + runnerH);
            createdIds.Add(CreateBoxShape(doc, BuiltInCategory.OST_GenericModel, origin, XYZ.BasisX, XYZ.BasisY, XYZ.BasisZ, hangerSize, hangerSize, hangerHeightFt, $"{groupTag}_Hanger", marker).Id.Value);
            totalLinearM += plenumMm / 1000.0;
        }

        doc.Regenerate();
        return new OperationReceipt(createdIds, [])
        {
            Evidence = new
            {
                ceilingId = ceilingId.Value,
                marker,
                removedPriorCount = removed.Count,
                mainRunnerCount = plan.MainRunnerOffsetsMm.Length,
                crossFurringCount = plan.CrossFurringOffsetsMm.Length,
                hangerCount = plan.HangerPointsMm.Length,
                totalLinearMeters = Math.Round(totalLinearM, 2),
                createdElementIds = createdIds
            }
        };
    }
}
