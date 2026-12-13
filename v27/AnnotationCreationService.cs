using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled 2D TextNote and DetailCurve creation selectively adapted from bimwright/rvt-mcp
// commit b44ee0b8032f0603f8e52656bc05ab43aa599263 (CreateTextNoteHandler, CreateDetailLineHandler;
// Apache-2.0). Removes implicit ActiveView/default-type selection and independent transactions,
// enforces explicit view-plane tolerance, and repeats readback inside the shared transaction group.
internal sealed class AnnotationCreationService
{
    private sealed record Binding(
        long ElementId,
        string UniqueId,
        string Kind,
        string ViewUniqueId,
        string? TypeOrStyleUniqueId,
        AnnotationPointMm ProjectedPrimaryMm,
        AnnotationPointMm? ProjectedSecondaryMm,
        TextNoteInput? TextInput,
        DetailLineInput? LineInput, long? SwatchId = null);

    private readonly List<Binding> completed = [];
    private readonly List<Action> draftingChecks=[];
    private Document? capturedDocument;

    private static BridgeException Invalid(string message) => AnnotationCreationRules.Invalid(message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);
    private static AnnotationPointMm PointMm(XYZ p) => new(JsonDefaults.InternalToMm(p.X), JsonDefaults.InternalToMm(p.Y), JsonDefaults.InternalToMm(p.Z));
    private static XYZ ToXyz(AnnotationPointMm p) => new(Mm(p.XMm), Mm(p.YMm), Mm(p.ZMm));

    public static void Validate(Document doc, JsonElement op)
    {
        if (!doc.IsValidObject || doc.IsFamilyDocument)
            throw Invalid("2D annotation creation requires a valid project document.");
        var kind = JsonDefaults.String(op, "operationType");
        if (kind == "create_text_note")
        {
            var input = AnnotationCreationRules.ValidateTextNote(op);
            var view = RequireHostView(doc, input.ViewId);
            var textType = RequireElement<TextNoteType>(doc, input.TextTypeId, "textTypeId");
            if (input.WidthMm is double widthMm)
            {
                var minMm = JsonDefaults.InternalToMm(TextElement.GetMinimumAllowedWidth(doc, textType.Id));
                var maxMm = JsonDefaults.InternalToMm(TextElement.GetMaximumAllowedWidth(doc, textType.Id));
                if (widthMm < minMm - 1e-6 || widthMm > maxMm + 1e-6)
                    throw Invalid($"widthMm ({widthMm}) is outside Revit's allowed range [{minMm}, {maxMm}] mm for this TextNoteType.");
            }
            _ = ProjectOntoViewPlane(view, input.Point, "point");
            if(input.Legend is not null)throw Invalid("DrawingSheet does not support native filled regions; use the guarded draftingLegend path.");
            if(input.DraftingLegend is {} draft) ValidateDraftingLegend(doc,view,draft);
        }
        else if (kind == "create_detail_line")
        {
            var input = AnnotationCreationRules.ValidateDetailLine(op);
            var view = RequireHostView(doc, input.ViewId);
            if (input.LineStyleId is long styleId)
                _ = RequireLineStyle(doc, styleId);
            var start = ProjectOntoViewPlane(view, input.Start, "start");
            var end = ProjectOntoViewPlane(view, input.End, "end");
            if (start.DistanceTo(end) <= doc.Application.ShortCurveTolerance)
                throw Invalid("Projected detail line length is shorter than Revit's ShortCurveTolerance.");
        }
        else
        {
            throw Invalid("Expected create_text_note or create_detail_line.");
        }
    }

    public static object Preview(Document doc, JsonElement op)
    {
        Validate(doc, op);
        var kind = JsonDefaults.String(op, "operationType")!;
        if (kind == "create_text_note")
        {
            var input = AnnotationCreationRules.ValidateTextNote(op);
            var view = RequireHostView(doc, input.ViewId);
            var textType = RequireElement<TextNoteType>(doc, input.TextTypeId, "textTypeId");
            var projected = ProjectOntoViewPlane(view, input.Point, "point");
            return new
            {
                operationType = kind,
                viewId = view.Id.Value,
                viewName = view.Name,
                viewType = view.ViewType.ToString(),
                textTypeId = textType.Id.Value,
                textTypeName = textType.Name,
                projectedPointMm = PointMm(projected),
                widthMm = input.WidthMm,
                rotationDegrees = input.RotationDegrees,
                coordinateFrame = "Revit internal/project origin (or sheet/drafting XY), millimeters",
                nativeAcceptance = false,
                visualLayoutVerified = false,
                allModelSideEffectsVerified = false
            };
        }
        var lineInput = AnnotationCreationRules.ValidateDetailLine(op);
        var lineView = RequireHostView(doc, lineInput.ViewId);
        var style = lineInput.LineStyleId is long id ? RequireLineStyle(doc, id) : null;
        var projectedStart = ProjectOntoViewPlane(lineView, lineInput.Start, "start");
        var projectedEnd = ProjectOntoViewPlane(lineView, lineInput.End, "end");
        return new
        {
            operationType = kind,
            viewId = lineView.Id.Value,
            viewName = lineView.Name,
            viewType = lineView.ViewType.ToString(),
            lineStyleId = style?.Id.Value,
            lineStyleName = style?.Name,
            projectedStartMm = PointMm(projectedStart),
            projectedEndMm = PointMm(projectedEnd),
            coordinateFrame = "Revit internal/project origin (or sheet/drafting XY), millimeters",
            nativeAcceptance = false,
            visualLayoutVerified = false,
            allModelSideEffectsVerified = false
        };
    }

