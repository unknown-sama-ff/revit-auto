using System.Diagnostics;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

// Runs on the existing lifecycle UI-thread queue. This service never creates a
// transaction, activates a document, calls SaveAs, closes, or opens a document.
internal static class StageCheckpointSaveService
{
    private sealed record Pin(string DocumentIdentity, long Revision, string StageId, DateTimeOffset ExpiresAtUtc, string ModelingMode, JsonElement Disk);
    private sealed record State(string OperationId, string RequestSha256, Pin Pin)
    {
        internal object? Receipt { get; set; }
    }

    private static readonly Dictionary<string, State> Requests = new(StringComparer.Ordinal);
    private static readonly Dictionary<string, (long Revision, string Path)> SavedBaselines = new(StringComparer.Ordinal);
    private static readonly DocumentLifecycleStore Store = new(RuntimeFiles.DirectoryPath);
    private static string Runtime => RuntimeFiles.DirectoryPath;
    private static string? pendingSave;
    private static bool nativeSaveSucceeded;

    internal static StageCheckpointSaveSettings Context(Document? doc)
    {
        var path = doc is { IsFamilyDocument:false, IsLinked:false, IsModelInCloud:false } ? doc.PathName : null;
        if (doc is { IsModified:false } && !string.IsNullOrEmpty(path)) RememberBaseline(doc, path);
        return StageCheckpointSavePreference.Read(Runtime, path);
    }

    private static void RememberBaseline(Document doc, string path)
    {
        if (SavedBaselines.Count >= 128) SavedBaselines.Clear(); // Eviction fails closed.
        SavedBaselines[RevitCommandRouter.Identity(doc)] = (RevitCommandRouter.Revision(doc), path);
    }

    internal static void ObserveSaved(Document doc, bool succeeded)
    {
        var identity = RevitCommandRouter.Identity(doc);
        if (pendingSave == identity) nativeSaveSucceeded = succeeded;
        if (succeeded && !string.IsNullOrWhiteSpace(doc.PathName)) RememberBaseline(doc, doc.PathName);
    }

