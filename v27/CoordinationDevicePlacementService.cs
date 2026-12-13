using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;
using Autodesk.Revit.DB.Electrical;

namespace RevitAutoV27;

internal static class CoordinationDevicePlacementService
{
    private const double Foot = 304.8;
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private sealed class PanelProbeFailures : IFailuresPreprocessor
    {
        public readonly List<object> Messages = [];
        public bool Corruption;
        public FailureProcessingResult PreprocessFailures(FailuresAccessor accessor)
        {
            foreach (var failure in accessor.GetFailureMessages())
            {
                Corruption |= failure.GetSeverity() == FailureSeverity.DocumentCorruption;
                Messages.Add(new { id = failure.GetFailureDefinitionId().Guid, severity = failure.GetSeverity().ToString(),
                    text = failure.GetDescriptionText() });
            }
            return Messages.Count == 0 ? FailureProcessingResult.Continue : FailureProcessingResult.ProceedWithRollBack;
        }
    }

    // Explicit single first-article diagnostic. Never assimilate and never save.
    internal static object ProbeStockPanel(Autodesk.Revit.UI.UIApplication app, JsonElement request, CancellationToken cancellation)
    {
        if (JsonDefaults.String(request,"rangeMode") == "matrix") return ProbePanelMatrix(app,request,cancellation);
        const string operation = "stock_panel_probe";
        if (request.ValueKind != JsonValueKind.Object ||
            request.EnumerateObject().Any(p => p.Name is not ("documentIdentity" or "expectedRevision" or "symbolId" or "wallPanelId" or "lightId" or "rangeMode")) ||
            !request.TryGetProperty("documentIdentity", out _) || !request.TryGetProperty("expectedRevision", out _))
            throw Invalid("Panel probe requires both read pins and exact stock/panel/light IDs.");
        var mode = JsonDefaults.String(request,"rangeMode");
        if (mode is not ("narrow" or "wye_reciprocal")) throw Invalid("Use narrow or wye_reciprocal for an exact rollback-only probe.");
        ElementId Id(string key)
        {
            var x = JsonDefaults.Int64(request,key);
            return x is > 0 and <= 9007199254740991 ? new ElementId(x.Value) : throw Invalid("Invalid exact probe ID: " + key);
        }
        var doc = app.ActiveUIDocument?.Document ?? throw Invalid("No active project.");
        var identity = RevitCommandRouter.Identity(doc);
        DocumentReadPinRules.Validate(request,identity,RevitCommandRouter.Revision(doc));
        if (doc.IsFamilyDocument || doc.IsLinked || doc.IsReadOnly || doc.IsModifiable ||
            RevitCommandRouter.HasPendingPlans() || DocumentLifecycleService.LeaseActive ||
            DocumentLifecycleService.ExitPosted || DocumentLifecycleService.ShuttingDown)
            throw Invalid("Project is not safe for the bounded rollback-only panel probe.");
        var stockId = Id("symbolId"); var panelId = Id("wallPanelId"); var lightId = Id("lightId");
        if (doc.GetElement(stockId) is not FamilySymbol stock ||
            stock.Category?.Id.Value != (long)BuiltInCategory.OST_ElectricalEquipment ||
            ParametricFamilyGeneratorRules.IsGeneratedName(stock.Family.Name) ||
            doc.GetElement(panelId) is not FamilyInstance wallPanel ||
            wallPanel.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString() != PanelMarker ||
            wallPanel.HostFace is not Reference originalFace ||
            doc.GetElement(originalFace.ElementId) is not RevitLinkInstance ||
            originalFace.LinkedElementId == ElementId.InvalidElementId ||
            wallPanel.Location is not LocationPoint position ||
            doc.GetElement(lightId) is not FamilyInstance light ||
            light.Category?.Id.Value != (long)BuiltInCategory.OST_LightingFixtures ||
            light.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString() != LightingUpgradeMarker ||
            light.MEPModel is not { } model || model.GetElectricalSystems()?.Count != 0)
            throw Invalid("Probe inputs do not resolve to a stock electrical type, coordination box on a linked face, and an uncircuitized coordination light.");
        var originalPoint = position.Point;
        var originalRef = originalFace.ConvertToStableRepresentation(doc);
        var beforeDefinitions = PanelDefinitionSignatures(doc);
        var originalType = wallPanel.GetTypeId();
        var originalSight = app.ActiveUIDocument!.ActiveView.Id;
        var selection = app.ActiveUIDocument.Selection.GetElementIds().Select(i => i.Value).Order().ToArray();
        var wasModified = doc.IsModified; var originalPath = doc.PathName;
        var originalWarnings = doc.GetWarnings().Count;
        using var tg = new TransactionGroup(doc,"RevitAuto stock-panel rollback-only diagnostic");
        if (tg.Start() != TransactionStatus.Started) throw Invalid("Could not start probe rollback group.");
        var definitionFailure = new PanelProbeFailures();
        var circuitFailure = new PanelProbeFailures();
        var assignmentFailure = new PanelProbeFailures();
        string stage = "definitions", definitionCommit = "not-run", assignmentCommit = "not-run", circuitCommit = "not-run";
        string? error = null;
        bool predicate = false, set = false, exactInTransaction = false, selected = false;
        ElementId? testTypeId = null, testPanelId = null, testCircuitId = null;
        object? ranges = null;
        try
        {
            cancellation.ThrowIfCancellationRequested();
            DistributionSysType distribution;
            using (var tx = new Transaction(doc,"RevitAuto staged probe voltage and distribution"))
            {
                StartProbeTransaction(tx,definitionFailure);
                var settings = ElectricalSetting.GetElectricalSettings(doc);
                var tag = Guid.NewGuid().ToString("N");
                double Scale(double volts) => UnitUtils.ConvertToInternalUnits(volts,UnitTypeId.Volts);
                var lineAlt = mode == "wye_reciprocal" ? 220 * Math.Sqrt(3) : 380;
                var groundAlt = mode == "wye_reciprocal" ? 380 / Math.Sqrt(3) : 220;
                VoltageType Voltage(double nominal,double alternate) => settings.AddVoltageType("RA_Probe_" + nominal + "_" + tag,
                    Scale(nominal),Scale(Math.Min(nominal,alternate)-.05),Scale(Math.Max(nominal,alternate)+.05));
                var line = Voltage(380,lineAlt); var ground = Voltage(220,groundAlt);
                object Read(VoltageType v) => new {
                    actual = UnitUtils.ConvertFromInternalUnits(v.ActualValue,UnitTypeId.Volts),
                    min = UnitUtils.ConvertFromInternalUnits(v.MinValue,UnitTypeId.Volts),
                    max = UnitUtils.ConvertFromInternalUnits(v.MaxValue,UnitTypeId.Volts) };
                ranges = new { line = Read(line), ground = Read(ground) };
                distribution = settings.AddDistributionSysType("RA_Probe_Wye_" + tag,ElectricalPhase.ThreePhase,
                    ElectricalPhaseConfiguration.Wye,4,line,ground);
                definitionCommit = tx.Commit().ToString();
                if (definitionCommit != nameof(TransactionStatus.Committed)) throw Invalid("Native distribution definition commit rejected.");
            }
            cancellation.ThrowIfCancellationRequested();
            stage = "stock_panel_assign";
            FamilyInstance panel;
            using (var tx = new Transaction(doc,"RevitAuto probe stock panel assignment"))
            {
                StartProbeTransaction(tx,assignmentFailure);
                var symbol = (FamilySymbol)stock.Duplicate("RA_Probe_" + Guid.NewGuid().ToString("N"));
                testTypeId = symbol.Id;
                var poles = symbol.LookupParameter("极数");
                var voltage = symbol.LookupParameter("配电盘电压");
                var v380 = UnitUtils.ConvertToInternalUnits(380,UnitTypeId.Volts);
                if (poles is null || voltage is null || poles.StorageType != StorageType.Integer ||
                    voltage.StorageType != StorageType.Double || poles.IsReadOnly || voltage.IsReadOnly ||
                    !poles.Set(3) || !voltage.Set(v380)) throw Invalid("Stock panel duplicate's native type parameters are not writable.");
                symbol.Activate();
                panel = doc.Create.NewFamilyInstance(originalFace,originalPoint,XYZ.BasisZ,symbol);
                testPanelId = panel.Id;
                doc.Regenerate();
                var parameter = panel.get_Parameter(BuiltInParameter.RBS_FAMILY_CONTENT_DISTRIBUTION_SYSTEM);
                if (panel.MEPModel is not ElectricalEquipment equipment || parameter is null ||
                    parameter.StorageType != StorageType.ElementId || parameter.IsReadOnly || poles.AsInteger() != 3 ||
                    Math.Abs(voltage.AsDouble()-v380)>1e-6 ||
                    panel.HostFace?.ConvertToStableRepresentation(doc) != originalRef)
                    throw Invalid("Stock type/linked host assignment readback did not verify.");
                predicate = equipment.IsValidDistributionSystem(distribution);
                set = parameter.Set(distribution.Id);
                doc.Regenerate();
                exactInTransaction = parameter.AsElementId() == distribution.Id && equipment.DistributionSystem?.Id == distribution.Id;
                if (!set || !exactInTransaction) throw Invalid("Native stock panel failed exact distribution readback inside transaction.");
                assignmentCommit = tx.Commit().ToString();
                if (assignmentCommit != nameof(TransactionStatus.Committed)) throw Invalid("Native stock-panel assignment commit rejected.");
            }
            cancellation.ThrowIfCancellationRequested();
            stage = "light_circuit_select";
            using (var tx = new Transaction(doc,"RevitAuto probe lighting circuit"))
            {
                StartProbeTransaction(tx,circuitFailure);
                var circuit = ElectricalSystem.Create(doc,new List<ElementId>{lightId},ElectricalSystemType.PowerCircuit);
                testCircuitId = circuit.Id;
                circuit.SelectPanel(panel);
                doc.Regenerate();
                selected = circuit.BaseEquipment?.Id == panel.Id && circuit.Elements.Cast<Element>().Any(e => e.Id == lightId);
                if (!selected) throw Invalid("Native circuit membership or panel readback failed.");
                circuitCommit = tx.Commit().ToString();
                if (circuitCommit != nameof(TransactionStatus.Committed)) throw Invalid("Native test-circuit commit rejected.");
            }
            stage = "completed";
        }
        catch (Exception exception) when (exception is not Autodesk.Revit.Exceptions.RegenerationFailedException &&
            !definitionFailure.Corruption && !assignmentFailure.Corruption && !circuitFailure.Corruption)
        { error = exception is BridgeException ? exception.Message : exception.GetType().Name + ": " + exception.Message; }
        finally
        {
            if (tg.RollBack() != TransactionStatus.RolledBack)
                throw new BridgeException(operation + "_rollback_failed","Probe group did not return RolledBack. Stop further project writes.");
        }
        var afterDefinitions = PanelDefinitionSignatures(doc);
        if (app.ActiveUIDocument?.Document is not { } active || !active.Equals(doc) ||
            !selection.SequenceEqual(app.ActiveUIDocument.Selection.GetElementIds().Select(i => i.Value).Order()) ||
            app.ActiveUIDocument.ActiveView.Id != originalSight || doc.PathName != originalPath || doc.IsModified != wasModified ||
            doc.GetWarnings().Count != originalWarnings || !afterDefinitions.OrderBy(e => e.Key).SequenceEqual(beforeDefinitions.OrderBy(e => e.Key)) ||
            (doc.GetElement(panelId) as FamilyInstance)?.GetTypeId() != originalType ||
            (doc.GetElement(lightId) as FamilyInstance)?.MEPModel?.GetElectricalSystems()?.Count != 0 ||
            new[]{testTypeId,testPanelId,testCircuitId}.Any(id => id is not null && doc.GetElement(id) is not null))
            throw new BridgeException(operation + "_rollback_readback_failed","The original state after rollback was not fully verified. Stop further writes.");
        return new { rangeMode = mode, ranges, stage, definitionCommit, assignmentCommit, circuitCommit, predicate, set,
            exactInTransaction, selected, error, definitionFailures = definitionFailure.Messages,
            assignmentFailures = assignmentFailure.Messages, circuitFailures = circuitFailure.Messages,
            rolledBack = true, originalStateVerified = true, saved = false, documentIdentity = identity, documentRevision = RevitCommandRouter.Revision(doc) };
    }