    internal OperationReceipt Create(Document doc, JsonElement op)
    {
        Validate(doc, op);
        if (!doc.IsModifiable)
            throw Invalid("The plan executor must own an active native transaction.");
        RequireDocument(doc, capture: true);
        var kind = JsonDefaults.String(op, "operationType")!;

        Binding binding;
        if (kind == "create_text_note")
        {
            var input = AnnotationCreationRules.ValidateTextNote(op);
            var view = RequireHostView(doc, input.ViewId);
            var textType = RequireElement<TextNoteType>(doc, input.TextTypeId, "textTypeId");
            var pos = ProjectOntoViewPlane(view, input.Point, "point");
            if(input.DraftingLegend is {} draft)return CreateDraftingLegend(doc,(ViewSheet)view,textType,input,draft,pos);
            var note = input.WidthMm is double widthMm
                ? TextNote.Create(doc, view.Id, pos, Mm(widthMm), input.Text, textType.Id)
                : TextNote.Create(doc, view.Id, pos, input.Text, textType.Id);
            if (note is null || !note.IsValidObject)
                throw Invalid("Revit did not create a TextNote.");
            if (Math.Abs(input.RotationDegrees) > 1e-6)
            {
                var axisDir = (view is ViewSheet or ViewDrafting || view.ViewDirection.GetLength() < 1e-6)
                    ? XYZ.BasisZ
                    : view.ViewDirection.Normalize();
                using var axis = Line.CreateBound(pos, pos + axisDir);
                ElementTransformUtils.RotateElement(doc, note.Id, axis, input.RotationDegrees * Math.PI / 180.0);
            }
            long? swatchId=null;
            if(input.Legend is {} legend){
                var (fill,color)=ReadLegendStyle(doc,view,legend);
                var b=legend.BoxMm;
                XYZ P(double x,double y)=>ProjectOntoViewPlane(view,new AnnotationPointMm(x,y,0),"legendSwatch");
                var pts=new[]{P(b[0],b[1]),P(b[2],b[1]),P(b[2],b[3]),P(b[0],b[3])};
                using var outer=new CurveLoop();
                for(int i=0;i<4;i++){using var edge=Line.CreateBound(pts[i],pts[(i+1)%4]);outer.Append(edge);}
                var region=FilledRegion.Create(doc,new ElementId(legend.RegionTypeId),view.Id,[outer])
                    ??throw Invalid("Native legend region was not created.");
                using var g=new OverrideGraphicSettings().SetSurfaceForegroundPatternId(fill).SetSurfaceForegroundPatternColor(color)
                    .SetSurfaceForegroundPatternVisible(true).SetProjectionLineColor(color);
                view.SetElementOverrides(region.Id,g);
                swatchId=region.Id.Value;
            }
            doc.Regenerate();
            binding = new(note.Id.Value, note.UniqueId, kind, view.UniqueId, textType.UniqueId,
                PointMm(pos), null, input, null, swatchId);
        }
        else
        {
            var input = AnnotationCreationRules.ValidateDetailLine(op);
            var view = RequireHostView(doc, input.ViewId);
            var style = input.LineStyleId is long styleId ? RequireLineStyle(doc, styleId) : null;
            var start = ProjectOntoViewPlane(view, input.Start, "start");
            var end = ProjectOntoViewPlane(view, input.End, "end");
            using var line = Line.CreateBound(start, end);
            var detailCurve = doc.Create.NewDetailCurve(view, line)
                ?? throw Invalid("Revit did not create a DetailCurve.");
            if (style is not null)
                detailCurve.LineStyle = style;
            doc.Regenerate();
            binding = new(detailCurve.Id.Value, detailCurve.UniqueId, kind, view.UniqueId, style?.UniqueId,
                PointMm(start), PointMm(end), null, input);
        }

        var evidence = Verify(doc, binding, "immediate-after-creation");
        completed.Add(binding);
        return binding.SwatchId is long swatch
            ? new OperationReceipt([binding.ElementId,swatch],[]){Evidence=evidence}
            : OperationReceipt.New(binding.ElementId) with { Evidence = evidence };
    }

