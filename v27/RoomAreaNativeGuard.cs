using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;

namespace RevitAutoV27;

// Exact narrow guard for opt-in room creation. No writes occur here.
internal static class RoomAreaNativeGuard
{
    private const int MaxRooms=256;
    private static BridgeException Fail(string reason)=>new("room_area_scope_unverified",reason+" Roll back enclosing TransactionGroup.");
    private static string Kind(JsonElement o)=>JsonDefaults.String(o,"operationType")??"";
    internal static bool Requested(IEnumerable<JsonElement> operations)=>operations.Any(o=>Kind(o)=="create_room"&&(JsonDefaults.Has(o,"expectedAreaM2")||JsonDefaults.Has(o,"areaToleranceM2")));
    internal static void ValidatePlan(IReadOnlyList<JsonElement> operations,string executionMode,bool exactPin)
    {
        RoomCreationReadbackRules.ValidateProbePlan(operations,executionMode,exactPin);
        if(!Requested(operations))return;
        if(!exactPin||executionMode!=PlanExecutionRules.Atomic||operations.Any(o=>Kind(o) is not ("create_room" or "create_room_separation"))||
            operations.Where(o=>Kind(o)=="create_room").Any(o=>!JsonDefaults.Has(o,"expectedAreaM2")||!JsonDefaults.Has(o,"areaToleranceM2")))
            throw Fail("Area-gated plan must be exactly pinned, atomic, and limited to explicitly area-gated Rooms and reviewed room-separation lines.");
    }
    internal sealed record State(Dictionary<long,string> Existing,int ExpectedRooms,int ExpectedSeparations);
    private static string Seal(Room room)
    {
        var state=ArchitecturePrimaryReadbackService.ReadRoom(room);
        if(state.BoundaryLoops.Any(loop=>loop.Any(s=>s.CurveType!="Line")))throw Fail("An existing Room has unsupported nonstraight Finish boundaries.");
        static string P(RoomPointReadback p)=>FormattableString.Invariant($"{Math.Round(p.Xmm,3):F3},{Math.Round(p.Ymm,3):F3},{Math.Round(p.Zmm,3):F3}");
        static string S(RoomBoundarySegmentReadback s)
        {
            string a=P(s.Start),b=P(s.End);if(string.CompareOrdinal(a,b)>0)(a,b)=(b,a);
            return FormattableString.Invariant($"{a}|{b}|{Math.Round(s.LengthMm,3):F3}");
        }
        var loops=state.BoundaryLoops.Select(q=>string.Join(";",q.Select(S).Order(StringComparer.Ordinal))).Order(StringComparer.Ordinal).ToArray();
        return JsonSerializer.Serialize(new {id=room.Id.Value,room.UniqueId,state.LevelId,phase=room.CreatedPhaseId.Value,option=room.DesignOption?.Id.Value,state.Name,state.Number,location=P(state.Location),areaM2=Math.Round(state.AreaM2,6),loops});
    }
    private static Dictionary<long,string> Current(Document d)
    {
        using var collector=new FilteredElementCollector(d);
        var rooms=collector.OfCategory(BuiltInCategory.OST_Rooms).WhereElementIsNotElementType().Cast<Room>().ToArray();
        if(rooms.Length>MaxRooms)throw Fail("Existing Room inventory exceeds 256; narrow or review separately.");
        return rooms.ToDictionary(r=>r.Id.Value,Seal);
    }
    internal static State? Capture(Document doc,IReadOnlyList<JsonElement> operations)
    {
        if(!Requested(operations))return null;
        if(doc.IsModifiable||doc.IsFamilyDocument||doc.IsReadOnly)throw Fail("Require idle valid project before Room guard capture.");
        int rooms=operations.Count(o=>Kind(o)=="create_room");
        int sep=operations.Where(o=>Kind(o)=="create_room_separation").Sum(o=>JsonDefaults.Array(o,"path").Count()-1);
        if(rooms<1||sep<0||rooms>MaxRooms)throw Fail("Invalid reviewed Room/separation counts.");
        return new(Current(doc),rooms,sep);
    }
    private static bool ExactCategorylessNonphysical(Element e)
    {
        if(e.GetType()!=typeof(Element)||e.Category is not null||e.get_BoundingBox(null) is not null)return false;
        using var opts=new Options{ComputeReferences=false,IncludeNonVisibleObjects=false};
        using var geom=e.get_Geometry(opts);
        return geom is null||!geom.Cast<GeometryObject>().Any();
    }
    internal static object? Verify(Document d,State? state,NativeChangeEvidence evidence,IReadOnlyList<long> created,IReadOnlyList<long> changed)
    {
        if(state is null)return null;
        if(!RoomAreaNativeGuardRules.EvidenceSafe(evidence.CaptureComplete,evidence.RevisionCoverageComplete,evidence.ElementEvidenceComplete,evidence.ElementIdsTruncated,evidence.EventMetadataTruncated,evidence.ObservedEventCount,evidence.ObservedDeletedElementIds.Length,changed.Count))throw Fail("Incomplete evidence, unexpected deletion or declared existing change in area-gated plan.");
        var primary=created.Distinct().ToHashSet();
        if(primary.Count!=state.ExpectedRooms+state.ExpectedSeparations||primary.Except(evidence.ObservedAddedElementIds).Any())throw Fail("Native primary creation receipt count/IDs mismatch.");
        var newRooms=primary.Select(id=>d.GetElement(new ElementId(id))).OfType<Room>().Select(r=>r.Id.Value).ToHashSet();
        var lines=primary.Select(id=>d.GetElement(new ElementId(id))).OfType<ModelCurve>().Where(m=>m.Category?.Id.Value==(long)BuiltInCategory.OST_RoomSeparationLines).ToArray();
        if(newRooms.Count!=state.ExpectedRooms||lines.Length!=state.ExpectedSeparations||newRooms.Count+lines.Length!=primary.Count)throw Fail("Native primary types do not match declared Rooms and real separators.");
        var sketch=lines.Select(m=>m.SketchPlane.Id.Value).ToHashSet();
        var roomDeps=newRooms.SelectMany(id=>d.GetElement(new ElementId(id))!.GetDependentElements(null)).Select(id=>id.Value).ToHashSet();
        var aux=evidence.ObservedAddedElementIds.Except(primary).ToArray();
        var provenRoomMetadata=new HashSet<long>();
        foreach(var id in aux)
        {
            Element? e=d.GetElement(new ElementId(id));
            if(e is SketchPlane && sketch.Contains(id))continue;
            if(e is RoomTag tag && tag.Room is Room room && newRooms.Contains(room.Id.Value))continue;
            if(e is not null && roomDeps.Contains(id) && ExactCategorylessNonphysical(e)){provenRoomMetadata.Add(id);continue;}
            throw Fail($"Additional native element {id} is not proven new Room or separator dependent.");
        }
        var metadata=new List<long>();
        foreach(var id in evidence.ObservedModifiedElementIds.Except(evidence.ObservedAddedElementIds))
        {
            Element? e=d.GetElement(new ElementId(id));
            if(e is null||!RoomAreaNativeGuardRules.RelatedMetadata(ExactCategorylessNonphysical(e),state.Existing.ContainsKey(id),e.GetDependentElements(null).Any(v=>provenRoomMetadata.Contains(v.Value))))throw Fail($"Existing native element {id} modified outside proven nonphysical metadata.");
            metadata.Add(id);
        }
        var after=Current(d);
        if(!RoomAreaNativeGuardRules.ExistingSealsMatch(state.Existing,after,newRooms))throw Fail("Existing Room set or identity/phase/option/name/number/location/area/Finish loops changed.");
        return new {existingRoomCount=state.Existing.Count,existingRoomSealsUnchanged=true,newRoomIds=newRooms.Order().ToArray(),newSeparationIds=lines.Select(m=>m.Id.Value).Order().ToArray(),verifiedNativeAuxiliaryIds=aux,verifiedMetadataModifiedIds=metadata.ToArray(),nativePhysicalModifications=0,zeroDeleted=true,engineeringComplianceVerified=false};
    }
}
