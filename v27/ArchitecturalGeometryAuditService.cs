using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

// Native Revit UI-thread collector feeding ArchitecturalGeometryAuditRules.
// Strictly read-only: never modifies elements or saves documents.
internal static class ArchitecturalGeometryAuditService
{
    private static double Mm(double internalFeet) => JsonDefaults.InternalToMm(internalFeet);

    public static ArchitecturalGeometryAuditReport Run(Document doc)
    {
        var walls = new List<AuditWallGeometry>();
        var facadeOrCurbWalls = new List<(Wall Wall, AuditWallGeometry Geom)>();
        var curtainWalls = new List<AuditCurtainWall>();
        var activeMaterialIds = new HashSet<long>();
        var reviewedHostTypeIds = new HashSet<ElementId>();
        var finishedFacadeTypeIds = new HashSet<ElementId>();
        var floorTypeMaterials = new Dictionary<ElementId, (string? MaterialName, bool HasStructuralDeck)>();
        void CollectHostTypeMaterials(ElementType? elemType)
        {
            if (elemType is not HostObjAttributes host || !reviewedHostTypeIds.Add(host.Id)) return;
            var cs = host.GetCompoundStructure();
            var layers = cs?.GetLayers();
            if (layers is not null)
            {
                foreach (var layer in layers)
                    if (layer.MaterialId != ElementId.InvalidElementId) activeMaterialIds.Add(layer.MaterialId.Value);
            }
            if (elemType is FloorType && cs is not null && layers is not null)
            {
                var index = cs.StructuralMaterialIndex;
                var structuralLayer = index >= 0 && index < layers.Count ? layers[index] :
                    layers.FirstOrDefault(layer => layer.Function == MaterialFunctionAssignment.Structure &&
                        layer.MaterialId != ElementId.InvalidElementId);
                var material = structuralLayer is not null && structuralLayer.MaterialId != ElementId.InvalidElementId
                    ? doc.GetElement(structuralLayer.MaterialId) as Material : null;
                floorTypeMaterials[host.Id] = (material is null ? null : $"{material.Name} {material.MaterialClass}",
                    layers.Any(layer => layer.Function == MaterialFunctionAssignment.StructuralDeck));
            }
            if (elemType is WallType { Kind: WallKind.Basic } wallType)
            {
                var hasExteriorFinish = cs is not null && layers is not null &&
                    layers.Take(cs.GetNumberOfShellLayers(ShellLayerType.Exterior)).Any(layer =>
                        layer.Function is MaterialFunctionAssignment.Finish1 or MaterialFunctionAssignment.Finish2 &&
                        layer.MaterialId != ElementId.InvalidElementId &&
                        doc.GetElement(layer.MaterialId) is Material);
                if (ArchitecturalGeometryAuditRules.IsFinishedFacadeType(wallType.Name,
                        wallType.Function == WallFunction.Exterior, hasExteriorFinish))
                    finishedFacadeTypeIds.Add(wallType.Id);
            }
        }
        foreach (var wall in new FilteredElementCollector(doc).OfClass(typeof(Wall)).WhereElementIsNotElementType().Cast<Wall>())
        {
            var type = wall.WallType;
            var typeName = type?.Name ?? string.Empty;
            var isCurtain = type?.Kind == WallKind.Curtain;
            var axis = (wall.Location as LocationCurve)?.Curve;
            var bb = wall.get_BoundingBox(null);
            if (isCurtain)
            {
                var grid = wall.CurtainGrid;
                var panels = grid?.GetPanelIds().Count ?? 0;
                var mullions = grid?.GetMullionIds().Count ?? 0;
                double? measuredHeight = bb is null ? null : Mm(bb.Max.Z - bb.Min.Z);
                curtainWalls.Add(new(wall.Id.Value, typeName, panels, mullions,
                    mullions == 0 ? ReadCurtainGeometry(wall, axis) : null,
                    MeasuredHeightMm: measuredHeight is > 0.0 and < double.PositiveInfinity ? measuredHeight : null));
            }
            CollectHostTypeMaterials(type);
            if (axis is not Line line || !line.IsBound || bb is null) continue;
            var start = line.GetEndPoint(0);
            var end = line.GetEndPoint(1);
            var baseLevelId = wall.get_Parameter(BuiltInParameter.WALL_BASE_CONSTRAINT)?.AsElementId().Value ?? -1;
            var isFinishedExteriorType = type is not null && finishedFacadeTypeIds.Contains(type.Id);
            var exteriorFace = type is { Kind: WallKind.Basic } && wall.CrossSection == WallCrossSection.Vertical &&
                Mm(bb.Max.Z - bb.Min.Z) > ArchitecturalGeometryAuditRules.MaxParapetWallHeightMm &&
                isFinishedExteriorType
                ? ReadExteriorFace(wall) : null;
            var wallGeom = new AuditWallGeometry(
                wall.Id.Value, baseLevelId,
                Mm(bb.Min.Z), Mm(bb.Max.Z), Mm(wall.Width),
                Mm(start.X), Mm(start.Y), Mm(end.X), Mm(end.Y),
                typeName, isCurtain, ExteriorFace: exteriorFace, IsFacadeCandidate: exteriorFace.HasValue,
                IsInteriorFunction: type is { Kind: WallKind.Basic, Function: WallFunction.Interior },
                IsFinishedExteriorType: isFinishedExteriorType && type is { Function: WallFunction.Exterior });
            walls.Add(wallGeom);
            if (!isCurtain && type is not null &&
                (finishedFacadeTypeIds.Contains(type.Id) || (wallGeom.TopZMm - wallGeom.BaseZMm) <= ArchitecturalGeometryAuditRules.MaxParapetWallHeightMm))
                facadeOrCurbWalls.Add((wall, wallGeom));
        }

        var surfaces = new List<AuditHorizontalSurface>();
        var nativeRoofs = new List<(RoofBase Roof, AuditHorizontalSurface Surf)>();
        foreach (var floor in new FilteredElementCollector(doc).OfClass(typeof(Floor)).WhereElementIsNotElementType().Cast<Floor>())
        {
            var bb = floor.get_BoundingBox(null);
            if (bb is null) continue;
            var isStructParam = floor.get_Parameter(BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL);
            bool? isStruct = isStructParam is { HasValue: true, StorageType: StorageType.Integer } ? isStructParam.AsInteger() != 0 : null;
            var area = floor.get_Parameter(BuiltInParameter.HOST_AREA_COMPUTED);
            var type = floor.FloorType;
            CollectHostTypeMaterials(type);
            var floorMaterial = type is null ? default : floorTypeMaterials.GetValueOrDefault(type.Id);
            surfaces.Add(new AuditHorizontalSurface(
                floor.Id.Value, "Floor", floor.LevelId.Value,
                Mm(bb.Min.Z), Mm(bb.Max.Z),
                Mm(bb.Min.X), Mm(bb.Min.Y), Mm(bb.Max.X), Mm(bb.Max.Y),
                isStruct, type?.Name ?? string.Empty,
                area is { HasValue: true, StorageType: StorageType.Double }
                    ? UnitUtils.ConvertFromInternalUnits(area.AsDouble(), UnitTypeId.SquareMeters) : null,
                floorMaterial.MaterialName ?? string.Empty, floorMaterial.HasStructuralDeck));
        }
        foreach (var roof in new FilteredElementCollector(doc).OfClass(typeof(RoofBase)).WhereElementIsNotElementType().Cast<RoofBase>())
        {
            var bb = roof.get_BoundingBox(null);
            if (bb is null) continue;
            CollectHostTypeMaterials(roof.RoofType);
            var roofSurf = new AuditHorizontalSurface(
                roof.Id.Value, "Roof", roof.LevelId.Value,
                Mm(bb.Min.Z), Mm(bb.Max.Z),
                Mm(bb.Min.X), Mm(bb.Min.Y), Mm(bb.Max.X), Mm(bb.Max.Y),
                null, roof.RoofType?.Name ?? string.Empty);
            surfaces.Add(roofSurf);
            nativeRoofs.Add((roof, roofSurf));
        }

        var columns = new List<AuditColumnGeometry>();
        var structuralMembers = new List<AuditStructuralMemberFamily>();
        foreach (var col in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_StructuralColumns).WhereElementIsNotElementType())
        {
            if (col is FamilyInstance colInst && colInst.Symbol is { } colSym)
                structuralMembers.Add(new AuditStructuralMemberFamily(col.Id.Value, "OST_StructuralColumns", colSym.FamilyName, colSym.Name,
                    colInst.StructuralMaterialType is StructuralMaterialType.Concrete or StructuralMaterialType.PrecastConcrete));
            var structMatId = col.get_Parameter(BuiltInParameter.STRUCTURAL_MATERIAL_PARAM)?.AsElementId() ?? ElementId.InvalidElementId;
            if (structMatId != ElementId.InvalidElementId)
                activeMaterialIds.Add(structMatId.Value);
            (double NormalX, double NormalY)[]? paintedNormals = null;
            try
            {
                var paintedMats = col.GetMaterialIds(true);
                if (paintedMats is { Count: > 0 })
                {
                    foreach (var pm in paintedMats)
                        if (pm != ElementId.InvalidElementId) activeMaterialIds.Add(pm.Value);
                }
                // Revit's Element.GetMaterialIds(true) returns empty for painted FamilyInstance
                // columns; always scan Fine geometry with ComputeReferences = true via doc.IsPainted.
                paintedNormals = ReadPaintedColumnFaceNormals(doc, col, structMatId, activeMaterialIds);
            }
            catch { }
            var bb = col.get_BoundingBox(null);
            if (bb is null) continue;
            var minX = Mm(bb.Min.X); var maxX = Mm(bb.Max.X);
            var minY = Mm(bb.Min.Y); var maxY = Mm(bb.Max.Y);
            columns.Add(new AuditColumnGeometry(
                col.Id.Value, Mm(bb.Min.Z), Mm(bb.Max.Z),
                (minX + maxX) * 0.5, (minY + maxY) * 0.5,
                Math.Max(1.0, (maxX - minX) * 0.5), Math.Max(1.0, (maxY - minY) * 0.5),
                paintedNormals));
        }
        var beams = new List<AuditBeamGeometry>();
        foreach (var beam in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_StructuralFraming).WhereElementIsNotElementType().OfType<FamilyInstance>())
        {
            if (beam.Symbol is { } beamSym)
                structuralMembers.Add(new AuditStructuralMemberFamily(beam.Id.Value, "OST_StructuralFraming", beamSym.FamilyName, beamSym.Name,
                    beam.StructuralMaterialType is StructuralMaterialType.Concrete or StructuralMaterialType.PrecastConcrete));
            if (beam.get_Parameter(BuiltInParameter.STRUCTURAL_MATERIAL_PARAM)?.AsElementId() is { } bm && bm != ElementId.InvalidElementId)
                activeMaterialIds.Add(bm.Value);
            if (beam.Location is LocationCurve bLoc && bLoc.Curve is Line bLine && bLine.IsBound)
            {
                var p0 = bLine.GetEndPoint(0);
                var p1 = bLine.GetEndPoint(1);
                var zMm = Mm((p0.Z + p1.Z) * 0.5);
                beams.Add(new AuditBeamGeometry(
                    beam.Id.Value, Mm(p0.X), Mm(p0.Y), Mm(p1.X), Mm(p1.Y), zMm,
                    beam.Symbol?.Name ?? string.Empty));
            }
        }

        var stairsAndRailings = new List<AuditStairOrRailingGeometry>();
        var stairRuns = new List<AuditStairRunMetric>();
        var associatedStairRailings = new HashSet<ElementId>();
        foreach (var stair in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Stairs).WhereElementIsNotElementType())
        {
            if (stair is Stairs st)
            {
                associatedStairRailings.UnionWith(st.GetAssociatedRailings());
                var treadMm = Mm(st.ActualTreadDepth);
                foreach (var runId in st.GetStairsRuns())
                {
                    if (doc.GetElement(runId) is StairsRun run)
                        stairRuns.Add(new AuditStairRunMetric(st.Id.Value, run.Id.Value, Mm(run.ActualRunWidth), treadMm));
                }
            }
            var bb = stair.get_BoundingBox(null);
            if (bb is null) continue;
            stairsAndRailings.Add(new AuditStairOrRailingGeometry(
                stair.Id.Value, "OST_Stairs",
                Mm(bb.Min.X), Mm(bb.Min.Y), Mm(bb.Min.Z),
                Mm(bb.Max.X), Mm(bb.Max.Y), Mm(bb.Max.Z)));
        }
        foreach (var railing in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_StairsRailing).WhereElementIsNotElementType())
        {
            var bb = railing.get_BoundingBox(null);
            if (bb is null) continue;
            var isHostedOnStair = associatedStairRailings.Contains(railing.Id) ||
                railing is Railing { HasHost: true } r && doc.GetElement(r.HostId) is (Stairs or StairsRun or StairsLanding);
            var rTypeName = doc.GetElement(railing.GetTypeId())?.Name ?? railing.Name ?? string.Empty;
            var pathSegments = !isHostedOnStair && railing is Railing rObj ? ReadRailingSegments(rObj) : null;
            stairsAndRailings.Add(new AuditStairOrRailingGeometry(
                railing.Id.Value, "OST_StairsRailing",
                Mm(bb.Min.X), Mm(bb.Min.Y), Mm(bb.Min.Z),
                Mm(bb.Max.X), Mm(bb.Max.Y), Mm(bb.Max.Z),
                isHostedOnStair, rTypeName, pathSegments));
        }

        var doors = new List<AuditDoorGeometry>();
        var openings = new List<AuditOpeningGeometry>();
        foreach (var door in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Doors).WhereElementIsNotElementType().OfType<FamilyInstance>())
        {
            if (door.Location is not LocationPoint pt) continue;
            var hostId = door.Host?.Id.Value ?? -1;
            var baseZMm = doc.GetElement(door.LevelId) is Level lvl ? Mm(lvl.ProjectElevation) : Mm(pt.Point.Z);
            var widthMm = ReadOpeningWidthMm(door, 900.0);
            doors.Add(new AuditDoorGeometry(door.Id.Value, hostId, baseZMm, Mm(pt.Point.X), Mm(pt.Point.Y),
                door.Symbol?.FamilyName ?? string.Empty, door.Symbol?.Name ?? string.Empty, widthMm));
            openings.Add(ReadOpeningGeometry(doc, door, "OST_Doors", hostId, baseZMm, pt.Point, widthMm));
        }

        var windowCount = 0;
        foreach (var win in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Windows).WhereElementIsNotElementType().OfType<FamilyInstance>())
        {
            windowCount++;
            if (win.Location is not LocationPoint pt) continue;
            var hostId = win.Host?.Id.Value ?? -1;
            var baseZMm = doc.GetElement(win.LevelId) is Level lvl ? Mm(lvl.ProjectElevation) : Mm(pt.Point.Z);
            openings.Add(ReadOpeningGeometry(doc, win, "OST_Windows", hostId, baseZMm, pt.Point, ReadOpeningWidthMm(win, 1000.0)));
        }
        var hasNativeTopography =
            new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Toposolid).WhereElementIsNotElementType().GetElementCount() > 0 ||
            new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Topography).WhereElementIsNotElementType().GetElementCount() > 0;
        var foundationCount = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_StructuralFoundation).WhereElementIsNotElementType().GetElementCount();
        var roomCount = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Rooms).WhereElementIsNotElementType().OfType<Room>().Count(r => r.Area > 0);
        var activeMaterials = new List<AuditMaterialAppearance>();
        foreach (var matId in activeMaterialIds)
        {
            if (doc.GetElement(new ElementId(matId)) is not Material mat) continue;
            var c = mat.Color;
            var hasGraphicsColor = c is { IsValid: true };
            activeMaterials.Add(new AuditMaterialAppearance(
                mat.Id.Value, mat.Name ?? string.Empty,
                doc.GetElement(mat.AppearanceAssetId) is AppearanceAssetElement ? mat.AppearanceAssetId.Value : -1,
                hasGraphicsColor ? c.Red : 0,
                hasGraphicsColor ? c.Green : 0,
                hasGraphicsColor ? c.Blue : 0,
                HasGraphicsColor: hasGraphicsColor));
        }

        var wallRoofPairs = CollectWallRoofOverlapPairs(doc, facadeOrCurbWalls, nativeRoofs);

        return ArchitecturalGeometryAuditRules.Analyze(
            walls, surfaces, columns, stairsAndRailings, doors.Count, windowCount,
            doors, hasNativeTopography, structuralMembers, openings, stairRuns, beams,
            foundationCount, roomCount, activeMaterials, curtainWalls, wallRoofPairs);
    }

    private static (double NormalX, double NormalY)[]? ReadPaintedColumnFaceNormals(
        Document doc,
        Element col,
        ElementId structMatId,
        HashSet<long> activeMaterialIds)
    {
        var geom = col.get_Geometry(new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine });
        if (geom is null) return null;
        var normals = new List<(double X, double Y)>();
        CollectPaintedVerticalNormals(doc, col.Id, structMatId, geom, normals, activeMaterialIds);
        return normals.Count > 0 ? normals.ToArray() : null;
    }

    private static void CollectPaintedVerticalNormals(
        Document doc,
        ElementId elementId,
        ElementId structMatId,
        GeometryElement geom,
        List<(double X, double Y)> normals,
        HashSet<long> activeMaterialIds)
    {
        foreach (var obj in geom)
        {
            if (obj is Solid solid && solid.Faces.Size > 0)
            {
                foreach (Face face in solid.Faces)
                {
                    if (face is not PlanarFace pf) continue;
                    var n = pf.FaceNormal;
                    if (Math.Abs(n.Z) >= 0.2) continue;
                    if (!doc.IsPainted(elementId, pf)) continue;
                    var paintedId = doc.GetPaintedMaterial(elementId, pf);
                    if (paintedId == ElementId.InvalidElementId) continue;
                    activeMaterialIds.Add(paintedId.Value);
                    if (paintedId == structMatId) continue;
                    var hLen = Math.Sqrt(n.X * n.X + n.Y * n.Y);
                    if (hLen < 1e-6) continue;
                    var nx = n.X / hLen;
                    var ny = n.Y / hLen;
                    if (!normals.Any(existing => existing.X * nx + existing.Y * ny >= 0.995))
                        normals.Add((nx, ny));
                }
            }
            else if (obj is GeometryInstance gi)
            {
                CollectPaintedVerticalNormals(doc, elementId, structMatId, gi.GetInstanceGeometry(), normals, activeMaterialIds);
            }
        }
    }

    private static AuditRailingSegment[]? ReadRailingSegments(Railing railing)
    {
        try
        {
            var curves = railing.GetPath();
            if (curves is null || curves.Count == 0) return null;
            var segs = new List<AuditRailingSegment>();
            foreach (var curve in curves)
            {
                if (curve is Line line && line.IsBound)
                {
                    var p0 = line.GetEndPoint(0);
                    var p1 = line.GetEndPoint(1);
                    segs.Add(new(Mm(p0.X), Mm(p0.Y), Mm(p1.X), Mm(p1.Y)));
                }
                else
                {
                    var pts = curve.Tessellate();
                    for (var i = 0; i + 1 < pts.Count; i++)
                        segs.Add(new(Mm(pts[i].X), Mm(pts[i].Y), Mm(pts[i + 1].X), Mm(pts[i + 1].Y)));
                }
            }
            return segs.Count > 0 ? segs.ToArray() : null;
        }
        catch
        {
            return null;
        }
    }

    private static List<AuditWallRoofPair> CollectWallRoofOverlapPairs(
        Document doc,
        List<(Wall Wall, AuditWallGeometry Geom)> walls,
        List<(RoofBase Roof, AuditHorizontalSurface Surf)> roofs)
    {
        var pairs = new List<AuditWallRoofPair>();
        if (walls.Count == 0 || roofs.Count == 0) return pairs;
        foreach (var (roof, surf) in roofs)
        {
            var edges = ReadRoofBoundaryEdges(roof, surf);
            foreach (var (wall, wg) in walls)
            {
                var vOverlap = Math.Min(wg.TopZMm, surf.TopZMm) - Math.Max(wg.BaseZMm, surf.BaseZMm);
                if (vOverlap < 20.0) continue;
                var wMinX = Math.Min(wg.StartXMm, wg.EndXMm);
                var wMaxX = Math.Max(wg.StartXMm, wg.EndXMm);
                var wMinY = Math.Min(wg.StartYMm, wg.EndYMm);
                var wMaxY = Math.Max(wg.StartYMm, wg.EndYMm);
                var pad = Math.Max(0.0, wg.ThicknessMm) + 100.0;
                if (wMaxX < surf.MinXMm - pad || wMinX > surf.MaxXMm + pad || wMaxY < surf.MinYMm - pad || wMinY > surf.MaxYMm + pad)
                    continue;

                var wdx = wg.EndXMm - wg.StartXMm;
                var wdy = wg.EndYMm - wg.StartYMm;
                var wLen = Math.Sqrt(wdx * wdx + wdy * wdy);
                if (wLen < 250.0) continue;
                var wux = wdx / wLen;
                var wuy = wdy / wLen;
                var perpLimit = Math.Max(0.0, wg.ThicknessMm) * 0.5 + 30.0;

                var maxHOverlap = 0.0;
                foreach (var edge in edges)
                {
                    var edx = edge.EndXMm - edge.StartXMm;
                    var edy = edge.EndYMm - edge.StartYMm;
                    var eLen = Math.Sqrt(edx * edx + edy * edy);
                    if (eLen < 50.0) continue;
                    if (Math.Abs((edx / eLen) * wux + (edy / eLen) * wuy) < 0.92) continue;
                    var emx = (edge.StartXMm + edge.EndXMm) * 0.5;
                    var emy = (edge.StartYMm + edge.EndYMm) * 0.5;
                    var perp = Math.Abs((emx - wg.StartXMm) * (-wuy) + (emy - wg.StartYMm) * wux);
                    if (perp > perpLimit) continue;
                    var p0 = (edge.StartXMm - wg.StartXMm) * wux + (edge.StartYMm - wg.StartYMm) * wuy;
                    var p1 = (edge.EndXMm - wg.StartXMm) * wux + (edge.EndYMm - wg.StartYMm) * wuy;
                    var hOverlap = Math.Min(wLen, Math.Max(p0, p1)) - Math.Max(0.0, Math.Min(p0, p1));
                    if (hOverlap > maxHOverlap) maxHOverlap = hOverlap;
                }
                if (maxHOverlap >= 300.0)
                {
                    var isJoined = false;
                    try { isJoined = JoinGeometryUtils.AreElementsJoined(doc, wall, roof); }
                    catch { }
                    pairs.Add(new AuditWallRoofPair(wg.ElementId, surf.ElementId, isJoined, vOverlap, maxHOverlap));
                }
            }
        }
        return pairs;
    }

    private static List<AuditRailingSegment> ReadRoofBoundaryEdges(RoofBase roof, AuditHorizontalSurface surf)
    {
        var edges = new List<AuditRailingSegment>();
        try
        {
            var geom = roof.get_Geometry(new Options { DetailLevel = ViewDetailLevel.Coarse });
            if (geom is not null)
            {
                foreach (var obj in geom)
                {
                    if (obj is not Solid solid || solid.Faces.Size == 0) continue;
                    foreach (Face face in solid.Faces)
                    {
                        if (face is not PlanarFace pf || pf.FaceNormal.Z < 0.9) continue;
                        foreach (EdgeArray loop in pf.EdgeLoops)
                        {
                            foreach (Edge edge in loop)
                            {
                                var pts = edge.Tessellate();
                                for (var i = 0; i + 1 < pts.Count; i++)
                                {
                                    var x0 = Mm(pts[i].X); var y0 = Mm(pts[i].Y);
                                    var x1 = Mm(pts[i + 1].X); var y1 = Mm(pts[i + 1].Y);
                                    if (Math.Sqrt((x1 - x0) * (x1 - x0) + (y1 - y0) * (y1 - y0)) >= 50.0)
                                        edges.Add(new(x0, y0, x1, y1));
                                }
                            }
                        }
                    }
                }
            }
        }
        catch { }
        if (edges.Count == 0)
        {
            edges.Add(new(surf.MinXMm, surf.MinYMm, surf.MaxXMm, surf.MinYMm));
            edges.Add(new(surf.MaxXMm, surf.MinYMm, surf.MaxXMm, surf.MaxYMm));
            edges.Add(new(surf.MaxXMm, surf.MaxYMm, surf.MinXMm, surf.MaxYMm));
            edges.Add(new(surf.MinXMm, surf.MaxYMm, surf.MinXMm, surf.MinYMm));
        }
        return edges;
    }

    private static CurtainWallAuditGeometry ReadCurtainGeometry(Wall wall, Curve? axis)
    {
        static double? FiniteMm(double feet)
        {
            var mm = Mm(feet);
            return double.IsFinite(mm) ? mm : null;
        }
        static CurtainWallAxisPoint? AxisPoint(XYZ point) =>
            FiniteMm(point.X) is double x && FiniteMm(point.Y) is double y && FiniteMm(point.Z) is double z
                ? new(x, y, z) : null;

        var baseConstraint = wall.get_Parameter(BuiltInParameter.WALL_BASE_CONSTRAINT);
        var baseId = baseConstraint is { HasValue: true, StorageType: StorageType.ElementId }
            ? baseConstraint.AsElementId() : ElementId.InvalidElementId;
        var baseLevel = baseId.Value > 0 ? wall.Document.GetElement(baseId) as Level : null;
        var elevation = baseLevel is null ? null : FiniteMm(baseLevel.ProjectElevation);
        var heightParameter = wall.get_Parameter(BuiltInParameter.WALL_USER_HEIGHT_PARAM);
        var height = heightParameter is { HasValue: true, StorageType: StorageType.Double }
            ? FiniteMm(heightParameter.AsDouble()) : null;
        if (axis is not { IsBound: true })
        {
            var lengthParameter = wall.get_Parameter(BuiltInParameter.CURVE_ELEM_LENGTH);
            var length = lengthParameter is { HasValue: true, StorageType: StorageType.Double }
                ? FiniteMm(lengthParameter.AsDouble()) : null;
            return new(baseLevel?.Id.Value, elevation, height, null, length, null, null);
        }
        return new(baseLevel?.Id.Value, elevation, height, axis.GetType().Name, FiniteMm(axis.Length),
            AxisPoint(axis.GetEndPoint(0)), AxisPoint(axis.GetEndPoint(1)));
    }

    private static (double X, double Y, double NormalX, double NormalY)? ReadExteriorFace(Wall wall)
    {
        var outward = wall.Orientation;
        try
        {
            var exterior = HostObjectUtils.GetSideFaces(wall, ShellLayerType.Exterior)
                .Select(reference => wall.GetGeometryObjectFromReference(reference)).OfType<PlanarFace>()
                .Where(face => face.FaceNormal.DotProduct(outward) > 0.9999)
                .MaxBy(face => face.Origin.DotProduct(outward));
            return exterior is null ? null : (Mm(exterior.Origin.X), Mm(exterior.Origin.Y), outward.X, outward.Y);
        }
        catch (Autodesk.Revit.Exceptions.ArgumentException)
        {
            return null;
        }
    }

    private static AuditOpeningGeometry ReadOpeningGeometry(Document doc, FamilyInstance instance,
        string category, long hostId, double baseZMm, XYZ point, double widthMm)
    {
        var nominalWidth = ReadOpeningWidthMm(instance, double.NaN);
        var level = doc.GetElement(instance.LevelId) as Level;
        var sill = ReadOpeningWidthParameter(instance.get_Parameter(BuiltInParameter.INSTANCE_SILL_HEIGHT_PARAM));
        var head = ReadOpeningWidthParameter(instance.get_Parameter(BuiltInParameter.INSTANCE_HEAD_HEIGHT_PARAM));
        // Level-relative offsets are insufficient when the level or a real straight host is unresolved.
        var canCompare = level is not null && instance.Host is Wall { Location: LocationCurve lc }
            && lc.Curve is Line { IsBound: true } && double.IsFinite(nominalWidth);
        return new AuditOpeningGeometry(instance.Id.Value, category, hostId, baseZMm, Mm(point.X), Mm(point.Y), widthMm,
            NominalWidthMm: canCompare ? nominalWidth : null,
            NominalSillZMm: canCompare && sill.HasValue ? Mm(level!.ProjectElevation) + sill.Value : null,
            NominalHeadZMm: canCompare && head.HasValue ? Mm(level!.ProjectElevation) + head.Value : null);
    }

    private static double ReadOpeningWidthMm(FamilyInstance instance, double fallbackMm)
    {
        BuiltInParameter[] candidates = [BuiltInParameter.DOOR_WIDTH, BuiltInParameter.WINDOW_WIDTH, BuiltInParameter.FAMILY_WIDTH_PARAM];
        var symbol = instance.Symbol;
        foreach (var bip in candidates)
        {
            var width = ArchitecturalGeometryAuditRules.ResolveOpeningWidthMm(
                ReadOpeningWidthParameter(instance.get_Parameter(bip)),
                ReadOpeningWidthParameter(symbol?.get_Parameter(bip)));
            if (width is double knownWidth) return knownWidth;
        }
        return fallbackMm;
    }

    private static double? ReadOpeningWidthParameter(Parameter? parameter) =>
        parameter is { HasValue: true, StorageType: StorageType.Double } ? Mm(parameter.AsDouble()) : null;
}
