using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Structure;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal sealed class ModelExecutor(UIApplication app, Dictionary<string, ElementId> references)
{
    private Document Doc => app.ActiveUIDocument!.Document;
    private ElementId ActiveViewId => app.ActiveUIDocument!.ActiveView.Id;
    private static ElementId[] CadIds(JsonElement op) => BimOperationRules.Ids(op, "elementIds").Select(id => new ElementId(id)).ToArray();
    internal object PreviewBimOperation(JsonElement op, string type)
    {
        if (BimOperationRules.IsDrawing(type)) return BimDrawingOperations.Preview(Doc, op, ActiveViewId);
        if (BimOperationRules.IsWorkset(type)) return BimWorksets.Preview(Doc, type, op);
        return type switch
        {
            "cleanup_cad_links" => BimGovernanceService.PreviewCadCleanup(Doc, CadIds(op)),
            "transfer_parameters" => BimParameterOperations.Preview(Doc, op),
            _ => BimVisualOperations.Preview(Doc, op)
        };
    }
    private OperationReceipt ExecuteBimOperation(JsonElement op, string type)
    {
        if (BimOperationRules.IsDrawing(type)) return BimDrawingOperations.Execute(Doc, op, ActiveViewId);
        if (BimOperationRules.IsWorkset(type)) return BimWorksets.Execute(Doc, type, op);
        return type switch
        {
            "cleanup_cad_links" => BimGovernanceService.ExecuteCadCleanup(Doc, CadIds(op)),
            "transfer_parameters" => BimParameterOperations.Apply(Doc, op),
            _ => BimVisualOperations.Execute(Doc, op)
        };
    }
    private readonly PlanReferenceRules.Outputs stepOutputs = new();
    private JsonElement originalOperation;
    internal JsonElement ResolvePlanReferences(JsonElement operation)
    {
        originalOperation = operation;
        return stepOutputs.Resolve(operation, id => Doc.GetElement(new ElementId(id)) is { IsValidObject: true });
    }
    internal void RecordPlanOutput(JsonElement operation, OperationReceipt receipt)
    {
        if (JsonDefaults.String(operation, "id") is { } key) stepOutputs.Record(key, receipt);
    }
    private bool ParameterIsReference(string name)
    {
        if (JsonDefaults.String(originalOperation, "operationType") == "set_parameter")
            return PlanReferenceRules.IsReference(JsonDefaults.Get(originalOperation, "value"));
        return PlanReferenceRules.IsReference(JsonDefaults.Get(JsonDefaults.Get(originalOperation, "parameters"), name));
    }
    private readonly Dictionary<string, Type> predicted = new(StringComparer.Ordinal);
    private readonly Dictionary<string, JsonElement> predictedOperations = new(StringComparer.Ordinal);
    private readonly Dictionary<long, JsonElement> materializedOperations = new();
    private readonly ArchitectureTypeCopyService architectureCopies = new();
    private readonly ViewportLabelService viewportLabels = new();
    private readonly DatumBubbleService datumBubbles = new();
    private readonly ArchitecturePrimaryReadbackService primaryReadback = new();
    private readonly HostedOpeningTypeChangeService hostedOpeningTypeChanges = new();
    private readonly List<(long ElementId, JsonElement Operation)> gridCreations = new();
    private Document? gridCreationDocument;
    private readonly List<(long ElementId, JsonElement Operation, OpeningHostSurfaceBinding? HostSurface)> openingCreations = new();
    private Document? openingCreationDocument;
    private readonly List<(long InstanceId, long TypeId, JsonElement Operation, bool WasActive, double? ExpectedRotationRadians)> architecturePlacements = new();
    private readonly List<(JsonElement Operation, bool WritePerformed)> documentationPlacements = new();
    private readonly List<(JsonElement Operation, bool WritePerformed)> documentationMetadata = new();
    private readonly List<(TitleBlockChangeService.ReadbackBinding Binding, bool WritePerformed)> documentationTitleBlocks = new();
    private readonly DocumentationCreationReadbackService documentationCreations = new();
    private readonly FittingConnectionReadbackService fittingCreations = new();
    private readonly List<MepElbowPreflightService.LengthResult> elbowPreflightResults = [];
    internal object? ElbowPreflightPreview => elbowPreflightResults.Count == 0 ? null : elbowPreflightResults.ToArray();
    private sealed record OffsetBinding(XYZ Start, XYZ End, MepElbowPreflightService.LengthResult Result)
    {
        public ElementId? StartElbow { get; set; }
        public ElementId? EndElbow { get; set; }
    }
    private readonly Dictionary<ElementId, OffsetBinding> offsets = [];
    private void BindOffsetElbow(Connector port, ElementId ownerId, string kind, FamilyInstance fitting, XYZ originalEnd)
    {
        if (!offsets.TryGetValue(ownerId, out var offset)) return;
        if (kind != "elbow") throw Invalid("A preflighted offset endpoint requires a native elbow.");
        var atStart = originalEnd.DistanceTo(offset.Start) <= Mm(0.1);
        var atEnd = originalEnd.DistanceTo(offset.End) <= Mm(0.1);
        if (atStart == atEnd) throw Invalid("An offset elbow could not be mapped to its reviewed endpoint.");
        VerifyOffsetPort(fitting, port, offset, atStart);
        if (atStart) offset.StartElbow = fitting.Id;
        else offset.EndElbow = fitting.Id;
    }

    private static void VerifyOffsetPort(FamilyInstance fitting, Connector port, OffsetBinding offset, bool start)
    {
        var axis = (offset.End - offset.Start).Normalize();
        MepElbowPreflightService.VerifyInstalledElbow(fitting, port, start ? offset.Start : offset.End,
            start ? axis : axis.Negate(), start ? offset.Result.StartTakeoutMm : offset.Result.EndTakeoutMm,
            start ? offset.Result.StartSymbolId : offset.Result.EndSymbolId);
    }

    internal void VerifyOffsetElbows()
    {
        foreach (var (id, offset) in offsets)
        {
            if (Doc.GetElement(id) is not Pipe pipe ||
                offset.StartElbow is null || offset.EndElbow is null || offset.StartElbow == offset.EndElbow)
                throw new BridgeException("elbow_preflight_incomplete", $"Offset segment '{offset.Result.Segment}' requires its two reviewed elbows in this plan.");
            void Verify(ElementId elbowId, bool start)
            {
                if (Doc.GetElement(elbowId) is not FamilyInstance fitting)
                    throw Invalid("The reviewed offset elbow no longer exists.");
                var ports = pipe.ConnectorManager.Connectors.Cast<Connector>().Where(c =>
                    c.ConnectorType == ConnectorType.End && c.AllRefs.Cast<Connector>().Any(p =>
                        p.Owner.Id == elbowId && p.ConnectorType == ConnectorType.End && c.IsConnectedTo(p))).ToArray();
                if (ports.Length != 1) throw Invalid("The reviewed offset elbow port is no longer uniquely connected.");
                VerifyOffsetPort(fitting, ports[0], offset, start);
            }
            Verify(offset.StartElbow, true);
            Verify(offset.EndElbow, false);
        }
    }
    private readonly MultiportFittingReadbackService multiportFittingCreations = new();
    private readonly List<Action> mixedJunctionVerifiers = [];
    internal void VerifyMixedJunctions() { foreach (var verify in mixedJunctionVerifiers) verify(); }
    private readonly List<ConfigurePipeTypeService.ReadbackBinding> pipeTypeBindings = [];
    private readonly List<Action> ductFaceVerifiers = [];
    private readonly MepCurveEndpointNudgeService mepNudge = new();
    private readonly List<Action> native036Verifiers = [];
    private readonly List<Action> trayTagRestorations = [];
    internal void RestoreReviewedTrayTagHeads() { foreach(var restore in trayTagRestorations)restore(); }
    private OperationReceipt TrackNative036(OperationReceipt receipt)
    {
        if (receipt.VerifyBimReadback is { } verify) native036Verifiers.Add(verify);
        return receipt;
    }
    internal void VerifyMepAuthoring()
    {
        foreach (var binding in pipeTypeBindings) ConfigurePipeTypeService.Verify(Doc, binding);
        foreach (var verify in ductFaceVerifiers) verify();
        foreach (var verify in native036Verifiers) verify();
        mepNudge.Verify(Doc);
    }
    private Element? CheckDuplicatedTypeAlias(JsonElement value)
    {
        var visited = new HashSet<string>(StringComparer.Ordinal);
        while (Deferred(value))
        {
            var key = value.GetString()![1..];
            if (!visited.Add(key) || !predictedOperations.TryGetValue(key, out var source) ||
                JsonDefaults.String(source, "operationType") != "duplicate_type")
                throw Invalid("A type @alias must refer to an earlier duplicate_type with an existing native type source.");
            if (references.ContainsKey(key)) break;
            value = JsonDefaults.Get(source, "sourceTypeId");
        }
        return CheckElementValue(value);
    }
    private readonly UnassignedEquipmentConnectionService unassignedConnections = new();
    private readonly LightingMoveService lightingMoves = new();
    private readonly StructuralEndpointService endpointAdjuster = new();
    internal object VerifyStructuralEndpoints() => endpointAdjuster.Verify(Doc);
    private readonly StructuralElementService structuralElements = new();
    internal object VerifyStructuralElements(string phase) => structuralElements.VerifyCompleted(Doc, phase);
    private readonly WallFoundationService wallFoundations = new();
    private readonly RebarCreationService rebarCreations = new();
    private readonly CeilingCreationService ceilingCreations = new();
    private readonly MaterialCreationService materialCreations = new();
    private readonly RoofCreationService roofCreations = new();
    private readonly AnnotationCreationService annotationCreations = new();
    private readonly ElectricalRunService electricalRuns = new();
    private readonly ArchitectureFinishAndSiteService architectureFinishes = new();
    private readonly LegendGenerationService familyLegends = new();
    private readonly GeometryJoinService geometryJoins = new();
    internal void VerifyArchitectureFinishesAndLegends(string phase) { architectureFinishes.Verify(Doc, phase); familyLegends.VerifyCompleted(); }
    internal object VerifyGeometryJoins(string phase) => geometryJoins.VerifyCompleted(Doc, phase);
    internal object? VerifyHostedOpeningTypeChanges(string phase) => hostedOpeningTypeChanges.VerifyCompleted(Doc, phase);
    internal object VerifyWallFoundations(string phase) => wallFoundations.VerifyCompleted(Doc, phase);
    internal object VerifyRebarCreations(string phase) => rebarCreations.VerifyCompleted(Doc, phase);
    internal object VerifyCeilingCreations(string phase) => ceilingCreations.VerifyCompleted(Doc, phase);
    internal object? VerifyMaterialCreations(string phase) => materialCreations.VerifyCompleted(Doc, phase);
    internal object? VerifyRoofCreations(string phase) => roofCreations.VerifyCompleted(Doc, phase);
    internal object? VerifyAnnotationCreations(string phase) => annotationCreations.VerifyCompleted(Doc, phase);
    internal object? VerifyElectricalRuns(string phase) => electricalRuns.VerifyCompleted(Doc, phase);
    internal object PreviewMaterialAssignment(JsonElement operation) =>
        MaterialCreationService.PreviewAssignment(Required<Element>(operation, "elementId"),
            JsonDefaults.String(operation, "parameter")!, Check<Material>(operation, "materialId"), JsonDefaults.String(operation, "materialId"));
    internal object PreviewCompoundLayerAssignment(JsonElement operation)
    {
        var typeVal = JsonDefaults.Get(operation, "typeId");
        var typeRef = Deferred(typeVal) ? typeVal.GetString() : null;
        var hostType = Check<HostObjAttributes>(operation, "typeId")
            ?? PredictedHostObjAttributes(typeVal, new HashSet<string>(StringComparer.Ordinal));
        var layerIndex = (int)JsonDefaults.Int64(operation, "layerIndex")!.Value;
        return MaterialCreationService.PreviewCompoundLayerAssignment(Doc, hostType, typeRef, layerIndex,
            Check<Material>(operation, "materialId"), JsonDefaults.String(operation, "materialId"));
    }
    private HostObjAttributes PredictedHostObjAttributes(JsonElement value, HashSet<string> visited)
    {
        if (!Deferred(value) || references.ContainsKey(value.GetString()![1..]))
            return Doc.GetElement(Id(value)) as HostObjAttributes
                ?? throw MaterialCreationRules.Invalid("typeId must resolve to a WallType, FloorType, RoofType, or CeilingType.");
        var key = value.GetString()![1..];
        if (!visited.Add(key) || !predictedOperations.TryGetValue(key, out var source) ||
            JsonDefaults.String(source, "operationType") != "duplicate_type")
            throw MaterialCreationRules.Invalid("A deferred typeId reference must point to an earlier duplicate_type operation.");
        return PredictedHostObjAttributes(JsonDefaults.Get(source, "sourceTypeId"), visited);
    }
    internal object VerifyLightingMoves(string phase) => lightingMoves.VerifyCompleted(Doc, phase);
    internal object VerifyFittingCreations(string phase) => fittingCreations.VerifyCompleted(Doc, phase);
    internal object VerifyMultiportFittingCreations(string phase) => multiportFittingCreations.VerifyCompleted(Doc, phase);
    internal object VerifyUnassignedConnections(string phase) => unassignedConnections.VerifyCompleted(Doc, phase);
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static bool Deferred(JsonElement value) => value.ValueKind == JsonValueKind.String && value.GetString()!.StartsWith('@');
    private ElementId Id(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var n) && n > 0) return new ElementId(n);
        if (Deferred(value) && references.TryGetValue(value.GetString()![1..], out var id)) return id;
        throw Invalid("Invalid or unresolved element id/reference.");
    }
    private ElementId Id(JsonElement op, string name) => Id(JsonDefaults.Get(op, name));
    private Element? CheckElementValue(JsonElement value)
    {
        if (Deferred(value) && !references.ContainsKey(value.GetString()![1..])) return null;
        return Doc.GetElement(Id(value)) ?? throw Invalid("Referenced element was not found.");
    }
    private T? Check<T>(JsonElement op, string name, bool required = true) where T : Element
    {
        var value = JsonDefaults.Get(op, name);
        if (value.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
        { if (required) throw Invalid($"{name} is required."); return null; }
        if (Deferred(value) && !references.ContainsKey(value.GetString()![1..]))
        {
            if (!predicted.TryGetValue(value.GetString()![1..], out var type) || !typeof(T).IsAssignableFrom(type)) throw Invalid($"{name} references an incompatible earlier operation.");
            return null;
        }
        return Doc.GetElement(Id(value)) as T ?? throw Invalid($"{name} is not an existing {typeof(T).Name}.");
    }
    private T Required<T>(JsonElement op, string name) where T : Element => Check<T>(op, name) ?? throw Invalid($"Unresolved {name}.");
    private Level? Level(JsonElement op)
    {
        if (JsonDefaults.Has(op, "levelId")) return Check<Level>(op, "levelId");
        var name = JsonDefaults.String(op, "level");
        if (name is null) throw Invalid("Specify levelId or an exact level name; levels are never selected silently.");
        var matches = NativeCollector.Run(Doc,_c => _c.OfClass(typeof(Level)).Cast<Level>().Where(l => l.Name == name).ToList());
        return matches.Count == 1 ? matches[0] : throw Invalid($"Level '{name}' was not found uniquely.");
    }
    private FamilySymbol? Symbol(JsonElement op)
    {
        if (JsonDefaults.Has(op, "symbolId"))
        {
            var symbol = Check<FamilySymbol>(op, "symbolId");
            return symbol ?? PredictedSymbol(JsonDefaults.Get(op, "symbolId"), new HashSet<string>(StringComparer.Ordinal));
        }
        var family = JsonDefaults.String(op, "family"); var name = JsonDefaults.String(op, "type");
        var matches = NativeCollector.Run(Doc,_c => _c.OfClass(typeof(FamilySymbol)).Cast<FamilySymbol>().Where(s => s.FamilyName == family && s.Name == name).ToList());
        return matches.Count == 1 ? matches[0] : throw Invalid($"Family/type '{family}/{name}' was not found uniquely. Load the correct family manually and re-preview.");
    }
    private FamilySymbol PredictedSymbol(JsonElement value, HashSet<string> visited)
    {
        if (!Deferred(value) || references.ContainsKey(value.GetString()![1..]))
            return Doc.GetElement(Id(value)) as FamilySymbol ?? throw Invalid("The referenced source must be a native FamilySymbol.");
        var key = value.GetString()![1..];
        if (!visited.Add(key) || !predictedOperations.TryGetValue(key, out var source) ||
            JsonDefaults.String(source, "operationType") is not ("duplicate_type" or "duplicate_architecture_type"))
            throw Invalid("A predicted family symbol requires an earlier reviewed type-copy operation.");
        return PredictedSymbol(JsonDefaults.Get(source, "sourceTypeId"), visited);
    }
    private JsonElement? ArchitectureCopyForPlacement(JsonElement op)
    {
        var value = JsonDefaults.Get(op, "symbolId");
        if (!Deferred(value)) return null;
        if (!predictedOperations.TryGetValue(value.GetString()![1..], out var copy))
            throw Invalid("Placement references an unavailable earlier type operation.");
        return JsonDefaults.String(copy, "operationType") == "duplicate_architecture_type" ? copy : null;
    }
    private JsonElement MaterializeArchitectureColumn(JsonElement op)
    {
        var value = JsonDefaults.Get(op, "symbolId");
        if (!Deferred(value)) return op;
        var copy = ArchitectureCopyForPlacement(op) ?? throw Invalid("A column type reference requires a dedicated architecture copy.");
        if (JsonDefaults.String(copy, "category") != "OST_StructuralColumns") throw Invalid("A column type reference has the wrong reviewed category.");
        var symbol = Symbol(op)!;
        var fields = op.EnumerateObject().ToDictionary(property => property.Name, property => property.Value.Clone(), StringComparer.Ordinal);
        fields["symbolId"] = JsonSerializer.SerializeToElement(symbol.Id.Value);
        return JsonSerializer.SerializeToElement(fields, JsonDefaults.Options);
    }
    private void ValidateFamilyTypeReference(JsonElement op, FamilySymbol symbol)
    {
        var copy = ArchitectureCopyForPlacement(op);
        var category = symbol.Category?.Id.Value;
        if (copy is not null)
        {
            var explicitCategory = JsonDefaults.String(op, "category");
            if (explicitCategory is not ("OST_Doors" or "OST_Windows") || explicitCategory != JsonDefaults.String(copy.Value, "category"))
                throw Invalid("A dedicated architecture copy requires its explicit matching door/window placement category.");
            if (JsonDefaults.Has(op, "rotationDegrees")) _ = PlanRules.Number(op, "rotationDegrees");
        }
        if (Deferred(JsonDefaults.Get(op, "symbolId")) && copy is null &&
            category is (long)BuiltInCategory.OST_Doors or (long)BuiltInCategory.OST_Windows or (long)BuiltInCategory.OST_StructuralColumns)
            throw Invalid("Architecture placements cannot use a generic duplicated-type reference; use the controlled architecture copy.");
        if (JsonDefaults.String(op, "category") is "OST_Doors" or "OST_Windows" or "OST_StructuralColumns")
        {
            var requested = Enum.Parse<BuiltInCategory>(JsonDefaults.String(op, "category")!);
            if (category != (long)requested) throw Invalid("Native placement category differs from the explicit architecture category.");
        }
        if (category is (long)BuiltInCategory.OST_Doors or (long)BuiltInCategory.OST_Windows)
        {
            var hostWall = Check<Wall>(op, "hostElementId");
            if (symbol.Family.FamilyPlacementType != FamilyPlacementType.OneLevelBasedHosted)
                throw Invalid("Controlled door/window point placement requires a wall host and OneLevelBasedHosted family.");
            if (hostWall is null && !Deferred(JsonDefaults.Get(op, "hostElementId")))
                throw Invalid("Controlled door/window point placement requires an existing or earlier-created wall host and OneLevelBasedHosted family.");
        }
    }
    internal void ValidateArchitectureCopyPlan(IReadOnlyList<JsonElement> operations)
    {
        ArchitectureTypeCopyService.ValidatePlanEvidenceBudget(Doc, operations);
        var names = new HashSet<(long FamilyId, string Name)>();
        foreach (var op in operations.Where(op => JsonDefaults.String(op, "operationType") == "duplicate_architecture_type"))
        {
            var source = Required<FamilySymbol>(op, "sourceTypeId");
            if (!names.Add((source.Family.Id.Value, JsonDefaults.String(op, "name")!)))
                throw Invalid("Architecture copy names must be unique within each native family, including different source types.");
        }
        ArchitectureTypeCopyRules.ValidateResolvedPlacementTypes(operations, op => Symbol(op)!.Id.Value);
    }
    internal void CaptureArchitectureCopySources(IReadOnlyList<JsonElement> operations) => architectureCopies.CaptureSources(Doc, operations);
    internal object PreviewArchitectureColumn(JsonElement op)
    {
        var native = ArchitectureService.PreviewColumn(Doc, MaterializeArchitectureColumn(op));
        var copy = ArchitectureCopyForPlacement(op);
        if (copy is null) return native;
        return new { nativeSourceValidation = native, symbolReference = JsonDefaults.String(op, "symbolId"),
            requestedTypeName = JsonDefaults.String(copy.Value, "name"), requestedDimensions = JsonDefaults.Get(copy.Value, "dimensions"),
            previewUsesExistingSource = true, newTypeIdKnown = false, activationScope = "the new copied type only" };
    }
    private void AllowArchitecturePlacementActivation(JsonElement op, FamilySymbol symbol)
    {
        if (ArchitectureCopyForPlacement(op) is null) return;
        // During execution this must resolve through the receipt reference map,
        // never through the source-symbol surrogate used for native preview.
        if (Id(op, "symbolId") != symbol.Id) throw Invalid("Copied placement did not resolve to its materialized native type.");
        architectureCopies.AllowPlacementActivation(symbol.Id.Value);
    }
    internal object VerifyArchitectureCopiesBeforeCommit()
    {
        var copiedTypes = architectureCopies.VerifyCompletedCopies(Doc);
        foreach (var binding in architecturePlacements)
        {
            var instance = Doc.GetElement(new ElementId(binding.InstanceId)) as FamilyInstance ?? throw Invalid("A reviewed architecture placement is missing before commit.");
            if (instance.Symbol.Id.Value != binding.TypeId) throw Invalid("A placed instance no longer uses the materialized reviewed type; roll back.");
            if (JsonDefaults.String(binding.Operation, "operationType") == "create_structural_column")
                _ = ArchitectureService.ColumnReceipt(instance, binding.Operation, binding.WasActive);
            else VerifyArchitectureFamilyPlacement(instance, binding.Operation, binding.TypeId,
                binding.ExpectedRotationRadians ?? throw Invalid("Copied door/window initial native rotation evidence is missing; roll back."));
        }
        return new { copiedTypes, copiedPlacementCount = architecturePlacements.Count, actualPlacedTypesVerifiedBeforeCommit = true };
    }
    internal object VerifyViewportLabels(string phase) => viewportLabels.VerifyCompleted(Doc, phase);
    internal void VerifyDatumBubbles() => datumBubbles.VerifyCompleted();
    internal object PreviewRoomCreation(JsonElement op)
    {
        var level = Level(op);
        return new
        {
            reviewedOperation = op,
            nativeLevelKnownAtPreview = level is not null,
            resolvedOperation = level is null ? (JsonElement?)null : RoomCreationReadbackRules.Resolve(op, level.Id.Value, JsonDefaults.InternalToMm(level.ProjectElevation)),
            elevationPolicy = "native-level-and-UV; Z-derived-from-project-level; input-Z-not-used",
            boundaryKnownAtPreview = false,
            boundaryPolicy = "derive-from-native-enclosure; verify-after-creation-and-commit"
        };
    }
    internal object VerifyArchitecturePrimary(string phase) => primaryReadback.VerifyCompleted(Doc, phase);
    internal object VerifyOpeningCreations(string phase)
    {
        var document = Doc;
        if (openingCreationDocument is not null && (!openingCreationDocument.IsValidObject || !openingCreationDocument.Equals(document)))
            throw new BridgeException("invalid_opening", "Opening creation readback belongs to a different native document; roll back.");
        var elements = openingCreations.Select(binding =>
        {
            var opening = document.GetElement(new ElementId(binding.ElementId)) as Opening ??
                throw new BridgeException("invalid_opening", "A reviewed opening disappeared or changed native class before final verification; roll back.");
            return OpeningService.Verify(document, opening, binding.Operation, phase, binding.HostSurface).Evidence ??
                throw new BridgeException("invalid_opening", "Final opening readback evidence is unavailable; roll back.");
        }).ToArray();
        return new { verificationPhase = phase, verifiedElementCount = elements.Length, elements, nativeReadbackVerified = true,
            sideEffectsVerified = false, persistenceVerified = false, visualVerified = false, engineeringComplianceVerified = false };
    }
    private OperationReceipt RememberOpeningCreation(Opening opening, JsonElement operation, OpeningHostSurfaceBinding? hostSurface)
    {
        var document = opening.Document;
        if (openingCreationDocument is null) openingCreationDocument = document;
        else if (!openingCreationDocument.IsValidObject || !openingCreationDocument.Equals(document))
            throw new BridgeException("invalid_opening", "Opening creation cannot cross native documents; roll back.");
        var reviewed = operation.Clone();
        document.Regenerate();
        var receipt = OpeningService.Verify(document, opening, reviewed, surfaceBinding: hostSurface);
        openingCreations.Add((opening.Id.Value, reviewed, hostSurface));
        return receipt;
    }
    internal object VerifyGridCreations(string phase)
    {
        var document = Doc;
        if (gridCreationDocument is not null && (!gridCreationDocument.IsValidObject || !gridCreationDocument.Equals(document)))
            throw Invalid("Grid creation readback belongs to a different native document.");
        var elements = gridCreations.Select(binding =>
        {
            var grid = document.GetElement(new ElementId(binding.ElementId)) as Grid ??
                throw new BridgeException("invalid_grid", "A reviewed grid disappeared or changed native class before final verification; roll back.");
            return ArchitectureService.VerifyGrid(grid, binding.Operation, phase);
        }).ToArray();
        return new { verificationPhase = phase, verifiedElementCount = elements.Length, elements, nativeReadbackVerified = true,
            sideEffectsVerified = false, persistenceVerified = false, visualVerified = false, engineeringComplianceVerified = false };
    }
    private OperationReceipt RememberGridCreation(Grid grid, JsonElement operation)
    {
        var document = grid.Document;
        if (gridCreationDocument is null) gridCreationDocument = document;
        else if (!gridCreationDocument.IsValidObject || !gridCreationDocument.Equals(document))
            throw Invalid("Grid creation readback belongs to a different native document.");
        var reviewed = operation.Clone();
        var evidence = ArchitectureService.VerifyGrid(grid, reviewed, "after-creation");
        gridCreations.Add((grid.Id.Value, reviewed));
        return new([grid.Id.Value], []) { Evidence = evidence };
    }
    internal object VerifyDocumentationPlacements(string phase)
    {
        var checks = documentationPlacements
            .Select(binding => DrawingPlacementService.VerifyReadback(Doc, binding.Operation, phase, binding.WritePerformed))
            .ToArray();
        return new
        {
            completedPlacementCount = documentationPlacements.Count,
            reviewedPlacementsComplete = true,
            checks,
            nativeReadbackVerified = true,
            sideEffectsVerified = false,
            persistenceVerified = false,
            visualVerified = false,
            verificationPhase = phase
        };
    }
    internal object VerifyDocumentationMetadata(string phase)
    {
        var checks = documentationMetadata.Select(binding => VerifyDocumentationMetadataItem(binding.Operation, binding.WritePerformed, phase)).ToArray();
        return new { phase, completedMetadataCount = checks.Length, checks,
            nativeReadbackVerified = true, sideEffectsVerified = false, persistenceVerified = false, visualVerified = false };
    }
    internal object VerifyDocumentationTitleBlocks(string phase)
    {
        var checks=documentationTitleBlocks.Select(binding=>TitleBlockChangeService.VerifyReadback(Doc,binding.Binding,phase,binding.WritePerformed)).ToArray();
        return new { phase, completedTitleBlockCount=checks.Length, checks,nativeReadbackVerified=true,sideEffectsVerified=false,persistenceVerified=false,visualVerified=false };
    }
    internal object VerifyDocumentationCreations(string phase) => documentationCreations.VerifyCompleted(Doc, phase);
    private object VerifyDocumentationMetadataItem(JsonElement op, bool writePerformed, string phase)
    {
        var target = Required<Element>(op, "elementId");
        var parameterName = JsonDefaults.String(op, "parameter") ?? throw Invalid("Documentation metadata parameter is required.");
        if (!parameterName.StartsWith("BIP:SHEET_", StringComparison.Ordinal) && !parameterName.StartsWith("BIP:VIEW_", StringComparison.Ordinal))
            throw Invalid("Only reviewed documentation metadata parameters are verified by the documentation readback gate.");
        var parameter = Parameter(target, parameterName);
        object actual = parameter.StorageType switch
        {
            StorageType.String => parameter.AsString() ?? "",
            StorageType.Integer => parameter.AsInteger(),
            _ => throw Invalid("Documentation metadata parameter has an unsupported storage type.")
        };
        var expected = ConvertValue(parameter, JsonDefaults.Get(op, "value"));
        var expectedValue = expected is ElementId id ? id.Value : expected;
        DocumentationMetadataReadbackRules.Require(
            new(target.Id.Value, target.GetType().Name, parameterName, expectedValue, expectedValue),
            new(target.Id.Value, target.GetType().Name, parameterName, expectedValue, actual));
        return new { phase, elementId = target.Id.Value, elementClass = target.GetType().Name, parameter = parameterName,
            expected = expectedValue, actual, writePerformed, nativeReadbackVerified = true,
            sideEffectsVerified = false, persistenceVerified = false, visualVerified = false };
    }
    private void VerifyArchitectureFamilyPlacement(FamilyInstance instance, JsonElement op, long typeId, double expectedRotationRadians)
    {
        if (instance.Symbol.Id.Value != typeId || instance.Host?.Id != Id(op, "hostElementId") || instance.LevelId != Level(op)!.Id ||
            instance.Category?.Id.Value != (long)Enum.Parse<BuiltInCategory>(JsonDefaults.String(op, "category")!) ||
            instance.Location is not LocationPoint location)
            throw Invalid("Native copied door/window type, wall host, level or point differs from the reviewed placement; roll back.");
        var expected = Point(op);
        var actual = location.Point;
        ArchitecturePlacementReadbackRules.Require(
            new(JsonDefaults.InternalToMm(expected.X), JsonDefaults.InternalToMm(expected.Y), JsonDefaults.InternalToMm(expected.Z), expectedRotationRadians),
            new(JsonDefaults.InternalToMm(actual.X), JsonDefaults.InternalToMm(actual.Y), JsonDefaults.InternalToMm(actual.Z), location.Rotation));
    }
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);
    private static object HostFacePointEvidence(XYZ point) => new
    {
        xMm = JsonDefaults.InternalToMm(point.X), yMm = JsonDefaults.InternalToMm(point.Y),
        zMm = JsonDefaults.InternalToMm(point.Z)
    };
    private static (Reference Reference, XYZ Point) ResolveWallFacePlacement(Wall host, JsonElement operation, XYZ point, string phase)
    {
        var requestedSide = JsonDefaults.StringOr(operation, "hostSide", "interior");
        var side = requestedSide == "exterior" ? ShellLayerType.Exterior : ShellLayerType.Interior;
        var toleranceMm = JsonDefaults.Double(operation, "hostToleranceMm") ?? 500;
        var candidates = HostObjectUtils.GetSideFaces(host, side)
            .Select(reference => (Reference: reference, Face: host.GetGeometryObjectFromReference(reference) as Face))
            .Where(candidate => candidate.Face is not null)
            .Select(candidate => (candidate.Reference, Projection: candidate.Face!.Project(point)))
            .Where(candidate => candidate.Projection is not null)
            .OrderBy(candidate => candidate.Projection!.Distance).ToList();
        var nearest = candidates.FirstOrDefault();
        double? distanceMm = nearest.Projection is not null && double.IsFinite(nearest.Projection.Distance)
            ? JsonDefaults.InternalToMm(nearest.Projection.Distance) : null;
        if (distanceMm is null || nearest.Projection!.Distance > Mm(toleranceMm))
            throw new BridgeException("invalid_operation", "The placement point is not within tolerance of the requested wall face.", new
            {
                validationPhase = phase, hostElementId = host.Id.Value, hostSide = requestedSide,
                requestedPoint = HostFacePointEvidence(point), hostToleranceMm = toleranceMm,
                nearestFaceProjectionAvailable = nearest.Projection is not null,
                nearestFaceDistanceMm = distanceMm,
                nearestFaceProjectedPoint = distanceMm is null ? null : HostFacePointEvidence(nearest.Projection!.XYZPoint),
                coordinateFrame = "Revit internal/project origin, millimeters",
                geometryQueryOnly = true
            });
        return (nearest.Reference, nearest.Projection!.XYZPoint);
    }
    private static XYZ SteelSeatNormal(JsonElement op)
    {
        var n = JsonDefaults.Get(op, "steelSeatNormal");
        return new XYZ(PlanRules.Number(n, "x"),PlanRules.Number(n, "y"),PlanRules.Number(n, "z"));
    }
    private static (Reference Reference, XYZ Normal) ResolveSteelBoltSeat(FamilyInstance host, FamilySymbol symbol, JsonElement op, XYZ point)
    {
        if (host.Category?.Id.Value is not ((long)BuiltInCategory.OST_StructuralColumns or (long)BuiltInCategory.OST_StructuralFraming) ||
            symbol.Category?.Id.Value != (long)BuiltInCategory.OST_GenericModel ||
            symbol.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased)
            throw Invalid("A steel seat requires a structural column/frame host and a verified work-plane-based Generic Model symbol.");
        var normal = SteelSeatNormal(op);
        var doc = host.Document;
        var candidates = new Dictionary<string, Reference>(StringComparer.Ordinal);
        var seen = 0;
        using var options = new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine };
        using var geometry = host.get_Geometry(options);
        if (geometry is null) throw Invalid("Steel host native geometry is unavailable.");
        void Walk(GeometryElement geometry, Transform tr, int depth)
        {
            if (depth > 12) throw Invalid("Steel seat reference recursion budget exceeded.");
            foreach (var g in geometry)
            {
                if (++seen > 3000) throw Invalid("Steel seat geometry budget exceeded.");
                if (g is GeometryInstance instance)
                {
                    using var nested = instance.GetSymbolGeometry();
                    if (nested is not null) Walk(nested, tr.Multiply(instance.Transform), depth+1);
                    continue;
                }
                if (g is not Solid solid || solid.Faces.Size == 0 || solid.Volume <= 0) continue;
                foreach (Face f in solid.Faces)
                {
                    if (++seen > 3000) throw Invalid("Steel seat geometry budget exceeded.");
                    if (f is not PlanarFace face || face.Reference is not { } reference ||
                        reference.ElementId != host.Id || !tr.OfVector(face.FaceNormal).Normalize().IsAlmostEqualTo(normal,1e-8) ||
                        Math.Abs((point-tr.OfPoint(face.Origin)).DotProduct(normal)) > Mm(0.1))
                        continue;
                    var local = tr.Inverse.OfPoint(point)-face.Origin;
                    var uv = face.GetBoundingBox();
                    var u = local.DotProduct(face.XVector); var v = local.DotProduct(face.YVector);
                    // Holes are intentional seat locations, so use the exact outer-face UV bounds, not Face.IsInside.
                    if (u < uv.Min.U-Mm(.1)||u > uv.Max.U+Mm(.1)||v < uv.Min.V-Mm(.1)||v > uv.Max.V+Mm(.1))continue;
                    var key = reference.ConvertToStableRepresentation(doc);
                    if (!string.IsNullOrWhiteSpace(key)) candidates.TryAdd(key,reference);
                }
            }
        }
        Walk(geometry,Transform.Identity,0);
        if (candidates.Count != 1) throw Invalid($"Steel seat requires exactly one exact native face reference; found {candidates.Count}.");
        return (candidates.Values.Single(),normal);
    }
    private (Reference HostReference, XYZ Point, XYZ Direction, string StableReference, string StableLinkedFace, ElementId LinkId, ElementId FloorId)
        ResolveLinkedFloorUnderside(JsonElement operation, FamilySymbol symbol, XYZ requested)
    {
        if (symbol.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased ||
            symbol.Category?.Id.Value != (long)BuiltInCategory.OST_FireAlarmDevices)
            throw Invalid("Linked floor underside currently supports verified work-plane fire alarm devices only.");
        var (linkId,floorId,z) = FamilyHostGeometryRules.ParseLinkedFloor(operation);
        if (Doc.GetElement(new ElementId(linkId)) is not RevitLinkInstance link ||
            link.GetLinkDocument() is not Document linkDoc || !linkDoc.IsValidObject ||
            linkDoc.GetElement(new ElementId(floorId)) is not Floor floor ||
            floor.Category?.Id.Value != (long)BuiltInCategory.OST_Floors)
            throw Invalid("Linked floor underside requires an explicit loaded Revit link and an existing native floor in that link.");
        var transform = link.GetTotalTransform();
        var local = transform.Inverse.OfPoint(requested);
        var bottoms = HostObjectUtils.GetBottomFaces(floor);
        if (bottoms.Count == 0 || bottoms.Count > 128)
            throw Invalid("Linked floor bottom reference count is outside the supported 1..128 range.");
        var options = new List<(Reference, XYZ, string, string)>();
        foreach (var bottom in bottoms)
        {
            if (bottom.ElementId != floor.Id || floor.GetGeometryObjectFromReference(bottom) is not PlanarFace face)
                continue;
            var normal = transform.OfVector(face.FaceNormal).Normalize();
            if (!normal.IsAlmostEqualTo(-XYZ.BasisZ, 1e-8)) continue;
            // Project to the plane before testing its exact trim. This rejects a hole or outside point
            // rather than accepting the nearest boundary returned by projection on a bounded face.
            var onPlane = local - face.FaceNormal * ((local - face.Origin).DotProduct(face.FaceNormal));
            var projection = face.Project(onPlane);
            if (projection is null || !face.IsInside(projection.UVPoint) ||
                projection.XYZPoint.DistanceTo(onPlane) > Mm(0.01)) continue;
            // Exclude ambiguous trim edges and their vertices with the same strict 0.1 mm band.
            if (face.GetEdgesAsCurveLoops().SelectMany(loop => loop).Any(edge => edge.Distance(onPlane) <= Mm(0.1))) continue;
            var hostPoint = transform.OfPoint(projection.XYZPoint);
            if (hostPoint.DistanceTo(requested) > Mm(FamilyHostGeometryRules.LinkedFloorToleranceMm) ||
                Math.Abs(hostPoint.Z - Mm(z)) > Mm(FamilyHostGeometryRules.LinkedFloorToleranceMm)) continue;
            var linkedReference = bottom.CreateLinkReference(link);
            var stable = linkedReference.ConvertToStableRepresentation(Doc);
            if (linkedReference.ElementId == link.Id && linkedReference.LinkedElementId == floor.Id &&
                !string.IsNullOrWhiteSpace(stable))
            {
                var sourceStable = bottom.ConvertToStableRepresentation(linkDoc);
                if (!string.IsNullOrWhiteSpace(sourceStable)) options.Add((linkedReference,hostPoint,stable,sourceStable));
            }
        }
        var unique = options.DistinctBy(candidate => candidate.Item3).ToArray();
        if (unique.Length != 1) throw Invalid($"Linked floor underside needs exactly one matching horizontal, downward native face; found {unique.Length}.");
        var chosen = unique[0];
        return (chosen.Item1, chosen.Item2, XYZ.BasisX, chosen.Item3, chosen.Item4, link.Id, floor.Id);
    }

    internal FamilyHostGeometryPreflight ValidateFamilyHostGeometryPlan(IReadOnlyList<JsonElement> operations)
    {
        return FamilyHostGeometryRules.Preflight(operations, operation =>
        {
            var symbol = Symbol(operation);
            if (symbol is null) return new("deferred", "family-type-not-materialized");
            if (symbol.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased)
                return new("unavailable", "family-placement-not-work-plane-based");
            if (JsonDefaults.Has(operation, "linkedFloorUnderside"))
            {
                var reviewedPoint = Point(operation);
                var seat = ResolveLinkedFloorUnderside(operation, symbol, reviewedPoint);
                FamilyHostGeometryPoint Snapshot(XYZ p) => new(JsonDefaults.InternalToMm(p.X), JsonDefaults.InternalToMm(p.Y), JsonDefaults.InternalToMm(p.Z));
                return new("available", null, new(Snapshot(reviewedPoint), Snapshot(seat.Point),
                    JsonDefaults.InternalToMm(reviewedPoint.DistanceTo(seat.Point)), seat.StableReference, null));
            }
            if (JsonDefaults.Has(operation,"steelSeatNormal") && Check<Element>(operation, "hostElementId") is FamilyInstance steelHost)
            {
                var point = Point(operation);
                var resolved = ResolveSteelBoltSeat(steelHost, symbol, operation,point);
                var q = new FamilyHostGeometryPoint(JsonDefaults.InternalToMm(point.X), JsonDefaults.InternalToMm(point.Y), JsonDefaults.InternalToMm(point.Z));
                return new("available",null,new(q,q,0,resolved.Reference.ConvertToStableRepresentation(Doc),null));
            }
            if (Check<Element>(operation, "hostElementId") is not Wall wall)
                return new("unavailable", "host-is-not-wall");
            var placement = ResolveWallFacePlacement(wall, operation, Point(operation), "preflight-current-host-geometry");
            string? stableReference = null, stableReferenceReason = null;
            try { stableReference = placement.Reference.ConvertToStableRepresentation(Doc); }
            catch (Exception error) when (error is not (OperationCanceledException or Autodesk.Revit.Exceptions.OperationCanceledException or OutOfMemoryException))
            {
                stableReferenceReason = "stable-reference-unavailable:" + error.GetType().Name;
            }
            if (string.IsNullOrEmpty(stableReference)) { stableReference = null; stableReferenceReason ??= "stable-reference-unavailable"; }
            var requested = Point(operation);
            FamilyHostGeometryPoint Evidence(XYZ p) => new(JsonDefaults.InternalToMm(p.X), JsonDefaults.InternalToMm(p.Y), JsonDefaults.InternalToMm(p.Z));
            return new("available", null, new(Evidence(requested), Evidence(placement.Point),
                JsonDefaults.InternalToMm(requested.DistanceTo(placement.Point)), stableReference, stableReferenceReason));
        });
    }
    private static XYZ Point(JsonElement payload)
    {
        var p = JsonDefaults.Has(payload, "point") ? JsonDefaults.Get(payload, "point") : payload;
        PlanRules.Point(p);
        var xMm = PlanRules.Number(p, "xMm");
        var yMm = PlanRules.Number(p, "yMm");
        var zMm = JsonDefaults.Double(p, "zMm") ?? 0;
        return RevitCoordinateFrame.ToInternalXyz(new ProjectPointMm(xMm, yMm, zMm), "operation.point");
    }
    private Line Line(JsonElement op)
    {
        var start = Point(JsonDefaults.Get(op, "start")); var end = Point(JsonDefaults.Get(op, "end"));
        if (start.DistanceTo(end) < Doc.Application.ShortCurveTolerance) throw Invalid("The line is shorter than Revit's ShortCurveTolerance.");
        return Autodesk.Revit.DB.Line.CreateBound(start, end);
    }
    private void ValidateStair(JsonElement op)=>StairGeometryService.Validate(Doc,op);
    public void Validate(JsonElement op) => Validate(op,null);
    internal void Validate(JsonElement op, MepRouteTransactionGate.SprinklerProbe? sprinklerPreview)
    {
        // Never execute projected aliases: both transaction loops resolve the reviewed
        // selectors first and run this native validation again against the actual IDs.
        op = PlanReferenceRules.Preview(op);
        op = ElementIdentityGuardService.VerifyAndStrip(Doc, op);
        var kind = JsonDefaults.String(op, "operationType")!;
        switch (kind)
        {
            case "move_lighting_fixtures": LightingMoveService.Validate(Doc, op); break;
            case string bimKind when BimOperationRules.IsOperation(bimKind):
                _ = PreviewBimOperation(op, bimKind); break;
            case string hKind when HorizunInspiredOpsRules.IsWriteOperation(hKind):
                HorizunInspiredOpsService.Validate(Doc, op, hKind); break;
            case string fKind when FramingAndDetailingOpsRules.IsWriteOperation(fKind):
                FramingAndDetailingOpsService.Validate(Doc, op, fKind); break;
            case FamilyEditRules.EditOperation:
                FamilyEditService.Validate(Doc, op); break;
            case FederationAndCoordRules.CopyFromLinkOperation:
                FederationAndCoordService.ValidateCopyFromLink(Doc, op); break;
            case string wKind when WorksharedAndValidateRules.IsExtendedOp(wKind):
                WorksharedAndValidateService.ValidateExtended(Doc, op, wKind); break;
            case "adjust_structural_endpoints": StructuralEndpointService.Preview(Doc, op); break;
            case "create_structural_beam": case "create_isolated_foundation": StructuralElementService.Validate(Doc, op); break;
            case "create_wall_foundation": WallFoundationService.Validate(Doc, op); break;
            case "create_rebar_set": case "create_rebar_stirrup": RebarCreationService.Validate(Doc, op); break;
            case "create_ceiling": CeilingCreationService.Validate(Doc, op); break;
            case "create_material": case "duplicate_material": MaterialCreationService.Validate(Doc, op); break;
            case "assign_material": _ = PreviewMaterialAssignment(op); break;
            case "set_compound_layer_material": _ = PreviewCompoundLayerAssignment(op); break;
            case "move_elements": case "rotate_elements": case "copy_elements": case "mirror_elements":
                ElementTransformService.Validate(Doc, op, CheckElementValue); break;
            case "paint_face": case "create_fill_pattern": case "set_material_appearance": case "set_compound_layer_width": case "set_compound_layers": case "create_direct_shape":
            case "edit_slab_shape": case "create_toposolid": case "create_room_separation": case "create_model_line": case "create_filled_region":
                SurfaceAndShapeService.Validate(Doc, op, CheckElementValue);
                if (kind == "set_material_appearance")
                    foreach (var field in SurfaceAndShapeRules.PatternIdFields)
                        if (Deferred(JsonDefaults.Get(op, field))) Check<FillPatternElement>(op, field);
                break;
            case "configure_curtain_wall_type": case "configure_railing_type":
                CurtainAndRailingService.Validate(Doc, op, CheckElementValue); break;
            case Wave2HeatmapViewRules.Operation: Wave2HeatmapViewService.Validate(Doc,op); break;
            case "create_drawing_projection":
                Drawing040Projection.Validate(op); Check<ViewFamilyType>(op, "viewFamilyTypeId"); break;
            case "create_drawing_dimension": Drawing040Rules.ValidateDimension(op); Check<View>(op,"viewId");Check<DimensionType>(op,"dimensionTypeId",false);break;
            case "create_view_3d": case "create_view_section": case "set_view_display":
                ViewCreationAndDisplayService.Validate(Doc, op, CheckElementValue); break;
            case "create_elevation_views": case "create_callout_view": case "apply_view_template": case "set_view_filter_override":
                ViewDocumentationUpgradeService.Validate(Doc, op, CheckElementValue); break;
            case "edit_curtain_grid": CurtainGridEditService.Validate(Doc, op, CheckElementValue); break;
            case "create_room_finishes": case "split_multilayer_wall": case "split_multilayer_floor": case "excavate_toposolid": ArchitectureFinishAndSiteService.Validate(Doc, op); break;
            case LegendGenerationRules.Operation: LegendGenerationService.Validate(Doc, op); break;
            case "create_wall_sweep": WallSweepService.Validate(Doc, op, CheckElementValue); break;
            case "switch_join_order": case "unjoin_geometry": case "cut_geometry_void":
                GeometryCutAndJoinService.Validate(Doc, op, CheckElementValue); break;
            case "create_toposolid_subdivision": case "set_toposolid_stability": case "bind_shared_parameter": case "write_element_storage_metadata":
                SiteAndMetadataUpgradeService.Validate(Doc, op, CheckElementValue); break;
            case ColdWaterRiserTerminalRules.Operation: ColdWaterRiserTerminalRules.ValidateOperation(op); Check<Pipe>(op,"sourceElementId"); break;
            case "place_duct_end_cap": case "break_mep_curve": case "insert_inline_accessory": case "duplicate_mep_insulation_type": case "add_mep_insulation": case "create_flex_mep":
                MepAdvancedRoutingService.Validate(Doc, op, CheckElementValue); break;
            case "create_extrusion_roof": case "create_roof_edge_element": case "create_shaft_opening": case "create_ramp":
                RoofShaftRampService.Validate(Doc, op, CheckElementValue); break;
            case "create_spot_annotation": case "configure_color_fill_scheme": case "create_revision_cloud": case "configure_schedule_formatting":
                DocumentationAdvancedService.Validate(Doc, op, CheckElementValue); break;
            case "configure_project_coordinates": case "create_model_group": case "place_model_group": case "purge_unused_elements":
                ProjectCoordinationAndPurgeService.Validate(Doc, op, CheckElementValue); break;
            case "create_area_reinforcement": case "create_path_reinforcement": case "create_beam_system": case "create_structural_truss": case "create_structural_brace":
                StructuralAdvancedService.Validate(Doc, op, CheckElementValue); break;
            case "generate_parametric_family":
                ParametricFamilyGeneratorService.Validate(Doc, op, CheckElementValue); break;
            case "configure_pipe_type":
                ConfigurePipeTypeService.Validate(Doc, op, CheckDuplicatedTypeAlias); break;
            case "configure_mep_system_type":
                var systemConfigSource = CheckDuplicatedTypeAlias(JsonDefaults.Get(op, "systemTypeId")) ?? throw Invalid("A native system type is required.");
                MepSystemTypeConfigService.Validate(Doc, op, systemConfigSource.Id); break;
            case "reshape_tray_route_stock": MepTrayReshapeService.Validate(Doc,op); break;
            case MixedTrayTeeRouteService.Operation: MixedTrayTeeRouteService.Validate(Doc,op); _=MixedTrayTeeRouteService.CaptureAuxWitness(Doc,op); break;
            case RefinedCoordinationRfi.AdaptiveJunction: AdaptiveDuctJunctionService.Validate(Doc,op); break;
            case MepCoordinationExecutionRules.HydrantBranch: ConnectWallHydrantBranchService.Validate(Doc, op); break;
            case MepCoordinationExecutionRules.Bridge: MepGapBridgeService.Validate(Doc, op); break;
            case MepCoordinationExecutionRules.Reduce: SplitAndReduceDuctRunService.Validate(Doc, op); _ = MepCoordinationExecutionGuard.ReadWallTransfer(Doc, op); break;
            case MepCoordinationExecutionRules.Offset: SplitAndOffsetMepRunService.Validate(Doc, op); _ = MepCoordinationExecutionGuard.ReadWallTransfer(Doc, op); break;
            case MepCoordinationExecutionRules.Branch: ConnectDuctTerminalBranchService.Validate(Doc, op); break;
            case "adjust_mep_curve_endpoint": MepCurveEndpointNudgeService.Validate(Doc, op); break;
            case "configure_duct_type": case "configure_cable_tray_type":
                MepRoutingPreferencesService.Validate(Doc, op); break;
            case "resize_mep_run": MepCurveResizeService.Validate(Doc, op); break;
            case "activate_coordination_sleeve_symbol": _=MepPenetrationSleevesService.ValidateActivation(Doc,op); break;
            case "place_penetration_sleeves": MepPenetrationSleevesService.Validate(Doc, op); break;
            case "configure_wall_cross_section": case "set_coreless_compound_layers":
                WallCrossSectionUpgradeService.Validate(Doc, op, CheckElementValue); break;
            case "create_analytical_member": case "create_analytical_panel":
                StructuralAnalyticalService.Validate(Doc, op, CheckElementValue); break;
            case "create_mep_space": case "create_hvac_zone": case "create_mep_system":
                MepSystemsAndSpacesService.Validate(Doc, op, CheckElementValue); break;
            case "set_element_phase": case "manage_design_option":
                PhaseAndDesignOptionService.Validate(Doc, op, CheckElementValue); break;
            case "create_footprint_roof": RoofCreationService.Validate(Doc, op); break;
            case "create_text_note": case "create_detail_line": AnnotationCreationService.Validate(Doc, op); break;
            case "create_cable_tray": case "create_conduit": ElectricalRunService.Validate(Doc, op); break;
            case "join_geometry":
            {
                var firstEl = Check<Element>(op, "firstElementId");
                var secondEl = Check<Element>(op, "secondElementId");
                if (firstEl is null && JsonDefaults.String(op, "firstElementId") is { } fRef && fRef.StartsWith('@') && predicted.TryGetValue(fRef[1..], out var fType))
                    GeometryJoinService.ValidatePredictedType(fType, "firstElementId");
                if (secondEl is null && JsonDefaults.String(op, "secondElementId") is { } sRef && sRef.StartsWith('@') && predicted.TryGetValue(sRef[1..], out var sType))
                    GeometryJoinService.ValidatePredictedType(sType, "secondElementId");
                GeometryJoinService.ValidateExisting(Doc, op, firstEl, secondEl);
                break;
            }
            case "load_family": FamilyLibraryService.Validate(Doc, op); break;
            case "create_family_instance":
                var symbol = Symbol(op);
                if (!JsonDefaults.Has(op, "hostFace") || JsonDefaults.Has(op, "levelId") || JsonDefaults.Has(op, "level")) Level(op);
                var host = Check<Element>(op, "hostElementId", false);
                if (symbol is not null) { ValidateFamilyTypeReference(op, symbol); RequireSeismicPlacement(op,symbol); }
                if (JsonDefaults.Has(op, "supportAnchor"))
                {
                    if (symbol is null || host is not null || JsonDefaults.Has(op,"hostFace") ||
                        JsonDefaults.Has(op,"coordinationHost") || JsonDefaults.Has(op,"linkedFloorUnderside"))
                        throw Invalid("Support frames require an independent family without a cutting or hosting relationship.");
                    _ = ReadSupportAnchor(op, symbol);
                }

                if (MepCoordinationExecutionRules.Device(op))
                {
                    if (symbol is null) throw Invalid("Coordination device requires a loaded symbol.");
                    ValidateCoordinationDevice(op,symbol,Point(op));
                }
                if (JsonDefaults.Has(op, "hostFace"))
                {
                    if (JsonDefaults.Has(op, "linkedFloorUnderside") || JsonDefaults.Has(op, "steelSeatNormal") ||
                        JsonDefaults.Has(op, "hostSide") || JsonDefaults.Has(op, "placementMode"))
                        throw Invalid("Duct hostFace cannot be combined with another host placement mode.");
                    _ = DuctFacePlacementService.Resolve(Doc, host, symbol, op, Point(op));
                }
                if (JsonDefaults.Has(op, "linkedFloorUnderside"))
                {
                    if (symbol is null) throw Invalid("Linked floor underside requires an already loaded fire alarm family symbol.");
                    _ = ResolveLinkedFloorUnderside(op, symbol, Point(op));
                }
                if (JsonDefaults.String(op, "mark") is { } proposedMark && NativeCollector.Run(Doc,_c => _c.OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>().Any(f => f.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() == proposedMark))) throw Invalid($"Mark {proposedMark} already exists; choose a distinct mark or modify the existing element.");
                if (JsonDefaults.Has(op, "clearanceMm") && PlanRules.Number(op, "clearanceMm") < 0) throw Invalid("clearanceMm cannot be negative.");
                if (JsonDefaults.String(op, "placementMode") == "legacyPoint" && symbol is not null &&
                    (symbol.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased || symbol.Category?.Id.Value != (long)BuiltInCategory.OST_LightingFixtures))
                    throw Invalid("legacyPoint is reserved for the inspected WorkPlaneBased lighting-fixture workflow. Other hosted families require explicit hosts.");
                if (symbol is not null)
                {
                    var placement = symbol.Family.FamilyPlacementType;
                    if (JsonDefaults.String(op, "fixedStructuralRole") is { } fixedRole) FixedPointRole(symbol, fixedRole);
                    if (placement is not (FamilyPlacementType.OneLevelBased or FamilyPlacementType.OneLevelBasedHosted or FamilyPlacementType.WorkPlaneBased))
                        throw Invalid($"Family placement {placement} is not supported by point placement.");
                    if (placement is FamilyPlacementType.OneLevelBasedHosted or FamilyPlacementType.WorkPlaneBased)
                    {
                        var legacyPoint = placement == FamilyPlacementType.WorkPlaneBased && JsonDefaults.String(op, "placementMode") == "legacyPoint";
                        if (!JsonDefaults.Has(op, "hostElementId") && !legacyPoint && !JsonDefaults.Has(op, "linkedFloorUnderside") && !JsonDefaults.Has(op,"coordinationHost")) throw Invalid("Hosted/work-plane family requires hostElementId, or an explicit placementMode=legacyPoint for the preserved point-only workflow.");
                        if (placement == FamilyPlacementType.WorkPlaneBased && JsonDefaults.Has(op,"steelSeatNormal") && host is FamilyInstance steel)
                            _ = ResolveSteelBoltSeat(steel,symbol,op,Point(op));
                        else if (JsonDefaults.Has(op,"steelSeatNormal") || placement == FamilyPlacementType.WorkPlaneBased && host is not null && host is not Wall && !JsonDefaults.Has(op,"hostFace"))
                            throw Invalid("Face-based placement requires a wall or an explicitly reviewed structural plate.");
                    }
                }
                break;
            case "duplicate_type":
                var originalType = Check<ElementType>(op, "sourceTypeId");
                if (originalType is not null && NativeCollector.Run(Doc,_c => _c.WhereElementIsElementType().Any(e => e.GetType() == originalType.GetType() && e.Name == JsonDefaults.String(op, "name")))) throw Invalid("Duplicate type name already exists.");
                break;
            case "duplicate_architecture_type": ArchitectureTypeCopyService.Validate(Doc, op); break;
            case "create_wall":
                Check<WallType>(op, "wallTypeId");
                var previewWallBase = Level(op);
                if (JsonDefaults.Has(op, "profile"))
                {
                    WallProfile(op);
                }
                else
                {
                    var previewWallTop = JsonDefaults.Has(op, "topLevelId") ? Check<Level>(op, "topLevelId") : null;
                    if (previewWallBase is not null && previewWallTop is not null)
                    {
                        var previewBaseZ = JsonDefaults.InternalToMm(previewWallBase.ProjectElevation) + (JsonDefaults.Double(op, "offsetMm") ?? 0);
                        var previewTopZ = JsonDefaults.InternalToMm(previewWallTop.ProjectElevation) + (JsonDefaults.Double(op, "topOffsetMm") ?? 0);
                        if (previewTopZ - previewBaseZ < 1) throw Invalid("Wall topLevelId + topOffsetMm must be at least 1 mm above base level + offsetMm.");
                    }
                    Line(op);
                }
                break;
            case "create_railing":
                Check<Autodesk.Revit.DB.Architecture.RailingType>(op, "railingTypeId");
                var previewRailingLevel = Level(op);
                if (previewRailingLevel is not null) RailingPathLoop(op, previewRailingLevel);
                break;
            case "create_structural_column": ArchitectureService.ValidateColumn(Doc, MaterializeArchitectureColumn(op)); break;
            case "create_floor":
                _ = ArchitecturePrimaryReadbackRules.FloorStructural(op);
                _ = ArchitecturePrimaryReadbackRules.FloorOffsetMm(op);
                Check<FloorType>(op, "floorTypeId"); Level(op); _ = FloorLoops(op); break;
            case "create_opening": ValidateOpening(op); break;
            case "change_hosted_opening_type": HostedOpeningTypeChangeService.Validate(Doc, op); break;
            case "create_grid": ArchitectureService.ValidateGrid(Doc, op); break;
            case "create_room": Level(op); break;
            case "create_stair": ValidateStair(op); break;            case "create_level":
                if (NativeCollector.Run(Doc,_c => _c.OfClass(typeof(Level)).Cast<Level>().Any(l => l.Name == JsonDefaults.String(op, "name")))) throw Invalid("Level name already exists.");
                break;
            case "set_parameter":
                var element = Check<Element>(op, "elementId");
                if (element is not null) ValidateParameter(element, JsonDefaults.String(op, "parameter")!, JsonDefaults.Get(op, "value"));
                break;
            case "refresh_qa_coordination_view": case "place_qa_issue_markers": case "clear_qa_issue_markers":
                QaCoordinationService.Validate(Doc,op); break;
            case "rollback_ai_batch": RevitCommandRouter.ValidateAiBatchRollback(Doc,op); break;
            case "delete_element":
                if (Deferred(JsonDefaults.Get(op, "elementId"))) throw Invalid("Delete must refer to an existing element, not a newly created reference.");
                Check<Element>(op, "elementId");
                foreach(var id in StrictDeletionRules.Read(op))
                    if(Doc.GetElement(new ElementId(id)) is not { IsValidObject:true } target || target.Pinned || target.Id==ActiveViewId)
                        throw new BridgeException("strict_delete_unavailable","A reviewed deletion ID is missing, pinned or the active view.",new {elementId=id});
                break;
            case "create_circuit":
                foreach (var id in JsonDefaults.Array(op, "elementIds"))
                {
                    using var tmp = JsonDocument.Parse(JsonSerializer.Serialize(new { elementId = id }));
                    var load = Check<FamilyInstance>(tmp.RootElement, "elementId");
                    if (load is not null) Electrical(load, null);
                }
                Check<FamilyInstance>(op, "panelId");
                foreach (var id in JsonDefaults.Array(op, "switchIds"))
                {
                    using var tmp = JsonDocument.Parse(JsonSerializer.Serialize(new { elementId = id })); Check<FamilyInstance>(tmp.RootElement, "elementId");
                }
                break;
            case "create_wire":
                Check<WireType>(op, "wireTypeId"); var v = Check<ViewPlan>(op, "viewId");
                if (v?.IsTemplate == true) throw Invalid("Cannot create wires in a view template.");
                var first = Check<FamilyInstance>(op, "firstElementId"); var second = Check<FamilyInstance>(op, "secondElementId");
                if (first is not null) Electrical(first, JsonDefaults.Int64(op, "firstConnectorId"));
                if (second is not null) Electrical(second, JsonDefaults.Int64(op, "secondConnectorId"));
                break;
            case "create_view_plan": Check<ViewFamilyType>(op, "viewFamilyTypeId"); Level(op); break;
            case "configure_view": ViewConfigurationService.Validate(Check<ViewPlan>(op,"viewId"),Check<ViewPlan>(op,"referenceViewId"),Check<Viewport>(op,"viewportId",false),op); break;
            case "create_sheet":
                Check<FamilySymbol>(op, "titleBlockId", false);
                if (NativeCollector.Run(Doc,_c => _c.OfClass(typeof(ViewSheet)).Cast<ViewSheet>().Any(s => s.SheetNumber == JsonDefaults.String(op, "number")))) throw Invalid("Sheet number already exists."); break;
            case "create_schedule":
                CategoryId(op);
                if (!JsonDefaults.Array(op, "fields").Any()) throw Invalid("Schedule needs explicit fields."); break;
            case "create_panel_schedule": Check<FamilyInstance>(op, "panelId"); break;
            case "create_tag": Check<View>(op, "viewId"); Check<Element>(op, "elementId"); Check<FamilySymbol>(op, "tagTypeId", false); break;
            case "create_dimension": Check<View>(op, "viewId"); Check<DimensionType>(op, "dimensionTypeId", false); Line(op);
                DimensionNativeEvidence.Resolve(Doc, op);
                break;
            case "place_viewport": Check<ViewSheet>(op, "sheetId"); Check<View>(op, "viewId"); break;
            case "move_drawing_placement": DrawingPlacementService.Validate(Doc, op); break;
            case "move_viewport_label": ViewportLabelService.Validate(Doc, op); break;
            case "move_datum_bubble": DatumBubbleService.Validate(Doc, op); break;
            case "change_titleblock_type": TitleBlockChangeService.Validate(Doc, op); break;
            case "create_pipe":
                var pipePreviewType = Check<PipeType>(op, "pipeTypeId");
                Check<PipingSystemType>(op, "systemTypeId"); Level(op);
                var pipePreviewLine = Line(op);
                MepSlopedPipeService.Preflight(op, pipePreviewLine);
                if (JsonDefaults.Has(op, "elbowTakeoutPreflight"))
                {
                    if (pipePreviewType is null) throw Invalid("Measured elbow preflight needs a loaded pipe type.");
                    if (MepElbowPreflightService.CheckPipeOperation(Doc, op, pipePreviewLine, pipePreviewType) is { } proof)
                        elbowPreflightResults.Add(proof);
                }
                break;
            case "create_duct":
                var ductPreviewType = Check<DuctType>(op, "ductTypeId");
                if (ductPreviewType is not null) MepAdvancedRoutingRules.RequireDuctShape(ductPreviewType.Shape.ToString(), JsonDefaults.Has(op, "diameterMm"));
                Check<MechanicalSystemType>(op, "systemTypeId"); Level(op); var ductPreviewLine = Line(op);
                if (!JsonDefaults.Has(op, "diameterMm") && (!JsonDefaults.Has(op, "widthMm") || !JsonDefaults.Has(op, "heightMm"))) throw Invalid("Duct requires diameterMm or widthMm + heightMm.");
                if (JsonDefaults.Has(op, "elbowTakeoutPreflight"))
                {
                    if (ductPreviewType is null) throw Invalid("Measured elbow preflight needs a loaded duct type.");
                    if (MepElbowPreflightService.CheckDuctOperation(Doc, op, ductPreviewLine, ductPreviewType) is { } ductProof)
                        elbowPreflightResults.Add(ductProof);
                }
                break;
            case "connect_elements": case "create_fitting":
                var connectionSides=MepConnectionInputRules.Validate(op);
                if(kind=="connect_elements"&&JsonDefaults.Bool(op,"allowUnassignedEquipmentPort"))
                {
                    var firstPort=SelectConnector(Required<Element>(op,"firstElementId"),op,"first");
                    var secondPort=SelectConnector(Required<Element>(op,"secondElementId"),op,"second");
                    if(firstPort.Domain!=Domain.DomainPiping||secondPort.Domain!=Domain.DomainPiping)throw Invalid("Known-unassigned permission applies to physical piping ports only.");
                    UnassignedEquipmentConnectionService.Review(firstPort,secondPort);
                }
                else
                {
                    var classes=connectionSides.Select(side=>sprinklerPreview?.Deferred(op,side)==true
                        ? new PipingClassEvidence(-1,-1,null,sprinklerPreview.System.TypeId,MEPSystemClassification.FireProtectWet.ToString())
                        : ValidateConnectorSelection(op,side)).Where(item=>item is not null).ToArray();
                    for(var index=1;index<classes.Length;index++)PipingCompatibilityRules.RequireCompatible(classes[0]!,classes[index]!);
                }
                if (kind == "create_fitting")
                {
                    var fittingKind=JsonDefaults.StringOr(op,"fittingType","elbow");
                    if(connectionSides.Length>2)
                    {
                        var owners=connectionSides.Select(side=>Check<Element>(op,side+"ElementId")).ToArray();
                        if (MepMixedJunctionRules.Validate(op) is double setback)
                        {
                            if (owners.Any(owner => owner is not null && owner is not (Pipe or Duct)))
                                throw Invalid("Mixed junction only supports native straight pipes or rectangular ducts.");
                            if (owners.All(owner => owner is not null))
                                MepMixedJunctionService.ValidatePorts(Doc,
                                    connectionSides.Select((side,i) => SelectConnector(owners[i]!,op,side)).ToArray(), setback);
                        }
                        if(owners.All(owner=>owner is not null))MultiportFittingReadbackService.ValidateInput(fittingKind,owners);
                        else foreach(var owner in owners.Where(owner=>owner is not null))
                            if(owner is not (Pipe or FlexPipe or Duct or FlexDuct or CableTray or Conduit))throw Invalid("Multiport fittings require explicit pipe, duct, cable-tray, or conduit curve owners.");
                        // ValidateConnectorSelection above already proved every deferred owner is an explicit
                        // create_pipe/create_duct endpoint. Full native owner/domain proof occurs in CaptureInput.
                    }
                    else FittingConnectionReadbackService.ValidateInput(fittingKind, Check<Element>(op,"firstElementId"));
                }
                break;
        }
        if (JsonDefaults.Has(op, "parameters"))
        {
            var target = kind == "set_parameter" ? Check<Element>(op, "elementId") : kind == "duplicate_type" ? Check<ElementType>(op, "sourceTypeId") : null;
            if (target is not null) foreach (var property in JsonDefaults.Get(op, "parameters").EnumerateObject()) ValidateParameter(target, property.Name, property.Value);
        }
        if (JsonDefaults.String(op, "id") is { } key)
        {
            var resultType = kind switch
            {
                "load_family" => typeof(Family),
                "create_family_instance" or "create_fitting" or "create_structural_column" or "create_structural_beam" or "create_isolated_foundation" => typeof(FamilyInstance),
                "create_wall_foundation" => typeof(WallFoundation),
                "create_rebar_set" or "create_rebar_stirrup" => typeof(Autodesk.Revit.DB.Structure.Rebar),
                "create_ceiling" => typeof(Ceiling),
                "create_material" or "duplicate_material" => typeof(Material),
                "create_fill_pattern" => typeof(FillPatternElement),
                "create_footprint_roof" => typeof(FootPrintRoof),
                "create_text_note" => typeof(TextNote),
                "create_detail_line" => typeof(DetailCurve),
                "create_cable_tray" => typeof(CableTray),
                "create_conduit" => typeof(Conduit),
                "duplicate_type" => Check<ElementType>(op, "sourceTypeId")?.GetType() ?? typeof(ElementType),
                "duplicate_architecture_type" => typeof(FamilySymbol),
                "create_level" => typeof(Level), "create_grid" => typeof(Grid), "create_wall" => typeof(Wall), "create_floor" => typeof(Floor),
                "create_railing" => typeof(Autodesk.Revit.DB.Architecture.Railing),
                "create_direct_shape" => typeof(DirectShape), "create_toposolid" => typeof(Toposolid),
                "create_room_separation" or "create_model_line" => typeof(ModelCurve),
                "create_filled_region" => typeof(FilledRegion),
                "create_view_3d" => typeof(View3D), "create_drawing_projection" or "create_view_section" or "create_elevation_views" or "create_callout_view" => typeof(ViewSection),
                "create_opening" => typeof(Opening), "create_room" => typeof(Autodesk.Revit.DB.Architecture.Room), "create_circuit" => typeof(ElectricalSystem), "create_wire" => typeof(Wire),
                Wave2HeatmapViewRules.Operation => typeof(ViewDrafting), "create_view_plan" => typeof(ViewPlan), "create_sheet" => typeof(ViewSheet), "create_schedule" => typeof(ViewSchedule), "create_panel_schedule" => typeof(PanelScheduleView),
                "place_viewport" => typeof(Element), "create_pipe" => typeof(Pipe), "create_duct" => typeof(Duct), _ => typeof(Element)
            };
            predicted[key] = resultType;
            predictedOperations[key] = op.Clone();
        }
    }
    internal OperationReceipt ExecuteStair(JsonElement op, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        ValidateStair(op);
        var baseLevel = Required<Level>(op, "baseLevelId");
        var topLevel = Required<Level>(op, "topLevelId");
        using var scope = new StairsEditScope(Doc, "AI 受控楼梯");
        var stairId = ElementId.InvalidElementId;
        var runIds = new List<ElementId>();
        var landingIds = new List<long>();
        var failureCapture = new UnifiedFailureKernel(FailurePolicyMode.GuardedCommit);
        var cleanup = new StairExecutionCleanup();
        try
        {
            cancellation.ThrowIfCancellationRequested();
            cleanup.StartingScope();
            stairId = scope.Start(baseLevel.Id, topLevel.Id);
            cleanup.ScopeStarted();
            using (var transaction = new Transaction(Doc, "AI 楼梯梯段与平台"))
            {
                if (transaction.Start() != TransactionStatus.Started) throw Invalid("Unable to start stair transaction.");
                transaction.SetFailureHandlingOptions(transaction.GetFailureHandlingOptions().SetFailuresPreprocessor(failureCapture).SetClearAfterRollback(true).SetForcedModalHandling(true));
                StairGeometryService.Configure(Doc,stairId,op);
                foreach (var run in JsonDefaults.Array(op, "runs"))
                {
                    cancellation.ThrowIfCancellationRequested();
                    var line = Autodesk.Revit.DB.Line.CreateBound(Point(JsonDefaults.Get(run, "start")), Point(JsonDefaults.Get(run, "end")));
                    bool sketched=run.TryGetProperty("sketch",out _);
                    var stairRun=sketched?StairGeometryService.CreateSketchedRun(Doc,stairId,op,run):StairsRun.CreateStraightRun(Doc, stairId, line, StairsRunJustification.Center);
                    if(!sketched)stairRun.ActualRunWidth=Mm(PlanRules.Number(run,"widthMm"));
                    runIds.Add(stairRun.Id);
                }
                if (JsonDefaults.String(op, "landingMode") == "automaticBetweenRuns")
                {
                    for (var index = 0; index < runIds.Count - 1; index++)
                    {
                        cleanup.Phase = StairExecutionPhase.BuildingLandings;
                        cancellation.ThrowIfCancellationRequested();
                        if (!StairsLanding.CanCreateAutomaticLanding(Doc, runIds[index], runIds[index + 1]))
                            throw Invalid($"Revit cannot create an automatic landing between runs {index + 1} and {index + 2}.");
                        var createdLandings=StairsLanding.CreateAutomaticLanding(Doc, runIds[index], runIds[index + 1]);
                        if(createdLandings.Count==0)throw Invalid("Native automatic landing returned no component IDs.");
                        landingIds.AddRange(createdLandings.Select(id=>id.Value));
                    }
                }
                if(JsonDefaults.String(op,"landingMode")=="sketched")
                {
                    cleanup.Phase=StairExecutionPhase.BuildingLandings;
                    cancellation.ThrowIfCancellationRequested();
                    landingIds.AddRange(StairGeometryService.CreateSketchedLandings(Doc,stairId,op,cancellation));
                }
                Doc.Regenerate();
                StairGeometryService.Verify(Doc,(Stairs)Doc.GetElement(stairId),op,runIds.Select(id=>id.Value).ToArray(),landingIds.ToArray());
                cleanup.Phase = StairExecutionPhase.CommittingTransaction;
                cancellation.ThrowIfCancellationRequested();
                if (transaction.Commit() != TransactionStatus.Committed) throw Invalid("Revit rejected the stair transaction.");
            }
            cleanup.Phase = StairExecutionPhase.CommittingScope;
            cancellation.ThrowIfCancellationRequested();
            scope.Commit(failureCapture);
            // Do not throw cancellation after a potentially committed scope; return/read its exact receipt.
            cleanup.ScopeCommitReturned();
            var stair = Doc.GetElement(stairId) as Stairs ?? throw Invalid("Revit did not return the created stair.");
            StairGeometryService.Verify(Doc,stair,op,runIds.Select(id=>id.Value).ToArray(),landingIds.ToArray());
            var created = new List<long> { stair.Id.Value };
            created.AddRange(stair.GetStairsRuns().Select(id => id.Value));
            created.AddRange(stair.GetStairsLandings().Select(id => id.Value));
            created.AddRange(stair.GetStairsSupports().Select(id=>id.Value));
            created.AddRange(stair.GetAssociatedRailings().Select(id=>id.Value));
            return new(created.Distinct().ToList(), [])
            {
                Evidence = new { stairId = stair.Id.Value, runIds = stair.GetStairsRuns().Select(id => id.Value).ToArray(), landingIds = stair.GetStairsLandings().Select(id => id.Value).ToArray(), landingMode = JsonDefaults.String(op, "landingMode"),native=StairGeometryService.Snapshot(Doc,stair),reviewedTypeAndGeometryVerified=true,completeStairConnectionsVerified=false,engineeringComplianceVerified=false, warnings = failureCapture.Messages.ToArray(), note = "Native StairsEditScope result; no automatic save." }
            };
        }
        catch (Exception ex)
        {
            var evidence = cleanup.AfterFailure(() => scope.Cancel());
            throw new StairExecutionFailure(ex, evidence, failureCapture.Messages);
        }
    }
    public OperationReceipt Execute(JsonElement op)
    {
        op = ElementIdentityGuardService.VerifyAndStrip(Doc, op);
        var kind = JsonDefaults.String(op, "operationType")!;
        Element? created = null;
        OpeningHostSurfaceBinding? openingHostSurface = null;
        bool? columnSymbolWasActive = null;
        JsonElement? materializedColumn = null;
        double? familyExpectedRotationRadians = null;
        JsonElement? resolvedPrimary = null;
        ArchitectureHostedReadback? hostedExpected = null;
        TagTargetReadback? tagExpected = null;
        DimensionCreationReadback? dimensionExpected = null;
        DimensionReferenceBinding[]? dimensionReferenceBindings = null;
        FittingCreationBinding? fittingExpected = null;
        MultiportFittingCreationBinding? multiportFittingExpected = null;
        object? ductHostEvidence = null;
        long? replacedWallDeviceId = null;
        var returnElectricalUpgrade = false;
        switch (kind)
        {
            case "move_lighting_fixtures": return lightingMoves.Apply(Doc, op);
            case string bimKind when BimOperationRules.IsOperation(bimKind):
                return ExecuteBimOperation(op, bimKind);
            case string hKind when HorizunInspiredOpsRules.IsWriteOperation(hKind):
                return HorizunInspiredOpsService.Execute(Doc, op, hKind);
            case string fKind when FramingAndDetailingOpsRules.IsWriteOperation(fKind):
                return FramingAndDetailingOpsService.Execute(Doc, op, fKind);
            case FamilyEditRules.EditOperation:
                return FamilyEditService.Execute(Doc, op);
            case FederationAndCoordRules.CopyFromLinkOperation:
                return FederationAndCoordService.ExecuteCopyFromLink(Doc, op);
            case string wKind when WorksharedAndValidateRules.IsExtendedOp(wKind):
                return WorksharedAndValidateService.ExecuteExtended(Doc, op, wKind);
            case "adjust_structural_endpoints": return endpointAdjuster.Apply(Doc, op);
            case "create_structural_beam": case "create_isolated_foundation": return structuralElements.Create(Doc, op);
            case "create_wall_foundation": return wallFoundations.Create(Doc, op);
            case "create_rebar_set": case "create_rebar_stirrup": return rebarCreations.Create(Doc, op);
            case "create_ceiling": return ceilingCreations.Create(Doc, op);
            case "create_material": case "duplicate_material": return materialCreations.Create(Doc, op);
            case "assign_material":
                return materialCreations.Assign(Doc, Required<Element>(op, "elementId"),
                    JsonDefaults.String(op, "parameter")!, Required<Material>(op, "materialId"));
            case "set_compound_layer_material":
                return materialCreations.SetCompoundLayerMaterial(Doc, Required<HostObjAttributes>(op, "typeId"),
                    (int)JsonDefaults.Int64(op, "layerIndex")!.Value, Required<Material>(op, "materialId"));
            case "move_elements": case "rotate_elements": case "copy_elements": case "mirror_elements":
                return ElementTransformService.Execute(Doc, op, Id);
            case "paint_face": case "create_fill_pattern": case "set_material_appearance": case "set_compound_layer_width": case "set_compound_layers": case "create_direct_shape":
            case "edit_slab_shape": case "create_toposolid": case "create_room_separation": case "create_model_line": case "create_filled_region":
                return SurfaceAndShapeService.Execute(Doc, op, Id);
            case "configure_curtain_wall_type": case "configure_railing_type":
                return CurtainAndRailingService.Execute(Doc, op, Id);
            case Wave2HeatmapViewRules.Operation: return Wave2HeatmapViewService.Execute(Doc,op);
            case "create_drawing_projection": return Drawing040Projection.Execute(Doc, op);
            case "create_view_3d": case "create_view_section": case "set_view_display":
                return TrackNative036(ViewCreationAndDisplayService.Execute(Doc, op, Id));
            case "create_elevation_views": case "create_callout_view": case "apply_view_template": case "set_view_filter_override":
                return TrackNative036(ViewDocumentationUpgradeService.Execute(Doc, op, Id));
            case "edit_curtain_grid": return CurtainGridEditService.Execute(Doc, op, Id);
            case "create_room_finishes": case "split_multilayer_wall": case "split_multilayer_floor": case "excavate_toposolid": return architectureFinishes.Execute(Doc, op);
            case LegendGenerationRules.Operation: return familyLegends.Apply(Doc, op);
            case "create_wall_sweep": return WallSweepService.Execute(Doc, op, Id);
            case "switch_join_order": case "unjoin_geometry": case "cut_geometry_void":
                return GeometryCutAndJoinService.Execute(Doc, op, Id);
            case "create_toposolid_subdivision": case "set_toposolid_stability": case "bind_shared_parameter": case "write_element_storage_metadata":
                return SiteAndMetadataUpgradeService.Execute(Doc, op, Id);
            case ColdWaterRiserTerminalRules.Operation: return ExecuteColdWaterTerminal(op);
            case "place_duct_end_cap": case "break_mep_curve": case "insert_inline_accessory": case "duplicate_mep_insulation_type": case "add_mep_insulation": case "create_flex_mep":
                return MepAdvancedRoutingService.Execute(Doc, op, Id);
            case "create_extrusion_roof": case "create_roof_edge_element": case "create_shaft_opening": case "create_ramp":
                return RoofShaftRampService.Execute(Doc, op, Id);
            case "create_spot_annotation": case "configure_color_fill_scheme": case "create_revision_cloud": case "configure_schedule_formatting":
                return DocumentationAdvancedService.Execute(Doc, op, Id);
            case "configure_project_coordinates": case "create_model_group": case "place_model_group": case "purge_unused_elements":
                return ProjectCoordinationAndPurgeService.Execute(Doc, op, Id);
            case "create_area_reinforcement": case "create_path_reinforcement": case "create_beam_system": case "create_structural_truss": case "create_structural_brace":
                return StructuralAdvancedService.Execute(Doc, op, Id);
            case "generate_parametric_family":
                return ParametricFamilyGeneratorService.Execute(Doc, op, Id);
            case "configure_mep_system_type":
            {
                var systemConfigTarget = Id(op, "systemTypeId");
                var data = MepSystemTypeConfigService.Execute(Doc, op, systemConfigTarget);
                var reviewed = op.Clone();
                native036Verifiers.Add(() => MepSystemTypeConfigService.Verify(Doc, reviewed, systemConfigTarget));
                return new([], [systemConfigTarget.Value]) { Evidence = data };
            }
            case "reshape_tray_route_stock":
            {
                var result = MepTrayReshapeService.Apply(Doc, op);
                native036Verifiers.Add(result.verify);
                trayTagRestorations.Add(result.restoreTagHeads);
                return new([], [result.id.Value]) { Evidence=result.evidence };
            }
            case MixedTrayTeeRouteService.Operation:
            {
                var receipt = MixedTrayTeeRouteService.Apply(Doc, op, out var verify);
                native036Verifiers.Add(verify);
                return receipt;
            }
            case RefinedCoordinationRfi.AdaptiveJunction:
            case MepCoordinationExecutionRules.Bridge:
            case MepCoordinationExecutionRules.HydrantBranch:
            case MepCoordinationExecutionRules.Reduce:
            case MepCoordinationExecutionRules.Offset:
            case MepCoordinationExecutionRules.Branch: return ExecuteCoordination(op);
            case "adjust_mep_curve_endpoint": return mepNudge.Apply(Doc, op);
            case "configure_duct_type": case "configure_cable_tray_type":
                return TrackNative036(MepRoutingPreferencesService.Apply(Doc, op));
            case "resize_mep_run":
            {
                var result = MepCurveResizeService.Execute(Doc, op);
                if (result.ReadbackBinding is not MepCurveResizeService.Binding expectation) throw Invalid("Native run resize readback is missing.");
                native036Verifiers.Add(() => MepCurveResizeService.Verify(Doc, expectation));
                return result;
            }
            case "activate_coordination_sleeve_symbol": return MepPenetrationSleevesService.Activate(Doc,op);
            case "place_penetration_sleeves": return TrackNative036(MepPenetrationSleevesService.Apply(Doc, op));
            case "configure_pipe_type":
            {
                var pipeConfig = ConfigurePipeTypeService.Execute(Doc, op, Id);
                if (pipeConfig.ReadbackBinding is not ConfigurePipeTypeService.ReadbackBinding binding)
                    throw Invalid("Missing native pipe routing readback binding.");
                pipeTypeBindings.Add(binding);
                return pipeConfig;
            }
            case "configure_wall_cross_section": case "set_coreless_compound_layers":
                return WallCrossSectionUpgradeService.Execute(Doc, op, Id);
            case "create_analytical_member": case "create_analytical_panel":
                return StructuralAnalyticalService.Execute(Doc, op, Id);
            case "create_mep_space": case "create_hvac_zone": case "create_mep_system":
                return MepSystemsAndSpacesService.Execute(Doc, op, Id);
            case "set_element_phase": case "manage_design_option":
                return PhaseAndDesignOptionService.Execute(Doc, op, Id);
            case "create_footprint_roof": return roofCreations.Create(Doc, op);
            case "create_text_note": case "create_detail_line": return annotationCreations.Create(Doc, op);
            case "create_cable_tray": case "create_conduit":
            {
                var runReceipt = electricalRuns.Create(Doc, op);
                foreach (long runId in runReceipt.Created) materializedOperations.Add(runId, op.Clone());
                return runReceipt;
            }
            case "join_geometry": return geometryJoins.Apply(Doc, op, Required<Element>(op, "firstElementId"), Required<Element>(op, "secondElementId"));
            case "load_family": return FamilyLibraryService.Load(Doc, op);
            case "change_titleblock_type":
                var titleBlockReceipt=TitleBlockChangeService.Apply(Doc,op);
                if (titleBlockReceipt.ReadbackBinding is not TitleBlockChangeService.ReadbackBinding titleBlockBinding)
                    throw Invalid("Titleblock execution did not return a native readback binding.");
                documentationTitleBlocks.Add((titleBlockBinding,titleBlockReceipt.Changed.Count>0));
                return titleBlockReceipt;
            case "create_family_instance":
                var symbol = Symbol(op)!; var level = (JsonDefaults.Has(op, "hostFace") ? null : Level(op))!; var point = Point(op);
                ValidateFamilyTypeReference(op, symbol);
                RequireSeismicPlacement(op,symbol);
                AllowArchitecturePlacementActivation(op, symbol);
                if (!symbol.IsActive) { symbol.Activate(); Doc.Regenerate(); }
                var placement = symbol.Family.FamilyPlacementType;
                if (JsonDefaults.Has(op,"replaceElementId") && JsonDefaults.String(op,"coordinationDeviceKind")=="overhead")
                {
                    var upgraded=CoordinationDevicePlacementService.UpgradeLighting(Doc,symbol,op,point);
                    created=upgraded.instance;
                    deviceHostVerifiers.Add(upgraded.verify);
                    returnElectricalUpgrade=true;
                }
                else if (JsonDefaults.Has(op, "supportAnchor"))
                {
                    var anchor = ReadSupportAnchor(op,symbol);
                    var inst = Doc.Create.NewFamilyInstance(point,symbol,level,StructuralType.NonStructural)
                        ?? throw Invalid("Could not place independent support frame.");
                    Doc.Regenerate();
                    if(inst.Location is not LocationPoint supportDatum || Math.Abs(supportDatum.Point.X-point.X)>Mm(0.1) || Math.Abs(supportDatum.Point.Y-point.Y)>Mm(0.1) || Math.Abs(supportDatum.Point.Z-point.Z)>Mm(10000))
                        throw Invalid("The new independent support did not reproduce the input analytical placement datum.");
                    var datumDelta=point.Z-supportDatum.Point.Z;
                    if(Math.Abs(datumDelta)>Mm(0.01)) ElementTransformUtils.MoveElement(Doc,inst.Id,new XYZ(0,0,datumDelta));
                    Doc.Regenerate();
                    if(inst.Location is not LocationPoint resolvedSupportDatum || resolvedSupportDatum.Point.DistanceTo(point)>Mm(0.1))
                        throw Invalid("Exact support insertion point could not be established.");
                    if (JsonDefaults.Double(op,"rotationDegrees") is double supportRotation && Math.Abs(supportRotation)>1e-9)
                        ElementTransformUtils.RotateElement(Doc,inst.Id,Autodesk.Revit.DB.Line.CreateBound(point,point+XYZ.BasisZ),supportRotation*Math.PI/180);
                    Doc.Regenerate();
                    VerifySupportAnchor(inst,anchor.link,anchor.targets);
                    _=MepCoordinationExecutionGuard.Verify(Doc,[inst.Id],2200,deviceRole:"support");
                    var supportId=inst.Id;
                    deviceHostVerifiers.Add(() => {
                        VerifySupportAnchor(Doc.GetElement(supportId) as FamilyInstance ?? throw Invalid("Support frame disappeared."),
                            anchor.link,anchor.targets);
                        _=MepCoordinationExecutionGuard.Verify(Doc,[supportId],2200,deviceRole:"support");
                    });
                    created = inst;
                }
                else if (JsonDefaults.Has(op, "linkedFloorUnderside"))
                {
                    var seat = ResolveLinkedFloorUnderside(op, symbol, point);
                    var instance = Doc.Create.NewFamilyInstance(seat.HostReference, seat.Point, seat.Direction, symbol)
                        ?? throw Invalid("Native linked underside creation did not place the family.");
                    Doc.Regenerate();
                    var readFace = instance.HostFace;
                    var readPoint = instance.Location as LocationPoint;
                    var readDistance = readPoint is null ? double.PositiveInfinity : JsonDefaults.InternalToMm(readPoint.Point.DistanceTo(seat.Point));
                    var readStable = readFace?.ConvertToStableRepresentation(Doc);
                    // Revit serializes the same host reference differently after placement.
                    // Compare the native face token in the linked document, not gateway text.
                    var sourceDocument = (Doc.GetElement(seat.LinkId) as RevitLinkInstance)?.GetLinkDocument();
                    var sourceFace = readFace is not null && readFace.ElementId == seat.LinkId &&
                        readFace.LinkedElementId == seat.FloorId && sourceDocument is not null
                        ? readFace.CreateReferenceInLink() : null;
                    var sameNativeFace = sourceFace is not null && sourceFace.ElementId == seat.FloorId &&
                        sourceFace.ConvertToStableRepresentation(sourceDocument!) == seat.StableLinkedFace;
                    var axis = instance.GetTransform().BasisZ.Normalize();
                    if (readDistance > FamilyHostGeometryRules.LinkedFloorReadbackToleranceMm ||
                        instance.Symbol.Id != symbol.Id || readFace is null || readFace.ElementId != seat.LinkId ||
                        readFace.LinkedElementId != seat.FloorId || !sameNativeFace ||
                        !axis.IsAlmostEqualTo(-XYZ.BasisZ,1e-8))
                        throw Invalid($"Linked underside native readback mismatch (rolled back): offsetMm={readDistance:G8}, symbol={instance.Symbol.Id.Value}, link={readFace?.ElementId.Value}, floor={readFace?.LinkedElementId.Value}, refMatches={sameNativeFace}, basisZ={axis}, faceRef={readStable}, canonicalFaceRef={sourceFace?.ConvertToStableRepresentation(sourceDocument!)}, expectedCanonicalFaceRef={seat.StableLinkedFace}.");
                    if (Doc.GetElement(seat.LinkId) is not RevitLinkInstance activeLink ||
                        sourceDocument?.GetElement(seat.FloorId) is not Floor activeFloor)
                        throw Invalid("The native linked floor disappeared during placement; roll back.");
                    CollisionCheckService.RequireNoLinkedHostPenetration(instance, activeLink, activeFloor);
                    created = instance;
                }
                else if (JsonDefaults.Has(op, "hostFace"))
                {
                    var ductHost = Required<Duct>(op, "hostElementId");
                    var faceSeat = DuctFacePlacementService.Resolve(Doc, ductHost, symbol, op, point);
                    var terminal = DuctFacePlacementService.Place(Doc, ductHost, symbol, faceSeat);
                    var ductId = ductHost.Id; var terminalId = terminal.Id; var terminalTypeId = symbol.Id;
                    ductFaceVerifiers.Add(() =>
                    {
                        if (Doc.GetElement(terminalId) is not FamilyInstance refreshed)
                            throw Invalid("The hosted duct terminal no longer exists.");
                        DuctFacePlacementService.Verify(Doc, refreshed, ductId, terminalTypeId, faceSeat);
                    });
                    ductHostEvidence = new { terminalId = terminalId.Value, hostElementId = ductId.Value,
                        hostFace = JsonDefaults.String(op, "hostFace"), faceReference = faceSeat.Stable,
                        projectedPoint = new { xMm = JsonDefaults.InternalToMm(faceSeat.Point.X),
                            yMm = JsonDefaults.InternalToMm(faceSeat.Point.Y), zMm = JsonDefaults.InternalToMm(faceSeat.Point.Z) },
                        nativeReadbackVerified = true };
                    created = terminal;
                }
                else if (placement == FamilyPlacementType.WorkPlaneBased && JsonDefaults.Has(op,"coordinationHost"))
                {
                    var result=CoordinationDevicePlacementService.Place(Doc,symbol,op,point);
                    created=result.instance;
                    ductHostEvidence=result.shiftEvidence;
                    replacedWallDeviceId=result.replacedId;
                    deviceHostVerifiers.Add(result.verify);
                }
                else if (placement == FamilyPlacementType.WorkPlaneBased && JsonDefaults.String(op, "placementMode") == "legacyPoint")
                {
                    // Preserve place-lighting.csx exactly: this overload intentionally does not attach a level or host.
                    created = Doc.Create.NewFamilyInstance(point, symbol, StructuralType.NonStructural);
                    Doc.Regenerate();
                    if (created.Location is not LocationPoint legacyLocation || legacyLocation.Point.DistanceTo(point) > Mm(1))
                        throw Invalid("The legacy fixture placement did not preserve the reviewed XYZ coordinate within 1 mm. The whole plan will roll back.");
                }
                else if (placement == FamilyPlacementType.WorkPlaneBased && JsonDefaults.Has(op,"steelSeatNormal"))
                {
                    var host = Required<FamilyInstance>(op,"hostElementId");
                    var seat = ResolveSteelBoltSeat(host,symbol,op,point);
                    var guide = Math.Abs(seat.Normal.Z)<.9 ? XYZ.BasisZ : XYZ.BasisX;
                    var direction = (guide-seat.Normal*guide.DotProduct(seat.Normal)).Normalize();
                    var bolt = Doc.Create.NewFamilyInstance(seat.Reference,point,direction,symbol) ?? throw Invalid("Native steel seat did not place the family.");
                    Doc.Regenerate();
                    if (bolt.Location is not LocationPoint boltLocation || boltLocation.Point.DistanceTo(point)>Mm(.1) ||
                        bolt.Symbol.Id!=symbol.Id || bolt.Host?.Id!=host.Id ||
                        !bolt.GetTransform().BasisZ.Normalize().IsAlmostEqualTo(seat.Normal,1e-8))
                        throw Invalid("Exact steel seat point, host, symbol or oriented shaft axis failed native readback; roll back.");
                    created=bolt;
                }
                else if (placement == FamilyPlacementType.WorkPlaneBased)
                {
                    var host = Required<Wall>(op, "hostElementId");
                    var face = ResolveWallFacePlacement(host, op, point, "execution-current-host-geometry");
                    created = Doc.Create.NewFamilyInstance(face.Reference, face.Point, XYZ.BasisZ, symbol);
                }
                else if (placement == FamilyPlacementType.OneLevelBasedHosted)
                    created = Doc.Create.NewFamilyInstance(point, symbol, Required<Element>(op, "hostElementId"), level, StructuralType.NonStructural);
                else if (JsonDefaults.String(op, "fixedStructuralRole") is { } fixedRole)
                {
                    var role = FixedPointRole(symbol, fixedRole);
                    var instance = Doc.Create.NewFamilyInstance(point, symbol, level, role) ?? throw Invalid("The fixed structural family did not place.");
                    Doc.Regenerate();
                    if (instance.Location is not LocationPoint initial || !MatchesFixedNativeRole(instance, role))
                        throw Invalid($"The fixed structural family returned {instance.StructuralType} / {instance.Location?.GetType().Name} rather than {role} / LocationPoint.");
                    var correction = point - initial.Point;
                    if (correction.GetLength() > Mm(0.001))
                    {
                        if (Math.Abs(correction.X) > Mm(0.1) || Math.Abs(correction.Y) > Mm(0.1))
                            throw Invalid("Native fixed structural XY changed at creation; roll back.");
                        ElementTransformUtils.MoveElement(Doc, instance.Id, correction);
                        Doc.Regenerate();
                    }
                    var targetRotation = (JsonDefaults.Double(op, "rotationDegrees") ?? 0) * Math.PI / 180;
                    var deltaAngle = targetRotation - initial.Rotation;
                    if (Math.Abs(deltaAngle) > 1e-10)
                        ElementTransformUtils.RotateElement(Doc, instance.Id, Autodesk.Revit.DB.Line.CreateBound(point, point + XYZ.BasisZ), deltaAngle);
                    Doc.Regenerate();
                    if (instance.Location is not LocationPoint result || result.Point.DistanceTo(point) > Mm(0.1) ||
                        Math.Abs(Math.Atan2(Math.Sin(result.Rotation - targetRotation), Math.Cos(result.Rotation - targetRotation))) > 1e-8 ||
                        instance.Symbol.Id != symbol.Id || !MatchesFixedNativeRole(instance, role) || instance.LevelId != level.Id)
                        throw Invalid($"Fixed family native point, role, symbol, level or rotation differs; roll back. Actual point={((instance.Location as LocationPoint)?.Point)}, rotation={((instance.Location as LocationPoint)?.Rotation)}, symbol={instance.Symbol.Id.Value}, level={instance.LevelId.Value}, role={instance.StructuralType}; expected point={point}, rotation={targetRotation}, symbol={symbol.Id.Value}, level={level.Id.Value}, role={role}.");
                    created = instance;
                }
                else created = Doc.Create.NewFamilyInstance(point, symbol, level, StructuralType.NonStructural);
                if (MepCoordinationExecutionRules.Device(op) && placement == FamilyPlacementType.OneLevelBased &&
                    created is FamilyInstance device)
                {
                    Doc.Regenerate();
                    if (device.Location is not LocationPoint actualPoint ||
                        Math.Abs(actualPoint.Point.X-point.X)>Mm(.1) || Math.Abs(actualPoint.Point.Y-point.Y)>Mm(.1))
                        throw new BridgeException("coordination_device_readback","Native level-based device did not preserve its reviewed CAD XY point.");
                    var dz=point.Z-actualPoint.Point.Z;
                    if (Math.Abs(dz)>Mm(.01))
                    {
                        ElementTransformUtils.MoveElement(Doc,device.Id,XYZ.BasisZ*dz);
                        Doc.Regenerate();
                    }
                }
                if (ArchitecturePrimaryReadbackService.IsHostedArchitecture(symbol))
                {
                    Doc.Regenerate();
                    if (created.Location is not LocationPoint initialLocation) throw Invalid("Door/window has no native point and rotation evidence; roll back.");
                    familyExpectedRotationRadians = ArchitecturePlacementReadbackRules.ExpectedRotation(initialLocation.Rotation,
                        JsonDefaults.Has(op, "rotationDegrees") ? PlanRules.Number(op, "rotationDegrees") : 0);
                    hostedExpected = new(symbol.Id.Value, Id(op,"hostElementId").Value, level.Id.Value, symbol.Category!.Id.Value,
                        new(JsonDefaults.InternalToMm(point.X), JsonDefaults.InternalToMm(point.Y), JsonDefaults.InternalToMm(point.Z), familyExpectedRotationRadians.Value));
                }
                if (!JsonDefaults.Has(op, "supportAnchor") && !JsonDefaults.Has(op, "fixedStructuralRole") && !JsonDefaults.Has(op, "hostFace") && !(JsonDefaults.Has(op,"coordinationHost") && placement==FamilyPlacementType.WorkPlaneBased) && JsonDefaults.Double(op, "rotationDegrees") is double rotation && rotation != 0)
                    ElementTransformUtils.RotateElement(Doc, created.Id, Autodesk.Revit.DB.Line.CreateBound(point, point + XYZ.BasisZ), rotation * Math.PI / 180);
                break;
            case "duplicate_type": created = Required<ElementType>(op, "sourceTypeId").Duplicate(JsonDefaults.String(op, "name")!); break;
            case "duplicate_architecture_type": return architectureCopies.Apply(Doc, op);
            case "set_parameter":
                var target = Required<Element>(op, "elementId");
                var parameterName = JsonDefaults.String(op, "parameter")!;
                var wroteParameter = SetParameter(target, parameterName, JsonDefaults.Get(op, "value"));
                if (parameterName is "BIP:SHEET_NUMBER" or "BIP:SHEET_NAME" or "BIP:VIEW_NAME" or "BIP:VIEW_SCALE_PULLDOWN_METRIC")
                    documentationMetadata.Add((op.Clone(), wroteParameter));
                return OperationReceipt.ForParameter(target.Id.Value, parameterName, wroteParameter);
            case "refresh_qa_coordination_view": case "place_qa_issue_markers": case "clear_qa_issue_markers":
                var qa=QaCoordinationService.Execute(Doc,op);
                var qe=JsonSerializer.SerializeToElement(qa,JsonDefaults.Options);
                long qi=qe.GetProperty("viewId").GetInt64();
                bool isNew=qe.TryGetProperty("created",out var qaCreated)&&qaCreated.GetBoolean();
                return new OperationReceipt(isNew?[qi]:[],isNew?[]:[qi]) {Evidence=qa};
            case "rollback_ai_batch": return RevitCommandRouter.DeleteAiBatch(Doc,op);
            case "delete_element":
            {
                var allowed=StrictDeletionRules.Read(op);
                var deleted=Doc.Delete(Id(op,"elementId")).Select(id=>id.Value).ToList();
                if(allowed.Length!=0)
                {
                    StrictDeletionRules.RequireExact(allowed,deleted);
                    return new([],deleted) { Evidence=new { allowedDeletionIds=allowed, nativeDeleteReturnedIds=deleted.Order().ToArray(),
                        nativeDeleteReturnVerified=true } };
                }
                return new([],deleted);
            }
            case "create_level": created = Autodesk.Revit.DB.Level.Create(Doc, Mm(PlanRules.Number(op, "elevationMm"))); created.Name = JsonDefaults.String(op, "name")!; break;
            case "create_grid": created = ArchitectureService.CreateGrid(Doc, op); break;
            case "create_structural_column":
                materializedColumn = MaterializeArchitectureColumn(op);
                var columnSymbol = Required<FamilySymbol>(materializedColumn.Value, "symbolId");
                AllowArchitecturePlacementActivation(op, columnSymbol);
                columnSymbolWasActive = columnSymbol.IsActive;
                created = ArchitectureService.CreateColumn(Doc, materializedColumn.Value); break;
            case "create_wall":
            {
                var wallTypeId = Id(op, "wallTypeId"); var wallLevel = Level(op)!;
                Wall createdWall;
                if (JsonDefaults.Has(op, "profile"))
                {
                    var (curves, normal) = WallProfile(op);
                    if (JsonDefaults.Bool(op, "flip")) normal = -normal;
                    resolvedPrimary = ArchitecturePrimaryReadbackService.Resolve(op, wallTypeId.Value, wallLevel);
                    createdWall = Wall.Create(Doc, curves, wallTypeId, wallLevel.Id, JsonDefaults.Bool(op, "structural"), normal);
                    ArchitecturePrimaryReadbackService.CalibrateCreatedProfileWall(Doc,createdWall,resolvedPrimary.Value,wallLevel);
                }
                else
                {
                    var wallTopLevel = JsonDefaults.Has(op, "topLevelId") ? Required<Level>(op, "topLevelId") : null;
                    var wallBaseOffsetMm = JsonDefaults.Double(op, "offsetMm") ?? 0;
                    var wallTopOffsetMm = JsonDefaults.Double(op, "topOffsetMm") ?? 0;
                    var wallHeightMm = wallTopLevel is not null
                        ? JsonDefaults.InternalToMm(wallTopLevel.ProjectElevation - wallLevel.ProjectElevation) + wallTopOffsetMm - wallBaseOffsetMm
                        : PlanRules.Number(op, "heightMm");
                    if (!double.IsFinite(wallHeightMm) || wallHeightMm < 1)
                        throw Invalid("Wall height must be at least 1 mm above base level + offsetMm.");
                    resolvedPrimary = ArchitecturePrimaryReadbackService.Resolve(op, wallTypeId.Value, wallLevel, null, wallTopLevel);
                    createdWall = Wall.Create(Doc, Line(op), wallTypeId, wallLevel.Id, Mm(wallHeightMm), Mm(wallBaseOffsetMm), JsonDefaults.Bool(op, "flip"), JsonDefaults.Bool(op, "structural"));
                    if (wallTopLevel is not null)
                    {
                        var topConstraintParam = createdWall.get_Parameter(BuiltInParameter.WALL_HEIGHT_TYPE) ?? throw Invalid("Native WALL_HEIGHT_TYPE parameter is missing.");
                        if (topConstraintParam.IsReadOnly || !topConstraintParam.Set(wallTopLevel.Id)) throw Invalid("Revit refused wall topLevelId constraint.");
                        SetBuiltIn(createdWall, BuiltInParameter.WALL_TOP_OFFSET, Mm(wallTopOffsetMm));
                    }
                }
                if (ArchitecturePrimaryReadbackRules.WallLocationLine(op) is int locLineVal)
                {
                    var locParam = createdWall.get_Parameter(BuiltInParameter.WALL_KEY_REF_PARAM)
                        ?? throw Invalid("Native WALL_KEY_REF_PARAM parameter is missing.");
                    if (locParam.IsReadOnly || !locParam.Set(locLineVal))
                        throw Invalid("Revit refused wall locationLine setting.");
                }
                var (disallowWallStart, disallowWallEnd) = GeometryJoinRules.ResolveEndDisallow(op);
                if (disallowWallStart) WallUtils.DisallowWallJoinAtEnd(createdWall, 0);
                if (disallowWallEnd) WallUtils.DisallowWallJoinAtEnd(createdWall, 1);
                if (createdWall.Location is LocationCurve wallLocation)
                {
                    static JoinType ParseJoinType(string jt) => jt switch
                    {
                        "miter" => JoinType.Miter,
                        "square_off" => JoinType.SquareOff,
                        _ => JoinType.Abut
                    };
                    if (!disallowWallStart && JsonDefaults.String(op, "joinTypeStart") is { } jtStart)
                        wallLocation.set_JoinType(0, ParseJoinType(jtStart));
                    if (!disallowWallEnd && JsonDefaults.String(op, "joinTypeEnd") is { } jtEnd)
                        wallLocation.set_JoinType(1, ParseJoinType(jtEnd));
                }
                created = createdWall;
                break;
            }
            case "create_railing":
            {
                var railingTypeId = Id(op, "railingTypeId");
                var railingLevel = Level(op)!;
                var railingLoop = RailingPathLoop(op, railingLevel);
                var createdRailing = Autodesk.Revit.DB.Architecture.Railing.Create(Doc, railingLoop, railingTypeId, railingLevel.Id)
                    ?? throw Invalid("Revit did not return the created railing.");
                var railingOffsetMm = JsonDefaults.Double(op, "offsetMm") ?? 0;
                if (Math.Abs(railingOffsetMm) > 1e-6)
                    SetBuiltIn(createdRailing, BuiltInParameter.STAIRS_RAILING_HEIGHT_OFFSET, Mm(railingOffsetMm));
                if (JsonDefaults.Bool(op, "flip")) createdRailing.Flip();
                resolvedPrimary = ArchitecturePrimaryReadbackService.Resolve(op, railingTypeId.Value, railingLevel);
                created = createdRailing;
                break;
            }
            case "create_floor":
            {
                var floorTypeId = Id(op, "floorTypeId");
                var floorLevel = Level(op)!;
                var floorLoops = FloorLoops(op);
                var structural = ArchitecturePrimaryReadbackRules.FloorStructural(op);
                var floorOffsetMm = ArchitecturePrimaryReadbackRules.FloorOffsetMm(op);
                resolvedPrimary = ArchitecturePrimaryReadbackService.Resolve(op, floorTypeId.Value, floorLevel, floorLoops[0]);
                var createdFloor = Floor.Create(Doc, floorLoops, floorTypeId, floorLevel.Id, structural, null, 0);
                if (Math.Abs(floorOffsetMm) > 1e-6)
                    SetBuiltIn(createdFloor, BuiltInParameter.FLOOR_HEIGHTABOVELEVEL_PARAM, Mm(floorOffsetMm));
                created = createdFloor;
                break;
            }
            case "create_opening": created = CreateOpening(op, out openingHostSurface); break;
            case "change_hosted_opening_type": return hostedOpeningTypeChanges.Apply(Doc, op);
            case "create_room":
                var roomLevel = Level(op)!; var roomPoint = Point(op);
                resolvedPrimary = RoomCreationReadbackRules.Resolve(op, roomLevel.Id.Value, JsonDefaults.InternalToMm(roomLevel.ProjectElevation));
                var room = Doc.Create.NewRoom(roomLevel, new UV(roomPoint.X, roomPoint.Y)) ?? throw Invalid("Revit did not return the reviewed room.");
                room.Name = JsonDefaults.String(op, "name")!;
                room.Number = JsonDefaults.String(op, "number")!;
                Doc.Regenerate(); if (room.Area <= 0) throw Invalid("The requested room is not enclosed."); created = room; break;
            case "create_circuit":
                Doc.Regenerate(); var loads = JsonDefaults.Array(op, "elementIds").Select(Id).ToList();
                foreach (var id in loads) Electrical((FamilyInstance)Doc.GetElement(id), null);
                var circuit = ElectricalSystem.Create(Doc, loads, ElectricalSystemType.PowerCircuit) ?? throw Invalid("Cannot create power circuit.");
                var controls = new ElementSet(); foreach (var s in JsonDefaults.Array(op, "switchIds")) controls.Insert(Doc.GetElement(Id(s)) ?? throw Invalid("Switch missing."));
                if (controls.Size > 0 && !circuit.AddToCircuit(controls)) throw Invalid("Switch could not be added to circuit.");
                circuit.SelectPanel(Required<FamilyInstance>(op, "panelId"));
                if (JsonDefaults.String(op, "name") is { } loadName) SetBuiltIn(circuit, BuiltInParameter.RBS_ELEC_CIRCUIT_NAME, loadName);
                Doc.Regenerate();
                var plannedMembers = loads.Select(i => i.Value).Concat(controls.Cast<Element>().Select(e => e.Id.Value)).ToHashSet();
                if (circuit.BaseEquipment?.Id != Id(op, "panelId") || string.IsNullOrWhiteSpace(circuit.CircuitNumber) ||
                    !plannedMembers.SetEquals(circuit.Elements.Cast<Element>().Select(e => e.Id.Value)) ||
                    loads.Any(id => ((FamilyInstance)Doc.GetElement(id)).MEPModel?.GetElectricalSystems()?.Any(s => s.Id == circuit.Id) != true))
                    throw Invalid("Circuit native panel, number, load membership or reciprocal system readback mismatch.");
                created = circuit; break;
            case "create_wire":
                Doc.Regenerate(); var c1 = Electrical(Required<FamilyInstance>(op, "firstElementId"), JsonDefaults.Int64(op, "firstConnectorId"));
                var c2 = Electrical(Required<FamilyInstance>(op, "secondElementId"), JsonDefaults.Int64(op, "secondConnectorId"));
                var vertices = new List<XYZ> { c1.Origin };
                vertices.AddRange(JsonDefaults.Array(op, "bends").Select(Point).Select(p => new XYZ(p.X, p.Y, c2.Origin.Z))); vertices.Add(c2.Origin);
                if (!Wire.AreVertexPointsValid(vertices, c1, c2)) throw Invalid("Wire vertices are invalid for the inspected endpoint connectors. Review the route; no partial result will be committed.");
                created = Wire.Create(Doc, Id(op, "wireTypeId"), Id(op, "viewId"), WiringType.Chamfer, vertices, c1, c2); break;
            case "create_view_plan":
                var view = ViewPlan.Create(Doc, Id(op, "viewFamilyTypeId"), Level(op)!.Id);
                if (JsonDefaults.String(op, "name") is { } viewName) view.Name = viewName;
                if (JsonDefaults.Int64(op, "scale") is long scale && scale > 0) view.Scale = (int)scale;
                created = view; break;
            case "configure_view": return ViewConfigurationService.Apply(Required<ViewPlan>(op,"viewId"),Required<ViewPlan>(op,"referenceViewId"),Check<Viewport>(op,"viewportId",false),op);
            case "move_drawing_placement":
                var placementReceipt = DrawingPlacementService.Apply(Doc, op);
                documentationPlacements.Add((op.Clone(), placementReceipt.Changed.Count > 0));
                return placementReceipt;
            case "move_viewport_label": return viewportLabels.Apply(Doc, op);
            case "move_datum_bubble": return datumBubbles.Apply(Doc, op);
            case "create_sheet":
                var sheet = ViewSheet.Create(Doc, JsonDefaults.Has(op, "titleBlockId") ? Id(op, "titleBlockId") : ElementId.InvalidElementId);
                sheet.SheetNumber = JsonDefaults.String(op, "number")!; sheet.Name = JsonDefaults.String(op, "name")!; created = sheet; break;
            case "create_schedule":
                var schedule = ViewSchedule.CreateSchedule(Doc, CategoryId(op));
                if (JsonDefaults.String(op, "name") is { } scheduleName) schedule.Name = scheduleName;
                foreach (var field in JsonDefaults.Array(op, "fields"))
                {
                    var match = schedule.Definition.GetSchedulableFields().Where(f => field.ValueKind == JsonValueKind.String ? f.GetName(Doc) == field.GetString() : f.ParameterId.Value == field.GetInt64()).ToList();
                    if (match.Count != 1) throw Invalid($"Schedule field {field} could not be resolved uniquely.");
                    schedule.Definition.AddField(match[0]);
                }
                created = schedule; break;
            case "create_panel_schedule":
                var panelSchedule = PanelScheduleView.CreateInstanceView(Doc, Id(op, "panelId")) ?? throw Invalid("Cannot create a schedule for the requested panel.");
                if (JsonDefaults.String(op, "name") is { } panelScheduleName) panelSchedule.Name = panelScheduleName;
                created = panelSchedule; break;
            case "create_tag":
                var tagElement = Required<Element>(op, "elementId"); var tagView = Required<View>(op, "viewId"); var tagPoint = Point(op);
                if (tagElement is Autodesk.Revit.DB.Architecture.Room taggedRoom)
                {
                    var roomTag = Doc.Create.NewRoomTag(new LinkElementId(taggedRoom.Id), new UV(tagPoint.X, tagPoint.Y), tagView.Id);
                    if (JsonDefaults.Has(op, "tagTypeId")) roomTag.ChangeTypeId(Id(op, "tagTypeId"));
                    if (TagLeaderRules.Requested(op) is bool roomLeader) roomTag.HasLeader = roomLeader;
                    created = roomTag;
                }
                else if (JsonDefaults.Has(op, "tagTypeId")) created = IndependentTag.Create(Doc, Id(op, "tagTypeId"), tagView.Id, new Reference(tagElement), JsonDefaults.Bool(op, "leader"), TagOrientation.Horizontal, tagPoint);
                else created = IndependentTag.Create(Doc, tagView.Id, new Reference(tagElement), JsonDefaults.Bool(op, "leader"), TagMode.TM_ADDBY_CATEGORY, TagOrientation.Horizontal, tagPoint);
                if (created is null) throw Invalid("Revit did not return a created tag.");
                // For a leader Revit treats the creation point as its end, not its head.
                if (op.TryGetProperty("reviewedMepLeader", out _))
                {
                    if (created is not IndependentTag reviewedTag || tagElement is not MEPCurve ||
                        tagView is not ViewPlan || !reviewedTag.HasLeader)
                        throw Invalid("Reviewed native leader requires a plan and a local MEP curve.");
                    if (reviewedTag.LeaderEndCondition != LeaderEndCondition.Attached)
                        reviewedTag.LeaderEndCondition = LeaderEndCondition.Attached;
                    reviewedTag.TagHeadPosition = tagPoint;
                    if(op.GetProperty("reviewedMepLeader").TryGetProperty("elbowMm",out var bendPoint))
                    {
                        var targets=reviewedTag.GetTaggedReferences();
                        if(targets.Count!=1 || targets[0].ElementId!=tagElement.Id)
                            throw Invalid("Leader elbow requires a single reviewed target.");
                        reviewedTag.SetLeaderElbow(targets[0],Point(bendPoint));
                    }
                }
                // Capture the request and chosen type before generic parameter writes can change them.
                tagExpected = new(created.Id.Value, tagElement is Autodesk.Revit.DB.Architecture.Room ? "RoomTag" : "IndependentTag",
                    tagView.Id.Value, JsonDefaults.Has(op, "tagTypeId") ? Id(op, "tagTypeId").Value : created.GetTypeId().Value,
                    false, new[] { new TagTargetReference(tagElement.Id.Value, -1, -1) });
                break;
            case "create_drawing_dimension":
            case "create_dimension":
            {
                var dimensionView = Required<View>(op, "viewId");
                if(kind=="create_drawing_dimension")op=Drawing040Projection.ResolveDimension(Doc,dimensionView,op);
                var dimensionLine = Line(op);
                var requestedDimensionAxis = DimensionNativeEvidence.Axis(dimensionLine);
                var resolvedDimensionReferences = DimensionNativeEvidence.Resolve(Doc, op);
                dimensionReferenceBindings = resolvedDimensionReferences.Bindings;
                using var dimensionReferences = new ReferenceArray();
                foreach (var reference in resolvedDimensionReferences.Native) dimensionReferences.Append(reference);
                var dimensionType = JsonDefaults.Has(op, "dimensionTypeId") ? Required<DimensionType>(op, "dimensionTypeId") : null;
                var dimension = dimensionType is not null ? Doc.Create.NewDimension(dimensionView, dimensionLine, dimensionReferences, dimensionType)
                    : Doc.Create.NewDimension(dimensionView, dimensionLine, dimensionReferences);
                if (dimension is null) throw Invalid("Revit did not return a created dimension.");
                created = dimension;
                // Freeze requested axis/type and separately proven native readback references before later operations.
                dimensionExpected = new(dimension.Id.Value, dimension.UniqueId, dimension.GetType().Name, dimensionView.Id.Value,
                    dimensionType?.Id.Value ?? dimension.GetTypeId().Value, true, requestedDimensionAxis, resolvedDimensionReferences.ReadbackEvidence, true);
                break;
            }
            case "place_viewport":
                var placeView = Required<View>(op, "viewId"); var position = Point(op);
                if (placeView is PanelScheduleView) created = PanelScheduleSheetInstance.Create(Doc, placeView.Id, Required<ViewSheet>(op, "sheetId"));
                else if (placeView is ViewSchedule) created = ScheduleSheetInstance.Create(Doc, Id(op, "sheetId"), placeView.Id, position);
                else created = Viewport.Create(Doc, Id(op, "sheetId"), placeView.Id, position);
                if (created is PanelScheduleSheetInstance panelInstance) panelInstance.Origin = position;
                if (created is Viewport placedViewport) { Doc.Regenerate(); placedViewport.SetBoxCenter(position); }
                break;
            case "create_pipe":
                var line = Line(op); var pipeType = Required<PipeType>(op, "pipeTypeId");
                var offsetPreflight = MepElbowPreflightService.CheckPipeOperation(Doc, op, line, pipeType);
                var pipe = Pipe.Create(Doc, Id(op, "systemTypeId"), pipeType.Id, Level(op)!.Id, line.GetEndPoint(0), line.GetEndPoint(1));
                SetBuiltIn(pipe, BuiltInParameter.RBS_PIPE_DIAMETER_PARAM, Mm(PlanRules.Number(op, "diameterMm")));
                if (offsetPreflight is not null)
                    offsets.Add(pipe.Id, new OffsetBinding(line.GetEndPoint(0), line.GetEndPoint(1), offsetPreflight));
                created = pipe; break;
            case "create_duct":
                var ductType = Required<DuctType>(op, "ductTypeId");
                MepAdvancedRoutingRules.RequireDuctShape(ductType.Shape.ToString(), JsonDefaults.Has(op, "diameterMm"));
                var ductLine = Line(op);
                var ductOffsetPreflight = MepElbowPreflightService.CheckDuctOperation(Doc, op, ductLine, ductType);
                var duct = Duct.Create(Doc, Id(op, "systemTypeId"), ductType.Id, Level(op)!.Id, ductLine.GetEndPoint(0), ductLine.GetEndPoint(1));
                if (JsonDefaults.Double(op, "diameterMm") is double diameter) SetBuiltIn(duct, BuiltInParameter.RBS_CURVE_DIAMETER_PARAM, Mm(diameter));
                else { SetBuiltIn(duct, BuiltInParameter.RBS_CURVE_WIDTH_PARAM, Mm(PlanRules.Number(op, "widthMm"))); SetBuiltIn(duct, BuiltInParameter.RBS_CURVE_HEIGHT_PARAM, Mm(PlanRules.Number(op, "heightMm"))); }
                if (ductOffsetPreflight is not null)
                    offsets.Add(duct.Id, new OffsetBinding(ductLine.GetEndPoint(0), ductLine.GetEndPoint(1), ductOffsetPreflight));
                created = duct; break;
            case "connect_elements": case "create_fitting":
            {
                Doc.Regenerate(); var a = SelectConnector(Required<Element>(op, "firstElementId"), op, "first"); var b = SelectConnector(Required<Element>(op, "secondElementId"), op, "second");
                if (a.Domain != b.Domain || a.Owner.Id == b.Owner.Id) throw Invalid("Connectors are incompatible or belong to the same element.");
                if (kind == "connect_elements")
                {
                    if (a.Origin.DistanceTo(b.Origin) > Mm(JsonDefaults.Double(op, "toleranceMm") ?? 1)) throw Invalid("Direct connectors must be coincident. Create a pipe or fitting explicitly.");
                    if(a.Shape!=b.Shape)throw Invalid("Direct connector shapes differ; create an explicit transition.");
                    PipingConnectionDecision? decision=null;
                    if(JsonDefaults.Bool(op,"allowUnassignedEquipmentPort"))
                    {
                        if(a.Domain!=Domain.DomainPiping)throw Invalid("Known-unassigned permission is limited to piping ports.");
                        decision=UnassignedEquipmentConnectionService.Review(a,b);
                    }
                    else if(a.Domain==Domain.DomainPiping)PipingCompatibilityRules.RequireCompatible(EvidenceForSelection(a,op,"first"),EvidenceForSelection(b,op,"second"));
                    if(a.Shape==ConnectorProfileType.Round && Math.Abs(a.Radius-b.Radius)>Mm(0.01))throw Invalid("Direct connector diameters differ; preview a transition fitting.");
                    if(a.CoordinateSystem.BasisZ.DotProduct(b.CoordinateSystem.BasisZ)>-0.9999)throw Invalid("Direct connector axes must oppose; preview a fitting or correctly aligned pipe.");
                    if((a.IsConnected && !a.IsConnectedTo(b)) || (b.IsConnected && !b.IsConnectedTo(a)))throw Invalid("A selected connector is already occupied.");
                    if (!a.IsConnectedTo(b)) a.ConnectTo(b);
                    Doc.Regenerate(); if(!a.IsConnectedTo(b))throw Invalid("Revit did not connect the reviewed pair; the whole plan rolls back.");
                    if(decision?.UsesUnassignedEquipmentAllowance==true)return unassignedConnections.Remember(Doc,decision);
                    return new([], [a.Owner.Id.Value, b.Owner.Id.Value]);
                }
                var fittingKind=JsonDefaults.StringOr(op,"fittingType","elbow");
                if(fittingKind is "tee" or "cross")
                {
                    var sides=MepConnectionInputRules.Prefixes(op);
                    var ports=sides.Select(side=>SelectConnector(Required<Element>(op,side+"ElementId"),op,side)).ToArray();
                    if(ports.Any(port=>port.Domain!=a.Domain||port.IsConnected))throw Invalid("All multiport fitting endpoints must be unused and share one physical domain.");
                    if(a.Domain==Domain.DomainPiping)for(var index=1;index<ports.Length;index++)PipingCompatibilityRules.RequireCompatible(EvidenceForSelection(ports[0],op,sides[0]),EvidenceForSelection(ports[index],op,sides[index]));
                    if (MepMixedJunctionRules.Validate(op) is double setback)
                    {
                        var receipt = MepMixedJunctionService.Execute(Doc, fittingKind, ports, setback);
                        if (receipt.VerifyBimReadback is { } verifier) mixedJunctionVerifiers.Add(verifier);
                        return receipt;
                    }
                    var electricalOwners=ports.Where(p=>p.Owner is CableTray or Conduit).Select(p=>p.Owner.Id.Value).ToArray();
                    var multiInput=MultiportFittingReadbackService.CaptureInput(Doc,fittingKind,ports);
                    if(JsonDefaults.Int64(op,"reuseTrayTeeSymbolId") is long exactTrayTee)
                    {
                        if(ports.Any(p=>!materializedOperations.TryGetValue(p.Owner.Id.Value,out var sourceOp) ||
                            JsonDefaults.String(sourceOp,"operationType")!="create_cable_tray"))
                            throw Invalid("Exact tray tee may trim only tails new in this plan.");
                        created=MepTrayReshapeService.PlaceExactHorizontalTee(Doc,ports,exactTrayTee);
                    }
                    else created=fittingKind=="tee"?Doc.Create.NewTeeFitting(ports[0],ports[1],ports[2]):Doc.Create.NewCrossFitting(ports[0],ports[1],ports[2],ports[3]);
                    if(created is not FamilyInstance multiFitting)throw Invalid("Revit did not return the requested native multiport fitting.");
                    foreach(var ownerId in electricalOwners)electricalRuns.MarkConnectedByFitting(ownerId);
                    multiportFittingExpected=MultiportFittingReadbackService.Bind(Doc,multiFitting,multiInput);
                    break;
                }
                if(a.Domain==Domain.DomainPiping)PipingCompatibilityRules.RequireCompatible(EvidenceForSelection(a,op,"first"),EvidenceForSelection(b,op,"second"));
                if(a.IsConnected || b.IsConnected)throw Invalid("A fitting endpoint is already occupied.");
                var aOwnerId = a.Owner.Id; var aPortId = a.Id; var aKnee = a.Origin;
                var bOwnerId = b.Owner.Id; var bPortId = b.Id; var bKnee = b.Origin;
                var fittingInput = FittingConnectionReadbackService.CaptureInput(Doc, JsonDefaults.StringOr(op, "fittingType", "elbow"), a, b);
                created = JsonDefaults.Int64(op,"reuseTrayElbowSymbolId") is long exactElbow
                    ? MepTrayReshapeService.PlaceExactHorizontalElbow(Doc,a,b,exactElbow)
                    : JsonDefaults.StringOr(op, "fittingType", "elbow") switch
                {
                    "elbow" => Doc.Create.NewElbowFitting(a, b), "union" => Doc.Create.NewUnionFitting(a, b), "transition" => Doc.Create.NewTransitionFitting(a, b), _ => throw Invalid("Supported fittings: elbow, union, transition.")
                };
                if (created is not FamilyInstance nativeFitting) throw Invalid("Revit did not return a native fitting instance.");
                if (a.Owner is CableTray or Conduit) electricalRuns.MarkConnectedByFitting(a.Owner.Id.Value);
                if (b.Owner is CableTray or Conduit) electricalRuns.MarkConnectedByFitting(b.Owner.Id.Value);
                fittingExpected = FittingConnectionReadbackService.Bind(Doc, nativeFitting, fittingInput);
                void BindOffset(ElementId owner, int portId, XYZ knee)
                {
                    if (!offsets.ContainsKey(owner)) return;
                    var port = (Doc.GetElement(owner) as Pipe)?.ConnectorManager.Lookup(portId)
                        ?? throw Invalid("A preflighted pipe connector no longer exists.");
                    BindOffsetElbow(port, owner, fittingKind, nativeFitting, knee);
                }
                BindOffset(aOwnerId, aPortId, aKnee);
                BindOffset(bOwnerId, bPortId, bKnee);
                break;
            }
            default: throw Invalid($"Unsupported operation '{kind}'.");
        }
        if (created is null) throw Invalid("Revit did not return a created element.");
        if (kind == "create_sheet")
            documentationCreations.RememberSheet(Doc, (ViewSheet)created, op, true);
        if (kind == "place_viewport")
        {
            var ownerSheet = Required<ViewSheet>(op, "sheetId");
            var sourceView = Required<View>(op, "viewId");
            documentationCreations.RememberViewport(ownerSheet, sourceView, created, op, true);
        }
        foreach (var property in JsonDefaults.ObjectOrEmpty(op, "parameters").EnumerateObject()) SetParameter(created, property.Name, property.Value);
        if (JsonDefaults.String(op, "mark") is { } mark) SetParameter(created, "BIP:ALL_MODEL_MARK", JsonSerializer.SerializeToElement(mark));
        if (MepCoordinationExecutionRules.Device(op))
        {
            var role=JsonDefaults.String(op,"coordinationDeviceKind")!;
            devicePlacements.Add((created.Id,Id(op,"symbolId"),role,returnElectricalUpgrade && created.Location is LocationPoint upgradedPoint?upgradedPoint.Point:Point(op),JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS")!,op.Clone()));
        }
        if (JsonDefaults.Double(op, "clearanceMm") is double gap && created.Category?.Id.Value == (long)BuiltInCategory.OST_MechanicalEquipment)
        {
            Doc.Regenerate(); var bounds = created.get_BoundingBox(null) ?? throw Invalid("Equipment has no model bounding box for clearance check.");
            var delta = new XYZ(Mm(gap), Mm(gap), Mm(gap));
            using var clearanceOutline = new Outline(bounds.Min - delta, bounds.Max + delta);
            using var filter = new BoundingBoxIntersectsFilter(clearanceOutline);
            using var eqCollector = new FilteredElementCollector(Doc);
            var clashes = eqCollector.OfCategory(BuiltInCategory.OST_MechanicalEquipment).WhereElementIsNotElementType().WherePasses(filter).Where(e => e.Id != created.Id).Select(e => e.Id.Value).ToArray();
            if (clashes.Length > 0) throw Invalid($"Equipment clearance/bounding-box overlap with {string.Join(",", clashes)}; adjust the layout.");
        }
        materializedOperations[created.Id.Value] = op.Clone();
        if (kind == "create_pipe" && created is Pipe slopedPipe &&
            (JsonDefaults.Has(op, "slopePercent") || JsonDefaults.Has(op, "invertElevationMm") || JsonDefaults.Get(op, "verifySlope").ValueKind == JsonValueKind.True))
        {
            Doc.Regenerate();
            var reviewed = op.Clone();
            var reviewedLine = Line(reviewed);
            if (MepSlopedPipeService.Verify(reviewed, reviewedLine, slopedPipe) is { } slopeEvidence)
            {
                var pipeId = slopedPipe.Id;
                native036Verifiers.Add(() =>
                {
                    if (Doc.GetElement(pipeId) is not Pipe actualPipe) throw Invalid("Sloped pipe disappeared before acceptance.");
                    MepSlopedPipeService.Verify(reviewed, reviewedLine, actualPipe);
                });
                return OperationReceipt.New(pipeId.Value) with { Evidence = slopeEvidence };
            }
        }
        if (kind == "create_family_instance" && ArchitectureCopyForPlacement(op) is not null)
        {
            var placed = (FamilyInstance)created;
            Doc.Regenerate();
            VerifyArchitectureFamilyPlacement(placed, op, Id(op, "symbolId").Value, familyExpectedRotationRadians!.Value);
            architecturePlacements.Add((created.Id.Value, Id(op, "symbolId").Value, op.Clone(), true, familyExpectedRotationRadians));
        }
        if(kind=="create_opening")return RememberOpeningCreation((Opening)created, op, openingHostSurface);
        if (kind == "create_grid") return RememberGridCreation((Grid)created, op);
        if(kind=="create_structural_column")
        {
            architecturePlacements.Add((created.Id.Value, ((FamilyInstance)created).Symbol.Id.Value, materializedColumn!.Value.Clone(), columnSymbolWasActive!.Value, null));
            return ArchitectureService.ColumnReceipt((FamilyInstance)created,materializedColumn.Value,columnSymbolWasActive.Value);
        }
        if (resolvedPrimary is { } primaryOperation) return primaryReadback.Remember(Doc,created,op,primaryOperation);
        if (hostedExpected is { } hosted) return primaryReadback.Remember(Doc,created,op,op,hosted);
        if (tagExpected is { } expectedTag){
            var receipt=documentationCreations.RememberTagCreation(Doc, created, expectedTag, op);
            if(!op.TryGetProperty("reviewedMepLeader",out var request))return receipt;
            var id=created.Id;var targetId=Id(op,"elementId");var viewId=Id(op,"viewId");
            var size=request.GetProperty("sizeText").GetString()!;
            var elevation=request.GetProperty("elevationText").GetString()!;
            void Verify(){
                if(Doc.GetElement(id) is not IndependentTag t || Doc.GetElement(targetId) is not MEPCurve ||
                   Doc.GetElement(viewId) is not ViewPlan v || t.OwnerViewId!=viewId || !t.HasLeader ||
                   t.TagText is not { } text || !text.Contains(size,StringComparison.Ordinal) || !text.Contains(elevation,StringComparison.Ordinal))
                    throw Invalid("Native MEP leader did not read back separate reviewed size and elevation text.");
                var references=t.GetTaggedReferences();
                if(references.Count!=1||references[0].ElementId!=targetId||t.LeaderEndCondition!=LeaderEndCondition.Attached)
                    throw Invalid("Native leader is not attached to exactly the reviewed run.");
                if(request.TryGetProperty("elbowMm",out var bend))
                {
                    var drift=t.GetLeaderElbow(references[0])-Point(bend);
                    if(Math.Abs(drift.DotProduct(v.RightDirection))*304.8>0.1 || Math.Abs(drift.DotProduct(v.UpDirection))*304.8>0.1)
                        throw Invalid("Native leader elbow drifted from the reviewed plan position.");
                }
                var delta=t.TagHeadPosition-Point(op);
                if(Math.Abs(delta.DotProduct(v.RightDirection))*304.8>0.1 || Math.Abs(delta.DotProduct(v.UpDirection))*304.8>0.1)
                    throw Invalid("Native leader head drifted from the reviewed plan position.");
                AnnotationCreationService.RequireNonOverlappingTagHead(Doc,v,t);
            }
            Doc.Regenerate();Verify();
            var prior=receipt.VerifyBimReadback;
            return TrackNative036(receipt with {VerifyBimReadback=()=>{prior?.Invoke();Verify();}});
        }
        if (dimensionExpected is { } expectedDimension)
            return documentationCreations.RememberDimensionCreation(Doc, (Dimension)created, expectedDimension,
                dimensionReferenceBindings ?? throw Invalid("Dimension reference bindings are missing."));
        if (fittingExpected is { } expectedFitting) return fittingCreations.Remember(Doc, expectedFitting);
        if (multiportFittingExpected is { } expectedMultiport) return multiportFittingCreations.Remember(Doc, expectedMultiport);
        if(replacedWallDeviceId is long original && JsonDefaults.Has(op,"hydrantBranch")){
            var b=op.GetProperty("hydrantBranch");
            var cfg=ModelingModePreference.Read(RuntimeFiles.DirectoryPath);
            var clearance=b.GetProperty("minClearanceMm").GetDouble();
            if(cfg.Mode!="coordination" || clearance<cfg.MinClearanceMm || Doc.GetWarnings().Count!=0)
                throw Invalid("Nested hydrant branch requires coordination mode, configured clearance, and zero native warnings.");
            var fixture=(FamilyInstance)created;
            var port=fixture.MEPModel!.ConnectorManager.Connectors.Cast<Connector>().Single(x=>x.ConnectorType==ConnectorType.End && x.Domain==Domain.DomainPiping);
            var source=b.GetProperty("pipeId").GetInt64();
            if(JsonDefaults.Has(b,"waypoints")){
                var (routeIds, verifyRoute, otherMain)=ConnectWallHydrantBranchService.ExecuteReviewedRoute(Doc,fixture,port,b,clearance);
                var routeEvidence=verifyRoute();
                native036Verifiers.Add(()=>{_=verifyRoute();});
                var retired=JsonDefaults.Int64(b,"replaceUnionId");
                var touched=new[]{(long?)original,source,otherMain,retired}.OfType<long>().ToList();
                return new OperationReceipt([created.Id.Value,..routeIds.Select(id=>id.Value).Where(id=>id!=source)],touched) {
                    Evidence=new {placement=ductHostEvidence,branch=routeEvidence,replacedElementId=original,pipeId=source,inletConnected=true}
                };
            }
            var trim=JsonDefaults.Double(b,"trimMm")??0;
            var spec=JsonSerializer.SerializeToElement(new {operationType=MepCoordinationExecutionRules.HydrantBranch,hydrantId=created.Id.Value,
                hydrantConnectorId=port.Id,pipeId=source,pipeConnectorId=b.GetProperty("pipeConnectorId").GetInt32(),minClearanceMm=clearance,trimMm=trim});
            var (affected, verify)=ConnectWallHydrantBranchService.Execute(Doc,spec);
            object VerifyBranch(){verify();return MepCoordinationExecutionGuard.Verify(Doc,affected,clearance);}
            var branchEvidence=VerifyBranch();
            native036Verifiers.Add(()=>{_=VerifyBranch();});
            return new OperationReceipt([created.Id.Value,..affected.Select(id=>id.Value).Where(id=>id!=source)],[original,source]) {
                Evidence=new {placement=ductHostEvidence,branch=branchEvidence,replacedElementId=original,pipeId=source,inletConnected=true}
            };
        }
        if(returnElectricalUpgrade) return new OperationReceipt([], [created.Id.Value])
            { Evidence=new {instanceId=created.Id.Value,identityPreserved=true,nativeElectricalConnectorVerified=true} };
        if (replacedWallDeviceId is long panelPrevious && JsonDefaults.Bool(op,"createCoordinationPanelDistribution") && ductHostEvidence is not null)
        {
            var panelEvidence=JsonSerializer.SerializeToElement(ductHostEvidence);
            var definitions=JsonDefaults.Get(panelEvidence,"createdElectricalDefinitionIds");
            if(definitions.ValueKind!=JsonValueKind.Array || definitions.GetArrayLength()>3)
                throw Invalid("Native panel distribution creation must disclose the exact bounded definition IDs.");
            var added=definitions.EnumerateArray().Select(x=>x.GetInt64()).ToArray();
            if(added.Any(id=>id<=0 || id==created.Id.Value || Doc.GetElement(new ElementId(id)) is not (Autodesk.Revit.DB.Electrical.VoltageType or Autodesk.Revit.DB.Electrical.DistributionSysType)) || added.Distinct().Count()!=added.Length)
                throw Invalid("Unexpected electrical definition receipt; the entire panel group must roll back.");
            return new OperationReceipt([created.Id.Value,..added],[panelPrevious]) { Evidence=ductHostEvidence };
        }
        return replacedWallDeviceId is long replaced ? new OperationReceipt([created.Id.Value],[replaced]) { Evidence=ductHostEvidence }
            : OperationReceipt.New(created.Id.Value) with { Evidence = ductHostEvidence };
    }
    private static StructuralType FixedPointRole(FamilySymbol symbol, string role)
    {
        var category = role == "column" ? BuiltInCategory.OST_StructuralColumns : BuiltInCategory.OST_StructuralFraming;
        if (role is not ("column" or "beam") || symbol.Family.FamilyPlacementType != FamilyPlacementType.OneLevelBased ||
            symbol.Category?.Id.Value != (long)category)
            throw Invalid("Fixed point placement requires a verified OneLevelBased family in the exact structural role category.");
        return role == "column" ? StructuralType.Column : StructuralType.Beam;
    }
    // Revit classifies a point-based framing assembly as NonStructural even when the
    // overload receives Beam. It is a framing-category geometric instance, not an
    // analytical or curve-driven beam. Never apply the exception to columns.
    private static bool MatchesFixedNativeRole(FamilyInstance instance, StructuralType requested) =>
        instance.StructuralType == requested || (requested == StructuralType.Beam &&
            instance.StructuralType == StructuralType.NonStructural &&
            instance.Category?.Id.Value == (long)BuiltInCategory.OST_StructuralFraming &&
            instance.Symbol.Family.FamilyPlacementType == FamilyPlacementType.OneLevelBased);
    private void ValidateOpening(JsonElement op)=>OpeningService.Validate(Doc,op);
    private Opening CreateOpening(JsonElement op, out OpeningHostSurfaceBinding? hostSurface)
    {
        var document = Doc;
        if (openingCreationDocument is null) openingCreationDocument = document;
        else if (!openingCreationDocument.IsValidObject || !openingCreationDocument.Equals(document))
            throw new BridgeException("invalid_opening", "Opening prewrite surface belongs to another native document.");
        var reviewed = op.Clone();
        hostSurface = OpeningHostSurfaceReadbackService.CaptureBeforeCreation(document, reviewed);
        return OpeningService.Create(document, reviewed);
    }
    private (IList<Curve> Curves, XYZ Normal) WallProfile(JsonElement op)
    {
        var (pts, nx, ny) = ArchitecturePrimaryReadbackRules.ValidateWallProfile(op);
        var xyz = pts.Select(p => new XYZ(Mm(p.X), Mm(p.Y), Mm(p.Z))).ToList();
        var curves = new List<Curve>(xyz.Count);
        for (var i = 0; i < xyz.Count; i++)
        {
            var next = xyz[(i + 1) % xyz.Count];
            if (xyz[i].DistanceTo(next) < Doc.Application.ShortCurveTolerance)
                throw Invalid("Wall profile has a segment shorter than Revit's short-curve tolerance.");
            curves.Add(Autodesk.Revit.DB.Line.CreateBound(xyz[i], next));
        }
        return (curves, new XYZ(nx, ny, 0).Normalize());
    }
    private CurveLoop RailingPathLoop(JsonElement op, Level level)
    {
        var pts = RailingCreationRules.Validate(op);
        var z = level.ProjectElevation;
        var loop = new CurveLoop();
        for (var i = 0; i < pts.Count - 1; i++)
        {
            var a = new XYZ(Mm(pts[i].X), Mm(pts[i].Y), z);
            var b = new XYZ(Mm(pts[i + 1].X), Mm(pts[i + 1].Y), z);
            if (a.DistanceTo(b) < Doc.Application.ShortCurveTolerance)
                throw Invalid("Railing path has a segment shorter than Revit's short-curve tolerance.");
            loop.Append(Autodesk.Revit.DB.Line.CreateBound(a, b));
        }
        return loop;
    }
    private IList<CurveLoop> FloorLoops(JsonElement op)
    {
        var outer = FloorLoop(op);
        var innerSpecs = ArchitecturePrimaryReadbackRules.FloorInnerLoops(op);
        if (innerSpecs.Count == 0) return [outer];
        var z = outer.First().GetEndPoint(0).Z;
        var all = new List<CurveLoop>(1 + innerSpecs.Count) { outer };
        for (var idx = 0; idx < innerSpecs.Count; idx++)
        {
            var pts = innerSpecs[idx];
            var innerLoop = new CurveLoop();
            for (var i = 0; i < pts.Count; i++)
            {
                var a = new XYZ(Mm(pts[i].X), Mm(pts[i].Y), z);
                var next = pts[(i + 1) % pts.Count];
                var b = new XYZ(Mm(next.X), Mm(next.Y), z);
                if (a.DistanceTo(b) < Doc.Application.ShortCurveTolerance)
                    throw Invalid($"Floor innerLoops[{idx}] has a short boundary segment.");
                innerLoop.Append(Autodesk.Revit.DB.Line.CreateBound(a, b));
            }
            all.Add(innerLoop);
        }
        if (!BoundaryValidation.IsValidHorizontalBoundary(all))
            throw Invalid("Invalid, overlapping, or self-intersecting floor outer/inner boundary loops.");
        ArchitecturePrimaryReadbackRules.RequireFloorCutoutContainment(JsonDefaults.Array(op, "boundary")
            .Select(p => (PlanRules.Number(p, "xMm"), PlanRules.Number(p, "yMm"))).ToArray(), innerSpecs);
        return all;
    }

    private CurveLoop FloorLoop(JsonElement op)
    {
        var points = JsonDefaults.Array(op, "boundary").Select(Point).ToList();
        if (points.Count > 3 && points[0].IsAlmostEqualTo(points[^1])) points.RemoveAt(points.Count - 1);
        var loop = new CurveLoop();
        for (var i = 0; i < points.Count; i++)
        {
            var next = points[(i + 1) % points.Count];
            if (points[i].DistanceTo(next) < Doc.Application.ShortCurveTolerance) throw Invalid("Floor has a short boundary segment.");
            loop.Append(Autodesk.Revit.DB.Line.CreateBound(points[i], next));
        }
        if (!loop.HasPlane() || !loop.GetPlane().Normal.IsAlmostEqualTo(XYZ.BasisZ) && !loop.GetPlane().Normal.IsAlmostEqualTo(-XYZ.BasisZ)) throw Invalid("Floor boundary must be horizontal and coplanar.");
        if (!BoundaryValidation.IsValidHorizontalBoundary([loop])) throw Invalid("Invalid or self-intersecting floor boundary.");
        return loop;
    }
    private ElementId CategoryId(JsonElement op)
    {
        var name = JsonDefaults.String(op, "category") ?? throw Invalid("Category must be OST_... or an exact category name.");
        if (Enum.TryParse<BuiltInCategory>(name, out var builtin) && Enum.IsDefined(builtin)) return new ElementId((long)builtin);
        var matches = Doc.Settings.Categories.Cast<Category>().Where(c => c.Name == name).ToList();
        return matches.Count == 1 ? matches[0].Id : throw Invalid($"Category '{name}' not found uniquely.");
    }
    private static ConnectorManager Manager(Element e) => e switch
    {
        FamilyInstance f => f.MEPModel?.ConnectorManager ?? throw Invalid($"Element {e.Id.Value} has no MEP connector manager."),
        MEPCurve curve => curve.ConnectorManager, _ => throw Invalid($"Element {e.Id.Value} does not expose connectors.")
    };
    private Connector SelectConnector(Element element,JsonElement op,string prefix)
    {
        return op.TryGetProperty(prefix+"Connector",out var criteria)
            ? ConnectorResolutionService.ResolveForExecution(element,criteria)
            : ConnectorResolutionService.ById(element,JsonDefaults.Int64(op,prefix+"ConnectorId")??throw Invalid("Connector ID is missing."));
    }
    private PipingClassEvidence EvidenceForSelection(Connector connector,JsonElement op,string prefix)
    {
        return PipingCompatibilityService.Evidence(connector,ExpectedSystemTypeId(op,prefix));
    }
    private long? ExpectedSystemTypeId(JsonElement op,string prefix)
    {
        var value=JsonDefaults.Get(op,prefix+"ElementId");
        if(!Deferred(value) && value.ValueKind==JsonValueKind.Number && value.TryGetInt64(out var materializedId) && materializedOperations.TryGetValue(materializedId,out var materializedOwner) && JsonDefaults.String(materializedOwner,"operationType")=="create_pipe") return JsonDefaults.Int64(materializedOwner,"systemTypeId");
        if(!Deferred(value))return null;
        var reference=value.GetString()![1..];
        if(predictedOperations.TryGetValue(reference,out var owner)&&JsonDefaults.String(owner,"operationType")=="create_pipe")return JsonDefaults.Int64(owner,"systemTypeId");
        return null;
    }
    private PipingClassEvidence? ValidateConnectorSelection(JsonElement op,string prefix)
    {
        var existing=Check<Element>(op,prefix+"ElementId");
        if(existing is not null)
        {
            var connector=SelectConnector(existing,op,prefix);

            return connector.Domain==Domain.DomainPiping?PipingCompatibilityService.Evidence(connector,ExpectedSystemTypeId(op,prefix)):null;
        }
        var reference=JsonDefaults.String(op,prefix+"ElementId")![1..];
        if(!op.TryGetProperty(prefix+"Connector",out var criteria))throw Invalid("New elements require connector criteria, not predicted connector IDs.");
        var owner=predictedOperations[reference];
        if(JsonDefaults.String(owner,"operationType") is not ("create_pipe" or "create_duct" or "create_cable_tray" or "create_conduit"))throw Invalid("Deferred connector criteria support explicitly created straight pipes, ducts, cable trays, or conduits only.");
        var endpoint=ConnectionPortReservationRules.NewCurveEndpoint(owner,criteria);

        if(JsonDefaults.String(owner,"operationType")!="create_pipe")return null;
        var system=Check<PipingSystemType>(owner,"systemTypeId")??throw Invalid("New pipe must use an inspected native system type.");
        return new PipingClassEvidence(-1,-1,null,system.Id.Value,system.SystemClassification.ToString());
    }
    private static Connector Electrical(FamilyInstance instance, long? id)
    {
        var connectors = Manager(instance).Connectors.Cast<Connector>().Where(c => c.Domain == Domain.DomainElectrical && c.ElectricalSystemType == ElectricalSystemType.PowerCircuit).ToList();
        if (id is long n) return connectors.SingleOrDefault(c => c.Id == n) ?? throw Invalid($"Electrical connector {n} not found.");
        return connectors.Count == 1 ? connectors[0] : throw Invalid($"Element {instance.Id.Value} has {connectors.Count} power connectors; specify connector id.");
    }
    private static Parameter Parameter(Element element, string name)
    {
        Parameter? p;
        if (name.StartsWith("BIP:") && Enum.TryParse<BuiltInParameter>(name[4..], out var builtin) && Enum.IsDefined(builtin)) p = element.get_Parameter(builtin);
        else
        {
            var matches = element.GetParameters(name);
            p = matches.Count == 1 ? matches[0] : null;
            if (p is null && matches.Count == 0 &&
                BilingualRevitNameMap.TryResolveBuiltInParameterName(name, out var mappedBip) &&
                Enum.TryParse<BuiltInParameter>(mappedBip, out var resolvedBip) && Enum.IsDefined(resolvedBip))
            {
                p = element.get_Parameter(resolvedBip);
            }
        }
        if (p is null || p.IsReadOnly) throw Invalid($"Parameter '{name}' is missing, ambiguous or read-only on element {element.Id.Value}.");
        return p;
    }
    private void ValidateParameter(Element e, string name, JsonElement value)
    {
        var parameter = Parameter(e, name);
        if (name is "BIP:ALL_MODEL_INSTANCE_COMMENTS" or "BIP:RBS_CTC_SERVICE_TYPE") {
            if (value.ValueKind != JsonValueKind.String) throw Invalid("MEP service and Comments require a string.");
            return;
        }
        if (parameter.StorageType == StorageType.ElementId && Deferred(value) && !references.ContainsKey(value.GetString()![1..]))
        {
            if (!predicted.ContainsKey(value.GetString()![1..]))
                throw Invalid($"Deferred ElementId reference '{value.GetString()}' in parameter '{name}' does not match an earlier operation.");
            return;
        }
        ConvertValue(parameter, value);
    }
    private object ConvertValue(Parameter p, JsonElement value)
    {
        if (p.StorageType == StorageType.ElementId) return Id(value);
        if (p.StorageType == StorageType.String && value.ValueKind == JsonValueKind.String) return value.GetString()!;
        if (p.StorageType == StorageType.Integer && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var n)) return n;
        if (p.StorageType == StorageType.Double && value.ValueKind == JsonValueKind.Object)
        {
            var sanity = UnitSanityRules.Validate(p.Definition.Name, value);
            var unit = sanity.Unit switch
            {
                "mm" => UnitTypeId.Millimeters, "m" => UnitTypeId.Meters, "V" => UnitTypeId.Volts, "A" => UnitTypeId.Amperes,
                "W" => UnitTypeId.Watts, "m2" => UnitTypeId.SquareMeters, "deg" => UnitTypeId.Degrees, _ => throw Invalid("Double parameters require {value:number,unit:mm|m|V|A|W|m2|deg}; raw internal units are not accepted.")
            };
            if (!UnitUtils.IsValidUnit(p.Definition.GetDataType(), unit)) throw Invalid($"Unit does not match parameter {p.Definition.Name}.");
            return UnitUtils.ConvertToInternalUnits(sanity.Value, unit);
        }
        throw Invalid($"Value has wrong type for {p.Definition.Name} ({p.StorageType}).");
    }
    private bool SetParameter(Element e, string name, JsonElement value)
    {
        // A late-bound parameter may exist only after its owner has been created.
        // Do not let an output ID become an integer, flag, text or value with units.
        if (ParameterIsReference(name) && Parameter(e, name).StorageType != StorageType.ElementId)
            throw new BridgeException("invalid_plan_reference", "A structured parameter reference requires ElementId storage.");
        if (name is "BIP:ALL_MODEL_INSTANCE_COMMENTS" or "BIP:RBS_CTC_SERVICE_TYPE") {
            if(value.ValueKind!=JsonValueKind.String) throw Invalid("MEP service and Comments require a string.");
            var key=name=="BIP:ALL_MODEL_INSTANCE_COMMENTS"?BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS:BuiltInParameter.RBS_CTC_SERVICE_TYPE;
            var target=value.GetString()!;
            if(e.get_Parameter(key)?.AsString()==target)return false;
            MepServiceIdentity.WriteString(e,key,target); return true;
        }
        var p = Parameter(e, name); var converted = ConvertValue(p, value);
        var same = converted switch { string s => p.AsString() == s, int i => p.AsInteger() == i, double d => Math.Abs(p.AsDouble() - d) <= 1e-10 * Math.Max(1, Math.Abs(d)), ElementId id => p.AsElementId() == id, _ => false };
        if (same) return false;
        var changed = converted switch { string s => p.Set(s), int i => p.Set(i), double d => p.Set(d), ElementId id => p.Set(id), _ => false };
        if (!changed) throw Invalid($"Revit refused parameter {name} on {e.Id.Value}.");
        return true;
    }
    private static void SetBuiltIn(Element e, BuiltInParameter name, string value)
    {
        var p = e.get_Parameter(name) ?? throw Invalid($"Parameter {name} is missing.");
        if (p.IsReadOnly || !p.Set(value)) throw Invalid($"Revit refused parameter {name}.");
    }
    private static void SetBuiltIn(Element e, BuiltInParameter name, double value)
    {
        var p = e.get_Parameter(name) ?? throw Invalid($"Parameter {name} is missing.");
        if (p.IsReadOnly || !p.Set(value)) throw Invalid($"Revit refused parameter {name}.");
    }
    private readonly List<Action> deviceHostVerifiers=[];
    private readonly List<(ElementId Id,ElementId Symbol,string Role,XYZ Point,string Label,JsonElement Op)> devicePlacements=[];
    private static void RequireSeismicPlacement(JsonElement op, FamilySymbol symbol)
    {
        if (!RevitCommandRouter.IsSeismicSymbol(symbol)) return;
        if (ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination" ||
            !JsonDefaults.Has(op,"supportAnchor") || !op.TryGetProperty("symbolId",out var id) ||
            id.ValueKind!=JsonValueKind.Number || !id.TryGetInt64(out long value) || value!=symbol.Id.Value ||
            symbol.LookupParameter("RA_SeismicCoordination")?.AsString() is not ("45deg:left:review_required" or "45deg:right:review_required"))
            throw Invalid("Seismic frames require coordination, an explicit verified symbol and structural anchor evidence.");
    }

    private (RevitLinkInstance link, Element[] targets) ReadSupportAnchor(JsonElement op, FamilySymbol symbol)
    {
        var a=JsonDefaults.Get(op,"supportAnchor");
        if (a.ValueKind != JsonValueKind.Object || a.EnumerateObject().Count()!=3 ||
            a.EnumerateObject().Any(p=>p.Name is not ("linkInstanceId" or "leftElementId" or "rightElementId")) ||
            symbol.Family.FamilyPlacementType!=FamilyPlacementType.OneLevelBased ||
            symbol.Category?.Id.Value!=(long)BuiltInCategory.OST_GenericModel ||
            !ParametricFamilyGeneratorRules.IsGeneratedName(symbol.FamilyName) ||
            Doc.GetElement(new ElementId(JsonDefaults.Int64(a,"linkInstanceId")??-1)) is not RevitLinkInstance link ||
            link.GetLinkDocument() is not Document linked)
            throw Invalid("Support requires a generated independent frame and an explicit loaded structural link.");
        var targets=new[]{"leftElementId","rightElementId"}.Select(key=>
            linked.GetElement(new ElementId(JsonDefaults.Int64(a,key)??-1))).ToArray();
        if(targets.Any(e=>e?.Category is not Category c || (BuiltInCategory)c.Id.Value is not
            (BuiltInCategory.OST_Floors or BuiltInCategory.OST_StructuralFraming)))
            throw Invalid("Both support rods must cite an exact structural deck or beam in the loaded link.");
        return (link,targets!);
    }

    internal static void VerifySupportAnchor(FamilyInstance instance, RevitLinkInstance link, Element[] targets)
    {
        if(instance.Host is not null) throw Invalid("Support was unexpectedly hosted.");
        IEnumerable<Solid> Solids(GeometryElement? g)
        {
            if(g is null)yield break;
            foreach(var item in g)
                if(item is Solid solid && solid.Volume>0)yield return solid;
                else if(item is GeometryInstance gi)
                    foreach(var child in Solids(gi.GetInstanceGeometry()))yield return child;
        }
        bool Flat(XYZ normal, double sign) => normal.Normalize().DotProduct(XYZ.BasisZ)*sign > 0.9999999;
        using var options=new Options{DetailLevel=ViewDetailLevel.Fine};
        var solids=Solids(instance.get_Geometry(options)).ToArray();
        var brace=instance.Symbol.LookupParameter("RA_SeismicCoordination")?.AsString();
        var count=brace is null?3:4;
        if(solids.Length!=count)throw Invalid("Support solid count does not match the selected frame.");
        if(count==4)
            targets=brace=="45deg:left:review_required" ? [targets[0],targets[0],targets[1]] : [targets[0],targets[1],targets[1]];
        var upper=solids.SelectMany(x=>x.Faces.Cast<Face>().OfType<PlanarFace>().Where(f=>Flat(f.FaceNormal,1))).ToArray();
        if(upper.Length!=count)throw Invalid("Support horizontal top faces cannot be certified.");
        var highest=upper.Max(f=>f.Origin.Z);
        var xAxis=instance.GetTransform().BasisX;
        var tops=upper.Where(f=>Math.Abs(highest-f.Origin.Z)<1e-7).Select(f=>
            f.GetEdgesAsCurveLoops().SelectMany(loop=>loop.Select(edge=>edge.GetEndPoint(0))).ToArray())
            .OrderBy(pts=>pts.Average(p=>p.DotProduct(xAxis))).ToArray();
        if(tops.Length!=targets.Length || tops.Any(pts=>pts.Length!=4))throw Invalid("Support requires two coplanar rectangular rod ends.");
        var t=link.GetTotalTransform(); var tol=Mm(0.1);
        for(var i=0;i<targets.Length;i++)
        {
            var pts=tops[i]; var center=pts.Aggregate(XYZ.Zero,(a,b)=>a+b)/4;
            var faces=Solids(targets[i].get_Geometry(options))
                .SelectMany(x=>x.Faces.Cast<Face>().OfType<PlanarFace>());
            var matches=0;
            var closest=double.PositiveInfinity;
            foreach(var face in faces)
            {
                if(!Flat(t.OfVector(face.FaceNormal),-1))continue;
                if(pts.Append(center).All(p=>
                {
                    var local=t.Inverse.OfPoint(p);
                    var hit=face.Project(local);
                    if(hit is null) return false;
                    var gap=t.OfPoint(hit.XYZPoint).DistanceTo(p);
                    closest=Math.Min(closest,gap);
                    return gap<=tol;
                }))
                    matches++;
            }
            if(matches!=1)throw new BridgeException("invalid_operation","A rod tip does not touch one unique, horizontal structural underside.", new { targetId=targets[i].Id.Value, anchorIndex=i,
                centerMm=new { x=JsonDefaults.InternalToMm(center.X), y=JsonDefaults.InternalToMm(center.Y), z=JsonDefaults.InternalToMm(center.Z) }, matches,
                closestMm=double.IsFinite(closest)?(double?)JsonDefaults.InternalToMm(closest):null,
                placementZMm=JsonDefaults.InternalToMm(instance.GetTransform().Origin.Z) });
            CollisionCheckService.RequireNoLinkedHostPenetration(instance,link,targets[i]);
        }
    }

    private void ValidateCoordinationDevice(JsonElement op,FamilySymbol positionSymbol,XYZ point)
    {
        var role=JsonDefaults.String(op,"coordinationDeviceKind");
        var settings=ModelingModePreference.Read(RuntimeFiles.DirectoryPath);
        var cat=(BuiltInCategory)(positionSymbol.Category?.Id.Value ?? -1);
        var marker=JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS");
        var lowWall=role=="wall" && MepCoordinationExecutionRules.WallDeviceDatumMm(marker).HasValue;
        var provenGenerated=lowWall && ParametricFamilyGeneratorRules.IsGeneratedName(positionSymbol.Family.Name) &&
            positionSymbol.LookupParameter("CoordinationMountDatum")?.AsString()=="wall_back_bottom";
        if(settings.Mode!="coordination" ||
            (role=="overhead" ? cat!=BuiltInCategory.OST_LightingFixtures :
                lowWall ? !provenGenerated || cat is not (BuiltInCategory.OST_GenericModel or BuiltInCategory.OST_ElectricalEquipment or BuiltInCategory.OST_PlumbingFixtures or BuiltInCategory.OST_MechanicalEquipment or BuiltInCategory.OST_LightingFixtures) :
                cat is not (BuiltInCategory.OST_ElectricalEquipment or BuiltInCategory.OST_PlumbingFixtures or BuiltInCategory.OST_MechanicalEquipment)))
            throw Invalid("The coordinated placement role is not supported by this symbol or the model is not in coordination mode.");
        if(role=="wall") CoordinationDevicePlacementService.Validate(Doc,positionSymbol,op,point);
        else if(JsonDefaults.Has(op,"replaceElementId")) _=CoordinationDevicePlacementService.ExactLightingInput(Doc,positionSymbol,op,point);
    }
    public object[] VerifyCoordinationDevices()
    {
        foreach(var check in deviceHostVerifiers)check();
        return devicePlacements.Select(row=>{
            if(Doc.GetElement(row.Id) is not FamilyInstance actual || actual.Symbol.Id!=row.Symbol ||
               actual.Location is not LocationPoint point || (actual.HostFace is null && point.Point.DistanceTo(row.Point)>Mm(row.Role=="wall"?35:1)) ||
               actual.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!=row.Label)
                throw new BridgeException("coordination_device_readback",$"Placed device did not match point, type, or label: expectedPoint={row.Point}; actualPoint={(Doc.GetElement(row.Id)?.Location as LocationPoint)?.Point}.");
            if(row.Role=="wall" && actual.Symbol.Family.FamilyPlacementType!=FamilyPlacementType.WorkPlaneBased) CoordinationDevicePlacementService.VerifyProximity(Doc,actual,actual.Symbol,row.Op,row.Point);
            var clear=ModelingModePreference.Read(RuntimeFiles.DirectoryPath).MinClearanceMm;
            var evidence=MepCoordinationExecutionGuard.Verify(Doc,[row.Id],clear,deviceRole:row.Role);
            return (object)new {elementId=row.Id.Value,symbolId=row.Symbol.Value,role=row.Role,verification=evidence};
        }).ToArray();
    }

    private (IReadOnlyList<ElementId> Affected, Action Verify, double MinClearance, MepCoordinationExecutionGuard.WallTransfer? Transfer, ElementId? MiddleId)? coordinationExecution;

    private OperationReceipt ExecuteCoordination(JsonElement op)
    {
        var kind = JsonDefaults.String(op, "operationType");
        var run = kind is MepCoordinationExecutionRules.Offset or MepCoordinationExecutionRules.Reduce;
        var existing = kind==RefinedCoordinationRfi.AdaptiveJunction
            ? new List<long>{ op.GetProperty("mainInId").GetInt64(),op.GetProperty("mainOutId").GetInt64(),op.GetProperty("branchId").GetInt64() }
            : kind == MepCoordinationExecutionRules.HydrantBranch
            ? new List<long>{ op.GetProperty("hydrantId").GetInt64(),op.GetProperty("pipeId").GetInt64() }
            : kind == MepCoordinationExecutionRules.Bridge
            ? new List<long> { op.GetProperty("firstElementId").GetInt64(), op.GetProperty("secondElementId").GetInt64() }
            : run
            ? new List<long> { op.GetProperty("elementId").GetInt64() }
            : new List<long> { op.GetProperty("hostDuctId").GetInt64(), op.GetProperty("terminalId").GetInt64() };
        if (kind == MepCoordinationExecutionRules.Bridge && JsonDefaults.Int64(JsonDefaults.Get(op,"yieldRun"),"elementId") is long yielding) existing.Add(yielding);
        var crossing = run ? MepCoordinationExecutionGuard.ReadWallTransfer(Doc, op) : null;
        object? adaptiveEvidence=null;
        var (affected, verify) = kind switch
        {
            RefinedCoordinationRfi.AdaptiveJunction => AdaptiveDuctJunctionService.Execute(Doc,op),
            MepCoordinationExecutionRules.HydrantBranch => ConnectWallHydrantBranchService.Execute(Doc,op),
            MepCoordinationExecutionRules.Bridge => MepGapBridgeService.Execute(Doc, op),
            MepCoordinationExecutionRules.Reduce => SplitAndReduceDuctRunService.Execute(Doc, op),
            MepCoordinationExecutionRules.Offset => SplitAndOffsetMepRunService.Execute(Doc, op),
            _ => ConnectDuctTerminalBranchService.Execute(Doc, op)
        };
        coordinationExecution = (affected, verify, op.GetProperty("minClearanceMm").GetDouble(), crossing, crossing is null ? null : affected[2]);
        return new OperationReceipt(affected.Select(id => id.Value).Distinct().Except(existing).ToList(), existing) { Evidence=adaptiveEvidence };
    }

    private OperationReceipt ExecuteColdWaterTerminal(JsonElement op)
    {
        ColdWaterRiserTerminalRules.ValidateOperation(op);
        var id=JsonDefaults.Int64(op,"sourceElementId")!.Value;
        var source=Doc.GetElement(new ElementId(id)) as Pipe ??
            throw new BridgeException("cold_riser_gate","Reviewed source pipe is missing.");
        var side=(int)JsonDefaults.Int64(op,"sourceEnd")!.Value;
        var axis=(source.Location as LocationCurve)?.Curve as Line ??
            throw new BridgeException("cold_riser_gate","Reviewed source pipe is not straight.");
        var p=axis.GetEndPoint(1-side);
        static (long,int)[] Reciprocal(Connector c) => c.AllRefs.Cast<Connector>()
            .Where(q=>q.Owner.Id!=c.Owner.Id&&q.ConnectorType==ConnectorType.End&&c.IsConnectedTo(q)&&q.IsConnectedTo(c))
            .Select(q=>(q.Owner.Id.Value,q.Id)).Order().ToArray();
        Connector Far() => source.ConnectorManager.Connectors.Cast<Connector>()
            .Where(v=>v.ConnectorType==ConnectorType.End&&v.Origin.DistanceTo(p)<=.01/304.8).Single();
        var port=Far();var peers=Reciprocal(port); var portId=port.Id;
        var r=ColdWaterRiserTerminalService.Execute(Doc,id,side,PlanRules.Number(op,"xMm"),PlanRules.Number(op,"yMm"),
            JsonDefaults.Int64(op,"slabLinkId")!.Value,JsonDefaults.Int64(op,"slabId")!.Value,
            JsonDefaults.String(op,"cadHandle")!,JsonDefaults.String(op,"riserLabel")!);
        long[] added=new long?[]{r.ExtensionId,r.RiserId,r.ElbowId,r.CapId,r.UnionId}.Where(x=>x.HasValue).Select(x=>x!.Value).ToArray();
        void Verify(){
            var f=Far();
            if(f.Id!=portId||!Reciprocal(f).SequenceEqual(peers)||
               Doc.GetElement(new ElementId(r.RiserId)) is not Pipe live||
               live.ConnectorManager.Connectors.Cast<Connector>().Where(x=>x.ConnectorType==ConnectorType.End).Count(x=>Reciprocal(x).Length==1)!=2||
               !live.ConnectorManager.Connectors.Cast<Connector>().Any(x=>Reciprocal(x).Any(y=>y.Item1==r.CapId)))
                throw new BridgeException("cold_riser_gate","Far endpoint or capped riser reciprocal proof changed.");
        }
        Verify();
        var affected=added.Append(id).Select(x=>new ElementId(x)).ToArray();
        coordinationExecution=(affected,Verify,PlanRules.Number(op,"minClearanceMm"),null,null);
        return new(added.ToList(),[id]) {Evidence=r};
    }
    public object? VerifyCoordinationExecution()
    {
        if (coordinationExecution is not { } result) return null;
        result.Verify();
        return MepCoordinationExecutionGuard.Verify(Doc, result.Affected, result.MinClearance, result.Transfer, result.MiddleId);
    }

}
