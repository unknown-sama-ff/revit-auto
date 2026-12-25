using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class FederationAndCoordService
{
    private const double MmPerFoot = 304.8;

    private sealed class KeepDestinationTypesHandler : IDuplicateTypeNamesHandler
    {
        public DuplicateTypeAction OnDuplicateTypeNamesFound(DuplicateTypeNamesHandlerArgs args) =>
            DuplicateTypeAction.UseDestinationTypes;
    }

    public static void ValidateCopyFromLink(Document doc, JsonElement op)
    {
        var req = FederationAndCoordRules.ParseCopyFromLink(op);
        var link = doc.GetElement(new ElementId(req.LinkInstanceId)) as RevitLinkInstance
            ?? throw new BridgeException("link_not_found", $"RevitLinkInstance {req.LinkInstanceId} not found.");
        var linkDoc = link.GetLinkDocument()
            ?? throw new BridgeException("link_not_loaded", $"RevitLinkInstance {req.LinkInstanceId} is not loaded.");

        foreach (var srcId in req.SourceElementIds)
        {
            if (linkDoc.GetElement(new ElementId(srcId)) is null)
                throw new BridgeException("link_element_not_found", $"Element {srcId} does not exist in linked document '{linkDoc.Title}'.");
        }
    }

    public static OperationReceipt ExecuteCopyFromLink(Document doc, JsonElement op)
    {
        var req = FederationAndCoordRules.ParseCopyFromLink(op);
        var link = doc.GetElement(new ElementId(req.LinkInstanceId)) as RevitLinkInstance
            ?? throw new BridgeException("link_not_found", $"RevitLinkInstance {req.LinkInstanceId} not found.");
        var linkDoc = link.GetLinkDocument()
            ?? throw new BridgeException("link_not_loaded", $"RevitLinkInstance {req.LinkInstanceId} is not loaded.");

        var sourceIds = req.SourceElementIds.Select(id => new ElementId(id)).ToList();
        var transform = req.ApplyLinkTransform ? link.GetTotalTransform() : Transform.Identity;
        using var copyOpts = new CopyPasteOptions();
        copyOpts.SetDuplicateTypeNamesHandler(new KeepDestinationTypesHandler());

        var copied = ElementTransformUtils.CopyElements(linkDoc, sourceIds, doc, transform, copyOpts)
            .Select(id => id.Value)
            .ToList();
        doc.Regenerate();

        return new OperationReceipt(copied, [])
        {
            Evidence = new
            {
                linkInstanceId = link.Id.Value,
                linkTitle = linkDoc.Title,
                requestedCount = sourceIds.Count,
                copiedCount = copied.Count,
                copiedElementIds = copied,
                appliedTransform = req.ApplyLinkTransform
            }
        };
    }

    public static object AuditFederation(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var tolMm = parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("toleranceMm", out var t) && t.ValueKind == JsonValueKind.Number
            ? Math.Clamp(t.GetDouble(), 0.1, 1000.0) : 1.0;

        var hostLevels = new FilteredElementCollector(doc)
            .OfClass(typeof(Level)).Cast<Level>()
            .Select(l => (l.Name, l.Elevation * MmPerFoot)).ToList();
        var hostGrids = new FilteredElementCollector(doc)
            .OfClass(typeof(Grid)).Cast<Grid>()
            .ToDictionary(g => g.Name.Trim(), g => g.Curve.GetEndPoint(0), StringComparer.OrdinalIgnoreCase);

        var hostPbp = BasePoint.GetProjectBasePoint(doc);
        var hostSp = BasePoint.GetSurveyPoint(doc);
        var hostPos = doc.ActiveProjectLocation?.GetProjectPosition(XYZ.Zero);

        var links = new FilteredElementCollector(doc).OfClass(typeof(RevitLinkInstance)).Cast<RevitLinkInstance>().ToList();
        var linkReports = new List<object>();
        var unloadedCount = 0;
        var misalignedCount = 0;

        foreach (var link in links)
        {
            var linkDoc = link.GetLinkDocument();
            if (linkDoc is null)
            {
                unloadedCount++;
                linkReports.Add(new { linkInstanceId = link.Id.Value, name = link.Name, loaded = false, status = "not_loaded" });
                continue;
            }

            var xform = link.GetTotalTransform();
            var originMm = new { xMm = Math.Round(xform.Origin.X * MmPerFoot, 2), yMm = Math.Round(xform.Origin.Y * MmPerFoot, 2), zMm = Math.Round(xform.Origin.Z * MmPerFoot, 2) };
            var rotationDeg = Math.Round(Math.Atan2(xform.BasisX.Y, xform.BasisX.X) * 180.0 / Math.PI, 4);

            var linkLevels = new FilteredElementCollector(linkDoc)
                .OfClass(typeof(Level)).Cast<Level>()
                .Select(l => (l.Name, xform.OfPoint(new XYZ(0, 0, l.Elevation)).Z * MmPerFoot)).ToList();
            var levelChecks = FederationAndCoordRules.CompareLevels(hostLevels, linkLevels, tolMm);

            var gridDrifts = new List<object>();
            foreach (var lg in new FilteredElementCollector(linkDoc).OfClass(typeof(Grid)).Cast<Grid>())
            {
                if (!hostGrids.TryGetValue(lg.Name.Trim(), out var hPt)) continue;
                var lPt = xform.OfPoint(lg.Curve.GetEndPoint(0));
                var xyDriftMm = Math.Sqrt(Math.Pow((lPt.X - hPt.X) * MmPerFoot, 2) + Math.Pow((lPt.Y - hPt.Y) * MmPerFoot, 2));
                if (xyDriftMm > tolMm)
                    gridDrifts.Add(new { gridName = lg.Name, driftMm = Math.Round(xyDriftMm, 2) });
            }

            var linkMisaligned = levelChecks.Any(c => !c.Aligned) || gridDrifts.Count > 0;
            if (linkMisaligned) misalignedCount++;

            linkReports.Add(new
            {
                linkInstanceId = link.Id.Value,
                name = link.Name,
                linkTitle = linkDoc.Title,
                loaded = true,
                transformOriginMm = originMm,
                transformRotationDeg = rotationDeg,
                levelComparisons = levelChecks,
                misalignedLevelCount = levelChecks.Count(c => !c.Aligned),
                driftedGridCount = gridDrifts.Count,
                driftedGrids = gridDrifts.Take(50).ToArray(),
                aligned = !linkMisaligned
            });
        }

        return new
        {
            feature = FederationAndCoordRules.Feature,
            readOnly = true,
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            toleranceMm = tolMm,
            hostProjectBasePointMm = hostPbp is null ? null : new { xMm = Math.Round(hostPbp.Position.X * MmPerFoot, 2), yMm = Math.Round(hostPbp.Position.Y * MmPerFoot, 2), zMm = Math.Round(hostPbp.Position.Z * MmPerFoot, 2) },
            hostSurveyPointMm = hostSp is null ? null : new { xMm = Math.Round(hostSp.Position.X * MmPerFoot, 2), yMm = Math.Round(hostSp.Position.Y * MmPerFoot, 2), zMm = Math.Round(hostSp.Position.Z * MmPerFoot, 2) },
            trueNorthAngleDeg = hostPos is null ? (double?)null : Math.Round(hostPos.Angle * 180.0 / Math.PI, 4),
            totalLinks = links.Count,
            unloadedCount,
            misalignedCount,
            complete = unloadedCount == 0,
            links = linkReports
        };
    }

    public static object AuditSupportAndAccess(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var thresholds = FederationAndCoordRules.ParseAccessThresholds(parameters);

        var supportBoxes = new List<(long Id, BoundingBoxXYZ Box)>();
        var supportFilter = new ElementMulticategoryFilter(new[]
        {
            BuiltInCategory.OST_StructuralColumns, BuiltInCategory.OST_Columns,
            BuiltInCategory.OST_Walls, BuiltInCategory.OST_StructuralFraming,
            BuiltInCategory.OST_Floors, BuiltInCategory.OST_StructuralFoundation
        });
        foreach (var el in new FilteredElementCollector(doc).WherePasses(supportFilter).WhereElementIsNotElementType())
        {
            var bb = el.get_BoundingBox(null);
            if (bb is not null) supportBoxes.Add((el.Id.Value, bb));
        }

        const double padFt = 150.0 / MmPerFoot;
        bool HasSupportAt(XYZ pt, long excludeId) =>
            supportBoxes.Any(s => s.Id != excludeId
                && pt.X >= s.Box.Min.X - padFt && pt.X <= s.Box.Max.X + padFt
                && pt.Y >= s.Box.Min.Y - padFt && pt.Y <= s.Box.Max.Y + padFt
                && pt.Z >= s.Box.Min.Z - padFt && pt.Z <= s.Box.Max.Z + padFt);

        var unsupportedBeamEnds = new List<object>();
        var checkedBeams = 0;
        foreach (var beam in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_StructuralFraming).WhereElementIsNotElementType())
        {
            if (beam.Location is not LocationCurve lc) continue;
            checkedBeams++;
            var p0 = lc.Curve.GetEndPoint(0);
            var p1 = lc.Curve.GetEndPoint(1);
            var s0 = HasSupportAt(p0, beam.Id.Value);
            var s1 = HasSupportAt(p1, beam.Id.Value);
            if (!s0 || !s1)
            {
                unsupportedBeamEnds.Add(new
                {
                    elementId = beam.Id.Value,
                    uniqueId = beam.UniqueId,
                    name = beam.Name,
                    startSupported = s0,
                    endSupported = s1
                });
            }
        }

        var floorBoxes = new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Floors).WhereElementIsNotElementType()
            .Select(f => f.get_BoundingBox(null)).Where(b => b is not null).Cast<BoundingBoxXYZ>().ToList();

        var roomsWithoutFloor = new List<object>();
        var checkedRooms = 0;
        foreach (var room in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Rooms).WhereElementIsNotElementType().OfType<Room>())
        {
            if (room.Area <= 0) continue;
            checkedRooms++;
            var bb = room.get_BoundingBox(null);
            if (bb is null) continue;
            var cx = (bb.Min.X + bb.Max.X) * 0.5;
            var cy = (bb.Min.Y + bb.Max.Y) * 0.5;
            var z = bb.Min.Z;
            var hasFloor = floorBoxes.Any(fb => cx >= fb.Min.X - padFt && cx <= fb.Max.X + padFt && cy >= fb.Min.Y - padFt && cy <= fb.Max.Y + padFt && Math.Abs(fb.Max.Z - z) <= 500.0 / MmPerFoot);
            if (!hasFloor)
                roomsWithoutFloor.Add(new { roomId = room.Id.Value, number = room.Number, name = room.Name });
        }

        var accessFindings = new List<FederationAndCoordRules.AccessCheckFinding>();
        var checkedDoors = 0;
        foreach (var door in new FilteredElementCollector(doc).OfCategory(BuiltInCategory.OST_Doors).WhereElementIsNotElementType().OfType<FamilyInstance>())
        {
            var widthParam = door.Symbol?.get_Parameter(BuiltInParameter.DOOR_WIDTH)
                ?? door.get_Parameter(BuiltInParameter.DOOR_WIDTH)
                ?? door.Symbol?.get_Parameter(BuiltInParameter.GENERIC_WIDTH);
            if (widthParam is null || widthParam.StorageType != StorageType.Double) continue;
            checkedDoors++;
            var widthMm = widthParam.AsDouble() * MmPerFoot;
            var f = FederationAndCoordRules.EvaluateDoorWidth(door.Id.Value, widthMm, thresholds.MinDoorClearWidthMm);
            if (!f.Passed) accessFindings.Add(f);
        }

        return new
        {
            feature = FederationAndCoordRules.Feature,
            readOnly = true,
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            thresholds,
            supportAudit = new
            {
                checkedBeams,
                unsupportedBeamCount = unsupportedBeamEnds.Count,
                unsupportedBeams = unsupportedBeamEnds.Take(100).ToArray(),
                checkedRooms,
                roomsWithoutFloorCount = roomsWithoutFloor.Count,
                roomsWithoutFloor = roomsWithoutFloor.Take(100).ToArray()
            },
            accessAudit = new
            {
                checkedDoors,
                failedDoorCount = accessFindings.Count,
                failedDoors = accessFindings.Take(100).ToArray()
            }
        };
    }
}
