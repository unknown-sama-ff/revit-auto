using System.IO;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.ExtensibleStorage;

namespace RevitAutoV27;

// Controlled execution service for Slice #35:
// create_toposolid_subdivision, set_toposolid_stability, bind_shared_parameter, write_element_storage_metadata.
internal static class SiteAndMetadataUpgradeService
{
    private static readonly Guid DefaultCadTraceSchemaGuid = new("8b4d7c12-5e31-4a9b-9c2d-7e6f1a0b3c5d");
    private const string DefaultCadTraceSchemaName = "RevitAutoCadTraceMetadata";
    private const string DefaultVendorId = "RVTA";

    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        SiteAndMetadataUpgradeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "create_toposolid_subdivision":
            {
                var topo = checkElement(JsonDefaults.Get(op, "toposolidId"));
                if (topo is not null && topo is not Toposolid)
                    throw Invalid("create_toposolid_subdivision toposolidId must refer to a Toposolid.");
                if (op.TryGetProperty("materialId", out var mid))
                {
                    var mat = checkElement(mid);
                    if (mat is not null && mat is not Material)
                        throw Invalid("create_toposolid_subdivision materialId must refer to a Material.");
                }
                break;
            }
            case "set_toposolid_stability":
            {
                var topo = checkElement(JsonDefaults.Get(op, "toposolidId"));
                if (topo is not null && topo is not Toposolid)
                    throw Invalid("set_toposolid_stability toposolidId must refer to a Toposolid.");
                break;
            }
            case "bind_shared_parameter":
                if(op.TryGetProperty("inventoryDigest",out _)) IfcExportService.ValidateInventory(doc,op);
                else ResolveCategories(doc, op);
                break;

