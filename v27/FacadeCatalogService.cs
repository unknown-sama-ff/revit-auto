using System.Text;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Completeness applies to the requested selectors. Missing values on found elements remain unknown.
internal static class FacadeCatalogService
{
    private const int MaxRows = 256, MaxScanned = 20000;
    private const long MaxId = 9007199254740991;
    private static readonly HashSet<string> Fields =
        ["documentIdentity", "expectedRevision", "materialNames", "materialIds",
         "wallTypeNames", "wallTypeIds", "patternNames", "patternIds"];

    internal static object Read(Document doc, JsonElement request, CancellationToken cancellation)
    {
        var identity = RevitCommandRouter.Identity(doc);
        var revision = RevitCommandRouter.Revision(doc);
        var seen = new HashSet<string>();
        if (request.ValueKind != JsonValueKind.Object ||
            request.EnumerateObject().Any(p => !Fields.Contains(p.Name) || !seen.Add(p.Name)) ||
            !JsonDefaults.Has(request, "documentIdentity") || !JsonDefaults.Has(request, "expectedRevision"))
            throw Invalid("Facade catalog requires both document pins and only distinct supported selectors.");
        DocumentReadPinRules.Validate(request, identity, revision);

        var materials = Select<Material>(doc, Names(request, "materialNames"), Ids(request, "materialIds"), cancellation);
        var walls = Select<WallType>(doc, Names(request, "wallTypeNames"), Ids(request, "wallTypeIds"), cancellation);
        var patternIds = Ids(request, "patternIds");
        foreach (var material in materials)
        {
            cancellation.ThrowIfCancellationRequested();
            if (material.SurfaceForegroundPatternId.Value is > 0 and <= MaxId)
                patternIds.Add(material.SurfaceForegroundPatternId.Value);
        }
        var patterns = Select<FillPatternElement>(doc, Names(request, "patternNames"), patternIds, cancellation);
        return new
        {
            documentIdentity = identity, documentRevision = revision, complete = true,
            materials = materials.Select(material => { cancellation.ThrowIfCancellationRequested(); return MaterialCreationService.ReadFacadeMaterial(material); }).ToArray(),
            fillPatterns = patterns.Select(pattern => { cancellation.ThrowIfCancellationRequested(); return Pattern(pattern); }).ToArray(),
            wallTypes = walls.Select(wall => { cancellation.ThrowIfCancellationRequested(); return Wall(wall); }).ToArray()
        };
    }

    private static HashSet<string> Names(JsonElement request, string field)
    {
        var result = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in Entries(request, field))
        {
            if (entry.ValueKind != JsonValueKind.String || entry.GetString() is not { Length: > 0 and <= 120 } name ||
                string.IsNullOrWhiteSpace(name) || name.Trim() != name || name.Any(char.IsControl))
                throw Invalid(field + " must contain bounded material, type or pattern names.");
            result.Add(name.Normalize(NormalizationForm.FormC));
        }
        return result;
    }

    private static HashSet<long> Ids(JsonElement request, string field)
    {
        var result = new HashSet<long>();
        foreach (var entry in Entries(request, field))
        {
            if (entry.ValueKind != JsonValueKind.Number || !entry.TryGetInt64(out var id) || id is <= 0 or > MaxId)
                throw Invalid(field + " must contain positive safe element IDs.");
            result.Add(id);
        }
        return result;
    }

    private static IEnumerable<JsonElement> Entries(JsonElement request, string field)
    {
        if (!request.TryGetProperty(field, out var entries)) return [];
        if (entries.ValueKind != JsonValueKind.Array || entries.GetArrayLength() > MaxRows)
            throw Invalid(field + " exceeds the facade catalog selector bounds.");
        return entries.EnumerateArray();
    }

    private static T[] Select<T>(Document doc, HashSet<string> names, HashSet<long> ids, CancellationToken cancellation)
        where T : Element
    {
        var matches = new Dictionary<long, T>();
        foreach (var id in ids)
        {
            cancellation.ThrowIfCancellationRequested();
            if (doc.GetElement(new ElementId(id)) is T element) matches.Add(id, element);
        }
        if (names.Count != 0)
        {
            using var collector = new FilteredElementCollector(doc).OfClass(typeof(T));
            int scanned = 0;
            foreach (T element in collector)
            {
                cancellation.ThrowIfCancellationRequested();
                if (++scanned > MaxScanned) throw Invalid("The document exceeds the bounded facade catalog name scan.");
                if (!names.Contains(element.Name.Normalize(NormalizationForm.FormC))) continue;
                if (element.Id.Value is <= 0 or > MaxId) throw Invalid("A matching facade element has an unsupported ID.");
                matches[element.Id.Value] = element;
                if (matches.Count > MaxRows) throw Invalid("Too many matching facade catalog elements.");
            }
        }
        if (matches.Count > MaxRows) throw Invalid("Too many matching facade catalog elements.");
        return matches.OrderBy(pair => pair.Key).Select(pair => pair.Value).ToArray();
    }

    private static object Pattern(FillPatternElement element)
    {
        using var pattern = element.GetFillPattern();
        var target = pattern.Target.ToString();
        var grids = pattern.GetFillGrids();
        bool singleGrid = !pattern.IsSolidFill && pattern.HostOrientation == FillPatternHostOrientation.ToHost &&
            grids.Count == 1 && grids[0].GetSegments().Count == 0;
        double spacing = singleGrid ? Math.Abs(JsonDefaults.InternalToMm(grids[0].Offset)) : 0;
        double angle = singleGrid ? grids[0].Angle * 180 / Math.PI : 0;
        singleGrid &= double.IsFinite(spacing) && spacing > 0 && double.IsFinite(angle);
        return new { id = element.Id.Value, element.Name, target, singleGrid,
            gridSpacingMm = singleGrid ? (double?)spacing : null, angleDegrees = singleGrid ? (double?)angle : null };
    }

    private static object Wall(WallType type)
    {
        using var compound = type.GetCompoundStructure();
        if (compound is null || type.Kind != WallKind.Basic || !SurfaceAndShapeService.IsSimpleCompoundStructure(compound))
            return new { id = type.Id.Value, type.Name, kind = type.Kind.ToString(), simpleCompound = false };

        var nativeLayers = compound.GetLayers();
        var firstCore = compound.GetFirstCoreLayerIndex();
        var lastCore = compound.GetLastCoreLayerIndex();
        var layers = nativeLayers.Select((layer, index) => new
        {
            function = layer.Function.ToString(), widthMm = JsonDefaults.InternalToMm(layer.Width),
            materialId = layer.MaterialId.Value, isCore = firstCore >= 0 && index >= firstCore && index <= lastCore
        }).ToArray();
        bool supported = layers.Length is > 0 and <= 20 && layers.All(layer =>
            layer.function is "Finish1" or "ThermalAir" or "Structure" &&
            layer.materialId is > 0 and <= MaxId && layer.widthMm is > 0 and <= 5000);
        return new { id = type.Id.Value, type.Name, kind = type.Kind.ToString(), simpleCompound = true,
            layers = supported ? layers : null, structuralMaterialIndex = compound.StructuralMaterialIndex };
    }

    private static BridgeException Invalid(string message) => new("invalid_facade_catalog", message);
}