    internal object? VerifyCompleted(Document doc, string phase)
    {
        foreach(var verify in draftingChecks)verify();
        if (completed.Count == 0) return null;
        RequireDocument(doc, capture: true);
        var elements = completed.Select(b => Verify(doc, b, phase)).ToArray();
        return new
        {
            phase,
            verifiedElementCount = elements.Length,
            nativeReadbackVerified = true,
            visualLayoutVerified = false,
            allModelSideEffectsVerified = false,
            elements
        };
    }

    internal static object? Inspect(Element element)
    {
        if (element is TextNote note)
        {
            try
            {
                var actual = ReadTextNote(note);
                return NativeReadSnapshot.Freeze(new
                {
                    supported = true,
                    kind = "create_text_note",
                    native = actual,
                    visualLayoutVerified = false,
                    allModelSideEffectsVerified = false
                });
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex) { return new { supported = false, reason = ex.Message }; }
        }
        if (element is DetailCurve curve)
        {
            try
            {
                var actual = ReadDetailLine(curve);
                return NativeReadSnapshot.Freeze(new
                {
                    supported = true,
                    kind = "create_detail_line",
                    native = actual,
                    visualLayoutVerified = false,
                    allModelSideEffectsVerified = false
                });
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex) { return new { supported = false, reason = ex.Message }; }
        }
        return null;
    }

    private static object Verify(Document doc, Binding binding, string phase)
    {
        if (binding.Kind == "create_text_note")
        {
            var input = binding.TextInput!;
            var view = RequireHostView(doc, input.ViewId);
            var textType = RequireElement<TextNoteType>(doc, input.TextTypeId, "textTypeId");
            if (view.UniqueId != binding.ViewUniqueId || textType.UniqueId != binding.TypeOrStyleUniqueId)
                throw Invalid("Target view or text type identity changed before annotation verification.");
            if (doc.GetElement(new ElementId(binding.ElementId)) is not TextNote { IsValidObject: true } note)
                throw Invalid("Created TextNote disappeared or became invalid before verification.");
            var actual = ReadTextNote(note);
            AnnotationCreationRules.RequireTextNote(input, binding.ProjectedPrimaryMm, binding.UniqueId, actual);
            long[] excludedPaperMetadata=[];
            if(input.SheetReservationMm is {} slot) {
                excludedPaperMetadata=VerifySheetReservation(doc,view,note,slot,input.Legend,binding.SwatchId);
                var angle=input.RotationDegrees*Math.PI/180;
                var predicted=new XYZ(-Math.Sin(angle),Math.Cos(angle),0);
                if(note.UpDirection.Normalize().DotProduct(predicted)<1-1e-8)
                    throw Invalid("Sheet note native orientation differs from reviewed direction.");
            }
            return NativeReadSnapshot.Freeze(new
            {
                phase,
                elementId = actual.ElementId,
                uniqueId = actual.UniqueId,
                kind = binding.Kind,
                native = actual,
                nonPrintableSheetMetadataIds=excludedPaperMetadata,
                swatchId=binding.SwatchId,
                nativeReadbackVerified = true,
                visualLayoutVerified = false,
                allModelSideEffectsVerified = false
            });
        }
        else
        {
            var input = binding.LineInput!;
            var view = RequireHostView(doc, input.ViewId);
            if (view.UniqueId != binding.ViewUniqueId)
                throw Invalid("Target view identity changed before detail line verification.");
            if (input.LineStyleId is long styleId)
            {
                var style = RequireLineStyle(doc, styleId);
                if (style.UniqueId != binding.TypeOrStyleUniqueId)
                    throw Invalid("Line style identity changed before detail line verification.");
            }
            if (doc.GetElement(new ElementId(binding.ElementId)) is not DetailCurve { IsValidObject: true } curve)
                throw Invalid("Created DetailCurve disappeared or became invalid before verification.");
            var actual = ReadDetailLine(curve);
            AnnotationCreationRules.RequireDetailLine(input, binding.ProjectedPrimaryMm, binding.ProjectedSecondaryMm!.Value, binding.UniqueId, actual);
            return NativeReadSnapshot.Freeze(new
            {
                phase,
                elementId = actual.ElementId,
                uniqueId = actual.UniqueId,
                kind = binding.Kind,
                native = actual,
                nativeReadbackVerified = true,
                visualLayoutVerified = false,
                allModelSideEffectsVerified = false
            });
        }
    }

