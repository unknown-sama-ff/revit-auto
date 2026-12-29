using System.Diagnostics;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static partial class CollisionCheckService
{
    private static readonly string[] CheckpointCategories = [..CollisionCheckRules.Categories,
        "OST_Doors","OST_Windows","OST_Stairs","OST_StairsRailing","OST_CurtainWallPanels",
        "OST_CurtainWallMullions","OST_LightingFixtures","OST_ElectricalEquipment","OST_ElectricalFixtures",
        "OST_Furniture","OST_FurnitureSystems","OST_SpecialityEquipment","OST_FabricationDuctwork",
        "OST_FabricationPipework","OST_FabricationContainment","OST_Parts","OST_Toposolid","OST_Ramp",
        "OST_StructuralTruss","OST_ShaftOpening"];

    private static readonly string[] NonPhysicalModelCategoryNames =
    [
        "OST_CoordinateSystem", "OST_ProjectBasePoint", "OST_SharedBasePoint",
        "OST_Cameras", "OST_SunPath", "OST_Lines", "OST_CLines",
        "OST_RoomSeparationLines", "OST_AreaSchemeLines", "OST_MEPSpaceSeparationLines",
        "OST_DesignOptionSets", "OST_ProjectInformation"
    ];

    private sealed record CheckpointLinkWitness(long Id,Document Document,string Identity,long Revision,XYZ Origin,XYZ X,XYZ Y,XYZ Z)
    {
        internal bool Matches(CheckpointLinkWitness other)=>Id==other.Id && Document.Equals(other.Document) &&
            Identity==other.Identity&&Revision==other.Revision&&Origin.DistanceTo(other.Origin)==0&&
            X.DistanceTo(other.X)==0&&Y.DistanceTo(other.Y)==0&&Z.DistanceTo(other.Z)==0;
    }

    internal static StageCheckpointHealth StageCheckpointHealth(UIApplication app,Document doc,int warnings,int deletions,CancellationToken ct)
    {
        var watch=Stopwatch.StartNew();
        var identity=RevitCommandRouter.Identity(doc);
        var revision=RevitCommandRouter.Revision(doc);
        var wasModified=doc.IsModified;
        var viewId=app.ActiveUIDocument.ActiveView.Id;
        var selection=app.ActiveUIDocument.Selection.GetElementIds().Select(id=>id.Value).Order().ToArray();
        var categories=CheckpointCategories.Where(x=>Enum.TryParse<BuiltInCategory>(x,out _)).Distinct(StringComparer.Ordinal)
            .Select(x=>(long)Enum.Parse<BuiltInCategory>(x)).ToHashSet();
        var excluded=NonPhysicalModelCategoryNames.Where(x=>Enum.TryParse<BuiltInCategory>(x,out _))
            .Select(x=>(long)Enum.Parse<BuiltInCategory>(x)).ToHashSet();
        List<CheckpointCollisionItem> inventory=[];
        Dictionary<long,CheckpointLinkWitness> links=[];
        CheckpointCoverageTracker? progress=null;
        var hard=0;
        StageCheckpointHealth Summary(bool complete,string? reason=null)=>new(warnings,hard,deletions,complete,true,
            progress?.CheckedTargets??0,progress?.ScannedPairs??0,complete?links.Count:0,reason,
            inventory.Count(x=>x.LinkId==0),inventory.Count(x=>x.LinkId!=0),progress?.CheckedLinkedElements??0,
            progress?.ExpectedPairs??0,progress?.ExemptPairs??0,progress?.CompletedPages??0,CheckpointCollisionSweep.Scope);
        void Budget()
        {
            ct.ThrowIfCancellationRequested();
            if(watch.Elapsed>TimeSpan.FromSeconds(65))
                throw new BridgeException("checkpoint_collision_timeout","The complete checkpoint collision inventory/scan exceeded its native time budget.");
        }
        bool PinCurrent()=>app.ActiveUIDocument?.Document is { } current && current.Equals(doc) &&
            RevitCommandRouter.Identity(doc)==identity && RevitCommandRouter.Revision(doc)==revision &&
            doc.IsModified==wasModified && app.ActiveUIDocument.ActiveView.Id==viewId &&
            selection.SequenceEqual(app.ActiveUIDocument.Selection.GetElementIds().Select(id=>id.Value).Order());
        void RequirePin()
        {
            Budget();
            if(!PinCurrent())throw new BridgeException("checkpoint_collision_pin_changed","The active document, revision or read-only session state changed during checkpoint inspection.");
        }
        void Inspect(Document source,long linkId,Transform? transform,List<CheckpointCollisionItem> entries,List<long> linkedIds)
        {
            using var sourceInventory=new FilteredElementCollector(source).WhereElementIsNotElementType();
            foreach(var item in sourceInventory)
            {
                Budget();
                if(item is RevitLinkInstance)
                {
                    if(linkId!=0)throw new BridgeException("nested_link_coverage_unverified","Nested link inventory is not certified.");
                    linkedIds.Add(item.Id.Value);
                    continue;
                }
                if(item.ViewSpecific)continue;
                var category=item.Category;
                if(category is not null && categories.Contains(category.Id.Value))
                {
                    var bounds=ReadBounds(item,transform)??throw new BridgeException("checkpoint_target_bounds_unavailable","A model target has no verifiable bounds.");
                    var shellHost=linkId==0&&item is InsulationLiningBase shell &&
                        (shell is Autodesk.Revit.DB.Plumbing.PipeInsulation or Autodesk.Revit.DB.Mechanical.DuctInsulation) ? shell.HostElementId.Value : 0;
                    entries.Add(new(linkId,item.Id.Value,bounds,shellHost));continue;
                }
                // Keep the original unsupported-category audit and its explicit exclusions.
                if(item is SpatialElement or DatumPlane or SketchPlane or CurveElement or Group or AssemblyInstance or BasePoint or InternalOrigin or ImportInstance ||
                   category is not {CategoryType:CategoryType.Model} || excluded.Contains(category.Id.Value))continue;
                if(ReadBounds(item,transform) is not null)throw new BridgeException("unsupported_bounded_model_category:"+((BuiltInCategory)category.Id.Value),
                    "A bounded model category is outside the certified collision inventory.");
            }
        }
        (List<CheckpointCollisionItem> Entries,Dictionary<long,CheckpointLinkWitness> Links) Snapshot()
        {
            var entries=new List<CheckpointCollisionItem>();var linkedIds=new List<long>();
            var witnesses=new Dictionary<long,CheckpointLinkWitness>();
            RequirePin();
            Inspect(doc,0,null,entries,linkedIds);
            foreach(var id in linkedIds.Order())
            {
                Budget();
                if(doc.GetElement(new ElementId(id)) is not RevitLinkInstance link || link.GetLinkDocument() is not Document linked || !linked.IsValidObject)
                    throw new BridgeException("unloaded_link_coverage_unverified","An unloaded native link prevents complete checkpoint coverage.");
                using var transform=link.GetTotalTransform();
                var witness=new CheckpointLinkWitness(id,linked,RevitCommandRouter.Identity(linked),RevitCommandRouter.Revision(linked),
                    transform.Origin,transform.BasisX,transform.BasisY,transform.BasisZ);
                if(!witnesses.TryAdd(id,witness))throw new BridgeException("checkpoint_inventory_invalid","A link was discovered more than once.");
                Inspect(linked,id,transform,entries,[]);
                RequirePin();
            }
            return (entries,witnesses);
        }
        var cache=new Dictionary<(long,long),LinkedListNode<((long,long) Key,GeometrySnapshot Geometry)>>();
        var lru=new LinkedList<((long,long) Key,GeometrySnapshot Geometry)>();
        var pageClock=Stopwatch.StartNew();int cachedSolids=0;
        void NativeBudget()
        {
            Budget();CheckBudget(pageClock,ct);
        }
        Element Resolve(CheckpointCollisionItem item)
        {
            Budget();
            var source=item.LinkId==0?doc:links[item.LinkId].Document;
            return source.GetElement(new ElementId(item.ElementId)) is {IsValidObject:true} element
                ? element : throw new BridgeException("checkpoint_inventory_changed","A pinned collision inventory element no longer exists.");
        }
        GeometrySnapshot Geometry(CheckpointCollisionItem item)
        {
            NativeBudget();
            if(cache.TryGetValue(item.Key,out var found))
            {
                lru.Remove(found);lru.AddLast(found);return found.Value.Geometry;
            }
            using var transform=item.LinkId==0?null:(doc.GetElement(new ElementId(item.LinkId)) as RevitLinkInstance)?.GetTotalTransform();
            if(item.LinkId!=0&&transform is null)throw new BridgeException("checkpoint_inventory_changed","A pinned native link is unavailable.");
            var geometry=ReadGeometry(Resolve(item),pageClock,ct,transform);
            try
            {
                Budget();
                if(!geometry.Complete)throw new BridgeException("checkpoint_geometry_unavailable","A target or linked candidate has incomplete native solid geometry: "+geometry.Error);
                var box=item.Bounds;
                const double epsilon=.1;
                if(geometry.Solids.Any(s=>s.Bounds.MinX<box.MinX-epsilon||s.Bounds.MinY<box.MinY-epsilon||s.Bounds.MinZ<box.MinZ-epsilon||
                    s.Bounds.MaxX>box.MaxX+epsilon||s.Bounds.MaxY>box.MaxY+epsilon||s.Bounds.MaxZ>box.MaxZ+epsilon))
                    throw new BridgeException("checkpoint_bounds_unverified","Native solids extend beyond their pinned broad-phase element bounds.");
                // Bound cached native solids by a modest page count, not by truncating inventory.
                while(cache.Count>=2*CheckpointCollisionSweep.PageSize||cachedSolids+geometry.Solids.Count>512)
                {
                    var oldest=lru.First!;lru.RemoveFirst();cache.Remove(oldest.Value.Key);cachedSolids-=oldest.Value.Geometry.Solids.Count;oldest.Value.Geometry.Dispose();
                }
                cachedSolids+=geometry.Solids.Count;cache.Add(item.Key,lru.AddLast((item.Key,geometry)));
                return geometry;
            }
            catch{geometry.Dispose();throw;}
        }
        static bool SameHostShell(CheckpointCollisionPair pair)=>pair.Candidate.LinkId==0&&
            (pair.Target.HostInsulationOwnerId==pair.Candidate.ElementId||pair.Candidate.HostInsulationOwnerId==pair.Target.ElementId);
        CollisionPairState TestPair(CheckpointCollisionPair pair)
        {
            // Both snapshots are refreshed through LRU so neither can be evicted while in use.
            var a=Geometry(pair.Target);var b=Geometry(pair.Candidate);
            double maxVolume=0;var solidPairs=0;bool booleanComplete=true;
            foreach(var first in a.Solids)
            foreach(var second in b.Solids)
            {
                NativeBudget();
                if(!first.Bounds.Intersects(second.Bounds))continue;
                if(++solidPairs>CollisionCheckRules.MaxSolidPairs)
                    throw new BridgeException("checkpoint_solid_pair_budget","A native element pair exceeds its bounded exact-solid comparison budget.");
                try
                {
                    using var intersection=BooleanOperationsUtils.ExecuteBooleanOperation(first.Solid,second.Solid,BooleanOperationsType.Intersect);
                    var volume=intersection.Volume*Math.Pow(304.8,3);
                    if(!double.IsFinite(volume)||volume<0)throw new InvalidOperationException("Nonfinite or negative native intersection volume.");
                    maxVolume=Math.Max(maxVolume,volume);
                }
                catch(Exception ex) when(ex is not OperationCanceledException and not BridgeException){booleanComplete=false;}
                // A later solid pair may still expose a known hard collision after a failed Boolean.
            }
            return CollisionCheckRules.Classify(true,booleanComplete,maxVolume,CheckpointCollisionSweep.ToleranceMm,0);
        }
        try
        {
            (inventory,links)=Snapshot();
            progress=new CheckpointCoverageTracker(inventory,identity,revision);
            int index=0;
            foreach(var step in CheckpointCollisionSweep.Steps(inventory,Budget))
            {
                if(index++%CheckpointCollisionSweep.PageSize==0){RequirePin();pageClock.Restart();}
                progress.Begin(step);
                // Certify even targets with no neighboring candidates, not just overlapping pairs.
                _=Geometry(step.Item);
                foreach(var pair in step.Pairs)
                {
                    NativeBudget();
                    if(SameHostShell(pair)){progress.PairCompleted(pair,true);continue;}
                    var state=TestPair(pair);
                    progress.PairCompleted(pair,false);
                    if(state==CollisionPairState.Collision){hard++;return Summary(false,"native_hard_collision");}
                    if(state!=CollisionPairState.NoIntersectionAboveTolerance)return Summary(false,"native_collision_scan_incomplete");
                }
                progress.End();
            }
            RequirePin();
            // Re-read the complete inventory and link witnesses once at the same revision.
            // Missing/extra pages, changed bounds, changed native link document/transform all fail.
            var fresh=Snapshot();
            var unchanged=inventory.OrderBy(x=>x.Key).SequenceEqual(fresh.Entries.OrderBy(x=>x.Key))&&
                links.Count==fresh.Links.Count&&links.All(x=>fresh.Links.TryGetValue(x.Key,out var other)&&x.Value.Matches(other));
            RequirePin();
            return progress.Complete(RevitCommandRouter.Identity(doc),RevitCommandRouter.Revision(doc),unchanged)
                ? Summary(true):Summary(false,"checkpoint_coverage_mismatch");
        }
        catch(BridgeException e){return Summary(false,e.Code);}
        finally{foreach(var entry in lru)entry.Geometry.Dispose();}
    }
}
