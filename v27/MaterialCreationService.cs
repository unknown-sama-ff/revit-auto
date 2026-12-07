using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Visual;

namespace RevitAutoV27;

// Native Material.Create and Material.Duplicate adapted from bimwright/rvt-mcp
// b44ee0b8032f0603f8e52656bc05ab43aa599263 (Apache-2.0). The existing plan owns the transaction.
internal sealed class MaterialCreationService
{
    private static readonly System.Reflection.PropertyInfo? EmbodiedCarbonProperty =
        typeof(Material).GetProperty("EmbodiedCarbonAssetId");
    private static long? ReadEmbodiedCarbonAssetId(Material material) =>
        EmbodiedCarbonProperty?.GetValue(material) is ElementId id ? id.Value : null;

    private sealed record Snapshot(long ElementId, string UniqueId, string Name, MaterialGraphics Graphics,
        long AppearanceAssetId, long StructuralAssetId, long ThermalAssetId, long? EmbodiedCarbonAssetId,
        long SurfaceForegroundPatternId, long SurfaceBackgroundPatternId, long CutForegroundPatternId, long CutBackgroundPatternId,
        MaterialRgb? SurfaceForegroundPatternColor, MaterialRgb? SurfaceBackgroundPatternColor,
        MaterialRgb? CutForegroundPatternColor, MaterialRgb? CutBackgroundPatternColor);

    private sealed record Binding(MaterialInput Input, Snapshot Created, Snapshot? Source, bool Resolved = false);
    private sealed record Assignment(long TargetId, string TargetUniqueId, long ParameterId, string Parameter,
        long MaterialId, string MaterialUniqueId, long? PreviousMaterialId, bool WritePerformed);
    private sealed record CompoundLayerAssignment(long TypeId, string TypeUniqueId, string TypeName, int LayerIndex,
        long MaterialId, string MaterialUniqueId, long PreviousMaterialId, bool WritePerformed);
    private readonly List<Binding> bindings = [];
    private readonly List<Assignment> assignments = [];
    private readonly List<CompoundLayerAssignment> compoundAssignments = [];
    private Document? document;

    private static Material Get(Document doc, long id) =>
        doc.GetElement(new ElementId(id)) is Material { IsValidObject: true } material
            ? material : throw MaterialCreationRules.Invalid("The reviewed material does not exist in the active document.");

    internal static void Validate(Document doc, JsonElement op)
    {
        var input = MaterialCreationRules.Validate(op);
        if (!NamingUtils.IsValidName(input.Name)) throw MaterialCreationRules.Invalid("Revit rejected the requested material name.");
        var existing = Resolve(doc, input);
        if (existing is null && input.SourceMaterialId is long source) RequireSourceCategory(input, Get(doc, source));
    }

    private static Material? Resolve(Document doc, MaterialInput input)
    {
        var matches = new FilteredElementCollector(doc).OfClass(typeof(Material)).Cast<Material>()
            .Where(material => string.Equals(material.Name, input.Name, StringComparison.OrdinalIgnoreCase))
            .Take(2).ToArray();
        if (matches.Length == 0) return null;
        if (!input.ResolveExisting || matches.Length != 1)
            throw MaterialCreationRules.Invalid("A material already uses the requested name or the match is ambiguous.");
        RequireSourceCategory(input, matches[0]);
        return matches[0];
    }

    private static void RequireSourceCategory(MaterialInput input, Material material)
    {
        if (input.RequiredSourceCategory is { } required &&
            !string.Equals(material.MaterialCategory, required, StringComparison.OrdinalIgnoreCase))
            throw MaterialCreationRules.Invalid("Native material category disagrees with the reviewed category.");
    }

    internal static object Preview(Document doc, JsonElement op)
    {
        Validate(doc, op);
        var input = MaterialCreationRules.Validate(op);
        var existing = Resolve(doc, input);
        return new
        {
            requested = input,
            outcome = existing is not null ? "resolved" : input.ResolveExisting ? "[cloned]" : "create",
            existing = existing is not null ? Read(existing) : null,
            source = existing is null && input.SourceMaterialId is long source ? Read(Get(doc, source)) : null,
            assetSharingMayOccur = input.SourceMaterialId.HasValue,
            appearanceAssetContentsVerified = false
        };
    }

