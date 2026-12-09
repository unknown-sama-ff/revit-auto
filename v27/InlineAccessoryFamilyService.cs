using System.IO;
using System.Text.Json;
using System.Security.Cryptography;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static class InlineAccessoryFamilyService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);
    private static double ToMm(double value) => UnitUtils.ConvertFromInternalUnits(value, UnitTypeId.Millimeters);

    private sealed class FailOnFamilyWarning : IFailuresPreprocessor
    {
        public FailureProcessingResult PreprocessFailures(FailuresAccessor accessor) =>
            accessor.GetFailureMessages().Count == 0 ? FailureProcessingResult.Continue : FailureProcessingResult.ProceedWithRollBack;
    }

    internal static void ValidatePaths(JsonElement op)
    {
        var template = JsonDefaults.String(op, "templatePath")!;
        var output = JsonDefaults.String(op, "saveRfaPath")!;
        if (!Path.IsPathFullyQualified(template) || !Path.IsPathFullyQualified(output) || !File.Exists(template))
            throw Invalid("Inline MEP family requires an existing absolute RFT and absolute RFA output path.");
        if (File.Exists(output) || Directory.Exists(output))
            throw Invalid("RFA output already exists; overwrite is forbidden.");
    }

    internal static OperationReceipt Execute(Document project, JsonElement op, string kind)
    {
        ValidatePaths(op);
        var template = JsonDefaults.String(op, "templatePath")!;
        var output = JsonDefaults.String(op, "saveRfaPath")!;
        var familyName = JsonDefaults.String(op, "familyName")!;
        var system = JsonDefaults.String(op, "systemType")!;
        var pressure = JsonDefaults.String(op, "pressureClass");
        var pipe = kind == "mep_inline_pipe_accessory";
        var l = Mm(PlanRules.Number(op, "lengthMm"));
        var w = Mm(PlanRules.Number(op, pipe ? "diameterMm" : "widthMm"));
        var h = pipe ? w : Mm(PlanRules.Number(op, "heightMm"));
        var dir = Path.GetDirectoryName(output)!;
        Directory.CreateDirectory(dir);
        var staging = Path.Combine(dir, ".revit-auto-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(staging);
        var tempFile = Path.Combine(staging, familyName + ".rfa");
        Document? fam = null;
        try
        {
            fam = project.Application.NewFamilyDocument(template) ?? throw Invalid("Could not create an isolated family document.");
            var cat = pipe ? BuiltInCategory.OST_PipeAccessory : BuiltInCategory.OST_DuctAccessory;
            var initialCategoryId = fam.OwnerFamily?.FamilyCategory?.Id.Value;
            var isGenericTemplate = initialCategoryId == (long)BuiltInCategory.OST_GenericModel;
            if ((initialCategoryId != (long)cat && !isGenericTemplate) ||
                fam.OwnerFamily!.FamilyPlacementType != FamilyPlacementType.OneLevelBased)
                throw Invalid("Use a non-hosted OneLevelBased family template in the exact pipe/duct accessory or Generic Model category.");
            if (new FilteredElementCollector(fam).OfClass(typeof(ConnectorElement)).Any())
                throw Invalid("Use a blank family template without pre-existing connectors.");
            var ports = new List<object>();
            ConnectorElement[] ends;
            using (var tx = new Transaction(fam, "Generate inline coordination accessory"))
            {
                if (tx.Start() != TransactionStatus.Started) throw Invalid("Could not start isolated family transaction.");
                tx.SetFailureHandlingOptions(tx.GetFailureHandlingOptions()
                    .SetFailuresPreprocessor(new FailOnFamilyWarning()).SetClearAfterRollback(true).SetForcedModalHandling(true));
                if (isGenericTemplate)
                {
                    var targetCategory = Category.GetCategory(fam, cat)
                        ?? throw Invalid($"Could not resolve native family category {cat}.");
                    fam.OwnerFamily.FamilyCategory = targetCategory;
                }
                var fm = fam.FamilyManager;
                if (fm.CurrentType is null) fm.NewType("Default");
                var purpose = fm.AddParameter("CoordinationPurpose", GroupTypeId.IdentityData, SpecTypeId.String.Text, false);
                fm.Set(purpose, "Coordination geometry only; no product certification.");
                if (pressure != null)
                {
                    var tag = fm.AddParameter("CoordinationPressureClass", GroupTypeId.IdentityData, SpecTypeId.String.Text, false);
                    fm.Set(tag, pressure);
                }
                var start = new XYZ(-l / 2, 0, 0);
                var sp = SketchPlane.Create(fam, Plane.CreateByNormalAndOrigin(XYZ.BasisX, start));
                var loop = new CurveArray();
                if (pipe)
                {
                    loop.Append(Arc.Create(start, w / 2, 0, Math.PI, XYZ.BasisY, XYZ.BasisZ));
                    loop.Append(Arc.Create(start, w / 2, Math.PI, 2 * Math.PI, XYZ.BasisY, XYZ.BasisZ));
                }
                else
                {
                    XYZ[] points = [new(-l/2,-w/2,-h/2),new(-l/2,w/2,-h/2),new(-l/2,w/2,h/2),new(-l/2,-w/2,h/2)];
                    for (var i=0; i<4; i++) loop.Append(Line.CreateBound(points[i], points[(i+1)%4]));
                }
                var profile = new CurveArrArray();
                profile.Append(loop);
                var shape = fam.FamilyCreate.NewExtrusion(true, profile, sp, l);
                var extrusionEnd = shape.get_Parameter(BuiltInParameter.EXTRUSION_END_PARAM);
                if (extrusionEnd is null || !fm.CanElementParameterBeAssociated(extrusionEnd))
                    throw Invalid("Native extrusion end cannot be bound to the face-to-face family parameter.");
                var lengthParam = fm.AddParameter("CoordinationFaceToFace", GroupTypeId.Geometry, SpecTypeId.Length, false);
                fm.Set(lengthParam, l);
                fm.AssociateElementParameterToFamilyParameter(extrusionEnd, lengthParam);
                fam.Regenerate();
                var caps = shape.get_Geometry(new Options { ComputeReferences = true })
                    .OfType<Solid>().SelectMany(s => s.Faces.Cast<Face>()).OfType<PlanarFace>()
                    .Where(f => Math.Abs(f.FaceNormal.X) > .9999 && f.Reference is not null)
                    .OrderBy(f => f.Origin.X).ToArray();
                if (caps.Length != 2) throw Invalid("Native extrusion did not produce exactly two end faces.");
                ends = caps.Select(face => pipe
                    ? ConnectorElement.CreatePipeConnector(fam, Enum.Parse<PipeSystemType>(system), face.Reference)
                    : ConnectorElement.CreateDuctConnector(fam, Enum.Parse<DuctSystemType>(system), ConnectorProfileType.Rectangular, face.Reference)).ToArray();
                ends[0].AssignAsPrimary();
                ends[0].SetLinkedConnectorElement(ends[1]);
                if (ends[1].GetLinkedConnectorElement()?.Id != ends[0].Id)
                    ends[1].SetLinkedConnectorElement(ends[0]);
                var sizes = new Dictionary<BuiltInParameter, FamilyParameter>();
                foreach (var e in ends)
                {
                    if (pipe) BindPipeSize(fm, e, sizes, w);
                    else
                    {
                        BindSize(fm, e, sizes, BuiltInParameter.CONNECTOR_WIDTH, "CoordinationPortWidth", w);
                        BindSize(fm, e, sizes, BuiltInParameter.CONNECTOR_HEIGHT, "CoordinationPortHeight", h);
                    }
                    var flow = e.get_Parameter(pipe ? BuiltInParameter.RBS_PIPE_FLOW_DIRECTION_PARAM : BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM);
                    if (flow is null || flow.StorageType != StorageType.Integer ||
                        (flow.AsInteger() != (int)FlowDirectionType.Bidirectional &&
                         (flow.IsReadOnly || !flow.Set((int)FlowDirectionType.Bidirectional))))
                        throw Invalid("Native connector flow direction cannot be set to bidirectional.");
                }
                // Inlet datum remains fixed; the outlet and its connector must flex together.
                var flexLength = l + Mm(1.0);
                fm.Set(lengthParam, flexLength);
                fam.Regenerate();
                if (ends[0].Origin.DistanceTo(start) > Mm(.1) ||
                    ends[1].Origin.DistanceTo(start + XYZ.BasisX.Multiply(flexLength)) > Mm(.1))
                    throw Invalid("The native connectors did not follow the axial family parameter.");
                fm.Set(lengthParam, l);
                fam.Regenerate();
                if (tx.Commit() != TransactionStatus.Committed) throw Invalid("Inline accessory family transaction did not commit.");
            }
                for (var i=0; i<ends.Length; i++)
                {
                    var e = ends[i];
                    var outward = i == 0 ? -1 : 1;
                    var flow = e.get_Parameter(pipe ? BuiltInParameter.RBS_PIPE_FLOW_DIRECTION_PARAM : BuiltInParameter.RBS_DUCT_FLOW_DIRECTION_PARAM);
                    if (e.IsPrimary != (i == 0) || flow?.AsInteger() != (int)FlowDirectionType.Bidirectional ||
                        e.Domain != (pipe ? Domain.DomainPiping : Domain.DomainHvac) ||
                        e.Shape != (pipe ? ConnectorProfileType.Round : ConnectorProfileType.Rectangular) ||
                        e.Origin.DistanceTo(new XYZ(outward * l/2, 0, 0)) > Mm(.1) ||
                        e.CoordinateSystem.BasisZ.DotProduct(XYZ.BasisX) * outward < .9999 ||
                        Math.Abs((pipe ? e.Radius * 2 : e.Width) - w) > Mm(.1) ||
                        (!pipe && (Math.Abs(e.Height - h) > Mm(.1) ||
                          Math.Abs(e.CoordinateSystem.BasisX.DotProduct(XYZ.BasisY)) < .9999)) ||
                        e.SystemClassification.ToString() != system)
                        throw Invalid("Native connector size, center, outward axis, profile orientation, or system classification did not read back as requested.");
                    ports.Add(new { connectorElementId = e.Id.Value, xMm = ToMm(e.Origin.X), yMm = ToMm(e.Origin.Y),
                        zMm = ToMm(e.Origin.Z), axisX = outward, systemType = e.SystemClassification.ToString(), domain = e.Domain.ToString(),
                        shape = e.Shape.ToString(), widthMm = ToMm(w), heightMm = ToMm(h) });
                }
            if (fam.OwnerFamily?.FamilyCategory?.Id.Value != (long)cat)
                throw Invalid($"Inline accessory family category did not read back as {cat}.");
            if (ends[0].GetLinkedConnectorElement()?.Id != ends[1].Id ||
                ends[1].GetLinkedConnectorElement()?.Id != ends[0].Id)
                throw Invalid("Native linked connector pair did not read back reciprocally.");
            var faceToFaceMm = ToMm(ends[1].Origin.DistanceTo(ends[0].Origin));
            fam.SaveAs(tempFile, new SaveAsOptions { OverwriteExistingFile = false });
            fam.Close(false);
            fam = null;
            string sha256;
            using (var file = File.OpenRead(tempFile)) sha256 = Convert.ToHexString(SHA256.HashData(file));
            File.Move(tempFile, output, overwrite:false);
            return new([],[]) { Evidence = new { familyName, geometryKind = kind, familyCategory = cat.ToString(),
                reassignedFromGenericModel = isGenericTemplate, savedRfaPath = output,
                loadedIntoProject = false, coordinationOnly = true, pressureClass = pressure, lengthMm = ToMm(l),
                connectorCount = ends.Length, domain = pipe ? "DomainPiping" : "DomainHvac", shape = pipe ? "Round" : "Rectangular",
                faceToFaceMm, sha256, axialFlexVerified = true, crossSectionFlexVerified = false, internalLinkVerified = true, ports } };
        }
        finally
        {
            if (fam is not null) { try { fam.Close(false); } catch { } }
            try { Directory.Delete(staging, true); } catch { }
        }
    }

    private static void BindPipeSize(FamilyManager manager, ConnectorElement end,
        Dictionary<BuiltInParameter, FamilyParameter> sizes, double diameter)
    {
        var diaParam = end.get_Parameter(BuiltInParameter.CONNECTOR_DIAMETER);
        if (diaParam is not null && manager.CanElementParameterBeAssociated(diaParam))
        {
            BindSize(manager, end, sizes, BuiltInParameter.CONNECTOR_DIAMETER, "CoordinationPortDiameter", diameter);
            return;
        }
        var radParam = end.get_Parameter(BuiltInParameter.CONNECTOR_RADIUS);
        if (radParam is not null && manager.CanElementParameterBeAssociated(radParam))
        {
            BindSize(manager, end, sizes, BuiltInParameter.CONNECTOR_RADIUS, "CoordinationPortRadius", diameter / 2);
            return;
        }
        if (diaParam is not null && !diaParam.IsReadOnly && diaParam.Set(diameter)) return;
        if (radParam is not null && !radParam.IsReadOnly && radParam.Set(diameter / 2)) return;
        throw Invalid("Native pipe connector exposes neither an associable nor writable diameter/radius parameter on this template.");
    }

    private static void BindSize(FamilyManager manager, ConnectorElement end,
        Dictionary<BuiltInParameter, FamilyParameter> sizes, BuiltInParameter id, string name, double value)
    {
        var p = end.get_Parameter(id);
        if (p is null || !manager.CanElementParameterBeAssociated(p))
            throw Invalid($"Native connector sizing parameter {id} cannot be associated on this template.");
        if (!sizes.TryGetValue(id, out var fp))
        {
            fp = manager.AddParameter(name, GroupTypeId.Geometry, p.Definition.GetDataType(), false);
            manager.Set(fp, value);
            sizes[id] = fp;
        }
        manager.AssociateElementParameterToFamilyParameter(p, fp);
    }
}