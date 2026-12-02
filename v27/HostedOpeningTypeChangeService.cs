using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal sealed class HostedOpeningTypeChangeService
{
    private sealed record Change(long ElementId, HostedOpeningTypeReadback Before,
        HostedOpeningTypeReadback Expected, long[] Dependents);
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
        if (!ArchitecturePrimaryReadbackRules.SameOpeningSize(before.WidthMm, before.HeightMm, widthMm, heightMm))
            throw Invalid("The target type must match the opening's measured nominal width and height within 1 mm.");
        var expected = before with { Hosted = before.Hosted with { TypeId = typeId }, WidthMm = widthMm, HeightMm = heightMm };
        return new(element.Id.Value, before, expected, Dependents(element));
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
        return new { phase, elementId = change.ElementId, before = change.Before, native = actual,
            preservedDependencyCount = change.Dependents.Length, nativeReadbackVerified = true, sideEffectsVerified = false };
    }

    private static BridgeException Invalid(string message) => new("invalid_hosted_opening_type_change", message);
}
