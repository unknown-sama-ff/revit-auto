using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Disk-only native authoring. Keeps the source project and its family definition untouched.
internal static class SurfaceAlarmFamilyGeneratorService
{
    private const int MaxForms = 24;
    private static BridgeException Invalid(string message) => new("surface_alarm_family", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);
    private static double FromMm(double feet) => UnitUtils.ConvertFromInternalUnits(feet, UnitTypeId.Millimeters);

    private sealed record SolidState(double Volume, double SurfaceArea, int FaceCount, int EdgeCount, string Materials, XYZ Min, XYZ Max);
    private sealed record FormState(long Id, string Kind, IReadOnlyList<SolidState> Solids);
    private sealed record PortState(long Id, XYZ Origin, XYZ X, XYZ Y, XYZ Z, Domain Domain, string SystemClass);
    private sealed record PlaneState(long Id, XYZ Origin, XYZ Normal);
    private sealed record AnnotationState(long Id, long SymbolId, XYZ Origin, XYZ X, XYZ Y, XYZ Z);
    private sealed record Snapshot(IReadOnlyList<FormState> Forms, PortState Port, IReadOnlyList<PlaneState> Planes,
        string TypeName, string[] Types, AnnotationState[] Annotations);
    private sealed class StopOnWarning : IFailuresPreprocessor
    {
        public List<string> Messages { get; } = new();
        public FailureProcessingResult PreprocessFailures(FailuresAccessor accessor)
        {
            foreach (var failure in accessor.GetFailureMessages()) Messages.Add(failure.GetDescriptionText());
            return Messages.Count == 0 ? FailureProcessingResult.Continue : FailureProcessingResult.ProceedWithRollBack;
        }
    }

