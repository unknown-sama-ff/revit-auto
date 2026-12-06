using System.Text.Json;
using System.IO;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// This entry only reads the reviewed local document and constructs standard plan operations.
internal static class CadSafeBatchService
{
    private static BridgeException Invalid(string message) => new("unsafe_cad_batch", message);
    private const int MaxBatch = 20;

    public static (object Evidence, JsonElement? Plan) Prepare(Document doc, JsonElement args)
    {
        Fields(args, ["documentIdentity", "expectedRevision", "expectedLocalRvt", "mode", "sections", "wallPairs"]);
        if (!JsonDefaults.Has(args,"documentIdentity") || !JsonDefaults.Has(args,"expectedRevision"))
            throw Invalid("Both native document pins are required.");
        var identity = RevitCommandRouter.Identity(doc);
        var revision = RevitCommandRouter.Revision(doc);
        DocumentReadPinRules.Validate(args, identity, revision);
        var path = JsonDefaults.String(args, "expectedLocalRvt");
        if (doc.IsFamilyDocument || doc.IsLinked || doc.IsWorkshared || doc.IsReadOnly || doc.IsModifiable ||
            !LocalRvt(path) || !LocalRvt(doc.PathName) ||
            !string.Equals(Path.GetFullPath(path!),Path.GetFullPath(doc.PathName),StringComparison.OrdinalIgnoreCase))
            throw Invalid("The active project is not the explicitly pinned local non-workshared test RVT.");
        var mode = JsonDefaults.String(args, "mode");
        var operations = new List<object>();
        var evidence = new List<object>();
        if (mode is "blank" or "sections")
        {
            if (mode == "blank" && doc.IsModified) throw Invalid("Blank-target verification requires an unchanged saved test copy.");
            VerifyBlank(doc, allowGrid: mode == "sections");
        }
        switch(mode)
        {
            case "blank":
                if (JsonDefaults.Has(args,"sections") || JsonDefaults.Has(args,"wallPairs")) throw Invalid("Blank verification has no operation inputs.");
                break;
            case "sections":
                if (JsonDefaults.Has(args,"wallPairs")) throw Invalid("A section batch cannot include wall repairs.");
                var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var row in Rows(args,"sections"))
                {
                    Fields(row,["sourceTypeId","category","name","dimensions"]);
                    var category=JsonDefaults.String(row,"category");
                    var name=JsonDefaults.String(row,"name");
                    if (category is not ("OST_StructuralColumns" or "OST_StructuralFraming") || name is null || !names.Add(name))
                        throw Invalid("Provide an exact beam or column category and unique reviewed target names.");
                    operations.Add(new { operationType = "duplicate_architecture_type", id = "section" + (operations.Count+1),
                        sourceTypeId = JsonDefaults.Get(row,"sourceTypeId"), category, name, dimensions=JsonDefaults.Get(row,"dimensions") });
                }
                break;
            case "wallJoins":
                if (JsonDefaults.Has(args,"sections")) throw Invalid("A wall repair batch cannot include sections.");
                var used = new HashSet<(long,long)>();
                foreach(var row in Rows(args,"wallPairs"))
                {
                    Fields(row,["firstWallId","secondWallId"]);
                    var first = Wall(doc,row,"firstWallId"); var second=Wall(doc,row,"secondWallId");
                    if(first.Id==second.Id || !used.Add((Math.Min(first.Id.Value,second.Id.Value),Math.Max(first.Id.Value,second.Id.Value)))) throw Invalid("Wall pairs must be distinct and cannot repeat or reverse a pair.");
                    evidence.Add(VerifyOverlap(doc,first,second));
                    operations.Add(new {operationType="join_geometry",firstElementId=first.Id.Value, secondElementId=second.Id.Value,
                        action="ensure_first_cuts",ignoreAlreadyJoined=false,skipIfUnjoinable=false,verifiedWallEndOverlap=true});
                }
                break;
            default: throw Invalid("Expected blank, sections, or wallJoins.");
        }