    internal OperationReceipt Create(Document doc, JsonElement op)
    {
        Validate(doc, op);
        BindDocument(doc);
        var input = MaterialCreationRules.Validate(op);
        if (Resolve(doc, input) is { } existing)
        {
            var current = Read(existing);
            var resolved = new Binding(input, current, null, Resolved: true);
            var verified = Verify(doc, resolved);
            bindings.Add(resolved);
            return new OperationReceipt([], []) { ResultingElementId = current.ElementId, Evidence = verified };
        }
        var source = input.SourceMaterialId is long id ? Read(Get(doc, id)) : null;
        var result = source is null
            ? Get(doc, Material.Create(doc, input.Name).Value)
            : Get(doc, source.ElementId).Duplicate(input.Name)
                ?? throw MaterialCreationRules.Invalid("Revit did not return a duplicate material.");
        if (input.MaterialClass is not null) result.MaterialClass = input.MaterialClass;
        if (input.MaterialCategory is not null) result.MaterialCategory = input.MaterialCategory;
        Color? appliedColor = null;
        if (input.Color is { } rgb) { appliedColor = new Color((byte)rgb.Red, (byte)rgb.Green, (byte)rgb.Blue); result.Color = appliedColor; }
        if (input.Transparency is int transparency) result.Transparency = transparency;
        if (input.SyncAppearanceAsset)
            _ = SurfaceAndShapeService.SyncMaterialAppearanceAsset(doc, result, appliedColor, input.Transparency);
        doc.Regenerate();
        var created = Read(result);
        if (created.ElementId == source?.ElementId) throw MaterialCreationRules.Invalid("Revit returned the source material as the duplicate.");
        var binding = new Binding(input, created, source);
        var evidence = Verify(doc, binding);
        bindings.Add(binding);
        return OperationReceipt.New(created.ElementId) with { Evidence = evidence };
    }

    internal object? VerifyCompleted(Document doc, string phase)
    {
        if (bindings.Count == 0 && assignments.Count == 0 && compoundAssignments.Count == 0) return null;
        BindDocument(doc);
        return new
        {
            phase, verifiedElementCount = bindings.Count, verifiedAssignmentCount = assignments.Count,
            verifiedCompoundAssignmentCount = compoundAssignments.Count,
            elements = bindings.Select(binding => Verify(doc, binding)).ToArray(),
            assignments = assignments.Select(assignment => VerifyAssignment(doc, assignment)).ToArray(),
            compoundAssignments = compoundAssignments.Select(assignment => VerifyCompoundAssignment(doc, assignment)).ToArray()
        };
    }

    internal static object PreviewCompoundLayerAssignment(Document doc, HostObjAttributes hostType, string? typeReference,
        int layerIndex, Material? material, string? materialReference)
    {
        var cs = GetValidatedCompoundStructure(hostType, layerIndex);
        var layer = cs.GetLayers()[layerIndex];
        var previousId = cs.GetMaterialId(layerIndex);
        var previousName = previousId != ElementId.InvalidElementId && doc.GetElement(previousId) is Material prevMat ? prevMat.Name : null;
        return new
        {
            typeId = typeReference is null ? (long?)hostType.Id.Value : null,
            typeReference,
            sourceTypeId = hostType.Id.Value,
            typeName = hostType.Name,
            typeClass = hostType.GetType().Name,
            layerIndex,
            layerCount = cs.LayerCount,
            layerFunction = layer.Function.ToString(),
            layerWidthMm = Math.Round(JsonDefaults.InternalToMm(layer.Width), 3),
            previousMaterialId = previousId.Value,
            previousMaterialName = previousName,
            requestedMaterialId = material?.Id.Value,
            requestedMaterialName = material?.Name,
            requestedMaterialReference = materialReference,
            assemblyLayerAssignment = true
        };
    }

