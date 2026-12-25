using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class ElementIdentityGuardService
{
    public static JsonElement VerifyAndStrip(Document doc, JsonElement op, bool requireUniqueIdOnDelete = false)
    {
        var inspection = ElementIdentityGuardRules.Parse(op);
        if (!inspection.HasExplicitGuard && !(inspection.IsDeletingOperation && (doc.IsWorkshared || requireUniqueIdOnDelete)))
            return op;

        ElementIdentityGuardRules.ValidateAgainstModel(
            inspection,
            doc.IsWorkshared,
            requireUniqueIdOnDelete,
            id => LookupElement(doc, id));

        return ElementIdentityGuardRules.StripGuardFields(op);
    }

    private static ElementIdentityGuardRules.ObservedElementIdentity LookupElement(Document doc, long id)
    {
        var element = doc.GetElement(new ElementId(id));
        if (element is null || !element.IsValidObject)
            return new ElementIdentityGuardRules.ObservedElementIdentity(id, false, null, null, null, null, null);

        string? categoryName = element.Category?.Name;
        string? bicName = null;
        if (element.Category is { } cat)
        {
            try
            {
                var bic = (BuiltInCategory)cat.Id.Value;
                if (Enum.IsDefined(typeof(BuiltInCategory), bic))
                    bicName = bic.ToString();
            }
            catch { /* Custom category id */ }
        }

        string? typeName = null;
        string? familyAndType = null;
        var typeId = element.GetTypeId();
        if (typeId is not null && typeId != ElementId.InvalidElementId && doc.GetElement(typeId) is ElementType et)
        {
            typeName = et.Name;
            familyAndType = string.IsNullOrWhiteSpace(et.FamilyName) ? et.Name : $"{et.FamilyName}: {et.Name}";
        }
        else if (element is ElementType selfType)
        {
            typeName = selfType.Name;
            familyAndType = string.IsNullOrWhiteSpace(selfType.FamilyName) ? selfType.Name : $"{selfType.FamilyName}: {selfType.Name}";
        }

        return new ElementIdentityGuardRules.ObservedElementIdentity(
            id,
            true,
            element.UniqueId,
            categoryName,
            bicName,
            typeName,
            familyAndType);
    }
}
