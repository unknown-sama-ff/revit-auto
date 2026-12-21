using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Only the displayed end of a straight datum is changed, in one independent view.
// Validation and post-commit readback both run inside the router's rollback boundary.
internal sealed class DatumBubbleService
{
    private sealed record Span(XYZ A, XYZ B)
    {
        public XYZ At(int index) => index==0 ? A : B;
    }
    private sealed record LeaderShape(XYZ Anchor, XYZ Elbow, XYZ End);
    private sealed record State(DatumBubbleRules.Move Move, View View, DatumPlane Datum, Span Model,
        XYZ Source, XYZ Target, XYZ Other, DatumExtentType OtherExtent, bool OtherVisible,
        ElementId Type, string Name, double? Elevation, LeaderShape? Existing);
    private readonly List<State> completed = [];
    private static BridgeException Invalid(string message, object? details=null) =>
        new("invalid_datum_bubble",message,details);
    private static double Paper(View view,XYZ point,XYZ direction) =>
        JsonDefaults.InternalToMm((point-view.Origin).DotProduct(direction))/view.Scale;
    private static bool Same(XYZ a,XYZ b) => JsonDefaults.InternalToMm(a.DistanceTo(b)) <= 0.1;
    private static Span Read(DatumPlane datum,View view,DatumExtentType mode)
    {
        var curves=datum.GetCurvesInView(mode,view);
        try
        {
            if (curves.Count!=1 || curves[0] is not Line {IsBound:true} line)
                throw Invalid("A single bounded straight view curve is required.");
            return new(line.GetEndPoint(0),line.GetEndPoint(1));
        }
        finally { foreach(var curve in curves) curve.Dispose(); }
    }

    // ExtentElem is Revit's view-owned display cache. Never infer ownership from
    // neighbouring ids, nor whitelist a generic categoryless modification.
    internal static DatumBubbleRules.ExtentWitness? ExtentSnapshot(Document doc,long viewId)
    {
        if (doc.GetElement(new ElementId(viewId)) is not View view) return null;
        using var owned=new FilteredElementCollector(doc).OwnedByView(view.Id).WhereElementIsNotElementType();
        var matches=owned.Where(e=>e.GetType()==typeof(Element) && e.OwnerViewId==view.Id &&
            e.Category==null && e.Name=="ExtentElem" && e.LevelId==ElementId.InvalidElementId &&
            e.GetTypeId()==ElementId.InvalidElementId && e.GroupId==ElementId.InvalidElementId &&
            e.Location is not (LocationCurve or LocationPoint) && e.get_BoundingBox(null)==null).Take(2).ToArray();
        if (matches.Length!=1) return null;
        var witness=matches[0];
        return new(witness.Id.Value,witness.UniqueId,viewId,view.UniqueId,view.Scale,
            view.ViewTemplateId.Value,witness.Name,view.Name,witness.Pinned);
    }

    private static void CheckBay(View view,DatumBubbleRules.Move move)
    {
        using var grids=new FilteredElementCollector(view.Document,view.Id).OfClass(typeof(Grid));
        var axes=new Dictionary<long,double>();
        foreach(var grid in grids.Cast<Grid>())
        {
            if (grid.IsHidden(view)) continue;
            if (grid.IsCurved || MultiSegmentGrid.GetMultiSegementGridId(grid)!=ElementId.InvalidElementId)
                throw Invalid("Only straight single-segment grids may define a level bay.");
            var line=Read(grid,view,DatumExtentType.Model);
            if (Math.Abs((line.B-line.A).Normalize().DotProduct(view.UpDirection))<1-1e-10)
                throw Invalid("The bay cannot be verified against sloping grids.");
            axes.Add(grid.Id.Value,Paper(view,line.A,view.RightDirection));
        }
        if (move.BayLeft is not long a || move.BayRight is not long b ||
            !axes.TryGetValue(a,out var left) || !axes.TryGetValue(b,out var right) ||
            !DatumBubbleRules.InsideBay(move.X+move.Delta,left,right) ||
            axes.Values.Any(x=>x>left && x<right))
            throw Invalid("The level head must lie between adjacent visible grids in the reviewed clear lane.");
    }