    private static void ValidateDraftingLegend(Document doc,View view,DraftingLegendInput draft)
    {
        if(view is not ViewSheet || doc.GetElement(new ElementId(draft.DraftingTypeId)) is not ViewFamilyType { ViewFamily: ViewFamily.Drafting } ||
           doc.GetElement(new ElementId(draft.ViewportTypeId)) is not ElementType vp ||
           vp.get_Parameter(BuiltInParameter.VIEWPORT_ATTR_SHOW_LABEL)?.AsInteger()!=0)
            throw Invalid("Drafting legend needs a known drafting type and existing native no-title viewport type.");
        foreach(var row in draft.Rows)_=ReadLegendStyle(doc,view,new(draft.SourceViewId,row.FilterId,draft.RegionTypeId,[]));
    }

    private OperationReceipt CreateDraftingLegend(Document doc,ViewSheet sheet,TextNoteType textType,TextNoteInput input,DraftingLegendInput draft,XYZ pos)
    {
        ValidateDraftingLegend(doc,sheet,draft);
        var slot=input.SheetReservationMm!;
        if(slot[2]-slot[0]<85||slot[3]-slot[1]<95)throw Invalid("Drafting legend pocket is smaller than 85x95 mm.");
        var suffix=Guid.NewGuid().ToString("N")[..8];
        var view=ViewDrafting.Create(doc,new ElementId(draft.DraftingTypeId));
        view.Name="机电分系统图例 "+suffix;
        view.Scale=1;
        var created=new List<long>{view.Id.Value};
        var witnesses=new List<(ElementId Region,ElementId Note,ElementId Style,long Filter,string Label)>();
        for(int i=0;i<draft.Rows.Length;i++){
            var row=draft.Rows[i];
            var (fill,color)=ReadLegendStyle(doc,sheet,new(draft.SourceViewId,row.FilterId,draft.RegionTypeId,[]));
            var style=(FilledRegionType)((FilledRegionType)doc.GetElement(new ElementId(draft.RegionTypeId))).Duplicate("机电图例色块 "+suffix+"-"+i);
            style.ForegroundPatternId=fill;style.ForegroundPatternColor=color;
            var y=-i*10.0;
            XYZ P(double xx,double yy)=>new(Mm(xx),Mm(yy),0);
            var pts=new[]{P(0,y-7),P(12,y-7),P(12,y-1),P(0,y-1)};
            using var loop=new CurveLoop();
            for(int j=0;j<4;j++){using var e=Line.CreateBound(pts[j],pts[(j+1)%4]);loop.Append(e);}
            var region=FilledRegion.Create(doc,style.Id,view.Id,[loop])??throw Invalid("Drafting legend region failed.");
            var note=TextNote.Create(doc,view.Id,P(17,y),Mm(40),row.Label,textType.Id)??throw Invalid("Drafting legend label failed.");
            created.AddRange([style.Id.Value,region.Id.Value,note.Id.Value]);
            witnesses.Add((region.Id,note.Id,style.Id,row.FilterId,row.Label));
        }
        doc.Regenerate();
        if(!Viewport.CanAddViewToSheet(doc,sheet.Id,view.Id))throw Invalid("Drafting legend cannot be placed on sheet.");
        var viewport=Viewport.Create(doc,sheet.Id,view.Id,pos);
        viewport.ChangeTypeId(new ElementId(draft.ViewportTypeId));
        viewport.SetBoxCenter(pos);
        doc.Regenerate();
        created.Add(viewport.Id.Value);
        var viewId=view.Id;var viewportId=viewport.Id;
        void Verify(){
            if(doc.GetElement(viewId) is not ViewDrafting v || v.Scale!=1 || doc.GetElement(viewportId) is not Viewport vp ||
               vp.ViewId!=viewId||vp.SheetId!=sheet.Id||vp.GetTypeId().Value!=draft.ViewportTypeId)
                throw Invalid("Native drafting legend or no-title viewport identity changed.");
            ValidateDraftingLegend(doc,sheet,draft);
            _=VerifySheetReservation(doc,sheet,vp,slot,null,null);
            var bounds=new List<(double X0,double Y0,double X1,double Y1)>();
            void Record(Element e){
                using var b=e.get_BoundingBox(v)??throw Invalid("Missing legend row native bounds.");
                using var tr=b.Transform;
                var p=(from x in new[]{b.Min.X,b.Max.X} from y in new[]{b.Min.Y,b.Max.Y} from z in new[]{b.Min.Z,b.Max.Z}
                    select tr.OfPoint(new XYZ(x,y,z))).ToArray();
                var q=(X0:p.Min(t=>t.X),Y0:p.Min(t=>t.Y),X1:p.Max(t=>t.X),Y1:p.Max(t=>t.Y));
                if(bounds.Any(k=>Math.Min(k.X1,q.X1)>Math.Max(k.X0,q.X0)&&Math.Min(k.Y1,q.Y1)>Math.Max(k.Y0,q.Y0)))
                    throw Invalid("Legend labels or color swatches overlap inside drafting view.");
                bounds.Add(q);
            }
            foreach(var w in witnesses){
                var (fill,c)=ReadLegendStyle(doc,sheet,new(draft.SourceViewId,w.Filter,draft.RegionTypeId,[]));
                if(doc.GetElement(w.Style) is not FilledRegionType st)
                    throw Invalid("Drafting legend native type missing for source filter "+w.Filter);
                if(st.ForegroundPatternId!=fill)
                    throw Invalid($"Drafting legend pattern changed for source filter {w.Filter}: got {st.ForegroundPatternId.Value}, expected {fill.Value}.");
                var sw=st.ForegroundPatternColor;
                if(sw.Red!=c.Red||sw.Green!=c.Green||sw.Blue!=c.Blue)
                    throw Invalid($"Drafting legend RGB changed for source filter {w.Filter}: got {sw.Red}/{sw.Green}/{sw.Blue}, expected {c.Red}/{c.Green}/{c.Blue}.");
                if(doc.GetElement(w.Region) is not FilledRegion r||r.GetTypeId()!=w.Style||r.OwnerViewId!=viewId)
                    throw Invalid("Drafting legend native region ownership or type changed for source filter "+w.Filter);
                if(doc.GetElement(w.Note) is not TextNote t||t.OwnerViewId!=viewId||t.GetTypeId()!=textType.Id)
                    throw Invalid("Drafting legend native label ownership or type changed for source filter "+w.Filter);
                var nativeText=AnnotationCreationRules.NormalizeNativeText(t.Text);
                if(nativeText.EndsWith('\r'))nativeText=nativeText[..^1]; // Revit may append one paragraph terminator.
                if(!string.Equals(nativeText,AnnotationCreationRules.NormalizeNativeText(w.Label),StringComparison.Ordinal))
                    throw Invalid("Drafting legend native label text changed for source filter "+w.Filter);
                Record(t); Record(r);
            }
        }
        Verify();
        draftingChecks.Add(Verify);
        return new OperationReceipt(created,[]){ VerifyBimReadback=Verify,
            Evidence=new {sheetId=sheet.Id.Value,draftingViewId=viewId.Value,viewportId=viewportId.Value,filterCount=witnesses.Count, nativeReservedLayoutVerified=true} };
    }

