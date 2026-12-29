using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
namespace RevitAutoV27;

internal static class DomesticColdRouteGuard
{
    private const double Mm = 304.8;
    private static InvalidOperationException Bad(string s) => new("domestic_cold_route_gate: "+s);
    internal sealed record Port(int ConnectorId,XYZ Center,XYZ Direction,(long Owner,int Port)[] Peers,bool Close);
    internal sealed record Wrap(long Id,string UniqueId,long Host,long Type,double ThicknessMm);
    internal sealed record Anchor(DomesticColdRouteRules.PortEvidence Review,string UniqueId,Port[] Ports,Wrap[] Wraps);
    internal sealed record NativeSystemState(long Id,string UniqueId,long TypeId,long? BaseEquipmentId,long[] Members);
    internal sealed record State(string Zone,Anchor[] Anchors,long WrapType,double WrapMm,double ClearanceMm,int ContinuationCount,NativeSystemState[] Systems,Dictionary<long,long[]> BaselineCenterOwners)
    {
        internal Dictionary<long,string> StaticEvidence {get;init;}=new();
    }
    private static string? StaticSeal(Element e)
    {
        if(e is View v && MepRouteTransactionGate.IsSystemBrowser(v)) return MepRouteTransactionGate.Fingerprint(v);
        if(e is PipeInsulation i) return JsonSerializer.Serialize(new {i.UniqueId,Type=i.GetTypeId().Value,Host=i.HostElementId.Value,i.Thickness});
        if(e is Pipe || e is FamilyInstance && e.Category?.BuiltInCategory==BuiltInCategory.OST_PipeFitting)
            return JsonSerializer.Serialize(new {e.UniqueId,Type=e.GetTypeId().Value,e.Pinned,Ports=Ends(e).OrderBy(c=>c.Id).Select(c=>new {
                c.Id,Origin=new[]{c.Origin.X,c.Origin.Y,c.Origin.Z},c.Radius,
                Axis=new[]{c.CoordinateSystem.BasisZ.X,c.CoordinateSystem.BasisZ.Y,c.CoordinateSystem.BasisZ.Z},
                Peers=Peers(c).Select(x=>new long[]{x.Owner,x.Port})})});
        return MepRouteTransactionGate.NativeOpaqueFingerprint(e);
    }
    internal sealed record Continuation(long PipeId,int ConnectorId,XYZ Origin,XYZ Direction);
    internal sealed record Plan(State Baseline,string? ContinuationAlias,XYZ? ContinuationOrigin,XYZ? ContinuationDirection);
    internal static Plan ReadRequest(Document d, JsonElement g,IReadOnlyList<JsonElement> ops)
    {
        static void Exact(JsonElement e,params string[] fields)
        {
            if(e.ValueKind!=JsonValueKind.Object || e.EnumerateObject().Count()!=fields.Length||fields.Any(k=>!e.TryGetProperty(k,out _)))
                throw Bad("Unknown or missing cold route fields.");
        }
        Exact(g,"minClearanceMm","domesticColdRoute");
        var cold=g.GetProperty("domesticColdRoute");
        var hasMetadata=cold.TryGetProperty("reviewedMetadataIds",out var metadata);
        var fields=new[]{"pressureZoneKey","anchorPorts","insulationTypeId","insulationMm","continuation"};
        Exact(cold,hasMetadata?fields.Append("reviewedMetadataIds").ToArray():fields);
        var zone=cold.GetProperty("pressureZoneKey").GetString()??"";
        var anchors=cold.GetProperty("anchorPorts").EnumerateArray().Select(r=>{
            Exact(r,"elementId","connectorId","zoneKey","cadReference","systemTypeId","pipeTypeId");
            return new DomesticColdRouteRules.PortEvidence(r.GetProperty("elementId").GetInt64(),r.GetProperty("connectorId").GetInt32(),
                r.GetProperty("zoneKey").GetString()??"",r.GetProperty("cadReference").GetString()??"",
                r.GetProperty("systemTypeId").GetInt64(),r.GetProperty("pipeTypeId").GetInt64());
        }).ToArray();
        var open=cold.GetProperty("continuation");string? alias=null;XYZ? xy=null;XYZ? axis=null;
        if(open.ValueKind!=JsonValueKind.Null){
            Exact(open,"pipeAlias","pointMm","direction","cadReference");
            alias=open.GetProperty("pipeAlias").GetString();
            static XYZ Vector(JsonElement a)
            {
                var v=a.EnumerateArray().Select(n=>n.GetDouble()).ToArray();
                if(v.Length!=3||v.Any(n=>!double.IsFinite(n)||Math.Abs(n)>1e7))throw Bad("Invalid finite reviewed vector.");
                return new XYZ(v[0],v[1],v[2]);
            }
            xy=Vector(open.GetProperty("pointMm"))/Mm;axis=Vector(open.GetProperty("direction"));
            if(alias is null||!alias.StartsWith('@')||Math.Abs(axis.GetLength()-1)>1e-6||
                open.GetProperty("cadReference").GetString() is not {Length:>0 and <=120} reference||reference.Any(char.IsControl))
                throw Bad("Expected an exact reviewed continuation alias, native direction and CAD reference.");
        }
        var state=Capture(d,anchors,zone,alias is null?0:1,cold.GetProperty("insulationTypeId").GetInt64(),
            cold.GetProperty("insulationMm").GetDouble(),g.GetProperty("minClearanceMm").GetDouble());
        if(hasMetadata){
            if(metadata.ValueKind!=JsonValueKind.Array||metadata.GetArrayLength()>8)throw Bad("Invalid metadata watch set.");
            foreach(var item in metadata.EnumerateArray()){
                var metadataId=item.GetInt64();
                if(metadataId<=0||MepRouteTransactionGate.NativeOpaqueFingerprint(Get(d,metadataId)) is not string signature||
                   !state.StaticEvidence.TryAdd(metadataId,signature))throw Bad("Require distinct nonphysical metadata with a complete static seal.");
            }
        }
        if(ops.Count is <3 or >80)throw Bad("Expected a bounded ordered route.");
        var drafts=new HashSet<string>(StringComparer.Ordinal); var anchorUses=new HashSet<(long,int)>();
        foreach(var op in ops)
        {
            var kind=JsonDefaults.String(op,"operationType");
            if(kind=="create_pipe"){
                if(JsonDefaults.String(op,"id") is not {Length:>0} id||!drafts.Add("@"+id)||
                    JsonDefaults.Int64(op,"systemTypeId")!=anchors[0].SystemTypeId||
                    JsonDefaults.Int64(op,"pipeTypeId")!=anchors[0].PipeTypeId)
                    throw Bad("Fresh pipe requires the explicit reviewed routing types and unique alias.");
                continue;
            }
            if(kind is not ("create_fitting" or "connect_elements"))throw Bad("Do not mix edits, deletes, governance or asset operations.");
            var count=JsonDefaults.String(op,"fittingType") is "tee"?3:2;int fresh=0;
            if(kind=="create_fitting"&&JsonDefaults.String(op,"fittingType") is not ("tee" or "elbow" or "union" or "transition"))
                throw Bad("Unexpected fitting class.");
            foreach(var k in new[]{"first","second","third"}.Take(count))
            {
                var e=op.GetProperty(k+"ElementId");
                if(e.ValueKind==JsonValueKind.String && e.GetString() is {} name && drafts.Contains(name)){fresh++;continue;}
                if(!e.TryGetInt64(out var id)||JsonDefaults.Int64(op,k+"ConnectorId") is not {} cid||
                    cid<0||cid>int.MaxValue||!anchors.Any(x=>x.ElementId==id&&x.ConnectorId==cid)||
                    !anchorUses.Add((id,(int)cid)))throw Bad("Foreign, duplicate or non-reviewed original endpoint.");
            }
            if(fresh==0)throw Bad("Operation must attach at least one planned route pipe.");
        }
        if(anchorUses.Count!=anchors.Length||(alias is not null&&!drafts.Contains(alias)))
            throw Bad("Anchor or continuation not included in plan.");
        return new(state,alias,xy,axis);
    }
    internal static Continuation? ResolveContinuation(Document d,Plan plan,IReadOnlyDictionary<string,long> aliases)
    {
        if(plan.ContinuationAlias is null)return null;
        if(!aliases.TryGetValue(plan.ContinuationAlias,out var id)||Get(d,id) is not Pipe p)
            throw Bad("Reviewed continuation alias did not resolve.");
        var port=Ends(p).SingleOrDefault(x=>!x.IsConnected&&x.Origin.DistanceTo(plan.ContinuationOrigin!)*Mm<=.1&&
            x.CoordinateSystem.BasisZ.DotProduct(plan.ContinuationDirection!)>.999999)
            ??throw Bad("No open continuation port at the exact reviewed station.");
        return new(id,port.Id,plan.ContinuationOrigin!,plan.ContinuationDirection!);
    }
    private static Element Get(Document d,long id) => d.GetElement(new ElementId(id))??throw Bad("Missing native element "+id);
    private static Connector[] Ends(Element e) =>
        (e switch { Pipe p=>p.ConnectorManager, FamilyInstance f=>f.MEPModel?.ConnectorManager, _=>null })
        ?.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End&&c.Domain==Domain.DomainPiping).ToArray()
        ?? throw Bad("No native piping connectors: "+e.Id.Value);
    private static (long Owner,int Port)[] Peers(Connector c)
    {
        if(!c.IsConnected) return [];
        var result=c.AllRefs.Cast<Connector>().Where(p=>p.Owner.Id!=c.Owner.Id&&p.ConnectorType==ConnectorType.End&&p.Domain==Domain.DomainPiping&&p.Owner is Pipe or FamilyInstance)
            .Where(p=>c.IsConnectedTo(p)&&p.IsConnectedTo(c)).Select(p=>(p.Owner.Id.Value,p.Id)).Distinct().Order().ToArray();
        if(result.Length!=1)throw Bad("Connector does not have exactly one reciprocal physical peer: "+c.Owner.Id.Value+":"+c.Id);
        return result;
    }
    private static long SystemType(Document d,Connector c)
    {
        if(c.MEPSystem is not PipingSystem system || d.GetElement(system.GetTypeId()) is not PipingSystemType {SystemClassification:MEPSystemClassification.DomesticColdWater})
            throw Bad("Only native domestic cold water systems are supported.");
        return system.GetTypeId().Value;
    }
    private static Wrap[] Wraps(Document d,Pipe p) => InsulationLiningBase.GetInsulationIds(d,p.Id)
        .Select(x=>d.GetElement(x) as PipeInsulation??throw Bad("Unrecognized insulation."))
        .Select(x=>new Wrap(x.Id.Value,x.UniqueId,x.HostElementId.Value,x.GetTypeId().Value,x.Thickness*Mm)).OrderBy(x=>x.Id).ToArray();

    private static Dictionary<long,long[]> CenterlineOwners(Document d,IEnumerable<long> ownerIds)
    {
        var pairs=new List<(long Center,long Owner)>();
        foreach(var oid in ownerIds.Distinct())
        {
            var owner=Get(d,oid);
            if(owner is not Pipe && owner.Category?.BuiltInCategory!=BuiltInCategory.OST_PipeFitting)
                throw Bad("Centerline owner is not a reviewed native pipe or pipe fitting.");
            foreach(var dependent in owner.GetDependentElements(null))
            {
                var e=d.GetElement(dependent);
                if(e?.GetType()==typeof(Element) && e.Category?.BuiltInCategory is
                    BuiltInCategory.OST_PipeCurvesCenterLine or BuiltInCategory.OST_PipeFittingCenterLine)
                    pairs.Add((dependent.Value,oid));
            }
        }
        return pairs.GroupBy(x=>x.Center).ToDictionary(g=>g.Key,g=>g.Select(p=>p.Owner).Distinct().Order().ToArray());
    }
    private static NativeSystemState ReadSystem(PipingSystem p)
    {
        var members=p.PipingNetwork.Cast<Element>().Concat(p.Elements?.Cast<Element>()??Enumerable.Empty<Element>())
            .Select(e=>e.Id.Value).Distinct().Order().ToArray();
        if(members.Length is <1 or >240)throw Bad("Cold native system is absent or exceeds the reviewed local graph limit.");
        return new(p.Id.Value,p.UniqueId,p.GetTypeId().Value,p.BaseEquipment?.Id.Value,members);
    }
    internal static State Capture(Document d,IReadOnlyList<DomesticColdRouteRules.PortEvidence> ends,
        string zoneKey,int reviewedOpen,long wrapType,double wrapMm,double clearanceMm)
    {
        DomesticColdRouteRules.Validate(ends,zoneKey,reviewedOpen);
        var prefs=ModelingModePreference.Read(RuntimeFiles.DirectoryPath);
        if(!double.IsFinite(clearanceMm)||clearanceMm<2200||clearanceMm<prefs.MinClearanceMm||prefs.Mode!="coordination"||d.GetWarnings().Count!=0||
            !double.IsFinite(wrapMm)||wrapMm is <1 or >100||d.GetElement(new ElementId(wrapType)) is not PipeInsulationType)
            throw Bad("Require coordination, zero warnings, explicit insulation type/thickness and reviewed finished-floor headroom.");
        var anchors=ends.Select(end=>{
            if(Get(d,end.ElementId) is not Pipe pipe || pipe.Pinned || pipe.GroupId!=ElementId.InvalidElementId ||
                pipe.Location is not LocationCurve {Curve:Line} || pipe.GetTypeId().Value!=end.PipeTypeId)
                throw Bad("Source pipe lost authored straight routing identity.");
            var ports=Ends(pipe);
            if(ports.Length!=2||ports.Any(c=>SystemType(d,c)!=end.SystemTypeId)||ports.SingleOrDefault(c=>c.Id==end.ConnectorId) is not {IsConnected:false})
                throw Bad("Reviewed source port is not an open native cold water end.");
            var old=Wraps(d,pipe);
            if(old.Length!=1||old[0].Host!=end.ElementId||old[0].Type!=wrapType||Math.Abs(old[0].ThicknessMm-wrapMm)>.01)
                throw Bad("Source wrap differs from the reviewed common insulation; stop instead of downgrading it.");
            return new Anchor(end,pipe.UniqueId,ports.Select(c=>new Port(c.Id,c.Origin,c.CoordinateSystem.BasisZ,Peers(c),c.Id==end.ConnectorId)).ToArray(),old);
        }).ToArray();
        var systems=anchors.SelectMany(a=>Ends(Get(d,a.Review.ElementId))).Select(c=>(PipingSystem)c.MEPSystem!)
            .DistinctBy(p=>p.Id.Value).Select(ReadSystem).ToArray();
        if(systems.Select(x=>x.BaseEquipmentId).Where(i=>i.HasValue).Distinct().Count()>1)
            throw Bad("Cannot merge distinct active source equipments.");
        var scope=systems.SelectMany(sys=>sys.Members).Concat(anchors.Select(a=>a.Review.ElementId)).Distinct()
            .Where(id=>Get(d,id) is Pipe || Get(d,id).Category?.BuiltInCategory==BuiltInCategory.OST_PipeFitting).ToArray();
        var state=new State(zoneKey,anchors,wrapType,wrapMm,clearanceMm,reviewedOpen,systems,CenterlineOwners(d,scope));
        using (var _fec = new FilteredElementCollector(d))
        foreach(var view in _fec.OfClass(typeof(View)).Cast<View>().Where(MepRouteTransactionGate.IsSystemBrowser))
            state.StaticEvidence.Add(view.Id.Value,MepRouteTransactionGate.Fingerprint(view));
        foreach(var id in scope.Except(anchors.Select(a=>a.Review.ElementId))){
            var member=Get(d,id);
            state.StaticEvidence.Add(id,StaticSeal(member)??throw Bad("Unverified prior member."));
            if(member is Pipe peer)foreach(var wrap in Wraps(d,peer))
                state.StaticEvidence.Add(wrap.Id,StaticSeal(Get(d,wrap.Id))!);
        }
        return state;
    }

    // In the same native transaction as the reviewed route; never commit or save here.
    internal static long[] AddInsulation(Document d, State s, IReadOnlyList<long> freshPipeIds)
    {
        if(!d.IsModifiable||freshPipeIds.Count is <1 or >48||freshPipeIds.Distinct().Count()!=freshPipeIds.Count||
            freshPipeIds.Intersect(s.Anchors.Select(x=>x.Review.ElementId)).Any())
            throw Bad("Expected bounded, newly created pipe IDs in the active native transaction.");
        return freshPipeIds.Select(id=>{
            if(Get(d,id) is not Pipe p || p.GetTypeId().Value!=s.Anchors[0].Review.PipeTypeId || Wraps(d,p).Length!=0)
                throw Bad("Route insulation can only apply to a fresh matching pipe.");
            return PipeInsulation.Create(d,p.Id,new ElementId(s.WrapType),s.WrapMm/Mm).Id.Value;
        }).ToArray();
    }

    internal static object Verify(Document d,State s,IReadOnlyList<long> freshRouteIds,IReadOnlyList<long> addedWrapIds,Continuation? boundary,NativeChangeEvidence deltaEvidence)
    {
        if(d.GetWarnings().Count!=0||freshRouteIds.Count is <1 or >72||freshRouteIds.Distinct().Count()!=freshRouteIds.Count||
            freshRouteIds.Intersect(s.Anchors.Select(a=>a.Review.ElementId)).Any()||
            (boundary is null?0:1)!=s.ContinuationCount||boundary is not null&&!freshRouteIds.Contains(boundary.PipeId))
            throw Bad("Route scope, continuation or native warnings violate the gate.");
        var wraps=new HashSet<long>(); var nativeSystems=new HashSet<long>();
        var edges=new Dictionary<long,HashSet<long>>();
        var actualOpen=0;
        foreach(var id in freshRouteIds)
        {
            var e=Get(d,id); var ports=Ends(e);
            if(ports.Length<2 || (e is not Pipe && e.Category?.BuiltInCategory!=BuiltInCategory.OST_PipeFitting))
                throw Bad("Found a non-route object among expected new pipes and fittings.");
            if(e is Pipe pipe)
            {
                var wrap=Wraps(d,pipe);
                if(pipe.GetTypeId().Value!=s.Anchors[0].Review.PipeTypeId||wrap.Length!=1||
                    wrap[0].Host!=id||wrap[0].Type!=s.WrapType||Math.Abs(wrap[0].ThicknessMm-s.WrapMm)>.01||!wraps.Add(wrap[0].Id))
                    throw Bad("Missing or wrong carried insulation.");
            }
            var links=new HashSet<long>();
            foreach(var c in ports)
            {
                if(SystemType(d,c)!=s.Anchors[0].Review.SystemTypeId)
                    throw Bad("Native destination system classification/type differs.");
                nativeSystems.Add(c.MEPSystem!.Id.Value);
                if(Peers(c) is [var peer]) { links.Add(peer.Owner); continue; }
                if(e is not Pipe || boundary?.PipeId!=id||boundary.ConnectorId!=c.Id||c.Origin.DistanceTo(boundary.Origin)*Mm>.1||
                    c.CoordinateSystem.BasisZ.DotProduct(boundary.Direction)<.999999)
                    throw Bad("Undeclared open route connector.");
                actualOpen++;
            }
            edges.Add(id,links);
        }
        if(!wraps.SetEquals(addedWrapIds)||addedWrapIds.Count!=wraps.Count)throw Bad("Unexpected insulation delta.");
        foreach(var a in s.Anchors)
        {
            var id=a.Review.ElementId;
            if(Get(d,id) is not Pipe p || p.UniqueId!=a.UniqueId||p.GetTypeId().Value!=a.Review.PipeTypeId||
                !Wraps(d,p).SequenceEqual(a.Wraps))
                throw Bad("An original pipe or its insulation host changed.");
            var links=new HashSet<long>();
            foreach(var port in a.Ports)
            {
                var c=Ends(p).SingleOrDefault(c=>c.Id==port.ConnectorId)??throw Bad("Original port disappeared.");
                var peers=Peers(c);
                var delta=c.Origin-port.Center;
                if(SystemType(d,c)!=a.Review.SystemTypeId||c.CoordinateSystem.BasisZ.DotProduct(port.Direction)<.999999||
                   (port.Close ? delta.DotProduct(port.Direction)*Mm>.1||delta.GetLength()*Mm>300||delta.CrossProduct(port.Direction).GetLength()*Mm>.1 :
                    delta.GetLength()*Mm>.1||!peers.SequenceEqual(port.Peers)))
                    throw Bad("Original far connector, alignment, or native system departed from reviewed state.");
                nativeSystems.Add(c.MEPSystem!.Id.Value);
                if(port.Close)
                {
                    if(peers.Length!=1||!freshRouteIds.Contains(peers[0].Owner))throw Bad("An anchor did not reach the new route.");
                    links.Add(peers[0].Owner);
                }
            }
            edges.Add(id,links);
        }
        DomesticColdRouteRules.RequireScopeMerged(nativeSystems,actualOpen,s.ContinuationCount);
        var survivor=ReadSystem(Get(d,nativeSystems.Single()) as PipingSystem??throw Bad("Surviving system is not a native PipingSystem."));
        var fittingWraps=new HashSet<long>();
        var nativeAdded=deltaEvidence.ObservedAddedElementIds.ToHashSet();
        var addedOrExpectedWraps=survivor.Members.Except(wraps).Where(nativeAdded.Contains)
            .Select(id=>d.GetElement(new ElementId(id))).OfType<PipeInsulation>();
        foreach(var i in addedOrExpectedWraps){
            var host=d.GetElement(i.HostElementId);
            var freshFitting=host?.Category?.BuiltInCategory==BuiltInCategory.OST_PipeFitting &&
                freshRouteIds.Contains(i.HostElementId.Value);
            if(!freshFitting)continue;
            var nativeOwner=InsulationLiningBase.GetInsulationIds(d,i.HostElementId).Contains(i.Id);
            if(DomesticColdRouteRules.IsOwnedNewFittingWrap(i.Id.Value,i.HostElementId.Value,
                i.GetTypeId().Value,i.Thickness*Mm,s.WrapType,s.WrapMm,true,true,nativeOwner))
                fittingWraps.Add(i.Id.Value);
        }
        var ownedWraps=wraps.Concat(fittingWraps).ToHashSet();
        var expectedMembers=s.Systems.SelectMany(x=>x.Members).Concat(freshRouteIds).ToHashSet();
        var priorSource=s.Systems.Select(x=>x.BaseEquipmentId).FirstOrDefault(x=>x.HasValue);
        var priorMembers=s.Systems.SelectMany(x=>x.Members).Distinct().ToArray();
        var proven=freshRouteIds.Concat(s.Anchors.Select(x=>x.Review.ElementId)).ToHashSet();
        foreach(var id in priorMembers.Except(proven).ToArray()){
            var member=Get(d,id);
            if(member is not Pipe && member.Category?.BuiltInCategory!=BuiltInCategory.OST_PipeFitting)continue;
            var ports=Ends(member);
            if(ports.Length==0||ports.Any(c=>SystemType(d,c)!=survivor.TypeId||c.MEPSystem!.Id.Value!=survivor.Id))
                throw Bad("Previous member not on merged domestic system: "+id);
            proven.Add(id);
        }
        if(!DomesticColdRouteRules.MergeProven(s.Anchors[0].Review.SystemTypeId,survivor.TypeId,priorSource,
            survivor.BaseEquipmentId,priorMembers,freshRouteIds,survivor.Members,proven,ownedWraps))
            throw new BridgeException("domestic_cold_merge_membership_mismatch",
                "Native membership or existing supply evidence differs from the reviewed merge.",
                new { survivor.Id, survivor.TypeId, survivor.BaseEquipmentId, priorSource,
                    expectedCount=expectedMembers.Count, actualCount=survivor.Members.Length,
                    missingExpectedMemberIds=expectedMembers.Except(survivor.Members).Order().ToArray(),
                    verifiedNewWrapIds=ownedWraps.Order().ToArray(),
                    unexpectedNativeMembers=survivor.Members.Except(expectedMembers).Except(ownedWraps).Select(id=>{
                        var candidate=d.GetElement(new ElementId(id));
                        return new {elementId=id, type=candidate?.GetType().Name, category=candidate?.Category?.BuiltInCategory.ToString(),
                            insulationHostId=(candidate as PipeInsulation)?.HostElementId.Value,
                            insulationTypeId=(candidate as PipeInsulation)?.GetTypeId().Value,
                            insulationThicknessMm=(candidate as PipeInsulation)?.Thickness*Mm};
                    }).ToArray(),
                    survivorIdentityMatches=!s.Systems.Any(x=>x.Id==survivor.Id&&x.UniqueId!=survivor.UniqueId),
                    reviewedSystems=s.Systems.Select(x=>new {x.Id,x.TypeId,x.Members,x.BaseEquipmentId}).ToArray()});
        var deleting=s.Systems.Where(x=>x.Id!=survivor.Id).Select(x=>x.Id).ToHashSet();
        var allowedAdded=freshRouteIds.Concat(ownedWraps).ToHashSet();
        if(s.Systems.All(x=>x.Id!=survivor.Id))allowedAdded.Add(survivor.Id);
        var allowedModified=allowedAdded.Concat(s.Anchors.Select(x=>x.Review.ElementId))
            .Concat(s.Anchors.SelectMany(x=>x.Wraps).Select(x=>x.Id)).Append(survivor.Id).ToHashSet();
        var anchorIds=s.Anchors.Select(x=>x.Review.ElementId).ToArray();
        var centerOwners=CenterlineOwners(d,proven);
        foreach(var (id,seal) in s.StaticEvidence)
        {
            if(StaticSeal(Get(d,id))!=seal)throw Bad("Changed pre-existing physical or metadata fingerprint: "+id);
            allowedModified.Add(id);
        }
        var addedCenters=deltaEvidence.ObservedAddedElementIds.Where(id=>centerOwners.ContainsKey(id)).ToArray();
        foreach(var id in addedCenters)
        {
            if(s.BaselineCenterOwners.ContainsKey(id)||!centerOwners[id].Any(owner=>freshRouteIds.Contains(owner)))
                throw Bad("New centerline is not tied to a fresh approved route owner.");
            allowedAdded.Add(id);
        }
        var modifiedCenters=deltaEvidence.ObservedModifiedElementIds.Where(id=>centerOwners.ContainsKey(id)).ToArray();
        foreach(var id in modifiedCenters)
        {
            if(!addedCenters.Contains(id) &&
                (!s.BaselineCenterOwners.TryGetValue(id,out var earlier)||!earlier.SequenceEqual(centerOwners[id])))
                throw Bad("A prior centerline lacks unchanged reviewed native owners.");
            allowedModified.Add(id);
        }
        if(!deltaEvidence.CaptureComplete||!deltaEvidence.ElementEvidenceComplete||deltaEvidence.ElementIdsTruncated||
            !allowedAdded.SetEquals(deltaEvidence.ObservedAddedElementIds)||
            !deleting.SetEquals(deltaEvidence.ObservedDeletedElementIds)||
            deltaEvidence.ObservedModifiedElementIds.Any(x=>!allowedModified.Contains(x))||
            deleting.Any(x=>d.GetElement(new ElementId(x)) is not null))
            throw new BridgeException("domestic_cold_raw_delta_mismatch",
                "Unreviewed added/modified/deleted assets in the native delta.",
                new {deltaEvidence.CaptureComplete, deltaEvidence.ElementEvidenceComplete, deltaEvidence.ElementIdsTruncated,
                    missingAddedIds=allowedAdded.Except(deltaEvidence.ObservedAddedElementIds).Order().ToArray(),
                    unexpectedAddedIds=deltaEvidence.ObservedAddedElementIds.Except(allowedAdded).Order().ToArray(),
                    unexpectedModifiedIds=deltaEvidence.ObservedModifiedElementIds.Except(allowedModified).Order().ToArray(),
                    missingRetiredSystemIds=deleting.Except(deltaEvidence.ObservedDeletedElementIds).Order().ToArray(),
                    unexpectedDeletedIds=deltaEvidence.ObservedDeletedElementIds.Except(deleting).Order().ToArray(),
                    unresolvedRetiredSystemIds=deleting.Where(x=>d.GetElement(new ElementId(x)) is not null).Order().ToArray()});
        var reached=new HashSet<long>();var todo=new Queue<long>();todo.Enqueue(s.Anchors[0].Review.ElementId);
        while(todo.TryDequeue(out var id))
        {
            if(!reached.Add(id))continue;
            foreach(var next in edges[id])
            {
                if(!edges.ContainsKey(next)||!edges[next].Contains(id))throw Bad("Route leaked across its approved scope.");
                todo.Enqueue(next);
            }
        }
        if(reached.Count!=edges.Count)throw Bad("Route has disconnected islands.");
        var geometry=MepCoordinationExecutionGuard.Verify(d, freshRouteIds.Concat(ownedWraps)
          .Concat(s.Anchors.Select(x=>x.Review.ElementId)).Concat(s.Anchors.SelectMany(x=>x.Wraps).Select(x=>x.Id))
          .Select(x=>new ElementId(x)),s.ClearanceMm,verifiedPipeFittingWrapIds:fittingWraps);
        return new {verified=true,nativeSystemId=nativeSystems.Single(),reviewedZone=s.Zone,actualOpen,geometry,
            verifiedStaticModifiedIds=s.StaticEvidence.Keys.Intersect(deltaEvidence.ObservedModifiedElementIds).Order().ToArray(),retiredDerivedSystemIds=deleting.Order().ToArray(),authorizedAddedCenterlines=addedCenters,authorizedModifiedCenterlines=modifiedCenters,sourceHydraulicSupplyVerified=false,closedAnchors=s.Anchors.Select(a=>a.Review).ToArray(),carriedInsulationIds=wraps.Order().ToArray(),nativeFittingInsulationIds=fittingWraps.Order().ToArray()};
    }
}