    internal OperationReceipt SetCompoundLayerMaterial(Document doc, HostObjAttributes hostType, int layerIndex, Material material)
    {
        BindDocument(doc);
        var cs = GetValidatedCompoundStructure(hostType, layerIndex);
        var previous = cs.GetMaterialId(layerIndex).Value;
        var changed = previous != material.Id.Value;
        if (changed)
        {
            cs.SetMaterialId(layerIndex, material.Id);
            if (!cs.IsValid(doc, out var errMap, out var twoLayerErrMap))
            {
                var details = errMap.Select(kv => $"layer {kv.Key}: {kv.Value}")
                    .Concat(twoLayerErrMap.Select(kv => $"layer pair ({kv.Key},{kv.Value})"));
                throw MaterialCreationRules.Invalid("Revit rejected the updated CompoundStructure: " + string.Join("; ", details));
            }
            hostType.SetCompoundStructure(cs);
            doc.Regenerate();
        }
        var binding = new CompoundLayerAssignment(hostType.Id.Value, hostType.UniqueId, hostType.Name, layerIndex,
            material.Id.Value, material.UniqueId, previous, changed);
        var evidence = VerifyCompoundAssignment(doc, binding);
        compoundAssignments.Add(binding);
        return OperationReceipt.ForParameter(binding.TypeId, $"CompoundStructure.Layer[{layerIndex}].MaterialId", changed) with { Evidence = evidence };
    }

    private static CompoundStructure GetValidatedCompoundStructure(HostObjAttributes hostType, int layerIndex)
    {
        if (!hostType.IsValidObject)
            throw MaterialCreationRules.Invalid("The selected HostObjAttributes type is invalid.");
        var cs = hostType.GetCompoundStructure()
            ?? throw MaterialCreationRules.Invalid($"Type '{hostType.Name}' ({hostType.GetType().Name}) has no writable CompoundStructure (curtain and stacked walls are not supported).");
        var layers = cs.GetLayers();
        if (layerIndex < 0 || layerIndex >= layers.Count)
            throw MaterialCreationRules.Invalid($"layerIndex {layerIndex} is out of range 0..{layers.Count - 1} for type '{hostType.Name}'.");
        return cs;
    }

    private static object VerifyCompoundAssignment(Document doc, CompoundLayerAssignment assignment)
    {
        var target = doc.GetElement(new ElementId(assignment.TypeId)) as HostObjAttributes;
        if (target is null || !target.IsValidObject || target.UniqueId != assignment.TypeUniqueId)
            throw MaterialCreationRules.Invalid("The compound layer target type changed before final verification.");
        var cs = GetValidatedCompoundStructure(target, assignment.LayerIndex);
        if (cs.GetMaterialId(assignment.LayerIndex).Value != assignment.MaterialId ||
            Get(doc, assignment.MaterialId).UniqueId != assignment.MaterialUniqueId)
            throw MaterialCreationRules.Invalid("The native CompoundStructure layer material differs from the reviewed assignment.");
        return new
        {
            assignment,
            outcome = assignment.WritePerformed ? "write_performed" : "no_change",
            layerWritePerformed = assignment.WritePerformed,
            noOp = !assignment.WritePerformed,
            nativeCompoundLayerVerified = true,
            allModelSideEffectsVerified = false
        };
    }

    internal static object? InspectCompoundStructure(Element element)
    {
        if (element is not HostObjAttributes hostType) return null;
        try
        {
            var cs = hostType.GetCompoundStructure();
            if (cs is null)
                return new { supported = false, reason = "Type has no CompoundStructure (curtain or stacked wall)." };
            var doc = hostType.Document;
            var layers = cs.GetLayers();
            var firstCore = cs.GetFirstCoreLayerIndex();
            var lastCore = cs.GetLastCoreLayerIndex();
            var rows = layers.Select((layer, index) =>
            {
                var matId = layer.MaterialId;
                var matName = matId != ElementId.InvalidElementId && doc.GetElement(matId) is Material m ? m.Name : null;
                return new
                {
                    layerIndex = index,
                    function = layer.Function.ToString(),
                    widthMm = Math.Round(JsonDefaults.InternalToMm(layer.Width), 3),
                    materialId = matId.Value,
                    materialName = matName,
                    isCoreLayer = firstCore >= 0 && index >= firstCore && index <= lastCore
                };
            }).ToArray();
            return new
            {
                supported = true,
                typeClass = hostType.GetType().Name,
                layerCount = layers.Count,
                totalWidthMm = Math.Round(JsonDefaults.InternalToMm(cs.GetWidth()), 3),
                firstCoreLayerIndex = firstCore,
                lastCoreLayerIndex = lastCore,
                isVerticallyHomogeneous = cs.IsVerticallyHomogeneous(),
                layers = rows
            };
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception error) { return new { supported = false, reason = error.Message }; }
    }