    private static State Capture(Document doc,JsonElement op)
    {
        var move=DatumBubbleRules.Parse(op);
        if (doc.IsLinked || doc.IsFamilyDocument || doc.IsReadOnly ||
            doc.GetElement(new ElementId(move.ViewId)) is not View view || view.IsTemplate ||
            view.ViewType is not (ViewType.FloorPlan or ViewType.CeilingPlan or ViewType.EngineeringPlan or ViewType.Section or ViewType.Elevation) ||
            view.GetPrimaryViewId()!=ElementId.InvalidElementId || view.GetDependentViewIds().Count!=0 ||
            view.Scale!=move.Scale || !FilteredElementCollector.IsViewValidForElementIteration(doc,view.Id))
            throw Invalid("Select an independent project plan, elevation or section at the reviewed scale.");
        if (doc.GetElement(new ElementId(move.ElementId)) is not DatumPlane datum ||
            datum is not (Level or Grid) || datum.Pinned || datum.GroupId!=ElementId.InvalidElementId ||
            datum.IsHidden(view) || datum.get_Parameter(BuiltInParameter.DATUM_VOLUME_OF_INTEREST)?.AsElementId().Value>0 ||
            datum is Grid grid && (grid.IsCurved || MultiSegmentGrid.GetMultiSegementGridId(grid)!=ElementId.InvalidElementId))
            throw Invalid("Only a visible unpinned, ungrouped straight local Grid or Level without a scope box can move.");
        var end=(DatumEnds)move.End;
        var other=(DatumEnds)(1-move.End);
        var extent=datum.GetDatumExtentTypeInView(end,view);
        var otherExtent=datum.GetDatumExtentTypeInView(other,view);
        using var visible=new FilteredElementCollector(doc,view.Id).OfClass(datum is Grid ? typeof(Grid):typeof(Level));
        if (extent.ToString()!=move.Extent || !visible.ToElementIds().Contains(datum.Id) ||
            !datum.IsBubbleVisibleInView(end,view) || (datum.GetLeader(end,view)!=null)!=(move.BayLeft!=null || move.PriorGridStagger!=null) || datum.GetLeader(other,view)!=null)
            throw Invalid("Re-read visible datum ends; unreviewed leaders, hidden ends and stale extents are not supported.");
        var model=Read(datum,view,DatumExtentType.Model);
        Span Display(DatumExtentType mode) => mode==DatumExtentType.Model ? model : Read(datum,view,mode);
        var source=Display(extent).At(move.End);
        var far=Display(otherExtent).At(1-move.End);
        var axis=move.Along=="x" ? view.RightDirection : view.UpDirection;
        var direction=(source-far).Normalize();
        var dot=direction.DotProduct(axis);
        if (Math.Abs(dot)<1-1e-10 ||
            Math.Abs(Paper(view,source,view.RightDirection)-move.X)*move.Scale>0.1 ||
            Math.Abs(Paper(view,source,view.UpDirection)-move.Y)*move.Scale>0.1)
            throw Invalid("Original paper point or axis changed; read fresh datum evidence.");
        LeaderShape? existing=null;
        if (move.PriorGridStagger is double prior)
        {
            if (datum is not Grid || datum.GetLeader(end,view) is not Leader knee)
                throw Invalid("Expected a native grid leader.");
            var normal=move.Along=="x"?view.UpDirection:view.RightDirection;
            var anchor=source+normal*(prior*move.Scale/304.8);
            double Back(XYZ p)=>JsonDefaults.InternalToMm((source-p).DotProduct(direction))/view.Scale;
            if (!Same(knee.Anchor,anchor) || Math.Abs((knee.Elbow-anchor).DotProduct(normal))*304.8>0.1 ||
                Math.Abs((knee.End-source).DotProduct(normal))*304.8>0.1 ||
                Back(knee.Elbow)<=0 || Back(knee.End)<=Back(knee.Elbow) || Back(knee.End)>17)
                throw Invalid("Grid leader changed; review its three points again.");
            existing=new(knee.Anchor,knee.Elbow,knee.End);
        }
        if (move.BayLeft!=null)
        {
            if (datum is not Level || view.ViewType is not (ViewType.Section or ViewType.Elevation) ||
                dot<0 || move.Stagger is not double stagger || datum.GetLeader(end,view) is not Leader leader)
                throw Invalid("A reviewed clear bay is only available to right-hand level leaders in sections or elevations.");
            CheckBay(view,move);
            var anchor=source+view.UpDirection*(stagger*move.Scale/304.8);
            double Offset(XYZ p) => Paper(view,p,view.RightDirection)-move.X;
            if (!Same(leader.Anchor,anchor) ||
                Math.Abs(Paper(view,leader.Elbow,view.UpDirection)-move.Y-stagger)*move.Scale>0.1 ||
                Math.Abs(Paper(view,leader.End,view.UpDirection)-move.Y)*move.Scale>0.1 ||
                Offset(leader.Elbow)>=0 || Offset(leader.End)>=Offset(leader.Elbow) || Offset(leader.End)<-17)
                throw Invalid("Level leader differs from the reviewed horizontal knee.");
            existing=new(leader.Anchor,leader.Elbow,leader.End);
        }
        var target=source+direction*(move.Delta*move.Scale/(304.8*dot));
        if ((target-far).DotProduct(direction)*304.8 < 5*move.Scale)
            throw Invalid("The requested paper lane would invert or collapse the datum.");
        using var line=move.End==0 ? Line.CreateBound(target,far) : Line.CreateBound(far,target);
        if (!datum.IsCurveValidInView(DatumExtentType.ViewSpecific,view,line))
            throw Invalid("Native validation rejected the proposed coincident view-specific line.");
        return new(move,view,datum,model,source,target,far,otherExtent,datum.IsBubbleVisibleInView(other,view),
            datum.GetTypeId(),datum.Name,(datum as Level)?.ProjectElevation, existing);
    }

