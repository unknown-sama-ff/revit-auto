using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Structure;

namespace RevitAutoV27;

// Selectively adapted from bimwright/rvt-mcp (Apache-2.0), fixed commit
// b44ee0b8032f0603f8e52656bc05ab43aa599263, Structural/CreateStructuralBeamHandler.cs
// and Structural/CreateFoundationIsolatedHandler.cs. See THIRD_PARTY_NOTICES.md.
// The executor owns all transactions; this adapter never saves or commits.
internal sealed class StructuralElementService
{
    private sealed record Binding(long ElementId, string UniqueId, JsonElement Reviewed, bool SymbolWasActive);
    private readonly List<Binding> completed = [];
    private Document? capturedDocument;
    private static BridgeException Invalid(string message) => StructuralElementRules.Invalid(message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);
    internal static StructuralPointReadback NativePoint(XYZ value) => new(JsonDefaults.InternalToMm(value.X), JsonDefaults.InternalToMm(value.Y), JsonDefaults.InternalToMm(value.Z));
    private static XYZ Point(StructuralPointReadback point) => new(Mm(point.XMm), Mm(point.YMm), Mm(point.ZMm));
    private static T Existing<T>(Document doc, JsonElement op, string key) where T : Element =>
        doc.GetElement(new ElementId(StructuralElementRules.Id(op, key))) as T ?? throw Invalid($"{key} is not an existing {typeof(T).Name} in this document.");

    public static void Validate(Document doc, JsonElement op)
    {
        StructuralElementRules.Validate(op);
        var symbol = Existing<FamilySymbol>(doc, op, "symbolId");
        var beam = StructuralElementRules.IsBeam(op);
        RequireSymbol(symbol, beam);
        if (!beam && StructuralElementRules.ExpectedVerticalExtent(op) is null && StructuralElementRules.ExpectedPlanSize(op) is { } expectedSize)
            StructuralElementRules.RequirePlanSize(expectedSize, ReadPlanSize(symbol, symbol));
        var level = Existing<Level>(doc, op, "levelId");
        if (!double.IsFinite(level.ProjectElevation)) throw Invalid("Native project level elevation is unknown or non-finite.");
        if (beam)
        {
            if (op.TryGetProperty("structuralMaterialId", out _)) _ = Existing<Material>(doc, op, "structuralMaterialId");
            var start = Point(StructuralElementRules.Point(op, "start")); var end = Point(StructuralElementRules.Point(op, "end"));
            if (!double.IsFinite(start.DistanceTo(end)) || start.DistanceTo(end) <= doc.Application.ShortCurveTolerance)
                throw Invalid("Beam length must exceed the current Revit native short-curve tolerance.");
            if (!StructuralElementRules.AllowOverlap(op))
                RequireNoCoincidentMember(doc, BuiltInCategory.OST_StructuralFraming, start, end);
        }
        else RequireNoCoincidentFoundation(doc, symbol, Point(StructuralElementRules.Point(op, "point")));
    }

