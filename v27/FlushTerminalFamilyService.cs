using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;

namespace RevitAutoV27;

internal static class FlushTerminalFamilyService
{
    private static BridgeException Invalid(string text) => new("invalid_operation", text);
    private static double Ft(double mm) => UnitUtils.ConvertToInternalUnits(mm, UnitTypeId.Millimeters);
    private static double Mm(double ft) => UnitUtils.ConvertFromInternalUnits(ft, UnitTypeId.Millimeters);
    private sealed class RejectWarnings : IFailuresPreprocessor
    {
        public FailureProcessingResult PreprocessFailures(FailuresAccessor a) => a.GetFailureMessages().Count == 0
            ? FailureProcessingResult.Continue : FailureProcessingResult.ProceedWithRollBack;
    }

    internal static OperationReceipt Execute(Document project, JsonElement op)
    {
        InlineAccessoryFamilyService.ValidatePaths(op);
        var output = JsonDefaults.String(op, "saveRfaPath")!;
        var template = JsonDefaults.String(op, "templatePath")!;
        var name = JsonDefaults.String(op, "familyName")!;
        var system = Enum.Parse<DuctSystemType>(JsonDefaults.String(op, "systemType")!);
        var w = Ft(PlanRules.Number(op, "widthMm"));
        var h = Ft(PlanRules.Number(op, "heightMm"));
        var depth = Ft(PlanRules.Number(op, "depthMm"));
        var staging = Path.Combine(Path.GetDirectoryName(output)!, ".revit-auto-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(staging);
        var stage = Path.Combine(staging, name + ".rfa");
        Document? family = null;
        try
        {
            family = project.Application.NewFamilyDocument(template) ?? throw Invalid("Failed to open an isolated family document.");
            var owner = family.OwnerFamily ?? throw Invalid("Template is not a family.");
            var category = owner.FamilyCategory?.Id.Value;
            if (category != (long)BuiltInCategory.OST_GenericModel && category != (long)BuiltInCategory.OST_DuctTerminal)
                throw Invalid("Use a blank Generic Model or duct terminal template.");
            if (owner.FamilyPlacementType is not (FamilyPlacementType.OneLevelBased or FamilyPlacementType.WorkPlaneBased)
                || new FilteredElementCollector(family).OfClass(typeof(GenericForm)).Any()
                || new FilteredElementCollector(family).OfClass(typeof(FamilyInstance)).Any()
                || new FilteredElementCollector(family).OfClass(typeof(FreeFormElement)).Any()
                || new FilteredElementCollector(family).OfClass(typeof(ImportInstance)).Any()
                || new FilteredElementCollector(family).OfClass(typeof(DirectShape)).Any()
                || new FilteredElementCollector(family).OfClass(typeof(ConnectorElement)).Any())
                throw Invalid("Use an empty, non-hosted metric template with no existing solids or connectors.");
            ElementId plateId, portId;
            using (var tx = new Transaction(family, "Generate flush coordination terminal"))
            {
                if (tx.Start() != TransactionStatus.Started) throw Invalid("Failed to start family transaction.");
                tx.SetFailureHandlingOptions(tx.GetFailureHandlingOptions().SetFailuresPreprocessor(new RejectWarnings())
                    .SetClearAfterRollback(true).SetForcedModalHandling(true));
                if (category != (long)BuiltInCategory.OST_DuctTerminal)
                    owner.FamilyCategory = Category.GetCategory(family, BuiltInCategory.OST_DuctTerminal);
                EnsureFlag(owner, BuiltInParameter.FAMILY_WORK_PLANE_BASED, 1);
                EnsureFlag(owner, BuiltInParameter.FAMILY_ALWAYS_VERTICAL, 0);
                family.Regenerate();
                var fm = family.FamilyManager;
                if (fm.CurrentType is null) fm.NewType("Default");
                fm.Set(fm.AddParameter("CoordinationPurpose", GroupTypeId.IdentityData, SpecTypeId.String.Text, false),
                    "Exterior coordination envelope only; not a certified product.");
                var sp = SketchPlane.Create(family, Plane.CreateByNormalAndOrigin(XYZ.BasisZ, XYZ.Zero));
                XYZ[] pts = [new(-w/2,-h/2,0), new(w/2,-h/2,0), new(w/2,h/2,0), new(-w/2,h/2,0)];
                var loop = new CurveArray();
                for (var i = 0; i < pts.Length; i++) loop.Append(Line.CreateBound(pts[i], pts[(i+1)%4]));
                var profile = new CurveArrArray();
                profile.Append(loop);
                var plate = family.FamilyCreate.NewExtrusion(true, profile, sp, depth);
                plateId = plate.Id;
                BindDimension(fm, plate, BuiltInParameter.EXTRUSION_END_PARAM, "CoordinationOuterDepth", depth);
                family.Regenerate();
                var back = plate.get_Geometry(new Options { ComputeReferences = true }).OfType<Solid>()
                    .SelectMany(s => s.Faces.Cast<Face>()).OfType<PlanarFace>()
                    .Single(f => f.FaceNormal.Z < -.999999 && Math.Abs(f.Origin.Z) < Ft(.01) && f.Reference != null);
                var port = ConnectorElement.CreateDuctConnector(family, system, ConnectorProfileType.Rectangular, back.Reference);
                port.AssignAsPrimary();
                BindDimension(fm, port, BuiltInParameter.CONNECTOR_WIDTH, "CoordinationPortWidth", w);
                BindDimension(fm, port, BuiltInParameter.CONNECTOR_HEIGHT, "CoordinationPortHeight", h);
                family.Regenerate();
                // Rectangular port width must follow the family's X axis, not template-dependent face UV.
                var x = port.CoordinateSystem.BasisX;
                if (Math.Abs(x.X) < .999999)
                {
                    ElementTransformUtils.RotateElement(family, port.Id, Line.CreateUnbound(XYZ.Zero, XYZ.BasisZ), -Math.Atan2(x.Y, x.X));
                    family.Regenerate();
                }
                portId = port.Id;
                if (tx.Commit() != TransactionStatus.Committed) throw Invalid("Flush terminal family transaction rolled back.");
            }
            var c = (ConnectorElement)family.GetElement(portId);
            var solid = family.GetElement(plateId).get_Geometry(new Options()).OfType<Solid>().Single(s => s.Volume > 0);
            var corners = solid.Edges.Cast<Edge>().SelectMany(e => e.Tessellate()).ToArray();
            var min = corners.Min(p => p.Z);
            var max = corners.Max(p => p.Z);
            if (owner.FamilyCategory?.Id.Value != (long)BuiltInCategory.OST_DuctTerminal ||
                owner.FamilyPlacementType != FamilyPlacementType.WorkPlaneBased ||
                owner.get_Parameter(BuiltInParameter.FAMILY_ALWAYS_VERTICAL)?.AsInteger() != 0 ||
                !ParametricFamilyGeneratorRules.FlushEnvelopeMatches(Mm(min), Mm(max), Mm(depth), Mm(c.Origin.GetLength()),
                    c.CoordinateSystem.BasisZ.Z, new FilteredElementCollector(family).OfClass(typeof(ConnectorElement)).GetElementCount()) ||
                !c.IsPrimary || c.Domain != Domain.DomainHvac || c.Shape != ConnectorProfileType.Rectangular ||
                c.SystemClassification.ToString() != system.ToString() || Math.Abs(c.Width-w) > Ft(.01) ||
                Math.Abs(c.Height-h) > Ft(.01) || Math.Abs(c.CoordinateSystem.BasisX.X) < .999999)
                throw Invalid("Native terminal placement, exterior solid or connector readback failed.");
            var evidence = new { connectorElementId = c.Id.Value, domain = c.Domain.ToString(), shape = c.Shape.ToString(),
                systemType = c.SystemClassification.ToString(), widthMm = Mm(c.Width), heightMm = Mm(c.Height),
                originMm = new[]{ Mm(c.Origin.X), Mm(c.Origin.Y), Mm(c.Origin.Z) }, normal = new[] { c.CoordinateSystem.BasisZ.X, c.CoordinateSystem.BasisZ.Y, c.CoordinateSystem.BasisZ.Z } };
            family.SaveAs(stage, new SaveAsOptions { OverwriteExistingFile = false });
            family.Close(false);
            family = null;
            string sha256;
            using (var stream = File.OpenRead(stage)) sha256 = Convert.ToHexString(SHA256.HashData(stream));
            File.Move(stage, output, false);
            return new([],[]) { Evidence = new { geometryKind = "mep_duct_terminal_flush", familyName = name,
                familyCategory = "OST_DuctTerminal", familyPlacementType = "WorkPlaneBased", coordinationOnly = true,
                loadedIntoProject = false, savedRfaPath = output, sha256, connectorCount = 1, evidence.domain, evidence.shape,
                bodyMinZMm = Mm(min), bodyMaxZMm = Mm(max), ports = new[] { evidence } } };
        }
        finally
        {
            try { family?.Close(false); } finally { if (Directory.Exists(staging)) Directory.Delete(staging, true); }
        }
    }

    private static void EnsureFlag(Family owner, BuiltInParameter id, int value)
    {
        var flag = owner.get_Parameter(id);
        if (flag == null || flag.StorageType != StorageType.Integer ||
            (flag.AsInteger() != value && (flag.IsReadOnly || !flag.Set(value))))
            throw Invalid("Template cannot support flush work-plane placement.");
    }

    private static void BindDimension(FamilyManager fm, Element e, BuiltInParameter id, string name, double value)
    {
        var p = e.get_Parameter(id);
        if (p == null || !fm.CanElementParameterBeAssociated(p)) throw Invalid($"Template cannot bind {name}.");
        var fp = fm.AddParameter(name, GroupTypeId.Geometry, p.Definition.GetDataType(), false);
        fm.Set(fp, value);
        fm.AssociateElementParameterToFamilyParameter(p, fp);
    }
}
