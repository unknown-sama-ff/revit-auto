using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

// No model operations: source bytes are read-locked, Revit receives only an owned copy.
// Native OpenDocumentFile/Close are synchronous and cannot be forcibly cancelled here.
internal static class ExternalFamilyMetadataService
{
    private sealed class Entry(string fingerprint)
    {
        internal readonly string Fingerprint = fingerprint;
        internal readonly DateTime Created = DateTime.UtcNow;
        internal string State = "running";
        internal object? Report;
        internal bool HasCleanupFailure;
    }
    private sealed record Existing(Document Document, string Path, bool Modified, string Identity, long Revision);
    private static readonly Dictionary<string, Entry> Runs = new(StringComparer.Ordinal);
    // A failed close is not retried automatically or forgotten by a subsequent request.
    private static readonly List<Document> Unreleased = [];
    private static string Root => Path.Combine(RuntimeFiles.Root, "families");
    private static object Envelope(string id, Entry? entry) => new { schemaVersion = 1, requestId = id,
        state = entry?.State ?? "not-found", automaticRetry = false, report = entry?.Report };
    private static Dictionary<string, object?> Field(object? value, string? reason = null) =>
        new() { ["known"] = reason is null && value is not null, ["value"] = reason is null ? value : null,
            ["reason"] = reason ?? (value is null ? "native_value_unavailable" : null) };
    private static object Error(string code, string message) => new { code, message };
    private static object Error(Exception exception) => exception switch {
        BridgeException e => Error(e.Code, ExternalFamilyMetadataRules.AuditErrorMessage(e)),
        OperationCanceledException => Error("external_family_cancelled", "Read cancelled; synchronous native calls were not forcibly interrupted."),
        Autodesk.Revit.Exceptions.OperationCanceledException => Error("external_family_native_cancelled", "Native opening was cancelled; it was not retried."),
        FileNotFoundException or DirectoryNotFoundException => Error("external_family_file_missing", "Registered audit catalog or source file is missing."),
        UnauthorizedAccessException => Error("external_family_file_inaccessible", "Registered source or task copy is inaccessible."),
        IOException => Error("external_family_file_unavailable", "Source, catalog, or task copy is locked or unavailable."),
        _ => Error("external_family_read_failed", "External asset read failed: " + exception.GetType().Name) };
    private static bool MayCaptureUnknown(Exception exception) => ExternalFamilyMetadataRules.MayCaptureUnknown(exception,
        static error => error is Autodesk.Revit.Exceptions.OperationCanceledException);
    private static Dictionary<string, object?>? EmptyMetadata(string? kind) => kind switch {
        "rfa" => new() { ["documentTitle"] = Field(null), ["ownerFamilyName"] = Field(null), ["category"] = Field(null),
            ["typeNames"] = Field(null), ["typeCount"] = Field(null), ["familyParameters"] = Field(null) },
        "rte" => new() { ["documentTitle"] = Field(null), ["instanceCounts"] = Field(null), ["symbolScope"] = Field(null),
            ["symbols"] = Field(null), ["symbolCount"] = Field(null) },
        _ => null };
    private static Dictionary<string, object?> Asset(string key) => new() {
        ["assetKey"] = key, ["kind"] = null, ["status"] = "not-scanned", ["sourceSha256"] = null,
        ["sourceBytes"] = null, ["sourceBytesUnchanged"] = null, ["sourceFormat"] = Field(null),
        ["upgradedInMemory"] = null, ["openedInBackground"] = false, ["ownershipVerified"] = false,
        ["ownedDocumentClosed"] = null, ["copyDeleted"] = null, ["metadata"] = null,
        ["ownershipEvidence"] = new Dictionary<string, object?> { ["beforeOpenDocumentCount"] = null,
            ["newDocumentVerified"] = false, ["taskCopyPathVerified"] = false, ["ownedDocumentIdentity"] = null,
            ["closeAttempted"] = false, ["nativeCloseReturned"] = null, ["ownedDocumentPresentAfterClose"] = null },
        ["error"] = null, ["cleanupError"] = null };
    private static List<Document> OpenDocuments(UIApplication app) => app.Application.Documents.Cast<Document>().ToList();
    private static bool Same(Document a, Document b) => a.IsValidObject && b.IsValidObject && a.Equals(b);
    private static bool SamePath(string a, string b) => !string.IsNullOrEmpty(a) && !string.IsNullOrEmpty(b) &&
        string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);
    private static bool IsActive(UIApplication app, Document doc) => app.ActiveUIDocument?.Document is { } active && Same(active, doc);
    private static long[] Selection(UIApplication app) => app.ActiveUIDocument!.Selection.GetElementIds().Select(id => id.Value).Order().ToArray();
    private static string Sha(Stream stream)
    {
        stream.Position = 0;
        var hash = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
        stream.Position = 0; return hash;
    }
    private static List<ExternalFamilyAsset> Catalog(string? expected, out string sha, out FileStream held)
    {
        var path = Path.Combine(Root, "audit-library.json");
        FamilyLibraryRules.EnsurePlainPath(path);
        held = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        try
        {
            FamilyLibraryRules.EnsurePlainPath(path);
            if (held.Length <= 0 || held.Length > ExternalFamilyMetadataRules.MaxCatalogBytes)
                throw new BridgeException("external_family_catalog_budget", "Audit catalog exceeds its byte budget.");
            var bytes = new byte[(int)held.Length]; held.ReadExactly(bytes);
            sha = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
            if (expected is not null && expected != sha)
                throw new BridgeException("external_family_catalog_changed", "Audit catalog differs from the reviewed hash.");
            var offset = bytes.Length >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf ? 3 : 0;
            using var json = JsonDocument.Parse(bytes.AsMemory(offset));
            return ExternalFamilyMetadataRules.Catalog(json.RootElement);
        }
        catch { held.Dispose(); throw; }
    }
    private static object ReadElectricalConnectors(Document opened, Action check)
    {
        using var manager=opened.FamilyManager;
        var numericTypes=manager.Types.Cast<FamilyType>().Take(129).ToArray();
        var connectors=NativeCollector.Run(opened,_c => _c.OfClass(typeof(ConnectorElement)).Cast<ConnectorElement>().Take(17).ToArray());
        if(numericTypes.Length>128||connectors.Length>16)throw new BridgeException("external_family_electrical_budget","Electrical port audit bounds exceeded.");
        return connectors.Where(c=>c.Domain==Domain.DomainElectrical).Select(c=>{
            check();
            var v=c.get_Parameter(BuiltInParameter.RBS_ELEC_VOLTAGE);
            var p=c.get_Parameter(BuiltInParameter.RBS_ELEC_NUMBER_OF_POLES);
            var va=v is null?null:manager.GetAssociatedFamilyParameter(v);
            var pa=p is null?null:manager.GetAssociatedFamilyParameter(p);
            double? V(double? value)=>value.HasValue?UnitUtils.ConvertFromInternalUnits(value.Value,UnitTypeId.Volts):null;
            return new {id=c.Id.Value,c.IsPrimary,
              systemClassification=c.SystemClassification.ToString(), voltageBinding=va?.Definition.Name,polesBinding=pa?.Definition.Name, ownerPartType=opened.OwnerFamily?.get_Parameter(BuiltInParameter.FAMILY_CONTENT_PART_TYPE)?.AsInteger(), panelConfiguration=opened.OwnerFamily?.get_Parameter(BuiltInParameter.RBS_ELEC_PANEL_CONFIGURATION_PARAM)?.AsValueString(), nativeVoltageV=V(v?.AsDouble()),nativePoles=p?.AsInteger(),
              types=numericTypes.Select(t=>new {name=t.Name,voltageV=V(va is null?v?.AsDouble():t.AsDouble(va)),poles=pa is null?p?.AsInteger():t.AsInteger(pa)}).ToArray() };
        }).ToArray();
    }
    public static object AuditLoadedPanels(UIApplication app, JsonElement request, CancellationToken cancellation)
    {
        const string operation = "loaded_panel_family_audit";
        if (request.ValueKind != JsonValueKind.Object ||
            request.EnumerateObject().Any(p => p.Name is not ("documentIdentity" or "expectedRevision" or "familyIds" or "symbolIds" or "censusOnly" or "existingEditorIdentity" or "loadedSymbolId")) ||
            !request.TryGetProperty("documentIdentity", out _) || !request.TryGetProperty("expectedRevision", out _))
            throw new BridgeException(operation + "_invalid_input", "Provide both document read pins and a bounded ID list.");
        var census = request.TryGetProperty("censusOnly", out var c) && c.ValueKind == JsonValueKind.True;
        if (request.TryGetProperty("censusOnly", out _) && !census)
            throw new BridgeException(operation + "_invalid_input", "censusOnly must be true when present.");
        var hasEditorIdentity = request.TryGetProperty("existingEditorIdentity", out var editorIdentity);
        var hasLoadedSymbol = request.TryGetProperty("loadedSymbolId", out var loadedSymbolId);
        if (hasEditorIdentity != hasLoadedSymbol || hasEditorIdentity && !census)
            throw new BridgeException(operation + "_invalid_input", "The paired editor identity and loaded symbol ID are only available in census mode.");
        var hasFamilies = request.TryGetProperty("familyIds", out var familiesInput);
        var hasSymbols = request.TryGetProperty("symbolIds", out var symbolsInput);
        var ids = hasFamilies ? familiesInput : symbolsInput;
        if (census ? hasFamilies || hasSymbols : hasFamilies == hasSymbols || ids.ValueKind != JsonValueKind.Array || ids.GetArrayLength() is < 1 or > 2)
            throw new BridgeException(operation + "_invalid_input", "Provide one or two loaded family IDs or type IDs, not both.");
        var familyIds = new HashSet<long>();
        if (!census) foreach (var id in ids.EnumerateArray())
            if (id.ValueKind != JsonValueKind.Number || !id.TryGetInt64(out var value) || value is < 1 or > 9007199254740991 || !familyIds.Add(value))
                throw new BridgeException(operation + "_invalid_input", "Family IDs must be distinct positive safe integers.");

        var project = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open the reviewed project first.");
        if (!project.IsValidObject || project.IsFamilyDocument || project.IsLinked || project.IsModifiable || project.IsReadOnly ||
            DocumentLifecycleService.LeaseActive || DocumentLifecycleService.ExitPosted || DocumentLifecycleService.ShuttingDown ||
            RevitCommandRouter.HasPendingPlans())
            throw new BridgeException(operation + "_document_busy", "Active project is not safe for an isolated family read.");
        var identity = RevitCommandRouter.Identity(project);
        var revision = RevitCommandRouter.Revision(project);
        DocumentReadPinRules.Validate(request, identity, revision);
        var view = app.ActiveUIDocument!.ActiveView.Id;
        var selection = Selection(app);
        var before = OpenDocuments(app).Select(d => new Existing(d, d.PathName, d.IsModified, RevitCommandRouter.Identity(d), RevitCommandRouter.Revision(d))).ToArray();
        var existingEditors = before.Where(item => item.Document.IsFamilyDocument).ToArray();
        if (existingEditors.Length > 2)
            throw new BridgeException(operation + "_editor_budget", "More than two existing family editors; no editor was opened or closed.");
        if (census)
        {
            cancellation.ThrowIfCancellationRequested();
            var editors = existingEditors.Select(item =>
            {
                var d = item.Document;
                var owner = d.OwnerFamily;
                var category = owner?.FamilyCategory;
                return new { sessionIdentity = item.Identity, ownerId = owner?.Id.Value, ownerName = owner?.Name,
                    ownerClass = owner?.GetType().Name, ownerIsEditable = owner?.IsEditable, categoryId = category?.Id.Value,
                    categoryName = category?.Name, active = IsActive(app, d), linked = d.IsLinked,
                    modified = d.IsModified, modifiable = d.IsModifiable };
            }).ToArray();
            object? comparison = null;
            if (hasEditorIdentity)
            {
                if (editorIdentity.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(editorIdentity.GetString()) ||
                    editorIdentity.GetString()!.Length > 200 || loadedSymbolId.ValueKind != JsonValueKind.Number ||
                    !loadedSymbolId.TryGetInt64(out var symbolId) || symbolId is < 1 or > 9007199254740991)
                    throw new BridgeException(operation + "_invalid_input", "Supply the exact editor session identity and one loaded electrical symbol ID.");
                var existing = existingEditors.SingleOrDefault(item => item.Identity == editorIdentity.GetString());
                var d = existing?.Document;
                var owner = d?.OwnerFamily;
                var family = (project.GetElement(new ElementId(symbolId)) as FamilySymbol)?.Family;
                const long equipment = (long)BuiltInCategory.OST_ElectricalEquipment;
                bool ownerNameMatch = family is not null && owner is not null &&
                    string.Equals(family.Name, owner.Name, StringComparison.Ordinal);
                bool titleMatch = family is not null && d is not null &&
                    (string.Equals(family.Name, d.Title, StringComparison.Ordinal) ||
                        string.Equals(family.Name + ".rfa", d.Title, StringComparison.OrdinalIgnoreCase));
                int loadedTypeCount = 0, editorTypeCount = 0;
                bool typeFingerprintMatch = false;
                if (family is not null && owner is not null && d is not null && !IsActive(app, d) &&
                    !d.IsLinked && !d.IsModifiable && family.FamilyCategory?.Id.Value == equipment &&
                    owner.FamilyCategory?.Id.Value == equipment && !ownerNameMatch && !titleMatch)
                {
                    var loadedNames = family.GetFamilySymbolIds().Take(129).Select(id => (project.GetElement(id) as FamilySymbol)?.Name).ToArray();
                    using var editorManager = d.FamilyManager;
                    using var editorTypes = editorManager.Types;
                    var editorNames = editorTypes.Cast<FamilyType>().Take(129).Select(t => t.Name).ToArray();
                    loadedTypeCount = loadedNames.Length; editorTypeCount = editorNames.Length;
                    typeFingerprintMatch = loadedTypeCount is >= 2 and <= 128 && loadedTypeCount == editorTypeCount &&
                        loadedNames.All(name => !string.IsNullOrWhiteSpace(name)) &&
                        loadedNames.Order(StringComparer.Ordinal).SequenceEqual(editorNames.Order(StringComparer.Ordinal), StringComparer.Ordinal);
                }
                var exactMatch = family is not null && owner is not null && d is not null && !IsActive(app, d) &&
                    !d.IsLinked && !d.IsModifiable &&
                    family.FamilyCategory?.Id.Value == equipment && owner.FamilyCategory?.Id.Value == equipment &&
                    (ownerNameMatch || titleMatch || typeFingerprintMatch);
                var matchEvidence = new { ownerNameMatch, titleMatch, typeFingerprintMatch, loadedTypeCount, editorTypeCount };
                if (!exactMatch || d is null || owner is null)
                    comparison = new { known = false, reason = "editor_control_identity_not_verified", matchEvidence };

                else
                {
                    var fields = new[] { BuiltInParameter.FAMILY_CONTENT_PART_TYPE, BuiltInParameter.RBS_ELEC_PANEL_CONFIGURATION_PARAM,
                        BuiltInParameter.RBS_ELEC_PANEL_NUMWIRES_PARAM, BuiltInParameter.RBS_ELEC_MAX_POLE_BREAKERS }.Select(key =>
                        {
                            var parameter = owner.get_Parameter(key);
                            return new { parameter = key.ToString(), name = parameter?.Definition.Name, value = parameter?.AsValueString(), nativeInteger = parameter?.StorageType == StorageType.Integer ? parameter.AsInteger() : (int?)null };
                        }).ToArray();
                    var connectors = ReadElectricalConnectors(d, cancellation.ThrowIfCancellationRequested);
                    var after = OpenDocuments(app);
                    if (after.Count != before.Length || !IsActive(app, project) || app.ActiveUIDocument!.ActiveView.Id != view ||
                        !Selection(app).SequenceEqual(selection) || before.Any(item => !item.Document.IsValidObject ||
                            !after.Any(doc => Same(doc, item.Document)) || item.Document.PathName != item.Path ||
                            item.Document.IsModified != item.Modified || RevitCommandRouter.Revision(item.Document) != item.Revision))
                        throw new BridgeException(operation + "_state_changed", "Existing editor comparison failed the project preservation check.");
                    comparison = new { known = true, symbolId, matchEvidence, ownerParameters = fields, electricalConnectors = connectors };
                }
            }
            return new { readOnly = true, documentIdentity = identity, documentRevision = revision,
                count = before.Length, familyEditorCount = editors.Length, editors, comparison };
        }
        if (existingEditors.Any(item => item.Document.IsModifiable || IsActive(app, item.Document)))
            throw new BridgeException(operation + "_existing_editor", "An existing editor is active or has an open edit transaction; no editor was opened or closed.");
        var families = familyIds.Select(id =>
        {
            var element = project.GetElement(new ElementId(id));
            var family = hasSymbols ? (element as FamilySymbol)?.Family : element as Family;
            return family is not null && family.IsEditable && !family.IsInPlace &&
                family.FamilyCategory?.Id.Value == (long)BuiltInCategory.OST_ElectricalEquipment ? family
                    : throw new BridgeException(operation + "_invalid_family", "Each ID must resolve to an editable loaded electrical-equipment family.", new { requestedId = id });
        }).ToArray();
        if (families.Select(f => f.Id.Value).Distinct().Count() != families.Length)
            throw new BridgeException(operation + "_invalid_family", "The selected IDs resolve to the same family.");
        foreach (var family in families)
            if (existingEditors.Any(item => string.Equals(item.Document.OwnerFamily?.Name, family.Name, StringComparison.OrdinalIgnoreCase)))
                throw new BridgeException(operation + "_possible_existing_match", "A same-named editor is already present; its provenance was not assumed.");
        var timer = Stopwatch.StartNew();
        void CheckProject()
        {
            if (!IsActive(app, project) || project.IsModifiable || app.ActiveUIDocument!.ActiveView.Id != view ||
                !Selection(app).SequenceEqual(selection) ||
                before.Any(item => !item.Document.IsValidObject || item.Document.PathName != item.Path ||
                    item.Document.IsModified != item.Modified || RevitCommandRouter.Identity(item.Document) != item.Identity ||
                    RevitCommandRouter.Revision(item.Document) != item.Revision))
                throw new BridgeException(operation + "_state_changed", "An existing document or active project view/selection changed.");
        }
        void Check()
        {
            ExternalFamilyMetadataRules.ObserveCompletion(cancellation, timer.Elapsed);
            CheckProject();
        }
        var results = new List<object>();
        foreach (var family in families)
        {
            Check();
            var id = family.Id.Value;
            var familyName = family.Name;
            if (OpenDocuments(app).Count != before.Length)
                throw new BridgeException(operation + "_document_set_changed", "Document set changed before opening a family.");
            Document? editor = null;
            bool owned = false;
            int openedCount = before.Length;
            string? failureCode = null;
            object metadata;
            try
            {
                editor = project.EditFamily(family);
                var opened = OpenDocuments(app);
                openedCount = opened.Count;
                var added = opened.Where(o => before.All(d => !Same(d.Document, o))).ToArray();
                owned = editor is not null && editor.IsValidObject && editor.IsFamilyDocument && !editor.IsLinked &&
                    !IsActive(app, editor) && before.All(d => !Same(d.Document, editor)) &&
                    added.Length == 1 && Same(added[0], editor) && openedCount == before.Length + 1;
                if (!owned || editor is null)
                    throw new BridgeException(operation + "_ownership_unknown", "EditFamily did not return the sole new background editor.");
                if (editor.OwnerFamily?.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_ElectricalEquipment)
                    throw new BridgeException(operation + "_unexpected_category", "The owned EditFamily document is not an electrical-equipment family.");

                Check();
                var owner = editor.OwnerFamily ?? throw new BridgeException(operation + "_missing_owner", "The owned editor has no readable OwnerFamily.");
                using var manager = editor.FamilyManager;
                var ownerParameters = new[] { BuiltInParameter.FAMILY_CONTENT_PART_TYPE, BuiltInParameter.RBS_ELEC_PANEL_CONFIGURATION_PARAM,
                    BuiltInParameter.RBS_ELEC_PANEL_NUMWIRES_PARAM, BuiltInParameter.RBS_ELEC_MAX_POLE_BREAKERS }.Select(key =>
                {
                    var parameter = owner.get_Parameter(key);
                    return new { parameter = key.ToString(), name = parameter?.Definition.Name, value = parameter?.AsValueString(), nativeInteger = parameter?.StorageType == StorageType.Integer ? parameter.AsInteger() : (int?)null };
                }).ToArray();
                metadata = new { ownerParameters, electricalConnectors = ReadElectricalConnectors(editor, Check) };
            }
            catch (Exception exception)
            {
                failureCode = exception is BridgeException b ? b.Code : exception.GetType().Name;
                throw;
            }
            finally
            {
                if (owned && editor is not null && (!editor.IsValidObject || IsActive(app, editor) ||
                    editor.IsLinked || !editor.Close(false) || editor.IsValidObject))
                    throw new BridgeException(operation + "_close_failed", "The owned family editor could not be proved closed without saving.");
                var after = OpenDocuments(app);
                if (after.Count != before.Length || before.Any(d => !after.Any(o => Same(d.Document, o))))
                    throw new BridgeException(operation + "_document_set_changed", "The initial document set was not restored. No unknown document was closed.",
                        new { beforeCount = before.Length, openedCount, afterCount = after.Count, backgroundEditorOwned = owned, failureCode });
                CheckProject();
            }
            results.Add(new { familyId = id, familyName, metadata, editorClosedWithoutSaving = true });
        }
        Check();
        return new { readOnly = true, documentIdentity = identity, documentRevision = revision, projectUnchanged = true,
            externalRfaOpened = false, saved = false, results };
    }
    public static object Get(UIApplication app, JsonElement request, CancellationToken cancellation, bool allowTypeProbe = false)
    {
        var input = ExternalFamilyMetadataRules.Parse(request);
        if (input.Mode == "run" && input.ProbeTypeCatalog != allowTypeProbe)
            throw new BridgeException("external_family_operation_mismatch", "Read-only metadata and owned-copy transaction probes require distinct native routes.");
        if (input.Mode == "status") return Envelope(input.RequestId, Runs.GetValueOrDefault((allowTypeProbe ? "probe:" : "") + input.RequestId));
        var runKey = (allowTypeProbe ? "probe:" : "") + input.RequestId;
        var fingerprint = ExternalFamilyMetadataRules.Fingerprint(input);
        if (Runs.TryGetValue(runKey, out var prior))
        {
            if (prior.Fingerprint != fingerprint) throw new BridgeException("external_family_request_conflict", "requestId was already used for a different request.");
            return Envelope(input.RequestId, prior);
        }
        // Do not evict a running or cleanup-failed request; no model write retry is hidden here.
        foreach (var pair in Runs.Where(p => p.Value.State != "running" && !p.Value.HasCleanupFailure && DateTime.UtcNow - p.Value.Created > TimeSpan.FromMinutes(30)).ToArray())
            Runs.Remove(pair.Key);
        if (Runs.Count >= 16) throw new BridgeException("external_family_request_capacity", "Audit recovery history is full; no external document opened.");
        var entry = new Entry(fingerprint); Runs.Add(runKey, entry);
        var results = input.AssetKeys.Select(Asset).ToList();
        var errors = new List<object>();
        string? catalogSha = null;
        bool activeUnchanged = false, existingUnchanged = false;
        List<Existing>? before = null;
        Document? project = null;
        string? identity = null, path = null;
        long revision = 0, viewId = -1;
        bool modified = false;
        long[] selection = [];
        var timer = Stopwatch.StartNew();
        void Check()
        {
            ExternalFamilyMetadataRules.ObserveCompletion(cancellation, timer.Elapsed);
            if (project is null || !project.IsValidObject || !IsActive(app, project) || project.PathName != path ||
                project.IsModified != modified || project.IsModifiable || RevitCommandRouter.Identity(project) != identity ||
                RevitCommandRouter.Revision(project) != revision || app.ActiveUIDocument!.ActiveView.Id.Value != viewId ||
                !Selection(app).SequenceEqual(selection))
                throw new BridgeException("external_family_active_state_changed", "The active project changed during external family auditing.");
            if (before is not null && before.Any(e => !e.Document.IsValidObject || e.Document.PathName != e.Path ||
                e.Document.IsModified != e.Modified || RevitCommandRouter.Identity(e.Document) != e.Identity || RevitCommandRouter.Revision(e.Document) != e.Revision))
                throw new BridgeException("external_family_active_state_changed", "An existing document changed during external family auditing.");
        }
        try
        {
            project = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open the reviewed project first.");
            if (!project.IsValidObject || project.IsFamilyDocument || project.IsModifiable || DocumentLifecycleService.LeaseActive ||
                DocumentLifecycleService.ExitPosted || DocumentLifecycleService.ShuttingDown || RevitCommandRouter.HasPendingPlans())
                throw new BridgeException("external_family_document_busy", "External audit cannot overlap a model plan or document lifecycle operation.");
            DocumentReadPinRules.Validate(request, RevitCommandRouter.Identity(project), RevitCommandRouter.Revision(project));
            identity = RevitCommandRouter.Identity(project); revision = RevitCommandRouter.Revision(project); path = project.PathName;
            modified = project.IsModified; viewId = app.ActiveUIDocument!.ActiveView.Id.Value; selection = Selection(app);
            before = OpenDocuments(app).Select(d => new Existing(d, d.PathName, d.IsModified, RevitCommandRouter.Identity(d), RevitCommandRouter.Revision(d))).ToList();
            Unreleased.RemoveAll(d => !d.IsValidObject);
            ExternalFamilyMetadataRules.RequireCleanupClear(Unreleased.Count, Runs.Values.Select(run => run.HasCleanupFailure));
            Check();
            var catalog = Catalog(input.ExpectedCatalogSha256, out var digest, out var catalogLock);
            catalogSha = digest;
            using (catalogLock)
            {
                var selected = input.AssetKeys.Select(key => catalog.SingleOrDefault(a => a.AssetKey == key)).ToArray();
                // Populate every resolvable kind before a missing key or an earlier asset stops the batch.
                for (var index = 0; index < selected.Length; index++)
                    if (selected[index] is { } asset)
                    { results[index]["kind"] = asset.Kind; results[index]["metadata"] = EmptyMetadata(asset.Kind); }
                if (selected.Any(asset => asset is null))
                    throw new BridgeException("external_family_not_registered", "An assetKey is not registered in the audit catalog.");
                long totalBytes = 0; int totalTypes = 0;
                for (var index = 0; index < selected.Length; index++)
                {
                    Check();
                    var stop = ReadOne(app, selected[index]!, results[index], before, input.RequestId, index, cancellation, Check, input.ProbeTypeCatalog, input.IncludeFamilyGeometry, ref totalBytes, ref totalTypes);
                    if (stop) break;
                }
            }
        }
        catch (Exception exception) { errors.Add(Error(exception)); }
        // Final preservation checks run even after cancellation/read errors, without cancelling cleanup.
        try
        {
            activeUnchanged = project is not null && project.IsValidObject && IsActive(app, project) && project.PathName == path &&
                project.IsModified == modified && !project.IsModifiable && RevitCommandRouter.Identity(project) == identity &&
                RevitCommandRouter.Revision(project) == revision && app.ActiveUIDocument!.ActiveView.Id.Value == viewId && Selection(app).SequenceEqual(selection);
            var current = OpenDocuments(app);
            existingUnchanged = before is not null && current.Count == before.Count && before.All(e => e.Document.IsValidObject &&
                current.Any(d => Same(d, e.Document)) && e.Document.PathName == e.Path && e.Document.IsModified == e.Modified &&
                RevitCommandRouter.Identity(e.Document) == e.Identity && RevitCommandRouter.Revision(e.Document) == e.Revision);
        }
        catch (Exception exception) { errors.Add(Error("external_family_final_state_unknown", exception.GetType().Name)); }
        if (!activeUnchanged || !existingUnchanged) errors.Add(Error("external_family_state_not_preserved", "Active or existing document preservation was not verified."));
        var complete = errors.Count == 0 && results.All(a => Equals(a["status"], "complete")) && activeUnchanged && existingUnchanged;
        entry.Report = new { readOnly = !input.ProbeTypeCatalog, planCreated = false, modelWritesRequested = false, familyLoaded = false,
            automaticSave = false, automaticRetry = false, externalReferenceIsolationVerified = false,
            documentIdentity = input.DocumentIdentity!, documentRevision = input.ExpectedRevision!.Value,
            catalogSha256 = catalogSha, activeProjectUnchanged = activeUnchanged, existingDocumentsUnchanged = existingUnchanged,
            complete, results, errors };
        if (JsonSerializer.SerializeToUtf8Bytes(entry.Report).Length > ExternalFamilyMetadataRules.MaxResultBytes - 1024)
        {
            foreach (var result in results) { result["status"] = "failed"; result["metadata"] = EmptyMetadata(result["kind"] as string); result["error"] ??= Error("external_family_output_budget", "Native report exceeded its byte budget."); }
            errors.Add(Error("external_family_output_budget", "Native report exceeded its byte budget; metadata was not certified."));
            entry.Report = new { readOnly = !input.ProbeTypeCatalog, planCreated = false, modelWritesRequested = false, familyLoaded = false,
                automaticSave = false, automaticRetry = false, externalReferenceIsolationVerified = false,
                documentIdentity = input.DocumentIdentity!, documentRevision = input.ExpectedRevision!.Value,
                catalogSha256 = catalogSha, activeProjectUnchanged = activeUnchanged, existingDocumentsUnchanged = existingUnchanged,
                complete = false, results, errors };
            complete = false;
        }
        entry.State = complete ? "completed" : "failed";
        entry.HasCleanupFailure = results.Any(a => a["cleanupError"] is not null);
        return Envelope(input.RequestId, entry);
    }
    // Explicit diagnostic: only an owned, background RFA byte-copy is transacted.
    // The transaction must roll back; no type is persisted or loaded into the project.
    private static object ProbeTypeCatalog(Document copy, ExternalFamilyAsset audited, Action check)
    {
        using var snapshot = FamilyCatalogSnapshot.Open(Path.Combine(Root, "library.json"));
        var asset = snapshot.Assets.SingleOrDefault(a => a.FamilyKey == audited.AssetKey &&
            a.Sha256 == audited.Sha256 && a.RelativePath == audited.RelativePath && a.TypeCatalogSha256 is not null)
            ?? throw new BridgeException("type_catalog_not_pinned", "Audit and load catalogs do not pin the same family and sidecar.");
        using var file = FamilyLibraryRules.OpenVerifiedTypeCatalog(Root, asset)!;
        var bytes = new byte[(int)file.Length];
        file.ReadExactly(bytes);
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        var encoding = bytes.AsSpan().StartsWith(new byte[] {255,254}) ? new UnicodeEncoding(false, true, true)
            : bytes.AsSpan().StartsWith(new byte[] {239,187,191}) ? new UTF8Encoding(true, true)
            : Encoding.GetEncoding(936, EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback);
        var lines = encoding.GetString(bytes).TrimStart('\uFEFF').Split(['\r','\n'], StringSplitOptions.RemoveEmptyEntries);
        static BridgeException Unsupported() => new("type_catalog_probe_unsupported", "Only bounded unquoted type rows with length in millimeters and explicit named material are supported.");
        if (lines.Length is < 2 or > 33 || lines.Any(l => l.Contains('"'))) throw Unsupported();
        var headers = lines[0].Split(',');
        if (headers.Length is < 2 or > 33 || headers[0] != "") throw Unsupported();
        var columns = headers.Skip(1).Select(h => h.Split("##", StringSplitOptions.None)).ToArray();
        if (columns.Any(c => c.Length != 3 || c[0].Length is < 1 or > 200 ||
            !(c[1] == "LENGTH" && c[2] == "MILLIMETERS" || c[1] == "OTHER" && c[2] == "")) ||
            columns.Select(c => c[0]).Distinct(StringComparer.Ordinal).Count() != columns.Length) throw Unsupported();
        var rows = lines.Skip(1).Select(l => l.Split(',')).ToArray();
        if (rows.Any(r => r.Length != headers.Length || r.Any(v => v.Length is < 1 or > 200)) ||
            !rows.Select(r => r[0]).Order(StringComparer.Ordinal).SequenceEqual(asset.RequiredTypes.Order(StringComparer.Ordinal))) throw Unsupported();
        using var manager = copy.FamilyManager;
        var parameters = columns.Select(c => {
            var p = manager.GetParameters().Where(p => p.Definition.Name == c[0]).Take(2).ToArray();
            if (p.Length != 1 || p[0].IsInstance || p[0].IsReadOnly || p[0].IsReporting || p[0].IsDeterminedByFormula ||
                (c[1] == "LENGTH" ? p[0].StorageType != StorageType.Double || p[0].Definition.GetDataType() != SpecTypeId.Length
                 : p[0].StorageType != StorageType.ElementId || p[0].Definition.GetDataType() != SpecTypeId.Reference.Material)) throw Unsupported();
            return p[0];
        }).ToArray();
        using var collected = new FilteredElementCollector(copy);
        var materials = collected.OfClass(typeof(Material)).Cast<Material>().ToLookup(m => m.Name, StringComparer.Ordinal);
        var output = new List<object>();
        using var transaction = new Transaction(copy, "Probe registered type catalog in disposable family");
        if (transaction.Start() != TransactionStatus.Started) throw new BridgeException("type_catalog_probe_transaction", "Could not start isolated family transaction.");
        RevitTransactionRunner.Attach(transaction, FailurePolicyMode.StrictZeroWarnings);
        try
        {
            foreach (var row in rows)
            {
                check();
                var type = manager.NewType(row[0]);
                var values = new List<object>();
                for (int i = 0; i < parameters.Length; i++)
                {
                    var p = parameters[i]; var value = row[i + 1]; var parameter = columns[i][0];
                    if (columns[i][1] == "LENGTH")
                    {
                        if (!double.TryParse(value, NumberStyles.Float, CultureInfo.InvariantCulture, out var mm) ||
                            !double.IsFinite(mm) || Math.Abs(mm) > 10000000) throw Unsupported();
                        manager.Set(p, UnitUtils.ConvertToInternalUnits(mm, UnitTypeId.Millimeters));
                    }
                    else
                    {
                        var matching = materials[value].Take(2).ToArray();
                        if (matching.Length == 1) manager.Set(p, matching[0].Id);
                    }
                }
                copy.Regenerate();
                var passed = type.Name == row[0];
                for (int i = 0; i < parameters.Length; i++)
                {
                    var p = parameters[i]; var value = row[i + 1]; var parameter = columns[i][0];
                    string? actual;
                    bool matched;
                    if (columns[i][1] == "LENGTH")
                    {
                        var mm = type.AsDouble(p) is double raw ? UnitUtils.ConvertFromInternalUnits(raw, UnitTypeId.Millimeters) : (double?)null;
                        actual = mm?.ToString("G17", CultureInfo.InvariantCulture);
                        matched = mm is double read && Math.Abs(read - double.Parse(value, CultureInfo.InvariantCulture)) <= 0.1;
                    }
                    else
                    {
                        actual = type.AsElementId(p) is ElementId id ? (copy.GetElement(id) as Material)?.Name : null;
                        matched = materials[value].Take(2).Count() == 1 && actual == value;
                    }
                    passed &= matched;
                    values.Add(new { parameter, expected = value, actual, matched });
                }
                output.Add(new { name = row[0], nativeName = type.Name, passed, values });
            }
        }
        finally
        {
            if (transaction.GetStatus() != TransactionStatus.Started || transaction.RollBack() != TransactionStatus.RolledBack)
                throw new BridgeException("type_catalog_probe_rollback", "Native rollback was not verified; no result is certified.");
        }
        return new { rolledBack = true, rows = output };
    }
    private sealed record LocalPoint(double X, double Y, double Z);
    private sealed record LocalFace(long ElementId, double AreaMm2, LocalPoint Normal, LocalPoint OriginMm);
    private sealed record LocalCylinder(long ElementId, double RadiusMm, LocalPoint Axis, LocalPoint OriginMm);
    // Analytic axes used to compare existing host bolts to exact family holes, not envelope centers.
    private static void WalkSolids(GeometryElement source, Action check, Action<Solid> visit, ref int seen, int depth = 0)
    {
        if (depth > 12) throw GeometryBudget();
        foreach (var obj in source)
        {
            check();
            if (++seen > 4096) throw GeometryBudget();
            if (obj is GeometryInstance instance)
            {
                using var nested = instance.GetInstanceGeometry();
                if (nested is not null) WalkSolids(nested, check, visit, ref seen, depth + 1);
            }
            else if (obj is Solid solid && solid.Faces.Size > 0 && solid.Volume > 0) visit(solid);
        }
    }
    private static LocalPoint Point(XYZ p, double scale) => new(p.X * scale, p.Y * scale, p.Z * scale);
    private static BridgeException GeometryBudget() =>
        new("external_family_geometry_budget", "Bounded native geometry scope was exceeded.");
    private static void ReadCylinder(Face face, long elementId, List<LocalCylinder> cylinders)
    {
        if (face is not CylindricalFace cylinder) return;
        if (cylinders.Count == 512) throw GeometryBudget();
        var radius = cylinder.get_Radius(0).GetLength() * 304.8;
        if (!double.IsFinite(radius) || radius <= 0) throw new BridgeException("invalid_native_cylinder", "Native radius is invalid.");
        cylinders.Add(new(elementId, radius, Point(cylinder.Axis, 1), Point(cylinder.Origin, 304.8)));
    }
    internal static object ReadInstanceCylinders(Element element, Action check)
    {
        var result = new List<LocalCylinder>();
        using var options = new Options { DetailLevel = ViewDetailLevel.Fine };
        using var geometry = element.get_Geometry(options);
        int seen = 0, faces = 0;
        if (geometry is not null)
            WalkSolids(geometry, check, solid => {
                foreach (Face face in solid.Faces) {
                    check();
                    if (++faces > 4096) throw GeometryBudget();
                    ReadCylinder(face, element.Id.Value, result);
                }
            }, ref seen);
        return new { coordinates = "project-internal-mm", geometricEvidenceAvailable = geometry is not null,
            faceCount = faces, cylinders = result };
    }
    private static object ReadFamilyGeometry(Document doc, Action check)
    {
        const int maxPlanes = 128, maxObjects = 4096, maxPlanarFaces = 128;
        var planes = new List<object>();
        using (var _fec = new FilteredElementCollector(doc))
        foreach (ReferencePlane reference in _fec.OfClass(typeof(ReferencePlane)))
        {
            check();
            if (planes.Count == maxPlanes) throw GeometryBudget();
            using var plane = reference.GetPlane();
            var name = reference.Name;
            ExternalFamilyMetadataRules.NativeString(name);
            using var flag = reference.get_Parameter(BuiltInParameter.DATUM_PLANE_DEFINES_ORIGIN);
            planes.Add(new { id = reference.Id.Value, name, definesOrigin = flag?.StorageType == StorageType.Integer
                ? (bool?)(flag.AsInteger() != 0) : null, originMm = Point(plane.Origin, 304.8), normal = Point(plane.Normal, 1) });
        }
        using var options = new Options { DetailLevel = ViewDetailLevel.Fine };
        var faces = new List<LocalFace>();
        var cylinders = new List<LocalCylinder>();
        var solidCount = 0;
        var seen = 0; var faceCount = 0;
        foreach (var cls in new[] { typeof(GenericForm), typeof(FamilyInstance) })
        using (var _fec2 = new FilteredElementCollector(doc))
        foreach (var element in _fec2.OfClass(cls).WhereElementIsNotElementType())
        {
            check();
            if (++seen > maxObjects) throw GeometryBudget();
            if (element is GenericForm form && !form.IsSolid) continue;
            using var geometry = element.get_Geometry(options);
            if (geometry is not null)
                WalkSolids(geometry, check, solid => {
                    solidCount++;
                    foreach (Face face in solid.Faces) {
                        check();
                        if (++faceCount > maxObjects) throw GeometryBudget();
                        if (face is PlanarFace planar && double.IsFinite(planar.Area) && planar.Area > 0)
                            faces.Add(new(element.Id.Value, planar.Area * 304.8 * 304.8, Point(planar.FaceNormal, 1), Point(planar.Origin, 304.8)));
                        ReadCylinder(face, element.Id.Value, cylinders);
                    }
                }, ref seen);
        }
        return new { coordinates = "owned-family-local-mm", placementType = doc.OwnerFamily?.FamilyPlacementType.ToString(),
            referencePlanes = planes, solidCount, planarFaceCount = faces.Count, facesTruncated = faces.Count > maxPlanarFaces,
            planarFacesByArea = faces.OrderByDescending(x => x.AreaMm2).Take(maxPlanarFaces).ToArray(), cylinders };
    }
    private static bool ReadOne(UIApplication app, ExternalFamilyAsset asset, Dictionary<string, object?> result,
        List<Existing> before, string requestId, int index, CancellationToken cancellation, Action check,
        bool probeTypeCatalog, bool includeFamilyGeometry, ref long totalBytes, ref int totalTypes)
    {
        FileStream? source = null, stageLock = null; Document? opened = null; bool owned = false, stop = false;
        string? ownedSessionId = null;
        string? staged = null; bool stageCreated = false;
        var evidence = (Dictionary<string, object?>)result["ownershipEvidence"]!;
        result["status"] = "failed";
        try
        {
            check();
            var extension = "." + asset.Kind;
            var sourcePath = FamilyLibraryRules.Resolve(Root, asset.RelativePath, extension);
            if (before.Any(e => SamePath(e.Path, sourcePath))) throw new BridgeException("external_family_already_open", "The registered source is already an open document.");
            ExternalFamilyMetadataRules.AddFileBytes(totalBytes, new FileInfo(sourcePath).Length);
            source = FamilyLibraryRules.OpenVerified(Root, asset.RelativePath, asset.Sha256, extension);
            totalBytes = ExternalFamilyMetadataRules.AddFileBytes(totalBytes, source.Length);
            result["sourceSha256"] = asset.Sha256; result["sourceBytes"] = source.Length;
            var stageRoot = Path.Combine(RuntimeFiles.DirectoryPath, "external-family-audit", requestId,
                index.ToString(System.Globalization.CultureInfo.InvariantCulture));
            FamilyLibraryRules.EnsurePlainPath(stageRoot); Directory.CreateDirectory(stageRoot); FamilyLibraryRules.EnsurePlainPath(stageRoot);
            // Preserve the source basename: Revit document titles/owner metadata can
            // depend on the opened filename. The per-index directory supplies uniqueness.
            staged = Path.Combine(stageRoot, Path.GetFileName(sourcePath));
            using (var target = new FileStream(staged, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                stageCreated = true; source.CopyTo(target); target.Flush(true);
                if (target.Length != source.Length || Sha(target) != asset.Sha256)
                    throw new BridgeException("external_family_copy_changed", "Task copy is not byte-identical to the registered source.");
            }
            FamilyLibraryRules.EnsurePlainPath(staged);
            stageLock = new FileStream(staged, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (Sha(stageLock) != asset.Sha256) throw new BridgeException("external_family_copy_changed", "Task copy changed before native read.");
            using (var info = BasicFileInfo.Extract(staged))
            {
                var format = info.Format; ExternalFamilyMetadataRules.NativeString(format);
                result["sourceFormat"] = Field(format);
                if (info.IsWorkshared || info.IsSavedInLaterVersion || !int.TryParse(format, out var year) ||
                    !int.TryParse(app.Application.VersionNumber, out var running))
                    throw new BridgeException("external_family_header_unsupported", "Asset version or worksharing header is unsupported or unknown.");
                result["upgradedInMemory"] = year < running;
            }
            if (asset.Kind == "rte")
            {
                int? storedReferences;
                TemplateFileReferenceSummary? referenceSummary = null;
                try
                {
                    // Read only. A null record does not establish external-resource isolation.
                    using var transmission = TransmissionData.ReadTransmissionData(ModelPathUtils.ConvertUserVisiblePathToModelPath(staged));
                    if (transmission is null) storedReferences = null;
                    else
                    {
                        var ids = transmission.GetAllExternalFileReferenceIds();
                        storedReferences = ids.Count;
                        referenceSummary = ExternalFamilyMetadataRules.InspectTemplateReferences(ids, id => {
                            try { return transmission.GetLastSavedReferenceData(id)?.ExternalFileReferenceType.ToString(); }
                            catch (Exception exception) when (MayCaptureUnknown(exception)) { return null; }
                        }, check);
                    }
                }
                catch (Exception exception) when (MayCaptureUnknown(exception))
                { throw new BridgeException("external_template_reference_preflight_failed", "Stored external file references could not be read; template left closed."); }
                ExternalFamilyMetadataRules.RequireTemplateFileReferencePreflight(true, storedReferences, referenceSummary);
            }
            check();
            // Snapshot immediately before native open, not only at batch start.
            var immediatelyBefore = OpenDocuments(app);
            evidence["beforeOpenDocumentCount"] = immediatelyBefore.Count;
            if (immediatelyBefore.Any(d => SamePath(d.PathName, staged) || SamePath(d.PathName, sourcePath)))
                throw new BridgeException("external_family_already_open", "Source or task copy is already open; it is not owned by this call.");
            opened = app.Application.OpenDocumentFile(staged);
            evidence["newDocumentVerified"] = opened is not null && opened.IsValidObject && !immediatelyBefore.Any(d => Same(d, opened));
            evidence["taskCopyPathVerified"] = opened is not null && opened.IsValidObject && SamePath(opened.PathName, staged);
            if (opened is null || !opened.IsValidObject || immediatelyBefore.Any(d => Same(d, opened)) ||
                !SamePath(opened.PathName, staged) || IsActive(app, opened) || opened.IsLinked)
            {
                stop = true;
                if (opened is not null && opened.IsValidObject && !immediatelyBefore.Any(d => Same(d, opened))) Unreleased.Add(opened);
                result["cleanupError"] = Error("external_family_ownership_unknown", "Native open did not yield a safely closable owned document.");
                throw new BridgeException("external_family_ownership_unknown", "Native open did not yield a newly owned background document.");
            }
            owned = true; Unreleased.Add(opened);
            ownedSessionId = RevitCommandRouter.Identity(opened);
            evidence["ownedDocumentIdentity"] = ownedSessionId;
            result["ownershipVerified"] = true; result["openedInBackground"] = true;
            check();
            if (opened.IsFamilyDocument != (asset.Kind == "rfa"))
                throw new BridgeException("external_family_document_type", "Registered asset did not open as its declared document kind.");
            var meta = (Dictionary<string, object?>)result["metadata"]!;
            void Read(string key, Func<object?> getter)
            {
                check();
                try { meta[key] = Field(getter()); }
                catch (Exception exception) when (MayCaptureUnknown(exception))
                { meta[key] = Field(null, exception is BridgeException b ? b.Code : exception.GetType().Name); }
            }
            Read("documentTitle", () => { var title = opened.Title; ExternalFamilyMetadataRules.NativeString(title); return title; });
            if (asset.Kind == "rte")
            {
                Read("instanceCounts", () => {
                    var counts = new List<object>();
                    foreach (var category in new[] { BuiltInCategory.OST_Walls, BuiltInCategory.OST_Windows, BuiltInCategory.OST_LightingFixtures })
                    {
                        check();
                        using var collector = new FilteredElementCollector(opened);
                        counts.Add(new { category = category.ToString(), count = collector.OfCategory(category).WhereElementIsNotElementType().GetElementCount() });
                    }
                    return counts;
                });
                var symbols = new List<(long Id, long CategoryId, string CategoryName, string FamilyName, string TypeName, string SourceId)>();
                try
                {
                    using var collector = new FilteredElementCollector(opened);
                    foreach (FamilySymbol symbol in collector.OfClass(typeof(FamilySymbol)))
                    {
                        check();
                        var category = symbol.Category;
                        if (category is null) continue;
                        var categoryName = category.Name;
                        ExternalFamilyMetadataRules.NativeString(categoryName);
                        if (!ExternalFamilyMetadataRules.TemplateCategoryMatches(categoryName)) continue;
                        ExternalFamilyMetadataRules.RequireRowCapacity(symbols.Count, totalTypes);
                        var familyName = symbol.FamilyName; var typeName = symbol.Name;
                        ExternalFamilyMetadataRules.NativeString(familyName); ExternalFamilyMetadataRules.NativeString(typeName);
                        var id = symbol.Id.Value;
                        symbols.Add((id, ExternalFamilyMetadataRules.CategoryId(category.Id.Value), categoryName, familyName, typeName, ExternalFamilyMetadataRules.SourceElementId(id)));
                    }
                    meta["symbols"] = Field(symbols.OrderBy(symbol => symbol.Id).Select(symbol => new {
                        category = new { id = symbol.CategoryId, name = symbol.CategoryName }, familyName = symbol.FamilyName,
                        typeName = symbol.TypeName, sourceElementId = symbol.SourceId }).ToArray());
                    meta["symbolCount"] = Field(symbols.Count);
                    meta["symbolScope"] = Field(ExternalFamilyMetadataRules.TemplateSymbolScope);
                }
                catch (Exception exception) when (MayCaptureUnknown(exception))
                {
                    var reason = exception is BridgeException b ? b.Code : exception.GetType().Name;
                    meta["symbols"] = Field(null, reason); meta["symbolCount"] = Field(null, reason); meta["symbolScope"] = Field(null, reason);
                }
                finally { totalTypes += symbols.Count; }
            }
            else
            {
                Read("ownerFamilyName", () => { var name = opened.OwnerFamily?.Name; ExternalFamilyMetadataRules.NativeString(name); return name; });
                Read("category", () => {
                    var category = opened.OwnerFamily?.FamilyCategory;
                    if (category is null) throw new BridgeException("external_family_category_unknown", "Native owner category is unavailable.");
                    var name = category.Name; ExternalFamilyMetadataRules.NativeString(name); return new { id = category.Id.Value, name };
                });
                Read("familyParameters", () => {
                    using var manager = opened.FamilyManager;
                    var rows = new List<object>();
                    foreach (var parameter in manager.GetParameters())
                    {
                        check();
                        if (rows.Count == 128)
                            throw new BridgeException("external_family_parameter_budget", "Native family parameter inventory exceeds 128 rows.");
                        var definition = parameter.Definition;
                        var name = definition.Name;
                        ExternalFamilyMetadataRules.NativeString(name);
                        var dataType = definition.GetDataType().TypeId;
                        ExternalFamilyMetadataRules.NativeString(dataType);
                        rows.Add(new { name, dataType, storageType = parameter.StorageType.ToString(),
                            isInstance = parameter.IsInstance, isReadOnly = parameter.IsReadOnly,
                            isReporting = parameter.IsReporting, isFormulaDriven = parameter.IsDeterminedByFormula });
                    }
                    return rows;
                });
                if(opened.OwnerFamily?.FamilyCategory?.Id.Value is (long)BuiltInCategory.OST_ElectricalEquipment or (long)BuiltInCategory.OST_LightingFixtures)
                    Read("electricalConnectors", () => ReadElectricalConnectors(opened, check));
                if (probeTypeCatalog)
                    Read("typeCatalogProbe", () => ProbeTypeCatalog(opened, asset, check));
                if (includeFamilyGeometry)
                    Read("familyGeometry", () => ReadFamilyGeometry(opened, check));
                var names = new List<string>();
                try
                {
                    using var manager = opened.FamilyManager;
                    using var types = manager.Types;
                    foreach (FamilyType type in types)
                    {
                        check();
                        ExternalFamilyMetadataRules.RequireRowCapacity(names.Count, totalTypes);
                        var name = type.Name; ExternalFamilyMetadataRules.NativeString(name); names.Add(name);
                    }
                    meta["typeNames"] = Field(names.Order(StringComparer.Ordinal).ToArray()); meta["typeCount"] = Field(names.Count);
                }
                catch (Exception exception) when (MayCaptureUnknown(exception))
                {
                    var reason = exception is BridgeException b ? b.Code : exception.GetType().Name;
                    meta["typeNames"] = Field(null, reason); meta["typeCount"] = Field(null, reason);
                }
                finally { totalTypes += names.Count; }
            }
            check();
            if (meta.Where(f => f.Key != "familyParameters" && f.Key != "typeCatalogProbe" && f.Key != "familyGeometry" && f.Key != "electricalConnectors").Any(f => !Equals(((Dictionary<string, object?>)f.Value!)["known"], true)))
                throw new BridgeException("external_family_metadata_incomplete", "One or more native metadata fields remain unknown.");
            result["status"] = "complete";
        }
        catch (Exception exception)
        {
            result["error"] = Error(exception);
            if (exception is OperationCanceledException or Autodesk.Revit.Exceptions.OperationCanceledException || exception is BridgeException b && b.Code is "external_family_active_state_changed" or "external_family_time_budget") stop = true;
            // An exception from Open may have left a document behind without a returned owner.
            if (opened is null && staged is not null)
            {
                try { var unknown = OpenDocuments(app).Where(d => SamePath(d.PathName, staged)).ToArray(); if (unknown.Length != 0) { Unreleased.AddRange(unknown); stop = true; result["cleanupError"] = Error("external_family_ownership_unknown", "Task-path document exists without a verified returned owner; it was not closed."); } }
                catch { stop = true; result["cleanupError"] = Error("external_family_ownership_unknown", "Open document ownership could not be determined."); }
            }
        }
        finally
        {
            if (owned && opened is not null)
            {
                try
                {
                    if (!ExternalFamilyMetadataRules.MayClose(owned, opened.IsValidObject, IsActive(app, opened), opened.IsLinked))
                        throw new BridgeException("external_family_close_refused", "Task document is no longer a closable background document.");
                    evidence["closeAttempted"] = true;
                    var closed = opened.Close(false); evidence["nativeCloseReturned"] = closed;
                    var stillPresent = OpenDocuments(app).Any(d => RevitCommandRouter.Identity(d) == ownedSessionId);
                    evidence["ownedDocumentPresentAfterClose"] = stillPresent;
                    var released = closed && !opened.IsValidObject && !stillPresent;
                    result["ownedDocumentClosed"] = released;
                    if (!released) throw new BridgeException("external_family_close_failed", "Close(false) did not prove task document release.");
                    Unreleased.RemoveAll(d => ReferenceEquals(d, opened));
                }
                catch (Exception exception) { result["ownedDocumentClosed"] = false; result["cleanupError"] = Error(exception); stop = true; }
            }
            stageLock?.Dispose();
            if (source is not null)
            {
                try { result["sourceBytesUnchanged"] = Sha(source) == asset.Sha256; }
                catch { result["sourceBytesUnchanged"] = false; }
                source.Dispose();
                if (!Equals(result["sourceBytesUnchanged"], true)) { result["error"] ??= Error("external_family_source_changed", "Source bytes could not be verified unchanged."); stop = true; }
            }
            if (stageCreated && staged is not null && result["cleanupError"] is null && (!owned || Equals(result["ownedDocumentClosed"], true)))
            {
                try { FamilyLibraryRules.EnsurePlainPath(staged); File.Delete(staged); result["copyDeleted"] = !File.Exists(staged); if (!Equals(result["copyDeleted"], true)) throw new IOException("Task copy remains."); }
                catch { result["copyDeleted"] = false; result["cleanupError"] = Error("external_family_copy_cleanup_failed", "Task copy could not be removed after safe document release."); stop = true; }
            }
            if (result["error"] is not null || result["cleanupError"] is not null) result["status"] = "failed";
        }
        // Close(false), source hashing and copy removal are intentionally not
        // interrupted. Once they return, late cancellation/deadline still defeats
        // completion without replacing an earlier read or cleanup failure.
        try { check(); }
        catch (Exception exception)
        {
            result["error"] ??= Error(exception);
            result["status"] = "failed";
            stop = true;
        }
        return stop;
    }
}
