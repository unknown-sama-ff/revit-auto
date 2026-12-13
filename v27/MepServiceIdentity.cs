using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static class MepServiceIdentity
{
    internal sealed record Readback(long Id, string Comments, string? TrayService, long? SystemTypeId);
    private static string? Discipline(Element e) => e.Category?.Id.Value switch {
        (long)BuiltInCategory.OST_CableTray or (long)BuiltInCategory.OST_CableTrayFitting => "tray",
        (long)BuiltInCategory.OST_PipeCurves or (long)BuiltInCategory.OST_PipeFitting or (long)BuiltInCategory.OST_PipeAccessory => "pipe",
        (long)BuiltInCategory.OST_DuctCurves or (long)BuiltInCategory.OST_DuctFitting or (long)BuiltInCategory.OST_DuctAccessory or (long)BuiltInCategory.OST_DuctTerminal => "duct",
        _ => null
    };
    internal static string? Comments(Element e) => e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString();
    internal static string? TrayService(Element e) => Discipline(e)=="tray"?e.get_Parameter(BuiltInParameter.RBS_CTC_SERVICE_TYPE)?.AsString():null;
    internal static string? SystemName(Element e) => Discipline(e) is "pipe" or "duct"?e.get_Parameter(BuiltInParameter.RBS_SYSTEM_NAME_PARAM)?.AsString():null;
    internal static ElementId? TypeId(Element e) => e switch {
        Pipe => e.get_Parameter(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM)?.AsElementId(),
        Duct => e.get_Parameter(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM)?.AsElementId(),
        _ => null
    };
    internal static string? Role(Element e) => Discipline(e) is string discipline ? Role(e,discipline) : null;
    private static string? Role(Element e,string discipline) {
        var typeId=TypeId(e);
        var type=typeId is not null && typeId!=ElementId.InvalidElementId?e.Document.GetElement(typeId):null;
        string? classification=type is PipingSystemType p?p.SystemClassification.ToString():null;
        return MepServiceIdentityRules.Resolve(discipline,Comments(e),TrayService(e),SystemName(e),type?.Name,classification);
    }
    private static IEnumerable<Element> Neighbors(Element e,string discipline)
    {
        var cm=e switch {MEPCurve c=>c.ConnectorManager,FamilyInstance f=>f.MEPModel?.ConnectorManager,_=>null};
        if(cm is null) yield break;
        foreach(Connector c in cm.Connectors) {
            if(c.ConnectorType is not (ConnectorType.End or ConnectorType.Curve or ConnectorType.Physical) || !c.IsConnected)continue;
            foreach(Connector p in c.AllRefs)
                if(p.ConnectorType is ConnectorType.End or ConnectorType.Curve or ConnectorType.Physical &&
                   p.Owner is {} neighbor && neighbor.Id!=e.Id && Discipline(neighbor)==discipline) yield return neighbor;
        }
    }
    // Only walks the current transaction's new MEP network and its immediate source neighbors.
    // No enumeration of arbitrary instance parameters, system reassignment, or edit of existing elements.
    internal static Readback[] Apply(Document d,IEnumerable<long> created)
    {
        var nodes=created.Distinct().Select(id=>d.GetElement(new ElementId(id)))
            .Where(x=>x is not null && Discipline(x) is not null).ToDictionary(x=>x!.Id.Value,x=>x!);
        var visited=new HashSet<long>(); var result=new List<Readback>();
        foreach(var (id,seed) in nodes) {
            if(!visited.Add(id))continue;
            var discipline=Discipline(seed)!;
            var group=new List<Element>();var sources=new Dictionary<long,Element>();var next=new Queue<Element>();
            next.Enqueue(seed);
            while(next.TryDequeue(out var e)) {
                group.Add(e);
                foreach(var neighbor in Neighbors(e,discipline)) {
                    if(!nodes.ContainsKey(neighbor.Id.Value)){sources[neighbor.Id.Value]=neighbor;continue;}
                    if(visited.Add(neighbor.Id.Value))next.Enqueue(neighbor);
                }
            }
            var proven=group.Concat(sources.Values).Select(v=>Role(v,discipline)).Where(r=>r is not null).Distinct().Take(2).ToArray();
            if(proven.Length>1)throw new BridgeException("mep_service_conflict","Created MEP group touches conflicting reviewed service classifications.");
            if(proven.Length!=1)continue; // geometry alone never supplies a system label
            var role=proven[0]!;
            var inheritedTray=discipline=="tray"?MepServiceIdentityRules.Agree(sources.Values.Concat(group).Select(TrayService)):null;
            foreach(var target in group) {
                var comments=MepServiceIdentityRules.Append(Comments(target),role);
                WriteString(target,BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS,comments);
                var service=TrayService(target);
                if(inheritedTray is not null && string.IsNullOrWhiteSpace(service) &&
                   target.get_Parameter(BuiltInParameter.RBS_CTC_SERVICE_TYPE) is {IsReadOnly:false} p) {
                    Write(target,p,inheritedTray);
                    service=inheritedTray;
                }
                var currentType=TypeId(target);
                // A newly split pipe may return InvalidElementId until Revit commits its system recomputation.
                // Accept only the unique exact type already witnessed on the connected source network.
                if(currentType==ElementId.InvalidElementId && target is Pipe && discipline=="pipe" && sources.Count>0){
                    var expectedTypes=sources.Values.Concat(group).Select(TypeId)
                        .Where(id=>id is not null && id!=ElementId.InvalidElementId).Distinct().Take(2).ToArray();
                    var cm=((Pipe)target).ConnectorManager;
                    bool exactWet=cm.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End).Count(c=>
                        c.IsConnected && c.Domain==Domain.DomainPiping &&
                        c.PipeSystemType is PipeSystemType.FireProtectWet or PipeSystemType.UndefinedSystemType &&
                        c.AllRefs.Cast<Connector>().Any(p=>p.Owner.Id!=target.Id && p.ConnectorType==ConnectorType.End &&
                            p.Domain==Domain.DomainPiping && p.IsConnectedTo(c) && c.IsConnectedTo(p)))==2;
                    if(exactWet&&role=="hydrant"&&expectedTypes is [var expected]&&d.GetElement(expected) is PipingSystemType {SystemClassification:MEPSystemClassification.FireProtectWet})
                        currentType=expected;
                }
                result.Add(new(target.Id.Value,comments,service,currentType?.Value));
            }
        }
        return result.ToArray();
    }
    private static void Write(Element e,Parameter p,string value) {
        if(p.AsString()==value)return;
        if(p.IsReadOnly || !p.Set(value) || p.AsString()!=value)
            throw new BridgeException("mep_service_readback","Could not persist the reviewed service identity on element "+e.Id.Value);
    }
    internal static void WriteString(Element e,BuiltInParameter key,string value) =>
        Write(e,e.get_Parameter(key)??throw new BridgeException("mep_service_readback","Required string field missing on element "+e.Id.Value),value);
    internal static object PaletteAudit(Document d,IEnumerable<long> views,IEnumerable<long> elements) {
        var ids=elements.Distinct().Select(id=>new ElementId(id)).ToArray();
        var selected=views.Distinct().ToArray();
        if(selected.Length is <1 or >20 || ids.Length>100) throw new BridgeException("mep_palette_scope","Supply 1–20 view IDs and up to 100 element IDs.");
        return new { views=selected.Select(id=> {
            if(d.GetElement(new ElementId(id)) is not View v || v.IsTemplate)
                throw new BridgeException("mep_palette_scope","An exact ordinary model view is required.");
            var filters=v.GetFilters().Select(fid=>(fid,filter:d.GetElement(fid) as ParameterFilterElement)).Where(x=>x.filter!=null).Select(x=>{
                using var g=v.GetFilterOverrides(x.fid);
                using var f=x.filter!.GetElementFilter();
                var color=g.SurfaceForegroundPatternColor;
                var line=g.ProjectionLineColor;
                var cats=x.filter.GetCategories().Select(c=>c.Value).ToHashSet();
                return new {id=x.fid.Value,name=x.filter.Name,categories=cats.OrderBy(c=>c).ToArray(),
                    active=v.GetIsFilterEnabled(x.fid),visible=v.GetFilterVisibility(x.fid),
                    fillPatternId=g.SurfaceForegroundPatternId.Value,
                    surfaceColor=color.IsValid?new int[]{color.Red,color.Green,color.Blue}:null,
                    lineColor=line.IsValid?new int[]{line.Red,line.Green,line.Blue}:null,
                    matched=ids.Where(eid=>d.GetElement(eid)?.Category?.Id.Value is long cat && cats.Contains(cat) && f.PassesFilter(d,eid)).Select(eid=>eid.Value).ToArray()};
            }).ToArray();
            var elementOverrides=ids.Select(eid=>{
                using var g=v.GetElementOverrides(eid);
                var color=g.SurfaceForegroundPatternColor;
                return new {elementId=eid.Value,fillPatternId=g.SurfaceForegroundPatternId.Value,surfaceColor=color.IsValid?new int[]{color.Red,color.Green,color.Blue}:null,surfaceVisible=g.IsSurfaceForegroundPatternVisible};
            }).ToArray();
            return new {viewId=id,name=v.Name,viewType=v.ViewType.ToString(),templateId=v.ViewTemplateId.Value,filters,elementOverrides};
        }).ToArray() };
    }
    internal static void Verify(Document d,IEnumerable<Readback> rows) {
        foreach(var row in rows)
            if(d.GetElement(new ElementId(row.Id)) is not {} e||Comments(e)!=row.Comments||
                TrayService(e)!=row.TrayService||TypeId(e)?.Value!=row.SystemTypeId)
                throw new BridgeException("mep_service_readback","Native service identity changed at commit: "+row.Id+" "+(d.GetElement(new ElementId(row.Id)) is {} actual ? $"class={actual.GetType().Name}; role={Role(actual)}; commentsMatch={Comments(actual)==row.Comments}; serviceMatch={TrayService(actual)==row.TrayService}; type={TypeId(actual)?.Value}; expectedType={row.SystemTypeId}" : "not present"));
    }
}
