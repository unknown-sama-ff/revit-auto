using System.Security.Cryptography;
using System.Text.Json;
using System.Text;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled IFC delivery exporter. Runs Document.Export inside an explicitly rolled-back
// transaction so the active Revit document remains unmodified and never auto-saves.
internal static class IfcExportService
{
    private const string InventoryName="RevitAuto_InventoryCode";
    internal static readonly Guid InventoryGuid=new("e836f493-7b9c-46f3-b2b8-55d85b597fc8");
    private static BuiltInCategory[] LegacyCategories => new List<BuiltInCategory>{
        BuiltInCategory.OST_DuctCurves,BuiltInCategory.OST_DuctFitting,BuiltInCategory.OST_DuctAccessory,BuiltInCategory.OST_DuctTerminal,
        BuiltInCategory.OST_PipeCurves,BuiltInCategory.OST_PipeFitting,BuiltInCategory.OST_PipeAccessory,BuiltInCategory.OST_Sprinklers,
        BuiltInCategory.OST_CableTray,BuiltInCategory.OST_CableTrayFitting,BuiltInCategory.OST_ElectricalEquipment,BuiltInCategory.OST_LightingFixtures,
        BuiltInCategory.OST_MechanicalEquipment,BuiltInCategory.OST_PlumbingFixtures,BuiltInCategory.OST_FireAlarmDevices,
        BuiltInCategory.OST_DuctInsulations,BuiltInCategory.OST_PipeInsulations,BuiltInCategory.OST_GenericModel}.ToArray();
    internal static BuiltInCategory[] InventoryCategories => LegacyCategories.Concat(new List<BuiltInCategory>{
        BuiltInCategory.OST_Walls, BuiltInCategory.OST_Doors, BuiltInCategory.OST_Windows,
        BuiltInCategory.OST_Floors, BuiltInCategory.OST_Roofs, BuiltInCategory.OST_Ceilings,
        BuiltInCategory.OST_CurtainWallPanels, BuiltInCategory.OST_CurtainWallMullions,
        BuiltInCategory.OST_Stairs, BuiltInCategory.OST_StairsRailing, BuiltInCategory.OST_Ramps,
        BuiltInCategory.OST_Columns, BuiltInCategory.OST_StructuralColumns, BuiltInCategory.OST_StructuralFraming,
        BuiltInCategory.OST_StructuralFoundation, BuiltInCategory.OST_Truss, BuiltInCategory.OST_StructuralTruss,
        BuiltInCategory.OST_Rebar, BuiltInCategory.OST_FlexPipeCurves, BuiltInCategory.OST_FlexDuctCurves,
        BuiltInCategory.OST_Conduit, BuiltInCategory.OST_ConduitFitting, BuiltInCategory.OST_ElectricalFixtures}).ToArray();
    private static string InventoryCode(Element e)=>IfcExportRules.InventoryCode(e.UniqueId);
    private static Element[] Inventory(Document doc,bool allDisciplines)
    {
        if(doc.IsLinked || doc.IsFamilyDocument || doc.IsReadOnly ||
           ModelingModePreference.Read(RuntimeFiles.DirectoryPath).Mode!="coordination")
            throw IfcExportRules.Invalid("Inventory requires an editable host project and deep coordination.");
        using var collector=new FilteredElementCollector(doc);
        using var filter=new ElementMulticategoryFilter(allDisciplines ? InventoryCategories : LegacyCategories);
        var rows=collector.WherePasses(filter).WhereElementIsNotElementType().Take(15001).ToArray();
        if(rows.Length is <1 or >15000)throw IfcExportRules.Invalid("Inventory scope out of bounds.");
        if(rows.Select(InventoryCode).Distinct(StringComparer.Ordinal).Count()!=rows.Length)
            throw IfcExportRules.Invalid("Duplicate native inventory identifiers.");
        return rows;
    }
    private static string InventoryDigest(Element[] rows)=>Convert.ToHexString(SHA256.HashData(
        Encoding.UTF8.GetBytes(string.Join("\n", rows.Select(InventoryCode).Order(StringComparer.Ordinal))))).ToLowerInvariant();
    private static IfcInventoryIncrement? ValidateInventory(Document doc,JsonElement op,Element[] a)
    {
        if(JsonDefaults.Int64(op,"inventoryCount")!=a.Length||JsonDefaults.String(op,"inventoryDigest")!=InventoryDigest(a))
            throw IfcExportRules.Invalid($"Native inventory scope drift; {a.Length} eligible instance(s).");
        var inc=IfcExportRules.ReadIncrement(op,a.Length);
        if(inc is not null)
        {
            var ids=inc.TargetIds.ToHashSet();
            if(a.Count(e=>ids.Contains(e.Id.Value))!=ids.Count)
                throw IfcExportRules.Invalid("Some exact increment IDs are not members of the native physical inventory.");
            var keep=a.Where(e=>!ids.Contains(e.Id.Value)).ToArray();
            if(InventoryDigest(keep)!=inc.ProtectedDigest || keep.Any(e=>e.get_Parameter(InventoryGuid)?.AsString()!=InventoryCode(e)))
                throw IfcExportRules.Invalid("Protected inventory count/digest or existing code values have drifted; write nothing.");
            var protectedCodes=keep.Select(InventoryCode).ToHashSet(StringComparer.Ordinal);
            foreach(var e in a.Where(e=>ids.Contains(e.Id.Value)))
            {
                var p=e.get_Parameter(InventoryGuid);
                var prior=p?.AsString();
                var needsNewBinding = p is null && IfcExportRules.AllDisciplines(op) &&
                    SharedParameterElement.Lookup(doc,InventoryGuid) is { } definition &&
                    doc.ParameterBindings.get_Item(definition.GetDefinition()) is InstanceBinding binding &&
                    !binding.Categories.Contains(e.Category) && e.Category.AllowsBoundParameters;
                if(p is null && !needsNewBinding || p?.IsReadOnly == true || prior==InventoryCode(e)||!IfcExportRules.CanPopulateIncrement(prior,protectedCodes))
                    throw IfcExportRules.Invalid("Increment must be writable, uncoded or a duplicate of a verified protected code: "+e.Id.Value);
            }
        }
        return inc;
    }