    public static void Validate(Document doc, JsonElement op) => _=Capture(doc,op);

    private static double Across(State s,XYZ p) =>
        JsonDefaults.InternalToMm((p-s.Target).DotProduct(s.Move.Along=="x" ? s.View.UpDirection:s.View.RightDirection))/s.Move.Scale;
    private static object? LeaderEvidence(State s)
    {
        var leader=s.Datum.GetLeader((DatumEnds)s.Move.End,s.View);
        if (leader==null) return null;
        object Project(XYZ p) => new { xMm=Paper(s.View,p,s.View.RightDirection), yMm=Paper(s.View,p,s.View.UpDirection) };
        return new {anchor=Project(leader.Anchor),elbow=Project(leader.Elbow),end=Project(leader.End),
            anchorAcrossMm=Across(s,leader.Anchor),elbowAcrossMm=Across(s,leader.Elbow),endAcrossMm=Across(s,leader.End)};
    }

    public OperationReceipt Apply(Document doc, JsonElement op)
    {
        var s=Capture(doc,op);
        var m=s.Move;
        var end=(DatumEnds)m.End;
        if (m.Extent=="Model") s.Datum.SetDatumExtentType(end,s.View,DatumExtentType.ViewSpecific);
        using var target=m.End==0 ? Line.CreateBound(s.Target,s.Other) : Line.CreateBound(s.Other,s.Target);
        s.Datum.SetCurveInView(DatumExtentType.ViewSpecific,s.View,target);
        var other=(DatumEnds)(1-m.End);
        if (s.OtherExtent==DatumExtentType.Model && s.Datum.GetDatumExtentTypeInView(other,s.View)!=s.OtherExtent)
            s.Datum.SetDatumExtentType(other,s.View,s.OtherExtent);
        doc.Regenerate();
        var actual=Verify(s,s.Existing!=null);
        if (m.PriorGridStagger is double old && m.Stagger is double next && Math.Abs(old-next)>1e-8)
        {
            var knee=s.Datum.GetLeader(end,s.View) ?? throw Invalid("Missing reviewed grid leader.");
            var normal=m.Along=="x" ? s.View.UpDirection:s.View.RightDirection;
            var shift=normal*((next-old)*m.Scale/304.8);
            knee.Elbow+=shift;
            if (!s.Datum.IsLeaderValid(end,s.View,knee)) throw Invalid("Native grid knee rejected.");
            s.Datum.SetLeader(end,s.View,knee);
            doc.Regenerate();
            var prior=s.Existing ?? throw Invalid("Missing leader witness.");
            s=s with {Existing=new(prior.Anchor+shift,prior.Elbow+shift,prior.End)};
            actual=Verify(s,true);
        }
        if (s.Existing==null && m.Stagger is double stagger)
        {
            var normal=m.Along=="x" ? s.View.UpDirection:s.View.RightDirection;
            s.Datum.AddLeader(end,s.View);
            doc.Regenerate();
            var leader=s.Datum.GetLeader(end,s.View) ?? throw Invalid("No native leader after creation.");
            var original=LeaderEvidence(s);
            leader.Elbow+=normal*((stagger-Across(s,leader.Elbow))*m.Scale/304.8);
            if (!s.Datum.IsLeaderValid(end,s.View,leader))
                throw Invalid("Revit rejected the transverse knee; roll back.",new {original,stagger});
            s.Datum.SetLeader(end,s.View,leader);
            doc.Regenerate();
            actual=Verify(s,true);
        }
        completed.Add(s);
        return new([],[m.ElementId]) { Evidence=new {
            m.ViewId,m.ElementId,m.End,m.Scale,m.Along,m.Delta,m.Stagger,m.PriorGridStagger,m.BayLeft,m.BayRight,leader=LeaderEvidence(s),
            before=new {xMm=m.X,yMm=m.Y,extent=m.Extent},
            after=new {xMm=Paper(s.View,actual,s.View.RightDirection),yMm=Paper(s.View,actual,s.View.UpDirection),extent="ViewSpecific"},
            coordinateSpace="view_origin_right_up_paper_mm", modelAndOppositeEndPreserved=true,
            measuredGlyphBounds=false, requiresRenderedReview=true
        }};
    }

