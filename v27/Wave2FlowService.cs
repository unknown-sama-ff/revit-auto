using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using System.Text.Json;

namespace RevitAutoV27;

// Audit is read only; Probe uses mandatory rollback and its own identity/revision gate.
internal static class Wave2FlowService
{
    private sealed class FailProbe : IFailuresPreprocessor
    {
        public FailureProcessingResult PreprocessFailures(FailuresAccessor a) =>
            a.GetFailureMessages().Count>0 ? FailureProcessingResult.ProceedWithRollBack : FailureProcessingResult.Continue;
    }

    private sealed class ProbeReload : IFamilyLoadOptions
    {
        public bool OnFamilyFound(bool inUse,out bool overwriteParameterValues)
        { overwriteParameterValues=false;return inUse; }
        public bool OnSharedFamilyFound(Family sharedFamily,bool inUse,out FamilySource source,out bool overwriteParameterValues)
        { source=FamilySource.Project;overwriteParameterValues=false;return false; }
    }
    // Only called under the mandatory project rollback group. No RFA is saved.
    private static void TemporaryPreset(Document project,Family family,long[] requested)
    {
        var all=family.GetFamilySymbolIds().SelectMany(id=>new FilteredElementCollector(project)
            .WhereElementIsNotElementType().WherePasses(new FamilyInstanceFilter(project,id)).ToElementIds())
            .Select(id=>id.Value).ToArray();
        if(!family.IsEditable || family.IsInPlace || !Wave2FlowRules.CanProbeExhaustFamily(all,requested))
            throw new InvalidOperationException("Preset probe requires all instances of one editable terminal family.");
        var instances=requested.ToDictionary(id=>id,id=>{
            var f=(FamilyInstance)project.GetElement(new ElementId(id));
            return (f.UniqueId, Host:f.Host?.UniqueId, Type:f.Symbol.Name);
        });
        var edit=project.EditFamily(family);
        try
        {
            var manager=edit.FamilyManager;
            var port=new FilteredElementCollector(edit).OfClass(typeof(ConnectorElement)).Cast<ConnectorElement>().Single();
            if(port.Domain!=Domain.DomainHvac || port.SystemClassification.ToString()!="ExhaustAir" ||
               !port.IsPrimary || manager.get_Parameter("CoordinationPortWidth")==null ||
               manager.get_Parameter("CoordinationPortHeight")==null || manager.get_Parameter("CoordinationOuterDepth")==null)
                throw new InvalidOperationException("Only generated single-port flush exhaust terminals are eligible.");
            using(var change=new Transaction(edit,"Temporary exhaust connector preset"))
            {
                if(change.Start()!=TransactionStatus.Started)throw new InvalidOperationException("Cannot start temporary family edit.");
                change.SetFailureHandlingOptions(change.GetFailureHandlingOptions().SetFailuresPreprocessor(new FailProbe())
                    .SetClearAfterRollback(true).SetForcedModalHandling(true));
                void Set(BuiltInParameter key,int value)
                {
                    var field=port.get_Parameter(key);
                    if(field==null || field.IsReadOnly || !field.Set(value) || field.AsInteger()!=value)
                        throw new InvalidOperationException($"Rejected native connector setting {key}={value}.");
                }
                Set(BuiltInParameter.RBS_DUCT_FLOW_CONFIGURATION_PARAM,(int)DuctFlowConfigurationType.Preset);
                edit.Regenerate();
                Set(BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM,(int)FlowDirectionType.Out);
                edit.Regenerate();
                var q=port.get_Parameter(BuiltInParameter.RBS_DUCT_FLOW_PARAM);
                if(q==null || !manager.CanElementParameterBeAssociated(q))
                    throw new InvalidOperationException("Exhaust connector does not expose bindable flow.");
                var fp=manager.AddParameter(ProbeField,GroupTypeId.Mechanical,q.Definition.GetDataType(),true);
                manager.Set(fp,0.0);
                manager.AssociateElementParameterToFamilyParameter(q,fp);
                if(change.Commit()!=TransactionStatus.Committed) throw new InvalidOperationException("Temporary family edit rejected.");
            }
            var loaded=edit.LoadFamily(project,new ProbeReload());
            foreach(var (id,before) in instances)
            {
                if(project.GetElement(new ElementId(id)) is not FamilyInstance current ||
                    current.UniqueId!=before.UniqueId || current.Host?.UniqueId!=before.Host ||
                    current.Symbol.Name!=before.Type)
                    throw new InvalidOperationException($"Exhaust instance {id} identity, host, or type changed during reload.");
                var native=current.MEPModel.ConnectorManager.Connectors.Cast<Connector>()
                    .Single(x=>x.Domain==Domain.DomainHvac && x.ConnectorType==ConnectorType.End);
                if(native.AssignedDuctFlowConfiguration!=DuctFlowConfigurationType.Preset ||
                    native.AssignedFlowDirection!=FlowDirectionType.Out || current.GetParameters(ProbeField).Count!=1)
                    throw new InvalidOperationException($"Exhaust family reload readback: {id}, loadFamilyResultId={loaded?.Id.Value}, projectFamilyId={current.Symbol.Family.Id.Value}, configuration={native.AssignedDuctFlowConfiguration}, direction={native.AssignedFlowDirection}, boundFields={current.GetParameters(ProbeField).Count}.");
            }
        }
        finally { if(!edit.Close(false)) throw new InvalidOperationException("Temporary family edit not closed."); }
    }
    private const string ProbeField="RevitAuto_TemporaryExhaustDemand";

