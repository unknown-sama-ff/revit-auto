using System.IO;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #41 (+ R21 double_door upgrade): generate_parametric_family.
internal static class ParametricFamilyGeneratorService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        ParametricFamilyGeneratorRules.Validate(op);
        var geomKind = JsonDefaults.String(op, "geometryKind") ?? "box_extrusion";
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
        var widthFt = Mm(PlanRules.Number(op, "widthMm"));
        var depthFt = Mm(PlanRules.Number(op, "depthMm"));
        var heightFt = Mm(PlanRules.Number(op, "heightMm"));
        var count = op.TryGetProperty("count", out var cEl) ? cEl.GetInt32() : 1;
        var spacingFt = op.TryGetProperty("spacingMm", out _) ? Mm(PlanRules.Number(op, "spacingMm")) : depthFt * 1.5;
        var frameWidthFt = op.TryGetProperty("frameWidthMm", out _) ? Mm(PlanRules.Number(op, "frameWidthMm")) : Mm(50.0);
        var leafThicknessFt = op.TryGetProperty("leafThicknessMm", out _) ? Mm(PlanRules.Number(op, "leafThicknessMm")) : Mm(45.0);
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

            using (var tx = new Transaction(famDoc, "Generate Parametric Geometry"))
            {
                tx.Start();
                if (geomKind == "double_door")
                {
                    BuildDoubleDoorFamily(famDoc, op, widthFt, depthFt, heightFt, frameWidthFt, leafThicknessFt);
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
                tx.Commit();
            }

            famDoc.SaveAs(rfaPath, new SaveAsOptions { OverwriteExistingFile = true });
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

    private static void BuildDoubleDoorFamily(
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

        // Build base 3D geometry in the default door template coordinate frame (X=width centered at 0, Y=wall depth centered at 0, Z=height from 0)
        if (fm.CurrentType is null) fm.NewType("Default");
        if (widthParam is not null) fm.Set(widthParam, defaultWidthFt);
        if (heightParam is not null) fm.Set(heightParam, defaultHeightFt);
        if (thicknessParam is not null && !thicknessParam.IsReadOnly)
        {
            try { fm.Set(thicknessParam, leafThicknessFt); } catch { /* ignore if formula-driven */ }
        }

        var halfW = defaultWidthFt * 0.5;
        var halfD = defaultDepthFt * 0.5;
        var halfLeaf = leafThicknessFt * 0.5;
        var centerGapHalf = Mm(2.0); // 4 mm center meeting stile gap between left & right leaves
        var leafTopZ = Math.Max(Mm(200.0), defaultHeightFt - frameWidthFt);

        var basePlane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero);
        var baseSp = SketchPlane.Create(famDoc, basePlane);
        var factory = famDoc.FamilyCreate;

        // 1. Left & right vertical door jambs (door frame)
        _ = factory.NewExtrusion(true, BuildRectCurveArrArray(-halfW, -halfW + frameWidthFt, -halfD, halfD), baseSp, defaultHeightFt);
        _ = factory.NewExtrusion(true, BuildRectCurveArrArray(halfW - frameWidthFt, halfW, -halfD, halfD), baseSp, defaultHeightFt);

        // 2. Top header frame
        var topPlane = Plane.CreateByNormalAndOrigin(XYZ.BasisZ, new XYZ(0, 0, leafTopZ));
        var topSp = SketchPlane.Create(famDoc, topPlane);
        _ = factory.NewExtrusion(true, BuildRectCurveArrArray(-halfW + frameWidthFt, halfW - frameWidthFt, -halfD, halfD), topSp, frameWidthFt);

        // 3. Left & right double door leaves (two distinct panels with 4mm center seam)
        var leftOuterX = -halfW + frameWidthFt;
        var rightOuterX = halfW - frameWidthFt;
        if (-centerGapHalf > leftOuterX + Mm(20.0))
        {
            _ = factory.NewExtrusion(true, BuildRectCurveArrArray(leftOuterX, -centerGapHalf, -halfLeaf, halfLeaf), baseSp, leafTopZ);
        }
        if (rightOuterX > centerGapHalf + Mm(20.0))
        {
            _ = factory.NewExtrusion(true, BuildRectCurveArrArray(centerGapHalf, rightOuterX, -halfLeaf, halfLeaf), baseSp, leafTopZ);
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

        // 5. Populate requested catalog types (each driving native door opening width & height)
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
