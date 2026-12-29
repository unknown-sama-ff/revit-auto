using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using R = RevitAutoV27.ArchitectureFinishAndSiteRules;

namespace RevitAutoV27;

// No transaction/save here. ModelExecutor owns this instance for the life of
// the approved group and rechecks all witnesses after native commit.
internal sealed class ArchitectureFinishAndSiteService
{
    private readonly List<Action<Document>> witnesses = [];
    private const double FeetPerMm = 1.0 / 304.8;
    private static BridgeException Invalid(string message, object? details = null) =>
        new("invalid_operation", message, details);
    private static T Get<T>(Document doc, long id) where T : Element =>
        doc.GetElement(new ElementId(id)) as T ?? throw Invalid($"Expected {typeof(T).Name} {id} in the active document.");
    private static Parameter Param(Element e, BuiltInParameter field) =>
        e.get_Parameter(field) ?? throw Invalid($"{e.Id.Value}: missing {field}.");
    private static double Offset(JsonElement o, string name) => (JsonDefaults.Double(o, name) ?? 0) * FeetPerMm;
    private static void Near(double actual, double expected, string label, double tolerance = 0.1 * FeetPerMm)
    {
        if (!double.IsFinite(actual) || !double.IsFinite(expected) || Math.Abs(actual - expected) > tolerance)
            throw Invalid($"Finish/site readback failed: {label}.", new { expected, actual });
    }

    public void Verify(Document doc, string phase)
    {
        foreach (var check in witnesses) check(doc);
    }

    public static void Validate(Document doc, JsonElement op)
    {
        R.Validate(op);
        switch (JsonDefaults.String(op, "operationType"))
        {
            case R.RoomFinishes: _ = ReadRoom(doc, op); break;
            case R.Excavate: _ = Excavation(doc, op); break;
            default: _ = ReadSplit(doc, op); break;
        }
    }

    public static object Preview(Document doc, JsonElement op)
    {
        R.Validate(op);
        var operationType = JsonDefaults.String(op, "operationType");
        if (operationType == R.RoomFinishes)
        {
            var data = ReadRoom(doc, op);
            return new { operationType, roomId = data.Room.Id.Value, boundaryLoops = data.Loops.Count,
                floorAreaM2 = JsonDefaults.Has(op, "floorFinish") ? data.Area * 0.09290304 : 0,
                wallSegments = data.Lines.Count, lengthMm = data.Lines.Sum(x => x.Line.Length) / FeetPerMm,
                skippedSegmentCount = data.Skipped.Count, skippedSegments = data.Skipped.Take(16)
                    .Select(s => new { s.Loop, s.Segment, s.HostId, s.Reason, insertCount = s.InsertIds.Length }).ToArray(),
                skippedSegmentsTruncated = data.Skipped.Count > 16 };
        }
        if (operationType == R.Excavate)
        {
            var (host, cutter, volume) = Excavation(doc, op);
            return new { operationType, toposolidId = host.Id.Value, cutterElementId = cutter.Value,
                volumeBeforeM3 = volume * 0.028316846592 };
        }
        var split = ReadSplit(doc, op);
        return new { operationType, elementId = split.Source.Id.Value, split.CoreTypeId,
            insertCount = split.Inserts.Length, layers = split.Stack.Layers, split.Stack.CoreMm };
    }

    public OperationReceipt Execute(Document doc, JsonElement op)
    {
        R.Validate(op);
        return JsonDefaults.String(op, "operationType") switch
        {
            R.RoomFinishes => RoomFinishes(doc, op),
            R.Excavate => Excavate(doc, op),
            R.SplitWall => SplitWall(doc, op),
            R.SplitFloor => SplitFloor(doc, op),
            _ => throw Invalid("Unsupported finish/site operation.")
        };
    }

    private static void Guard(Element e)
    {
        if (e.Pinned || e.GroupId != ElementId.InvalidElementId || e.DesignOption != null || e.Document.IsFamilyDocument)
            throw Invalid($"Pinned, grouped, design-option or family target {e.Id.Value} is unsupported.");
    }