        var report = new { documentIdentity=identity,documentRevision=revision,mode,
            blankTargetVerified=mode == "blank", sectionTargetInstanceFree=mode=="sections", hasUnsavedChanges=doc.IsModified, wallEvidence=evidence, operationCount=operations.Count,
            automaticSave=false, writesPerformed=false };
        return (report, operations.Count==0 ? null : JsonSerializer.SerializeToElement(new {documentIdentity=identity,
            expectedRevision=revision,summary="Reviewed CAD safe batch: "+mode,operations},JsonDefaults.Options));
    }

    private static void Fields(JsonElement args, string[] permitted)
    {
        var found = new HashSet<string>(StringComparer.Ordinal);
        if (args.ValueKind!=JsonValueKind.Object || args.EnumerateObject().Any(p=>!found.Add(p.Name) || !permitted.Contains(p.Name)))
            throw Invalid("Unexpected or duplicate batch field.");
    }

    private static JsonElement.ArrayEnumerator Rows(JsonElement args,string field)
    {
        var value=JsonDefaults.Get(args,field);
        if(value.ValueKind!=JsonValueKind.Array || value.GetArrayLength() is < 1 or > MaxBatch)
            throw Invalid("A batch needs between 1 and 20 explicitly reviewed rows.");
        return value.EnumerateArray();
    }

    private static bool LocalRvt(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)||!Path.IsPathFullyQualified(path)||!path.EndsWith(".rvt",StringComparison.OrdinalIgnoreCase))return false;
        var full=Path.GetFullPath(path);
        var root=Path.GetPathRoot(full);
        if(root is null || root.Length!=3 || root[1]!=':' || new DriveInfo(root).DriveType!=DriveType.Fixed || !File.Exists(full)) return false;
        for(string? p=full;p is not null;p=Path.GetDirectoryName(p))
            if((File.GetAttributes(p)&FileAttributes.ReparsePoint)!=0)return false;
        return true;
    }

    private static void VerifyBlank(Document doc,bool allowGrid)
    {
        using var elements = new FilteredElementCollector(doc).WhereElementIsNotElementType();
        int count=0;
        foreach(var element in elements)
        {
            if(++count>20_000)throw Invalid("Blank-target scan exceeded its complete evidence bound.");
            if(element is RevitLinkInstance or ImportInstance ||
                (element.Category?.CategoryType==CategoryType.Model && element is not (Level or ProjectInfo or BasePoint or InternalOrigin) && !(allowGrid && element is Grid) && !element.ViewSpecific))
                throw Invalid("Blank target contains at least one model-category instance or linked/imported instance.");
        }
    }

    private static Wall Wall(Document doc,JsonElement row,string field)
    {
        if(JsonDefaults.Int64(row,field) is not long id || id is <=0 or >9007199254740991 ||
            doc.GetElement(new ElementId(id)) is not Wall w)
            throw Invalid("Only existing, unpinned, ungrouped Basic walls without hosted inserts are supported.");
        return w;
    }

    private static XYZ[] Ends(Wall wall)
    {
        if(wall.Location is not LocationCurve { Curve: Line { IsBound:true } line })
            throw Invalid("Only straight bounded walls are supported.");
        var a=line.GetEndPoint(0);var b=line.GetEndPoint(1);
        if(Math.Abs(a.Z-b.Z)>0.00001 || a.DistanceTo(b)<=0.00001)
            throw Invalid("Wall must have a nonzero horizontal axis.");
        return [a,b];
    }

    internal static object VerifyOverlap(Document doc,Element first,Element second)
    {
        if(first is not Wall a || second is not Wall b || a.Id==b.Id)
            throw Invalid("Two distinct native walls are required.");
        foreach(var w in new[] {a,b})
            if(w.WallType.Kind!=WallKind.Basic || w.Pinned || w.GroupId!=ElementId.InvalidElementId ||
               w.FindInserts(true,true,true,true).Count!=0)
                throw Invalid("Only existing, unpinned, ungrouped Basic walls without hosted inserts are supported.");
        if(a.LevelId!=b.LevelId || JoinGeometryUtils.AreElementsJoined(doc,a,b))
            throw Invalid("Wall pair must be on the same level and not already joined.");
        var p=Ends(a);var q=Ends(b);
        if(Math.Abs(p[0].Z-q[0].Z)>0.00001)throw Invalid("Wall axes are not coplanar.");
        double mm(double feet) => JsonDefaults.InternalToMm(feet);
        var overlapLength = CadWallEndOverlapRules.Parallel(
            mm(p[0].X),mm(p[0].Y),mm(p[1].X),mm(p[1].Y),mm(a.Width),
            mm(q[0].X),mm(q[0].Y),mm(q[1].X),mm(q[1].Y),mm(b.Width));
        using var options=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var ga=a.get_Geometry(options);using var gb=b.get_Geometry(options);
        if(ga is null||gb is null)throw Invalid("Native wall geometry is unavailable.");
        var sa=ga.OfType<Solid>().Where(s=>s.Volume>0).Take(2).ToArray();
        var sb=gb.OfType<Solid>().Where(s=>s.Volume>0).Take(2).ToArray();
        if(sa.Length!=1 || sb.Length!=1 || ga.OfType<GeometryInstance>().Any() || gb.OfType<GeometryInstance>().Any())
            throw Invalid("Single-solid walls are required for an unambiguous native overlap.");
        using var overlap=BooleanOperationsUtils.ExecuteBooleanOperation(sa[0],sb[0],BooleanOperationsType.Intersect);
        if(!double.IsFinite(overlap.Volume)||overlap.Volume<=1e-8)throw Invalid("No verified positive native solid intersection.");
        return new { firstWallId=a.Id.Value,secondWallId=b.Id.Value, overlapVolumeMm3=UnitUtils.ConvertFromInternalUnits(overlap.Volume,UnitTypeId.CubicMillimeters), axisOverlapMm=overlapLength, requiredCuttingWallId=a.Id.Value, evidence="native-solid-positive-parallel-partial-ends" };
    }
}
