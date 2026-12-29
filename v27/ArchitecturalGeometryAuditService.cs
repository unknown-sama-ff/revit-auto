using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

// Native Revit UI-thread collector feeding ArchitecturalGeometryAuditRules.
// Strictly read-only: never modifies elements or saves documents.
internal static class ArchitecturalGeometryAuditService
{
    private static double Mm(double internalFeet) => JsonDefaults.InternalToMm(internalFeet);

    public static ArchitecturalGeometryAuditReport Run(Document doc, bool deepSteelGeometry = false)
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
        using (var _fec = new FilteredElementCollector(doc))
        foreach (var wall in _fec.OfClass(typeof(Wall)).WhereElementIsNotElementType().Cast<Wall>())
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
                IsFinishedExteriorType: isFinishedExteriorType && type is { Function: WallFunction.Exterior },
                RectangularStructuralTypeId: RectangularStructuralType(wall, line, bb));
            walls.Add(wallGeom);
            if (!isCurtain && type is not null &&
                (finishedFacadeTypeIds.Contains(type.Id) || (wallGeom.TopZMm - wallGeom.BaseZMm) <= ArchitecturalGeometryAuditRules.MaxParapetWallHeightMm))
                facadeOrCurbWalls.Add((wall, wallGeom));
        }

        var surfaces = new List<AuditHorizontalSurface>();
        var nativeRoofs = new List<(RoofBase Roof, AuditHorizontalSurface Surf)>();
        using (var _fec2 = new FilteredElementCollector(doc))
        foreach (var floor in _fec2.OfClass(typeof(Floor)).WhereElementIsNotElementType().Cast<Floor>())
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
        using (var _fec3 = new FilteredElementCollector(doc))
        foreach (var roof in _fec3.OfClass(typeof(RoofBase)).WhereElementIsNotElementType().Cast<RoofBase>())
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
        using (var _fec4 = new FilteredElementCollector(doc))
        foreach (var col in _fec4.OfCategory(BuiltInCategory.OST_StructuralColumns).WhereElementIsNotElementType())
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
        using (var _fec5 = new FilteredElementCollector(doc))
        foreach (var beam in _fec5.OfCategory(BuiltInCategory.OST_StructuralFraming).WhereElementIsNotElementType().OfType<FamilyInstance>())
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
        using (var _fec6 = new FilteredElementCollector(doc))
        foreach (var stair in _fec6.OfCategory(BuiltInCategory.OST_Stairs).WhereElementIsNotElementType())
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
        using (var _fec7 = new FilteredElementCollector(doc))
        foreach (var railing in _fec7.OfCategory(BuiltInCategory.OST_StairsRailing).WhereElementIsNotElementType())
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
        using (var _fec8 = new FilteredElementCollector(doc))
        foreach (var door in _fec8.OfCategory(BuiltInCategory.OST_Doors).WhereElementIsNotElementType().OfType<FamilyInstance>())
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
        using (var _fec9 = new FilteredElementCollector(doc))
        foreach (var win in _fec9.OfCategory(BuiltInCategory.OST_Windows).WhereElementIsNotElementType().OfType<FamilyInstance>())
        {
            windowCount++;
            if (win.Location is not LocationPoint pt) continue;
            var hostId = win.Host?.Id.Value ?? -1;
            var baseZMm = doc.GetElement(win.LevelId) is Level lvl ? Mm(lvl.ProjectElevation) : Mm(pt.Point.Z);
            openings.Add(ReadOpeningGeometry(doc, win, "OST_Windows", hostId, baseZMm, pt.Point, ReadOpeningWidthMm(win, 1000.0)));
        }
        var hasNativeTopography =
            NativeCollector.Run(doc,_c => _c.OfCategory(BuiltInCategory.OST_Toposolid).WhereElementIsNotElementType().GetElementCount() ) > 0 ||
            NativeCollector.Run(doc,_c => _c.OfCategory(BuiltInCategory.OST_Topography).WhereElementIsNotElementType().GetElementCount() ) > 0;
        var foundationCount = NativeCollector.Run(doc,_c => _c.OfCategory(BuiltInCategory.OST_StructuralFoundation).WhereElementIsNotElementType().GetElementCount());
        var roomCount = NativeCollector.Run(doc,_c => _c.OfCategory(BuiltInCategory.OST_Rooms).WhereElementIsNotElementType().OfType<Room>().Count(r => r.Area > 0));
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
            foundationCount, roomCount, activeMaterials, curtainWalls, wallRoofPairs, ReadSteelGeometry(doc, deepSteelGeometry));
    }

    private sealed record SteelSolidBox(Solid Solid, XYZ Min, XYZ Max);
    private sealed record SteelNative(Element Element, string Category, XYZ? Start, XYZ? End,
        List<Solid> Solids, List<SteelSolidBox> SolidBoxes, List<XYZ> Points, XYZ? Min, XYZ? Max, bool NonBearingWall);

    private static SteelGeometryAudit ReadSteelGeometry(Document doc, bool deep)
    {
        const int maxPairs = 350_000, maxBooleanChecks = 4000, maxProjections = 500_000;
        var maxMembers = deep ? 5000 : 2000;
        // Deep evidence is opt-in because native Fine geometry runs on the Revit UI thread.
        var collectSeconds = deep ? 45d : 10d;
        var totalSeconds = deep ? 65d : 15d;
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var unknown = new List<SteelAuditUnknown>();
        var profiles = new List<SteelMemberProfile>();
        var members = new List<SteelNative>();
        var beams = new List<SteelDuplicateFinding>();
        var columns = new List<SteelDuplicateFinding>();
        var duplicateEnvelopes = new List<SteelDuplicateFinding>();
        var fragments = new List<SteelFragmentFinding>();
        var gaps = new List<BeamEndpointGapFinding>();
        var uneven = new List<BeamEndpointGapFinding>();
        var measurements = deep ? new List<SteelEndpointMeasurement>() : null;
        var stopReasons = new HashSet<string>();
        int candidateCount = 0, examinedEndpoints = 0;
        bool collectionIncomplete = false, stopWork = false;
        void Stop(string reason)
        {
            stopReasons.Add(reason);
            stopWork = true;
        }
        using var options = new Options { DetailLevel = ViewDetailLevel.Fine, IncludeNonVisibleObjects = false };
        double Ft(double mm) => UnitUtils.ConvertToInternalUnits(mm, UnitTypeId.Millimeters);
        SteelPoint Point(XYZ p) => new(Mm(p.X), Mm(p.Y), Mm(p.Z));
        SteelPoint Basis(XYZ p) => new(p.X,p.Y,p.Z);
        void Unk(Element element, string check, string reason) => unknown.Add(new(element.Id.Value, check, reason));
        foreach (var (category, label) in new[]
        {
            (BuiltInCategory.OST_StructuralFraming, "Framing"),
            (BuiltInCategory.OST_StructuralColumns, "Column"),
            (BuiltInCategory.OST_StructuralFoundation, "Foundation"),
            (BuiltInCategory.OST_CurtainWallPanels, "Panel"),
            (BuiltInCategory.OST_StructConnections, "Connection"),
            (BuiltInCategory.OST_GenericModel, "GenericModel"),
            (BuiltInCategory.OST_Roofs, "Roof"),
            (BuiltInCategory.OST_Walls, "Wall"),
            (BuiltInCategory.OST_Floors, "Floor")
        })
        {
            using var scanned = new FilteredElementCollector(doc).OfCategory(category).WhereElementIsNotElementType();
            candidateCount += scanned.GetElementCount();
            if (collectionIncomplete) continue;
            foreach (var element in scanned)
            {
                if (members.Count >= maxMembers || watch.Elapsed.TotalSeconds > collectSeconds)
                {
                    stopReasons.Add(members.Count >= maxMembers ? "member_limit" : "collection_time_limit");
                    collectionIncomplete = true;
                    break;
                }
                var instance = element as FamilyInstance;
                var sym = instance?.Symbol;
                var role = instance?.StructuralType.ToString() ?? "unknown";
                var material = instance?.StructuralMaterialType.ToString() ?? "unknown";
                var type = sym?.Name ?? doc.GetElement(element.GetTypeId())?.Name ?? "";
                var transform = instance?.GetTransform();
                var solids = new List<Solid>();
                var solidBoxes = new List<SteelSolidBox>();
                var points = new List<XYZ>();
                XYZ? min = null, max = null;
                void Collect(GeometryElement? geometry)
                {
                    if (geometry is null) return;
                    foreach (var obj in geometry)
                    {
                        if (obj is GeometryInstance gi) Collect(gi.GetInstanceGeometry());
                        if (obj is not Solid solid || solid.Faces.Size == 0 || solid.Volume <= 0) continue;
                        solids.Add(solid);
                        var solidPts = new List<XYZ>();
                        foreach (Edge edge in solid.Edges) solidPts.AddRange(edge.Tessellate());
                        if (solidPts.Count > 0)
                        {
                            solidBoxes.Add(new(solid,
                                new XYZ(solidPts.Min(p => p.X), solidPts.Min(p => p.Y), solidPts.Min(p => p.Z)),
                                new XYZ(solidPts.Max(p => p.X), solidPts.Max(p => p.Y), solidPts.Max(p => p.Z))));
                            points.AddRange(solidPts);
                        }
                    }
                }
                try { Collect(element.get_Geometry(options)); }
                catch { solids.Clear(); solidBoxes.Clear(); points.Clear(); }
                if (points.Count > 0)
                {
                    min = new XYZ(points.Min(p=>p.X), points.Min(p=>p.Y), points.Min(p=>p.Z));
                    max = new XYZ(points.Max(p=>p.X), points.Max(p=>p.Y), points.Max(p=>p.Z));
                }
                else Unk(element, "FineSolid", "No usable visible Fine solid geometry.");
                XYZ? start = null, end = null;
                if (element.Location is LocationCurve loc && loc.Curve is Line axis && axis.IsBound)
                {
                    start = axis.GetEndPoint(0);
                    end = axis.GetEndPoint(1);
                }
                else if (label == "Column" && min is not null && max is not null && element.Location is LocationPoint placement &&
                    instance?.IsSlantedColumn == false)
                {
                    start = new XYZ(placement.Point.X, placement.Point.Y, min.Z);
                    end = new XYZ(placement.Point.X, placement.Point.Y, max.Z);
                }
                if (label is "Column" or "Framing" && (start is null || end is null))
                    Unk(element, "MemberAxis", "No supported straight 3D member axis.");
                var materialId = element.get_Parameter(BuiltInParameter.STRUCTURAL_MATERIAL_PARAM)?.AsElementId();
                var materialElement = materialId is null ? null : doc.GetElement(materialId) as Material;
                double? Cutback(BuiltInParameter parameter)
                {
                    var p = element.get_Parameter(parameter);
                    return p is { StorageType: StorageType.Double, HasValue: true } ? Mm(p.AsDouble()) : null;
                }
                int? Integer(BuiltInParameter parameter)
                {
                    var p = element.get_Parameter(parameter);
                    return p is { StorageType: StorageType.Integer, HasValue: true } ? p.AsInteger() : null;
                }
                var bend = element.get_Parameter(BuiltInParameter.STRUCTURAL_BEND_DIR_ANGLE);
                double? rotation = bend is { StorageType: StorageType.Double, HasValue: true }
                    ? bend.AsDouble() * (180d / Math.PI) : null;
                profiles.Add(new(element.Id.Value, element.GetTypeId().Value, label, role, material,
                    sym?.FamilyName ?? "", type, min is null ? null : Mm(min.Z), max is null ? null : Mm(max.Z),
                    transform is null ? null : Basis(transform.BasisX), transform is null ? null : Basis(transform.BasisY),
                    transform is null ? null : Basis(transform.BasisZ), materialElement?.Id.Value, materialElement?.Name,
                    Cutback(BuiltInParameter.START_JOIN_CUTBACK), Cutback(BuiltInParameter.END_JOIN_CUTBACK),
                    start is null ? null : Point(start), end is null ? null : Point(end),
                    rotation, Integer(BuiltInParameter.Y_JUSTIFICATION), Integer(BuiltInParameter.Z_JUSTIFICATION),
                    instance?.Mirrored, solids.Count,
                    min is null ? null : Mm(min.X), max is null ? null : Mm(max.X),
                    min is null ? null : Mm(min.Y), max is null ? null : Mm(max.Y)));
                var nonBearingWall = element is Wall wall && wall.StructuralUsage == StructuralWallUsage.NonBearing &&
                    wall.get_Parameter(BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT)?.AsInteger() == 0;
                members.Add(new(element,label,start,end,solids,solidBoxes,points,min,max,nonBearingWall));
            }
        }

        bool Contains(SteelNative m, XYZ p, double pad) => m.Min is not null && m.Max is not null &&
            p.X >= m.Min.X-pad && p.X <= m.Max.X+pad &&
            p.Y >= m.Min.Y-pad && p.Y <= m.Max.Y+pad && p.Z >= m.Min.Z-pad && p.Z <= m.Max.Z+pad;
        bool BoundsIntersect(SteelNative a, SteelNative b) =>
            a.Min is not null && a.Max is not null && b.Min is not null && b.Max is not null &&
            a.Min.X <= b.Max.X && b.Min.X <= a.Max.X && a.Min.Y <= b.Max.Y && b.Min.Y <= a.Max.Y &&
            a.Min.Z <= b.Max.Z && b.Min.Z <= a.Max.Z;
        var splices = new List<SteelSpliceCandidate>();
        var byId = profiles.ToDictionary(p => p.ElementId);
        var structural = members.Where(m => m.Category is "Column" or "Framing")
            .OrderBy(m => m.Min?.X ?? double.PositiveInfinity).ToArray();
        var endpointTargets = members.Where(m => m.Category != "Panel" && m.SolidBoxes.Count > 0 && m.Min is not null && m.Max is not null)
            .OrderBy(m => m.Min!.X).ToArray();
        var targetMaxXPrefix = new double[endpointTargets.Length];
        for (var k = 0; k < endpointTargets.Length; k++)
            targetMaxXPrefix[k] = k == 0 ? endpointTargets[k].Max!.X : Math.Max(targetMaxXPrefix[k - 1], endpointTargets[k].Max!.X);
        int pairs = 0, booleans = 0, projections = 0;
        var contactEps = Ft(0.05);
        var splicePadX = Ft(200);
        for (var i = 0; i < structural.Length && !stopWork; i++)
        {
            var a = structural[i];
            if (watch.Elapsed.TotalSeconds > totalSeconds) { Stop("time_limit"); break; }
            var hasAxis = a.Start is not null && a.End is not null && a.Start.DistanceTo(a.End) > Ft(1);
            var aProfile = byId[a.Element.Id.Value];
            var aMaxX = a.Max?.X ?? double.PositiveInfinity;
            for (var j = i+1; j < structural.Length; j++)
            {
                var b = structural[j];
                if (a.Min is not null && b.Min is not null && b.Min.X > aMaxX + splicePadX) break;
                if (watch.Elapsed.TotalSeconds > totalSeconds) { Stop("time_limit"); break; }
                if (a.Category != b.Category) continue;
                var bProfile = byId[b.Element.Id.Value];
                // Splice screening includes adjacent, non-overlapping axes.
                // Never apply the duplicate-member broad phase to this check.
                if (a.Category == "Framing" && ArchitecturalGeometryAuditRules.ScreenSteelSplice(aProfile, bProfile) is { } splice)
                {
                    if (splices.Count < 256) splices.Add(splice);
                    else stopReasons.Add("splice_result_limit");
                }
                var wider = BoundsIntersect(a,b);
                if (!wider && !ArchitecturalGeometryAuditRules.CanHaveCoincidentAxes(aProfile, bProfile)) continue;
                if (pairs >= maxPairs) { Stop("pair_limit"); break; }
                pairs++;
                var hasBothAxes = hasAxis && b.Start is not null && b.End is not null;
                var (offset, length) = hasBothAxes
                    ? ArchitecturalGeometryAuditRules.SteelAxisOverlap(Point(a.Start!), Point(a.End!), Point(b.Start!), Point(b.End!))
                    : (double.PositiveInfinity, 0d);
                var equivalentEnvelope = !hasBothAxes && wider && a.Element.GetTypeId() == b.Element.GetTypeId() &&
                    a.Min!.DistanceTo(b.Min!) <= Ft(1) && a.Max!.DistanceTo(b.Max!) <= Ft(1);
                if (length <= 1 && !equivalentEnvelope) continue;
                if (!wider && offset > 1) continue;
                var booleanUnknown = false;
                var crosses = false;
                foreach (var sa in a.SolidBoxes)
                {
                    foreach (var sb in b.SolidBoxes)
                    {
                        if (sa.Min.X > sb.Max.X || sb.Min.X > sa.Max.X ||
                            sa.Min.Y > sb.Max.Y || sb.Min.Y > sa.Max.Y ||
                            sa.Min.Z > sb.Max.Z || sb.Min.Z > sa.Max.Z) continue;
                        if (booleans >= maxBooleanChecks || watch.Elapsed.TotalSeconds > totalSeconds)
                        { Stop(booleans >= maxBooleanChecks ? "boolean_limit" : "time_limit"); booleanUnknown = true; break; }
                        booleans++;
                        try
                        {
                            using var intersection = BooleanOperationsUtils.ExecuteBooleanOperation(sa.Solid,sb.Solid,BooleanOperationsType.Intersect);
                            if (intersection.Volume > Ft(0.1)*Ft(0.1)*Ft(0.1)) { crosses = true; break; }
                        }
                        catch { booleanUnknown = true; }
                    }
                    if (crosses || stopWork) break;
                }
                if (crosses || offset <= 1)
                {
                    var evidence = !hasBothAxes ? "MatchingTypeAndSolidEnvelopeWithPositiveIntersection"
                        : crosses ? "AlignedAxisAndPositiveSolidIntersection" : "CoaxialOverlapCandidate";
                    var shorterLength = hasBothAxes ? Math.Min(a.Start!.DistanceTo(a.End!),b.Start!.DistanceTo(b.End!)) : 0;
                    (a.Category == "Column" ? columns : beams).Add(new(a.Element.Id.Value,b.Element.Id.Value,
                        hasBothAxes ? offset : null,hasBothAxes ? length : null,evidence,
                        shorterLength > Ft(1) ? Math.Min(1d,length/Mm(shorterLength)) : null));
                }
                if (!crosses && booleanUnknown) Unk(a.Element,"PairSolid", $"Solid intersection unknown with {b.Element.Id.Value}.");
                if (stopWork) break;
            }

            if (a.Start is null || a.End is null || !hasAxis) continue;
            if (a.Category == "Framing" && Mm(a.Start.DistanceTo(a.End)) < 300)
                fragments.Add(new(a.Element.Id.Value,"AxisShorterThan300Mm; review intentional detail",Mm(a.Start.DistanceTo(a.End))));
            // A missing target category makes negative contact evidence invalid.
            if (a.Points.Count == 0 || collectionIncomplete || stopWork) continue;
            var endpointsWithoutSupport = 0;
            var axisDirection = (a.End-a.Start).Normalize();
            foreach (var isStart in new[] { true,false })
            {
                var nominal = isStart ? a.Start : a.End;
                var side = isStart ? -1 : 1;
                var extremum = a.Points.Max(p=>side*(p-nominal).DotProduct(axisDirection));
                var rawTipPoints = a.Points.Where(p=>extremum-side*(p-nominal).DotProduct(axisDirection) <= Ft(1))
                    .Select(Point).ToArray();
                var tipPoints = ArchitecturalGeometryAuditRules.SelectBoundedTipSamples(rawTipPoints, Basis(axisDirection), 16);
                var tipSamples = tipPoints.Select(p => new XYZ(Ft(p.X), Ft(p.Y), Ft(p.Z))).ToArray();
                var endpointName = a.Category == "Column"
                    ? ((a.Start.Z <= a.End.Z) == isStart ? "bottom" : "top")
                    : (isStart ? "start" : "end");
                if (tipSamples.Length == 0)
                {
                    unknown.Add(new(a.Element.Id.Value, "Endpoint", $"{endpointName}: No usable tip vertices for sampling.",
                        endpointName, ReasonCode:"no_tip_samples"));
                    continue;
                }
                var anyCandidate = false;
                var best = double.PositiveInfinity;
                double? bestMax = null;
                SteelNative? nearest = null;
                bool referenceOnly = false;
                int projectedPointCount = 0;
                string result = "sampled_contact";
                string? reasonCode = null;
                void Pending(string code, string reason)
                {
                    result = "unknown";
                    reasonCode = code;
                    unknown.Add(new(a.Element.Id.Value, "Endpoint", $"{endpointName}: {reason}",
                        endpointName, nearest?.Element.Id.Value, nearest?.Category,
                        double.IsFinite(best) ? Mm(best) : null, bestMax.HasValue ? Mm(bestMax.Value) : null,
                        projectedPointCount, tipSamples.Length, code));
                }
                // Broad and narrow phases must cover the same gap interval.
                var searchPad = Ft(ArchitecturalGeometryAuditRules.EndpointSearchMm);
                var samplePad = searchPad;
                var qMinX = Math.Min(nominal.X, tipSamples.Min(p => p.X)) - searchPad;
                var qMaxX = Math.Max(nominal.X, tipSamples.Max(p => p.X)) + searchPad;
                var qMinY = Math.Min(nominal.Y, tipSamples.Min(p => p.Y)) - searchPad;
                var qMaxY = Math.Max(nominal.Y, tipSamples.Max(p => p.Y)) + searchPad;
                var qMinZ = Math.Min(nominal.Z, tipSamples.Min(p => p.Z)) - searchPad;
                var qMaxZ = Math.Max(nominal.Z, tipSamples.Max(p => p.Z)) + searchPad;
                var projectionUnknown = false;
                int lo = 0, hi = endpointTargets.Length - 1, hiIdx = -1;
                while (lo <= hi)
                {
                    var mid = (lo + hi) / 2;
                    if (endpointTargets[mid].Min!.X <= qMaxX) { hiIdx = mid; lo = mid + 1; }
                    else hi = mid - 1;
                }
                for (var tIdx = hiIdx; tIdx >= 0 && targetMaxXPrefix[tIdx] >= qMinX; tIdx--)
                {
                    if (watch.Elapsed.TotalSeconds > totalSeconds) { Stop("time_limit"); break; }
                    var target = endpointTargets[tIdx];
                    if (target.Max!.X < qMinX || target.Max.Y < qMinY || target.Min!.Y > qMaxY ||
                        target.Max.Z < qMinZ || target.Min.Z > qMaxZ) continue;
                    if (target.Element.Id == a.Element.Id) continue;
                    if (!Contains(target,nominal,searchPad) && !tipSamples.Any(p=>Contains(target,p,searchPad))) continue;
                    anyCandidate = true;
                    var isReference = ArchitecturalGeometryAuditRules.IsEndpointReferenceOnly(a.Category, target.Category, target.NonBearingWall);
                    if (isReference && nearest is not null && !referenceOnly) continue;
                    var perPoint = new List<double>();
                    foreach (var sample in tipSamples)
                    {
                        var localDistance = double.PositiveInfinity;
                        foreach (var sb in target.SolidBoxes)
                        {
                            if (sample.X < sb.Min.X - samplePad || sample.X > sb.Max.X + samplePad ||
                                sample.Y < sb.Min.Y - samplePad || sample.Y > sb.Max.Y + samplePad ||
                                sample.Z < sb.Min.Z - samplePad || sample.Z > sb.Max.Z + samplePad) continue;
                            foreach (Face face in sb.Solid.Faces)
                            {
                                if (projections >= maxProjections || watch.Elapsed.TotalSeconds > totalSeconds)
                                { Stop(projections >= maxProjections ? "projection_limit" : "time_limit"); break; }
                                projections++;
                                try
                                {
                                    var hit = face.Project(sample);
                                    if (hit is not null && hit.Distance < localDistance)
                                    {
                                        localDistance = hit.Distance;
                                        if (localDistance <= contactEps) break;
                                    }
                                }
                                catch { if (!isReference) projectionUnknown = true; }
                            }
                            if (stopWork || localDistance <= contactEps) break;
                        }
                        if (stopWork) break;
                        if (double.IsFinite(localDistance)) perPoint.Add(localDistance);
                    }
                    if (stopWork) break;
                    if (perPoint.Count == 0) continue;
                    var minDistance = perPoint.Min();
                    double? maxDistance = perPoint.Count == tipSamples.Length ? perPoint.Max() : null;
                    if (nearest is not null && referenceOnly == isReference &&
                        !ArchitecturalGeometryAuditRules.PreferEndpointProjection(minDistance, maxDistance, best, bestMax, contactEps)) continue;
                    best = minDistance;
                    bestMax = maxDistance;
                    nearest = target;
                    referenceOnly = isReference;
                    projectedPointCount = perPoint.Count;
                    if (!isReference && best <= contactEps && bestMax is { } tight && tight <= contactEps) break;
                }
                if (stopWork) break;
                bool? EmbeddedAtEndpoint(SteelNative source, SteelNative target, XYZ endPt)
                {
                    var pad = Ft(100);
                    bool indeterminate = false;
                    foreach (var sa in source.SolidBoxes)
                    {
                        if (endPt.X < sa.Min.X - pad || endPt.X > sa.Max.X + pad ||
                            endPt.Y < sa.Min.Y - pad || endPt.Y > sa.Max.Y + pad ||
                            endPt.Z < sa.Min.Z - pad || endPt.Z > sa.Max.Z + pad) continue;
                        foreach (var sb in target.SolidBoxes)
                        {
                            if (endPt.X < sb.Min.X - pad || endPt.X > sb.Max.X + pad ||
                                endPt.Y < sb.Min.Y - pad || endPt.Y > sb.Max.Y + pad ||
                                endPt.Z < sb.Min.Z - pad || endPt.Z > sb.Max.Z + pad) continue;
                            if (sa.Min.X > sb.Max.X || sb.Min.X > sa.Max.X ||
                                sa.Min.Y > sb.Max.Y || sb.Min.Y > sa.Max.Y ||
                                sa.Min.Z > sb.Max.Z || sb.Min.Z > sa.Max.Z) continue;
                            if (booleans >= maxBooleanChecks || watch.Elapsed.TotalSeconds > totalSeconds)
                            {
                                Stop(booleans >= maxBooleanChecks ? "boolean_limit" : "time_limit");
                                return null;
                            }
                            booleans++;
                            try
                            {
                                using var ix = BooleanOperationsUtils.ExecuteBooleanOperation(sa.Solid, sb.Solid, BooleanOperationsType.Intersect);
                                if (ix.Volume <= Ft(0.1) * Ft(0.1) * Ft(0.1)) continue;
                                foreach (Edge e in ix.Edges)
                                    foreach (var pt in e.Tessellate())
                                        if (pt.DistanceTo(endPt) <= pad) return true;
                            }
                            catch { indeterminate = true; }
                        }
                    }
                    return indeterminate ? null : false;
                }
                examinedEndpoints++;
                if (!anyCandidate)
                {
                    endpointsWithoutSupport++;
                    Pending("no_target", "No nearby support in scanned categories; intended free end or missing support not resolved.");
                }
                else if (referenceOnly)
                    Pending(nearest!.NonBearingWall ? "non_bearing_wall" : "floor_or_roof_only",
                        "Only a surrounding surface was measured; structural support not established.");
                else if (projectionUnknown && !(bestMax <= contactEps))
                    Pending("projection_failed", "A face projection failed; contact unresolved.");
                else if (nearest is null) Pending("no_projection", "Nearby geometry was found but no usable face projection.");
                else if (!ArchitecturalGeometryAuditRules.HasTipArea(tipPoints, Basis(axisDirection)))
                    Pending("edge_samples_only", "Tip samples span an edge or a point; full contact is unresolved.");
                else if (bestMax is null || Mm(bestMax.Value) > ArchitecturalGeometryAuditRules.EndpointSearchMm)
                    Pending(bestMax is null ? "partial_projection" : "projection_out_of_range", "Partial or out-of-range face projection; exact contact not established.");
                else if (ArchitecturalGeometryAuditRules.IsSteelEndpointGap(Mm(best)))
                {
                    var embedded = EmbeddedAtEndpoint(a, nearest, nominal);
                    if (embedded is null)
                        Pending("intersection_failed", $"End intersection unresolved with {nearest.Element.Id.Value}.");
                    else if (embedded.Value) result = "embedded";
                    else
                    {
                        result = "gap";
                        gaps.Add(new(a.Element.Id.Value,endpointName,nearest.Category,nearest.Element.Id.Value,Mm(best),
                            "FineSolidTipVertexToFaceSample",bestMax is { } mx ? Mm(mx) : null));
                    }
                }
                else if (bestMax is { } spread && ArchitecturalGeometryAuditRules.IsSteelEndpointGap(Mm(spread)))
                {
                    result = "uneven";
                    uneven.Add(new(a.Element.Id.Value,endpointName,nearest.Category,nearest.Element.Id.Value,Mm(best),
                        "UnevenFaceContactCandidate",Mm(spread)));
                }
                measurements?.Add(new(a.Element.Id.Value, endpointName, result, reasonCode,
                    rawTipPoints.Min(p => p.Z), rawTipPoints.Max(p => p.Z), -Mm(extremum),
                    tipPoints.Length, projectedPointCount, nearest?.Element.Id.Value, nearest?.Category,
                    double.IsFinite(best) ? Mm(best) : null, bestMax is { } far ? Mm(far) : null));
                if (stopWork) break;
            }
            if (!stopWork && endpointsWithoutSupport == 2 && a.Category == "Framing")
            {
                var midSupported = false;
                if (a.Min is not null && a.Max is not null)
                {
                    var padXy = Ft(200);
                    var midCandidates = new List<(double MinX, double MaxX, double MinY, double MaxY, double MinZ, double MaxZ, string Category)>();
                    var mMinX = a.Min.X - padXy;
                    var mMaxX = a.Max.X + padXy;
                    int mLo = 0, mHi = endpointTargets.Length - 1, mHiIdx = -1;
                    while (mLo <= mHi)
                    {
                        var mid = (mLo + mHi) / 2;
                        if (endpointTargets[mid].Min!.X <= mMaxX) { mHiIdx = mid; mLo = mid + 1; }
                        else mHi = mid - 1;
                    }
                    for (var tIdx = mHiIdx; tIdx >= 0 && targetMaxXPrefix[tIdx] >= mMinX; tIdx--)
                    {
                        var t = endpointTargets[tIdx];
                        if (t.Max!.X < mMinX || t.Element.Id == a.Element.Id) continue;
                        if (t.Category is not ("Column" or "GenericModel" or "Connection" or "Foundation")) continue;
                        if (t.Max.Y < a.Min.Y - padXy || t.Min!.Y > a.Max.Y + padXy) continue;
                        if (t.Max.Z < a.Min.Z - Ft(5) || t.Min.Z > a.Min.Z + Ft(5)) continue;
                        midCandidates.Add((Mm(t.Min.X), Mm(t.Max.X), Mm(t.Min.Y), Mm(t.Max.Y), Mm(t.Min.Z), Mm(t.Max.Z), t.Category));
                    }
                    if (midCandidates.Count > 0)
                        midSupported = ArchitecturalGeometryAuditRules.HasInteriorMidSpanSupport(
                            Point(a.Start), Point(a.End), Mm(a.Min.Z), midCandidates);
                }
                if (!midSupported)
                {
                    if (Mm(a.Start.DistanceTo(a.End)) >= 300)
                        fragments.Add(new(a.Element.Id.Value,"BothEndsWithoutNearbySupportCandidate",Mm(a.Start.DistanceTo(a.End))));
                    Unk(a.Element,"OrphanCandidate","No endpoint support in scanned categories within search bounds; verify intended joints and connected detail.");
                }
            }
        }

        // Same-category, near-identical native solid envelopes are only candidates.
        // A shared envelope alone must not classify adjacent, hollow, or layered parts as duplicates.
        var envelopeScope = members.Where(m => m.Category is not ("Framing" or "Column") &&
            m.Min is not null && m.Max is not null).GroupBy(m => m.Category);
        foreach (var group in envelopeScope)
        {
            var ordered = group.OrderBy(m => m.Min!.X).ToArray();
            for (var i = 0; i < ordered.Length && !stopWork; i++)
            {
                var a = ordered[i];
                for (var j = i + 1; j < ordered.Length && ordered[j].Min!.X - a.Min!.X <= Ft(1); j++)
                {
                    if (watch.Elapsed.TotalSeconds > totalSeconds) { Stop("time_limit"); break; }
                    var b = ordered[j];
                    if (!BoundsIntersect(a,b) || a.Min!.DistanceTo(b.Min!) > Ft(1) ||
                        a.Max!.DistanceTo(b.Max!) > Ft(1)) continue;
                    if (pairs >= maxPairs) { Stop("pair_limit"); break; }
                    pairs++;
                    var overlaps = false;
                    var failed = false;
                    foreach (var sa in a.Solids)
                    {
                        foreach (var sb in b.Solids)
                        {
                            if (booleans >= maxBooleanChecks || watch.Elapsed.TotalSeconds > totalSeconds)
                            { Stop(booleans >= maxBooleanChecks ? "boolean_limit" : "time_limit"); failed = true; break; }
                            booleans++;
                            try
                            {
                                using var intersection = BooleanOperationsUtils.ExecuteBooleanOperation(sa,sb,BooleanOperationsType.Intersect);
                                if (intersection.Volume > Ft(0.1)*Ft(0.1)*Ft(0.1)) { overlaps = true; break; }
                            }
                            catch { failed = true; }
                        }
                        if (overlaps || stopWork) break;
                    }
                    if (overlaps)
                        duplicateEnvelopes.Add(new(a.Element.Id.Value,b.Element.Id.Value,null,null,
                            "SameCategoryCoincidentEnvelopeAndPositiveSolidIntersection:" + group.Key));
                    else if (failed)
                        Unk(a.Element,"EnvelopePairSolid",$"Solid intersection unknown with {b.Element.Id.Value}.");
                    if (stopWork) break;
                }
            }
            if (stopWork) break;
        }
        var heads = deep ? new List<FoundationHeadMeasurement>() : null;
        if (heads is not null && !collectionIncomplete && !stopWork)
        {
            var foundations = endpointTargets.Where(m => m.Category == "Foundation").ToArray();
            var tolerance = Ft(2);
            foreach (var pile in foundations)
            {
                if (watch.Elapsed.TotalSeconds > totalSeconds) { Stop("time_limit"); break; }
                if (pile.Solids.Count != 1) continue;
                SteelPoint[] head;
                double diameter, bottom;
                try
                {
                    var solid = pile.Solids[0];
                    if (!solid.Faces.OfType<CylindricalFace>().Any()) continue;
                    if (CollisionCheckService.TryReadFullCylinder(solid,out var reason) is not { } cylinder)
                    {
                        Unk(pile.Element,"FoundationProfile",reason);
                        continue;
                    }
                    var a = cylinder.Axis.Start;
                    var b = cylinder.Axis.End;
                    head = ArchitecturalGeometryAuditRules.FoundationHeadSamples(
                        new(a.X,a.Y,a.Z), new(b.X,b.Y,b.Z), cylinder.RadiusMm, solid.Volume * 304.8 * 304.8 * 304.8);
                    diameter = 2 * cylinder.RadiusMm;
                    bottom = Math.Min(a.Z,b.Z);
                }
                catch { Unk(pile.Element,"FoundationProfile","Native foundation cylinder could not be verified."); continue; }
                if (head.Length == 0)
                {
                    Unk(pile.Element,"FoundationProfile","Cylinder is not vertical or the measured volume is inconsistent.");
                    continue;
                }
                var points = head.Select(p => new XYZ(Ft(p.X),Ft(p.Y),Ft(p.Z))).ToArray();
                var contacts = new List<long>();
                var incomplete = false;
                foreach (var target in foundations)
                {
                    if (target.Min!.X > points[0].X+tolerance) break;
                    if (target.Element.Id == pile.Element.Id || !Contains(target,points[0],tolerance)) continue;
                    if (pairs >= maxPairs || watch.Elapsed.TotalSeconds > totalSeconds)
                    { Stop(pairs >= maxPairs ? "pair_limit" : "time_limit"); break; }
                    pairs++;
                    try
                    {
                        // Require all nine points on the same trimmed underside.
                        // Neither a bounding box nor a matching elevation proves contact.
                        foreach (var face in target.Solids.SelectMany(s=>s.Faces.OfType<PlanarFace>()))
                        {
                            if (face.FaceNormal.Z > -0.999999 || Math.Abs(face.Origin.Z-points[0].Z) > tolerance) continue;
                            bool all = true;
                            foreach (var p in points)
                            {
                                if (projections >= maxProjections || watch.Elapsed.TotalSeconds > totalSeconds)
                                { Stop(projections >= maxProjections ? "projection_limit" : "time_limit"); all = false; break; }
                                projections++;
                                var hit = face.Project(p);
                                if (hit is null || !double.IsFinite(hit.Distance) || hit.Distance > tolerance || !face.IsInside(hit.UVPoint))
                                { all = false; break; }
                            }
                            if (stopWork) break;
                            if (all) { contacts.Add(target.Element.Id.Value); break; }
                        }
                    }
                    catch { incomplete = true; }
                    if (stopWork) break;
                }
                heads.Add(new(pile.Element.Id.Value,head[0].X,head[0].Y,head[0].Z,bottom,diameter,
                    head.Length,contacts.ToArray(),incomplete || stopWork));
                if (stopWork) break;
            }
        }
        var frameDatumSteps = ArchitecturalGeometryAuditRules.ScreenSteelFrameDatumSteps(profiles);
        if (frameDatumSteps.Length == ArchitecturalGeometryAuditRules.MaxFindingsPerKind) stopReasons.Add("datum_step_result_limit");
        var coverage = new SteelGeometryCoverage(candidateCount, members.Count, maxMembers, structural.Length,
            examinedEndpoints, pairs, booleans, projections, stopReasons.Order().ToArray());
        return new(beams.ToArray(),columns.ToArray(),fragments.ToArray(),gaps.ToArray(),unknown.ToArray(),profiles.ToArray(),
            stopReasons.Count > 0, duplicateEnvelopes.ToArray(),splices.ToArray(),frameDatumSteps,coverage,uneven.ToArray(),
            measurements?.ToArray(),heads?.ToArray());
    }

    private static (double NormalX, double NormalY)[]? ReadPaintedColumnFaceNormals(
        Document doc,
        Element col,
        ElementId structMatId,
        HashSet<long> activeMaterialIds)
    {
        using var geomOpts = new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine };
        using var geom = col.get_Geometry(geomOpts);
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

    private static long? RectangularStructuralType(Wall wall, Line axis, BoundingBoxXYZ box)
    {
        if (wall.WallType?.Kind != WallKind.Basic || wall.CrossSection != WallCrossSection.Vertical ||
            wall.get_Parameter(BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT)?.AsInteger() != 1 ||
            wall.get_Parameter(BuiltInParameter.WALL_KEY_REF_PARAM)?.AsInteger() != 0 ||
            WallUtils.IsWallJoinAllowedAtEnd(wall, 0) || WallUtils.IsWallJoinAllowedAtEnd(wall, 1)) return null;
        var expected = axis.Length * wall.Width * (box.Max.Z - box.Min.Z);
        var actual = wall.get_Parameter(BuiltInParameter.HOST_VOLUME_COMPUTED)?.AsDouble();
        return expected > 0 && actual is double v && Math.Abs(expected-v) <= expected*1e-6
            ? wall.GetTypeId().Value : null;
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
            using var geomOpts = new Options { DetailLevel = ViewDetailLevel.Coarse };
            using var geom = roof.get_Geometry(geomOpts);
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