    internal static void ValidateInventory(Document doc,JsonElement op)=>_=ValidateInventory(doc,op,Inventory(doc,IfcExportRules.AllDisciplines(op)));

    internal static OperationReceipt BindInventory(Document doc,JsonElement op)
    {
        var a=Inventory(doc,IfcExportRules.AllDisciplines(op));
        var increment=ValidateInventory(doc,op,a);
        var existing=SharedParameterElement.Lookup(doc,InventoryGuid);
        if(existing is null)
        {
            using var collector=new FilteredElementCollector(doc);
            if(collector.OfClass(typeof(ParameterElement)).Any(x=>x.Name==InventoryName))
                throw IfcExportRules.Invalid("Reserved inventory name already has another definition.");
            var app=doc.Application;
            var previous=app.SharedParametersFilename;
            var temp=Path.Combine(Path.GetTempPath(),"ra-inventory-"+Guid.NewGuid().ToString("N")+".txt");
            try
            {
                File.WriteAllText(temp,string.Empty);
                app.SharedParametersFilename=temp;
                var file=app.OpenSharedParameterFile()??throw IfcExportRules.Invalid("Cannot open isolated shared definition.");
                var def=file.Groups.Create("RevitAuto").Definitions.Create(new ExternalDefinitionCreationOptions(InventoryName,SpecTypeId.String.Text){GUID=InventoryGuid});
                var cats=app.Create.NewCategorySet();
                foreach(var cat in a.Select(e=>e.Category).DistinctBy(c=>c.Id.Value))
                {
                    if(!cat.AllowsBoundParameters) throw IfcExportRules.Invalid("Inventory category cannot bind: "+cat.Name);
                    cats.Insert(cat);
                }
                if(!doc.ParameterBindings.Insert(def,app.Create.NewInstanceBinding(cats),GroupTypeId.IdentityData))
                    throw IfcExportRules.Invalid("Inventory binding rejected.");
            }
            finally
            {
                try {app.SharedParametersFilename=previous??string.Empty;}
                finally {File.Delete(temp);}
            }
            doc.Regenerate();
        }
        else if(existing.Name!=InventoryName||doc.ParameterBindings.get_Item(existing.GetDefinition()) is not InstanceBinding)
            throw IfcExportRules.Invalid("Existing inventory definition conflicts with instance contract.");
        else if(IfcExportRules.AllDisciplines(op))
        {
            // Extend an existing GUID in place, never replacing the definition or dropping categories.
            var definition=existing.GetDefinition();
            var binding=(InstanceBinding)doc.ParameterBindings.get_Item(definition);
            var categories=doc.Application.Create.NewCategorySet();
            foreach(Category original in binding.Categories) categories.Insert(original);
            bool added=false;
            foreach(var category in a.Select(e=>e.Category).DistinctBy(c=>c.Id.Value))
            {
                if(categories.Contains(category)) continue;
                if(!category.AllowsBoundParameters) throw IfcExportRules.Invalid("Inventory category cannot bind: "+category.Name);
                categories.Insert(category);
                added=true;
            }
            if(added)
            {
                var before=a.ToDictionary(e=>e.Id.Value,e=>e.get_Parameter(InventoryGuid)?.AsString());
                if(!doc.ParameterBindings.ReInsert(definition,doc.Application.Create.NewInstanceBinding(categories),definition.GetGroupTypeId()))
                    throw IfcExportRules.Invalid("Inventory category extension rejected.");
                doc.Regenerate();
                if(a.Any(e=>!string.IsNullOrEmpty(before[e.Id.Value]) && e.get_Parameter(InventoryGuid)?.AsString()!=before[e.Id.Value]))
                    throw IfcExportRules.Invalid("Inventory category extension disturbed existing instance codes.");
            }
        }
        var changed=new List<long>();
        var targets=increment?.TargetIds.ToHashSet();
        var inherited=new List<object>();
        var protectedSource=targets is null? null : a.Where(e=>!targets.Contains(e.Id.Value))
            .ToDictionary(InventoryCode,e=>e.Id.Value,StringComparer.Ordinal);
        foreach(var e in a)
        {
            var p=e.get_Parameter(InventoryGuid)??throw IfcExportRules.Invalid("Missing inventory binding: "+e.Id.Value);
            var prior=p.AsString();var code=InventoryCode(e);
            if(prior==code)continue;
            var sourceId=0L;
            var inheritedFromProtected=!string.IsNullOrEmpty(prior)&&
                protectedSource is not null&&protectedSource.TryGetValue(prior,out sourceId);
            if(targets is not null&&!targets.Contains(e.Id.Value) ||
               !string.IsNullOrEmpty(prior)&&!inheritedFromProtected || p.IsReadOnly || !p.Set(code))
                throw IfcExportRules.Invalid("Refusing to overwrite unowned/readonly inventory: "+e.Id.Value);
            if(inheritedFromProtected)inherited.Add(new {elementId=e.Id.Value,protectedOriginalElementId=sourceId});
            changed.Add(e.Id.Value);
        }
        doc.Regenerate();
        if(a.Any(e=>e.get_Parameter(InventoryGuid)?.AsString()!=InventoryCode(e)))
            throw IfcExportRules.Invalid("Inventory native readback mismatch.");
        return new([],changed){Evidence=new{inventoryCount=a.Length,inventoryDigest=InventoryDigest(a),
            verified=true,parameter=InventoryName,guid=InventoryGuid,protectedDigest=increment?.ProtectedDigest,
            protectedCount=protectedSource?.Count,inheritedCopies=inherited.ToArray()}};
    }

