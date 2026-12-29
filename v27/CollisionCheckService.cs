using System.Diagnostics;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

// In-memory geometry only. The service never opens a transaction, changes the view, or saves.
internal static partial class CollisionCheckService
{
    private static readonly Dictionary<string, BuiltInCategory> NativeCategories = new(StringComparer.Ordinal)
    {
        ["OST_CableTray"] = BuiltInCategory.OST_CableTray,
        ["OST_CableTrayFitting"] = BuiltInCategory.OST_CableTrayFitting,
        ["OST_DuctTerminal"] = BuiltInCategory.OST_DuctTerminal,
        ["OST_Sprinklers"] = BuiltInCategory.OST_Sprinklers,
        ["OST_DuctAccessory"] = BuiltInCategory.OST_DuctAccessory,
        ["OST_PipeAccessory"] = BuiltInCategory.OST_PipeAccessory,
        ["OST_PlumbingFixtures"] = BuiltInCategory.OST_PlumbingFixtures,
        ["OST_MechanicalEquipment"] = BuiltInCategory.OST_MechanicalEquipment,
        ["OST_PipeCurves"] = BuiltInCategory.OST_PipeCurves,
        ["OST_PipeFitting"] = BuiltInCategory.OST_PipeFitting,
        ["OST_DuctCurves"] = BuiltInCategory.OST_DuctCurves,
        ["OST_DuctFitting"] = BuiltInCategory.OST_DuctFitting,
        ["OST_PipeInsulations"] = BuiltInCategory.OST_PipeInsulations,
        ["OST_DuctInsulations"] = BuiltInCategory.OST_DuctInsulations,
        ["OST_Walls"] = BuiltInCategory.OST_Walls,
        ["OST_Floors"] = BuiltInCategory.OST_Floors,
        ["OST_StructuralColumns"] = BuiltInCategory.OST_StructuralColumns,
        ["OST_StructuralFraming"] = BuiltInCategory.OST_StructuralFraming,
        ["OST_StructuralFoundation"] = BuiltInCategory.OST_StructuralFoundation,
        ["OST_Columns"] = BuiltInCategory.OST_Columns,
        ["OST_Ceilings"] = BuiltInCategory.OST_Ceilings,
        ["OST_Roofs"] = BuiltInCategory.OST_Roofs,
        ["OST_GenericModel"] = BuiltInCategory.OST_GenericModel,
        ["OST_StructConnections"] = BuiltInCategory.OST_StructConnections
    };
    private const int MaxInventoryElements = 20000;
    private const int MaxUnknownBounds = 100;
    private const int MaxGeometryObjects = 4096;
    private const int MaxTargetCandidatePairs = 5000;
    private const int MaxClearanceFeaturesPerSolid = 256;
    private const int MaxClearanceFeatureChecks = 500000;
    private sealed record NativeSolid(Solid Solid, CollisionBounds Bounds);
    private sealed class GeometrySnapshot : IDisposable
    {
        public List<NativeSolid> Solids { get; } = [];
        public bool Complete => Error is null && Solids.Count > 0;
        public string? Error { get; set; }
        public int ObjectCount { get; set; }
        public void Dispose() { foreach (var solid in Solids) solid.Solid.Dispose(); }
    }
    private sealed record Pair(Element Target, Element Candidate, long? LinkInstanceId = null)
    {
        public (long Link, long Element) Key => (LinkInstanceId ?? 0, Candidate.Id.Value);
    }

    internal static void RequireNoLinkedHostPenetration(FamilyInstance instance, RevitLinkInstance link, Element floor)
    {
        var clock = Stopwatch.StartNew();
        using var target = ReadGeometry(instance, clock, CancellationToken.None);
        using var host = ReadGeometry(floor, clock, CancellationToken.None, link.GetTotalTransform());
        if (!target.Complete || !host.Complete || (long)target.Solids.Count * host.Solids.Count > 128)
            throw new BridgeException("linked_host_collision_unknown", "Linked host solid evidence is unavailable or exceeds the bounded pair count; roll back.");
        foreach (var first in target.Solids)
        foreach (var second in host.Solids)
        {
            CheckBudget(clock, CancellationToken.None);
            try
            {
                using var intersection = BooleanOperationsUtils.ExecuteBooleanOperation(first.Solid, second.Solid, BooleanOperationsType.Intersect);
                // Match the collision audit at 0.1 mm: the native minimum reportable volume is 1 mm³.
                var volume = UnitUtils.ConvertFromInternalUnits(Math.Abs(intersection.Volume), UnitTypeId.CubicMillimeters);
                if (!double.IsFinite(volume)) throw new BridgeException("linked_host_collision_unknown", "Linked host intersection volume is non-finite; roll back.");
                if (volume > 1) throw new BridgeException("linked_host_penetration", $"Hosted family penetrates linked floor {floor.Id.Value} ({volume:G8} mm³); roll back. Use a verified surface-mounted family.");
            }
            catch (Autodesk.Revit.Exceptions.InvalidOperationException ex)
            {
                throw new BridgeException("linked_host_collision_unknown", $"Native linked host intersection could not be certified; roll back. {ex.Message}");
            }
        }
    }

