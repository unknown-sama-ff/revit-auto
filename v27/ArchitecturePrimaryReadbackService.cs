using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;

namespace RevitAutoV27;

// Native verification and narrowly scoped creation-time calibration; the executor owns transactions.
internal sealed class ArchitecturePrimaryReadbackService
{
    private sealed record Binding(long ElementId, JsonElement Reviewed, JsonElement Resolved, ArchitectureHostedReadback? Hosted);
    private readonly List<Binding> completed = [];
    private Document? capturedDocument;
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    internal static bool IsHostedArchitecture(FamilySymbol symbol) => symbol.Category?.Id.Value is
        (long)BuiltInCategory.OST_Doors or (long)BuiltInCategory.OST_Windows;

    // Wall.Create keeps LocationCurve at the base level elevation and applies offsetMm via WALL_BASE_OFFSET.
    // Floor.Create keeps Sketch.Profile at the host level elevation and applies optional offsetMm via FLOOR_HEIGHTABOVELEVEL_PARAM.
    // Keep the original operation separately, and disclose this resolved geometry.
    internal static JsonElement Resolve(JsonElement operation, long typeId, Level level, CurveLoop? floorLoop = null, Level? topLevel = null)
    {
        var fields = operation.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.Clone(), StringComparer.Ordinal);
        var kind = JsonDefaults.String(operation, "operationType");
        var wall = kind == "create_wall";
        fields[kind == "create_railing" ? "railingTypeId" : wall ? "wallTypeId" : "floorTypeId"] = JsonSerializer.SerializeToElement(typeId);
        fields["levelId"] = JsonSerializer.SerializeToElement(level.Id.Value);
        if (kind == "create_railing") return JsonSerializer.SerializeToElement(fields, JsonDefaults.Options);
        var levelZMm = JsonDefaults.InternalToMm(level.ProjectElevation);
        if (!double.IsFinite(levelZMm)) throw Invalid("Resolved architecture level elevation is non-finite.");
        var baseOffsetMm = wall ? JsonDefaults.Double(operation, "offsetMm") ?? 0 : ArchitecturePrimaryReadbackRules.FloorOffsetMm(operation);
        if (!double.IsFinite(baseOffsetMm)) throw Invalid("Resolved architecture base offset is non-finite.");
        object Project(JsonElement point) => new { xMm = PlanRules.Number(point,"xMm"), yMm = PlanRules.Number(point,"yMm"), zMm = levelZMm };
        if (wall)
        {
            if (JsonDefaults.Has(operation, "profile"))
            {
                var (pts, _, _) = ArchitecturePrimaryReadbackRules.ValidateWallProfile(operation);
                fields["profile"] = JsonSerializer.SerializeToElement(pts.Select(p => new { xMm = p.X, yMm = p.Y, zMm = p.Z }).ToArray());
                return JsonSerializer.SerializeToElement(fields, JsonDefaults.Options);
            }
            fields["start"] = JsonSerializer.SerializeToElement(Project(JsonDefaults.Get(operation,"start")));
            fields["end"] = JsonSerializer.SerializeToElement(Project(JsonDefaults.Get(operation,"end")));
            if (topLevel is not null)
            {
                var topOffsetMm = JsonDefaults.Double(operation, "topOffsetMm") ?? 0;
                var topZMm = JsonDefaults.InternalToMm(topLevel.ProjectElevation) + topOffsetMm;
                var resolvedHeightMm = topZMm - (levelZMm + baseOffsetMm);
                if (!double.IsFinite(resolvedHeightMm) || resolvedHeightMm < 1)
                    throw Invalid("Wall topLevelId + topOffsetMm must be at least 1 mm above base level + offsetMm.");
                fields["topLevelId"] = JsonSerializer.SerializeToElement(topLevel.Id.Value);
                fields["topOffsetMm"] = JsonSerializer.SerializeToElement(topOffsetMm);
                fields["heightMm"] = JsonSerializer.SerializeToElement(resolvedHeightMm);
            }
        }
        else
        {
            if (floorLoop is null) throw Invalid("The reviewed floor loop is unavailable.");
            fields["offsetMm"] = JsonSerializer.SerializeToElement(baseOffsetMm);
            fields["boundary"] = JsonSerializer.SerializeToElement(floorLoop.Select(curve =>
            {
                var point = curve.GetEndPoint(0);
                return new { xMm = JsonDefaults.InternalToMm(point.X), yMm = JsonDefaults.InternalToMm(point.Y), zMm = levelZMm };
            }).ToArray());
        }
        return JsonSerializer.SerializeToElement(fields, JsonDefaults.Options);
    }

    internal OperationReceipt Remember(Document doc, Element element, JsonElement reviewed, JsonElement resolved, ArchitectureHostedReadback? hosted = null)
    {
        if (capturedDocument is null) capturedDocument = doc;
        else if (!capturedDocument.IsValidObject || !capturedDocument.Equals(doc)) throw Invalid("Architecture readback belongs to a different native document.");
        if (hosted is { } expected)
        {
            var fields = resolved.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.Clone(), StringComparer.Ordinal);
            fields["symbolId"] = JsonSerializer.SerializeToElement(expected.TypeId);
            fields["hostElementId"] = JsonSerializer.SerializeToElement(expected.HostId);
            fields["levelId"] = JsonSerializer.SerializeToElement(expected.LevelId);
            resolved = JsonSerializer.SerializeToElement(fields, JsonDefaults.Options);
        }
        var binding = new Binding(element.Id.Value, reviewed.Clone(), resolved.Clone(), hosted);
        doc.Regenerate();
        var evidence = Verify(doc, binding);
        completed.Add(binding);
        return new([element.Id.Value], []) { Evidence = evidence };
    }

    internal object VerifyCompleted(Document doc, string phase)
    {
        if (capturedDocument is not null && (!capturedDocument.IsValidObject || !capturedDocument.Equals(doc)))
            throw Invalid("Architecture readback belongs to a different native document.");
        var elements = completed.Select(binding => Verify(doc, binding)).ToArray();
        return new { phase, verifiedElementCount = elements.Length, nativeReadbackVerified = true, elements,
            sideEffectsVerified = false, persistenceVerified = false, visualVerified = false, engineeringComplianceVerified = false };
    }

    private static object Verify(Document doc, Binding binding)
    {
        var element = doc.GetElement(new ElementId(binding.ElementId)) ?? throw Invalid("A reviewed architecture element disappeared before final verification.");
        var kind = JsonDefaults.String(binding.Reviewed,"operationType");
        object native;
        switch (kind)
        {
            case "create_wall" when element is Wall wall:
                if (JsonDefaults.Has(binding.Resolved, "profile"))
                {
                    var profileWallState = ReadWall(wall, requireProfileSketch: true);
                    ArchitecturePrimaryReadbackRules.RequireProfiledWall(binding.Resolved, profileWallState);
                    native = profileWallState;
                }
                else
                {
                    var expectedTopLevel = JsonDefaults.Int64(binding.Resolved, "topLevelId");
                    var actualTopConstraint = ReadParameter(wall, BuiltInParameter.WALL_HEIGHT_TYPE, StorageType.ElementId).AsElementId();
                    if (expectedTopLevel is null && actualTopConstraint != ElementId.InvalidElementId)
                        throw Invalid("The reviewed wall must retain its unconnected top constraint.");
                    var wallState = ReadWall(wall);
                    ArchitecturePrimaryReadbackRules.RequireWall(binding.Resolved, wallState);
                    native = wallState;
                }
                break;
            case "create_floor" when element is Floor floor:
                var floorState = ReadFloor(floor);
                ArchitecturePrimaryReadbackRules.RequireFloor(binding.Resolved, floorState);
                native = floorState;
                break;
            case "create_railing" when element is Railing railing:
                var railingState = ReadRailing(railing);
                RailingCreationRules.RequireReadback(binding.Resolved, railingState);
                native = RailingEvidence(railingState);
                break;
            case "create_family_instance" when element is FamilyInstance instance && binding.Hosted is { } expected:
                var actual = ReadHosted(instance);
                ArchitecturePrimaryReadbackRules.RequireHosted(expected, actual);
                native = actual;
                break;
            case "create_room" when element is Room room:
                var roomState = ReadRoom(room);
                RoomCreationReadbackRules.Require(binding.Resolved, roomState);
                native = roomState;
                break;
            default: throw Invalid("Native architecture element class differs from the reviewed operation.");
        }
        return new { elementId = binding.ElementId, operationType = kind, coordinateFrame = "Revit internal/project origin, millimeters",
            reviewedOperation = binding.Reviewed, resolvedOperation = binding.Resolved,
            expectedHosted = binding.Hosted,
            elevationPolicy = kind == "create_wall"
                ? (JsonDefaults.Has(binding.Resolved, "profile") ? "explicit-vertical-profile-absolute-XYZ" : "project-level-plus-base-offset")
                : kind == "create_floor" ? "native-profile-projected-to-project-level-zero-offset" :
                  kind == "create_railing" ? "project-XY-path-with-native-level-and-base-offset" :
                  kind == "create_room" ? "native-level-and-UV; Z-derived-from-project-level" : "explicit-absolute-XYZ-and-relative-rotation",
            boundaryEvidenceScope = kind == "create_room" ? "finish-boundary-segment-samples-and-lengths" : null,
            native, nativeReadbackVerified = true, sideEffectsVerified = false, persistenceVerified = false, visualVerified = false, engineeringComplianceVerified = false };
    }

    internal static object? Snapshot(Element element)
    {
        if (element is not (Wall or Floor or Room or Railing) && (element is not FamilyInstance family || !IsHostedArchitecture(family.Symbol))) return null;
        try
        {
            object native = element switch { Wall wall => ReadWall(wall), Floor floor => ReadFloor(floor), Room room => ReadRoom(room),
                Railing railing => RailingEvidence(ReadRailing(railing)), FamilyInstance instance => ReadHosted(instance), _ => throw Invalid("Unsupported architecture class.") };
            return NativeReadSnapshot.Freeze(new { supported = true, coordinateFrame = "Revit internal/project origin, millimeters", native,
                topConstraintId = element is Wall w ? (long?)ReadParameter(w,BuiltInParameter.WALL_HEIGHT_TYPE,StorageType.ElementId).AsElementId().Value : null,
                sketchId = element is Floor f ? (long?)f.SketchId.Value : null,
                boundaryEvidenceScope = element is Room ? "finish-boundary-segment-samples-and-lengths" : null, sideEffectsVerified = false });
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception error) { return new { supported = false, errorType = error.GetType().Name, error = error.Message, sideEffectsVerified = false }; }
    }

    private static object RailingEvidence(RailingPathReadback state) => new
    {
        state.TypeId, state.LevelId, state.OffsetMm, state.Flipped,
        path = state.Path.Select(point => new { xMm = point.X, yMm = point.Y }).ToArray()
    };

    private static RailingPathReadback ReadRailing(Railing railing)
    {
        var curves = railing.GetPath().ToArray();
        if (curves.Length is < 1 or > 127 || curves.Any(curve => curve is not Line || !curve.IsBound))
            throw Invalid("Native railing path is missing or outside the bounded straight-segment readback scope.");
        for (var i = 1; i < curves.Length; i++)
            if (JsonDefaults.InternalToMm(curves[i - 1].GetEndPoint(1).DistanceTo(curves[i].GetEndPoint(0))) > 0.01)
                throw Invalid("Native railing path contains disconnected segments.");
        var points = curves.Select(curve => curve.GetEndPoint(0)).Append(curves[^1].GetEndPoint(1))
            .Select(point => (JsonDefaults.InternalToMm(point.X), JsonDefaults.InternalToMm(point.Y))).ToArray();
        return new(railing.GetTypeId().Value, railing.LevelId.Value,
            ReadMm(railing, BuiltInParameter.STAIRS_RAILING_HEIGHT_OFFSET), railing.Flipped, points);
    }

    // Only used immediately after creating the wall, in the existing transaction. A reviewed
    // absolute sketch is never edited or reinterpreted as a level-relative input.
    internal static void CalibrateCreatedProfileWall(Document doc,Wall wall,JsonElement reviewed,Level level)
    {
        doc.Regenerate();
        var actual=ReadWall(wall,requireProfileSketch:true);
        var correction=ArchitecturePrimaryReadbackRules.ProfileBaseOffsetCorrection(reviewed,actual,JsonDefaults.InternalToMm(level.ProjectElevation));
        if(correction is not double offsetMm)return;
        var parameter=ReadParameter(wall,BuiltInParameter.WALL_BASE_OFFSET,StorageType.Double);
        if(parameter.IsReadOnly||!parameter.Set(UnitUtils.ConvertToInternalUnits(offsetMm,UnitTypeId.Millimeters)))
            throw Invalid("Revit refused the proven profiled-wall base offset correction.");
        doc.Regenerate();
        var fixedWall=ReadWall(wall,requireProfileSketch:true);
        if(Math.Abs(fixedWall.OffsetMm-offsetMm)>0.01)
            throw Invalid("Native profiled-wall base offset did not retain its reviewed value.");
        ArchitecturePrimaryReadbackRules.RequireProfiledWall(reviewed,fixedWall);
    }

    private static ArchitectureWallReadback ReadWall(Wall wall, bool requireProfileSketch = false)
    {
        if (wall.Location is not LocationCurve location || location.Curve is not Line line || !line.IsBound)
            throw Invalid("Native wall location is not a bounded straight line.");
        var topConstraintId = ReadParameter(wall, BuiltInParameter.WALL_HEIGHT_TYPE, StorageType.ElementId).AsElementId();
        long? topLevelId = topConstraintId != ElementId.InvalidElementId ? topConstraintId.Value : null;
        var topOffsetMm = topLevelId is not null ? ReadMm(wall, BuiltInParameter.WALL_TOP_OFFSET) : 0;
        var baseLevelId = ReadParameter(wall, BuiltInParameter.WALL_BASE_CONSTRAINT, StorageType.ElementId).AsElementId();
        var heightMm = ReadMm(wall, BuiltInParameter.WALL_USER_HEIGHT_PARAM);
        var baseOffsetMm = ReadMm(wall, BuiltInParameter.WALL_BASE_OFFSET);
        IReadOnlyList<ArchitectureEdgeReadback>? profileEdges = null;
        if (wall.SketchId != ElementId.InvalidElementId && wall.Document.GetElement(wall.SketchId) is Sketch sketch &&
            sketch.OwnerId == wall.Id && sketch.Profile is { Size: >= 1 })
        {
            var outer = sketch.Profile.get_Item(0).Cast<Curve>().ToArray();
            if (outer.Length >= 3 && outer.All(c => c is Line && c.IsBound))
                profileEdges = outer.Select(Edge).ToArray();
        }
        else if (requireProfileSketch && wall.SketchId == ElementId.InvalidElementId &&
                 wall.Document.GetElement(baseLevelId) is Level baseLevel && heightMm > 0)
        {
            // Revit optimizes pure 4-edge rectangular vertical profiles created via Wall.Create(curves)
            // into standard non-sketch walls. Reconstruct the exact native vertical rectangle for readback verification.
            var p0 = line.GetEndPoint(0);
            var p1 = line.GetEndPoint(1);
            var x0 = JsonDefaults.InternalToMm(p0.X);
            var y0 = JsonDefaults.InternalToMm(p0.Y);
            var x1 = JsonDefaults.InternalToMm(p1.X);
            var y1 = JsonDefaults.InternalToMm(p1.Y);
            var z0 = JsonDefaults.InternalToMm(baseLevel.ProjectElevation) + baseOffsetMm;
            var z1 = z0 + heightMm;
            profileEdges =
            [
                new(x0, y0, z0, x1, y1, z0),
                new(x1, y1, z0, x1, y1, z1),
                new(x1, y1, z1, x0, y0, z1),
                new(x0, y0, z1, x0, y0, z0)
            ];
        }
        if (requireProfileSketch && profileEdges is null)
            throw Invalid("Native profiled wall sketch boundary is unavailable or contains unsupported curves.");
        var locationLine = wall.get_Parameter(BuiltInParameter.WALL_KEY_REF_PARAM);
        return new(wall.GetTypeId().Value, baseLevelId.Value,
            heightMm, baseOffsetMm, wall.Flipped,
            ReadFlag(wall,BuiltInParameter.WALL_STRUCTURAL_SIGNIFICANT), Edge(line), topLevelId, topOffsetMm, profileEdges,
            locationLine is { HasValue: true, StorageType: StorageType.Integer } ? locationLine.AsInteger() : null);
    }
    private static ArchitectureFloorReadback ReadFloor(Floor floor)
    {
        var sketch = floor.Document.GetElement(floor.SketchId) as Sketch ?? throw Invalid("Native floor sketch is unavailable.");
        var profile = sketch.Profile;
        if (sketch.OwnerId != floor.Id || profile is null || profile.Size < 1)
            throw Invalid("Native floor sketch owner or boundary loops are unavailable.");
        var loops = new List<ArchitectureEdgeReadback[]>(profile.Size);
        var outerIndex = 0;
        var bestArea = -1.0;
        for (var i = 0; i < profile.Size; i++)
        {
            var loopCurves = profile.get_Item(i).Cast<Curve>().ToArray();
            if (loopCurves.Length < 3 || loopCurves.Any(curve => curve is not Line || !curve.IsBound))
                throw Invalid("Native floor boundary contains unsupported or unbounded curves.");
            var area = LoopArea2D(loopCurves);
            if (area > bestArea)
            {
                bestArea = area;
                outerIndex = i;
            }
            loops.Add(loopCurves.Select(Edge).ToArray());
        }
        return new(floor.GetTypeId().Value, floor.LevelId.Value, loops[outerIndex],
            ReadMm(floor, BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM),
            ReadFlag(floor, BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL),
            profile.Size - 1, profile.Size == 1 ? null : loops.Where((_, i) => i != outerIndex).ToArray());
    }

    private static double LoopArea2D(Curve[] curves)
    {
        double sum = 0;
        foreach (var c in curves)
        {
            var a = c.GetEndPoint(0);
            var b = c.GetEndPoint(1);
            sum += a.X * b.Y - b.X * a.Y;
        }
        return Math.Abs(sum) * 0.5;
    }
    internal static ArchitectureHostedReadback ReadHosted(FamilyInstance instance)
    {
        if (instance.Location is not LocationPoint point || instance.Host is not Wall)
            throw Invalid("Native door/window wall host or point evidence is missing.");
        return new(instance.GetTypeId().Value, instance.Host.Id.Value, instance.LevelId.Value, instance.Category?.Id.Value ?? 0,
            new(JsonDefaults.InternalToMm(point.Point.X), JsonDefaults.InternalToMm(point.Point.Y), JsonDefaults.InternalToMm(point.Point.Z),point.Rotation));
    }

    internal static RoomCreationReadback ReadRoom(Room room)
    {
        if (room.Location is not LocationPoint point) throw Invalid("Native room placement point is unavailable.");
        using var options = new SpatialElementBoundaryOptions { SpatialElementBoundaryLocation = SpatialElementBoundaryLocation.Finish };
        var loops = room.GetBoundarySegments(options);
        if (loops is null || loops.Count == 0 || loops.Any(loop => loop is null || loop.Count == 0) ||
            loops.Sum(loop => (long)loop.Count) > RoomCreationReadbackRules.MaxBoundarySegments)
            throw Invalid("Complete room boundaries are missing or exceed the bounded evidence budget.");
        RoomPointReadback Point(XYZ value) => new(JsonDefaults.InternalToMm(value.X), JsonDefaults.InternalToMm(value.Y), JsonDefaults.InternalToMm(value.Z));
        var boundaries = loops.Select(loop => loop.Select(segment =>
        {
            using var curve = segment.GetCurve() ?? throw Invalid("A native room boundary curve is unavailable.");
            if (!curve.IsBound) throw Invalid("An unbounded room boundary cannot provide finite readback evidence.");
            return new RoomBoundarySegmentReadback(curve.GetType().Name, Point(curve.GetEndPoint(0)), Point(curve.Evaluate(0.5, true)),
                Point(curve.GetEndPoint(1)), JsonDefaults.InternalToMm(curve.Length));
        }).ToArray()).ToArray();
        var actual = new RoomCreationReadback(room.LevelId.Value, ReadParameter(room, BuiltInParameter.ROOM_NAME, StorageType.String).AsString(),
            room.Number, Point(point.Point), JsonDefaults.SquareMeters(room.Area), boundaries);
        RoomCreationReadbackRules.RequireNative(actual);
        return actual;
    }

    private static Parameter ReadParameter(Element element, BuiltInParameter key, StorageType storage)
    {
        var parameter = element.get_Parameter(key);
        return parameter is not null && parameter.HasValue && parameter.StorageType == storage ? parameter :
            throw Invalid($"Native architecture {key} is missing, unknown or has the wrong storage type.");
    }
    private static double ReadMm(Element element, BuiltInParameter key)
    {
        var value = JsonDefaults.InternalToMm(ReadParameter(element,key,StorageType.Double).AsDouble());
        return double.IsFinite(value) ? value : throw Invalid($"Native architecture {key} is non-finite.");
    }
    private static bool ReadFlag(Element element, BuiltInParameter key) => ReadParameter(element,key,StorageType.Integer).AsInteger() switch
    { 0 => false, 1 => true, _ => throw Invalid($"Native architecture {key} is not a known Boolean flag.") };
    private static ArchitectureEdgeReadback Edge(Curve curve)
    {
        var start = curve.GetEndPoint(0); var end = curve.GetEndPoint(1);
        return new(JsonDefaults.InternalToMm(start.X),JsonDefaults.InternalToMm(start.Y),JsonDefaults.InternalToMm(start.Z),
            JsonDefaults.InternalToMm(end.X),JsonDefaults.InternalToMm(end.Y),JsonDefaults.InternalToMm(end.Z));
    }
}
