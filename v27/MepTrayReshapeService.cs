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
    internal static object? ReadTrayDefaults(Element e)
    {
        if (e is not CableTrayType type) return null;
        object Slot(BuiltInParameter key)
        {
            var id=type.get_Parameter(key)?.AsElementId();
            var sym=id is { Value: >0 } ? type.Document.GetElement(id) as FamilySymbol : null;
            return new {symbolId=id?.Value, family=sym?.FamilyName, typeName=sym?.Name,
                resolved=sym?.Category?.BuiltInCategory==BuiltInCategory.OST_CableTrayFitting};
        }
        return new {
            typeId=type.Id.Value, withFitting=type.IsWithFitting,
            tee=Slot(BuiltInParameter.RBS_CURVETYPE_DEFAULT_TEE_PARAM),
            transition=Slot(BuiltInParameter.RBS_CURVETYPE_DEFAULT_TRANSITION_PARAM),
            horizontalBend=Slot(BuiltInParameter.RBS_CURVETYPE_DEFAULT_HORIZONTAL_BEND_PARAM),
            up=Slot(BuiltInParameter.RBS_CURVETYPE_DEFAULT_ELBOWUP_PARAM),
            down=Slot(BuiltInParameter.RBS_CURVETYPE_DEFAULT_ELBOWDOWN_PARAM)
        };
    }
    internal static object? ReadTrayProfiles(Element e)
    {
        if(e.Category?.BuiltInCategory is not (BuiltInCategory.OST_CableTray or BuiltInCategory.OST_CableTrayFitting))return null;
        var manager=e is CableTray t ? t.ConnectorManager : (e as FamilyInstance)?.MEPModel?.ConnectorManager;
        return manager?.Connectors.Cast<Connector>()
            .Where(c=>c.ConnectorType==ConnectorType.End && c.Shape==ConnectorProfileType.Rectangular)
            .Select(c=>new{connectorId=c.Id,widthMm=c.Width*Foot,heightMm=c.Height*Foot}).ToArray();
    }
    internal static FamilyInstance PlaceExactHorizontalTee(Document doc, Connector[] a, long symbolId)
    {
        var trays=a.Select(c=>c.Owner as CableTray).ToArray();
        if(a.Length!=3 || trays.Any(t=>t is null) || trays.Select(t=>t!.Id).Distinct().Count()!=3 ||
            doc.GetElement(trays[0]!.LevelId) is not Level level ||
            doc.GetElement(new ElementId(symbolId)) is not FamilySymbol s ||
            s.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting ||
            s.Family.FamilyPlacementType!=FamilyPlacementType.OneLevelBased ||
            ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw Bad("An exact configured horizontal tray tee and coordination mode are required.");
        var explicitMixed = s.FamilyName.StartsWith("RA_自建_桥架水平三通",StringComparison.Ordinal);
        if(trays.Any(t=>t!.LevelId!=level.Id || doc.GetElement(t.GetTypeId()) is not CableTrayType type ||
            (!explicitMixed && type.get_Parameter(BuiltInParameter.RBS_CURVETYPE_DEFAULT_TEE_PARAM)?.AsElementId()!=s.Id)))
            throw Bad("The exact symbol must be the configured horizontal tee on all three tray types.");
        var knot=a[0].Origin;
        if(a.Any(c=>c.IsConnected||c.Domain!=Domain.DomainCableTrayConduit||
            c.Shape!=ConnectorProfileType.Rectangular||c.Origin.DistanceTo(knot)*Foot>.1))
            throw Bad("Expected three coincident open rectangular tray ends.");
        var profiles=a.Select(c=>(W:c.Width,H:c.Height)).ToArray();
        if(profiles.Any(p=>!(p.W>0 && p.H>0)) || (!explicitMixed && (Math.Abs(profiles[0].W-profiles[1].W)*Foot>.1||
            Math.Abs(profiles[0].H-profiles[1].H)*Foot>.1)))
            throw Bad("Opposed tray tee ports must share a main profile. Use a separate transition.");
        var v=a.Select(c=>c.CoordinateSystem.BasisZ.Normalize()).ToArray();
        if(v.Any(q=>Math.Abs(q.Z)>1e-6)||v[0].DotProduct(v[1])>-.999999||Math.Abs(v[0].DotProduct(v[2]))>1e-6)
            throw Bad("Expected opposed horizontal main ports and a perpendicular branch.");
        var ids=a.Select(c=>c.Id).ToArray();
        var farPorts=trays.Select((t,i)=>Ends(t!).Single(c=>c.Id!=ids[i])).ToArray();
        var farIds=farPorts.Select(c=>c.Id).ToArray();
        var farPoints=farPorts.Select(c=>c.Origin).ToArray();
        static string[] NativePeers(Connector c)=>c.IsConnected
            ? c.AllRefs.Cast<Connector>().Where(p=>p.ConnectorType==ConnectorType.End&&c.IsConnectedTo(p)&&p.IsConnectedTo(c))
                .Select(p=>p.Owner.Id.Value+":"+p.Id).OrderBy(x=>x,StringComparer.Ordinal).ToArray()
            : [];
        var farPeers=farPorts.Select(NativePeers).ToArray();
        if(!s.IsActive){s.Activate();doc.Regenerate();}
        var f=doc.Create.NewFamilyInstance(new XYZ(knot.X,knot.Y,knot.Z-level.ProjectElevation),s,level,Autodesk.Revit.DB.Structure.StructuralType.NonStructural);
        doc.Regenerate();
        Connector[] Ports()=>f.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End).ToArray()??[];
        bool MatchSize(Connector c,int i)=>c.Domain==Domain.DomainCableTrayConduit&&c.Shape==ConnectorProfileType.Rectangular&&
            Math.Abs(c.Width-profiles[i].W)*Foot<=.1&&Math.Abs(c.Height-profiles[i].H)*Foot<=.1;
        var q=Ports();
        if(q.Length!=3||q.Any(c=>c.Shape!=ConnectorProfileType.Rectangular||c.Domain!=Domain.DomainCableTrayConduit))
            throw Bad($"Configured tray tee {symbolId} must expose three rectangular tray ends, got {q.Length}.");
        var fits=new List<(double Angle,int[] Ids)>();
        foreach(var first in q){
            var dir=first.CoordinateSystem.BasisZ.Normalize();
            var angle=Math.Atan2(dir.CrossProduct(-v[0]).Z,dir.DotProduct(-v[0]));
            var rot=Transform.CreateRotation(XYZ.BasisZ,angle);
            var map=v.Select(u=>q.Where(c=>rot.OfVector(c.CoordinateSystem.BasisZ.Normalize()).DotProduct(u)<-.999999).ToArray()).ToArray();
            if(map.All(x=>x.Length==1)&&map.Select(x=>x[0].Id).Distinct().Count()==3)fits.Add((angle,map.Select(x=>x[0].Id).ToArray()));
        }
        if(fits.Count!=1)throw Bad("Native tee axes do not align uniquely.");
        var fit=fits[0];
        if(Math.Abs(fit.Angle)>1e-10)ElementTransformUtils.RotateElement(doc,f.Id,Line.CreateUnbound(knot,XYZ.BasisZ),fit.Angle);
        doc.Regenerate();
        Connector[] Mapped()=>fit.Ids.Select(id=>Ports().Single(c=>c.Id==id)).ToArray();
        // Drive the fresh instance through its axis-matched native connector bindings only.
        string Diagnostic()=>string.Join("; ",Mapped().Select((c,i)=>
            $"role={i} port={c.Id} expected={profiles[i].W*Foot:F2}x{profiles[i].H*Foot:F2} actual={c.Width*Foot:F2}x{c.Height*Foot:F2} mm"));
        if(explicitMixed && !Mapped().Select((c,i)=>MatchSize(c,i)).All(ok=>ok))
            throw Bad($"Fixed tray tee profile mismatch: {Diagnostic()}");
        for(int i=0;i<3;i++)
        {
            try
            {
                var port=Mapped()[i];
                if(Math.Abs(port.Width-profiles[i].W)*Foot>.1){port.Width=profiles[i].W;doc.Regenerate();}
                port=Mapped()[i];
                if(Math.Abs(port.Height-profiles[i].H)*Foot>.1){port.Height=profiles[i].H;doc.Regenerate();}
            }
            catch(Exception ex) when(ex is Autodesk.Revit.Exceptions.InvalidOperationException or Autodesk.Revit.Exceptions.ArgumentException)
            {
                throw Bad($"Tray tee {symbolId} cannot drive native profile {i}: {ex.Message}. {Diagnostic()}");
            }
        }
        if(!Mapped().Select((c,i)=>MatchSize(c,i)).All(ok=>ok))throw Bad($"Tray tee incompatible size bindings: {Diagnostic()}");
        q=Mapped();
        var center=q[0].Origin-v[0]*((q[0].Origin-q[2].Origin).DotProduct(v[0]));
        ElementTransformUtils.MoveElement(doc,f.Id,knot-center);
        doc.Regenerate();q=Mapped();
        for(int i=0;i<3;i++){
            var lc=(LocationCurve)trays[i]!.Location;
            if(lc.Curve is not Line l)throw Bad("Only straight new tails may be trimmed.");
            var isStart=l.GetEndPoint(0).DistanceTo(knot)*Foot<=.1;
            var far=l.GetEndPoint(isStart?1:0);
            var trim=(knot-q[i].Origin).DotProduct(v[i])*Foot;
            var residual=q[i].Origin-knot+v[i]*(trim/Foot);
            if(residual.GetLength()*Foot>.1||trim<=0||trim>1000||l.Length*Foot-trim<100||
                (far-knot).Normalize().DotProduct(v[i])>-.999999)throw Bad($"Exact tee tail {i}: unsafe native axial takeout {trim:F3} mm.");
            lc.Curve=isStart?Line.CreateBound(q[i].Origin,far):Line.CreateBound(far,q[i].Origin);
        }
        doc.Regenerate();q=Mapped();
        for(int i=0;i<3;i++){
            var end=Ends(trays[i]!).Single(c=>c.Id==ids[i]);
            if(end.Origin.DistanceTo(q[i].Origin)*Foot>.1||end.IsConnected)throw Bad("Trimmed tee endpoint is no longer exact/open.");
            end.ConnectTo(q[i]);
        }
        doc.Regenerate();q=Mapped();
        if(f.Symbol.Id!=s.Id || Enumerable.Range(0,3).Any(i=>!MatchSize(q[i],i)||!Ends(trays[i]!).Any(c=>c.Id==ids[i]&&MatchSize(c,i)&&c.Origin.DistanceTo(q[i].Origin)*Foot<=.1&&c.IsConnectedTo(q[i])&&q[i].IsConnectedTo(c))))
            throw Bad("Failed native exact tee reciprocal readback.");
        for(int i=0;i<3;i++){
            var far=Ends(trays[i]!).Single(c=>c.Id==farIds[i]);
            if(far.Origin.DistanceTo(farPoints[i])*Foot>.01 || !NativePeers(far).SequenceEqual(farPeers[i]))
                throw Bad("Exact tee changed the location or physical links of a remote tail port.");
        }
        return f;
    }

}
