using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class Wave2ComplianceService
{
    private static readonly Dictionary<string,string[]> Fields = new(StringComparer.Ordinal)
    {
        ["space"] = ["elementIds","check","finishedFloorZMm","hinge","hingeEvidence","valveSpace","sprinklerAssumptionSystemTypeIds"],
        ["heatmap"] = ["points","minZMm","floorSearchTopZMm","maxZMm","sampleKind","supportIds","finishedFloorSources"],
        ["sprinkler"] = ["elementIds"],
        ["flow"] = ["elementIds","velocityLimits","designFlows","flowScenarios"]
    };
    private const long MaxSafeId = 9007199254740991L;

    internal static object Audit(Document doc, JsonElement request, CancellationToken cancellation)
    {
        static BridgeException Invalid(string message) => new("invalid_wave2_compliance", message);
        if (request.ValueKind != JsonValueKind.Object || JsonDefaults.String(request, "kind") is not string kind ||
            !Fields.TryGetValue(kind,out var allowed)) throw Invalid("Choose one bounded wave 2 audit.");
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in request.EnumerateObject())
            if (!names.Add(p.Name) || p.Name is not ("kind" or "expectedRevision" or "documentIdentity") && !allowed.Contains(p.Name,StringComparer.Ordinal))
                throw Invalid("Unexpected or duplicate wave 2 field: "+p.Name);
        var identity = RevitCommandRouter.Identity(doc); var revision = RevitCommandRouter.Revision(doc);
        if (doc.IsFamilyDocument || JsonDefaults.String(request,"documentIdentity")!=identity ||
            JsonDefaults.Int64(request,"expectedRevision")!=revision)
            throw new BridgeException("invalid_document_read_pin","The coordination audit requires the exact active project and revision.");
        if (ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw new BridgeException("coordination_required","Enable detailed coordination before using the wave 2 review.");
        var wasModified = doc.IsModified;
        long[] ids = [];
        if (kind!="heatmap")
        {
            ids = JsonDefaults.Array(request,"elementIds").Select(p=>p.ValueKind==JsonValueKind.Number&&p.TryGetInt64(out var id)?id:0).ToArray();
            if (ids.Length<1 || ids.Length>(kind=="space"?50:6000) || ids.Any(x=>x<=0||x>MaxSafeId) ||
                ids.Distinct().Count()!=ids.Length)
                throw Invalid("Audit scope requires bounded, distinct and positive element IDs.");
        }
        cancellation.ThrowIfCancellationRequested();
        object evidence = kind switch
        {
            "space" => CollisionCheckService.AuditSpace(doc,request,cancellation),
            "heatmap" => CollisionCheckService.ProbeHeatmap(doc,request,cancellation),
            "sprinkler" => Wave2SprinklerService.Analyze(doc,ids),
            "flow" => Wave2FlowService.Audit(doc,request,ids),
            _ => throw Invalid("Unsupported check.")
        };
        cancellation.ThrowIfCancellationRequested();
        if (wasModified!=doc.IsModified || revision!=RevitCommandRouter.Revision(doc) || identity!=RevitCommandRouter.Identity(doc))
            throw new BridgeException("wave2_context_changed","The document changed during the audit; discard this snapshot.");
        return NativeReadSnapshot.Freeze(new { kind, documentIdentity=identity, revision, readOnly=true, modelUnchanged=true, saved=false, evidence });
    }
}
