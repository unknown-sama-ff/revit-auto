using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using System.Text.Json;

namespace RevitAutoV27;

internal static class MepTrayReshapeService
{
    const double Foot = 304.8;
    const double CoordinateToleranceMm = 0.1;
    const double MaximumDeltaMm = 500;
    internal const string Operation = "reshape_tray_route_stock";
    private static BridgeException Bad(string reason) => new("tray_stock_reshape_rejected", reason);
    private sealed record Target(CableTray Tray, Line Original, XYZ Start, XYZ End, ElementId[] TagIds);
    private sealed record TagState(ElementId Id, ElementId ViewId, ElementId TypeId, bool HasLeader, XYZ Head, long[] Targets);
    private static Connector[] Ends(CableTray tray) => tray.ConnectorManager.Connectors.Cast<Connector>()
        .Where(c => c.ConnectorType == ConnectorType.End).ToArray();

    private static XYZ Point(JsonElement op, string name)
    {
        var point = JsonDefaults.Get(op, name);
        if(point.ValueKind != JsonValueKind.Object || point.EnumerateObject().Count()!=3)
            throw Bad($"{name} requires exact xMm/yMm/zMm.");
        double Read(string key)
        {
            var n = JsonDefaults.Double(point, key);
            return n is double value && double.IsFinite(value) && Math.Abs(value)<=1e7
                ? value / Foot : throw Bad($"{name}.{key} invalid.");
        }
        return new XYZ(Read("xMm"), Read("yMm"), Read("zMm"));
    }

    private static long[] TagTargets(IndependentTag tag) => tag.GetTaggedLocalElementIds().Select(x=>x.Value).Order().ToArray();

    private static Target Resolve(Document doc, JsonElement op)
    {
        if(op.ValueKind!=JsonValueKind.Object ||
           op.EnumerateObject().Any(p=>p.Name is not ("operationType" or "id" or "elementId" or "start" or "end" or "tagIds" or "openStockMode")) ||
           JsonDefaults.Int64(op,"elementId") is not long id || id<=0 ||
           doc.GetElement(new ElementId(id)) is not CableTray tray || tray.Pinned || tray.GroupId!=ElementId.InvalidElementId ||
           tray.Location is not LocationCurve {Curve:Line line} || Ends(tray).Length!=2)
            throw Bad("Requires an exact editable straight two-port cable tray.");
        var stockMode=JsonDefaults.String(op,"openStockMode");
        if(JsonDefaults.Has(op,"openStockMode") && stockMode is not ("axial_borrow" or "axial_borrow_90" or "elevation_lift" or "elevation_lift_trim"))
            throw Bad("Unknown open stock operation mode.");
        double maximumDelta=(stockMode is "axial_borrow" or "axial_borrow_90")?1800:(stockMode is "elevation_lift" or "elevation_lift_trim")?750:MaximumDeltaMm;
        XYZ start=Point(op,"start"), end=Point(op,"end");
        for(int i=0;i<2;i++){
            var delta=(i==0?start:end)-line.GetEndPoint(i);
            if(Math.Max(Math.Abs(delta.X),Math.Max(Math.Abs(delta.Y),Math.Abs(delta.Z)))*Foot>maximumDelta+1e-8)
                throw Bad("Requested endpoint exceeds the exact operation mode limit.");
        }
        if(start.DistanceTo(end)<=doc.Application.ShortCurveTolerance ||
            (end-start).DotProduct(line.Direction)<=0)
            throw Bad("Target centerline too short or reverses original endpoint order.");
        var ids=new HashSet<ElementId>();
        if(op.TryGetProperty("tagIds",out var tags)){
            if(tags.ValueKind!=JsonValueKind.Array || tags.GetArrayLength()>100)throw Bad("Invalid tag list.");
            foreach(var tag in tags.EnumerateArray())
                if(!tag.TryGetInt64(out long value) || value<=0 || !ids.Add(new ElementId(value)))
                    throw Bad("Invalid or duplicate tag ID.");
        }
        // Inspect all native tags: an unrelated/dependent tag must not be silently omitted.
        var actual=new FilteredElementCollector(doc).OfClass(typeof(IndependentTag)).Cast<IndependentTag>()
            .Where(t=>TagTargets(t).Contains(id)).Select(t=>t.Id).ToHashSet();
        if(!actual.SetEquals(ids))throw Bad("Provided tagIds do not match native tagging inventory.");
        return new(tray,line,start,end,actual.OrderBy(x=>x.Value).ToArray());
    }

    internal static void Validate(Document doc, JsonElement op) => _=Resolve(doc,op);

