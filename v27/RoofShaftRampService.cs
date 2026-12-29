using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;

namespace RevitAutoV27;

// Controlled execution service for Slice #37:
// create_extrusion_roof, create_roof_edge_element, create_shaft_opening, create_ramp.
internal static class RoofShaftRampService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        RoofShaftRampRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        switch (kind)
        {
            case "create_extrusion_roof":
            {
                var lvl = checkElement(JsonDefaults.Get(op, "levelId"));
                if (lvl is not null && lvl is not Level) throw Invalid("create_extrusion_roof levelId must refer to a Level.");
                var rt = checkElement(JsonDefaults.Get(op, "roofTypeId"));
                if (rt is not null && rt is not RoofType) throw Invalid("create_extrusion_roof roofTypeId must refer to a RoofType.");
                break;
            }
            case "create_roof_edge_element":
            {
                var edgeKind = JsonDefaults.String(op, "kind")!;
                if (edgeKind is "fascia" or "gutter")
                {
                    var roof = checkElement(JsonDefaults.Get(op, "roofId"));
                    if (roof is not null && roof is not RoofBase) throw Invalid("create_roof_edge_element roofId must refer to a Roof.");
                }
                else
                {
                    var lvl = checkElement(JsonDefaults.Get(op, "levelId"));
                    if (lvl is not null && lvl is not Level) throw Invalid("create_roof_edge_element levelId must refer to a Level.");
                }
                break;
            }
            case "create_shaft_opening":
            {
                var b = checkElement(JsonDefaults.Get(op, "baseLevelId"));
                if (b is not null && b is not Level) throw Invalid("create_shaft_opening baseLevelId must refer to a Level.");
                var t = checkElement(JsonDefaults.Get(op, "topLevelId"));
                if (t is not null && t is not Level) throw Invalid("create_shaft_opening topLevelId must refer to a Level.");
                break;
            }
            case "create_ramp":
            {
                var lvl = checkElement(JsonDefaults.Get(op, "levelId"));
                if (lvl is not null && lvl is not Level) throw Invalid("create_ramp levelId must refer to a Level.");
                if (op.TryGetProperty("floorTypeId", out var ftEl))
                {
                    var ft = checkElement(ftEl);
                    if (ft is not null && ft is not FloorType) throw Invalid("create_ramp floorTypeId must refer to a FloorType.");
                }
                break;
            }
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        RoofShaftRampRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        return kind switch
        {
            "create_extrusion_roof" => ExecuteCreateExtrusionRoof(doc, op, resolveId),
            "create_roof_edge_element" => ExecuteCreateRoofEdgeElement(doc, op, resolveId),
            "create_shaft_opening" => ExecuteCreateShaftOpening(doc, op, resolveId),
            "create_ramp" => ExecuteCreateRamp(doc, op, resolveId),
            _ => throw Invalid($"Unsupported roof/shaft/ramp operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteCreateExtrusionRoof(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var level = doc.GetElement(resolveId(JsonDefaults.Get(op, "levelId"))) as Level ?? throw Invalid("levelId is not a Level.");
        var roofType = doc.GetElement(resolveId(JsonDefaults.Get(op, "roofTypeId"))) as RoofType ?? throw Invalid("roofTypeId is not a RoofType.");
        var pts = op.GetProperty("profile").EnumerateArray()
            .Select(p => new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), Mm(PlanRules.Number(p, "zMm"))))
            .ToList();

        var profile = new CurveArray();
        for (var i = 0; i < pts.Count - 1; i++)
            profile.Append(Line.CreateBound(pts[i], pts[i + 1]));

        var p0 = pts[0];
        var p1 = pts[1];
        var v1 = (p1 - p0).Normalize();
        var normal = v1.CrossProduct(XYZ.BasisZ);
        if (normal.GetLength() < 1e-4) normal = XYZ.BasisY;
        else normal = normal.Normalize();

        var refPlane = doc.Create.NewReferencePlane(p0, p0 + normal.CrossProduct(XYZ.BasisZ), XYZ.BasisZ, doc.ActiveView);
        var startFt = Mm(PlanRules.Number(op, "extrusionStartMm"));
        var endFt = Mm(PlanRules.Number(op, "extrusionEndMm"));
        var roof = doc.Create.NewExtrusionRoof(profile, refPlane, level, roofType, startFt, endFt)
            ?? throw Invalid("Failed to create ExtrusionRoof.");

        return new([roof.Id.Value], [])
        {
            Evidence = new { roofId = roof.Id.Value, levelId = level.Id.Value, roofTypeId = roofType.Id.Value }
        };
    }

    private static OperationReceipt ExecuteCreateRoofEdgeElement(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var kind = JsonDefaults.String(op, "kind")!;
        var typeId = resolveId(JsonDefaults.Get(op, "typeId"));

        if (kind == "soffit")
        {
            var levelId = resolveId(JsonDefaults.Get(op, "levelId"));
            var loop = BuildCurveLoop2D(op.GetProperty("boundary"));
            var typeEl = doc.GetElement(typeId);
            Element soffit = typeEl switch
            {
                CeilingType => Ceiling.Create(doc, [loop], typeId, levelId),
                FloorType => Floor.Create(doc, [loop], typeId, levelId),
                _ => throw Invalid("create_roof_edge_element kind='soffit' requires a CeilingType or FloorType typeId.")
            };
            return new([soffit.Id.Value], [])
            {
                Evidence = new { kind, elementId = soffit.Id.Value, levelId = levelId.Value }
            };
        }

        var roofId = resolveId(JsonDefaults.Get(op, "roofId"));
        var roof = doc.GetElement(roofId) as RoofBase ?? throw Invalid($"roofId {roofId.Value} is not a Roof.");
        var refs = CollectRoofHorizontalEdges(roof);
        if (refs.Size == 0)
            throw Invalid($"Roof {roofId.Value} has no horizontal eaves edges for {kind}.");

        Element created;
        if (kind == "fascia")
        {
            var ft = doc.GetElement(typeId) as FasciaType ?? throw Invalid("typeId is not a FasciaType.");
            created = doc.Create.NewFascia(ft, refs) ?? throw Invalid("Failed to create Fascia.");
        }
        else
        {
            var gt = doc.GetElement(typeId) as GutterType ?? throw Invalid("typeId is not a GutterType.");
            created = doc.Create.NewGutter(gt, refs) ?? throw Invalid("Failed to create Gutter.");
        }

        return new([created.Id.Value], [roofId.Value])
        {
            Evidence = new { kind, elementId = created.Id.Value, roofId = roofId.Value, edgeCount = refs.Size }
        };
    }

    private static OperationReceipt ExecuteCreateShaftOpening(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var baseLevel = doc.GetElement(resolveId(JsonDefaults.Get(op, "baseLevelId"))) as Level ?? throw Invalid("baseLevelId is not a Level.");
        var topLevel = doc.GetElement(resolveId(JsonDefaults.Get(op, "topLevelId"))) as Level ?? throw Invalid("topLevelId is not a Level.");
        var pts = op.GetProperty("boundary").EnumerateArray()
            .Select(p => new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), baseLevel.Elevation))
            .ToList();

        var curveArr = new CurveArray();
        for (var i = 0; i < pts.Count; i++)
        {
            var a = pts[i];
            var b = pts[(i + 1) % pts.Count];
            if (a.DistanceTo(b) > 1e-4) curveArr.Append(Line.CreateBound(a, b));
        }

        var shaft = doc.Create.NewOpening(baseLevel, topLevel, curveArr)
            ?? throw Invalid("Failed to create ShaftOpening.");

        if (op.TryGetProperty("baseOffsetMm", out _))
        {
            var p = shaft.get_Parameter(BuiltInParameter.WALL_BASE_OFFSET);
            if (p is not null && !p.IsReadOnly) p.Set(Mm(PlanRules.Number(op, "baseOffsetMm")));
        }
        if (op.TryGetProperty("topOffsetMm", out _))
        {
            var p = shaft.get_Parameter(BuiltInParameter.WALL_TOP_OFFSET);
            if (p is not null && !p.IsReadOnly) p.Set(Mm(PlanRules.Number(op, "topOffsetMm")));
        }

        return new([shaft.Id.Value], [])
        {
            Evidence = new { shaftId = shaft.Id.Value, baseLevelId = baseLevel.Id.Value, topLevelId = topLevel.Id.Value }
        };
    }

    private static OperationReceipt ExecuteCreateRamp(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var levelId = resolveId(JsonDefaults.Get(op, "levelId"));
        var level = doc.GetElement(levelId) as Level ?? throw Invalid("levelId is not a Level.");
        var floorTypeId = op.TryGetProperty("floorTypeId", out var ftEl)
            ? resolveId(ftEl)
            : NativeCollector.Run(doc,_c => _c.OfClass(typeof(FloorType)).FirstElementId());
        if (floorTypeId == ElementId.InvalidElementId)
            throw Invalid("No FloorType available to construct sloped ramp.");

        var loop = BuildCurveLoop2D(op.GetProperty("boundary"));
        var floor = Floor.Create(doc, [loop], floorTypeId, levelId)
            ?? throw Invalid("Failed to create ramp base floor.");
        doc.Regenerate();

        var zStartFt = Mm(PlanRules.Number(op, "startElevationMm"));
        var zEndFt = Mm(PlanRules.Number(op, "endElevationMm"));

        var dirX = 1.0;
        var dirY = 0.0;
        if (op.TryGetProperty("slopeDirection", out var sd))
        {
            dirX = PlanRules.Number(sd, "x");
            dirY = PlanRules.Number(sd, "y");
            var len = Math.Sqrt(dirX * dirX + dirY * dirY);
            dirX /= len;
            dirY /= len;
        }

        var editor = floor.GetSlabShapeEditor();
        if (editor is not null)
        {
            if (!editor.IsEnabled) editor.Enable();
            var verts = editor.SlabShapeVertices.Cast<SlabShapeVertex>().ToList();
            if (verts.Count > 0)
            {
                var projections = verts.Select(v => v.Position.X * dirX + v.Position.Y * dirY).ToList();
                var minP = projections.Min();
                var maxP = projections.Max();
                var span = Math.Max(maxP - minP, 1e-6);
                for (var i = 0; i < verts.Count; i++)
                {
                    var t = (projections[i] - minP) / span;
                    var offset = zStartFt + (zEndFt - zStartFt) * t;
                    editor.ModifySubElement(verts[i], offset);
                }
            }
        }

        return new([floor.Id.Value], [])
        {
            Evidence = new { rampElementId = floor.Id.Value, levelId = level.Id.Value, startElevationMm = PlanRules.Number(op, "startElevationMm"), endElevationMm = PlanRules.Number(op, "endElevationMm") }
        };
    }

    private static CurveLoop BuildCurveLoop2D(JsonElement boundary)
    {
        var pts = boundary.EnumerateArray()
            .Select(p => new XYZ(Mm(PlanRules.Number(p, "xMm")), Mm(PlanRules.Number(p, "yMm")), 0.0))
            .ToList();
        var loop = new CurveLoop();
        for (var i = 0; i < pts.Count; i++)
        {
            var a = pts[i];
            var b = pts[(i + 1) % pts.Count];
            if (a.DistanceTo(b) > 1e-4) loop.Append(Line.CreateBound(a, b));
        }
        return loop;
    }

    private static ReferenceArray CollectRoofHorizontalEdges(RoofBase roof)
    {
        var arr = new ReferenceArray();
        using var opt = new Options { ComputeReferences = true, IncludeNonVisibleObjects = false };
        var geom = roof.get_Geometry(opt);
        if (geom is null) return arr;
        foreach (var obj in geom)
        {
            if (obj is not Solid solid) continue;
            foreach (Edge edge in solid.Edges)
            {
                var c = edge.AsCurve();
                if (c is Line line && Math.Abs(line.GetEndPoint(0).Z - line.GetEndPoint(1).Z) < 1e-3 && edge.Reference is not null)
                    arr.Append(edge.Reference);
            }
        }
        return arr;
    }
}