    private static (Toposolid Host, ElementId Cutter, double Volume) Excavation(Document doc, JsonElement op)
    {
        var host = Get<Toposolid>(doc, R.Id(op, "toposolidId"));
        var cutter = Get<Element>(doc, R.Id(op, "cutterElementId"));
        Guard(host);
        Guard(cutter);
        if (cutter is ElementType || !host.CanBeExcavatedBy(cutter.Id) || CutData(host, cutter.Id).Any())
            throw Invalid("Unsupported or already applied Toposolid excavation.");
        return (host, cutter.Id, Volume(host));
    }

    private static IEnumerable<IntersectingElementData> CutData(Toposolid host, ElementId cutter) =>
        host.GetIntersectingElementData().Where(x => x.IntersectionType == IntersectionType.Excavate &&
            ((x.IntersectedElementId == host.Id && x.IntersectingElementId == cutter) ||
             (x.IntersectingElementId == host.Id && x.IntersectedElementId == cutter)));

    private static double Volume(Element host)
    {
        using var geomOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
        using var geometry = host.get_Geometry(geomOpts);
        var volume = geometry?.OfType<Solid>().Sum(s => Math.Abs(s.Volume)) ?? 0;
        return double.IsFinite(volume) && volume > 0 ? volume : throw Invalid("No measurable host solid volume.");
    }

    private OperationReceipt Excavate(Document doc, JsonElement op)
    {
        var (host, cutter, before) = Excavation(doc, op);
        var hostId = host.Id.Value;
        host.ExcavateBy(cutter);
        doc.Regenerate();
        var after = Volume(host);
        if (!(before - after > 1e-8)) throw Invalid("Excavation produced no measurable reduction.");
        void Check(Document current)
        {
            var h = Get<Toposolid>(current, hostId);
            if (current.GetElement(cutter) == null || !CutData(h, cutter).Any(c =>
                    double.IsFinite(c.IntersectionVolume) && c.IntersectionVolume > 0) || Volume(h) >= before - 1e-8)
                throw Invalid("Excavation link or positive removed volume missing.");
        }
        Check(doc);
        witnesses.Add(Check);
        return new([], [hostId, cutter.Value])
        {
            Evidence = new { toposolidId = hostId, cutterElementId = cutter.Value, nativeApi = "Toposolid.ExcavateBy(ElementId)",
                volumeBeforeM3 = before * 0.028316846592, volumeAfterM3 = after * 0.028316846592,
                removedM3 = (before - after) * 0.028316846592 }
        };
    }

    private static HostObjAttributes Target(Document doc, long id, bool wall)
    {
        var t = Get<HostObjAttributes>(doc, id);
        if (wall ? t is not WallType { Kind: WallKind.Basic } : t is not FloorType { IsFoundationSlab: false })
            throw Invalid($"Type {id} must be an existing basic wall or non-foundation floor of the requested category.");
        return t;
    }

    private static CompoundStructure Composition(HostObjAttributes type)
    {
        var c = type.GetCompoundStructure();
        // Revit marks every vertical wall CompoundStructure as IsVerticallyCompound=true;
        // IsVerticallyHomogeneous() distinguishes uniform horizontal layers from split regions.
        if (c == null || (c.IsVerticallyCompound && !c.IsVerticallyHomogeneous()) || c.VariableLayerIndex != -1)
            throw Invalid($"Type {type.Id.Value}: missing, variable or vertically non-homogeneous structure.");
        return c;
    }

    private static R.Layer[] Layers(CompoundStructure c) =>
        c.GetLayers().Select(l => new R.Layer(l.Width / FeetPerMm, l.MaterialId.Value)).ToArray();