    internal static (ElementId id, Action verify, Action restoreTagHeads, object evidence) Apply(Document doc, JsonElement op)
    {
        var t=Resolve(doc,op); var source=t.Tray;
        var mode=JsonDefaults.String(op,"openStockMode");
        var axial=mode is "axial_borrow" or "axial_borrow_90";
        var displacedPorts=axial?Ends(source).Where(p=>
            !((p.Origin.DistanceTo(t.Original.GetEndPoint(0))<=CoordinateToleranceMm/Foot &&
               p.Origin.DistanceTo(t.Start)<=CoordinateToleranceMm/Foot) ||
              (p.Origin.DistanceTo(t.Original.GetEndPoint(1))<=CoordinateToleranceMm/Foot &&
               p.Origin.DistanceTo(t.End)<=CoordinateToleranceMm/Foot))).ToArray():Ends(source);
        if(axial && displacedPorts.Length!=1)
            throw Bad("Exactly one open connector may move during axial stock borrowing.");
        if(displacedPorts.Any(p=>p.IsConnected || p.AllRefs.Cast<Connector>().Any(q=>q.Owner.Id!=source.Id && q.ConnectorType!=ConnectorType.Logical)))
            throw Bad("Old physical elbow connections must be removed before reshaping.");
        var stockId=source.Id; var uid=source.UniqueId; var typeId=source.GetTypeId(); var levelId=source.LevelId;
        var width=Ends(source)[0].Width; var height=Ends(source)[0].Height;
        if(width<=0 || height<=0 || Ends(source).Any(x=>x.Shape!=ConnectorProfileType.Rectangular))
            throw Bad("Unsupported stock profile.");
        var tags=t.TagIds.Select(id=>{
            if(doc.GetElement(id) is not IndependentTag tag || tag.IsOrphaned)throw Bad("Missing or orphaned reviewed tag.");
            return new TagState(id,tag.OwnerViewId,tag.GetTypeId(),tag.HasLeader,tag.TagHeadPosition,TagTargets(tag));
        }).ToArray();
        XYZ oldStart=t.Original.GetEndPoint(0),oldEnd=t.Original.GetEndPoint(1);
        ((LocationCurve)source.Location).Curve=Line.CreateBound(t.Start,t.End);
        doc.Regenerate();
        // For this approved 3D-first repair, the tag stays on its native target.
        // Any resulting 2D reposition is recorded by the transaction gate.
        Action RestoreTagHeads = () => {};
        var axis=(t.End-t.Start).Normalize();
        var targetLength=t.Start.DistanceTo(t.End);
        void Verify()
        {
            if(doc.GetElement(stockId) is not CableTray refreshed || refreshed.UniqueId!=uid || refreshed.GetTypeId()!=typeId ||
                refreshed.LevelId!=levelId || refreshed.Location is not LocationCurve {Curve:Line actualLine} || Ends(refreshed).Length!=2 ||
                Ends(refreshed).Any(x=>x.Shape!=ConnectorProfileType.Rectangular || Math.Abs(x.Width-width)*Foot>CoordinateToleranceMm ||
                    Math.Abs(x.Height-height)*Foot>CoordinateToleranceMm))
                throw Bad("Stock identity, level, type or profile changed.");
            // Native elbows may shorten the ends, but the stock must keep the reviewed centerline.
            foreach(var p in new[]{actualLine.GetEndPoint(0),actualLine.GetEndPoint(1)}){
                var v=p-t.Start; var station=v.DotProduct(axis);
                if((v-axis*station).GetLength()*Foot>CoordinateToleranceMm ||
                    station*Foot< -CoordinateToleranceMm || (station-targetLength)*Foot>CoordinateToleranceMm)
                    throw Bad("Fitting takeout moved stock away from its reviewed centerline or extended it.");
            }
            foreach(var tag in tags){
                if(doc.GetElement(tag.Id) is not IndependentTag current || current.IsOrphaned || current.OwnerViewId!=tag.ViewId ||
                   current.GetTypeId()!=tag.TypeId || current.HasLeader!=tag.HasLeader ||
                   !TagTargets(current).SequenceEqual(tag.Targets))
                    throw Bad($"Reviewed tag {tag.Id.Value} changed host/view/type/anchor or was orphaned.");
            }
        }
        Verify();
        var updated=(Line)((LocationCurve)source.Location).Curve;
        if(updated.GetEndPoint(0).DistanceTo(t.Start)*Foot>CoordinateToleranceMm ||
           updated.GetEndPoint(1).DistanceTo(t.End)*Foot>CoordinateToleranceMm)
            throw Bad("Native staged centerline differs from requested endpoints.");
        static object Mm(XYZ p)=>new {xMm=p.X*Foot,yMm=p.Y*Foot,zMm=p.Z*Foot};
        return(stockId,Verify,RestoreTagHeads,new {elementId=stockId.Value,originalStart=Mm(oldStart),originalEnd=Mm(oldEnd),
            stagedStart=Mm(updated.GetEndPoint(0)),stagedEnd=Mm(updated.GetEndPoint(1)),retainedTagIds=t.TagIds.Select(x=>x.Value).ToArray(),tagHeadFollowAllowed=true,
            widthMm=width*Foot,heightMm=height*Foot,nativeReadbackVerified=true});
    }
    internal static FamilyInstance PlaceExactHorizontalElbow(Document doc, Connector a, Connector b, long symbolId)
    {
        if (a.Owner is not CableTray left || b.Owner is not CableTray right ||
            a.Shape != ConnectorProfileType.Rectangular || b.Shape != ConnectorProfileType.Rectangular ||
            a.IsConnected || b.IsConnected || left.LevelId != right.LevelId ||
            Math.Abs(a.Width-b.Width)*Foot>.1 || Math.Abs(a.Height-b.Height)*Foot>.1 ||
            doc.GetElement(left.LevelId) is not Level level ||
            doc.GetElement(new ElementId(symbolId)) is not FamilySymbol symbol ||
            symbol.Category?.BuiltInCategory != BuiltInCategory.OST_CableTrayFitting ||
            symbol.Family.FamilyPlacementType != FamilyPlacementType.OneLevelBased ||
            ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw Bad("Explicit horizontal elbow requires two matching free tray ports, an existing one-level fitting and coordination mode.");
        foreach(var tray in new[]{left,right})
            if(doc.GetElement(tray.GetTypeId()) is not CableTrayType type ||
                type.get_Parameter(BuiltInParameter.RBS_CURVETYPE_DEFAULT_HORIZONTAL_BEND_PARAM)?.AsElementId()!=symbol.Id)
                throw Bad("Explicit fitting must be the current configured horizontal elbow type on both tray ends.");
        var va=a.CoordinateSystem.BasisZ.Normalize(); var vb=b.CoordinateSystem.BasisZ.Normalize();
        if(Math.Abs(va.Z)>1e-6||Math.Abs(vb.Z)>1e-6||Math.Abs(va.DotProduct(vb))>1e-6)
            throw Bad("Explicit horizontal elbow only supports perpendicular horizontal tray axes.");
        if(!symbol.IsActive) {symbol.Activate();doc.Regenerate();}
        var aId=a.Id;var bId=b.Id;var pa=a.Origin;var pb=b.Origin;
        var f=doc.Create.NewFamilyInstance(pa,symbol,level,Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
        void Dimension(string[] names,double value) {
            var candidates=names.SelectMany(f.GetParameters).Where(p=>!p.IsReadOnly&&p.StorageType==StorageType.Double).ToArray();
            if(candidates.Length!=1 || !candidates[0].Set(value))throw Bad("Existing elbow does not expose a unique writable instance profile parameter.");
        }
        Dimension(["桥架宽度","Cable Tray Width"],a.Width);
        Dimension(["桥架高度","Cable Tray Height"],a.Height);
        doc.Regenerate();
        Connector[] Ports()=>f.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>()
            .Where(c=>c.ConnectorType==ConnectorType.End).ToArray()??[];
        var q=Ports();if(q.Length!=2)throw Bad("Explicit elbow does not have two native physical ports.");
        bool Opp(Connector c,XYZ direction)=>c.CoordinateSystem.BasisZ.Normalize().DotProduct(direction)<-.999999;
        (int First,int Second,double Angle)? choice=null;
        foreach(var first in q) {
            var second=q.Single(x=>x.Id!=first.Id);
            var v=first.CoordinateSystem.BasisZ.Normalize();
            double angle=Math.Atan2(v.CrossProduct(-va).Z,v.DotProduct(-va));
            var spin=Transform.CreateRotation(XYZ.BasisZ,angle);
            if(spin.OfVector(second.CoordinateSystem.BasisZ.Normalize()).DotProduct(vb)<-.999999 &&
                (spin.OfVector(second.Origin-first.Origin)-(pb-pa)).GetLength()*Foot<=.1){
                if(choice.HasValue)throw Bad("Explicit elbow native alignment is ambiguous.");
                choice=(first.Id,second.Id,angle);
            }
        }
        if(choice is not {} fit)throw Bad("Existing elbow takeout cannot match the pretrimmed tray endpoints.");
        if(Math.Abs(fit.Angle)>1e-10)
            ElementTransformUtils.RotateElement(doc,f.Id,Line.CreateUnbound(pa,XYZ.BasisZ),fit.Angle);
        doc.Regenerate();
        var offset=pa-Ports().Single(c=>c.Id==fit.First).Origin;
        if(offset.GetLength()>1e-10)ElementTransformUtils.MoveElement(doc,f.Id,offset);
        doc.Regenerate();
        var fa=Ports().Single(c=>c.Id==fit.First);var fb=Ports().Single(c=>c.Id==fit.Second);
        if(fa.Origin.DistanceTo(pa)*Foot>.1||fb.Origin.DistanceTo(pb)*Foot>.1||!Opp(fa,va)||!Opp(fb,vb)||
            new[]{fa,fb}.Any(c=>c.Shape!=ConnectorProfileType.Rectangular||Math.Abs(c.Width-a.Width)*Foot>.1||Math.Abs(c.Height-a.Height)*Foot>.1))
            throw Bad("Directly placed elbow's native connector geometry does not match.");
        var ac=Ends(left).Single(c=>c.Id==aId);var bc=Ends(right).Single(c=>c.Id==bId);
        fa.ConnectTo(ac);fb.ConnectTo(bc);doc.Regenerate();
        if(f.Symbol.Id.Value!=symbolId || !fa.IsConnectedTo(ac)||!ac.IsConnectedTo(fa)||!fb.IsConnectedTo(bc)||!bc.IsConnectedTo(fb))
            throw Bad("Exact fitting identity or reciprocal connection was not retained.");
        return f;
    }
}
