using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class RevitQueryService
{
    private static BuiltInCategory[] CountCategories => new List<BuiltInCategory> {BuiltInCategory.OST_Levels, BuiltInCategory.OST_Grids, BuiltInCategory.OST_Walls, BuiltInCategory.OST_StructuralColumns, BuiltInCategory.OST_StructuralFraming, BuiltInCategory.OST_StructuralFoundation, BuiltInCategory.OST_Columns, BuiltInCategory.OST_Stairs, BuiltInCategory.OST_StairsRailing, BuiltInCategory.OST_Doors, BuiltInCategory.OST_Windows, BuiltInCategory.OST_Floors, BuiltInCategory.OST_Roofs, BuiltInCategory.OST_Ceilings, BuiltInCategory.OST_CurtainWallPanels, BuiltInCategory.OST_CurtainWallMullions, BuiltInCategory.OST_Rooms, BuiltInCategory.OST_LightingFixtures, BuiltInCategory.OST_LightingDevices, BuiltInCategory.OST_ElectricalEquipment, BuiltInCategory.OST_ElectricalCircuit, BuiltInCategory.OST_Wire, BuiltInCategory.OST_MechanicalEquipment, BuiltInCategory.OST_PipeCurves, BuiltInCategory.OST_DuctCurves, BuiltInCategory.OST_GenericModel, BuiltInCategory.OST_StructConnections, BuiltInCategory.OST_Sheets}.ToArray();
    public static object Context(UIApplication app)
    {
        var libraryPaths = ReadLocalLibraryPaths(app);
        var revitInstallDirectory = System.IO.Path.GetDirectoryName(Environment.ProcessPath);
        var prefs = ModelingModePreference.Read(RuntimeFiles.DirectoryPath);
        var coordinationMode = new { mode = prefs.Mode, minClearanceMm = prefs.MinClearanceMm,
            policies = new { mep = MepCoordinationPriorityRules.Advisories, architectural = "reviewed-local-alignment-only",
                structural = "no-automatic-structural-edit" } };
        var autonomousFamilyEnabled = AutonomousFamilyPreference.Read(RuntimeFiles.DirectoryPath);
        var modelingMode = ModelingModeLocal.Session.Mode;
        var hotReloadAvailable = HotReloadPreference.HostAvailable;
        var hotReloadEnabled = hotReloadAvailable && HotReloadPreference.Read(RuntimeFiles.DirectoryPath);
        var authPref = ExecutionAuthorizationPreference.Read(RuntimeFiles.DirectoryPath);
        var standingAuthorization = new
        {
            enabled = authPref.Enabled,
            status = authPref.Kind.ToString(),
            documentScope = authPref.DocumentScope,
            allowedDocumentCount = authPref.AllowedDocumentCount
        };
        var modelingPolicy = ModelingKickoff.Policy(modelingMode);
        var stageCheckpointSave = StageCheckpointSaveService.Context(app.ActiveUIDocument?.Document);
        if (app.ActiveUIDocument?.Document is not { } doc) return new { active = false, modelingMode, modelingPolicy, hotReloadAvailable, hotReloadEnabled, standingAuthorization, coordinationMode, autonomousFamilyEnabled, libraryPaths, revitInstallDirectory, stageCheckpointSave, message = "Open a project in Revit first." };
        var worksets = BimWorksets.Read(doc);
        return new
        {
            isWorkshared = worksets.IsWorkshared, activeWorksetId = worksets.ActiveWorksetId, worksets = worksets.Worksets,
            active = true, modelingMode, modelingPolicy, hotReloadAvailable, hotReloadEnabled, standingAuthorization, coordinationMode, autonomousFamilyEnabled, libraryPaths, revitInstallDirectory, stageCheckpointSave, revitVersion = app.Application.VersionNumber, revitBuild = app.Application.VersionBuild,
            document = new { title = doc.Title, path = doc.PathName, identity = RevitCommandRouter.Identity(doc), revision = RevitCommandRouter.Revision(doc), isWorkshared = doc.IsWorkshared, isReadOnly = doc.IsReadOnly, isModified = doc.IsModified, isFamilyDocument = doc.IsFamilyDocument },
            productionBoundaries = ProductionBoundaryService.ReadContextSummary(doc, app.ActiveUIDocument.ActiveView),
            // Document title and OwnerFamily.Name are distinct evidence; never guess one from the other.
            familyDocumentScope = doc.IsFamilyDocument ? FamilyTextService.Scope(doc) : null,
            activeView = app.ActiveUIDocument.ActiveView is { } view ? new { id = view.Id.Value, name = view.Name, viewType = view.ViewType.ToString(), scale = view.Scale } : null,
            selectedElementIds = app.ActiveUIDocument.Selection.GetElementIds().Select(id => id.Value).ToArray(),
            units = new { coordinates = "mm", coordinateFrame = "Revit internal/project origin, absolute Z", parameterUnits = "Explicit value+unit required for doubles; BIP: names recommended" },
            levels = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Level)).Cast<Level>().OrderBy(l => l.Elevation).Select(l => new { id = l.Id.Value, name = l.Name, elevationMm = JsonDefaults.InternalToMm(l.Elevation) }).ToList()),
            familyTypes = NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilySymbol)).Cast<FamilySymbol>().Take(400).Select(s => new { id = s.Id.Value, category = s.Category?.Name, categoryId = s.Category?.Id.Value, family = s.FamilyName, type = s.Name, placement = s.Family.FamilyPlacementType.ToString() }).ToList()),
            elementTypes = NativeCollector.Run(doc,_c => _c.WhereElementIsElementType().Where(e => e is WallType or FloorType or RoofType or CeilingType or RailingType or TopRailType or HandRailType or MullionType or PanelType or PipeType or DuctType or PipingSystemType or MechanicalSystemType or WireType or ViewFamilyType or DistributionSysType or StairsType or StairsRunType or StairsLandingType).Take(500).Select(Summary).ToList()),
            counts = Counts(doc), pagination = "Use revit.search with types=true to read additional types and specific family names."
        };
    }
    // Content search paths are optional metadata, not prerequisites for reading a document.
    private static string[] ReadLocalLibraryPaths(UIApplication app)
    {
        var result = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            foreach (var p in app.Application.GetLibraryPaths().Values)
            {
                if (string.IsNullOrWhiteSpace(p) || p.Length is < 3 or > 1024 ||
                    !char.IsAsciiLetter(p[0]) || p[1] != ':' || p[2] is not ('\\' or '/') ||
                    p.Substring(2).Contains(':') || p.Split('\\', '/').Any(part => part is "." or "..")) continue;
                try
                {
                    var full = System.IO.Path.TrimEndingDirectorySeparator(System.IO.Path.GetFullPath(p));
                    if (!string.Equals(full, System.IO.Path.GetPathRoot(full), StringComparison.OrdinalIgnoreCase))
                        result.Add(full);
                }
                catch (Exception e) when (e is ArgumentException or NotSupportedException or System.IO.IOException)
                { /* Skip malformed entries without suppressing valid siblings. */ }
                if (result.Count >= 64) break;
            }
        }
        catch (Autodesk.Revit.Exceptions.ApplicationException) { /* Library service unavailable. */ }
        catch (System.Runtime.InteropServices.ExternalException) { /* Unavailable native content configuration. */ }
        catch (InvalidOperationException) { /* No usable application content configuration. */ }
        return result.ToArray();
    }
    public static object Search(UIApplication app, JsonElement p, CancellationToken cancellation = default)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var documentIdentity = RevitCommandRouter.Identity(doc);
        var documentRevision = RevitCommandRouter.Revision(doc);
        var coopOptions = CooperativeBudgetRules.TryParse(p);
        if (coopOptions is not null)
            CooperativeBudgetRules.ValidateCursorPin(coopOptions, documentIdentity, documentRevision);
        var limit = (int)Math.Clamp(JsonDefaults.Int64(p, "limit") ?? 100, 1, 500);
        var offset = (int)Math.Clamp(JsonDefaults.Int64(p, "offset") ?? 0, 0, 100000);
        using var collector = new FilteredElementCollector(doc);
        if (JsonDefaults.String(p, "category") is { } category)
        {
            if (Enum.TryParse<BuiltInCategory>(category, out var builtin) && Enum.IsDefined(builtin)) collector.OfCategory(builtin);
            else if (BilingualRevitNameMap.TryResolveBuiltInCategoryName(category, out var mappedOst) &&
                     Enum.TryParse<BuiltInCategory>(mappedOst, out var mappedBic) && Enum.IsDefined(mappedBic))
                collector.OfCategory(mappedBic);
            else
            {
                var match = doc.Settings.Categories.Cast<Category>().SingleOrDefault(c => c.Name == category) ?? throw new BridgeException("category_not_found", $"Category '{category}' not found.");
                collector.OfCategoryId(match.Id);
            }
        }
        if (JsonDefaults.Bool(p, "types")) collector.WhereElementIsElementType(); else collector.WhereElementIsNotElementType();

        bool MatchesFilter(Element e)
        {
            if (JsonDefaults.Int64(p, "levelId") is long levelId && e.LevelId.Value != levelId) return false;
            if (JsonDefaults.String(p, "query") is { } query && !($"{e.Id.Value} {Name(e)} {e.Category?.Name} {e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString()} {(e is Autodesk.Revit.DB.Architecture.Room room ? room.Number : "")} {(e is FamilyInstance f ? f.Symbol.FamilyName : e is FamilySymbol s ? s.FamilyName : "")}").Contains(query, StringComparison.OrdinalIgnoreCase)) return false;
            if (JsonDefaults.String(p, "mark") is { } mark && e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() != mark) return false;
            if (JsonDefaults.String(p, "number") is { } number && (e is not Autodesk.Revit.DB.Architecture.Room targetRoom || targetRoom.Number != number)) return false;
            if (JsonDefaults.String(p, "family") is { } family && (e is FamilyInstance fi ? fi.Symbol.FamilyName : e is FamilySymbol fs ? fs.FamilyName : "") != family) return false;
            if (JsonDefaults.String(p, "type") is { } type && (e is FamilyInstance instance ? instance.Symbol.Name : Name(e)) != type) return false;
            return true;
        }

        if (coopOptions is null)
        {
            var matched = collector.Where(MatchesFilter).Skip(offset).Take(limit + 1).ToList();
            return new { items = matched.Take(limit).Select(Summary), offset, limit, hasMore = matched.Count > limit, documentIdentity };
        }

        var ordered = collector.OrderBy(e => e.Id.Value).ToList();
        var scope = new CooperativeBudgetRules.Scope(coopOptions, cancellation);
        var startIdx = Math.Min(coopOptions.StartOffset, ordered.Count);
        var items = new List<object>();
        var scannedEnd = startIdx;
        for (var i = startIdx; i < ordered.Count; i++)
        {
            if (!scope.CanContinue()) break;
            scope.RecordUnit();
            scannedEnd = i + 1;
            if (MatchesFilter(ordered[i]) && items.Count < limit)
                items.Add(Summary(ordered[i]));
        }
        var measured = scannedEnd > startIdx ? new[] { $"elements[{startIdx}..{scannedEnd - 1}]" } : Array.Empty<string>();
        var notMeasured = new List<string>();
        if (startIdx > 0) notMeasured.Add($"elements[0..{startIdx - 1}]");
        if (scannedEnd < ordered.Count) notMeasured.Add($"elements[{scannedEnd}..{ordered.Count - 1}]");
        int? nextCursor = scannedEnd < ordered.Count ? scannedEnd : null;
        var summary = scope.Finish(measured, notMeasured, nextCursor);
        return new
        {
            items,
            offset = startIdx,
            limit,
            hasMore = nextCursor.HasValue,
            documentIdentity,
            documentRevision,
            partial = summary.Partial,
            coverageComplete = summary.CoverageComplete,
            cooperative = summary
        };
    }
    public static object Inspect(UIApplication app, JsonElement p)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        if (p.TryGetProperty("mepServicePaletteAudit", out var palette))
            return MepServiceIdentity.PaletteAudit(doc,JsonDefaults.Array(palette,"viewIds").Select(x=>x.GetInt64()),JsonDefaults.Array(palette,"elementIds").Select(x=>x.GetInt64()));
        if (p.TryGetProperty("mepCrossingScan", out var crossingScan)) return MepGapSurveyService.Read(doc,p,crossingScan);
        var boundsInput = ElementBoundsRules.Parse(p);
        var boundsView = boundsInput.IncludeBounds ? ElementBoundsService.ResolveView(doc, boundsInput) : null;
        if (p.TryGetProperty("roundMemberEndSeats", out var seatRequest))
            return RoundMemberEndSeatsService.Read(doc, p, seatRequest);
        if (p.TryGetProperty("solidLineProbes", out var lineRequest))
            return RoundMemberEndSeatsService.ReadLines(doc, p, lineRequest);
        var includeCylinders = p.TryGetProperty("includeInstanceCylinders", out var geometry);
        var ids = JsonDefaults.Array(p, "elementIds").Take(100).ToArray();
        if (JsonDefaults.Bool(p,"compactMepRead"))
        {
            if(includeCylinders || ids.Length==0)
                throw new BridgeException("compact_mep_scope","Use one or more exact element IDs without cylinder reads.");
            return new { items = ids.Select(id =>
            {
                if(!id.TryGetInt64(out var n))throw new BridgeException("invalid_id","Expected exact element IDs.");
                if(doc.GetElement(new ElementId(n)) is not Element e) return (object)new { id=n,exists=false };
                return new {
                    summary=Summary(e), connectors=Connectors(e).ToList(),
                    trayRouting=MepTrayReshapeService.ReadTrayDefaults(e), trayProfiles=MepTrayReshapeService.ReadTrayProfiles(e),
                    electricalService=e is CableTray ? (e.get_Parameter(BuiltInParameter.RBS_CTC_SERVICE_TYPE)?.AsString() ?? e.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()) : null,
                    serviceIdentity=new {comments=MepServiceIdentity.Comments(e),trayService=MepServiceIdentity.TrayService(e),systemName=MepServiceIdentity.SystemName(e),systemTypeId=MepServiceIdentity.TypeId(e)?.Value},
                    tagCreation=e is IndependentTag ? DocumentationCreationReadbackService.TagSnapshot(e) : null,
                    bounds=boundsInput.IncludeBounds ? ElementBoundsService.Snapshot(e,boundsView) : null
                };
            }).ToList() };
        }
        if (includeCylinders && (geometry.ValueKind != JsonValueKind.True || ids.Length is < 1 or > 4))
            throw new BridgeException("invalid_cylinder_scope", "Specify true and at most four explicit elements for analytic cylinder readback.");
        return new { items = ids.Select(id =>
        {
            if (id.ValueKind != JsonValueKind.Number || !id.TryGetInt64(out var n)) throw new BridgeException("invalid_id", "elementIds must be integer ids.");
            var e = doc.GetElement(new ElementId(n));
            if (e is null) return (object)new { id = n, exists = false };
            return new
            {
                summary = Summary(e),
                parameters = Parameters(e),
                connectors = Connectors(e).ToList(),
                electrical = ElectricalRelations(e),
                piping = PipingCompatibilityService.Snapshot(e),
                mechanicalSystem = e is MechanicalSystem mechanical ? MepSystemsAndSpacesService.MechanicalSystemSnapshot(mechanical) : null,
                architecture = ArchitectureService.Snapshot(e),
                architecturePrimary = ArchitecturePrimaryReadbackService.Snapshot(e),
                structuralElement = StructuralElementService.Inspect(e),
                wallFoundation = WallFoundationService.Inspect(e),
                rebarCreation = RebarCreationService.Inspect(e),
                ceilingCreation = CeilingCreationService.Inspect(e),
                materialCreation = MaterialCreationService.Inspect(e),
                paintedMaterialIds = SurfaceAndShapeService.InspectPaintedMaterialIds(e),
                compoundStructure = MaterialCreationService.InspectCompoundStructure(e),
                roofCreation = RoofCreationService.Inspect(e),
                annotationCreation = AnnotationCreationService.Inspect(e),
                electricalRun = ElectricalRunService.Inspect(e),
                tagCreation = DocumentationCreationReadbackService.TagSnapshot(e),
                tagPosition = TagHeadPositionSnapshotService.Snapshot(e),
                tagLeaderGeometry = RoomTagLeaderGeometryService.Snapshot(e),
                dimensionReadback = DimensionNativeEvidence.Snapshot(e),
                gridDimensionReference = GridDimensionReferenceService.Snapshot(e),
                titleBlock = TitleBlockChangeService.Inspect(doc, e),
                drawing = DrawingRelations(e),
                structuralRole = e is FamilyInstance framing && e.Category?.Id.Value == (long)BuiltInCategory.OST_StructuralFraming ? framing.StructuralType.ToString() : null,
                shapeVertices = boundsInput.IncludeBounds ? ReadShapeVertices(e, 128) : null,
                instanceCylinders = includeCylinders && e is FamilyInstance ?
                    ExternalFamilyMetadataService.ReadInstanceCylinders(e, static () => { }) : null,
                bounds = boundsInput.IncludeBounds ? ElementBoundsService.Snapshot(e, boundsView) : null
            };
        }).ToList() };
    }
    private static object? ReadShapeVertices(Element element, int limit)
    {
        if (element is not (Floor or RoofBase or Toposolid)) return null;
        const string frame = "Revit internal/project origin, absolute XYZ millimeters";
        try
        {
            var editor = element switch
            {
                Floor floor => floor.GetSlabShapeEditor(),
                RoofBase roof => roof.GetSlabShapeEditor(),
                Toposolid topo => topo.GetSlabShapeEditor(),
                _ => null
            };
            if (editor is null) return new { status = "unavailable", reason = "native-shape-editor-absent", coordinateFrame = frame };
            if (!editor.IsEnabled) return new { status = "unavailable", reason = "native-shape-editor-disabled", coordinateFrame = frame };
            var all = editor.SlabShapeVertices;
            var total = all.Size;
            var positions = all.Cast<SlabShapeVertex>().Take(limit).Select(vertex => vertex.Position).ToArray();
            if (positions.Length != Math.Min(total, limit) ||
                positions.Any(p => !double.IsFinite(p.X) || !double.IsFinite(p.Y) || !double.IsFinite(p.Z)))
                return new { status = "unavailable", reason = "invalid-native-vertex-readback", coordinateFrame = frame };
            var vertices = positions.Select(pos => new
            {
                xMm = JsonDefaults.InternalToMm(pos.X), yMm = JsonDefaults.InternalToMm(pos.Y), zMm = JsonDefaults.InternalToMm(pos.Z)
            }).ToArray();
            return new { status = "available", coordinateFrame = frame, total, returned = vertices.Length, truncated = total > vertices.Length, vertices };
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            return new { status = "unavailable", reason = "native-vertex-read-failed:" + error.GetType().Name, coordinateFrame = frame };
        }
    }

    public static object Audit(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var scope = ModelAuditScope.Read(parameters);
        var documentIdentity = RevitCommandRouter.Identity(doc);
        var documentRevision = RevitCommandRouter.Revision(doc);
        const string snapshotPolicy = "ui-thread-json-v1";
        if (!scope.Overview)
            return NativeReadSnapshot.Freeze(new
            {
                documentIdentity, documentRevision, snapshotPolicy, auditScope = scope.Name, auditCoverage = scope.Coverage,
                completenessAudit = CompletenessAuditService.Run(doc, parameters)
            });
        var warnings = doc.GetWarnings();
        var counts = Counts(doc);
        var warningDetails = warnings.Take(200).Select(w => new { failureDefinitionId = w.GetFailureDefinitionId().Guid,
            description = w.GetDescriptionText(), failingElementIds = w.GetFailingElements().Select(id => id.Value).ToArray() }).ToArray();
        var warningSummary = ModelWarningSummary.Build(warnings.Select(w => new ModelWarningSummary.Row(
            w.GetFailureDefinitionId().Guid, w.GetSeverity().ToString(), w.GetDescriptionText(),
            () => w.GetFailingElements().Select(id => id.Value))).ToArray());
        if (!scope.Full)
            return NativeReadSnapshot.Freeze(new
            {
                documentIdentity, documentRevision, snapshotPolicy, auditScope = scope.Name, auditCoverage = scope.Coverage,
                counts, warnings = warningDetails, warningCount = warnings.Count, warningSummary,
                architectureGeometryAudit = scope.Architecture ? ArchitecturalGeometryAuditService.Run(doc, scope.DeepSteelGeometry) : null
            });
        var instances = NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>().Where(f => f.Category?.Id.Value is (long)BuiltInCategory.OST_LightingFixtures or (long)BuiltInCategory.OST_LightingDevices or (long)BuiltInCategory.OST_ElectricalEquipment).ToList());
        var mechanicalPortRows = NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()
            .Where(f => f.Category?.Id.Value == (long)BuiltInCategory.OST_MechanicalEquipment)
            .SelectMany(f => Connectors(f)).ToArray());
        var mechanicalPortSample = mechanicalPortRows.Take(300).ToArray();
        var unconnected = new List<object>();
        var connected = new List<object>();
        var unknown = new List<object>();
        foreach (var row in mechanicalPortSample)
        {
            switch (MechanicalPortState(row))
            {
                case MechanicalPortAuditState.Unconnected: unconnected.Add(row); break;
                case MechanicalPortAuditState.Connected: connected.Add(row); break;
                default: unknown.Add(row); break;
            }
        }
        return NativeReadSnapshot.Freeze(new
        {
            documentIdentity, documentRevision, snapshotPolicy, auditScope = scope.Name, auditCoverage = scope.Coverage,
            counts, warnings = warningDetails, warningCount = warnings.Count, warningSummary,
            unmarkedElectricalElementIds = instances.Where(f => string.IsNullOrEmpty(f.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString())).Select(f => f.Id.Value).ToArray(),
            duplicateMarks = instances.GroupBy(f => f.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString()).Where(g => !string.IsNullOrWhiteSpace(g.Key) && g.Count() > 1).Select(g => new { mark = g.Key, elementIds = g.Select(f => f.Id.Value).ToArray() }).ToArray(),
            unconnectedMechanicalPorts = unconnected,
            connectedMechanicalPorts = connected,
            unknownMechanicalPorts = unknown,
            mechanicalPortAudit = new { totalCount = mechanicalPortRows.Length, scannedCount = mechanicalPortSample.Length, truncated = mechanicalPortRows.Length > mechanicalPortSample.Length, classification = "connected|unconnected|unknown" },
            bimHealth = scope.BimHealth
                ? BimGovernanceAudit.Build(doc, (int)Math.Clamp(JsonDefaults.Int64(parameters, "bimHealthTopN") ?? 20, 1, 100))
                : null,
            completenessAudit = CompletenessAuditService.Run(doc, parameters),
            architectureGeometryAudit = ArchitecturalGeometryAuditService.Run(doc, scope.DeepSteelGeometry)
        });
    }
    private static MechanicalPortAuditState MechanicalPortState(object row)
    {
        var json = JsonSerializer.SerializeToElement(row);
        var supported = json.TryGetProperty("connectionStatusSupported", out var supportedValue) && supportedValue.ValueKind == JsonValueKind.True;
        bool? connected = null;
        if (json.TryGetProperty("connected", out var connectedValue) && (connectedValue.ValueKind == JsonValueKind.True || connectedValue.ValueKind == JsonValueKind.False))
            connected = connectedValue.GetBoolean();
        return MechanicalPortAuditClassification.Classify(supported, connected);
    }
    private static object? ElectricalRelations(Element element)
    {
        if (element is ElectricalSystem circuit)
            return new { memberIds = circuit.Elements.Cast<Element>().Select(e => e.Id.Value).Order().ToArray(), panelId = circuit.BaseEquipment?.Id.Value, circuitNumber = circuit.CircuitNumber, panelName = circuit.PanelName, loadName = circuit.get_Parameter(BuiltInParameter.RBS_ELEC_CIRCUIT_NAME)?.AsString() };
        if (element is Wire wire)
            return new { wireTypeId = wire.GetTypeId().Value, viewId = wire.OwnerViewId.Value, vertexCount = wire.NumberOfVertices,
                verticesComplete = wire.NumberOfVertices <= 256, vertices = Enumerable.Range(0, Math.Min(wire.NumberOfVertices, 256)).Select(index => Point(wire.GetVertex(index))).ToArray() };
        if (element is FamilyInstance instance && instance.MEPModel is not null)
            return new { systemIds = instance.MEPModel.GetElectricalSystems().Select(system => system.Id.Value).Order().ToArray() };
        return null;
    }
    private static object? DrawingRelations(Element element) => element switch
    {
        Stairs stair => StairGeometryService.Snapshot(stair.Document,stair),
        StairsType stairType => new {runTypeId=stairType.RunType.Value,landingTypeId=stairType.LandingType.Value,typeMutationRequested=false},
        Opening opening => OpeningService.Snapshot(opening),
        ViewPlan plan => ViewConfigurationService.Snapshot(plan),
        PanelScheduleView panelSchedule => new { panelId = panelSchedule.GetPanel().Value },
        ViewSchedule schedule => new { scheduleCategoryId = schedule.Definition.CategoryId.Value,
            fieldNames = schedule.Definition.GetFieldOrder().Select(id => schedule.Definition.GetField(id).GetName()).ToArray(),
            fieldParameterIds = schedule.Definition.GetFieldOrder().Select(id => schedule.Definition.GetField(id).ParameterId.Value).ToArray() },
        ViewSheet sheet => SheetRelations(sheet),
        Viewport viewport => ViewportRelations(viewport),
        PanelScheduleSheetInstance panelPlacement => new { sheetId = panelPlacement.OwnerViewId.Value, viewId = panelPlacement.ScheduleId.Value, position = Point(panelPlacement.Origin) },
        ScheduleSheetInstance schedulePlacement => new { sheetId = schedulePlacement.OwnerViewId.Value, viewId = schedulePlacement.ScheduleId.Value, position = Point(schedulePlacement.Point) },
        _ => null
    };
    private static object SheetRelations(ViewSheet sheet)
    {
        var outline=sheet.Outline;
        var titleBlocks=NativeCollector.Run(sheet.Document,sheet.Id,_c => _c.OfCategory(BuiltInCategory.OST_TitleBlocks).WhereElementIsNotElementType().Select(block =>
        {
            var box=block.get_BoundingBox(sheet); return new { id=block.Id.Value, typeId=block.GetTypeId().Value, min=box is null?null:Point(box.Min), max=box is null?null:Point(box.Max) };
        }).ToArray());
        var viewports=NativeCollector.Run(sheet.Document,sheet.Id,_c => _c.OfClass(typeof(Viewport)).Cast<Viewport>().Select(ViewportRelations).ToArray());
        return new { titleBlockTypeIds=titleBlocks.Select(block=>block.typeId).Distinct().Order().ToArray(), outlineMin=Uv(outline.Min), outlineMax=Uv(outline.Max), titleBlocks, viewports };
    }
    private static object Uv(UV value) => new { uMm=JsonDefaults.InternalToMm(value.U), vMm=JsonDefaults.InternalToMm(value.V) };
    private sealed record ViewportGeometry(object Position, object BoxMin, object BoxMax, object LabelMin, object LabelMax);
    private sealed record ViewportProjection(object Origin, object BasisX, object BasisY, object BasisZ);
    private static object ViewportRelations(Viewport viewport)
    {
        var sheetId=viewport.SheetId;
        var labelOffset=ViewportLabelService.Inspect(viewport);
        var read=ViewportReadPolicy.Read(sheetId!=ElementId.InvalidElementId, () =>
        {
            var box=viewport.GetBoxOutline(); var label=viewport.GetLabelOutline();
            return new ViewportGeometry(Point(viewport.GetBoxCenter()), Point(box.MinimumPoint), Point(box.MaximumPoint), Point(label.MinimumPoint), Point(label.MaximumPoint));
        }, viewport.HasViewportTransforms, () =>
        {
            var projection=viewport.GetProjectionToSheetTransform();
            return new ViewportProjection(Point(projection.Origin), Point(projection.BasisX), Point(projection.BasisY), Point(projection.BasisZ));
        });
        return new { sheetId=sheetId.Value, viewId=viewport.ViewId.Value, geometrySupported=read.GeometrySupported, geometryError=read.GeometryError,
            position=read.Geometry?.Position, boxMin=read.Geometry?.BoxMin, boxMax=read.Geometry?.BoxMax, labelMin=read.Geometry?.LabelMin, labelMax=read.Geometry?.LabelMax,
            labelOffsetSupported=labelOffset.Supported, labelOffset=labelOffset.Offset, labelOffsetError=labelOffset.Error,
            labelLineLengthMm=labelOffset.LineLengthMm, rotation=labelOffset.Rotation,
            pinned=labelOffset.Pinned, isReadOnly=labelOffset.IsReadOnly, readOnlyEvidenceScope="document",
            labelOffsetCoordinateFrame=ViewportLabelService.OffsetFrame, labelOffsetZIgnoredByRevit=true,
            projectionSupported=read.ProjectionSupported, projectionError=read.ProjectionError,
            projectionOrigin=read.Projection?.Origin, projectionBasisX=read.Projection?.BasisX, projectionBasisY=read.Projection?.BasisY, projectionBasisZ=read.Projection?.BasisZ,
            anchor=OptionalViewportParameter(viewport, "VIEW_ANCHOR")?.AsInteger(), positionX=OptionalViewportParameter(viewport, "VIEW_POSITION_X")?.AsDouble(), positionY=OptionalViewportParameter(viewport, "VIEW_POSITION_Y")?.AsDouble() };
    }
    private static Parameter? OptionalViewportParameter(Viewport viewport, string name) =>
        Enum.TryParse<BuiltInParameter>(name, out var parameter) ? viewport.get_Parameter(parameter) : null;
    internal static object Counts(Document doc) => CountCategories.ToDictionary(c => c.ToString(), c => NativeCollector.Run(doc,_c => _c.OfCategory(c).WhereElementIsNotElementType().GetElementCount()));
    private static string Name(Element e) { try { return e.Name; } catch { return e.GetType().Name; } }
    private static object Summary(Element e) => new { id = e.Id.Value, uniqueId = e.UniqueId, name = Name(e), category = e.Category?.Name, builtInCategory = ModelRelationsAndMeasureService.BuiltInCategoryName(e.Category), categoryId = e.Category?.Id.Value, className = e.GetType().Name, mark = e.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(), number = e is Autodesk.Revit.DB.Architecture.Room r ? r.Number : null, ductShape = e is DuctType ductType ? ductType.Shape.ToString() : null, wallKind = e is WallType wallType ? wallType.Kind.ToString() : null, viewFamily = e is ViewFamilyType vft ? vft.ViewFamily.ToString() : null, placement = e is FamilySymbol symbol ? symbol.Family.FamilyPlacementType.ToString() : null, levelId = e is ViewPlan levelView ? levelView.GenLevel?.Id.Value ?? e.LevelId.Value : e.LevelId.Value, typeId = e.GetTypeId().Value, ownerViewId = e.OwnerViewId.Value, hostId = e is FamilyInstance hosted ? (long?)hosted.Host?.Id.Value : null, sheetNumber = e is ViewSheet sheet ? sheet.SheetNumber : null, viewType = e is View drawingView ? drawingView.ViewType.ToString() : null, isViewTemplate = e is View templateView ? (bool?)templateView.IsTemplate : null, viewScale = e is ViewPlan planView ? (int?)planView.Scale : null, family = e is FamilyInstance f ? f.Symbol.FamilyName : e is FamilySymbol s ? s.FamilyName : null, type = e is FamilyInstance fi ? fi.Symbol.Name : null, location = Location(e) };
    private static object? Location(Element e) => e.Location switch
    {
        LocationPoint lp => new { kind = "point", xMm = JsonDefaults.InternalToMm(lp.Point.X), yMm = JsonDefaults.InternalToMm(lp.Point.Y), zMm = JsonDefaults.InternalToMm(lp.Point.Z) },
        LocationCurve lc when lc.Curve is { IsBound: true } curve => new { kind = "curve", curveType = curve.GetType().Name, start = Point(curve.GetEndPoint(0)), end = Point(curve.GetEndPoint(1)) },
        _ => null
    };
    private static object Point(XYZ point) => new { xMm = JsonDefaults.InternalToMm(point.X), yMm = JsonDefaults.InternalToMm(point.Y), zMm = JsonDefaults.InternalToMm(point.Z) };
    private static object[] Parameters(Element e)
    {
        var result = new List<object>();
        ParameterSet? parameterSet = null;
        try { parameterSet = e.Parameters; }
        catch (Exception exception)
        {
            return [new { parameterReadStatus = "failed", parameterReadError = exception.Message }];
        }
        try
        {
            foreach (Parameter parameter in parameterSet)
            {
                try
                {
                    var read = ParameterReadPolicy.Normalize(ParameterValue(parameter));
                    result.Add(new { name = parameter.Definition.Name, id = parameter.Id.Value, storageType = parameter.StorageType.ToString(), readOnly = parameter.IsReadOnly, hasValue = parameter.HasValue, value = read.Value, valueSupported = read.Supported, valueError = read.Error, formattedValue = parameter.AsValueString() });
                }
                catch (Exception exception)
                {
                    result.Add(new { parameterReadStatus = "partial", parameterReadError = exception.Message });
                }
            }
        }
        catch (Exception exception)
        {
            result.Add(new { parameterReadStatus = "enumeration-failed", parameterReadError = exception.Message });
        }
        return result.ToArray();
    }
    private static object? ParameterValue(Parameter p) => p.StorageType switch { StorageType.String => p.AsString(), StorageType.Integer => p.AsInteger(), StorageType.Double => p.AsDouble(), StorageType.ElementId => p.AsElementId().Value, _ => null };
    private static object[] Connectors(Element e)
    {
        var result = new List<object>();
        ConnectorSet? connectorSet = null;
        try
        {
            var manager = e is FamilyInstance f ? f.MEPModel?.ConnectorManager : e is MEPCurve curve ? curve.ConnectorManager : null;
            if (manager is null) return [];
            connectorSet = manager.Connectors;
        }
        catch (Exception exception)
        {
            // Some Revit MEPCurve connector managers can invalidate their wrapper while
            // the document regenerates. Preserve a read-only diagnostic instead of
            // terminating the bridge connection and losing the whole inspection result.
            result.Add(new { elementId = e.Id.Value, connectorsSupported = false, connectorsError = exception.Message, connectors = Array.Empty<object>() });
            return result.ToArray();
        }

        try
        {
            // ConnectorSet enumeration itself can throw for a partially regenerated
            // MEPCurve. Keep the enumerator inside the safety boundary as well as
            // each individual connector read.
            foreach (Connector c in connectorSet)
            {
                try
                {
                    if (c.ConnectorType == ConnectorType.Logical) continue;
                var unsupported = (Exception exception) => c.IsValidObject && exception is Autodesk.Revit.Exceptions.InvalidOperationException;
                var connection = ConnectorReadPolicy.ConnectionStatus(() => c.IsConnected, unsupported);
                var domain = ConnectorReadPolicy.TryRead(() => c.Domain.ToString(), unsupported);
                var shape = ConnectorReadPolicy.TryRead(() => c.Shape.ToString(), unsupported);
                var origin = ConnectorReadPolicy.TryRead(() =>
                {
                    var point = c.Origin;
                    return new ConnectorPoint(JsonDefaults.InternalToMm(point.X), JsonDefaults.InternalToMm(point.Y), JsonDefaults.InternalToMm(point.Z));
                }, unsupported);
                var peers = ConnectorReadPolicy.TryRead(() => c.AllRefs.Cast<Connector>()
                    .Where(peer => peer.ConnectorType != ConnectorType.Logical && peer.Owner.Id != e.Id)
                    .Select(peer => new { elementId = peer.Owner.Id.Value, connectorId = peer.Id })
                    .Distinct().OrderBy(peer => peer.elementId).ThenBy(peer => peer.connectorId).ToArray(), unsupported);
                result.Add(new
                {
                    elementId = e.Id.Value, connectorId = c.Id, connectorType = c.ConnectorType.ToString(),
                    domain = domain.Value, domainSupported = domain.Supported, domainError = domain.Error,
                    shape = shape.Value, shapeSupported = shape.Supported, shapeError = shape.Error,
                    connected = connection.Connected, connectionStatusSupported = connection.Supported,
                    connectionStatusError = connection.Error,
                    xMm = origin.Value?.XMm, yMm = origin.Value?.YMm, zMm = origin.Value?.ZMm,
                    originSupported = origin.Supported, originError = origin.Error,
                    peers = peers.Value, peerReferencesSupported = peers.Supported, peerReferencesError = peers.Error
                });
            }
            catch (Exception exception)
            {
                result.Add(new { elementId = e.Id.Value, connectorId = TryConnectorId(c), connectorsSupported = false, connectorsError = exception.Message, connectorReadStatus = "partial" });
                }
            }
        }
        catch (Exception exception)
        {
            result.Add(new { elementId = e.Id.Value, connectorsSupported = false, connectorsError = exception.Message, connectorReadStatus = "enumeration-failed" });
        }
        return result.ToArray();
    }
    private static long? TryConnectorId(Connector connector)
    {
        try { return connector.Id; } catch { return null; }
    }
}


