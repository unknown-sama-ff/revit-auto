using System.IO;
using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

// Controlled execution service for Slice #41: generate_parametric_family.
internal static class ParametricFamilyGeneratorService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        ParametricFamilyGeneratorRules.Validate(op);
        if (op.TryGetProperty("templatePath", out var tpEl))
        {
            var path = tpEl.GetString()!;
            if (!File.Exists(path))
                throw Invalid($"Family template '{path}' does not exist.");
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
        var loadIntoProject = !op.TryGetProperty("loadIntoProject", out var lip) || lip.GetBoolean();

        var templatePath = JsonDefaults.String(op, "templatePath")
            ?? FindDefaultGenericModelTemplate(doc)
            ?? throw Invalid("No default Generic Model .rft template found.");

        var tempDir = Path.Combine(Path.GetTempPath(), "revit-auto-rfa-gen", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var rfaPath = Path.Combine(tempDir, $"{familyName}.rfa");

        Document? famDoc = null;
        try
        {
            famDoc = doc.Application.NewFamilyDocument(templatePath)
                ?? throw Invalid("Application.NewFamilyDocument returned null.");

            using (var tx = new Transaction(famDoc, "Generate Parametric Geometry"))
            {
                tx.Start();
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
                tx.Commit();
            }

            famDoc.SaveAs(rfaPath, new SaveAsOptions { OverwriteExistingFile = true });
            famDoc.Close(false);
            famDoc = null;

            long? loadedFamilyId = null;
            if (loadIntoProject)
            {
                if (doc.LoadFamily(rfaPath, new AlwaysOverwriteFamilyLoadOptions(), out var loadedFam) && loadedFam is not null)
                    loadedFamilyId = loadedFam.Id.Value;
            }

            return new(loadedFamilyId.HasValue ? [loadedFamilyId.Value] : [], [])
            {
                Evidence = new { familyName, geometryKind = geomKind, loadedIntoProject = loadedFamilyId.HasValue, familyId = loadedFamilyId }
            };
        }
        finally
        {
            if (famDoc is not null) { try { famDoc.Close(false); } catch { } }
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); } catch { }
        }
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