    private static object ProbePanelMatrix(Autodesk.Revit.UI.UIApplication app, JsonElement request, CancellationToken cancel)
    {
        if (request.EnumerateObject().Any(p => p.Name is not ("documentIdentity" or "expectedRevision" or "symbolId" or "generatedSymbolId" or "wallPanelId" or "lightId" or "rangeMode")) ||
            !JsonDefaults.Has(request,"documentIdentity") || !JsonDefaults.Has(request,"expectedRevision"))
            throw Invalid("Matrix requires exact document pins and explicit input IDs.");
        var ui = app.ActiveUIDocument ?? throw Invalid("No active project.");
        var doc = ui.Document;
        var identity = RevitCommandRouter.Identity(doc);
        DocumentReadPinRules.Validate(request,identity,RevitCommandRouter.Revision(doc));
        if (doc.IsFamilyDocument || doc.IsLinked || doc.IsReadOnly || doc.IsModifiable ||
            RevitCommandRouter.HasPendingPlans() || DocumentLifecycleService.LeaseActive ||
            DocumentLifecycleService.ExitPosted || DocumentLifecycleService.ShuttingDown)
            throw Invalid("Project is not safe for the bounded rollback-only matrix.");
        T Require<T>(string key) where T : Element
        {
            var id = JsonDefaults.Int64(request,key);
            if (id is not > 0 or > 9007199254740991 || doc.GetElement(new ElementId(id.Value)) is not T e)
                throw Invalid("Invalid exact matrix input " + key);
            return e;
        }
        var stock = Require<FamilySymbol>("symbolId");
        var generated = Require<FamilySymbol>("generatedSymbolId");
        var original = Require<FamilyInstance>("wallPanelId");
        var light = Require<FamilyInstance>("lightId");
        bool Uncircuitized() => light.MEPModel is { } m && m.GetElectricalSystems()?.Count == 0;
        if (stock.Category?.Id.Value != (long)BuiltInCategory.OST_ElectricalEquipment ||
            generated.Category?.Id.Value != (long)BuiltInCategory.OST_ElectricalEquipment ||
            ParametricFamilyGeneratorRules.IsGeneratedName(stock.Family.Name) ||
            !ParametricFamilyGeneratorRules.IsGeneratedName(generated.Family.Name) ||
            original.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString() != PanelMarker ||
            light.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString() != LightingUpgradeMarker ||
            original.HostFace is not Reference face || doc.GetElement(face.ElementId) is not RevitLinkInstance ||
            face.LinkedElementId == ElementId.InvalidElementId || original.Location is not LocationPoint position || !Uncircuitized())
            throw Invalid("Expected a stock symbol, generated symbol, unchanged exact linked seat and uncircuitized coordination light.");
        var point = position.Point;
        var stable = face.ConvertToStableRepresentation(doc);
        var originalTypeId = original.GetTypeId();
        var initialDefinitions = PanelDefinitionSignatures(doc);
        var initialWarnings = doc.GetWarnings().Count;
        var initiallyModified = doc.IsModified;
        var initialPath = doc.PathName;
        var initialView = ui.ActiveView.Id;
        var settings = ElectricalSetting.GetElectricalSettings(doc);
        double V(double value) => UnitUtils.ConvertFromInternalUnits(value,UnitTypeId.Volts);
        double Units(double value) => UnitUtils.ConvertToInternalUnits(value,UnitTypeId.Volts);
        object? Voltage(VoltageType? type) => type is null ? null : new { id = type.Id.Value, type.Name,
            actual = type.ActualValue, min = type.MinValue, max = type.MaxValue };
        object Distribution(DistributionSysType type) => new { id = type.Id.Value, type.Name,
            phase = type.ElectricalPhase.ToString(), configuration = type.ElectricalPhaseConfiguration.ToString(),
            wires = type.NumWires, lineToLine = Voltage(type.VoltageLineToLine), lineToGround = Voltage(type.VoltageLineToGround) };
        var existing = settings.DistributionSysTypes.Cast<DistributionSysType>().OrderBy(t=>t.Id.Value).ToArray();
        var distributionInventory = existing.Select(Distribution).ToArray();
        var voltageInventory = settings.VoltageTypes.Cast<VoltageType>().OrderBy(t=>t.Id.Value).Select(Voltage).ToArray();
        if (existing.Length > 100) throw Invalid("Existing definitions exceed the rollback matrix safety bound.");
        var trials = new List<object>();
        var trialIds = new List<ElementId>();
        var viableWye = new HashSet<ElementId>();
        var flags = new List<PanelProbeFailures>();
        object? comparison = null;
        object? winner = null;
        string? stopped = null;
        PanelProbeFailures Failure()
        {
            var f = new PanelProbeFailures();
            flags.Add(f);
            return f;
        }
        object ConnectorEvidence(FamilyInstance f)
        {
            object? Value(Connector c, BuiltInParameter p)
            {
                if (c.GetMEPConnectorInfo() is not MEPFamilyConnectorInfo i) return null;
                return i.GetConnectorParameterValue(new ElementId(p)) switch {
                    DoubleParameterValue d => V(d.Value), IntegerParameterValue n => n.Value, _ => null };
            }
            int? IntValue(BuiltInParameter p)
            {
                var x = f.get_Parameter(p);
                return x?.StorageType == StorageType.Integer ? x.AsInteger() : null;
            }
            return new {
                connectors = f.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().Where(c=>c.Domain == Domain.DomainElectrical)
                    .Select(c=>new { c.Id, domain = c.Domain.ToString(), electricalSystemType = c.ElectricalSystemType.ToString(),
                        voltage = Value(c,BuiltInParameter.RBS_ELEC_VOLTAGE),
                        poles = Value(c,BuiltInParameter.RBS_ELEC_NUMBER_OF_POLES) }).ToArray(),
                configuration = IntValue(BuiltInParameter.RBS_ELEC_PANEL_CONFIGURATION_PARAM),
                wires = IntValue(BuiltInParameter.RBS_ELEC_PANEL_NUMWIRES_PARAM),
                maxPoleBreakers = IntValue(BuiltInParameter.RBS_ELEC_MAX_POLE_BREAKERS)
            };
        }
        bool Exact(DistributionSysType t) =>
            t.ElectricalPhase == ElectricalPhase.ThreePhase &&
            t.ElectricalPhaseConfiguration == ElectricalPhaseConfiguration.Wye && t.NumWires == 4 &&
            t.VoltageLineToLine is { } ll && Math.Abs(ll.ActualValue-380) < .01 &&
            t.VoltageLineToGround is { } lg && Math.Abs(lg.ActualValue-220) < .01;
        using var outer = new TransactionGroup(doc,"RevitAuto rollback-only electrical matrix");
        if (outer.Start() != TransactionStatus.Started) throw Invalid("Could not start electrical matrix.");
        try
        {
            FamilyInstance stockPanel, generatedPanel;
            using (var tx = new Transaction(doc,"RevitAuto isolated electrical specimens"))
            {
                var failure = Failure();
                StartProbeTransaction(tx,failure);
                var symbol = (FamilySymbol)stock.Duplicate("RA_Probe_" + Guid.NewGuid().ToString("N"));
                trialIds.Add(symbol.Id);
                if (symbol.LookupParameter("极数")?.Set(3) != true ||
                    symbol.LookupParameter("配电盘电压")?.Set(Units(380)) != true)
                    throw Invalid("Stock type rejected its native 380 V/3-pole parameters.");
                symbol.Activate();
                if (!generated.IsActive) generated.Activate();
                doc.Regenerate();
                // Specimens are only electrical tests. Translate to empty space along the same
                // hosting plane so no coincident-instance warning masks the commit outcome.
                var along = original.GetTransform().BasisX;
                stockPanel = doc.Create.NewFamilyInstance(face,point + along * UnitsMm(75),XYZ.BasisZ,symbol);
                generatedPanel = doc.Create.NewFamilyInstance(face,point - along * UnitsMm(75),XYZ.BasisZ,generated);
                trialIds.Add(stockPanel.Id); trialIds.Add(generatedPanel.Id);
                doc.Regenerate();
                if (stockPanel.HostFace?.ConvertToStableRepresentation(doc) != stable ||
                    generatedPanel.HostFace?.ConvertToStableRepresentation(doc) != stable)
                    throw Invalid("Electrical specimen host changed.");
                comparison = new { stock = ConnectorEvidence(stockPanel), generated = ConnectorEvidence(generatedPanel), lamp = ConnectorEvidence(light) };
                if (tx.Commit() != TransactionStatus.Committed) throw Invalid("Specimen transaction refused.");
            }
            void TryCandidate(string row, DistributionSysType type, FamilyInstance panel, string specimen)
            {
                cancel.ThrowIfCancellationRequested();
                using var candidate = new TransactionGroup(doc,"RevitAuto electrical matrix candidate");
                if (candidate.Start()!=TransactionStatus.Started) throw Invalid("Could not start candidate rollback group.");
                var af = Failure(); var cf = Failure();
                bool? predicate = null, assigned = null, readback = null, reciprocal = null;
                string assignment = "not-run", circuit = "not-run";
                string? error = null;
                var exactDefinition = Exact(type);
                var fields = Distribution(type);
                try
                {
                    using (var t = new Transaction(doc,"RevitAuto electrical assignment candidate"))
                    {
                        StartProbeTransaction(t,af);
                        var equipment = panel.MEPModel as ElectricalEquipment ?? throw Invalid("Specimen is not native ElectricalEquipment.");
                        predicate = equipment.IsValidDistributionSystem(type);
                        var p = panel.get_Parameter(BuiltInParameter.RBS_FAMILY_CONTENT_DISTRIBUTION_SYSTEM);
                        assigned = p?.Set(type.Id);
                        assignment = t.Commit().ToString();
                    }
                    if (assignment == nameof(TransactionStatus.Committed))
                    {
                        readback = (panel.MEPModel as ElectricalEquipment)?.DistributionSystem?.Id == type.Id;
                        if (readback == true && specimen == "stock" && row == "A" &&
                            type.ElectricalPhase == ElectricalPhase.ThreePhase &&
                            type.ElectricalPhaseConfiguration == ElectricalPhaseConfiguration.Wye && type.NumWires == 4)
                            viableWye.Add(type.Id);
                        if (readback == true && exactDefinition)
                        {
                            ElementId circuitId;
                            using (var t = new Transaction(doc,"RevitAuto electrical circuit candidate"))
                            {
                                StartProbeTransaction(t,cf);
                                var s = ElectricalSystem.Create(doc,new List<ElementId>{light.Id},ElectricalSystemType.PowerCircuit);
                                circuitId = s.Id; trialIds.Add(circuitId);
                                s.SelectPanel(panel);
                                circuit = t.Commit().ToString();
                            }
                            if (circuit == nameof(TransactionStatus.Committed) && doc.GetElement(circuitId) is ElectricalSystem system)
                            {
                                reciprocal = system.BaseEquipment?.Id == panel.Id &&
                                    system.Elements.Cast<Element>().Any(e=>e.Id==light.Id) &&
                                    light.MEPModel!.GetElectricalSystems().Any(s=>s.Id==circuitId) &&
                                    (panel.MEPModel as ElectricalEquipment)?.GetAssignedElectricalSystems().Any(s=>s.Id==circuitId) == true &&
                                    doc.GetWarnings().Count == initialWarnings;
                                if (reciprocal == true && specimen == "generated")
                                    winner ??= new { row, definition = fields };
                            }
                        }
                    }
                }
                catch (Exception e) when (e is not (OperationCanceledException or Autodesk.Revit.Exceptions.RegenerationFailedException) &&
                    !af.Corruption && !cf.Corruption) { error = e.GetType().Name + ": " + e.Message; }
                finally
                {
                    if (candidate.RollBack()!=TransactionStatus.RolledBack) throw Invalid("Candidate rollback failed; stop.");
                }
                trials.Add(new { row, specimen, definition = fields, exactDefinition, predicate, assigned, assignment, readback,
                    circuit, reciprocal, error, assignmentFailures = af.Messages, circuitFailures = cf.Messages });
            }
            foreach (var d in existing)
            {
                TryCandidate("A",d,stockPanel,"stock");
                TryCandidate("A",d,generatedPanel,"generated");
            }
            if (winner is null)
            {
                VoltageType ll, lg;
                DistributionSysType b;
                using (var t = new Transaction(doc,"RevitAuto test voltage definitions"))
                {
                    StartProbeTransaction(t,Failure());
                    var token = Guid.NewGuid().ToString("N");
                    ll = settings.AddVoltageType("RA_Probe_380_"+token,380,342,418);
                    lg = settings.AddVoltageType("RA_Probe_220_"+token,220,198,242);
                    b = settings.AddDistributionSysType("RA_Probe_Wye_"+token,ElectricalPhase.ThreePhase,ElectricalPhaseConfiguration.Wye,4,ll,lg);
                    trialIds.AddRange(new[]{ll.Id,lg.Id,b.Id});
                    if (t.Commit() != TransactionStatus.Committed) throw Invalid("Wide tolerance definition refused.");
                }
                TryCandidate("B",b,stockPanel,"stock");
                TryCandidate("B",b,generatedPanel,"generated");
                if (winner is null)
                {
                    foreach (var id in viableWye.OrderBy(i=>i.Value))
                    {
                        DistributionSysType duplicate;
                        using (var t = new Transaction(doc,"RevitAuto copy proven Wye definition"))
                        {
                            StartProbeTransaction(t,Failure());
                            duplicate = (DistributionSysType)((DistributionSysType)doc.GetElement(id)).Duplicate("RA_Probe_Copy_"+Guid.NewGuid().ToString("N"));
                            trialIds.Add(duplicate.Id);
                            duplicate.VoltageLineToLine=ll;
                            duplicate.VoltageLineToGround=lg;
                            if (t.Commit() != TransactionStatus.Committed) throw Invalid("Duplicated definition refused.");
                        }
                        TryCandidate("C",duplicate,stockPanel,"stock");
                        TryCandidate("C",duplicate,generatedPanel,"generated");
                        if (winner is not null) break;
                    }
                }
            }
        }
        catch (Exception e) when (e is not (OperationCanceledException or Autodesk.Revit.Exceptions.RegenerationFailedException) &&
            !flags.Any(f=>f.Corruption)) { stopped = e.GetType().Name + ": " + e.Message; }
        finally
        {
            if (outer.RollBack()!=TransactionStatus.RolledBack) throw Invalid("Matrix rollback failed; stop.");
        }
        if (app.ActiveUIDocument?.Document is not { } active || !active.Equals(doc) ||
            doc.IsModified != initiallyModified || doc.PathName != initialPath || ui.ActiveView.Id != initialView ||
            doc.GetWarnings().Count != initialWarnings || original.GetTypeId() != originalTypeId ||
            original.HostFace?.ConvertToStableRepresentation(doc) != stable || !Uncircuitized() ||
            trialIds.Any(id=>doc.GetElement(id) is not null) ||
            !PanelDefinitionSignatures(doc).OrderBy(x=>x.Key).SequenceEqual(initialDefinitions.OrderBy(x=>x.Key)))
            throw Invalid("Matrix did not verify exact rollback; stop.");
        return new { voltageInventory, distributionInventory, comparison, trials, winner, stopped,
            failures = flags.SelectMany(f=>f.Messages).ToArray(), duplicableWyeCount = viableWye.Count,
            rolledBack = true, originalStateVerified = true, saved = false, documentIdentity = identity,
            documentRevision = RevitCommandRouter.Revision(doc) };
        double UnitsMm(double mm) => UnitUtils.ConvertToInternalUnits(mm,UnitTypeId.Millimeters);
    }


