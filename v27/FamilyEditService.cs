using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class FamilyEditService
{
    private sealed class OverwriteLoadOptions(bool overwriteValues) : IFamilyLoadOptions
    {
        public bool OnFamilyFound(bool familyInUse, out bool overwriteParameterValues)
        {
            overwriteParameterValues = overwriteValues;
            return true;
        }

        public bool OnSharedFamilyFound(Family sharedFamily, bool familyInUse, out FamilySource source, out bool overwriteParameterValues)
        {
            source = FamilySource.Family;
            overwriteParameterValues = overwriteValues;
            return true;
        }
    }

    public static object Inspect(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var familyId = JsonDefaults.Int64(parameters, "familyId")
            ?? throw new BridgeException("invalid_family_inspect", "familyId is required.");

        var elem = doc.GetElement(new ElementId(familyId));
        var family = elem switch
        {
            Family f => f,
            FamilySymbol fs => fs.Family,
            FamilyInstance fi => fi.Symbol?.Family,
            _ => null
        } ?? throw new BridgeException("family_not_found", $"Element {familyId} is not a loadable Family, FamilySymbol, or FamilyInstance.");

        if (!family.IsEditable)
            throw new BridgeException("family_not_editable", $"Family '{family.Name}' ({family.Id.Value}) is not editable (system or in-place family).");

        Document? famDoc = null;
        try
        {
            famDoc = doc.EditFamily(family);
            var mgr = famDoc.FamilyManager;

            var paramRows = new List<object>();
            foreach (FamilyParameter fp in mgr.Parameters)
            {
                paramRows.Add(new
                {
                    id = fp.Id.Value,
                    name = fp.Definition.Name,
                    storageType = fp.StorageType.ToString(),
                    dataType = fp.Definition.GetDataType().TypeId,
                    isInstance = fp.IsInstance,
                    isReporting = fp.IsReporting,
                    isShared = fp.IsShared,
                    sharedGuid = fp.IsShared ? fp.GUID.ToString() : null,
                    formula = string.IsNullOrWhiteSpace(fp.Formula) ? null : fp.Formula,
                    isReadOnly = fp.IsReadOnly
                });
            }

            var typeRows = new List<object>();
            var originalType = mgr.CurrentType;
            foreach (FamilyType ft in mgr.Types)
            {
                if (string.IsNullOrWhiteSpace(ft.Name)) continue;
                var values = new Dictionary<string, object?>(StringComparer.Ordinal);
                foreach (FamilyParameter fp in mgr.Parameters)
                {
                    if (!ft.HasValue(fp)) continue;
                    values[fp.Definition.Name] = fp.StorageType switch
                    {
                        StorageType.Double => Math.Round(ft.AsDouble(fp)!.Value * 304.8, 4),
                        StorageType.Integer => ft.AsInteger(fp),
                        StorageType.String => ft.AsString(fp),
                        StorageType.ElementId => ft.AsElementId(fp)?.Value,
                        _ => null
                    };
                }
                typeRows.Add(new { name = ft.Name, parameterValuesMmOrRaw = values });
            }

            var subCategories = new List<string>();
            if (famDoc.OwnerFamily?.FamilyCategory?.SubCategories is { } subs)
            {
                foreach (Category sub in subs) subCategories.Add(sub.Name);
            }

            return new
            {
                feature = FamilyEditRules.Feature,
                readOnly = true,
                familyId = family.Id.Value,
                familyName = family.Name,
                category = family.FamilyCategory?.Name,
                isEditable = family.IsEditable,
                parameterCount = paramRows.Count,
                typeCount = typeRows.Count,
                subCategories,
                parameters = paramRows,
                types = typeRows.Take(100).ToArray(),
                typesTruncated = typeRows.Count > 100
            };
        }
        finally
        {
            if (famDoc is { IsValidObject: true })
            {
                try { famDoc.Close(false); } catch { /* ignore */ }
            }
        }
    }

    public static void Validate(Document doc, JsonElement op)
    {
        var req = FamilyEditRules.Parse(op);
        var family = ResolveEditableFamily(doc, req.FamilyId);
        if (!family.IsEditable)
            throw new BridgeException("family_not_editable", $"Family '{family.Name}' cannot be edited.");
    }

    public static OperationReceipt Execute(Document doc, JsonElement op)
    {
        var req = FamilyEditRules.Parse(op);
        var family = ResolveEditableFamily(doc, req.FamilyId);

        Document? famDoc = null;
        var addedTypes = new List<string>();
        var addedParams = new List<string>();
        var updatedParams = new List<string>();
        try
        {
            famDoc = doc.EditFamily(family);
            var mgr = famDoc.FamilyManager;

            using (var tx = new Transaction(famDoc, "RevitAuto Edit Family"))
            {
                RevitTransactionRunner.Start(tx, FailurePolicyMode.GuardedCommit);
                foreach (var typeName in req.NewTypeNames)
                {
                    if (FindType(mgr, typeName) is null)
                    {
                        mgr.NewType(typeName);
                        addedTypes.Add(typeName);
                    }
                }

                if (mgr.CurrentType is null)
                    mgr.NewType(family.Name);

                foreach (var edit in req.ParameterEdits)
                {
                    var fp = mgr.get_Parameter(edit.ParameterName);
                    if (fp is null)
                    {
                        if (!edit.AddIfMissing)
                            throw new BridgeException("family_parameter_not_found", $"Parameter '{edit.ParameterName}' not found in family '{family.Name}'.");
                        var spec = edit.SpecType switch
                        {
                            "length" => SpecTypeId.Length,
                            "integer" => SpecTypeId.Int.Integer,
                            "yesno" => SpecTypeId.Boolean.YesNo,
                            "number" => SpecTypeId.Number,
                            _ => SpecTypeId.String.Text
                        };
                        fp = mgr.AddParameter(edit.ParameterName, GroupTypeId.Data, spec, edit.IsInstance);
                        addedParams.Add(edit.ParameterName);
                    }

                    if (!string.IsNullOrWhiteSpace(edit.TypeName))
                    {
                        var targetType = FindType(mgr, edit.TypeName)
                            ?? throw new BridgeException("family_type_not_found", $"Family type '{edit.TypeName}' not found in '{family.Name}'.");
                        mgr.CurrentType = targetType;
                    }

                    if (edit.Formula is not null)
                    {
                        mgr.SetFormula(fp, string.IsNullOrWhiteSpace(edit.Formula) ? null : edit.Formula);
                        updatedParams.Add($"{edit.ParameterName}(formula)");
                    }

                    if (edit.Value.HasValue)
                    {
                        ApplyFamilyParamValue(mgr, fp, edit.Value.Value);
                        updatedParams.Add($"{mgr.CurrentType?.Name ?? "default"}:{edit.ParameterName}");
                    }
                }
                tx.Commit();
            }

            var reloaded = famDoc.LoadFamily(doc, new OverwriteLoadOptions(req.OverwriteParameterValues));
            var symbolIds = reloaded.GetFamilySymbolIds().Select(id => id.Value).ToList();
            return new OperationReceipt([], [reloaded.Id.Value, .. symbolIds])
            {
                Evidence = new
                {
                    familyId = reloaded.Id.Value,
                    familyName = reloaded.Name,
                    addedTypes,
                    addedParams,
                    updatedParams,
                    symbolCount = symbolIds.Count,
                    overwriteParameterValues = req.OverwriteParameterValues
                }
            };
        }
        finally
        {
            if (famDoc is { IsValidObject: true })
            {
                try { famDoc.Close(false); } catch { /* ignore */ }
            }
        }
    }

    private static Family ResolveEditableFamily(Document doc, long id)
    {
        var el = doc.GetElement(new ElementId(id));
        var family = el switch
        {
            Family f => f,
            FamilySymbol fs => fs.Family,
            FamilyInstance fi => fi.Symbol?.Family,
            _ => null
        } ?? throw new BridgeException("family_not_found", $"Element {id} is not a loadable family.");

        if (!family.IsEditable)
            throw new BridgeException("family_not_editable", $"Family '{family.Name}' is not editable.");
        return family;
    }

    private static FamilyType? FindType(FamilyManager mgr, string name)
    {
        foreach (FamilyType ft in mgr.Types)
            if (string.Equals(ft.Name, name, StringComparison.Ordinal)) return ft;
        return null;
    }

    private static void ApplyFamilyParamValue(FamilyManager mgr, FamilyParameter fp, JsonElement val)
    {
        switch (fp.StorageType)
        {
            case StorageType.String:
                if (val.ValueKind != JsonValueKind.String)
                    throw new BridgeException("invalid_family_edit", $"String parameter '{fp.Definition.Name}' requires a string value.");
                mgr.Set(fp, val.GetString()!);
                break;
            case StorageType.Integer:
                if (val.ValueKind == JsonValueKind.True || val.ValueKind == JsonValueKind.False)
                    mgr.Set(fp, val.GetBoolean() ? 1 : 0);
                else if (val.ValueKind == JsonValueKind.Number && val.TryGetInt32(out var iv))
                    mgr.Set(fp, iv);
                else
                    throw new BridgeException("invalid_family_edit", $"Integer/YesNo parameter '{fp.Definition.Name}' requires integer or boolean.");
                break;
            case StorageType.Double:
                if (val.ValueKind == JsonValueKind.Object)
                {
                    var sanity = UnitSanityRules.Validate(fp.Definition.Name, val);
                    var unitId = sanity.Unit switch
                    {
                        "mm" => UnitTypeId.Millimeters,
                        "m" => UnitTypeId.Meters,
                        "deg" => UnitTypeId.Degrees,
                        "m2" => UnitTypeId.SquareMeters,
                        _ => throw new BridgeException("invalid_family_edit", $"Unsupported unit '{sanity.Unit}' for family parameter '{fp.Definition.Name}'.")
                    };
                    mgr.Set(fp, UnitUtils.ConvertToInternalUnits(sanity.Value, unitId));
                }
                else if (val.ValueKind == JsonValueKind.Number && val.TryGetDouble(out var dv) && double.IsFinite(dv))
                {
                    mgr.Set(fp, dv);
                }
                else
                {
                    throw new BridgeException("invalid_family_edit", $"Double parameter '{fp.Definition.Name}' requires {{ value, unit }} or finite number.");
                }
                break;
            default:
                throw new BridgeException("invalid_family_edit", $"StorageType {fp.StorageType} is not supported for family editing.");
        }
    }
}