    private static (ElementId fill,Color color) ReadLegendStyle(Document doc,View view,LegendSwatchInput spec)
    {
        if(view is not ViewSheet sheet || !sheet.GetAllPlacedViews().Contains(new ElementId(spec.SourceViewId)) ||
           doc.GetElement(new ElementId(spec.SourceViewId)) is not ViewPlan source ||
           doc.GetElement(new ElementId(spec.RegionTypeId)) is not FilledRegionType)
            throw Invalid("Legend requires a placed plan and loaded native filled region type.");
        var id=new ElementId(spec.FilterId);
        if(!source.GetFilters().Contains(id)||!source.GetIsFilterEnabled(id)||!source.GetFilterVisibility(id))
            throw Invalid("Legend filter is not active in the placed source plan.");
        using var g=source.GetFilterOverrides(id);
        var fill=g.SurfaceForegroundPatternId;
        var c=g.SurfaceForegroundPatternColor;
        if(!g.IsSurfaceForegroundPatternVisible||!c.IsValid||doc.GetElement(fill) is not FillPatternElement f||!f.GetFillPattern().IsSolidFill)
            throw Invalid("Legend source filter lacks visible native solid fill.");
        return(fill,c);
    }

    private static long[] VerifySheetReservation(Document doc,View view,Element note,double[] slot,LegendSwatchInput? legend,long? swatchId)
    {
        if(view is not ViewSheet sheet)throw Invalid("Paper reservation requires a native sheet.");
        static double[] Rect(XYZ a,XYZ b)=>[JsonDefaults.InternalToMm(a.X),JsonDefaults.InternalToMm(a.Y),JsonDefaults.InternalToMm(b.X),JsonDefaults.InternalToMm(b.Y)];
        static double[] Box(Element e,View v){
            using var b=e.get_BoundingBox(v)??throw Invalid("Missing paper geometry for "+e.Id.Value);
            using var t=b.Transform;
            var ps=(from x in new[]{b.Min.X,b.Max.X} from y in new[]{b.Min.Y,b.Max.Y} from z in new[]{b.Min.Z,b.Max.Z} select t.OfPoint(new XYZ(x,y,z))).ToArray();
            return Rect(new XYZ(ps.Min(p=>p.X),ps.Min(p=>p.Y),0),new XYZ(ps.Max(p=>p.X),ps.Max(p=>p.Y),0));
        }
        static bool Inside(double[] r,double[] s)=>r[0]>=s[0] && r[1]>=s[1] && r[2]<=s[2] && r[3]<=s[3];
        static bool Clear(double[] a,double[] b)=>Math.Max(Math.Max(b[0]-a[2],a[0]-b[2]),Math.Max(b[1]-a[3],a[1]-b[3]))>=15;
        using var owned=new FilteredElementCollector(doc);
        var elements=owned.OwnedByView(sheet.Id).WhereElementIsNotElementType().ToElements();
        var title=elements.Where(e=>e.Category?.BuiltInCategory==BuiltInCategory.OST_TitleBlocks).ToArray();
        if(title.Length!=1)throw Invalid("Exactly one title block required.");
        var frame=Box(title[0],view);
        var strip=95.0;
        var revisionDefinitions=new Dictionary<ElementId,ViewSchedule>();
        var revisionDependencies=new Dictionary<ElementId,ViewSchedule>();
        foreach(var schedule in elements.OfType<ScheduleSheetInstance>().Where(e=>e.IsTitleblockRevisionSchedule)){
            var s=Box(schedule,view); // Visible schedule placement is always measured and checked.
            if(doc.GetElement(schedule.ScheduleId) is ViewSchedule definition &&
               definition.IsTitleblockRevisionSchedule && definition.OwnerViewId==sheet.Id){
                revisionDefinitions.TryAdd(definition.Id,definition);
                foreach(var dependency in definition.GetDependentElements(null).Concat(schedule.GetDependentElements(null)))
                    if(dependency!=definition.Id)revisionDependencies.TryAdd(dependency,definition);
            }
            if(s[0]>(frame[0]+frame[2])/2 && s[2]<=frame[2]+.01) strip=Math.Max(strip,frame[2]-s[0]);
        }
        var area=new[]{frame[0]+25,frame[1]+15,frame[2]-15-strip,frame[3]-15};
        double[] r;
        if(note is Viewport legendViewport){using var nativeBox=legendViewport.GetBoxOutline();r=Rect(nativeBox.MinimumPoint,nativeBox.MaximumPoint);}
        else r=Box(note,view);
        if(legend is not null){
            if(swatchId is not long rid||doc.GetElement(new ElementId(rid)) is not FilledRegion region ||
               region.OwnerViewId!=view.Id || region.GetTypeId().Value!=legend.RegionTypeId)throw Invalid("Legend swatch native readback missing.");
            var sr=Box(region,view);
            if(!Inside(sr,slot)||sr[2]+.25>r[0]||!sr.Zip(legend.BoxMm).All(p=>Math.Abs(p.First-p.Second)<.5))
                throw Invalid("Legend swatch is displaced or overlaps its label.");
            var (fill,color)=ReadLegendStyle(doc,view,legend);
            using var g=view.GetElementOverrides(region.Id);
            var c=g.SurfaceForegroundPatternColor;
            if(!g.IsSurfaceForegroundPatternVisible||g.SurfaceForegroundPatternId!=fill||!c.IsValid||
               c.Red!=color.Red||c.Green!=color.Green||c.Blue!=color.Blue)
                throw Invalid("Legend native solid color readback mismatch.");
            r=[Math.Min(sr[0],r[0]),Math.Min(sr[1],r[1]),Math.Max(sr[2],r[2]),Math.Max(sr[3],r[3])];
        }
        if(!Inside(slot,area) || !Inside(r,slot))throw Invalid("Note escaped paper reservation or title block inset.");
        using var printable=new FilteredElementCollector(doc,sheet.Id);
        var visible=printable.WhereElementIsNotElementType().ToElementIds().ToHashSet();
        var excluded=new List<long>();
        foreach(var e in elements.Where(x=>x.Id!=note.Id && x.Id!=title[0].Id && x.Id.Value!=swatchId)){
            // Sheet-owned work-plane metadata has no printable geometry.
            if(e is SketchPlane && e.Category is null && e.OwnerViewId==sheet.Id)continue;
            if(e is ViewSchedule && revisionDefinitions.ContainsKey(e.Id))continue;
            if(e.GetType()==typeof(Element) && e.Category is null && e.OwnerViewId==sheet.Id &&
               revisionDependencies.TryGetValue(e.Id,out var source) && (e.GetTypeId()==source.GetTypeId() || e.GetTypeId()==ElementId.InvalidElementId) &&
               e.Name==source.Name && e.get_BoundingBox(view) is null)continue;
            if(e is GraphicsStyle && e.Category is null && e.OwnerViewId==sheet.Id &&
               e.GetTypeId()==ElementId.InvalidElementId && !visible.Contains(e.Id) &&
               revisionDefinitions.Values.Any(d=>d.Name==e.Name) && HasNoSheetGeometry(e,sheet)){
                excluded.Add(e.Id.Value);
                continue;
            }
            if(IsEmptySheetMetadata(e,sheet,visible.Contains(e.Id))){
                excluded.Add(e.Id.Value);
                continue;
            }
            if(e is Viewport vp){
                using var body=vp.GetBoxOutline();using var label=vp.GetLabelOutline();
                if(!Clear(r,Rect(body.MinimumPoint,body.MaximumPoint)) || !Clear(r,Rect(label.MinimumPoint,label.MaximumPoint)))
                    throw Invalid("Reserved note conflicts with a viewport or its title.");
            }else if(!Clear(r,Box(e,view)))throw Invalid("Reserved note conflicts with sheet object "+e.Id.Value);
        }
        return excluded.Order().ToArray();
    }