    private static void StartProbeTransaction(Transaction tx,PanelProbeFailures failures)
    {
        if (tx.Start() != TransactionStatus.Started) throw Invalid("Could not start the bounded probe transaction.");
        var options = tx.GetFailureHandlingOptions();
        options.SetFailuresPreprocessor(failures);
        options.SetClearAfterRollback(true);
        tx.SetFailureHandlingOptions(options);
    }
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
    private const string PanelMarker="RevitAuto_Coord_QuickDefault: wall_panel";
    private static bool Panel(JsonElement op) => JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS")==PanelMarker;
    private static DistributionSysType? PanelDistribution(Document doc,JsonElement op,bool execute,List<long> added)
    {
        var settings=ElectricalSetting.GetElectricalSettings(doc);
        var all=settings.DistributionSysTypes.Cast<DistributionSysType>().ToArray();
        var volts=settings.VoltageTypes.Cast<VoltageType>().ToArray();
        static bool V(VoltageType? t,double v)=>ParametricFamilyGeneratorRules.MatchesElectricalSettingVoltage(t?.ActualValue,v);
        var matches=all.Where(x=>x.NumWires==4 && x.ElectricalPhase==ElectricalPhase.ThreePhase && x.ElectricalPhaseConfiguration==ElectricalPhaseConfiguration.Wye && V(x.VoltageLineToLine,380)&&V(x.VoltageLineToGround,220)).ToArray();
        if(matches.Length==1)return matches[0];
        const string name="协调配电_380_220V_三相四线星形";
        if(matches.Length!=0 || JsonDefaults.Get(op,"createCoordinationPanelDistribution").ValueKind!=JsonValueKind.True || all.Any(x=>x.Name==name))
            throw new BridgeException("electrical_distribution_unresolved","Expected unique exact distribution without conflicting names.",new{matchingIds=matches.Select(x=>x.Id.Value)});
        VoltageType? Resolve(int v)
        {
            string label=$"协调电压_{v}V";
            var found=volts.Where(t=>V(t,v)).ToArray();
            if(found.Length>1||volts.Any(t=>t.Name==label&&!V(t,v)))throw Invalid("Conflicting voltage definition.");
            if(found.Length==1)return found[0];
            if(!execute)return null;
            double units=v;
            // Native range predicates can use strict endpoint comparisons; retain fixed nominal and admit only rounding noise.
            const double epsilon=.05;
            var t=settings.AddVoltageType(label,units,units-epsilon,units+epsilon);
            if(!V(t,v))throw Invalid("Voltage readback mismatch.");
            added.Add(t.Id.Value);return t;
        }
        var line=Resolve(380);var ground=Resolve(220);
        if(!execute)return null;
        var result=settings.AddDistributionSysType(name,ElectricalPhase.ThreePhase,ElectricalPhaseConfiguration.Wye,4,line!,ground!);
        added.Add(result.Id.Value);
        if(result.VoltageLineToLine.Id!=line!.Id||result.VoltageLineToGround.Id!=ground!.Id)throw Invalid("Distribution voltage reference mismatch.");
        return result;
    }
    internal static (long[] added, Action verify) PreparePanelDefinition(Document doc,JsonElement op)
    {
        if(!doc.IsModifiable || !Panel(op) || !JsonDefaults.Bool(op,"createCoordinationPanelDistribution")) throw Invalid("Exact opted-in panel settings preparation required.");
        var before=PanelDefinitionSignatures(doc); var added = new List<long>();
        var id=PanelDistribution(doc,op,true,added)?.Id ?? throw Invalid("Native distribution creation missing.");
        void Verify(){ var after=PanelDefinitionSignatures(doc); if(before.Any(x=>!after.TryGetValue(x.Key,out var v)||v!=x.Value)||!after.Keys.Except(before.Keys).ToHashSet().SetEquals(added)||PanelDistribution(doc,op,false,[])?.Id!=id) throw Invalid("Native distribution preparation changed existing definitions or reported unexpected IDs."); }
        Verify(); return (added.ToArray(),Verify);
    }
    private static Dictionary<long,string> PanelDefinitionSignatures(Document doc)
    {
        var e=ElectricalSetting.GetElectricalSettings(doc);
        return e.VoltageTypes.Cast<VoltageType>().Select(x=>(x.Id.Value,$"{x.Name}|{x.ActualValue:R}|{x.MinValue:R}|{x.MaxValue:R}"))
            .Concat(e.DistributionSysTypes.Cast<DistributionSysType>().Select(x=>(x.Id.Value,$"{x.Name}|{x.NumWires}|{x.ElectricalPhase}|{x.ElectricalPhaseConfiguration}|{x.VoltageLineToLine?.Id.Value}|{x.VoltageLineToGround?.Id.Value}"))).ToDictionary(x=>x.Item1,x=>x.Item2);
    }
    internal const string LightingUpgradeMarker="RevitAuto_Coord_QuickDefault: parking_light_power";
    internal static FamilyInstance ExactLightingInput(Document doc, FamilySymbol symbol, JsonElement op, XYZ point)
    {
        var oldId=new ElementId(JsonDefaults.Int64(op,"replaceElementId")??0);
        if(doc.GetElement(oldId) is not FamilyInstance old || old.Pinned || old.GroupId!=ElementId.InvalidElementId ||
            old.Location is not LocationPoint location || location.Point.DistanceTo(point)*Foot>0.1 ||
            old.LevelId.Value!=JsonDefaults.Int64(op,"levelId") ||
            old.Category?.Id.Value!=(long)BuiltInCategory.OST_LightingFixtures ||
            symbol.Category?.Id.Value!=(long)BuiltInCategory.OST_LightingFixtures ||
            old.Symbol.Family.FamilyPlacementType!=symbol.Family.FamilyPlacementType ||
            !ParametricFamilyGeneratorRules.IsGeneratedName(old.Symbol.Family.Name) ||
            !ParametricFamilyGeneratorRules.IsGeneratedName(symbol.Family.Name) ||
            old.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString() is not { } mark || !mark.StartsWith("RA-CAD-T8-",StringComparison.Ordinal) ||
            old.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().Any()==true ||
            old.MEPModel?.GetElectricalSystems()?.Any()==true || !old.IsValidType(symbol.Id))
            throw Invalid("Lighting swap requires the exact connectorless supported family instance, datum and replaceable native type.");
        return old;
    }

