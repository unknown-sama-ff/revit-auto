using Autodesk.Revit.DB;
using System.Text.Json;

namespace RevitAutoV27;

internal static class Wave2HeatmapViewService
{
    private static readonly Dictionary<string,(Color color,string name)> Palette = new(StringComparer.Ordinal)
    {
        ["red"]=(new Color(209,57,58),"小于 2.20 m"),
        ["yellow"]=(new Color(239,182,61),"2.20 至 2.40 m"),
                ["green"]=(new Color(41,153,112),"大于 2.40 m"),
        ["no_mep"]=(new Color(178,225,183),"无机电遮挡"),
        ["geometry_review"]=(new Color(179,147,205),"实体待复核"),
        ["unknown"]=(new Color(165,169,177),"未能判定"),
        ["structural_reference"]=(new Color(124,149,171),"结构面参考（非完成面）")
    };

    internal static void Validate(Document doc, JsonElement op)
    {
        _=Wave2HeatmapViewRules.Parse(op);
        if(ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw new BridgeException("coordination_required","Enable detailed coordination before creating its native report view.");
        if(JsonDefaults.Int64(op,"sourceRevision")!=RevitCommandRouter.Revision(doc))
            throw new BridgeException("invalid_document_read_pin","The source heatmap is stale.");
        var name=JsonDefaults.String(op,"name");
        using var views=new FilteredElementCollector(doc);
        if(views.OfClass(typeof(View)).Cast<View>().Any(v=>StringComparer.OrdinalIgnoreCase.Equals(v.Name,name)))
            throw new BridgeException("duplicate_wave2_report_view","Use a new dedicated heatmap report view name.");
    }

    internal static OperationReceipt Execute(Document doc, JsonElement op)
    {
        Validate(doc,op);
        var rows=Wave2HeatmapViewRules.Parse(op);
        using var f=new FilteredElementCollector(doc);
        var vt=f.OfClass(typeof(ViewFamilyType)).Cast<ViewFamilyType>().FirstOrDefault(t=>t.ViewFamily==ViewFamily.Drafting);
        using var g=new FilteredElementCollector(doc);
        var template=g.OfClass(typeof(FilledRegionType)).Cast<FilledRegionType>().FirstOrDefault();
        using var k=new FilteredElementCollector(doc);
        var fill=k.OfClass(typeof(FillPatternElement)).Cast<FillPatternElement>().FirstOrDefault(t=>t.GetFillPattern().IsSolidFill);
        using var notes=new FilteredElementCollector(doc);
        var noteType=notes.OfClass(typeof(TextNoteType)).Cast<TextNoteType>().FirstOrDefault();
        if(vt is null||template is null||fill is null||noteType is null)
            throw new BridgeException("wave2_native_report_inputs_missing","Drafting view, filled-region, solid-fill and text types are required.");
        var name=JsonDefaults.String(op,"name")!;
        var view=ViewDrafting.Create(doc,vt.Id); view.Name=name; view.Scale=100;
        var added = new List<long>{view.Id.Value};
        double minX=rows.Min(x=>x.X)-500, top=rows.Max(x=>x.Y)+500;
        XYZ X(double x,double y)=>new(x/304.8,y/304.8,0);
        CurveLoop FillLoop(double a,double b,double c,double d)
        {
            var p=new[]{X(a,b),X(c,b),X(c,d),X(a,d)};
            var loop=new CurveLoop();for(var i=0;i<4;i++)loop.Append(Line.CreateBound(p[i],p[(i+1)%4]));
            return loop;
        }
        void Place(FilledRegionType type,List<CurveLoop> loops)
        {
            try {
                var fam=FilledRegion.Create(doc,type.Id,view.Id,loops);
                if(fam.OwnerViewId!=view.Id||fam.GetTypeId()!=type.Id)
                    throw new BridgeException("wave2_report_readback_failed","Filled region owner or type did not match.");
                added.Add(fam.Id.Value);
            }
            finally {foreach(var l in loops)l.Dispose();}
        }
        void Note(double x,double y,string text) => added.Add(TextNote.Create(doc,view.Id,X(x,y),text,noteType.Id).Id.Value);
        Note(minX,top+3800,"净高协调复核（1 m 网格中心点）｜不代替连续空间校核");
        int li=0;
        foreach(var (band,info) in Palette)
        {
            var type=(FilledRegionType)template.Duplicate(name+"-"+band);
            type.ForegroundPatternId=fill.Id;
            type.ForegroundPatternColor=info.color;
            if(type.ForegroundPatternId!=fill.Id||type.ForegroundPatternColor.Red!=info.color.Red||
                type.ForegroundPatternColor.Green!=info.color.Green||type.ForegroundPatternColor.Blue!=info.color.Blue)
                throw new BridgeException("wave2_report_readback_failed","Native palette did not round-trip.");
            added.Add(type.Id.Value);
            foreach(var chunk in rows.Where(r=>r.Band==band).Chunk(60))
                Place(type,chunk.Select(r=>FillLoop(r.X-498,r.Y-498,r.X+(r.Cells-1)*1000+498,r.Y+498)).ToList());
            var lx=minX+li++*3850;
            Place(type,[FillLoop(lx,top+2000,lx+350,top+2350)]);
            Note(lx+470,top+2360,info.name);
        }
        return new(added,[]) { Evidence = new { viewId=view.Id.Value, viewName=view.Name, cellCount=rows.Sum(r=>r.Cells),
            sourceRevision=JsonDefaults.Int64(op,"sourceRevision"), physicalGeometryChanged=false, linkedModelModified=false, saved=false } };
    }
}
