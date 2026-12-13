using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

internal static class MixedTrayTeeRouteService
{
    internal const string Operation="connect_mixed_tray_tee_outward";
    private const double F=304.8;
    private static BridgeException Bad(string message)=>new("mixed_tray_tee_route_failed",message);
    private sealed record Leg(CableTray Anchor,int ConnectorId,XYZ[] Waypoints,XYZ End,XYZ Out, double Width,double Height,XYZ? RetractFrom=null);
    private sealed record Wall(int Leg,int Segment,long LinkId,long WallId,string Reference);
    private sealed record Route(FamilySymbol Tee,Level Level,XYZ Knot,Leg[] Legs,double Clearance,Wall? Crossing, (long Peer0,int Port0,long Peer1,int Port1)? Main,Borrow? Shift);
    private static Connector[] Ends(Element e)=>(e is CableTray t?t.ConnectorManager:(e as FamilyInstance)?.MEPModel?.ConnectorManager)?
        .Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End).ToArray()??[];
    private static XYZ Point(JsonElement p){
        if(p.ValueKind!=JsonValueKind.Array||p.GetArrayLength()!=3||p.EnumerateArray().Any(n=>n.ValueKind!=JsonValueKind.Number||!n.TryGetDouble(out var v)||!double.IsFinite(v)||Math.Abs(v)>1e7))
            throw Bad("Point needs three finite project millimetre coordinates.");
        return new XYZ(p[0].GetDouble()/F,p[1].GetDouble()/F,p[2].GetDouble()/F);
    }
    private static long Id(JsonElement o,string k)=>JsonDefaults.Int64(o,k) is long id&&id>0?id:throw Bad("Missing explicit ID "+k);
    private static void Fields(JsonElement e,params string[] keys){
        if(e.ValueKind!=JsonValueKind.Object||e.EnumerateObject().Any(a=>!keys.Contains(a.Name))||e.EnumerateObject().Select(a=>a.Name).Distinct().Count()!=e.EnumerateObject().Count())
            throw Bad("Unexpected/duplicate route fields.");
    }
    // A bounded seam shift may borrow only from one directly joined open-ended straight.
    private sealed record Borrow(CableTray Donor, int NearPort, int EndPort, XYZ Terminal, XYZ Seam,
        FamilyInstance Frame, XYZ Delta, RevitLinkInstance Link, Element Deck, int Target, string Witness);
    private static string StockSignature(CableTray t, FamilyInstance f) => JsonSerializer.Serialize(new{
        donor=t.UniqueId,type=t.GetTypeId().Value,level=t.LevelId.Value,service=MepServiceIdentity.Role(t),
        comments=MepServiceIdentity.Comments(t),frame=f.UniqueId,frameType=f.GetTypeId().Value,frameLevel=f.LevelId.Value,
        text=MepServiceIdentity.Comments(f),rotation=((LocationPoint)f.Location).Rotation});
    private static void Seating(FamilyInstance f,CableTray t){
        if(t.Location is not LocationCurve {Curve:Line axis}||f.Location is not LocationPoint where)
            throw Bad("Support requires a straight host and point location.");
        var datum=where.Point;var station=axis.Project(datum)?.XYZPoint??throw Bad("No support projection.");
        using var b=f.get_BoundingBox(null)??throw Bad("No support bounds.");
        var mid=(b.Max+b.Min)*.5;
        if(Math.Abs(axis.Direction.Z)>1e-6||Math.Abs(axis.Direction.DotProduct(f.GetTransform().BasisX))>1e-6||
           Math.Abs((mid.X-station.X)*F)>.1||Math.Abs((mid.Y-station.Y)*F)>.1||
           station.DistanceTo(axis.GetEndPoint(0))*F<25||station.DistanceTo(axis.GetEndPoint(1))*F<25||
           (station-axis.GetEndPoint(0)).DotProduct(axis.Direction)<0||(axis.GetEndPoint(1)-station).DotProduct(axis.Direction)<0)
            throw Bad("Frame no longer centered on reviewed straight span.");
        using var opts=new Options{DetailLevel=ViewDetailLevel.Fine};
        IEnumerable<Solid> Parts(GeometryElement g){
            foreach(var o in g)
                if(o is Solid s&&s.Volume>0)yield return s;
                else if(o is GeometryInstance inst)foreach(var child in Parts(inst.GetInstanceGeometry()))yield return child;
        }
        var top=Parts(f.get_Geometry(opts)).SelectMany(s=>s.Faces.Cast<Face>().OfType<PlanarFace>())
            .Where(x=>x.FaceNormal.Z>.999999).Min(x=>x.Origin.Z);
        if(Math.Abs((top-station.Z+Ends(t)[0].Height*.5)*F)>.1)throw Bad("Frame must bear exactly against tray underside.");
    }
    private static Borrow ReviewBorrow(Document d,JsonElement q,Leg l,XYZ shiftedSeat){
        Fields(q,"donorId","seamShiftMm","supportId","linkId","deckId","segment");
        if(d.GetElement(new ElementId(Id(q,"donorId"))) is not CableTray t||t.Pinned||t.GroupId!=ElementId.InvalidElementId||
           t.GetTypeId()!=l.Anchor.GetTypeId()||t.LevelId!=l.Anchor.LevelId||MepServiceIdentity.Role(t)!=MepServiceIdentity.Role(l.Anchor)||
           t.Location is not LocationCurve {Curve:Line}||Ends(t).Length!=2||Ends(t).Any(x=>!Match(x,l))||
           d.GetElement(new ElementId(Id(q,"supportId"))) is not FamilyInstance f||f.Pinned||f.GroupId!=ElementId.InvalidElementId||
           f.Category?.BuiltInCategory!=BuiltInCategory.OST_GenericModel||!ParametricFamilyGeneratorRules.IsGeneratedName(f.Symbol.FamilyName)||
           f.Symbol.LookupParameter("RA_SeismicCoordination")?.HasValue==true||
           d.GetElement(new ElementId(Id(q,"linkId"))) is not RevitLinkInstance link||
           link.GetLinkDocument()?.GetElement(new ElementId(Id(q,"deckId"))) is not Element deck||
           deck.Category?.BuiltInCategory!=BuiltInCategory.OST_Floors)throw Bad("Unknown matched donor, generated frame or structural deck.");
        var held=Ends(l.Anchor).Single(x=>x.Id!=l.ConnectorId);
        var near=At(t,held.Origin);var terminal=Ends(t).Single(x=>x.Id!=near.Id);
        var axis=held.CoordinateSystem.BasisZ.Normalize();
        if(!Reciprocal(near,held)||Peers(near).Length!=1||terminal.IsConnected||
           (terminal.Origin-held.Origin).Normalize().DotProduct(axis)<.99999999||
           !CoordinationBatchRules.StraightStock((terminal.Origin-shiftedSeat).DotProduct(axis)*F)||
           !CoordinationBatchRules.StraightStock((shiftedSeat-l.End).DotProduct(axis)*F))throw Bad("Donor must keep open terminal and two minimum straight lengths.");
        ModelExecutor.VerifySupportAnchor(f,link,[deck,deck]);Seating(f,l.Anchor);
        int seg=checked((int)Id(q,"segment"))-1;
        if(seg<1||seg>=l.Waypoints.Length)throw Bad("Support requires internal straight station.");
        var a=l.Waypoints[seg-1];var b=l.Waypoints[seg];
        if((b-a).Normalize().DotProduct(axis)<.999999||Math.Abs(a.Z-b.Z)*F>.01||Math.Abs((a.Z-held.Origin.Z)*F)>.01)
            throw Bad("Support requires a parallel, level transfer span.");
        using var box=f.get_BoundingBox(null);
        var delta=(a+b-box.Min-box.Max)*.5;
        delta=new XYZ(delta.X,delta.Y,0);
        if(delta.GetLength()*F>500)throw Bad("Support transfer exceeds 500 mm.");
        return new(t,near.Id,terminal.Id,terminal.Origin,shiftedSeat,f,delta,link,deck,seg,StockSignature(t,f));
    }
    private static Route Read(Document d,JsonElement op){
        Fields(op,"operationType","symbolId","knot","legs","minClearanceMm","registeredPartition","expectedMetadataIds","connectedMain");
        (long Peer0,int Port0,long Peer1,int Port1)? main=null;
        double branchRetractionMm=0,shiftMm=0;JsonElement borrow=default;Borrow? shift=null;
        if(op.TryGetProperty("connectedMain",out var m)){
            Fields(m,"retainedPeerId","retainedPeerConnectorId","movedPeerId","movedPeerConnectorId","branchRetractionMm","pairedBorrow");
            if(m.TryGetProperty("pairedBorrow",out borrow)){
                shiftMm=PlanRules.Number(borrow,"seamShiftMm");
                if(!double.IsFinite(shiftMm)||shiftMm is <1 or >1000||!m.TryGetProperty("branchRetractionMm",out _))throw Bad("Exact seam shift and retraction are required.");
            }
            if(m.TryGetProperty("branchRetractionMm",out var retract)&&
               (retract.ValueKind!=JsonValueKind.Number||!retract.TryGetDouble(out branchRetractionMm)||
                !double.IsFinite(branchRetractionMm)||branchRetractionMm<1||branchRetractionMm>(shiftMm>0?2000:300)))
                throw Bad("Connected main branch retraction must be 1–300 mm without a paired donor, 1–2000 mm with a verified donor.");
            static int PeerPort(JsonElement o,string k)=>JsonDefaults.Int64(o,k) is long n && n is >=0 and <=int.MaxValue ? (int)n : throw Bad("Invalid exact peer port.");
            main=(Id(m,"retainedPeerId"),PeerPort(m,"retainedPeerConnectorId"),Id(m,"movedPeerId"),PeerPort(m,"movedPeerConnectorId"));
            if(main.Value.Peer0==main.Value.Peer1)throw Bad("Far peers must be distinct.");
        }
        var proposedMetadata=ExpectedMetadata(op);
        if(ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw Bad("Requires existing coordination preference.");
        if(d.GetElement(new ElementId(Id(op,"symbolId"))) is not FamilySymbol s||
            s.Category?.BuiltInCategory!=BuiltInCategory.OST_CableTrayFitting||s.Family.FamilyPlacementType!=FamilyPlacementType.OneLevelBased||
            !s.FamilyName.StartsWith("RA_自建_桥架水平三通",StringComparison.Ordinal)||
            s.Family.get_Parameter(BuiltInParameter.FAMILY_CONTENT_PART_TYPE)?.AsInteger()!=(int)PartType.Tee)
            throw Bad("A verified custom native tee family symbol is required.");
        var knot=Point(JsonDefaults.Get(op,"knot"));var legs=JsonDefaults.Get(op,"legs");
        if(legs.ValueKind!=JsonValueKind.Array||legs.GetArrayLength()!=3)throw Bad("Exactly three legs required; opposed, opposed, branch.");
        double minimum=PlanRules.Number(op,"minClearanceMm");
        if(!CoordinationBatchRules.Clearance(minimum,ModelingModePreference.Read(RuntimeFiles.DirectoryPath).MinClearanceMm)||minimum>10000)throw Bad("Invalid clearance floor.");
        var routes=legs.EnumerateArray().Select((a,i)=>{
            var mainEnd=main.HasValue&&i<2;
            Fields(a,"anchorElementId","anchorConnectorId","waypoints");
            if(d.GetElement(new ElementId(Id(a,"anchorElementId"))) is not CableTray t||t.Location is not LocationCurve {Curve:Line line})
                throw Bad("Each anchor is an existing straight tray.");
            var id=JsonDefaults.Int64(a,"anchorConnectorId");
            var c=Ends(t).SingleOrDefault(e=>e.Id==id);
            if(c is null||c.IsConnected!=mainEnd||c.Shape!=ConnectorProfileType.Rectangular||c.Domain!=Domain.DomainCableTrayConduit)
                throw Bad("Reviewed anchor must be an open rectangular tray port.");
            var values=JsonDefaults.Get(a,"waypoints");
            if(values.ValueKind!=JsonValueKind.Array||values.GetArrayLength()>6)throw Bad("Supply 0–6 explicit waypoints per leg.");
            var points=values.EnumerateArray().Select(Point).ToArray();
            if(mainEnd){
                if(points.Length!=0)throw Bad("Retained main seats cannot have waypoints.");
                var w=main!.Value;var witness=i==0 ? (w.Peer0,w.Port0) : (w.Peer1,w.Port1);
                if(!Peers(c).SequenceEqual(new[]{witness.Item1+":"+witness.Item2}) ||
                   (c.Origin-knot).GetLength()*F<150 || Math.Abs((c.Origin-knot).Normalize().Z)>1e-6)
                   throw Bad("Connected main exact reciprocal far endpoint witness is invalid.");
                return new Leg(t,c.Id,points,c.Origin,(c.Origin-knot).Normalize(),c.Width,c.Height);
            }
            var end=c.Origin;XYZ? retractFrom=null;
            if(i==2&&branchRetractionMm>0){
                if(t.Pinned||t.GroupId!=ElementId.InvalidElementId||Ends(t).Length!=2)
                    throw Bad("Retracted branch must be an unpinned ungrouped straight tray with two native ends.");
                var far=Ends(t).Single(x=>x.Id!=c.Id);
                var stockAxis=(c.Origin-far.Origin).Normalize();
                if(c.CoordinateSystem.BasisZ.Normalize().DotProduct(stockAxis)<.999999||
                   Math.Abs(stockAxis.Z)>1e-6||!CoordinationBatchRules.StraightStock(line.Length*F+shiftMm-branchRetractionMm)||Peers(far).Length!=1)
                    throw Bad("Branch retraction needs horizontal native axial reserve and one reciprocal far peer.");
                retractFrom=end;end-=stockAxis*(branchRetractionMm/F);
            }
            var outDir=((points.Length==0?end:points[0])-knot);
            if(outDir.GetLength()*F<300||Math.Abs(outDir.Normalize().Z)>1e-6)throw Bad("First corridor leg must be horizontal.");
            var all=points.Prepend(knot).Append(end).ToArray();
            if(all.Zip(all.Skip(1)).Any(x=>x.First.DistanceTo(x.Second)*F<150))throw Bad("Waypoint spacing under 150 mm.");
            if((all[^2]-end).Normalize().DotProduct(c.CoordinateSystem.BasisZ)<.999999)throw Bad("Final stock must approach the anchor axially.");
            var leg=new Leg(t,c.Id,points,end,outDir.Normalize(),c.Width,c.Height,retractFrom);
            if(i==2&&shiftMm>0){
                var held=Ends(t).Single(x=>x.Id!=c.Id);
                shift=ReviewBorrow(d,borrow,leg,held.Origin+held.CoordinateSystem.BasisZ.Normalize()*(shiftMm/F));
                if(shift.Donor.Id.Value==main!.Value.Peer0||shift.Donor.Id.Value==main.Value.Peer1||shift.Donor.Id.Value==Id(legs[0],"anchorElementId"))throw Bad("Donor cannot be the main or its peer.");
            }
            return leg;
        }).ToArray();
        if(proposedMetadata.Contains(s.Id.Value)||routes.Any(l=>proposedMetadata.Contains(l.Anchor.Id.Value)))
            throw Bad("Metadata IDs must be distinct from the reviewed tee and all three anchors.");
        var levelId=routes[0].Anchor.LevelId;
        var roles=routes.Select(r=>MepServiceIdentity.Role(r.Anchor)).Distinct().ToArray();
        if((main is not {} cm?routes.Select(r=>r.Anchor.Id).Distinct().Count()!=3:
            routes[0].Anchor.Id!=routes[1].Anchor.Id||routes[0].ConnectorId==routes[1].ConnectorId||routes[2].Anchor.Id==routes[0].Anchor.Id||
            routes.Any(r=>r.Anchor.Id.Value==cm.Peer0||r.Anchor.Id.Value==cm.Peer1))||routes.Any(r=>r.Anchor.LevelId!=levelId)||
            d.GetElement(levelId) is not Level level||roles.Length!=1||string.IsNullOrWhiteSpace(roles[0]))
            throw Bad("Three distinct anchors at one level with one known tray service are required.");
        if(routes[0].Out.DotProduct(routes[1].Out)>-.999999||Math.Abs(routes[0].Out.DotProduct(routes[2].Out))>1e-6)
            throw Bad("Two opposed axes and one perpendicular branch are required.");
        Wall? crossing=null;
        if(op.TryGetProperty("registeredPartition",out var wall)){
            Fields(wall,"leg","segment","linkInstanceId","linkedHostId","registrationId");
            if(JsonDefaults.Int64(wall,"leg") is not long li||li<0||li>2||
               JsonDefaults.Int64(wall,"segment") is not long seg||seg<0||seg>routes[(int)li].Waypoints.Length||
               JsonDefaults.String(wall,"registrationId") is not string key||key.Length is <1 or >100)
                throw Bad("Invalid exact registered wall segment.");
            if(main.HasValue&&li<2)throw Bad("Connected main penetration must be separately reviewed.");
            crossing=new((int)li,(int)seg,Id(wall,"linkInstanceId"),Id(wall,"linkedHostId"),key);
        }
        return new(s,level,knot,routes,minimum,crossing,main,shift);
    }
    internal static void Validate(Document doc,JsonElement op)=>_=Read(doc,op);

    private static long[] ExpectedMetadata(JsonElement op){
        if(!op.TryGetProperty("expectedMetadataIds",out var p))return [];
        if(p.ValueKind!=JsonValueKind.Array||p.GetArrayLength() is <1 or >6)
            throw Bad("expectedMetadataIds must explicitly list 1–6 element IDs.");
        var ids=p.EnumerateArray().Select(a=>a.ValueKind==JsonValueKind.Number && a.TryGetInt64(out var id)&&id>0
            ?id:throw Bad("Invalid metadata element ID.")).ToArray();
        if(ids.Distinct().Count()!=ids.Length)throw Bad("Metadata IDs must be unique.");
        return ids;
    }
    private static string? MetadataFingerprint(Element e){
        var browser=e is View v && v.GetType()==typeof(View)&&v.ViewType==ViewType.SystemBrowser&&!v.IsTemplate;
        if(e.Category!=null||(!browser && e.GetType()!=typeof(Element)))
            return null;
        // The exact SystemBrowser view is a UI index, not a model view. Keep its
        // native type/owner/view settings and storage schema identity fixed.
        var schemas=e.GetEntitySchemaGuids().Order().ToArray();
        if(!browser)
        {
            if(schemas.Length!=0||!string.IsNullOrEmpty(e.Name)||e.GetTypeId()!=ElementId.InvalidElementId||
               e.OwnerViewId!=ElementId.InvalidElementId||e.Location is not null)return null;
            using var b=e.get_BoundingBox(null);
            using var options=new Options{IncludeNonVisibleObjects=true};
            using var g=e.get_Geometry(options);
            if(b!=null||g?.Any()==true)return null;
        }
        return JsonSerializer.Serialize(new{
            e.UniqueId,e.Name,etype=e.GetType().FullName,nativeType=e.GetTypeId().Value,e.ViewSpecific,
            owner=e.OwnerViewId.Value,level=e.LevelId.Value,group=e.GroupId.Value,workset=e.WorksetId.IntegerValue,
            option=e.DesignOption?.Id.Value,schemas,
            browser=browser ? new{type=((View)e).ViewType,template=((View)e).ViewTemplateId.Value,((View)e).DetailLevel,((View)e).DisplayStyle} : null
        });
    }
    private static string SymbolFingerprint(FamilySymbol s){
        var dimensions=Enumerable.Range(0,3).SelectMany(i=>new[]{"Width","Height"}.Select(suf=>{
            var p=s.LookupParameter("TrayPort"+i+suf);
            if(p is null||!p.HasValue||!double.IsFinite(p.AsDouble())||p.AsDouble()<=0)
                throw Bad("Selected tee is missing a native generated port size binding.");
            return p.AsDouble();
        })).ToArray();
        return JsonSerializer.Serialize(new{s.UniqueId,s.Name,s.FamilyName,
            family=s.Family.UniqueId,category=s.Category?.Id.Value,placement=s.Family.FamilyPlacementType,
            part=s.Family.get_Parameter(BuiltInParameter.FAMILY_CONTENT_PART_TYPE)?.AsInteger(),
            familyTypes=s.Family.GetFamilySymbolIds().Select(id=>id.Value).Order().ToArray(),dimensions});
    }
    internal sealed record ProtectedPeer(int PortId,bool AllowSeatPeerChange,string Fingerprint);
    internal sealed record AuxWitness(Dictionary<long,string> Metadata,long SymbolId,bool WasActive,string SymbolFingerprint,
        Dictionary<long,ProtectedPeer> MainPeers);
    private static string MainPeerFingerprint(Element e,int changedPort,bool allowSeatPeerChange){
        static double[] V(XYZ p)=>[Math.Round(p.X*F,3),Math.Round(p.Y*F,3),Math.Round(p.Z*F,3)];
        var ports=Ends(e);
        if(ports.Length<2||ports.Count(x=>x.Id==changedPort)!=1||ports.Any(c=>c.Shape!=ConnectorProfileType.Rectangular||
           c.Domain!=Domain.DomainCableTrayConduit)|| MepServiceIdentity.Role(e) is not {} role)
            throw Bad("Exact classified protected far peer and rectangular ports are required.");
        using var bounds=e.get_BoundingBox(null);
        if(bounds==null)throw Bad("Protected far peer lacks solid bounds.");
        return JsonSerializer.Serialize(new{e.UniqueId,e.Name,cls=e.GetType().FullName,type=e.GetTypeId().Value,
            category=e.Category?.Id.Value,e.Pinned,group=e.GroupId.Value,level=e.LevelId.Value,role,
            comments=MepServiceIdentity.Comments(e),service=MepServiceIdentity.TrayService(e),
            min=V(bounds.Min),max=V(bounds.Max),ports=ports.OrderBy(c=>c.Id).Select(c=>new{
                c.Id,origin=V(c.Origin),axis=V(c.CoordinateSystem.BasisZ),up=V(c.CoordinateSystem.BasisY),
                c.Width,c.Height,c.IsConnected,peers=allowSeatPeerChange&&c.Id==changedPort?[]:Peers(c)})});
    }
    internal static AuxWitness CaptureAuxWitness(Document d,JsonElement op){
        var ids=ExpectedMetadata(op);
        var metadata=ids.ToDictionary(id=>id,id=>{
            var e=d.GetElement(new ElementId(id));
            return e==null?throw Bad("Explicit metadata element is missing: "+id):
                MetadataFingerprint(e)??throw Bad("Explicit element is not eligible categoryless metadata: "+id);
        });
        var symbolId=Id(op,"symbolId");
        if(d.GetElement(new ElementId(symbolId)) is not FamilySymbol s)
            throw Bad("The exact reviewed tee type no longer exists.");
        var peers=new Dictionary<long,ProtectedPeer>();
        if(op.TryGetProperty("connectedMain",out _)){
            var route=Read(d,op);
            var main=route.Main!.Value;
            foreach(var (id,port,canChange) in new[]{(main.Peer0,main.Port0,false),(main.Peer1,main.Port1,true)}){
                if(ids.Contains(id)||id==symbolId||d.GetElement(new ElementId(id)) is not Element peer)
                    throw Bad("Protected far peer cannot be metadata or missing.");
                peers.Add(id,new(port,canChange,MainPeerFingerprint(peer,port,canChange)));
            }
        }
        return new(metadata,symbolId,s.IsActive,SymbolFingerprint(s),peers);
    }
    internal static long[] VerifyAuxWitness(Document d,AuxWitness w,IEnumerable<long> added,IEnumerable<long> modified,IEnumerable<long> deleted){
        var addedSet=added.ToHashSet();var deletedSet=deleted.ToHashSet();
        var mods=modified.ToHashSet();
        var verified=new List<long>();
        foreach(var (id,before) in w.Metadata){
            if(addedSet.Contains(id)||deletedSet.Contains(id)||d.GetElement(new ElementId(id)) is not Element e||MetadataFingerprint(e)!=before)
                throw Bad("Reviewed categoryless metadata fingerprint changed: "+id);
            if(mods.Contains(id))verified.Add(id);
        }
        foreach(var (id,before) in w.MainPeers){
            if(addedSet.Contains(id)||deletedSet.Contains(id)||d.GetElement(new ElementId(id)) is not Element e||
               MainPeerFingerprint(e,before.PortId,before.AllowSeatPeerChange)!=before.Fingerprint)
                throw Bad("Protected far peer changed beyond the single reviewed native seat: "+id);
            if(mods.Contains(id))verified.Add(id);
        }
        if(addedSet.Contains(w.SymbolId)||deletedSet.Contains(w.SymbolId)||
           d.GetElement(new ElementId(w.SymbolId)) is not FamilySymbol s||!s.IsActive||SymbolFingerprint(s)!=w.SymbolFingerprint)
            throw Bad("Selected tee symbol has effects beyond expected unchanged type activation.");
        if(mods.Contains(w.SymbolId)&&!w.WasActive)verified.Add(w.SymbolId);
        return verified.Order().ToArray();
    }

    private static string[] Peers(Connector c)=>c.AllRefs.Cast<Connector>()
        .Where(e=>e.Owner.Id!=c.Owner.Id&&e.ConnectorType==ConnectorType.End&&e.IsConnectedTo(c)&&c.IsConnectedTo(e))
        .Select(e=>e.Owner.Id.Value+":"+e.Id).OrderBy(x=>x,StringComparer.Ordinal).ToArray();
    private static bool Match(Connector c,Leg r)=>c.Domain==Domain.DomainCableTrayConduit&&c.Shape==ConnectorProfileType.Rectangular&&
        Math.Abs(c.Width-r.Width)*F<=.1&&Math.Abs(c.Height-r.Height)*F<=.1;
    private static Connector At(Element e,XYZ point){
        var c=Ends(e).Where(q=>q.Origin.DistanceTo(point)*F<=.1).ToArray();
        return c.Length==1?c[0]:throw Bad("An exact unique connector could not be read on "+e.Id.Value);
    }
    private static bool Reciprocal(Connector a,Connector b)=>a.IsConnectedTo(b)&&b.IsConnectedTo(a);
    private static void Connect(Connector a,Connector b){
        if(a.IsConnected||b.IsConnected||a.Origin.DistanceTo(b.Origin)*F>.1||
           a.CoordinateSystem.BasisZ.DotProduct(b.CoordinateSystem.BasisZ)>-.999999)
            throw Bad("Direct connection seats are not exact opposed open end ports.");
        a.ConnectTo(b);
        if(!Reciprocal(a,b))throw Bad("Direct end connection was not reciprocated.");
    }

    internal static OperationReceipt Apply(Document doc,JsonElement op,out Action verify)
    {
        var r=Read(doc,op);
        var firstLeg=r.Main.HasValue?2:0;
        var old=r.Legs.Select((l,i)=>i<firstLeg?default:Ends(l.Anchor).Where(c=>c.Id!=l.ConnectorId)
            .Select(c=>(c.Id,c.Origin,Peers(c))).Single()).ToArray();
        var branchWitness=r.Legs[2].RetractFrom is null?null:
            new { Type=r.Legs[2].Anchor.GetTypeId(),Level=r.Legs[2].Anchor.LevelId,
                FarAxis=Ends(r.Legs[2].Anchor).Single(x=>x.Id!=r.Legs[2].ConnectorId).CoordinateSystem.BasisZ.Normalize() };
        if(!r.Tee.IsActive){r.Tee.Activate();doc.Regenerate();}
        var origin=new XYZ(r.Knot.X,r.Knot.Y,r.Knot.Z-r.Level.ProjectElevation);
        var tee=doc.Create.NewFamilyInstance(origin,r.Tee,r.Level,StructuralType.NonStructural);
        doc.Regenerate();
        var current=Ends(tee);
        if(current.Length!=3)throw Bad("Tee lacks three native end ports.");
        var orientations=new List<(double angle,int[] ids)>();
        foreach(var seed in current){
            var v=seed.CoordinateSystem.BasisZ.Normalize();var w=r.Legs[0].Out;
            var angle=Math.Atan2(v.CrossProduct(w).Z,v.DotProduct(w));
            using var rot=Transform.CreateRotation(XYZ.BasisZ,angle);
            var test=r.Legs.Select(l=>current.Where(c=>Match(c,l)&&rot.OfVector(c.CoordinateSystem.BasisZ).DotProduct(l.Out)>.999999).ToArray()).ToArray();
            if(test.All(t=>t.Length==1)&&test.Select(t=>t[0].Id).Distinct().Count()==3)
                orientations.Add((angle,test.Select(t=>t[0].Id).ToArray()));
        }
        if(orientations.Count!=1)throw Bad("Native tee direction and three fixed port sizes do not uniquely match.");
        var map=orientations[0];
        if(Math.Abs(map.angle)>1e-9)ElementTransformUtils.RotateElement(doc,tee.Id,Line.CreateUnbound(r.Knot,XYZ.BasisZ),map.angle);
        doc.Regenerate();
        Connector TeePort(int i)=>Ends(tee).Single(c=>c.Id==map.ids[i]);
        var arms=new List< CableTray[] >();
        var elbows=new List< FamilyInstance[] >();
        var tails=new List<(int Tee,double WidthMm,double HeightMm,double LengthMm,XYZ Seat)>();
        (ElementId NewStockId, Action Verify)? mainResult=null;
        if(r.Main is {} m)
            mainResult=ConnectedTrayMainInsert.Apply(doc,r.Legs[0].Anchor,tee,r.Legs[0].ConnectorId,r.Legs[1].ConnectorId,
                m.Peer0,m.Port0,m.Peer1,m.Port1,map.ids[0],map.ids[1]);
        if(r.Legs[2] is {RetractFrom:{} previous} branch){
            var loc=(LocationCurve)branch.Anchor.Location;
            var farPoint=r.Shift?.Seam??old[2].Origin;
            if(r.Shift is {} move){
                var seam=At(branch.Anchor,old[2].Origin);
                seam.DisconnectFrom(At(move.Donor,old[2].Origin));
                var dl=(LocationCurve)move.Donor.Location;
                dl.Curve=dl.Curve.GetEndPoint(0).DistanceTo(move.Terminal)*F<.01?
                    Line.CreateBound(move.Terminal,farPoint):Line.CreateBound(farPoint,move.Terminal);
                ElementTransformUtils.MoveElement(doc,move.Frame.Id,move.Delta);
            }
            var isStart=loc.Curve.GetEndPoint(0).DistanceTo(previous)*F<=.01;
            if(!isStart&&loc.Curve.GetEndPoint(1).DistanceTo(previous)*F>.01)
                throw Bad("Reviewed branch origin no longer belongs to its original native axis.");
            loc.Curve=isStart?Line.CreateBound(branch.End,farPoint):Line.CreateBound(farPoint,branch.End);
            doc.Regenerate();
            if(r.Shift is {} movedPair){
                Connect(At(branch.Anchor,farPoint),At(movedPair.Donor,farPoint));doc.Regenerate();
            }
            var moved=At(branch.Anchor,branch.End);
            var held=Ends(branch.Anchor).Single(x=>x.Id==old[2].Id);
            if(moved.Id!=branch.ConnectorId||moved.IsConnected||!Match(moved,branch)||held.Origin.DistanceTo(farPoint)*F>.01||
               !Peers(held).SequenceEqual(old[2].Item3))
                throw Bad("Retraction did not preserve exact original branch identity and far connection.");
        }
        for(int i=firstLeg;i<3;i++){
            var leg=r.Legs[i];var port=TeePort(i);
            var takeout=(port.Origin-r.Knot).DotProduct(leg.Out);
            var residual=(port.Origin-r.Knot-leg.Out*takeout).GetLength()*F;
            if(!Match(port,leg)||port.CoordinateSystem.BasisZ.DotProduct(leg.Out)<.999999||takeout*F<1||takeout*F>1500||residual>.1)
                throw Bad("First native tee port offsets do not follow the reviewed centerline.");
            var pts=leg.Waypoints.Prepend(port.Origin).Append(leg.End).ToArray();
            if(!CoordinationBatchRules.StraightStock((pts[1]-pts[0]).DotProduct(leg.Out)*F))throw Bad("Actual tee takeout leaves insufficient outward straight length.");
            var chain=new CableTray[pts.Length-1];
            for(int k=0;k<chain.Length;k++){
                var tray=CableTray.Create(doc,leg.Anchor.GetTypeId(),pts[k],pts[k+1],r.Level.Id);
                var w=tray.get_Parameter(BuiltInParameter.RBS_CABLETRAY_WIDTH_PARAM);
                var h=tray.get_Parameter(BuiltInParameter.RBS_CABLETRAY_HEIGHT_PARAM);
                if(w is null||h is null||w.IsReadOnly||h.IsReadOnly||!w.Set(leg.Width)||!h.Set(leg.Height))
                    throw Bad("Could not set reviewed tray native dimensions.");
                chain[k]=tray;
            }
            doc.Regenerate();var first=At(chain[0],pts[0]);var last=At(chain[^1],leg.End);
            if(!Match(first,leg)||!Match(last,leg))throw Bad("Native outward stock profile did not read back.");
            Connect(first,TeePort(i));Connect(last,Ends(leg.Anchor).Single(c=>c.Id==leg.ConnectorId));
            var fittings=new FamilyInstance[chain.Length-1];
            for(int k=0;k<fittings.Length;k++){
                doc.Regenerate();
                var left=At(chain[k],pts[k+1]);
                var right=At(chain[k+1],pts[k+1]);
                try { fittings[k]=doc.Create.NewElbowFitting(left,right); }
                catch(Exception ex) when(r.Main.HasValue) {
                    var before=pts[k+1]-pts[k];var after=pts[k+2]-pts[k+1];
                    throw new BridgeException("connected_tray_native_elbow_rejected",
                        $"Native elbow rejected on connected-main leg {i+1} at joint {k+1}: {ex.Message}",
                        new {leg=i+1,joint=k+1,firstTrayId=chain[k].Id.Value,secondTrayId=chain[k+1].Id.Value,
                            stationMm=new[]{pts[k+1].X*F,pts[k+1].Y*F,pts[k+1].Z*F},
                            angleDeg=before.AngleTo(after)*180/Math.PI,firstCenterlineMm=before.GetLength()*F,
                            secondCenterlineMm=after.GetLength()*F,nativeErrorType=ex.GetType().FullName});
                }
                if(fittings[k] is null)throw Bad("Failed to create native elbow for leg "+i+", angle station "+k);
            }
            arms.Add(chain);elbows.Add(fittings);tails.Add((port.Id,leg.Width*F,leg.Height*F,takeout*F,pts[0]));
        }
        doc.Regenerate();
        var permitted=arms.SelectMany(x=>x.Select(t=>t.Id)).Concat(elbows.SelectMany(x=>x.Select(t=>t.Id))).Prepend(tee.Id).Concat(mainResult is {} mr ? new[]{mr.NewStockId} : []).ToArray();
        (List<object> Evidence, object Quality, TrayRegisteredPartitionService.Verified[] Crossings,List<object> Clearances) ReadNative()
        {
        if(permitted.Any(id=>doc.GetElement(id)==null)||doc.GetElement(tee.Id) is not FamilyInstance freshTee||freshTee.Symbol.Id!=r.Tee.Id)
            throw Bad("Outward route lost an exact native created element or mixed tee symbol.");
        var evidence=new List<object>();
        var measuredStock=new List<object>();var invalidStock=new List<long>();
        if(mainResult is {} placed)placed.Verify();
        for(int i=firstLeg;i<3;i++){
            var leg=r.Legs[i];var j=i-firstLeg;var chain=arms[j].Select(t=>(CableTray)doc.GetElement(t.Id)).ToArray();var fi=elbows[j].Select(q=>(FamilyInstance)doc.GetElement(q.Id)).ToArray();var p=Ends(freshTee).Single(q=>q.Id==map.ids[i]);
            var reviewed=leg.Waypoints.Prepend(tails[j].Seat).Append(leg.End).ToArray();
            var freshAnchor=doc.GetElement(leg.Anchor.Id) as CableTray??throw Bad("Original anchor is not present.");
            var far=Ends(freshAnchor).Single(c=>c.Id==old[i].Id);
            var anchor=Ends(freshAnchor).Single(c=>c.Id==leg.ConnectorId);
            if(i==2&&branchWitness is {} bw&&(freshAnchor.GetTypeId()!=bw.Type||freshAnchor.LevelId!=bw.Level||
                far.CoordinateSystem.BasisZ.Normalize().DotProduct(bw.FarAxis)<.999999||
                far.CoordinateSystem.BasisZ.Normalize().DotProduct(anchor.CoordinateSystem.BasisZ.Normalize())>-.999999))
                throw Bad("Retraction changed original branch type, level or native axis.");
            if(far.Origin.DistanceTo(i==2&&r.Shift is {} sh?sh.Seam:old[i].Origin)*F>.01||!Peers(far).SequenceEqual(old[i].Item3)||
               anchor.Origin.DistanceTo(leg.End)*F>.01||!Reciprocal(At(chain[^1],leg.End),anchor)||
               p.Origin.DistanceTo(tails[j].Seat)*F>.01||p.CoordinateSystem.BasisZ.DotProduct(leg.Out)<.999999||!Match(p,leg)||!Reciprocal(p,At(chain[0],p.Origin)))
                throw Bad("Final exact tee or original endpoint readback failed on leg "+i);
            for(int k=0;k<chain.Length;k++){
                var ports=Ends(chain[k]);
                if(ports.Length!=2||ports.Any(q=>!Match(q,leg)||Peers(q).Length!=1))
                    throw Bad("Outward stock native size or reciprocal connection proof failed on "+chain[k].Id.Value);
                var seg=((LocationCurve)chain[k].Location).Curve;
                var a=reviewed[k];var b=reviewed[k+1];var axis=(b-a).Normalize();
                var u=seg.GetEndPoint(0)-a;var v=seg.GetEndPoint(1)-a;
                var lo=Math.Min(u.DotProduct(axis),v.DotProduct(axis));var hi=Math.Max(u.DotProduct(axis),v.DotProduct(axis));
                var lengthMm=seg.Length*F;
                var minMm=r.Main.HasValue?150:100;
                var startCutMm=lo*F;var endCutMm=(a.DistanceTo(b)-hi)*F;
                var lateralMm=Math.Max(u.CrossProduct(axis).GetLength(),v.CrossProduct(axis).GetLength())*F;
                var accepted=double.IsFinite(lengthMm)&&lengthMm>=minMm&&startCutMm>=-.1&&endCutMm>=-.1&&lateralMm<=.1;
                measuredStock.Add(new{leg=i+1,segment=k+1,id=chain[k].Id.Value,nominalMm=a.DistanceTo(b)*F,
                    startCutMm,endCutMm,lengthMm,minMm,shortfallMm=Math.Max(0,minMm-lengthMm),lateralMm,accepted});
                if(!accepted)invalidStock.Add(chain[k].Id.Value);
            }
            for(int k=0;k<fi.Length;k++){
                var ports=Ends(fi[k]);
                if(ports.Length!=2||ports.Any(q=>Peers(q).Length!=1)||
                   !new[]{chain[k].Id,chain[k+1].Id}.All(id=>ports.Any(q=>q.AllRefs.Cast<Connector>().Any(t=>t.Owner.Id==id&&Reciprocal(q,t)))))
                    throw Bad("Native elbow port reciprocity failed.");
            }
            evidence.Add(new{anchorId=leg.Anchor.Id.Value,connectorId=leg.ConnectorId,teeConnectorId=tails[j].Tee,
                tails[j].WidthMm,tails[j].HeightMm,teeTakeoutMm=tails[j].LengthMm,
                measuredStock=measuredStock.Skip(measuredStock.Count-chain.Length).ToArray(),stock=chain.Select(t=>t.Id.Value).ToArray(),elbows=fi.Select(x=>x.Id.Value).ToArray()});
        }
        if(invalidStock.Count>0)
            throw new BridgeException("mixed_tray_tee_route_failed","Native elbow takeout overran or reversed reviewed stock "+string.Join(",",invalidStock),
                new {invalidStock,measuredStock});
        var ids=mainResult is null?permitted:permitted.Append(r.Legs[0].Anchor.Id).Concat(branchWitness is null?[]:new[]{r.Legs[2].Anchor.Id}).ToArray();
        if(r.Shift is {} pair){
            var donor=(CableTray)doc.GetElement(pair.Donor.Id);var frame=(FamilyInstance)doc.GetElement(pair.Frame.Id);
            var terminal=At(donor,pair.Terminal);var joined=At(donor,pair.Seam);
            if(terminal.Id!=pair.EndPort||terminal.IsConnected||joined.Id!=pair.NearPort||Peers(joined).Length!=1||
               !Reciprocal(joined,At(r.Legs[2].Anchor,pair.Seam))||Ends(donor).Any(x=>!Match(x,r.Legs[2]))||
               StockSignature(donor,frame)!=pair.Witness)throw Bad("Borrowed donor terminal, seam or service drifted.");
            Seating(frame,arms.Single()[pair.Target]);
            ModelExecutor.VerifySupportAnchor(frame,pair.Link,[pair.Deck,pair.Deck]);
            _=MepCoordinationExecutionGuard.Verify(doc,[frame.Id],r.Clearance,deviceRole:"support");
            ids=ids.Append(donor.Id).ToArray();
        }
        TrayRegisteredPartitionService.Verified[] crossings=r.Crossing is {} wall?
            [TrayRegisteredPartitionService.Verify(doc,arms[wall.Leg-firstLeg][wall.Segment].Id.Value,wall.LinkId,wall.WallId,wall.Reference)]:[];
        var qa=MepCoordinationExecutionGuard.Verify(doc,ids,r.Clearance,registeredPartitions:crossings);
        var physicalWitnesses=new List<object>();
        MepCoordinationExecutionGuard.RequireTraySprinklerSpacing(doc,ids,50,r.Shift==null?null:physicalWitnesses);
        
        return (evidence,qa,crossings,physicalWitnesses);
        }
        var readback=ReadNative();
        verify=()=>{_=ReadNative();};
        var changed=r.Legs.Select(l=>l.Anchor.Id.Value).Distinct().ToList();
        if(r.Shift is {} paired)changed.AddRange([paired.Donor.Id.Value,paired.Frame.Id.Value]);
        return new(permitted.Select(x=>x.Value).ToList(),changed)
        {Evidence=new{teeId=tee.Id.Value,legs=readback.Evidence,sprinklerBodyClearance=readback.Clearances,connectedMainStockId=mainResult?.NewStockId.Value,quality=readback.Quality,registeredPartitions=readback.Crossings,
            pairedTransfer=r.Shift is {} pairInfo?new{donorId=pairInfo.Donor.Id.Value,supportId=pairInfo.Frame.Id.Value,
                dxMm=pairInfo.Delta.X*F,dyMm=pairInfo.Delta.Y*F,deckId=pairInfo.Deck.Id.Value,linkId=pairInfo.Link.Id.Value}:null,
            allowedAnchors=changed.ToArray(),allowedNewGeometry=permitted.Select(x=>x.Value).ToArray(),
            branchRetractionMm=r.Legs[2].RetractFrom is {} previousSeat ? previousSeat.DistanceTo(r.Legs[2].End)*F : 0,
            nativeReadbackVerified=true,linkedModelModified=false,holeCut=false}};
    }
}