    internal static (FamilyInstance instance, Action verify) UpgradeLighting(Document doc,FamilySymbol symbol,JsonElement op,XYZ point)
    {
        var old=ExactLightingInput(doc,symbol,op,point);
        var id=old.Id;var uid=old.UniqueId;var before=old.GetTransform();
        var bounds=BodyBounds(old,Transform.Identity);
        var oldHost=old.Host?.Id;var oldFace=old.HostFace?.ConvertToStableRepresentation(doc);
        var changedId=old.ChangeTypeId(symbol.Id);
        if(changedId!=ElementId.InvalidElementId && changedId!=id)
            throw Invalid("Lighting swap attempted to change native element identity.");
        doc.Regenerate();
        var replaced=doc.GetElement(id) as FamilyInstance??throw Invalid("Lighting instance disappeared after type change.");
        var candidate=BodyBounds(replaced,Transform.Identity);
        var minDelta=bounds.min-candidate.min;var maxDelta=bounds.max-candidate.max;
        if(minDelta.DistanceTo(maxDelta)*Foot>.1 || Math.Abs(minDelta.X)*Foot>.1 ||
            Math.Abs(minDelta.Y)*Foot>.1 || Math.Abs(minDelta.Z)*Foot>50)
            throw new BridgeException("lighting_upgrade_envelope_mismatch","Lighting family body differs beyond a bounded vertical datum conversion.",new {beforeMinMm=AuditMm(bounds.min),beforeMaxMm=AuditMm(bounds.max),afterMinMm=AuditMm(candidate.min),afterMaxMm=AuditMm(candidate.max)});
        var delta=new XYZ(0,0,minDelta.Z);
        if(delta.GetLength()*Foot>.05) ElementTransformUtils.MoveElement(doc,id,delta);
        doc.Regenerate();
        void Verify()
        {
            if(doc.GetElement(id) is not FamilyInstance after || after.UniqueId!=uid || after.Symbol.Id!=symbol.Id ||
                after.Host?.Id!=oldHost || after.HostFace?.ConvertToStableRepresentation(doc)!=oldFace)
                throw Invalid("Lighting swap changed source identity or host.");
            var t=after.GetTransform();var afterBounds=BodyBounds(after,Transform.Identity);
            var ports=after.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().ToArray()??[];
            if(t.Origin.DistanceTo(before.Origin+delta)*Foot>0.1 || t.BasisX.DotProduct(before.BasisX)<.999999 ||
                t.BasisY.DotProduct(before.BasisY)<.999999 || t.BasisZ.DotProduct(before.BasisZ)<.999999 ||
                afterBounds.min.DistanceTo(bounds.min)*Foot>.1 || afterBounds.max.DistanceTo(bounds.max)*Foot>.1 ||
                ports.Length!=1 || ports[0].Domain!=Domain.DomainElectrical)
                throw Invalid("Lighting swap changed axis, physical envelope or failed exact electrical port verification.");
        }
        Verify();
        return (old,Verify);
    }
    private const string HydrantMarker="RevitAuto_Coord_QuickDefault: wall_hydrant";
    private static FamilyInstance ResolveReplacement(Document doc, FamilySymbol symbol, JsonElement op, XYZ point, Seat seat)
    {
        var panel=Panel(op);
        if(panel) _=PanelDistribution(doc,op,false,[]);
        var id=new ElementId(JsonDefaults.Int64(op,"replaceElementId")??0);
        if(doc.GetElement(id) is not FamilyInstance old || old.Pinned || old.GroupId!=ElementId.InvalidElementId ||
            old.Location is not LocationPoint location || location.Point.DistanceTo(point)*Foot>0.1 ||
            (old.LevelId!=ElementId.InvalidElementId && old.LevelId.Value!=JsonDefaults.Int64(op,"levelId")) ||
            old.get_Parameter(BuiltInParameter.ALL_MODEL_INSTANCE_COMMENTS)?.AsString()!=(panel?PanelMarker:HydrantMarker) ||
            !ParametricFamilyGeneratorRules.IsGeneratedName(old.Symbol.Family.Name) ||
            old.Symbol.LookupParameter("CoordinationMountDatum")?.AsString()!="wall_back_bottom" ||

            symbol.Family.FamilyPlacementType!=FamilyPlacementType.WorkPlaneBased ||
            !ParametricFamilyGeneratorRules.IsGeneratedName(symbol.Family.Name) ||
            symbol.LookupParameter("CoordinationMountDatum")?.AsString()!="wall_back_bottom" ||
            symbol.Category?.Id.Value!=(long)(panel?BuiltInCategory.OST_ElectricalEquipment:BuiltInCategory.OST_PlumbingFixtures) ||
            old.HostFace is not Reference oldFace || oldFace.ElementId!=seat.Reference.ElementId ||
            oldFace.LinkedElementId!=seat.Reference.LinkedElementId ||
            !SameLinkedFace(doc,oldFace,seat))
            throw Invalid("Replacement requires the exact same pose and linked face of a connectorless generated coordination hydrant.");
        var oldTransform=old.GetTransform();
        var oldPorts=old.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().ToArray()??[];
        if(panel && (old.Category?.Id.Value!=(long)BuiltInCategory.OST_GenericModel || oldPorts.Length!=0))
            throw Invalid("Panel replacement requires the exact connectorless Generic Model envelope.");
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
            if(Panel(op))
            {
                var beforeDefinitions=PanelDefinitionSignatures(d); var introduced=new List<long>(); var distribution=PanelDistribution(d,op,true,introduced)!;
                var parameter=result.instance.get_Parameter(BuiltInParameter.RBS_FAMILY_CONTENT_DISTRIBUTION_SYSTEM)
                    ?? throw Invalid("Native panel has no Distribution System parameter.");
                d.Regenerate();
                if(result.instance.MEPModel is not ElectricalEquipment equipment || parameter.StorageType!=StorageType.ElementId)
                    throw Invalid("The target is not native electrical equipment with a distribution reference.");
                var predicateBefore=equipment.IsValidDistributionSystem(distribution);
                if (!predicateBefore) throw Invalid("Native equipment rejects the exact coordination distribution type.");
                // Some panel families expose the native distribution selector before the equipment
                // wrapper can resolve it. Never accept a Set result alone: both APIs must agree.
                if(parameter.AsElementId()!=distribution.Id &&
                    (parameter.IsReadOnly || !parameter.Set(distribution.Id)))
                    throw Invalid("Native panel distribution selector rejected the exact target.");
                d.Regenerate();
                void VerifyPanel(){ var afterDefinitions=PanelDefinitionSignatures(d); if(beforeDefinitions.Any(x=>!afterDefinitions.TryGetValue(x.Key,out var v)||v!=x.Value)||!afterDefinitions.Keys.Except(beforeDefinitions.Keys).ToHashSet().SetEquals(introduced)||PanelDistribution(d,op,false,[])?.Id!=distribution.Id) throw Invalid("Electrical definitions changed unexpectedly.");
                    result.verify();
                    var body=BodyBounds(result.instance,result.instance.GetTransform().Inverse);
                    var connectors=result.instance.MEPModel?.ConnectorManager?.Connectors.Cast<Connector>().ToArray()??[];
                    if(d.GetElement(oldId)!=null || result.instance.LevelId!=nativeLevel || bounds.min.DistanceTo(body.min)*Foot>0.1 ||
                        bounds.max.DistanceTo(body.max)*Foot>0.1 || parameter.AsElementId()!=distribution.Id || equipment.DistributionSystem?.Id!=distribution.Id ||
                        connectors.Length!=1 || connectors[0].Domain!=Domain.DomainElectrical)
                        throw Invalid("Panel replacement did not retain envelope/host or exact electrical distribution/port.");
                }
                VerifyPanel();
                return(result.instance,VerifyPanel,new {replacedElementId=oldId.Value,distributionSystemId=distribution.Id.Value,createdElectricalDefinitionIds=introduced.ToArray(),
                    sameLinkedFace=true,exactOnlyDeleteVerified=true,nativeReadbackVerified=true,distributionPredicateBefore=predicateBefore},oldId.Value);
            }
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

    private static object AuditMm(XYZ p)=>new {x=p.X*Foot,y=p.Y*Foot,z=p.Z*Foot};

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
