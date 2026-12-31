using System.Text.Json;
using Autodesk.Revit.DB;
namespace RevitAutoV27;
internal static class FloorProfileRepairService
{
    private static BridgeException Invalid(string s)=>FloorProfileRepairRules.Invalid(s);
    private static double Mm(double v)=>UnitUtils.ConvertToInternalUnits(v,UnitTypeId.Millimeters);
    private static OpeningPoint Pt(XYZ p)=>new(JsonDefaults.InternalToMm(p.X),JsonDefaults.InternalToMm(p.Y),JsonDefaults.InternalToMm(p.Z));
    private static (OpeningPoint A,OpeningPoint B) Edge(Curve c)=>c is Line&&c.IsBound?(Pt(c.GetEndPoint(0)),Pt(c.GetEndPoint(1))):throw Invalid("Only explicit straight bounded native sketch edges are supported.");
    private static XYZ Xyz(OpeningPoint p)=>new(Mm(p.X),Mm(p.Y),Mm(p.Z));
    private static Line LineFor((OpeningPoint A,OpeningPoint B) e)=>Line.CreateBound(Xyz(e.A),Xyz(e.B));
    private static double M3(double feet)=>UnitUtils.ConvertFromInternalUnits(feet,UnitTypeId.CubicMeters);
    private static double Area(Floor f)=>UnitUtils.ConvertFromInternalUnits(Param(f,BuiltInParameter.HOST_AREA_COMPUTED).AsDouble(),UnitTypeId.SquareMeters);
    private static Parameter Param(Element e,BuiltInParameter key)=>e.get_Parameter(key) is {HasValue:true} p?p:throw Invalid("Missing native parameter: "+key);
    private static string Pin(Element e)=>e.IsValidObject?e.UniqueId:throw Invalid("Element is invalid.");
    private static Element Get(Document d,long id,string unique)=>d.GetElement(new ElementId(id)) is Element e&&Pin(e)==unique?e:throw Invalid("Element identity mismatch.");
    private static Solid SolidOf(Element e)
    {
        var solids=new List<Solid>();
        void Walk(GeometryElement g){foreach(var o in g){if(o is GeometryInstance gi)Walk(gi.GetInstanceGeometry());else if(o is Solid s&&s.Volume>1e-10)solids.Add(s);}}
        using var geomOpts=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var geometry=e.get_Geometry(geomOpts)??throw Invalid("Native solid unavailable.");
        Walk(geometry);
        if(solids.Count!=1)throw Invalid("Repair requires a single independently measurable native solid for every floor and cutter.");
        return SolidUtils.CreateTransformed(solids[0],Transform.Identity);
    }
    private static double Intersect(Solid a,Solid b)=>M3(BooleanOperationsUtils.ExecuteBooleanOperation(a,b,BooleanOperationsType.Intersect).Volume);
    private static void SameSolid(Solid before,Solid after)
    {
        var a=M3(before.Volume);var b=M3(after.Volume);var c=Intersect(before,after);
        if(new[]{a,b,c}.Any(x=>!double.IsFinite(x))||Math.Abs(a-b)>FloorProfileRepairRules.VolumeToleranceM3||Math.Abs(a-c)>FloorProfileRepairRules.VolumeToleranceM3||Math.Abs(b-c)>FloorProfileRepairRules.VolumeToleranceM3)
            throw Invalid("Physical solid changed beyond the reviewed net-volume tolerance.");
    }
    private sealed record Witness(FloorProfileRepairRules.Target Request,ElementId SketchId,long TypeId,long LevelId,int Structural,double Offset,IReadOnlyDictionary<long,string> Dependencies,long[] Keep,long[] Retire,(OpeningPoint A,OpeningPoint B)[] Add,FloorProfileRepairRules.PreservedChain? PreserveChain,OpeningPoint[] ExpectedNativeProfile,IReadOnlyDictionary<long,(OpeningPoint A,OpeningPoint B)> AncillarySketchLines,long[] JoinIds,Solid Solid,double Area,double ReportedVolume);
    private static Sketch SketchOf(Floor floor)=>floor.Document.GetElement(floor.SketchId) is Sketch s&&s.OwnerId==floor.Id?s:throw Invalid("Floor has no native editable sketch.");
    private static List<(long Id,(OpeningPoint A,OpeningPoint B) Edge)> Lines(Document d,Sketch sketch,out IReadOnlyDictionary<long,(OpeningPoint A,OpeningPoint B)> ancillary)
    {
        if(sketch.Profile.Size!=1)throw Invalid("This repair only supports one explicit outer loop; holes/shape editing require a separate reviewed workflow.");
        var ids=sketch.GetAllElements();
        var curves=ids.Select(d.GetElement).ToArray();
        if(curves.Any(e=>e is not ModelCurve))throw Invalid("Constrained/reference-plane/dimension sketch requires manual review.");
        var list=curves.Cast<ModelCurve>().Select(c=>(c.Id.Value,Edge(c.GeometryCurve))).ToList();
        var profile=sketch.Profile.get_Item(0).Cast<Curve>().Select(Edge).ToArray();
        if(profile.Any(p=>list.Count(l=>FloorProfileRepairRules.EdgeMatches(l.Item2,p))!=1))throw Invalid("Native sketch curve ownership/profile mapping is ambiguous.");
        var boundary=list.Where(l=>profile.Any(p=>FloorProfileRepairRules.EdgeMatches(l.Item2,p))).ToList();
        if(boundary.Count!=profile.Length)throw Invalid("Native boundary edge mapping is not one-to-one.");
        // A floor sketch may also have an independent native span direction model line. Its
        // identity and exact geometry must survive; it is never a boundary edge or delete target.
        ancillary=list.Where(l=>!boundary.Any(b=>b.Item1==l.Item1)).ToDictionary(l=>l.Item1,l=>l.Item2);
        return boundary;
    }
    private static void RequireProfile(Sketch sketch,OpeningPoint[] expected)
    {
        if(sketch.Profile.Size!=1)throw Invalid("Native profile requires one boundary.");
        var actual=sketch.Profile.get_Item(0).Cast<Curve>().Select(Edge).ToArray();
        if(!OpeningRules.EdgesMatch(expected,actual,FloorProfileRepairRules.GeometryToleranceMm))throw Invalid("Native floor sketch boundary differs from reviewed absolute profile.");
    }
    private static Witness Capture(Document doc,FloorProfileRepairRules.Target t)
    {
        var floor=Get(doc,t.FloorId,t.UniqueId) as Floor??throw Invalid("Target is not a native floor.");
        if(floor.Pinned||floor.GroupId!=ElementId.InvalidElementId||floor.GetSlabShapeEditor().IsEnabled)throw Invalid("Pinned/grouped/shape-edited floor is not supported.");
        var s=SketchOf(floor);RequireProfile(s,t.Before);
        using(var probe=new SketchEditScope(doc,"Reviewed native sketch capability"))if(!probe.IsSketchEditingSupported(s.Id))throw Invalid("Native SketchEditScope does not support this floor.");
        var dependencies=floor.GetDependentElements(null).Select(i=>i.Value).Append(floor.Id.Value).Distinct().Order().ToArray();
        FloorProfileRepairRules.RequireExactSet(t.DependencyIds,dependencies,"Floor dependency preview");
        var dep=dependencies.ToDictionary(id=>id,id=>Pin(doc.GetElement(new ElementId(id))??throw Invalid("Missing dependency.")));
        // Reject physical hosted/dependent elements; preserve nonphysical derived IDs, and allow no unknown mutations.
        if(dependencies.Select(id=>doc.GetElement(new ElementId(id))).Any(e=>e is not Floor and not Sketch and not SketchPlane and not ModelCurve &&(e?.GetType()!=typeof(Element)||e.Category is not null)))
            throw Invalid("Physical hosted, dimensioned or unsupported dependency present; no automatic repair.");
        var lines=Lines(doc,s,out var ancillary);
        var after=FloorProfileRepairRules.Edges(t.After);
        var keep=lines.Where(l=>after.Any(a=>FloorProfileRepairRules.EdgeMatches(l.Edge,a))).Select(l=>l.Id).ToArray();
        var retire=lines.Select(l=>l.Id).Except(keep).ToArray();
        var add=after.Where(a=>!lines.Any(l=>FloorProfileRepairRules.EdgeMatches(l.Edge,a))).ToArray();
        if(retire.Length==0||add.Length==0)throw Invalid("No explicit changed boundary edge set.");
        if(retire.Any(id=>!dep.ContainsKey(id)))throw Invalid("Retired sketch edge is outside native dependencies.");
        var chain=FloorProfileRepairRules.TryPreserveChain(lines.Where(l=>retire.Contains(l.Id)).ToArray(),add);
        var nativeProfile=chain is null?t.After:FloorProfileRepairRules.ExpandBoundary(t.After,chain);
        if(chain is not null)
        {
            // Native SetGeometryCurve preserves all reviewed IDs for a replaceable straight chain.
            // No delete/create fallback is attempted if Revit rejects that in-place edit.
            foreach(var edge in chain.Replacements.Values)
                if(LineFor(edge).Length<doc.Application.ShortCurveTolerance)throw Invalid("Preserved subsegment shorter than native short-curve tolerance.");
            keep=lines.Select(l=>l.Id).ToArray();retire=[];add=[];
        }
        foreach(var c in t.Cutters)
        {
            var cutter=Get(doc,c.ElementId,c.UniqueId);
            if(cutter.Category?.BuiltInCategory!=BuiltInCategory.OST_StructuralFoundation||JoinGeometryUtils.AreElementsJoined(doc,cutter,floor))throw Invalid("Require an unjoined reviewed structural foundation cutter.");
        }
        return new(t,s.Id,floor.GetTypeId().Value,floor.LevelId.Value,Param(floor,BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger(),Param(floor,BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM).AsDouble(),dep,keep,retire,add,chain,nativeProfile,ancillary,JoinGeometryUtils.GetJoinedElements(doc,floor).Select(i=>i.Value).Order().ToArray(),SolidOf(floor),Area(floor),M3(Param(floor,BuiltInParameter.HOST_VOLUME_COMPUTED).AsDouble()));
    }
    public static object Preview(Document doc,JsonElement op)
    {
        var witnesses=FloorProfileRepairRules.Parse(op).Select(t=>Capture(doc,t)).ToArray();
        return new {targets=witnesses.Select(w=>new{floorId=w.Request.FloorId,sketchId=w.SketchId.Value,w.Keep,w.Retire,editingStrategy=w.PreserveChain is null?"retire_reviewed_edges":"preserve_all_curve_ids",preservedCurveReplacement=w.PreserveChain?.Replacements.Select(p=>new{elementId=p.Key,start=p.Value.A,end=p.Value.B}),nativeProfileVertexCount=w.ExpectedNativeProfile.Length,preservedAncillarySketchLineIds=w.AncillarySketchLines.Keys,newSketchEdges=w.Add.Select(e=>new{start=e.A,end=e.B}),nativeNetAreaM2=w.Area,nativeSolidVolumeM3=M3(w.Solid.Volume),w.ReportedVolume,dependencies=w.Dependencies,cutters=w.Request.Cutters,cutDirection="reviewed foundations cut existing floor"}),writesModel=false};
    }
    private static void RequirePreservedChain(Document doc,Sketch sketch,Witness w)
    {
        if(w.PreserveChain is null)return;
        foreach(var (id,expected) in w.PreserveChain.Replacements)
        {
            if(!sketch.GetAllElements().Any(e=>e.Value==id)||doc.GetElement(new ElementId(id)) is not ModelCurve c||
               !FloorProfileRepairRules.EdgeMatches(expected,Edge(c.GeometryCurve)))
                throw Invalid("A preserved boundary ModelCurve was removed, merged or moved outside its exact reviewed subsegment.");
        }
    }
    private static void RequireAncillary(Document doc,Sketch sketch,Witness w)
    {
        _=Lines(doc,sketch,out var current);
        FloorProfileRepairRules.RequireExactSet(w.AncillarySketchLines.Keys,current.Keys,"Ancillary sketch line IDs");
        foreach(var pair in w.AncillarySketchLines)
            if(!FloorProfileRepairRules.EdgeMatches(pair.Value,current[pair.Key]))throw Invalid("An independent ancillary sketch line changed.");
    }
    private static string WarningKey(FailureMessage f)=>f.GetFailureDefinitionId().Guid+"|"+string.Join(",",f.GetFailingElements().Select(id=>id.Value).Order())+"|"+string.Join(",",f.GetAdditionalElements().Select(id=>id.Value).Order());
    private static void Transaction(Document doc,string name,UnifiedFailureKernel failures,Action action)
    {
        using var transaction=new Transaction(doc,name);
        if(transaction.Start()!=TransactionStatus.Started)throw Invalid("Native transaction could not start.");
        try
        {
            transaction.SetFailureHandlingOptions(transaction.GetFailureHandlingOptions().SetFailuresPreprocessor(failures).SetClearAfterRollback(true).SetForcedModalHandling(true));
            action();
            if(transaction.Commit()!=TransactionStatus.Committed||failures.Rejected)throw Invalid("Native transaction reported warnings/errors or did not commit.");
        }
        catch {if(transaction.GetStatus()==TransactionStatus.Started)transaction.RollBack();throw;}
    }
    public static (long[] Changed,long[] Added,long[] Deleted,object Evidence) ApplyInGroup(Document doc,JsonElement op,CancellationToken cancellation)
    {
        // Caller owns outer TransactionGroup; never starts an ordinary transaction around SketchEditScope.
        var witnesses=FloorProfileRepairRules.Parse(op).Select(t=>Capture(doc,t)).ToArray();
        var cutters=witnesses.SelectMany(w=>w.Request.Cutters).DistinctBy(c=>c.ElementId).ToDictionary(c=>c.ElementId,c=>SolidOf(Get(doc,c.ElementId,c.UniqueId)));
        var previousWarnings=doc.GetWarnings().Select(WarningKey).ToHashSet(StringComparer.Ordinal);
        var added=new List<long>();var deleted=new List<long>();var evidence=new List<object>();
        foreach(var w in witnesses)
        {
            cancellation.ThrowIfCancellationRequested();var target=w.Request;
            var failures=new UnifiedFailureKernel(FailurePolicyMode.StrictZeroWarnings);
            using(var scope=new SketchEditScope(doc,"Reviewed floor boundary repair"))
            {
                try
                {
                    scope.Start(w.SketchId);
                    Transaction(doc,"Edit reviewed sketch edges",failures,()=>{
                        var sketch=(Sketch)doc.GetElement(w.SketchId);
                        if(w.PreserveChain is not null)
                        {
                            foreach(var (id,edge) in w.PreserveChain.Replacements)
                            {
                                cancellation.ThrowIfCancellationRequested();
                                if(!sketch.GetAllElements().Any(i=>i.Value==id)||doc.GetElement(new ElementId(id)) is not ModelCurve line||line.UniqueId!=w.Dependencies[id]||line.Pinned)
                                    throw Invalid("Preserved sketch curve is missing, pinned or changed.");
                                try{line.SetGeometryCurve(LineFor(edge),true);}
                                catch(Exception e){throw Invalid("Native SetGeometryCurve rejected preserved curve "+id+": "+e.Message);}
                            }
                        }
                        else
                        {
                            var actual=doc.Delete(w.Retire.Select(id=>new ElementId(id)).ToList()).Select(id=>id.Value).Order().ToArray();
                            FloorProfileRepairRules.RequireExactSet(w.Retire,actual,"Native sketch deletion");
                            deleted.AddRange(actual);
                            foreach(var e in w.Add){var line=LineFor(e);if(line.Length<doc.Application.ShortCurveTolerance)throw Invalid("New edge is shorter than native short-curve tolerance.");added.Add(doc.Create.NewModelCurve(line,sketch.SketchPlane).Id.Value);}
                        }
                        doc.Regenerate();
                    });
                    scope.Commit(failures);if(failures.Rejected||scope.IsActive)throw Invalid("Native sketch scope did not close warning-free.");
                }
                catch {if(scope.IsActive)scope.Cancel();throw;}
            }
            var floor=(Floor)Get(doc,target.FloorId,target.UniqueId);
            RequireProfile(SketchOf(floor),w.ExpectedNativeProfile);RequirePreservedChain(doc,SketchOf(floor),w);
            var uncut=SolidOf(floor);double overlap=0;
            // Union the cutter overlaps (never subtract an overlap twice).
            Solid? overlapSolid=null;
            foreach(var c in target.Cutters)
            {
                var intersection=BooleanOperationsUtils.ExecuteBooleanOperation(uncut,cutters[c.ElementId],BooleanOperationsType.Intersect);
                if(intersection.Volume<=1e-10)throw Invalid("Reviewed cutter has no native overlap to remove.");
                overlapSolid=overlapSolid is null?intersection:BooleanOperationsUtils.ExecuteBooleanOperation(overlapSolid,intersection,BooleanOperationsType.Union);
            }
            overlap=M3(overlapSolid!.Volume);
            Transaction(doc,"Reviewed foundation cuts floor",failures,()=>{
                foreach(var c in target.Cutters)
                {
                    var cutter=Get(doc,c.ElementId,c.UniqueId);
                    if(!JoinGeometryUtils.AreElementsJoined(doc,cutter,floor))JoinGeometryUtils.JoinGeometry(doc,cutter,floor);
                    if(!JoinGeometryUtils.IsCuttingElementInJoin(doc,cutter,floor))JoinGeometryUtils.SwitchJoinOrder(doc,cutter,floor);
                    if(!JoinGeometryUtils.IsCuttingElementInJoin(doc,cutter,floor))throw Invalid("Native cutter order was not retained.");
                }
                doc.Regenerate();
            });
            floor=(Floor)Get(doc,target.FloorId,target.UniqueId);RequireProfile(SketchOf(floor),w.ExpectedNativeProfile);RequirePreservedChain(doc,SketchOf(floor),w);RequireAncillary(doc,SketchOf(floor),w);
            if(floor.SketchId!=w.SketchId||floor.GetTypeId().Value!=w.TypeId||floor.LevelId.Value!=w.LevelId||
                Param(floor,BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger()!=w.Structural||Math.Abs(Param(floor,BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM).AsDouble()-w.Offset)>1e-10)
                throw Invalid("Native floor sketch/type/level/structural/offset identity changed.");
            var expectedDeps=w.Dependencies.Keys.Except(w.Retire).Concat(added.Where(id=>SketchOf(floor).GetAllElements().Any(e=>e.Value==id))).Order().ToArray();
            FloorProfileRepairRules.RequireExactSet(expectedDeps,floor.GetDependentElements(null).Select(id=>id.Value).Append(floor.Id.Value).Distinct(),"Preserved native floor dependencies");
            foreach(var dep in w.Dependencies.Where(d=>!w.Retire.Contains(d.Key)))_ = Get(doc,dep.Key,dep.Value);
            var net=SolidOf(floor);var area=Area(floor);var vol=M3(Param(floor,BuiltInParameter.HOST_VOLUME_COMPUTED).AsDouble());
            FloorProfileRepairRules.RequireQuantities(w.Area,area,M3(w.Solid.Volume),M3(net.Volume),M3(uncut.Volume),overlap);
            if(Math.Abs(vol-w.ReportedVolume)>FloorProfileRepairRules.VolumeToleranceM3)throw Invalid("Revit reported volume changed.");
            SameSolid(w.Solid,net);
            FloorProfileRepairRules.RequireExactSet(w.JoinIds.Concat(target.Cutters.Select(c=>c.ElementId)),JoinGeometryUtils.GetJoinedElements(doc,floor).Select(id=>id.Value),"Native joins");
            foreach(var c in target.Cutters)SameSolid(cutters[c.ElementId],SolidOf(Get(doc,c.ElementId,c.UniqueId)));
            foreach(var c in target.Cutters)if(!JoinGeometryUtils.IsCuttingElementInJoin(doc,Get(doc,c.ElementId,c.UniqueId),floor))throw Invalid("Cutter order changed after native transaction.");
            evidence.Add(new{floorId=target.FloorId,originalNetAreaM2=w.Area,netAreaM2=area,originalNetVolumeM3=M3(w.Solid.Volume),netVolumeM3=M3(net.Volume),grossBeforeJoinM3=M3(uncut.Volume),intersectionVolumeM3=overlap,reportedVolumeM3=vol,sketchIdentityPreserved=true});
        }
        // A later sketch/join in the same atomic batch must not invalidate a previously verified target.
        foreach(var w in witnesses)
        {
            var f=(Floor)Get(doc,w.Request.FloorId,w.Request.UniqueId);
            if(f.SketchId!=w.SketchId||f.GetTypeId().Value!=w.TypeId||f.LevelId.Value!=w.LevelId||
                Param(f,BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger()!=w.Structural||Math.Abs(Param(f,BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM).AsDouble()-w.Offset)>1e-10)
                throw Invalid("An earlier verified floor identity changed in the atomic group.");
            RequireProfile(SketchOf(f),w.ExpectedNativeProfile);RequirePreservedChain(doc,SketchOf(f),w);RequireAncillary(doc,SketchOf(f),w);SameSolid(w.Solid,SolidOf(f));
            if(Math.Abs(Area(f)-w.Area)>FloorProfileRepairRules.AreaToleranceM2||
                Math.Abs(M3(Param(f,BuiltInParameter.HOST_VOLUME_COMPUTED).AsDouble())-w.ReportedVolume)>FloorProfileRepairRules.VolumeToleranceM3)
                throw Invalid("An earlier verified floor quantity changed.");
            FloorProfileRepairRules.RequireExactSet(w.JoinIds.Concat(w.Request.Cutters.Select(c=>c.ElementId)),JoinGeometryUtils.GetJoinedElements(doc,f).Select(id=>id.Value),"Final native joins");
            var deps=w.Dependencies.Keys.Except(w.Retire).Concat(added.Where(id=>SketchOf(f).GetAllElements().Any(e=>e.Value==id)));
            FloorProfileRepairRules.RequireExactSet(deps,f.GetDependentElements(null).Select(id=>id.Value).Append(f.Id.Value).Distinct(),"Final native floor dependencies");
            foreach(var dep in w.Dependencies.Where(d=>!w.Retire.Contains(d.Key)))_ = Get(doc,dep.Key,dep.Value);
            foreach(var c in w.Request.Cutters)
            {
                var cutter=Get(doc,c.ElementId,c.UniqueId);SameSolid(cutters[c.ElementId],SolidOf(cutter));
                if(!JoinGeometryUtils.IsCuttingElementInJoin(doc,cutter,f))throw Invalid("Final cutter order changed.");
            }
        }
        var watched=witnesses.SelectMany(w=>w.Dependencies.Keys.Concat(w.Request.Cutters.Select(c=>c.ElementId))).Concat(added).ToHashSet();
        if(doc.GetWarnings().Any(w=>!previousWarnings.Contains(WarningKey(w))||w.GetFailingElements().Concat(w.GetAdditionalElements()).Any(i=>watched.Contains(i.Value))))throw Invalid("New or unresolved target native warning.");
        // Only floor, explicit cutters and known sketch-owned entities may change. The router checks
        // the complete native event receipt BEFORE it assimilates the enclosing TransactionGroup.
        var allowed=witnesses.SelectMany(w=>new[]{w.Request.FloorId,w.SketchId.Value}.Concat(w.Keep).Concat(w.Request.Cutters.Select(c=>c.ElementId))).Distinct().Order().ToArray();
        return (allowed,added.ToArray(),deleted.ToArray(),new{floorRepairs=evidence,netSolidsVerified=true,cutterSolidsVerified=true,unresolvedTargetWarnings=0});
    }
    // Separate destructive identity-replacement workflow. No SketchEditScope is used here:
    // the old floor survives until the new native physical net solid has been proved.
    private sealed record ReplaceWitness(FloorProfileRepairRules.ReplacementTarget Request,long TypeId,long LevelId,
        int Structural,double Offset,double? Span,ElementId CreatedPhase,ElementId DemolishedPhase,WorksetId Workset,
        IReadOnlyDictionary<long,FloorProfileRepairRules.WritableValue> WritableParameters,string NativeExportGuid,Solid Solid,double Area,double ReportedVolume,OwnershipGraph OldOwnership);
    private sealed record ParameterTransfer(IReadOnlyDictionary<long,FloorProfileRepairRules.WritableValue> Expected,object[] Evidence);
    private static string? ParamValue(Parameter p)=>p.StorageType switch
    {
        StorageType.Double=>p.AsDouble().ToString("R",System.Globalization.CultureInfo.InvariantCulture),
        StorageType.Integer=>p.AsInteger().ToString(System.Globalization.CultureInfo.InvariantCulture),
        StorageType.ElementId=>p.AsElementId().Value.ToString(System.Globalization.CultureInfo.InvariantCulture),
        StorageType.String=>p.AsString(),
        _=>throw Invalid("Unsupported writable instance parameter ID="+p.Id.Value)
    };
    private static FloorProfileRepairRules.WritableValue ReadWritable(Floor f,Parameter p)
    {
        if(p.Element.Id!=f.Id||p.IsReadOnly||p.StorageType is StorageType.None)
            throw Invalid("Cannot certify native writable instance parameter ID="+p.Id.Value);
        string? uid=null;
        if(p.HasValue&&p.StorageType==StorageType.ElementId&&p.AsElementId().Value>0)
            uid=f.Document.GetElement(p.AsElementId())?.UniqueId??throw Invalid("Unresolved positive element reference on parameter ID="+p.Id.Value);
        return new(p.Id.Value,p.Definition.Name,p.StorageType.ToString(),p.Definition.GetDataType().TypeId,p.IsShared?p.GUID.ToString():null,p.HasValue,p.HasValue?ParamValue(p):null,uid);
    }
    private static IReadOnlyDictionary<long,FloorProfileRepairRules.WritableValue> Writable(Floor f)=>f.Parameters.Cast<Parameter>()
        .Where(p=>!p.IsReadOnly).Select(p=>ReadWritable(f,p)).ToDictionary(p=>p.Id);
    private static string NativeExportGuid(Document doc,Element e)=>FloorProfileRepairRules.CompressExportGuid(ExportUtils.GetExportId(doc,e.Id));
    private static bool SafeCopy(Document doc,FloorProfileRepairRules.WritableValue old,Parameter p)
    {
        if(!old.HasValue||p.IsReadOnly||p.IsShared)return false;
        var bip=(BuiltInParameter)old.Id;
        // Only explicitly evidenced non-geometric built-ins may be changed; arbitrary custom
        // identities, constraints, formulas or writable metadata with unknown semantics fail closed.
        if(bip is BuiltInParameter.ALL_MODEL_MARK or BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS or BuiltInParameter.IFC_EXPORT_ELEMENT_AS or BuiltInParameter.IFC_EXPORT_PREDEFINEDTYPE)
            return p.StorageType==StorageType.String&&old.Raw is string value&&p.Set(value);
        if(bip is BuiltInParameter.WALL_ATTR_ROOM_BOUNDING or BuiltInParameter.IFC_EXPORT_ELEMENT)
            return p.StorageType==StorageType.Integer&&int.TryParse(old.Raw,System.Globalization.NumberStyles.Integer,System.Globalization.CultureInfo.InvariantCulture,out var intValue)&&p.Set(intValue);
        if(bip is BuiltInParameter.CLEAR_COVER_TOP or BuiltInParameter.CLEAR_COVER_BOTTOM or BuiltInParameter.CLEAR_COVER_OTHER or BuiltInParameter.ALL_MODEL_IMAGE)
        {
            if(p.StorageType!=StorageType.ElementId||!long.TryParse(old.Raw,out long id)||id<=0||old.ReferenceUniqueId is null)return false;
            var reference=doc.GetElement(new ElementId(id));
            if(reference is null||reference.UniqueId!=old.ReferenceUniqueId||
               (bip==BuiltInParameter.ALL_MODEL_IMAGE?reference is not ImageType:reference is not Autodesk.Revit.DB.Structure.RebarCoverType))return false;
            return p.Set(reference.Id);
        }
        return false;
    }
    private static void RequireWritable(Floor f,IReadOnlyDictionary<long,FloorProfileRepairRules.WritableValue> expected)
    {
        var actual=Writable(f);var differences=new List<string>();
        foreach(long id in expected.Keys.Union(actual.Keys).Order())
        {
            expected.TryGetValue(id,out var old);actual.TryGetValue(id,out var current);
            if(old is not null&&current is not null&&FloorProfileRepairRules.SameValue(old,current))continue;
            var hidden=f.Parameters.Cast<Parameter>().SingleOrDefault(p=>p.Id.Value==id);
            string? cause=current is null&&hidden?.IsReadOnly==true?"read_only_on_new_floor":null;
            differences.Add(FloorProfileRepairRules.ParameterDifference(old,current,cause));
        }
        if(differences.Count!=0)throw Invalid($"New native floor parameter conservation failed ({differences.Count} differences): "+string.Join("; ",differences.Take(20))+(differences.Count>20?"; further differences omitted":""));
    }
    private static ParameterTransfer TransferWritable(Document doc,Floor f,ReplaceWitness w)
    {
        var expected=w.WritableParameters.ToDictionary(p=>p.Key,p=>p.Value);var evidence=new List<object>();
        var initial=Writable(f);var differences=new List<string>();
        foreach(long id in expected.Keys.Union(initial.Keys).Order())
        {
            expected.TryGetValue(id,out var old);initial.TryGetValue(id,out var current);
            if(old is not null&&current is not null&&FloorProfileRepairRules.SameValue(old,current)&&(id!=(long)BuiltInParameter.IFC_GUID||!old.HasValue))continue;
            var p=f.Parameters.Cast<Parameter>().SingleOrDefault(x=>x.Id.Value==id);
            if(old is null||current is null||p is null||!FloorProfileRepairRules.SameDefinition(old,current))
            {
                differences.Add(FloorProfileRepairRules.ParameterDifference(old,current,p?.IsReadOnly==true?"read_only_on_new_floor":null));continue;
            }
            try
            {
                if(id==(long)BuiltInParameter.IFC_GUID)
                {
                    // Native exporter identity must independently prove the old value was generated,
                    // and any populated new value must already equal its own export identity.
                    string newNative=NativeExportGuid(doc,f);
                    if(old.Storage!="String"||!old.HasValue||old.Raw!=w.NativeExportGuid||
                       newNative==w.NativeExportGuid||current.HasValue&&!string.IsNullOrEmpty(current.Raw)&&current.Raw!=newNative)
                    {
                        differences.Add(FloorProfileRepairRules.ParameterDifference(old,current,"unverified_or_user_override_ifc_identity"));continue;
                    }
                    if((!current.HasValue||current.Raw!=newNative)&&!p.Set(newNative))
                        throw Invalid("Could not explicitly retain native generated new export GUID.");
                    var native=ReadWritable(f,p);
                    if(!native.HasValue||native.Raw!=newNative)throw Invalid("Native generated IFC GUID did not read back.");
                    expected[id]=native;evidence.Add(new{parameterId=id,kind="native_export_identity_replacement",oldIfcGuid=old.Raw,newIfcGuid=newNative,oldNativeExportGuid=w.NativeExportGuid,newNativeExportGuid=newNative});
                }
                else
                {
                    if(!SafeCopy(doc,old,p))
                    {
                        differences.Add(FloorProfileRepairRules.ParameterDifference(old,current,"not_proven_copyable"));continue;
                    }
                    var native=ReadWritable(f,p);
                    if(!FloorProfileRepairRules.SameValue(old,native))
                    {
                        differences.Add(FloorProfileRepairRules.ParameterDifference(old,native,"native_copy_readback_mismatch"));continue;
                    }
                    evidence.Add(new{parameterId=id,kind="proved_instance_parameter_copy",storageType=old.Storage,spec=old.Spec});
                }
            }
            catch(Exception ex){differences.Add(FloorProfileRepairRules.ParameterDifference(old,current,"native_transfer_rejected: "+ex.Message));}
        }
        if(differences.Count!=0)throw Invalid($"Replacement parameter transfer rejected ({differences.Count} differences): "+string.Join("; ",differences.Take(20))+(differences.Count>20?"; further differences omitted":""));
        doc.Regenerate();RequireWritable(f,expected);
        return new(expected,evidence.ToArray());
    }
    private static long[] DependenciesOf(Floor f)=>f.GetDependentElements(null).Select(i=>i.Value).Append(f.Id.Value).Distinct().Order().ToArray();
    private static void RequireClosedDeletionGraph(Document doc,Floor old,FloorProfileRepairRules.ReplacementTarget target)
    {
        var approved=target.ApprovedDeletionDependencies;
        FloorProfileRepairRules.RequireExactSet(approved.Keys,DependenciesOf(old),"Exact approved old floor dependency IDs");
        var sketch=SketchOf(old);var sketchOwned=sketch.GetAllElements().Select(i=>i.Value).ToHashSet();
        foreach(var (id,uid) in approved)
        {
            var e=Get(doc,id,uid);
            bool opaque=e.GetType()==typeof(Element)&&e.Category is null&&e.GetTypeId()==ElementId.InvalidElementId&&
                e.OwnerViewId==ElementId.InvalidElementId&&e.get_BoundingBox(null) is null&&!NativeCollector.HasGeometry(e);
            if(e.Id!=old.Id&&e.Id!=sketch.Id&&e.Id!=sketch.SketchPlane.Id&&!(e is ModelCurve&&sketchOwned.Contains(id))&&!opaque)
                throw Invalid("Old floor contains physical/annotation/unknown dependent outside the reviewed ownership types.");
            if(e.GetDependentElements(null).Any(child=>!approved.ContainsKey(child.Value)))
                throw Invalid("An approved dependency references a nonapproved downstream dependent.");
        }
        if(NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>().Any(f=>f.Host is Element host&&approved.ContainsKey(host.Id.Value)))||
           NativeCollector.Run(doc,_c => _c.OfClass(typeof(Opening)).Cast<Opening>().Any(o=>o.Host is Element host&&approved.ContainsKey(host.Id.Value)))||
           NativeCollector.Run(doc,_c => _c.OfClass(typeof(IndependentTag)).Cast<IndependentTag>().Any(t=>t.GetTaggedLocalElementIds().Any(id=>approved.ContainsKey(id.Value))))||
           NativeCollector.Run(doc,_c => _c.OfClass(typeof(Dimension)).Cast<Dimension>().Any(d=>d.References is not null&&d.References.Cast<Reference>().Any(r=>approved.ContainsKey(r.ElementId.Value)))))
            throw Invalid("Old floor or its dependency is referenced by a host, opening, tag or dimension.");
    }
    private static ReplaceWitness CaptureReplacement(Document doc,FloorProfileRepairRules.ReplacementTarget t)
    {
        var r=t.Repair;var floor=Get(doc,r.FloorId,r.UniqueId) as Floor??throw Invalid("Old identity is not a floor.");
        if(floor.Pinned||floor.GroupId!=ElementId.InvalidElementId||floor.DesignOption is not null||floor.AssemblyInstanceId!=ElementId.InvalidElementId||
           floor.GetSlabShapeEditor() is not {IsEnabled:false}||
           JoinGeometryUtils.GetJoinedElements(doc,floor).Count!=0)
            throw Invalid("Replacement only supports simple unjoined, ungrouped, unpinned floors in the main model.");
        RequireProfile(SketchOf(floor),r.Before);RequireClosedDeletionGraph(doc,floor,t);
        foreach(var c in r.Cutters)
        {
            var cutter=Get(doc,c.ElementId,c.UniqueId);
            if(cutter.Category?.BuiltInCategory!=BuiltInCategory.OST_StructuralFoundation)
                throw Invalid("Replacement requires explicit existing structural foundation cutter.");
        }
        int structural=Param(floor,BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger();
        return new(t,floor.GetTypeId().Value,floor.LevelId.Value,structural,Param(floor,BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM).AsDouble(),
            structural==1?floor.SpanDirectionAngle:null,floor.CreatedPhaseId,floor.DemolishedPhaseId,floor.WorksetId,Writable(floor),NativeExportGuid(doc,floor),
            SolidOf(floor),Area(floor),M3(Param(floor,BuiltInParameter.HOST_VOLUME_COMPUTED).AsDouble()),ObserveOwnership(doc,floor,t.Repair.Cutters.Select(c=>c.ElementId)));
    }
    public static object PreviewReplacement(Document doc,JsonElement op)
    {
        var witnessed=FloorProfileRepairRules.ParseReplacement(op).Select(t=>CaptureReplacement(doc,t)).ToArray();
        // Preflight the approved old structural role on the untouched document.
        var roles=new List<FloorProfileRepairRules.RootArtifactRole>();
        if(!FloorProfileRepairRules.IsReplacementDiagnostic(op))
        foreach(var w in witnessed)
        {
            var r=w.Request.Repair;
            var old=(Floor)Get(doc,r.FloorId,r.UniqueId);
            var matches=UnknownIds(doc,old).Select(id=>ReadRootArtifactRole(doc,old,id))
                .Where(FloorProfileRepairRules.IsExactStructuralRootArtifact).ToArray();
            if(matches.Length>1)throw Invalid("Ambiguous old structural roots in native preview.");
            roles.AddRange(matches);
        }
        var originalReverseScan=ProveNativeReverseOwnership(doc,roles,CancellationToken.None);
        return new {originalReverseScan,changesFloorIdentity=!FloorProfileRepairRules.IsReplacementDiagnostic(op),diagnosticOnly=FloorProfileRepairRules.IsReplacementDiagnostic(op),requiresExactApprovedPlanId=true,targets=witnessed.Select(w=>new{
            oldFloorId=w.Request.Repair.FloorId,oldUniqueId=w.Request.Repair.UniqueId,w.TypeId,w.LevelId,w.Structural,offsetMm=JsonDefaults.InternalToMm(w.Offset),
            approvedDeletionDependencies=w.Request.ApprovedDeletionDependencies.Select(p=>new{elementId=p.Key,uniqueId=p.Value,className=doc.GetElement(new ElementId(p.Key)).GetType().Name}),
            nativeNetAreaM2=w.Area,nativeNetVolumeM3=M3(w.Solid.Volume),w.ReportedVolume,writableParameterCount=w.WritableParameters.Count,oldNativeExportGuid=w.NativeExportGuid,oldIfcGuidIsNativeGenerated=w.WritableParameters.TryGetValue((long)BuiltInParameter.IFC_GUID,out var ifc)&&ifc.HasValue&&ifc.Raw==w.NativeExportGuid,
            correctedProfile=w.Request.Repair.After,cutters=w.Request.Repair.Cutters}),writesModel=false};
    }
    private static void RequireReplacementFloor(Document doc,Floor f,ReplaceWitness w,ParameterTransfer parameters)
    {
        if(f.GetTypeId().Value!=w.TypeId||f.LevelId.Value!=w.LevelId||Param(f,BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger()!=w.Structural||
           Math.Abs(Param(f,BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM).AsDouble()-w.Offset)>1e-10||
           f.CreatedPhaseId!=w.CreatedPhase||f.DemolishedPhaseId!=w.DemolishedPhase||f.WorksetId!=w.Workset||
           f.DesignOption is not null||f.GroupId!=ElementId.InvalidElementId||f.GetSlabShapeEditor() is not {IsEnabled:false}||
           w.Span is double span&&Math.Abs(Math.IEEERemainder(f.SpanDirectionAngle-span,2*Math.PI))>1e-8)
            throw Invalid("Replacement floor failed native type, level, offset, structure, phase, workset or span-direction proof.");
        RequireProfile(SketchOf(f),w.Request.Repair.After);RequireWritable(f,parameters.Expected);
    }
    // Diagnostic observation only: none of these descriptions authorizes an unknown ID.
    private static object GeometryDiagnosis(Element e)
    {
        object? bbox=null;string? bboxError=null;string? geometryError=null;var types=new List<string>();bool geometryNull=false,truncated=false;
        try
        {
            var b=e.get_BoundingBox(null);if(b is not null)bbox=new{min=Pt(b.Min),max=Pt(b.Max)};
        }
        catch(Exception ex){bboxError=ex.Message;}
        try
        {
            using var geomOpts=new Options{DetailLevel=ViewDetailLevel.Fine};
            using var geometry=e.get_Geometry(geomOpts);geometryNull=geometry is null;
            void Visit(GeometryElement g,int depth)
            {
                if(depth>8){truncated=true;return;}
                foreach(var item in g)
                {
                    if(types.Count>=128){truncated=true;return;}
                    types.Add(item.GetType().FullName??item.GetType().Name);
                    if(item is GeometryInstance gi)Visit(gi.GetInstanceGeometry(),depth+1);
                }
            }
            if(geometry is not null)Visit(geometry,0);
        }
        catch(Exception ex){geometryError=ex.Message;}
        return new{boundingBox=bbox,boundingBoxReadComplete=bboxError is null,boundingBoxError=bboxError,geometryNull,geometryObjectTypes=types,
            geometryReadComplete=geometryError is null&&!truncated,geometryError,geometryTypesTruncated=truncated};
    }
    private sealed record OwnershipRow(long Id,string? UniqueId,string? RuntimeType,long? CategoryId,string? CategoryName,long? OwnerViewId,long? LevelId,long? TypeId,
        string Role,long? HostId,long? AssociatedSketchPlaneId,long? SketchOwnerId,long[] ChildIds,bool ChildIdsComplete,string? ChildError,object? Geometry);
    private sealed record OwnershipGraph(long FloorId,long SketchId,long SketchPlaneId,long[] NativeSketchOwnedIds,long[] DependencyIds,bool Truncated,OwnershipRow[] Rows,
        object[] UnknownRows,bool ExclusiveExternalOwnershipProved);
    private static OwnershipGraph ObserveOwnership(Document doc,Floor floor,IEnumerable<long> reviewedOutsideRoots)
    {
        var sketch=SketchOf(floor);var owned=sketch.GetAllElements().Select(i=>i.Value).Distinct().Order().ToArray();var all=DependenciesOf(floor);
        bool truncated=all.Length>256||owned.Length>256;var limit=all.Take(256).ToArray();var rows=new List<OwnershipRow>();
        foreach(long id in limit)
        {
            var e=doc.GetElement(new ElementId(id));
            if(e is null){rows.Add(new(id,null,null,null,null,null,null,null,"missing",null,null,null,[],false,"unreadable native element",null));continue;}
            var role=e.Id==floor.Id?"floor_root":e.Id==sketch.Id?"sketch_root":e.Id==sketch.SketchPlane.Id?"sketch_plane":e is ModelCurve&&owned.Contains(id)?"sketch_model_curve":"unknown_not_authorized";
            long[] children=[];bool complete=true;string? childError=null;
            try{var raw=e.GetDependentElements(null).Select(x=>x.Value).Distinct().Order().ToArray();children=raw.Take(256).ToArray();complete=raw.Length==children.Length;}catch(Exception ex){complete=false;childError=ex.Message;}
            long? host=e is FamilyInstance instance?instance.Host?.Id.Value:e is Opening opening?opening.Host?.Id.Value:null;
            long? plane=e is ModelCurve curve?curve.SketchPlane.Id.Value:null;
            long? owner=e is Sketch childSketch?childSketch.OwnerId.Value:null;
            rows.Add(new(id,e.UniqueId,e.GetType().FullName,e.Category?.Id.Value,e.Category?.Name,e.OwnerViewId.Value,e.LevelId.Value,e.GetTypeId().Value,role,host,plane,owner,children,complete,childError,
                role=="unknown_not_authorized"?GeometryDiagnosis(e):null));
        }
        var unknown=new List<object>();
        foreach(var row in rows.Where(r=>r.Role is "unknown_not_authorized" or "missing"))
        {
            var roots=new List<long>();var unreadable=new List<long>();
            foreach(long id in reviewedOutsideRoots.Distinct().Take(512))
            {
                if(all.Contains(id))continue;
                try{var e=doc.GetElement(new ElementId(id));if(e is null)unreadable.Add(id);else if(e.GetDependentElements(null).Any(c=>c.Value==row.Id))roots.Add(id);}
                catch{unreadable.Add(id);}
            }
            unknown.Add(new{row,logicalMembershipReportedByIds=rows.Where(p=>p.ChildIds.Contains(row.Id)).Select(p=>p.Id).ToArray(),
                externalChildIds=row.ChildIds.Except(all).ToArray(),reviewedOutsideRootsReportingMembership=roots,unreadableReviewedOutsideRoots=unreadable,
                diagnosticClassification="unverified_native_dependency",authorizationGranted=false});
        }
        // GetDependentElements describes logical dependencies (not a guaranteed direct edge).
        // The reverse memberships are restricted to reviewed old/other floor/cutter roots;
        // absence here cannot prove absence of every external reference in the document.
        return new(floor.Id.Value,sketch.Id.Value,sketch.SketchPlane.Id.Value,owned.Take(256).ToArray(),limit,truncated,rows.ToArray(),unknown.ToArray(),false);
    }
    private sealed record NativeDependencyScan(int CollectedRoots,int ScannedElements,long LogicalEdges,int ElapsedMs);
    private sealed record RootArtifactPair(FloorProfileRepairRules.RootArtifactRole Old,FloorProfileRepairRules.RootArtifactRole New,NativeDependencyScan? BeforeDeletionScan=null);
    private static long[] UnknownIds(Document doc,Floor floor)
    {
        var s=SketchOf(floor);var owned=s.GetAllElements().Select(id=>id.Value).ToHashSet();
        return DependenciesOf(floor).Where(id=>id!=floor.Id.Value&&id!=s.Id.Value&&id!=s.SketchPlane.Id.Value&&
            !(doc.GetElement(new ElementId(id)) is ModelCurve&&owned.Contains(id))).ToArray();
    }
    private static FloorProfileRepairRules.RootArtifactRole ReadRootArtifactRole(Document doc,Floor floor,long id)
    {
        var sketch=SketchOf(floor);var e=doc.GetElement(new ElementId(id))??throw Invalid("Root artifact disappeared.");
        var deps=DependenciesOf(floor);
        var parents=deps.Where(parent=>(doc.GetElement(new ElementId(parent))??throw Invalid("Root artifact graph has unreadable member."))
            .GetDependentElements(null).Any(child=>child.Value==id)).Order().ToArray();
        bool nonPhysical=e.GetType()==typeof(Element)&&e.Category is null&&e.OwnerViewId==ElementId.InvalidElementId&&
            e.LevelId==ElementId.InvalidElementId&&e.GetTypeId()==ElementId.InvalidElementId&&e.GroupId==ElementId.InvalidElementId&&
            e.AssemblyInstanceId==ElementId.InvalidElementId&&e.DesignOption is null&&
            e.get_BoundingBox(null) is null&&!NativeCollector.HasGeometry(e);
        return new(id,Pin(e),floor.Id.Value,sketch.Id.Value,sketch.SketchPlane.Id.Value,
            Param(floor,BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL).AsInteger()==1,e.GetType().FullName??e.GetType().Name,
            nonPhysical,e.GetDependentElements(null).Select(c=>c.Value).Order().ToArray(),parents,true);
    }
    private static RootArtifactPair? PrepareRootArtifact(Document doc,Floor old,Floor floor,ReplaceWitness witness)
    {
        var unknown=UnknownIds(doc,floor);if(unknown.Length==0)return null;
        if(unknown.Length!=1)throw Invalid("More than one unidentified new floor dependency; no unique structural-root role.");
        var current=ReadRootArtifactRole(doc,floor,unknown[0]);
        var oldRoles=UnknownIds(doc,old).Select(id=>ReadRootArtifactRole(doc,old,id)).ToArray();
        if(!FloorProfileRepairRules.IsUniqueApprovedRootCounterpart(oldRoles,current,witness.Request.ApprovedDeletionDependencies))
            throw new BridgeException("floor_profile_repair_blocked","Unidentified dependency has no unique approved structural-root counterpart.",new{oldRoles,newRole=current,authorizationGranted=false});
        var counterpart=oldRoles.Single(FloorProfileRepairRules.IsExactStructuralRootArtifact);
        return new(counterpart,current);
    }
    private static void RequireSameRootArtifact(Document doc,Floor floor,FloorProfileRepairRules.RootArtifactRole expected,bool requireOnlyUnknown=true)
    {
        var ids=UnknownIds(doc,floor);
        if(requireOnlyUnknown)FloorProfileRepairRules.RequireExactSet([expected.Id],ids,"Unique structural-root artifact");
        else if(!ids.Contains(expected.Id))throw Invalid("Approved old structural-root counterpart disappeared.");
        var actual=ReadRootArtifactRole(doc,floor,expected.Id);
        if(!FloorProfileRepairRules.IsExactStructuralRootArtifact(actual)||actual.UniqueId!=expected.UniqueId||actual.FloorId!=expected.FloorId||
           actual.SketchId!=expected.SketchId||actual.PlaneId!=expected.PlaneId)
            throw Invalid("Native structural-root artifact identity or exact role changed.");
    }
    private static NativeDependencyScan ProveNativeReverseOwnership(Document doc,IReadOnlyList<FloorProfileRepairRules.RootArtifactRole> roles,CancellationToken cancellation)
    {
        if(roles.Count==0)return new(0,0,0,0);
        const int maxElements=120000,maxEdges=5000000,maxMs=45000;
        var clock=System.Diagnostics.Stopwatch.StartNew();
        void Budget(int elements,long edges)
        {
            cancellation.ThrowIfCancellationRequested();
            if(elements>maxElements||edges>maxEdges||clock.ElapsedMilliseconds>maxMs)
                throw Invalid("Complete native reverse dependency inventory exceeded its safety budget; no partial proof accepted.");
        }
        var expected=roles.ToDictionary(r=>r.Id,r=>new HashSet<long>{r.Id,r.FloorId,r.SketchId,r.PlaneId});
        var actual=roles.ToDictionary(r=>r.Id,_=>new HashSet<long>());
        var targetIds=expected.Keys.ToHashSet();
        // Native API enumerates all element instances and types. Expand each logical child
        // closure as well, including internally exposed objects omitted from a category filter.
        var instances=NativeCollector.Run(doc,_c => _c.WhereElementIsNotElementType().ToElementIds().Select(i=>i.Value).ToArray());
        var types=NativeCollector.Run(doc,_c => _c.WhereElementIsElementType().ToElementIds().Select(i=>i.Value).ToArray());
        var roots=instances.Concat(types).Distinct().ToArray();
        string? zeroUid=null;
        BridgeException BadEdge(Element? parent,long? child,string reason)=>new("floor_profile_repair_blocked",
            $"Invalid native dependency parent={parent?.Id.Value.ToString()??"root"}, child={child?.ToString()??"null"}: {reason}",
            new{parentId=parent?.Id.Value,parentUniqueId=parent?.UniqueId,parentClass=parent?.GetType().FullName,
                childId=child,reason,authorizationGranted=false});
        // A zero id needs its own native instance root, independent of role seeds and child edges.
        foreach(long root in roots)if(root<0)throw BadEdge(null,root,"negative native root");
        if(roots.Contains(0L))
        {
            try
            {
                if(instances.Count(id=>id==0)!=1||types.Contains(0L))
                    throw BadEdge(null,0,"ambiguous or non-instance zero root");
                if(doc.GetElement(new ElementId(0L)) is not Phase {IsValidObject:true} phase||
                   phase.Id.Value!=0||string.IsNullOrWhiteSpace(phase.UniqueId))
                    throw BadEdge(null,0,"zero root is not a readable native phase");
                string uid=phase.UniqueId;
                if(doc.GetElement(uid) is not Phase {IsValidObject:true} reverse||reverse.Id.Value!=0||reverse.UniqueId!=uid)
                    throw BadEdge(null,0,"zero phase UID round trip failed");
                int matches=0;
                foreach(Phase p in doc.Phases)
                {
                    if(p is null||!p.IsValidObject||string.IsNullOrWhiteSpace(p.UniqueId))
                        throw BadEdge(null,0,"unreadable phase inventory");
                    if(p.Id.Value!=0&&p.UniqueId!=uid)continue;
                    if(p.Id.Value!=0||p.UniqueId!=uid)throw BadEdge(null,0,"conflicting phase identity");
                    matches++;
                }
                if(matches!=1)throw BadEdge(null,0,"missing or ambiguous zero phase");
                zeroUid=uid;
            }
            catch(Exception ex)when(ex is not BridgeException and not OperationCanceledException)
            {throw BadEdge(null,0,"native phase lookup failed: "+ex.GetType().Name);}
        }
        var seen=roots.ToHashSet();
        foreach(var role in roles)foreach(long id in expected[role.Id])
            if(!seen.Contains(id))seen.Add(id);
        Budget(seen.Count,0);var queue=new Queue<long>(seen);long edges=0;int scanned=0;
        while(queue.Count>0)
        {
            Budget(seen.Count,edges);
            var id=queue.Dequeue();var e=doc.GetElement(new ElementId(id));
            if(e is null||!e.IsValidObject||e.Id.Value!=id)throw BadEdge(null,id,"unreadable or mismatched element in native closure");
            if(id==0&&(zeroUid is null||e is not Phase||e.UniqueId!=zeroUid))
                throw BadEdge(null,0,"unproven or changed zero phase at traversal");
            scanned++;
            var children=e.GetDependentElements(null);
            edges+=children.Count;Budget(seen.Count,edges);
            foreach(var child in children)
            {
                if(child is null)throw BadEdge(e,null,"null child");
                long c=child.Value;
                if(c<0||c==0&&zeroUid is null)throw BadEdge(e,c,"negative child or unproven zero phase");
                if(targetIds.Contains(c))
                {
                    if(!expected[c].Contains(id))
                        throw Invalid($"Structural-root artifact {c} also belongs to external logical parent {id}.");
                    actual[c].Add(id);
                }
                if(seen.Add(c)){queue.Enqueue(c);Budget(seen.Count,edges);}
            }
            // Explicit host/annotation relationships are checked independently of the logical
            // dependency API; these can never provide a permissible physical/annotation parent.
            if(e is FamilyInstance inst&&inst.Host is Element h&&targetIds.Contains(h.Id.Value)||
               e is Opening opening&&opening.Host is Element oh&&targetIds.Contains(oh.Id.Value)||
               e is IndependentTag tag&&tag.GetTaggedLocalElementIds().Any(t=>targetIds.Contains(t.Value))||
               e is Dimension dim&&dim.References is not null&&dim.References.Cast<Reference>().Any(r=>targetIds.Contains(r.ElementId.Value))||
               e is ModelCurve line&&targetIds.Contains(line.SketchPlane.Id.Value)||
               e is Sketch sketch&&targetIds.Contains(sketch.OwnerId.Value))
                throw Invalid("Explicit physical/sketch/annotation reference to structural-root artifact.");
        }
        Budget(seen.Count,edges);
        foreach(var r in roles)FloorProfileRepairRules.RequireExactSet(expected[r.Id],actual[r.Id],"Full native reverse logical parent set");
        if(scanned!=seen.Count)throw Invalid("Incomplete native inventory closure.");
        return new(roots.Length,scanned,edges,(int)clock.ElapsedMilliseconds);
    }
    private static RootArtifactPair? ProveRootArtifactBeforeDeletion(Document doc,Floor old,Floor floor,RootArtifactPair? pair,ReplaceWitness witness,CancellationToken cancellation)
    {
        if(pair is null)return null;
        RequireSameRootArtifact(doc,old,pair.Old,requireOnlyUnknown:false); // old edge-related approved dependents are not generalized.
        RequireSameRootArtifact(doc,floor,pair.New);
        var oldRoles=UnknownIds(doc,old).Select(id=>ReadRootArtifactRole(doc,old,id)).ToArray();
        if(!FloorProfileRepairRules.IsUniqueApprovedRootCounterpart(oldRoles,pair.New,witness.Request.ApprovedDeletionDependencies)||
           oldRoles.Single(FloorProfileRepairRules.IsExactStructuralRootArtifact).Id!=pair.Old.Id)
            throw Invalid("Unique approved old structural-root counterpart no longer matches.");
        var proof=ProveNativeReverseOwnership(doc,[pair.Old,pair.New],cancellation);
        return pair with {BeforeDeletionScan=proof};
    }
    private static (long[] All,long[] RequiredNew) NewOwnership(Document doc,Floor floor,ReplaceWitness witness,RootArtifactPair? provedArtifact)
    {
        var s=SketchOf(floor);var owned=s.GetAllElements().Select(id=>id.Value).ToArray();var all=DependenciesOf(floor);
        foreach(var id in all)
        {
            var e=doc.GetElement(new ElementId(id))??throw Invalid("New floor has an unreadable dependent.");
            bool provedRoot=provedArtifact is {BeforeDeletionScan:not null}&&id==provedArtifact.New.Id&&e.UniqueId==provedArtifact.New.UniqueId;
            if(e.Id!=floor.Id&&e.Id!=s.Id&&e.Id!=s.SketchPlane.Id&&!(e is ModelCurve&&owned.Contains(id))&&!provedRoot)
                throw new BridgeException("floor_profile_repair_blocked","New floor created an unknown/physical dependent, not an identified native sketch entity.",new{oldOwnership=witness.OldOwnership,newOwnership=ObserveOwnership(doc,floor,witness.Request.ApprovedDeletionDependencies.Keys.Concat(witness.Request.Repair.Cutters.Select(c=>c.ElementId))),unknownDependencyId=id,authorizationGranted=false});
        }
        var required=owned.Append(s.Id.Value).Append(floor.Id.Value).Concat(provedArtifact is null?Array.Empty<long>():[provedArtifact.New.Id]).Distinct().ToArray();
        if(required.Any(id=>!all.Contains(id)))throw Invalid("New native sketch ownership not certified by dependency graph.");
        return (all,required);
    }
    private sealed record ReplacementResult(ReplaceWitness Old,Floor New,Solid Gross,double Overlap,long[] NewDeps,long[] RequiredNew,ParameterTransfer Parameters,RootArtifactPair? Artifact);
    internal static (long[] AllowedModified,long[] AllowedAdded,long[] RequiredAdded,long[] Deleted,long[] CreatedFloorIds,object Evidence) ReplaceInGroup(Document doc,JsonElement op,CancellationToken cancellation)
    {
        var witnesses=FloorProfileRepairRules.ParseReplacement(op).Select(t=>CaptureReplacement(doc,t)).ToArray();
        static string[] CutterValues(Element e)=>e.Parameters.Cast<Parameter>()
            .Select(p=>JsonSerializer.Serialize(new{Id=p.Id.Value,p.StorageType,p.HasValue,Value=p.HasValue?ParamValue(p):null}))
            .Order(StringComparer.Ordinal).ToArray();
        var cutterState=witnesses.SelectMany(w=>w.Request.Repair.Cutters).DistinctBy(c=>c.ElementId).ToDictionary(c=>c.ElementId,c=>{
            var e=Get(doc,c.ElementId,c.UniqueId);
            return (Values:CutterValues(e),Joins:JoinGeometryUtils.GetJoinedElements(doc,e).Select(i=>i.Value).ToArray(),
                Basis:e is FamilyInstance fi?fi.GetTransform():null);
        });
        var cutters=witnesses.SelectMany(w=>w.Request.Repair.Cutters).DistinctBy(c=>c.ElementId).ToDictionary(c=>c.ElementId,c=>SolidOf(Get(doc,c.ElementId,c.UniqueId)));
        var previous=doc.GetWarnings().Select(WarningKey).ToHashSet(StringComparer.Ordinal);
        var results=new List<ReplacementResult>();var deleted=new List<long>();var failures=new UnifiedFailureKernel(FailurePolicyMode.StrictZeroWarnings);
        bool diagnostic=FloorProfileRepairRules.IsReplacementDiagnostic(op);var observations=new List<object>();
        var outsideRoots=witnesses.SelectMany(w=>w.Request.ApprovedDeletionDependencies.Keys.Concat(w.Request.Repair.Cutters.Select(c=>c.ElementId))).Distinct().ToArray();
        // Both old and new overlap only inside ONE uncommitted native Transaction.
        Transaction(doc,"Prove replacement before deleting old floor",failures,()=>{
            foreach(var w in witnesses)
            {
                cancellation.ThrowIfCancellationRequested();var r=w.Request.Repair;
                using var probe=diagnostic?new SubTransaction(doc):null;
                if(diagnostic&&probe!.Start()!=TransactionStatus.Started)throw Invalid("Could not start rollback-only diagnostic subtransaction.");
                OwnershipGraph? beforeJoin=null;
                try
                {
                var old=(Floor)Get(doc,r.FloorId,r.UniqueId);
                var loop=new CurveLoop();foreach(var e in FloorProfileRepairRules.Edges(r.After))loop.Append(LineFor(e));
                if(!BoundaryValidation.IsValidHorizontalBoundary([loop]))throw Invalid("Native replacement profile invalid.");
                var f=Floor.Create(doc,[loop],new ElementId(w.TypeId),new ElementId(w.LevelId),w.Structural==1,null,0);
                var offset=Param(f,BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM);
                if(Math.Abs(offset.AsDouble()-w.Offset)>1e-10&&(offset.IsReadOnly||!offset.Set(w.Offset)))throw Invalid("Could not preserve old floor offset.");
                if(f.CreatedPhaseId!=w.CreatedPhase)f.CreatedPhaseId=w.CreatedPhase;
                if(f.DemolishedPhaseId!=w.DemolishedPhase)f.DemolishedPhaseId=w.DemolishedPhase;
                if(f.WorksetId!=w.Workset)
                {
                    var p=Param(f,BuiltInParameter.ELEM_PARTITION_PARAM);
                    if(p.IsReadOnly||!p.Set(w.Workset.IntegerValue))throw Invalid("Could not preserve original workset.");
                }
                if(w.Span is double span&&Math.Abs(Math.IEEERemainder(f.SpanDirectionAngle-span,2*Math.PI))>1e-8)f.SpanDirectionAngle=span;
                doc.Regenerate();var parameters=TransferWritable(doc,f,w);
                if(JoinGeometryUtils.GetJoinedElements(doc,f).Count!=0||JoinGeometryUtils.GetJoinedElements(doc,old).Count!=0)
                    throw Invalid("Unexpected auto-join before gross replacement geometry could be independently measured.");
                if(diagnostic)beforeJoin=ObserveOwnership(doc,f,outsideRoots);
                var preparedRoot=diagnostic?null:PrepareRootArtifact(doc,old,f,w);
                var gross=SolidOf(f);Solid? intersectionUnion=null;
                foreach(var c in r.Cutters)
                {
                    var intersection=BooleanOperationsUtils.ExecuteBooleanOperation(gross,cutters[c.ElementId],BooleanOperationsType.Intersect);
                    if(intersection.Volume<=1e-10)throw Invalid("No native overlap with the reviewed cutter.");
                    intersectionUnion=intersectionUnion is null?intersection:BooleanOperationsUtils.ExecuteBooleanOperation(intersectionUnion,intersection,BooleanOperationsType.Union);
                }
                double overlap=M3(intersectionUnion!.Volume);
                foreach(var c in r.Cutters)
                {
                    var cutter=Get(doc,c.ElementId,c.UniqueId);
                    JoinGeometryUtils.JoinGeometry(doc,cutter,f);
                    if(!JoinGeometryUtils.IsCuttingElementInJoin(doc,cutter,f))JoinGeometryUtils.SwitchJoinOrder(doc,cutter,f);
                    if(!JoinGeometryUtils.IsCuttingElementInJoin(doc,cutter,f))throw Invalid("Native cutter direction differs.");
                }
                doc.Regenerate();RequireReplacementFloor(doc,f,w,parameters);
                var net=SolidOf(f);
                FloorProfileRepairRules.RequireQuantities(w.Area,Area(f),M3(w.Solid.Volume),M3(net.Volume),M3(gross.Volume),overlap);
                SameSolid(w.Solid,net);SameSolid(w.Solid,SolidOf(old));
                if(Math.Abs(M3(Param(f,BuiltInParameter.HOST_VOLUME_COMPUTED).AsDouble())-w.ReportedVolume)>FloorProfileRepairRules.VolumeToleranceM3)
                    throw Invalid("Replacement reported volume differs.");
                foreach(var c in r.Cutters)SameSolid(cutters[c.ElementId],SolidOf(Get(doc,c.ElementId,c.UniqueId)));
                if(diagnostic)
                {
                    var afterJoin=ObserveOwnership(doc,f,outsideRoots);
                    observations.Add(new{oldFloorId=r.FloorId,physicalNetAndParameterGatesPassed=true,previousApprovedOwnership=w.OldOwnership,
                        newBeforeJoin=beforeJoin,newAfterJoin=afterJoin,unknownAuthorizationGranted=false,
                        oldFloorStillPresent=doc.GetElement(old.Id) is Floor});
                    if(probe!.RollBack()!=TransactionStatus.RolledBack)throw Invalid("Diagnostic subtransaction did not roll back.");
                    continue;
                }
                var provedRoot=ProveRootArtifactBeforeDeletion(doc,old,f,preparedRoot,w,cancellation);
                var newOwnership=NewOwnership(doc,f,w,provedRoot);
                if(newOwnership.All.Intersect(w.Request.ApprovedDeletionDependencies.Keys).Any())throw Invalid("New floor is dependent on an old identity scheduled for deletion.");
                cancellation.ThrowIfCancellationRequested();
                // Deletion is only reached after identity/geometry/net quantity/cutter checks above.
                RequireWritable(old,w.WritableParameters);RequireClosedDeletionGraph(doc,old,w.Request);
                var gone=doc.Delete(old.Id).Select(i=>i.Value).ToArray();
                FloorProfileRepairRules.RequireExactSet(w.Request.ApprovedDeletionDependencies.Keys,gone,"Native old floor cascade deletion");
                deleted.AddRange(gone);doc.Regenerate();
                results.Add(new(w,f,gross,overlap,newOwnership.All,newOwnership.RequiredNew,parameters,provedRoot));
                }
                catch(Exception ex) when(diagnostic)
                {
                    if(probe!.GetStatus()==TransactionStatus.Started&&probe.RollBack()!=TransactionStatus.RolledBack)throw;
                    if(probe.GetStatus()!=TransactionStatus.RolledBack)throw;
                    if(ex is OperationCanceledException)throw;
                    observations.Add(new{oldFloorId=r.FloorId,physicalNetAndParameterGatesPassed=false,previousApprovedOwnership=w.OldOwnership,
                        newBeforeJoin=beforeJoin,code=(ex as BridgeException)?.Code,message=ex.Message,causeDetails=(ex as BridgeException)?.Details,unknownAuthorizationGranted=false});
                }
            }
            if(diagnostic)
                throw new BridgeException("floor_replacement_diagnostic_rolled_back","Rollback-only native ownership probe completed; no old floor deletion or replacement can be committed.",new{diagnosticOnly=true,observations,unknownAuthorizationGranted=false});
        });
        foreach(var result in results)
        {
            var w=result.Old;var f=result.New;var r=w.Request.Repair;
            if(w.Request.ApprovedDeletionDependencies.Keys.Any(id=>doc.GetElement(new ElementId(id)) is not null))throw Invalid("An old approved identity survived deletion.");
            RequireReplacementFloor(doc,f,w,result.Parameters);var net=SolidOf(f);SameSolid(w.Solid,net);
            FloorProfileRepairRules.RequireQuantities(w.Area,Area(f),M3(w.Solid.Volume),M3(net.Volume),M3(result.Gross.Volume),result.Overlap);
            if(Math.Abs(M3(Param(f,BuiltInParameter.HOST_VOLUME_COMPUTED).AsDouble())-w.ReportedVolume)>FloorProfileRepairRules.VolumeToleranceM3)
                throw Invalid("Final reported volume differs.");
            if(result.Artifact is not null)RequireSameRootArtifact(doc,f,result.Artifact.New);
            FloorProfileRepairRules.RequireExactSet(result.NewDeps,NewOwnership(doc,f,w,result.Artifact).All,"Final new owned dependency identities");
            FloorProfileRepairRules.RequireExactSet(r.Cutters.Select(c=>c.ElementId),JoinGeometryUtils.GetJoinedElements(doc,f).Select(id=>id.Value),"Final exact cutter joins");
            foreach(var c in r.Cutters){var cutter=Get(doc,c.ElementId,c.UniqueId);SameSolid(cutters[c.ElementId],SolidOf(cutter));if(!JoinGeometryUtils.IsCuttingElementInJoin(doc,cutter,f))throw Invalid("Final cutter direction differs.");}
        }
        foreach(var (id,state) in cutterState)
        {
            var e=doc.GetElement(new ElementId(id))??throw Invalid("Missing final cutter.");
            if(!state.Values.SequenceEqual(CutterValues(e))||
                state.Basis is not null&&(e is not FamilyInstance fi||!state.Basis.AlmostEqual(fi.GetTransform())))
                throw Invalid("Cutter parameter or placement changed.");
            var added=results.Where(x=>x.Old.Request.Repair.Cutters.Any(c=>c.ElementId==id)).Select(x=>x.New.Id.Value);
            FloorProfileRepairRules.RequireExactSet(state.Joins.Concat(added),JoinGeometryUtils.GetJoinedElements(doc,e).Select(i=>i.Value),"Cutter prior joins plus exact replacement joins");
        }
        var finalReverseScan=ProveNativeReverseOwnership(doc,results.Where(r=>r.Artifact is not null).Select(r=>r.Artifact!.New).ToArray(),cancellation);
        var watched=deleted.Concat(results.SelectMany(r=>r.NewDeps)).Concat(cutters.Keys).ToHashSet();
        if(doc.GetWarnings().Any(w=>!previous.Contains(WarningKey(w))||w.GetFailingElements().Concat(w.GetAdditionalElements()).Any(i=>watched.Contains(i.Value))))
            throw Invalid("New or unresolved replacement-target warning.");
        return(cutters.Keys.ToArray(),results.SelectMany(r=>r.NewDeps).Distinct().ToArray(),results.SelectMany(r=>r.RequiredNew).Distinct().ToArray(),deleted.ToArray(),
            results.Select(r=>r.New.Id.Value).ToArray(),new{identityMappings=results.Select(r=>new{oldFloorId=r.Old.Request.Repair.FloorId,oldUniqueId=r.Old.Request.Repair.UniqueId,newFloorId=r.New.Id.Value,newUniqueId=r.New.UniqueId,originalNetAreaM2=r.Old.Area,replacementNetAreaM2=Area(r.New),originalNetVolumeM3=M3(r.Old.Solid.Volume),replacementNetVolumeM3=M3(SolidOf(r.New).Volume),grossBeforeJoinM3=M3(r.Gross.Volume),intersectionVolumeM3=r.Overlap,parameterTransfers=r.Parameters.Evidence,nativeStructuralRootOwnershipProof=r.Artifact}).ToArray(),finalReverseScan,netSolidsVerified=true,cutterSolidsVerified=true,cutterParametersPlacementAndJoinsVerified=true,unresolvedTargetWarnings=0});
    }

}