    private static double ValidateLoops(IList<CurveLoop> loops)
    {
        if (loops.Count == 0 || loops.Sum(l => l.Count()) > 2048 ||
            loops.Any(l => l.IsOpen() || l.Any(c => !c.IsBound || c is not (Line or Arc))) ||
            !BoundaryValidation.IsValidHorizontalBoundary(loops))
            throw Invalid("Expected closed, nonintersecting horizontal line/arc boundaries.");
        // A single connected outer with holes has exactly one upward cap.
        using var solid = GeometryCreationUtilities.CreateExtrusionGeometry(loops, XYZ.BasisZ, 1.0);
        var caps = solid.Faces.OfType<PlanarFace>().Where(f => f.FaceNormal.Z > 0.999999).ToArray();
        if (caps.Length != 1 || caps[0].EdgeLoops.Size != loops.Count || !(caps[0].Area > 0))
            throw Invalid("Ambiguous disconnected or nested boundary.");
        return caps[0].Area;
    }

    private sealed record FloorProfile(IList<CurveLoop> Loops, double Area, double Elevation);
    private static FloorProfile Profile(Floor floor)
    {
        var faces = HostObjectUtils.GetTopFaces(floor);
        if (faces.Count != 1 || floor.GetGeometryObjectFromReference(faces[0]) is not PlanarFace face ||
            face.FaceNormal.Z < 0.99999999 || floor.GetSlabShapeEditor()?.IsEnabled == true)
            throw Invalid("A single flat, unedited horizontal floor is required.");
        var loops = face.GetEdgesAsCurveLoops();
        Near(ValidateLoops(loops), face.Area, "floor profile area", 1e-5);
        return new(loops, face.Area, face.Origin.Z);
    }

    private sealed record Finish(long ElementId, long TypeId, long LevelId, double Offset, double Area,
        int Loops, double Length, double Height, long? JoinedHostId);
    private static Finish AddFloor(Document doc, long typeId, ElementId level, IList<CurveLoop> loops, double area, double offset)
    {
        var floor = Floor.Create(doc, loops, new ElementId(typeId), level, false, null, 0);
        var p = Param(floor, BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM);
        if (!p.Set(offset) && Math.Abs(p.AsDouble() - offset) > 1e-8) throw Invalid("Floor offset rejected.");
        return new(floor.Id.Value, typeId, level.Value, offset, area, loops.Count, 0, 0, null);
    }

    private static Finish AddWall(Document doc, long typeId, ElementId level, Curve line, double height, double offset,
        long? joinHost, bool flip = false)
    {
        var wall = Wall.Create(doc, line, new ElementId(typeId), level, height, offset, flip, false);
        WallUtils.DisallowWallJoinAtEnd(wall, 0);
        WallUtils.DisallowWallJoinAtEnd(wall, 1);
        var bounding = Param(wall, BuiltInParameter.WALL_ATTR_ROOM_BOUNDING);
        if (bounding.AsInteger() != 0 && !bounding.Set(0)) throw Invalid("Room-bounding liner rejected.");
        if (joinHost is long id)
        {
            doc.Regenerate();
            var host = Get<Wall>(doc, id);
            if (!JoinGeometryUtils.AreElementsJoined(doc, host, wall)) JoinGeometryUtils.JoinGeometry(doc, host, wall);
        }
        return new(wall.Id.Value, typeId, level.Value, offset, 0, 0, line.Length, height, joinHost);
    }