    private static XYZ Verify(State s,bool checkLeader=false)
    {
        var d=s.Datum;
        var v=s.View;
        var end=(DatumEnds)s.Move.End;
        var other=(DatumEnds)(1-s.Move.End);
        var model=Read(d,v,DatumExtentType.Model);
        var shown=Read(d,v,DatumExtentType.ViewSpecific);
        var far=s.OtherExtent==DatumExtentType.Model ? model : shown;
        var leader=d.GetLeader(end,v);
        bool CorrectLeader()
        {
            if (!checkLeader || s.Move.Stagger is not double stagger) return leader==null;
            if (s.Existing is LeaderShape prior)
            {
                var offset=s.Target-s.Source;
                return leader!=null && Same(leader.Anchor,prior.Anchor+offset) &&
                    Same(leader.Elbow,prior.Elbow+offset) && Same(leader.End,prior.End+offset);
            }
            return leader!=null && Math.Abs(Across(s,leader.End))*v.Scale<=0.1 &&
                Math.Abs(Across(s,leader.Elbow)-stagger)*v.Scale<=0.1 &&
                Math.Abs(Across(s,leader.Anchor)-stagger)*v.Scale<=0.1;
        }
        if (v.Scale!=s.Move.Scale || d.Pinned || d.Name!=s.Name || d.GetTypeId()!=s.Type ||
            (d as Level)?.ProjectElevation!=s.Elevation || d.IsHidden(v) ||
            d.GetDatumExtentTypeInView(end,v)!=DatumExtentType.ViewSpecific ||
            d.GetDatumExtentTypeInView(other,v)!=s.OtherExtent ||
            !d.IsBubbleVisibleInView(end,v) || d.IsBubbleVisibleInView(other,v)!=s.OtherVisible ||
            !CorrectLeader() || d.GetLeader(other,v)!=null ||
            !Same(model.A,s.Model.A) || !Same(model.B,s.Model.B) ||
            !Same(shown.At(s.Move.End),s.Target) || !Same(far.At(1-s.Move.End),s.Other))
            throw Invalid("View-specific readback, global geometry or opposite end failed verification; roll back.",
                new {s.Move.ElementId,s.Move.ViewId, leader=LeaderEvidence(s), targetErrorMm=JsonDefaults.InternalToMm(shown.At(s.Move.End).DistanceTo(s.Target)),
                    modelChanged=!Same(model.A,s.Model.A)||!Same(model.B,s.Model.B),otherExtent=d.GetDatumExtentTypeInView(other,v).ToString()});
        return shown.At(s.Move.End);
    }

    public void VerifyCompleted()
    {
        foreach(var state in completed) Verify(state,true);
    }
}