    internal static void RequireNonOverlappingTagHead(Document doc,View view,IndependentTag tag)
    {
        static double[] PaperBounds(View v, Element e){
            using var b=e.get_BoundingBox(v)??throw Invalid("Native tag label geometry unavailable.");
            using var t=b.Transform;
            var p=(from x in new[]{b.Min.X,b.Max.X} from y in new[]{b.Min.Y,b.Max.Y} from z in new[]{b.Min.Z,b.Max.Z}
                select t.OfPoint(new XYZ(x,y,z))-v.Origin).ToArray();
            var xs=p.Select(q=>q.DotProduct(v.RightDirection)).ToArray();
            var ys=p.Select(q=>q.DotProduct(v.UpDirection)).ToArray();
            return [xs.Min(),ys.Min(),xs.Max(),ys.Max()];
        }
        var r=PaperBounds(view,tag);
        using var crop=view.CropBox;
        if(!view.CropBoxActive||crop is null)throw Invalid("Active crop required for checked native leader.");
        using var transform=crop.Transform;
        var points=(from x in new[]{crop.Min.X,crop.Max.X} from y in new[]{crop.Min.Y,crop.Max.Y} from z in new[]{crop.Min.Z,crop.Max.Z}
            select transform.OfPoint(new XYZ(x,y,z))-view.Origin).ToArray();
        var cx=points.Select(q=>q.DotProduct(view.RightDirection)).ToArray();
        var cy=points.Select(q=>q.DotProduct(view.UpDirection)).ToArray();
        if(r[0]<cx.Min()||r[2]>cx.Max()||r[1]<cy.Min()||r[3]>cy.Max())
            throw Invalid("Native MEP tag extends beyond the measured crop.");
        using var collector=new FilteredElementCollector(doc,view.Id);
        var obstacles=collector.WhereElementIsNotElementType().Where(e=>e.Id!=tag.Id&&e.OwnerViewId==view.Id&&e is TextNote or Dimension or IndependentTag).Take(2001).ToArray();
        if(obstacles.Length>2000)throw Invalid("Native annotation occupancy exceeds bounded evidence.");
        foreach(var other in obstacles){
            var s=PaperBounds(view,other);
            if(Math.Min(r[2],s[2])-Math.Max(r[0],s[0])>0 && Math.Min(r[3],s[3])-Math.Max(r[1],s[1])>0)
                throw Invalid("Native attached leader overlaps annotation "+other.Id.Value);
        }
    }

