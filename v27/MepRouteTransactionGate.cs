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
    internal sealed record Snapshot(double Clearance,long[] Removed,long[] Anchors,Port[] Ports,Dictionary<long,string> BrowserViews,Dictionary<long,ScopedDerived> NativeDependents,HashSet<long> DuctSystemTypes,HashSet<long> PipeSystemTypes, Dictionary<(long,int),(XYZ Vertex,XYZ Inward)> Reshaped, Dictionary<long,string> ApprovedTags,Dictionary<long,(string Relationship,XYZ Head)> FollowTags,HashSet<long> CascadeTags,bool PermitCategorylessMetadata,Dictionary<(long,int),double> AdaptiveSetbacks);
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
        if(g.ValueKind!=JsonValueKind.Object||g.EnumerateObject().Count()!=fields.Length||fields.Any(k=>!g.TryGetProperty(k,out _)))throw Bad("Invalid exact route gate fields.");
        var clear=g.GetProperty("minClearanceMm").GetDouble();
        var prefs=ModelingModePreference.Read(RuntimeFiles.DirectoryPath);
        if(!double.IsFinite(clear)||clear<2200||prefs.Mode!="coordination"||clear<prefs.MinClearanceMm||d.GetWarnings().Count!=0)
            throw Bad("Coordination mode, configured headroom, and zero baseline warnings are required.");
        var allow=new[]{"create_cable_tray","create_duct","create_fitting","connect_elements","delete_element",RefinedCoordinationRfi.AdaptiveJunction,"reshape_tray_route_stock"};
        if(ops.Count is <1 or >80||ops.Any(o=>!allow.Contains(JsonDefaults.String(o,"operationType"))))throw Bad("Only reviewed duct/tray route operations are permitted.");
        var removed=ops.Where(o=>JsonDefaults.String(o,"operationType")=="delete_element").Select(o=>o.GetProperty("elementId").GetInt64()).ToArray();
        var anchors=g.GetProperty("anchorElementIds").EnumerateArray().Select(r=>r.GetInt64()).ToArray();
        var close=g.GetProperty("closePorts").EnumerateArray().Select(x=>(x.GetProperty("elementId").GetInt64(),x.GetProperty("connectorId").GetInt32())).ToHashSet();
        if(removed.Length>25||removed.Distinct().Count()!=removed.Length||anchors.Length is <2 or >16||anchors.Distinct().Count()!=anchors.Length||
            anchors.Intersect(removed).Any()||close.Count==0||close.Count>32||close.Any(x=>!anchors.Contains(x.Item1)))
            throw Bad("Invalid anchor/removal or exact connector set.");
        var removals=removed.ToHashSet();
        foreach(var id in removed){
            var e=d.GetElement(new ElementId(id))??throw Bad("Missing removal");
            if(e.Pinned||e.GroupId!=ElementId.InvalidElementId||e is not CableTray && e.Category?.Id.Value!=(long)BuiltInCategory.OST_CableTrayFitting)
                throw Bad("Removal is not an unpinned, ungrouped cable tray component.");
            if(Ends(e).SelectMany(Peers).Any(q=>!removals.Contains(q.Item1)&&!anchors.Contains(q.Item1)))
                throw Bad("A removal has a connected component outside the exact plan scope.");
        }
        var ports=new List<Port>();
        foreach(var id in anchors){
            var e=d.GetElement(new ElementId(id));
            if(e is not (CableTray or Duct))throw Bad("An anchor is not a surviving native duct or tray.");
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
            for(int i=0;i<2;i++){
                var match=ports.SingleOrDefault(x=>x.Owner==id && x.Origin.DistanceTo(line.GetEndPoint(i))<=0.1/304.8);
                if(match==null||!match.ConnectNow||match.Peers.Length!=1||!removals.Contains(match.Peers[0].Owner)||
                    d.GetElement(new ElementId(match.Peers[0].Owner))?.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting ||
                    !reshaped.TryAdd((id,match.Id),i==0?(a,v):(b,-v)))throw Bad("Both stock ends must be uniquely reviewed closures of explicitly removed tray fittings.");
            }
        }
        var reviewedAnchors=anchors.ToHashSet();
        var tags=new FilteredElementCollector(d).OfClass(typeof(IndependentTag)).Cast<IndependentTag>()
            .Where(tag=>tag.GetTaggedElementIds().Count>0 && tag.GetTaggedElementIds().All(x=>reviewedAnchors.Contains(x.HostElementId.Value)))
            .Select(tag=>(tag.Id.Value,Fingerprint:TagFingerprint(tag))).Where(x=>x.Fingerprint!=null)
            .ToDictionary(x=>x.Value,x=>x.Fingerprint!);
        // This policy applies only to the expressly reviewed in-place stock workflow.
        // Local tags solely hosted by explicitly deleted stock fittings may be removed by Revit.
        bool priority=reshaped.Count>0;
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
                if(targets.All(removals.Contains)&&!tag.IsOrphaned&&!tag.Pinned)cascadeTags.Add(tag.Id.Value);
                else if(!tag.IsOrphaned&&targets.All(reviewedAnchors.Contains)&&
                    (stockTagIds.Contains(tag.Id.Value)||targets.All(id=>d.GetElement(new ElementId(id)) is Duct)))
                    followTags.Add(tag.Id.Value,(TagRelationship(tag),tag.TagHeadPosition));
            }
        }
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
        return new(clear,removed,anchors,ports.ToArray(),browserViews,CaptureNativeDependents(d,anchors),
            Types<Duct>(BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM), Types<Pipe>(BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM),reshaped,tags,followTags,cascadeTags,priority,setbacks);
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
        var all=e.Parameters.Cast<Parameter>().OrderBy(p=>p.Id.Value).ToArray();
        if(all.Any(p=>!p.IsReadOnly||p.Id.Value>=0||p.IsShared))return null;
        return JsonSerializer.Serialize(new {e.UniqueId,e.Name, workset=e.WorksetId.IntegerValue,
            option=e.DesignOption?.Id.Value, parameters=all.Select(p=>new {
                id=p.Id.Value, p.StorageType,p.HasValue,value=p.HasValue ? p.StorageType switch {
                    StorageType.String=>p.AsString(),
                    StorageType.Integer=>p.AsInteger().ToString(System.Globalization.CultureInfo.InvariantCulture),
                    StorageType.Double=>p.AsDouble().ToString("R",System.Globalization.CultureInfo.InvariantCulture),
                    StorageType.ElementId=>p.AsElementId()?.Value.ToString(System.Globalization.CultureInfo.InvariantCulture),
                    _=>null
                }:null
            }).ToArray()});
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
        v.GetTypeId().Value,v.OwnerViewId.Value,v.ViewSpecific,string.Join(",",v.Parameters.Cast<Parameter>()
            .Where(p=>p.HasValue && p.StorageType!=StorageType.None).OrderBy(p=>p.Id.Value)
            .Select(p=>p.Id.Value+":"+p.StorageType+":"+(p.StorageType switch {
                StorageType.String=>p.AsString(),StorageType.Integer=>p.AsInteger().ToString(),
                StorageType.Double=>p.AsDouble().ToString("R",System.Globalization.CultureInfo.InvariantCulture),
                StorageType.ElementId=>p.AsElementId()?.Value.ToString(),_=>null}))));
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
    internal static object Verify(Document d,Snapshot s,IReadOnlyList<long> added,NativeChangeEvidence e,string warningCount){
        var fresh=added.Distinct().ToHashSet();
        Element? Get(long id)=>d.GetElement(new ElementId(id));
        var proposed=new HashSet<long>(fresh);
        var extra=e.ObservedAddedElementIds.Except(fresh).ToArray();
        // Revit may create a secondary fitting through a native fitting/ConnectTo API.
        // It is part of the geometry guard only if every physical port is scoped and reciprocal.
        foreach(var id in extra)
            if(Get(id) is FamilyInstance fitting && IsRouteFitting(fitting))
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
        var badAdded=extra.Except(derivedAdded).Except(verifiedSystems).ToArray();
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
        var opaque=s.PermitCategorylessMetadata?e.ObservedModifiedElementIds.Where(id=>
            IsCategorylessMetadata(Get(id),e.ObservedAddedElementIds.Contains(id),e.ObservedDeletedElementIds.Contains(id)))
            .Order().ToArray():[];
        var badModified=e.ObservedModifiedElementIds.Except(s.Anchors).Except(fresh).Except(s.Removed).Except(stableTags).Except(followed.Select(x=>x.tagId)).Except(dropped)
            .Except(derivedModified).Except(verifiedDependents).Except(opaque).ToArray();
        var unexpectedDeleted=e.ObservedDeletedElementIds.Except(s.Removed).Except(dropped).ToArray();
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
                unexpectedDeleted,missingDeleted,derivedAdded,derivedModified,verifiedDependents,verifiedSystems,stableTags,followed,dropped,internal_categoryless_metadata=opaque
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
        var geometry=MepCoordinationExecutionGuard.Verify(d,fresh.Concat(s.Anchors).Select(x=>new ElementId(x)),s.Clearance);
        return new {verified=true,closedAnchorPorts=s.Ports.Count(p=>p.ConnectNow),adaptiveDuctPortDrifts,deliberateRemovedIds=s.Removed,verifiedImplicitFittingIds=derivedAdded.Order().ToArray(),verifiedSystemBrowserIds=derivedModified,verifiedScopedDependentIds=verifiedDependents,verifiedDerivedSystemIds=verifiedSystems,verifiedUnchangedTagStructureIds=stableTags,internal_categoryless_metadata=opaque,followedTagReadback=followed,deletedDependentTagIds=dropped,tagTextLayoutRecheckRequired=stableTags.Length+followed.Length+dropped.Length>0,geometry};
    }
}