    public static object Export(Document doc, JsonElement request, CancellationToken cancellation)
    {
        var input = IfcExportRules.Parse(request);
        if (doc.IsModifiable)
            throw new BridgeException("document_busy", "Revit has another open transaction; cannot run IFC export.");

        if (input.FilterViewId is long viewId)
        {
            if (doc.GetElement(new ElementId(viewId)) is not View view || !view.IsValidObject || view.IsTemplate)
                throw IfcExportRules.Invalid($"filterViewId {viewId} is not an exportable non-template View.");
        }

        var parent = IfcExportRules.RequireExportDirectory(RuntimeFiles.Root, input.OutputDirectory);
        cancellation.ThrowIfCancellationRequested();
        // Keep Revit's own output and any side files together in a fresh directory.
        var directory = Path.Combine(parent, "ifc-" + Guid.NewGuid().ToString("N"));
        if (Directory.Exists(directory)) throw IfcExportRules.Invalid("New IFC run directory already exists.");
        Directory.CreateDirectory(directory);
        IfcExportRules.RequireExportDirectory(RuntimeFiles.Root, directory);
        var fullPath = Path.Combine(directory, input.FileName);
        if (Directory.EnumerateFileSystemEntries(directory).Any()) throw IfcExportRules.Invalid("New IFC run directory is not empty.");
        var version = input.IfcVersion switch
        {
            "IFC2x3CV2" => IFCVersion.IFC2x3CV2,
            "IFC4" => IFCVersion.IFC4,
            "IFC4RV" => IFCVersion.IFC4RV,
            "IFC4DTV" => IFCVersion.IFC4DTV,
            _ => throw IfcExportRules.Invalid($"Unsupported IFC version '{input.IfcVersion}'.")
        };