    // Temporary native calculation, not a read-only query. Never assimilate the outer group.
    internal static object Probe(Document doc,JsonElement request,CancellationToken token)
    {
        var identity=RevitCommandRouter.Identity(doc);
        var revision=RevitCommandRouter.Revision(doc);
        if(doc.IsFamilyDocument || doc.IsLinked || doc.IsReadOnly || doc.IsModifiable ||
           RevitCommandRouter.HasPendingPlans() || DocumentLifecycleService.LeaseActive ||
           DocumentLifecycleService.ExitPosted || DocumentLifecycleService.ShuttingDown ||
           ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination" ||
           JsonDefaults.String(request,"documentIdentity")!=identity || JsonDefaults.Int64(request,"expectedRevision")!=revision)
            throw new InvalidOperationException("Airflow probe requires an idle pinned coordination project.");
        static void Exact(JsonElement obj,params string[] keys)
        {
            var names=obj.EnumerateObject().Select(x=>x.Name).ToArray();
            if(names.Length!=keys.Length || !keys.All(names.Contains)) throw new ArgumentException("Invalid probe keys.");
        }
        Exact(request,"documentIdentity","expectedRevision","rollbackOnly","terminals","ductIds");
        var inputs=request.GetProperty("terminals").EnumerateArray().Take(33).Select(t=>{
            Exact(t,"elementId","hostId","m3s","source");
            return new Wave2FlowRules.Input(t.GetProperty("elementId").GetInt64(),t.GetProperty("hostId").GetInt64(),
                t.GetProperty("m3s").GetDouble(),t.GetProperty("source").GetString()??"");
        }).ToArray();
        var ids=request.GetProperty("ductIds").EnumerateArray().Take(501).Select(x=>x.GetInt64()).ToArray();
        Wave2FlowRules.ValidateProbe(request.GetProperty("rollbackOnly").GetBoolean(),inputs,ids);
        Connector Port(Wave2FlowRules.Input t)
        {
            if(doc.GetElement(new ElementId(t.ElementId)) is not FamilyInstance f ||
               f.Category?.Id.Value!=(long)BuiltInCategory.OST_DuctTerminal)
                throw new ArgumentException("Not a duct terminal.");
            var p=f.MEPModel.ConnectorManager.Connectors.Cast<Connector>().Single(x=>x.Domain==Domain.DomainHvac && x.ConnectorType==ConnectorType.End);
            var mate=p.AllRefs.Cast<Connector>().Single(x=>x.Owner is Duct && x.Domain==Domain.DomainHvac &&
                x.ConnectorType is ConnectorType.End or ConnectorType.Curve && x.IsConnectedTo(p) && p.IsConnectedTo(x));
            if(mate.Owner.Id.Value!=t.HostId || p.DuctSystemType is not (DuctSystemType.ExhaustAir or DuctSystemType.SupplyAir))
                throw new ArgumentException("Terminal classification or reciprocal duct attachment mismatch.");
            return p;
        }
        (string Shape, object Data) Capture()
        {
            var terminals=inputs.Select(t=>{
                var p=Port(t);
                return new {input=t,uid=p.Owner.UniqueId,origin=new[]{p.Origin.X,p.Origin.Y,p.Origin.Z},port=ReadFlow(p),configuration=p.AssignedDuctFlowConfiguration.ToString(),
                    direction=p.AssignedFlowDirection.ToString(),systemId=p.MEPSystem?.Id.Value};
            }).ToArray();
            var ducts=ids.Select(id=>{
                var d=doc.GetElement(new ElementId(id)) as Duct ?? throw new ArgumentException("Expected duct.");
                var q=Value(d,BuiltInParameter.RBS_DUCT_FLOW_PARAM); var v=Value(d,BuiltInParameter.RBS_VELOCITY);
                return new {id,systemId=d.MEPSystem?.Id.Value,
                    nativeFlowM3s=q.HasValue ? UnitUtils.ConvertFromInternalUnits(q.Value,UnitTypeId.CubicMetersPerSecond):(double?)null,
                    nativeVelocityMps=v.HasValue ? UnitUtils.ConvertFromInternalUnits(v.Value,UnitTypeId.MetersPerSecond):(double?)null};
            }).ToArray();
            return (JsonSerializer.Serialize(terminals.Select(x=>new {x.uid,x.origin})),new {terminals,ducts});
        }
        var modified=doc.IsModified; var warnings=doc.GetWarnings().Count; var (shape,before)=Capture();
        if(inputs.Any(t=>Port(t).AssignedFlow>1e-9 || Port(t).Flow>1e-9))
            throw new InvalidOperationException("Existing positive flow must not be overridden.");
        object? during=null; string? stopped=null;
        token.ThrowIfCancellationRequested();
        using var group=new TransactionGroup(doc,"临时风量工况复核");
        if(group.Start()!=TransactionStatus.Started) throw new InvalidOperationException("Airflow group unavailable.");
        try
        {
            var converted=inputs.Where(t=>Port(t).DuctSystemType==DuctSystemType.ExhaustAir &&
                Port(t).AssignedDuctFlowConfiguration==DuctFlowConfigurationType.Calculated)
                .GroupBy(t=>((FamilyInstance)Port(t).Owner).Symbol.Family.Id)
                .ToDictionary(g=>g.Key,g=>g.Select(t=>t.ElementId).ToArray());
            foreach(var pair in converted)
            {
                token.ThrowIfCancellationRequested();
                TemporaryPreset(doc,(Family)doc.GetElement(pair.Key),pair.Value);
            }
            using var tx=new Transaction(doc,"临时末端流量");
            if(tx.Start()!=TransactionStatus.Started) throw new InvalidOperationException("Probe unavailable.");
            tx.SetFailureHandlingOptions(tx.GetFailureHandlingOptions().SetFailuresPreprocessor(new FailProbe())
                .SetClearAfterRollback(true).SetForcedModalHandling(true));
            foreach(var t in inputs)
            {
                token.ThrowIfCancellationRequested();
                var p=Port(t);
                if(p.AssignedDuctFlowConfiguration!=DuctFlowConfigurationType.Preset)
                    throw new InvalidOperationException($"Terminal {t.ElementId} requires a preset flow configuration; observed {p.AssignedDuctFlowConfiguration}.");
                var q=UnitUtils.ConvertToInternalUnits(t.M3s,UnitTypeId.CubicMetersPerSecond);
                if(converted.Values.Any(scope=>scope.Contains(t.ElementId)))
                {
                    var field=p.Owner.GetParameters(ProbeField).Single();
                    if(p.AssignedFlowDirection!=FlowDirectionType.Out || field.IsReadOnly || !field.Set(q))
                        throw new InvalidOperationException($"Preset exhaust unavailable on {t.ElementId}.");
                    if(p.MEPSystem is MechanicalSystem system && doc.GetElement(system.GetTypeId()) is MechanicalSystemType mt &&
                       mt.CalculationLevel==SystemCalculationLevel.None)mt.CalculationLevel=SystemCalculationLevel.Flow;
                }
                else p.AssignedFlow=q;
            }
            doc.Regenerate();
            if(tx.Commit()!=TransactionStatus.Committed || doc.GetWarnings().Count!=warnings)
                throw new InvalidOperationException("Airflow probe failed commit or warning gate.");
            if(inputs.Any(t=>Math.Abs(UnitUtils.ConvertFromInternalUnits(Port(t).AssignedFlow,UnitTypeId.CubicMetersPerSecond)-t.M3s)>1e-6))
                throw new InvalidOperationException("Terminal flow did not persist in the temporary transaction.");
            var (postShape,result)=Capture();
            if(postShape!=shape)throw new InvalidOperationException("Terminal identity or port origin changed.");
            during=result;
        }
        catch(Exception ex) when(ex is not (OperationCanceledException or Autodesk.Revit.Exceptions.RegenerationFailedException))
        { stopped=ex.GetType().Name+": "+ex.Message; }
        finally
        {
            if(group.RollBack()!=TransactionStatus.RolledBack) throw new InvalidOperationException("Airflow rollback failed.");
        }
        if(doc.IsModified!=modified || doc.GetWarnings().Count!=warnings || RevitCommandRouter.Identity(doc)!=identity ||
            JsonSerializer.Serialize(before)!=JsonSerializer.Serialize(Capture().Data))
            throw new InvalidOperationException("Airflow restoration mismatch; stop all operations.");
        return NativeReadSnapshot.Freeze(new {identity,revision,afterRevision=RevitCommandRouter.Revision(doc),before,during,
            stopped,rolledBack=true,originalStateVerified=true,saved=false});
    }