    internal static bool IsEmptySheetMetadata(Element e,ViewSheet sheet,bool visible)
    {
        if(visible || e.GetType()!=typeof(Element) || e.OwnerViewId!=sheet.Id || e.Category is not null ||
           e.GetTypeId()!=ElementId.InvalidElementId || !string.IsNullOrEmpty(e.Name))return false;
        return HasNoSheetGeometry(e,sheet);
    }

    private static bool HasNoSheetGeometry(Element e,ViewSheet sheet)
    {
        using var bounds=e.get_BoundingBox(sheet);
        if(bounds is not null)return false;
        using var options=new Options { View=sheet, IncludeNonVisibleObjects=false };
        using var geo=e.get_Geometry(options);
        if(geo is not null)foreach(var item in geo)if(item is not null)return false;
        return true;
    }

    private static TextNoteReadback ReadTextNote(TextNote note)
    {
        if (!note.IsValidObject) throw Invalid("TextNote is invalid.");
        return new(
            note.Id.Value,
            note.UniqueId,
            note.OwnerViewId.Value,
            note.GetTypeId().Value,
            note.Text ?? string.Empty,
            PointMm(note.Coord),
            JsonDefaults.InternalToMm(note.Width));
    }

    private static DetailLineReadback ReadDetailLine(DetailCurve curve)
    {
        if (!curve.IsValidObject) throw Invalid("DetailCurve is invalid.");
        if (curve.GeometryCurve is not Line { IsBound: true } line)
            throw Invalid("DetailCurve geometry is not a bounded line.");
        return new(
            curve.Id.Value,
            curve.UniqueId,
            curve.OwnerViewId.Value,
            curve.LineStyle?.Id.Value ?? -1,
            PointMm(line.GetEndPoint(0)),
            PointMm(line.GetEndPoint(1)),
            JsonDefaults.InternalToMm(line.Length));
    }