        var options = new IFCExportOptions
        {
            FileVersion = version,
            ExportBaseQuantities = input.ExportBaseQuantities,
            SpaceBoundaryLevel = input.SpaceBoundaryLevel
        };
        if (input.FilterViewId is long filterId)
            options.FilterViewId = new ElementId(filterId);

        cancellation.ThrowIfCancellationRequested();
        if(input.InventoryPset && (input.FilterViewId is null || input.ProbeDigest is null && Inventory(doc,input.AllDisciplines).Any(e=>e.get_Parameter(InventoryGuid)?.AsString()!=InventoryCode(e))))
            throw IfcExportRules.Invalid("Inventory Pset requires a scoped view and complete committed instance codes.");
        var pset=Path.Combine(directory,"inventory-pset.txt");
        if(input.InventoryPset)
        {
            File.WriteAllText(pset,IfcExportRules.InventoryMapping);
            options.AddOption("ExportUserDefinedPsets","true");
            options.AddOption("ExportUserDefinedPsetsFileName",pset);
        }
        var modifiedBefore = doc.IsModified;
        var probeBefore=!input.InventoryPset ? null : Inventory(doc,input.AllDisciplines).ToDictionary(e=>e.Id.Value,e=>e.get_Parameter(InventoryGuid)?.AsString());
        long[] probeWriteIds=[];
        object? inventoryProbeEvidence=null;
        var warnings=doc.GetWarnings().Count;
#if REVIT2027 || REVIT2026
        string? mappingName=null;
#endif
        const string transactionName = "AI Controlled IFC Export (Rollback-Safe)";
        bool exported;
        using (var tx = new Transaction(doc, transactionName))
        {
            if (tx.Start() != TransactionStatus.Started)
                throw new BridgeException("ifc_export_failed", "Could not start Revit transaction for IFC export.");
            RevitTransactionRunner.Attach(tx, FailurePolicyMode.StrictZeroWarnings);
            try
            {
                if(input.ProbeDigest is not null)
                {
                    var fields=new Dictionary<string,object?>{{"inventoryDigest",input.ProbeDigest},{"inventoryCount",input.ProbeCount}};
                    if(input.AllDisciplines) fields["inventoryScope"]="allDisciplines";
                    if(input.Increment is {} inc)
                    {
                        fields["inventoryIncrementIds"]=inc.TargetIds;
                        fields["inventoryProtectedDigest"]=inc.ProtectedDigest;
                    }
                    var binding=BindInventory(doc,JsonSerializer.SerializeToElement(fields));
                    probeWriteIds=binding.Changed.Order().ToArray();
                    inventoryProbeEvidence=binding.Evidence;
                }
#if REVIT2027 || REVIT2026
                if(input.InventoryPset)
                {
                    mappingName="RA-IFC-Mapping-"+Guid.NewGuid().ToString("N");
                    using var template=IFCParameterTemplate.Create(doc,mappingName);
                    const string psetName="RevitAuto_Identity";
#if REVIT2027
                    if(IFCUserDefinedPropertySet.FindPropertySetByName(doc,psetName) is not null)
                        throw IfcExportRules.Invalid("Existing model IFC inventory Pset must be reviewed rather than overwritten.");
#endif
                    template.ImportPropertySetupFromFile(pset);
#if REVIT2027
                    // The 2027 exporter consults native document Pset definitions when PropertyMapping is set.
                    // Some bundled builds import only template settings; materialize the same fixed mapping explicitly.
                    var definition=SharedParameterElement.Lookup(doc,InventoryGuid)??throw IfcExportRules.Invalid("Native inventory definition unavailable.");
                    using var custom=IFCUserDefinedPropertySet.FindPropertySetByName(doc,psetName)??IFCUserDefinedPropertySet.Create(doc,psetName);
                    custom.SetApplicableEntities(IfcExportRules.InventoryEntities);

                    if(!custom.GetProperties().Any())
                    {
                        using var property=new IFCUserDefinedProperty("InventoryCode",definition.Id,InventoryName,"Text",IFCUserDefinedPropertyType.Single,"");
                        custom.AddProperty(property);
                    }
                    if(!template.IsPropertySetAMemberOfTemplate(PropertySetupType.UserDefinedPropertySets,psetName))
                        template.AddPropertySet(PropertySetupType.UserDefinedPropertySets,true,psetName);
                    template.SetPropertySetExportingFlag(PropertySetupType.UserDefinedPropertySets,psetName,true);
#endif
                    template.ExportUserDefinedPropertySets=true;
                    doc.Regenerate();
                    options.AddOption("PropertyMapping",mappingName);
                }
#endif
                exported = doc.Export(directory, input.FileName, options);
            }
            finally
            {
                var status = tx.GetStatus();
                if (status == TransactionStatus.Started) status = tx.RollBack();
                if (status != TransactionStatus.RolledBack)
                    throw new BridgeException("ifc_rollback_unverified", "IFC export transaction rollback could not be verified.");
            }
        }

#if REVIT2027 || REVIT2026
        if(mappingName is not null && (IFCParameterTemplate.FindByName(doc,mappingName) is not null
#if REVIT2027
            || IFCUserDefinedPropertySet.FindPropertySetByName(doc,"RevitAuto_Identity") is not null
#endif
            ))
            throw new BridgeException("inventory_template_rollback_mismatch","Temporary IFC template survived rollback.");
#endif
        var probeAfter=probeBefore is null ? null : Inventory(doc,input.AllDisciplines);
        if(probeBefore is not null && (doc.GetWarnings().Count!=warnings ||
            probeAfter!.Length!=probeBefore.Count ||
            probeAfter.Any(e=>!probeBefore.TryGetValue(e.Id.Value,out var old)||e.get_Parameter(InventoryGuid)?.AsString()!=old)))
            throw new BridgeException("inventory_probe_rollback_mismatch","Inventory values did not restore after rollback.");
        if (!exported || !File.Exists(fullPath))
            throw new BridgeException("ifc_export_failed", $"Revit IFC export did not produce '{fullPath}'.");

