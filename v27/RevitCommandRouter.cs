using System.Text.Json;
using System.Reflection;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Events;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class RevitCommandRouter
{
    // Document.Equals compares the underlying open Revit document across managed wrappers.
    private static readonly DocumentSessionRegistry<Document> Documents = new((a, b) => a.Equals(b), doc => doc.IsValidObject);
    private static readonly Dictionary<string, ModelPlan> Plans = new(StringComparer.Ordinal);
    private static readonly Dictionary<string, (string Id, string Scope)> ModePins = new(StringComparer.Ordinal);
    private static (string Id, string Scope)? ReadModePin(Document doc, JsonElement parameters, bool required)
    {
        if (!required && !parameters.TryGetProperty("modelingKickoffId", out _) && !parameters.TryGetProperty("modelingScope", out _)) return null;
        var id = JsonDefaults.String(parameters, "modelingKickoffId");
        var scope = JsonDefaults.String(parameters, "modelingScope");
        if (id is null || scope is null || !ModelingModeLocal.Session.IsApproved(id, Identity(doc), scope, DateTime.UtcNow))
            throw new BridgeException("modeling_kickoff_required", "Read context and ask the operator to confirm the modeling mode for this task in chat.");
        return (id, scope);
    }
    internal static bool IsSeismicSymbol(FamilySymbol symbol) =>
        symbol.LookupParameter("RA_SeismicCoordination") is not null ||
        symbol.FamilyName.StartsWith("RA_自建_抗震支吊架",StringComparison.Ordinal);
    private static bool SeismicPlacement(Document doc,JsonElement op) =>
        JsonDefaults.String(op,"operationType")=="create_family_instance" &&
        JsonDefaults.Int64(op,"symbolId") is long id && id>0 &&
        doc.GetElement(new ElementId(id)) is FamilySymbol symbol && IsSeismicSymbol(symbol);
    internal static string Identity(Document doc) => Documents.Get(doc).Id;
    internal static long Revision(Document doc) => Documents.Get(doc).Revision;
    private static readonly Dictionary<string,DocumentChangeJournal> Changes=new(StringComparer.Ordinal);
    private static NativeChangeReceipt? activeReceiptCapture;
    private sealed record AiBatch(string BatchId,string Label,string DocumentIdentity,long Revision,long[] ElementIds,BatchRollbackRules.Stamp[] Stamps,bool Reverted);
    private static readonly List<AiBatch> RecentAiBatches=[];
    private static BatchRollbackRules.Stamp? Stamp(Document doc,long id)
    {
        using var e=doc.GetElement(new ElementId(id));
        return e is { IsValidObject:true } ? new(id,e.UniqueId,e.VersionGuid) : null;
    }
    private static BatchRollbackRules.Stamp[] CurrentStamps(Document doc,IEnumerable<long> ids) =>
        ids.Select(id=>Stamp(doc,id)).OfType<BatchRollbackRules.Stamp>().ToArray();
    private static AiBatch? RecordAiBatch(Document doc,ModelPlan plan,IEnumerable<long> ids,NativeChangeEvidence evidence)
    {
        var reviewed=ids.Distinct().Order().Take(1001).ToArray();
        if(reviewed.Length is 0 or >1000)return null;
        var stamps=CurrentStamps(doc,reviewed);
        var canRollback=evidence.ObservedEventCount>0 && BatchRollbackRules.CanOfferRollback(evidence.CaptureComplete, stamps,
            evidence.ObservedAddedElementIds,evidence.ObservedModifiedElementIds,evidence.ObservedDeletedElementIds)
            && reviewed.Length==stamps.Length;
        var batch=new AiBatch(plan.PlanId,plan.Summary[..Math.Min(120,plan.Summary.Length)],Identity(doc),Revision(doc),reviewed,canRollback?stamps:[],false);
        RecentAiBatches.Add(batch);
        if(RecentAiBatches.Count>40)RecentAiBatches.RemoveAt(0);
        return batch;
    }
    private static object BatchList(Document doc,JsonElement args)
    {
        if(JsonDefaults.String(args,"documentIdentity")!=Identity(doc)||JsonDefaults.Int64(args,"expectedRevision")!=Revision(doc))
            throw new BridgeException("batch_pin_required","Read the exact active document and revision before listing transactions.");
        return new {documentIdentity=Identity(doc),documentRevision=Revision(doc),scope="current-core-session",
            batches=RecentAiBatches.Where(x=>x.DocumentIdentity==Identity(doc)).Reverse().Select(x=>new {
                x.BatchId,x.Label,x.Revision,x.ElementIds,x.Reverted,rollbackEligible=!x.Reverted &&
                BatchRollbackRules.MatchesCurrent(x.Stamps,CurrentStamps(doc,x.Stamps.Select(y=>y.Id)))})};
    }
    internal static string ReadRollbackId(JsonElement op) =>
        JsonDefaults.String(op,"batchId") is { Length:32 } s && s.All(c=>char.IsAsciiHexDigit(c)) &&
        op.EnumerateObject().All(x=>x.Name is "operationType" or "batchId") ? s :
        throw new BridgeException("invalid_batch_id","A rollback must identify an exact batch ID only.");
    private static AiBatch CheckedAiBatch(Document doc,JsonElement op)
    {
        var id=ReadRollbackId(op);
        var row=RecentAiBatches.LastOrDefault(x=>x.BatchId==id&&x.DocumentIdentity==Identity(doc));
        if(row is null || row.Reverted || !BatchRollbackRules.MatchesCurrent(row.Stamps,CurrentStamps(doc,row.Stamps.Select(y=>y.Id))))
            throw new BridgeException("unsafe_batch_rollback","This batch is not a current creation-only batch with intact original elements.");
        return row;
    }
    internal static void ValidateAiBatchRollback(Document doc,JsonElement op){_=CheckedAiBatch(doc,op);}
    internal static OperationReceipt DeleteAiBatch(Document doc,JsonElement op)
    {
        var row=CheckedAiBatch(doc,op);
        var effect=doc.Delete(row.ElementIds.Select(id=>new ElementId(id)).ToArray()).Select(id=>id.Value).ToArray();
        if(!BatchRollbackRules.SafeDeleteEffect(row.Stamps,effect,[],[],true))
            throw new BridgeException("unsafe_batch_cascade","Revit would delete objects beyond the exact owned batch.");
        return new OperationReceipt([],effect.ToList()) { Evidence=new {row.BatchId,row.ElementIds} };
    }
    private static IReadOnlySet<Guid>? ParseAllowedWarningGuids(JsonElement parameters)
    {
        if (parameters.ValueKind != JsonValueKind.Object ||
            !parameters.TryGetProperty("allowedWarningGuids", out var arr) ||
            arr.ValueKind != JsonValueKind.Array)
            return null;
        var set = new HashSet<Guid>();
        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String || !Guid.TryParse(item.GetString(), out var guid))
                throw new BridgeException("invalid_allowed_warning_guids", "allowedWarningGuids must be an array of valid FailureDefinitionId GUID strings.");
            set.Add(guid);
        }
        return set.Count > 0 ? set : null;
    }

    private static bool IsSpecializedDeletingOperation(string? opType) => opType is
        "rollback_ai_batch" or "split_multilayer_wall" or "split_multilayer_floor" or
        "purge_unused" or "purge_unused_types" or "clear_clash_markers" or "bim_purge_unused" or
        "bim_delete_views" or "delete_workset" or "replace_wall_device" or "connect_adaptive_duct_junction" or
        "break_mep_curve" or "insert_inline_accessory" or "merge_collinear_mep" or "remove_workset" or
        "ungroup_elements" or "unjoin_geometry" or "delete_sheet" or "delete_view";

    private static long[] ExtractReferencedElementIds(IEnumerable<JsonElement> operations)
    {
        var ids = new HashSet<long>();
        void CollectFrom(JsonElement el)
        {
            if (el.ValueKind != JsonValueKind.Object) return;
            foreach (var prop in el.EnumerateObject())
            {
                if (prop.Value.ValueKind == JsonValueKind.Number && prop.Value.TryGetInt64(out var id) && id > 0 &&
                    (prop.Name.EndsWith("Id", StringComparison.Ordinal) || prop.Name.Equals("id", StringComparison.Ordinal)))
                    ids.Add(id);
                else if (prop.Value.ValueKind == JsonValueKind.Array && prop.Name.EndsWith("Ids", StringComparison.Ordinal))
                {
                    foreach (var item in prop.Value.EnumerateArray())
                        if (item.ValueKind == JsonValueKind.Number && item.TryGetInt64(out var itemId) && itemId > 0)
                            ids.Add(itemId);
                }
            }
        }
        foreach (var op in operations) CollectFrom(op);
        return ids.ToArray();
    }

    // ExternalEvent uses one UI command queue. Keep this capture scoped to one execution,
    // and dispose it on every success/failure; it must not follow subsequent manual edits.
    private sealed class ReceiptCaptureScope : IDisposable
    {
        public NativeChangeReceipt Recorder { get; }
        public ReceiptCaptureScope(Document doc, IEnumerable<long>? priorityTargetIds = null)
        {
            if (activeReceiptCapture is not null) throw new BridgeException("write_capture_busy", "Another native execution evidence capture is active.");
            Recorder = new NativeChangeReceipt(Identity(doc), Revision(doc));
            Recorder.LoadDeletionBaseline(NativeDeletionEvidence.Capture(doc, priorityTargetIds));
            activeReceiptCapture = Recorder;
        }
        public void Dispose()
        {
            if (ReferenceEquals(activeReceiptCapture, Recorder)) activeReceiptCapture = null;
        }
    }

    private static CommandResult RunIsolatedWallEndProbe(UIApplication app,JsonElement parameters,CancellationToken cancellation)
    {
        var doc=Active(app);if(HasPendingPlans())throw new BridgeException("wall_end_probe_pending_plan","Cancel or resolve pending plans before isolated diagnostic.");
        using var capture=new ReceiptCaptureScope(doc);
        return CommandResult.Success(IsolatedWallEndProbe.Run(doc,parameters,Identity(doc),Revision(doc),()=>Revision(doc),capture.Recorder,cancellation)).PrepareBounded();
    }
    internal static void Changed(DocumentChangedEventArgs args)
    {
        var doc=args.GetDocument();Documents.Changed(doc);var id=Identity(doc);
        if(!Changes.TryGetValue(id,out var journal))Changes[id]=journal=new DocumentChangeJournal();
        var added=args.GetAddedElementIds().Select(e=>e.Value).ToArray();
        var modified=args.GetModifiedElementIds().Select(e=>e.Value).ToArray();
        var deleted=args.GetDeletedElementIds().Select(e=>e.Value).ToArray();
        activeReceiptCapture?.Record(id,Revision(doc),args.Operation.ToString(),args.GetTransactionNames(),added,modified,deleted);
        journal.Record(Revision(doc),args.Operation.ToString(),args.GetTransactionNames(),added,modified,deleted);
        Log.Write($"Document change session={id}; revision={Revision(doc)}; operation={args.Operation}; transactions={string.Join("|",args.GetTransactionNames())}; added={added.Length}; modified={modified.Length}; deleted={deleted.Length}");
    }
    internal static DocumentChangeHistory ChangeDetails(Document doc,long sinceRevision,int limit=40)
        => (Changes.TryGetValue(Identity(doc),out var journal)?journal:new DocumentChangeJournal()).Since(sinceRevision,Revision(doc),limit);
    private static bool IsBatch4ArchitectureOperation(JsonElement op) => JsonDefaults.String(op, "operationType") is
        ArchitectureFinishAndSiteRules.RoomFinishes or ArchitectureFinishAndSiteRules.SplitWall or
        ArchitectureFinishAndSiteRules.SplitFloor or ArchitectureFinishAndSiteRules.Excavate or LegendGenerationRules.Operation;
    private static CommandResult StalePlan(ModelPlan plan,Document doc) => CommandResult.Failure("stale_plan","The project changed after preview; read the transaction history and create a new reviewed plan.",new {planId=plan.PlanId,previewDocumentIdentity=plan.DocumentIdentity,currentDocumentIdentity=Identity(doc),previewRevision=plan.DocumentRevision,currentRevision=Revision(doc),documentChanged=plan.DocumentIdentity!=Identity(doc),history=plan.DocumentIdentity==Identity(doc)&&plan.DocumentRevision<=Revision(doc)?ChangeDetails(doc,plan.DocumentRevision):null});
    internal static void Closed(bool succeeded) => Documents.Closed(succeeded);
    internal static bool HasPendingPlans()
    {
        foreach (var plan in Plans.Values.Where(plan => plan.Status == "pending" && plan.ExpiresAtUtc < DateTime.UtcNow))
            plan.Status = "expired";
        return Plans.Values.Any(plan => plan.Status is "pending" or "executing");
    }
    private static bool HasLoadedCapability(string feature) =>
        RevitVersionCompatRules.Build.Allows(feature, NativeCapabilities.Value);

    private static readonly Lazy<RevitVersionCompatRules.Probes> NativeCapabilities = new(() =>
    {
        // Probe the overload used by this build, not just a similarly named method on another SDK.
        var rebar = typeof(Autodesk.Revit.DB.Structure.Rebar);
        var style = typeof(Autodesk.Revit.DB.Structure.RebarStyle);
        var bar = typeof(Autodesk.Revit.DB.Structure.RebarBarType);
#if REVIT2025
        var hook = typeof(Autodesk.Revit.DB.Structure.RebarHookType);
        var orientation = typeof(Autodesk.Revit.DB.Structure.RebarHookOrientation);
        var hooks = rebar.GetMethod("CreateFromCurves", new[] { typeof(Document), style, bar, hook, hook,
            typeof(Element), typeof(XYZ), typeof(IList<Curve>), orientation, orientation, typeof(bool), typeof(bool) }) is not null;
        const bool terminations = false;
#else
        const bool hooks = false;
        var terms = rebar.Assembly.GetType("Autodesk.Revit.DB.Structure.BarTerminationsData");
        var terminations = terms?.GetConstructor(new[] { typeof(Document) }) is not null &&
            rebar.GetMethod("CreateFromCurves", new[] { typeof(Document), style, bar, typeof(Element),
                typeof(XYZ), typeof(IList<Curve>), terms, typeof(bool), typeof(bool) }) is not null;
#endif
        return new RevitVersionCompatRules.Probes(
            typeof(Document).GetMethod("IsInEditMode", Type.EmptyTypes)?.ReturnType == typeof(bool),
            typeof(Toposolid).GetMethod("CanBeExcavatedBy", new[] { typeof(ElementId) })?.ReturnType == typeof(bool),
            typeof(Toposolid).GetMethod("ExcavateBy", new[] { typeof(ElementId) }) is not null,
            hooks, terminations, App.DialogHandlerConnected,
            typeof(Autodesk.Revit.UI.Events.DialogBoxShowingEventArgs).GetMethod("OverrideResult", new[] { typeof(int) }) is not null);
    });

    private static volatile string? cachedRevitVersion;
    private static volatile string? cachedRevitBuild;
    private static Func<CommandQueueTelemetry>? queueTelemetryProvider;
    private static volatile object? hostUnloadStats;

    internal static void CacheHostApplicationInfo(string? version, string? build)
    {
        if (!string.IsNullOrWhiteSpace(version)) cachedRevitVersion = version;
        if (!string.IsNullOrWhiteSpace(build)) cachedRevitBuild = build;
    }

    internal static void AttachQueueTelemetry(Func<CommandQueueTelemetry>? provider) =>
        queueTelemetryProvider = provider;

    internal static void SetHostUnloadStats(int reloadCount, int survivingOldAlcs, bool? lastUnloadCollected) =>
        hostUnloadStats = new { reloadCount, survivingOldAlcs, lastUnloadCollected };

    internal static void ResetSessionState()
    {
        Documents.Clear();
        Plans.Clear();
        ModePins.Clear();
        Changes.Clear();
        RecentAiBatches.Clear();
        activeReceiptCapture = null;
        queueTelemetryProvider = null;
    }

    internal static bool TryBuildBridgeInfoFast(CommandQueueTelemetry telemetry, out CommandResult result)
    {
        var ver = cachedRevitVersion;
        var bld = cachedRevitBuild;
        if (string.IsNullOrWhiteSpace(ver) || string.IsNullOrWhiteSpace(bld))
        {
            result = default!;
            return false;
        }
        result = BuildBridgeInfoResult(ver, bld, telemetry);
        return true;
    }

    private static CommandResult BuildBridgeInfoResult(string revitVersion, string revitBuild, CommandQueueTelemetry? telemetry)
    {
        var lastModal = ModalDialogPolicyService.LastLeftOpen();
        var blockingModal = ProductionBoundaryRules.ClassifyBlockingModal(
            telemetry?.UiThreadBusy ?? false,
            telemetry?.ActiveCommandStartedUtc,
            lastModal.TimestampUtc,
            lastModal.DialogId,
            lastModal.Rule);
        var activeFeatures = RevitFeatureCatalog.ResolveFeatures(HasLoadedCapability);
        var activeFeatureSet = new HashSet<string>(activeFeatures, StringComparer.Ordinal);
        return CommandResult.Success(new
        {
            protocol = "revit-auto-2027-v2",
            version = StatusViewModel.ParseBuildVersion(typeof(App).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion, "0.0.0").Version,
            informationalVersion = typeof(App).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion,
            moduleVersionId = typeof(App).Module.ModuleVersionId.ToString(),
            features = activeFeatures,
            capabilityGroups = RevitFeatureCatalog.SummarizeBundles(activeFeatureSet),
            planLifetimeMinutes = RuntimeFiles.ReadSettings().PlanLifetimeMinutes,
            connectorInspectionPolicy = "capability-aware-v2",
            documentIdentityPolicy = "native-session-equality",
            confirmationMode = "chat",
            requiresRevitConfirmation = false,
            revitVersion,
            revitBuild,
            pid = Environment.ProcessId,
            targetId = TcpCommandServer.Identity.TargetId,
            processStartUtc = TcpCommandServer.Identity.ProcessStartUtc,
            runtimeHealth = new
            {
                schemaVersion = 1,
                readOnly = true,
                scope = "current-core-completed-authenticated-commands",
                loadedVersion = typeof(App).Assembly.GetName().Version?.ToString(),
                hotReloadHostAvailable = HotReloadPreference.HostAvailable,
                hotReloadReady = HotReloadPreference.HostAvailable && HotReloadPreference.Read(RuntimeFiles.DirectoryPath),
                hotReloadUnload = hostUnloadStats,
                uiThreadBusy = telemetry?.UiThreadBusy ?? false,
                activeCommandMethod = telemetry?.ActiveCommandMethod,
                activeCommandElapsedMs = telemetry?.ActiveCommandElapsedMs,
                queuedCommandCount = telemetry?.QueuedCommandCount ?? 0,
                suspectedModalDialogBlock = blockingModal.SuspectedModalDialogBlock,
                blockingModalDialogId = blockingModal.DialogId,
                blockingModalDialogRule = blockingModal.Rule,
                bridge = TcpCommandServer.Health.Snapshot(),
                transport = App.BridgePipeName is not null ? "named_pipe+tcp" : "tcp",
                pipeName = App.BridgePipeName,
                modalDialogPolicy = ModalDialogPolicyService.Snapshot()
            }
        });
    }

    internal static void DispatchQueued(UIApplication app, QueuedCommand item)
    {
        var envelope = item.Envelope;
        item.Completion.TrySetResult(Dispatch(app, envelope.Method, envelope.Params, item.Cancellation));
    }

    public static CommandResult Dispatch(UIApplication app, string method, JsonElement parameters, CancellationToken cancellation)
    {
        try
        {
            if (!DocumentLifecycleService.Allows(method))
                throw new BridgeException("lifecycle_busy", "A local test-copy lifecycle lease rejects this command.");
            if (method is "revit.view.navigate" or "revit.view.selection_filter" or "revit.export.families" or "revit.parameter_table.resolve" or "revit.parameter_table.export" or "revit.structural.end_contact" or "revit.model.outliers" or "revit.search" or "revit.inspect" or "revit.geometry.inspect" or "revit.geometry.support_top_faces" or "revit.type.resolve" or "revit.view.get" or "revit.drawing.source" or "revit.room.get" or "revit.room.topology" or "revit.audit.run" or "revit.element.storage_schemas" or "revit.document.version_diff" or "revit.material.quantities" or "revit.links.list" or "revit.links.elements" or "revit.links.cad_geometry" or "revit.export.ifc" or "revit.export.pdf" or "revit.export.dwg" or "revit.export.nwc" or "revit.schedule.data" or "revit.mep.disconnects" or "revit.structural.analytical_audit" or "revit.mep.system_balance" or "revit.cad.trace_index" or "revit.boq.extract")
            {
                if ((method is "revit.view.navigate" or "revit.export.families") &&
                    JsonDefaults.String(parameters, "documentIdentity") is null)
                    throw new BridgeException("invalid_document_read_pin", "Supply the reviewed active document identity.");
                if (method == "revit.drawing.source" && (string.IsNullOrWhiteSpace(JsonDefaults.String(parameters, "documentIdentity")) || JsonDefaults.Int64(parameters, "expectedRevision") is not >= 0))
                    throw new BridgeException("invalid_document_read_pin", "Drawing source reads require an exact document and revision pin.");
                var readDocument = Active(app);
                DocumentReadPinRules.Validate(parameters, Identity(readDocument), Revision(readDocument));
            }
            if (LifecycleQueuePolicy.IsLifecycle(method))
                return CommandResult.Success(DocumentLifecycleService.Dispatch(app, method, parameters, cancellation)).PrepareBounded();
            return method switch
            {
                "revit.coordination.route_preflight" => CommandResult.Success(CoordinationRoutingRules.Preview(parameters, ModelingModePreference.Read(RuntimeFiles.DirectoryPath))).PrepareBounded(),
                "revit.bridge.info" => BuildBridgeInfoResult(app.Application.VersionNumber, app.Application.VersionBuild, queueTelemetryProvider?.Invoke()),
                "revit.api.help" => CommandResult.Success(ApiHelpService.Read(app, parameters)).PrepareBounded(),
                "revit.modeling.kickoff.request" => CommandResult.Success(ModelingKickoffService.Request(app, parameters)),
                "revit.modeling.kickoff.status" => CommandResult.Success(ModelingKickoffService.Status(app, parameters)),
                "revit.context.get" => CommandResult.Success(RevitQueryService.Context(app)),
                "revit.structural.end_contact" => CommandResult.Success(StructuralEndpointService.Read(Active(app), parameters)).PrepareBounded(),
                "revit.model.outliers" => CommandResult.Success(ModelOutlierService.Read(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.family.text_notes" => CommandResult.Success(FamilyTextService.Get(app, parameters, cancellation)),
                "revit.family.inspect_geometry" => CommandResult.Success(FamilyDatumService.InspectGeometry(Active(app), parameters)).PrepareBounded(),
                "revit.family.move_elements" => CommandResult.Success(FamilyDatumService.MoveElements(Active(app), parameters)).PrepareBounded(),
                "revit.search" => CommandResult.Success(RevitQueryService.Search(app, parameters, cancellation)),
                "revit.document.batch" => CommandResult.Success(DocumentBatchService.Run(app, parameters, cancellation)).PrepareBounded(),
                "revit.export.mesh_json" => CommandResult.Success(HorizunInspiredOpsService.ExportMeshJson(app, parameters)).PrepareBounded(),
                "revit.family.inspect" => CommandResult.Success(FamilyEditService.Inspect(app, parameters)).PrepareBounded(),
                "revit.federation.audit" => CommandResult.Success(FederationAndCoordService.AuditFederation(app, parameters)).PrepareBounded(),
                "revit.audit.support_access" => CommandResult.Success(FederationAndCoordService.AuditSupportAndAccess(app, parameters)).PrepareBounded(),
                "revit.rebar.audit" => CommandResult.Success(RebarAuditService.Audit(app, parameters)).PrepareBounded(),
                "revit.point_cloud.sample" => CommandResult.Success(PointCloudReadService.Sample(app, parameters)).PrepareBounded(),
                "revit.selection.validate_ids" => CommandResult.Success(WorksharedAndValidateService.ValidateIds(app, parameters)).PrepareBounded(),
                "revit.workshared.relinquish" => CommandResult.Success(WorksharedAndValidateService.RelinquishBorrowed(app, parameters)).PrepareBounded(),
                "revit.type.resolve" => CommandResult.Success(TypeService.Resolve(app,parameters)),
                "revit.view.export_image" => CommandResult.Success(ViewEvidenceService.ExportImage(app,parameters)),
                "revit.view.inspect_region" => CommandResult.Success(ViewRegionInspectService.Inspect(Active(app), parameters)),
                "revit.view.export_images" => CommandResult.Success(ViewEvidenceService.ExportImages(app,parameters,cancellation)),
                "revit.view.navigate" => CommandResult.Success(BimVisualOperations.NavigateView(app.ActiveUIDocument!, parameters)).PrepareBounded(),
                "revit.view.selection_filter" => CommandResult.Success(BimVisualOperations.GetSelectionFilter(Active(app), parameters)).PrepareBounded(),
                "revit.parameter_table.resolve" => CommandResult.Success(BimParameterOperations.ResolveTable(Active(app), parameters)).PrepareBounded(),
                "revit.parameter_table.export" => CommandResult.Success(BimParameterOperations.ExportTable(Active(app), parameters)).PrepareBounded(),
                "revit.export.families" => ExportBimFamilies(app, parameters),
                "revit.view.get" => CommandResult.Success(ViewConfigurationService.Get(app,parameters)),
                "revit.room.get" => CommandResult.Success(RoomService.Get(app, parameters)),
                "revit.room.topology" => ReadRoomTopology(app, parameters, cancellation),
                IsolatedWallEndProbe.Method => RunIsolatedWallEndProbe(app, parameters, cancellation),
                "revit.changes.get" => GetChanges(app,parameters),
                "revit.inspect" => CommandResult.Success(RevitQueryService.Inspect(app, parameters)),
                "revit.geometry.inspect" => CommandResult.Success(ModelRelationsAndMeasureService.Inspect(Active(app), parameters)).PrepareBounded(),
                "revit.geometry.support_top_faces" => CommandResult.Success(SupportTopFaceProbe.Read(Active(app), parameters, Identity(Active(app)), Revision(Active(app)))).PrepareBounded(),
                "revit.material.quantities" => CommandResult.Success(MaterialQuantitiesService.Read(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.cad.facade_catalog" => CommandResult.Success(FacadeCatalogService.Read(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.links.list" => CommandResult.Success(LinksReadService.List(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.links.elements" => CommandResult.Success(LinksReadService.Elements(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.links.vertical_probe" => CommandResult.Success(CollisionCheckService.ProbeLinkedVertical(Active(app),parameters,cancellation)).PrepareBounded(),
                "revit.family.correct_surface_alarm" => CommandResult.Success(SurfaceAlarmFamilyGeneratorService.Execute(Active(app), parameters, Identity(Active(app)), Revision(Active(app)))).PrepareBounded(),
                "revit.links.cad_geometry" => CommandResult.Success(CadGeometryReadService.Read(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.export.ifc" => CommandResult.Success(IfcExportService.Export(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.export.pdf" => CommandResult.Success(NativeDeliveryExportService.ExportPdf(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.export.dwg" => CommandResult.Success(NativeDeliveryExportService.ExportDwg(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.export.nwc" => CommandResult.Success(NativeDeliveryExportService.ExportNwc(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.schedule.data" => CommandResult.Success(ScheduleDataService.Read(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.mep.disconnects" => CommandResult.Success(MepDisconnectsService.Read(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.structural.analytical_audit" => CommandResult.Success(StructuralAnalyticalService.Audit(Active(app))).PrepareBounded(),
                "revit.mep.system_balance" => CommandResult.Success(MepSystemsAndSpacesService.SystemBalanceAudit(Active(app))).PrepareBounded(),
                "revit.cad.trace_index" => CommandResult.Success(CadTraceIndexService.Read(Active(app), parameters)).PrepareBounded(),
                "revit.boq.extract" => CommandResult.Success(BoqExtractService.Extract(Active(app), parameters)).PrepareBounded(),
                "revit.drawing.source" => CommandResult.Success(Drawing040Source.Read(Active(app), parameters)),
                "revit.sheet.layout" => CommandResult.Success(SheetLayoutService.Get(app, parameters, cancellation)),
                "revit.drawing.datum_layout_evidence" => CommandResult.Success(DatumLayoutEvidenceService.Get(app, parameters, cancellation)),
                "revit.element.dependencies" => CommandResult.Success(ElementDependencyService.Get(app, parameters, cancellation)),
                "revit.stairs.connections" => CommandResult.Success(StairConnectionService.Get(app, parameters, cancellation)),
                "revit.element.storage_schemas" => CommandResult.Success(ElementStorageSchemaService.Get(app, parameters, cancellation)),
                "revit.document.version_diff" => CommandResult.Success(DocumentVersionDiffService.Get(app, parameters, cancellation)),
                "revit.connector.resolve" => CommandResult.Success(ConnectorResolutionService.Resolve(app, parameters)),
                "revit.collision.check" => CheckCollisionWithStatus(app, parameters, cancellation),
                "revit.family.library.get" => CommandResult.Success(FamilyLibraryService.Catalog(app, parameters)),
                "revit.external_asset.metadata" => CommandResult.Success(ExternalFamilyMetadataService.Get(app, parameters, cancellation)),
                "revit.external_asset.type_catalog_probe" => CommandResult.Success(ExternalFamilyMetadataService.Get(app, parameters, cancellation, allowTypeProbe: true)),
                "revit.coordination.continuity_corridor" => CommandResult.Success(MepGapSurveyService.PreviewContinuityCorridor(Active(app),parameters,cancellation)).PrepareBounded(),
                "revit.coordination.airflow_probe" => CommandResult.Success(Wave2FlowService.Probe(Active(app),parameters,cancellation)).PrepareBounded(),
                "revit.coordination.wave2_audit" => CommandResult.Success(Wave2ComplianceService.Audit(Active(app), parameters, cancellation)).PrepareBounded(),
                "revit.electrical.stock_panel_probe" => CommandResult.Success(CoordinationDevicePlacementService.ProbeStockPanel(app, parameters, cancellation)),
                "revit.electrical.loaded_panel_family_audit" => CommandResult.Success(ExternalFamilyMetadataService.AuditLoadedPanels(app, parameters, cancellation)),
                "revit.electrical.audit" => CommandResult.Success(ElectricalAuditService.Run(app, parameters, cancellation)),
                "revit.audit.run" => CommandResult.Success(RevitQueryService.Audit(app, parameters)),
                "revit.flow.diagnose" => CommandResult.Success(FlowDirectionDiagnostic.Diagnose(app, parameters)),
                "revit.operations.list" => CommandResult.Success(new { operations = PlanRules.Supported.Concat(BimOperationRules.Fields.Keys).Order().ToArray(), units = "mm", references = "Use @operation-id for earlier created elements", confirmation = "User approval in chat", confirmationMode = "chat", requiresRevitConfirmation = false }),
                "revit.plan.create" => Create(app, parameters, requireMode: true),
                "revit.ai.batch.list" => CommandResult.Success(BatchList(Active(app),parameters)),
                "revit.cad.safe_batch.preview" => SafeCadBatch(app, parameters),
                "revit.workflow.run" or "revit.import.preview" => Create(app, parameters, requireMode: true),
                "revit.plan.get" => CommandResult.Success(Find(parameters).View()),
                "revit.plan.confirm" or "revit.import.commit" => Confirm(app, parameters, cancellation),
                "revit.plan.cancel" => Cancel(parameters),
                _ => CommandResult.Failure("unknown_method", $"Unknown method '{method}'.")
            };
        }
        catch (BridgeException ex) { return CommandResult.Failure(ex.Code, ex.Message, ex.Details); }
        catch (Exception ex) { Log.Write(ex.ToString()); return CommandResult.Failure("revit_error", ex.Message); }
    }
    private static CommandResult ExportBimFamilies(UIApplication app, JsonElement parameters)
    {
        var doc = Active(app);
        if (parameters.TryGetProperty("preview", out var preview) && preview.ValueKind == JsonValueKind.False
            && !JsonDefaults.Bool(parameters, "approvedInChat"))
            throw new BridgeException("exact_export_approval_required", "Confirm the exact family export preview in chat before writing files.");
        return CommandResult.Success(BimGovernanceService.ExportFamilies(doc, parameters, Identity(doc), Revision(doc))).PrepareBounded();
    }

    private static JsonElement[]? PreviewBimOperations(ModelExecutor executor, IReadOnlyList<JsonElement> operations)
    {
        var previews = operations.Select((op, index) => (op, index, type: JsonDefaults.String(op, "operationType")!))
            .Where(o => BimOperationRules.IsOperation(o.type))
            .Select(o => JsonSerializer.SerializeToElement(new { operationIndex = o.index + 1, operationType = o.type,
                preview = executor.PreviewBimOperation(o.op, o.type) }, JsonDefaults.Options)).ToArray();
        return previews.Length == 0 ? null : previews;
    }

    private static CommandResult GetChanges(UIApplication app,JsonElement parameters)
    {
        var doc=Active(app);
        if(JsonDefaults.String(parameters,"documentIdentity") is { } expected&&expected!=Identity(doc))return CommandResult.Failure("document_changed","The queried document is not active.");
        var since=JsonDefaults.Int64(parameters,"sinceRevision")??Math.Max(0,Revision(doc)-40);
        var currentRevision = Revision(doc);
        var history = ChangeDetails(doc, since, (int)Math.Clamp(JsonDefaults.Int64(parameters,"limit") ?? 40, 1, 100));
        // Keep identity and current revision at the response root as well as in
        // the history DTO.  This is intentionally redundant: it makes the
        // contract self-describing for lightweight clients and prevents an
        // empty-history response from being mistaken for an empty JSON object.
        return CommandResult.Success(new { documentIdentity = Identity(doc), currentRevision, history });
    }
    private static CommandResult ReadRoomTopology(UIApplication app, JsonElement parameters, CancellationToken cancellation)
    {
        var doc = Active(app);
        RoomTopologyReadOnlyRules.Pin Current()
        {
            var current = Active(app);
            if (!ReferenceEquals(current, doc) && Identity(current) != Identity(doc))
                throw new BridgeException("document_changed", "Active room topology document changed.");
            return new(Identity(current), Revision(current));
        }
        return CommandResult.Success(RoomTopologyReadOnlyService.Read(doc, parameters, Current, cancellation)).PrepareBounded();
    }

    private static Document Active(UIApplication app)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "请先在 Revit 中打开项目。Open a Revit project first.");
        if (doc.IsFamilyDocument) throw new BridgeException("project_required", "The modeling bridge operates on project documents, not the family editor.");
        return doc;
    }
    private static CommandResult SafeCadBatch(UIApplication app, JsonElement parameters)
    {
        var (evidence, plan) = CadSafeBatchService.Prepare(Active(app), parameters);
        if (plan is not { } request) return CommandResult.Success(new { evidence, preview = (object?)null });
        var pin = ReadModePin(Active(app), parameters, required: true);
        var preview = Create(app, request, pin: pin);
        return preview.Ok ? CommandResult.Success(new { evidence, preview = preview.Result }).PrepareBounded() : preview;
    }
    private static CommandResult Create(UIApplication app, JsonElement parameters, bool requireMode = false, (string Id, string Scope)? pin = null)
    {
        var doc = Active(app);
        var diagnostic = JsonDefaults.Bool(parameters, "diagnosticPreviewOnly");
        if (diagnostic && (JsonDefaults.String(parameters, "documentIdentity") != Identity(doc) ||
            JsonDefaults.Int64(parameters, "expectedRevision") != Revision(doc)))
            throw new BridgeException("bim_diagnostic_pin_required", "A diagnostic preview requires the exact current document identity and revision.");
        pin ??= ReadModePin(doc, parameters, requireMode && !diagnostic);
        if (doc.IsReadOnly) throw new BridgeException("read_only", "The current project is read-only.");
        if (JsonDefaults.String(parameters, "documentIdentity") is { } requested && requested != Identity(doc))
            throw new BridgeException("document_changed", "The active project changed while preparing this plan; read context again.");
        if (JsonDefaults.Int64(parameters, "expectedRevision") is long expectedRevision && expectedRevision != Revision(doc))
            return CommandResult.Failure("document_revision_changed", "The source model changed during planning. Re-read context and room data before previewing.", new { expectedRevision, currentRevision = Revision(doc) });
        var executionMode = PlanExecutionRules.Mode(parameters);
        var operations = PlanRules.Validate(JsonDefaults.Get(parameters, "operations"), executionMode);
        _ = PlanExecutionRules.Groups(operations, executionMode);
        if(operations.Any(o=>JsonDefaults.String(o,"geometryKind")=="coordination_lighting_connector_retrofit") && (operations.Count!=1 || executionMode!=PlanExecutionRules.Atomic))
            throw new BridgeException("lighting_retrofit_requires_isolation","Lighting artifact retrofit requires a standalone atomic plan without project writes.");
        if (executionMode == PlanExecutionRules.GroupIsolated && (JsonDefaults.Bool(parameters, "topologicalBuildOrder") || JsonDefaults.Bool(parameters, "topologicalWallOrder")))
            throw new BridgeException("group_order_conflict", "Group-isolated plans preserve their reviewed group order; do not request automatic topological reordering.");
        if (JsonDefaults.Bool(parameters, "topologicalBuildOrder"))
            operations = WallTopologyOrderRules.ReorderBuildOperationsSafely(operations);
        else if (JsonDefaults.Bool(parameters, "topologicalWallOrder"))
            operations = WallTopologyOrderRules.ReorderOperationsSafely(operations);
        if (JsonDefaults.Bool(parameters, "topologicalBuildOrder") || JsonDefaults.Bool(parameters, "topologicalWallOrder"))
            PlanReferenceRules.ValidateOrder(operations, executionMode);
        if (diagnostic && operations.Any(o => !BimOperationRules.IsOperation(JsonDefaults.String(o, "operationType"))))
            throw BimOperationRules.Invalid("Non-committable diagnostic previews are limited to BIM governance operations.");
        if (operations.Any(o => JsonDefaults.String(o, "operationType") == "create_stair") && operations.Count != 1)
            throw new BridgeException("invalid_stair", "create_stair must be the only operation in its plan; StairsEditScope is an atomic native scope.");
        var hasExactPin = JsonDefaults.String(parameters,"documentIdentity")==Identity(doc) &&
            JsonDefaults.Int64(parameters,"expectedRevision")==Revision(doc);
        var nativeOperations = operations.Select(PlanExecutionRules.StripMetadata).ToList();
        RoomAreaNativeGuard.ValidatePlan(nativeOperations,executionMode,hasExactPin);
        if(nativeOperations.Any(o=>JsonDefaults.String(o,"operationType") is FloorProfileRepairRules.Operation or FloorProfileRepairRules.ReplaceOperation)&&
            (!hasExactPin||executionMode!=PlanExecutionRules.Atomic||nativeOperations.Count!=1))
            throw new BridgeException("floor_profile_repair_requires_pin","Use one exact pinned atomic floor sketch repair operation.");
        if(nativeOperations.Any(StrictDeletionRules.Requested) &&
            (!hasExactPin || executionMode!=PlanExecutionRules.Atomic || nativeOperations.Count!=1))
            throw new BridgeException("strict_delete_requires_pin","Exact cascade deletion requires one atomic operation with explicit document identity and revision.");
        if (nativeOperations.Any(IsBatch4ArchitectureOperation) &&
            (!hasExactPin || executionMode != PlanExecutionRules.Atomic))
            throw new BridgeException("architecture_batch4_requires_pin", "Use an exactly pinned atomic plan for finishes, excavation and family legends.");
        if (nativeOperations.Any(o=>JsonDefaults.String(o,"operationType")==DatumBubbleRules.Operation) &&
            (!hasExactPin || executionMode!=PlanExecutionRules.Atomic))
            throw new BridgeException("datum_bubble_requires_pin","Use a revision-pinned atomic datum plan.");
        if(nativeOperations.Any(o=>JsonDefaults.String(o,"operationType")=="bind_shared_parameter" && o.TryGetProperty("inventoryDigest",out _)) &&
           (nativeOperations.Count!=1 || executionMode!=PlanExecutionRules.Atomic ||
            !hasExactPin))
            throw new BridgeException("inventory_binding_requires_pin","Inventory requires an exact pinned standalone atomic plan.");
        if (nativeOperations.Any(x=>JsonDefaults.String(x,"operationType")=="activate_coordination_sleeve_symbol") &&
            (nativeOperations.Count!=1 || executionMode!=PlanExecutionRules.Atomic ||
             !hasExactPin))
            throw new BridgeException("sleeve_activation_requires_pin","Sleeve symbol preparation requires an exact pin and standalone atomic plan.");
        if (nativeOperations.Any(MepCoordinationExecutionRules.Device) &&
            (executionMode != PlanExecutionRules.GroupIsolated ||
             !hasExactPin ||
             PlanExecutionRules.Groups(operations,executionMode).Any(g=>g.Operations.Any(o=>MepCoordinationExecutionRules.Device(o.Operation)) && g.Operations.Length!=1)))
            throw new BridgeException("device_requires_isolation","Each coordination device requires a singleton isolated group and an exact document pin.");
        var wantsRouteGate=JsonDefaults.Has(parameters,"mepRouteGate");
        if(nativeOperations.Any(o=>JsonDefaults.Has(o,"draftingLegend")) &&
            (wantsRouteGate || diagnostic || nativeOperations.Count!=1 || executionMode!=PlanExecutionRules.Atomic ||
             JsonDefaults.String(nativeOperations[0],"operationType")!="create_text_note" ||
             !hasExactPin))
            throw new BridgeException("drafting_legend_requires_atomic","The native drafting legend must be exactly one pinned standalone operation.");
        if(!wantsRouteGate && nativeOperations.Any(o=>JsonDefaults.String(o,"operationType")=="reshape_tray_route_stock"))
            throw new BridgeException("unsafe_mep_route_gate","In-place tray stock reshape requires a pinned native route gate.");
        if(nativeOperations.Any(o=>JsonDefaults.String(o,"operationType")==MixedTrayTeeRouteService.Operation) &&
            (wantsRouteGate || diagnostic || nativeOperations.Count!=1 || executionMode!=PlanExecutionRules.Atomic ||
             !hasExactPin))
            throw new BridgeException("port_led_tray_requires_atomic","Use one exact pinned standalone port-led tray route; no external route gate is allowed.");
        var seismicPlacement=nativeOperations.Any(op=>SeismicPlacement(doc,op));
        if(JsonDefaults.Has(parameters,"coordinationFirstArticleProbe") &&
            JsonDefaults.Get(parameters,"coordinationFirstArticleProbe").ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new BridgeException("coordination_probe_invalid","coordinationFirstArticleProbe must be a boolean.");
        var firstArticleProbe=JsonDefaults.Bool(parameters,"coordinationFirstArticleProbe")==true;
        if((firstArticleProbe||seismicPlacement||nativeOperations.Any(RefinedCoordinationRfi.SeismicArtifact)) &&
           (nativeOperations.Count!=1 || diagnostic || executionMode!=PlanExecutionRules.Atomic ||
            !hasExactPin))
            throw new BridgeException("coordination_probe_invalid","First articles and seismic support require an exact pinned standalone atomic plan.");
        if(firstArticleProbe && !seismicPlacement && JsonDefaults.String(nativeOperations[0],"operationType")!=MixedTrayTeeRouteService.Operation)
            throw new BridgeException("coordination_probe_invalid","Rollback first article is scoped to a native seismic frame or reviewed port-led tray route.");
        var requiresRfi=wantsRouteGate || seismicPlacement || nativeOperations.Any(RefinedCoordinationRfi.Required);
        var rfiChanges=RefinedCoordinationRfi.Read(JsonDefaults.Get(parameters,"rfiChanges"),requiresRfi);
        if(requiresRfi && ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw new BridgeException("coordination_preference_required","Enable Detailed Coordination for a reviewed RFI change.");
        if(nativeOperations.Any(x=>MepCoordinationExecutionRules.IsOperation(JsonDefaults.String(x,"operationType"))))
        {
            var refinedOps=nativeOperations.Where(x=>MepCoordinationExecutionRules.IsOperation(JsonDefaults.String(x,"operationType"))).ToArray();
            var joint=wantsRouteGate && refinedOps.Length==1 && JsonDefaults.String(refinedOps[0],"operationType") is RefinedCoordinationRfi.AdaptiveJunction or MepCoordinationExecutionRules.Offset;
            if((nativeOperations.Count!=1 && !joint) || executionMode!=PlanExecutionRules.Atomic ||
                !hasExactPin)
                throw new BridgeException("unsafe_coordination_execution","Coordination execution requires one atomic operation and an exact document pin.");
            var settings = ModelingModePreference.Read(RuntimeFiles.DirectoryPath);
            if(settings.Mode!="coordination" || refinedOps[0].GetProperty("minClearanceMm").GetDouble()<settings.MinClearanceMm)
                throw new BridgeException("coordination_preference_required","Explicit coordination mode and configured clearance are required.");
            if(doc.GetWarnings().Count != 0)
                throw new BridgeException("coordination_baseline_warnings","Existing native warnings must be resolved before coordination execution.");
        }
        if(nativeOperations.Any(x=>JsonDefaults.String(x,"operationType")=="rollback_ai_batch"))
        {
            if(nativeOperations.Count!=1 || executionMode!=PlanExecutionRules.Atomic ||
                !hasExactPin)
                throw new BridgeException("unsafe_batch_rollback","Batch rollback requires one atomic operation and an exact document pin.");
        }
        var routeGate=JsonDefaults.Get(parameters,"mepRouteGate");
        if(nativeOperations.Any(op=>JsonDefaults.String(op,"operationType")==Wave2HeatmapViewRules.Operation) &&
           (nativeOperations.Count!=1 || executionMode!=PlanExecutionRules.Atomic ||
             !hasExactPin))
            throw new BridgeException("wave2_report_requires_atomic","The coordination heatmap view requires one atomic operation with an exact project pin.");
        if(routeGate.ValueKind==JsonValueKind.Undefined && nativeOperations.Any(op=>JsonDefaults.Has(op,"reuseTrayElbowSymbolId")||JsonDefaults.Has(op,"reuseTrayTeeSymbolId")))throw new BridgeException("unsafe_mep_route_gate","Explicit tray fitting reuse requires a pinned native route gate.");
        MepRouteTransactionGate.SprinklerProbe? sprinklerPreview=null;
        if(routeGate.ValueKind!=JsonValueKind.Undefined){
            if(diagnostic||executionMode!=PlanExecutionRules.Atomic||
                !hasExactPin)
                throw new BridgeException("unsafe_mep_route_gate","The MEP route gate needs one exact pinned atomic plan.");
            sprinklerPreview=MepRouteTransactionGate.Read(doc,routeGate,nativeOperations)?.Probe;
        }
        var executor = new ModelExecutor(app, new Dictionary<string, ElementId>(StringComparer.Ordinal));
        foreach (var op in nativeOperations) executor.Validate(op,sprinklerPreview);
        executor.ValidateArchitectureCopyPlan(nativeOperations);
        var familyHostGeometryPreflight = executor.ValidateFamilyHostGeometryPlan(nativeOperations);
        foreach (var p in Plans.Values.Where(p => p.Status == "pending" && p.ExpiresAtUtc < DateTime.UtcNow)) p.Status = "expired";
        if (Plans.Count >= 500) throw new BridgeException("plan_store_full", "Plan store is full. Restart the bridge in a new Revit session after completing/cancelling pending plans.");
        var plan = new ModelPlan
        {
            DocumentIdentity = Identity(doc), DocumentRevision = Revision(doc),
            Summary = JsonDefaults.StringOr(parameters, "summary", "AI 建模变更"),
            Source = JsonDefaults.StringOr(parameters, "source", "assistant"), Operations = operations,
            ElbowPreflight = executor.ElbowPreflightPreview,
            MepRouteGate=routeGate.ValueKind==JsonValueKind.Undefined?null:routeGate.Clone(),
            RfiChanges=rfiChanges,
            DiagnosticPreviewOnly = diagnostic, CoordinationFirstArticleProbe=firstArticleProbe, ExecutionMode = executionMode,
            BimOperationPreviews = PreviewBimOperations(executor, nativeOperations),
            FamilyHostGeometryPreflight = familyHostGeometryPreflight.TotalEntryCount == 0 ? null : familyHostGeometryPreflight,
            ExpiresAtUtc = PlanLifetimePolicy.Expires(DateTime.UtcNow, RuntimeFiles.ReadSettings().PlanLifetimeMinutes)
        };
        foreach(var op in nativeOperations.Where(op=>JsonDefaults.String(op,"operationType")=="create_stair"))
            plan.Warnings.Add("楼梯类型/踢面/踏面/平台预览："+JsonSerializer.Serialize(StairGeometryService.Preview(doc,op),JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(op => JsonDefaults.String(op, "operationType") == "create_room"))
            plan.Warnings.Add("房间标高与点位预览：" + JsonSerializer.Serialize(executor.PreviewRoomCreation(op), JsonDefaults.Options) + "; room placement uses its native level and XY; boundaries and area are verified after creation, without predicting enclosure or accepting model side effects.");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "adjust_structural_endpoints"))
            plan.Warnings.Add("Structural endpoint preview: " + JsonSerializer.Serialize(StructuralEndpointService.Preview(doc, op), JsonDefaults.Options));
        var familyPreviews = nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "load_family").Select(op => FamilyLibraryService.Validate(doc, op)).ToArray();
        foreach (var familyPreview in familyPreviews) plan.Warnings.Add("受控族加载影响预览：" + JsonSerializer.Serialize(familyPreview, JsonDefaults.Options));
        foreach(var op in nativeOperations.Where(o=>JsonDefaults.String(o,"operationType")=="create_opening"))
            plan.Warnings.Add("洞口宿主/范围影响预览："+JsonSerializer.Serialize(OpeningService.Preview(doc,op),JsonDefaults.Options)+"；结构、机电净距、防火与加固需人工审查，不是精确切割影响或合规认证。");
        if (operations.Any(op => JsonDefaults.String(op, "operationType") == "change_hosted_opening_type"))
            plan.Warnings.Add("The hosted opening type change preserves element identity, wall host, level, placement, handing, mark and existing logical dependents. Nominal size must match the original within 1 mm by default; explicit allowSizeChange verifies the reviewed target symbol dimensions instead. Fire performance and all host/model side effects require separate evidence.");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "move_drawing_placement"))
            plan.Warnings.Add("图纸放置实例移动预览：" + JsonSerializer.Serialize(DrawingPlacementService.Preview(doc, op), JsonDefaults.Options) + "；仅修改该实例纸面XY；图框、视图设置、标签与表定义保持独立，边界/相交/PNG版面仍需核验。");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "move_lighting_fixtures"))
            plan.Warnings.Add("Controlled lighting XY move preview: " + JsonSerializer.Serialize(LightingMoveService.Preview(doc, op), JsonDefaults.Options) + "; wire vertices, conservative bounds, PNG and full native side effects still require independent verification.");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "move_viewport_label"))
            plan.Warnings.Add("视口标签偏移预览：" + JsonSerializer.Serialize(ViewportLabelService.Preview(doc, op), JsonDefaults.Options) + "；仅修改该视口标签偏移/明确引线长度，视口内容、图纸、比例与图框保持独立，边界/相交/PNG版面仍需核验。");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "change_titleblock_type"))
            plan.Warnings.Add("Title-block type change preview: " + JsonSerializer.Serialize(TitleBlockChangeService.Preview(doc, op), JsonDefaults.Options) + "; native relationships, sheet boundaries and PNG layout still require independent verification.");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "create_structural_column"))
            plan.Warnings.Add("Structural column constraints and type activation preview: " + JsonSerializer.Serialize(executor.PreviewArchitectureColumn(op), JsonDefaults.Options) + "; structural design and all native side effects still require independent verification.");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") is "create_structural_beam" or "create_isolated_foundation"))
            plan.Warnings.Add("Structural element geometry/type activation preview: " + JsonSerializer.Serialize(StructuralElementService.Preview(doc, op), JsonDefaults.Options) + "; native joins/dependencies and full model effects require inspection; no structural-analysis or engineering certification.");
        foreach(var op in nativeOperations.Where(o=>JsonDefaults.String(o,"operationType")==FloorProfileRepairRules.ReplaceOperation))
            plan.Warnings.Add("Destructive floor identity replacement: explicit user approval of all listed old identities and exact approvedPlanId is mandatory. "+JsonSerializer.Serialize(FloorProfileRepairService.PreviewReplacement(doc,op),JsonDefaults.Options));
        foreach(var op in nativeOperations.Where(o=>JsonDefaults.String(o,"operationType")==FloorProfileRepairRules.Operation))
            plan.Warnings.Add("Native floor sketch repair preview: "+JsonSerializer.Serialize(FloorProfileRepairService.Preview(doc,op),JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "create_wall_foundation"))
            plan.Warnings.Add("Wall foundation host/type preview: " + JsonSerializer.Serialize(WallFoundationService.Preview(doc,op),JsonDefaults.Options) + "; final foundation solids, bearing and all model side effects remain independently unverified.");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") is "create_rebar_set" or "create_rebar_stirrup"))
            plan.Warnings.Add("Rebar host/type/layout preview: " + JsonSerializer.Serialize(RebarCreationService.Preview(doc,op),JsonDefaults.Options) + "; cover, anchorage, clashes and engineering design remain unverified.");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "create_ceiling"))
            plan.Warnings.Add("Ceiling profile/type/elevation preview: " + JsonSerializer.Serialize(CeilingCreationService.Preview(doc,op),JsonDefaults.Options) + "; final geometry, dependencies and full model effects require independent inspection.");
        foreach (var op in nativeOperations.Where(o => MaterialCreationRules.IsCreation(JsonDefaults.String(o, "operationType"))))
            plan.Warnings.Add("Material fields and source preview: " + JsonSerializer.Serialize(MaterialCreationService.Preview(doc, op), JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "assign_material"))
            plan.Warnings.Add("Material instance assignment preview: " + JsonSerializer.Serialize(executor.PreviewMaterialAssignment(op), JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "set_compound_layer_material"))
            plan.Warnings.Add("Compound layer material assignment preview: " + JsonSerializer.Serialize(executor.PreviewCompoundLayerAssignment(op), JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "create_footprint_roof"))
            plan.Warnings.Add("Roof footprint, slopes and base offset preview: " + JsonSerializer.Serialize(RoofCreationService.Preview(doc, op), JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => AnnotationCreationRules.IsAnnotation(JsonDefaults.String(o, "operationType"))))
            plan.Warnings.Add("2D annotation view-plane preview: " + JsonSerializer.Serialize(AnnotationCreationService.Preview(doc, op), JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => ElectricalRunRules.IsElectricalRun(JsonDefaults.String(o, "operationType"))))
            plan.Warnings.Add("Electrical run type/level/geometry preview: " + JsonSerializer.Serialize(ElectricalRunService.Preview(doc, op), JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => IsBatch4ArchitectureOperation(o) &&
                     JsonDefaults.String(o, "operationType") != LegendGenerationRules.Operation))
            plan.Warnings.Add("Native finish/site preview: " + JsonSerializer.Serialize(ArchitectureFinishAndSiteService.Preview(doc, op), JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "join_geometry"))
            plan.Warnings.Add("Native JoinGeometryUtils preview: " + JsonSerializer.Serialize(GeometryJoinService.Preview(doc, op), JsonDefaults.Options));
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "duplicate_architecture_type"))
            plan.Warnings.Add("Architecture type-copy source and dimension preview: " + JsonSerializer.Serialize(ArchitectureTypeCopyService.Preview(doc, op), JsonDefaults.Options) + "; copied type IDs are assigned only by native execution; source types are protected and final readback is required.");
        foreach (var op in nativeOperations.Where(o => JsonDefaults.String(o, "operationType") == "delete_element"))
        {
            var element = doc.GetElement(new ElementId(JsonDefaults.Int64(op, "elementId")!.Value));
            var allowed=StrictDeletionRules.Intent(op);
            if(allowed.Length!=0)
            {
                var reviewed = allowed.Select(id=>doc.GetElement(new ElementId(id))).Select(e=>new { elementId=e.Id.Value,e.UniqueId,e.Name,category=e.Category?.Name,nativeType=e.GetType().FullName }).ToArray();
                plan.Warnings.Add("Exact deletion allowlist (not a trial deletion; identical native returned and audited IDs required or rollback): "+JsonSerializer.Serialize(reviewed,JsonDefaults.Options));
            }
            var dependentIds = element.GetDependentElements(null).Select(id => id.Value).ToArray();
            if (dependentIds.Length > 0) plan.Warnings.Add($"删除 {element.Id.Value} 可能影响 {dependentIds.Length} 个依赖元素，包括 {string.Join(",", dependentIds.Take(20))}。请在聊天预览中核对后确认该计划。");
        }
        var previewResult = CommandResult.Success(plan.View()).PrepareBounded();
        Plans.Add(plan.PlanId, plan);
        if (pin is { } modePin) ModePins.Add(plan.PlanId, modePin);
        Log.Write($"Preview plan={plan.PlanId}; document={plan.DocumentIdentity}; revision={plan.DocumentRevision}; operations={operations.Count}; source={plan.Source}");
        return previewResult;
    }
    private static ModelPlan Find(JsonElement parameters)
    {
        var id = JsonDefaults.String(parameters, "planId") ?? throw new BridgeException("missing_plan_id", "planId is required.");
        if (!Plans.TryGetValue(id, out var plan)) throw new BridgeException("plan_not_found", "Plan is not available in this Revit session. Do not automatically recreate a possibly committed plan.");
        if (plan.Status == "pending" && plan.ExpiresAtUtc < DateTime.UtcNow) plan.Status = "expired";
        return plan;
    }
    private static CommandResult Cancel(JsonElement parameters)
    {
        var plan = Find(parameters);
        if (plan.Status is "committed" or "probe_rolled_back") throw new BridgeException("already_committed", "A committed plan cannot be cancelled. Use Revit Undo if needed.");
        if (plan.Status == "executing") throw new BridgeException("executing", "A plan is executing.");
        plan.Status = "cancelled";
        return CommandResult.Success(plan.View());
    }
    private static void ValidateConfirmPath(JsonElement parameters, Document doc)
    {
        if (!parameters.TryGetProperty("allowDocumentPath", out var path)) return;
        if (path.ValueKind == JsonValueKind.String && path.GetString() is { } expected &&
            Path.IsPathFullyQualified(expected) && Path.IsPathFullyQualified(doc.PathName))
        {
            try
            {
                if (string.Equals(Path.GetFullPath(expected), Path.GetFullPath(doc.PathName), StringComparison.OrdinalIgnoreCase))
                    return;
            }
            catch (ArgumentException) { }
        }
        throw new BridgeException("document_path_changed", "The active document path does not match the allowed execution path.");
    }

    private static CommandResult CheckCollisionWithStatus(UIApplication app, JsonElement parameters, CancellationToken cancellation)
    {
        using var status = ConnectionStatus.BeginActivity("碰撞检查");
        status.Progress(0, 0, "准备候选");
        try
        {
            var result = CommandResult.Success(CollisionCheckService.Check(app, parameters, cancellation));
            status.End("查询完成；模型未改动");
            return result;
        }
        catch
        {
            status.End("查询失败；模型未改动");
            throw;
        }
    }

    private static CommandResult Confirm(UIApplication app, JsonElement parameters, CancellationToken cancellation)
    {
        var plan = Find(parameters);
        if (plan.Status == "committed")
        {
            var current = Active(app);
            if (Identity(current) != plan.DocumentIdentity) throw new BridgeException("document_changed", "Committed receipt belongs to another project. No changes were made.");
            return CommandResult.Success(plan.Receipt);
        }
        if (plan.Status != "pending") throw new BridgeException("plan_not_pending", $"Plan is {plan.Status}. Re-preview before trying again.");
        if (plan.DiagnosticPreviewOnly)
            throw new BridgeException("diagnostic_preview_only", "This diagnostic preview can be cancelled but cannot be executed. Confirm modeling mode and create a normal reviewed plan to write.");
        var doc = Active(app);
        if (plan.DocumentIdentity != Identity(doc) || plan.DocumentRevision != Revision(doc)) return StalePlan(plan,doc);
        if (ModePins.TryGetValue(plan.PlanId, out var modePin)
            && !ModelingModeLocal.Session.IsApproved(modePin.Id, Identity(doc), modePin.Scope, DateTime.UtcNow))
            throw new BridgeException("modeling_kickoff_required", "The modeling mode confirmation expired or changed. Reconfirm and prepare a new preview.");
        ValidateConfirmPath(parameters, doc);
        if(plan.RfiChanges is not null && (plan.MepRouteGate is not null || plan.Operations.Any(RefinedCoordinationRfi.Required) || plan.Operations.Any(op=>SeismicPlacement(doc,op))) &&
            ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw new BridgeException("coordination_preference_required","Detailed Coordination was disabled after preview.");
        RoomAreaNativeGuard.ValidatePlan(plan.Operations,plan.ExecutionMode,true);
        if (plan.ExecutionMode == PlanExecutionRules.GroupIsolated)
        {
            PlanLifecycle.ValidateConfirmation(plan, Identity(doc), Revision(doc), DateTime.UtcNow);
            ProductionBoundaryService.EnforcePreWrite(doc, plan.Operations.Select(PlanExecutionRules.StripMetadata).ToArray(), parameters);
            return ConfirmIsolated(app, doc, plan, ParseAllowedWarningGuids(parameters), cancellation);
        }
        PlanLifecycle.ValidateConfirmation(plan, Identity(doc), Revision(doc), DateTime.UtcNow);
        if ((plan.BimOperationPreviews is not null || plan.Operations.Any(StrictDeletionRules.Requested)) && JsonDefaults.String(parameters, "approvedPlanId") != plan.PlanId)
            throw new BridgeException("exact_bim_approval_required", "Confirm the exact BIM operation plan in chat and provide its approvedPlanId.");
        var operations = plan.Operations.Select(PlanExecutionRules.StripMetadata).ToList();
        var seismicPlacement=operations.Any(op=>SeismicPlacement(doc,op));
        var seismicSymbolId=seismicPlacement? JsonDefaults.Int64(operations.Single(),"symbolId") : null;
        static string SeismicSeal(FamilySymbol symbol)=>JsonSerializer.Serialize(new {
            symbol.UniqueId,symbol.Name,symbol.FamilyName,family=symbol.Family.UniqueId,
            category=symbol.Category?.Id.Value, marker=symbol.LookupParameter("RA_SeismicCoordination")?.AsString(),
            familyTypes=symbol.Family.GetFamilySymbolIds().Select(id=>id.Value).Order().ToArray() });
        var seismicSymbol=seismicSymbolId is long placementId? doc.GetElement(new ElementId(placementId)) as FamilySymbol : null;
        var preSeismicSeal=seismicSymbol is null? null : SeismicSeal(seismicSymbol);
        var preSeismicActive=seismicSymbol?.IsActive;
        if(operations.Any(o=>JsonDefaults.String(o,"operationType")=="bind_shared_parameter" && o.TryGetProperty("inventoryDigest",out _)) &&
           JsonDefaults.String(parameters,"approvedPlanId")!=plan.PlanId)
            throw new BridgeException("exact_inventory_approval_required","Approve the exact inventory binding preview and provide its approvedPlanId.");
        var rollbackBatch=operations.Count==1 && JsonDefaults.String(operations[0],"operationType")=="rollback_ai_batch"
            ? CheckedAiBatch(doc,operations[0]) : null;
        if(rollbackBatch is not null && JsonDefaults.String(parameters,"approvedPlanId")!=plan.PlanId)
            throw new BridgeException("exact_batch_approval_required","Approve the exact rollback preview and provide its approvedPlanId.");
        var references = new Dictionary<string, ElementId>(StringComparer.Ordinal);
        var executor = new ModelExecutor(app, references);

        var portLedOperation=operations.SingleOrDefault(o=>JsonDefaults.String(o,"operationType")==MixedTrayTeeRouteService.Operation);
        var portLedWitness=portLedOperation.ValueKind==JsonValueKind.Object
            ? MixedTrayTeeRouteService.CaptureAuxWitness(doc,portLedOperation) : null;
        var datumViewId=operations.Where(o=>JsonDefaults.String(o,"operationType")==DatumBubbleRules.Operation)
            .Select(o=>JsonDefaults.Int64(o,"viewId")).FirstOrDefault();
        var datumExtentBefore=datumViewId is long datumView ? DatumBubbleService.ExtentSnapshot(doc,datumView) : null;
        var guardedRoute=MepRouteTransactionGate.Read(doc,plan.MepRouteGate??default,operations);
        foreach (var op in operations) executor.Validate(op,guardedRoute?.Probe);
        executor.ValidateArchitectureCopyPlan(operations);
        executor.ValidateFamilyHostGeometryPlan(operations);
        if (doc.IsModifiable || doc.IsReadOnly) throw new BridgeException("document_busy", "Revit has another transaction or the document is read-only.");
        cancellation.ThrowIfCancellationRequested();
        // Re-check the native document immediately before every write path, including StairsEditScope.
        if (!Documents.Same(app.ActiveUIDocument?.Document, doc) || plan.DocumentRevision != Revision(doc))
            return StalePlan(plan,Active(app));
        if (operations.Count == 1 && JsonDefaults.String(operations[0], "operationType") == "generate_parametric_family" &&
            ParametricFamilyGeneratorRules.IsIsolatedArtifact(JsonDefaults.String(operations[0], "geometryKind") ?? ""))
            return ConfirmInlineAccessory(plan, executor, operations[0]);
        var roomAreaGuard = RoomAreaNativeGuard.Capture(doc,operations);
        executor.CaptureArchitectureCopySources(operations);
        var guardedPressureMerge=MepGapBridgeService.ReadIsolatedPressureMerge(doc,operations);
        var watchedTraySymbolUses=MepRouteTransactionGate.ReadWatchedTraySymbolUses(doc,guardedRoute,operations);
        var watchedTraySymbols = guardedRoute is not null && operations.Any(op => JsonDefaults.String(op,"operationType")=="create_cable_tray")
            ? NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilySymbol))
                .Cast<FamilySymbol>().Where(symbol=>symbol.Category?.BuiltInCategory==BuiltInCategory.OST_CableTrayFitting).ToDictionary(symbol=>symbol.Id,symbol=>symbol.UniqueId)
)
            : new Dictionary<ElementId,string>();
        foreach(var typeId in guardedRoute?.WatchTrayFittingTypeIds??[])
            if(doc.GetElement(new ElementId(typeId)) is FamilySymbol type)
                watchedTraySymbols[type.Id]=type.UniqueId;
        var missingTraySymbols = new HashSet<long>();
        var traySymbolEffects = new List<object>();
        var traySymbolsFirstMissingAtNativeCommit=new HashSet<long>();
        void ObserveTraySymbols(string phase,int? operationIndex=null,string? operationType=null)
        {
            foreach(var symbol in watchedTraySymbols)
            {
                if(doc.GetElement(symbol.Key) is FamilySymbol { IsValidObject:true } current && current.UniqueId==symbol.Value)
                    continue;
                if(missingTraySymbols.Add(symbol.Key.Value)){
                    if(phase=="after_native_commit")traySymbolsFirstMissingAtNativeCommit.Add(symbol.Key.Value);
                    traySymbolEffects.Add(new { symbolId=symbol.Key.Value,firstMissingAt=phase,operationIndex,operationType });
                }
            }
        }
        var allowedWarningGuids = ParseAllowedWarningGuids(parameters);
        ProductionBoundaryService.EnforcePreWrite(doc, operations, parameters);
        using var capture = new ReceiptCaptureScope(doc, ExtractReferencedElementIds(operations));
        if (plan.Operations.Count == 1 && JsonDefaults.String(plan.Operations[0], "operationType") == "create_stair")
            return ConfirmStair(app, doc, plan, cancellation, executor, capture.Recorder);
        if(plan.Operations.Count==1&&JsonDefaults.String(plan.Operations[0],"operationType")==FloorProfileRepairRules.ReplaceOperation)
        {
            if(JsonDefaults.String(parameters,"approvedPlanId")!=plan.PlanId)
                throw new BridgeException("exact_floor_replacement_approval_required","Approve the reviewed identity replacement and exact old IDs; provide its approvedPlanId.");
            return ConfirmFloorProfileReplacement(doc,plan,cancellation,capture.Recorder);
        }
        if(plan.Operations.Count==1&&JsonDefaults.String(plan.Operations[0],"operationType")==FloorProfileRepairRules.Operation)
            return ConfirmFloorProfileRepair(doc,plan,cancellation,capture.Recorder);
        // The trusted MCP client calls Confirm only after approval of this preview in chat.
        // Do not add a second model confirmation dialog or another approval flag here.
        var deleteIntent = operations.SelectMany(StrictDeletionRules.Intent).ToArray();
        var created = new List<long>(); var changed = new List<long>(); var declaredDeleted = new List<long>(deleteIntent);
        var operationEvidence = new List<object>();
        var failureCapture = new UnifiedFailureKernel(FailurePolicyMode.GuardedCommit, allowedWarningGuids);
        var warningsBeforeCommit = RevitTransactionRunner.SnapshotDocumentWarningKeys(doc);
        var progress = new ExecutionProgress();
        string? failedOperationType=null;long? failedElementId=null;
        var undoLabel = StatusViewModel.UndoBatchLabel(plan.PlanId, plan.Operations.Count);
        using var status = ConnectionStatus.BeginActivity("批量建模");
        using var group = new TransactionGroup(doc, undoLabel);
        long[] domesticRouteIds=[], domesticWrapIds=[];
        using var transaction = new Transaction(doc, plan.Summary);
        var initialActiveWorkset = plan.Operations.Count == 1 && JsonDefaults.String(plan.Operations[0], "operationType") == "set_active_workset" && doc.IsWorkshared
            ? doc.GetWorksetTable().GetActiveWorksetId() : null;
        var bimReceipts = new List<OperationReceipt>();
        try
        {
            plan.Status = "executing";
            if (group.Start() != TransactionStatus.Started || transaction.Start() != TransactionStatus.Started) throw new InvalidOperationException("Unable to start transaction.");
            transaction.SetFailureHandlingOptions(transaction.GetFailureHandlingOptions().SetFailuresPreprocessor(failureCapture).SetClearAfterRollback(true).SetForcedModalHandling(true));
            var hasStepReferences = operations.Any(PlanReferenceRules.ContainsReference);
            foreach (var rawOperation in operations)
            {
                progress.Begin(progress.CompletedOperationCount + 1);
                failedOperationType=JsonDefaults.String(rawOperation,"operationType");
                var op = hasStepReferences ? executor.ResolvePlanReferences(rawOperation) : rawOperation;
                status.Progress(progress.CompletedOperationCount + 1, plan.Operations.Count, failedOperationType);
                failedElementId=JsonDefaults.Int64(op,"elementId");
                cancellation.ThrowIfCancellationRequested();
                executor.Validate(op);
                var isBim = BimOperationRules.IsOperation(failedOperationType);
                if (isBim)
                {
                    var index = progress.CompletedOperationCount + 1;
                    var reviewed = plan.BimOperationPreviews!.Single(p => p.GetProperty("operationIndex").GetInt32() == index);
                    var fresh = JsonSerializer.SerializeToElement(executor.PreviewBimOperation(op, failedOperationType!), JsonDefaults.Options);
                    if (!string.Equals(reviewed.GetProperty("preview").GetRawText(), fresh.GetRawText(), StringComparison.Ordinal))
                        throw new BridgeException("bim_preview_changed", "The native findings differ from the reviewed plan. Nothing will be committed; preview again.");
                }
                var receipt = executor.Execute(op);
                if (hasStepReferences) executor.RecordPlanOutput(op, receipt);
                ObserveTraySymbols("operation_returned",progress.CompletedOperationCount+1,failedOperationType);
                if (isBim) bimReceipts.Add(receipt);
                created.AddRange(receipt.Created); changed.AddRange(receipt.Changed);
                if (IsSpecializedDeletingOperation(failedOperationType))
                {
                    declaredDeleted.AddRange(receipt.Changed);
                    if (JsonDefaults.Int64(op, "elementId") is long delId && delId > 0) declaredDeleted.Add(delId);
                }
                if (rollbackBatch is not null) declaredDeleted.AddRange(rollbackBatch.ElementIds);
                if (receipt.Evidence is not null) operationEvidence.Add(new { operationIndex = progress.CompletedOperationCount + 1, operationType = JsonDefaults.String(op, "operationType"), evidence = receipt.Evidence });
                var referenceId = failedOperationType == "create_fill_pattern"
                    ? receipt.ResultingElementId ?? 0
                    : failedOperationType == "duplicate_material"
                        ? receipt.ResultingElementId ?? receipt.Created.FirstOrDefault()
                        : receipt.Created.FirstOrDefault();
                if (JsonDefaults.String(op, "id") is { } key && referenceId > 0) references.Add(key, new ElementId(referenceId));
                progress.Complete();
                failedOperationType=null;failedElementId=null;
            }

            if(guardedRoute?.DomesticCold is {} domestic)
            {
                domesticRouteIds=created.Distinct().ToArray();
                domesticWrapIds=DomesticColdRouteGuard.AddInsulation(doc,domestic.Baseline,
                    domesticRouteIds.Where(id=>doc.GetElement(new ElementId(id)) is Autodesk.Revit.DB.Plumbing.Pipe).ToArray());
                created.AddRange(domesticWrapIds);
                operationEvidence.Add(new {operationType="apply_domestic_route_insulation",createdElementIds=domesticWrapIds});
            }
            MepPenetrationSleevesRules.VerifiedTrayWallPair? verifiedTrayWall=null;
            if (created.Count>0) doc.Regenerate();
            var serviceIdentity = MepServiceIdentity.Apply(doc,created);
            if(serviceIdentity.Length>0) operationEvidence.Add(new {operationType="inherit_mep_service_identity",evidence=serviceIdentity});
            if(guardedRoute?.TrayWall is {} wall){
                if(!references.TryGetValue(wall.TrayAlias,out var trayId))
                    throw new BridgeException("mep_route_quality_gate","Reviewed route sleeve alias did not resolve.");
                var sleeve=(wall.IsPipe,doc.GetElement(trayId)) switch {
                    (false,Autodesk.Revit.DB.Electrical.CableTray tray)=>MepPenetrationSleevesService.PlaceForNewTray(doc,tray,wall.SymbolId,wall.LevelId,
                        wall.RegistrationId,wall.LinkId,wall.WallId,wall.X,wall.Y,wall.Z,wall.Thickness,wall.Width,wall.Height),
                    (true,Autodesk.Revit.DB.Plumbing.Pipe pipe)=>MepPenetrationSleevesService.PlaceForNewWetPipe(doc,pipe,wall.SymbolId,wall.LevelId,
                        wall.RegistrationId,wall.LinkId,wall.WallId,wall.X,wall.Y,wall.Z,wall.Thickness,wall.Width),
                    _=>throw new BridgeException("mep_route_quality_gate","Reviewed sleeve carrier is not the exact expected route class.")
                };
                verifiedTrayWall=sleeve.Pair;
                created.AddRange(sleeve.Sleeve.Created);
                bimReceipts.Add(sleeve.Sleeve);
                operationEvidence.Add(new {operationType="place_penetration_sleeves",evidence=sleeve.Sleeve.Evidence});
            }
            status.Progress(plan.Operations.Count, plan.Operations.Count, "正在校验模型");
            doc.Regenerate();
            ObserveTraySymbols("explicit_regenerate_returned");
            cancellation.ThrowIfCancellationRequested();
            executor.VerifyArchitectureCopiesBeforeCommit();
            executor.VerifyArchitecturePrimary("before-transaction-commit");
            executor.VerifyStructuralElements("before-transaction-commit");
            executor.VerifyStructuralEndpoints();
            executor.VerifyWallFoundations("before-transaction-commit");
            executor.VerifyRebarCreations("before-transaction-commit");
            executor.VerifyCeilingCreations("before-transaction-commit");
            executor.VerifyMaterialCreations("before-transaction-commit");
            executor.VerifyRoofCreations("before-transaction-commit");
            executor.VerifyAnnotationCreations("before-transaction-commit");
            executor.VerifyElectricalRuns("before-transaction-commit");
            executor.VerifyArchitectureFinishesAndLegends("before-transaction-commit");
            executor.VerifyGeometryJoins("before-transaction-commit");
            executor.VerifyGridCreations("before-transaction-commit");
            executor.VerifyOpeningCreations("before-transaction-commit");
            executor.VerifyHostedOpeningTypeChanges("before-transaction-commit");
            executor.VerifyViewportLabels("before-transaction-commit");
            executor.VerifyDatumBubbles();
            executor.VerifyDocumentationPlacements("before-transaction-commit");
            executor.VerifyDocumentationMetadata("before-transaction-commit");
            executor.VerifyDocumentationTitleBlocks("before-transaction-commit");
            executor.VerifyDocumentationCreations("before-transaction-commit");
            executor.VerifyOffsetElbows();
            executor.VerifyMixedJunctions();
            if(guardedRoute is not null)executor.RestoreReviewedTrayTagHeads();
            executor.VerifyMepAuthoring();
            executor.VerifyFittingCreations("before-transaction-commit");
            executor.VerifyMultiportFittingCreations("before-transaction-commit");
            executor.VerifyUnassignedConnections("before-transaction-commit");
            executor.VerifyLightingMoves("before-transaction-commit");
            ObserveTraySymbols("before_native_commit");
            if (transaction.Commit() != TransactionStatus.Committed) throw new InvalidOperationException(string.Join("; ", failureCapture.Messages.Prepend("Revit rejected the transaction.")));
            ObserveTraySymbols("after_native_commit");
            if (operations.Any(IsBatch4ArchitectureOperation) && failureCapture.WarningCount != "0")
                throw new BridgeException("architecture_readback_warning", "Revit reported a warning in a finish/site/legend plan. The group will roll back.",
                    new { nativeWarningCount = failureCapture.WarningCount, nativeMessages = failureCapture.Messages.ToArray() });
            MepServiceIdentity.Verify(doc,serviceIdentity);
            var symbolDelta = watchedTraySymbolUses.Length==0 ? null : capture.Recorder.Snapshot(Revision(doc),"tray-symbol-provisional",created,changed);
            var auditedPurges = watchedTraySymbolUses.Where(b=>symbolDelta is {CaptureComplete:true,ObservedEventCount:1} &&
                MepCoordinationExecutionRules.IsProvenUnusedTraySymbolPurge(true,b.HasInstance,b.HasRoutingReference,false,
                    traySymbolsFirstMissingAtNativeCommit.Contains(b.Id),
                    symbolDelta.ObservedDeletedElementIds.Contains(b.Id)&&doc.GetElement(new ElementId(b.Id)) is null,
                    symbolDelta.ObservedModifiedElementIds.Contains(b.Id)||symbolDelta.ObservedAddedElementIds.Contains(b.Id))).ToArray();
            if(guardedRoute?.WatchTrayFittingTypeIds.Any(id=>missingTraySymbols.Contains(id)&&!auditedPurges.Any(q=>q.Id==id))==true)
                throw new BridgeException("protected_tray_fitting_type_changed",
                    "An expressly monitored tray fitting type disappeared without complete unused-symbol proof; the native group will roll back.",
                    new { traySymbolEffects,watchedTraySymbolUses });
            // Commit runs native regeneration/failure processing. Verify its final result
            // while the containing group is still available for a complete rollback.
            var architectureCopyVerification = executor.VerifyArchitectureCopiesBeforeCommit();
            var architecturePrimaryVerification = executor.VerifyArchitecturePrimary("after-transaction-commit");
            var structuralElementVerification = executor.VerifyStructuralElements("after-transaction-commit");
            executor.VerifyStructuralEndpoints();
            var wallFoundationVerification = executor.VerifyWallFoundations("after-transaction-commit");
            var rebarCreationVerification = executor.VerifyRebarCreations("after-transaction-commit");
            var ceilingCreationVerification = executor.VerifyCeilingCreations("after-transaction-commit");
            var materialCreationVerification = executor.VerifyMaterialCreations("after-transaction-commit");
            var roofCreationVerification = executor.VerifyRoofCreations("after-transaction-commit");
            var annotationCreationVerification = executor.VerifyAnnotationCreations("after-transaction-commit");
            var electricalRunVerification = executor.VerifyElectricalRuns("after-transaction-commit");
            executor.VerifyArchitectureFinishesAndLegends("after-transaction-commit");
            var geometryJoinVerification = executor.VerifyGeometryJoins("after-transaction-commit");
            var gridCreationVerification = executor.VerifyGridCreations("after-transaction-commit");
            var openingCreationVerification = executor.VerifyOpeningCreations("after-transaction-commit");
            var hostedOpeningTypeVerification = executor.VerifyHostedOpeningTypeChanges("after-transaction-commit");
            var viewportLabelVerification = executor.VerifyViewportLabels("after-transaction-commit");
            if (datumViewId is long reviewedViewId)
            {
                executor.VerifyDatumBubbles();
                var audit=capture.Recorder.Snapshot(Revision(doc),"datum-provisional",created,changed);
                var extentId=DatumBubbleRules.VerifiedExtent(datumExtentBefore,DatumBubbleService.ExtentSnapshot(doc,reviewedViewId),reviewedViewId);
                var raw=capture.Recorder.Snapshot(Revision(doc),"datum-raw",[],[]);
                if (created.Count==0 && changed.Count==operations.Count &&
                    changed.SequenceEqual(operations.Select(o=>DatumBubbleRules.Parse(o).ElementId)) &&
                    DatumBubbleRules.CacheOnly(raw,extentId))
                {
                    // Preserve business targets separately; only the actual modified
                    // cache id belongs in the native changed element list.
                    operationEvidence.Add(new {operationType="datum_view_effect",evidence=new {
                        datumTargetIds=changed.ToArray(),viewId=reviewedViewId,actualModifiedIds=raw.ObservedModifiedElementIds}});
                    changed.Clear();
                    changed.AddRange(raw.ObservedModifiedElementIds);
                    audit=capture.Recorder.Snapshot(Revision(doc),"datum-provisional",created,changed);
                }
                var unexpected=audit.ObservedModifiedElementIds.Except(changed).Where(id=>id!=reviewedViewId && id!=extentId).ToArray();
                if (!audit.CaptureComplete || audit.ObservedEventCount!=1 || failureCapture.WarningCount!="0" ||
                    audit.ObservedAddedElementIds.Length!=0 || audit.ObservedDeletedElementIds.Length!=0 ||
                    unexpected.Length!=0 || changed.Except(audit.ObservedModifiedElementIds).Any())
                    throw new BridgeException("datum_bubble_scope_changed","Unexpected native changes or warnings; roll back.",
                        new {unexpected,added=audit.ObservedAddedElementIds,deleted=audit.ObservedDeletedElementIds,
                            modified=audit.ObservedModifiedElementIds,audit.CaptureComplete,audit.ObservedEventCount,failureCapture.WarningCount});
                if (extentId is long witnessed && audit.ObservedModifiedElementIds.Contains(witnessed))
                    operationEvidence.Add(new {operationType="datum_extent_cache_audit", evidence=new {
                        viewId=reviewedViewId,modifiedExtentId=witnessed, ownerAndIdentityVerified=true }});
            }
            var documentationVerification = executor.VerifyDocumentationPlacements("after-transaction-commit");
            var documentationMetadataVerification = executor.VerifyDocumentationMetadata("after-transaction-commit");
            var documentationTitleBlockVerification = executor.VerifyDocumentationTitleBlocks("after-transaction-commit");
            var documentationCreationVerification = executor.VerifyDocumentationCreations("after-transaction-commit");
            executor.VerifyOffsetElbows();
            executor.VerifyMixedJunctions();
            executor.VerifyMepAuthoring();
            var fittingCreationVerification = executor.VerifyFittingCreations("after-transaction-commit");
            var multiportFittingCreationVerification = executor.VerifyMultiportFittingCreations("after-transaction-commit");
            var unassignedConnectionVerification = executor.VerifyUnassignedConnections("after-transaction-commit");
            var lightingMoveVerification = executor.VerifyLightingMoves("after-transaction-commit");
            var coordinationVerification = executor.VerifyCoordinationExecution();
            if (coordinationVerification is not null && guardedRoute is null)
            {
                if (failureCapture.WarningCount != "0")
                    throw new BridgeException("coordination_native_warnings","Native processing raised warnings; the coordination transaction group will roll back.");
                var observed = capture.Recorder.Snapshot(Revision(doc),"coordination-provisional",created,[]);
                var pressureMerge=MepGapBridgeService.VerifyIsolatedPressureMerge(doc,guardedPressureMerge,created,observed);
                if(pressureMerge is not null)operationEvidence.Add(new {operationType="verify_isolated_pressure_system_merge",evidence=pressureMerge});
                if (!observed.CaptureComplete || observed.ObservedEventCount==0 ||
                    pressureMerge is null && (observed.DeletionClassification.BusinessElementIds.Length!=0 ||
                    observed.DeletionClassification.UnknownElementIds.Length!=0))
                    throw new BridgeException("coordination_unverified_native_effect","Native change coverage is incomplete or a pre-existing element would be deleted.");
            }
            if (verifiedTrayWall is not null) bimReceipts.Last().VerifyBimReadback?.Invoke();
            var registeredPartitions=guardedRoute?.RegisteredPartitions.Select(r=>{
                if(!references.TryGetValue(r.TrayAlias,out var carrier))
                    throw new BridgeException("mep_route_quality_gate","Registered partition alias did not resolve.");
                return TrayRegisteredPartitionService.Verify(doc,carrier.Value,r.LinkId,r.WallId,r.Registration);
            }).ToArray();
            object? mepRouteVerification;
            if(guardedRoute?.DomesticCold is {} domesticAfter)
            {
                if(failureCapture.WarningCount!="0")
                    throw new BridgeException("domestic_cold_native_warning","The domestic route raised a native warning; rolling back the whole group.");
                var continuation=DomesticColdRouteGuard.ResolveContinuation(doc,domesticAfter,
                    references.ToDictionary(pair=>pair.Key.StartsWith('@')?pair.Key:"@"+pair.Key,pair=>pair.Value.Value,StringComparer.Ordinal));
                mepRouteVerification=DomesticColdRouteGuard.Verify(doc,domesticAfter.Baseline,domesticRouteIds,domesticWrapIds,continuation,
                    capture.Recorder.Snapshot(Revision(doc),"domestic-cold-provisional",created,changed));
            }
            else mepRouteVerification=guardedRoute is null ? null :
                MepRouteTransactionGate.Verify(doc,guardedRoute,created,
                    capture.Recorder.Snapshot(Revision(doc),"mep-route-provisional",created,changed),failureCapture.WarningCount,verifiedTrayWall,auditedPurges,registeredPartitions);
            if(operations.Any(o=>JsonDefaults.String(o,"operationType")==MixedTrayTeeRouteService.Operation))
            {
                var audit=capture.Recorder.Snapshot(Revision(doc),"port-led-tray-provisional",created,changed);
                static bool NativeAux(Element? e) => e?.GetType()==typeof(Element) &&
                    e.Category?.BuiltInCategory.ToString() is "OST_CableTrayCenterLine" or "OST_CableTrayFittingCenterLine";
                var expected=created.Concat(changed).Distinct().ToArray();
                var proven=expected.SelectMany(id=>doc.GetElement(new ElementId(id))?.GetDependentElements(null)??[])
                    .Where(id=>NativeAux(doc.GetElement(id))).Select(id=>id.Value).ToHashSet();
                var outsideAdds=audit.ObservedAddedElementIds.Except(created).Except(proven).ToArray();
                var exactMetadata=MixedTrayTeeRouteService.VerifyAuxWitness(doc,portLedWitness??
                    throw new BridgeException("port_led_tray_missing_witness","No before-transaction witness for the reviewed tray route."),
                    audit.ObservedAddedElementIds,audit.ObservedModifiedElementIds,audit.ObservedDeletedElementIds);
                var outsideMods=audit.ObservedModifiedElementIds.Except(expected).Except(proven).Except(exactMetadata).ToArray();
                if(!audit.CaptureComplete||audit.ObservedEventCount==0||failureCapture.WarningCount!="0"||
                   created.Except(audit.ObservedAddedElementIds).Any() || outsideAdds.Length>0 || outsideMods.Length>0 ||
                   audit.ObservedDeletedElementIds.Length>0)
                    throw new BridgeException("port_led_tray_unverified_effect","Port-led tray native effects extend beyond the exact route; rolling back.",
                        new { outsideAdds, outsideMods, deleted=audit.ObservedDeletedElementIds, complete=audit.CaptureComplete });
                operationEvidence.Add(new {operationType="verify_port_led_tray_route_scope",evidence=new {
                    nativeReadbackVerified=true, addedAuxiliaryIds=proven.Order().ToArray(), verifiedDerivedModifiedIds=exactMetadata, nativeWarnings=0 }});
            }
            foreach (var receipt in bimReceipts) receipt.VerifyBimReadback?.Invoke();
            if (bimReceipts.SelectMany(r => r.Created.Concat(r.Changed)).Any(id => doc.GetElement(new ElementId(id)) is not { IsValidObject: true }))
                throw new BridgeException("bim_post_commit_readback", "A reviewed BIM result failed the post-transaction existence check.");
            if(operations.Count==1 && StrictDeletionRules.Requested(operations[0]))
            {
                var allowed=StrictDeletionRules.Read(operations[0]);
                var evidence=capture.Recorder.Snapshot(Revision(doc),"strict-delete-provisional",created,changed);
                StrictDeletionRules.VerifyEffects(allowed,evidence,failureCapture.WarningCount=="0",
                    allowed.All(id=>doc.GetElement(new ElementId(id)) is null));
                operationEvidence.Add(new {operationType="verify_strict_delete",evidence=new {exactCascadeVerified=true,deletedElementIds=allowed,nativeWarnings=0}});
            }
            if(rollbackBatch is not null)
            {
                var scope=capture.Recorder.Snapshot(Revision(doc),"rollback-provisional",created,changed);
                if(failureCapture.WarningCount!="0" || scope.ObservedEventCount==0 ||
                    !BatchRollbackRules.SafeDeleteEffect(rollbackBatch.Stamps,scope.ObservedDeletedElementIds,
                        scope.ObservedModifiedElementIds,scope.ObservedAddedElementIds,scope.CaptureComplete) ||
                    CurrentStamps(doc,rollbackBatch.ElementIds).Length!=0)
                    throw new BridgeException("unsafe_batch_side_effect","The provisional deletion affected other elements or lacks complete native verification.");
            }
            var createdIds = created.Distinct().ToArray(); var changedIds = changed.Distinct().ToArray();
            var resolvedReferences = references.ToDictionary(x => x.Key, x => x.Value.Value);
            var warnings = plan.Warnings.Concat(failureCapture.Messages).Distinct().ToArray();
            if (auditedPurges.Length > 0) declaredDeleted.AddRange(auditedPurges.Select(q => q.Id));
            var preAssimilateDelta = capture.Recorder.Snapshot(Revision(doc), "pre-assimilate-reconcile", created, changed);
            if(roomAreaGuard is not null && failureCapture.WarningCount!="0")
                throw new BridgeException("room_area_scope_unverified","Area-gated Room plan emitted a native warning; rolling back.");
            var roomAreaScopeEvidence = RoomAreaNativeGuard.Verify(doc,roomAreaGuard,preAssimilateDelta,createdIds,changedIds);
            if(roomAreaScopeEvidence is not null)operationEvidence.Add(new { operationType="verify_room_area_existing_scope", evidence=roomAreaScopeEvidence });
            StrictDeletionRules.VerifyIntent(deleteIntent, preAssimilateDelta, plan.DocumentIdentity,
                plan.DocumentRevision, id => doc.GetElement(new ElementId(id)) is null);
            var reconciliation = SideEffectReconciliationRules.Reconcile(preAssimilateDelta, created, changed, declaredDeleted);
            if (!reconciliation.Passed)
                throw new BridgeException(reconciliation.FailureCode!, reconciliation.FailureReason!, new
                {
                    undeclaredDeletedElementIds = reconciliation.UndeclaredDeletedElementIds,
                    missingPrimaryCreatedIds = reconciliation.MissingPrimaryCreatedIds,
                    declaredDeletedElementIds = reconciliation.DeclaredDeletedElementIds,
                    nativeChanges = preAssimilateDelta
                });
            var newPersistentWarnings = RevitTransactionRunner.FindNewPersistentWarnings(doc, warningsBeforeCommit);
            if (newPersistentWarnings.Length > 0)
                throw new BridgeException("unexpected_native_warning_increase",
                    $"Transaction introduced {newPersistentWarnings.Length} unexpected persistent Revit warning(s); rolling back enclosing TransactionGroup.",
                    new { newPersistentWarnings, failureEvidence = failureCapture.Summary() });
            var reconciliationEvidence = new
            {
                passed = reconciliation.Passed,
                netModelDiffVerified = reconciliation.NetModelDiffVerified,
                sideEffectsVerified = reconciliation.SideEffectsVerified,
                undeclaredDeletedCount = 0,
                declaredDeletedElementIds = reconciliation.DeclaredDeletedElementIds,
                persistentWarningDelta = 0
            };
            object Receipt(NativeChangeEvidence? nativeChanges) => new { planId = plan.PlanId, status = "committed", completedOperationCount = progress.CompletedOperationCount, createdElementIds = createdIds, changedElementIds = changedIds, references = resolvedReferences, operationEvidence, architectureCopyVerification, architecturePrimaryVerification, structuralElementVerification, wallFoundationVerification, rebarCreationVerification, ceilingCreationVerification, materialCreationVerification, roofCreationVerification, annotationCreationVerification, electricalRunVerification, geometryJoinVerification, gridCreationVerification, openingCreationVerification, hostedOpeningTypeVerification, viewportLabelVerification, documentationVerification, documentationMetadataVerification, documentationTitleBlockVerification, documentationCreationVerification, fittingCreationVerification, multiportFittingCreationVerification, unassignedConnectionVerification, lightingMoveVerification, coordinationVerification, nativeChanges, sideEffectReconciliation = reconciliationEvidence, failureEvidence = failureCapture.Summary(), mepRouteVerification, rfiChanges=plan.RfiChanges, warnings, confirmationMode = "chat", saved = false };
            // The full business evidence and recoverable plan view are measured using the
            // real serializer. Reserve a proven upper bound for all native events through
            // group assimilation, rather than freezing an incomplete event capture.
            var prospectiveReceipt = Receipt(null);
            CommandResult.Success(prospectiveReceipt).PrepareBounded(capture.Recorder.ResponseSizeReservationBytes);
            CommandResult.Success(plan.ProspectiveCommittedView(prospectiveReceipt)).PrepareBounded(capture.Recorder.ResponseSizeReservationBytes);
            cancellation.ThrowIfCancellationRequested();
            if(plan.CoordinationFirstArticleProbe || seismicPlacement)
            {
                var audit=capture.Recorder.Snapshot(Revision(doc),"first-article-provisional",created,changed);
                if(!audit.CaptureComplete || audit.ObservedEventCount==0 || warnings.Length!=0 || doc.GetWarnings().Count!=0)
                    throw new BridgeException("coordination_probe_unverified","Native first article cannot prove zero warnings and a complete change receipt.");
                if(seismicPlacement)
                {
                    var auditedActivation=seismicSymbolId is long id && preSeismicActive==false &&
                        doc.GetElement(new ElementId(id)) is FamilySymbol {IsActive:true} after && SeismicSeal(after)==preSeismicSeal &&
                        audit.ObservedModifiedElementIds.Contains(id);
                    var derived=auditedActivation? new[]{seismicSymbolId!.Value} : Array.Empty<long>();
                    if(createdIds.Length!=1 || audit.ObservedAddedElementIds.Except(createdIds).Any() ||
                       audit.ObservedDeletedElementIds.Length!=0 ||
                       audit.ObservedModifiedElementIds.Except(createdIds).Except(changedIds).Except(derived).Any())
                        throw new BridgeException("coordination_probe_unverified","The seismic first article changed elements outside its verified scope.");
                    operationEvidence.Add(new {operationType="seismic_symbol_activation_audit",evidence=new {activatedSymbolIds=derived}});
                }
                if(plan.CoordinationFirstArticleProbe)
                {
                if(group.RollBack()!=TransactionStatus.RolledBack || createdIds.Any(id=>doc.GetElement(new ElementId(id)) is not null))
                    throw new BridgeException("coordination_probe_rollback_unverified","The temporary first article did not prove model restoration; stop and verify.");
                plan.Status="probe_rolled_back";
                plan.Receipt=new {planId=plan.PlanId,status=plan.Status,rollbackVerified=true,temporaryCreatedElementIds=createdIds,
                    temporaryChangedElementIds=changedIds,operationEvidence,coordinationVerification,verifiedNativeChanges=audit,
                    rfiChanges=plan.RfiChanges,documentRevision=Revision(doc),saved=false};
                status.End("First article verified and rolled back.");
                return CommandResult.Success(plan.Receipt).PrepareBounded();
                }
            }
            if (group.Assimilate() != TransactionStatus.Committed) throw new InvalidOperationException("Unable to commit transaction group.");
            plan.Status = "committed";
            ConnectionStatus.RecordCommitted(doc, undoLabel, createdIds.Concat(changedIds));
            status.End($"成功 · 创建 {createdIds.Length} · 修改 {changedIds.Except(createdIds).Count()} · 新增原生警告 {failureCapture.WarningCount}");
            var committedDelta = capture.Recorder.Snapshot(Revision(doc), "committed", created, changed).WithReconciliation(reconciliation);
            plan.Receipt = Receipt(committedDelta);
            if(rollbackBatch is not null)RecentAiBatches[RecentAiBatches.IndexOf(rollbackBatch)]=rollbackBatch with {Reverted=true};
            else RecordAiBatch(doc,plan,createdIds,committedDelta);
            var committedResult = CommandResult.Success(plan.Receipt).PrepareBounded();
            Log.Write($"Committed plan={plan.PlanId}; created={created.Count}; changed={changed.Count}; confirmation=chat");
            foreach (var warning in failureCapture.Messages.Distinct()) Log.Write($"Plan={plan.PlanId}; warning={warning}");
            return committedResult;
        }
        catch (Exception ex)
        {
            // A transport/serialization fault after a successful Assimilate must never
            // relabel a committed model as failed or claim that it was rolled back.
            if (group.GetStatus() == TransactionStatus.Committed)
            {
                plan.Status = "committed";
                Log.Write($"Committed plan={plan.PlanId}; receipt delivery failed; query this same plan, never retry; error={ex}");
                return CommandResult.Failure("committed_receipt_delivery_failed", "The model committed but its receipt could not be delivered. Query this same planId; do not recreate or retry the write.", new { planId = plan.PlanId, status = "committed", saved = false, causeCode = (ex as BridgeException)?.Code });
            }
            bool rolledBack;
            try
            {
                if (transaction.GetStatus() == TransactionStatus.Started) transaction.RollBack();
                if (group.GetStatus() == TransactionStatus.Started) group.RollBack();
                if (initialActiveWorkset is not null)
                {
                    var table = doc.GetWorksetTable();
                    if (table.GetActiveWorksetId().IntegerValue != initialActiveWorkset.IntegerValue)
                        table.SetActiveWorksetId(initialActiveWorkset);
                    if (table.GetActiveWorksetId().IntegerValue != initialActiveWorkset.IntegerValue)
                        throw new InvalidOperationException("Active workset restoration could not be verified.");
                }
                rolledBack = group.GetStatus() == TransactionStatus.RolledBack || group.GetStatus() == TransactionStatus.Uninitialized;
            }
            catch { rolledBack = false; }
            plan.Status = "failed";
            status.End(rolledBack ? $"失败，已回滚 · 创建 0 · 修改 0 · 保留新增警告 0（事务报告 {failureCapture.WarningCount}）"
                : $"失败，未能确认回滚 · 构件和警告状态未知（事务报告 {failureCapture.WarningCount}）");
            Log.Write($"Failed plan={plan.PlanId}; rolledBack={rolledBack}; error={ex}");
            plan.Receipt = new { planId = plan.PlanId, status = plan.Status, rolledBack, completedOperationCount = progress.CompletedOperationCount, failedOperationIndex = progress.FailedOperationIndex, failedOperationType, failedElementId, watchedTraySymbolCount=watchedTraySymbols.Count, traySymbolEffects, createdElementIds = Array.Empty<long>(), nativeChanges = capture.Recorder.Snapshot(Revision(doc), "failed", created, changed), warnings = failureCapture.Messages, code = "execution_failed", causeCode = (ex as BridgeException)?.Code, causeDetails = (ex as BridgeException)?.Details, message = ex.Message };
            Log.Write($"Plan={plan.PlanId}; completed={progress.CompletedOperationCount}; failedOperationIndex={progress.FailedOperationIndex}");
            return CommandResult.Failure("execution_failed", ex.Message, plan.Receipt);
        }
    }

    private static CommandResult ConfirmInlineAccessory(ModelPlan plan, ModelExecutor executor, JsonElement operation)
    {
        plan.Status = "executing";
        var failureCode = ParametricFamilyGeneratorRules.IsSleeve(JsonDefaults.String(operation, "geometryKind") ?? "")
            ? "penetration_sleeve_generation_failed" : "inline_accessory_generation_failed";
        OperationReceipt result;
        try { result = executor.Execute(operation); }
        catch (Exception ex)
        {
            plan.Status = "failed";
            plan.Receipt = new { planId = plan.PlanId, status = plan.Status, completedOperationCount = 0,
                createdElementIds = Array.Empty<long>(), saved = false, projectMutated = false,
                code = failureCode, message = ex.Message };
            return CommandResult.Failure(failureCode, ex.Message, plan.Receipt);
        }
        plan.Status = "committed";
        plan.Receipt = new { planId = plan.PlanId, status = plan.Status, completedOperationCount = 1,
            createdElementIds = Array.Empty<long>(), changedElementIds = Array.Empty<long>(), saved = false,
            projectMutated = false, confirmationMode = "chat", operationEvidence = new[]
            { new { operationIndex = 1, operationType = "generate_parametric_family", evidence = result.Evidence } } };
        return CommandResult.Success(plan.Receipt).PrepareBounded();
    }

    private static void VerifyBeforeCommit(ModelExecutor executor, string phase)
    {
        executor.VerifyArchitectureCopiesBeforeCommit();
        executor.VerifyArchitecturePrimary(phase);
        executor.VerifyStructuralElements(phase);
        executor.VerifyStructuralEndpoints();
        executor.VerifyWallFoundations(phase);
        executor.VerifyRebarCreations(phase);
        executor.VerifyCeilingCreations(phase);
        executor.VerifyMaterialCreations(phase);
        executor.VerifyRoofCreations(phase);
        executor.VerifyAnnotationCreations(phase);
        executor.VerifyElectricalRuns(phase);
        executor.VerifyArchitectureFinishesAndLegends(phase);
        executor.VerifyGeometryJoins(phase);
        executor.VerifyGridCreations(phase);
        executor.VerifyOpeningCreations(phase);
        executor.VerifyHostedOpeningTypeChanges(phase);
        executor.VerifyViewportLabels(phase);
        executor.VerifyDocumentationPlacements(phase);
        executor.VerifyDocumentationMetadata(phase);
        executor.VerifyDocumentationTitleBlocks(phase);
        executor.VerifyDocumentationCreations(phase);
        executor.VerifyOffsetElbows();
        executor.VerifyMixedJunctions();
        executor.VerifyMepAuthoring();
        executor.VerifyFittingCreations(phase);
        executor.VerifyMultiportFittingCreations(phase);
        executor.VerifyUnassignedConnections(phase);
        executor.VerifyLightingMoves(phase);
    }

    private static CommandResult ConfirmIsolated(UIApplication app, Document doc, ModelPlan plan, IReadOnlySet<Guid>? allowedWarningGuids, CancellationToken cancellation)
    {
        var groups = PlanExecutionRules.Groups(plan.Operations, plan.ExecutionMode);
        if (doc.IsModifiable || doc.IsReadOnly) throw new BridgeException("document_busy", "Revit has another transaction or the document is read-only.");
        cancellation.ThrowIfCancellationRequested();
        if (!Documents.Same(app.ActiveUIDocument?.Document, doc) || plan.DocumentRevision != Revision(doc))
            return StalePlan(plan, Active(app));

        using var capture = new ReceiptCaptureScope(doc, ExtractReferencedElementIds(plan.Operations));
        var warningsBeforeIsolated = RevitTransactionRunner.SnapshotDocumentWarningKeys(doc);
        var undoLabel = StatusViewModel.UndoBatchLabel(plan.PlanId, plan.Operations.Count);
        using var outer = new TransactionGroup(doc, undoLabel);
        using var status = ConnectionStatus.BeginActivity("Group-isolated modeling");
        var created = new List<long>();
        var changed = new List<long>();
        var declaredDeleted = new List<long>();
        var committedDeleteIntent = new List<long>();
        var references = new Dictionary<string, long>(StringComparer.Ordinal);
        var operationEvidence = new List<object>();
        var groupResults = new List<IsolatedGroupResult>();
        var warnings = new List<string>(plan.Warnings);
        int completed = 0;
        int attempted = 0;
        object Receipt(bool committed, bool rolledBack, NativeChangeEvidence? nativeChanges, string? message = null) => new
        {
            planId = plan.PlanId, executionMode = plan.ExecutionMode, status = committed ? "committed" : "failed",
            rolledBack, completedOperationCount = committed ? completed : 0,
            createdElementIds = committed ? created.Distinct().ToArray() : [],
            changedElementIds = committed ? changed.Distinct().ToArray() : [],
            references = committed ? references : new Dictionary<string, long>(),
            operationEvidence = committed ? operationEvidence.ToArray() : [],
            groupResults = groupResults.Select(r => !committed && r.Status == "committed"
                ? r with { Status = rolledBack ? "rolled_back" : "unknown", ErrorCode = rolledBack ? "outer_rollback" : "rollback_unverified", ErrorMessage = message } : r).ToArray(),
            committedGroupCount = committed ? groupResults.Count(r => r.Status == "committed") : 0,
            failedGroupCount = committed ? groupResults.Count(r => r.Status != "committed") : groupResults.Count,
            nativeChanges, rfiChanges=plan.RfiChanges, warnings = warnings.Distinct().ToArray(), confirmationMode = "chat", saved = false, message
        };

        IsolatedGroupResult ExecuteGroup(IsolatedOperationGroup spec)
        {
            // The inner group is a savepoint: it can roll back if post-commit native
            // regeneration changes geometry. The outer assimilation still supplies one Undo.
            using var savepoint = new TransactionGroup(doc, $"{undoLabel}: {spec.Key}");
            using var transaction = new Transaction(doc, plan.Summary);
            var failureCapture = new UnifiedFailureKernel(FailurePolicyMode.GuardedCommit, allowedWarningGuids);
            var local = new Dictionary<string, ElementId>(StringComparer.Ordinal);
            var executor = new ModelExecutor(app, local);
            var localCreated = new List<long>();
            var localChanged = new List<long>();
            var localDeclaredDeleted = new List<long>();
            var localIntent = spec.Operations.SelectMany(item => StrictDeletionRules.Intent(item.Operation)).ToArray();
            var localEvidence = new List<object>();
            string? type = null;
            long? elementId = null;
            try
            {
                var operations = spec.Operations.Select(item => PlanExecutionRules.StripMetadata(item.Operation)).ToArray();
                foreach (var op in operations)
                {
                    type = JsonDefaults.String(op, "operationType");
                    elementId = JsonDefaults.Int64(op, "elementId");
                    cancellation.ThrowIfCancellationRequested();
                    executor.Validate(op);
                }
                type = null; elementId = null;
                executor.ValidateArchitectureCopyPlan(operations);
                executor.ValidateFamilyHostGeometryPlan(operations);
                executor.CaptureArchitectureCopySources(operations);
                if (savepoint.Start() != TransactionStatus.Started) throw new InvalidOperationException("Unable to start an isolated transaction group.");
                Action? verifyPanelDefinitions=null;
                if(operations.Length==1 && JsonDefaults.Bool(operations[0],"createCoordinationPanelDistribution"))
                {
                    var prepFailure = new UnifiedFailureKernel(FailurePolicyMode.StrictZeroWarnings);
                    using var prep=new Transaction(doc,"Prepare exact coordination electrical distribution");
                    if(prep.Start()!=TransactionStatus.Started)throw new InvalidOperationException("Unable to prepare exact electrical settings.");
                    prep.SetFailureHandlingOptions(prep.GetFailureHandlingOptions().SetFailuresPreprocessor(prepFailure).SetClearAfterRollback(true).SetForcedModalHandling(true));
                    var defined=CoordinationDevicePlacementService.PreparePanelDefinition(doc,operations[0]);
                    doc.Regenerate();
                    if(prep.Commit()!=TransactionStatus.Committed || prepFailure.WarningCount!="0")throw new BridgeException("native_electrical_definition_rejected","Native electrical settings preparation did not complete without warnings.");
                    defined.verify(); verifyPanelDefinitions=defined.verify;
                    localCreated.AddRange(defined.added);
                    localEvidence.Add(new { operationIndex=spec.Operations[0].Index,operationType="prepare_coordination_panel_distribution",evidence=new { createdElectricalDefinitionIds=defined.added,nativeVerified=true } });
                }
                if (transaction.Start()!=TransactionStatus.Started)throw new InvalidOperationException("Unable to start an isolated transaction.");
                transaction.SetFailureHandlingOptions(transaction.GetFailureHandlingOptions().SetFailuresPreprocessor(failureCapture).SetClearAfterRollback(true).SetForcedModalHandling(true));
                var hasStepReferences = operations.Any(PlanReferenceRules.ContainsReference);
                foreach (var (raw, index) in spec.Operations)
                {
                    var rawOperation = PlanExecutionRules.StripMetadata(raw);
                    type = JsonDefaults.String(rawOperation, "operationType");
                    var op = hasStepReferences ? executor.ResolvePlanReferences(rawOperation) : rawOperation;
                    type = JsonDefaults.String(op, "operationType");
                    elementId = JsonDefaults.Int64(op, "elementId");
                    status.Progress(++attempted, plan.Operations.Count, type);
                    cancellation.ThrowIfCancellationRequested();
                    executor.Validate(op);
                    var receipt = executor.Execute(op);
                    if (hasStepReferences) executor.RecordPlanOutput(op, receipt);
                    localCreated.AddRange(receipt.Created);
                    localChanged.AddRange(receipt.Changed);
                    if (IsSpecializedDeletingOperation(type))
                    {
                        localDeclaredDeleted.AddRange(receipt.Changed);
                        if (JsonDefaults.Int64(op, "elementId") is long delId && delId > 0) localDeclaredDeleted.Add(delId);
                    }
                    if (receipt.Evidence is not null) localEvidence.Add(new { operationIndex = index, operationType = type, evidence = receipt.Evidence });
                    var referenceId = type == "create_fill_pattern" ? receipt.ResultingElementId ?? 0
                        : type == "duplicate_material" ? receipt.ResultingElementId ?? receipt.Created.FirstOrDefault()
                        : receipt.Created.FirstOrDefault();
                    if (JsonDefaults.String(op, "id") is { } key && referenceId > 0) local.Add(key, new ElementId(referenceId));
                }
                type = null; elementId = null;
                doc.Regenerate();
                cancellation.ThrowIfCancellationRequested();
                var serviceIdentity = MepServiceIdentity.Apply(doc,localCreated);
                if(serviceIdentity.Length>0) localEvidence.Add(new { operationIndex=spec.Operations[0].Index, operationType="inherit_mep_service_identity", evidence=serviceIdentity });
                VerifyBeforeCommit(executor, "before-transaction-commit");
                if (transaction.Commit() != TransactionStatus.Committed)
                    throw new BridgeException("native_transaction_rejected", string.Join("; ", failureCapture.Messages.Prepend("Revit rejected the transaction.")));
                MepServiceIdentity.Verify(doc,serviceIdentity);
                verifyPanelDefinitions?.Invoke();
                VerifyBeforeCommit(executor, "after-transaction-commit");
                var deviceReadback=executor.VerifyCoordinationDevices();
                if(deviceReadback.Length>0){
                    if(failureCapture.WarningCount!="0")throw new BridgeException("coordination_native_warnings","A native warning occurred while placing the device.");
                    localEvidence.Add(new { operationIndex=spec.Operations[0].Index, operationType="check_coordination_device", evidence=deviceReadback });
                }
                cancellation.ThrowIfCancellationRequested();
                if (savepoint.Assimilate() != TransactionStatus.Committed)
                    throw new InvalidOperationException("Unable to commit isolated group.");
            }
            catch (Exception ex)
            {
                if (transaction.GetStatus() == TransactionStatus.Started) transaction.RollBack();
                if (savepoint.GetStatus() == TransactionStatus.Started) savepoint.RollBack();
                if (ex is OperationCanceledException || ex is Autodesk.Revit.Exceptions.RegenerationFailedException || (ex as BridgeException)?.Code=="constraint_blocked" || failureCapture.DocumentCorrupted ||
                    transaction.GetStatus() is not (TransactionStatus.Uninitialized or TransactionStatus.Committed or TransactionStatus.RolledBack) ||
                    savepoint.GetStatus() is not (TransactionStatus.Uninitialized or TransactionStatus.RolledBack))
                    throw;
                var bridge = ex as BridgeException;
                var diagnostics = type=="create_family_instance" && bridge?.Code is ("lighting_upgrade_envelope_mismatch" or "electrical_equipment_distribution_incompatible") ? bridge.Details : null;
                return new(spec.Key, "rolled_back", type, elementId, bridge?.Code ?? "group_execution_failed",
                    ex.Message.Length > 1500 ? ex.Message[..1500] : ex.Message, diagnostics);
            }
            committedDeleteIntent.AddRange(localIntent);
            declaredDeleted.AddRange(localIntent);
            created.AddRange(localCreated); changed.AddRange(localChanged); declaredDeleted.AddRange(localDeclaredDeleted);
            foreach (var item in local) references.Add(item.Key, item.Value.Value);
            operationEvidence.AddRange(localEvidence);
            warnings.AddRange(failureCapture.Messages);
            completed += spec.Operations.Length;
            return new(spec.Key, "committed");
        }

        try
        {
            plan.Status = "executing";
            if (outer.Start() != TransactionStatus.Started) throw new InvalidOperationException("Unable to start transaction group.");
            PlanExecutionRules.ExecuteGroups(groups, spec =>
            {
                var result = ExecuteGroup(spec);
                groupResults.Add(result);
                return result;
            }, cancellation);
            if (completed == 0) throw new BridgeException("all_groups_failed", "No isolated group succeeded.");
            var preAssimilateIsolated = capture.Recorder.Snapshot(Revision(doc), "isolated-pre-assimilate", created, changed);
            StrictDeletionRules.VerifyIntent(committedDeleteIntent, preAssimilateIsolated, plan.DocumentIdentity,
                plan.DocumentRevision, id => doc.GetElement(new ElementId(id)) is null);
            var isolatedReconcile = SideEffectReconciliationRules.Reconcile(preAssimilateIsolated, created, changed, declaredDeleted);
            if (!isolatedReconcile.Passed)
                throw new BridgeException(isolatedReconcile.FailureCode!, isolatedReconcile.FailureReason!, new
                {
                    undeclaredDeletedElementIds = isolatedReconcile.UndeclaredDeletedElementIds,
                    missingPrimaryCreatedIds = isolatedReconcile.MissingPrimaryCreatedIds,
                    declaredDeletedElementIds = isolatedReconcile.DeclaredDeletedElementIds,
                    nativeChanges = preAssimilateIsolated
                });
            var newIsolatedWarnings = RevitTransactionRunner.FindNewPersistentWarnings(doc, warningsBeforeIsolated);
            if (newIsolatedWarnings.Length > 0)
                throw new BridgeException("unexpected_native_warning_increase",
                    $"Isolated batch introduced {newIsolatedWarnings.Length} unexpected persistent Revit warning(s); rolling back outer TransactionGroup.",
                    new { newPersistentWarnings = newIsolatedWarnings });
            var prospective = Receipt(true, false, null);
            CommandResult.Success(prospective).PrepareBounded(capture.Recorder.ResponseSizeReservationBytes);
            CommandResult.Success(plan.ProspectiveCommittedView(prospective)).PrepareBounded(capture.Recorder.ResponseSizeReservationBytes);
            cancellation.ThrowIfCancellationRequested();
            if (outer.Assimilate() != TransactionStatus.Committed) throw new InvalidOperationException("Unable to commit transaction group.");
            plan.Status = "committed";
            var committedDelta = capture.Recorder.Snapshot(Revision(doc), "committed", created, changed).WithReconciliation(isolatedReconcile);
            plan.Receipt = Receipt(true, false, committedDelta);
            RecordAiBatch(doc,plan,created,committedDelta);
            ConnectionStatus.RecordCommitted(doc, undoLabel, created.Concat(changed));
            status.End($"{groupResults.Count(r => r.Status == "committed")} committed, {groupResults.Count(r => r.Status != "committed")} rolled back");
            return CommandResult.Success(plan.Receipt).PrepareBounded();
        }
        catch (Exception ex)
        {
            if (outer.GetStatus() == TransactionStatus.Committed)
            {
                plan.Status = "committed";
                return CommandResult.Failure("committed_receipt_delivery_failed", "The model committed. Query the same planId; do not recreate or retry the write.", new { planId = plan.PlanId, status = "committed", saved = false });
            }
            bool rolledBack;
            try
            {
                if (outer.GetStatus() == TransactionStatus.Started) outer.RollBack();
                rolledBack = outer.GetStatus() is TransactionStatus.RolledBack or TransactionStatus.Uninitialized;
            }
            catch { rolledBack = false; }
            plan.Status = "failed";
            plan.Receipt = Receipt(false, rolledBack, rolledBack ? capture.Recorder.Snapshot(Revision(doc), "failed", [], []) : null, ex.Message);
            status.End(rolledBack ? "Group-isolated plan rolled back" : "Group-isolated rollback not verified");
            Log.Write($"Group-isolated plan={plan.PlanId}; rolledBack={rolledBack}; error={ex}");
            return CommandResult.Failure((ex as BridgeException)?.Code ?? "execution_failed", ex.Message, plan.Receipt);
        }
    }

    private static CommandResult ConfirmFloorProfileReplacement(Document doc,ModelPlan plan,CancellationToken cancellation,NativeChangeReceipt capture)
    {
        using var group=new TransactionGroup(doc,"Exactly approved floor identity replacement");
        try
        {
            plan.Status="executing";cancellation.ThrowIfCancellationRequested();
            if(group.Start()!=TransactionStatus.Started)throw FloorProfileRepairRules.Invalid("Could not start enclosing replacement group.");
            var result=FloorProfileRepairService.ReplaceInGroup(doc,PlanExecutionRules.StripMetadata(plan.Operations[0]),cancellation);
            if(FloorProfileRepairRules.IsReplacementDiagnostic(PlanExecutionRules.StripMetadata(plan.Operations[0])))throw FloorProfileRepairRules.Invalid("A diagnostic replacement may never commit.");
            var provisional=capture.Snapshot(Revision(doc),"floor-replacement-provisional",result.CreatedFloorIds,result.AllowedModified);
            if(!provisional.CaptureComplete||provisional.ObservedEventCount==0)throw FloorProfileRepairRules.Invalid("Incomplete native replacement change evidence.");
            FloorProfileRepairRules.RequireExactSet(result.Deleted,provisional.ObservedDeletedElementIds,"Approved old native deletion IDs");
            if(provisional.ObservedAddedElementIds.Except(result.AllowedAdded).Any()||result.RequiredAdded.Except(provisional.ObservedAddedElementIds).Any()||
               provisional.ObservedModifiedElementIds.Except(result.AllowedModified).Except(provisional.ObservedAddedElementIds).Except(result.Deleted).Any())
                throw FloorProfileRepairRules.Invalid("Unexpected native additions/modifications outside explicitly reviewed replacement scope.");
            object Receipt(NativeChangeEvidence native)=>new{planId=plan.PlanId,status="committed",completedOperationCount=1,createdElementIds=result.CreatedFloorIds,changedElementIds=provisional.ObservedModifiedElementIds,deletedElementIds=result.Deleted,operationEvidence=new[]{new{operationIndex=1,operationType=FloorProfileRepairRules.ReplaceOperation,evidence=result.Evidence}},nativeChanges=native,confirmationMode="chat-exact-plan-approval",saved=false,atomicScope="TransactionGroup+single-Transaction"};
            CommandResult.Success(Receipt(provisional)).PrepareBounded(capture.ResponseSizeReservationBytes);
            CommandResult.Success(plan.ProspectiveCommittedView(Receipt(provisional))).PrepareBounded(capture.ResponseSizeReservationBytes);
            cancellation.ThrowIfCancellationRequested();
            if(group.Assimilate()!=TransactionStatus.Committed)throw FloorProfileRepairRules.Invalid("Enclosing replacement group did not commit.");
            plan.Status="committed";plan.Receipt=Receipt(capture.Snapshot(Revision(doc),"committed",result.CreatedFloorIds,provisional.ObservedModifiedElementIds));
            ConnectionStatus.RecordCommitted(doc,null,result.CreatedFloorIds.Concat(provisional.ObservedModifiedElementIds));
            return CommandResult.Success(plan.Receipt);
        }
        catch(Exception ex)
        {
            bool rolledBack=false;
            try{if(group.GetStatus()==TransactionStatus.Started)rolledBack=group.RollBack()==TransactionStatus.RolledBack;}catch(Exception rollbackError){Log.Write("Floor replacement rollback failed: "+rollbackError);}
            plan.Status="failed";plan.Receipt=new{planId=plan.PlanId,status="failed",rollbackStatus=rolledBack?"rolled_back":"unknown",rollbackVerified=false,completedOperationCount=0,code=(ex as BridgeException)?.Code??"execution_failed",message=ex.Message,causeDetails=(ex as BridgeException)?.Details,nativeChanges=capture.Snapshot(Revision(doc),"failed",[],[]),saved=false};
            return CommandResult.Failure((ex as BridgeException)?.Code??"execution_failed",ex.Message,plan.Receipt);
        }
    }
    private static CommandResult ConfirmFloorProfileRepair(Document doc,ModelPlan plan,CancellationToken cancellation,NativeChangeReceipt capture)
    {
        using var group=new TransactionGroup(doc,"Reviewed native floor sketch repair");
        try
        {
            plan.Status="executing";cancellation.ThrowIfCancellationRequested();
            if(group.Start()!=TransactionStatus.Started)throw FloorProfileRepairRules.Invalid("Could not start enclosing transaction group.");
            var result=FloorProfileRepairService.ApplyInGroup(doc,PlanExecutionRules.StripMetadata(plan.Operations[0]),cancellation);
            var provisional=capture.Snapshot(Revision(doc),"floor-profile-provisional",result.Added,result.Changed);
            if(!provisional.CaptureComplete||provisional.ObservedEventCount==0)throw FloorProfileRepairRules.Invalid("Incomplete native change evidence.");
            FloorProfileRepairRules.RequireExactSet(result.Added,provisional.ObservedAddedElementIds,"Added native sketch elements");
            FloorProfileRepairRules.RequireExactSet(result.Deleted,provisional.ObservedDeletedElementIds,"Retired native sketch elements");
            if(provisional.ObservedModifiedElementIds.Except(result.Changed).Except(result.Added).Except(result.Deleted).Any())
                throw FloorProfileRepairRules.Invalid("Unknown modified elements outside reviewed sketch and cutter scope.");
            object Receipt(NativeChangeEvidence native)=>new{planId=plan.PlanId,status="committed",completedOperationCount=1,createdElementIds=result.Added,changedElementIds=provisional.ObservedModifiedElementIds,retiredSketchElementIds=result.Deleted,operationEvidence=new[]{new{operationIndex=1,operationType=FloorProfileRepairRules.Operation,evidence=result.Evidence}},nativeChanges=native,confirmationMode="chat",saved=false,atomicScope="TransactionGroup+SketchEditScope"};
            CommandResult.Success(Receipt(provisional)).PrepareBounded(capture.ResponseSizeReservationBytes);
            CommandResult.Success(plan.ProspectiveCommittedView(Receipt(provisional))).PrepareBounded(capture.ResponseSizeReservationBytes);
            cancellation.ThrowIfCancellationRequested();
            if(group.Assimilate()!=TransactionStatus.Committed)throw FloorProfileRepairRules.Invalid("Enclosing native group did not commit.");
            plan.Status="committed";plan.Receipt=Receipt(capture.Snapshot(Revision(doc),"committed",result.Added,provisional.ObservedModifiedElementIds));
            ConnectionStatus.RecordCommitted(doc,null,result.Added.Concat(provisional.ObservedModifiedElementIds));
            return CommandResult.Success(plan.Receipt);
        }
        catch(Exception ex)
        {
            bool rolledBack=false;
            try{if(group.GetStatus()==TransactionStatus.Started)rolledBack=group.RollBack()==TransactionStatus.RolledBack;}catch(Exception rollbackError){Log.Write("Floor profile rollback failed: "+rollbackError);}
            plan.Status="failed";
            plan.Receipt=new{planId=plan.PlanId,status="failed",rollbackStatus=rolledBack?"rolled_back":"unknown",rollbackVerified=false,completedOperationCount=0,code=(ex as BridgeException)?.Code??"execution_failed",message=ex.Message,nativeChanges=capture.Snapshot(Revision(doc),"failed",[],[]),saved=false};
            return CommandResult.Failure((ex as BridgeException)?.Code??"execution_failed",ex.Message,plan.Receipt);
        }
    }
    private static CommandResult ConfirmStair(UIApplication app, Document doc, ModelPlan plan, CancellationToken cancellation, ModelExecutor executor, NativeChangeReceipt capture)
    {
        var operation = PlanExecutionRules.StripMetadata(plan.Operations[0]);
        var references = new Dictionary<string, ElementId>(StringComparer.Ordinal);
        var failedOperationType = JsonDefaults.String(operation, "operationType");
        using var status = ConnectionStatus.BeginActivity("楼梯建模");
        status.Progress(1, 1, failedOperationType);
        try
        {
            plan.Status = "executing";
            cancellation.ThrowIfCancellationRequested();
            var receipt = executor.ExecuteStair(operation, cancellation);
            if (JsonDefaults.String(operation, "id") is { } key && receipt.Created.FirstOrDefault() > 0) references[key] = new ElementId(receipt.Created[0]);
            plan.Status = "committed";
            ConnectionStatus.RecordCommitted(doc, null, receipt.Created.Concat(receipt.Changed));
            status.End($"成功 · 创建 {receipt.Created.Distinct().Count()} · 修改 {receipt.Changed.Except(receipt.Created).Count()} · 新增原生警告未单独统计");
            plan.Receipt = new { planId = plan.PlanId, status = "committed", completedOperationCount = 1, createdElementIds = receipt.Created.Distinct(), changedElementIds = receipt.Changed.Distinct(), references = references.ToDictionary(x => x.Key, x => x.Value.Value), operationEvidence = receipt.Evidence is null ? Array.Empty<object>() : new[] { new { operationIndex = 1, operationType = failedOperationType, evidence = receipt.Evidence } }, nativeChanges = capture.Snapshot(Revision(doc), "committed", receipt.Created, receipt.Changed), warnings = plan.Warnings.ToArray(), confirmationMode = "chat", saved = false, atomicScope = "StairsEditScope" };
            Log.Write($"Committed stair plan={plan.PlanId}; created={receipt.Created.Count}; confirmation=chat");
            return CommandResult.Success(plan.Receipt);
        }
        catch (Exception ex)
        {
            plan.Status = "failed";
            var cleanupEvidence = (ex as StairExecutionFailure)?.Cleanup ?? StairCleanupEvidence.Unknown();
            var original = ex is StairExecutionFailure failure ? failure.InnerException ?? ex : ex;
            plan.Receipt = new { planId = plan.PlanId, status = plan.Status, rollbackStatus = cleanupEvidence.RollbackStatus, rollbackVerified = false, cleanupEvidence, completedOperationCount = 0, failedOperationIndex = 1, failedOperationType, createdElementIds = Array.Empty<long>(), nativeChanges = capture.Snapshot(Revision(doc), "failed", [], []), warnings = plan.Warnings.Concat((ex as StairExecutionFailure)?.Warnings ?? []).Distinct().ToArray(), code = "execution_failed", causeCode = (ex as StairExecutionFailure)?.CauseCode ?? (original as BridgeException)?.Code, causeDetails = (ex as StairExecutionFailure)?.CauseDetails ?? (original as BridgeException)?.Details, message = ex.Message, atomicScope = "StairsEditScope" };
            status.End("失败；回滚结果见执行回执");
            Log.Write($"Failed stair plan={plan.PlanId}; rollbackStatus={cleanupEvidence.RollbackStatus}; rollbackVerified=false; error={ex}");
            return CommandResult.Failure("execution_failed", ex.Message, plan.Receipt);
        }
    }
}
