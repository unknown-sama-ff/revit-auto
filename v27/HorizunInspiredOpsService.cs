using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class HorizunInspiredOpsService
{
    private const double FeetPerMm = 1.0 / 304.8;
    private const double MmPerFoot = 304.8;
    private const double MetersPerFoot = 0.3048;

    public static void Validate(Document doc, JsonElement op, string kind)
    {
        HorizunInspiredOpsRules.ValidateOperationJson(kind, op);
        switch (kind)
        {
            case "set_wall_curve":
                _ = RequireWall(doc, JsonDefaults.Int64(op, "wallId")!.Value);
                break;
            case "repair_sheet_viewports_outside":
                _ = RequireSheet(doc, JsonDefaults.Int64(op, "sheetId")!.Value);
                break;
            case "copy_view_graphics":
                var src = RequireView(doc, JsonDefaults.Int64(op, "sourceViewId")!.Value);
                foreach (var idEl in JsonDefaults.Array(op, "targetViewIds"))
                {
                    var dst = RequireView(doc, idEl.GetInt64());
                    if (dst.Id == src.Id) throw new BridgeException("invalid_operation", "Target view cannot be the same as source view.");
                    if (dst.IsTemplate) throw new BridgeException("invalid_operation", $"Target view {dst.Id.Value} is a view template.");
                    if (dst.ViewType != src.ViewType) throw new BridgeException("invalid_operation", $"Target view {dst.Id.Value} ({dst.ViewType}) does not match source ViewType ({src.ViewType}).");
                }
                break;
            case "rectangularize_walls":
                foreach (var idEl in JsonDefaults.Array(op, "wallIds"))
                    _ = RequireWall(doc, idEl.GetInt64());
                break;
            case "split_by_level":
                foreach (var idEl in JsonDefaults.Array(op, "elementIds"))
                {
                    var el = doc.GetElement(new ElementId(idEl.GetInt64()));
                    if (el is not Wall) throw new BridgeException("invalid_operation", $"split_by_level currently requires Wall elements (id {idEl.GetInt64()}).");
                }
                foreach (var lvlEl in JsonDefaults.Array(op, "levelIds"))
                {
                    if (doc.GetElement(new ElementId(lvlEl.GetInt64())) is not Level)
                        throw new BridgeException("invalid_operation", $"Level {lvlEl.GetInt64()} not found.");
                }
                break;
            case "split_floor_loops":
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "floorId")!.Value)) is not Floor)
                    throw new BridgeException("invalid_operation", "Floor not found.");
                break;
            case "embed_floors_in_toposolid":
                if (doc.GetElement(new ElementId(JsonDefaults.Int64(op, "toposolidId")!.Value)) is not Toposolid)
                    throw new BridgeException("invalid_operation", "Toposolid not found.");
                foreach (var fEl in JsonDefaults.Array(op, "floorIds"))
                    if (doc.GetElement(new ElementId(fEl.GetInt64())) is not Floor)
                        throw new BridgeException("invalid_operation", $"Floor {fEl.GetInt64()} not found.");
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, string kind)
    {
        return kind switch
        {
            "set_wall_curve" => ExecuteSetWallCurve(doc, op),
            "repair_sheet_viewports_outside" => ExecuteRepairSheetViewports(doc, op),
            "copy_view_graphics" => ExecuteCopyViewGraphics(doc, op),
            "rectangularize_walls" => ExecuteRectangularizeWalls(doc, op),
            "split_by_level" => ExecuteSplitByLevel(doc, op),
            "split_floor_loops" => ExecuteSplitFloorLoops(doc, op),
            "embed_floors_in_toposolid" => ExecuteEmbedFloorsInToposolid(doc, op),
            _ => throw new BridgeException("invalid_operation", $"Unsupported operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteSetWallCurve(Document doc, JsonElement op)
    {
        var wall = RequireWall(doc, JsonDefaults.Int64(op, "wallId")!.Value);
        if (wall.Location is not LocationCurve locCurve)
            throw new BridgeException("invalid_operation", $"Wall {wall.Id.Value} has no LocationCurve.");

        var hasExplicitRelease = op.TryGetProperty("releaseEndJoins", out var relProp);
        var releaseEndJoins = hasExplicitRelease && relProp.GetBoolean();
        var zFt = locCurve.Curve.GetEndPoint(0).Z;
        var s = op.GetProperty("start");
        var e = op.GetProperty("end");
        var p0 = new XYZ(s.GetProperty("xMm").GetDouble() * FeetPerMm, s.GetProperty("yMm").GetDouble() * FeetPerMm, zFt);
        var p1 = new XYZ(e.GetProperty("xMm").GetDouble() * FeetPerMm, e.GetProperty("yMm").GetDouble() * FeetPerMm, zFt);
        if (p0.DistanceTo(p1) < 10.0 * FeetPerMm)
            throw new BridgeException("invalid_operation", "Wall curve length must be at least 10 mm.");

        var prevJoin0 = WallUtils.IsWallJoinAllowedAtEnd(wall, 0);
        var prevJoin1 = WallUtils.IsWallJoinAllowedAtEnd(wall, 1);

        if (releaseEndJoins)
        {
            WallUtils.DisallowWallJoinAtEnd(wall, 0);
            WallUtils.DisallowWallJoinAtEnd(wall, 1);
            doc.Regenerate();
        }

        locCurve.Curve = Line.CreateBound(p0, p1);
        doc.Regenerate();

        if (releaseEndJoins)
        {
            if (prevJoin0) WallUtils.AllowWallJoinAtEnd(wall, 0);
            if (prevJoin1) WallUtils.AllowWallJoinAtEnd(wall, 1);
            doc.Regenerate();
        }

        var readback = ((LocationCurve)wall.Location).Curve;
        var rb0 = readback.GetEndPoint(0);
        var rb1 = readback.GetEndPoint(1);
        var end0DriftMm = rb0.DistanceTo(p0) * MmPerFoot;
        var end1DriftMm = rb1.DistanceTo(p1) * MmPerFoot;

        var assumptions = !hasExplicitRelease
            ? new[] { new { flag = "ASSUMPTION", what = "releaseEndJoins defaulted to false.", why = "Caller omitted releaseEndJoins.", overrideParam = "releaseEndJoins" } }
            : null;

        return new OperationReceipt([], [wall.Id.Value])
        {
            Evidence = new
            {
                wallId = wall.Id.Value,
                uniqueId = wall.UniqueId,
                releaseEndJoins,
                previousEndJoins = new[] { prevJoin0, prevJoin1 },
                end0DriftMm = Math.Round(end0DriftMm, 3),
                end1DriftMm = Math.Round(end1DriftMm, 3),
                hasAssumptions = assumptions is not null,
                assumptions
            }
        };
    }

    private static OperationReceipt ExecuteRepairSheetViewports(Document doc, JsonElement op)
    {
        var sheet = RequireSheet(doc, JsonDefaults.Int64(op, "sheetId")!.Value);
        var marginMm = op.TryGetProperty("marginMm", out var mProp) ? mProp.GetDouble() : 0.0;
        var notesWidthMm = op.TryGetProperty("notesWidthMm", out var nProp) ? nProp.GetDouble() : 0.0;

        var titleBlocks = NativeCollector.Run(doc,sheet.Id,_c => _c            .OfCategory(BuiltInCategory.OST_TitleBlocks)
            .WhereElementIsNotElementType()
            .ToElements());
        if (titleBlocks.Count == 0)
            throw new BridgeException("titleblock_missing", $"Sheet {sheet.Id.Value} has no placed titleblock.");

        var tbBox = titleBlocks[0].get_BoundingBox(sheet)
            ?? throw new BridgeException("titleblock_unreadable", $"Titleblock on sheet {sheet.Id.Value} has no readable bounding box.");

        var rawFrame = new HorizunInspiredOpsRules.Box2D(
            tbBox.Min.X * MmPerFoot, tbBox.Min.Y * MmPerFoot,
            tbBox.Max.X * MmPerFoot, tbBox.Max.Y * MmPerFoot);
        var usableFrame = rawFrame.Inset(marginMm, marginMm + notesWidthMm, marginMm, marginMm);

        var viewportIds = sheet.GetAllViewports();
        var items = new List<HorizunInspiredOpsRules.ViewportRepairItem>();
        var vpMap = new Dictionary<long, Viewport>();
        foreach (var vpId in viewportIds)
        {
            if (doc.GetElement(vpId) is not Viewport vp) continue;
            var outline = vp.GetBoxOutline();
            var box = new HorizunInspiredOpsRules.Box2D(
                outline.MinimumPoint.X * MmPerFoot, outline.MinimumPoint.Y * MmPerFoot,
                outline.MaximumPoint.X * MmPerFoot, outline.MaximumPoint.Y * MmPerFoot);
            items.Add(new HorizunInspiredOpsRules.ViewportRepairItem(vp.Id.Value, box));
            vpMap[vp.Id.Value] = vp;
        }

        var plan = HorizunInspiredOpsRules.PlanViewportRepairOutside(usableFrame, items);
        if (!plan.Feasible)
            throw new BridgeException("sheet_repair_refused", $"Cannot repair viewports on sheet {sheet.Id.Value}: {plan.RefusalReason}.",
                new { sheetId = sheet.Id.Value, reason = plan.RefusalReason, blockingViewportId = plan.BlockingViewportId });

        if (!plan.NeededRepair)
        {
            return new OperationReceipt([], [])
            {
                Evidence = new { sheetId = sheet.Id.Value, neededRepair = false, movedCount = 0 }
            };
        }

        var modified = new List<long>();
        foreach (var mv in plan.Moves)
        {
            var vp = vpMap[mv.ViewportId];
            var center = vp.GetBoxCenter();
            vp.SetBoxCenter(new XYZ(center.X + mv.ShiftXMm * FeetPerMm, center.Y + mv.ShiftYMm * FeetPerMm, center.Z));
            modified.Add(mv.ViewportId);
        }
        doc.Regenerate();

        return new OperationReceipt([], modified)
        {
            Evidence = new
            {
                sheetId = sheet.Id.Value,
                neededRepair = true,
                movedCount = plan.Moves.Length,
                usableFrameMm = usableFrame,
                moves = plan.Moves
            }
        };
    }

    private static OperationReceipt ExecuteCopyViewGraphics(Document doc, JsonElement op)
    {
        var source = RequireView(doc, JsonDefaults.Int64(op, "sourceViewId")!.Value);
        var hasExplicitInclude = op.TryGetProperty("include", out var incProp);
        var includes = hasExplicitInclude
            ? incProp.EnumerateArray().Select(x => x.GetString()!).ToHashSet(StringComparer.Ordinal)
            : new HashSet<string>(StringComparer.Ordinal) { "filters", "categories" };

        var modifiedViews = new List<long>();
        var copiedFilterCount = 0;
        var copiedCategoryCount = 0;
        var copiedElementCount = 0;

        var sourceFilters = includes.Contains("filters") ? source.GetFilters().ToList() : [];
        var elementIds = includes.Contains("elements") && op.TryGetProperty("elementIds", out var elProp)
            ? elProp.EnumerateArray().Take(2000).Select(x => new ElementId(x.GetInt64())).ToList()
            : [];

        foreach (var targetEl in JsonDefaults.Array(op, "targetViewIds"))
        {
            var target = RequireView(doc, targetEl.GetInt64());
            if (includes.Contains("filters"))
            {
                foreach (var fid in sourceFilters)
                {
                    if (!target.IsFilterApplied(fid)) target.AddFilter(fid);
                    target.SetFilterVisibility(fid, source.GetFilterVisibility(fid));
                    target.SetFilterOverrides(fid, source.GetFilterOverrides(fid));
                    target.SetIsFilterEnabled(fid, source.GetIsFilterEnabled(fid));
                    copiedFilterCount++;
                }
            }
            if (includes.Contains("categories"))
            {
                foreach (Category cat in doc.Settings.Categories)
                {
                    if (!target.CanCategoryBeHidden(cat.Id)) continue;
                    var hidden = source.GetCategoryHidden(cat.Id);
                    if (target.GetCategoryHidden(cat.Id) != hidden)
                        target.SetCategoryHidden(cat.Id, hidden);
                    var ogs = source.GetCategoryOverrides(cat.Id);
                    target.SetCategoryOverrides(cat.Id, ogs);
                    copiedCategoryCount++;
                }
            }
            if (includes.Contains("elements"))
            {
                foreach (var eid in elementIds)
                {
                    if (doc.GetElement(eid) is null) continue;
                    target.SetElementOverrides(eid, source.GetElementOverrides(eid));
                    copiedElementCount++;
                }
            }
            modifiedViews.Add(target.Id.Value);
        }

        var assumptions = !hasExplicitInclude
            ? new[] { new { flag = "ASSUMPTION", what = "include defaulted to ['filters','categories'].", why = "Caller omitted include.", overrideParam = "include" } }
            : null;

        return new OperationReceipt([], modifiedViews)
        {
            Evidence = new
            {
                sourceViewId = source.Id.Value,
                targetViewIds = modifiedViews,
                includes = includes.ToArray(),
                copiedFilterCount,
                copiedCategoryCount,
                copiedElementCount,
                hasAssumptions = assumptions is not null,
                assumptions
            }
        };
    }

    private static OperationReceipt ExecuteRectangularizeWalls(Document doc, JsonElement op)
    {
        var maxDeg = op.TryGetProperty("maxAngleDeviationDeg", out var dProp) ? dProp.GetDouble() : 3.0;
        var modified = new List<long>();
        var details = new List<object>();

        foreach (var idEl in JsonDefaults.Array(op, "wallIds"))
        {
            var wall = RequireWall(doc, idEl.GetInt64());
            if (wall.Location is not LocationCurve lc || lc.Curve is not Line line) continue;
            var p0 = line.GetEndPoint(0);
            var p1 = line.GetEndPoint(1);
            var snap = HorizunInspiredOpsRules.ComputeOrthogonalSnap(
                p0.X * MmPerFoot, p0.Y * MmPerFoot,
                p1.X * MmPerFoot, p1.Y * MmPerFoot,
                maxDeg);
            if (!snap.ShouldSnap) continue;

            var prev0 = WallUtils.IsWallJoinAllowedAtEnd(wall, 0);
            var prev1 = WallUtils.IsWallJoinAllowedAtEnd(wall, 1);
            WallUtils.DisallowWallJoinAtEnd(wall, 0);
            WallUtils.DisallowWallJoinAtEnd(wall, 1);
            lc.Curve = Line.CreateBound(p0, new XYZ(snap.SnappedEndXMm * FeetPerMm, snap.SnappedEndYMm * FeetPerMm, p1.Z));
            if (prev0) WallUtils.AllowWallJoinAtEnd(wall, 0);
            if (prev1) WallUtils.AllowWallJoinAtEnd(wall, 1);
            modified.Add(wall.Id.Value);
            details.Add(new { wallId = wall.Id.Value, deviationDeg = Math.Round(snap.DeviationDegrees, 4), snappedAxis = snap.Axis });
        }

        doc.Regenerate();
        return new OperationReceipt([], modified)
        {
            Evidence = new { maxAngleDeviationDeg = maxDeg, snappedCount = modified.Count, details }
        };
    }

    private static OperationReceipt ExecuteSplitByLevel(Document doc, JsonElement op)
    {
        var levels = JsonDefaults.Array(op, "levelIds")
            .Select(x => (Level)doc.GetElement(new ElementId(x.GetInt64()))!)
            .OrderBy(l => l.Elevation)
            .ToList();

        var createdIds = new List<long>();
        var deletedIds = new List<long>();

        foreach (var idEl in JsonDefaults.Array(op, "elementIds"))
        {
            var wall = RequireWall(doc, idEl.GetInt64());
            if (wall.Location is not LocationCurve lc) continue;
            var curve = lc.Curve;
            var wallTypeId = wall.GetTypeId();
            var structural = wall.StructuralUsage != Autodesk.Revit.DB.Structure.StructuralWallUsage.NonBearing;

            for (var i = 0; i < levels.Count - 1; i++)
            {
                var baseLevel = levels[i];
                var topLevel = levels[i + 1];
                var height = topLevel.Elevation - baseLevel.Elevation;
                if (height <= 10.0 * FeetPerMm) continue;

                var seg = Wall.Create(doc, curve, wallTypeId, baseLevel.Id, height, 0.0, wall.Flipped, structural);
                seg.get_Parameter(BuiltInParameter.WALL_HEIGHT_TYPE)?.Set(topLevel.Id);
                seg.get_Parameter(BuiltInParameter.WALL_TOP_OFFSET)?.Set(0.0);
                createdIds.Add(seg.Id.Value);
            }
            deletedIds.AddRange(doc.Delete(wall.Id).Select(id => id.Value));
        }

        doc.Regenerate();
        return new OperationReceipt(createdIds, deletedIds)
        {
            Evidence = new { splitLevels = levels.Select(l => new { id = l.Id.Value, name = l.Name }).ToArray(), createdCount = createdIds.Count }
        };
    }

    private static OperationReceipt ExecuteSplitFloorLoops(Document doc, JsonElement op)
    {
        var floor = (Floor)(doc.GetElement(new ElementId(JsonDefaults.Int64(op, "floorId")!.Value))
            ?? throw new BridgeException("invalid_operation", "Floor not found."));

        var sketch = doc.GetElement(floor.SketchId) as Sketch
            ?? throw new BridgeException("invalid_operation", $"Floor {floor.Id.Value} has no readable sketch.");

        var loops = new List<CurveLoop>();
        foreach (CurveArray arr in sketch.Profile)
        {
            var loop = new CurveLoop();
            foreach (Curve c in arr) loop.Append(c);
            loops.Add(loop);
        }

        if (loops.Count <= 1)
            return new OperationReceipt([], []) { Evidence = new { floorId = floor.Id.Value, loopCount = loops.Count, split = false } };

        var typeId = floor.GetTypeId();
        var levelId = floor.LevelId;
        var offset = floor.get_Parameter(BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM)?.AsDouble() ?? 0.0;
        var created = new List<long>();
        foreach (var loop in loops)
        {
            var nf = Floor.Create(doc, new List<CurveLoop> { loop }, typeId, levelId);
            nf.get_Parameter(BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM)?.Set(offset);
            created.Add(nf.Id.Value);
        }
        var deleted = doc.Delete(floor.Id).Select(id => id.Value).ToList();
        doc.Regenerate();
        return new OperationReceipt(created, deleted)
        {
            Evidence = new { originalFloorId = floor.Id.Value, loopCount = loops.Count, split = true, createdFloorIds = created }
        };
    }

    private static OperationReceipt ExecuteEmbedFloorsInToposolid(Document doc, JsonElement op)
    {
        var topo = (Toposolid)(doc.GetElement(new ElementId(JsonDefaults.Int64(op, "toposolidId")!.Value))
            ?? throw new BridgeException("invalid_operation", "Toposolid not found."));
        var cutCount = 0;
        var modified = new List<long> { topo.Id.Value };
        foreach (var fEl in JsonDefaults.Array(op, "floorIds"))
        {
            var floor = (Floor)doc.GetElement(new ElementId(fEl.GetInt64()))!;
            if (!InstanceVoidCutUtils.IsVoidInstanceCuttingElement(floor) && !SolidSolidCutUtils.IsAllowedForSolidCut(topo))
            {
                if (!JoinGeometryUtils.AreElementsJoined(doc, topo, floor))
                {
                    JoinGeometryUtils.JoinGeometry(doc, topo, floor);
                    cutCount++;
                }
            }
            else if (SolidSolidCutUtils.CanElementCutElement(floor, topo, out _))
            {
                SolidSolidCutUtils.AddCutBetweenSolids(doc, topo, floor);
                cutCount++;
            }
            else if (!JoinGeometryUtils.AreElementsJoined(doc, topo, floor))
            {
                JoinGeometryUtils.JoinGeometry(doc, topo, floor);
                cutCount++;
            }
            modified.Add(floor.Id.Value);
        }
        doc.Regenerate();
        return new OperationReceipt([], modified)
        {
            Evidence = new { toposolidId = topo.Id.Value, embeddedFloorCount = cutCount }
        };
    }

    public static object ExportMeshJson(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var outputPath = JsonDefaults.String(parameters, "outputPath")
            ?? throw new BridgeException("invalid_mesh_export", "outputPath is required.");
        if (!Path.IsPathRooted(outputPath) || !outputPath.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
            throw new BridgeException("invalid_mesh_export", "outputPath must be an absolute .json path.");
        if (File.Exists(outputPath))
            throw new BridgeException("invalid_mesh_export", $"Refusing to overwrite existing file '{outputPath}'.");
        var dir = Path.GetDirectoryName(outputPath);
        if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir))
            throw new BridgeException("invalid_mesh_export", $"Output directory does not exist: '{dir}'.");

        var skipDirectShape = !parameters.TryGetProperty("skipDirectShape", out var dsProp) || dsProp.GetBoolean();
        using var collector = new FilteredElementCollector(doc).WhereElementIsNotElementType();
        if (parameters.TryGetProperty("categories", out var catProp) && catProp.ValueKind == JsonValueKind.Array && catProp.GetArrayLength() > 0)
        {
            var bics = new List<BuiltInCategory>();
            foreach (var c in catProp.EnumerateArray())
            {
                if (c.ValueKind == JsonValueKind.String && Enum.TryParse<BuiltInCategory>(c.GetString(), out var bic) && Enum.IsDefined(bic))
                    bics.Add(bic);
            }
            if (bics.Count > 0)
            {
                using var catFilter = new ElementMulticategoryFilter(bics);
                collector.WherePasses(catFilter);
            }
        }

        using var opts = new Options { DetailLevel = ViewDetailLevel.Fine, IncludeNonVisibleObjects = false };
        var flatTriangles = new List<double>();
        var provenance = new List<object>();
        var omitted = new List<object>();

        foreach (var el in collector)
        {
            if (el is null || !el.IsValidObject || el.Category is null) continue;
            if (skipDirectShape && el is DirectShape) continue;
            if (el.Category.CategoryType != CategoryType.Model) continue;
            if (el.Category.Id.Value is (long)BuiltInCategory.OST_Rooms or (long)BuiltInCategory.OST_MEPSpaces or (long)BuiltInCategory.OST_Areas or (long)BuiltInCategory.OST_Lines)
                continue;

            var geom = el.get_Geometry(opts);
            if (geom is null) continue;

            var startTri = flatTriangles.Count / 9;
            try
            {
                ExtractGeometryTriangles(geom, Transform.Identity, flatTriangles);
            }
            catch (Exception ex)
            {
                omitted.Add(new { elementId = el.Id.Value, uniqueId = el.UniqueId, reason = ex.Message });
                continue;
            }
            var endTri = flatTriangles.Count / 9;
            if (endTri > startTri)
            {
                provenance.Add(new
                {
                    elementId = el.Id.Value,
                    uniqueId = el.UniqueId,
                    category = el.Category.Name,
                    triangleStart = startTri,
                    triangleCount = endTri - startTri
                });
            }
        }

        var payload = new
        {
            schema = "revit-auto.mesh-json/1",
            units = "meters",
            documentTitle = doc.Title,
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            triangleCount = flatTriangles.Count / 9,
            triangles = flatTriangles,
            provenance,
            omitted,
            complete = omitted.Count == 0
        };

        var jsonBytes = JsonSerializer.SerializeToUtf8Bytes(payload, JsonDefaults.Options);
        var sha256 = Convert.ToHexString(SHA256.HashData(jsonBytes)).ToLowerInvariant();
        var tmp = outputPath + ".tmp." + Environment.ProcessId;
        File.WriteAllBytes(tmp, jsonBytes);
        File.Move(tmp, outputPath);

        return new
        {
            outputPath,
            sha256,
            byteLength = jsonBytes.Length,
            triangleCount = flatTriangles.Count / 9,
            elementCount = provenance.Count,
            omittedCount = omitted.Count,
            complete = omitted.Count == 0
        };
    }

    private static void ExtractGeometryTriangles(GeometryElement geom, Transform transform, List<double> target)
    {
        foreach (var obj in geom)
        {
            switch (obj)
            {
                case Solid solid when solid.Faces.Size > 0:
                    foreach (Face face in solid.Faces)
                    {
                        var mesh = face.Triangulate();
                        if (mesh is null) continue;
                        AppendMesh(mesh, transform, target);
                    }
                    break;
                case Mesh directMesh:
                    AppendMesh(directMesh, transform, target);
                    break;
                case GeometryInstance gi:
                    var instGeom = gi.GetInstanceGeometry();
                    if (instGeom is not null)
                        ExtractGeometryTriangles(instGeom, transform, target);
                    break;
            }
        }
    }

    private static void AppendMesh(Mesh mesh, Transform transform, List<double> target)
    {
        var flip = transform.Determinant < 0;
        for (var i = 0; i < mesh.NumTriangles; i++)
        {
            var tri = mesh.get_Triangle(i);
            var a = transform.OfPoint(tri.get_Vertex(0));
            var b = transform.OfPoint(tri.get_Vertex(flip ? 2 : 1));
            var c = transform.OfPoint(tri.get_Vertex(flip ? 1 : 2));
            target.Add(a.X * MetersPerFoot); target.Add(a.Y * MetersPerFoot); target.Add(a.Z * MetersPerFoot);
            target.Add(b.X * MetersPerFoot); target.Add(b.Y * MetersPerFoot); target.Add(b.Z * MetersPerFoot);
            target.Add(c.X * MetersPerFoot); target.Add(c.Y * MetersPerFoot); target.Add(c.Z * MetersPerFoot);
        }
    }

    private static Wall RequireWall(Document doc, long id) =>
        doc.GetElement(new ElementId(id)) as Wall ?? throw new BridgeException("element_not_found", $"Wall {id} not found.");

    private static ViewSheet RequireSheet(Document doc, long id) =>
        doc.GetElement(new ElementId(id)) as ViewSheet ?? throw new BridgeException("element_not_found", $"Sheet {id} not found.");

    private static View RequireView(Document doc, long id) =>
        doc.GetElement(new ElementId(id)) as View ?? throw new BridgeException("element_not_found", $"View {id} not found.");
}
