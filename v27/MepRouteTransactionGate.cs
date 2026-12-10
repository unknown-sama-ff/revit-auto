using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Electrical;

namespace RevitAutoV27;

// Provisional scoped MEP plan gate. It never authorizes a write by itself.
internal static class MepRouteTransactionGate
{
    internal const string Feature="atomic-mep-route-guard-v1";
    internal sealed record Port(long Owner,int Id,XYZ Origin,XYZ Axis,(long Owner,int Id)[] Peers,bool ConnectNow);
    internal sealed record ScopedDerived(string Fingerprint,long[] Owners);
    internal sealed record OffsetSystemState(long Id,string UniqueId,long TypeId,long? BaseEquipmentId,long[] Members);
    private static OffsetSystemState? CaptureOffsetSystem(MEPSystem? source)
    {
        if(source is not MechanicalSystem m || m.DuctNetwork is not ElementSet network) return null;
        var members=network.Cast<Element>().Concat(m.Elements?.Cast<Element>()??Enumerable.Empty<Element>())
            .Select(x=>x.Id.Value).Distinct().Order().ToArray();
        return new(m.Id.Value,m.UniqueId,m.GetTypeId().Value,m.BaseEquipment?.Id.Value,members);
    }
    internal sealed record Snapshot(double Clearance,long[] Removed,long[] Anchors,Port[] Ports,Dictionary<long,string> BrowserViews,Dictionary<long,ScopedDerived> NativeDependents,HashSet<long> DuctSystemTypes,HashSet<long> PipeSystemTypes, Dictionary<(long,int),(XYZ Vertex,XYZ Inward)> Reshaped, Dictionary<long,string> ApprovedTags,Dictionary<long,(string Relationship,XYZ Head)> FollowTags,HashSet<long> CascadeTags,bool PermitCategorylessMetadata,Dictionary<(long,int),double> AdaptiveSetbacks,Dictionary<(long,int),XYZ> LiftedOpenEnds, TrayWallRequest? TrayWall, long[] WatchTrayFittingTypeIds, long? OffsetSource, Port[] OffsetNeighbors, OffsetSystemState? BaselineOffsetSystem,Dictionary<long,string> RouteViewReferences,WetSnapshot? Wet);
    internal sealed record WetSystem(long Id,string Identity,long TypeId,long? Equipment,long[] Members);
    internal sealed record WetSnapshot(WetSystem[] Systems,Dictionary<long,string> FarPeers,HashSet<long> RemovedCenterLines);
    static bool PipeCenterLine(Element? e)=>e?.GetType()==typeof(Element)&&e.Category?.BuiltInCategory is
        BuiltInCategory.OST_PipeCurvesCenterLine or BuiltInCategory.OST_PipeFittingCenterLine;
    static HashSet<long> PipeCenterDependents(Document d,IEnumerable<long> owners)=>owners.Select(id=>d.GetElement(new ElementId(id)))
        .Where(e=>e is Pipe||e?.Category?.BuiltInCategory==BuiltInCategory.OST_PipeFitting)
        .SelectMany(e=>e!.GetDependentElements(null)).Where(id=>PipeCenterLine(d.GetElement(id))).Select(id=>id.Value).ToHashSet();
    static WetSystem WetMembership(PipingSystem x)=>new(x.Id.Value,x.UniqueId,x.GetTypeId().Value,x.BaseEquipment?.Id.Value,
        x.PipingNetwork.Cast<Element>().Select(y=>y.Id.Value).Order().ToArray());
    static string WetNeighborFingerprint(Element e)=>JsonSerializer.Serialize(new {e.UniqueId,Type=e.GetTypeId().Value,
        Ports=PhysicalPorts(e,true).OrderBy(x=>x.Id).Select(x=>new {x.Id,x.Origin.X,x.Origin.Y,x.Origin.Z,
            Axis=new[]{x.CoordinateSystem.BasisZ.X,x.CoordinateSystem.BasisZ.Y,x.CoordinateSystem.BasisZ.Z},
            Peers=Peers(x).Select(q=>new[]{q.Item1,q.Item2})})});
    internal sealed record TrayWallRequest(string TrayAlias,long SymbolId,long LevelId,string RegistrationId,long LinkId,long WallId,
        double X,double Y,double Z,double Thickness,double Width,double Height)
    {
        internal bool IsPipe=>Height==0;
    }
    static TrayWallRequest? ReadTrayWall(JsonElement gate,IReadOnlyList<JsonElement> ops)
    {
        bool pipe=gate.TryGetProperty("pipeWallSleeve",out var row);
        if(pipe&&gate.TryGetProperty("trayWallSleeve",out _))throw Bad("Do not mix round and tray wall gates.");
        if(!pipe&&!gate.TryGetProperty("trayWallSleeve",out row))return null;
        var shapeFields=pipe?new[]{"pipeAlias","diameterMm"}:new[]{"trayAlias","widthMm","heightMm"};
        var fields=new[]{"symbolId","levelId","registrationId","linkInstanceId","linkedHostId","xMm","yMm","zMm","thicknessMm"}.Concat(shapeFields).ToArray();
        if(row.ValueKind!=JsonValueKind.Object||row.EnumerateObject().Count()!=fields.Length||fields.Any(k=>!row.TryGetProperty(k,out _)))throw Bad("Invalid exact tray wall registration fields.");
        long Id(string k)=>row.GetProperty(k).TryGetInt64(out var value)&&value>0?value:throw Bad("Invalid tray wall id: "+k);
        double Mm(string k,bool dimension=false)=>row.GetProperty(k).TryGetDouble(out var v)&&double.IsFinite(v)&&(dimension?v>0&&v<=10000:Math.Abs(v)<=1e8)?v:throw Bad("Invalid tray wall dimension: "+k);
        string alias=JsonDefaults.String(row,pipe?"pipeAlias":"trayAlias")??"";
        string registration=JsonDefaults.String(row,"registrationId")??"";
        if(alias.Length==0||registration.Length is <1 or >100||registration!=registration.Trim()||registration.Any(char.IsControl)||
           !(ops.Where(op=>JsonDefaults.String(op,"id")==alias).Select(op=>JsonDefaults.String(op,"operationType")).SequenceEqual(new[]{pipe?"create_pipe":"create_cable_tray"})))
            throw Bad("Tray wall registration requires an exact newly created tray alias and registration identifier.");
        return new(alias,Id("symbolId"),Id("levelId"),registration,Id("linkInstanceId"),Id("linkedHostId"),
            Mm("xMm"),Mm("yMm"),Mm("zMm"),Mm("thicknessMm",true),Mm(pipe?"diameterMm":"widthMm",true),pipe?0:Mm("heightMm",true));
    }
    static BridgeException Bad(string detail)=>new("mep_route_quality_gate",detail);
    static Connector[] Ends(Element e) => PhysicalPorts(e,false);
    static Connector[] PhysicalPorts(Element e,bool includeBranch) => (e is MEPCurve m ? m.ConnectorManager : (e as FamilyInstance)?.MEPModel?.ConnectorManager)?
        .Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End || includeBranch && c.ConnectorType==ConnectorType.Curve).ToArray() ?? [];
    static (long,int)[] Peers(Connector c){
        var p=c.AllRefs.Cast<Connector>().Where(r=>r.Owner.Id!=c.Owner.Id && r.ConnectorType!=ConnectorType.Logical && c.IsConnectedTo(r)).ToArray();
        if(p.Any(r=>!r.IsConnectedTo(c)) || c.IsConnected!=(p.Length>0))throw Bad("Unverified reciprocal port "+c.Owner.Id.Value+":"+c.Id);
        return p.Select(r=>(r.Owner.Id.Value,r.Id)).OrderBy(r=>r.Value).ThenBy(r=>r.Id).ToArray();
    }
    internal static Snapshot? Read(Document d,JsonElement g,IReadOnlyList<JsonElement> ops){
        if(g.ValueKind==JsonValueKind.Undefined)return null;
        var fields=new[]{"minClearanceMm","anchorElementIds","closePorts"};
        if(g.ValueKind!=JsonValueKind.Object||g.EnumerateObject().Count()!=fields.Length+(g.TryGetProperty("pipeWallSleeve",out _)?1:0)+(g.TryGetProperty("trayWallSleeve",out _)?1:0)+(g.TryGetProperty("followAnchorTagIds",out _)?1:0)+(g.TryGetProperty("watchTrayFittingTypeIds",out _)?1:0)||fields.Any(k=>!g.TryGetProperty(k,out _)))throw Bad("Invalid exact route gate fields.");
        var watch=new List<long>();
        if(g.TryGetProperty("watchTrayFittingTypeIds",out var watchIds)){
            if(watchIds.ValueKind!=JsonValueKind.Array || watchIds.GetArrayLength() is <1 or >8)
                throw Bad("Table of watched fitting types must contain 1 to 8 existing type IDs.");
            foreach(var x in watchIds.EnumerateArray()){
                if(!x.TryGetInt64(out var typeId)||
                    d.GetElement(new ElementId(typeId)) is not FamilySymbol type||
                    type.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting)
                    throw Bad("Watched type must be an exact existing native tray fitting symbol.");
                watch.Add(typeId);
            }
            if(!MepCoordinationExecutionRules.IsSafeWatchedTrayFittingTypeSet(watch))
                throw Bad("Watched type IDs must be unique positive and JSON-safe integers.");
        }
        var clear=g.GetProperty("minClearanceMm").GetDouble();
        var prefs=ModelingModePreference.Read(RuntimeFiles.DirectoryPath);
        if(!double.IsFinite(clear)||clear<2200||prefs.Mode!="coordination"||clear<prefs.MinClearanceMm||d.GetWarnings().Count!=0)
            throw Bad("Coordination mode, configured headroom, and zero baseline warnings are required.");
        var wall=ReadTrayWall(g,ops);
        bool wetRoute=wall?.IsPipe==true;
        var allow=wetRoute?new[]{"create_pipe","create_fitting","connect_elements","delete_element"}:
            new[]{"create_cable_tray","create_duct","create_fitting","connect_elements","delete_element",RefinedCoordinationRfi.AdaptiveJunction,"reshape_tray_route_stock",MepCoordinationExecutionRules.Offset};
        if(ops.Count is <1 or >80||ops.Any(o=>!allow.Contains(JsonDefaults.String(o,"operationType"))))throw Bad("Only reviewed duct/tray route operations are permitted.");
        var removed=ops.Where(o=>JsonDefaults.String(o,"operationType")=="delete_element").Select(o=>o.GetProperty("elementId").GetInt64()).ToArray();
        var anchors=g.GetProperty("anchorElementIds").EnumerateArray().Select(r=>r.GetInt64()).ToArray();
        var close=g.GetProperty("closePorts").EnumerateArray().Select(x=>(x.GetProperty("elementId").GetInt64(),x.GetProperty("connectorId").GetInt32())).ToHashSet();
        if(removed.Length>25||removed.Distinct().Count()!=removed.Length||anchors.Length is <2 or >16||anchors.Distinct().Count()!=anchors.Length||
            anchors.Intersect(removed).Any()||close.Count==0||close.Count>32||close.Any(x=>!anchors.Contains(x.Item1)))
            throw Bad("Invalid anchor/removal or exact connector set.");
        if(wetRoute && (removed.Length!=1||anchors.Length!=3||
            !ops.Any(o=>JsonDefaults.String(o,"operationType")=="create_fitting"&&JsonDefaults.String(o,"fittingType")=="tee")))
            throw Bad("Wet junction gate needs exactly three anchors, one retired fitting, and an explicit native tee.");
        var removals=removed.ToHashSet();
        ElementId? wetSystem=null;
        foreach(var id in removed){
            var e=d.GetElement(new ElementId(id))??throw Bad("Missing removal");
            if(e.Pinned||e.GroupId!=ElementId.InvalidElementId||
               (wetRoute ? e is not FamilyInstance || e.Category?.BuiltInCategory!=BuiltInCategory.OST_PipeFitting || Ends(e).Length!=2 :
                   e is not CableTray && e.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting))
                throw Bad("Removal is not an unpinned, ungrouped cable tray component.");
            if(Ends(e).SelectMany(Peers).Any(q=>!removals.Contains(q.Item1)&&!anchors.Contains(q.Item1)))
                throw Bad("A removal has a connected component outside the exact plan scope.");
        }
        var offsets=ops.Where(o=>JsonDefaults.String(o,"operationType")==MepCoordinationExecutionRules.Offset).ToArray();
        long? offsetSource=null;
        Port[] offsetNeighbors=[];
        OffsetSystemState? offsetSystem=null;
        if(offsets.Length!=0){
            if(offsets.Length!=1 || removals.Count!=0 || !offsets[0].Equals(ops[0]) ||
                JsonDefaults.Int64(offsets[0],"elementId") is not long id || anchors.Contains(id) ||
                d.GetElement(new ElementId(id)) is not MEPCurve profile || profile is not (Duct or Pipe) ||
                JsonDefaults.Double(offsets[0],"minClearanceMm")!=clear ||
                JsonDefaults.Has(offsets[0],"wallRegistration") || JsonDefaults.Has(offsets[0],"wallLinkId") ||
                JsonDefaults.Has(offsets[0],"wallElementId")) throw Bad("Joint offset needs one exact duct or pressure-pipe source first, no deliberate deletions, and the same clearance floor.");
            var orig=Ends(profile);
            var outs=orig.SelectMany(Peers).ToArray();
            if(orig.Length!=2 || outs.Length!=2 || outs.Select(q=>q.Item1).Distinct().Count()!=2 ||
                outs.Any(q=>anchors.Contains(q.Item1))) throw Bad("Joint offset needs exactly two distinct protected outer neighbors.");
            offsetNeighbors=outs.SelectMany(q=>{
                var neighbor=d.GetElement(new ElementId(q.Item1));
                var connectors=neighbor is null?[]:PhysicalPorts(neighbor,true);
                if(connectors.Count(v=>v.Id==q.Item2)!=1)throw Bad("Joint offset neighbor is missing or its connected port is ambiguous.");
                return connectors.Select(v=>new Port(q.Item1,v.Id,v.Origin,v.CoordinateSystem.BasisZ.Normalize(),Peers(v),v.Id==q.Item2));
            }).ToArray();
            if(offsetNeighbors.Length>32 || offsetNeighbors.Count(q=>q.ConnectNow)!=2)throw Bad("Joint offset neighbor scope is incomplete.");
            offsetSource=id;
            offsetSystem=CaptureOffsetSystem(profile.MEPSystem);
        }
        var ports=new List<Port>();
        foreach(var id in anchors){
            var e=d.GetElement(new ElementId(id));
            if(wetRoute){
                if(e is not Pipe pipe||pipe.Location is not LocationCurve {Curve:Line}||
                   pipe.get_Parameter(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM)?.AsElementId() is not ElementId st||
                   d.GetElement(st) is not PipingSystemType {SystemClassification:MEPSystemClassification.FireProtectWet}||
                   (wetSystem is not null&&wetSystem!=st))throw Bad("Review requires three same-type native wet straight pipes.");
                wetSystem=st;
            }else if(e is not (CableTray or Duct))throw Bad("An anchor is not a surviving native duct or tray.");
            var ends=Ends(e);
            if(ends.Length!=2)throw Bad("An anchor's end connectors are ambiguous.");
            foreach(var connector in ends){
                var peers=Peers(connector);
                bool seek=close.Contains((id,connector.Id));
                if(seek&&peers.Any(p=>!removals.Contains(p.Item1))||!seek&&peers.Any(p=>removals.Contains(p.Item1)))
                    throw Bad("A port to be reconnected conflicts with an existing connection outside the reviewed replacement.");
                if(seek&&peers.Length>1)throw Bad("The exact port has multiple old peers.");
                ports.Add(new(id,connector.Id,connector.Origin,connector.CoordinateSystem.BasisZ.Normalize(),peers,seek));
            }
        }
        if(ports.Count(p=>p.ConnectNow)!=close.Count)throw Bad("An exact connector was not found.");
        var browserViews = new FilteredElementCollector(d).OfClass(typeof(View)).Cast<View>()
            .Where(IsSystemBrowser).ToDictionary(v=>v.Id.Value,Fingerprint);
        HashSet<long> Types<T>(BuiltInParameter p) where T:MEPCurve =>
            anchors.Select(id=>d.GetElement(new ElementId(id))).OfType<T>()
                .Select(curve=>curve.get_Parameter(p)?.AsElementId()?.Value??-1)
                .Where(id=>id>0).ToHashSet();
        var liftedOpenEnds=new Dictionary<(long,int),XYZ>();
        var reshaped=new Dictionary<(long,int),(XYZ Vertex,XYZ Inward)>();
        foreach(var op in ops.Where(o=>JsonDefaults.String(o,"operationType")=="reshape_tray_route_stock")){
            long id=op.GetProperty("elementId").GetInt64();
            if(!anchors.Contains(id)||d.GetElement(new ElementId(id)) is not CableTray tray ||
                tray.Location is not LocationCurve {Curve:Line line})throw Bad("Reshaped stock is not a reviewed surviving straight tray.");
            XYZ ReadPoint(string k) {
                var p=op.GetProperty(k);
                return new XYZ(p.GetProperty("xMm").GetDouble()/304.8,p.GetProperty("yMm").GetDouble()/304.8,p.GetProperty("zMm").GetDouble()/304.8);
            }
            var a=ReadPoint("start");var b=ReadPoint("end");
            if(a.DistanceTo(b)<=d.Application.ShortCurveTolerance)throw Bad("Requested reshaped stock has no usable axis.");
            var v=(b-a).Normalize();
            var stockPorts=ports.Where(x=>x.Owner==id).ToArray();
            if(stockPorts.Length==2 && stockPorts.Count(x=>x.ConnectNow)==1 && stockPorts.Single(x=>x.ConnectNow).Peers.Length==0){
                var join=stockPorts.Single(x=>x.ConnectNow);var far=stockPorts.Single(x=>!x.ConnectNow);
                var atStart=join.Origin.DistanceTo(line.GetEndPoint(0))<=.1/304.8;
                var vertex=atStart?a:b;var stable=atStart?b:a;var inward=(far.Origin-join.Origin).Normalize();
                var shift=vertex-join.Origin;
                var stockMode=JsonDefaults.String(op,"openStockMode");
                if(stockMode is "elevation_lift" or "elevation_lift_trim"){
                    if(far.Peers.Length!=0)throw Bad("Only an isolated stock with both ports open can move to a new elevation.");
                    var stableShift=stable-far.Origin;
                    static double XY(XYZ q)=>Math.Sqrt(q.X*q.X+q.Y*q.Y)*304.8;
                    if(stockMode=="elevation_lift_trim"){
                        var axial=shift.DotProduct(inward);
                        var remainder=(shift-axial*inward)-new XYZ(0,0,shift.Z);
                        bool exactFitting=ops.Count(o=>JsonDefaults.String(o,"operationType")=="create_fitting" &&
                            JsonDefaults.Int64(o,"reuseTrayElbowSymbolId") is >0 &&
                            ((JsonDefaults.Int64(o,"firstElementId")==id && JsonDefaults.Int64(o,"firstConnectorId")==join.Id) ||
                             (JsonDefaults.Int64(o,"secondElementId")==id && JsonDefaults.Int64(o,"secondConnectorId")==join.Id)))==1;
                        if(!MepCoordinationExecutionRules.IsSafeLiftedElbowStockTrim(axial*304.8,remainder.GetLength()*304.8,exactFitting))
                            throw Bad("Lifted end trim requires one exact reusable fitting, pure axial shortening of at most 100 mm, and fixed far XY.");
                        shift-=axial*inward;
                    }
                    if(Math.Abs(inward.Z)>.000001 ||
                        !MepCoordinationExecutionRules.IsSafeOpenTrayLift(shift.Z*304.8,stableShift.Z*304.8,XY(shift),XY(stableShift),vertex.DistanceTo(stable)*304.8) ||
                        !reshaped.TryAdd((id,join.Id),(vertex,inward)) || !liftedOpenEnds.TryAdd((id,far.Id),stable))
                        throw Bad("An isolated elevation lift must preserve the straight axis in XY and leave the registered far endpoint open.");
                    continue;
                }
                if(!MepCoordinationExecutionRules.IsSafeOpenTrayBorrow(shift.DotProduct(inward)*304.8,
                    shift.CrossProduct(inward).GetLength()*304.8,stable.DistanceTo(far.Origin)*304.8,vertex.DistanceTo(stable)*304.8,stockMode is "axial_borrow" or "axial_borrow_90",stockMode=="axial_borrow_90"))
                    throw Bad("Open tray stock borrowing must leave the far connector untouched and shorten one explicitly joined end on its original axis.");
                if(!reshaped.TryAdd((id,join.Id),(vertex,inward)))throw Bad("Repeated open tray stock reshape.");
                continue;
            }
            if(JsonDefaults.Has(op,"openStockMode"))throw Bad("Explicit open-stock mode requires exactly one selected original open end.");
            for(int i=0;i<2;i++){
                var match=ports.SingleOrDefault(x=>x.Owner==id && x.Origin.DistanceTo(line.GetEndPoint(i))<=0.1/304.8);
                if(match==null||!match.ConnectNow||match.Peers.Length!=1||!removals.Contains(match.Peers[0].Owner)||
                    d.GetElement(new ElementId(match.Peers[0].Owner))?.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting ||
                    !reshaped.TryAdd((id,match.Id),i==0?(a,v):(b,-v)))throw Bad("Both stock ends must be uniquely reviewed closures of explicitly removed tray fittings.");
            }
        }
        WetSnapshot? wet=null;
        if(wetRoute){
            var live=anchors.Select(id=>d.GetElement(new ElementId(id))).OfType<Pipe>().ToArray();
            var systems=live.Select(p=>p.MEPSystem).OfType<PipingSystem>().DistinctBy(x=>x.Id).Select(WetMembership).ToArray();
            if(live.Any(x=>x.MEPSystem is not PipingSystem)||systems.Length is <1 or >2||
               systems.Any(x=>x.Members.Length>5000)||systems.Count(x=>x.Equipment.HasValue)>1)
                throw Bad("Wet junction system scope is ambiguous.");
            var far=ports.Where(x=>!x.ConnectNow).SelectMany(x=>x.Peers).Select(x=>x.Owner)
                .Where(id=>!anchors.Contains(id)).Distinct().ToDictionary(id=>id,id=>WetNeighborFingerprint(d.GetElement(new ElementId(id))));
            wet=new(systems,far,PipeCenterDependents(d,removed));
        }
        var reviewedAnchors=anchors.ToHashSet();
        var tags=new FilteredElementCollector(d).OfClass(typeof(IndependentTag)).Cast<IndependentTag>()
            .Where(tag=>tag.GetTaggedElementIds().Count>0 && tag.GetTaggedElementIds().All(x=>reviewedAnchors.Contains(x.HostElementId.Value)))
            .Select(tag=>(tag.Id.Value,Fingerprint:TagFingerprint(tag))).Where(x=>x.Fingerprint!=null)
            .ToDictionary(x=>x.Value,x=>x.Fingerprint!);
        // This policy applies only to the expressly reviewed in-place stock workflow.
        // Local tags solely hosted by explicitly deleted stock fittings may be removed by Revit.
        var exactTagIds=new HashSet<long>();
        if(g.TryGetProperty("followAnchorTagIds",out var tagList)){
            if(tagList.ValueKind!=JsonValueKind.Array||tagList.GetArrayLength() is <1 or >16)
                throw Bad("Follow-only approval needs 1 to 16 reviewed anchor tag IDs.");
            foreach(var tag in tagList.EnumerateArray())
                if(!tag.TryGetInt64(out var tagId)||!tags.ContainsKey(tagId)||!exactTagIds.Add(tagId))
                    throw Bad("Follow-only tag is not exclusively bound to an exact reviewed route anchor.");
        }
        bool priority=reshaped.Count>0||exactTagIds.Count>0;
        var followTags=new Dictionary<long,(string,XYZ)>();
        var cascadeTags=new HashSet<long>();
        if(priority){
            var stockTagIds=ops.Where(x=>JsonDefaults.String(x,"operationType")=="reshape_tray_route_stock")
                .SelectMany(x=>JsonDefaults.Array(x,"tagIds")).Select(x=>x.GetInt64()).ToHashSet();
            foreach(var tag in new FilteredElementCollector(d).OfClass(typeof(IndependentTag)).Cast<IndependentTag>()){
                var refs=tag.GetTaggedElementIds();
                if(refs.Count==0||refs.Any(x=>x.HostElementId==ElementId.InvalidElementId||
                    x.LinkInstanceId!=ElementId.InvalidElementId))continue;
                var targets=refs.Select(x=>x.HostElementId.Value).ToArray();
                if(reshaped.Count>0&&targets.All(removals.Contains)&&!tag.IsOrphaned&&!tag.Pinned)cascadeTags.Add(tag.Id.Value);
                else if(!tag.IsOrphaned&&targets.All(reviewedAnchors.Contains)&&
                    (exactTagIds.Contains(tag.Id.Value)||stockTagIds.Contains(tag.Id.Value)||reshaped.Count>0&&targets.All(id=>d.GetElement(new ElementId(id)) is Duct)))
                    followTags.Add(tag.Id.Value,(TagRelationship(tag),tag.TagHeadPosition));
            }
        }
        if(exactTagIds.Any(id=>!followTags.ContainsKey(id)))throw Bad("A requested follow-only tag lacks native relationship proof.");
        var setbacks=new Dictionary<(long,int),double>();
        foreach(var op in ops.Where(o=>JsonDefaults.String(o,"operationType")==RefinedCoordinationRfi.AdaptiveJunction)){
            double max=op.GetProperty("maxSetbackMm").GetDouble();
            if(!double.IsFinite(max)||max<=0||max>2000)throw Bad("Adaptive setback must be finite and bounded.");
            foreach(string leg in new[]{"mainIn","mainOut","branch"}){
                var key=(op.GetProperty(leg+"Id").GetInt64(),op.GetProperty(leg+"Port").GetInt32());
                if(!ports.Any(p=>p.Owner==key.Item1&&p.Id==key.Item2&&p.ConnectNow&&p.Peers.Length==0)||
                   d.GetElement(new ElementId(key.Item1)) is not Duct||!setbacks.TryAdd(key,leg=="branch"?0:max))
                    throw Bad("Adaptive duct setback needs one exact originally open reviewed connector.");
            }
        }
        var routeViews=CaptureRouteViewReferences(d,removed,ops);
        return new(clear,removed,anchors,ports.ToArray(),browserViews,CaptureNativeDependents(d,anchors),
            Types<Duct>(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM), Types<Pipe>(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM),reshaped,tags,followTags,cascadeTags,priority||routeViews.Count>0,setbacks,liftedOpenEnds,wall,watch.Order().ToArray(),offsetSource,offsetNeighbors,offsetSystem,routeViews,wet);
    }
    // Bare Element is not a native classification. Admit only exact public-API
    // invariants, proven dependent on the same surviving reviewed owners twice.
    static Dictionary<long,ScopedDerived> CaptureNativeDependents(Document d,IEnumerable<long> owners) {
        var result=new Dictionary<long,ScopedDerived>();
        foreach(var owner in owners.Order()){
            var root=d.GetElement(new ElementId(owner));
            if(root is not (Duct or CableTray))continue;
            foreach(var id in root.GetDependentElements(null)){
                if(id==root.Id || d.GetElement(id) is not { } raw || NativeOpaqueFingerprint(raw) is not string seal)continue;
                if(result.TryGetValue(id.Value,out var previous)){
                    if(previous.Fingerprint!=seal)throw Bad("Inconsistent native dependent snapshot.");
                    result[id.Value]=previous with {Owners=[..previous.Owners,owner]};
                } else result.Add(id.Value,new(seal,[owner]));
            }
        }
        return result;
    }
    static bool IsCategorylessMetadata(Element? e,bool added,bool deleted){
        if(e==null||e.GetType()!=typeof(Element)||e.Category!=null||added||deleted)return false;
        try{
            using var opts=new Options{IncludeNonVisibleObjects=true};
            using var g=e.get_Geometry(opts);
            using var bounds=e.get_BoundingBox(null);
            return NativeChangeReceipt.IsInternalCategorylessModification(added,deleted,true,false,
                g?.Any()==true,bounds!=null);
        }catch(Autodesk.Revit.Exceptions.ApplicationException){return false;}
    }
    static string? NativeOpaqueFingerprint(Element e){
        try{return ReadOpaqueFingerprint(e);}
        catch(Autodesk.Revit.Exceptions.ApplicationException){return null;}
    }
    static string? ReadOpaqueFingerprint(Element e){
        if(e.GetType()!=typeof(Element)||e.Category is not null||e is ElementType||e.ViewSpecific||e.Pinned||
            e.OwnerViewId!=ElementId.InvalidElementId||e.GroupId!=ElementId.InvalidElementId||
            e.LevelId!=ElementId.InvalidElementId||e.GetTypeId()!=ElementId.InvalidElementId||
            e.GetEntitySchemaGuids().Count!=0||e.Location!=null||e.get_BoundingBox(null)!=null||
            e.GetDependentElements(null).Any(id=>id!=e.Id))return null;
        using var options=new Options{IncludeNonVisibleObjects=true};
        using var physical=e.get_Geometry(options);
        if(physical?.Any()==true)return null;
        return JsonSerializer.Serialize(new {e.UniqueId,e.Name, workset=e.WorksetId.IntegerValue,
            option=e.DesignOption?.Id.Value});

    }
    static bool IsScopedNativeSystem(Element? e,Snapshot s,HashSet<long> scope){
        var (network,allowedType,parameter) = e switch {
            MechanicalSystem m when m.GetType()==typeof(MechanicalSystem) && m.Category?.BuiltInCategory==BuiltInCategory.OST_DuctSystem =>
                (m.DuctNetwork,s.DuctSystemTypes,BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM),
            PipingSystem p when p.GetType()==typeof(PipingSystem) && p.Category?.BuiltInCategory==BuiltInCategory.OST_PipingSystem =>
                (p.PipingNetwork,s.PipeSystemTypes,BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM),
            _=>((ElementSet?)null,(HashSet<long>?)null,(BuiltInParameter)0)
        };
        if(e is not MEPSystem system||network==null||allowedType==null||!allowedType.Contains(system.GetTypeId().Value))
            return false;
        var runs=network.Cast<Element>().ToArray();
        var members=runs.Concat(system.Elements?.Cast<Element>()??Enumerable.Empty<Element>())
            .Concat(system.BaseEquipment is Element b?new[]{b}:Array.Empty<Element>()).ToArray();
        return runs.OfType<MEPCurve>().Any()&&members.All(x=>scope.Contains(x.Id.Value))&&
            runs.OfType<MEPCurve>().All(x=>x.get_Parameter(parameter)?.AsElementId()==system.GetTypeId());
    }
    private static Dictionary<long,string> CaptureRouteViewReferences(Document d,long[] removed,IReadOnlyList<JsonElement> ops) {
        if(removed.Length is <1 or >4||ops.All(o=>JsonDefaults.String(o,"operationType") is not ("create_cable_tray" or "create_pipe"))||
           removed.Any(id=>d.GetElement(new ElementId(id)) is not {} e||
              e.Category?.BuiltInCategory is not (BuiltInCategory.OST_CableTray or BuiltInCategory.OST_CableTrayFitting or BuiltInCategory.OST_PipeFitting)))return [];
        using var collector=new FilteredElementCollector(d);
        var candidates=collector.OfClass(typeof(View3D)).Cast<View3D>().Where(v=>!v.IsTemplate && v.AreGraphicsOverridesAllowed()).Take(81).ToArray();
        if(candidates.Length>80)return [];
        using var blank=new OverrideGraphicSettings();
        string defaults=RouteGraphics(blank);
        var found=new Dictionary<long,string>();
        foreach(var v in candidates) {
            var refs=removed.Select(id=>d.GetElement(new ElementId(id))).Any(e=>{
                using var g=v.GetElementOverrides(e!.Id);
                return e.IsHidden(v)||RouteGraphics(g)!=defaults;
            });
            if(refs)found[v.Id.Value]=RouteViewFingerprint(v);
        }
        return found;
    }
    private static string RouteGraphics(OverrideGraphicSettings g) {
        static string ColorKey(Color c)=>c.IsValid?$"{c.Red},{c.Green},{c.Blue}":"-";
        return string.Join("|",g.Halftone,g.Transparency,g.DetailLevel,g.ProjectionLineWeight,g.CutLineWeight,
            g.ProjectionLinePatternId.Value,g.CutLinePatternId.Value,ColorKey(g.ProjectionLineColor),ColorKey(g.CutLineColor),
            g.SurfaceForegroundPatternId.Value,g.SurfaceBackgroundPatternId.Value,g.CutForegroundPatternId.Value,g.CutBackgroundPatternId.Value,
            ColorKey(g.SurfaceForegroundPatternColor),ColorKey(g.SurfaceBackgroundPatternColor),ColorKey(g.CutForegroundPatternColor),ColorKey(g.CutBackgroundPatternColor),
            g.IsSurfaceForegroundPatternVisible,g.IsSurfaceBackgroundPatternVisible,g.IsCutForegroundPatternVisible,g.IsCutBackgroundPatternVisible);
    }
    private static string RouteViewFingerprint(View3D view) {
        static double[] V(XYZ p)=>[p.X,p.Y,p.Z];
        object? Box(BoundingBoxXYZ? b) => b is null?null:new {min=V(b.Min),max=V(b.Max),o=V(b.Transform.Origin),x=V(b.Transform.BasisX),y=V(b.Transform.BasisY),z=V(b.Transform.BasisZ)};
        var o=view.GetOrientation();
        using var section=view.GetSectionBox();
        using var crop=view.CropBox;
        return JsonSerializer.Serialize(new {view.UniqueId,view.Name,view.ViewType,view.Scale,view.DetailLevel,view.DisplayStyle,
            view.Discipline,view.PartsVisibility,view.IsPerspective,view.IsSectionBoxActive,view.CropBoxActive,view.CropBoxVisible,
            template=view.ViewTemplateId.Value,type=view.GetTypeId().Value,crop=Box(crop),section=Box(section),
            eye=V(o.EyePosition),up=V(o.UpDirection),forward=V(o.ForwardDirection),
            filters=view.GetOrderedFilters().Select(id=>{using var g=view.GetFilterOverrides(id);return new{id=id.Value,visible=view.GetFilterVisibility(id),enabled=view.GetIsFilterEnabled(id),settings=RouteGraphics(g)};}).ToArray()});
    }
    static string TagRelationship(IndependentTag t)=>JsonSerializer.Serialize(new {
        t.UniqueId, view=t.OwnerViewId.Value, type=t.GetTypeId().Value,t.HasLeader,t.Pinned,t.TagOrientation,
        targets=t.GetTaggedLocalElementIds().Select(id=>id.Value).Order().ToArray()
    });
    static string? TagFingerprint(IndependentTag tag){
        if(tag.IsOrphaned||tag.OwnerViewId==ElementId.InvalidElementId)return null;
        try {
            double[] Point(XYZ p)=>[p.X,p.Y,p.Z];
            var refs=tag.GetTaggedReferences().Select(r=>new {
                reference=r.ConvertToStableRepresentation(tag.Document),
                visible=tag.HasLeader&&tag.IsLeaderVisible(r),
                elbow=tag.HasLeader&&tag.IsLeaderVisible(r)&&tag.HasLeaderElbow(r)?Point(tag.GetLeaderElbow(r)):null,
                freeEnd=tag.HasLeader&&tag.IsLeaderVisible(r)&&tag.LeaderEndCondition==LeaderEndCondition.Free?Point(tag.GetLeaderEnd(r)):null
            }).OrderBy(x=>x.reference,StringComparer.Ordinal).ToArray();
            if(refs.Length==0 || tag.HasLeader&&tag.LeaderEndCondition!=LeaderEndCondition.Free)return null;
            return JsonSerializer.Serialize(new {tag.UniqueId,view=tag.OwnerViewId.Value,type=tag.GetTypeId().Value,
                tag.Pinned,tag.TagOrientation,tag.HasLeader,head=Point(tag.TagHeadPosition),refs,
                tagged=tag.GetTaggedElementIds().Select(x=>new[]{x.HostElementId.Value,x.LinkInstanceId.Value,x.LinkedElementId.Value})
                    .OrderBy(x=>x[0]).ThenBy(x=>x[1]).ThenBy(x=>x[2]).ToArray()});
        }catch(Autodesk.Revit.Exceptions.ApplicationException){return null;}
    }
    static bool IsSystemBrowser(View v)=>v.GetType()==typeof(View) && v.ViewType==ViewType.SystemBrowser &&
        v.Category==null && !v.IsTemplate;
    static string Fingerprint(View v)=>string.Join("|",v.UniqueId,v.Name,v.IsTemplate,v.ViewTemplateId.Value,
        v.GetTypeId().Value,v.OwnerViewId.Value,v.ViewSpecific,v.ViewType,v.DetailLevel,v.DisplayStyle);
    static bool IsRouteFitting(FamilyInstance f)=>f.Category?.BuiltInCategory is
        BuiltInCategory.OST_DuctFitting or BuiltInCategory.OST_CableTrayFitting;
    static bool ProveInsertedFitting(FamilyInstance f,HashSet<long> proposed,Snapshot s){
        var ends=PhysicalPorts(f,true);
        if(ends.Length<2)return false;
        var approvedAnchors=s.Ports.Where(p=>p.ConnectNow).Select(p=>(p.Owner,p.Id)).ToHashSet();
        return ends.All(c=>{
            var p=Peers(c);
            return p.Length==1 && (proposed.Contains(p[0].Item1)||approvedAnchors.Contains(p[0]));
        });
    }
    internal sealed record TraySymbolUse(long Id,bool HasInstance,bool HasRoutingReference,int CheckedTrayTypes);
    internal static TraySymbolUse[] ReadWatchedTraySymbolUses(Document doc,Snapshot? s,IReadOnlyList<JsonElement> ops)
    {
        if(s is null || s.WatchTrayFittingTypeIds.Length==0 || s.TrayWall is not null ||
           !ops.Any(o=>JsonDefaults.String(o,"operationType")=="create_fitting" && JsonDefaults.String(o,"fittingType")=="elbow") ||
           ops.Any(o=>JsonDefaults.String(o,"operationType") is not
               ("reshape_tray_route_stock" or "create_cable_tray" or "create_fitting" or "connect_elements"))) return [];
        // Do not enumerate arbitrary parameters or dereference their definitions. Revit
        // can terminate inside native StorageType resolution for unused internal symbols.
        BuiltInParameter[] slots = [
            BuiltInParameter.RBS_CURVETYPE_DEFAULT_BEND_PARAM, BuiltInParameter.RBS_CURVETYPE_DEFAULT_HORIZONTAL_BEND_PARAM,
            BuiltInParameter.RBS_CURVETYPE_DEFAULT_ELBOW_PARAM, BuiltInParameter.RBS_CURVETYPE_DEFAULT_ELBOWUP_PARAM,
            BuiltInParameter.RBS_CURVETYPE_DEFAULT_ELBOWDOWN_PARAM, BuiltInParameter.RBS_CURVETYPE_DEFAULT_TEE_PARAM,
            BuiltInParameter.RBS_CURVETYPE_DEFAULT_TEEUP_PARAM, BuiltInParameter.RBS_CURVETYPE_DEFAULT_TEEDOWN_PARAM,
            BuiltInParameter.RBS_CURVETYPE_DEFAULT_CROSS_PARAM, BuiltInParameter.RBS_CURVETYPE_DEFAULT_TRANSITION_PARAM,
            BuiltInParameter.RBS_CURVETYPE_DEFAULT_UNION_PARAM, BuiltInParameter.RBS_CURVETYPE_DEFAULT_CAP_PARAM,
            BuiltInParameter.RBS_CURVETYPE_DEFAULT_TAKEOFF_PARAM, BuiltInParameter.RBS_CURVETYPE_DEFAULT_MECHJOINT_PARAM
        ];
        try
        {
            using var types = new FilteredElementCollector(doc).OfClass(typeof(CableTrayType));
            var trayTypes=types.Cast<CableTrayType>().Take(129).ToArray();
            if(trayTypes.Length is <1 or >128 || trayTypes.Any(t=>!t.IsValidObject)) return [];
            var refs=new HashSet<long>();
            foreach(var t in trayTypes)
                foreach(var slot in slots)
                    if(t.get_Parameter(slot)?.AsElementId() is ElementId id && id.Value>0) refs.Add(id.Value);
            foreach(var op in ops)
                if(JsonDefaults.Int64(op,"reuseTrayElbowSymbolId") is long symbolId) refs.Add(symbolId);
            var result=new List<TraySymbolUse>();
            foreach(var value in s.WatchTrayFittingTypeIds){
                var id=new ElementId(value);
                if(doc.GetElement(id) is not FamilySymbol {IsValidObject:true} symbol ||
                   symbol.GetType()!=typeof(FamilySymbol) || symbol.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting) return [];
                using var filter=new FamilyInstanceFilter(doc,id);
                using var instances=new FilteredElementCollector(doc).WhereElementIsNotElementType().WherePasses(filter);
                result.Add(new(value,instances.Any(),refs.Contains(value),trayTypes.Length));
            }
            return result.ToArray();
        }
        catch(Autodesk.Revit.Exceptions.ApplicationException) {return [];}
        catch(InvalidOperationException) {return [];}
    }
    internal static object Verify(Document d,Snapshot s,IReadOnlyList<long> added,NativeChangeEvidence e,string warningCount,
        MepPenetrationSleevesRules.VerifiedTrayWallPair? wallPair=null,IReadOnlyCollection<TraySymbolUse>? provenPurges=null){
        var fresh=added.Distinct().ToHashSet();
        Element? Get(long id)=>d.GetElement(new ElementId(id));
        var proposed=new HashSet<long>(fresh);
        if((s.TrayWall is null)!=(wallPair is null))throw Bad("Missing verified tray wall sleeve.");
        var sleeveId=wallPair?.SleeveId;
        if(wallPair is not null){
            if(!fresh.Remove(wallPair.SleeveId) || !fresh.Contains(wallPair.TrayId) || Get(wallPair.SleeveId) is not FamilyInstance sleeve)
                throw Bad("Unexpected tray wall sleeve identity.");
            if(s.TrayWall is { } sleeveScope && Get(wallPair.TrayId) is MEPCurve carrier &&
               carrier.Location is LocationCurve {Curve:Line sleeveLine}){
                var center=new XYZ(sleeveScope.X/304.8,sleeveScope.Y/304.8,sleeveScope.Z/304.8);
                var axis=sleeveLine.Direction.Normalize();
                var boundPlanes=e.ObservedAddedElementIds.Where(id=>Get(id) is SketchPlane plane &&
                    (sleeve.Host?.Id==plane.Id || sleeve.HostFace?.ElementId==plane.Id ||
                     plane.GetDependentElements(null).Contains(sleeve.Id))).ToArray();
                if(boundPlanes.Length>1)throw Bad("Ambiguous new sleeve work-plane dependency.");
                foreach(var id in boundPlanes){
                    var plane=(SketchPlane)Get(id)!;var geo=plane.GetPlane();
                    if(plane.GetDependentElements(null).Any(x=>x!=sleeve.Id&&x!=plane.Id)||
                        Math.Abs(geo.Normal.Normalize().DotProduct(axis))<.999999||
                        Math.Abs((geo.Origin-center).DotProduct(axis))*304.8>.1)
                        throw Bad("A new sleeve sketch datum is not exact, unique to the approved sleeve, and coaxial.");
                    proposed.Add(id);
                }
            }
            if(sleeve.Host is ReferencePlane datum && e.ObservedAddedElementIds.Contains(datum.Id.Value))
                proposed.Add(datum.Id.Value);
        }
        var auxiliary=proposed.Except(fresh).ToHashSet();
        var extra=e.ObservedAddedElementIds.Except(fresh).Except(auxiliary).ToArray();
        // Revit may create a secondary fitting through a native fitting/ConnectTo API.
        // It is part of the geometry guard only if every physical port is scoped and reciprocal.
        foreach(var id in extra)
            if(Get(id) is FamilyInstance fitting && (IsRouteFitting(fitting) || s.TrayWall?.IsPipe==true && fitting.Category?.BuiltInCategory==BuiltInCategory.OST_PipeFitting))
                proposed.Add(id);
        var derivedAdded=extra.Where(id=>proposed.Contains(id) && Get(id) is FamilyInstance f &&
            ProveInsertedFitting(f,proposed,s)).ToHashSet();
        // Also require reachability from the planned physical components or reviewed open
        // anchors; an isolated reciprocal loop is not a legitimate derived addition.
        var reached=fresh.Concat(s.Anchors).ToHashSet();
        while(true){
            var next=derivedAdded.Where(id=>!reached.Contains(id) &&
                PhysicalPorts(Get(id)!,true).Any(c=>Peers(c).Any(peer=>reached.Contains(peer.Item1)))).ToArray();
            if(next.Length==0)break;
            reached.UnionWith(next);
        }
        derivedAdded.IntersectWith(reached);
        fresh.UnionWith(derivedAdded);
        var scoped=fresh.Concat(s.Anchors).ToHashSet();
        var verifiedSystems=extra.Where(id=>IsScopedNativeSystem(Get(id),s,scoped)).ToArray();
        var wetOwners=new HashSet<long>();
        var wetCenters=new HashSet<long>();var wetDeleted=new HashSet<long>();
        if(s.Wet is {} reviewed) {
            var afterSystem=s.Anchors.Select(id=>(Get(id) as Pipe)?.MEPSystem as PipingSystem).ToArray();
            if(afterSystem[0] is not { } active||afterSystem.Any(system=>system?.Id!=active.Id))
                throw Bad("Reviewed wet anchors did not join one exact native system.");
            var wetAfter=WetMembership(active);
            var preserved=reviewed.Systems.SingleOrDefault(x=>x.Id==wetAfter.Id);
            var expected=reviewed.Systems.SelectMany(x=>x.Members).Except(s.Removed).Concat(fresh).ToHashSet();
            if(preserved is null||preserved.Identity!=wetAfter.Identity||preserved.TypeId!=wetAfter.TypeId||
               wetAfter.Equipment!=reviewed.Systems.Select(x=>x.Equipment).FirstOrDefault(x=>x.HasValue)||
               !expected.SetEquals(wetAfter.Members))
                throw new BridgeException("mep_route_quality_gate","Wet junction changed native membership outside the exact route.",
                    new {retained=wetAfter.Id,missing=expected.Except(wetAfter.Members),extra=wetAfter.Members.Except(expected)});
            wetOwners.Add(wetAfter.Id);
            foreach(var retired in reviewed.Systems.Where(x=>x.Id!=wetAfter.Id)){
                if(Get(retired.Id) is not null)throw Bad("Retired wet system is still present.");
                wetDeleted.Add(retired.Id);
            }
            foreach(var (id,seal) in reviewed.FarPeers){
                if(Get(id) is not {} element||WetNeighborFingerprint(element)!=seal)throw Bad("A wet route outer neighbor moved or reconnected.");
                wetOwners.Add(id);
            }
            wetCenters=PipeCenterDependents(d,scoped.Concat(reviewed.FarPeers.Keys));
            wetDeleted.UnionWith(reviewed.RemovedCenterLines);
        }
        var badAdded=extra.Except(derivedAdded).Except(verifiedSystems).Except(wetCenters).ToArray();
        var derivedModified=e.ObservedModifiedElementIds.Where(id=>s.BrowserViews.TryGetValue(id,out var before) &&
            Get(id) is View v && IsSystemBrowser(v) && before==Fingerprint(v)).ToArray();
        var currentDependents=CaptureNativeDependents(d,s.Anchors);
        var verifiedDependents=e.ObservedModifiedElementIds.Where(id=>
            s.NativeDependents.TryGetValue(id,out var before)&&currentDependents.TryGetValue(id,out var after)&&
            before.Fingerprint==after.Fingerprint&&before.Owners.SequenceEqual(after.Owners)).ToArray();
        var stableTags=e.ObservedModifiedElementIds.Where(id=>s.ApprovedTags.TryGetValue(id,out var before) &&
            Get(id) is IndependentTag tag && before==TagFingerprint(tag)).ToArray();
        var followed=e.ObservedModifiedElementIds.Where(id=>s.FollowTags.TryGetValue(id,out var prior) &&
            Get(id) is IndependentTag tag && !tag.IsOrphaned && TagRelationship(tag)==prior.Relationship)
            .Select(id=>new {tagId=id,headDriftMm=((IndependentTag)Get(id)!).TagHeadPosition.DistanceTo(s.FollowTags[id].Head)*304.8}).ToArray();
        var dropped=e.ObservedDeletedElementIds.Where(id=>s.CascadeTags.Contains(id)&&Get(id)==null).Order().ToArray();
        var opaque=(s.PermitCategorylessMetadata||s.Wet is not null)?e.ObservedModifiedElementIds.Where(id=>
            IsCategorylessMetadata(Get(id),e.ObservedAddedElementIds.Contains(id),e.ObservedDeletedElementIds.Contains(id)))
            .Order().ToArray():[];
        var verifiedOffsetOwners=new HashSet<long>();
        if(s.OffsetSource is long original){
            if(Get(original) is not (Duct or Pipe))throw Bad("Joint offset source did not survive.");
            verifiedOffsetOwners.Add(original);
            foreach(var expected in s.OffsetNeighbors){
                var e0=Get(expected.Owner)??throw Bad("Joint offset lost a protected neighbor.");
                var actual=PhysicalPorts(e0,true).SingleOrDefault(x=>x.Id==expected.Id)??throw Bad("Joint offset lost a protected neighbor port.");
                var peers=Peers(actual);
                if(actual.Origin.DistanceTo(expected.Origin)*304.8>.1 ||
                   actual.CoordinateSystem.BasisZ.Normalize().DotProduct(expected.Axis)<.999999 ||
                   (expected.ConnectNow ? peers.Length!=1 || (peers[0].Item1!=original&&!fresh.Contains(peers[0].Item1))
                       : !peers.SequenceEqual(expected.Peers)))
                    throw Bad("Joint offset changed an outer neighbor's position or unrelated connection.");
                verifiedOffsetOwners.Add(expected.Owner);
            }
        }
        object? verifiedOffsetSystem=null;
        if(s.BaselineOffsetSystem is {} prior && e.ObservedModifiedElementIds.Contains(prior.Id) &&
            CaptureOffsetSystem(Get(prior.Id) as MechanicalSystem) is {} after){
            var removedMembers=prior.Members.Except(after.Members).ToArray();
            var newMembers=after.Members.Except(prior.Members).ToArray();
            if(after.UniqueId!=prior.UniqueId||after.TypeId!=prior.TypeId||after.BaseEquipmentId!=prior.BaseEquipmentId||
               removedMembers.Length!=0 || newMembers.Any(id=>!fresh.Contains(id)||Get(id) is not (Duct or FamilyInstance)))
                throw new BridgeException("mep_route_quality_gate","Scope offset changed unrelated mechanical system membership.",
                    new {prior.Id,removedMembers,newMembers});
            verifiedOffsetOwners.Add(prior.Id);
            verifiedOffsetSystem=new {after.Id,addedRouteMembers=newMembers,originalMembersPreserved=true};
        }
        var retiredGraphicReferences=e.ObservedModifiedElementIds.Where(id=>
            s.RouteViewReferences.TryGetValue(id,out var viewBefore) && Get(id) is View3D v && viewBefore==RouteViewFingerprint(v)
            && s.Removed.All(rid=>Get(rid) is null && e.ObservedDeletedElementIds.Contains(rid))).ToArray();
        var badModified=e.ObservedModifiedElementIds.Except(retiredGraphicReferences).Except(s.Anchors).Except(fresh).Except(auxiliary).Except(s.Removed).Except(stableTags).Except(followed.Select(x=>x.tagId)).Except(dropped)
            .Except(derivedModified).Except(verifiedDependents).Except(verifiedOffsetOwners).Except(opaque).Except(wetOwners).Except(wetCenters).ToArray();
        var purges=provenPurges??Array.Empty<TraySymbolUse>();
        var unexpectedDeleted=e.ObservedDeletedElementIds.Except(s.Removed).Except(dropped).Except(purges.Select(x=>x.Id)).Except(wetDeleted).ToArray();
        var missingDeleted=s.Removed.Except(e.ObservedDeletedElementIds).ToArray();
        string Info(long id) {
            var x=Get(id);
            return x is null ? id+":missing" :
                $"{id}:{x.GetType().FullName}:{x.Category?.BuiltInCategory.ToString() ?? "categoryless"}";
        }
        if(warningCount!="0"||!e.CaptureComplete||e.ObservedEventCount==0||
            unexpectedDeleted.Length!=0 || missingDeleted.Length!=0 || badModified.Length!=0 || badAdded.Length!=0)
            throw new BridgeException("mep_route_quality_gate","Unexpected native route effects; the group will roll back.",new {
                warningCount,e.CaptureComplete,e.ObservedEventCount,
                unexpectedAdded=badAdded.Select(Info).ToArray(),unexpectedModified=badModified.Select(Info).ToArray(),
                unexpectedDeleted,unexpectedDeletedLiveState=unexpectedDeleted.Select(Info).ToArray(),engineAutoPurgedUnusedSymbol=purges,missingDeleted,derivedAdded,derivedModified,verifiedDependents,verifiedSystems,stableTags,followed,dropped,retiredGraphicReferences,internal_categoryless_metadata=opaque
            });
        var adaptiveDuctPortDrifts=new List<object>();
        foreach(var p in s.Ports){
            var anchor=d.GetElement(new ElementId(p.Owner));
            var c=Ends(anchor).SingleOrDefault(q=>q.Id==p.Id)??throw Bad("Anchor connector disappeared.");
            var peers=Peers(c);
            var delta=c.Origin-p.Origin;
            if(s.Reshaped.TryGetValue((p.Owner,p.Id),out var stock)){
                var shift=c.Origin-stock.Vertex;
                var trim=shift.DotProduct(stock.Inward)*304.8;
                if(trim<-.1||trim>600||shift.CrossProduct(stock.Inward).GetLength()*304.8>.1 ||
                    c.CoordinateSystem.BasisZ.Normalize().DotProduct(stock.Inward)>-.999999)
                    throw Bad(FormattableString.Invariant($"Reshaped stock connector {p.Owner}:{p.Id} left its reviewed axis / 600 mm inward trim bound; measured {trim:F3} mm."));
            }else if(s.LiftedOpenEnds.TryGetValue((p.Owner,p.Id),out var farTarget)){
                if(p.ConnectNow || c.Origin.DistanceTo(farTarget)>0.1/304.8 || c.CoordinateSystem.BasisZ.DotProduct(p.Axis)<.999999)
                    throw Bad("Lifted legitimate far endpoint changed from its exact reviewed target.");
            }else if(s.AdaptiveSetbacks.TryGetValue((p.Owner,p.Id),out double maxTrim)){
                var inwardMm=-delta.DotProduct(p.Axis)*304.8;
                var lateralMm=delta.CrossProduct(p.Axis).GetLength()*304.8;
                var aligned=c.CoordinateSystem.BasisZ.Normalize().DotProduct(p.Axis);
                if(inwardMm<-.1||inwardMm>maxTrim+.1||lateralMm>.1||aligned<.999999)
                    throw new BridgeException("mep_route_quality_gate","Adaptive duct connector left its exact reviewed longitudinal setback.",new {
                        elementId=p.Owner,connectorId=p.Id,inwardMm,lateralMm,aligned,approvedSetbackMm=maxTrim});
                adaptiveDuctPortDrifts.Add(new {elementId=p.Owner,connectorId=p.Id,inwardMm,lateralMm,approvedSetbackMm=maxTrim});
            }else if(p.ConnectNow ? delta.GetLength()>300/304.8||delta.CrossProduct(p.Axis).GetLength()>0.1/304.8 : delta.GetLength()>0.1/304.8)
                throw Bad("Protected anchor endpoint moved: "+p.Owner+":"+p.Id);
            if(p.ConnectNow ? peers.Length!=1||!fresh.Contains(peers[0].Item1) : !peers.SequenceEqual(p.Peers))
                throw Bad("Anchor reciprocal connection did not match: "+p.Owner+":"+p.Id);
        }
        foreach(var id in fresh){
            var element=d.GetElement(new ElementId(id))??throw Bad("A new route element disappeared.");
            var ports=PhysicalPorts(element,true);
            if(ports.Length<2||ports.Any(q=>Peers(q).Length!=1))throw Bad("New run/fitting not fully connected: "+id);
        }
        var geometry=MepCoordinationExecutionGuard.Verify(d,fresh.Concat(s.Anchors).Concat(sleeveId is long sid?new[]{sid}:Array.Empty<long>()).Select(x=>new ElementId(x)),s.Clearance,verifiedTrayWall:wallPair);
        return new {verified=true,closedAnchorPorts=s.Ports.Count(p=>p.ConnectNow),adaptiveDuctPortDrifts,deliberateRemovedIds=s.Removed,verifiedImplicitFittingIds=derivedAdded.Order().ToArray(),verifiedSystemBrowserIds=derivedModified,verifiedScopedDependentIds=verifiedDependents,verifiedDerivedSystemIds=verifiedSystems,verifiedUnchangedTagStructureIds=stableTags,verifiedJointOffsetSystem=verifiedOffsetSystem,engineAutoPurgedUnusedSymbol=purges,retiredGraphicReferences,internal_categoryless_metadata=opaque,followedTagReadback=followed,deletedDependentTagIds=dropped,tagTextLayoutRecheckRequired=stableTags.Length+followed.Length+dropped.Length>0,geometry};
    }
}