    internal static object ProbeLinkedVertical(Document doc, JsonElement request, CancellationToken cancellation)
    {
        var linkId = JsonDefaults.Int64(request, "linkInstanceId") ?? 0;
        var ids = JsonDefaults.Array(request, "linkedElementIds")
            .Select(x => x.ValueKind == JsonValueKind.Number && x.TryGetInt64(out var id) ? id : 0).ToArray();
        var low = PlanRules.Number(request, "minZMm");
        var high = PlanRules.Number(request, "maxZMm");
        var x = PlanRules.Number(request, "xMm");
        var y = PlanRules.Number(request, "yMm");
        if (linkId <= 0 || linkId > 9007199254740991 || ids.Length is < 1 or > 20 ||
            ids.Any(id => id <= 0 || id > 9007199254740991) || ids.Distinct().Count() != ids.Length ||
            high-low is < 50 or > 30000 || new[]{x,y,low,high}.Any(v=>Math.Abs(v)>10000000) ||
            DocPinInvalid() || doc.GetElement(new ElementId(linkId)) is not RevitLinkInstance link ||
            link.GetLinkDocument() is not Document linked || !linked.IsValidObject)
            throw new BridgeException("invalid_linked_vertical_probe", "Use an active pinned project, loaded link, 1..20 existing candidate IDs and bounded vertical ray.");
        bool DocPinInvalid() => JsonDefaults.String(request, "documentIdentity") != RevitCommandRouter.Identity(doc)
            || JsonDefaults.Int64(request, "expectedRevision") != RevitCommandRouter.Revision(doc);
        double Feet(double mm) => UnitUtils.ConvertToInternalUnits(mm,UnitTypeId.Millimeters);
        double Millimetres(double ft) => UnitUtils.ConvertFromInternalUnits(ft,UnitTypeId.Millimeters);
        using var line = Line.CreateBound(new XYZ(Feet(x),Feet(y),Feet(low)),new XYZ(Feet(x),Feet(y),Feet(high)));
        using var options = new SolidCurveIntersectionOptions { ResultType = SolidCurveIntersectionMode.CurveSegmentsInside };
        var clock = Stopwatch.StartNew();
        var records = new List<object>();
        var typedRecords = new List<LinkedVerticalProbeRules.VerticalProbeRecord>();
        foreach (var id in ids)
        {
            CheckBudget(clock,cancellation);
            if (linked.GetElement(new ElementId(id)) is not Element element || element is ElementType)
                throw new BridgeException("invalid_linked_vertical_probe", $"Candidate {id} is not an existing instance in the link.");
            using var read = ReadGeometry(element,clock,cancellation,link.GetTotalTransform());
            var spans = new List<double[]>();
            var status = read.Complete ? "known" : "unknown";
            var reason = read.Error;
            foreach (var solid in read.Solids.Take(128))
            {
                CheckBudget(clock,cancellation);
                try
                {
                    using var cut = solid.Solid.IntersectWithCurve(line,options);
                    for (var j=0;j<cut.SegmentCount;j++)
                    {
                        if (spans.Count>=128) { status="unknown";reason="segment_budget";break; }
                        using var segment = cut.GetCurveSegment(j);
                        var a = Millimetres(segment.GetEndPoint(0).Z);
                        var b = Millimetres(segment.GetEndPoint(1).Z);
                        spans.Add([Math.Min(a,b),Math.Max(a,b)]);
                    }
                }
                catch (Autodesk.Revit.Exceptions.InvalidOperationException)
                { status="unknown";reason="native_solid_ray_unavailable"; }
            }
            if (read.Solids.Count>128) { status="unknown";reason="solid_budget"; }
            var orderedSpans = spans.OrderBy(s => s[0]).ToArray();
            var builtInCat = element.Category is Category c ? ((BuiltInCategory)c.Id.Value).ToString() : null;
            typedRecords.Add(new(id, builtInCat, element.Category?.Name, status, reason, orderedSpans));
            records.Add(new{linkedElementId=id,builtInCategory=builtInCat,category=element.Category?.Name,name=element.Name,status,reason,zSpansMm=orderedSpans});
        }
        var summary = LinkedVerticalProbeRules.Summarize(typedRecords);
        return NativeReadSnapshot.Freeze(new{readOnly=true,coverage="explicit candidates only",linkInstanceId=linkId,xMm=x,yMm=y,minZMm=low,maxZMm=high,summary,records});
    }

    public static object Check(UIApplication app, JsonElement parameters, CancellationToken cancellation)
        => CheckCore(app, CollisionCheckRules.Parse(parameters), cancellation);

