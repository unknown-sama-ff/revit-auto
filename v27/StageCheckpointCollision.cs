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

    internal static StageCheckpointHealth StageCheckpointHealth(UIApplication app,Document doc,int warnings,int deletions,CancellationToken ct)
    {
        var watch=Stopwatch.StartNew();
        var identity=RevitCommandRouter.Identity(doc);
        var revision=RevitCommandRouter.Revision(doc);
        var supported = CheckpointCategories.Where(x=>Enum.TryParse<BuiltInCategory>(x,out _)).Distinct(StringComparer.Ordinal).ToArray();
        var filterCategories = supported.Select(x=>Enum.Parse<BuiltInCategory>(x)).ToArray();
        var nonPhysicalIds = NonPhysicalModelCategoryNames.Where(x=>Enum.TryParse<BuiltInCategory>(x,out _)).Select(x=>(long)Enum.Parse<BuiltInCategory>(x)).ToHashSet();
        using var filter = new ElementMulticategoryFilter(filterCategories);
        using var inventory = new FilteredElementCollector(doc).WherePasses(filter).WhereElementIsNotElementType();
        using var linkInventory = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkInstance)).WhereElementIsNotElementType();
        var links=linkInventory.Cast<RevitLinkInstance>().Select(x=>x.Id.Value).Distinct().Order().Take(9).ToArray();
        var targets = inventory.Where(x=>!x.ViewSpecific).Select(x=>x.Id.Value).Order().Take(5001).ToArray();
        var scanned=0;
        var checkedTargets=0;
        var checkedLinks=0;
        var results=new HashSet<(long Link,long Target,long Candidate)>();
        StageCheckpointHealth Summary(bool complete,string? reason=null)=>new(warnings,results.Count,deletions,complete,true,checkedTargets,scanned,checkedLinks,reason);
        if(links.Length>8 || targets.Length>5000) return Summary(false,"checkpoint_inventory_budget");
        var supportedIds=filterCategories.Select(x=>(long)x).ToHashSet();
        string? AuditOutsideScope(Document source,bool nested)
        {
            using var possible=new FilteredElementCollector(source).WhereElementIsNotElementType();
            var count=0;
            foreach(var item in possible)
            {
                ct.ThrowIfCancellationRequested();
                if(++count>20000 || watch.Elapsed>TimeSpan.FromSeconds(65)) return "checkpoint_inventory_budget";
                if(item is RevitLinkInstance)
                {
                    if(nested) return "nested_link_coverage_unverified";
                    continue;
                }
                if(item.ViewSpecific || item is SpatialElement or DatumPlane or SketchPlane or CurveElement or Group or AssemblyInstance or BasePoint or InternalOrigin or ImportInstance ||
                    item.Category is not { CategoryType:CategoryType.Model } category || supportedIds.Contains(category.Id.Value) || nonPhysicalIds.Contains(category.Id.Value)) continue;
                if(ReadBounds(item) is not null) return "unsupported_bounded_model_category:"+((BuiltInCategory)category.Id.Value);
            }
            return null;
        }
        if(AuditOutsideScope(doc,false) is { } missing) return Summary(false,missing);
        foreach(var link in links)
        {
            if(doc.GetElement(new ElementId(link)) is not RevitLinkInstance instance || instance.GetLinkDocument() is not { } linked)
                return Summary(false,"unloaded_link_coverage_unverified");
            if(AuditOutsideScope(linked,true) is { } reason) return Summary(false,reason);
        }
        var groups=new List<List<(long Id,CollisionBounds Bounds)>>();
        foreach(var target in targets)
        {
            ct.ThrowIfCancellationRequested();
            if(watch.Elapsed>TimeSpan.FromSeconds(65)) return Summary(false);
            if(doc.GetElement(new ElementId(target)) is not { } element || ReadBounds(element) is not { } bounds) return Summary(false);
            // The existing engine excludes any target in the same batch.
            // Put only provably disjoint bounding boxes together.
            var group=groups.FirstOrDefault(g=>g.Count<24&&g.All(x=>!bounds.Intersects(x.Bounds,.1)));
            if(group is null) groups.Add(group=[]);
            group.Add((target,bounds));
        }
        // Audit the full bounded category inventory independently of any caller selection.
        // A client-supplied "registered clash" list is never accepted at this save boundary.
        foreach(var link in links.Prepend(0))
        {
            foreach(var group in groups)
            {
                ct.ThrowIfCancellationRequested();
                if(watch.Elapsed>TimeSpan.FromSeconds(65)) return Summary(false);
                var input=new CollisionCheckInput(identity,revision,group.Select(x=>x.Id).ToArray(),[],supported,
                    0,.1,CollisionCheckRules.MaxCandidateLimit,[],link==0?null:link);
                JsonElement report;
                try { report=JsonSerializer.SerializeToElement(CheckCore(app,input,ct,linkedOnly:link!=0),DocumentLifecycleRules.Json); }
                catch(BridgeException) { return Summary(false); }
                scanned += report.GetProperty("diagnostics").GetProperty("scannedPairCount").GetInt32();
                foreach(var clash in report.GetProperty("collisions").EnumerateArray())
                {
                    var a=clash.GetProperty("targetElementId").GetInt64();
                    var b=clash.GetProperty("candidateElementId").GetInt64();
                    var linked=clash.TryGetProperty("linkInstanceId",out var linkId)&&linkId.ValueKind==JsonValueKind.Number ? linkId.GetInt64():0;
                    results.Add(linked==0?(0,Math.Min(a,b),Math.Max(a,b)):(linked,a,b));
                }
                if(link==0) checkedTargets+=group.Count;
                if(results.Count!=0 || !report.GetProperty("diagnostics").GetProperty("complete").GetBoolean()) return Summary(false,results.Count!=0?"native_hard_collision":"native_collision_scan_incomplete");
            }
            if(link!=0)checkedLinks++;
        }
        return Summary(true);
    }
}