    private static View RequireHostView(Document doc, long viewId)
    {
        var view = RequireElement<View>(doc, viewId, "viewId");
        if (view.IsTemplate)
            throw Invalid("Cannot place 2D annotations on a view template.");
        if (view is View3D or ViewSchedule ||
            view.ViewType is ViewType.ThreeD or ViewType.Schedule or ViewType.PanelSchedule or ViewType.ColumnSchedule
                or ViewType.ProjectBrowser or ViewType.SystemBrowser or ViewType.Legend or ViewType.Internal
                or ViewType.Undefined or ViewType.Rendering or ViewType.Walkthrough or ViewType.Report
                or ViewType.CostReport or ViewType.LoadsReport or ViewType.SystemsAnalysisReport || view.ViewType.ToString() == "PressureLossReport")
            throw Invalid($"View type '{view.ViewType}' does not support controlled 2D annotations.");
        return view;
    }

    private static GraphicsStyle RequireLineStyle(Document doc, long styleId)
    {
        var style = RequireElement<GraphicsStyle>(doc, styleId, "lineStyleId");
        if (style.GraphicsStyleType != GraphicsStyleType.Projection)
            throw Invalid("lineStyleId must reference a Projection GraphicsStyle.");
        var category = style.GraphicsStyleCategory;
        var isLinesCategory = category is not null &&
            (category.Id.Value == (long)BuiltInCategory.OST_Lines ||
             category.Parent?.Id.Value == (long)BuiltInCategory.OST_Lines);
        if (!isLinesCategory)
            throw Invalid("lineStyleId must belong to the Revit Lines (OST_Lines) category.");
        return style;
    }

    private static T RequireElement<T>(Document doc, long id, string field) where T : Element =>
        doc.GetElement(new ElementId(id)) is T { IsValidObject: true } item && item.Document.Equals(doc)
            ? item
            : throw Invalid($"{field} ({id}) does not resolve to an existing {typeof(T).Name} in the active document.");

    private static XYZ ProjectOntoViewPlane(View view, AnnotationPointMm pointMm, string field)
    {
        var raw = ToXyz(pointMm);
        if (view is ViewSheet || view.ViewType is ViewType.DrawingSheet or ViewType.DraftingView)
        {
            if (Math.Abs(pointMm.ZMm) > AnnotationCreationRules.ToleranceMm)
                throw Invalid($"{field}.zMm ({pointMm.ZMm} mm) must be within 1 mm of 0 for sheet or drafting views.");
            return new XYZ(raw.X, raw.Y, 0);
        }

        var dir = view.ViewDirection;
        if (dir is null || dir.GetLength() < 1e-6)
            throw Invalid($"Target view {view.Id.Value} has no valid ViewDirection.");
        var normal = dir.Normalize();
        var signedFeet = (raw - view.Origin).DotProduct(normal);
        var distanceMm = Math.Abs(JsonDefaults.InternalToMm(signedFeet));
        if (!double.IsFinite(distanceMm) || distanceMm > AnnotationCreationRules.ToleranceMm)
            throw Invalid($"{field} lies {distanceMm:F3} mm from the target view plane (limit 1 mm).");
        return raw - signedFeet * normal;
    }

    private void RequireDocument(Document doc, bool capture)
    {
        if (capturedDocument is null && capture) capturedDocument = doc;
        if (!doc.IsValidObject || (capturedDocument is not null && (!capturedDocument.IsValidObject || !capturedDocument.Equals(doc))))
            throw Invalid("2D annotation evidence belongs to an invalid or different native document.");
    }
}