    private static object CheckCore(UIApplication app, CollisionCheckInput input, CancellationToken cancellation, bool linkedOnly = false)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var identity = RevitCommandRouter.Identity(doc);
        var revision = RevitCommandRouter.Revision(doc);
        if (identity != input.DocumentIdentity) throw new BridgeException("document_changed", "Read the active document before collision inspection.");
        if (input.ExpectedRevision is long expected && expected != revision) throw new BridgeException("document_revision_changed", "The project changed before collision inspection.");
        if (doc.IsFamilyDocument) throw new BridgeException("project_required", "Collision inspection requires a project document.");
        var wasModified = doc.IsModified;
        var viewId = app.ActiveUIDocument.ActiveView.Id;
        var selection = app.ActiveUIDocument.Selection.GetElementIds().Select(id => id.Value).Order().ToArray();
        var targets = input.TargetElementIds.Select(id => ModelElement(doc, id)).ToArray();
        foreach (var id in input.ExcludeElementIds) ModelElement(doc, id);
        var excluded = input.TargetElementIds.Concat(input.ExcludeElementIds).ToHashSet();
        var clock = Stopwatch.StartNew();
        var unknown = new List<object>();
        var contactAnalysisRemaining = 24;
        var collisions = new List<object>();
        var clearanceViolations = new List<object>();
        var clearanceMeasurements = new List<object>();
        var boxes = new Dictionary<long, CollisionBounds>();
        var snapshots = new Dictionary<(long Link, long Element), GeometrySnapshot>();
        var categories = input.CandidateCategories.Select(name => NativeCategories.TryGetValue(name,out var native) ? native : Enum.Parse<BuiltInCategory>(name)).ToArray();
        using var categoryFilter = new ElementMulticategoryFilter(categories);
        var missingBoundsCount = 0;
        var inventoryCount = 0;
        var inventoryTruncated = false;
        var linkedInventoryCount = 0;
        var linkedMissingBoundsCount = 0;
        var linkedInventoryTruncated = false;
        var linkedPairCollectionTruncated = false;
        var inventorySeen = new HashSet<long>();
        var pairs = new List<Pair>();
        try
        {
            foreach (var target in targets)
            {
                CheckBudget(clock, cancellation);
                var bounds = ReadBounds(target);
                if (bounds is null) unknown.Add(Unknown(target.Id.Value, null, "target", "bounding-box-unavailable"));
                else boxes[target.Id.Value] = bounds;
                var snapshot = ReadGeometry(target, clock, cancellation);
                snapshots[(0,target.Id.Value)] = snapshot;
                if (!snapshot.Complete) unknown.Add(Unknown(target.Id.Value, null, "target", snapshot.Error ?? "no-solid-geometry"));
            }
            // Bounds-only inventory: locate unsupported envelopes instead of silently claiming completeness.
            // No geometry is read for spatially distant elements. Cap and disclose this broad-stage work.
            if (!linkedOnly)
            using (var inventory = new FilteredElementCollector(doc).WherePasses(categoryFilter).WhereElementIsNotElementType())
            {
                foreach (var element in inventory)
                {
                    CheckBudget(clock, cancellation);
                    if (excluded.Contains(element.Id.Value) || element.ViewSpecific) continue;
                    if (++inventoryCount > MaxInventoryElements) { inventoryTruncated = true; break; }
                    inventorySeen.Add(element.Id.Value);
                    var bounds = ReadBounds(element);
                    if (bounds is null)
                    {
                        missingBoundsCount++;
                        if (missingBoundsCount <= MaxUnknownBounds)
                            unknown.Add(Unknown(null, element.Id.Value, "candidate", "bounding-box-unavailable; proximity-unknown"));
                    }
                    else boxes[element.Id.Value] = bounds;
                }
            }
            if (!linkedOnly)
            foreach (var target in targets)
            {
                CheckBudget(clock, cancellation);
                if (!boxes.TryGetValue(target.Id.Value, out var targetBox)) continue;
                var expand = input.ClearanceMm + input.ToleranceMm;
                using var outline = new Outline(ToXyz(targetBox.MinX - expand, targetBox.MinY - expand, targetBox.MinZ - expand),
                    ToXyz(targetBox.MaxX + expand, targetBox.MaxY + expand, targetBox.MaxZ + expand));
                using var boundsFilter = new BoundingBoxIntersectsFilter(outline);
                using var collector = new FilteredElementCollector(doc).WherePasses(categoryFilter).WherePasses(boundsFilter).WhereElementIsNotElementType();
                foreach (var candidate in collector)
                {
                    CheckBudget(clock, cancellation);
                    if (excluded.Contains(candidate.Id.Value) || candidate.ViewSpecific) continue;
                    if (!boxes.TryGetValue(candidate.Id.Value, out var candidateBox))
                    {
                        // Unvisited entries beyond the inventory cap are not silently scanned or cleared.
                        if (!inventorySeen.Contains(candidate.Id.Value)) inventoryTruncated = true;
                        continue;
                    }
                    if (!targetBox.Intersects(candidateBox, expand)) continue;
                    // Never suppress an insulation collision with neighboring geometry or a linked element.
                    if ((target is InsulationLiningBase shell &&
                         (shell is Autodesk.Revit.DB.Plumbing.PipeInsulation or Autodesk.Revit.DB.Mechanical.DuctInsulation) && shell.HostElementId==candidate.Id) ||
                        (candidate is InsulationLiningBase liner &&
                         (liner is Autodesk.Revit.DB.Plumbing.PipeInsulation or Autodesk.Revit.DB.Mechanical.DuctInsulation) && liner.HostElementId==target.Id)) continue;
                    pairs.Add(new(target, candidate));
                }
            }
            foreach (var requested in input.LinkedCandidates)
            {
                CheckBudget(clock, cancellation);
                var link = doc.GetElement(new ElementId(requested.LinkInstanceId)) as RevitLinkInstance;
                using var transform = link?.GetTotalTransform();
                var element = link?.GetLinkDocument()?.GetElement(new ElementId(requested.LinkedElementId));
                if (element is null || element is ElementType || element.ViewSpecific || transform is null)
                {
                    unknown.Add(new { linkInstanceId = requested.LinkInstanceId, candidateElementId = requested.LinkedElementId,
                        scope = "linked-candidate", reason = "link-not-loaded-or-linked-instance-unavailable" });
                    continue;
                }
                var bounds = ReadBounds(element, transform);
                if (bounds is null)
                {
                    unknown.Add(new { linkInstanceId = requested.LinkInstanceId, candidateElementId = requested.LinkedElementId,
                        scope = "linked-candidate", reason = "linked-bounding-box-unavailable" });
                    continue;
                }
                foreach (var target in targets)
                    if (boxes.TryGetValue(target.Id.Value, out var targetBox) && targetBox.Intersects(bounds,input.ClearanceMm + input.ToleranceMm))
                        pairs.Add(new(target,element, requested.LinkInstanceId));
            }
            if (input.LinkInstanceId is long batchLinkId)
            {
                CheckBudget(clock, cancellation);
                var link = doc.GetElement(new ElementId(batchLinkId)) as RevitLinkInstance;
                var linkedDoc = link?.GetLinkDocument();
                using var transform = link?.GetTotalTransform();
                if (linkedDoc is null || transform is null)
                    unknown.Add(Unknown(null, null, "linked-batch", "link-not-loaded-or-linked-instance-unavailable", linkInstanceId: batchLinkId));
                else
                {
                    var explicitIds = input.LinkedCandidates.Where(row => row.LinkInstanceId == batchLinkId)
                        .Select(row => row.LinkedElementId).ToHashSet();
                    using var inventory = new FilteredElementCollector(linkedDoc).WherePasses(categoryFilter).WhereElementIsNotElementType();
                    var linkedPairs = 0;
                    foreach (var element in inventory)
                    {
                        CheckBudget(clock, cancellation);
                        if (element.ViewSpecific || explicitIds.Contains(element.Id.Value)) continue;
                        if (linkedInventoryCount == MaxInventoryElements) { linkedInventoryTruncated = true; break; }
                        linkedInventoryCount++;
                        var bounds = ReadBounds(element, transform);
                        if (bounds is null)
                        {
                            linkedMissingBoundsCount++;
                            if (linkedMissingBoundsCount <= MaxUnknownBounds)
                                unknown.Add(Unknown(null, element.Id.Value, "linked-batch", "linked-bounding-box-unavailable; proximity-unknown", linkInstanceId: batchLinkId));
                            continue;
                        }
                        foreach (var target in targets)
                            if (boxes.TryGetValue(target.Id.Value, out var targetBox) && targetBox.Intersects(bounds, input.ClearanceMm + input.ToleranceMm))
                            {
                                if (linkedPairs == MaxTargetCandidatePairs) { linkedPairCollectionTruncated = true; break; }
                                linkedPairs++;
                                pairs.Add(new(target, element, batchLinkId));
                            }
                        if (linkedPairCollectionTruncated) break;
                    }
                }
            }
            var allCandidates = pairs.Select(pair => pair.Key).Distinct().OrderBy(key => key.Link).ThenBy(key => key.Element).ToArray();
            var selectedCandidates = allCandidates.Take(input.MaxCandidates).ToHashSet();
            var selectedPairs = pairs.Where(pair => selectedCandidates.Contains(pair.Key))
                .OrderBy(pair => pair.Target.Id.Value).ThenBy(pair => pair.Key.Link).ThenBy(pair => pair.Key.Element).ToArray();
            var pairTruncated = selectedPairs.Length > MaxTargetCandidatePairs;
            var pairsToScan = selectedPairs.Take(MaxTargetCandidatePairs).ToArray();
            var workTruncated = false;
            var solidPairCount = 0;
            var clearanceSolidPairCount = 0;
            var clearanceFeatureCheckCount = 0;
            var scannedPairCount = 0;
            var clearedPairCount = 0;
            foreach (var pair in pairsToScan)
            {
                if (scannedPairCount % 16 == 0) ConnectionStatus.ReportCollisionProgress(scannedPairCount, pairsToScan.Length);
                CheckBudget(clock, cancellation);
                if (!snapshots.TryGetValue(pair.Key, out var candidateGeometry))
                {
                    using var transform = pair.LinkInstanceId is long linkId
                        ? ((RevitLinkInstance)doc.GetElement(new ElementId(linkId))).GetTotalTransform() : null;
                    candidateGeometry = ReadGeometry(pair.Candidate, clock, cancellation, transform);
                    snapshots[pair.Key] = candidateGeometry;
                }
                var targetGeometry = snapshots[(0,pair.Target.Id.Value)];
                scannedPairCount++;
                if (!targetGeometry.Complete || !candidateGeometry.Complete)
                {
                    unknown.Add(Unknown(pair.Target.Id.Value, pair.Candidate.Id.Value, "pair",
                        targetGeometry.Error ?? candidateGeometry.Error ?? "no-solid-geometry", linkInstanceId: pair.LinkInstanceId));
                    continue;
                }
                var maxVolume = 0d;
                XYZ? collisionPoint = null;
                var booleanComplete = true;
                string? booleanError = null;
                CollisionBooleanFailureDetails? booleanDetails = null;
                var failedSolidPairs = 0;
                var contactEvidence = new List<object>();
                for (var targetSolidIndex = 0; targetSolidIndex < targetGeometry.Solids.Count; targetSolidIndex++)
                {
                    var first = targetGeometry.Solids[targetSolidIndex];
                    for (var candidateSolidIndex = 0; candidateSolidIndex < candidateGeometry.Solids.Count; candidateSolidIndex++)
                    {
                        var second = candidateGeometry.Solids[candidateSolidIndex];
                        CheckBudget(clock, cancellation);
                        if (!first.Bounds.Intersects(second.Bounds)) continue;
                        if (++solidPairCount > CollisionCheckRules.MaxSolidPairs)
                        {
                            booleanComplete = false; booleanError = "solid-pair-limit"; workTruncated = true; break;
                        }
                        try
                        {
                            using var intersection = BooleanOperationsUtils.ExecuteBooleanOperation(first.Solid, second.Solid, BooleanOperationsType.Intersect);
                            if (intersection is null) throw new InvalidOperationException("No intersection geometry returned.");
                            var volume = intersection.Volume * Math.Pow(304.8, 3);
                            if (!double.IsFinite(volume) || volume < 0) throw new InvalidOperationException("Nonfinite or negative intersection volume.");
                            if (volume > maxVolume)
                            {
                                maxVolume = volume;
                                try { var point = intersection.ComputeCentroid(); if (Finite(point)) collisionPoint = point; } catch { }
                            }
                        }
                        catch (Exception error) when (error is not OperationCanceledException)
                        {
                            booleanComplete = false;
                            booleanError = "boolean-intersection-unavailable:" + error.GetType().Name;
                            booleanDetails ??= CollisionBooleanDiagnostics.Capture(error, targetSolidIndex, candidateSolidIndex,
                                targetGeometry.Solids.Count, candidateGeometry.Solids.Count, first.Bounds, second.Bounds);
                            failedSolidPairs++;
                            if (contactAnalysisRemaining > 0)
                            {
                                contactAnalysisRemaining--;
                                var witness = TryPlanarContact(first.Solid, second.Solid, () => CheckBudget(clock, cancellation));
                                if (witness is not null) contactEvidence.Add(new { targetSolidIndex, candidateSolidIndex, witness });
                            }
                            // Do not stop: a subsequent solid pair can have a known hard clash.
                        }
                    }
                    if (workTruncated) break;
                }
                var state = CollisionCheckRules.Classify(true, booleanComplete, maxVolume, input.ToleranceMm, input.ClearanceMm);
                var pairInfo = new { target = Describe(pair.Target, targetGeometry, true), candidate = Describe(pair.Candidate, candidateGeometry, pair.LinkInstanceId is null) };
                switch (state)
                {
                    case CollisionPairState.Collision:
                        collisions.Add(new { targetElementId = pair.Target.Id.Value, candidateElementId = pair.Candidate.Id.Value, linkInstanceId = pair.LinkInstanceId,
                            classification = "hard_clash", evidence = "exact-solid-intersection", intersectionVolumeMm3 = maxVolume,
                            intersectionVolumeAggregation = "maximum-solid-pair-not-union", minimumVolumeMm3 = CollisionCheckRules.VolumeThreshold(input.ToleranceMm),
                            point = collisionPoint is null ? null : Point(collisionPoint), pointEvidence = "approximate-intersection-centroid",
                            targetGeometryStatus = "complete", candidateGeometryStatus = "complete", elements = pairInfo });
                        break;
                    case CollisionPairState.ClearanceCandidate:
                    {
                        if (maxVolume > 0)
                        {
                            unknown.Add(Unknown(pair.Target.Id.Value, pair.Candidate.Id.Value, "clearance", "positive-intersection-below-hard-clash-volume-threshold", linkInstanceId: pair.LinkInstanceId));
                            break;
                        }
                        ClearanceWitness? minimum = null;
                        var unmeasuredLowerBound = double.PositiveInfinity;
                        object? clearanceDiagnostic = null;
                        foreach (var first in targetGeometry.Solids)
                        {
                            foreach (var second in candidateGeometry.Solids)
                            {
                                CheckBudget(clock, cancellation);
                                var lower = ExactClearanceRules.BoundsLowerBound(first.Bounds, second.Bounds);
                                // Never publish the bounds distance. It only rules out a smaller violation.
                                if (lower > Math.Min(input.ClearanceMm, minimum?.Distance ?? double.PositiveInfinity) + 1e-6) continue;
                                if (clearanceSolidPairCount >= CollisionCheckRules.MaxSolidPairs
                                    || clearanceFeatureCheckCount >= MaxClearanceFeatureChecks)
                                {
                                    workTruncated = true;
                                    break;
                                }
                                clearanceSolidPairCount++;
                                ClearanceWitness? measurement;
                                object? diagnostic = null;
                                try
                                {
                                    measurement = MeasureCertifiedSolids(first.Solid, second.Solid,
                                        () => CheckBudget(clock, cancellation), ref clearanceFeatureCheckCount, out diagnostic);
                                }
                                catch (Exception error) when (error is not OperationCanceledException and not BridgeException)
                                {
                                    measurement = null;
                                    diagnostic = new { reason = "native-clearance-measure-error:" + error.GetType().Name };
                                }
                                if (measurement is null && lower < unmeasuredLowerBound)
                                {
                                    unmeasuredLowerBound = lower;
                                    clearanceDiagnostic = diagnostic;
                                }
                                else if (measurement is not null && (minimum is null || measurement.Value.DistanceSquared < minimum.Value.DistanceSquared))
                                    minimum = measurement;
                            }
                            if (workTruncated) break;
                        }
                        var certifiedLimit = Math.Min(input.ClearanceMm, minimum?.Distance ?? double.PositiveInfinity);
                        workTruncated |= clearanceFeatureCheckCount >= MaxClearanceFeatureChecks;
                        if (workTruncated || unmeasuredLowerBound <= certifiedLimit + 1e-6)
                        {
                            unknown.Add(Unknown(pair.Target.Id.Value, pair.Candidate.Id.Value, "clearance",
                                workTruncated ? "clearance-work-limit" : "exact-clearance-unsupported-or-unavailable-solid", linkInstanceId: pair.LinkInstanceId, clearanceDiagnostic: clearanceDiagnostic));
                            break;
                        }
                        if (minimum is { } witness && witness.Distance <= input.ClearanceMm)
                        {
                            // Boundary equality is compliant; no tolerance padding is used to suppress a violation.
                            var violation = witness.Distance < input.ClearanceMm;
                            var result = new { targetElementId = pair.Target.Id.Value, candidateElementId = pair.Candidate.Id.Value,
                                linkInstanceId = pair.LinkInstanceId, classification = violation ? "clearance_violation" : "clear",
                                evidence = "exact-native-solid-feature-distance", clearanceMm = input.ClearanceMm,
                                minimumDistanceMm = witness.Distance, nearestTargetPoint = Point(witness.Target), nearestCandidatePoint = Point(witness.Candidate),
                                elements = pairInfo };
                            clearanceMeasurements.Add(result);
                            if (violation) { clearanceViolations.Add(result); break; }
                        }
                        clearedPairCount++;
                        break;
                    }
                    case CollisionPairState.Unknown:
                        unknown.Add(Unknown(pair.Target.Id.Value, pair.Candidate.Id.Value, "pair", booleanError ?? "intersection-unknown", booleanDetails, pair.LinkInstanceId,
                            contactDiagnostic: contactEvidence.Count == 0 ? null : new {
                                status = !workTruncated && maxVolume == 0 && contactEvidence.Count == failedSolidPairs
                                    ? "planar-contact-supported" : "partial-contact-evidence",
                                failedSolidPairs, contactEvidence, nativeClassificationRemainsUnknown = true }));
                        break;
                    default: clearedPairCount++; break;
                }
                if (workTruncated) break;
            }
            ConnectionStatus.ReportCollisionProgress(scannedPairCount, pairsToScan.Length);
            var truncated = inventoryTruncated || linkedInventoryTruncated || linkedPairCollectionTruncated || linkedMissingBoundsCount > MaxUnknownBounds || missingBoundsCount > MaxUnknownBounds || allCandidates.Length > selectedCandidates.Count || pairTruncated || workTruncated;
            if (RevitCommandRouter.Identity(doc) != identity || RevitCommandRouter.Revision(doc) != revision
                || app.ActiveUIDocument?.Document is not { } current || !current.Equals(doc))
                throw new BridgeException("document_revision_changed", "Document changed during inspection; discard this report.");
            if (doc.IsModified != wasModified || app.ActiveUIDocument.ActiveView.Id != viewId
                || !selection.SequenceEqual(app.ActiveUIDocument.Selection.GetElementIds().Select(id => id.Value).Order()))
                throw new BridgeException("collision_state_changed", "Read-only inspection state changed; discard this report.");
            var unloadedHostLinks = NativeCollector.Run(doc, c => c
                .OfClass(typeof(RevitLinkInstance))
                .Cast<RevitLinkInstance>()
                .Where(link => link.GetLinkDocument() is null)
                .OrderBy(link => link.Id.Value)
                .Take(32)
                .Select(link => new { linkInstanceId = link.Id.Value, name = link.Name ?? "", typeId = link.GetTypeId().Value })
                .ToArray());
            return new { documentIdentity = identity, documentRevision = revision,
                scope = new { targetElementIds = input.TargetElementIds, excludeElementIds = input.ExcludeElementIds,
                    candidateCategories = input.CandidateCategories, clearanceMm = input.ClearanceMm, toleranceMm = input.ToleranceMm,
                    maxCandidates = input.MaxCandidates, targetGroupExcludedFromExternalCandidates = true, linkedScopeIsExplicitPairsOnly = input.LinkInstanceId is null, linkInstanceId = input.LinkInstanceId,
                    includesLinkedModels = input.LinkedCandidates.Length > 0 || input.LinkInstanceId.HasValue, linkedCandidates = input.LinkedCandidates, hasUnloadedHostLinks = unloadedHostLinks.Length > 0, includesInsulationOrFabricationParts = false, truncated },
                collisions, clearanceViolations, clearanceMeasurements, clearanceCandidates = clearanceViolations, unknown,
                diagnostics = new { candidateCount = allCandidates.Length, scannedCandidateCount = snapshots.Keys.Count(key => key.Link != 0 || !input.TargetElementIds.Contains(key.Element)),
                    candidatePairCount = pairs.Count, scannedPairCount, geometryReadCount = snapshots.Count, solidPairCount,
                    exactIntersectionCount = collisions.Count, clearanceCandidateCount = clearanceViolations.Count, clearanceViolationCount = clearanceViolations.Count,
                    clearanceSolidPairCount, clearanceFeatureCheckCount,
                    noIntersectionAboveTolerancePairCount = clearedPairCount, unknownCount = unknown.Count,
                    missingBoundsCount, inventoryCount = Math.Min(inventoryCount, MaxInventoryElements), inventoryTruncated,
                    linkedInventoryCount, linkedMissingBoundsCount, linkedInventoryTruncated, linkedPairCollectionTruncated, pairTruncated, workTruncated, truncated,
                    unloadedHostLinkCount = unloadedHostLinks.Length, unloadedHostLinks,
                    complete = !truncated && unknown.Count == 0 },
                note = "结果仅适用于指定本机模型范围和体积阈值，不检查目标组内元素，不证明精确净距、水力计算或工程合规。" };
        }
        finally { foreach (var snapshot in snapshots.Values) snapshot.Dispose(); }
    }
    private sealed record PlanarSolid(ClearanceEdge[] Edges, Func<ClearancePoint,ClearancePoint?>[] Faces);
    private static ClearanceWitness? MeasureCertifiedSolids(Solid first, Solid second, Action budget, ref int featureCount, out object? diagnostic)
    {
        diagnostic = null;
        var a = ReadPlanarSolid(first, budget);
        var b = ReadPlanarSolid(second, budget);
        if (a is null || b is null)
        {
            var firstCylinder = ReadCylinder(first,budget,out var firstReason);
            var secondCylinder = ReadCylinder(second,budget,out var secondReason);
            var measured = firstCylinder is not null && secondCylinder is not null
                ? ExactClearanceRules.TransverseCylinders(firstCylinder.Axis,firstCylinder.RadiusMm,secondCylinder.Axis,secondCylinder.RadiusMm)
                : null;
            var radialWitnessWasOutsideTrims = measured is { } witness
                && (!OnOuterSide(firstCylinder!, witness.Target, budget) || !OnOuterSide(secondCylinder!, witness.Candidate, budget));
            if (radialWitnessWasOutsideTrims) measured = null;
            if (measured is null)
            {
                diagnostic = new { reason = radialWitnessWasOutsideTrims ? "radial-witness-outside-trimmed-side"
                    : firstCylinder is not null && secondCylinder is not null
                    ? "transverse-cylinder-witness-unproven" : "unsupported-solid-shape-pair",
                    targetSolid = BriefShape(first, a is not null, firstReason),
                    candidateSolid = BriefShape(second, b is not null, secondReason) };
            }
            return measured;
        }
        var checks = a.Edges.Length * (b.Edges.Length + 2*b.Faces.Length) + 2*b.Edges.Length*a.Faces.Length;
        if (checks > MaxClearanceFeatureChecks - featureCount)
        {
            featureCount = MaxClearanceFeatureChecks;
            return null;
        }
        featureCount += checks;
        return ExactClearanceRules.Measure(a.Edges,b.Edges,a.Faces,b.Faces,budget);
    }

    private static object BriefShape(Solid solid, bool planarCertified, string cylinderReason) => new
    {
        faceCount = solid.Faces.Size, edgeCount = solid.Edges.Size, planarCertified, cylinderReason,
        faceTypes = solid.Faces.Cast<Face>().Take(8).Select(face=>face.GetType().Name).ToArray()
    };
    private sealed record CertifiedCylinder(ClearanceEdge Axis, double RadiusMm, CylindricalFace[] OuterSides);
    internal static (ClearanceEdge Axis, double RadiusMm)? TryReadFullCylinder(Solid solid, out string reason)
    {
        // Reuse the bounded native topology check, then require a full disk
        // at each end. An enclosing cylinder alone also fits a pipe or sector.
        var cylinder = ReadCylinder(solid, static () => { }, out reason);
        if (cylinder is null) return null;
        reason = "not-two-full-circular-caps";
        var caps = solid.Faces.OfType<PlanarFace>().ToArray();
        if (caps.Length != 2 || caps.Length+cylinder.OuterSides.Length != solid.Faces.Size) return null;
        foreach (var cap in caps)
        {
            if (cap.EdgeLoops.Size != 1) return null;
            var lengthMm = 0d;
            foreach (Edge edge in cap.EdgeLoops.get_Item(0))
            {
                using var curve = edge.AsCurve();
                if (curve is not Arc arc || Math.Abs(arc.Radius*304.8 - cylinder.RadiusMm) > 0.01) return null;
                lengthMm += arc.Length * 304.8;
            }
            if (!double.IsFinite(lengthMm) || Math.Abs(lengthMm-2*Math.PI*cylinder.RadiusMm)>0.01) return null;
        }
        reason = "full-cylinder";
        return (cylinder.Axis, cylinder.RadiusMm);
    }
    private static bool OnOuterSide(CertifiedCylinder shape, ClearancePoint point, Action budget)
    {
        var p = new XYZ(point.X/304.8,point.Y/304.8,point.Z/304.8);
        foreach (var side in shape.OuterSides)
        {
            budget();
            var projection = side.Project(p);
            if (projection is not null && Finite(projection.XYZPoint) && side.IsInside(projection.UVPoint)
                && p.DistanceTo(projection.XYZPoint)*304.8 <= 1e-5) return true;
        }
        return false;
    }
    private static CertifiedCylinder? ReadCylinder(Solid solid, Action budget, out string reason)
    {
        // Derive the containing finite right circular cylinder from native face/edge
        // topology, not tessellation or aggregate surface measures. Actual outer
        // witnesses are subsequently required to lie on the trimmed native faces.
        const double nearMm = 1e-5;
        const double angular = 1e-10;
        reason = "unsupported-face-or-edge-count";
        if (solid.Faces.Size is < 3 or > 8 || solid.Edges.Size is < 2 or > 16) return null;
        var sides = solid.Faces.Cast<Face>().OfType<CylindricalFace>().ToArray();
        var caps = solid.Faces.Cast<Face>().OfType<PlanarFace>().ToArray();
        reason = "not-only-cylindrical-sides-and-planar-caps";
        if (sides.Length == 0 || caps.Length < 2 || sides.Length+caps.Length != solid.Faces.Size) return null;
        var origin = sides[0].Origin;
        var axis = sides[0].Axis.Normalize();
        reason = "non-finite-cylinder-axis";
        if (!Finite(origin) || !Finite(axis)) return null;
        double Height(XYZ point) => (point-origin).DotProduct(axis);
        double OffsetMm(XYZ point) => (point-origin-axis*Height(point)).GetLength()*304.8;
        var low = caps.Min(cap=>Height(cap.Origin));
        var high = caps.Max(cap=>Height(cap.Origin));
        bool AtEnd(double height) => Math.Min(Math.Abs(height-low),Math.Abs(height-high))*304.8 <= nearMm;
        var heightMm = (high-low)*304.8;
        reason = "invalid-cap-normal-or-height";
        if (!double.IsFinite(heightMm) || heightMm <= nearMm
            || caps.Any(cap => !AtEnd(Height(cap.Origin)) || Math.Abs(Math.Abs(cap.FaceNormal.DotProduct(axis))-1) > angular)) return null;
        var radii = new List<(double Radius,CylindricalFace Side)>();
        reason = "noncircular-or-noncoaxial-side";
        foreach (var side in sides)
        {
            budget();
            var x = side.get_Radius(0).GetLength()*304.8;
            var y = side.get_Radius(1).GetLength()*304.8;
            if (!double.IsFinite(x) || !double.IsFinite(y) || x <= nearMm || Math.Abs(x-y) > nearMm
                || OffsetMm(side.Origin) > nearMm || Math.Abs(Math.Abs(side.Axis.Normalize().DotProduct(axis))-1)>angular) return null;
            radii.Add((x,side));
        }
        var outer = radii.Max(row=>row.Radius);
        reason = "unsupported-cap-arc-or-seam";
        foreach (Edge edge in solid.Edges)
        {
            budget();
            using var curve = edge.AsCurve();
            if (curve is Arc arc)
            {
                if (!AtEnd(Height(arc.Center)) || OffsetMm(arc.Center) > nearMm
                    || Math.Abs(Math.Abs(arc.Normal.DotProduct(axis))-1)>angular
                    || arc.Radius*304.8 > outer+nearMm) return null;
            }
            else if (curve is Line line && line.IsBound)
            {
                var a = line.GetEndPoint(0);
                var b = line.GetEndPoint(1);
                var az=Height(a);
                var bz=Height(b);
                if (!AtEnd(az) || !AtEnd(bz) || OffsetMm(a)>outer+nearMm || OffsetMm(b)>outer+nearMm) return null;
                // A planar cap's straight trims remain in the disk by convexity;
                // a straight line between different stations must be an axial seam.
                if (Math.Abs(az-bz)*304.8 > nearMm && Math.Abs(Math.Abs(line.Direction.DotProduct(axis))-1)>angular) return null;
            }
            else return null;
        }
        reason = "certified";
        return new(new(Mm(origin+axis*low),Mm(origin+axis*high)),outer,
            radii.Where(row=>Math.Abs(row.Radius-outer)<=nearMm).Select(row=>row.Side).ToArray());
    }

    // Auxiliary evidence only; clearance and business waiver decisions remain with the caller.
    private static object? TryPlanarContact(Solid first, Solid second, Action budget)
    {
        try
        {
            if (first.Faces.Size > 24 || second.Faces.Size > 24 || first.Edges.Size > 48 || second.Edges.Size > 48) return null;
            var a = ReadPlanarSolid(first, budget);
            var b = ReadPlanarSolid(second, budget);
            if (a is null || b is null) return null;
            var av = a.Edges.SelectMany(e => new[] { e.Start, e.End }).Distinct().ToArray();
            var bv = b.Edges.SelectMany(e => new[] { e.Start, e.End }).Distinct().ToArray();
            foreach (var plane in first.Faces.Cast<Face>().OfType<PlanarFace>())
            {
                budget();
                var origin = Mm(plane.Origin);
                var n = plane.FaceNormal;
                var normal = new ClearancePoint(n.X, n.Y, n.Z);
                if (!CollisionCheckRules.SupportsContactPlane(av, bv, origin, normal)) continue;
                foreach (var opposite in second.Faces.Cast<Face>().OfType<PlanarFace>())
                {
                    budget();
                    if (n.DotProduct(opposite.FaceNormal) > -1 + 1e-10) continue;
                    foreach (var t in new[] { (0.5, 0.5), (0.25, 0.25), (0.75, 0.25), (0.25, 0.75), (0.75, 0.75) })
                    {
                        budget();
                        var box = plane.GetBoundingBox();
                        var uv = new UV(box.Min.U + (box.Max.U - box.Min.U) * t.Item1, box.Min.V + (box.Max.V - box.Min.V) * t.Item2);
                        if (!plane.IsInside(uv)) continue;
                        var point = plane.Evaluate(uv);
                        var delta = point - opposite.Origin;
                        var otherUV = new UV(delta.DotProduct(opposite.XVector), delta.DotProduct(opposite.YVector));
                        if (!opposite.IsInside(otherUV)) continue;
                        var other = opposite.Evaluate(otherUV);
                        var gapMm = point.DistanceTo(other) * 304.8;
                        if (gapMm <= 0.1) return new { method = "native-planar-support-plane-and-trimmed-face-sample",
                            gapMm, targetPoint = Point(point), candidatePoint = Point(other),
                            numericalEpsilonMm = CollisionCheckRules.ContactNumericalEpsilonMm };
                    }
                }
            }
        }
        catch (Exception error) when (error is not OperationCanceledException and not BridgeException)
        {
            // Unsupported native geometry remains unknown.
        }
        return null;
    }

    private static PlanarSolid? ReadPlanarSolid(Solid solid, Action budget)
    {
        if (solid.Edges.Size < 3 || solid.Edges.Size > MaxClearanceFeaturesPerSolid
            || solid.Faces.Size < 4 || solid.Faces.Size > MaxClearanceFeaturesPerSolid) return null;
        var edges = new List<ClearanceEdge>();
        var faces = new List<Func<ClearancePoint, ClearancePoint?>>();
        foreach (Edge edge in solid.Edges)
        {
            budget();
            using var curve = edge.AsCurve();
            if (curve is not Line || !curve.IsBound) return null;
            var a = curve.GetEndPoint(0);
            var b = curve.GetEndPoint(1);
            if (!Finite(a) || !Finite(b)) return null;
            var segment = new ClearanceEdge(Mm(a),Mm(b));
            if ((segment.End-segment.Start).LengthSquared > 0) edges.Add(segment);
            else return null;
        }
        foreach (Face face in solid.Faces)
        {
            budget();
            if (face is not PlanarFace plane || !Finite(plane.Origin) || !Finite(plane.FaceNormal)) return null;
            var origin = plane.Origin;
            var u = plane.XVector;
            var v = plane.YVector;
            if (!Finite(u) || !Finite(v) || Math.Abs(u.DotProduct(v)) > 1e-10
                || Math.Abs(u.GetLength()-1) > 1e-10 || Math.Abs(v.GetLength()-1) > 1e-10) return null;
            faces.Add(p =>
            {
                // Orthogonal projection in the native orthonormal plane frame;
                // the native inside query applies all original face trimming loops.
                var delta = new XYZ(p.X/304.8,p.Y/304.8,p.Z/304.8)-origin;
                var uv = new UV(delta.DotProduct(u),delta.DotProduct(v));
                return plane.IsInside(uv) ? Mm(plane.Evaluate(uv)) : null;
            });
        }
        return new([.. edges],[.. faces]);
    }
    private static ClearancePoint Mm(XYZ point) => new(point.X*304.8,point.Y*304.8,point.Z*304.8);
    private static object Point(ClearancePoint point) => new { xMm = point.X, yMm = point.Y, zMm = point.Z };
    private static Element ModelElement(Document doc, long id)
    {
        var element = doc.GetElement(new ElementId(id)) ?? throw new BridgeException("element_not_found", $"Element {id} is missing in the current project.");
        if (element is ElementType || element.ViewSpecific) throw new BridgeException("invalid_collision_request", "Collision scope requires model instances, not types or view-specific elements.");
        return element;
    }
    private static CollisionBounds? ReadBounds(Element element, Transform? linkToHost = null)
    {
        try { using var box = element.get_BoundingBox(null); return box is null ? null : Box(box, linkToHost); }
        catch { return null; }
    }
    private static CollisionBounds? Box(BoundingBoxXYZ box, Transform? linkToHost = null)
    {
        if (!box.Enabled || !Finite(box.Min) || !Finite(box.Max)) return null;
        var corners = new List<XYZ>();
        foreach (var x in new[] { box.Min.X, box.Max.X })
            foreach (var y in new[] { box.Min.Y, box.Max.Y })
                foreach (var z in new[] { box.Min.Z, box.Max.Z }) corners.Add(linkToHost?.OfPoint(box.Transform.OfPoint(new XYZ(x, y, z))) ?? box.Transform.OfPoint(new XYZ(x, y, z)));
        if (corners.Any(p => !Finite(p))) return null;
        var bounds = new CollisionBounds(corners.Min(p => p.X) * 304.8, corners.Min(p => p.Y) * 304.8, corners.Min(p => p.Z) * 304.8,
            corners.Max(p => p.X) * 304.8, corners.Max(p => p.Y) * 304.8, corners.Max(p => p.Z) * 304.8);
        return bounds.Valid ? bounds : null;
    }
    private static GeometrySnapshot ReadGeometry(Element element, Stopwatch clock, CancellationToken cancellation, Transform? linkToHost = null)
    {
        var result = new GeometrySnapshot();
        try
        {
            using var options = new Options { DetailLevel = ViewDetailLevel.Fine, ComputeReferences = false, IncludeNonVisibleObjects = false };
            using var geometry = element.get_Geometry(options);
            if (geometry is null) result.Error = "geometry-unavailable";
            else Collect(geometry, linkToHost ?? Transform.Identity, result, 0, clock, cancellation);
            if (result.Solids.Count == 0) result.Error ??= "no-solid-geometry";
            return result;
        }
        catch (OperationCanceledException) { result.Dispose(); throw; }
        catch (BridgeException) { result.Dispose(); throw; }
        catch (Exception error) { result.Error = "geometry-read-failed:" + error.GetType().Name; return result; }
    }
    private static void Collect(GeometryElement geometry, Transform transform, GeometrySnapshot result, int depth, Stopwatch clock, CancellationToken cancellation)
    {
        if (depth > CollisionCheckRules.MaxGeometryDepth) { result.Error = "geometry-depth-limit"; return; }
        foreach (var item in geometry)
        {
            CheckBudget(clock, cancellation);
            if (++result.ObjectCount > MaxGeometryObjects) { result.Error = "geometry-object-limit"; return; }
            switch (item)
            {
                case Solid original:
                    var volume = original.Volume;
                    if (!double.IsFinite(volume) || volume < 0) { result.Error = "nonfinite-or-invalid-solid"; return; }
                    if (original.Faces.Size == 0 && volume == 0) break;
                    if (original.Faces.Size == 0 || volume == 0) { result.Error = "degenerate-solid-geometry"; return; }
                    if (result.Solids.Count >= CollisionCheckRules.MaxSolidsPerElement) { result.Error = "solid-count-limit"; return; }
                    var copy = SolidUtils.CreateTransformed(original, transform);
                    try
                    {
                        var copiedVolume = copy.Volume;
                        if (!double.IsFinite(copiedVolume) || copiedVolume <= 0) { result.Error = "invalid-transformed-solid"; return; }
                        using var box = copy.GetBoundingBox();
                        var bounds = Box(box);
                        if (bounds is null) { result.Error = "solid-bounds-unavailable"; return; }
                        result.Solids.Add(new(copy, bounds));
                        copy = null!; // The snapshot now owns this copied in-memory geometry.
                    }
                    finally { copy?.Dispose(); }
                    break;
                case GeometryInstance instance:
                    using (var symbolGeometry = instance.GetSymbolGeometry())
                    using (var combined = transform.Multiply(instance.Transform))
                    {
                        if (symbolGeometry is null) { result.Error = "instance-geometry-unavailable"; return; }
                        Collect(symbolGeometry, combined, result, depth + 1, clock, cancellation);
                    }
                    break;
                case GeometryElement nested:
                    Collect(nested, transform, result, depth + 1, clock, cancellation); break;
                case Mesh mesh when mesh.NumTriangles > 0:
                    result.Error = "mesh-geometry-not-certified-as-solid"; return;
            }
            if (result.Error is not null) return;
        }
    }
    private static bool Finite(XYZ point) => double.IsFinite(point.X) && double.IsFinite(point.Y) && double.IsFinite(point.Z);
    private static XYZ ToXyz(double xMm, double yMm, double zMm) => new(xMm / 304.8, yMm / 304.8, zMm / 304.8);
    private static object Point(XYZ point) => new { xMm = point.X * 304.8, yMm = point.Y * 304.8, zMm = point.Z * 304.8 };
    private static object Describe(Element element, GeometrySnapshot geometry, bool hostDocument)
    {
        object? hostAxisMm = null;
        // Linked solid snapshots are already in host coordinates. Do not report a
        // link-local location curve as a host axis.
        if (hostDocument && element is MEPCurve && element.Location is LocationCurve lc)
        {
            using var curve = lc.Curve;
            if (curve is Line { IsBound: true } line)
                hostAxisMm = new { start = Point(line.GetEndPoint(0)), end = Point(line.GetEndPoint(1)) };
        }
        object? hostBoundsMm = null;
        if (geometry.Complete)
        {
            var solids = geometry.Solids;
            hostBoundsMm = new {
                min = new { xMm = solids.Min(s => s.Bounds.MinX), yMm = solids.Min(s => s.Bounds.MinY), zMm = solids.Min(s => s.Bounds.MinZ) },
                max = new { xMm = solids.Max(s => s.Bounds.MaxX), yMm = solids.Max(s => s.Bounds.MaxY), zMm = solids.Max(s => s.Bounds.MaxZ) }
            };
        }
        return new { id = element.Id.Value, category = element.Category?.Name, categoryId = element.Category?.Id.Value,
            builtInCategory = element.Category?.BuiltInCategory.ToString(), className = element.GetType().Name, hostAxisMm, hostBoundsMm };
    }
    private static object Unknown(long? target, long? candidate, string role, string reason, CollisionBooleanFailureDetails? details = null, long? linkInstanceId = null, object? clearanceDiagnostic = null, object? contactDiagnostic = null)
        => new { targetElementId = target, candidateElementId = candidate, linkInstanceId, role, reason, details, clearanceDiagnostic, contactDiagnostic };
    private static void CheckBudget(Stopwatch clock, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        if (clock.Elapsed.TotalSeconds > CollisionCheckRules.MaxAnalysisSeconds)
            throw new BridgeException("collision_analysis_timeout", "Inspection exceeded the read-only time budget; narrow the scope. No clearance conclusion is available.");
    }
}
