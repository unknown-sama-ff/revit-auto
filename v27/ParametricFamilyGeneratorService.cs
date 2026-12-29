using System.IO;
using System.Text.Json;
using System.Security.Cryptography;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

// Controlled execution service for Slice #41 (+ R21 double_door full-parametric & material upgrade): generate_parametric_family.
internal static class ParametricFamilyGeneratorService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    private static string RetrofitPath(JsonElement op)
    {
        var path=JsonDefaults.String(op,"saveRfaPath") ?? "";
        if(!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\") ||
           !StringComparer.OrdinalIgnoreCase.Equals(Path.GetExtension(path),".rfa") ||
           !StringComparer.Ordinal.Equals(Path.GetFileNameWithoutExtension(path),JsonDefaults.String(op,"familyName")) ||
           path.Split('\\','/').Any(x=>x is "." or "..") || File.Exists(path) || Directory.Exists(path))
            throw Invalid("Lighting retrofit requires a new local RFA matching familyName.");
        for(var dir=new DirectoryInfo(Path.GetDirectoryName(path)!);dir is not null;dir=dir.Parent)
            if(!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint)!=0)
                throw Invalid("Lighting retrofit requires a pre-existing local parent without reparse points.");
        return path;
    }
    private static void BindFixedLighting(Document family,ConnectorElement connector)
    {
        BindElectrical(family,connector,BuiltInParameter.RBS_ELEC_VOLTAGE,"CoordinationVoltage",UnitUtils.ConvertToInternalUnits(220,UnitTypeId.Volts));
        BindElectrical(family,connector,BuiltInParameter.RBS_ELEC_NUMBER_OF_POLES,"CoordinationPoles",1,true);
        BindElectrical(family,connector,BuiltInParameter.RBS_ELEC_APPARENT_LOAD,"CoordinationApparentLoad",UnitUtils.ConvertToInternalUnits(40,UnitTypeId.VoltAmperes));
        BindElectrical(family,connector,BuiltInParameter.RBS_ELEC_POWER_FACTOR,"CoordinationPowerFactor",.9);
    }
    private static void BindElectrical(Document family,ConnectorElement inlet,BuiltInParameter bip,string field,double value,bool integer=false,bool panelType=false)
    {
        var fm=family.FamilyManager; var native=inlet.get_Parameter(bip);
        BridgeException Error(string cause) => new("electrical_connector_parameter", $"Native electrical connector rejected {field} ({bip}): {cause}.",
            new { field, builtInParameter=bip.ToString(), cause, familyCategory=family.OwnerFamily!.FamilyCategory?.Id.Value, connectorDomain=inlet.Domain.ToString(), electricalSystemType="PowerCircuit", expected=value });
        if(native is null) throw Error("missing_builtin_parameter");
        if(native.StorageType!=(integer?StorageType.Integer:StorageType.Double)) throw Error("wrong_storage_type");
        double Read()=>integer?native.AsInteger():native.AsDouble();
        if(fm.CanElementParameterBeAssociated(native))
        {
            var fp=panelType ? fm.GetParameters().SingleOrDefault(p => p.Definition.Name == field) : null;
            fp ??= fm.AddParameter(field,panelType ? GroupTypeId.Electrical : GroupTypeId.IdentityData,native.Definition.GetDataType(),false);
            if (fp.IsInstance || fp.Definition.GetDataType() != native.Definition.GetDataType()) throw Error("wrong_family_parameter_type");
            fm.AssociateElementParameterToFamilyParameter(native,fp);
            if(integer)fm.Set(fp,(int)value); else fm.Set(fp,value);
        }
        else if(Math.Abs(Read()-value)>1e-6)
        {
            // Some built-in Revit electrical connector settings are native writable
            // but are not associable with a type family parameter.
            if(native.IsReadOnly) throw Error("readonly_unassociated_parameter");
            if(!(integer?native.Set((int)value):native.Set(value))) throw Error("native_set_rejected");
        }
        family.Regenerate();
        if(Math.Abs(Read()-value)>1e-6)throw Error("readback_mismatch");
    }

    private const string PanelVoltageBinding = "配电盘电压";
    private const string PanelPolesBinding = "极数";

    private static int ConfigurePanelColumn(Family owner, bool write)
    {
        var parameter = owner.get_Parameter(BuiltInParameter.RBS_ELEC_PANEL_CONFIGURATION_PARAM);
        var singleColumn = (int)Autodesk.Revit.DB.Electrical.PanelConfiguration.OneColumn;
        if (parameter is null || parameter.StorageType != StorageType.Integer)
            throw Invalid("Native electrical panel configuration is missing or is not an integer.");
        if (write && parameter.AsInteger() != singleColumn && (parameter.IsReadOnly || !parameter.Set(singleColumn)))
            throw Invalid("Native electrical panel rejected the single-column configuration.");
        if (parameter.AsInteger() != singleColumn)
            throw Invalid("Native electrical panel single-column configuration did not read back.");
        return parameter.AsInteger();
    }

    private static string VerifyPanelBinding(FamilyManager manager, ConnectorElement connector, BuiltInParameter key,
        string expectedName, double expectedValue, bool integer)
    {
        var native = connector.get_Parameter(key);
        var binding = native is null ? null : manager.GetAssociatedFamilyParameter(native);
        var type = manager.CurrentType;
        if (native is null || binding is null || type is null || binding.IsInstance || binding.Definition.Name != expectedName)
            throw Invalid("Native panel connector lacks its required type binding: " + expectedName);
        double? typeValue = integer ? type.AsInteger(binding) : type.AsDouble(binding);
        double nativeValue = integer ? native.AsInteger() : native.AsDouble();
        if (!typeValue.HasValue || Math.Abs(typeValue.Value - expectedValue) > 1e-6 || Math.Abs(nativeValue - expectedValue) > 1e-6)
            throw Invalid("Native panel connector and family type values must match: " + expectedName);
        return binding.Definition.Name;
    }
    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        ParametricFamilyGeneratorRules.Validate(op);
        var geomKind = JsonDefaults.String(op, "geometryKind") ?? "box_extrusion";
        if (geomKind==MixedTrayTeeFamilyService.Kind) { MixedTrayTeeFamilyService.ValidatePaths(op); return; }
        if (geomKind==CoordinationLightingFamilyPrototype.Kind)
        {
            _=RetrofitPath(op);
            var source=checkElement(op.GetProperty("sourceFamilyId"));
            if(source is null)throw Invalid("Lighting retrofit source family was not resolved.");
            _=CoordinationLightingFamilyPrototype.Source(doc,source.Id);
            return;
        }
        if (ParametricFamilyGeneratorRules.IsAutonomousDevice(geomKind)) { _ = ValidateAutonomousDevice(doc, op); return; }
        if (ParametricFamilyGeneratorRules.IsSleeve(geomKind)) { _ = ResolveSleevePaths(doc, op); return; }
        if (ParametricFamilyGeneratorRules.IsIsolatedArtifact(geomKind)) { InlineAccessoryFamilyService.ValidatePaths(op); return; }
        if (ParametricFamilyGeneratorRules.IsFoundation(geomKind)) ValidateFoundationPaths(op);
        if (op.TryGetProperty("templatePath", out var tpEl))
        {
            var path = tpEl.GetString()!;
            if (!File.Exists(path))
                throw Invalid($"Family template '{path}' does not exist.");
        }
        else if (geomKind == "double_door")
        {
            if (FindDefaultDoorTemplate(doc) is null)
                throw Invalid("No default Door .rft family template was found in Revit template paths; specify templatePath explicitly.");
        }
        else if (FindDefaultGenericModelTemplate(doc) is null)
        {
            throw Invalid("No default Generic Model .rft family template was found in Revit template paths; specify templatePath explicitly.");
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        ParametricFamilyGeneratorRules.Validate(op);
        var familyName = JsonDefaults.String(op, "familyName")!;
        var geomKind = JsonDefaults.String(op, "geometryKind") ?? "box_extrusion";
        if (geomKind==CoordinationLightingFamilyPrototype.Kind)
        {
            var evidence=CoordinationLightingFamilyPrototype.Execute(doc,resolveId(op.GetProperty("sourceFamilyId")),RetrofitPath(op),BindFixedLighting);
            return new([],[]){Evidence=evidence};
        }
        if (ParametricFamilyGeneratorRules.IsAutonomousDevice(geomKind)) return ExecuteAutonomousDevice(doc, op);
        if (ParametricFamilyGeneratorRules.IsSleeve(geomKind)) return ExecuteSleeve(doc, op, geomKind);
        if (geomKind == "hosted_specialty_door") return ExecuteSpecialtyDoor(doc, op);
        if (geomKind == MixedTrayTeeFamilyService.Kind) return MixedTrayTeeFamilyService.Execute(doc,op);
        if (geomKind == "mep_duct_terminal_flush") return FlushTerminalFamilyService.Execute(doc, op);
        if (ParametricFamilyGeneratorRules.IsInlineAccessory(geomKind)) return InlineAccessoryFamilyService.Execute(doc, op, geomKind);
        var widthFt = Mm(PlanRules.Number(op, "widthMm"));
        var depthFt = Mm(PlanRules.Number(op, "depthMm"));
        var heightFt = Mm(PlanRules.Number(op, "heightMm"));
        var count = op.TryGetProperty("count", out var cEl) ? cEl.GetInt32() : 1;
        var spacingFt = op.TryGetProperty("spacingMm", out _) ? Mm(PlanRules.Number(op, "spacingMm")) : depthFt * 1.5;
        var frameWidthFt = op.TryGetProperty("frameWidthMm", out _) ? Mm(PlanRules.Number(op, "frameWidthMm")) : Mm(50.0);
        var leafThicknessFt = op.TryGetProperty("leafThicknessMm", out _) ? Mm(PlanRules.Number(op, "leafThicknessMm")) : Mm(45.0);
        var foundation = ParametricFamilyGeneratorRules.IsFoundation(geomKind);
        var window = ParametricFamilyGeneratorRules.IsHostedWindow(geomKind);
        if (window || geomKind == "mep_support_frame") InlineAccessoryFamilyService.ValidatePaths(op);
        if (foundation) ValidateFoundationPaths(op);
        var loadIntoProject = !op.TryGetProperty("loadIntoProject", out var lip) || lip.GetBoolean();
        var saveRfaPath = JsonDefaults.String(op, "saveRfaPath");

        var templatePath = JsonDefaults.String(op, "templatePath")
            ?? (geomKind == "double_door" ? FindDefaultDoorTemplate(doc) : FindDefaultGenericModelTemplate(doc))
            ?? throw Invalid($"No default .rft template found for geometryKind '{geomKind}'.");

        var tempDir = Path.Combine(Path.GetTempPath(), "revit-auto-rfa-gen", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var rfaPath = !string.IsNullOrWhiteSpace(saveRfaPath)
            ? saveRfaPath
            : Path.Combine(tempDir, $"{familyName}.rfa");

        var rfaParent = Path.GetDirectoryName(rfaPath);
        if (!string.IsNullOrWhiteSpace(rfaParent)) Directory.CreateDirectory(rfaParent);

        Document? famDoc = null;
        try
        {
            famDoc = doc.Application.NewFamilyDocument(templatePath)
                ?? throw Invalid("Application.NewFamilyDocument returned null.");

            int alignedConstraintCount = 0;
            object? windowNativeEvidence = null;
            object? foundationNativeEvidence = null;
            using (var tx = new Transaction(famDoc, "Generate Parametric Geometry"))
            {
                tx.Start();
                RevitTransactionRunner.Attach(tx,
                    geomKind == "hollow_square_pile" || window ? FailurePolicyMode.StrictZeroWarnings : FailurePolicyMode.GuardedCommit);
                if (window)
                {
                    windowNativeEvidence = BuildHostedWindow(famDoc, widthFt, heightFt, depthFt, count,
                        geomKind == "hosted_smoke_awning", ParametricFamilyGeneratorRules.ReadWindowNormalOffsetMm(op));
                }
                else if (geomKind == "double_door")
                {
                    alignedConstraintCount = BuildDoubleDoorFamily(famDoc, op, widthFt, depthFt, heightFt, frameWidthFt, leafThicknessFt);
                }
                else if (geomKind == "mep_support_frame")
                {
                    var family = famDoc.OwnerFamily;
                    if (family is null || family.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_GenericModel ||
                        family.FamilyPlacementType != FamilyPlacementType.OneLevelBased ||
                        NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(GenericForm)).Any()))
                        throw Invalid("Use a blank non-hosted Generic Model family template for supports.");
                    var sp = SketchPlane.Create(famDoc, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                    var dw = frameWidthFt;
                    var beam = famDoc.FamilyCreate.NewExtrusion(true, BuildRectCurveArrArray(-widthFt/2,widthFt/2,-depthFt/2,depthFt/2),sp,depthFt);
                    var left = famDoc.FamilyCreate.NewExtrusion(true, BuildRectCurveArrArray(-widthFt/2,-widthFt/2+dw,-dw/2,dw/2),sp,heightFt);
                    var right = famDoc.FamilyCreate.NewExtrusion(true, BuildRectCurveArrArray(widthFt/2-dw,widthFt/2,-dw/2,dw/2),sp,heightFt);
                    left.StartOffset = right.StartOffset = depthFt;
                    if (JsonDefaults.String(op,"seismicBrace") is string side)
                    {
                        // Vertical heel on outer rod, horizontal seat on underside.
                        var sign = side=="right" ? 1.0 : -1.0;
                        XYZ V(double z,double reach) => new(sign*(widthFt/2+reach),-dw/2,z);
                        double run=heightFt-depthFt;
                        XYZ[] profile=[V(depthFt,0),V(heightFt,run),V(heightFt,run-dw),V(depthFt+dw,0)];
                        var outline=new CurveArray();
                        for(int j=0;j<4;j++)outline.Append(Line.CreateBound(profile[j],profile[(j+1)%4]));
                        var curves=new CurveArrArray(); curves.Append(outline);
                        var vertical=SketchPlane.Create(famDoc,Plane.CreateByNormalAndOrigin(XYZ.BasisY,profile[0]));
                        var diagonal=famDoc.FamilyCreate.NewExtrusion(true,curves,vertical,dw);
                        var manager=famDoc.FamilyManager;
                        if(manager.CurrentType is null)manager.NewType("协调占位");
                        var tag=manager.AddParameter("RA_SeismicCoordination",GroupTypeId.IdentityData,SpecTypeId.String.Text,false);
                        manager.SetFormula(tag,$"\"45deg:{side}:review_required\"");
                        manager.Set(manager.AddParameter("CoordinationPurpose",GroupTypeId.IdentityData,SpecTypeId.String.Text,false),
                            "协调占位，待厂家深化与锚栓承载复核");
                        famDoc.Regenerate();
                        using var braceOptions=new Options{DetailLevel=ViewDetailLevel.Fine};
                        using var shape=diagonal.get_Geometry(braceOptions);
                        var body=shape.OfType<Solid>().Single(x=>x.Volume>0);
                        double volume=dw*dw*(run-dw/2);
                        if(Math.Abs(body.Volume-volume)>volume*1e-6 ||
                           !body.Faces.Cast<Face>().OfType<PlanarFace>().Any(f=>f.FaceNormal.Z>.999999 && Math.Abs(f.Origin.Z-heightFt)<Mm(.1)))
                            throw Invalid("Native diagonal brace volume or top seat mismatch.");
                    }
                    famDoc.Regenerate();
                    using var supportOptions=new Options{DetailLevel=ViewDetailLevel.Fine};
                    foreach(var (form, bottom, top) in new[] { (beam,0.0,depthFt),(left,depthFt,heightFt),(right,depthFt,heightFt) })
                    {
                        using var geometry=form.get_Geometry(supportOptions);
                        var solid=geometry.OfType<Solid>().Where(y=>y.Volume>0).ToArray();
                        var z=solid.SelectMany(x=>x.Faces.Cast<Face>().OfType<PlanarFace>()).Where(f=>Math.Abs(f.FaceNormal.Z)>0.99999).Select(f=>f.Origin.Z).ToArray();
                        if(solid.Length!=1 || z.Length!=2 || Math.Abs(z.Min()-bottom)>.1/304.8 || Math.Abs(z.Max()-top)>.1/304.8)
                            throw Invalid("Native support frame solid failed exact extrusion start/end readback.");
                    }
                }
                else if (foundation)
                {
                    foundationNativeEvidence=BuildStructuralFoundation(famDoc, op, geomKind, widthFt, depthFt, heightFt);
                }
                else
                {
                    var fm = famDoc.FamilyManager;
                    if (fm.CurrentType is null) fm.NewType("Default");
                    EnsureParam(fm, "Width", widthFt);
                    EnsureParam(fm, "Depth", depthFt);
                    EnsureParam(fm, "Height", heightFt);

                    var plane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero);
                    var sp = SketchPlane.Create(famDoc, plane);
                    var factory = famDoc.FamilyCreate;

                    var instances = geomKind == "louver_array" ? count : 1;
                    for (var i = 0; i < instances; i++)
                    {
                        var yOffset = i * spacingFt;
                        var loop = BuildRectCurveArrArray(-widthFt * 0.5, widthFt * 0.5, -depthFt * 0.5 + yOffset, depthFt * 0.5 + yOffset);
                        var extrudeHeight = geomKind == "canopy_extrusion" ? Math.Min(heightFt, Mm(300.0)) : heightFt;
                        _ = factory.NewExtrusion(true, loop, sp, extrudeHeight);
                    }
                }
                if (tx.Commit() != TransactionStatus.Committed) throw Invalid("Family geometry transaction did not commit.");
            }

            if(geomKind=="hollow_square_pile" && famDoc.GetWarnings().Count!=0)throw Invalid("Hollow pile family transaction left native warnings.");
            if (window && famDoc.GetWarnings().Count != 0) throw Invalid("Window transaction left native warnings.");
            famDoc.SaveAs(rfaPath, new SaveAsOptions { OverwriteExistingFile = !window && !foundation && geomKind != "mep_support_frame" });
            famDoc.Close(false);
            famDoc = null;

            string? supportChecksum=null;
            if(window || geomKind=="mep_support_frame" || geomKind=="hollow_square_pile")
            {
                using var supportFile=File.OpenRead(rfaPath);
                supportChecksum=Convert.ToHexString(SHA256.HashData(supportFile));
            }
            long? loadedFamilyId = null;
            var loadedTypes = new List<object>();
            if (loadIntoProject)
            {
                if (doc.LoadFamily(rfaPath, new AlwaysOverwriteFamilyLoadOptions(), out var loadedFam) && loadedFam is not null)
                {
                    loadedFamilyId = loadedFam.Id.Value;
                    foreach (var symId in loadedFam.GetFamilySymbolIds())
                    {
                        if (doc.GetElement(symId) is FamilySymbol sym)
                        {
                            if (!sym.IsActive) sym.Activate();
                            loadedTypes.Add(new { symbolId = sym.Id.Value, name = sym.Name });
                        }
                    }
                }
            }

            return new(loadedFamilyId.HasValue ? [loadedFamilyId.Value] : [], [])
            {
                Evidence = new
                {
                    familyName,
                    geometryKind = geomKind,
                    templateUsed = Path.GetFileName(templatePath),
                    savedRfaPath = !string.IsNullOrWhiteSpace(saveRfaPath) ? rfaPath : null,
                    alignedConstraintCount,
                    nativeSupportSolidCount = geomKind == "mep_support_frame" ? (int?)(op.TryGetProperty("seismicBrace",out _) ? 4 : 3) : null,
                    seismicBrace = JsonDefaults.String(op,"seismicBrace"),
                    sha256 = supportChecksum,
                    foundationNativeFlexVerified = foundation ? (bool?)true : null, foundationNativeEvidence,
                    windowNativeEvidence,
                    materialParams = window ? new[] { "窗框材质", "玻璃材质" } : geomKind == "double_door" ? new[] { "门框材质", "门扇材质" } : foundation ? new[] { "FoundationConcrete" } : Array.Empty<string>(),
                    loadedIntoProject = loadedFamilyId.HasValue,
                    familyId = loadedFamilyId,
                    loadedTypes
                }
            };
        }
        finally
        {
            if (famDoc is not null) { try { famDoc.Close(false); } catch { } }
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }


    private static JsonElement ValidateAutonomousDevice(Document doc, JsonElement op)
    {
        if (!AutonomousFamilyPreference.Read(RuntimeFiles.DirectoryPath))
            throw new BridgeException("autonomous_family_disabled","Enable the independent autonomous family workflow before generating a coordination artifact.");
        var mapped = ParametricFamilyGeneratorRules.MapAutonomousDevice(op);
        if (JsonDefaults.String(op,"connectorKind") is "none" or "wall_hydrant_dn65")
            _ = ResolveSleevePaths(doc, mapped);
        else
            InlineAccessoryFamilyService.ValidatePaths(mapped);
        return mapped;
    }

    private static void CheckFamilyFlag(Family ownerFamily, BuiltInParameter flag, int expected, bool enableWrite)
    {
        var value = ownerFamily.get_Parameter(flag);
        // A missing flag means that this family category/template does not expose the feature.
        if (value is null) return;
        if (value.StorageType != StorageType.Integer)
            throw Invalid("Sleeve family flag must be a native yes/no parameter: " + flag);
        if (enableWrite && value.AsInteger() != expected && !value.IsReadOnly)
            _ = value.Set(expected);
        if (value.AsInteger() != expected)
            throw Invalid($"Sleeve template flag {flag} must be {expected} (actual={value.AsInteger()}).");
    }

    internal static (XYZ center, XYZ normal) HydrantPort(string face,double w,double d,double h,double? sideHeight=null) => face switch
    {
        "bottom"=>(new XYZ(0,0,d/2),-XYZ.BasisY),
        "top"=>(new XYZ(0,h,d/2),XYZ.BasisY),
        "left"=>(new XYZ(-w/2,sideHeight??h/2,d/2),-XYZ.BasisX),
        "right"=>(new XYZ(w/2,sideHeight??h/2,d/2),XYZ.BasisX),
        _=>throw Invalid("Unsupported hydrant inlet face.")
    };

    private static OperationReceipt ExecuteAutonomousDevice(Document doc, JsonElement op)
    {
        var mapped = ValidateAutonomousDevice(doc, op);
        var connectorKind = JsonDefaults.String(op,"connectorKind");
        var hydrant = connectorKind == "wall_hydrant_dn65";
        var panel = connectorKind == "panel_power";
        var electrical = panel || connectorKind == "lighting_power";
        if (connectorKind != "none" && !hydrant && !electrical)
        {
            var native = InlineAccessoryFamilyService.Execute(doc,mapped,JsonDefaults.String(mapped,"geometryKind")!);
            var fields = JsonSerializer.SerializeToElement(native.Evidence).EnumerateObject().ToDictionary(x=>x.Name,x=>x.Value);
            fields["geometryKind"] = JsonSerializer.SerializeToElement("autonomous_coordination_device");
            fields["connectorKind"] = JsonSerializer.SerializeToElement(connectorKind);
            fields["projectConnectionVerified"] = JsonSerializer.SerializeToElement(false);
            fields["manufacturerCertified"] = JsonSerializer.SerializeToElement(false);
            return native with { Evidence = fields };
        }
        var paths = ResolveSleevePaths(doc,mapped);
        var surface = JsonDefaults.String(op,"mountDatum") == "wall_back_bottom";
        var w = Mm(PlanRules.Number(op,"widthMm"));
        var d = Mm(PlanRules.Number(op,"depthMm"));
        var h = Mm(PlanRules.Number(op,"heightMm"));
        var inletFace=JsonDefaults.String(op,"inletFace")??"bottom";
        var specifiedHeight = JsonDefaults.Double(op,"inletHeightMm");
        double? sideHeight=specifiedHeight.HasValue?Mm(specifiedHeight.Value):null;
        var (inletCenter,inletNormal)=HydrantPort(inletFace,w,d,h,sideHeight);
        var folder = Path.Combine(Path.GetDirectoryName(paths.Output)!, ".revit-auto-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        var temp = Path.Combine(folder, Path.GetFileName(paths.Output));
        Document? family = null;
        try
        {
            family = doc.Application.NewFamilyDocument(paths.Template) ?? throw Invalid("Could not create isolated coordination family.");
            if (family.OwnerFamily?.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_GenericModel ||
                family.OwnerFamily.FamilyPlacementType != FamilyPlacementType.OneLevelBased ||
                NativeCollector.Run(family,_c => _c.OfClass(typeof(GenericForm)).Any() ) ||
                NativeCollector.Run(family,_c => _c.OfClass(typeof(ConnectorElement)).Any()))
                throw Invalid("Coordination proxy requires a blank unhosted Generic Model template with no existing body or connectors.");
            Extrusion body;
            var auxiliaries=new List<Extrusion>();
            ConnectorElement? inlet = null;
            using (var tx = new Transaction(family,"Generate standalone coordination envelope"))
            {
                if (tx.Start() != TransactionStatus.Started) throw Invalid("Isolated coordination transaction could not start.");
                RevitTransactionRunner.Attach(tx, FailurePolicyMode.StrictZeroWarnings);
                if(hydrant)
                    family.OwnerFamily!.FamilyCategory = Category.GetCategory(family,BuiltInCategory.OST_PlumbingFixtures)
                        ?? throw Invalid("Native plumbing fixture category not found.");
                if (electrical)
                {
                    family.OwnerFamily!.FamilyCategory = Category.GetCategory(family,panel ? BuiltInCategory.OST_ElectricalEquipment : BuiltInCategory.OST_LightingFixtures)
                        ?? throw Invalid("Native electrical family category not found.");
                    if (panel)
                    {
                        CheckFamilyFlag(family.OwnerFamily!,BuiltInParameter.FAMILY_CONTENT_PART_TYPE,(int)PartType.PanelBoard,true);
                        family.Regenerate();
                        ConfigurePanelColumn(family.OwnerFamily!, true);
                    }
                }
                var fm = family.FamilyManager;
                if (fm.CurrentType is null) fm.NewType("Default");
                fm.Set(fm.AddParameter("CoordinationPurpose",GroupTypeId.IdentityData,SpecTypeId.String.Text,false),
                    hydrant ? "Coordination cabinet with DN65 wet-fire inlet; not product certified." : electrical ? "Electrical coordination only; not product certified." : "Coordination envelope only; NO native connectors; not product certified.");
                var plane = SketchPlane.Create(family,Plane.CreateByNormalAndOrigin(XYZ.BasisZ,XYZ.Zero));
                if (surface)
                {
                    fm.Set(fm.AddParameter("CoordinationMountDatum",GroupTypeId.IdentityData,SpecTypeId.String.Text,false),"wall_back_bottom");
                    CheckFamilyFlag(family.OwnerFamily!, BuiltInParameter.FAMILY_WORK_PLANE_BASED, 1, true);
                    CheckFamilyFlag(family.OwnerFamily!, BuiltInParameter.FAMILY_ALWAYS_VERTICAL, 0, true);
                    CheckFamilyFlag(family.OwnerFamily!, BuiltInParameter.FAMILY_ALLOW_CUT_WITH_VOIDS, 0, true);
                }
                Extrusion MakeBand(double ymin,double ymax)
                {
                    var band=family.FamilyCreate.NewExtrusion(true,BuildRectCurveArrArray(-w/2,w/2,ymin,ymax),plane,surface?d:h);
                    band.StartOffset=surface?0:-h/2; band.EndOffset=surface?d:h/2;
                    return band;
                }
                if(sideHeight is double center) {
                    // Center the native port without a protruding boss or changing the envelope.
                    var lower=center-Mm(33); var upper=center+Mm(33);
                    body=MakeBand(lower,upper);
                    auxiliaries.Add(MakeBand(0,lower));
                    auxiliaries.Add(MakeBand(upper,h));
                    fm.Set(fm.AddParameter("CoordinationInletHeight",GroupTypeId.Geometry,SpecTypeId.Length,false),center);
                }else
                    body=MakeBand(surface?0:-d/2,surface?h:d/2);
                if (hydrant)
                {
                    fm.Set(fm.AddParameter("CoordinationInletFace",GroupTypeId.IdentityData,SpecTypeId.String.Text,false),inletFace);
                    family.Regenerate();
                    using var geomOpts = new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine };
                    using var geometry = body.get_Geometry(geomOpts);
                    var faces=geometry.OfType<Solid>().SelectMany(x=>x.Faces.Cast<Face>()).OfType<PlanarFace>()
                        .Where(x=>x.Reference!=null && x.FaceNormal.DotProduct(inletNormal)>.999999 && Math.Abs((inletCenter-x.Origin).DotProduct(inletNormal))<Mm(.1)).ToArray();
                    if(faces.Length!=1)throw Invalid("Cabinet requires one matching planar inlet face.");
                    inlet=ConnectorElement.CreatePipeConnector(family,PipeSystemType.FireProtectWet,faces[0].Reference);
                    inlet.AssignAsPrimary();
                    var size=inlet.get_Parameter(BuiltInParameter.CONNECTOR_DIAMETER);
                    var value=Mm(65);
                    if(size is null || !fm.CanElementParameterBeAssociated(size)){
                        size=inlet.get_Parameter(BuiltInParameter.CONNECTOR_RADIUS);
                        value/=2;
                    }
                    if(size is null || !fm.CanElementParameterBeAssociated(size))
                        throw Invalid("Cannot bind the native DN65 connector size.");
                    var p=fm.AddParameter("CoordinationInletSize",GroupTypeId.Geometry,size.Definition.GetDataType(),false);
                    fm.AssociateElementParameterToFamilyParameter(size,p);
                    fm.Set(p,value);
                    var flow=inlet.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_DIRECTION_PARAM);
                    if(flow is null || flow.StorageType!=StorageType.Integer ||
                       (flow.AsInteger()!=(int)FlowDirectionType.In && (flow.IsReadOnly || !flow.Set((int)FlowDirectionType.In))))
                        throw Invalid("Cannot set native hydrant connector to inlet flow.");
                    family.Regenerate();
                    if(Math.Abs(size.AsDouble()-value)>Mm(.1))throw Invalid("DN65 connector size did not read back.");
                }
                if(electrical)
                {
                    family.Regenerate();
                    using var geomOpts = new Options { ComputeReferences = true, DetailLevel = ViewDetailLevel.Fine };
                    using var geometry = body.get_Geometry(geomOpts);
                    var z=surface?0:h/2;
                    var n=surface?-1:1;
                    var faces=geometry.OfType<Solid>().SelectMany(x=>x.Faces.Cast<Face>()).OfType<PlanarFace>()
                        .Where(x=>x.Reference!=null && x.FaceNormal.Z*n>.999999 && Math.Abs(x.Origin.Z-z)<Mm(.1)).ToArray();
                    if(faces.Length!=1) throw Invalid("Electrical envelope requires one exact connector face.");
                    // A three-pole distribution panel needs a primary family power connector, not a project PowerCircuit enum.
                    inlet=ConnectorElement.CreateElectricalConnector(family,panel?Autodesk.Revit.DB.Electrical.ElectricalSystemType.PowerUnBalanced:Autodesk.Revit.DB.Electrical.ElectricalSystemType.PowerCircuit,faces[0].Reference);
                    if(!inlet.IsPrimary)inlet.AssignAsPrimary();
                    family.Regenerate();
                    BindElectrical(family,inlet,BuiltInParameter.RBS_ELEC_VOLTAGE,panel ? PanelVoltageBinding : "CoordinationVoltage",UnitUtils.ConvertToInternalUnits(PlanRules.Number(op,"voltageV"),UnitTypeId.Volts),panelType: panel);
                    BindElectrical(family,inlet,BuiltInParameter.RBS_ELEC_NUMBER_OF_POLES,panel ? PanelPolesBinding : "CoordinationPoles",PlanRules.Number(op,"poles"),true,panel);
                    if(!panel)BindElectrical(family,inlet,BuiltInParameter.RBS_ELEC_APPARENT_LOAD,"CoordinationApparentLoad",UnitUtils.ConvertToInternalUnits(PlanRules.Number(op,"apparentLoadVa"),UnitTypeId.VoltAmperes));
                    if(op.TryGetProperty("powerFactor",out _))BindElectrical(family,inlet,BuiltInParameter.RBS_ELEC_POWER_FACTOR,"CoordinationPowerFactor",PlanRules.Number(op,"powerFactor"));
                    if(inlet.Domain!=Domain.DomainElectrical)throw Invalid("Native power connector domain mismatch.");
                }
                if (tx.Commit() != TransactionStatus.Committed) throw Invalid("Isolated coordination transaction did not commit.");
            }
            using var fineOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
            var solids = new[]{body}.Concat(auxiliaries).SelectMany(b=>b.get_Geometry(fineOpts)
                .OfType<Solid>()).Where(s=>s.Volume>0).ToArray();
            if (solids.Length != 1+auxiliaries.Count || Math.Abs(solids.Sum(x=>x.Volume)-w*d*h)>Math.Max(1e-10,w*d*h*1e-6) ||
                NativeCollector.Run(family,_c => _c.OfClass(typeof(ConnectorElement)).GetElementCount())!=(hydrant||electrical?1:0))
                throw Invalid("Coordination envelope native solid or connector count did not verify.");
            if(hydrant && (inlet is null || !inlet.IsPrimary || inlet.Domain!=Domain.DomainPiping ||
                inlet.Shape!=ConnectorProfileType.Round || inlet.Origin.DistanceTo(inletCenter)>Mm(.1) ||
                inlet.CoordinateSystem.BasisZ.DotProduct(inletNormal)<.999999 ||
                family.OwnerFamily!.FamilyCategory?.Id.Value!=(long)BuiltInCategory.OST_PlumbingFixtures ||
                inlet.get_Parameter(BuiltInParameter.RBS_PIPE_FLOW_DIRECTION_PARAM)?.AsInteger()!=(int)FlowDirectionType.In))
                throw Invalid("Native hydrant inlet origin, direction, flow or category did not verify.");
            if(electrical && (inlet is null || !inlet.IsPrimary || inlet.Domain!=Domain.DomainElectrical ||
                inlet.Origin.DistanceTo(new XYZ(0,surface?h/2:0,surface?0:h/2))>Mm(.1) ||
                inlet.CoordinateSystem.BasisZ.Z*(surface?-1:1)<.999999 ||
                family.OwnerFamily!.FamilyCategory?.Id.Value!=(long)(panel?BuiltInCategory.OST_ElectricalEquipment:BuiltInCategory.OST_LightingFixtures)))
                throw Invalid("Native power connector center, direction or family category did not verify.");
            object? nativePanel = null;
            if (panel)
            {
                var owner = family.OwnerFamily ?? throw Invalid("Native electrical panel has no OwnerFamily.");
                var part = owner.get_Parameter(BuiltInParameter.FAMILY_CONTENT_PART_TYPE)?.AsInteger();
                if (inlet is null || part != (int)PartType.PanelBoard || inlet.SystemClassification.ToString() != "PowerUnBalanced")
                    throw Invalid("Native panel part type or primary connector classification did not read back.");
                using var manager = family.FamilyManager;
                nativePanel = new { ownerPartType = part, panelConfiguration = "OneColumn", nativePanelConfiguration = ConfigurePanelColumn(owner, false),
                    systemClassification = inlet.SystemClassification.ToString(), primary = inlet.IsPrimary,
                    voltageBinding = VerifyPanelBinding(manager, inlet, BuiltInParameter.RBS_ELEC_VOLTAGE, PanelVoltageBinding,
                        UnitUtils.ConvertToInternalUnits(PlanRules.Number(op,"voltageV"),UnitTypeId.Volts), false),
                    polesBinding = VerifyPanelBinding(manager, inlet, BuiltInParameter.RBS_ELEC_NUMBER_OF_POLES, PanelPolesBinding,
                        PlanRules.Number(op,"poles"), true), typeBindingsVerified = true };
            }
            var pts = solids.SelectMany(s=>s.Edges.Cast<Edge>()).SelectMany(e=>e.Tessellate()).ToArray();
            var tol = Mm(.1);
            double Read(double size, Func<XYZ,double> get, bool fromZero=false)
            {
                var min=pts.Min(get); var max=pts.Max(get);
                if(Math.Abs(min-(fromZero?0:-size/2))>tol || Math.Abs(max-(fromZero?size:size/2))>tol) throw Invalid("Coordination envelope bounds disagree with requested size or datum.");
                return UnitUtils.ConvertFromInternalUnits(max-min,UnitTypeId.Millimeters);
            }
            if(surface && family.OwnerFamily!.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased)
                throw Invalid("Wall surface coordination datum did not produce a native work-plane family.");
            var mw=Read(w,p=>p.X); var md=surface?Read(d,p=>p.Z,true):Read(d,p=>p.Y); var mh=surface?Read(h,p=>p.Y,true):Read(h,p=>p.Z);
            family.SaveAs(temp,new SaveAsOptions{OverwriteExistingFile=false});
            family.Close(false); family=null;
            string sha256; using(var data=File.OpenRead(temp)) sha256=Convert.ToHexString(SHA256.HashData(data));
            File.Move(temp,paths.Output,overwrite:false);
            return new([],[]) {Evidence=new { geometryKind="autonomous_coordination_device", familyName=JsonDefaults.String(op,"familyName"),
                connectorKind, connectorCount=hydrant||electrical?1:0, projectConnectionVerified=false, internalLinkVerified=false,
                inlet=hydrant?new {diameterMm=65,systemType="FireProtectWet",flowDirection="In",face=inletFace,localOriginMm=new {x=inletCenter.X*304.8,y=inletCenter.Y*304.8,z=inletCenter.Z*304.8},outwardAxis=new {x=inletNormal.X,y=inletNormal.Y,z=inletNormal.Z}}:null,
                nativeConnectorsVerified=hydrant||electrical, electrical=electrical?new { voltageV=PlanRules.Number(op,"voltageV"),poles=PlanRules.Number(op,"poles"),apparentLoadVa=PlanRules.Number(op,"apparentLoadVa"),powerFactor=JsonDefaults.Double(op,"powerFactor"),distributionSystemVerified=false, nativePanel }:null, manufacturerCertified=false, coordinationOnly=true, loadedIntoProject=false,
                mountDatum=surface?"wall_back_bottom":"center", savedRfaPath=paths.Output, sha256, widthMm=mw,depthMm=md,heightMm=mh }};
        }
        finally
        {
            if (family is not null) {try {family.Close(false);} catch {}}
            try {Directory.Delete(folder,true);} catch {}
        }
    }
    private static (string Template, string Output) ResolveSleevePaths(Document doc, JsonElement op)
    {
        var output = JsonDefaults.String(op, "saveRfaPath")!;
        var template = JsonDefaults.String(op, "templatePath");
        if (template is null)
        {
            var names = new[] { "公制常规模型.rft", "Metric Generic Model.rft" };
            var roots = new List<string>{ doc.Application.FamilyTemplatePath };
            var version = doc.Application.VersionNumber;
            if (version.Length == 4 && version.All(char.IsAsciiDigit))
            {
                var ini = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                    "Autodesk", "Revit", "Autodesk Revit " + version, "Revit.ini");
                try
                {
                    foreach (var line in File.ReadLines(ini))
                    {
                        var parts = line.Split('=',2);
                        if (parts.Length == 2 && parts[0].Trim().Equals("FamilyTemplatePath",StringComparison.OrdinalIgnoreCase))
                            roots.Add(Environment.ExpandEnvironmentVariables(parts[1].Trim().Trim('"')));
                    }
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            }
            foreach (var root in roots.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                if (string.IsNullOrWhiteSpace(root) || !Path.IsPathFullyQualified(root) || root.StartsWith(@"\\") || !Directory.Exists(root)) continue;
                var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, MaxRecursionDepth = 3,
                    AttributesToSkip = FileAttributes.ReparsePoint };
                template = names.SelectMany(name => Directory.EnumerateFiles(root, name, options))
                    .OrderBy(path => path, StringComparer.OrdinalIgnoreCase).FirstOrDefault();
                if (template is not null) break;
            }
        }
        if (template is null || !Path.IsPathFullyQualified(template) || !File.Exists(template))
            throw Invalid("No existing absolute non-hosted metric Generic Model RFT was found; specify templatePath.");
        if (!Path.IsPathFullyQualified(output) || File.Exists(output) || Directory.Exists(output))
            throw Invalid("Sleeve requires an absolute new RFA output path; overwrite is forbidden.");
        return (template, output);
    }

    private static OperationReceipt ExecuteSleeve(Document doc, JsonElement op, string kind)
    {
        var paths = ResolveSleevePaths(doc, op);
        var (iw, ih, wall, length) = ParametricFamilyGeneratorRules.ReadSleeveDimensions(op);
        bool round = kind.Contains("round", StringComparison.Ordinal);
        var innerX = Mm(iw) / 2; var innerY = Mm(ih) / 2;
        var thick = Mm(wall); var span = Mm(length);
        var outerX = innerX + thick; var outerY = innerY + thick;
        var z0 = -span / 2; var z1 = span / 2;
        var folder = Path.Combine(Path.GetDirectoryName(paths.Output)!, ".revit-auto-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(folder);
        var temp = Path.Combine(folder, Path.GetFileName(paths.Output));
        Document? family = null;
        try
        {
            family = doc.Application.NewFamilyDocument(paths.Template) ?? throw Invalid("Could not create isolated sleeve family.");
            if (family.OwnerFamily?.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_GenericModel ||
                family.OwnerFamily.FamilyPlacementType is not (FamilyPlacementType.OneLevelBased or FamilyPlacementType.WorkPlaneBased))
                throw Invalid("Sleeve requires an unhosted OneLevelBased or WorkPlaneBased Generic Model template.");
            if (NativeCollector.Run(family,_c => _c.OfClass(typeof(GenericForm)).Any()))
                throw Invalid("Use a blank unhosted Generic Model family template without existing solid or void forms.");
            var owner = family.OwnerFamily;
            Extrusion outer;
            GeomCombination combined;
            using (var tx = new Transaction(family, "Create hollow penetration sleeve"))
            {
                if (tx.Start() != TransactionStatus.Started) throw Invalid("Could not start sleeve family transaction.");
                RevitTransactionRunner.Attach(tx, FailurePolicyMode.StrictZeroWarnings);
                CheckFamilyFlag(owner, BuiltInParameter.FAMILY_WORK_PLANE_BASED, 1, true);
                CheckFamilyFlag(owner, BuiltInParameter.FAMILY_ALWAYS_VERTICAL, 0, true);
                CheckFamilyFlag(owner, BuiltInParameter.FAMILY_ALLOW_CUT_WITH_VOIDS, 0, true);
                if (family.FamilyManager.CurrentType is null) family.FamilyManager.NewType("Default");
                var solidPlane = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, new XYZ(0, 0, z0)));
                // Extend the void past both faces to eliminate a coplanar end cap or membrane.
                var voidStart = z0 - Mm(2);
                var voidPlane = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, new XYZ(0, 0, voidStart)));
                var outerProfile = new CurveArrArray();
                outerProfile.Append(SleeveLoop(round, outerX, outerY, z0, false));
                var voidProfile = new CurveArrArray();
                voidProfile.Append(SleeveLoop(round, innerX, innerY, voidStart, false));
                outer = family.FamilyCreate.NewExtrusion(true, outerProfile, solidPlane, span);
                var bore = family.FamilyCreate.NewExtrusion(false, voidProfile, voidPlane, span + 2 * Mm(2));
                family.Regenerate();
                if (!outer.IsSolid || bore.IsSolid) throw Invalid("The native sleeve shell and void forms do not match their requested roles.");
                var outerId = outer.Id;
                var voidId = bore.Id;
                static bool MembersMatch(GeomCombination c, ElementId shell, ElementId cut)
                {
                    var ids = c.AllMembers.Cast<CombinableElement>().Select(e => e.Id).ToHashSet();
                    return ids.Count == 2 && ids.Contains(shell) && ids.Contains(cut);
                }
                // Some templates auto-combine an overlapping void with the solid. Never combine it twice.
                var combinations = outer.Combinations.Cast<GeomCombination>().ToArray();
                if (combinations.Length == 1 && MembersMatch(combinations[0], outerId, voidId))
                    combined = combinations[0];
                else if (combinations.Length == 0 && !bore.Combinations.Cast<GeomCombination>().Any())
                {
                    var members = new CombinableElementArray();
                    members.Append(outer);
                    members.Append(bore);
                    combined = family.CombineElements(members) ?? throw Invalid("Native family-only void cut did not produce a geometry combination.");
                }
                else throw Invalid("The sleeve template returned an unexpected native cut combination.");
                family.Regenerate();
                if (!MembersMatch(combined, outerId, voidId))
                    throw Invalid("Native cut combination does not contain exactly the sleeve shell and its void.");
                if (tx.Commit() != TransactionStatus.Committed) throw Invalid("Hollow sleeve transaction did not commit.");
            }
            CheckFamilyFlag(owner, BuiltInParameter.FAMILY_WORK_PLANE_BASED, 1, false);
            CheckFamilyFlag(owner, BuiltInParameter.FAMILY_ALWAYS_VERTICAL, 0, false);
            CheckFamilyFlag(owner, BuiltInParameter.FAMILY_ALLOW_CUT_WITH_VOIDS, 0, false);
            static IEnumerable<Solid> PhysicalSolids(GeometryElement? element, int depth = 0)
            {
                if (element is null || depth > 8) yield break;
                foreach (var item in element)
                {
                    if (item is Solid s && s.Volume > 0) yield return s;
                    else if (item is GeometryInstance instance)
                        foreach (var child in PhysicalSolids(instance.GetInstanceGeometry(), depth + 1)) yield return child;
                }
            }
            using var geometryOptions = new Options { DetailLevel = ViewDetailLevel.Fine };
            if (!combined.IsValidObject || !outer.IsValidObject)
                throw Invalid("The committed family cut no longer resolves to its original Revit elements.");
            var solids = PhysicalSolids(combined.get_Geometry(geometryOptions)).ToArray();
            // Native builds may expose the combined geometry on the visible solid member instead.
            if (solids.Length == 0) solids = PhysicalSolids(outer.get_Geometry(geometryOptions)).ToArray();
            if (solids.Length != 1) throw Invalid("Native sleeve cut must contain exactly one physical material solid.");
            var solid = solids[0];
            var targetVolume = (round ? Math.PI * (outerX * outerX - innerX * innerX) :
                4 * (outerX * outerY - innerX * innerY)) * span;
            // Curved cylindrical thin-wall solids use faceted integration in Revit's Solid.Volume; keep exact planar tolerance for rectangular sleeves.
            var relVolTol = round ? 2e-2 : 1e-5;
            var absVolDiff = Math.Abs(solid.Volume - targetVolume);
            if (absVolDiff > Math.Max(1e-10, targetVolume * relVolTol))
                throw Invalid($"Native sleeve solid volume does not match the hollow cross-section (actualFt3={solid.Volume:G8}, targetFt3={targetVolume:G8}, relErr={(targetVolume > 0 ? absVolDiff / targetVolume : double.NaN):P4}).");
            double boreIntersectionFt3;
            try
            {
                var clearanceProfile = CurveLoop.Create(SleeveLoop(round,innerX,innerY,z0-Mm(1),false).Cast<Curve>().ToArray());
                using var clearance = GeometryCreationUtilities.CreateExtrusionGeometry(new[] { clearanceProfile },XYZ.BasisZ,span+2*Mm(1));
                using var overlap = BooleanOperationsUtils.ExecuteBooleanOperation(solid,clearance,BooleanOperationsType.Intersect);
                boreIntersectionFt3 = overlap?.Volume ?? double.NaN;
            }
            catch (Autodesk.Revit.Exceptions.ApplicationException)
            {
                throw Invalid("Native exact whole-bore Boolean clearance check failed.");
            }
            if (!double.IsFinite(boreIntersectionFt3) || Math.Abs(boreIntersectionFt3)>1e-12)
                throw Invalid("Native whole-bore Boolean clearance proves material inside the required opening.");
            var tol = Mm(.1);
            double Ray(double x, double y)
            {
                using var line = Line.CreateBound(new XYZ(x,y,z0-Mm(1)), new XYZ(x,y,z1+Mm(1)));
                using var options = new SolidCurveIntersectionOptions();
                using var hit = solid.IntersectWithCurve(line, options);
                return Enumerable.Range(0, hit.SegmentCount).Sum(i => hit.GetCurveSegment(i).Length);
            }
            if (new[] { Ray(0,0), Ray(innerX*.95,0), Ray(-innerX*.95,0), Ray(0,innerY*.95), Ray(0,-innerY*.95) }.Any(x => x > tol))
                throw Invalid("Native sleeve is obstructed along the bore.");
            if (new[] { Ray(innerX+thick/2,0), Ray(-innerX-thick/2,0), Ray(0,innerY+thick/2), Ray(0,-innerY-thick/2) }.Any(x => Math.Abs(x-span) > tol))
                throw Invalid("Native sleeve perimeter does not span both ends.");
            var caps = solid.Faces.Cast<Face>().OfType<PlanarFace>().Where(x => Math.Abs(x.FaceNormal.Z) > .99999)
                .OrderBy(x => x.Origin.Z).ToArray();
            if (caps.Length != 2 || Math.Abs(caps[0].Origin.Z-z0)>tol || Math.Abs(caps[1].Origin.Z-z1)>tol ||
                caps.Any(x => x.EdgeLoops.Size != 2))
                throw Invalid("Native sleeve must have matching open profiles at both measured end planes.");
            (double W, double H) MeasureLoop(EdgeArray edges)
            {
                var curves = edges.Cast<Edge>().Select(e => e.AsCurve()).ToArray();
                if (round)
                {
                    if (curves.Any(c => c is not Arc) || curves.Length == 0)
                        throw Invalid("Round sleeve end loop is not made of native arcs.");
                    var arcs = curves.Cast<Arc>().ToArray();
                    var radius = arcs[0].Radius;
                    if (arcs.Any(a => Math.Abs(a.Radius-radius)>tol || Math.Abs(a.Center.X)>tol || Math.Abs(a.Center.Y)>tol))
                        throw Invalid("Round sleeve native end profile is not concentric.");
                    return (2*radius,2*radius);
                }
                if (curves.Length != 4 || curves.Any(c => c is not Line))
                    throw Invalid("Rectangular sleeve end loop does not have four native straight edges.");
                var points = curves.SelectMany(c => new[]{ c.GetEndPoint(0),c.GetEndPoint(1) }).ToArray();
                var w = points.Max(p => p.X)-points.Min(p => p.X);
                var h = points.Max(p => p.Y)-points.Min(p => p.Y);
                if (points.Any(p => Math.Abs(Math.Abs(p.X)-w/2)>tol || Math.Abs(Math.Abs(p.Y)-h/2)>tol))
                    throw Invalid("Rectangular sleeve end loop is not centered and axis-aligned.");
                return (w,h);
            }
            var observed = caps.Select(cap => cap.EdgeLoops.Cast<EdgeArray>().Select(MeasureLoop).OrderBy(v=>v.W*v.H).ToArray()).ToArray();
            if (observed.Any(v => Math.Abs(v[0].W-2*innerX)>tol || Math.Abs(v[0].H-2*innerY)>tol ||
                Math.Abs(v[1].W-2*outerX)>tol || Math.Abs(v[1].H-2*outerY)>tol))
                throw Invalid("Measured sleeve inner and outer dimensions differ from the requested profiles.");
            double FromFt(double x) => UnitUtils.ConvertFromInternalUnits(x, UnitTypeId.Millimeters);
            var section = observed[0];
            var observedLength = UnitUtils.ConvertFromInternalUnits(caps[1].Origin.Z-caps[0].Origin.Z, UnitTypeId.Millimeters);
            family.SaveAs(temp, new SaveAsOptions { OverwriteExistingFile = false });
            family.Close(false); family = null;
            string sha256; using (var file = File.OpenRead(temp)) sha256 = Convert.ToHexString(SHA256.HashData(file));
            File.Move(temp, paths.Output, overwrite: false);
            return new([],[]) { Evidence = new {
                familyName = JsonDefaults.String(op, "familyName"), geometryKind = kind,
                templateUsed = Path.GetFileName(paths.Template), savedRfaPath = paths.Output, sha256,
                category = "OST_GenericModel", loadedIntoProject = false, projectHoleCut = false, linkedModelModified = false, nativeHollowVerified = true,
                geometryMethod = "native-family-void-extrusion-combine", axis = new { x=0,y=0,z=1 },
                localCenterMm = new { x=0,y=0,z=0 }, axialStartMm = -observedLength/2, axialEndMm = observedLength/2,
                lengthMm = observedLength, innerDiameterMm = round ? FromFt(section[0].W) : (double?)null,
                innerWidthMm = FromFt(section[0].W), innerHeightMm = FromFt(section[0].H),
                wallThicknessMm = FromFt((section[1].W-section[0].W)/2), wallThicknessYMm = FromFt((section[1].H-section[0].H)/2),
                outerWidthMm = FromFt(section[1].W), outerHeightMm = FromFt(section[1].H), boreRays = 5, materialRays = 4, boreIntersectionFt3
            }};
        }
        finally
        {
            if (family is not null) { try { family.Close(false); } catch { } }
            try { Directory.Delete(folder, true); } catch { }
        }
    }

    private static CurveArray SleeveLoop(bool round, double x, double y, double z, bool reverse)
    {
        var result = new CurveArray();
        if (round)
        {
            var center = new XYZ(0,0,z);
            var a = Arc.Create(center, x, 0, Math.PI, XYZ.BasisX, XYZ.BasisY);
            var b = Arc.Create(center, x, Math.PI, 2*Math.PI, XYZ.BasisX, XYZ.BasisY);
            result.Append(reverse ? b.CreateReversed() : a);
            result.Append(reverse ? a.CreateReversed() : b);
        }
        else
        {
            XYZ[] points = [new(-x,-y,z),new(x,-y,z),new(x,y,z),new(-x,y,z)];
            if (reverse) Array.Reverse(points);
            for (var i=0; i<4; i++) result.Append(Line.CreateBound(points[i],points[(i+1)%4]));
        }
        return result;
    }
    private static void ValidateFoundationPaths(JsonElement op)
    {
        var template = JsonDefaults.String(op, "templatePath")!;
        var output = JsonDefaults.String(op, "saveRfaPath")!;
        if (!Path.IsPathFullyQualified(template) || !Path.IsPathFullyQualified(output))
            throw Invalid("Structural foundation inputs and outputs must use absolute file paths.");
        if (File.Exists(output) || Directory.Exists(output))
            throw Invalid("Foundation output already exists; overwrite is forbidden.");
    }

    private static object? BuildStructuralFoundation(Document famDoc, JsonElement op, string kind,
        double widthFt, double depthFt, double heightFt)
    {
        if (famDoc.OwnerFamily?.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_StructuralFoundation ||
            famDoc.OwnerFamily.FamilyPlacementType != FamilyPlacementType.OneLevelBased)
            throw Invalid("Foundation generation requires a OneLevelBased OST_StructuralFoundation template.");
        var fm = famDoc.FamilyManager;
        if (fm.CurrentType is null || string.IsNullOrWhiteSpace(fm.CurrentType.Name))
            fm.NewType("Default");
        if (fm.CurrentType is null || string.IsNullOrWhiteSpace(fm.CurrentType.Name))
            throw Invalid("Failed to establish a named family type for the structural foundation family.");
        var round = kind == "round_pile";
        var hollow=kind=="hollow_square_pile"?ParametricFamilyGeneratorRules.HollowPileSection(op):null;
        if(hollow is not null && (NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(GenericForm)).Any() ) ||
            NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(FamilyInstance)).Any() ) ||
            NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(ImportInstance)).Any() ) || NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(DirectShape)).Any())))
            throw Invalid("Hollow square piles require an empty isolated structural foundation RFT.");
        var pile=round||hollow is not null;
        var size = fm.AddParameter(pile ? "PileLength" : "CapThickness", GroupTypeId.Geometry, SpecTypeId.Length, false);
        var bottom = fm.AddParameter("FoundationBottomOffset", GroupTypeId.Geometry, SpecTypeId.Length, false);
        fm.Set(size, heightFt);
        fm.SetFormula(bottom, pile ? "-PileLength" : "-CapThickness");
        if(hollow is not null)
        {
            fm.Set(fm.AddParameter("RA_PilePrestressedDesignIntent",GroupTypeId.IdentityData,SpecTypeId.String.Text,false),hollow.Prestressed?"prestressed":"non_prestressed");
            fm.Set(fm.AddParameter("RA_PileReinforcementStatus",GroupTypeId.IdentityData,SpecTypeId.String.Text,false),"not modeled; no strand or reinforcement inferred");
        }

        var materialName = JsonDefaults.String(op, "materialName") ?? "Concrete";
        var material = NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(Material)).Cast<Material>()
            .FirstOrDefault(m => string.Equals(m.Name, materialName, StringComparison.OrdinalIgnoreCase)));
        if (material is null)
        {
            material = (Material)famDoc.GetElement(Material.Create(famDoc, materialName));
            material.MaterialClass = "Concrete";
            material.Color = new Color(185, 185, 185);
        }
        else if (!new[] { "Concrete", "\u6df7\u51dd\u571f" }.Contains(material.MaterialClass, StringComparer.OrdinalIgnoreCase))
        {
            throw Invalid("Requested family material already exists but its class is not verified as concrete.");
        }
        else if (material.Color is null || !material.Color.IsValid || (material.Color.Red + material.Color.Green + material.Color.Blue) < 120)
        {
            material.Color = new Color(185, 185, 185);
        }
        var familyMaterial = fm.AddParameter("FoundationConcrete", GroupTypeId.Materials, SpecTypeId.Reference.Material, false);
        fm.Set(familyMaterial, material.Id);

        var sp = SketchPlane.Create(famDoc, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
        var minX = -widthFt / 2; var maxX = widthFt / 2;
        var minY = -depthFt / 2; var maxY = depthFt / 2;
        CurveArrArray profile;
        if (round)
        {
            var r = widthFt / 2;
            var curves = new CurveArray();
            curves.Append(Arc.Create(XYZ.Zero, r, 0, Math.PI, XYZ.BasisX, XYZ.BasisY));
            curves.Append(Arc.Create(XYZ.Zero, r, Math.PI, 2 * Math.PI, XYZ.BasisX, XYZ.BasisY));
            profile = new CurveArrArray();
            profile.Append(curves);
        }
        else if(hollow is not null)
        {
            profile=BuildRectCurveArrArray(-widthFt/2,widthFt/2,-depthFt/2,depthFt/2);
            var inner=new CurveArray();
            if(hollow.HoleDiameterMm is double diameterMm)
            {
                var r=Mm(diameterMm)/2;
                var first=Arc.Create(XYZ.Zero,r,0,Math.PI,XYZ.BasisX,XYZ.BasisY);
                var second=Arc.Create(XYZ.Zero,r,Math.PI,2*Math.PI,XYZ.BasisX,XYZ.BasisY);
                inner.Append(second.CreateReversed());inner.Append(first.CreateReversed());
            }
            else
            {
                var hole=Enumerable.Reverse(hollow.HoleVertices).Select(v=>new XYZ(Mm(v.X),Mm(v.Y),0)).ToArray();
                for(int i=0;i<hole.Length;i++)inner.Append(Line.CreateBound(hole[i],hole[(i+1)%hole.Length]));
            }
            profile.Append(inner);
        }
        else if (kind == "polygon_cap")
        {
            var vertices = ParametricFamilyGeneratorRules.FoundationProfile(op)
                .Select(v => new XYZ(Mm(v.X), Mm(v.Y), 0)).ToArray();
            minX = vertices.Min(p => p.X); maxX = vertices.Max(p => p.X);
            minY = vertices.Min(p => p.Y); maxY = vertices.Max(p => p.Y);
            var curves = new CurveArray();
            for (var i = 0; i < vertices.Length; i++)
                curves.Append(Line.CreateBound(vertices[i], vertices[(i + 1) % vertices.Length]));
            profile = new CurveArrArray();
            profile.Append(curves);
        }
        else profile = BuildRectCurveArrArray(-widthFt / 2, widthFt / 2, -depthFt / 2, depthFt / 2);

        var extrusion = famDoc.FamilyCreate.NewExtrusion(true, profile, sp, -heightFt);
        var start = extrusion.get_Parameter(BuiltInParameter.EXTRUSION_START_PARAM);
        var end = extrusion.get_Parameter(BuiltInParameter.EXTRUSION_END_PARAM);
        var materialParameter = extrusion.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM);
        if (start is null || end is null || materialParameter is null || Math.Abs(start.AsDouble()) > Mm(0.1))
            throw Invalid("Could not establish a downward structural extrusion with its top at the family origin.");
        fm.AssociateElementParameterToFamilyParameter(end, bottom);
        fm.AssociateElementParameterToFamilyParameter(materialParameter, familyMaterial);
        famDoc.Regenerate();

        FamilyParameter? diameter = null;
        if (round)
        {
            var plan = NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
                .Where(v => !v.IsTemplate && v.ViewType == ViewType.FloorPlan)
                .OrderBy(v => v.Id.Value).FirstOrDefault()
)
                ?? throw Invalid("No family floor plan exists for the native diameter constraint.");
            var arcs = extrusion.Sketch.GetAllElements().Select(famDoc.GetElement).OfType<ModelCurve>()
                .Where(c => c.GeometryCurve is Arc).ToArray();
            if (arcs.Length == 0)
                throw Invalid("No model arc was found in the native pile extrusion sketch.");

            // Lock arc centers onto the template's orthogonal origin reference planes so flexing diameter never drifts center.
            var refPlanes = NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(ReferencePlane)).Cast<ReferencePlane>().ToArray());
            var centerLR = refPlanes.FirstOrDefault(rp => Math.Abs(rp.Normal.X) > 0.99 && Math.Abs(rp.BubbleEnd.X) < Mm(0.1));
            var centerFB = refPlanes.FirstOrDefault(rp => Math.Abs(rp.Normal.Y) > 0.99 && Math.Abs(rp.BubbleEnd.Y) < Mm(0.1));

            diameter = fm.AddParameter("PileDiameter", GroupTypeId.Geometry, SpecTypeId.Length, false);
            fm.Set(diameter, widthFt);
            foreach (var arc in arcs)
            {
                if (arc is ModelArc modelArc)
                {
                    var centerParam = modelArc.Parameters.Cast<Parameter>()
                        .FirstOrDefault(p => !p.IsReadOnly && p.StorageType == StorageType.Integer &&
                            (p.Definition?.Name?.Contains("Center Mark", StringComparison.OrdinalIgnoreCase) == true ||
                             p.Definition?.Name?.Contains("\u4e2d\u5fc3\u6807\u8bb0", StringComparison.OrdinalIgnoreCase) == true));
                    centerParam?.Set(1);
                }
                using var refOpts = new Options { ComputeReferences = true };
                using var arcGeom = arc.GeometryCurve.Reference is null ? arc.get_Geometry(refOpts) : null;
                var reference = arc.GeometryCurve.Reference ?? arcGeom?
                    .OfType<Arc>().Select(g => g.Reference).FirstOrDefault(r => r is not null)
                    ?? throw Invalid("Pile sketch arc is missing a native geometric reference.");
                var label = famDoc.FamilyCreate.NewDiameterDimension(plan, reference, new XYZ(widthFt, 0, 0));
                label.FamilyLabel = diameter;
                if (label.FamilyLabel?.Id != diameter.Id)
                    throw Invalid("Native diameter dimension was not bound to PileDiameter.");
            }
            if (centerLR is not null && centerFB is not null)
            {
                famDoc.Regenerate();
                using var centerRefOpts = new Options { ComputeReferences = true, IncludeNonVisibleObjects = true };
                foreach (var arc in arcs)
                {
                    using var centerGeom = arc.get_Geometry(centerRefOpts);
                    var centerRef = centerGeom?
                        .OfType<Point>().Select(pt => pt.Reference).FirstOrDefault(r => r is not null);
                    if (centerRef is not null)
                    {
                        try { famDoc.FamilyCreate.NewAlignment(plan, centerLR.GetReference(), centerRef); } catch { }
                        try { famDoc.FamilyCreate.NewAlignment(plan, centerFB.GetReference(), centerRef); } catch { }
                    }
                }
            }
        }

        // Flex and restore actual native geometry; never publish static-looking placeholder parameters.
        const double toleranceMm = 0.1;
        object? hollowEvidence=null;
        void Verify(string stage, double expectedHeight, double expectedDiameter)
        {
            famDoc.Regenerate();
            var extent = extrusion.get_BoundingBox(null) ?? throw Invalid("Native foundation solid has no bounds.");
            var assocParam = fm.GetAssociatedFamilyParameter(materialParameter);
            var currentMatId = fm.CurrentType?.AsElementId(familyMaterial) ?? ElementId.InvalidElementId;
            var matOk = assocParam?.Id == familyMaterial.Id && currentMatId == material.Id;
            var zOk = Math.Abs(extent.Max.Z) <= Mm(toleranceMm) && Math.Abs(extent.Min.Z + expectedHeight) <= Mm(toleranceMm);
            bool xyOk;
            string xyDiag;
            if (round)
            {
                // Verify analytic cylindrical faces directly (avoiding Revit's coarse mesh tessellation bias on get_BoundingBox).
                var cylFaces = new List<CylindricalFace>();
                using var cylOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
                using var geom = extrusion.get_Geometry(cylOpts);
                if (geom is not null)
                {
                    foreach (var obj in geom)
                    {
                        if (obj is Solid s && s.Volume > 0)
                        {
                            foreach (Face f in s.Faces)
                            {
                                if (f is CylindricalFace cf) cylFaces.Add(cf);
                            }
                        }
                    }
                }
                var expectedR = expectedDiameter * 0.5;
                xyOk = cylFaces.Count > 0 && cylFaces.All(cf =>
                {
                    var rx = cf.get_Radius(0).GetLength();
                    var ry = cf.get_Radius(1).GetLength();
                    return Math.Abs(cf.Axis.Z) > 0.999999
                        && Math.Abs(cf.Origin.X) <= Mm(toleranceMm)
                        && Math.Abs(cf.Origin.Y) <= Mm(toleranceMm)
                        && Math.Abs(rx - expectedR) <= Mm(toleranceMm)
                        && Math.Abs(ry - expectedR) <= Mm(toleranceMm);
                });
                xyDiag = cylFaces.Count == 0
                    ? "cylFaces=0"
                    : $"cylFaces={cylFaces.Count}, rMm={cylFaces[0].get_Radius(0).GetLength() * 304.8:F2}/{cylFaces[0].get_Radius(1).GetLength() * 304.8:F2}, centerMm=({cylFaces[0].Origin.X * 304.8:F2},{cylFaces[0].Origin.Y * 304.8:F2})";
            }
            else
            {
                xyOk = Math.Abs(extent.Min.X - minX) <= Mm(toleranceMm)
                    && Math.Abs(extent.Max.X - maxX) <= Mm(toleranceMm)
                    && Math.Abs(extent.Min.Y - minY) <= Mm(toleranceMm)
                    && Math.Abs(extent.Max.Y - maxY) <= Mm(toleranceMm);
                xyDiag = $"boundsMm=[X:{extent.Min.X * 304.8:F2}..{extent.Max.X * 304.8:F2}, Y:{extent.Min.Y * 304.8:F2}..{extent.Max.Y * 304.8:F2}]";
            }
            if(hollow is not null)hollowEvidence=VerifyHollowPileSolid(extrusion,hollow,expectedHeight);
            if (!zOk || !xyOk || !matOk)
                throw Invalid(
                    $"Foundation native geometry or concrete binding failed at '{stage}' " +
                    $"(zOk={zOk}, xyOk={xyOk}, matOk={matOk}; {xyDiag}, " +
                    $"Z:[{extent.Min.Z * 304.8:F2}..{extent.Max.Z * 304.8:F2}]mm, " +
                    $"expectedH={expectedHeight * 304.8:F2}mm, expectedD={expectedDiameter * 304.8:F2}mm, " +
                    $"matAssoc={assocParam?.Definition?.Name ?? "null"}, curMat={currentMatId.Value}, targetMat={material.Id.Value}).");
        }
        Verify("initial", heightFt, widthFt);
        fm.Set(size, heightFt + Mm(10));
        if (diameter is not null) fm.Set(diameter, widthFt + Mm(10));
        Verify("flexed", heightFt + Mm(10), widthFt + Mm(10));
        fm.Set(size, heightFt);
        if (diameter is not null) fm.Set(diameter, widthFt);
        Verify("restored", heightFt, widthFt);
        return hollowEvidence;
    }

    private static object VerifyHollowPileSolid(Extrusion extrusion,ParametricFamilyGeneratorRules.HollowPileProfile section,double lengthFt)
    {
        const double toleranceMm=.1;
        double tolerance=Mm(toleranceMm);
        using var options=new Options{DetailLevel=ViewDetailLevel.Fine,IncludeNonVisibleObjects=true};
        using var geometry=extrusion.get_Geometry(options);
        var solids=geometry?.OfType<Solid>().Where(s=>s.Volume>1e-10).ToArray()??[];
        if(solids.Length!=1)throw Invalid("Hollow pile must have one native concrete solid with a true through-hole.");
        var solid=solids[0];var net=solid.Volume*Math.Pow(.3048,3);var theoretical=section.VolumeM3(JsonDefaults.InternalToMm(lengthFt));
        if(!double.IsFinite(net)||Math.Abs(net-theoretical)>Math.Max(1e-6,theoretical*.0005))
            throw Invalid("Hollow pile native net volume does not match the evidenced square minus inner hole.");
        var caps=solid.Faces.Cast<Face>().OfType<PlanarFace>().Where(f=>Math.Abs(f.FaceNormal.Z)>.999999).ToArray();
        if(caps.Length!=2 || !caps.Any(f=>Math.Abs(f.Origin.Z)<=tolerance)||!caps.Any(f=>Math.Abs(f.Origin.Z+lengthFt)<=tolerance))
            throw Invalid("The actual pile solid must have top at 0 and bottom at minus the native PileLength.");
        var half=section.SideMm/2;
        (double X,double Y)[] square=[(-half,-half),(half,-half),(half,half),(-half,half)];
        bool MatchLines(Curve[] curves,(double X,double Y)[] vertices)
        {
            if(curves.Length!=vertices.Length||curves.Any(c=>c is not Line {IsBound:true}))return false;
            bool At(XYZ p,(double X,double Y) v)=>Math.Abs(p.X-Mm(v.X))<=tolerance&&Math.Abs(p.Y-Mm(v.Y))<=tolerance;
            return Enumerable.Range(0,vertices.Length).All(i=>curves.Count(c=>
                (At(c.GetEndPoint(0),vertices[i])&&At(c.GetEndPoint(1),vertices[(i+1)%vertices.Length]))||
                (At(c.GetEndPoint(1),vertices[i])&&At(c.GetEndPoint(0),vertices[(i+1)%vertices.Length])))==1);
        }
        bool MatchHole(Curve[] curves)
        {
            if(section.HoleDiameterMm is not double diameter)return MatchLines(curves,section.HoleVertices);
            var radius=Mm(diameter)/2;
            return curves.Length>=1 && curves.All(c=>c is Arc a && Math.Abs(a.Radius-radius)<=tolerance &&
                Math.Abs(a.Center.X)<=tolerance && Math.Abs(a.Center.Y)<=tolerance) &&
                Math.Abs(curves.Sum(c=>c is Arc {IsBound:false}?2*Math.PI*radius:c.Length)-2*Math.PI*radius)<=tolerance*2;
        }
        foreach(var face in caps)
        {
            var loops=face.GetEdgesAsCurveLoops().Select(l=>l.ToArray()).ToArray();
            if(loops.Length!=2||loops.Count(l=>MatchLines(l,square))!=1||loops.Count(MatchHole)!=1)
                throw Invalid("Hollow pile cap did not read back the exact outer square and inner through-hole loop.");
        }
        if(section.HoleDiameterMm is double dmm)
        {
            var cylinders=solid.Faces.Cast<Face>().OfType<CylindricalFace>().ToArray();var radius=Mm(dmm)/2;
            if(cylinders.Length==0||cylinders.Any(c=>Math.Abs(c.Axis.Z)<.999999||Math.Abs(c.Origin.X)>tolerance||
                Math.Abs(c.Origin.Y)>tolerance||Math.Abs(c.get_Radius(0).GetLength()-radius)>tolerance||
                Math.Abs(c.get_Radius(1).GetLength()-radius)>tolerance))
                throw Invalid("Native internal cylindrical faces did not match the measured circular hole.");
        }
        return new {outerSideMm=section.SideMm,holeDiameterMm=section.HoleDiameterMm,
            holeProfileMm=section.HoleVertices.Select(v=>new{xMm=v.X,yMm=v.Y}).ToArray(),
            pileLengthMm=JsonDefaults.InternalToMm(lengthFt),netSectionAreaMm2=section.NetAreaMm2,theoreticalNetVolumeM3=theoretical,nativeNetVolumeM3=net,
            nativeThroughHoleVerified=true,pilePrestressedDesignIntent=section.Prestressed,reinforcementModeled=false,
            crossSectionFixed=true,nativeLengthParameter="PileLength",capacityVerified=false};
    }

    // Exact-size hosted family. Frame/sash geometry is generated only in a fresh RFA.
    private static object BuildHostedWindow(Document d, double width, double height, double depth, int bays,
        bool smoke, double offsetMm)
    {
        var owner = d.OwnerFamily;
        if (owner?.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_Windows ||
            owner.FamilyPlacementType != FamilyPlacementType.OneLevelBasedHosted ||
            NativeCollector.Run(d,_c => _c.OfClass(typeof(GenericForm)).Any() ) ||
            NativeCollector.Run(d,_c => _c.OfClass(typeof(FamilyInstance)).Any() ) ||
            NativeCollector.Run(d,_c => _c.OfClass(typeof(ImportInstance)).Any() ) ||
            NativeCollector.Run(d,_c => _c.OfClass(typeof(DirectShape)).Any() ) ||
            NativeCollector.Run(d,_c => _c.OfClass(typeof(CurveElement)).Cast<CurveElement>()
                .Any(c => c.CurveElementType is CurveElementType.SymbolicCurve)))
            throw Invalid("Use an empty wall-hosted window template without sample bodies or plan symbols.");
        var walls = NativeCollector.Run(d,_c => _c.OfClass(typeof(Wall)).Cast<Wall>().ToArray());
        if (walls.Length != 1)
            throw new BridgeException(walls.Length == 0 ? "window_host_missing" : "window_host_ambiguous",
                "A window template must contain exactly one prototype wall.");
        var wall = walls[0];
        if (wall.Location is not LocationCurve { Curve: Line { IsBound: true } axis } ||
            Math.Abs(axis.Direction.DotProduct(XYZ.BasisX)) < .999999 ||
            Math.Abs(wall.Orientation.DotProduct(XYZ.BasisY)) < .999999)
            throw Invalid("Prototype wall must use family X for longitudinal and Y for normal direction.");
        var exterior = wall.Orientation.Normalize();
        var fm = d.FamilyManager;
        if (fm.CurrentType is null) fm.NewType(smoke ? "联动排烟上悬窗" : "普通窗");
        void Size(BuiltInParameter id, string zh, string en, double target)
        {
            var p = FindDoorDimensionParam(fm, id, zh, en) ?? throw Invalid("Missing window " + en);
            fm.Set(p, target);
            if (Math.Abs((fm.CurrentType!.AsDouble(p) ?? -1) - target) > Mm(.1)) throw Invalid("Window size mismatch: " + en);
        }
        Size(BuiltInParameter.WINDOW_HEIGHT, "高度", "Height", height);
        Size(BuiltInParameter.WINDOW_WIDTH, "宽度", "Width", width);
        d.Regenerate();

        var cut = NativeCollector.Run(d,_c => _c.OfClass(typeof(Opening)).Cast<Opening>().SingleOrDefault()
)
            ?? throw Invalid("The template must supply exactly one native opening.");
        if (cut.Host?.Id != wall.Id) throw Invalid("The native opening is not bound to the prototype wall.");
        var bounds = cut.get_BoundingBox(null) ?? throw Invalid("Native window aperture unavailable.");
        if (Math.Abs(bounds.Max.X - bounds.Min.X - width) > Mm(.5) || Math.Abs(bounds.Max.Z - bounds.Min.Z - height) > Mm(.5))
            throw Invalid("The native aperture does not match the required width and height.");

        static double ToMm(double ft) => JsonDefaults.InternalToMm(ft);
        var centers = NativeCollector.Run(d,_c => _c.OfClass(typeof(ReferencePlane)).Cast<ReferencePlane>()
            .Where(IsHostedWindowCenter).ToArray());
        var inside = ReadHostedWindowFaces(wall, ShellLayerType.Interior);
        var outside = ReadHostedWindowFaces(wall, ShellLayerType.Exterior);
        var resolution = ParametricFamilyGeneratorRules.ResolveWindowCenter(
            inside.Select(f => f.StationMm).ToArray(), outside.Select(f => f.StationMm).ToArray(),
            centers.Select(p => new WindowCenterCandidate(
                ToMm(p.GetPlane().Origin.DotProduct(exterior)), p.Normal.Normalize().DotProduct(exterior))).ToArray(), offsetMm);
        if (Math.Abs(outside.Max(f => f.StationMm) - inside.Min(f => f.StationMm) - ToMm(wall.Width)) > .1)
            throw new BridgeException("window_host_thickness_unverified",
                "The measured wall shell separation does not equal the native prototype wall thickness.");

        var plan = NativeCollector.Run(d,_c => _c.OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
            .Where(v => !v.IsTemplate && v.ViewType == ViewType.FloorPlan && v.GenLevel is not null)
            .OrderBy(v => v.Id.Value).FirstOrDefault()
)
            ?? throw new BridgeException("window_center_view_missing", "A native family plan with a level is required to constrain the window.");
        var planSketch = SketchPlane.Create(d, plan.GenLevel.Id);
        var symbolZ = planSketch.GetPlane().Origin.Z;
        var equalityX = bounds.Max.X + Mm(150);
        var referenceReach = Math.Max(Math.Abs(bounds.Max.X - bounds.Min.X), Mm(500));
        double NativeY(double stationMm) => Mm(stationMm) * Math.Sign(exterior.Y);

        ReferencePlane MakePlanReference(string name, double stationMm)
        {
            var y = NativeY(stationMm);
            var datum = d.FamilyCreate.NewReferencePlane(
                new XYZ(bounds.Min.X - referenceReach, y, symbolZ),
                new XYZ(bounds.Max.X + referenceReach, y, symbolZ), XYZ.BasisZ, plan);
            datum.Name = name;
            // Adding a constraint datum must not rebase the template's existing family insertion origin.
            var origin = datum.get_Parameter(BuiltInParameter.DATUM_PLANE_DEFINES_ORIGIN);
            if (origin is { StorageType: StorageType.Integer } && origin.AsInteger() != 0 &&
                (origin.IsReadOnly || !origin.Set(0)))
                throw new BridgeException("window_center_origin_conflict", "The generated datum tried to redefine the family insertion origin.");
            d.Regenerate();
            return datum;
        }

        Line PlanDimensionLine(double a, double b, double locationX) =>
            Line.CreateBound(new XYZ(locationX, Math.Min(NativeY(a), NativeY(b)) - Mm(40), symbolZ),
                             new XYZ(locationX, Math.Max(NativeY(a), NativeY(b)) + Mm(40), symbolZ));

        ReferencePlane center;
        Dimension? equality = null;
        if (!resolution.CreateCenterReference) center = centers.Single();
        else
        {
            // Do not use an origin guess, wall bounding-box center or a static datum. Use the
            // two actual host face references so wall thickness can drive the midpoint.
            try
            {
                center = MakePlanReference(ParametricFamilyGeneratorRules.WindowEqDatum, resolution.HostCenterMm);
                // The Is Reference parameter's stored integer is not a documented conversion
                // from FamilyInstanceReferenceType. Use an identified native datum, not a guessed enum.
                if (center.GetReference() is null)
                    throw new BridgeException("window_center_reference_unavailable", "The new wall-center datum has no native geometry reference.");
                var refs = new ReferenceArray();
                refs.Append(inside.Single().NativeReference);
                refs.Append(center.GetReference());
                refs.Append(outside.Single().NativeReference);
                equality = d.FamilyCreate.NewDimension(plan,
                    PlanDimensionLine(inside[0].StationMm, outside[0].StationMm, equalityX), refs);
                equality.AreSegmentsEqual = true;
                d.Regenerate();
                if (!equality.AreSegmentsEqual || equality.References.Size != 3 || equality.Segments.Size != 2)
                    throw new BridgeException("window_center_eq_unverified", "The native three-reference wall-center EQ did not survive regeneration.");
            }
            catch (Exception ex) when (ex is Autodesk.Revit.Exceptions.ApplicationException or System.ArgumentException or System.InvalidOperationException)
            {
                throw new BridgeException("window_center_eq_failed", "Cannot constrain the new wall-center datum to the two prototype faces: " + ex.Message);
            }
        }

        var frameReference = center;
        Dimension? offsetDim = null;
        if (Math.Abs(offsetMm) > 1e-9)
        {
            frameReference = MakePlanReference("RA_WindowFrameSetback", resolution.FrameCenterMm);
            var refs = new ReferenceArray();
            refs.Append(center.GetReference()); refs.Append(frameReference.GetReference());
            offsetDim = d.FamilyCreate.NewDimension(plan,
                PlanDimensionLine(resolution.HostCenterMm, resolution.FrameCenterMm, equalityX + Mm(100)), refs);
            offsetDim.IsLocked = true;
            d.Regenerate();
            if (!offsetDim.IsLocked)
                throw new BridgeException("window_frame_setback_unverified", "The explicit frame offset is not locked relative to the wall center.");
        }

        var normalCenterMm = resolution.FrameCenterMm;
        var framePlane = SketchPlane.Create(d, frameReference.Id);
        var sketchDot = framePlane.GetPlane().Normal.Normalize().DotProduct(exterior);
        var planeY = framePlane.GetPlane().Origin.Y;
        var frameY = planeY;
        if (Math.Abs(sketchDot) < .999999 || Math.Abs(ToMm(framePlane.GetPlane().Origin.DotProduct(exterior)) - normalCenterMm) > .10)
            throw new BridgeException("window_frame_plane_unverified", "Native frame sketch plane is not the verified wall midpoint plus the explicit setback.");

        void Marker(string name, ForgeTypeId type, string formula)
        {
            var p = fm.AddParameter(name, GroupTypeId.IdentityData, type, false);
            fm.SetFormula(p, formula);
        }
        Marker(ParametricFamilyGeneratorRules.WindowKindParam, SpecTypeId.String.Text,
            smoke ? "\"hosted_smoke_awning\"" : "\"hosted_window\"");
        Marker(ParametricFamilyGeneratorRules.WindowOffsetParam, SpecTypeId.Number,
            offsetMm.ToString("G17", System.Globalization.CultureInfo.InvariantCulture));
        Marker(ParametricFamilyGeneratorRules.WindowExteriorAxisParam, SpecTypeId.Number, exterior.Y >= 0 ? "1" : "-1");
        if (equality is not null)
            Marker(ParametricFamilyGeneratorRules.WindowCenterBindingParam, SpecTypeId.String.Text,
                "\""+ParametricFamilyGeneratorRules.WindowEqBinding+"\"");

        FamilyParameter Surface(string key, string material, Color color, int transparency)
        {
            var p = fm.AddParameter(key, GroupTypeId.Materials, SpecTypeId.Reference.Material, false);
            var id = Material.Create(d, material);
            var m = (Material)d.GetElement(id); m.Color = color; m.Transparency = transparency;
            fm.Set(p, id);
            return p;
        }
        var metal = Surface("窗框材质", "RA_窗框金属", new Color(75, 80, 88), 0);
        var glass = Surface("玻璃材质", "RA_窗扇玻璃", new Color(145, 186, 203), 65);
        var frameCategory = d.Settings.Categories.NewSubcategory(owner.FamilyCategory,
            ParametricFamilyGeneratorRules.WindowFrameEvidence);
        var planCategory = d.Settings.Categories.NewSubcategory(owner.FamilyCategory,
            ParametricFamilyGeneratorRules.WindowPlanEvidence);
        FamilyParameter? open = null, closed = null;
        if (smoke)
        {
            open = fm.AddParameter("开启排烟扇", GroupTypeId.Visibility, SpecTypeId.Boolean.YesNo, true);
            closed = fm.AddParameter("关闭排烟扇", GroupTypeId.Visibility, SpecTypeId.Boolean.YesNo, true);
            fm.Set(open, 0); fm.SetFormula(closed, "not(开启排烟扇)");
            fm.Set(fm.AddParameter("控制方式", GroupTypeId.IdentityData, SpecTypeId.String.Text, false),
                "消防联动电动及手动，协调示意开启75度，非产品认证");
        }

        var parts = new List<(GenericForm Form, FamilyParameter? State, bool Frame, double Bottom, XYZ[]? OpenProfile)>();
        double bottom = bounds.Min.Z, top = bounds.Max.Z, left = bounds.Min.X, right = bounds.Max.X;
        double frame = Mm(45), pivot = top - frame;
        CurveArrArray Profile(XYZ[] corners)
        {
            var ring = new CurveArray();
            for (var i = 0; i < corners.Length; i++) ring.Append(Line.CreateBound(corners[i], corners[(i + 1) % corners.Length]));
            var profile = new CurveArrArray(); profile.Append(ring); return profile;
        }

        // Revit may use another SketchPlane when constructing a form. Coplanarity
        // alone is insufficient; the rolled-back movement check below proves the binding.
        bool OnFramePlane(SketchPlane? actual)
        {
            if (actual is null) return false;
            var p = actual.GetPlane();
            return Math.Abs(p.Normal.Normalize().DotProduct(exterior)) >= .999999 &&
                Math.Abs(ToMm(p.Origin.DotProduct(exterior)) - normalCenterMm) <= .10;
        }

        Sweep SweepAlongFrame(double x, double end, XYZ[] local)
        {
            var path = new CurveArray();
            path.Append(Line.CreateBound(new XYZ(x, frameY, pivot), new XYZ(end, frameY, pivot)));
            var profile = d.Application.Create.NewCurveLoopsProfile(Profile(local));
            var sweep = d.FamilyCreate.NewSweep(true, path, framePlane, profile, 0, ProfilePlaneLocation.Start);
            d.Regenerate();
            if (!OnFramePlane(sweep.PathSketch?.SketchPlane))
                throw new BridgeException("window_open_sash_path_unverified", "The native open sash path is not attached to the frame work plane.");
            return sweep;
        }

        XYZ[] SolidVertices(GenericForm form)
        {
            using var options = new Options { DetailLevel = ViewDetailLevel.Fine, IncludeNonVisibleObjects = true };
            using var geometry = form.get_Geometry(options);
            var solid = geometry?.OfType<Solid>().SingleOrDefault(s => s.Volume > 1e-10)
                ?? throw Invalid("Missing native window solid.");
            return solid.Edges.Cast<Edge>().SelectMany(e => e.Tessellate()).ToArray();
        }

        // NewSweep transforms an XY profile into the plane normal to the path. Measure that
        // transform from an asymmetric witness, instead of guessing Autodesk's local axes.
        // The witness is always rolled back inside the isolated family document.
        (XYZ U, XYZ V)? openBasis = null;
        if (smoke)
        {
            using var witness = new SubTransaction(d);
            if (witness.Start() != TransactionStatus.Started)
                throw new BridgeException("window_open_sash_basis_unverified", "Cannot start an isolated sweep profile check.");
            try
            {
                var sweep = SweepAlongFrame(left, left + Mm(60),
                    [XYZ.Zero, new XYZ(Mm(25), 0, 0), new XYZ(0, Mm(40), 0)]);
                var atStart = SolidVertices(sweep).Where(p => Math.Abs(p.X - left) <= Mm(.1)).ToArray();
                var pivotPoint = new XYZ(left, frameY, pivot);
                XYZ Direction(double length)
                {
                    var hits = atStart.Select(p => p - pivotPoint)
                        .Where(p => Math.Abs(p.GetLength() - Mm(length)) <= Mm(.1)).Select(p => p.Normalize()).ToArray();
                    if (hits.Length == 0 || hits.Any(p => p.DotProduct(hits[0]) < .999999))
                        throw new BridgeException("window_open_sash_basis_unverified", "Native sweep profile orientation is missing or ambiguous.");
                    return hits[0];
                }
                var u = Direction(25); var v = Direction(40);
                if (!atStart.Any(p => p.DistanceTo(pivotPoint) <= Mm(.1)) || Math.Abs(u.DotProduct(v)) > 1e-6 ||
                    Math.Abs(u.X) > 1e-6 || Math.Abs(v.X) > 1e-6)
                    throw new BridgeException("window_open_sash_basis_unverified", "Native sweep profile axes do not describe the measured hinge plane.");
                openBasis = (u,v);
            }
            finally { witness.RollBack(); }
            d.Regenerate();
        }

        void Part(double x, double end, double z, double upper, double thick, FamilyParameter mat,
            FamilyParameter? state = null, bool isFrame = false)
        {
            GenericForm form;
            XYZ[]? openProfile = null;
            if (state is not null && state == open)
            {
                // Keep open-sash rotation distinct from the fixed jamb and its plan evidence.
                // The true top pivot is at the verified setback, not at the cut AABB Y.
                const double angle = Math.PI * 75 / 180;
                XYZ Vertex(double across, double heightValue) =>
                    new(x, frameY + exterior.Y * (across * Math.Cos(angle) - (heightValue - pivot) * Math.Sin(angle)),
                        pivot + (heightValue - pivot) * Math.Cos(angle) + across * Math.Sin(angle));
                openProfile = [Vertex(-thick/2,z), Vertex(thick/2,z), Vertex(thick/2,upper), Vertex(-thick/2,upper)];
                var basis = openBasis ?? throw Invalid("Open sash sweep profile basis was not established.");
                var hinge = new XYZ(x, frameY, pivot);
                var local = openProfile.Select(p => new XYZ(
                    (p - hinge).DotProduct(basis.U), (p - hinge).DotProduct(basis.V), 0)).ToArray();
                form = SweepAlongFrame(x, end, local);
            }
            else
            {
                XYZ[] pts = [new(x, planeY, z), new(end, planeY, z), new(end, planeY, upper), new(x, planeY, upper)];
                var extrusion = d.FamilyCreate.NewExtrusion(true, Profile(pts), framePlane, thick);
                extrusion.StartOffset = -thick / 2;
                extrusion.EndOffset = thick / 2;
                form = extrusion;
            }
            if (isFrame) form.Subcategory = frameCategory;
            fm.AssociateElementParameterToFamilyParameter(form.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM), mat);
            if (state is not null)
                fm.AssociateElementParameterToFamilyParameter(form.get_Parameter(BuiltInParameter.IS_VISIBLE_PARAM), state);
            parts.Add((form, state, isFrame, z, openProfile));
        }
        Part(left, right, bottom, bottom + frame, depth, metal, isFrame: true);
        Part(left, right, top - frame, top, depth, metal, isFrame: true);
        double bay = (width - frame) / bays;
        for (var i = 0; i <= bays; i++)
        {
            double x = left + i * bay;
            Part(x, x + frame, bottom + frame, top - frame, depth, metal, isFrame: true);
            if (i == bays) break;
            double l = x + frame + Mm(3), r = x + bay - Mm(3), z = bottom + frame + Mm(3),
                h = top - frame - Mm(18), rim = Mm(25);
            foreach (var state in smoke ? new[] { closed, open } : new FamilyParameter?[] { null })
            {
                Part(l, r, z, z + rim, Mm(30), metal, state);
                Part(l, r, h - rim, h, Mm(30), metal, state);
                Part(l, l + rim, z + rim, h - rim, Mm(30), metal, state);
                Part(r - rim, r, z + rim, h - rim, Mm(30), metal, state);
                Part(l + rim, r - rim, z + rim, h - rim, Mm(8), glass, state);
            }
        }

        var symbols = new[] { (left, left + frame), (right - frame, right) }.Select(pair =>
        {
            var line = Line.CreateBound(new XYZ(pair.Item1, frameY, symbolZ), new XYZ(pair.Item2, frameY, symbolZ));
            var symbol = d.FamilyCreate.NewSymbolicCurve(line, planSketch);
            symbol.Subcategory = planCategory.GetGraphicsStyle(GraphicsStyleType.Projection);
            return symbol;
        }).ToArray();
        d.Regenerate();
        var symbolLocks = symbols.Select(symbol =>
        {
            // A curve drawn at the current Y is not a host-thickness constraint.
            var reference = symbol.GeometryCurve.Reference;
            if (reference is null)
            {
                using var options = new Options { ComputeReferences = true, IncludeNonVisibleObjects = true, View = plan };
                using var geometry = symbol.get_Geometry(options);
                reference = geometry?.OfType<Line>().Select(c => c.Reference).Where(r => r is not null).SingleOrDefault();
            }
            if (reference is null)
                throw new BridgeException("window_plan_reference_missing", "No native geometric reference for a window jamb plan symbol.");
            var alignment = d.FamilyCreate.NewAlignment(plan, frameReference.GetReference(), reference);
            if (!alignment.IsLocked)
                throw new BridgeException("window_plan_alignment_unverified", "Native plan graphics were not locked to the frame datum.");
            return alignment;
        }).ToArray();
        d.Regenerate();
        foreach (var symbol in symbols)
        {
            if (symbol.GeometryCurve is not Line { IsBound: true } line ||
                symbol.Subcategory?.Id != planCategory.GetGraphicsStyle(GraphicsStyleType.Projection).Id ||
                Enumerable.Range(0, 2).Any(i => Math.Abs(ToMm(line.GetEndPoint(i).DotProduct(exterior)) - normalCenterMm)
                    > ParametricFamilyGeneratorRules.WindowCenterToleranceMm))
                throw Invalid("Native plan jamb graphics did not read back on the verified normal center.");
        }

        void ProveSolid((GenericForm Form, FamilyParameter? State, bool Frame, double Bottom, XYZ[]? OpenProfile) part)
        {
            var vertices = SolidVertices(part.Form);
            var coordinates = vertices.Select(p => ToMm(p.DotProduct(exterior))).ToArray();
            if (coordinates.Length == 0) throw Invalid("Window solid had no measurable edges.");
            if (part.State is not null &&
                fm.GetAssociatedFamilyParameter(part.Form.get_Parameter(BuiltInParameter.IS_VISIBLE_PARAM))?.Id != part.State.Id)
                throw Invalid("Native smoke sash visibility binding did not survive regeneration.");
            if (part.State != open || !smoke)
            {
                var minMm = coordinates.Min();
                var maxMm = coordinates.Max();
                if (!ParametricFamilyGeneratorRules.MatchesWindowFrameCenter(normalCenterMm, minMm, maxMm))
                    throw Invalid(FormattableString.Invariant(
                        $"Native closed window/frame is off center: expected {normalCenterMm:F3} mm, solid range [{minMm:F3}, {maxMm:F3}] mm."));
                if (part.Form is not Extrusion extrusion || !OnFramePlane(extrusion.Sketch.SketchPlane))
                    throw Invalid("Native closed window extrusion is not attached to the verified frame sketch plane.");
                if (part.Frame && part.Form.Subcategory.Id != frameCategory.Id)
                    throw Invalid("Native fixed window frame did not retain its dedicated geometry subcategory.");
            }
            else if (part.Form is not Sweep sweep || !OnFramePlane(sweep.PathSketch?.SketchPlane) ||
                part.OpenProfile is not { Length: 4 } profile ||
                profile.Any(p => !vertices.Any(v => v.DistanceTo(p) <= Mm(.2))) ||
                (part.Bottom < pivot - Mm(100) && coordinates.Max() <= normalCenterMm + 20))
                throw new BridgeException("window_open_sash_geometry_unverified",
                    "The native open sash did not retain the frame-attached hinge and expected 75 degree geometry.");
        }

        foreach (var part in parts.Where(p => p.State is null || p.State == closed)) ProveSolid(part);
        if (open is not null && closed is not null)
        {
            void VerifyVisibility(int expectedOpen)
            {
                if (fm.CurrentType!.AsInteger(open) != expectedOpen || fm.CurrentType.AsInteger(closed) != 1 - expectedOpen)
                    throw Invalid("The native smoke sash states are not mutually exclusive.");
            }
            VerifyVisibility(0);
            fm.Set(open, 1);
            d.Regenerate();
            VerifyVisibility(1);
            foreach (var part in parts.Where(p => p.State == open)) ProveSolid(part);
            fm.Set(open, 0);
            d.Regenerate();
            VerifyVisibility(0);
        }
        // Prove motion rather than trusting the ID of the sketch plane supplied to
        // NewExtrusion/NewSweep. Restrict the temporary edit to this family document.
        (double Min, double Max) Extent(GenericForm form)
        {
            var projected = SolidVertices(form).Select(p => ToMm(p.DotProduct(exterior))).ToArray();
            return (projected.Min(), projected.Max());
        }

        var unshifted = parts.Select(p => Extent(p.Form)).ToArray();
        var initialSymbolStations = symbols.Select(symbol => ToMm(symbol.GeometryCurve.GetEndPoint(0).DotProduct(exterior))).ToArray();
        using (var motion = new SubTransaction(d))
        {
            if (motion.Start() != TransactionStatus.Started)
                throw Invalid("Could not start isolated native window binding verification.");
            try
            {
                if (offsetDim is not null) d.Delete(offsetDim.Id);
                if (equality is not null) d.Delete(equality.Id);
                d.Regenerate();
                const double probeMm = 12;
                ElementTransformUtils.MoveElement(d, frameReference.Id, exterior * Mm(probeMm));
                d.Regenerate();
                if (Math.Abs(ToMm(frameReference.GetPlane().Origin.DotProduct(exterior)) - normalCenterMm - probeMm) > .10)
                    throw Invalid("Native window binding check could not move its isolated reference datum.");
                for (var i = 0; i < parts.Count; i++)
                {
                    var shifted = Extent(parts[i].Form);
                    if (Math.Abs(shifted.Min - unshifted[i].Min - probeMm) > .10 ||
                        Math.Abs(shifted.Max - unshifted[i].Max - probeMm) > .10)
                        throw Invalid("Native window solid did not follow the frame datum in the isolated movement check.");
                }
                for (var i = 0; i < symbols.Length; i++)
                    if (Math.Abs(ToMm(symbols[i].GeometryCurve.GetEndPoint(0).DotProduct(exterior)) -
                        initialSymbolStations[i] - probeMm) > .10)
                        throw Invalid("Native window plan graphics did not follow the frame datum in the isolated movement check.");
            }
            finally { motion.RollBack(); }
        }
        d.Regenerate();
        for (var i = 0; i < parts.Count; i++)
        {
            var restored = Extent(parts[i].Form);
            if (Math.Abs(restored.Min - unshifted[i].Min) > .10 || Math.Abs(restored.Max - unshifted[i].Max) > .10)
                throw Invalid("Native window movement check did not restore the original solid geometry.");
        }

        var after = cut.get_BoundingBox(null) ?? throw Invalid("Native aperture missing after generation.");
        var finalCenter = ParametricFamilyGeneratorRules.ResolveWindowCenter(
            HostedWindowFaceStationsMm(wall, ShellLayerType.Interior), HostedWindowFaceStationsMm(wall, ShellLayerType.Exterior),
            [new WindowCenterCandidate(ToMm(center.GetPlane().Origin.DotProduct(exterior)), center.Normal.Normalize().DotProduct(exterior))],
            offsetMm);
        if ((equality is not null && (!equality.AreSegmentsEqual || equality.References.Size != 3 ||
                equality.Segments.Size != 2 || equality.Segments.Cast<DimensionSegment>().Any(segment =>
                    Math.Abs(ToMm(segment.Value ?? double.NaN) - Math.Abs(inside[0].StationMm - outside[0].StationMm) / 2) > .10 ||
                    !segment.Value.HasValue))) ||
            (offsetDim is not null && (!offsetDim.IsLocked || offsetDim.References.Size != 2)) ||
            symbolLocks.Any(alignment => !alignment.IsLocked) ||
            Math.Abs(finalCenter.FrameCenterMm - ToMm(frameReference.GetPlane().Origin.DotProduct(exterior))) > .10)
            throw new BridgeException("window_center_constraints_lost", "Host midpoint, explicit setback or symbolic curve locks were lost after native regeneration.");
        if (bounds.Min.DistanceTo(after.Min) > Mm(.10) || bounds.Max.DistanceTo(after.Max) > Mm(.10) ||
            cut.Host?.Id != wall.Id || d.GetWarnings().Count != 0)
            throw Invalid("Window generation changed the template aperture or produced native warnings.");
        return new { frameNormalOffsetMm = offsetMm, projectedCenterMm = normalCenterMm,
            namedNativeCenterReference = center.GetReference() is not null,
            centerReferenceSource = equality is null ? "template" : ParametricFamilyGeneratorRules.WindowEqBinding,
            midpointConstraintNativeVerified = equality?.AreSegmentsEqual == true, nativePlanAlignmentCount = symbolLocks.Length,
            fixedFrameSolidCount = parts.Count(p => p.Frame), nativePlanSymbolCount = symbols.Length,
            smokeStatesNativeVerified = smoke, smokeAngleDeg = smoke ? (int?)75 : null,
            templateGeometryVerified = true, nativeFrameMotionVerified = true, projectPlacementVerified = false };
    }

    private static bool IsHostedWindowCenter(ReferencePlane plane)
    {
        if (plane.get_Parameter(BuiltInParameter.ELEM_REFERENCE_NAME) is not { HasValue: true } role ||
            role.AsValueString() is not { } value) return false;
        // Test the displayed native role, not the plane's editable name or an undocumented
        // parameter ordinal. If the role is unavailable the measured shell/EQ route is safe.
        var compact = string.Concat(value.Normalize(System.Text.NormalizationForm.FormKC)
            .Where(c => !char.IsWhiteSpace(c))).ToUpperInvariant();
        return compact is "CENTER(FRONT/BACK)" or "中心(前/后)" or "中心(前后)" or "中心(前面/后面)" or
            "中心(正面/背面)" or "中心(前面/背面)";
    }

    private sealed record HostedWindowFace(Reference NativeReference, double StationMm);

    private static HostedWindowFace[] ReadHostedWindowFaces(Wall wall, ShellLayerType side)
    {
        var exterior = wall.Orientation.Normalize();
        var mustFace = side == ShellLayerType.Exterior ? 1d : -1d;
        return HostObjectUtils.GetSideFaces(wall, side).Select(reference =>
        {
            if (wall.GetGeometryObjectFromReference(reference) is not PlanarFace face ||
                face.FaceNormal.DotProduct(exterior) * mustFace < .999999)
                throw new BridgeException("window_host_faces_nonparallel",
                    "The prototype wall " + side + " reference is nonplanar or not parallel to the opposite shell side.");
            return new HostedWindowFace(reference, JsonDefaults.InternalToMm(face.Origin.DotProduct(exterior)));
        }).ToArray();
    }

    internal static double[] HostedWindowFaceStationsMm(Wall wall, ShellLayerType side) =>
        ReadHostedWindowFaces(wall, side).Select(f => f.StationMm).ToArray();

    // Exact-size, isolated RFA like a hosted window. The template provides the ONLY native wall cut.
    // A schedule rating is design intent, never a certified product or editable fire-rating claim.

    private static OperationReceipt ExecuteSpecialtyDoor(Document project, JsonElement op)
    {
        InlineAccessoryFamilyService.ValidatePaths(op);
        var name = JsonDefaults.String(op, "familyName")!;
        var template = JsonDefaults.String(op, "templatePath")!;
        var output = JsonDefaults.String(op, "saveRfaPath")!;
        var intent = JsonDefaults.String(op, "doorIntent")!;
        var leaves = op.GetProperty("leafCount").GetInt32();
        var hinge = JsonDefaults.String(op, "hingeSide") ?? "left";
        var swing = JsonDefaults.String(op, "swingDirection") ?? "positive";
        var scheduledFireClass = JsonDefaults.String(op, "fireClass");
        var sliding = intent == "sliding" ? ParametricFamilyGeneratorRules.ReadSlidingDoor(op) : null;
        object? slidingEvidence = null;
        var description = intent switch
        {
            "steel_fire_coordination" => $"钢质防火门（图示{scheduledFireClass}级）",
            "steel_exterior" => "钢质外门",
            "frosted_shower" => "磨砂玻璃淋浴间门",
            "accessible_swing" => "无障碍平开门",
            "sliding" => "水平多轨金属框玻璃推拉门",
            _ => throw Invalid("Unsupported door intent.")
        };
        double Size(string key) => Mm(PlanRules.Number(op, key));
        var w = Size("widthMm"); var h = Size("heightMm"); var depth = Size("depthMm");
        var frame = Size("frameWidthMm"); var thick = Size("leafThicknessMm");
        var frameOffsetMm = op.TryGetProperty("frameNormalOffsetMm", out _) ? PlanRules.Number(op, "frameNormalOffsetMm") : 0;
        var dir = Path.Combine(Path.GetDirectoryName(output)!, ".revit-auto-" + Guid.NewGuid().ToString("N"));
        var staged = Path.Combine(dir, name + ".rfa");
        Directory.CreateDirectory(dir);
        Document? family = null;
        try
        {
            var d = family = project.Application.NewFamilyDocument(template) ?? throw Invalid("Cannot open isolated door template.");
            var owner = d.OwnerFamily ?? throw Invalid("The family document has no owner family.");
            var startingCategory = owner.FamilyCategory?.Id.Value;
            var fromEmptyWallTemplate = startingCategory == (long)BuiltInCategory.OST_GenericModel;
            if (!fromEmptyWallTemplate && startingCategory != (long)BuiltInCategory.OST_Doors)
                throw Invalid("Expected native Doors or an empty wall-based Generic Model RFT.");
            if (owner.FamilyPlacementType != FamilyPlacementType.OneLevelBasedHosted)
                throw Invalid("Door RFT placement mismatch: expected OneLevelBasedHosted, got " + owner.FamilyPlacementType + ".");
            var prototype = NativeCollector.Run(d,_c => _c.OfClass(typeof(Wall)).Cast<Wall>().SingleOrDefault()
)
                ?? throw Invalid("Door RFT must have one prototype wall.");
            if (NativeCollector.Run(d,_c => _c.OfClass(typeof(FamilyInstance)).Any() ) ||
                NativeCollector.Run(d,_c => _c.OfClass(typeof(ImportInstance)).Any() ) ||
                NativeCollector.Run(d,_c => _c.OfClass(typeof(DirectShape)).Any()))
                throw Invalid("Door RFT contains nested or imported geometry; use a native stand-alone template.");
            // Stock door templates may carry example solids or plan graphics.
            // These are disposable ONLY in this freshly created family document.
            var seedForms = NativeCollector.Run(d,_c => _c.OfClass(typeof(GenericForm)).ToElementIds());
            var seedCurves = NativeCollector.Run(d,_c => _c.OfClass(typeof(CurveElement)).Cast<CurveElement>()
                .Where(c => c.CurveElementType == CurveElementType.SymbolicCurve).Select(c => c.Id).ToArray());
            var seedIds = seedForms.Concat(seedCurves).ToHashSet();
            var fm = d.FamilyManager;
            var forms = new List<(Extrusion Shape, FamilyParameter Binding, ElementId Material)>();
            var materialNames = new List<string>();
            var cut = NativeCollector.Run(d,_c => _c.OfClass(typeof(Opening)).Cast<Opening>().SingleOrDefault());
            if (fromEmptyWallTemplate && (cut is not null || seedIds.Count != 0 ||
                NativeCollector.Run(d,_c => _c.OfClass(typeof(CurveElement)).Cast<CurveElement>()
                    .Any(c => c.CurveElementType == CurveElementType.ModelCurve))))
                throw Invalid("The wall-based Generic Model RFT must be genuinely empty; nothing will be removed.");
            if (!fromEmptyWallTemplate && cut is null) throw Invalid("Missing native door opening.");
            if (cut?.Host is { } h0 && h0.Id != prototype.Id)
                throw Invalid("Door RFT opening does not belong to its prototype wall.");
            var referenceIds = NativeCollector.Run(d,_c => _c.OfClass(typeof(ReferencePlane)).ToElementIds().ToHashSet());
            var protectedIds = (cut?.GetDependentElements(null) ?? new List<ElementId>())
                .Where(id => d.GetElement(id) is not GenericForm && !seedIds.Contains(id)).Append(prototype.Id).Append(cut?.Id ?? ElementId.InvalidElementId)
                .Concat(referenceIds).ToHashSet();
            var removableIds = seedIds.ToHashSet();
            var remainingSeeds = new Queue<ElementId>(seedIds);
            while (remainingSeeds.TryDequeue(out var seed))
                foreach (var child in d.GetElement(seed).GetDependentElements(null))
                    if (!protectedIds.Contains(child) && d.GetElement(child) is (Sketch or SketchPlane or ModelCurve) &&
                        removableIds.Add(child)) remainingSeeds.Enqueue(child);
            var sampleDimensionIds = new HashSet<ElementId>();
            using (var _fec = new FilteredElementCollector(d))
            foreach (var dimension in _fec.OfClass(typeof(Dimension)).Cast<Dimension>())
            {
                if (protectedIds.Contains(dimension.Id) || !dimension.AreReferencesAvailable) continue;
                var refs = dimension.References?.Cast<Reference>().Select(r => r.ElementId).Distinct().ToArray() ?? [];
                // Only an unlabeled dimension tied to disposable sample geometry, with any other
                // references resolving to surviving template planes. Never relax opening controls.
                if (!refs.Any(removableIds.Contains) || !refs.All(id => removableIds.Contains(id) || referenceIds.Contains(id))) continue;
                try { if (dimension.FamilyLabel is null) sampleDimensionIds.Add(dimension.Id); }
                catch (Autodesk.Revit.Exceptions.InvalidOperationException) { /* Unknown label provenance remains protected. */ }
            }
            removableIds.UnionWith(sampleDimensionIds);
            var removedSampleDimensions = 0;
            BoundingBoxXYZ Aperture()
            {
                var b = cut?.get_BoundingBox(null) ?? throw Invalid("Cannot read native door opening.");
                if (Math.Abs(b.Max.X-b.Min.X-w) > Mm(.5) || Math.Abs(b.Max.Z-b.Min.Z-h) > Mm(.5) ||
                    Math.Abs(b.Min.Z) > Mm(.5)) throw Invalid("Door template opening dimensions or sill differ from the schedule.");
                return b;
            }

            using (var tx = new Transaction(d, "Build isolated scheduled door"))
            {
                tx.Start();
                RevitTransactionRunner.Attach(tx, FailurePolicyMode.StrictZeroWarnings);
                if (seedIds.Count > 0)
                {
                    var removed = d.Delete(seedIds.ToList());
                    var unexpected = removed.Where(id => !removableIds.Contains(id) || protectedIds.Contains(id)).ToArray();
                    if (unexpected.Length != 0 || cut?.IsValidObject != true || !prototype.IsValidObject ||
                        referenceIds.Any(id => d.GetElement(id) is not ReferencePlane))
                    {
                        // Read classes after rollback in the isolated family, never from a project.
                        if (tx.RollBack() != TransactionStatus.RolledBack)
                            throw Invalid("Door RFT sample removal could not be verified as rolled back.");
                        var evidence = unexpected.Take(12)
                            .Select(id => $"{id.Value}:{d.GetElement(id)?.GetType().Name ?? "unresolved"}");
                        throw Invalid($"Door RFT sample removal rolled back to protect its topology; unexpected={unexpected.Length} [{string.Join(", ", evidence)}].");
                    }
                    removedSampleDimensions = removed.Count(sampleDimensionIds.Contains);
                    d.Regenerate();
                    if (NativeCollector.Run(d,_c => _c.OfClass(typeof(GenericForm)).Any() ) ||
                        NativeCollector.Run(d,_c => _c.OfClass(typeof(CurveElement)).Cast<CurveElement>()
                            .Any(c => c.CurveElementType == CurveElementType.SymbolicCurve)))
                        throw Invalid("Door RFT still contains preexisting geometry.");
                }
                if (fromEmptyWallTemplate)
                {
                    owner.FamilyCategory = Category.GetCategory(d, BuiltInCategory.OST_Doors)
                        ?? throw Invalid("Native Doors category unavailable in the wall-based RFT.");
                    if (owner.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_Doors ||
                        owner.FamilyPlacementType != FamilyPlacementType.OneLevelBasedHosted)
                        throw Invalid("Changing category would not preserve the wall-hosted native door contract.");
                    if (prototype.Location is not LocationCurve { Curve: Line axis } ||
                        Math.Abs(axis.Direction.DotProduct(XYZ.BasisX)) < 0.99999)
                        throw Invalid("The empty wall-hosted template requires a straight horizontal prototype along family X.");
                    double yHost = axis.GetEndPoint(0).Y;
                    var profile = new CurveArray();
                    var corners = new[] { new XYZ(-w/2, yHost, 0), new XYZ(w/2, yHost, 0),
                        new XYZ(w/2, yHost, h), new XYZ(-w/2, yHost, h) };
                    for (var i = 0; i < corners.Length; i++) profile.Append(Line.CreateBound(corners[i], corners[(i+1)%corners.Length]));
                    cut = d.FamilyCreate.NewOpening(prototype, profile) ?? throw Invalid("Native template opening creation failed.");
                    if (cut.Host is { } actual && actual.Id != prototype.Id)
                        throw Invalid("The new opening belongs to an unexpected host.");
                }
                if (fm.CurrentType is null) fm.NewType(name);
                void SetOpeningDimension(BuiltInParameter bip, string zh, string en, double size)
                {
                    var p = FindDoorDimensionParam(fm, bip, zh, en);
                    if (p is null)
                    {
                        if (!fromEmptyWallTemplate) throw Invalid("Door dimension missing: " + en);
                        p = fm.AddParameter(zh, GroupTypeId.Geometry, SpecTypeId.Length, false);
                    }
                    fm.Set(p, size);
                    if (Math.Abs((fm.CurrentType!.AsDouble(p) ?? -1) - size) > Mm(.01))
                        throw Invalid("Door dimension did not read back: " + en);
                }
                SetOpeningDimension(BuiltInParameter.DOOR_WIDTH, "宽度", "Width", w);
                SetOpeningDimension(BuiltInParameter.DOOR_HEIGHT, "高度", "Height", h);
                var thickness = FindDoorDimensionParam(fm, BuiltInParameter.FAMILY_THICKNESS_PARAM, "厚度", "Thickness");
                if (thickness is not null && !thickness.IsReadOnly) fm.Set(thickness, thick);
                fm.Set(fm.AddParameter("门型设计意图", GroupTypeId.IdentityData, SpecTypeId.String.Text, false),
                    description + "；定尺协调示意，非认证产品，须厂家与设计复核");
                d.Regenerate();
                var aperture = Aperture();
                // Shift the frame, panel and swing together; the native cut is unchanged.
                double x0 = aperture.Min.X, x1 = aperture.Max.X, y = (aperture.Min.Y + aperture.Max.Y) / 2 + Mm(frameOffsetMm);

                (FamilyParameter Binding, ElementId Material) Finish(string parameter, string title, Color color, int opacityLoss)
                {
                    var p = fm.AddParameter(parameter, GroupTypeId.Materials, SpecTypeId.Reference.Material, false);
                    var id = Material.Create(d, title);
                    var material = (Material)d.GetElement(id);
                    material.Color = color;
                    material.Transparency = opacityLoss;
                    fm.Set(p, id);
                    materialNames.Add(title);
                    return (p, id);
                }
                var frosted = intent == "frosted_shower";
                var plain = intent == "accessible_swing";
                var jamb = Finish("门框材质", sliding is not null ? "RA_推拉门金属框示意" : frosted ? "RA_淋浴门金属框" : plain ? "RA_无障碍门框示意" : "RA_钢门框", new Color(76,84,94), 0);
                var panel = Finish("门扇材质", sliding is not null ? "RA_推拉门金属扇框示意" : frosted ? "RA_淋浴门磨砂玻璃" : plain ? "RA_无障碍门扇示意" : "RA_钢门扇",
                    frosted ? new Color(182,204,210) : plain ? new Color(205,188,169) : new Color(148,155,163), frosted ? 28 : 0);
                if (sliding is not null)
                {
                    var glass = Finish("玻璃材质","RA_推拉门玻璃示意",new Color(145,186,203),65);
                    slidingEvidence = BuildSlidingDoorGeometry(d,prototype,aperture,w,h,depth,frame,thick,frameOffsetMm,sliding,fm,jamb,panel,glass,forms);
                }
                else
                {
                var sp = SketchPlane.Create(d, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                void Part(double l, double r, double z, double top, double t, (FamilyParameter Binding, ElementId Material) finish)
                {
                    var shape = d.FamilyCreate.NewExtrusion(true, BuildRectCurveArrArray(l, r, y-t/2, y+t/2), sp, top);
                    if (z > 0) shape.StartOffset = z;
                    fm.AssociateElementParameterToFamilyParameter(shape.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM), finish.Binding);
                    forms.Add((shape, finish.Binding, finish.Material));
                }
                Part(x0, x0+frame, 0, h-frame, depth, jamb);
                Part(x1-frame, x1, 0, h-frame, depth, jamb);
                Part(x0, x1, h-frame, h, depth, jamb);
                var leafWidth = (x1 - x0 - 2*frame - (leaves-1)*Mm(4))/leaves;
                for (int i=0; i<leaves; ++i)
                {
                    var left = x0+frame+i*(leafWidth+Mm(4));
                    Part(left, left+leafWidth, 0, h-frame, thick, panel);
                    bool right = leaves == 1 ? hinge == "right" : i == 1;
                    double direction = swing == "negative" ? -1 : 1;
                    var pivot = new XYZ(right ? left+leafWidth : left, y+direction*depth/2, 0);
                    var closed = XYZ.BasisX * (right ? -leafWidth : leafWidth);
                    var opened = XYZ.BasisY * (direction * leafWidth);
                    d.FamilyCreate.NewSymbolicCurve(Line.CreateBound(pivot, pivot+opened), sp);
                    d.FamilyCreate.NewSymbolicCurve(Arc.Create(pivot+closed, pivot+opened, pivot+(closed+opened)/Math.Sqrt(2)), sp);
                }
                }
                if (tx.Commit() != TransactionStatus.Committed) throw Invalid("Specialty door transaction rolled back.");
            }

            _ = Aperture();
            if (owner.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_Doors ||
                owner.FamilyPlacementType != FamilyPlacementType.OneLevelBasedHosted ||
                !NativeCollector.Run(d,_c => _c.OfClass(typeof(Opening)).ToElementIds().SequenceEqual(new[] { cut!.Id })))
                throw Invalid("Door category, host placement, or exact opening failed final readback.");
            if (!NativeCollector.Run(d,_c => _c.OfClass(typeof(GenericForm)).ToElementIds()
                .ToHashSet().SetEquals(forms.Select(x => x.Shape.Id))) ||
                NativeCollector.Run(d,_c => _c.OfClass(typeof(CurveElement)).Cast<CurveElement>()
                    .Count(c => c.CurveElementType == CurveElementType.SymbolicCurve) ) != (sliding is null ? 2 * leaves : leaves))
                throw Invalid("Door RFA contains geometry other than the generated frame and leaves.");
            foreach (var (shape, binding, material) in forms)
            {
                var p = shape.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM);
                if (!shape.IsValidObject || shape.EndOffset <= shape.StartOffset ||
                    fm.GetAssociatedFamilyParameter(p)?.Id != binding.Id || fm.CurrentType!.AsElementId(binding) != material)
                    throw Invalid("Door panel or material association did not survive regeneration.");
            }
            if (d.GetWarnings().Count != 0) throw Invalid("Door family has native warnings.");
            d.SaveAs(staged, new SaveAsOptions { OverwriteExistingFile = false });
            if (!d.Close(false)) throw Invalid("Isolated door family did not close.");
            family = null;
            string hash;
            using (var file = File.OpenRead(staged)) hash = Convert.ToHexString(SHA256.HashData(file));
            File.Move(staged, output, overwrite:false);
            return new([],[]) { Evidence = new
            {
                geometryKind = "hosted_specialty_door", familyCategory = "OST_Doors", familyName = name,
                doorIntent = intent, scheduledFireClass, leafCount = leaves, hingeSide = sliding is null && leaves == 1 ? hinge : null, swingDirection = sliding is null ? swing : null, slidingEvidence,
                coordinationOnly = true, certificationVerified = false, fixedSize = true,
                nativeOpeningVerified = true, authoredOpeningFromEmptyTemplate = fromEmptyWallTemplate, frameNormalOffsetMm = frameOffsetMm,
                nativeFormCount = forms.Count, removedTemplateFormCount = seedForms.Count,
                removedTemplateSymbolicCurveCount = seedCurves.Length, removedTemplateSampleDimensionCount = removedSampleDimensions,
                materialParams = sliding is null ? new[] { "门框材质", "门扇材质" } : new[] { "门框材质", "门扇材质", "玻璃材质" },
                materialNames, projectAppearanceSyncRequired = true, savedRfaPath = output, sha256 = hash, loadedIntoProject = false
            }};
        }
        finally
        {
            if (family is not null) { try { family.Close(false); } catch { } }
            try { Directory.Delete(dir, recursive:true); } catch { }
        }
    }

    // Isolated fixed-size coordination family: closed leaf geometry on distinct real X-parallel
    // tracks, not a swing arc or a certified operating product. Explicit directions are recorded
    // in native type metadata. The native plan shows each track/closed leaf without swing graphics.
    private static object BuildSlidingDoorGeometry(Document d, Wall wall, BoundingBoxXYZ bounds,
        double width,double height,double depth,double frame,double thick,double offsetMm,
        ParametricFamilyGeneratorRules.SlidingDoorLayout layout,FamilyManager fm,
        (FamilyParameter Binding,ElementId Material) jamb,(FamilyParameter Binding,ElementId Material) panel,
        (FamilyParameter Binding,ElementId Material) glass,List<(Extrusion Shape,FamilyParameter Binding,ElementId Material)> forms)
    {
        if(wall.Location is not LocationCurve {Curve:Line {IsBound:true} axis} ||
            Math.Abs(axis.Direction.DotProduct(XYZ.BasisX))<.999999 ||
            Math.Abs(wall.Orientation.DotProduct(XYZ.BasisY))<.999999)
            throw Invalid("Sliding door template must have the native prototype wall along X.");
        static double ToMm(double ft)=>JsonDefaults.InternalToMm(ft);
        var exterior=wall.Orientation.Normalize();
        var inside=ReadHostedWindowFaces(wall,ShellLayerType.Interior);
        var outside=ReadHostedWindowFaces(wall,ShellLayerType.Exterior);
        var centers=NativeCollector.Run(d,_c => _c.OfClass(typeof(ReferencePlane)).Cast<ReferencePlane>().Where(IsHostedWindowCenter).ToArray());
        var resolution=ParametricFamilyGeneratorRules.ResolveWindowCenter(inside.Select(f=>f.StationMm).ToArray(),outside.Select(f=>f.StationMm).ToArray(),
            centers.Select(p=>new WindowCenterCandidate(ToMm(p.GetPlane().Origin.DotProduct(exterior)),p.Normal.Normalize().DotProduct(exterior))).ToArray(),offsetMm);
        if(Math.Abs(outside.Max(f=>f.StationMm)-inside.Min(f=>f.StationMm)-ToMm(wall.Width))>.1)
            throw Invalid("Door prototype wall faces do not verify its native thickness.");
        var plan=NativeCollector.Run(d,_c => _c.OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
            .Where(v=>!v.IsTemplate&&v.ViewType==ViewType.FloorPlan&&v.GenLevel is not null).OrderBy(v=>v.Id.Value).FirstOrDefault()
)
            ?? throw Invalid("Sliding door requires a native level plan for track/reference constraints.");
        var planSketch=SketchPlane.Create(d,plan.GenLevel.Id);
        var symbolZ=planSketch.GetPlane().Origin.Z;
        double Y(double station)=>Mm(station)*Math.Sign(exterior.Y);
        ReferencePlane NewDatum(string name,double station)
        {
            var y=Y(station);
            var datum=d.FamilyCreate.NewReferencePlane(new XYZ(bounds.Min.X-width,y,symbolZ),new XYZ(bounds.Max.X+width,y,symbolZ),XYZ.BasisZ,plan);
            datum.Name=name;
            var origin=datum.get_Parameter(BuiltInParameter.DATUM_PLANE_DEFINES_ORIGIN);
            if(origin is {StorageType:StorageType.Integer} && origin.AsInteger()!=0&&(origin.IsReadOnly||!origin.Set(0)))
                throw Invalid("Sliding door datum may not redefine the family insertion origin.");
            d.Regenerate();
            return datum;
        }
        Line DimensionLine(double a,double b,double x)=>Line.CreateBound(new XYZ(x,Math.Min(Y(a),Y(b))-Mm(40),symbolZ),
            new XYZ(x,Math.Max(Y(a),Y(b))+Mm(40),symbolZ));
        Dimension? eq=null;
        var center=resolution.CreateCenterReference?NewDatum("RA_SlidingDoorCenter",resolution.HostCenterMm):centers.Single();
        if(resolution.CreateCenterReference)
        {
            var refs=new ReferenceArray();refs.Append(inside.Single().NativeReference);refs.Append(center.GetReference());refs.Append(outside.Single().NativeReference);
            eq=d.FamilyCreate.NewDimension(plan,DimensionLine(inside[0].StationMm,outside[0].StationMm,bounds.Max.X+Mm(150)),refs);
            eq.AreSegmentsEqual=true;
            d.Regenerate();
            if(!eq.AreSegmentsEqual||eq.References.Size!=3||eq.Segments.Size!=2) throw Invalid("Sliding door host midpoint EQ did not survive regeneration.");
        }
        Dimension LockOffset(ReferencePlane parent,ReferencePlane child,double a,double b,double x)
        {
            var refs=new ReferenceArray();refs.Append(parent.GetReference());refs.Append(child.GetReference());
            var dim=d.FamilyCreate.NewDimension(plan,DimensionLine(a,b,x),refs);
            dim.IsLocked=true;d.Regenerate();
            if(!dim.IsLocked||dim.References.Size!=2) throw Invalid("Sliding door track offset did not lock.");
            return dim;
        }
        var frameDatum=center;
        Dimension? setback=null;
        if(Math.Abs(offsetMm)>1e-9)
        {
            frameDatum=NewDatum("RA_SlidingDoorSetback",resolution.FrameCenterMm);
            setback=LockOffset(center,frameDatum,resolution.HostCenterMm,resolution.FrameCenterMm,bounds.Max.X+Mm(250));
        }
        var framePlane=SketchPlane.Create(d,frameDatum.Id);
        if(Math.Abs(framePlane.GetPlane().Normal.Normalize().DotProduct(exterior))<.999999) throw Invalid("Sliding door frame datum is not parallel to host.");
        var planeY=framePlane.GetPlane().Origin.Y;
        var normalSign=Math.Sign(framePlane.GetPlane().Normal.DotProduct(exterior));
        // Each extrusion is attached to the SAME moving vertical native datum; thickness offsets
        // encode each explicitly specified track without depending on the wall opening AABB Y.
        var extents=new List<(Extrusion Shape,double Station,double Thick)>();
        void Part(double l,double r,double z,double top,double t,double station,(FamilyParameter Binding,ElementId Material) finish)
        {
            if(r-l<Mm(1)||top-z<Mm(1))throw Invalid("Sliding frame/leaf profile degenerated.");
            XYZ[] pts=[new(l,planeY,z),new(r,planeY,z),new(r,planeY,top),new(l,planeY,top)];
            var ring=new CurveArray();for(int i=0;i<pts.Length;i++)ring.Append(Line.CreateBound(pts[i],pts[(i+1)%pts.Length]));
            var profile=new CurveArrArray();profile.Append(ring);
            var shape=d.FamilyCreate.NewExtrusion(true,profile,framePlane,t);
            var offset=Mm(station)*normalSign;
            shape.StartOffset=offset-t/2;shape.EndOffset=offset+t/2;
            fm.AssociateElementParameterToFamilyParameter(shape.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM),finish.Binding);
            forms.Add((shape,finish.Binding,finish.Material));extents.Add((shape,station,t));
        }
        var x0=bounds.Min.X;var x1=bounds.Max.X;var sill=Mm(layout.TrackHeightMm);
        Part(x0,x0+frame,0,height-frame,depth,0,jamb);
        Part(x1-frame,x1,0,height-frame,depth,0,jamb);
        Part(x0,x1,height-frame,height,depth,0,jamb);
        // Track sill is an explicitly sized coordination frame, not a guessed threshold detail.
        Part(x0+frame,x1-frame,0,sill/2,depth,0,jamb);
        for(int rail=0;rail<layout.TrackCount;rail++)
            Part(x0+frame,x1-frame,sill/2,sill,thick,(rail-(layout.TrackCount-1)/2d)*layout.TrackSpacingMm,jamb);
        var trackPlanes=new Dictionary<int,ReferencePlane>();
        var locks=new List<Dimension>();
        for(int track=0;track<layout.TrackCount;track++)
        {
            var relative=(track-(layout.TrackCount-1)/2d)*layout.TrackSpacingMm;
            if(Math.Abs(relative)<1e-9){trackPlanes.Add(track,frameDatum);continue;}
            var absolute=resolution.FrameCenterMm+relative;
            var datum=NewDatum("RA_SlidingDoorTrack_"+track,absolute);
            locks.Add(LockOffset(frameDatum,datum,resolution.FrameCenterMm,absolute,bounds.Max.X+Mm(350+100*track)));
            trackPlanes.Add(track,datum);
        }
        var symbols=new List<(SymbolicCurve Symbol,double Station)>();
        foreach(var leaf in layout.Leaves)
        {
            var l=x0+Mm(leaf.LeftMm);var r=x0+Mm(leaf.RightMm);var low=sill;var high=height-frame;
            Part(l,r,low,low+frame,thick,leaf.StationMm,panel);
            Part(l,r,high-frame,high,thick,leaf.StationMm,panel);
            Part(l,l+frame,low+frame,high-frame,thick,leaf.StationMm,panel);
            Part(r-frame,r,low+frame,high-frame,thick,leaf.StationMm,panel);
            Part(l+frame,r-frame,low+frame,high-frame,Mm(layout.GlassThicknessMm),leaf.StationMm,glass);
            var absolute=resolution.FrameCenterMm+leaf.StationMm;
            var y=Y(absolute);
            var symbol=d.FamilyCreate.NewSymbolicCurve(Line.CreateBound(new XYZ(l,y,symbolZ),new XYZ(r,y,symbolZ)),planSketch);
            d.Regenerate();
            var reference=symbol.GeometryCurve.Reference;
            if(reference is null)
            {
                using var options=new Options {ComputeReferences=true,IncludeNonVisibleObjects=true,View=plan};
                using var geometry=symbol.get_Geometry(options);
                reference=geometry?.OfType<Line>().Select(c=>c.Reference).Where(r=>r is not null).SingleOrDefault();
            }
            if(reference is null)throw Invalid("Native sliding door plan line has no reference.");
            var alignment=d.FamilyCreate.NewAlignment(plan,trackPlanes[leaf.Track].GetReference(),reference);
            if(!alignment.IsLocked)throw Invalid("Sliding door plan graphics did not lock to their track datum.");
            locks.Add(alignment);symbols.Add((symbol,leaf.StationMm));
        }
        var motion=string.Join(";",layout.Leaves.Select((l,i)=>$"{i+1}:Track{l.Track+1}:{l.Direction}"));
        fm.Set(fm.AddParameter("RA_SlidingDoorMovement",GroupTypeId.IdentityData,SpecTypeId.String.Text,false),motion);
        fm.Set(fm.AddParameter("RA_SlidingDoorTrackCount",GroupTypeId.IdentityData,SpecTypeId.Int.Integer,false),layout.TrackCount);
        d.Regenerate();
        void Verify(double baseStation)
        {
            foreach(var part in extents)
            {
                using var options=new Options{DetailLevel=ViewDetailLevel.Fine,IncludeNonVisibleObjects=true};
                using var geometry=part.Shape.get_Geometry(options);
                var solid=geometry?.OfType<Solid>().SingleOrDefault(s=>s.Volume>1e-10)??throw Invalid("Sliding leaf/frame has no native solid.");
                var points=solid.Edges.Cast<Edge>().SelectMany(e=>e.Tessellate()).Select(p=>ToMm(p.DotProduct(exterior))).ToArray();
                var expected=baseStation+part.Station;
                if(points.Length==0||Math.Abs(points.Min()-(expected-ToMm(part.Thick)/2))>.10||Math.Abs(points.Max()-(expected+ToMm(part.Thick)/2))>.10)
                    throw Invalid("Sliding leaf/frame geometry failed native normal-offset readback.");
            }
            foreach(var item in symbols)
                if(item.Symbol.GeometryCurve is not Line {IsBound:true} line||Enumerable.Range(0,2).Any(i=>Math.Abs(ToMm(line.GetEndPoint(i).DotProduct(exterior))-baseStation-item.Station)>.10))
                    throw Invalid("Sliding door symbolic plan geometry failed track readback.");
        }
        Verify(resolution.FrameCenterMm);
        // Prove motion of native solids and plan graphics under a synthetic local displacement;
        // it must roll back in this newly created family before the artifact is exported.
        using(var witness=new SubTransaction(d))
        {
            if(witness.Start()!=TransactionStatus.Started)throw Invalid("Cannot prove sliding door datum movement.");
            try
            {
                if(setback is not null)d.Delete(setback.Id);
                else if(eq is not null)d.Delete(eq.Id);
                d.Regenerate();
                const double travel=12;
                ElementTransformUtils.MoveElement(d,frameDatum.Id,exterior*Mm(travel));d.Regenerate();
                Verify(resolution.FrameCenterMm+travel);
            }
            finally{if(witness.RollBack()!=TransactionStatus.RolledBack)throw Invalid("Sliding door datum witness could not roll back.");}
        }
        d.Regenerate();Verify(resolution.FrameCenterMm);
        if((eq is not null &&(!eq.AreSegmentsEqual||eq.References.Size!=3||eq.Segments.Size!=2)) ||
            (setback is not null&&!setback.IsLocked)||locks.Any(x=>!x.IsLocked))
            throw Invalid("Sliding door native centering or track constraints were lost after movement test.");
        return new {layout.TrackCount,layout.TrackSpacingMm,layout.TrackHeightMm,layout.OverlapMm,layout.Leaves,
            directionConvention="relative to family X; native mirrored instance needs readback",planRepresentation="closed_parallel_track_leaves_no_swing_arc",
            movementMetadata=motion,closedGeometryVerified=true,datumMotionVerified=true,manufacturerPerformanceVerified=false,openingAnimationImplemented=false};
    }

    private static int BuildDoubleDoorFamily(
        Document famDoc,
        JsonElement op,
        double defaultWidthFt,
        double defaultDepthFt,
        double defaultHeightFt,
        double frameWidthFt,
        double leafThicknessFt)
    {
        var fm = famDoc.FamilyManager;
        var widthParam = FindDoorDimensionParam(fm, BuiltInParameter.DOOR_WIDTH, "宽度", "Width");
        var heightParam = FindDoorDimensionParam(fm, BuiltInParameter.DOOR_HEIGHT, "高度", "Height");
        var thicknessParam = FindDoorDimensionParam(fm, BuiltInParameter.FAMILY_THICKNESS_PARAM, "厚度", "Thickness");

        if (fm.CurrentType is null) fm.NewType("Default");
        if (widthParam is not null) fm.Set(widthParam, defaultWidthFt);
        if (heightParam is not null) fm.Set(heightParam, defaultHeightFt);
        if (thicknessParam is not null && !thicknessParam.IsReadOnly)
        {
            try { fm.Set(thicknessParam, leafThicknessFt); } catch { /* ignore if formula-driven */ }
        }

        // Native type material parameters so every door type (fire steel, wood, aluminum+glass) can be styled independently.
        var frameMatParam = fm.get_Parameter("门框材质")
            ?? fm.AddParameter("门框材质", GroupTypeId.Materials, SpecTypeId.Reference.Material, false);
        var leafMatParam = fm.get_Parameter("门扇材质")
            ?? fm.AddParameter("门扇材质", GroupTypeId.Materials, SpecTypeId.Reference.Material, false);

        // Derived leaf height parameter = Height - frameWidthFt so header and leaves always track any type height.
        FamilyParameter? leafHeightParam = null;
        if (heightParam is not null)
        {
            leafHeightParam = fm.get_Parameter("门扇高度")
                ?? fm.AddParameter("门扇高度", GroupTypeId.Geometry, SpecTypeId.Length, false);
            try
            {
                var frameMm = Math.Round(UnitUtils.ConvertFromInternalUnits(frameWidthFt, UnitTypeId.Millimeters), 1);
                fm.SetFormula(leafHeightParam, $"{heightParam.Definition.Name} - {frameMm} mm");
            }
            catch
            {
                fm.Set(leafHeightParam, Math.Max(Mm(200.0), defaultHeightFt - frameWidthFt));
            }
        }

        famDoc.Regenerate();

        // Locate standard Door template reference planes (Left / Right / Center (Left/Right)) for full parametric width flexing.
        var refPlanes = NativeCollector.Run(famDoc,_c => _c.OfClass(typeof(ReferencePlane)).Cast<ReferencePlane>().ToList());
        var leftPlane = FindRefPlaneByX(refPlanes, -defaultWidthFt * 0.5, ["左", "Left"]);
        var rightPlane = FindRefPlaneByX(refPlanes, defaultWidthFt * 0.5, ["右", "Right"]);
        var centerPlane = FindRefPlaneByX(refPlanes, 0.0, ["中心(左/右)", "中心 (左/右)", "Center (Left/Right)"]);

        var planView = NativeCollector.Run(famDoc,_c => _c            .OfClass(typeof(ViewPlan))
            .Cast<ViewPlan>()
            .FirstOrDefault(v => !v.IsTemplate));

        var halfW = defaultWidthFt * 0.5;
        var halfD = defaultDepthFt * 0.5;
        var halfLeaf = leafThicknessFt * 0.5;
        var centerGapHalf = Mm(2.0); // 4 mm center meeting stile gap between left & right leaves
        var leafTopZ = Math.Max(Mm(200.0), defaultHeightFt - frameWidthFt);

        var basePlane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero);
        var baseSp = SketchPlane.Create(famDoc, basePlane);
        var factory = famDoc.FamilyCreate;

        // 1. Left & right vertical door jambs (door frame)
        var leftJamb = factory.NewExtrusion(true, BuildRectCurveArrArray(-halfW, -halfW + frameWidthFt, -halfD, halfD), baseSp, defaultHeightFt);
        var rightJamb = factory.NewExtrusion(true, BuildRectCurveArrArray(halfW - frameWidthFt, halfW, -halfD, halfD), baseSp, defaultHeightFt);

        // 2. Top header frame (extruded from leafTopZ to defaultHeightFt on baseSp so StartOffset/EndOffset bind directly to parameters)
        var topHeader = factory.NewExtrusion(true, BuildRectCurveArrArray(-halfW, halfW, -halfD, halfD), baseSp, defaultHeightFt);
        topHeader.StartOffset = leafTopZ;
        topHeader.EndOffset = defaultHeightFt;

        // 3. Left & right double door leaves (two distinct panels with 4mm center seam)
        var leftOuterX = -halfW + frameWidthFt;
        var rightOuterX = halfW - frameWidthFt;
        Extrusion? leftLeaf = null;
        Extrusion? rightLeaf = null;
        if (-centerGapHalf > leftOuterX + Mm(20.0))
        {
            leftLeaf = factory.NewExtrusion(true, BuildRectCurveArrArray(leftOuterX, -centerGapHalf, -halfLeaf, halfLeaf), baseSp, leafTopZ);
        }
        if (rightOuterX > centerGapHalf + Mm(20.0))
        {
            rightLeaf = factory.NewExtrusion(true, BuildRectCurveArrArray(centerGapHalf, rightOuterX, -halfLeaf, halfLeaf), baseSp, leafTopZ);
        }

        // Bind materials and parametric height offsets to all extrusions
        BindMaterial(fm, leftJamb, frameMatParam);
        BindMaterial(fm, rightJamb, frameMatParam);
        BindMaterial(fm, topHeader, frameMatParam);
        if (leftLeaf is not null) BindMaterial(fm, leftLeaf, leafMatParam);
        if (rightLeaf is not null) BindMaterial(fm, rightLeaf, leafMatParam);

        if (heightParam is not null)
        {
            BindExtrusionOffset(fm, leftJamb, BuiltInParameter.EXTRUSION_END_PARAM, heightParam);
            BindExtrusionOffset(fm, rightJamb, BuiltInParameter.EXTRUSION_END_PARAM, heightParam);
            BindExtrusionOffset(fm, topHeader, BuiltInParameter.EXTRUSION_END_PARAM, heightParam);
        }
        if (leafHeightParam is not null)
        {
            BindExtrusionOffset(fm, topHeader, BuiltInParameter.EXTRUSION_START_PARAM, leafHeightParam);
            if (leftLeaf is not null) BindExtrusionOffset(fm, leftLeaf, BuiltInParameter.EXTRUSION_END_PARAM, leafHeightParam);
            if (rightLeaf is not null) BindExtrusionOffset(fm, rightLeaf, BuiltInParameter.EXTRUSION_END_PARAM, leafHeightParam);
        }

        famDoc.Regenerate();

        // Lock horizontal faces to template Left/Right/Center reference planes so width flexing automatically scales frame & both leaves!
        var alignedCount = 0;
        if (planView is not null)
        {
            // Create inner jamb reference planes locked at fixed frameWidthFt from Left & Right planes
            if (leftPlane is not null)
            {
                if (TryAlignFaceToPlane(famDoc, planView, leftJamb, -XYZ.BasisX, leftPlane)) alignedCount++;
                if (TryAlignFaceToPlane(famDoc, planView, topHeader, -XYZ.BasisX, leftPlane)) alignedCount++;
                if (TryLockFaceOffset(famDoc, planView, leftJamb, XYZ.BasisX, leftPlane)) alignedCount++;
                if (leftLeaf is not null && TryLockFaceOffset(famDoc, planView, leftLeaf, -XYZ.BasisX, leftPlane)) alignedCount++;
            }
            if (rightPlane is not null)
            {
                if (TryAlignFaceToPlane(famDoc, planView, rightJamb, XYZ.BasisX, rightPlane)) alignedCount++;
                if (TryAlignFaceToPlane(famDoc, planView, topHeader, XYZ.BasisX, rightPlane)) alignedCount++;
                if (TryLockFaceOffset(famDoc, planView, rightJamb, -XYZ.BasisX, rightPlane)) alignedCount++;
                if (rightLeaf is not null && TryLockFaceOffset(famDoc, planView, rightLeaf, XYZ.BasisX, rightPlane)) alignedCount++;
            }
            if (centerPlane is not null)
            {
                if (leftLeaf is not null && TryLockFaceOffset(famDoc, planView, leftLeaf, XYZ.BasisX, centerPlane)) alignedCount++;
                if (rightLeaf is not null && TryLockFaceOffset(famDoc, planView, rightLeaf, -XYZ.BasisX, centerPlane)) alignedCount++;
            }
        }

        // 4. Plan symbolic 90-degree double-leaf swing arcs on the horizontal base sketch plane
        try
        {
            var leafW = Math.Max(Mm(200.0), halfW - frameWidthFt - centerGapHalf);
            var hingeLeft = new XYZ(leftOuterX, halfD, 0);
            var openLeft = new XYZ(leftOuterX, halfD + leafW, 0);
            var closedLeft = new XYZ(leftOuterX + leafW, halfD, 0);
            var midLeft = new XYZ(leftOuterX + leafW * 0.70710678, halfD + leafW * 0.70710678, 0);
            factory.NewSymbolicCurve(Line.CreateBound(hingeLeft, openLeft), baseSp);
            factory.NewSymbolicCurve(Arc.Create(closedLeft, openLeft, midLeft), baseSp);

            var hingeRight = new XYZ(rightOuterX, halfD, 0);
            var openRight = new XYZ(rightOuterX, halfD + leafW, 0);
            var closedRight = new XYZ(rightOuterX - leafW, halfD, 0);
            var midRight = new XYZ(rightOuterX - leafW * 0.70710678, halfD + leafW * 0.70710678, 0);
            factory.NewSymbolicCurve(Line.CreateBound(hingeRight, openRight), baseSp);
            factory.NewSymbolicCurve(Arc.Create(openRight, closedRight, midRight), baseSp);
        }
        catch { /* symbolic plan arcs are best-effort */ }

        // 5. Populate requested catalog types (each flexing width & height cleanly)
        if (op.TryGetProperty("types", out var typesEl) && typesEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var t in typesEl.EnumerateArray())
            {
                var typeName = JsonDefaults.String(t, "name")!;
                var tw = Mm(PlanRules.Number(t, "widthMm"));
                var th = Mm(PlanRules.Number(t, "heightMm"));
                fm.NewType(typeName);
                if (widthParam is not null) fm.Set(widthParam, tw);
                if (heightParam is not null) fm.Set(heightParam, th);
            }
        }

        return alignedCount;
    }

    private static ReferencePlane? FindRefPlaneByX(List<ReferencePlane> planes, double targetXFt, string[] preferredNames)
    {
        foreach (var name in preferredNames)
        {
            var byName = planes.FirstOrDefault(p => string.Equals(p.Name?.Trim(), name, StringComparison.OrdinalIgnoreCase));
            if (byName is not null) return byName;
        }
        return planes.FirstOrDefault(p =>
            Math.Abs(p.Normal.Y) < 0.01 &&
            Math.Abs(p.Normal.Z) < 0.01 &&
            Math.Abs(p.BubbleEnd.X - targetXFt) < Mm(5.0));
    }

    private static PlanarFace? FindSideFace(Extrusion ext, XYZ targetNormal)
    {
        using var opts = new Options { ComputeReferences = true, IncludeNonVisibleObjects = false };
        var geom = ext.get_Geometry(opts);
        if (geom is null) return null;
        foreach (var obj in geom)
        {
            if (obj is Solid solid)
            {
                foreach (Face f in solid.Faces)
                {
                    if (f is PlanarFace pf && pf.FaceNormal.DotProduct(targetNormal) > 0.99 && pf.Reference is not null)
                        return pf;
                }
            }
        }
        return null;
    }

    private static bool TryAlignFaceToPlane(Document famDoc, View view, Extrusion ext, XYZ faceNormal, ReferencePlane plane)
    {
        try
        {
            var face = FindSideFace(ext, faceNormal);
            if (face?.Reference is null) return false;
            var align = famDoc.FamilyCreate.NewAlignment(view, plane.GetReference(), face.Reference);
            if (align is not null) align.IsLocked = true;
            return align is not null;
        }
        catch { return false; }
    }

    private static bool TryLockFaceOffset(Document famDoc, View view, Extrusion ext, XYZ faceNormal, ReferencePlane plane)
    {
        try
        {
            var face = FindSideFace(ext, faceNormal);
            if (face?.Reference is null) return false;
            var x1 = plane.BubbleEnd.X;
            var x2 = face.Origin.X;
            if (Math.Abs(x2 - x1) < 1e-5) return TryAlignFaceToPlane(famDoc, view, ext, faceNormal, plane);
            var line = Line.CreateBound(new XYZ(x1, 0, 0), new XYZ(x2, 0, 0));
            var refs = new ReferenceArray();
            refs.Append(plane.GetReference());
            refs.Append(face.Reference);
            var dim = famDoc.FamilyCreate.NewDimension(view, line, refs);
            if (dim is not null) dim.IsLocked = true;
            return dim is not null;
        }
        catch { return false; }
    }

    private static void BindMaterial(FamilyManager fm, Extrusion ext, FamilyParameter matParam)
    {
        try
        {
            var p = ext.get_Parameter(BuiltInParameter.MATERIAL_ID_PARAM);
            if (p is not null && !p.IsReadOnly)
                fm.AssociateElementParameterToFamilyParameter(p, matParam);
        }
        catch { /* ignore */ }
    }

    private static void BindExtrusionOffset(FamilyManager fm, Extrusion ext, BuiltInParameter bip, FamilyParameter famParam)
    {
        try
        {
            var p = ext.get_Parameter(bip);
            if (p is not null && !p.IsReadOnly)
                fm.AssociateElementParameterToFamilyParameter(p, famParam);
        }
        catch { /* ignore */ }
    }

    private static FamilyParameter? FindDoorDimensionParam(FamilyManager fm, BuiltInParameter bip, string zhName, string enName)
    {
        try
        {
            var byBip = fm.get_Parameter(bip);
            if (byBip is not null) return byBip;
        }
        catch { /* ignore */ }
        return fm.get_Parameter(zhName) ?? fm.get_Parameter(enName);
    }

    private static void EnsureParam(FamilyManager fm, string name, double valueFt)
    {
        var p = fm.get_Parameter(name) ?? fm.AddParameter(name, GroupTypeId.Geometry, SpecTypeId.Length, false);
        fm.Set(p, valueFt);
    }

    private static CurveArrArray BuildRectCurveArrArray(double x0, double x1, double y0, double y1)
    {
        var p0 = new XYZ(x0, y0, 0);
        var p1 = new XYZ(x1, y0, 0);
        var p2 = new XYZ(x1, y1, 0);
        var p3 = new XYZ(x0, y1, 0);
        var arr = new CurveArray();
        arr.Append(Line.CreateBound(p0, p1));
        arr.Append(Line.CreateBound(p1, p2));
        arr.Append(Line.CreateBound(p2, p3));
        arr.Append(Line.CreateBound(p3, p0));
        var outer = new CurveArrArray();
        outer.Append(arr);
        return outer;
    }

    private static string? FindDefaultDoorTemplate(Document doc)
    {
        var baseDir = doc.Application.FamilyTemplatePath;
        if (string.IsNullOrWhiteSpace(baseDir) || !Directory.Exists(baseDir)) return null;
        string[] exactPatterns = ["公制门.rft", "Metric Door.rft", "Door.rft"];
        foreach (var pat in exactPatterns)
        {
            var found = Directory.EnumerateFiles(baseDir, pat, SearchOption.AllDirectories).FirstOrDefault();
            if (found is not null) return found;
        }
        return null;
    }

    private static string? FindDefaultGenericModelTemplate(Document doc)
    {
        var baseDir = doc.Application.FamilyTemplatePath;
        if (string.IsNullOrWhiteSpace(baseDir) || !Directory.Exists(baseDir)) return null;
        var patterns = new[] { "*Generic Model*.rft", "*常规模型*.rft", "*.rft" };
        foreach (var pat in patterns)
        {
            var found = Directory.EnumerateFiles(baseDir, pat, SearchOption.AllDirectories).FirstOrDefault();
            if (found is not null) return found;
        }
        return null;
    }

    private sealed class AlwaysOverwriteFamilyLoadOptions : IFamilyLoadOptions
    {
        public bool OnFamilyFound(bool familyInUse, out bool overwriteParameterValues)
        {
            overwriteParameterValues = true;
            return true;
        }

        public bool OnSharedFamilyFound(Family sharedFamily, bool familyInUse, out FamilySource source, out bool overwriteParameterValues)
        {
            source = FamilySource.Family;
            overwriteParameterValues = true;
            return true;
        }
    }
}
