using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal sealed class HostedOpeningTypeChangeService
{
    private sealed record Change(long ElementId, HostedOpeningTypeReadback Before,
        HostedOpeningTypeReadback Expected, long[] Dependents, bool RequireFlushFrame, WindowGuard? Guard);
    private readonly List<Change> changes = [];

    internal static void Validate(Document doc, JsonElement op) => _ = Bind(doc, op);

    internal OperationReceipt Apply(Document doc, JsonElement op)
    {
        var change = Bind(doc, op);
        if (change.Before.Hosted.TypeId == change.Expected.Hosted.TypeId)
        {
            var unchanged = Readback(doc, change, "no-change");
            changes.Add(change);
            return new OperationReceipt([], []) { Evidence = unchanged };
        }

        var element = Instance(doc, change.ElementId);
        var symbol = doc.GetElement(new ElementId(change.Expected.Hosted.TypeId)) as FamilySymbol
            ?? throw Invalid("The reviewed target type is unavailable.");
        if (!symbol.IsActive)
        {
            symbol.Activate();
            doc.Regenerate();
        }
        // Autodesk IsValidType/ChangeTypeId sequence also used by bimwright/rvt-mcp's ChangeElementTypeHandler.
        var replacementId = element.ChangeTypeId(symbol.Id);
        if (replacementId != ElementId.InvalidElementId && replacementId.Value != change.ElementId)
            throw Invalid("Revit replaced the opening with a different element. Existing identity and references must be preserved.");
        doc.Regenerate();
        var evidence = Readback(doc, change, "after-type-change");
        changes.Add(change);
        return new OperationReceipt([], [change.ElementId]) { Evidence = evidence };
    }

    internal object? VerifyCompleted(Document doc, string phase) =>
        changes.Count == 0 ? null : changes.Select(change => Readback(doc, change, phase)).ToArray();

    private static Change Bind(Document doc, JsonElement op)
    {
        var element = Instance(doc, JsonDefaults.Int64(op, "elementId") ?? -1);
        var before = Snapshot(element);
        var typeId = JsonDefaults.Int64(op, "typeId") ?? -1;
        if (typeId <= 0 || doc.GetElement(new ElementId(typeId)) is not FamilySymbol symbol ||
            symbol.Category?.Id.Value != before.Hosted.CategoryId ||
            symbol.Family.FamilyPlacementType != FamilyPlacementType.OneLevelBasedHosted ||
            !element.IsValidType(symbol.Id))
            throw Invalid("The target must be a compatible, wall-hosted symbol in the same opening category.");
        var (widthMm, heightMm) = Size(symbol, symbol);
        var allowSizeChange = op.TryGetProperty("allowSizeChange", out var resize) && resize.ValueKind == JsonValueKind.True;
        var requireFlush = op.TryGetProperty("requireFlushFrame", out var flush) && flush.ValueKind == JsonValueKind.True;
        var hasExpectedOffset = op.TryGetProperty("expectedWindowFrameNormalOffsetMm", out _);
        var guarded = element.Category?.Id.Value == (long)BuiltInCategory.OST_Windows ? WindowContractFor(symbol) : null;
        if (hasExpectedOffset && guarded is null)
            throw Invalid("The exact setback guard requires a marked native coordination window as target.");
        WindowGuard? guard = null;
        if (guarded is not null)
        {
            if (allowSizeChange || requireFlush)
                throw Invalid("The centered-window replacement requires unchanged dimensions and cannot use the flush-frame switch.");
            var offset = guarded.OffsetMm;
            if (hasExpectedOffset &&
                Math.Abs(ParametricFamilyGeneratorRules.ReadWindowNormalOffsetMm(op, "expectedWindowFrameNormalOffsetMm") - offset) > .01)
                throw Invalid("The reviewed window setback differs from the generated family marker.");
            var current = ReadWindowIdentity(element);
            if (current.Kind != guarded.Kind)
                throw Invalid("Cannot replace a window with a different native opening/smoke role.");
            guard = new(guarded, ReadAperture(element), current);
        }
        var expected = ArchitecturePrimaryReadbackRules.ExpectedHostedOpeningType(before, typeId, widthMm, heightMm, allowSizeChange);
        return new(element.Id.Value, before, expected, Dependents(element), requireFlush, guard);
    }

    private static FamilyInstance Instance(Document doc, long id)
    {
        if (id <= 0 || doc.GetElement(new ElementId(id)) is not FamilyInstance instance ||
            instance.Category?.Id.Value is not ((long)BuiltInCategory.OST_Doors or (long)BuiltInCategory.OST_Windows) ||
            instance.Host is not Wall)
            throw Invalid("A wall-hosted door or window instance is required.");
        return instance;
    }

    private static HostedOpeningTypeReadback Snapshot(FamilyInstance element)
    {
        var (widthMm, heightMm) = Size(element, element.Symbol);
        return new(element.UniqueId, ArchitecturePrimaryReadbackService.ReadHosted(element), widthMm, heightMm,
            element.FacingFlipped, element.HandFlipped, element.Mirrored, element.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString());
    }

    private static (double WidthMm, double HeightMm) Size(Element element, FamilySymbol symbol)
    {
        double Read(BuiltInParameter key)
        {
            static double? Native(Element owner, BuiltInParameter parameter) =>
                owner.get_Parameter(parameter) is { HasValue: true, StorageType: StorageType.Double } p
                    ? JsonDefaults.InternalToMm(p.AsDouble()) : null;
            return ArchitecturalGeometryAuditRules.ResolveOpeningWidthMm(Native(element, key), Native(symbol, key))
                ?? throw Invalid("A finite nominal opening width and height are required.");
        }
        return (Read(BuiltInParameter.FAMILY_WIDTH_PARAM), Read(BuiltInParameter.FAMILY_HEIGHT_PARAM));
    }

    private static long[] Dependents(FamilyInstance element) =>
        element.GetDependentElements(null).Where(id => id != element.Id).Select(id => id.Value).Order().ToArray();

    private static object Readback(Document doc, Change change, string phase)
    {
        var element = Instance(doc, change.ElementId);
        var actual = Snapshot(element);
        ArchitecturePrimaryReadbackRules.RequireHostedOpeningType(change.Expected, actual);
        var dependents = Dependents(element).ToHashSet();
        if (change.Dependents.Any(id => !dependents.Contains(id)))
            throw Invalid("An existing logical dependent was lost from the hosted opening.");
        var frame = change.RequireFlushFrame ? VerifyFrame(element) : null;
        var window = change.Guard is { } guard ? VerifyGuardedWindow(element, guard) : null;
        return new { phase, elementId = change.ElementId, before = change.Before, native = actual, frame, window,
            preservedDependencyCount = change.Dependents.Length, nativeReadbackVerified = true, sideEffectsVerified = false };
    }

    private sealed record WindowContract(string Kind, double OffsetMm, int ExteriorAxisSign, bool IsPrototypeEq);
    private sealed record WindowIdentity(string Kind, int? Open, double SillMm, XYZ Facing, XYZ Hand, bool Pinned);
    private sealed record WindowGuard(WindowContract Target, WindowAperture Cut, WindowIdentity Original);
    private readonly record struct WindowAperture(double Left, double Right, double Bottom, double Top);
    private sealed record WindowWall(Wall Host, XYZ AxisOrigin, XYZ Tangent, XYZ Exterior, double CenterMm)
    {
        internal double Station(XYZ p) => JsonDefaults.InternalToMm((p - AxisOrigin).DotProduct(Tangent));
        internal double Normal(XYZ p) => JsonDefaults.InternalToMm(p.DotProduct(Exterior));
    }

    private static WindowContract? WindowContractFor(FamilySymbol symbol)
    {
        var kind = symbol.GetParameters(ParametricFamilyGeneratorRules.WindowKindParam);
        var offset = symbol.GetParameters(ParametricFamilyGeneratorRules.WindowOffsetParam);
        var axis = symbol.GetParameters(ParametricFamilyGeneratorRules.WindowExteriorAxisParam);
        var binding = symbol.GetParameters(ParametricFamilyGeneratorRules.WindowCenterBindingParam);
        if (kind.Count == 0 && offset.Count == 0 && axis.Count == 0 && binding.Count == 0) return null;
        if (kind.Count != 1 || offset.Count != 1 || axis.Count != 1 ||
            kind[0].StorageType != StorageType.String || offset[0].StorageType != StorageType.Double ||
            axis[0].StorageType != StorageType.Double || !kind[0].HasValue || !offset[0].HasValue || !axis[0].HasValue ||
            kind[0].AsString() is not ("hosted_window" or "hosted_smoke_awning") ||
            !ParametricFamilyGeneratorRules.IsWindowNormalOffset(offset[0].AsDouble()) || axis[0].AsDouble() is not (-1 or 1))
            throw Invalid("Incomplete or invalid generated window center/intent markers.");
        if (binding.Count != 0 && (binding.Count != 1 || binding[0] is not { StorageType: StorageType.String, HasValue: true } ||
            binding[0].AsString() != ParametricFamilyGeneratorRules.WindowEqBinding))
            throw Invalid("Unsupported or ambiguous generated window center constraint marker.");
        return new(kind[0].AsString(), offset[0].AsDouble(), (int)axis[0].AsDouble(), binding.Count == 1);
    }

    private static WindowIdentity ReadWindowIdentity(FamilyInstance element)
    {
        var contract = WindowContractFor(element.Symbol);
        var opened = element.GetParameters("开启排烟扇");
        var closed = element.GetParameters("关闭排烟扇");
        string kind;
        int? state = null;
        if (opened.Count != 0 || closed.Count != 0)
        {
            if (opened.Count != 1 || closed.Count != 1 ||
                opened[0] is not { StorageType: StorageType.Integer, HasValue: true } ||
                closed[0] is not { StorageType: StorageType.Integer, HasValue: true } ||
                opened[0].AsInteger() is not (0 or 1) || opened[0].AsInteger() + closed[0].AsInteger() != 1)
                throw Invalid("Native sash state is missing or not mutually exclusive.");
            kind = "hosted_smoke_awning";
            state = opened[0].AsInteger();
        }
        else
        {
            var names = element.Symbol.FamilyName + " " + element.Symbol.Name;
            var identifiedFixed = names.Contains("固定窗", StringComparison.Ordinal) ||
                names.Contains("普通窗", StringComparison.Ordinal) || names.Contains("fixed window", StringComparison.OrdinalIgnoreCase);
            if (names.Contains("排烟", StringComparison.Ordinal) || names.Contains("上悬", StringComparison.Ordinal) ||
                names.Contains("smoke", StringComparison.OrdinalIgnoreCase) || names.Contains("awning", StringComparison.OrdinalIgnoreCase) ||
                (contract is null && !identifiedFixed))
                throw Invalid("Window opening intent is not explicitly verified as fixed or as a native smoke sash.");
            kind = "hosted_window";
        }
        if (contract is not null && contract.Kind != kind)
            throw Invalid("Native window opening behavior differs from the family intent marker.");
        var sill = element.get_Parameter(BuiltInParameter.INSTANCE_SILL_HEIGHT_PARAM);
        if (sill is not { HasValue: true, StorageType: StorageType.Double } || !double.IsFinite(sill.AsDouble()))
            throw Invalid("Native sill evidence is unavailable.");
        return new(kind, state, JsonDefaults.InternalToMm(sill.AsDouble()), element.FacingOrientation.Normalize(),
            element.HandOrientation.Normalize(), element.Pinned);
    }

    private static WindowWall ReadWindowWall(FamilyInstance element)
    {
        if (element.Host is not Wall wall || wall.Location is not LocationCurve { Curve: Line { IsBound: true } axis } ||
            Math.Abs(axis.Direction.Z) > 1e-8 || Math.Abs(wall.Orientation.Z) > 1e-8 ||
            Math.Abs(axis.Direction.DotProduct(wall.Orientation)) > 1e-8)
            throw Invalid("Centered windows require a straight horizontal wall with opposite vertical shell planes.");
        var a = ParametricFamilyGeneratorService.HostedWindowFaceStationsMm(wall, ShellLayerType.Interior);
        var b = ParametricFamilyGeneratorService.HostedWindowFaceStationsMm(wall, ShellLayerType.Exterior);
        if (a.Length == 0 || b.Length == 0) throw Invalid("Native wall exterior/interior face evidence is missing.");
        var midpoint = (a.Average() + b.Average()) / 2;
        var center = ParametricFamilyGeneratorRules.RequireWindowFrameCenterMm(a, b, [midpoint], 0);
        return new(wall, axis.GetEndPoint(0), axis.Direction.Normalize(), wall.Orientation.Normalize(), center);
    }

    private static WindowAperture ReadAperture(FamilyInstance element)
    {
        // Directly inspect both wall-shell inner loops. A window's decorative bounds or a
        // nominal width/height alone do not certify its actual aperture.
        var frame = ReadWindowWall(element);
        if (element.Location is not LocationPoint origin) throw Invalid("No native window station.");
        var wanted = frame.Station(origin.Point);
        var (nominalWidth, nominalHeight) = Size(element, element.Symbol);
        var wallLength = JsonDefaults.InternalToMm(((LocationCurve)frame.Host.Location).Curve.Length);
        WindowAperture Side(ShellLayerType side)
        {
            var candidates = new List<WindowAperture>();
            var observed = new List<string>();
            foreach (var r in HostObjectUtils.GetSideFaces(frame.Host, side))
            {
                if (frame.Host.GetGeometryObjectFromReference(r) is not PlanarFace plane)
                    throw Invalid("No planar native aperture surface.");
                var loops = plane.GetEdgesAsCurveLoops();
                if (loops.Count == 1 && loops[0].All(e => e is Line { IsBound: true }))
                {
                    // A hosted cut that touches the wall end is a notch in the native
                    // outside ring, not an inner loop. Both faces must still match.
                    var ring = loops[0].Select(e => e.GetEndPoint(0))
                        .Select(p => (frame.Station(p), JsonDefaults.InternalToMm(p.Z))).ToArray();
                    foreach (var notch in ArchitecturePrimaryReadbackRules.ReadWallEndNotches(
                        ring, wallLength, wanted, nominalWidth, nominalHeight))
                    {
                        var match = new WindowAperture(notch.Left, notch.Right, notch.Bottom, notch.Top);
                        if (!candidates.Any(c => SameAperture(c, match))) candidates.Add(match);
                    }
                }
                if (loops.Count < 2)
                {
                    observed.Add($"shell face with {loops.Count} loop(s): " + string.Join(" / ", loops.Select(l =>
                    {
                        var p = l.Select(e => e.GetEndPoint(0)).ToArray();
                        return FormattableString.Invariant($"{p.Length} edges; x [{p.Min(frame.Station):F2},{p.Max(frame.Station):F2}] z [{p.Min(v => JsonDefaults.InternalToMm(v.Z)):F2},{p.Max(v => JsonDefaults.InternalToMm(v.Z)):F2}]");
                    })));
                    continue;
                }
                // The largest simple face ring is its outside boundary. An unclosed notch
                // at an edge is not evidence for a four-sided aperture.
                static double Area(CurveLoop loop)
                {
                    var starts = loop.Select(c => c.GetEndPoint(0)).ToArray();
                    double area = 0;
                    for (var i = 1; i + 1 < starts.Length; i++)
                        area += (starts[i] - starts[0]).CrossProduct(starts[i + 1] - starts[0]).GetLength();
                    return area;
                }
                foreach (var loop in loops.OrderByDescending(Area).Skip(1))
                {
                    var lines = loop.OfType<Line>().Where(l => l.IsBound).ToArray();
                    var seenPoints = loop.Select(e => e.GetEndPoint(0)).ToArray();
                    if (seenPoints.Length != 0)
                        observed.Add(FormattableString.Invariant(
                            $"loop {seenPoints.Length} edges; x [{seenPoints.Min(frame.Station):F2},{seenPoints.Max(frame.Station):F2}] z [{seenPoints.Min(v => JsonDefaults.InternalToMm(v.Z)):F2},{seenPoints.Max(v => JsonDefaults.InternalToMm(v.Z)):F2}]"));
                    if (lines.Length != 4 || loop.Count() != 4) continue;
                    var p = lines.Select(l => l.GetEndPoint(0)).ToArray();
                    var t = p.Select(frame.Station).ToArray();
                    var z = p.Select(v => JsonDefaults.InternalToMm(v.Z)).ToArray();
                    var low = t.Min(); var high = t.Max(); var bottom = z.Min(); var top = z.Max();
                    if (high - low <= .2 || top - bottom <= .2 || Math.Abs((low + high) / 2 - wanted) > 2 ||
                        lines.Any(l => Math.Abs(l.Direction.DotProduct(frame.Tangent)) < .999999 &&
                            Math.Abs(l.Direction.DotProduct(XYZ.BasisZ)) < .999999) ||
                        t.Zip(z).Any(v => (Math.Abs(v.First - low) > .10 && Math.Abs(v.First - high) > .10) ||
                            (Math.Abs(v.Second - bottom) > .10 && Math.Abs(v.Second - top) > .10)))
                        continue;
                    var match = new WindowAperture(low, high, bottom, top);
                    if (!candidates.Any(c => SameAperture(c, match))) candidates.Add(match);
                }
            }
            return candidates.Count == 1 ? candidates[0] :
                throw Invalid(FormattableString.Invariant(
                    $"Exact native aperture not unique for window {element.Id.Value}, host {frame.Host.Id.Value}, {side}, station {wanted:F2} mm, matches {candidates.Count}: {string.Join("; ", observed.Take(12))}."));
        }
        var exterior = Side(ShellLayerType.Exterior);
        if (!SameAperture(exterior, Side(ShellLayerType.Interior)))
            throw Invalid("Opposite host-side aperture contours disagree.");
        return exterior;
    }

    private static bool SameAperture(WindowAperture a, WindowAperture b) =>
        Math.Abs(a.Left - b.Left) <= .5 && Math.Abs(a.Right - b.Right) <= .5 &&
        Math.Abs(a.Bottom - b.Bottom) <= .5 && Math.Abs(a.Top - b.Top) <= .5;

    private static object VerifyGuardedWindow(FamilyInstance element, WindowGuard guard)
    {
        var native = ReadWindowIdentity(element);
        var cut = ReadAperture(element);
        var wall = ReadWindowWall(element);
        if (WindowContractFor(element.Symbol) != guard.Target || native.Kind != guard.Original.Kind ||
            native.Open != guard.Original.Open || native.Pinned != guard.Original.Pinned || Math.Abs(native.SillMm - guard.Original.SillMm) > .1 ||
            native.Facing.DotProduct(guard.Original.Facing) < .999999 || native.Hand.DotProduct(guard.Original.Hand) < .999999 ||
            !SameAperture(guard.Cut, cut) ||
            (guard.Target.IsPrototypeEq
                ? element.GetReferenceByName(ParametricFamilyGeneratorRules.WindowEqDatum) is null
                : element.GetReferences(FamilyInstanceReferenceType.CenterFrontBack) is not { Count: 1 }))
            throw Invalid("Window sill, rectangular aperture, facing/hand, native center reference or opening state changed.");
        var facing = element.GetTransform().OfVector(guard.Target.ExteriorAxisSign * XYZ.BasisY).Normalize();
        var projected = facing.DotProduct(wall.Exterior);
        if (Math.Abs(projected) < .999999) throw Invalid("The generated frame setback axis is not the host orientation.");
        var expected = wall.CenterMm + Math.Sign(projected) * guard.Target.OffsetMm;

        bool Style(GeometryObject geometry, string name) =>
            element.Document.GetElement(geometry.GraphicsStyleId) is GraphicsStyle s && s.GraphicsStyleCategory?.Name == name;
        IEnumerable<(GeometryObject Geometry, Transform Transform)> Native(GeometryElement g, Transform transform)
        {
            foreach (var item in g)
            {
                if (item is GeometryInstance instance)
                    foreach (var child in Native(instance.GetSymbolGeometry(), transform.Multiply(instance.Transform)))
                        yield return child;
                else yield return (item, transform);
            }
        }
        using var solidOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
        using var geometry = element.get_Geometry(solidOpts);
        var points = geometry is null ? [] : Native(geometry, Transform.Identity)
            .Where(o => o.Geometry is Solid { Volume: > 1e-10 } solid &&
                (Style(solid, ParametricFamilyGeneratorRules.WindowFrameEvidence) ||
                solid.Faces.Cast<Face>().Any(f => Style(f, ParametricFamilyGeneratorRules.WindowFrameEvidence))))
            .SelectMany(o => ((Solid)o.Geometry).Edges.Cast<Edge>().SelectMany(e => e.Tessellate())
                .Select(p => o.Transform.OfPoint(p))).ToArray();
        if (points.Length == 0 || !ParametricFamilyGeneratorRules.MatchesWindowFrameCenter(expected,
            points.Min(wall.Normal), points.Max(wall.Normal)) ||
            points.Min(wall.Station) < cut.Left - 1 || points.Max(wall.Station) > cut.Right + 1 ||
            points.Min(p => JsonDefaults.InternalToMm(p.Z)) < cut.Bottom - 1 ||
            points.Max(p => JsonDefaults.InternalToMm(p.Z)) > cut.Top + 1)
            throw Invalid("Cannot verify fixed native window jamb solids centered and contained in the aperture.");

        var views = NativeCollector.Run(element.Document,_c => _c.OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
            .Where(v => !v.IsTemplate && v.ViewType == ViewType.FloorPlan && v.GenLevel?.Id == element.LevelId)
            .OrderBy(v => v.Id.Value).Take(24).ToArray());
        foreach (var view in views)
        {
            using var opts = new Options { View = view };
            using var planGeometry = element.get_Geometry(opts);
            if (planGeometry is null) continue;
            var jambs = Native(planGeometry, Transform.Identity)
                .Where(o => o.Geometry is Line { IsBound: true } &&
                    Style(o.Geometry, ParametricFamilyGeneratorRules.WindowPlanEvidence))
                .Select(o => Enumerable.Range(0, 2).Select(i => o.Transform.OfPoint(((Line)o.Geometry).GetEndPoint(i))).ToArray())
                .ToArray();
            if (jambs.Length != 2 || jambs.SelectMany(j => j).Any(p =>
                Math.Abs(wall.Normal(p) - expected) > ParametricFamilyGeneratorRules.WindowCenterToleranceMm) ||
                !jambs.Any(j => Math.Abs(j.Min(wall.Station) - cut.Left) <= 2) ||
                !jambs.Any(j => Math.Abs(j.Max(wall.Station) - cut.Right) <= 2))
                continue;
            return new { frameNormalOffsetMm = guard.Target.OffsetMm, frameCenterMm = expected,
                native.Kind, native.SillMm, native.Open, nativeAperture = cut, fixedFrameVerified = true,
                planJambsVerified = true, planViewId = view.Id.Value, planJambCount = jambs.Length };
        }
        throw Invalid("No host-level native plan exposes the verified jamb symbols; replacement must be rolled back.");
    }

    private static object VerifyFrame(FamilyInstance element)
    {
        if (element.Host is not Wall wall || wall.Location is not LocationCurve { Curve: Line axis } ||
            Math.Abs(axis.Direction.Z) > 1e-8 || Math.Abs(wall.Orientation.Z) > 1e-8)
            throw Invalid("Flush frame evidence requires a straight horizontal wall axis and vertical side faces.");
        var origin = axis.GetEndPoint(0);
        var tangent = axis.Direction.Normalize();
        var normal = wall.Orientation.Normalize();
        double Project(XYZ p, XYZ basis) => JsonDefaults.InternalToMm((p-origin).DotProduct(basis));
        double ReadWallFace(ShellLayerType side)
        {
            var refs = HostObjectUtils.GetSideFaces(wall, side);
            var terms = new List<double>();
            foreach (var reference in refs)
            {
                if (wall.GetGeometryObjectFromReference(reference) is not PlanarFace face ||
                    Math.Abs(face.FaceNormal.DotProduct(normal)) < .999999)
                    throw Invalid("Wall side face is not a verified parallel plane.");
                terms.Add(Project(face.Origin, normal));
            }
            if (terms.Count == 0 || terms.Max()-terms.Min()>.1)
                throw Invalid("Wall side has no unique verified face plane.");
            return terms[0];
        }
        IEnumerable<XYZ> Vertices(GeometryElement geometry, Transform xf)
        {
            foreach (var item in geometry)
                if (item is GeometryInstance nested)
                {
                    foreach (var p in Vertices(nested.GetSymbolGeometry(), xf.Multiply(nested.Transform))) yield return p;
                }
                else if (item is Solid { Edges.Size: > 0 } solid && solid.Volume > 1e-10)
                    foreach (Edge edge in solid.Edges)
                        foreach (var p in edge.Tessellate()) yield return xf.OfPoint(p);
        }
        var a = ReadWallFace(ShellLayerType.Interior);
        var b = ReadWallFace(ShellLayerType.Exterior);
        using var geomOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
        using var geometry = element.get_Geometry(geomOpts);
        var points = geometry is null ? [] : Vertices(geometry, Transform.Identity).ToArray();
        if (points.Length == 0) throw Invalid("No native frame solids were available.");
        var faceMin = points.Min(p=>Project(p, normal));
        var faceMax = points.Max(p=>Project(p, normal));
        var bodyMin = points.Min(p=>Project(p, tangent));
        var bodyMax = points.Max(p=>Project(p, tangent));
        var length = Project(axis.GetEndPoint(1), tangent);
        if (!ArchitecturePrimaryReadbackRules.IsFlushFrame(a,b,faceMin,faceMax,0,length,bodyMin,bodyMax))
            throw Invalid($"Native frame did not fit both wall faces and ends: wall faces {a:F3}/{b:F3}, frame {faceMin:F3}/{faceMax:F3}, axis {bodyMin:F3}/{bodyMax:F3} of {length:F3} mm.");
        return new { wallFaceAMm=a, wallFaceBMm=b, frameMinNormalMm=faceMin, frameMaxNormalMm=faceMax,
            hostLengthMm=length, bodyStartMm=bodyMin, bodyEndMm=bodyMax, verified=true };
    }

    private static BridgeException Invalid(string message) => new("invalid_hosted_opening_type_change", message);
}