    internal static object PreviewAssignment(Element target, string name, Material? material, string? materialReference)
    {
        var parameter = AssignmentParameter(target, name);
        return new { elementId = target.Id.Value, target.UniqueId, parameterId = parameter.Id.Value,
            parameter = parameter.Definition.Name, previousMaterialId = PriorMaterialId(parameter),
            requestedMaterialId = material?.Id.Value, requestedMaterialReference = materialReference,
            assemblyLayerAssignment = false };
    }

    internal OperationReceipt Assign(Document doc, Element target, string name, Material material)
    {
        BindDocument(doc);
        var parameter = AssignmentParameter(target, name);
        var previous = PriorMaterialId(parameter);
        bool changed = previous != material.Id.Value;
        if (changed && !parameter.Set(material.Id)) throw MaterialCreationRules.Invalid("Revit refused the explicit material assignment.");
        if (changed) doc.Regenerate();
        var binding = new Assignment(target.Id.Value, target.UniqueId, parameter.Id.Value, name,
            material.Id.Value, material.UniqueId, previous, changed);
        var evidence = VerifyAssignment(doc, binding);
        assignments.Add(binding);
        return OperationReceipt.ForParameter(binding.TargetId, name, changed) with { Evidence = evidence };
    }

    private static object VerifyAssignment(Document doc, Assignment assignment)
    {
        var target = doc.GetElement(new ElementId(assignment.TargetId));
        if (target is null || target.UniqueId != assignment.TargetUniqueId)
            throw MaterialCreationRules.Invalid("The material assignment target changed before final verification.");
        var parameter = AssignmentParameter(target, assignment.Parameter);
        if (parameter.Id.Value != assignment.ParameterId || PriorMaterialId(parameter) != assignment.MaterialId ||
            Get(doc, assignment.MaterialId).UniqueId != assignment.MaterialUniqueId)
            throw MaterialCreationRules.Invalid("The native material parameter differs from the reviewed assignment.");
        return new { assignment, outcome = assignment.WritePerformed ? "write_performed" : "no_change",
            parameterWritePerformed = assignment.WritePerformed, noOp = !assignment.WritePerformed,
            nativeMaterialParameterVerified = true, allModelSideEffectsVerified = false };
    }

    private static Parameter AssignmentParameter(Element target, string name)
    {
        if (target is ElementType || target is Material || !target.IsValidObject)
            throw MaterialCreationRules.Invalid("Select a model instance with a writable material reference parameter.");
        Parameter? parameter;
        if (name.StartsWith("BIP:", StringComparison.Ordinal) && Enum.TryParse<BuiltInParameter>(name[4..], out var builtin) && Enum.IsDefined(builtin))
            parameter = target.get_Parameter(builtin);
        else
        {
            var matches = target.GetParameters(name);
            parameter = matches.Count == 1 ? matches[0] : null;
        }
        if (parameter is null || parameter.Element?.Id != target.Id || parameter.IsReadOnly || parameter.StorageType != StorageType.ElementId ||
            !parameter.Definition.GetDataType().Equals(SpecTypeId.Reference.Material))
            throw MaterialCreationRules.Invalid("The selected parameter is missing, ambiguous, read-only or not a native material reference.");
        return parameter;
    }

    private static long? PriorMaterialId(Parameter parameter) =>
        parameter.HasValue ? parameter.AsElementId().Value : null;

    private void BindDocument(Document doc)
    {
        if (document is not null && (!document.IsValidObject || !document.Equals(doc)))
            throw MaterialCreationRules.Invalid("Material readback belongs to another document.");
        document = doc;
    }

    internal static object? Inspect(Element element)
    {
        if (element is not Material material) return null;
        try { return new { supported = true, material = Read(material) }; }
        catch (OperationCanceledException) { throw; }
        catch (Exception error) { return new { supported = false, reason = error.Message }; }
    }

