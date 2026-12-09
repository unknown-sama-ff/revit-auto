using System.IO;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #41 (+ R21 double_door full-parametric & material upgrade): generate_parametric_family.
internal static class ParametricFamilyGeneratorService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        ParametricFamilyGeneratorRules.Validate(op);
        var geomKind = JsonDefaults.String(op, "geometryKind") ?? "box_extrusion";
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
            using (var tx = new Transaction(famDoc, "Generate Parametric Geometry"))
            {
                tx.Start();
                if (geomKind == "double_door")
                {
                    alignedConstraintCount = BuildDoubleDoorFamily(famDoc, op, widthFt, depthFt, heightFt, frameWidthFt, leafThicknessFt);
                }
                else if (foundation)
                {
                    BuildStructuralFoundation(famDoc, op, geomKind, widthFt, depthFt, heightFt);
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

            famDoc.SaveAs(rfaPath, new SaveAsOptions { OverwriteExistingFile = !foundation });
            famDoc.Close(false);
            famDoc = null;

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
                    foundationNativeFlexVerified = foundation ? (bool?)true : null,
                    materialParams = geomKind == "double_door" ? new[] { "门框材质", "门扇材质" } : foundation ? new[] { "FoundationConcrete" } : Array.Empty<string>(),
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


    private static void ValidateFoundationPaths(JsonElement op)
    {
        var template = JsonDefaults.String(op, "templatePath")!;
        var output = JsonDefaults.String(op, "saveRfaPath")!;
        if (!Path.IsPathFullyQualified(template) || !Path.IsPathFullyQualified(output))
            throw Invalid("Structural foundation inputs and outputs must use absolute file paths.");
        if (File.Exists(output) || Directory.Exists(output))
            throw Invalid("Foundation output already exists; overwrite is forbidden.");
    }

    private static void BuildStructuralFoundation(Document famDoc, JsonElement op, string kind,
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
        var size = fm.AddParameter(round ? "PileLength" : "CapThickness", GroupTypeId.Geometry, SpecTypeId.Length, false);
        var bottom = fm.AddParameter("FoundationBottomOffset", GroupTypeId.Geometry, SpecTypeId.Length, false);
        fm.Set(size, heightFt);
        fm.SetFormula(bottom, round ? "-PileLength" : "-CapThickness");

        var materialName = JsonDefaults.String(op, "materialName") ?? "Concrete";
        var material = new FilteredElementCollector(famDoc).OfClass(typeof(Material)).Cast<Material>()
            .FirstOrDefault(m => string.Equals(m.Name, materialName, StringComparison.OrdinalIgnoreCase));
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
            var plan = new FilteredElementCollector(famDoc).OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
                .Where(v => !v.IsTemplate && v.ViewType == ViewType.FloorPlan)
                .OrderBy(v => v.Id.Value).FirstOrDefault()
                ?? throw Invalid("No family floor plan exists for the native diameter constraint.");
            var arcs = extrusion.Sketch.GetAllElements().Select(famDoc.GetElement).OfType<ModelCurve>()
                .Where(c => c.GeometryCurve is Arc).ToArray();
            if (arcs.Length == 0)
                throw Invalid("No model arc was found in the native pile extrusion sketch.");

            // Lock arc centers onto the template's orthogonal origin reference planes so flexing diameter never drifts center.
            var refPlanes = new FilteredElementCollector(famDoc).OfClass(typeof(ReferencePlane)).Cast<ReferencePlane>().ToArray();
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
                var reference = arc.GeometryCurve.Reference ?? arc.get_Geometry(new Options { ComputeReferences = true })?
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
                foreach (var arc in arcs)
                {
                    var centerRef = arc.get_Geometry(new Options { ComputeReferences = true, IncludeNonVisibleObjects = true })?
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
                var geom = extrusion.get_Geometry(new Options { DetailLevel = ViewDetailLevel.Fine });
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
        var refPlanes = new FilteredElementCollector(famDoc).OfClass(typeof(ReferencePlane)).Cast<ReferencePlane>().ToList();
        var leftPlane = FindRefPlaneByX(refPlanes, -defaultWidthFt * 0.5, ["左", "Left"]);
        var rightPlane = FindRefPlaneByX(refPlanes, defaultWidthFt * 0.5, ["右", "Right"]);
        var centerPlane = FindRefPlaneByX(refPlanes, 0.0, ["中心(左/右)", "中心 (左/右)", "Center (Left/Right)"]);

        var planView = new FilteredElementCollector(famDoc)
            .OfClass(typeof(ViewPlan))
            .Cast<ViewPlan>()
            .FirstOrDefault(v => !v.IsTemplate);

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
        var opts = new Options { ComputeReferences = true, IncludeNonVisibleObjects = false };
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