    internal static object Dispatch(UIApplication app, string method, JsonElement input, CancellationToken ct)
    {
        if (method == "revit.lifecycle.checkpoint_preference_set")
        {
            var hasScope = input.TryGetProperty("modeScope", out _);
            if (hasScope) DocumentLifecycleRules.Exact(input, "enabled", "maxBackups", "modeScope");
            else DocumentLifecycleRules.Exact(input, "enabled", "maxBackups");
            var scope = hasScope ? DocumentLifecycleRules.Text(input, "modeScope", 32) : StageCheckpointSavePreference.FastOnly;
            if (!StageCheckpointSavePreference.ValidScope(scope))
                throw Blocked("checkpoint_preference_invalid", "Unsupported checkpoint mode scope.");
            var enabled = input.GetProperty("enabled");
            var cap = (int)DocumentLifecycleRules.Integer(input, "maxBackups", 50);
            if (enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False) || cap < 1)
                throw Blocked("checkpoint_preference_invalid", "Use a Boolean enabled and maxBackups from 1 to 50.");
            if (!StageCheckpointSavePreference.Write(Runtime, enabled.GetBoolean(), cap, scope))
                throw Blocked("checkpoint_preference_write_failed", "The preference could not be stored atomically.");
            return Context(app.ActiveUIDocument?.Document);
        }
        if (method == "revit.lifecycle.checkpoint_prepare") return Prepare(app, input, ct);
        var save = method == "revit.lifecycle.checkpoint_save_once";
        if (save) DocumentLifecycleRules.Exact(input, "operationId", "requestSha256", "authorization");
        else DocumentLifecycleRules.Exact(input, "operationId", "requestSha256");
        var id = DocumentLifecycleRules.OperationId(DocumentLifecycleRules.Text(input,"operationId"));
        var hash = DocumentLifecycleRules.Hash(DocumentLifecycleRules.Text(input,"requestSha256"));
        if (!Requests.TryGetValue(id,out var state) || state.RequestSha256 != hash)
            throw Blocked("checkpoint_unknown", "No matching checkpoint is retained in this session. Do not retry an unknown save; inspect the RVT and its backup.");
        // Recovery must not expose a different model's path.
        if (app.ActiveUIDocument?.Document is not { } active || state.Pin.DocumentIdentity != RevitCommandRouter.Identity(active))
            throw Blocked("checkpoint_document_changed", "The exact original document must be active to read this checkpoint.");
        if (!save || state.Receipt is not null) return state.Receipt ?? Preview(state);
        var authorization = input.GetProperty("authorization");
        if (authorization.ValueKind != JsonValueKind.Null &&
            (authorization.ValueKind != JsonValueKind.String || authorization.GetString() != StageCheckpointSaveRules.ExplicitAuthorization))
            throw Blocked("checkpoint_authorization_invalid", "Supply null or the explicit checkpoint authorization token.");
        return Save(app,state,authorization.GetString(),ct);
    }

    private static object Prepare(UIApplication app, JsonElement input, CancellationToken ct)
    {
        DocumentLifecycleRules.Exact(input, "documentIdentity", "expectedRevision", "stageId");
        var doc = RequireDocument(app);
        var identity = DocumentLifecycleRules.Text(input, "documentIdentity", 200);
        var revision = DocumentLifecycleRules.Integer(input, "expectedRevision");
        var stage = DocumentLifecycleRules.Text(input, "stageId", 48);
        if (!StageCheckpointFiles.ValidStageId(stage))
            throw Blocked("checkpoint_stage_invalid", "Use 1 to 48 letters, digits, hyphens or underscores as the stage label.");
        RequirePin(doc, identity,revision);
        _ = Context(doc);
        ct.ThrowIfCancellationRequested();
        var pin = new Pin(identity,revision,stage,DateTimeOffset.UtcNow.AddMinutes(10),ModelingModeLocal.Session.Mode,
            DocumentLifecycleService.LocalFile(doc.PathName, true));
        ct.ThrowIfCancellationRequested();
        var id = Guid.NewGuid().ToString("N");
        var hash = DocumentLifecycleStore.Sha(JsonSerializer.SerializeToUtf8Bytes(new { id, pin }, DocumentLifecycleRules.Json));
        foreach(var old in Requests.Values.Where(r=>r.Pin.ExpiresAtUtc.AddHours(1)<DateTimeOffset.UtcNow).ToArray())
            Requests.Remove(old.OperationId);
        if(Requests.Count>=128) throw Blocked("checkpoint_receipt_limit", "The checkpoint receipt limit was reached. Existing receipts remain readable.");
        var state = new State(id,hash,pin);
        Requests.Add(id,state);
        return Preview(state);
    }

    private static object Preview(State state) => new {
        status="preview", state.OperationId, state.RequestSha256, state.Pin.DocumentIdentity,
        documentRevision=state.Pin.Revision, state.Pin.StageId, state.Pin.ExpiresAtUtc, state.Pin.ModelingMode,
        sourceSha256=state.Pin.Disk.GetProperty("sha256").GetString(), healthVerified=false, saved=false,
        note="Preview only. Native health is rechecked on the exact revision before any backup or save."
    };

    private static object Save(UIApplication app, State state, string? authorization, CancellationToken cancellation)
    {
        var pin=state.Pin;
        var doc=RequireDocument(app);
        RequirePin(doc,pin.DocumentIdentity,pin.Revision);
        RequireLive(pin);
        StageCheckpointSaveSettings RequirePermission()
        {
            var latest = StageCheckpointSavePreference.Read(Runtime);
            if (!StageCheckpointSaveRules.Authorized(latest, pin.ModelingMode, authorization))
                throw Blocked("checkpoint_disabled","The current preference does not authorize a checkpoint in this mode. Use an authorized matching preference or expressly approve this exact preview.");
            return latest;
        }
        var settings = RequirePermission();
        var authorizationSource = authorization is null ? "stage_checkpoint_preference" : "explicit_once";
        RequireIdle();
        var clock=Stopwatch.StartNew();
        StageCheckpointHealth health;
        var warnings=doc.GetWarnings().Count;
        var (historyComplete,deletions)=DeletionGate(doc,pin);
        // Do not waste a native scan where a cheaper hard blocker already exists.
        if (warnings!=0 || !historyComplete || deletions!=0)
            health=new(warnings,0,deletions,false,historyComplete,0,0,0);
        else
            health=CollisionCheckService.StageCheckpointHealth(app,doc,warnings,deletions,cancellation);
        if (StageCheckpointSaveRules.Blocker(health) is { } blocker)
            throw new BridgeException("checkpoint_health_blocked", "The stage did not meet the native save gate.", new { blocker, health });
        RequirePin(RequireDocument(app),pin.DocumentIdentity,pin.Revision);
        RequireLive(pin);
        if (!string.Equals(Path.GetFullPath(doc.PathName),pin.Disk.GetProperty("path").GetString(),StringComparison.OrdinalIgnoreCase))
            throw Blocked("checkpoint_path_changed","The active project path changed after preview.");
        RequireDisk(pin);
        if (!doc.IsModified)
            return state.Receipt=new { status="noop_already_saved", state.OperationId, state.RequestSha256,
                documentIdentity=pin.DocumentIdentity, documentRevision=pin.Revision, pin.StageId,
                saved=false, authorizationSource, health, elapsedMs=clock.ElapsedMilliseconds };
        var attempt=false;
        string? attemptedBackupPath=null, attemptedBackupSha256=null;
        long? attemptedBackupBytes=null;
        JsonElement savedFile=default;
        try
        {
            using var backup=StageCheckpointSaveRules.Run(
                ()=>StageCheckpointFiles.CreateVerified(doc.PathName,pin.StageId,DateTimeOffset.UtcNow),
                b=>{
                    RequireIdle(); RequirePin(RequireDocument(app),pin.DocumentIdentity,pin.Revision); RequireLive(pin);
                    if (!string.Equals(Path.GetFullPath(doc.PathName),pin.Disk.GetProperty("path").GetString(),StringComparison.OrdinalIgnoreCase) ||
                        b.Bytes!=pin.Disk.GetProperty("bytes").GetInt64() ||
                        b.Sha256!=pin.Disk.GetProperty("sha256").GetString() ||
                        !StageCheckpointFiles.SourceStillMatches(b) ||
                        doc.GetWarnings().Count!=0)
                        throw Blocked("checkpoint_pre_save_changed","The disk file or native warning state changed. The active document was not saved.");
                    RequireDisk(pin);
                    settings = RequirePermission(); // Re-read after the scan and backup, before recording an attempt.
                    cancellation.ThrowIfCancellationRequested();
                },
                b=>{
                    Store.Create(Store.PathFor(state.OperationId,"checkpoint-attempt"),new { schemaVersion=1,
                        state.OperationId, state.RequestSha256, pin.DocumentIdentity, pin.Revision, pin.StageId,
                        backupPath=b.BackupPath, backupSha256=b.Sha256, bytes=b.Bytes, authorizationSource, health });
                    attemptedBackupPath=b.BackupPath; attemptedBackupSha256=b.Sha256; attemptedBackupBytes=b.Bytes;
                    attempt=true;
                },
                ()=>{
                    cancellation.ThrowIfCancellationRequested();
                    pendingSave=pin.DocumentIdentity; nativeSaveSucceeded=false;
                    try { doc.Save(); }
                    finally { pendingSave=null; }
                },
                ()=>{
                    RequirePin(RequireDocument(app),pin.DocumentIdentity,pin.Revision);
                    if (doc.IsModified || !nativeSaveSucceeded)
                        throw Blocked("checkpoint_save_unverified","Revit did not confirm a successful save and a clean active document.");
                    if (!string.Equals(Path.GetFullPath(doc.PathName),pin.Disk.GetProperty("path").GetString(),StringComparison.OrdinalIgnoreCase))
                        throw Blocked("checkpoint_path_changed","The saved document path changed; manual verification is required.");
                    savedFile=DocumentLifecycleService.LocalFile(doc.PathName,true);
                });
            var savedUtc=DateTimeOffset.UtcNow;
            object cleanup;
            try { cleanup=StageCheckpointFiles.RecordAndPrune(Runtime,backup,settings.MaxBackups,savedUtc); }
            catch(Exception ex) when(ex is IOException or UnauthorizedAccessException or InvalidOperationException)
            { cleanup=new { metadataWritten=false, removed=0, warning="checkpoint_postsave_maintenance_failed" }; }
            return state.Receipt=new { status="saved", state.OperationId, state.RequestSha256,
                documentIdentity=pin.DocumentIdentity, documentRevision=pin.Revision, pin.StageId, saved=true, authorizationSource,
                backupPath=backup.BackupPath, backupSha256=backup.Sha256, backupBytes=backup.Bytes,
                savedSha256=savedFile.GetProperty("sha256").GetString(), savedUtc, elapsedMs=clock.ElapsedMilliseconds,
                cleanup, health };
        }
        catch(Exception ex)
        {
            if (!attempt && ex is OperationCanceledException) throw;
            var reason=ex is BridgeException bridge ? bridge.Code : attempt ? "checkpoint_native_save_or_readback_failed" : "checkpoint_backup_or_attempt_failed";
            return state.Receipt=new { status=attempt?"save_outcome_unknown":"blocked_before_save", state.OperationId, state.RequestSha256,
                documentIdentity=pin.DocumentIdentity, documentRevision=pin.Revision, pin.StageId,
                saved=attempt?(bool?)null:false, reason, health, elapsedMs=clock.ElapsedMilliseconds,
                backupPath=attemptedBackupPath, backupSha256=attemptedBackupSha256, backupBytes=attemptedBackupBytes,
                note=attempt?"Do not retry. The verified backup and the immutable attempt record were retained.":"Native Save was not called." };
        }
    }

    private static (bool Complete,int Deleted) DeletionGate(Document doc, Pin pin)
    {
        if (!SavedBaselines.TryGetValue(pin.DocumentIdentity,out var baseline) || baseline.Revision>pin.Revision ||
            !string.Equals(doc.PathName,baseline.Path,StringComparison.OrdinalIgnoreCase)) return (false,0);
        var history=RevitCommandRouter.ChangeDetails(doc,baseline.Revision,128);
        return StageCheckpointSaveRules.EvaluateDeletionHistory(history,baseline.Revision,pin.Revision);
    }

    private static Document RequireDocument(UIApplication app)
    {
        var doc=app.ActiveUIDocument?.Document ?? throw Blocked("checkpoint_no_active_document","Open an existing local project first.");
        if (!doc.IsValidObject || doc.IsFamilyDocument || doc.IsLinked || doc.IsReadOnly || doc.IsReadOnlyFile || doc.IsModifiable)
            throw Blocked("checkpoint_document_not_writable","An idle writable primary project is required; no native transaction may be open.");
        if(doc.IsWorkshared || doc.IsModelInCloud)
            throw Blocked("checkpoint_worksharing_unsupported","Worksharing/cloud write ownership is not verified; use a manual save.");
        if(string.IsNullOrWhiteSpace(doc.PathName))
            throw Blocked("checkpoint_unsaved_document","This document needs a first manual Save As to a local RVT.");
        return doc;
    }

    private static void RequireIdle()
    {
        if (DocumentLifecycleService.LeaseActive || DocumentLifecycleService.ShuttingDown ||
            DocumentLifecycleService.HasQueuedDocumentCommands is null || DocumentLifecycleService.HasPendingPlans is null ||
            DocumentLifecycleService.HasQueuedDocumentCommands() || DocumentLifecycleService.HasPendingPlans())
            throw Blocked("checkpoint_busy","Finish the pending model plans and bridge writes before saving the stage.");
    }
    private static void RequireLive(Pin pin)
    {
        if (DateTimeOffset.UtcNow>=pin.ExpiresAtUtc) throw Blocked("checkpoint_expired","Read a new checkpoint preview.");
        if (ModelingModeLocal.Session.Mode!=pin.ModelingMode) throw Blocked("checkpoint_mode_changed","The mode changed; read a new checkpoint preview.");
    }
    private static void RequirePin(Document doc,string identity,long revision)
    {
        if (RevitCommandRouter.Identity(doc)!=identity || RevitCommandRouter.Revision(doc)!=revision)
            throw Blocked("checkpoint_pin_changed","The active document identity or revision changed.");
    }
    private static void RequireDisk(Pin pin)
    {
        var current=DocumentLifecycleService.LocalFile(pin.Disk.GetProperty("path").GetString()!, true);
        if(current.GetRawText()!=pin.Disk.GetRawText()) throw Blocked("checkpoint_disk_changed","The pinned on-disk RVT changed after preview.");
    }
    private static BridgeException Blocked(string code,string message)=>new(code,message);
}