    private record Metric(long Id, long? SystemType, double? Area, string? System);
    private record Peer(long Curve, int Port, string? Direction);
    private record Scenario(long ElementId, string CaseId, double M3s, string Source);
    private record PortFlow(long ElementId, int Port, string? Direction, string Domain,
        double? FlowM3s, double? AssignedFlowM3s, double? DemandM3s);
    private static double? ConnectorFlow(Func<double> read) {
        try { return UnitUtils.ConvertFromInternalUnits(read(), UnitTypeId.CubicMetersPerSecond); }
        catch (Autodesk.Revit.Exceptions.InvalidOperationException) { return null; }
    }
    private static PortFlow ReadFlow(Connector p) => new(p.Owner.Id.Value,p.Id,Dir(p),p.Domain.ToString(),
        ConnectorFlow(()=>p.Flow),ConnectorFlow(()=>p.AssignedFlow),ConnectorFlow(()=>p.Demand));
    private static bool Terminal(Element e) => e is FamilyInstance && e.Category?.Id.Value is
        (long)BuiltInCategory.OST_DuctTerminal or (long)BuiltInCategory.OST_Sprinklers or
        (long)BuiltInCategory.OST_PlumbingFixtures or (long)BuiltInCategory.OST_MechanicalEquipment;
    private static Scenario[] Cases(JsonElement request)
    {
        if(request.ValueKind!=JsonValueKind.Object || !request.TryGetProperty("flowScenarios",out var a)) return [];
        if(a.ValueKind!=JsonValueKind.Array || a.GetArrayLength()>6000)
            throw new ArgumentException("flowScenarios must be a bounded array.");
        var seen=new HashSet<(long,string)>(); var cases=new List<Scenario>();
        foreach(var row in a.EnumerateArray())
        {
            var id=row.GetProperty("elementId").GetInt64(); var name=row.GetProperty("caseId").GetString()?.Trim();
            var flow=row.GetProperty("m3s").GetDouble(); var source=row.GetProperty("source").GetString()?.Trim();
            if(id<=0 || name is null || name.Length is <1 or >64 || source is null || source.Length is <1 or >300 ||
               !Wave2FlowRules.Positive(flow) || !seen.Add((id,name.ToUpperInvariant())))
                throw new ArgumentException("Invalid, unsourced or duplicate flow scenario.");
            cases.Add(new(id,name,flow,source));
        }
        return cases.ToArray();
    }
    private static double? Value(Element e, BuiltInParameter p) {
        var v=e.get_Parameter(p); return v is { HasValue:true } ? v.AsDouble() : null;
    }
    private static double? Length(Element e, BuiltInParameter p) => Value(e,p)*0.3048;
    private static Connector[] Ends(MEPCurve c) => c.ConnectorManager.Connectors.Cast<Connector>()
        .Where(x=>x.ConnectorType == ConnectorType.End).ToArray();
    private static string? Dir(Connector c) {
        try { return c.Direction.ToString(); } catch (Autodesk.Revit.Exceptions.InvalidOperationException) { return null; }
    }
    private static IEnumerable<Connector> Peers(Connector c) => c.AllRefs.Cast<Connector>().Where(x=>
        x.ConnectorType == ConnectorType.End && x.Domain == c.Domain && x.Owner.Id != c.Owner.Id &&
        c.IsConnectedTo(x) && x.IsConnectedTo(c));
    private static bool Fitting(Element e) => e is FamilyInstance && e.Category?.Id.Value is
        (long)BuiltInCategory.OST_PipeFitting or (long)BuiltInCategory.OST_DuctFitting;
    private static Dictionary<long,(double value,string source)> Evidence(JsonElement o,string name,string id,string val)
    {
        var d=new Dictionary<long,(double,string)>();
        if(o.ValueKind!=JsonValueKind.Object || !o.TryGetProperty(name,out var a)) return d;
        if(a.ValueKind!=JsonValueKind.Array || a.GetArrayLength()>10000) throw new ArgumentException(name+" must be a bounded array.");
        foreach(var row in a.EnumerateArray())
        {
            long key=row.GetProperty(id).GetInt64(); double v=row.GetProperty(val).GetDouble(); string? source=row.GetProperty("source").GetString()?.Trim();
            if(key<=0 || !Wave2FlowRules.Positive(v) || string.IsNullOrEmpty(source) || source.Length>512 || !d.TryAdd(key,(v,source)))
                throw new ArgumentException("Invalid, unsourced or duplicate "+name+" evidence.");
        }
        return d;
    }