    public static object Execute(Document project, JsonElement request, string documentIdentity, long revision)
    {
        if (project.IsFamilyDocument || project.IsModifiable || project.IsReadOnly ||
            JsonDefaults.String(request, "documentIdentity") != documentIdentity ||
            !request.TryGetProperty("expectedRevision", out var expectedRevision) || !expectedRevision.TryGetInt64(out var requestedRevision) ||
            requestedRevision != revision)
            throw Invalid("A matching, unmodified-by-transaction project identity and revision are required.");
        if (!request.TryGetProperty("symbolId", out var id) || !id.TryGetInt64(out var symbolId) || symbolId <= 0 ||
            project.GetElement(new ElementId(symbolId)) is not FamilySymbol symbol ||
            symbol.Category?.Id.Value != (long)BuiltInCategory.OST_FireAlarmDevices ||
            symbol.Family.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased || !symbol.Family.IsEditable || symbol.Family.IsInPlace)
            throw Invalid("The source must be an editable WorkPlaneBased Fire Alarm Devices family symbol.");
        var offsetMm = PlanRules.Number(request, "offsetMm");
        var sourceFrontZMm = PlanRules.Number(request, "sourceFrontZMm");
        var allowFixedGeometry = JsonDefaults.Bool(request, "allowFixedGeometry");
        if (!double.IsFinite(sourceFrontZMm) || sourceFrontZMm is < 1 or > 1000)
            throw Invalid("Supply the positive detector front local Z from native placed geometry (sourceFrontZMm).");
        if (!double.IsFinite(offsetMm) || offsetMm is < .1 or > 50) throw Invalid("offsetMm must be from 0.1 to 50 mm, along positive family-local Z.");
        var rawPath = JsonDefaults.String(request, "outputRfaPath") ?? "";
        if (!Path.IsPathFullyQualified(rawPath) || rawPath.StartsWith(@"\\", StringComparison.Ordinal))
            throw Invalid("Specify a fully qualified, local .rfa destination.");
        var path = Path.GetFullPath(rawPath);
        var name = Path.GetFileNameWithoutExtension(path);
        if (!string.Equals(Path.GetExtension(path), ".rfa", StringComparison.OrdinalIgnoreCase) ||
            !BimGovernanceRules.IsSafeExportName(name) || string.Equals(name, symbol.Family.Name, StringComparison.OrdinalIgnoreCase) ||
            new DriveInfo(Path.GetPathRoot(path)!).DriveType != DriveType.Fixed)
            throw Invalid("Destination must be a new, distinctly named .rfa on a fixed local drive.");
        var directory = new DirectoryInfo(Path.GetDirectoryName(path)!);
        if (!directory.Exists) throw Invalid("The approved output directory must already exist.");
        for (DirectoryInfo? parent = directory; parent is not null; parent = parent.Parent)
            if (parent.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw Invalid("The output may not traverse a reparse point.");
        if (File.Exists(path) || Directory.Exists(path)) throw Invalid("The output already exists; overwriting is not allowed.");
        var symbolName = symbol.Name;
        var familyId = symbol.Family.Id.Value;
        var initialProjectModified = project.IsModified;
        var token = Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new
        {
            documentIdentity, revision, symbolId, familyId, symbol.UniqueId, symbolName, path, offsetMm, sourceFrontZMm, allowFixedGeometry
        })));
        if (!request.TryGetProperty("preview", out var preview) || preview.ValueKind != JsonValueKind.False)
            return new { preview = true, approvalToken = token, sourceFamilyId = familyId, sourceSymbolId = symbolId,
                sourceType = symbolName, outputRfaPath = path, offsetMm, sourceFrontZMm, allowFixedGeometry, writesProject = false };
        if (!JsonDefaults.Bool(request, "approvedInChat") || JsonDefaults.String(request, "approvalToken") != token)
            throw Invalid("Writing the exact destination requires explicit chat approval and its matching preview token.");

        var stage = Directory.CreateDirectory(Path.Combine(directory.FullName, ".surface-alarm-" + Guid.NewGuid().ToString("N")));
        try
        {
            var stagedPath = Path.Combine(stage.FullName, Path.GetFileName(path));
            object evidence;
            var open = project.Application.Documents.Cast<Document>().ToArray();
            var family = project.EditFamily(symbol.Family);
            if (!family.IsFamilyDocument || family.Equals(project) || open.Any(d => d.Equals(family)))
                throw Invalid("Revit did not return an isolated, newly opened family editor document.");
            try
            {
                evidence = CorrectIsolated(family, symbolName, offsetMm, sourceFrontZMm, allowFixedGeometry);
                using var save = new SaveAsOptions { OverwriteExistingFile = false, MaximumBackups = 1 };
                family.SaveAs(stagedPath, save);
            }
            finally
            {
                if (!family.Close(false)) throw Invalid("The isolated family document could not close; no file was published.");
            }
            if (project.IsModified != initialProjectModified || RevitCommandRouter.Revision(project) != revision ||
                RevitCommandRouter.Identity(project) != documentIdentity || new FileInfo(stagedPath).Length <= 0)
                throw Invalid("The isolated family artifact or source project baseline could not be verified.");
            string sha256;
            using (var bytes = File.OpenRead(stagedPath)) sha256 = Convert.ToHexString(SHA256.HashData(bytes));
            File.Move(stagedPath, path, false);
            return new { preview = false, outputRfaPath = path, outputSha256 = sha256, sourceFamilyId = familyId,
                sourceSymbolId = symbolId, sourceType = symbolName, offsetMm, writesProject = false, evidence };
        }
        finally
        {
            // The only files here belong to this writer; never recurse or delete the destination.
            foreach (var file in stage.EnumerateFiles()) file.Delete();
            stage.Delete(false);
        }
    }

    private static object CorrectIsolated(Document family, string symbolName, double offsetMm, double sourceFrontZMm, bool allowFixedGeometry)
    {
        var owner = family.OwnerFamily;
        if (owner?.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_FireAlarmDevices ||
            owner.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased)
            throw Invalid("The isolated family lost its native category or placement.");
        var manager = family.FamilyManager;
        var types = manager.Types.Cast<FamilyType>().ToArray();
        if (types.Length != 1 || types[0].Name != symbolName)
            throw Invalid("Only one explicitly reviewed embedded family type is supported.");
        var delta = new XYZ(0, 0, Mm(offsetMm));
        var original = Read(family, manager);
        var (before, templateHost) = SeparateMountingGeometry(original, delta.Z, Mm(sourceFrontZMm));
        var beforeSolidMin = before.Forms.SelectMany(f => f.Solids).Min(s => s.Min.Z);
        if (Math.Abs(beforeSolidMin + delta.Z) > Mm(.1) || Math.Abs(before.Port.Origin.Z + delta.Z) > Mm(.1))
            throw Invalid($"Reviewed correction does not match existing geometry/connector: minZ={FromMm(beforeSolidMin):G8} mm, connectorZ={FromMm(before.Port.Origin.Z):G8} mm.");
        var formIds = before.Forms.Select(f => new ElementId(f.Id)).ToArray();
        var backing = before.Planes.Where(p => Math.Abs(Math.Abs(p.Normal.Z) - 1) < 1e-8 &&
            Math.Abs(p.Origin.Z - beforeSolidMin) < Mm(.1)).Select(p => new ElementId(p.Id)).ToArray();
        var attempts = new List<(string Name, Action Apply)>();
        void Move(string name, ElementId[] ids) => attempts.Add((name, () =>
            ElementTransformUtils.MoveElements(family, ids, delta)));
        void MoveThenRehost(string name, Action move) => attempts.Add((name, () =>
        {
            move();
            family.Regenerate();
            RestoreConnectorSeat(family, before.Port, formIds, delta);
        }));
        if (backing.Length == 1) Move("backing-reference", backing);
        Move("source-solids", formIds);
        Move("source-solids-and-connector", formIds.Append(new ElementId(before.Port.Id)).ToArray());
        if (backing.Length == 1)
        {
            Move("backing-and-source-solids", backing.Concat(formIds).ToArray());
            Move("backing-source-solids-and-connector", backing.Concat(formIds).Append(new ElementId(before.Port.Id)).ToArray());
        }
        MoveThenRehost("separate-native-forms-rehost", () =>
        {
            foreach (var id in formIds)
                ElementTransformUtils.MoveElement(family, id, delta);
        });
        MoveThenRehost("form-native-offsets-rehost", () =>
        {
            var elements = formIds.Select(id => family.GetElement(id)).ToArray();
            if (!elements.OfType<Extrusion>().Any() && !elements.OfType<Blend>().Any())
                throw Invalid("No native extrusion or blend offsets are available.");
            foreach (var item in elements)
            {
                if (item is Extrusion e && e.Sketch?.SketchPlane is SketchPlane plane &&
                    Math.Abs(Math.Abs(plane.GetPlane().Normal.Z) - 1) < 1e-8)
                {
                    var displacement = delta.Z * Math.Sign(plane.GetPlane().Normal.Z);
                    var start = e.StartOffset;
                    var end = e.EndOffset;
                    // Keep each intermediate solid nondegenerate.
                    e.EndOffset = end + displacement;
                    e.StartOffset = start + displacement;
                }
                else if (item is Blend b && b.BottomSketch?.SketchPlane is SketchPlane blendPlane &&
                    Math.Abs(Math.Abs(blendPlane.GetPlane().Normal.Z) - 1) < 1e-8)
                {
                    var displacement = delta.Z * Math.Sign(blendPlane.GetPlane().Normal.Z);
                    var start = b.BottomOffset;
                    var end = b.TopOffset;
                    b.TopOffset = end + displacement;
                    b.BottomOffset = start + displacement;
                }
                else if (item is GenericForm form)
                    ElementTransformUtils.MoveElement(family, form.Id, delta);
                else throw Invalid("A reviewed form disappeared.");
            }
        });
        var failed = new List<string>();
        Dictionary<long, long>? replacementMap = null;
        if (allowFixedGeometry)
            attempts.Add(("fixed-single-size-exact-brep-rehost", () =>
                replacementMap = ReplaceWithTranslatedNativeSolids(family, manager, before, formIds, delta)));
        foreach (var attempt in attempts)
        {
            using var tx = new Transaction(family, "Correct isolated face-mounted alarm device");
            if (tx.Start() != TransactionStatus.Started) throw Invalid("Native family transaction did not start.");
            var guard = new StopOnWarning();
            using (var options = tx.GetFailureHandlingOptions())
                tx.SetFailureHandlingOptions(options.SetFailuresPreprocessor(guard).SetClearAfterRollback(true));
            try
            {
                attempt.Apply();
                family.Regenerate();
                var after = RequireStationaryTemplateHost(Read(family, manager), templateHost);
                RequireTranslation(before, RebindFixedForms(after, replacementMap), delta, backing.Length == 1 ? backing[0].Value : null);
                if (tx.Commit() != TransactionStatus.Committed)
                    throw Invalid(guard.Messages.Count == 0 ? "Native family transaction did not commit." : string.Join("; ", guard.Messages));
                var committed = RequireStationaryTemplateHost(Read(family, manager), templateHost);
                RequireTranslation(before, RebindFixedForms(committed, replacementMap), delta, backing.Length == 1 ? backing[0].Value : null);
                return new { method = attempt.Name, fixedSingleSizeGeometry = replacementMap is not null,
                    resizingSupported = replacementMap is null, replacementFormIds = replacementMap,
                    checkedFormCount = committed.Forms.Count,
                    checkedSolidCount = committed.Forms.Sum(f => f.Solids.Count), templateHostFormId = templateHost?.Id,
                    solidMinZMm = FromMm(committed.Forms.SelectMany(f => f.Solids).Min(s => s.Min.Z)),
                    solidMaxZMm = FromMm(committed.Forms.SelectMany(f => f.Solids).Max(s => s.Max.Z)),
                    connectorZMm = FromMm(committed.Port.Origin.Z), committed.Port.SystemClass, attempts = failed };
            }
            catch (Exception ex) when (ex is BridgeException or Autodesk.Revit.Exceptions.ArgumentException or Autodesk.Revit.Exceptions.InvalidOperationException)
            {
                if (tx.GetStatus() == TransactionStatus.Started && tx.RollBack() != TransactionStatus.RolledBack) throw;
                if (tx.GetStatus() != TransactionStatus.RolledBack) throw;
                failed.Add(attempt.Name + ": " + ex.Message);
            }
        }
        throw Invalid("No verified native correction; no family output was written. " + string.Join(" | ", failed));
    }

    // A face-based RFA may expose its mock fixture as an editable GenericForm.
    // It is not device geometry. Recognize only a single stationary fixture that
    // envelops the separate connector-adjacent detector envelope from behind.
    private static (Snapshot Device, FormState? TemplateHost) SeparateMountingGeometry(
        Snapshot original, double retreat, double front)
    {
        var tolerance = Mm(.1);
        var forms = original.Forms;
        bool DeviceEnvelope(IReadOnlyList<FormState> subset)
        {
            if (subset.Count == 0) return false;
            var solids = subset.SelectMany(f => f.Solids).ToArray();
            return Math.Abs(solids.Min(x => x.Min.Z) + retreat) <= tolerance &&
                Math.Abs(solids.Max(x => x.Max.Z) - front) <= tolerance &&
                solids.All(x => x.Min.X >= original.Port.Origin.X - Mm(150) &&
                    x.Max.X <= original.Port.Origin.X + Mm(150) &&
                    x.Min.Y >= original.Port.Origin.Y - Mm(150) &&
                    x.Max.Y <= original.Port.Origin.Y + Mm(150));
        }
        if (DeviceEnvelope(forms)) return (original, null);
        var alternatives = new List<(Snapshot, FormState)>();
        foreach (var candidate in forms)
        {
            if (candidate.Solids.Count != 1) continue;
            var testHost = candidate.Solids[0];
            if (Math.Abs(testHost.Max.Z) > tolerance || testHost.Min.Z >= -retreat - Mm(30)) continue;
            var device = forms.Where(f => f.Id != candidate.Id).ToArray();
            if (!DeviceEnvelope(device)) continue;
            var solids = device.SelectMany(f => f.Solids).ToArray();
            if (testHost.Min.X > solids.Min(s => s.Min.X) - Mm(10) ||
                testHost.Min.Y > solids.Min(s => s.Min.Y) - Mm(10) ||
                testHost.Max.X < solids.Max(s => s.Max.X) + Mm(10) ||
                testHost.Max.Y < solids.Max(s => s.Max.Y) + Mm(10)) continue;
            alternatives.Add((original with { Forms = device }, candidate));
        }
        if (alternatives.Count != 1)
        {
            var observed = string.Join("; ", forms.Select(f => string.Join(", ", f.Solids.Select(s =>
                $"{f.Id}: x={FromMm(s.Min.X):G6}..{FromMm(s.Max.X):G6}, y={FromMm(s.Min.Y):G6}..{FromMm(s.Max.Y):G6}, z={FromMm(s.Min.Z):G6}..{FromMm(s.Max.Z):G6} mm"))));
            throw Invalid($"Could not separate a unique native mounting fixture from the reviewed detector; form bounds: {observed}.");
        }
        return alternatives[0];
    }

    private static Snapshot RequireStationaryTemplateHost(Snapshot snapshot, FormState? templateHost)
    {
        if (templateHost is null) return snapshot;
        var host = snapshot.Forms.SingleOrDefault(f => f.Id == templateHost.Id);
        if (host is null || host.Solids.Count != 1 || templateHost.Solids.Count != 1)
            throw Invalid("The editor mounting fixture changed membership.");
        var original = templateHost.Solids[0];
        var current = host.Solids[0];
        if (original.Min.DistanceTo(current.Min) > Mm(.1) || original.Max.DistanceTo(current.Max) > Mm(.1) ||
            Math.Abs(original.Volume - current.Volume) > original.Volume * 1e-8)
            throw Invalid("The editor mounting fixture moved or changed shape.");
        return snapshot with { Forms = snapshot.Forms.Where(f => f.Id != templateHost.Id).ToArray() };
    }

    private static Snapshot Read(Document doc, FamilyManager manager)
    {
        using var allForms = new FilteredElementCollector(doc);
        using var allPorts = new FilteredElementCollector(doc);
        using var allPlanes = new FilteredElementCollector(doc);
        using var allNested = new FilteredElementCollector(doc);
        using var allImports = new FilteredElementCollector(doc);
        if (allImports.OfClass(typeof(ImportInstance)).Any())
            throw Invalid("Imported geometry is not supported by the isolated correction.");
        var nested = allNested.OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>().OrderBy(n => n.Id.Value).Take(25).ToArray();
        if (nested.Length>24) throw Invalid("Nested annotation bound exceeded.");
        using var nestedOptions = new Options { DetailLevel = ViewDetailLevel.Fine, IncludeNonVisibleObjects = false };
        bool IsNonSolid(GeometryElement? geometry, int depth)
        {
            if (depth > 6) return false;
            if (geometry is null) return true;
            foreach (var g in geometry)
                if (g is Mesh || g is Solid solid && solid.Faces.Size>0 && solid.Volume>0 ||
                    g is GeometryInstance instance && !IsNonSolid(instance.GetInstanceGeometry(),depth+1)) return false;
            return true;
        }
        var annotations = nested.Select(n =>
        {
            // View-based schematic markers can contain annotation meshes or zero-thickness
            // solids, but do not participate in the model-space mounting assembly.
            var schematic = n.Category?.Id.Value == (long)BuiltInCategory.OST_GenericAnnotation &&
                n.Symbol.Family.FamilyPlacementType == FamilyPlacementType.ViewBased;
            var hasPorts = n.MEPModel?.ConnectorManager?.Connectors.Size > 0;
            if (hasPorts || (!schematic &&
                (n.Category?.Id.Value != (long)BuiltInCategory.OST_DetailComponents ||
                 !IsNonSolid(n.get_Geometry(nestedOptions), 0))))
                throw Invalid($"Unsupported nested native family: '{n.Name}', category {n.Category?.Name}, placement {n.Symbol.Family.FamilyPlacementType}, ports={hasPorts}; only verified 2D annotations are preserved.");
            var t = n.GetTransform();
            return new AnnotationState(n.Id.Value,n.GetTypeId().Value,t.Origin,t.BasisX,t.BasisY,t.BasisZ);
        }).ToArray();
        var candidates = allForms.OfClass(typeof(GenericForm)).Cast<GenericForm>().OrderBy(x => x.Id.Value).Take(MaxForms + 1).ToArray();
        if (candidates.Length is < 1 or > MaxForms || candidates.Any(f => !f.IsSolid))
            throw Invalid("Require bounded native solid forms without voids or unresolved form classes.");
        using var options = new Options { DetailLevel = ViewDetailLevel.Fine, IncludeNonVisibleObjects = false };
        var forms = candidates.Select(f =>
        {
            var geometry = f.get_Geometry(options);
            if (geometry is null || geometry.Any(g => g is GeometryInstance or Mesh))
                throw Invalid("Native direct solid geometry could not be verified.");
            var solids = geometry.OfType<Solid>().Where(s => s.Faces.Size > 0 && s.Volume > 0)
                .Select(s => ReadSolid(s)).OrderBy(s => s.Min.X).ThenBy(s => s.Min.Y).ThenBy(s => s.Min.Z).ThenBy(s => s.Volume)
                .Take(17).ToArray();
            if (solids.Length is < 1 or > 16) throw Invalid("Native solid form is empty or exceeds its evidence bound.");
            return new FormState(f.Id.Value, f.GetType().Name, solids);
        }).ToArray();
        var ports = allPorts.OfClass(typeof(ConnectorElement)).Cast<ConnectorElement>().Take(2).ToArray();
        if (ports.Length != 1 || ports[0].Domain != Domain.DomainElectrical)
            throw Invalid("Require exactly one native electrical connector.");
        var p = ports[0];
        var cs = p.CoordinateSystem;
        var systemClass = p.SystemClassification.ToString();
        if (string.IsNullOrWhiteSpace(systemClass) || systemClass.Equals("Undefined", StringComparison.OrdinalIgnoreCase) ||
            systemClass.Equals("Invalid", StringComparison.OrdinalIgnoreCase))
            throw Invalid("The connector's native electrical system classification could not be verified.");
        var planes = allPlanes.OfClass(typeof(ReferencePlane)).Cast<ReferencePlane>().OrderBy(x => x.Id.Value).Take(129)
            .Select(r => new PlaneState(r.Id.Value, r.GetPlane().Origin, r.GetPlane().Normal)).ToArray();
        if (planes.Length > 128) throw Invalid("Reference planes exceed the evidence bound.");
        return new(forms, new(p.Id.Value, p.Origin, cs.BasisX, cs.BasisY, cs.BasisZ, p.Domain, systemClass),
            planes, manager.CurrentType?.Name ?? "", manager.Types.Cast<FamilyType>().Select(t => t.Name).Order().ToArray(), annotations);
    }

    private static SolidState ReadSolid(Solid solid)
    {
        // Edge boundaries alone miss interior extrema on domes/closed revolutions.
        // Face meshes use evaluated B-rep surface points, rather than a control box.
        // In addition, test valid parametric lattice points for extrema that a mesh
        // may not hit (e.g. a cap pole); include only points in the trimmed face.
        // The project still checks the placed device's exact solid intersection.
        const int pointLimit = 100000;
        const int probeIntervals = 8;
        var points = new List<XYZ>();
        void Add(XYZ point)
        {
            if (!double.IsFinite(point.X) || !double.IsFinite(point.Y) || !double.IsFinite(point.Z) ||
                points.Count >= pointLimit)
                throw Invalid("Nonfinite or excessive native solid surface evidence.");
            points.Add(point);
        }
        foreach (Edge edge in solid.Edges)
            foreach (var point in edge.Tessellate()) Add(point);
        foreach (Face face in solid.Faces)
        {
            var mesh = face.Triangulate(1.0);
            foreach (var vertex in mesh.Vertices) Add(vertex);
            if (face is PlanarFace) continue;
            var uv = face.GetBoundingBox();
            for (var i = 0; i <= probeIntervals; i++)
                for (var j = 0; j <= probeIntervals; j++)
                {
                    var probe = new UV(uv.Min.U + (uv.Max.U - uv.Min.U) * i / probeIntervals,
                        uv.Min.V + (uv.Max.V - uv.Min.V) * j / probeIntervals);
                    if (face.IsInside(probe)) Add(face.Evaluate(probe));
                }
        }
        if (points.Count < 4) throw Invalid("Native solid surface evidence is empty.");
        double area = solid.Faces.Cast<Face>().Sum(f => f.Area);
        string materials = string.Join(",", solid.Faces.Cast<Face>().Select(f => f.MaterialElementId.Value).Order());
        return new(solid.Volume, area, solid.Faces.Size, solid.Edges.Size, materials,
            new(points.Min(p => p.X), points.Min(p => p.Y), points.Min(p => p.Z)),
            new(points.Max(p => p.X), points.Max(p => p.Y), points.Max(p => p.Z)));
    }

    private static Snapshot RebindFixedForms(Snapshot snapshot, Dictionary<long, long>? map)
    {
        if (map is null) return snapshot;
        var reverse = map.ToDictionary(pair => pair.Value, pair => pair.Key);
        if (snapshot.Forms.Count != reverse.Count || snapshot.Forms.Any(f => !reverse.ContainsKey(f.Id)))
            throw Invalid("The fixed copy did not preserve the complete source form correspondence.");
        return snapshot with { Forms = snapshot.Forms.Select(f => f with { Id = reverse[f.Id] }).OrderBy(f => f.Id).ToArray() };
    }

    private static Dictionary<long, long> ReplaceWithTranslatedNativeSolids(Document family, FamilyManager manager,
        Snapshot before, ElementId[] sourceIds, XYZ delta)
    {
        // FreeFormElement consumes a translated native B-rep, not an approximate reconstruction.
        // Keep the real original connector and move its host reference before retiring old forms.
        // The generated, explicit single-size copy no longer promises parametric geometry resizing.
        using var options = new Options { DetailLevel = ViewDetailLevel.Fine };
        var mapping = new Dictionary<long, long>();
        var solids = new List<(GenericForm Source, Solid Translated)>();
        using var displacement = Transform.CreateTranslation(delta);
        foreach (var sourceId in sourceIds)
        {
            if (family.GetElement(sourceId) is not GenericForm source)
                throw Invalid("A reviewed native source form disappeared.");
            var geometry = source.get_Geometry(options);
            var shapes = geometry?.OfType<Solid>().Where(x => x.Faces.Size > 0 && x.Volume > 0).Take(2).ToArray();
            if (shapes is null || shapes.Length != 1)
                throw Invalid("Exact fixed copy is limited to one bounded source B-rep per native form.");
            solids.Add((source, SolidUtils.CreateTransformed(shapes[0], displacement)));
        }
        foreach (var (source, translated) in solids)
        {
            var target = FreeFormElement.Create(family, translated);
            if (source.Subcategory is { } explicitSubcategory) target.Subcategory = explicitSubcategory;
            target.SetVisibility(source.GetVisibility());
            var p = source.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM);
            var q = target.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM);
            if (p is not null)
            {
                if (q is null || q.IsReadOnly || q.StorageType != StorageType.ElementId || p.StorageType != StorageType.ElementId)
                    throw Invalid("The fixed form cannot preserve the original material assignment.");
                var association = manager.GetAssociatedFamilyParameter(p);
                if (association is not null)
                {
                    if (!manager.CanElementParameterBeAssociated(q)) throw Invalid("The fixed form cannot retain the material parameter association.");
                    manager.AssociateElementParameterToFamilyParameter(q, association);
                    if (manager.GetAssociatedFamilyParameter(q)?.Id != association.Id)
                        throw Invalid("The fixed form did not retain the material family parameter.");
                }
                else if (q.AsElementId() != p.AsElementId() && !q.Set(p.AsElementId()))
                    throw Invalid("The fixed form did not preserve its source material.");
                if (q.AsElementId() != p.AsElementId()) throw Invalid("The fixed form rendered material changed.");
            }
            if (target.Subcategory?.Id != source.Subcategory?.Id || !SameVisibility(source.GetVisibility(), target.GetVisibility()))
                throw Invalid("The fixed form did not preserve source subcategory and display settings.");
            mapping.Add(source.Id.Value, target.Id.Value);
        }
        family.Regenerate();
        RestoreConnectorSeat(family, before.Port, mapping.Values.Select(id => new ElementId(id)).ToArray(), delta);
        var deleted = family.Delete(sourceIds);
        if (sourceIds.Any(id => !deleted.Contains(id)) ||
            mapping.Values.Any(id => deleted.Contains(new ElementId(id))) || deleted.Contains(new ElementId(before.Port.Id)))
            throw Invalid("Original geometry retirement affected a new form or the original electrical connector.");
        family.Regenerate();
        return mapping;
    }

    private static bool SameVisibility(FamilyElementVisibility a, FamilyElementVisibility b) =>
        a.IsShownInCoarse == b.IsShownInCoarse && a.IsShownInMedium == b.IsShownInMedium && a.IsShownInFine == b.IsShownInFine &&
        a.IsShownInFrontBack == b.IsShownInFrontBack && a.IsShownInLeftRight == b.IsShownInLeftRight &&
        a.IsShownInTopBottom == b.IsShownInTopBottom && a.IsShownInPlanRCPCut == b.IsShownInPlanRCPCut;

    private static void RestoreConnectorSeat(Document family, PortState original, ElementId[] formIds, XYZ delta)
    {
        if (family.GetElement(new ElementId(original.Id)) is not ConnectorElement connector)
            throw Invalid("The native source connector disappeared.");
        var target = original.Origin + delta;
        if (connector.Origin.DistanceTo(target) <= Mm(.000001)) return;
        using var options = new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine };
        var candidates = new List<Reference>();
        foreach (var id in formIds)
        {
            var geometry = family.GetElement(id)?.get_Geometry(options);
            if (geometry is null) continue;
            foreach (var solid in geometry.OfType<Solid>().Where(x => x.Volume > 0))
                foreach (var face in solid.Faces.OfType<PlanarFace>())
                {
                    if (face.Reference is null || !face.FaceNormal.IsAlmostEqualTo(original.Z, 1e-8)) continue;
                    var projection = face.Project(target);
                    if (projection is null || projection.XYZPoint.DistanceTo(target) > Mm(.1) || !face.IsInside(projection.UVPoint))
                        continue;
                    candidates.Add(face.Reference);
                }
        }
        if (candidates.Count != 1) throw Invalid($"Connector reseating found {candidates.Count} native planar backing faces, not one.");
        connector.ChangeHostReference(candidates[0]);
        family.Regenerate();
        // A face-only reseat defaults to the new face's *parameter* origin, which
        // may lie on its perimeter even when the device seat is centered.
        // Revit explicitly permits moving such connectors along their host face.
        var frame = connector.CoordinateSystem;
        if (!frame.BasisZ.IsAlmostEqualTo(original.Z, 1e-8))
            throw Invalid("The reseated connector does not preserve the native outward normal.");
        var offset = target - connector.Origin;
        if (Math.Abs(offset.DotProduct(original.Z)) > Mm(.000001))
            throw Invalid("Connector recentering would leave the verified backing plane.");
        if (offset.GetLength() > Mm(.000001))
        {
            ElementTransformUtils.MoveElement(family, connector.Id, offset);
            family.Regenerate();
        }
        if (connector.Origin.DistanceTo(target) > Mm(.000001))
            throw Invalid($"Revit did not move the connector along its seat: expected {target}, actual {connector.Origin}.");
        frame = connector.CoordinateSystem;
        if (!frame.BasisX.IsAlmostEqualTo(original.X, 1e-8) || !frame.BasisY.IsAlmostEqualTo(original.Y, 1e-8))
        {
            var twist = frame.BasisX.AngleOnPlaneTo(original.X, original.Z);
            if (twist > Math.PI) twist -= 2 * Math.PI;
            var axis = Line.CreateBound(target, target + original.Z);
            ElementTransformUtils.RotateElement(family, connector.Id, axis, twist);
            family.Regenerate();
        }
        var finalFrame = connector.CoordinateSystem;
        if (connector.Origin.DistanceTo(target) > Mm(.000001) ||
            !finalFrame.BasisX.IsAlmostEqualTo(original.X, 1e-8) ||
            !finalFrame.BasisY.IsAlmostEqualTo(original.Y, 1e-8) ||
            !finalFrame.BasisZ.IsAlmostEqualTo(original.Z, 1e-8))
            throw Invalid($"Centered connector pose readback failed: origin {connector.Origin}, X {finalFrame.BasisX}, Y {finalFrame.BasisY}, Z {finalFrame.BasisZ}.");
    }

    private static string Describe(XYZ xyz) => $"({FromMm(xyz.X):G7},{FromMm(xyz.Y):G7},{FromMm(xyz.Z):G7}) mm";
    private static string Describe(SolidState solid) =>
        $"min {Describe(solid.Min)} / max {Describe(solid.Max)} / volume {solid.Volume:G10} ft³";

    private static void RequireTranslation(Snapshot before, Snapshot after, XYZ delta, long? movablePlane)
    {
        bool Near(XYZ a, XYZ b) => a.DistanceTo(b) <= Mm(.1);
        if (before.TypeName != after.TypeName || !before.Types.SequenceEqual(after.Types) || before.Forms.Count != after.Forms.Count)
            throw Invalid("Correction changed the source type set or native form count.");
        foreach (var (a, b) in before.Forms.Zip(after.Forms))
        {
            if (a.Id != b.Id || a.Solids.Count != b.Solids.Count) throw Invalid("Correction changed native solid membership.");
            foreach (var (x, y) in a.Solids.Zip(b.Solids))
                if (!Near(x.Min + delta, y.Min) || !Near(x.Max + delta, y.Max) ||
                    Math.Abs(x.Volume - y.Volume) > x.Volume * 1e-8 || Math.Abs(x.SurfaceArea - y.SurfaceArea) > x.SurfaceArea * 1e-8 ||
                    x.FaceCount != y.FaceCount || x.EdgeCount != y.EdgeCount || x.Materials != y.Materials)
                    throw Invalid($"Native form {a.Id} ({a.Kind}) changed after translation: before {Describe(x)}, expected min {Describe(x.Min + delta)} / max {Describe(x.Max + delta)}, actual {Describe(y)}.");
        }
        var p = before.Port;
        var q = after.Port;
        if (p.Id != q.Id || p.Domain != q.Domain || p.SystemClass != q.SystemClass || !Near(p.Origin + delta, q.Origin) ||
            !p.X.IsAlmostEqualTo(q.X, 1e-8) || !p.Y.IsAlmostEqualTo(q.Y, 1e-8) || !p.Z.IsAlmostEqualTo(q.Z, 1e-8))
            throw Invalid($"Native connector mismatched: expected id={p.Id} domain={p.Domain}/{p.SystemClass} origin={p.Origin + delta} X={p.X} Y={p.Y} Z={p.Z}; actual id={q.Id} domain={q.Domain}/{q.SystemClass} origin={q.Origin} X={q.X} Y={q.Y} Z={q.Z}.");
        if (after.Forms.SelectMany(f => f.Solids).Min(s => s.Min.Z) < -Mm(.000001) || q.Origin.Z < -Mm(.000001))
            throw Invalid("The corrected geometry or connector still extends behind the family mounting plane.");
        if (before.Annotations.Length != after.Annotations.Length || before.Annotations.Zip(after.Annotations).Any(pair =>
            pair.First.Id!=pair.Second.Id || pair.First.SymbolId!=pair.Second.SymbolId ||
            !Near(pair.First.Origin,pair.Second.Origin) || !pair.First.X.IsAlmostEqualTo(pair.Second.X,1e-8) ||
            !pair.First.Y.IsAlmostEqualTo(pair.Second.Y,1e-8) || !pair.First.Z.IsAlmostEqualTo(pair.Second.Z,1e-8)))
            throw Invalid("The correction modified a protected 2D annotation.");
        if (before.Planes.Count != after.Planes.Count) throw Invalid("The correction changed family reference planes.");
        foreach (var (a, b) in before.Planes.Zip(after.Planes))
            if (a.Id != b.Id || !a.Normal.IsAlmostEqualTo(b.Normal, 1e-8) ||
                (!Near(a.Origin, b.Origin) && (a.Id != movablePlane || !Near(a.Origin + delta, b.Origin))))
                throw Invalid("The correction moved a family reference other than its reviewed backing plane.");
    }
}
