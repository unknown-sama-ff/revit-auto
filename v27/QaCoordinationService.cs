using Autodesk.Revit.DB;
using Autodesk.Revit.DB.ExtensibleStorage;
using System.Text.Json;
using System.Security;
using System.Globalization;
namespace RevitAutoV27;
internal static class QaCoordinationService {
    static readonly Guid SchemaId=new("416b2045-1875-4314-bfbc-49d23c57d8ce");
    const string Owner="RevitAuto:QA_RFI_Markers:v1";
    private sealed record State(string Creator,long ViewId,Dictionary<string,string> Batches,List<long> Colored);
    static Schema Store(){var s=Schema.Lookup(SchemaId);if(s!=null)return s;var b=new SchemaBuilder(SchemaId);b.SetSchemaName("RevitAutoQaCoordination");b.SetReadAccessLevel(AccessLevel.Public);b.SetWriteAccessLevel(AccessLevel.Public);b.AddSimpleField("State",typeof(string));return b.Finish();}
    static State Read(View3D v){var s=Schema.Lookup(SchemaId)??throw QaCoordinationRules.Bad("Missing QA creator tag.");var e=v.GetEntity(s);
        if(!e.IsValid())throw QaCoordinationRules.Bad("Not a tool-owned QA view.");var st=JsonSerializer.Deserialize<State>(e.Get<string>("State"));if(st==null||st.Creator!=Owner||st.ViewId!=v.Id.Value||st.Batches==null||st.Colored==null)throw QaCoordinationRules.Bad("Invalid QA owner/view tag.");return st;}
    static void Save(View3D v,State st){var e=new Entity(Store());var json=JsonSerializer.Serialize(st);e.Set("State",json);v.SetEntity(e);if(JsonSerializer.Serialize(Read(v))!=json)throw QaCoordinationRules.Bad("QA batch readback mismatch.");}
    static View3D? Find(Document d)=>new FilteredElementCollector(d).OfClass(typeof(View)).Cast<View>().Where(v=>v.Name==QaCoordinationRules.ViewName || v.Name==QaCoordinationRules.LegacyViewName).Select(v=>v is View3D {IsTemplate:false, IsPerspective:false} q?q:throw QaCoordinationRules.Bad("Reserved QA view name is occupied.")).SingleOrDefault();
    static long[] Ids(JsonElement op,string key)=>op.TryGetProperty(key,out var a)?a.EnumerateArray().Select(x=>x.GetInt64()).ToArray():[];
    public static void Validate(Document d,JsonElement op){QaCoordinationRules.Validate(op);var v=Find(d);if(v!=null)Read(v);
        if(QaCoordinationRules.Op(op)=="refresh_qa_coordination_view"){
            foreach(var id in QaCoordinationRules.Groups.SelectMany(g=>Ids(op,g)))if(d.GetElement(new ElementId(id)) is not Element e||e is ElementType or View or RevitLinkInstance||e.ViewSpecific||e.Category?.CategoryType!=CategoryType.Model)throw QaCoordinationRules.Bad("Invalid QA highlight target.");return;}
        if(v==null||op.GetProperty("viewId").GetInt64()!=v.Id.Value)throw QaCoordinationRules.Bad("Only the dedicated owned QA view is allowed.");
        var st=Read(v);bool exists=st.Batches.ContainsKey(op.GetProperty("batchId").GetString()!);
        if((QaCoordinationRules.Op(op)=="clear_qa_issue_markers")!=exists)throw QaCoordinationRules.Bad("Clear requires an existing own batch; place requires a new batch ID.");
        if(!exists&&st.Batches.Count>=100)throw QaCoordinationRules.Bad("Clear earlier QA batches first.");}
    public static object Execute(Document d,JsonElement op){Validate(d,op);var v=Find(d);var kind=QaCoordinationRules.Op(op);
        if(kind=="refresh_qa_coordination_view"){bool created=v==null;if(v==null){var t=new FilteredElementCollector(d).OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().First(z=>z.ViewFamily==ViewFamily.ThreeDimensional);
            v=View3D.CreateIsometric(d,t.Id);v.Name=QaCoordinationRules.ViewName;}
            var st=created?new State(Owner,v.Id.Value,new(),new()):Read(v);
            foreach(var old in st.Colored)if(d.GetElement(new ElementId(old))!=null)v.SetElementOverrides(new ElementId(old),new OverrideGraphicSettings());
            st.Colored.Clear();var links=new FilteredElementCollector(d).OfClass(typeof(RevitLinkInstance)).ToElementIds();
            foreach(var id in links){v.SetElementOverrides(id,new OverrideGraphicSettings().SetSurfaceTransparency(75));if(v.GetElementOverrides(id).Transparency!=75)throw QaCoordinationRules.Bad("Link transparency mismatch.");}
            Color[] colors=[new(75,150,205),new(52,211,153),new(75,220,250),new(240,80,100)];
            var solid=new FilteredElementCollector(d).OfClass(typeof(FillPatternElement)).Cast<FillPatternElement>().First(x=>x.GetFillPattern().IsSolidFill);
            for(int i=0;i<4;i++)foreach(var id in Ids(op,QaCoordinationRules.Groups[i])){var eid=new ElementId(id);var c=colors[i];var og=new OverrideGraphicSettings().SetProjectionLineColor(c).SetSurfaceForegroundPatternId(solid.Id).SetSurfaceForegroundPatternColor(c);v.SetElementOverrides(eid,og);var r=v.GetElementOverrides(eid);if(r.SurfaceForegroundPatternId!=solid.Id||r.SurfaceForegroundPatternColor.Red!=c.Red||r.SurfaceForegroundPatternColor.Green!=c.Green||r.SurfaceForegroundPatternColor.Blue!=c.Blue)throw QaCoordinationRules.Bad("Highlight readback mismatch.");st.Colored.Add(id);}
            Save(v,st);return new{viewId=v.Id.Value,created,highlighted=st.Colored.Count,linkCount=links.Count};}
        var state=Read(v!);var batch=op.GetProperty("batchId").GetString()!;
        if(kind=="clear_qa_issue_markers"){var count=JsonDocument.Parse(state.Batches[batch]).RootElement.GetArrayLength();state.Batches.Remove(batch);Save(v!,state);return new{viewId=v!.Id.Value,batchId=batch,removedCount=count,remainingBatchCount=state.Batches.Count};}
        var markers=op.GetProperty("markers");state.Batches.Add(batch,markers.GetRawText());Save(v!,state);
        var back=JsonDocument.Parse(Read(v!).Batches[batch]).RootElement;var rr=v!.RightDirection;var up=v.UpDirection;
        var pts=back.EnumerateArray().Select(m=>{var p=new XYZ(m.GetProperty("xMm").GetDouble(),m.GetProperty("yMm").GetDouble(),m.GetProperty("zMm").GetDouble());return new{x=p.DotProduct(rr),y=-p.DotProduct(up),number=m.GetProperty("number").GetInt32(),reason=m.GetProperty("reason").GetString()};}).ToList();
        var xmin=pts.Min(p=>p.x);var ymin=pts.Min(p=>p.y);var scale=Math.Min(920/Math.Max(1,pts.Max(p=>p.x)-xmin),620/Math.Max(1,pts.Max(p=>p.y)-ymin));
        var svg="<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1000 700'>"+string.Concat(pts.Select(p=>FormattableString.Invariant($"<g transform='translate({40+(p.x-xmin)*scale:F3} {40+(p.y-ymin)*scale:F3})'><title>{SecurityElement.Escape(p.reason)}</title><circle r='12' fill='#cf3c50'/><text text-anchor='middle' dy='4' fill='white'>{p.number}</text></g>")))+"</svg>";
        return new{viewId=v.Id.Value,batchId=batch,markers=back,markerCount=pts.Count,projected=pts,svg,representation="external_view_plane_overlay",creatorTag=Owner,modelElementsCreated=0,exportExcluded=true};}
}
