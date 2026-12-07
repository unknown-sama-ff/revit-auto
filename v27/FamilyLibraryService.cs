using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class FamilyLibraryService
{
    private static string Root => Path.Combine(RuntimeFiles.Root, "families");
    private static FamilyCatalogSnapshot ReadCatalog() => FamilyCatalogSnapshot.Open(Path.Combine(Root, "library.json"));
    internal static object Catalog(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        RequireProjectDocument(doc);
        using var snapshot = ReadCatalog();
        var identity = RevitCommandRouter.Identity(doc);
        var revision = RevitCommandRouter.Revision(doc);
        if (JsonDefaults.String(parameters, "documentIdentity") is { } expected && expected != identity)
            throw new BridgeException("document_changed", "Read the current project before querying approved family assets.");
        if (JsonDefaults.Int64(parameters, "expectedRevision") is long r && r != revision)
            throw new BridgeException("document_revision_changed", "The project changed before querying approved family assets.");
        return new { documentIdentity = identity, documentRevision = revision, catalogSha256 = snapshot.Sha256, assets = snapshot.Assets.Select(asset => new {
            familyKey = asset.FamilyKey, sha256 = asset.Sha256, expectedFamilyName = asset.ExpectedFamilyName,
            expectedCategoryId = asset.ExpectedCategoryId, requiredTypes = asset.RequiredTypes, typeCatalogSha256 = asset.TypeCatalogSha256,
            byteVerification = "rechecked-before-preview-and-held-read-only-during-load" }).ToArray(),
            readOnly = true, filePathsExposed = false, note = "Local manifest is the asset whitelist; no RFA is loaded by this catalog read. Family metadata is verified after loading within the approved transaction." };
    }
    private static FamilyAsset Asset(FamilyCatalogSnapshot snapshot, FamilyLoadInput input)
    {
        FamilyLibraryRules.MatchCatalogHash(snapshot.Sha256, input.CatalogSha256);
        var asset = snapshot.Assets.SingleOrDefault(asset => asset.FamilyKey == input.FamilyKey)
            ?? throw new BridgeException("family_not_registered", "familyKey is not in the local approved catalog.");
        FamilyLibraryRules.Match(asset, input);
        return asset;
    }
    private static void RequireProjectDocument(Document doc)
    {
        if (!doc.IsValidObject) throw new BridgeException("no_active_document", "The active project is no longer valid.");
        if (doc.IsFamilyDocument) throw new BridgeException("invalid_document_type", "Family loading is supported only in project documents.");
        if (doc.IsReadOnly) throw new BridgeException("document_read_only", "The active project is read-only.");
    }
    private static Family? Existing(Document doc, string exactName)
    {
        var matches = new FilteredElementCollector(doc).OfClass(typeof(Family)).Cast<Family>().Where(f => f.Name == exactName).Take(2).ToArray();
        if (matches.Length > 1) throw new BridgeException("family_name_ambiguous", "Multiple exact family names exist; no family is selected.");
        return matches.SingleOrDefault();
    }
    private static bool Shared(Family family)
    {
        var parameter = family.get_Parameter(BuiltInParameter.FAMILY_SHARED);
        if (parameter is not { StorageType: StorageType.Integer, HasValue: true })
            throw new BridgeException("family_shared_state_unknown", "Native shared-family state is unavailable; do not assume ordinary family loading is safe.");
        return parameter.AsInteger() != 0;
    }
    private static void Verify(Document doc, Family family, FamilyLoadInput input)
    {
        if (family.Name != input.ExpectedFamilyName || family.FamilyCategory?.Id.Value != input.ExpectedCategoryId)
            throw new BridgeException("family_metadata_mismatch", "Native family name/category differs from the reviewed catalog; the whole transaction must roll back.");
        if (Shared(family)) throw new BridgeException("shared_family_not_supported", "Shared-family loading requires a separately reviewed strategy; this loader refuses it.");
        var symbols = family.GetFamilySymbolIds().Select(id => doc.GetElement(id) as FamilySymbol).ToArray();
        if (input.RequiredTypes.Length == 0 && (symbols.Length != 1 || symbols[0] is null))
            throw new BridgeException("family_default_symbol_count_mismatch", "Reviewed default-only RFA did not load exactly one native symbol. The whole transaction must roll back.");
        var types = symbols.Select(symbol => symbol?.Name).ToHashSet(StringComparer.Ordinal);
        if (input.RequiredTypes.Any(type => !types.Contains(type)))
            throw new BridgeException("family_types_missing", "Native family lacks required reviewed type names; do not commit partial family loading.");
    }
    private static void VerifyExistingReplacementTarget(Family family, FamilyLoadInput input)
    {
        if (family.Name != input.ExpectedFamilyName || family.FamilyCategory?.Id.Value != input.ExpectedCategoryId)
            throw new BridgeException("family_replacement_target_mismatch", "The existing replacement target name/category differs from the reviewed catalog; create a new preview.");
        if (Shared(family)) throw new BridgeException("shared_family_not_supported", "Existing shared family is not handled by ordinary replacement.");
    }
    internal static object Validate(Document doc, JsonElement operation)
    {
        var input = FamilyLibraryRules.Operation(operation);
        RequireProjectDocument(doc);
        using var snapshot = ReadCatalog();
        var asset = Asset(snapshot, input);
        using var file = FamilyLibraryRules.OpenVerified(Root, asset);
        using var typeCatalog = FamilyLibraryRules.OpenVerifiedTypeCatalog(Root, asset);
        if (typeCatalog is not null && input.ConflictPolicy == "replace")
            throw new BridgeException("family_type_catalog_replace_unsupported", "A declared type catalog cannot replace an existing family; review additive or keep-existing scope first.");
        var existing = Existing(doc, input.ExpectedFamilyName);
        if (existing is not null)
        {
            if (Shared(existing)) throw new BridgeException("shared_family_not_supported", "Existing shared family is not handled by ordinary loading.");
            if (input.ConflictPolicy == "reject") throw new BridgeException("family_already_loaded", "The exact family already exists. Explicitly review keep_existing or replace before a new preview.");
            if (input.ConflictPolicy == "keep_existing") Verify(doc, existing, input);
            if (input.ConflictPolicy == "replace") VerifyExistingReplacementTarget(existing, input);
        }
        var typeIds = existing?.GetFamilySymbolIds().Select(id => id.Value).ToHashSet() ?? [];
        var affected = typeIds.Count == 0 ? [] : new FilteredElementCollector(doc).OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()
            .Where(instance => typeIds.Contains(instance.GetTypeId().Value)).Select(instance => instance.Id.Value).ToArray();
        return new { familyKey = input.FamilyKey, sha256 = input.Sha256, catalogSha256 = input.CatalogSha256, expectedFamilyName = input.ExpectedFamilyName,
            expectedCategoryId = input.ExpectedCategoryId, requiredTypes = input.RequiredTypes, typeCatalogSha256 = asset.TypeCatalogSha256,
            conflictPolicy = input.ConflictPolicy, overwriteTypeParameters = input.OverwriteTypeParameters,
            existingFamilyId = existing?.Id.Value, affectedInstanceCount = input.ConflictPolicy == "replace" ? affected.Length : 0,
            affectedInstanceIds = input.ConflictPolicy == "replace" ? affected.Take(100).ToArray() : [],
            affectedInstanceIdsTruncated = input.ConflictPolicy == "replace" && affected.Length > 100,
            note = "Preview does not open/load the RFA or certify its native metadata. File bytes, name/category/types and shared conflicts are checked during approved execution." };
    }
    private sealed class LoadOptions(FamilyLoadInput input, bool sameNewFamilyInBatch = false) : IFamilyLoadOptions
    {
        public bool SharedConflict { get; private set; }
        public bool OnFamilyFound(bool familyInUse, out bool overwriteParameterValues)
        {
            overwriteParameterValues = input.OverwriteTypeParameters;
            return sameNewFamilyInBatch || input.ConflictPolicy == "replace";
        }
        public bool OnSharedFamilyFound(Family sharedFamily, bool familyInUse, out FamilySource source, out bool overwriteParameterValues)
        {
            source = FamilySource.Project; overwriteParameterValues = false; SharedConflict = true; return false;
        }
    }
    private static HashSet<long> AllFamilyElements(Document doc)
        => new FilteredElementCollector(doc).WhereElementIsElementType().OfClass(typeof(FamilySymbol)).Select(e => e.Id.Value)
            .Concat(new FilteredElementCollector(doc).OfClass(typeof(Family)).Select(e => e.Id.Value)).ToHashSet();
    internal static OperationReceipt Load(Document doc, JsonElement operation)
    {
        var input = FamilyLibraryRules.Operation(operation);
        RequireProjectDocument(doc);
        using var snapshot = ReadCatalog();
        var asset = Asset(snapshot, input);
        using var file = FamilyLibraryRules.OpenVerified(Root, asset); // Windows sharing lock pins bytes until native loading finishes.
        using var typeCatalog = FamilyLibraryRules.OpenVerifiedTypeCatalog(Root, asset);
        if (typeCatalog is not null && input.ConflictPolicy == "replace")
            throw new BridgeException("family_type_catalog_replace_unsupported", "A declared type catalog cannot replace an existing family; review additive or keep-existing scope first.");
        var existing = Existing(doc, input.ExpectedFamilyName);
        var existingId = existing?.Id.Value; // LoadFamily may invalidate the old native Family wrapper.
        if (existing is not null && input.ConflictPolicy == "reject") throw new BridgeException("family_already_loaded", "The exact family exists; load conflict strategy changed.");
        if (existing is not null && input.ConflictPolicy == "replace") VerifyExistingReplacementTarget(existing, input);
        if (existing is not null && input.ConflictPolicy == "keep_existing")
        {
            Verify(doc, existing, input);
            return new([], []) { Evidence = NativeEvidence(doc, existing, input, "kept-existing", false) };
        }
        var before = AllFamilyElements(doc);
        var oldTypes = existing?.GetFamilySymbolIds().Select(id => id.Value).ToArray() ?? [];
        var options = new LoadOptions(input);
        Family? family = null;
        bool loaded;
        if (typeCatalog is null)
            loaded = doc.LoadFamily(file.Name, options, out family);
        else
        {
            foreach (var name in input.RequiredTypes)
            {
                options = new LoadOptions(input, sameNewFamilyInBatch: family is not null);
                if (!doc.LoadFamilySymbol(file.Name, name, options, out var symbol) || symbol is null ||
                    options.SharedConflict || symbol.Name != name)
                    throw new BridgeException("family_type_catalog_load_failed", $"Revit did not load the reviewed type '{name}'. The whole transaction must roll back.");
                var symbolFamily = symbol.Family;
                if (symbolFamily.Name != input.ExpectedFamilyName || symbolFamily.FamilyCategory?.Id.Value != input.ExpectedCategoryId ||
                    (family is not null && symbolFamily.Id != family.Id) || Shared(symbolFamily))
                    throw new BridgeException("family_metadata_mismatch", "The loaded symbol does not belong to the reviewed ordinary family. The whole transaction must roll back.");
                family = symbolFamily;
            }
            loaded = family is not null;
        }
        if (options.SharedConflict) throw new BridgeException("shared_family_not_supported", "Native shared-family conflict was refused; the approved transaction must roll back.");
        if (!loaded) throw new BridgeException("family_load_failed", "Revit returned false: unchanged and failed loading cannot be distinguished safely. Use explicitly reviewed keep_existing to retain the native family.");
        if (family is null) throw new BridgeException("family_load_failed", "Revit did not return the reviewed family; no partial result may commit.");
        Verify(doc, family, input);
        var after = AllFamilyElements(doc);
        var changed = FamilyLibraryRules.ReplacementChangedIds(existingId, oldTypes, after);
        return new(after.Except(before).Order().ToList(), changed) {
            Evidence = NativeEvidence(doc, family, input, loaded ? existing is null ? "loaded-new" : "replaced-existing" : "unchanged-native-file", loaded, asset.TypeCatalogSha256) };
    }
    private static object NativeEvidence(Document doc, Family family, FamilyLoadInput input, string outcome, bool loaded, string? typeCatalogSha256 = null)
        => new { familyKey = input.FamilyKey, sha256 = input.Sha256, catalogSha256 = input.CatalogSha256, familyId = family.Id.Value, familyName = family.Name,
            categoryId = family.FamilyCategory?.Id.Value, conflictPolicy = input.ConflictPolicy,
            overwriteTypeParameters = input.OverwriteTypeParameters, outcome, nativeLoadReturnedTrue = loaded, typeCatalogSha256,
            types = family.GetFamilySymbolIds().Select(id => new { id = id.Value, name = (doc.GetElement(id) as FamilySymbol)?.Name ?? $"<unavailable:{id.Value}>" }).OrderBy(t => t.id).ToArray(),
            note = "Native family/type evidence; no instances placed and no model saved." };
}