    private static void RequireNoCoincidentFoundation(Document doc, FamilySymbol symbol, XYZ point)
    {
        using var candidates = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_StructuralFoundation)
            .OfClass(typeof(FamilyInstance)).WhereElementIsNotElementType();
        foreach (var foundation in candidates.Cast<FamilyInstance>())
            if (foundation.GetTypeId() == symbol.Id && foundation.Location is LocationPoint existing &&
                existing.Point.DistanceTo(point) <= Mm(StructuralElementRules.PositionToleranceMm))
                throw Invalid($"Isolated foundation has an existing same-type placement at elementId {foundation.Id.Value}; separation {JsonDefaults.InternalToMm(existing.Point.DistanceTo(point)):F3} mm.");
    }

    private static void RequireSymbol(FamilySymbol symbol, bool beam)
    {
        if (symbol.Category?.Id.Value != (long)(beam ? BuiltInCategory.OST_StructuralFraming : BuiltInCategory.OST_StructuralFoundation) ||
            symbol.Family.FamilyPlacementType != (beam ? FamilyPlacementType.CurveDrivenStructural : FamilyPlacementType.OneLevelBased))
            throw Invalid(beam ? "Beam requires an existing OST_StructuralFraming CurveDrivenStructural type." :
                "Isolated foundation requires an existing OST_StructuralFoundation OneLevelBased type; hosted and other placements are unsupported.");
    }

    public static object Preview(Document doc, JsonElement op)
    {
        Validate(doc, op);
        var symbol = Existing<FamilySymbol>(doc, op, "symbolId"); var level = Existing<Level>(doc, op, "levelId");
        var beam = StructuralElementRules.IsBeam(op);
        var material = beam && op.TryGetProperty("structuralMaterialId", out _) ? Existing<Material>(doc, op, "structuralMaterialId") : null;
        return new { structuralMaterialId = material?.Id.Value, structuralMaterialName = material?.Name,
            operationType = JsonDefaults.String(op, "operationType"), symbolId = symbol.Id.Value, family = symbol.FamilyName, type = symbol.Name,
            categoryId = symbol.Category!.Id.Value, placementType = symbol.Family.FamilyPlacementType.ToString(), levelId = level.Id.Value,
            levelName = level.Name, projectLevelElevationMm = JsonDefaults.InternalToMm(level.ProjectElevation),
            start = beam ? StructuralElementRules.Point(op, "start") : null, end = beam ? StructuralElementRules.Point(op, "end") : null,
            point = beam ? null : StructuralElementRules.Point(op, "point"), rotationDegrees = StructuralElementRules.Rotation(op) * 180 / Math.PI,
            beamEndControls = beam ? StructuralElementRules.BeamEndControls(op) : null,
            allowOverlap = beam && StructuralElementRules.AllowOverlap(op),
            expectedPlanSize = beam ? null : StructuralElementRules.ExpectedPlanSize(op),
            expectedVerticalExtent = beam ? null : StructuralElementRules.ExpectedVerticalExtent(op),
            rotationPolicy = beam ? "native-cross-section-rotation" : "absolute-location-point-rotation-about-project-Z",
            coordinateFrame = "Revit internal/project origin, absolute XYZ millimeters", elevationPolicy = "explicit-absolute-XYZ; native-normalization-causes-rollback",
            symbolIsActive = symbol.IsActive, activationRequired = !symbol.IsActive, activationScope = new { symbolId = symbol.Id.Value, familyId = symbol.Family.Id.Value },
            typeMutationRequested = false, nativeReadbackVerified = false, engineeringComplianceVerified = false };
    }

    public OperationReceipt Create(Document doc, JsonElement op, MaterialCreationService materials)
    {
        BindDocument(doc); Validate(doc, op);
        var symbol = Existing<FamilySymbol>(doc, op, "symbolId"); var level = Existing<Level>(doc, op, "levelId");
        var wasActive = symbol.IsActive; var beam = StructuralElementRules.IsBeam(op);
        if (!wasActive) { symbol.Activate(); doc.Regenerate(); }
        FamilyInstance instance;
        if (beam)
        {
            using var line = Line.CreateBound(Point(StructuralElementRules.Point(op, "start")), Point(StructuralElementRules.Point(op, "end")));
            instance = doc.Create.NewFamilyInstance(line, symbol, level, StructuralType.Beam) ?? throw Invalid("Revit returned no structural beam.");
            var (disallowStart, disallowEnd) = GeometryJoinRules.ResolveEndDisallow(op);
            if (disallowStart) StructuralFramingUtils.DisallowJoinAtEnd(instance, 0);
            if (disallowEnd) StructuralFramingUtils.DisallowJoinAtEnd(instance, 1);
            // Bind only the newly created instance. The executor re-verifies this assignment before and after commit.
            if (op.TryGetProperty("structuralMaterialId", out _))
                materials.Assign(doc, instance, "BIP:STRUCTURAL_MATERIAL_PARAM", Existing<Material>(doc, op, "structuralMaterialId"));
            doc.Regenerate();
            BindReviewedBeamLevel(doc, instance, level, line);
            SetAngle(instance, StructuralElementRules.Rotation(op));
            SetBeamEndControls(instance, op);
        }
        else
        {
            var reviewedPoint = StructuralElementRules.Point(op, "point");
            var xyPoint = new XYZ(Mm(reviewedPoint.XMm), Mm(reviewedPoint.YMm), 0);
            instance = doc.Create.NewFamilyInstance(xyPoint, symbol, level, StructuralType.Footing) ?? throw Invalid("Revit returned no isolated foundation.");
            doc.Regenerate();
            if (instance.Location is not LocationPoint location || !double.IsFinite(location.Rotation)) throw Invalid("Native foundation point rotation is unavailable.");
            var delta = StructuralElementRules.Rotation(op) - location.Rotation;
            if (Math.Abs(delta) > 1e-10)
            {
                using var axis = Line.CreateBound(xyPoint, new XYZ(xyPoint.X, xyPoint.Y, 1));
                ElementTransformUtils.RotateElement(doc, instance.Id, axis, delta);
            }
            var desiredOffsetMm = StructuralElementRules.LevelOffsetMm(reviewedPoint.ZMm, JsonDefaults.InternalToMm(level.ProjectElevation));
            SetLevelOffset(instance, Mm(desiredOffsetMm), desiredOffsetMm);
        }
        return Remember(doc, instance, op, wasActive);
    }

    // Strictly local to the newly created instance; a rejected normalization must roll back the batch.
    private static void BindReviewedBeamLevel(Document doc, FamilyInstance beam, Level reviewed, Line desired)
    {
        const BuiltInParameter key = BuiltInParameter.INSTANCE_REFERENCE_LEVEL_PARAM;
        var p = ReadParameter(beam, key, StorageType.ElementId);
        if (p.AsElementId() == reviewed.Id) return;
        if (p.IsReadOnly || !p.Set(reviewed.Id)) throw Invalid("Cannot bind new framing to its reviewed reference level.");
        doc.Regenerate();
        bool Aligned(Line l) => l.IsBound && ((l.GetEndPoint(0).DistanceTo(desired.GetEndPoint(0)) <= 1e-7
            && l.GetEndPoint(1).DistanceTo(desired.GetEndPoint(1)) <= 1e-7) ||
            (l.GetEndPoint(0).DistanceTo(desired.GetEndPoint(1)) <= 1e-7
            && l.GetEndPoint(1).DistanceTo(desired.GetEndPoint(0)) <= 1e-7));
        if (beam.Location is not LocationCurve loc || loc.Curve is not Line current)
            throw Invalid("New framing lost its native line during reference-level binding.");
        if (!Aligned(current)) { loc.Curve = desired; doc.Regenerate(); }
        if (ReadParameter(beam, key, StorageType.ElementId).AsElementId() != reviewed.Id
            || beam.Location is not LocationCurve { Curve: Line checkedLine } || !Aligned(checkedLine))
            throw Invalid("New framing reference level or world endpoints drifted after native normalization.");
    }

    internal OperationReceipt Remember(Document doc, FamilyInstance element, JsonElement op, bool symbolWasActive)
    {
        BindDocument(doc);
        if (!element.IsValidObject || !element.Document.Equals(doc)) throw Invalid("Created structural element belongs to a different native document.");
        var binding = new Binding(element.Id.Value, element.UniqueId, op.Clone(), symbolWasActive);
        doc.Regenerate(); var evidence = Verify(doc, binding); completed.Add(binding);
        return new([element.Id.Value], symbolWasActive ? [] : [element.Symbol.Id.Value]) { Evidence = evidence };
    }

    public object VerifyCompleted(Document doc, string phase)
    {
        BindDocument(doc);
        var elements = completed.Select(binding => Verify(doc, binding)).ToArray();
        return new { phase, verifiedElementCount = elements.Length, nativeReadbackVerified = true, elements,
            sideEffectsVerified = false, persistenceVerified = false, visualVerified = false, engineeringComplianceVerified = false };
    }
    private void BindDocument(Document doc)
    {
        if (capturedDocument is null) capturedDocument = doc;
        else if (!capturedDocument.IsValidObject || !capturedDocument.Equals(doc)) throw Invalid("Structural readback belongs to a different native document.");
    }
    private static object Verify(Document doc, Binding binding)
    {
        var instance = doc.GetElement(new ElementId(binding.ElementId)) as FamilyInstance ?? throw Invalid("Reviewed structural element disappeared or changed native class.");
        var strictVertical = StructuralElementRules.ExpectedVerticalExtent(binding.Reviewed) is not null;
        var strictPlan = strictVertical && StructuralElementRules.ExpectedPlanSize(binding.Reviewed) is not null;
        var actual = Read(instance, strictVertical, strictPlan);
        if (StructuralElementRules.IsBeam(binding.Reviewed))
            actual = actual with
            {
                BeamEndControls = ReadBeamEndControls(instance, binding.Reviewed),
                StructuralMaterialId = binding.Reviewed.TryGetProperty("structuralMaterialId", out _)
                    ? instance.get_Parameter(BuiltInParameter.STRUCTURAL_MATERIAL_PARAM)?.AsElementId().Value : null
            };
        StructuralElementRules.Require(binding.Reviewed, actual, binding.UniqueId,
            (long)(StructuralElementRules.IsBeam(binding.Reviewed) ? BuiltInCategory.OST_StructuralFraming : BuiltInCategory.OST_StructuralFoundation));
        return new { elementId = binding.ElementId, reviewedOperation = binding.Reviewed, native = actual, nativeReadbackVerified = true,
            verticalExtentSource = strictVertical ? "fine-detail-positive-volume-solid-world-Z" : null,
            planSizeSource = strictPlan ? "fine-detail-positive-volume-solid-family-local-XY" : actual.PlanSize is not null ? "native-nominal-parameters" : null,
            coordinateFrame = "Revit internal/project origin, absolute XYZ millimeters", endpointOrderPolicy = "beam endpoint order may reverse; complete XYZ and cross-section angle remain checked",
            symbolActivation = new { symbolId = actual.SymbolId, familyId = instance.Symbol.Family.Id.Value, beforeActive = binding.SymbolWasActive,
                afterActive = actual.SymbolIsActive, activationPerformed = !binding.SymbolWasActive },
            sideEffectsVerified = false, persistenceVerified = false, visualVerified = false, engineeringComplianceVerified = false };
    }

    public static object? Inspect(Element element)
    {
        if (element.Category?.Id.Value is not ((long)BuiltInCategory.OST_StructuralFraming or (long)BuiltInCategory.OST_StructuralFoundation)) return null;
        try
        {
            if (element is not FamilyInstance instance) throw Invalid("Structural element class is unsupported.");
            return NativeReadSnapshot.Freeze(new { supported = true, native = Read(instance), coordinateFrame = "Revit internal/project origin, absolute XYZ millimeters", sideEffectsVerified = false });
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception error) { return new { supported = false, errorType = error.GetType().Name, error = error.Message, sideEffectsVerified = false }; }
    }

    private static StructuralElementReadback Read(FamilyInstance instance, bool readVerticalExtent = false, bool readPlanGeometry = false)
    {
        var beam = instance.Category?.Id.Value == (long)BuiltInCategory.OST_StructuralFraming;
        RequireSymbol(instance.Symbol, beam);
        var category = instance.Category?.Id.Value ?? throw Invalid("Native structural category is unavailable.");
        if (category != instance.Symbol.Category?.Id.Value) throw Invalid("Native instance and symbol categories disagree.");
        var level = ReadParameter(instance, beam ? BuiltInParameter.INSTANCE_REFERENCE_LEVEL_PARAM : BuiltInParameter.FAMILY_LEVEL_PARAM, StorageType.ElementId).AsElementId();
        if (level.Value <= 0 || instance.Document.GetElement(level) is not Level ||
            (beam ? (instance.LevelId != ElementId.InvalidElementId && instance.LevelId != level) : instance.LevelId != level))
            throw Invalid("Native structural level identity is unknown or disagrees with its level parameter.");
        StructuralPointReadback? start = null, end = null, point = null; double angle;
        if (beam)
        {
            if (instance.Location is not LocationCurve location || location.Curve is not Line line || !line.IsBound) throw Invalid("Native beam location is not a bounded straight line.");
            start = NativePoint(line.GetEndPoint(0)); end = NativePoint(line.GetEndPoint(1));
            angle = ReadParameter(instance, BuiltInParameter.STRUCTURAL_BEND_DIR_ANGLE, StorageType.Double).AsDouble();
        }
        else
        {
            if (instance.Location is not LocationPoint location) throw Invalid("Native foundation point is unavailable.");
            point = NativePoint(location.Point); angle = location.Rotation;
        }
        if (!double.IsFinite(angle) || new[] { start, end, point }.Where(p => p is not null).Any(p => !double.IsFinite(p!.XMm) || !double.IsFinite(p.YMm) || !double.IsFinite(p.ZMm)))
            throw Invalid("Native structural geometry or rotation is non-finite.");
        var solidBounds = readVerticalExtent ? ReadSolidBounds(instance, readPlanGeometry) : default;
        return new(instance.Id.Value, instance.UniqueId, instance.Symbol.Id.Value, level.Value, category,
            beam ? "OST_StructuralFraming" : "OST_StructuralFoundation", instance.StructuralType.ToString(), instance.Symbol.Family.FamilyPlacementType.ToString(),
            instance.Symbol.IsActive, start, end, point, angle, beam ? null : readPlanGeometry ? solidBounds.Plan : ReadPlanSize(instance, instance.Symbol), solidBounds.Vertical);
    }
    private static (FoundationPlanSize? Plan, FoundationVerticalExtent? Vertical) ReadSolidBounds(FamilyInstance instance, bool readPlanGeometry)
    {
        var bottom = double.PositiveInfinity;
        var top = double.NegativeInfinity;
        var minX = double.PositiveInfinity; var minY = double.PositiveInfinity;
        var maxX = double.NegativeInfinity; var maxY = double.NegativeInfinity;
        var worldToFamily = readPlanGeometry ? instance.GetTransform().Inverse : null;
        void Visit(GeometryElement geometry, Transform toWorld)
        {
            foreach (var item in geometry)
            {
                if (item is GeometryInstance nested)
                    Visit(nested.GetSymbolGeometry(), toWorld.Multiply(nested.Transform));
                else if (item is Solid solid && solid.Faces.Size > 0)
                {
                    var volume = solid.Volume;
                    if (!double.IsFinite(volume)) throw Invalid("Native foundation solid volume is non-finite.");
                    if (volume <= 0) continue;
                    var box = solid.GetBoundingBox() ?? throw Invalid("Native foundation solid has no bounding box.");
                    var frame = toWorld.Multiply(box.Transform);
                    // Only a project-Z aligned native box can prove exact vertical support without mesh sampling.
                    if (Math.Abs(frame.BasisX.Z) > 1e-12 || Math.Abs(frame.BasisY.Z) > 1e-12 ||
                        !double.IsFinite(frame.BasisZ.Z) || Math.Abs(frame.BasisZ.Z) < 1e-12)
                        throw Invalid("Native foundation solid bounds cannot prove exact project-Z extent.");
                    var first = frame.OfPoint(box.Min).Z;
                    var last = frame.OfPoint(box.Max).Z;
                    if (!double.IsFinite(first) || !double.IsFinite(last) || first == last)
                        throw Invalid("Native foundation solid vertical bounds are invalid.");
                    bottom = Math.Min(bottom, Math.Min(first, last));
                    top = Math.Max(top, Math.Max(first, last));
                    if (worldToFamily is not null)
                    {
                        var solidToLocal = worldToFamily.Multiply(toWorld);
                        if (!TryReadExactAnalyticPlanBounds(solid, solidToLocal, ref minX, ref maxX, ref minY, ref maxY))
                        {
                            var local = worldToFamily.Multiply(frame);
                            static bool AxisAligned(XYZ v) => new[] { v.X, v.Y, v.Z }.Count(c => Math.Abs(c) > 1e-9) == 1;
                            if (!AxisAligned(local.BasisX) || !AxisAligned(local.BasisY) || !AxisAligned(local.BasisZ))
                            {
                                var faceSummary = string.Join(",", solid.Faces.Cast<Face>()
                                    .GroupBy(f => f.GetType().Name)
                                    .Select(g => $"{g.Key}x{g.Count()}"));
                                throw Invalid($"Native foundation solid bounds cannot prove exact family-local XY extent (elementId={instance.Id.Value}, symbol='{instance.Symbol.Family.Name}:{instance.Symbol.Name}', faces=[{faceSummary}], localBasisX=({local.BasisX.X:F4},{local.BasisX.Y:F4},{local.BasisX.Z:F4})).");
                            }
                            var min = box.Min; var max = box.Max;
                            foreach (var x in new[] { min.X, max.X })
                            foreach (var y in new[] { min.Y, max.Y })
                            foreach (var z in new[] { min.Z, max.Z })
                            {
                                var corner = local.OfPoint(new XYZ(x, y, z));
                                if (!double.IsFinite(corner.X) || !double.IsFinite(corner.Y))
                                    throw Invalid("Native foundation solid plan bounds are non-finite.");
                                minX = Math.Min(minX, corner.X); minY = Math.Min(minY, corner.Y);
                                maxX = Math.Max(maxX, corner.X); maxY = Math.Max(maxY, corner.Y);
                            }
                        }
                    }
                }
                else if (item is Mesh)
                    throw Invalid("Native foundation mesh cannot prove exact project-Z solid extent.");
            }
        }
        using var geomOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
        using var geometry = instance.get_Geometry(geomOpts)
            ?? throw Invalid("Native foundation solid geometry is unavailable.");
        Visit(geometry, Transform.Identity);
        if (!double.IsFinite(bottom) || !double.IsFinite(top) || top <= bottom)
            throw Invalid("Native foundation has no measurable positive-volume fine-detail solid.");
        FoundationPlanSize? plan = readPlanGeometry
            ? new(JsonDefaults.InternalToMm(maxX - minX), JsonDefaults.InternalToMm(maxY - minY)) : null;
        return (plan, new(JsonDefaults.InternalToMm(top), JsonDefaults.InternalToMm(bottom), JsonDefaults.InternalToMm(top - bottom)));
    }
    private static bool TryReadExactAnalyticPlanBounds(Solid solid, Transform solidToLocal, ref double minX, ref double maxX, ref double minY, ref double maxY)
    {
        foreach (Face face in solid.Faces)
        {
            if (face is PlanarFace) continue;
            if (face is CylindricalFace cf)
            {
                var axisLocal = solidToLocal.OfVector(cf.Axis);
                if (Math.Abs(axisLocal.Z) <= 0.999999) return false;
                continue;
            }
            return false;
        }
        var sMinX = double.PositiveInfinity; var sMaxX = double.NegativeInfinity;
        var sMinY = double.PositiveInfinity; var sMaxY = double.NegativeInfinity;
        var edgeCount = 0;
        Transform? localToSolid = null;
        void Include(XYZ p)
        {
            if (!double.IsFinite(p.X) || !double.IsFinite(p.Y))
                throw Invalid("Native foundation solid analytic plan bounds are non-finite.");
            sMinX = Math.Min(sMinX, p.X); sMaxX = Math.Max(sMaxX, p.X);
            sMinY = Math.Min(sMinY, p.Y); sMaxY = Math.Max(sMaxY, p.Y);
        }
        foreach (Edge edge in solid.Edges)
        {
            var curve = edge.AsCurve();
            if (curve is Line line)
            {
                if (!line.IsBound) return false;
                Include(solidToLocal.OfPoint(line.GetEndPoint(0)));
                Include(solidToLocal.OfPoint(line.GetEndPoint(1)));
                edgeCount++;
            }
            else if (curve is Arc arc)
            {
                var nLocal = solidToLocal.OfVector(arc.Normal);
                if (Math.Abs(nLocal.Z) <= 0.999999) return false;
                var cLocal = solidToLocal.OfPoint(arc.Center);
                var r = solidToLocal.OfVector(arc.XDirection).GetLength() * arc.Radius;
                if (!double.IsFinite(cLocal.X) || !double.IsFinite(cLocal.Y) || !double.IsFinite(r) || r <= 0)
                    return false;
                if (!arc.IsBound)
                {
                    Include(new XYZ(cLocal.X - r, cLocal.Y - r, cLocal.Z));
                    Include(new XYZ(cLocal.X + r, cLocal.Y + r, cLocal.Z));
                }
                else
                {
                    Include(solidToLocal.OfPoint(arc.GetEndPoint(0)));
                    Include(solidToLocal.OfPoint(arc.GetEndPoint(1)));
                    localToSolid ??= solidToLocal.Inverse;
                    foreach (var (dx, dy) in new[] { (1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0) })
                    {
                        var pLocal = new XYZ(cLocal.X + dx * r, cLocal.Y + dy * r, cLocal.Z);
                        var pSolid = localToSolid.OfPoint(pLocal);
                        var proj = arc.Project(pSolid);
                        if (proj is not null && proj.XYZPoint.DistanceTo(pSolid) <= 1e-6)
                            Include(pLocal);
                    }
                }
                edgeCount++;
            }
            else
            {
                return false;
            }
        }
        if (edgeCount == 0 || !double.IsFinite(sMinX) || !double.IsFinite(sMaxX) || !double.IsFinite(sMinY) || !double.IsFinite(sMaxY))
            return false;
        minX = Math.Min(minX, sMinX); maxX = Math.Max(maxX, sMaxX);
        minY = Math.Min(minY, sMinY); maxY = Math.Max(maxY, sMaxY);
        return true;
    }
    private static FoundationPlanSize? ReadPlanSize(Element element, FamilySymbol symbol)
    {
        static double? Read(Element source, ForgeTypeId key)
        {
            if (source.GetParameter(key) is not { HasValue: true, StorageType: StorageType.Double } parameter) return null;
            var value = JsonDefaults.InternalToMm(parameter.AsDouble());
            return double.IsFinite(value) && value > 0 ? value : null;
        }
        var width = Read(element, ParameterTypeId.StructuralFoundationWidth) ?? Read(symbol, ParameterTypeId.StructuralFoundationWidth);
        var depth = Read(element, ParameterTypeId.StructuralFoundationLength) ?? Read(symbol, ParameterTypeId.StructuralFoundationLength);
        return width is double w && depth is double d ? new(w, d) : null;
    }
    internal static void RequireNoCoincidentMember(Document doc, BuiltInCategory category, XYZ start, XYZ end)
    {
        var margin = Mm(1);
        var min = new XYZ(Math.Min(start.X, end.X)-margin, Math.Min(start.Y, end.Y)-margin, Math.Min(start.Z, end.Z)-margin);
        var max = new XYZ(Math.Max(start.X, end.X)+margin, Math.Max(start.Y, end.Y)+margin, Math.Max(start.Z, end.Z)+margin);
        using var candidates = new FilteredElementCollector(doc).OfCategory(category).OfClass(typeof(FamilyInstance)).WhereElementIsNotElementType();
        // Physical bounding boxes can be offset from a framing LocationCurve by justification;
        // only use them for unsupported native location representations.
        foreach (var member in candidates.Cast<FamilyInstance>())
        {
            XYZ? a = null, b = null;
            if (member.Location is LocationCurve { Curve: Line { IsBound: true } line })
            {
                a = line.GetEndPoint(0); b = line.GetEndPoint(1);
            }
            else if (category == BuiltInCategory.OST_StructuralColumns && member.Location is LocationPoint lp &&
                member.get_Parameter(BuiltInParameter.FAMILY_BASE_LEVEL_PARAM)?.AsElementId() is { } baseId &&
                member.get_Parameter(BuiltInParameter.FAMILY_TOP_LEVEL_PARAM)?.AsElementId() is { } topId &&
                doc.GetElement(baseId) is Level baseLevel && doc.GetElement(topId) is Level topLevel &&
                member.get_Parameter(BuiltInParameter.FAMILY_BASE_LEVEL_OFFSET_PARAM) is { HasValue: true } baseOffset &&
                member.get_Parameter(BuiltInParameter.FAMILY_TOP_LEVEL_OFFSET_PARAM) is { HasValue: true } topOffset)
            {
                a = new XYZ(lp.Point.X,lp.Point.Y,baseLevel.ProjectElevation+baseOffset.AsDouble());
                b = new XYZ(lp.Point.X,lp.Point.Y,topLevel.ProjectElevation+topOffset.AsDouble());
            }
            if (a is null || b is null || a.DistanceTo(b) <= Mm(StructuralElementRules.PositionToleranceMm))
            {
                var box = member.get_BoundingBox(null);
                if (box is not null && box.Min.X <= max.X && box.Max.X >= min.X &&
                    box.Min.Y <= max.Y && box.Max.Y >= min.Y && box.Min.Z <= max.Z && box.Max.Z >= min.Z)
                    throw Invalid($"Cannot verify coincident {category} placement near elementId {member.Id.Value}: native straight axis unavailable.");
                continue;
            }
            var overlap = StructuralElementRules.CoincidentOverlapMm(NativePoint(start), NativePoint(end), NativePoint(a), NativePoint(b));
            if (overlap > StructuralElementRules.PositionToleranceMm)
                throw Invalid($"Coincident {category} placement conflicts with elementId {member.Id.Value}: overlap {overlap:F3} mm.");
        }
    }

    private static IEnumerable<(string Key, BuiltInParameter Parameter, StorageType Storage, double Expected)> BeamControls(FamilyInstance instance, JsonElement op)
    {
        if (StructuralElementRules.BeamEndControls(op) is not { Count: > 0 } controls) yield break;
        if (instance.Location is not LocationCurve { Curve: Line { IsBound: true } line })
            throw Invalid("Cannot bind reviewed end controls: native framing line unavailable.");
        if ((controls.ContainsKey("yJustification") || controls.ContainsKey("zJustification")) &&
            ReadParameter(instance, BuiltInParameter.YZ_JUSTIFICATION, StorageType.Integer).AsInteger() != (int)YZJustificationOption.Uniform)
            throw Invalid("Uniform y/z justification was requested, but the native framing instance uses independent end justification.");
        var start = Point(StructuralElementRules.Point(op, "start"));
        var reversed = start.DistanceTo(line.GetEndPoint(1)) < start.DistanceTo(line.GetEndPoint(0));
        foreach (var (key, expected) in controls)
        {
            var parameter = key switch
            {
                "startJoinCutbackMm" => reversed ? BuiltInParameter.END_JOIN_CUTBACK : BuiltInParameter.START_JOIN_CUTBACK,
                "endJoinCutbackMm" => reversed ? BuiltInParameter.START_JOIN_CUTBACK : BuiltInParameter.END_JOIN_CUTBACK,
                "startExtensionMm" => reversed ? BuiltInParameter.END_EXTENSION : BuiltInParameter.START_EXTENSION,
                "endExtensionMm" => reversed ? BuiltInParameter.START_EXTENSION : BuiltInParameter.END_EXTENSION,
                "yJustification" => BuiltInParameter.Y_JUSTIFICATION,
                "zJustification" => BuiltInParameter.Z_JUSTIFICATION,
                _ => throw Invalid($"Unknown reviewed end control '{key}'.")
            };
            yield return (key, parameter, key.EndsWith("Mm", StringComparison.Ordinal) ? StorageType.Double : StorageType.Integer, expected);
        }
    }

    private static void SetBeamEndControls(FamilyInstance instance, JsonElement op)
    {
        foreach (var (key, builtIn, storage, expected) in BeamControls(instance, op))
        {
            var parameter = ReadParameter(instance, builtIn, storage);
            if (storage == StorageType.Double && Math.Abs(parameter.AsDouble() - Mm(expected)) <= Mm(StructuralElementRules.PositionToleranceMm)) continue;
            if (storage == StorageType.Integer && parameter.AsInteger() == (int)expected) continue;
            if (parameter.IsReadOnly || !(storage == StorageType.Double ? parameter.Set(Mm(expected)) : parameter.Set((int)expected)))
                throw Invalid($"Revit refused the reviewed beam control {key}.");
        }
    }

    private static IReadOnlyDictionary<string, double> ReadBeamEndControls(FamilyInstance instance, JsonElement op) =>
        BeamControls(instance, op).ToDictionary(control => control.Key, control =>
        {
            var parameter = ReadParameter(instance, control.Parameter, control.Storage);
            return control.Storage == StorageType.Double ? JsonDefaults.InternalToMm(parameter.AsDouble()) : parameter.AsInteger();
        }, StringComparer.Ordinal);

    private static Parameter ReadParameter(Element element, BuiltInParameter key, StorageType storage)
    {
        var parameter = element.get_Parameter(key);
        return parameter is not null && parameter.HasValue && parameter.StorageType == storage ? parameter :
            throw Invalid($"Native structural {key} is missing, unknown or has the wrong storage type.");
    }
    private static void SetAngle(FamilyInstance instance, double expected)
    {
        var parameter = ReadParameter(instance, BuiltInParameter.STRUCTURAL_BEND_DIR_ANGLE, StorageType.Double);
        var actual = parameter.AsDouble();
        if (double.IsFinite(actual) && Math.Abs(Math.Atan2(Math.Sin(actual - expected), Math.Cos(actual - expected))) <= 1e-10) return;
        if (parameter.IsReadOnly || !parameter.Set(expected)) throw Invalid("Revit refused the reviewed beam cross-section rotation.");
    }

    private static void SetLevelOffset(FamilyInstance instance, double offsetInternal, double desiredOffsetMm)
    {
        BuiltInParameter[] candidates = [
            BuiltInParameter.INSTANCE_FREE_HOST_OFFSET_PARAM,
            BuiltInParameter.INSTANCE_ELEVATION_PARAM,
            BuiltInParameter.FAMILY_BASE_LEVEL_OFFSET_PARAM
        ];
        foreach (var key in candidates)
        {
            var parameter = instance.get_Parameter(key);
            if (parameter is null || parameter.IsReadOnly || parameter.StorageType != StorageType.Double) continue;
            var current = parameter.AsDouble();
            if (double.IsFinite(current) && Math.Abs(current - offsetInternal) <= Mm(1e-6)) return;
            if (parameter.Set(offsetInternal)) return;
        }
        if (Math.Abs(desiredOffsetMm) > StructuralElementRules.PositionToleranceMm)
            throw Invalid($"Revit isolated foundation has no writable level offset parameter for requested offset {desiredOffsetMm:F3} mm.");
    }
}