    private static void VerifyFinishes(Document doc, List<Finish> expected)
    {
        foreach (var f in expected)
        {
            var e = Get<HostObject>(doc, f.ElementId);
            if (e.GetTypeId().Value != f.TypeId || e.LevelId.Value != f.LevelId)
                throw Invalid($"Finish {f.ElementId} type or level changed.");
            if (e is Floor floor && f.Loops > 0)
            {
                var shape = Profile(floor);
                if (shape.Loops.Count != f.Loops || Param(e, BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger() != 0)
                    throw Invalid("Floor lost its nonstructural flag or island openings.");
                Near(shape.Area, f.Area, "finish floor net area", 1e-5);
                Near(Param(e, BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM).AsDouble(), f.Offset, "finish floor offset");
                Near(shape.Elevation, Get<Level>(doc, f.LevelId).ProjectElevation + f.Offset, "finish floor elevation");
            }
            else if (e is Wall wall && wall.Location is LocationCurve lc && f.Length > 0)
            {
                Near(lc.Curve.Length, f.Length, "finish wall length");
                Near(Param(e, BuiltInParameter.WALL_BASE_OFFSET).AsDouble(), f.Offset, "finish wall offset");
                Near(Param(e, BuiltInParameter.WALL_USER_HEIGHT_PARAM).AsDouble(), f.Height, "finish wall height");
                if (Param(e, BuiltInParameter.WALL_ATTR_ROOM_BOUNDING).AsInteger() != 0 ||
                    f.JoinedHostId is long id && !JoinGeometryUtils.AreElementsJoined(doc, Get<Wall>(doc, id), wall))
                    throw Invalid("Finish wall unexpectedly room-bounding or requested join absent.");
            }
            else throw Invalid("Finish category or geometry did not survive.");
        }
    }

    private static object Totals(List<Finish> pieces) => new
    {
        floorAreaM2 = pieces.Sum(x => x.Area) * 0.09290304, wallLengthMm = pieces.Sum(x => x.Length) / FeetPerMm,
        finishes = pieces.Select(x => new { x.ElementId, x.TypeId, x.LevelId, offsetMm = x.Offset / FeetPerMm,
            netAreaM2 = x.Area * 0.09290304, lengthMm = x.Length / FeetPerMm, heightMm = x.Height / FeetPerMm,
            x.JoinedHostId }).ToArray()
    };

    private sealed record Liner(long HostId, Curve Line);
    private sealed record Skip(int Loop, int Segment, long HostId, string Reason, long[] InsertIds);
    private sealed record RoomData(Room Room, IList<CurveLoop> Loops, double Area, List<Liner> Lines, List<Skip> Skipped);
    private static RoomData ReadRoom(Document doc, JsonElement op)
    {
        var room = Get<Room>(doc, R.Id(op, "roomId"));
        if (room.Location is not LocationPoint || !(room.Area > 0) || room.LevelId == ElementId.InvalidElementId)
            throw Invalid("A placed and fully enclosed native room is required.");
        using var options = new SpatialElementBoundaryOptions { SpatialElementBoundaryLocation = SpatialElementBoundaryLocation.Finish };
        var boundaries = room.GetBoundarySegments(options);
        if (boundaries == null || boundaries.Count == 0 || boundaries.Sum(b => b.Count) > 2048)
            throw Invalid("Room has no closed boundary or exceeds the segment budget.");
        var loops = boundaries.Select(b => CurveLoop.Create(b.Select(s => s.GetCurve()).ToArray())).ToList();
        var area = ValidateLoops(loops);
        var result = new RoomData(room, loops, area, [], []);
        if (op.TryGetProperty("floorFinish", out var floor))
            _ = Composition(Target(doc, R.Id(floor, "floorTypeId"), false));
        if (!op.TryGetProperty("wallFinish", out var wall)) return result;
        var type = (WallType)Target(doc, R.Id(wall, "wallTypeId"), true);
        _ = Composition(type);
        var half = type.Width / 2;
        var z = Get<Level>(doc, room.LevelId.Value).ProjectElevation + room.BaseOffset + Math.Min(0.1, room.UnboundedHeight / 2);
        for (int i = 0; i < boundaries.Count; i++)
        {
            // Miter the entire contour, including the segments we must skip, so
            // adjacent liners do not simply overlap at right-angle corners.
            var src = boundaries[i];
            var curve = src[0].GetCurve();
            bool Inside(Curve c)
            {
                var p = c.Evaluate(0.5, true);
                return room.IsPointInRoom(new XYZ(p.X, p.Y, z));
            }
            var plus = Inside(curve.CreateOffset(half, XYZ.BasisZ));
            var minus = Inside(curve.CreateOffset(-half, XYZ.BasisZ));
            if (plus == minus) throw Invalid("Cannot prove the room side of a boundary.");
            var sign = plus ? half : -half;
            var offset = CurveLoop.CreateViaOffset(loops[i], sign, XYZ.BasisZ).ToArray();
            if (offset.Length != src.Count) throw Invalid("Offset changes the boundary topology.");
            for (int j = 0; j < src.Count; j++)
            {
                var id = src[j].ElementId;
                if (doc.GetElement(id) is not Wall host || host.WallType.Kind != WallKind.Basic ||
                    host.IsStackedWallMember || host.CrossSection != WallCrossSection.Vertical)
                {
                    result.Skipped.Add(new(i, j, id.Value, "non_basic_or_unverified_wall_boundary", []));
                    continue;
                }
                var inserts = Inserts(host);
                if (inserts.Length != 0)
                {
                    // A native opening can be void-cut or a nested instance, with no reliable
                    // width parameter. Never infer a clear width from family naming.
                    result.Skipped.Add(new(i, j, id.Value, "host_has_inserts_or_openings", inserts));
                    continue;
                }
                var expected = src[j].GetCurve().CreateOffset(sign, XYZ.BasisZ);
                var mid = offset[j].Evaluate(0.5, true);
                if (!Inside(offset[j]) || expected.Distance(mid) > 0.1 * FeetPerMm ||
                    !offset[j].IsBound || offset[j].Length <= doc.Application.ShortCurveTolerance)
                    throw Invalid("Unproved inward offset or mismatched host segment.");
                if (JsonDefaults.Bool(wall, "joinToHostWall")) Guard(host);
                result.Lines.Add(new(id.Value, offset[j]));
            }
        }
        if (result.Lines.Count == 0 && !JsonDefaults.Has(op, "floorFinish"))
            throw Invalid("No safely placeable finish wall segments.", new { skippedSegments = result.Skipped });
        return result;
    }

    private OperationReceipt RoomFinishes(Document doc, JsonElement op)
    {
        var data = ReadRoom(doc, op);
        var roomId = data.Room.Id.Value;
        var originalRoomUid = data.Room.UniqueId;
        var level = data.Room.LevelId;
        var before = data.Room.Area;
        var pieces = new List<Finish>();
        if (op.TryGetProperty("floorFinish", out var floor))
            pieces.Add(AddFloor(doc, R.Id(floor, "floorTypeId"), level, data.Loops, data.Area, Offset(floor, "heightOffsetMm")));
        if (op.TryGetProperty("wallFinish", out var wall))
            foreach (var line in data.Lines)
                pieces.Add(AddWall(doc, R.Id(wall, "wallTypeId"), level, line.Line, Offset(wall, "heightMm"),
                    Offset(wall, "baseOffsetMm"), JsonDefaults.Bool(wall, "joinToHostWall") ? line.HostId : null));
        doc.Regenerate();
        void Check(Document current)
        {
            VerifyFinishes(current, pieces);
            var room = Get<Room>(current, roomId);
            if (room.UniqueId != originalRoomUid || room.LevelId != level || room.Location == null || !(room.Area > 0))
                throw Invalid("Original native room was lost or unbounded.");
            Near(room.Area, before, "original room area", 1e-4);
            foreach (var hostId in data.Lines.Select(l => l.HostId).Distinct())
                if (Inserts(Get<Wall>(current, hostId)).Length > 0)
                    throw Invalid("New host insert may be blocked by a liner.");
        }
        Check(doc);
        witnesses.Add(Check);
        return new(pieces.Select(p => p.ElementId).ToList(), pieces.Where(p => p.JoinedHostId.HasValue)
            .Select(p => p.JoinedHostId!.Value).Distinct().ToList())
        {
            Evidence = new { roomId, roomAreaBeforeM2 = before * 0.09290304, roomAreaAfterM2 = data.Room.Area * 0.09290304,
                openingPolicy = "skip_whole_host_segment_if_any_insert", skippedSegments = data.Skipped,
                partial = data.Skipped.Count != 0, totals = Totals(pieces) }
        };
    }

    private static long[] Inserts(HostObject e) =>
        e.FindInserts(true, true, true, true).Select(x => x.Value).Distinct().OrderBy(x => x).ToArray();

    private sealed record Split(HostObject Source, long CoreTypeId, R.Stack Stack, long[] Inserts, string Uid, long LevelId);
    private static Split ReadSplit(Document doc, JsonElement op)
    {
        bool wall = JsonDefaults.String(op, "operationType") == R.SplitWall;
        var id = R.Id(op, "elementId");
        HostObject source = wall ? Get<Wall>(doc, id) : Get<Floor>(doc, id);
        Guard(source);
        var coreId = R.Id(op, "coreTypeId");
        if (coreId == source.GetTypeId().Value || source.LevelId == ElementId.InvalidElementId)
            throw Invalid("The existing host requires a distinct core type and valid level.");
        var c = Composition(Target(doc, source.GetTypeId().Value, wall));
        var core = Composition(Target(doc, coreId, wall));
        var stack = R.Resolve(op, Layers(c), c.GetFirstCoreLayerIndex(), c.GetLastCoreLayerIndex(), Layers(core),
            typeId => Layers(Composition(Target(doc, typeId, wall))));
        var ids = Inserts(source);
        if (source is Wall w)
        {
            if (w.IsStackedWallMember || w.CrossSection != WallCrossSection.Vertical || w.SketchId != ElementId.InvalidElementId ||
                w.Location is not LocationCurve { Curve: Line } ||
                Param(w, BuiltInParameter.WALL_KEY_REF_PARAM).AsInteger() != (int)WallLocationLine.WallCenterline ||
                w.get_Parameter(BuiltInParameter.WALL_BOTTOM_IS_ATTACHED)?.AsInteger() == 1 ||
                w.get_Parameter(BuiltInParameter.WALL_TOP_IS_ATTACHED)?.AsInteger() == 1)
                throw Invalid("Only unprofiled, unattached, vertical straight basic walls on the wall centerline are supported.");
            if (ids.Length > 0 && !JsonDefaults.Bool(op, "joinFinishToCore"))
                throw Invalid("Walls with inserts require joinFinishToCore=true to prove opening continuity.");
        }
        else _ = Profile((Floor)source);
        foreach (var insert in ids) CheckHost(doc, insert, source.Id);
        return new(source, coreId, stack, ids, source.UniqueId, source.LevelId.Value);
    }

    private static void CheckHost(Document doc, long insert, ElementId owner)
    {
        var id = Get<Element>(doc, insert) switch
        {
            FamilyInstance fi => fi.Host?.Id,
            Opening opening => opening.Host?.Id,
            _ => null
        };
        if (id != owner) throw Invalid($"Unverifiable or detached insert {insert}.");
    }

    private static void Retype(HostObject source, long coreTypeId)
    {
        var replacement = source.ChangeTypeId(new ElementId(coreTypeId));
        if (replacement != ElementId.InvalidElementId || !source.IsValidObject)
            throw Invalid("Type change replaced the original instance.");
        source.Document.Regenerate();
    }

    private static void CheckSplit(Document doc, long id, Split split, List<Finish> pieces)
    {
        var source = Get<HostObject>(doc, id);
        if (source.UniqueId != split.Uid || source.GetTypeId().Value != split.CoreTypeId ||
            source.LevelId.Value != split.LevelId || !Inserts(source).SequenceEqual(split.Inserts))
            throw Invalid("Core instance, level, type or hosted insert set changed.");
        foreach (var insert in split.Inserts) CheckHost(doc, insert, source.Id);
        VerifyFinishes(doc, pieces);
    }

    private static OperationReceipt Receipt(long id, Split split, List<Finish> pieces) => new(pieces.Select(f => f.ElementId).ToList(), [id])
    {
        Evidence = new { elementId = id, split.CoreTypeId, originalHostRetained = true, retainedInsertIds = split.Inserts,
            layerPlan = split.Stack.Layers, totals = Totals(pieces) }
    };

    private OperationReceipt SplitFloor(Document doc, JsonElement op)
    {
        var split = ReadSplit(doc, op);
        var floor = (Floor)split.Source;
        var id = floor.Id.Value;
        var shape = Profile(floor);
        var structural = Param(floor, BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger();
        var top = Param(floor, BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM).AsDouble() - split.Stack.OuterMm * FeetPerMm;
        var z = shape.Elevation - split.Stack.OuterMm * FeetPerMm;
        Retype(floor, split.CoreTypeId);
        var p = Param(floor, BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM);
        if (Math.Abs(p.AsDouble() - top) > 1e-8 && !p.Set(top)) throw Invalid("Cannot preserve source core elevation.");
        var pieces = new List<Finish>();
        foreach (var layer in split.Stack.Layers)
        {
            var delta = layer.Side == "top" ? layer.GapMm + layer.ThicknessMm : -(split.Stack.CoreMm + layer.GapMm);
            pieces.Add(AddFloor(doc, layer.TypeId, floor.LevelId, shape.Loops, shape.Area, top + delta * FeetPerMm));
        }
        doc.Regenerate();
        void Check(Document current)
        {
            CheckSplit(current, id, split, pieces);
            var core = Get<Floor>(current, id);
            var actual = Profile(core);
            Near(actual.Elevation, z, "retained slab core top");
            Near(actual.Area, shape.Area, "retained slab footprint", 1e-5);
            var expectedVolume = shape.Area * split.Stack.CoreMm * FeetPerMm;
            Near(Volume(core), expectedVolume, "retained slab core solid", Math.Max(1e-5, expectedVolume * 1e-6));
            if (Param(core, BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger() != structural ||
                actual.Loops.Count != shape.Loops.Count) throw Invalid("Slab structural state or holes changed.");
        }
        Check(doc);
        witnesses.Add(Check);
        return Receipt(id, split, pieces);
    }

    // Do not assume a successful geometry join propagates a family void.
    // A host-normal witness through the existing clear aperture must remain
    // clear in both the core and each liner after the native commit.
    private static Line Probe(Element insert, Line center, XYZ normal, double depth)
    {
        var box = insert.get_BoundingBox(null) ?? throw Invalid($"No opening extents for {insert.Id.Value}.");
        var mid = box.Transform.OfPoint((box.Min + box.Max) * 0.5);
        if (insert.Location is LocationPoint lp) mid = new XYZ(lp.Point.X, lp.Point.Y, mid.Z);
        mid -= normal * (mid - center.GetEndPoint(0)).DotProduct(normal);
        return Line.CreateBound(mid - normal * depth, mid + normal * depth);
    }

    private static void Clear(Wall wall, Line probe)
    {
        using var geomOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
        using var geometry = wall.get_Geometry(geomOpts);
        var solids = geometry?.OfType<Solid>().Where(s => s.Volume > 1e-9).ToArray() ?? [];
        using var options = new SolidCurveIntersectionOptions();
        if (solids.Length == 0 || solids.Any(s => s.IntersectWithCurve(probe, options).SegmentCount != 0))
            throw Invalid($"Opening cut could not be verified on wall {wall.Id.Value}.");
    }

    private static void CheckLine(Wall wall, Curve expected)
    {
        if (wall.Location is not LocationCurve { Curve: Line line }) throw Invalid("Wall axis missing.");
        for (int i = 0; i <= 1; i++) Near(line.GetEndPoint(i).DistanceTo(expected.GetEndPoint(i)), 0, "wall axis");
    }

    private OperationReceipt SplitWall(Document doc, JsonElement op)
    {
        var split = ReadSplit(doc, op);
        var wall = (Wall)split.Source;
        var id = wall.Id.Value;
        var normal = wall.Orientation;
        var axis = (Line)((LocationCurve)wall.Location).Curve;
        var height = Param(wall, BuiltInParameter.WALL_USER_HEIGHT_PARAM).AsDouble();
        var offset = Param(wall, BuiltInParameter.WALL_BASE_OFFSET).AsDouble();
        var structural = Param(wall, BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT).AsInteger();
        var origin = axis.CreateTransformed(Transform.CreateTranslation(normal * (split.Stack.WallCoreShiftMm * FeetPerMm)));
        var insertFrames = split.Inserts.Select(i => Get<Element>(doc, i)).OfType<FamilyInstance>()
            .ToDictionary(i => i.Id.Value, i => i.GetTransform());
        var probes = split.Inserts.Select(i => Probe(Get<Element>(doc, i), axis, normal, wall.Width)).ToArray();
        foreach (var probe in probes) Clear(wall, probe);
        Retype(wall, split.CoreTypeId);
        var currentAxis = ((LocationCurve)wall.Location).Curve;
        var delta = origin.GetEndPoint(0) - currentAxis.GetEndPoint(0);
        if (delta.GetLength() > 1e-8)
        {
            if (delta.CrossProduct(normal).GetLength() > 1e-8)
                throw Invalid("Unexpected movement during retype.");
            ((LocationCurve)wall.Location).Curve = origin;
            doc.Regenerate();
        }
        var pieces = new List<Finish>();
        var axes = new List<Curve>();
        foreach (var layer in split.Stack.Layers)
        {
            var shift = (split.Stack.CoreMm / 2 + layer.GapMm + layer.ThicknessMm / 2)
                * FeetPerMm * (layer.Side == "exterior" ? 1 : -1);
            var line = origin.CreateTransformed(Transform.CreateTranslation(normal * shift));
            axes.Add(line);
            pieces.Add(AddWall(doc, layer.TypeId, wall.LevelId, line, height, offset,
                JsonDefaults.Bool(op, "joinFinishToCore") ? id : null, wall.Flipped));
        }
        doc.Regenerate();
        void Check(Document current)
        {
            CheckSplit(current, id, split, pieces);
            var core = Get<Wall>(current, id);
            CheckLine(core, origin);
            Near(Param(core, BuiltInParameter.WALL_BASE_OFFSET).AsDouble(), offset, "core base offset");
            Near(Param(core, BuiltInParameter.WALL_USER_HEIGHT_PARAM).AsDouble(), height, "core height");
            if (Param(core, BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT).AsInteger() != structural ||
                Param(core, BuiltInParameter.WALL_KEY_REF_PARAM).AsInteger() != (int)WallLocationLine.WallCenterline ||
                core.Orientation.DotProduct(normal) < 0.99999999) throw Invalid("Core structural state or orientation changed.");
            foreach (var (insertId, old) in insertFrames)
            {
                var actual = Get<FamilyInstance>(current, insertId).GetTransform();
                var movement = actual.Origin - old.Origin;
                if (movement.CrossProduct(normal).GetLength() > FeetPerMm * 0.1 ||
                    Math.Abs(movement.DotProduct(normal)) > (split.Stack.InnerMm + split.Stack.OuterMm + 0.1) * FeetPerMm ||
                    !old.BasisX.IsAlmostEqualTo(actual.BasisX) || !old.BasisY.IsAlmostEqualTo(actual.BasisY) ||
                    !old.BasisZ.IsAlmostEqualTo(actual.BasisZ))
                    throw Invalid($"Hosted insert {insertId} changed orientation or moved off its original opening.");
            }
            foreach (var probe in probes) Clear(core, probe);
            for (int i = 0; i < pieces.Count; i++)
            {
                var skin = Get<Wall>(current, pieces[i].ElementId);
                CheckLine(skin, axes[i]);
                foreach (var probe in probes) Clear(skin, probe);
            }
        }
        Check(doc);
        witnesses.Add(Check);
        return Receipt(id, split, pieces);
    }
}
