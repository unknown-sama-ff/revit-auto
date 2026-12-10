using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static class CoordinationDevicePlacementService
{
    private const double Foot = 304.8;
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private sealed record Seat(Reference Reference, string LocalStable, XYZ Point, XYZ Direction, XYZ Normal);
    internal static void Validate(Document d, FamilySymbol symbol, JsonElement op, XYZ point)
        {
        if (Search(op) && (symbol.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased ||
            symbol.LookupParameter("CoordinationMountDatum")?.AsString()!="wall_back_bottom"))
            throw Invalid("Same-face search requires a work-plane based flush wall device.");
        var seat=Resolve(d,symbol,op,point);
        if (JsonDefaults.Has(op,"replaceElementId"))
            _=ResolveReplacement(d,symbol,op,point,seat);
    }
    private static bool Search(JsonElement op) => JsonDefaults.Get(JsonDefaults.Get(op,"coordinationHost"),"searchAlongFace").ValueKind==JsonValueKind.True;

    private static Seat Resolve(Document d, FamilySymbol symbol, JsonElement op, XYZ point)
    {
        if (symbol.Family.FamilyPlacementType is not (FamilyPlacementType.OneLevelBased or FamilyPlacementType.WorkPlaneBased))
            throw Invalid("coordinationHost requires a one-level or work-plane based device family.");
        if (!op.TryGetProperty("coordinationHost", out var h) || h.ValueKind != JsonValueKind.Object ||
            !h.TryGetProperty("linkInstanceId", out var l) || !l.TryGetInt64(out var linkId) ||
            !h.TryGetProperty("linkedWallId", out var w) || !w.TryGetInt64(out var wallId) ||
            linkId <= 0 || wallId <= 0 || d.GetElement(new ElementId(linkId)) is not RevitLinkInstance link ||
            link.GetLinkDocument() is not Document ld || ld.GetElement(new ElementId(wallId)) is not Element host ||
            (host is not Wall && (BuiltInCategory)(host.Category?.Id.Value??0) is not (BuiltInCategory.OST_StructuralColumns or BuiltInCategory.OST_Columns)))
            throw Invalid("coordinationHost must identify a loaded link and its exact native wall or column.");
        var t = link.GetTotalTransform();
        var local = t.Inverse.OfPoint(point);
        var candidates = new Dictionary<string, Seat>(StringComparer.Ordinal);
        using var options=new Options { ComputeReferences=true, IncludeNonVisibleObjects=false, DetailLevel=ViewDetailLevel.Fine };
        using var hostGeometry=host is Wall?null:host.get_Geometry(options);
        IEnumerable<(Reference reference,PlanarFace face)> Faces()
        {
            if(host is Wall wall)
            {
                foreach(var side in new[]{ShellLayerType.Interior,ShellLayerType.Exterior})
                foreach(var r in HostObjectUtils.GetSideFaces(wall,side))
                    if(host.GetGeometryObjectFromReference(r) is PlanarFace face)yield return (r,face);
            }
            else if(hostGeometry!=null)
                foreach(var solid in hostGeometry.OfType<Solid>())foreach(Face f in solid.Faces)
                    if(f is PlanarFace {Reference:{ } r} p && r.ElementId==host.Id)yield return (r,p);
        }
        foreach (var (r,f) in Faces())
        {
            var n = t.OfVector(f.FaceNormal).Normalize();
            if (Math.Abs(n.Z) > 1e-6) continue;
            var hit = f.Project(local);
            if (hit is null || !f.IsInside(hit.UVPoint)) continue;
            var at = t.OfPoint(hit.XYZPoint);
            var delta = point - at;
            if (delta.GetLength() > 35.0 / Foot || delta.DotProduct(n) < -0.1 / Foot) continue;
            var linked = r.CreateLinkReference(link);
            var stable = linked.ConvertToStableRepresentation(d);
            var parsed = Reference.ParseFromStableRepresentation(d, stable);
            if (parsed.ElementId != link.Id || parsed.LinkedElementId != host.Id) continue;
            var direction = XYZ.BasisZ.CrossProduct(n).Normalize();
            candidates.TryAdd(stable, new(linked, r.ConvertToStableRepresentation(ld), at, direction, n));
        }
        if (candidates.Count != 1) throw Invalid($"coordinationHost requires exactly one bounded vertical side face at the requested point; found {candidates.Count}.");
        return candidates.Values.Single();
    }

    private static bool SameLinkedFace(Document doc,Reference actual,Seat expected)
    {
        if(doc.GetElement(expected.Reference.ElementId) is not RevitLinkInstance link || link.GetLinkDocument() is not Document ld)
            return false;
        var local=actual.CreateReferenceInLink();
        return local.ElementId==expected.Reference.LinkedElementId &&
            StringComparer.Ordinal.Equals(local.ConvertToStableRepresentation(ld),expected.LocalStable);
    }
    private const string HydrantMarker="RevitAuto_Coord_QuickDefault: wall_hydrant";
    private static FamilyInstance ResolveReplacement(Document doc, FamilySymbol symbol, JsonElement op, XYZ point, Seat seat)
    {
        var id=new ElementId(JsonDefaults.Int64(op,"replaceElementId")??0);
        if(doc.GetElement(id) is not FamilyInstance old || old.Pinned || old.GroupId!=ElementId.InvalidElementId ||
            old.Location is not LocationPoint location || location.Point.DistanceTo(point)*Foot>0.1 ||
            (old.LevelId!=ElementId.InvalidElementId && old.LevelId.Value!=JsonDefaults.Int64(op,"levelId")) ||
            old.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!=HydrantMarker ||
            !ParametricFamilyGeneratorRules.IsGeneratedName(old.Symbol.Family.Name) ||
            old.Symbol.LookupParameter("CoordinationMountDatum")?.AsString()!="wall_back_bottom" ||

            symbol.Family.FamilyPlacementType!=FamilyPlacementType.WorkPlaneBased ||
            !ParametricFamilyGeneratorRules.IsGeneratedName(symbol.Family.Name) ||
            symbol.LookupParameter("CoordinationMountDatum")?.AsString()!="wall_back_bottom" ||
            symbol.Category?.Id.Value!=(long)BuiltInCategory.OST_PlumbingFixtures ||
            old.HostFace is not Reference oldFace || oldFace.ElementId!=seat.Reference.ElementId ||
            oldFace.LinkedElementId!=seat.Reference.LinkedElementId ||
            !SameLinkedFace(doc,oldFace,seat))
            throw Invalid("Replacement requires the exact same pose and linked face of a connectorless generated coordination hydrant.");
        var oldTransform=old.GetTransform();
        var oldPorts=old.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().ToArray()??[];
        if(oldPorts.Length>0) {
            if((old.Symbol.LookupParameter("CoordinationInletFace")?.AsString()??"bottom")!="bottom")
                throw Invalid("Only the approved bottom-inlet DN65 box can be replaced.");
            var oldBounds=BodyBounds(old,oldTransform.Inverse);
            _=VerifyHydrantInlet(old,oldBounds,"bottom");
        }
        if(oldTransform.BasisZ.Normalize().DotProduct(seat.Normal)<1-1e-6 ||
           oldTransform.BasisY.Normalize().DotProduct(XYZ.BasisZ)<1-1e-6)
            throw Invalid("Existing hydrant orientation does not agree with the approved host face.");
        if(new FilteredElementCollector(doc).OfClass(typeof(IndependentTag)).Cast<IndependentTag>()
            .Any(tag=>tag.GetTaggedLocalElementIds().Contains(id)))
            throw Invalid("Tagged hydrant cannot be replaced without separate annotation review.");
        return old;
    }

    internal static (FamilyInstance instance, Action verify, object? shiftEvidence, long? replacedId) Place(Document d, FamilySymbol symbol, JsonElement op, XYZ point)
    {
        var original=Resolve(d,symbol,op,point);
        if(JsonDefaults.Has(op,"replaceElementId")) {
            var old=ResolveReplacement(d,symbol,op,point,original);
            var oldId=old.Id; var nativeLevel=old.LevelId;
            var bounds=BodyBounds(old,old.GetTransform().Inverse);
            var deleted=d.Delete(oldId);
            if(deleted.Count!=1 || !deleted.Contains(oldId))
                throw Invalid("Native replacement would delete additional elements; roll back.");
            d.Regenerate();
            var result=PlaceAt(d,symbol,op,original);
            object ReadInlet()
            {
                result.verify();
                var transform=result.instance.GetTransform();
                var after=BodyBounds(result.instance,transform.Inverse);
                if(d.GetElement(oldId)!=null || result.instance.LevelId!=nativeLevel || bounds.min.DistanceTo(after.min)*Foot>0.1 ||
                    bounds.max.DistanceTo(after.max)*Foot>0.1)
                    throw Invalid("Replacement did not retain the original cabinet envelope or remove the exact old instance.");
                var inlet=VerifyHydrantInlet(result.instance,after,symbol.LookupParameter("CoordinationInletFace")?.AsString()??"bottom",allowConnected:JsonDefaults.Has(op,"hydrantBranch"));
                return new {xMm=inlet.Origin.X*Foot,yMm=inlet.Origin.Y*Foot,zMm=inlet.Origin.Z*Foot,connected=inlet.IsConnected};
            }
            return(result.instance,()=>{_=ReadInlet();},new{replacedElementId=oldId.Value,dn65Inlet=ReadInlet(),
                sameLinkedFace=true,exactOnlyDeleteVerified=true,nativeReadbackVerified=true},oldId.Value);
        }
        if(!Search(op)) {
            var fixedSeat=PlaceAt(d,symbol,op,original);
            return(fixedSeat.instance,fixedSeat.verify,null,null);
        }
        // Only proven physical clashes trigger an alternate seat; unknown geometry aborts the plan.
        var link=d.GetElement(original.Reference.ElementId) as RevitLinkInstance;
        var linkedDoc=link?.GetLinkDocument();
        var local=original.Reference.CreateReferenceInLink();
        if(link==null || linkedDoc==null || linkedDoc.GetElement(local)?.GetGeometryObjectFromReference(local) is not PlanarFace plane)
            throw Invalid("Wall search requires the original stable native plane.");
        var inverse=link.GetTotalTransform().Inverse;
        var reasons=new List<string>();
        foreach(var offset in MepCoordinationExecutionRules.WallSearchOffsetsMm()){
            var target=original.Point+original.Direction*(offset/Foot);
            if(plane.Project(inverse.OfPoint(target)) is not IntersectionResult hit || !plane.IsInside(hit.UVPoint) || hit.Distance*Foot>0.1){
                reasons.Add($"{offset} mm: outside approved face"); continue;
            }
            var trialSeat=original with { Point=target };
            using var trial=new SubTransaction(d);
            if(trial.Start()!=TransactionStatus.Started)throw Invalid("Wall search transaction unavailable.");
            try{
                var result=PlaceAt(d,symbol,op,trialSeat);
                result.verify();
                string marker=JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS")!;
                if(!result.instance.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS).Set(marker))
                    throw Invalid("Wall device coordination marker unavailable.");
                d.Regenerate();
                _=MepCoordinationExecutionGuard.Verify(d,[result.instance.Id],2200,deviceRole:"wall");
                if(trial.Commit()!=TransactionStatus.Committed)throw Invalid("Wall search failed to commit.");
                static object MmPoint(XYZ p)=>new{xMm=p.X*Foot,yMm=p.Y*Foot,zMm=p.Z*Foot};
                return(result.instance,result.verify,new{originalCad=MmPoint(point),originalSeat=MmPoint(original.Point),
                    adjustedSeat=MmPoint(trialSeat.Point),alongFaceMm=offset,hostFace=original.LocalStable,
                    rejectedTrials=reasons.ToArray(),requiresDesignReview=offset!=0},null);
            }catch(Exception ex) when(trial.GetStatus()==TransactionStatus.Started &&
                (ex.Message.StartsWith("hard_collision:",StringComparison.Ordinal) ||
                 (offset!=0 && ex.Message.StartsWith("Surface device rear corners",StringComparison.Ordinal)))){
                if(trial.RollBack()!=TransactionStatus.RolledBack)throw Invalid("Wall search rollback failed.");
                reasons.Add($"{offset} mm: {ex.Message}");
            }
        }
        throw Invalid("No collision-free position on the approved face: "+string.Join("; ",reasons));
    }

    private static (FamilyInstance instance, Action verify) PlaceAt(Document d, FamilySymbol symbol, JsonElement op, Seat seat)
    {
        if (symbol.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased)
            throw Invalid("Linked face placement requires a work-plane based family.");
        var marker=JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS");
        if(MepCoordinationExecutionRules.WallDeviceDatumMm(marker).HasValue &&
            (!ParametricFamilyGeneratorRules.IsGeneratedName(symbol.Family.Name) ||
              symbol.LookupParameter("CoordinationMountDatum")?.AsString()!="wall_back_bottom"))
            throw Invalid("Low wall mount requires a generated zero-offset rear datum.");
        var fi = d.Create.NewFamilyInstance(seat.Reference, seat.Point, seat.Direction, symbol);
        d.Regenerate();
        var rear=RearFace(fi,seat);
        if(rear < -0.05 / Foot && fi.CanFlipWorkPlane)
        {
            fi.IsWorkPlaneFlipped = !fi.IsWorkPlaneFlipped;
            d.Regenerate();
            var flipped=RearFace(fi,seat);
            if(flipped<rear)
            {
                fi.IsWorkPlaneFlipped=!fi.IsWorkPlaneFlipped;
                d.Regenerate();
            }
            rear=RearFace(fi,seat);
        }
        if(rear < -0.05 / Foot)
        {
            if(MepCoordinationExecutionRules.WallDeviceDatumMm(marker).HasValue)
                throw Invalid($"Generated zero-offset device penetrates the host by {-rear*Foot:G6} mm.");
            var required=-rear+0.1/Foot;
            var axis=fi.GetTransform().BasisZ.Normalize().DotProduct(seat.Normal);
            var offset=fi.get_Parameter(BuiltInParameter.INSTANCE_FREE_HOST_OFFSET_PARAM);
            if(required*Foot>300 || Math.Abs(axis)<1-1e-6 || offset is null || offset.IsReadOnly || offset.StorageType!=StorageType.Double ||
               !offset.Set(offset.AsDouble()+Math.Sign(axis)*required))
                throw Invalid($"Family body penetrates its native wall by {-rear*Foot:G6} mm; no bounded outward host-offset is available.");
            d.Regenerate();
        }
        return (fi, () =>
        {
            var actual=fi.HostFace;
            var link=d.GetElement(seat.Reference.ElementId) as RevitLinkInstance;
            var ld=link?.GetLinkDocument();
            var sameHost=actual!=null&&actual.ElementId==seat.Reference.ElementId&&actual.LinkedElementId==seat.Reference.LinkedElementId;
            var local=sameHost&&ld!=null?actual!.CreateReferenceInLink():null;
            var sameFace=local!=null&&ld!=null&&local.ElementId==seat.Reference.LinkedElementId&&
                StringComparer.Ordinal.Equals(local.ConvertToStableRepresentation(ld),seat.LocalStable);
            var displacement=fi.Location is LocationPoint loc?loc.Point-seat.Point:null;
            var travel=displacement?.DotProduct(seat.Normal)??double.PositiveInfinity;
            var dist=displacement is null?double.PositiveInfinity:(displacement-travel*seat.Normal).GetLength()*Foot;
            var measuredRear=RearFace(fi,seat)*Foot;
            var align=Math.Abs(fi.GetTransform().BasisX.Normalize().DotProduct(seat.Direction));
            if(symbol.LookupParameter("CoordinationMountDatum")?.AsString()=="wall_back_bottom")
            {
                var transform=fi.GetTransform();
                if (Math.Abs(measuredRear)>0.05 || Math.Abs(travel)*Foot>0.1 ||
                    transform.BasisY.Normalize().DotProduct(XYZ.BasisZ)<1-1e-6 ||
                    transform.BasisZ.Normalize().DotProduct(seat.Normal)<1-1e-6)
                    throw Invalid($"Surface-mounted body is not flush and upright: rearMm={measuredRear:G8}, originOffsetMm={travel*Foot:G8}.");
                if(link==null || ld==null || local==null || ld.GetElement(local)?.GetGeometryObjectFromReference(local) is not PlanarFace hostPlane)
                    throw Invalid("Surface device host face no longer resolves.");
                var inverse=link.GetTotalTransform().Inverse;
                var back=BodyVertices(fi).Where(p=>Math.Abs((p-seat.Point).DotProduct(seat.Normal))*Foot<=0.05).ToArray();
                if(back.Length<4 || back.Any(p=>hostPlane.Project(inverse.OfPoint(p)) is not IntersectionResult hit || !hostPlane.IsInside(hit.UVPoint) || hit.Distance*Foot>0.1))
                    throw Invalid("Surface device rear corners do not all lie on the selected bounded wall face.");
            }
            if(fi.Symbol.Id!=symbol.Id || !sameFace || dist>0.1 || Math.Abs(travel)*Foot>301 || measuredRear < -0.05 || measuredRear > 2 || align<1-1e-6)
                throw Invalid($"Linked device native readback: sameHost={sameHost}, sameFace={sameFace}, pointErrorMm={dist:G8}, axisAbsDot={align:G8}, rearMm={measuredRear:G8}, offsetMm={travel*Foot:G8}.");
        });
    }

    private static Connector VerifyHydrantInlet(FamilyInstance device,(XYZ min,XYZ max) bounds,string face,bool allowConnected=false)
    {
        var transform=device.GetTransform();
        double? station=device.Symbol.LookupParameter("CoordinationInletHeight")?.AsDouble();
        var (center,normal)=ParametricFamilyGeneratorService.HydrantPort(face,bounds.max.X-bounds.min.X,bounds.max.Z,bounds.max.Y,station);
        var ports=device.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().ToArray();
        if(ports is not [var inlet] || (!allowConnected && (inlet.IsConnected ||
            inlet.AllRefs.Cast<Connector>().Any(p=>p.Owner.Id!=device.Id && p.ConnectorType!=ConnectorType.Logical))) ||
            inlet.ConnectorType!=ConnectorType.End || inlet.Domain!=Domain.DomainPiping ||
            inlet.Shape!=ConnectorProfileType.Round || inlet.PipeSystemType!=PipeSystemType.FireProtectWet ||
            inlet.Direction!=FlowDirectionType.In || Math.Abs(inlet.Radius*2*Foot-65)>0.1 ||
            inlet.CoordinateSystem.BasisZ.Normalize().DotProduct(transform.OfVector(normal))<1-1e-6 ||
            inlet.Origin.DistanceTo(transform.OfPoint(center))*Foot>0.1)
            throw Invalid("Hydrant must have one open, correctly oriented wet-fire DN65 inlet at the reviewed envelope face.");
        return inlet;
    }

    private static (XYZ min,XYZ max) BodyBounds(FamilyInstance fi,Transform inverse)
    {
        var pts=BodyVertices(fi).Select(inverse.OfPoint).ToArray();
        return(new XYZ(pts.Min(p=>p.X),pts.Min(p=>p.Y),pts.Min(p=>p.Z)),
            new XYZ(pts.Max(p=>p.X),pts.Max(p=>p.Y),pts.Max(p=>p.Z)));
    }

    private static double RearFace(FamilyInstance device,Seat seat)
    {
        var vertices=BodyVertices(device);
        return vertices.Min(v=>(v-seat.Point).DotProduct(seat.Normal));
    }

    private static XYZ[] BodyVertices(FamilyInstance device)
    {
        using var opts=new Options{DetailLevel=ViewDetailLevel.Fine};
        using var geometry=device.get_Geometry(opts);
        IEnumerable<XYZ> Points(GeometryElement value) {
            foreach(var g in value)
            {
                if(g is Solid solid && solid.Volume>1e-10)
                    foreach(Edge e in solid.Edges)foreach(var v in e.Tessellate())yield return v;
                else if(g is GeometryInstance instance)
                    foreach(var v in Points(instance.GetInstanceGeometry()))yield return v;
            }
        }
        var projections=Points(geometry).ToArray();
        if(projections.Length==0)throw Invalid("No solid body for wall-mounted device; symbolic bounding boxes are not sufficient.");
        return projections;
    }

    internal static void VerifyProximity(Document d, FamilyInstance instance, FamilySymbol symbol, JsonElement op, XYZ point)
    {
        var seat = Resolve(d, symbol, op, point);
        if (instance.Symbol.Id != symbol.Id || instance.Location is not LocationPoint at ||
            at.Point.DistanceTo(point) > 0.1 / Foot || at.Point.DistanceTo(seat.Point) > 35.0 / Foot)
            throw Invalid("Device wall proximity readback failed; wall proximity is not native face hosting.");
    }
}