    internal static object Audit(Document doc, JsonElement options, IReadOnlyCollection<long> curveIds)
    {
        if(curveIds.Count>20000) throw new ArgumentException("Curve scope exceeds 20000.");
        var limits=Evidence(options,"velocityLimits","systemTypeId","maxMps");
        var design=Evidence(options,"designFlows","elementId","m3s");
        var cases=Cases(options).ToLookup(c=>c.ElementId);
        var terminalPorts=new Dictionary<(long,int),PortFlow>();
        var scenarioRows=new List<object>();
        var met=new Dictionary<long,Metric>(); var curves=new Dictionary<long,MEPCurve>();
        var rows=new List<object>(); var edges=new List<object>(); var issues=new List<object>();
        foreach(long id in curveIds.Distinct().OrderBy(x=>x))
        {
            try {
                var target=doc.GetElement(new ElementId(id));
                if(target is FamilyInstance equipment && Terminal(equipment)) {
                    if(equipment.MEPModel?.ConnectorManager is not ConnectorManager cm) {
                        issues.Add(new{elementId=id,reason="terminal_has_no_native_connector_manager"}); continue;
                    }
                    foreach(var ep in cm.Connectors.Cast<Connector>().Where(x=>x.ConnectorType==ConnectorType.End &&
                        x.Domain is Domain.DomainHvac or Domain.DomainPiping))
                        terminalPorts.TryAdd((id,ep.Id),ReadFlow(ep));
                    continue;
                }
                if(target is not MEPCurve c || (c is not Duct && c is not Pipe)) {
                    issues.Add(new{elementId=id,reason="not_a_rigid_pipe_or_duct"});continue;
                }
                bool water=c is Pipe; var sys=c.MEPSystem;
                long? st=sys?.GetTypeId().Value;
                var stp=c.get_Parameter(water?BuiltInParameter.RBS_PIPING_SYSTEM_TYPE_PARAM:BuiltInParameter.RBS_DUCT_SYSTEM_TYPE_PARAM);
                if(st is null or <=0 && stp?.AsElementId()?.Value is long candidate && candidate>0) st=candidate;
                var ends=Ends(c); string shape=water?"Round":ends.Select(x=>x.Shape.ToString()).Distinct().Count()==1?ends[0].Shape.ToString():"Unknown";
                double? bore=Length(c,water?BuiltInParameter.RBS_PIPE_INNER_DIAM_PARAM:BuiltInParameter.RBS_CURVE_DIAMETER_PARAM);
                double? w=water?null:Length(c,BuiltInParameter.RBS_CURVE_WIDTH_PARAM), h=water?null:Length(c,BuiltInParameter.RBS_CURVE_HEIGHT_PARAM);
                double? lining=0;
                if(!water) {
                    var ids=InsulationLiningBase.GetLiningIds(doc,c.Id);
                    if(ids.Count==1) lining=(doc.GetElement(ids.First()) as InsulationLiningBase)?.Thickness*0.3048;
                    else if(ids.Count>1) lining=null;
                }
                var area=Wave2FlowRules.Section(shape,w,h,bore,lining);
                var raw=Value(c,water?BuiltInParameter.RBS_PIPE_FLOW_PARAM:BuiltInParameter.RBS_DUCT_FLOW_PARAM);
                double? nativeQ=raw is double q ? UnitUtils.ConvertFromInternalUnits(q,UnitTypeId.CubicMetersPerSecond) : null;
                var runPorts=ends.Select(ReadFlow).ToArray();
                var hasRealSystem=sys is not null && sys.Id.Value>0;
                var positiveConnectedPorts=ends.Zip(runPorts)
                    .Where(x=>x.First.IsConnected && Peers(x.First).Any())
                    .Select(x=>x.Second.FlowM3s).ToArray();
                var (usableNativeQ,flowEvidence)=Wave2FlowRules.NativeDuty(nativeQ,hasRealSystem,positiveConnectedPorts,ends.Length);
                var rawNativeSpeed=Value(c,water?BuiltInParameter.RBS_PIPE_VELOCITY_PARAM:BuiltInParameter.RBS_VELOCITY);
                double? nativeSpeedMps=rawNativeSpeed is double v ? UnitUtils.ConvertFromInternalUnits(v,UnitTypeId.MetersPerSecond) : null;
                var lim=limits.GetValueOrDefault(st??-1);
                var designDuty=design.GetValueOrDefault(id);
                double? limit=Wave2FlowRules.Positive(lim.value)?lim.value:null;
                bool hasApprovedDesign=Wave2FlowRules.Positive(designDuty.value);
                double? flow=hasApprovedDesign?designDuty.value:usableNativeQ;
                var (speed,status)=Wave2FlowRules.Check(flow,area,limit);
                if(!hasApprovedDesign && status=="within_design_limit") status="modeled_flow_within_limit_design_unverified";
                if(!hasApprovedDesign && status=="over_design_limit") status="modeled_flow_over_limit_review";
                foreach(var sc in cases[id]) {
                    var (scenarioSpeed,scenarioStatus)=Wave2FlowRules.Check(sc.M3s,area,limit);
                    scenarioRows.Add(new{elementId=id,sc.CaseId,sc.M3s,sc.Source,areaM2=area,velocityMps=scenarioSpeed,
                        maxVelocityMps=limit,limitSource=lim.source,
                        status=scenarioStatus=="within_design_limit"?"scenario_within_limit_not_design_acceptance":
                               scenarioStatus=="over_design_limit"?"scenario_over_limit_review":scenarioStatus,
                        assumptionOnly=true,designVerified=false});
                }
                curves.Add(id,c); met.Add(id,new(id,st,area,sys?.Name));
                rows.Add(new{elementId=id,kind=water?"pipe":"duct",systemName=sys?.Name,systemId=sys?.Id.Value,systemTypeId=st,
                    shape,widthMm=w*1000,heightMm=h*1000,boreMm=bore*1000,internalLiningMm=lining*1000,
                    areaM2=area,nativeFlowM3s=nativeQ,nativeVelocityMps=nativeSpeedMps,nativeFlowEvidence=flowEvidence,
                    nativePorts=runPorts,flowM3s=flow,flowSource=designDuty.source??(usableNativeQ.HasValue?flowEvidence:null),
                    designVerified=hasApprovedDesign && status=="within_design_limit",
                    velocityMps=speed,maxVelocityMps=limit,limitSource=lim.source,status});
            } catch(Exception e) { issues.Add(new{elementId=id,reason="native_curve_read_failed",error=e.GetType().Name+":"+e.Message}); }
        }
        var seen=new HashSet<(long a,int ap,long b,int bp,long via)>();
        void Edge(Peer a,Peer b,long via) {
            if(a.Curve==b.Curve || !met.TryGetValue(a.Curve,out var ma) || !met.TryGetValue(b.Curve,out var mb)) return;
            var key=a.Curve<b.Curve?(a.Curve,a.Port,b.Curve,b.Port,via):(b.Curve,b.Port,a.Curve,a.Port,via);
            if(!seen.Add(key)) return;
            int direction=Wave2FlowRules.Direction(a.Direction,b.Direction);
            var status=ma.SystemType is null or <=0 || mb.SystemType is null or <=0 ? "unverified_system_type" :
                ma.SystemType!=mb.SystemType ? "mismatched_system_type" : Wave2FlowRules.SizeReview(direction,ma.Area,mb.Area);
            edges.Add(new{curveA=a.Curve,portA=a.Port,directionA=a.Direction,areaA=ma.Area,curveB=b.Curve,portB=b.Port,
                directionB=b.Direction,areaB=mb.Area,viaFittingId=via>0?(long?)via:null,
                upstreamId=direction==0?(long?)null:direction>0?a.Curve:b.Curve,downstreamId=direction==0?(long?)null:direction>0?b.Curve:a.Curve,
                status});
        }
        foreach(var (id,c) in curves) {
            try { foreach(var cp in Ends(c)) {
                var p=new Peer(id,cp.Id,Dir(cp));
                foreach(var next in Peers(cp)) {
                    if(next.Owner is MEPCurve) { Edge(p,new(next.Owner.Id.Value,next.Id,Dir(next)),0);continue;}
                    if(Terminal(next.Owner)) terminalPorts.TryAdd((next.Owner.Id.Value,next.Id),ReadFlow(next));
                    if(!Fitting(next.Owner) || next.Owner is not FamilyInstance fit || fit.MEPModel?.ConnectorManager is not ConnectorManager cm) continue;
                    foreach(var fc in cm.Connectors.Cast<Connector>().Where(x=>x.ConnectorType==ConnectorType.End && x.Domain==cp.Domain && x.Id!=next.Id))
                        foreach(var t in Peers(fc).Where(x=>x.Owner is MEPCurve)) Edge(p,new(t.Owner.Id.Value,t.Id,Dir(t)),fit.Id.Value);
                }
            }} catch(Exception e) {issues.Add(new{elementId=id,reason="native_topology_read_failed",error=e.GetType().Name+":"+e.Message});}
        }
        return new{readOnly=true,requestedCount=curveIds.Distinct().Count(),checkedCount=rows.Count,rows,edges,issues,terminalPorts=terminalPorts.Values.OrderBy(x=>x.ElementId).ThenBy(x=>x.Port),scenarioRows,
            scope="Reciprocal in-scope rigid curves, directly connected or across one native fitting. Direction is never inferred from XYZ. Enlargement is a review flag, not a defect verdict. Missing or zero duty is not evidence of acceptable speed; no pressure-loss or pump-head calculation."};
    }
}