    internal static object ReadFacadeMaterial(Material material)
    {
        var id = material.Id.Value;
        var name = material.Name;
        try
        {
            var snapshot = Read(material);
            return new
            {
                id, name, snapshot.Graphics.MaterialClass, snapshot.Graphics.Color, snapshot.Graphics.Transparency,
                surfaceForegroundPatternId = snapshot.SurfaceForegroundPatternId > 0 ? (long?)snapshot.SurfaceForegroundPatternId : null,
                surfacePatternColor = snapshot.SurfaceForegroundPatternColor,
                appearance = ReadFacadeAppearance(material)
            };
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception) { return new { id, name }; }
    }

    private static object? ReadFacadeAppearance(Material material)
    {
        try
        {
            if (material.Document.GetElement(material.AppearanceAssetId) is not AppearanceAssetElement nativeAsset) return null;
            var asset = nativeAsset.GetRenderingAsset();
            if (asset?.FindByName("generic_diffuse") is not AssetPropertyDoubleArray4d diffuse ||
                asset.FindByName("generic_transparency") is not AssetPropertyDouble opacityInput ||
                diffuse.NumberOfConnectedProperties != 0 || opacityInput.NumberOfConnectedProperties != 0 ||
                diffuse.GetValueAsColor() is not { IsValid: true } color) return null;
            double percent = opacityInput.Value * 100;
            double rounded = Math.Round(percent);
            if (!double.IsFinite(percent) || percent is < 0 or > 100 || Math.Abs(percent - rounded) > 1e-8) return null;
            return new { color = new MaterialRgb(color.Red, color.Green, color.Blue), transparency = (int)rounded };
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception) { return null; }
    }

    private static object Verify(Document doc, Binding binding)
    {
        var material = Get(doc, binding.Created.ElementId);
        var result = Read(material);
        var source = binding.Source is { } prior ? Read(Get(doc, prior.ElementId)) : null;
        if (result != binding.Created || source != binding.Source)
            throw MaterialCreationRules.Invalid("The material or its reviewed duplication source changed before final verification.");
        if (binding.Resolved)
        {
            if (!string.Equals(binding.Input.Name, result.Name, StringComparison.OrdinalIgnoreCase))
                throw MaterialCreationRules.Invalid("The resolved name changed.");
            RequireSourceCategory(binding.Input, material);
        }
        else
            MaterialCreationRules.Require(binding.Input, result.Name, result.Graphics, source?.Graphics);
        if (binding.Input.SyncAppearanceAsset)
            SurfaceAndShapeService.VerifySyncedAppearanceAsset(doc, material, binding.Input.Color, binding.Input.Transparency);
        return new
        {
            elementId = result.ElementId,
            material = result,
            duplicationSource = source,
            outcome = binding.Resolved ? "resolved" : binding.Input.ResolveExisting ? "[cloned]" : "created",
            writePerformed = !binding.Resolved,
            nativeGraphicsReadbackVerified = true,
            assetLinksReadBack = true,
            appearanceAssetContentsVerified = binding.Input.SyncAppearanceAsset,
            allModelSideEffectsVerified = false
        };
    }

    private static Snapshot Read(Material material)
    {
        static MaterialRgb? Rgb(Color? color) => color is { IsValid: true } ? new(color.Red, color.Green, color.Blue) : null;
        var graphics = new MaterialGraphics(material.MaterialClass ?? "", material.MaterialCategory ?? "",
            Rgb(material.Color) ?? throw MaterialCreationRules.Invalid("Native material graphics color is unavailable."),
            material.Transparency, material.Shininess, material.Smoothness, material.UseRenderAppearanceForShading);
        return new(material.Id.Value, material.UniqueId, material.Name, graphics,
            material.AppearanceAssetId.Value, material.StructuralAssetId.Value, material.ThermalAssetId.Value, ReadEmbodiedCarbonAssetId(material),
            material.SurfaceForegroundPatternId.Value, material.SurfaceBackgroundPatternId.Value,
            material.CutForegroundPatternId.Value, material.CutBackgroundPatternId.Value,
            Rgb(material.SurfaceForegroundPatternColor), Rgb(material.SurfaceBackgroundPatternColor),
            Rgb(material.CutForegroundPatternColor), Rgb(material.CutBackgroundPatternColor));
    }
}