// Bounded model-space evidence for seating a straight circular member against explicit hosts.
// Radial stations report their individual intervals; these are not a solid collision verdict.
internal static class RoundMemberEndSeatsService
{
    private const double Mm = 304.8;
    public static object Read(Document doc, JsonElement request, JsonElement probes)
    {
        if (JsonDefaults.String(request, "documentIdentity") != RevitCommandRouter.Identity(doc) ||
            JsonDefaults.Int64(request, "expectedRevision") != RevitCommandRouter.Revision(doc))
            throw new BridgeException("round_member_seat_pin_required", "Use the current document identity and revision.");
        if (probes.ValueKind != JsonValueKind.Array || probes.GetArrayLength() is < 1 or > 4)
            throw new BridgeException("invalid_round_member_seat_scope", "Query one to four round members and two explicit host IDs each.");
        return new { evidence = "cylindrical-face, planar-cap, native host solid line intervals",
            items = probes.EnumerateArray().Select(row => {
                long Id(string key) => JsonDefaults.Int64(row, key) is long id && id > 0 ? id :
                    throw new BridgeException("invalid_round_member_seat_id", "Supply positive element IDs.");
                var memberId = Id("memberId"); var startId = Id("startHostId"); var endId = Id("endHostId");
                if (memberId == startId || memberId == endId) throw new BridgeException("invalid_round_member_seat_id", "Member and host IDs must differ.");
                return ReadOne(doc, memberId, startId, endId);
            }).ToArray() };
    }
    public static object ReadLines(Document doc, JsonElement request, JsonElement probes)
    {
        if (JsonDefaults.String(request, "documentIdentity") != RevitCommandRouter.Identity(doc) ||
            JsonDefaults.Int64(request, "expectedRevision") != RevitCommandRouter.Revision(doc))
            throw new BridgeException("solid_line_pin_required", "Use the current document identity and revision.");
        if (probes.ValueKind != JsonValueKind.Array || probes.GetArrayLength() is < 1 or > 8)
            throw new BridgeException("invalid_solid_line_scope", "Query one to eight finite lines against explicit element IDs.");
        static XYZ ReadPoint(JsonElement obj, string key)
        {
            if (!obj.TryGetProperty(key, out var point) || point.ValueKind != JsonValueKind.Object)
                throw new BridgeException("invalid_solid_line_point", "Supply start/end XYZ in project internal millimeters.");
            double Coordinate(string axis)
            {
                if (JsonDefaults.Double(point, axis) is not double value || !double.IsFinite(value) || Math.Abs(value) > 100_000_000)
                    throw new BridgeException("invalid_solid_line_point", "Each project coordinate must be finite and bounded.");
                return value / Mm;
            }
            return new XYZ(Coordinate("xMm"), Coordinate("yMm"), Coordinate("zMm"));
        }
        return new {
            evidence = "native solid intersection segments bounded by input line; a clipped endpoint is not a surface witness",
            coordinates = "project-internal-mm",
            items = probes.EnumerateArray().Select((row, index) => {
                if (row.ValueKind != JsonValueKind.Object || JsonDefaults.Int64(row, "elementId") is not long id || id <= 0)
                    throw new BridgeException("invalid_solid_line_id", "Supply an explicit positive elementId per probe.");
                var start = ReadPoint(row, "start"); var end = ReadPoint(row, "end");
                var lengthMm = start.DistanceTo(end) * Mm;
                if (lengthMm is < 2 or > 20000)
                    throw new BridgeException("invalid_solid_line_length", "Probe length must be 2 to 20000 mm.");
                var e = doc.GetElement(new ElementId(id));
                if (e is null) return (object)new { index, elementId = id, status = "element-not-found" };
                using var line = Line.CreateBound(start, end);
                using var options = new SolidCurveIntersectionOptions();
                var hits = new List<(double Begin, double End, object Segment)>();
                int solids = 0;
                WithSolids(e, solid => {
                    solids++;
                    using var hit = solid.IntersectWithCurve(line, options);
                    for (var i = 0; i < hit.SegmentCount; i++)
                    {
                        if (hits.Count >= 128) throw new BridgeException("solid_line_geometry_budget", "Probe has more than 128 native solid intervals.");
                        using var segment = hit.GetCurveSegment(i);
                        var a = segment.GetEndPoint(0); var b = segment.GetEndPoint(1);
                        if ((a - start).DotProduct(line.Direction) > (b - start).DotProduct(line.Direction)) (a,b) = (b,a);
                        var p = (a - start).DotProduct(line.Direction) * Mm;
                        var q = (b - start).DotProduct(line.Direction) * Mm;
                        hits.Add((p,q,new { entry = Point(a), exit = Point(b), entryDistanceMm = p, exitDistanceMm = q,
                            entryClipped = Math.Abs(p) < .001, exitClipped = Math.Abs(q-lengthMm) < .001 }));
                    }
                });
                return new { index, elementId = id, status = solids == 0 ? "no-native-solid" : hits.Count == 0 ? "no-hit" : "hit",
                    solidCount = solids, intersections = hits.OrderBy(x => x.Begin).ThenBy(x => x.End).Select(x => x.Segment).ToArray() };
            }).ToArray()
        };
    }
    private static object ReadOne(Document doc, long id, long startId, long endId)
    {
        var e = doc.GetElement(new ElementId(id)); var h0 = doc.GetElement(new ElementId(startId)); var h1 = doc.GetElement(new ElementId(endId));
        if (e?.Location is not LocationCurve lc || lc.Curve is not Line line || h0 is null || h1 is null)
            return new { id, status = "missing-member-or-host" };
        var u = line.Direction.Normalize();
        double outer = 0, inner = 0, low = 0, high = 0; XYZ? origin = null;
        WithSolids(e, solid => {
            var cylinders = solid.Faces.OfType<CylindricalFace>().Where(f => Math.Abs(f.Axis.Normalize().DotProduct(u)) >= 1 - 1e-10).ToArray();
            var cylinder = cylinders.OrderByDescending(c => c.get_Radius(0).GetLength()).FirstOrDefault();
            if (cylinder is null) return;
            var radius = cylinder.get_Radius(0).GetLength();
            if (radius <= outer) return;
            var caps = solid.Faces.OfType<PlanarFace>().Where(f => Math.Abs(f.FaceNormal.DotProduct(u)) >= 1 - 1e-10)
                .Select(f => (f.Origin - cylinder.Origin).DotProduct(u)).OrderBy(t => t).ToArray();
            if (caps.Length < 2 || caps[^1] - caps[0] < 1.0 / Mm) return;
            outer = radius; inner = cylinders.Select(c => c.get_Radius(0).GetLength()).Where(r => r > 0 && r < radius - 1e-7).DefaultIfEmpty(0).Max();
            origin = cylinder.Origin; low = caps[0]; high = caps[^1];
        });
        if (origin is not { } axisOrigin || outer <= 0) return new { id, status = "no-verified-round-solid-caps" };
        var v = u.CrossProduct(Math.Abs(u.Z) < .9 ? XYZ.BasisZ : XYZ.BasisX).Normalize(); var w = u.CrossProduct(v).Normalize();
        var ring = (outer + inner) / 2;
        var offsets = Enumerable.Range(0, 16).Select(i => v.Multiply(ring * Math.Cos(i * Math.PI / 8)) +
            w.Multiply(ring * Math.Sin(i * Math.PI / 8))).Prepend(XYZ.Zero).ToArray();
        object Probe(Element host, double where)
        {
            var ranges = offsets.Select(_ => new List<double[]>()).ToArray();
            WithSolids(host, s => {
                for (int i = 0; i < offsets.Length; i++)
                {
                    var at = axisOrigin + u.Multiply(where) + offsets[i];
                    using var ray = Line.CreateBound(at - u.Multiply(450 / Mm), at + u.Multiply(450 / Mm));
                    using var o = new SolidCurveIntersectionOptions();
                    using var hit = s.IntersectWithCurve(ray, o);
                    for (int j=0; j<hit.SegmentCount; j++)
                    {
                        using var segment = hit.GetCurveSegment(j);
                        var a = (segment.GetEndPoint(0) - at).DotProduct(u) * Mm; var b = (segment.GetEndPoint(1) - at).DotProduct(u) * Mm;
                        if (double.IsFinite(a) && double.IsFinite(b)) ranges[i].Add([Math.Min(a,b), Math.Max(a,b)]);
                    }
                }
            });
            return new { hostId = host.Id.Value, endpoint = Point(axisOrigin + u.Multiply(where)),
                radialProbeOffsetMm = ring * Mm, signedHostSolidIntervalsMm = ranges };
        }
        return new { id, status = "available", outerRadiusMm = outer * Mm, innerRadiusMm = inner * Mm,
            axis = new { u.X, u.Y, u.Z }, start = Probe(h0, low), end = Probe(h1, high) };
    }
    private static object Point(XYZ p) => new { xMm = p.X * Mm, yMm = p.Y * Mm, zMm = p.Z * Mm };
    internal static void WithSolids(Element e, Action<Solid> read)
    {
        using var options = new Options { DetailLevel = ViewDetailLevel.Fine };
        using var geometry = e.get_Geometry(options); int count = 0;
        void Visit(GeometryElement g)
        {
            foreach (var obj in g)
            {
                if (++count > 1024) throw new BridgeException("round_member_seat_geometry_budget", "Explicit element native geometry exceeds 1024 objects.");
                if (obj is Solid s && s.Faces.Size > 0 && s.Volume > 0) read(s);
                else if (obj is GeometryInstance instance)
                {
                    using var nested = instance.GetInstanceGeometry(); if (nested is not null) Visit(nested);
                }
            }
        }
        if (geometry is not null) Visit(geometry);
    }
}
