using System.Text.Json;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
namespace RevitAutoV27;

// Isolated diagnostic only, never a normal plan operation. A trusted local registration
// is consumed before touching the API; the only outer TransactionGroup exit is RollBack.
internal static class IsolatedWallEndProbe
{
    internal const string Feature="isolated-wall-end-probe-v1";
    internal const string Method="revit.diagnostic.wall_end_topology";
    private const double VolumeTolerance=1e-6,AreaTolerance=1e-6;
    private static BridgeException Fail(string why)=>new("wall_end_probe_unverified",why);
    private static double Mm(double v)=>UnitUtils.ConvertFromInternalUnits(v,UnitTypeId.Millimeters);
    private static double Ft(double v)=>UnitUtils.ConvertToInternalUnits(v,UnitTypeId.Millimeters);
    private static double M2(double v)=>UnitUtils.ConvertFromInternalUnits(v,UnitTypeId.SquareMeters);
    private static double M3(double v)=>UnitUtils.ConvertFromInternalUnits(v,UnitTypeId.CubicMeters);
    private static string X(XYZ p)=>FormattableString.Invariant($"{p.X:R},{p.Y:R},{p.Z:R}");
    private static bool Near(double a,double b,double tolerance)=>double.IsFinite(a)&&double.IsFinite(b)&&Math.Abs(a-b)<=tolerance;
    private static bool Near(XYZ a,XYZ b)=>a.DistanceTo(b)<=Ft(0.001);
    [StructLayout(LayoutKind.Sequential)] private struct Info { public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Creation,Access,Written; public uint Volume,SizeHigh,SizeLow,Links,IdHigh,IdLow; }
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool GetFileInformationByHandle(SafeFileHandle file,out Info info);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern uint GetFinalPathNameByHandle(SafeFileHandle file,System.Text.StringBuilder path,uint size,uint flags);
    private static void RequireFinal(SafeFileHandle h,string expected){var b=new System.Text.StringBuilder(32768);var n=GetFinalPathNameByHandle(h,b,(uint)b.Capacity,0);if(n==0||n>=b.Capacity)throw Fail("Final file path not available.");var actual=b.ToString();if(actual.StartsWith(@"\\?\",StringComparison.Ordinal))actual=actual[4..];if(!SamePath(actual,expected))throw Fail("Final native file path differs from exact registration.");}
    private static bool SameInfo(Info a,Info b)=>a.Volume==b.Volume&&a.IdHigh==b.IdHigh&&a.IdLow==b.IdLow&&a.SizeHigh==b.SizeHigh&&a.SizeLow==b.SizeLow&&a.Links==b.Links&&a.Written.dwHighDateTime==b.Written.dwHighDateTime&&a.Written.dwLowDateTime==b.Written.dwLowDateTime;
    private static string FileSeal(string path)
    {
        if(!Path.IsPathFullyQualified(path)||!Path.GetExtension(path).Equals(".rvt",StringComparison.OrdinalIgnoreCase))throw Fail("Require an absolute local RVT file.");
        DocumentLifecycleStore.RequireNoAliases(path);
        using var f=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite);
        if(!GetFileInformationByHandle(f.SafeFileHandle,out var a)||a.Links!=1||(a.Attributes&(uint)FileAttributes.ReparsePoint)!=0)throw Fail("Copy/source file identity unsafe or not readable.");
        RequireFinal(f.SafeFileHandle,path);var sha=Convert.ToHexString(SHA256.HashData(f)).ToLowerInvariant();
        if(!GetFileInformationByHandle(f.SafeFileHandle,out var b)||!SameInfo(a,b))throw Fail("Copy/source file changed during seal."); RequireFinal(f.SafeFileHandle,path); DocumentLifecycleStore.RequireNoAliases(path); using var fresh=File.OpenHandle(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite); RequireFinal(fresh,path); if(!GetFileInformationByHandle(fresh,out var current)||!SameInfo(a,current))throw Fail("Copy/source path identity changed during seal.");
        return $"{a.Volume:x8}:{a.IdHigh:x8}{a.IdLow:x8}|{sha}";
    }
    private static string PathText(JsonElement j,string field){var p=DocumentLifecycleRules.Text(j,field);if(!Path.IsPathFullyQualified(p)||p.StartsWith("\\\\",StringComparison.Ordinal))throw Fail("Exact local absolute path required.");return Path.GetFullPath(p);}
    private static string IdPart(string seal)=>seal.Split('|')[0];
    private static string HashPart(string seal)=>seal.Split('|')[1];
    private static long Id(JsonElement j,string field)=>DocumentLifecycleRules.Integer(j,field);
    private static string T(JsonElement j,string field)=>DocumentLifecycleRules.Text(j,field);
    private static bool SamePath(string a,string b)=>string.Equals(a,b,StringComparison.OrdinalIgnoreCase);
    private sealed record Configuration(string CopyPath,string SourcePath,string CopyFileSeal,string SourceFileSeal,long WallId,long NeighborId,int End,long[] WitnessIds,JsonElement Separator,JsonElement Room,int ExpectedRooms);
    private static Configuration Register(Document doc,JsonElement req,string identity,long rev)
    {
        DocumentLifecycleRules.Exact(req,"registrationSha256","documentIdentity","expectedRevision","modelPath","wallId","endIndex");
        string regHash=DocumentLifecycleRules.Hash(T(req,"registrationSha256"));
        string local=Path.Combine(RuntimeFiles.DirectoryPath,"wall-end-probe-registration.json");
        var r=DocumentLifecycleStore.ReadJson(local,regHash,32768);
        DocumentLifecycleRules.Exact(r,"schemaVersion","copyPath","sourcePath","copySha256","sourceSha256","documentIdentity","expectedRevision","wallId","wallUniqueId","endIndex","neighborId","neighborUniqueId","expectedStartMm","expectedEndMm","witnessWallIds","expectedRooms","separator","room");
        if(Id(r,"schemaVersion")!=1||T(req,"documentIdentity")!=identity||T(r,"documentIdentity")!=identity||Id(req,"expectedRevision")!=rev||Id(r,"expectedRevision")!=rev||Id(r,"wallId")!=Id(req,"wallId")||Id(r,"endIndex")!=Id(req,"endIndex")||Id(r,"endIndex")>1)throw Fail("Trusted registration/document/unique end pin mismatch.");
        var copy=PathText(r,"copyPath");var source=PathText(r,"sourcePath");
        if(SamePath(copy,source)||!SamePath(copy,PathText(req,"modelPath"))||!SamePath(copy,Path.GetFullPath(doc.PathName))||doc.IsModified||doc.IsModifiable||doc.IsReadOnly||doc.IsFamilyDocument||doc.IsLinked||doc.IsWorkshared)throw Fail("Require an idle saved distinct isolated ordinary project copy.");
        var fileSeal=FileSeal(copy);var sourceSeal=FileSeal(source);
        if(IdPart(fileSeal)==IdPart(sourceSeal)||HashPart(fileSeal)!=DocumentLifecycleRules.Hash(T(r,"copySha256"))||HashPart(sourceSeal)!=DocumentLifecycleRules.Hash(T(r,"sourceSha256")))throw Fail("Isolated copy is not distinct or saved file digest differs from trusted registration.");
        var w=doc.GetElement(new ElementId(Id(r,"wallId"))) as Wall;var n=doc.GetElement(new ElementId(Id(r,"neighborId"))) as Wall;
        if(w is null||n is null||w.Id==n.Id||w.UniqueId!=T(r,"wallUniqueId")||n.UniqueId!=T(r,"neighborUniqueId"))throw Fail("Reviewed native wall UIDs mismatch.");
        XYZ RequestedPoint(string field){var a=r.GetProperty(field).EnumerateArray().Select(x=>x.GetDouble()).ToArray();if(a.Length!=3||a.Any(x=>!double.IsFinite(x)))throw Fail("Reviewed native straight axis requires exactly three finite mm coordinates.");return new XYZ(Ft(a[0]),Ft(a[1]),Ft(a[2]));}
        if(w.Location is not LocationCurve{Curve:Line {IsBound:true} axis}||!Near(axis.GetEndPoint(0),RequestedPoint("expectedStartMm"))||!Near(axis.GetEndPoint(1),RequestedPoint("expectedEndMm")))throw Fail("Native original endpoint geometry differs from local trusted review.");
        var ids=r.GetProperty("witnessWallIds").EnumerateArray().Select(v=>v.GetInt64()).ToArray();
        if(ids.Length<2||ids.Length>64||ids.Any(i=>i<=0)||ids.Distinct().Count()!=ids.Length||!ids.Contains(w.Id.Value)||!ids.Contains(n.Id.Value))throw Fail("Explicit unique reviewed native wall witness inventory required.");
        var sep=r.GetProperty("separator");var room=r.GetProperty("room");RoomCreationReadbackRules.ValidateProbePlan([sep,room],PlanExecutionRules.Atomic,true);
        if(Id(room,"levelId")!=w.LevelId.Value||n.LevelId!=w.LevelId||Id(r,"expectedRooms")<1||Id(r,"expectedRooms")>256)throw Fail("Reviewed wall/room level or Room inventory mismatch.");
        // One-time local hash claim; no remote/browser-provided file path or permission may substitute.
        var claim=Path.Combine(RuntimeFiles.DirectoryPath,"wall-end-probe-consumed-"+regHash+".json");
        DocumentLifecycleStore.RequireNoAliases(RuntimeFiles.DirectoryPath);
        using(var f=new FileStream(claim,FileMode.CreateNew,FileAccess.Write,FileShare.None)){var b=JsonSerializer.SerializeToUtf8Bytes(new{registrationSha256=regHash,consumedUtc=DateTime.UtcNow});f.Write(b);f.Flush(true);}
        return new(copy,source,fileSeal,sourceSeal,w.Id.Value,n.Id.Value,(int)Id(r,"endIndex"),ids,sep.Clone(),room.Clone(),(int)Id(r,"expectedRooms"));
    }
    private static Wall WallAt(Document d,long id)=>d.GetElement(new ElementId(id)) is Wall w&&w.WallType.Kind==WallKind.Basic&&!w.IsStackedWall&&!w.IsStackedWallMember&&w.Location is LocationCurve {Curve:Line {IsBound:true}}?w:throw Fail("Only native Basic nonstacked straight walls are eligible.");
    private sealed record Body(Solid Frozen,double Volume,double Area,long Material,string Seal,long[] Ends0,long[] Ends1,bool Flag0,bool Flag1);
    private static long[] EndMembers(Wall w,int end)=>((LocationCurve)w.Location).get_ElementsAtJoin(end).Cast<Element>().Select(e=>e.Id.Value).Order().ToArray();
    private static string Parameters(Element e)=>JsonSerializer.Serialize(e.Parameters.Cast<Parameter>().Select(p=>new {id=p.Id.Value,p.StorageType,p.HasValue,value=p.HasValue?p.StorageType switch {StorageType.Double=>p.AsDouble().ToString("R",System.Globalization.CultureInfo.InvariantCulture),StorageType.Integer=>p.AsInteger().ToString(System.Globalization.CultureInfo.InvariantCulture),StorageType.String=>p.AsString(),StorageType.ElementId=>p.AsElementId().Value.ToString(System.Globalization.CultureInfo.InvariantCulture),_=>null}:null}).OrderBy(p=>p.id));
    private static string Seal(Wall w)
    {
        var loc=(Line)((LocationCurve)w.Location).Curve;var bbox=w.get_BoundingBox(null)??throw Fail("Native wall bounds unavailable.");
        return JsonSerializer.Serialize(new {w.UniqueId,type=w.GetTypeId().Value,level=w.LevelId.Value,option=w.DesignOption?.Id.Value,phase=w.CreatedPhaseId.Value,demolished=w.DemolishedPhaseId.Value,w.Flipped,w.Pinned,axis0=X(loc.GetEndPoint(0)),axis1=X(loc.GetEndPoint(1)),bounds0=X(bbox.Min),bounds1=X(bbox.Max),parameters=Parameters(w),geometryJoin=JoinGeometryUtils.GetJoinedElements(w.Document,w).Select(id=>new {id=id.Value,cutting=JoinGeometryUtils.IsCuttingElementInJoin(w.Document,w,w.Document.GetElement(id)??throw Fail("Native joined element missing."))}).OrderBy(x=>x.id).ToArray(),inserts=w.FindInserts(true,true,true,true).Select(id=>id.Value).Order().ToArray(),dependents=w.GetDependentElements(null).Select(id=>id.Value).Order().ToArray()});
    }
    private static Body ReadBody(Wall w)
    {
        var materials=w.GetMaterialIds(false).Select(i=>i.Value).Distinct().ToArray();
        if(materials.Length!=1||materials[0]<=0||w.Document.GetElement(new ElementId(materials[0])) is not Material||w.GetMaterialIds(true).Count!=0)throw Fail($"Single explicit unpainted material unknown for wall {w.Id.Value}.");
        using var opts=new Options{DetailLevel=ViewDetailLevel.Fine,IncludeNonVisibleObjects=false,ComputeReferences=false};
        using var geo=w.get_Geometry(opts)??throw Fail("No native wall geometry.");
        var solids=geo.Cast<GeometryObject>().OfType<Solid>().Where(s=>s.Faces.Size>0&&s.Volume>0).ToArray();
        if(solids.Length!=1||geo.Cast<GeometryObject>().Any(g=>g is not Solid||g is Solid s&&s.Faces.Size>0&&s.Volume<=0))throw Fail("Require one complete positive analytic solid and no unknown mesh/instance.");
        var native=solids[0];var faceMaterials=native.Faces.Cast<Face>().Select(f=>f.MaterialElementId.Value).Distinct().ToArray();
        if(faceMaterials.Length!=1||faceMaterials[0]!=materials[0]||native.Faces.Cast<Face>().Any(f=>f is not PlanarFace)||native.Edges.Cast<Edge>().Any(e=>e.AsCurve() is not Line))throw Fail("Wall analytic surface/material boundary is not proven.");
        var copy=SolidUtils.CreateTransformed(native,Transform.Identity);
        try{return new(copy,M3(copy.Volume),M2(copy.SurfaceArea),materials[0],Seal(w),EndMembers(w,0),EndMembers(w,1),WallUtils.IsWallJoinAllowedAtEnd(w,0),WallUtils.IsWallJoinAllowedAtEnd(w,1));}
        catch{copy.Dispose();throw;}
    }
    private static object Compare(long id,Body before,Body after)
    {
        using var intersect=BooleanOperationsUtils.ExecuteBooleanOperation(before.Frozen,after.Frozen,BooleanOperationsType.Intersect);
        using var d1=BooleanOperationsUtils.ExecuteBooleanOperation(before.Frozen,after.Frozen,BooleanOperationsType.Difference);
        using var d2=BooleanOperationsUtils.ExecuteBooleanOperation(after.Frozen,before.Frozen,BooleanOperationsType.Difference);
        var i=M3(intersect.Volume);var a=M3(d1.Volume);var b=M3(d2.Volume);
        if(before.Seal!=after.Seal||before.Material!=after.Material||!IsolatedWallEndProbeRules.BodyEquivalent(before.Volume,after.Volume,i,a,b,before.Area,after.Area))throw Fail($"Wall {id} changed physical geometry/placement/material/parameters or dependency seal.");
        return new{id,oldVolumeM3=before.Volume,newVolumeM3=after.Volume,intersectionM3=i,oldMinusNewM3=a,newMinusOldM3=b,symmetricDifferenceM3=a+b,oldSurfaceM2=before.Area,newSurfaceM2=after.Area};
    }
    private static Dictionary<long,string> RoomOwnerSeals(Document doc)
    {
        using var collector=new FilteredElementCollector(doc);var rooms=collector.OfCategory(BuiltInCategory.OST_Rooms).WhereElementIsNotElementType().OfType<Room>().ToArray();
        return rooms.ToDictionary(r=>r.Id.Value,r=>{
            string[] Boundary(SpatialElementBoundaryLocation location){using var opt=new SpatialElementBoundaryOptions{SpatialElementBoundaryLocation=location};var loops=r.GetBoundarySegments(opt)??throw Fail("Old Room native owner boundary unavailable.");if(loops.Count==0||loops.Sum(l=>l.Count)>1000)throw Fail("Old Room owner boundary missing/budget exceeded.");return loops.Select(loop=>string.Join(";",loop.Select(seg=>{if(seg.GetCurve() is not Line line||!line.IsBound)throw Fail("Unsupported old Room nonstraight owner boundary.");string p(XYZ x)=>FormattableString.Invariant($"{Math.Round(Mm(x.X),3):F3},{Math.Round(Mm(x.Y),3):F3},{Math.Round(Mm(x.Z),3):F3}");var a=p(line.GetEndPoint(0));var b=p(line.GetEndPoint(1));if(string.CompareOrdinal(a,b)>0)(a,b)=(b,a);return $"{seg.ElementId.Value}|{seg.LinkElementId.Value}|{a}|{b}";}).Order(StringComparer.Ordinal))).Order(StringComparer.Ordinal).ToArray();}
            return JsonSerializer.Serialize(new {r.UniqueId,phase=r.get_Parameter(BuiltInParameter.ROOM_PHASE)?.AsElementId().Value,volumeM3=Math.Round(M3(r.Volume),6),finish=Boundary(SpatialElementBoundaryLocation.Finish),center=Boundary(SpatialElementBoundaryLocation.Center)});
        });
    }
    private static Dictionary<long,string> Inventory(Document doc)
    {
        using var collector=new FilteredElementCollector(doc);var items=collector.WhereElementIsNotElementType().ToElements();
        if(items.Count>100000)throw Fail("Native inventory budget exceeded.");
        return items.ToDictionary(e=>e.Id.Value,e=>JsonSerializer.Serialize(new {e.UniqueId,type=e.GetTypeId().Value,category=e.Category?.Id.Value}));
    }
    private static bool Equal(Dictionary<long,string> a,Dictionary<long,string> b)=>a.Count==b.Count&&a.All(x=>b.TryGetValue(x.Key,out var y)&&y==x.Value);
    internal static object Run(Document doc,JsonElement req,string identity,long revision,Func<long> currentRevision,NativeChangeReceipt recorder,CancellationToken ct)
    {
        var c=Register(doc,req,identity,revision);ct.ThrowIfCancellationRequested();
        var ops=new[]{c.Separator,c.Room};var roomBefore=RoomAreaNativeGuard.Capture(doc,ops)??throw Fail("Old Room seal unavailable.");
        if(roomBefore.Existing.Count!=c.ExpectedRooms||doc.GetWarnings().Count!=0)throw Fail("Reviewed Room count or zero-warning baseline mismatch.");
        var inventory=Inventory(doc);var oldRoomOwners=RoomOwnerSeals(doc);if(oldRoomOwners.Count!=c.ExpectedRooms)throw Fail("Old Room owner boundary inventory mismatch.");var states=new Dictionary<long,Body>();
        try
        {
            foreach(var id in c.WitnessIds){ct.ThrowIfCancellationRequested();states.Add(id,ReadBody(WallAt(doc,id)));}
            var before=states[c.WallId];if(c.End==0?before.Flag0:before.Flag1)throw Fail("Reviewed endpoint was not initially disallowed.");
            var level=(Level)(doc.GetElement(new ElementId(Id(c.Room,"levelId")))??throw Fail("Level missing."));
            var view=(ViewPlan)(doc.GetElement(new ElementId(Id(c.Room,"reviewedViewId")))??throw Fail("View missing."));
            object? result=null;object? rawTopology=null;NativeChangeEvidence? provisionalDelta=null;Exception? problem=null;bool rolledBack=false;long temporaryLine=-1;long sketchId=-1;
            using var group=new TransactionGroup(doc,"Isolated wall end diagnostic (rollback only)");
            if(group.Start()!=TransactionStatus.Started)throw Fail("Cannot start diagnostic group.");
            try
            {
                using var tx=new Transaction(doc,"Temporary wall end + reviewed separator topology");
                if(tx.Start()!=TransactionStatus.Started)throw Fail("Cannot start diagnostic transaction.");
                try
                {
                    var kernel=new UnifiedFailureKernel(FailurePolicyMode.StrictZeroWarnings);tx.SetFailureHandlingOptions(tx.GetFailureHandlingOptions().SetFailuresPreprocessor(kernel).SetClearAfterRollback(true).SetForcedModalHandling(true));
                    var wall=WallAt(doc,c.WallId);WallUtils.AllowWallJoinAtEnd(wall,c.End);doc.Regenerate();ct.ThrowIfCancellationRequested();
                    var p=JsonDefaults.Array(c.Separator,"path").ToArray();XYZ At(JsonElement e)=>new(Ft(PlanRules.Number(e,"xMm")),Ft(PlanRules.Number(e,"yMm")),level.ProjectElevation);
                    var a=At(p[0]);var b=At(p[1]);if(a.DistanceTo(b)<doc.Application.ShortCurveTolerance)throw Fail("Reviewed separator shorter than native tolerance.");
                    var ca=new CurveArray();ca.Append(Line.CreateBound(a,b));var plane=SketchPlane.Create(doc,Plane.CreateByNormalAndOrigin(XYZ.BasisZ,new XYZ(0,0,level.ProjectElevation)));sketchId=plane.Id.Value;
                    var made=doc.Create.NewRoomBoundaryLines(plane,ca,view).Cast<ModelCurve>().ToArray();if(made.Length!=1)throw Fail("Wrong native separator count.");temporaryLine=made[0].Id.Value;doc.Regenerate();
                    var point=new XYZ(Ft(PlanRules.Number(c.Room,"xMm")),Ft(PlanRules.Number(c.Room,"yMm")),level.ProjectElevation);
                    var topology=RoomTopologyReadOnlyService.CaptureRollbackProbe(doc,level,point,c.Room,(c.Separator,OperationReceipt.New(temporaryLine)));
                    rawTopology=topology.Details;if(topology.Code!="room_native_topology_probe")throw topology;
                    ct.ThrowIfCancellationRequested();if(tx.Commit()!=TransactionStatus.Committed||kernel.WarningCount!="0")throw Fail("Temporary native transaction not cleanly committed inside rollback group.");
                    var delta=recorder.Snapshot(currentRevision(),"wall-end-provisional",[temporaryLine],[c.WallId]);provisionalDelta=delta;
                    var nativeAdded=new[]{temporaryLine,sketchId}.Order().ToArray();
                    if(!IsolatedWallEndProbeRules.ReceiptSafe(delta.CaptureComplete,delta.RevisionCoverageComplete,delta.ElementEvidenceComplete,delta.ElementIdsTruncated,delta.EventMetadataTruncated,delta.ObservedEventCount,delta.ObservedAddedElementIds,delta.ObservedModifiedElementIds,delta.ObservedDeletedElementIds,temporaryLine,sketchId,c.WallId,c.NeighborId))throw Fail("Native events show unexpected existing modifications, additions/deletions, or incomplete coverage.");
                    if(doc.GetWarnings().Count!=0)throw Fail("Temporary native warnings exist.");
                    var afterRooms=RoomAreaNativeGuard.Capture(doc,ops)??throw Fail("Post-trial old Room seal unavailable.");if(!Equal(roomBefore.Existing,afterRooms.Existing)||!Equal(oldRoomOwners,RoomOwnerSeals(doc)))throw Fail("Old Room set or exact seal changed.");
                    var afterInv=Inventory(doc);foreach(var id in nativeAdded)afterInv.Remove(id);if(!Equal(inventory,afterInv))throw Fail("Native non-type inventory changed outside declared temporary separator dependencies.");
                    var compare=new List<object>();foreach(var id in c.WitnessIds)
                    {
                        var now=ReadBody(WallAt(doc,id));try{compare.Add(Compare(id,states[id],now));var old=states[id];
                        bool edited=id==c.WallId;bool partner=id==c.NeighborId;
                        if(now.Flag0!=(edited&&c.End==0||old.Flag0)||now.Flag1!=(edited&&c.End==1||old.Flag1))throw Fail("Unexpected endpoint join flag change.");
                        bool Allowed(long[] x,long[] y,long other,bool can)=>IsolatedWallEndProbeRules.MembershipSafe(x,y,other,can);
                        if(!Allowed(old.Ends0,now.Ends0,edited?c.NeighborId:c.WallId,partner||edited&&c.End==0)||!Allowed(old.Ends1,now.Ends1,edited?c.NeighborId:c.WallId,partner||edited&&c.End==1))throw Fail("Unexpected native wall endpoint membership change.");
                        if(edited)compare.Add(new{wallId=id,endIndex=c.End,oldMembers=c.End==0?old.Ends0:old.Ends1,newMembers=c.End==0?now.Ends0:now.Ends1});}
                        finally{now.Frozen.Dispose();}
                    }
                    result=new{nativeScopeVerified=true,existingRoomCount=afterRooms.Existing.Count,nonTypeInventoryCount=inventory.Count,witnesses=compare,nativeChanges=delta,topology=topology.Details};
                }
                finally{if(tx.GetStatus()==TransactionStatus.Started)tx.RollBack();}
            }
            catch(Exception ex){problem=ex;}
            finally{if(group.GetStatus()==TransactionStatus.Started)rolledBack=group.RollBack()==TransactionStatus.RolledBack;}
            if(!rolledBack)throw new BridgeException("wall_end_probe_rollback_unverified","Diagnostic group did not establish rollback; stop and inspect the isolated copy.");
            if(doc.IsModifiable||doc.IsModified||doc.GetWarnings().Count!=0||!Equal(inventory,Inventory(doc))||!Equal(roomBefore.Existing,(RoomAreaNativeGuard.Capture(doc,ops)??throw Fail("Rollback Room seal unavailable.")).Existing)||!Equal(oldRoomOwners,RoomOwnerSeals(doc))||FileSeal(c.CopyPath)!=c.CopyFileSeal||FileSeal(c.SourcePath)!=c.SourceFileSeal)throw new BridgeException("wall_end_probe_rollback_unverified","Diagnostic rollback native/disk baseline mismatch; stop and inspect isolated copy.");
            foreach(var id in c.WitnessIds){var now=ReadBody(WallAt(doc,id));try{_=Compare(id,states[id],now);var old=states[id];if(old.Flag0!=now.Flag0||old.Flag1!=now.Flag1||!old.Ends0.SequenceEqual(now.Ends0)||!old.Ends1.SequenceEqual(now.Ends1))throw Fail("Rollback end join flags/membership differ.");}finally{now.Frozen.Dispose();}}
            return new{rollbackVerified=true,persisted=false,automaticSave=false,engineeringComplianceVerified=false,fullPhysicalFingerprintVerified=false,temporaryDiagnosticOnly=true,limitations="Temporary local diagnostic only. Native analytic comparison covers reviewed wall witnesses plus native observed changes; whole physical fingerprint, full collision check and engineering compliance are not certified. External readback required even after rollback.",diagnosticVerified=problem is null,observations=result,unverifiedTopology=problem is null?null:rawTopology,unverifiedNativeChangeEvidence=problem is null?null:provisionalDelta,rejection=problem?.Message,identity,startRevision=revision,endRevision=currentRevision()};
        }
        finally{foreach(var s in states.Values)s.Frozen.Dispose();}
    }
}
