using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using System.Diagnostics;
using System.Threading;
using System.Text.Json;
using R=RevitAutoV27.RoomTopologyReadOnlyRules;

namespace RevitAutoV27;

// Candidate source: no command/router registration, no transaction, no model writes.
// Must execute on Revit API thread with trusted live document/revision source.
internal static class RoomTopologyReadOnlyService
{
    private sealed record Point3(double XMm,double YMm,double ZMm);
    private sealed record WallObservation(long Id,long LevelId,long? OptionId,long CreatedPhaseId,long DemolishedPhaseId,
        string PhaseStatus,int? RoomBounding,int? LocationLine,bool? JoinAllowedStart,bool? JoinAllowedEnd,
        double WidthMm,bool Flipped,string CurveType,Point3? Start,Point3? End,Point3? Min,Point3? Max,
        bool? BoxCrossesComputationPlane,bool SameLevel,bool SameOptionContext);
    private sealed record SegmentObservation(long ElementId,long LinkElementId,string CurveType,Point3? Start,Point3? End,double? LengthMm);
    private sealed record LoopObservation(List<SegmentObservation> Segments,bool Complete);
    private sealed record RoomObservation(long Id,long LevelId,long? PhaseId,long? OptionId,double? AreaM2,double? VolumeM3,
        bool? TargetInNativeRoomAtSampleZ,List<LoopObservation> Finish,List<LoopObservation> Center,bool Complete,string? Problem);
    private static double Mm(double x)=>UnitUtils.ConvertFromInternalUnits(x,UnitTypeId.Millimeters);
    private static double Ft(double x)=>UnitUtils.ConvertToInternalUnits(x,UnitTypeId.Millimeters);
    private static double M2(double x)=>UnitUtils.ConvertFromInternalUnits(x,UnitTypeId.SquareMeters);
    private static double M3(double x)=>UnitUtils.ConvertFromInternalUnits(x,UnitTypeId.CubicMeters);
    private static Point3 P(XYZ p)=>new(Mm(p.X),Mm(p.Y),Mm(p.Z));
    private static long? Option(Element e)=>e.DesignOption?.Id.Value;
    private static int? IntParam(Element e,BuiltInParameter key)
        =>e.get_Parameter(key) is {StorageType:StorageType.Integer,HasValue:true} p?p.AsInteger():null;
    private static long? ActiveOption(Document doc)
    {
        var id=DesignOption.GetActiveDesignOptionId(doc);
        return id!=ElementId.InvalidElementId?id.Value:null;
    }
    private static XYZ SamplePoint(R.Request req,Level level)
        =>new(Ft(req.Target.X),Ft(req.Target.Y),level.ProjectElevation+Ft(req.TargetZAboveLevelMm));
    // Called only inside an existing approved two-operation atomic plan. Never creates Rooms or returns to its execution path.
    internal static BridgeException CaptureRollbackProbe(Document doc,Level level,XYZ point,JsonElement op,
        (JsonElement Reviewed,OperationReceipt Receipt)? preceding)
    {
        object? context=null;
        try
        {
            if(!doc.IsModifiable || doc.IsFamilyDocument || doc.IsLinked || preceding is not {} sep)
                throw new InvalidOperationException("Required modifiable project context and preceding separator receipt unavailable.");
            RoomCreationReadbackRules.ValidateProbePlan(new[]{sep.Reviewed,op},PlanExecutionRules.Atomic,true);
            var ids=sep.Receipt.Created;
            if(ids.Count!=1 || sep.Receipt.Changed.Count!=0 || doc.GetElement(new ElementId(ids[0])) is not ModelCurve line ||
                line.Category?.Id.Value!=(long)BuiltInCategory.OST_RoomSeparationLines || line.GeometryCurve is not Line nativeLine || !nativeLine.IsBound)
                throw new InvalidOperationException("Preceding exact native Room separator receipt unavailable.");
            long viewId=JsonDefaults.Int64(op,"reviewedViewId")!.Value, phaseId=JsonDefaults.Int64(op,"reviewedPhaseId")!.Value;
            if(doc.GetElement(new ElementId(viewId)) is not ViewPlan view || view.IsTemplate || view.ViewType!=ViewType.FloorPlan ||
                view.GenLevel?.Id!=level.Id || doc.GetElement(new ElementId(phaseId)) is not Phase phase)
                throw new InvalidOperationException("Reviewed level/view/phase mismatch.");
            var vp=view.get_Parameter(BuiltInParameter.VIEW_PHASE);
            if(vp?.StorageType!=StorageType.ElementId||!vp.HasValue||vp.AsElementId()!=phase.Id)
                throw new InvalidOperationException("Reviewed view phase mismatch.");
            var path=JsonDefaults.Array(sep.Reviewed,"path").ToArray();
            XYZ At(JsonElement j)=>new(Ft(PlanRules.Number(j,"xMm")),Ft(PlanRules.Number(j,"yMm")),level.ProjectElevation);
            var a=At(path[0]);var b=At(path[1]);var n0=nativeLine.GetEndPoint(0);var n1=nativeLine.GetEndPoint(1);
            bool Near(XYZ x,XYZ y)=>x.DistanceTo(y)<=Ft(0.1);
            if(!(Near(a,n0)&&Near(b,n1)||Near(a,n1)&&Near(b,n0)))throw new InvalidOperationException("Native separator differs from reviewed geometry.");
            var option=ActiveOption(doc);if(Option(view) is long vo&&vo!=option)throw new InvalidOperationException("View design option mismatch.");
            var cp=level.get_Parameter(BuiltInParameter.LEVEL_ROOM_COMPUTATION_HEIGHT);
            if(cp?.StorageType!=StorageType.Double||!cp.HasValue||!double.IsFinite(cp.AsDouble()))throw new InvalidOperationException("No valid native computation plane.");
            var sample=new XYZ(point.X,point.Y,level.ProjectElevation+Ft(100));var target=new R.P(Mm(sample.X),Mm(sample.Y));
            var expected=RoomCreationReadbackRules.ValidateAreaExpectation(op)!.Value;
            context=new {levelId=level.Id.Value,viewId,viewGenLevelId=view.GenLevel.Id.Value,phaseId,viewPhaseId=vp.AsElementId().Value,
                activeDesignOptionId=option,viewDesignOptionId=Option(view),separatorTemporaryId=line.Id.Value,separatorStart=P(n0),separatorEnd=P(n1),
                projectElevationMm=Mm(level.ProjectElevation),computationHeightMm=Mm(cp.AsDouble()),computationPlaneZmm=Mm(level.ProjectElevation+cp.AsDouble()),
                targetSample=P(sample),targetZAboveLevelMm=100,expectedAreaM2=expected.Expected,areaToleranceM2=expected.Tolerance};
            var timer=Stopwatch.StartNew();var topology=doc.get_PlanTopology(level,phase);
            if(topology is null||topology.Level.Id!=level.Id||topology.Phase.Id!=phase.Id)throw new InvalidOperationException("Native PlanTopology context mismatch.");
            int count=topology.Circuits.Size;var observed=new List<R.CircuitObservation>();bool complete=true;
            foreach(PlanCircuit circuit in topology.Circuits)
            {
                if(observed.Count>=R.MaxCircuits||timer.ElapsedMilliseconds>10000){complete=false;break;}
                R.P? representative=null;
                try{var inside=circuit.GetPointInside();if(inside is not null){var p=new R.P(Mm(inside.U),Mm(inside.V));if(R.Finite(p))representative=p;}}
                catch(Autodesk.Revit.Exceptions.InvalidOperationException){}
                var area=M2(circuit.Area);if(!double.IsFinite(area)||area<0||circuit.SideNum<0){complete=false;break;}
                observed.Add(new(observed.Count,area,circuit.SideNum,circuit.IsRoomLocated,representative));
            }
            complete&=observed.Count==count;
            var circuits=R.Summarize(observed,target,expected.Expected,expected.Tolerance);
            var existing=doc.GetRoomAtPoint(sample,phase);
            return new BridgeException("room_native_topology_probe","Native topology diagnostic completed; intentionally rolling back the whole plan before Room placement.",new {
                context,circuitCount=count,circuitsObserved=observed.Count,circuitsComplete=complete,circuits,circuitStatus=R.ClassifyCircuitEvidence(complete,circuits),
                unoccupiedAreaMatchCount=circuits.Count(c=>c.AreaWithinTolerance&&!c.Observation.Located),targetExistingRoomId=existing?.Id.Value,
                targetContainmentForUnoccupiedCircuitProven=false,roomCreationAttempted=false,requiresWholePlanRollback=true,
                limitation="Native representative is arbitrary; area match and its distance cannot prove containment or Room closure."});
        }
        catch(Exception ex)
        {
            return new BridgeException("room_native_topology_probe_unavailable","Native topology diagnostic incomplete; rolling back before Room placement.",new {
                context,circuitsComplete=false,roomCreationAttempted=false,requiresWholePlanRollback=true,exceptionType=ex.GetType().Name,reason=ex is BridgeException?ex.Message:null});
        }
    }
    internal static object Read(Document doc,JsonElement parameters,Func<R.Pin> getCurrent,CancellationToken cancellation)
    {
        try {return Inspect(doc,getCurrent,R.Parse(parameters),cancellation);}
        catch(ArgumentException e){throw new BridgeException("invalid_room_topology_request",e.Message);}
        catch(InvalidOperationException e){throw new BridgeException("room_topology_read_unavailable",e.Message);}
    }
    internal static object Inspect(Document doc,Func<R.Pin> getCurrent,R.Request req,CancellationToken cancellation=default)
    {
        ArgumentNullException.ThrowIfNull(doc);ArgumentNullException.ThrowIfNull(getCurrent);
        cancellation.ThrowIfCancellationRequested();var before=getCurrent();R.Validate(req,before);
        if(doc.IsFamilyDocument||doc.IsLinked||doc.IsModifiable)
            throw new InvalidOperationException("Unmodified project API context required; family, linked and open transaction contexts rejected.");
        var initialIsModified=doc.IsModified;
        var activeOption=ActiveOption(doc);
        if(doc.GetElement(new ElementId(req.LevelId)) is not Level level ||
           doc.GetElement(new ElementId(req.ViewId)) is not ViewPlan view || view.IsTemplate || view.ViewType!=ViewType.FloorPlan ||
           doc.GetElement(new ElementId(req.PhaseId)) is not Phase phase)
            throw new ArgumentException("Existing floor plan, level and phase required.");
        var viewPhase=view.get_Parameter(BuiltInParameter.VIEW_PHASE);
        if(viewPhase?.StorageType!=StorageType.ElementId||!viewPhase.HasValue||view.GenLevel is null)
            throw new InvalidOperationException("Native view phase or generated level unavailable.");
        R.RequireContext(level.Id.Value,view.GenLevel.Id.Value,phase.Id.Value,viewPhase.AsElementId().Value,req.ExpectedActiveOptionId,activeOption);
        var viewOption=Option(view);
        if(viewOption is not null && viewOption!=activeOption)
            throw new ArgumentException("Explicit view design option differs from active native topology context.");
        var optionVisibility=view.get_Parameter(BuiltInParameter.VIEWER_OPTION_VISIBILITY);
        var optionVisibilityRaw=optionVisibility?.StorageType switch
        {
            StorageType.ElementId=>optionVisibility.AsElementId().Value.ToString(System.Globalization.CultureInfo.InvariantCulture),
            StorageType.Integer=>optionVisibility.AsInteger().ToString(System.Globalization.CultureInfo.InvariantCulture),
            StorageType.String=>optionVisibility.AsString(),
            _=>null
        };
        var computation=level.get_Parameter(BuiltInParameter.LEVEL_ROOM_COMPUTATION_HEIGHT);
        if(computation?.StorageType!=StorageType.Double||!computation.HasValue)
            throw new InvalidOperationException("Native room computation height unavailable; no fallback assumption.");
        double planeZ=level.ProjectElevation+computation.AsDouble();
        if(!double.IsFinite(planeZ))throw new InvalidOperationException("Native computation plane is invalid.");
        var target=SamplePoint(req,level);
        var timer=Stopwatch.StartNew();
        var limitations=new List<string>
        {
            "PlanCircuit.GetPointInside is an arbitrary representative, not target containment or circuit boundary.",
            "No separator was created; absence of a current native circuit is not evidence of what would happen after adding a real opening separator.",
            "Wall location-line distance and bounding box crossing are diagnostic only; neither proves actual planar wall-face contact or Room closure.",
            "Selected view visibility parameter is reported raw; topology depends on the current document design-option context, not an inferred visibility override.",
            "Existing Room point queries sample a specific Z; no result at that height is not proof of all-Z enclosure."
        };
        var walls=new Dictionary<long,WallObservation>();
        foreach(var id in req.WallIds)
        {
            cancellation.ThrowIfCancellationRequested();
            if(doc.GetElement(new ElementId(id)) is not Wall w)throw new ArgumentException($"Reviewed wall {id} missing or not a native Wall.");
            var loc=w.Location as LocationCurve;Curve? c=loc?.Curve;
            var box=w.get_BoundingBox(null);
            var min=box is null?null:P(box.Min);var max=box is null?null:P(box.Max);
            walls[id]=new(w.Id.Value,w.LevelId.Value,Option(w),w.CreatedPhaseId.Value,w.DemolishedPhaseId.Value,w.GetPhaseStatus(phase.Id).ToString(),
                IntParam(w,BuiltInParameter.WALL_ATTR_ROOM_BOUNDING),IntParam(w,BuiltInParameter.WALL_KEY_REF_PARAM),
                loc is null?null:WallUtils.IsWallJoinAllowedAtEnd(w,0),loc is null?null:WallUtils.IsWallJoinAllowedAtEnd(w,1),
                Mm(w.Width),w.Flipped,c?.GetType().Name??"Unavailable",c?.IsBound==true?P(c.GetEndPoint(0)):null,c?.IsBound==true?P(c.GetEndPoint(1)):null,
                min,max,box is null?null:box.Min.Z<=planeZ&&box.Max.Z>=planeZ,w.LevelId==level.Id,Option(w) is null || Option(w)==activeOption);
        }
        var pairs=req.WallPairs.Select(pair=>
        {
            var first=walls[pair.FirstId];var second=walls[pair.SecondId];
            static R.P XY(Point3 p)=>new(p.XMm,p.YMm);
            double? gap=first.CurveType=="Line"&&second.CurveType=="Line"&&first.Start is Point3 a&&first.End is Point3 b&&second.Start is Point3 c&&second.End is Point3 d
                ?R.SegmentDistance(XY(a),XY(b),XY(c),XY(d)):null;
            return new {firstId=pair.FirstId,secondId=pair.SecondId,axisDistanceMm=gap,physicalFaceContactProven=false};
        }).ToArray();
        var topology=doc.get_PlanTopology(level,phase);
        if(topology is null||topology.Level.Id!=level.Id||topology.Phase.Id!=phase.Id)
            throw new InvalidOperationException("Native PlanTopology level/phase mismatch.");
        var observed=new List<R.CircuitObservation>();int expectedCount=topology.Circuits.Size;bool complete=true;
        foreach(PlanCircuit circuit in topology.Circuits)
        {
            cancellation.ThrowIfCancellationRequested();
            if(observed.Count>=R.MaxCircuits || timer.ElapsedMilliseconds>10000){complete=false;break;}
            R.P? representative=null;
            try{var point=circuit.GetPointInside();if(point is not null)representative=new R.P(Mm(point.U),Mm(point.V));}
            catch(Autodesk.Revit.Exceptions.InvalidOperationException){ }
            var area=M2(circuit.Area);
            if(!double.IsFinite(area)||area<0 || circuit.SideNum<0){complete=false;break;}
            observed.Add(new(observed.Count,area,circuit.SideNum,circuit.IsRoomLocated,representative));
        }
        if(observed.Count!=expectedCount)complete=false;
        if(!complete)limitations.Add("Native circuit enumeration exceeded the diagnostic budget or did not match native count; no negative conclusion permitted.");
        var summaries=R.Summarize(observed,req.Target,req.ExpectedAreaM2,req.AreaToleranceM2);
        var targetRoom=doc.GetRoomAtPoint(target,phase);
        var roomIds=req.RoomIds.Concat(targetRoom is null?Array.Empty<long>():new[]{targetRoom.Id.Value}).Distinct().ToArray();
        if(roomIds.Length>R.MaxRooms)throw new InvalidOperationException("Room inspection budget exceeded.");
        int budget=R.MaxBoundarySegments;var rooms=new List<RoomObservation>();
        foreach(long roomId in roomIds)
        {
            cancellation.ThrowIfCancellationRequested();
            if(doc.GetElement(new ElementId(roomId)) is not Room room)throw new ArgumentException($"Reviewed Room {roomId} missing or not a native Room.");
            var phaseParam=room.get_Parameter(BuiltInParameter.ROOM_PHASE);
            long? rp=phaseParam?.StorageType==StorageType.ElementId&&phaseParam.HasValue?phaseParam.AsElementId().Value:null;
            if(room.LevelId!=level.Id||rp!=phase.Id.Value||Option(room) is long ro&&ro!=activeOption)
            {
                rooms.Add(new(roomId,room.LevelId.Value,rp,Option(room),null,null,null,new(),new(),false,"Room context does not match selected level/phase/option; no boundary inference."));
                continue;
            }
            bool? inside=null; bool boundaryComplete=true;string? problem=null;
            if(room.Area>0)
            {
                try{inside=room.IsPointInRoom(target);}
                catch(Autodesk.Revit.Exceptions.InvalidOperationException){boundaryComplete=false;problem="Native containment unavailable.";}
            }
            else{boundaryComplete=false;problem="Existing Room has no positive native area.";}
            var finish=ReadRoomLoops(room,SpatialElementBoundaryLocation.Finish,ref budget,ref boundaryComplete,cancellation);
            var center=ReadRoomLoops(room,SpatialElementBoundaryLocation.Center,ref budget,ref boundaryComplete,cancellation);
            rooms.Add(new(roomId,room.LevelId.Value,rp,Option(room),M2(room.Area),M3(room.Volume),inside,finish,center,boundaryComplete,problem));
        }
        cancellation.ThrowIfCancellationRequested();var after=getCurrent();var finalIsModified=doc.IsModified;
        if(before!=after||doc.IsModifiable||initialIsModified!=finalIsModified||activeOption!=ActiveOption(doc))
            throw new InvalidOperationException("Read context changed; discard diagnostic.");
        return new {documentIdentity=before.Identity,documentRevision=before.Revision,readOnly=true,modelTransactionEntered=false,isModifiedUnchanged=true,modelWritesRequested=false,automaticSave=false,planCreated=false,targetContainmentForUnoccupiedCircuitProven=false,engineeringComplianceVerified=false,
            levelId=level.Id.Value,viewId=view.Id.Value,phaseId=phase.Id.Value,activeDesignOptionId=activeOption,viewDesignOptionId=viewOption,
            viewOptionVisibilityRaw=optionVisibilityRaw,projectElevationMm=Mm(level.ProjectElevation),computationHeightMm=Mm(computation.AsDouble()),
            computationPlaneZmm=Mm(planeZ),targetSample=P(target),expectedAreaM2=req.ExpectedAreaM2,areaToleranceM2=req.AreaToleranceM2,
            walls=walls.Values.ToArray(),pairs,circuitCount=expectedCount,circuitsObserved=observed.Count,circuitsComplete=complete,circuits=summaries,
            circuitStatus=R.ClassifyCircuitEvidence(complete,summaries),targetExistingRoomId=targetRoom?.Id.Value,rooms,
            allRequestedRoomBoundariesComplete=rooms.All(r=>r.Complete),elapsedMs=timer.ElapsedMilliseconds,limitations};
    }
    private static List<LoopObservation> ReadRoomLoops(Room room,SpatialElementBoundaryLocation location,ref int budget,ref bool complete,CancellationToken cancellation)
    {
        var result=new List<LoopObservation>();
        if(room.Area<=0){complete=false;return result;}
        using var options=new SpatialElementBoundaryOptions { SpatialElementBoundaryLocation=location };
        var loops=room.GetBoundarySegments(options);
        if(loops is null||loops.Count==0){complete=false;return result;}
        foreach(var loop in loops)
        {
            var segments=new List<SegmentObservation>();bool loopComplete=true;
            foreach(var s in loop)
            {
                cancellation.ThrowIfCancellationRequested();
                if(budget<=0){complete=false;loopComplete=false;break;}
                budget--;
                var curve=s.GetCurve();
                if(curve is null||!curve.IsBound){segments.Add(new(s.ElementId.Value,s.LinkElementId.Value,curve?.GetType().Name??"Unavailable",null,null,null));complete=false;loopComplete=false;continue;}
                segments.Add(new(s.ElementId.Value,s.LinkElementId.Value,curve.GetType().Name,P(curve.GetEndPoint(0)),P(curve.GetEndPoint(1)),Mm(curve.Length)));
            }
            result.Add(new(segments,loopComplete));
            if(budget<=0 && result.Count<loops.Count){complete=false;break;}
        }
        return result;
    }
}