            case "write_element_storage_metadata":
                _ = checkElement(JsonDefaults.Get(op, "elementId"));
                break;
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        SiteAndMetadataUpgradeRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "create_toposolid_subdivision" => ExecuteCreateSubdivision(doc, op, resolveId),
            "set_toposolid_stability" => ExecuteSetStability(doc, op, resolveId),
            "bind_shared_parameter" => op.TryGetProperty("inventoryDigest",out _) ? IfcExportService.BindInventory(doc,op) : ExecuteBindSharedParameter(doc, op),
            "write_element_storage_metadata" => ExecuteWriteStorageMetadata(doc, op, resolveId),
            _ => throw Invalid($"Unsupported site/metadata operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteCreateSubdivision(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var topoId = resolveId(JsonDefaults.Get(op, "toposolidId"));
        var topo = doc.GetElement(topoId) as Toposolid
            ?? throw Invalid($"toposolidId {topoId.Value} is not a Toposolid.");

        var curveLoops = new List<CurveLoop>();
        foreach (var loopEl in op.GetProperty("loops").EnumerateArray())
        {
            var pts = loopEl.EnumerateArray()
                .Select(p => new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), 0.0))
                .ToList();
            var loop = new CurveLoop();
            for (var i = 0; i < pts.Count; i++)
            {
                var a = pts[i];
                var b = pts[(i + 1) % pts.Count];
                if (a.DistanceTo(b) < 1e-4) continue;
                loop.Append(Line.CreateBound(a, b));
            }
            if (loop.Count() < 3)
                throw Invalid("Subdivision loop collapsed to fewer than 3 valid edges.");
            curveLoops.Add(loop);
        }

        var sub = topo.CreateSubDivision(doc, curveLoops)
            ?? throw Invalid($"Failed to create Toposolid subdivision on {topoId.Value}.");

        if (op.TryGetProperty("subdivideOffsetMm", out _))
        {
            Parameter? offsetParam = null;
            foreach (var name in new[] { "TOPOSOLID_SUBDIVIDE_HEIGHT", "TOPOSOLID_SUBDIVIDE_HEIGTH" })
            {
                if (Enum.TryParse<BuiltInParameter>(name, out var bip))
                {
                    offsetParam = sub.get_Parameter(bip);
                    if (offsetParam is not null) break;
                }
            }
            offsetParam ??= sub.LookupParameter("Subdivide Height");
            if (offsetParam is not null && !offsetParam.IsReadOnly)
                offsetParam.Set(Mm(PlanRules.Number(op, "subdivideOffsetMm")));
        }

        if (op.TryGetProperty("materialId", out var midEl))
        {
            var matId = resolveId(midEl);
            var matParam = sub.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM);
            if (matParam is not null && !matParam.IsReadOnly)
                matParam.Set(matId);
        }

        return new([sub.Id.Value], [topo.Id.Value])
        {
            Evidence = new { toposolidId = topo.Id.Value, subdivisionId = sub.Id.Value, loopCount = curveLoops.Count }
        };
    }

    private static OperationReceipt ExecuteSetStability(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var topoId = resolveId(JsonDefaults.Get(op, "toposolidId"));
        var topo = doc.GetElement(topoId) as Toposolid
            ?? throw Invalid($"toposolidId {topoId.Value} is not a Toposolid.");
        var stable = op.GetProperty("stable").GetBoolean();

        // Revit 2026+ Toposolid.SetCutVoidStability(Document, bool) or instance method; invoke reflectively for binary safety.
        var method = typeof(Toposolid).GetMethod("SetCutVoidStability");
        var applied = false;
        if (method is not null)
        {
            var parms = method.GetParameters();
            if (method.IsStatic && parms.Length == 2)
            {
                method.Invoke(null, [doc, stable]);
                applied = true;
            }
            else if (!method.IsStatic && parms.Length == 1)
            {
                method.Invoke(topo, [stable]);
                applied = true;
            }
        }

        return new([], applied ? [topo.Id.Value] : [])
        {
            Evidence = new { toposolidId = topo.Id.Value, stable, apiSupported = applied }
        };
    }

    private static OperationReceipt ExecuteBindSharedParameter(Document doc, JsonElement op)
    {
        var app = doc.Application;
        var paramName = JsonDefaults.String(op, "parameterName")!;
        var groupName = JsonDefaults.String(op, "groupName") ?? "RevitAuto";
        var paramType = JsonDefaults.String(op, "parameterType") ?? "Text";
        var bindingType = JsonDefaults.String(op, "bindingType") ?? "Instance";
        var paramGroup = JsonDefaults.String(op, "parameterGroup") ?? "Data";

        var catSet = ResolveCategories(doc, op);
        var specTypeId = paramType switch
        {
            "Text" => SpecTypeId.String.Text,
            "Length" => SpecTypeId.Length,
            "Area" => SpecTypeId.Area,
            "Volume" => SpecTypeId.Volume,
            "Number" => SpecTypeId.Number,
            "Integer" => SpecTypeId.Int.Integer,
            "YesNo" => SpecTypeId.Boolean.YesNo,
            _ => SpecTypeId.String.Text
        };
        var groupTypeId = paramGroup switch
        {
            "IdentityData" => GroupTypeId.IdentityData,
            "General" => GroupTypeId.General,
            _ => GroupTypeId.Data
        };

        var prevSharedFile = app.SharedParametersFilename;
        var tempFile = Path.Combine(Path.GetTempPath(), $"revit-auto-sp-{Guid.NewGuid():N}.txt");
        try
        {
            File.WriteAllText(tempFile, string.Empty);
            app.SharedParametersFilename = tempFile;
            var defFile = app.OpenSharedParameterFile()
                ?? throw Invalid("Failed to open isolated shared parameter definition file.");
            var group = defFile.Groups.get_Item(groupName) ?? defFile.Groups.Create(groupName);
            var extDef = group.Definitions.get_Item(paramName)
                ?? group.Definitions.Create(new ExternalDefinitionCreationOptions(paramName, specTypeId) { Visible = true });

            ElementBinding binding = bindingType == "Type"
                ? app.Create.NewTypeBinding(catSet)
                : app.Create.NewInstanceBinding(catSet);

            var map = doc.ParameterBindings;
            var inserted = map.Insert(extDef, binding, groupTypeId);
            if (!inserted)
                map.ReInsert(extDef, binding, groupTypeId);

            return new([], [])
            {
                Evidence = new { parameterName = paramName, groupName, parameterType = paramType, bindingType, categoryCount = catSet.Size, inserted }
            };
        }
        finally
        {
            try { app.SharedParametersFilename = prevSharedFile ?? string.Empty; } catch { }
            try { if (File.Exists(tempFile)) File.Delete(tempFile); } catch { }
        }
    }

    private static OperationReceipt ExecuteWriteStorageMetadata(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var elId = resolveId(JsonDefaults.Get(op, "elementId"));
        var element = doc.GetElement(elId)
            ?? throw Invalid($"elementId {elId.Value} was not found.");

        var schemaGuid = op.TryGetProperty("schemaGuid", out var sg)
            ? Guid.Parse(sg.GetString()!)
            : DefaultCadTraceSchemaGuid;
        var schemaName = JsonDefaults.String(op, "schemaName") ?? DefaultCadTraceSchemaName;
        var vendorId = JsonDefaults.String(op, "vendorId") ?? DefaultVendorId;

        var fields = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var prop in op.GetProperty("fields").EnumerateObject())
            fields[prop.Name] = prop.Value.GetString()!;

        var schema = Schema.Lookup(schemaGuid);
        if (schema is null)
        {
            var builder = new SchemaBuilder(schemaGuid);
            builder.SetReadAccessLevel(AccessLevel.Public);
            builder.SetWriteAccessLevel(AccessLevel.Public);
            builder.SetVendorId(vendorId);
            builder.SetSchemaName(schemaName);
            builder.AddMapField("entries", typeof(string), typeof(string));
            schema = builder.Finish();
        }

        var entity = element.GetEntity(schema);
        if (!entity.IsValid())
            entity = new Entity(schema);

        var existingMap = entity.Get<IDictionary<string, string>>("entries") ?? new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var kv in fields)
            existingMap[kv.Key] = kv.Value;

        entity.Set("entries", existingMap);
        element.SetEntity(entity);

        return new([], [element.Id.Value])
        {
            Evidence = new { elementId = element.Id.Value, schemaGuid = schemaGuid.ToString(), schemaName = schema.SchemaName, writtenKeys = fields.Keys.ToArray() }
        };
    }

    private static CategorySet ResolveCategories(Document doc, JsonElement op)
    {
        var set = doc.Application.Create.NewCategorySet();
        foreach (var c in op.GetProperty("categories").EnumerateArray())
        {
            var raw = c.GetString()!;
            if (!Enum.TryParse<BuiltInCategory>(raw, true, out var bic))
                throw Invalid($"Unknown BuiltInCategory '{raw}'.");
            var cat = doc.Settings.Categories.get_Item(bic)
                ?? throw Invalid($"Category '{raw}' is not available in this document.");
            set.Insert(cat);
        }
        if (set.IsEmpty)
            throw Invalid("No valid categories resolved for bind_shared_parameter.");
        return set;
    }
}