        IfcExportRules.RequireExportDirectory(RuntimeFiles.Root, directory);
        var info = new FileInfo(fullPath);
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
            throw IfcExportRules.Invalid("IFC output cannot be a filesystem link.");
        var revisionAfter = RevitCommandRouter.Revision(doc);
        var emptyExportRollback = revisionAfter > input.ExpectedRevision && !input.InventoryPset &&
            DocumentChangeJournal.ProvesSingleEmptyRollback(
                RevitCommandRouter.ChangeDetails(doc, input.ExpectedRevision, 2), transactionName);
        if (info.Length <= 0 || doc.IsModified != modifiedBefore || doc.GetWarnings().Count != warnings ||
            !input.InventoryPset && revisionAfter != input.ExpectedRevision && !emptyExportRollback)
            throw new BridgeException("ifc_export_unverified", "IFC file or unchanged model state could not be verified.");
        string sha256;
        using (var stream = File.OpenRead(fullPath))
            sha256 = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();

        return NativeReadSnapshot.Freeze(new
        {
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            documentRequestedRevision = input.ExpectedRevision,
            emptyExportRollback,
            exported = true,
            outputPath = fullPath,
            exists = true,
            bytes = info.Length,
            sha256,
            ifcVersion = input.IfcVersion,
            inventoryPsetRequested=input.InventoryPset, inventoryProbeRolledBack=input.ProbeDigest is not null, inventoryModelStateVerified=probeBefore is not null,
            inventoryRequestedRevision=input.ExpectedRevision,inventoryProbeEvidence,
            inventoryProbeWriteCount=input.ProbeDigest is null ? (int?)null : probeWriteIds.Length,
            inventoryProbeWriteIdSha256=input.ProbeDigest is null ? null : Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(
                string.Join("\n",probeWriteIds.Select(id=>id.ToString(System.Globalization.CultureInfo.InvariantCulture)))))).ToLowerInvariant(),
            exportBaseQuantities = input.ExportBaseQuantities,
            spaceBoundaryLevel = input.SpaceBoundaryLevel,
            filterViewId = input.FilterViewId,
            documentModifiedBefore = modifiedBefore,
            documentModifiedAfter = doc.IsModified,
            saved = false
        });
    }
}
