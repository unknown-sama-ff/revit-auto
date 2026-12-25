using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.PointClouds;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class PointCloudReadService
{
    public const string Feature = "point-cloud-sample-v1";
    private const double FeetPerMm = 1.0 / 304.8;
    private const double MmPerFoot = 304.8;
    private const int MaxReturnedPoints = 50_000;

    public static object Sample(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var cloudId = JsonDefaults.Int64(parameters, "pointCloudInstanceId");
        var maxPoints = (int)Math.Clamp(JsonDefaults.Int64(parameters, "maxPoints") ?? 5000, 100, MaxReturnedPoints);
        var averageDistanceMm = parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("averageDistanceMm", out var avgProp) && avgProp.ValueKind == JsonValueKind.Number
            ? Math.Clamp(avgProp.GetDouble(), 5.0, 2000.0) : 50.0;

        PointCloudInstance? cloud = null;
        if (cloudId is > 0)
        {
            cloud = doc.GetElement(new ElementId(cloudId.Value)) as PointCloudInstance
                ?? throw new BridgeException("point_cloud_not_found", $"PointCloudInstance {cloudId.Value} not found.");
        }
        else
        {
            var allClouds = new FilteredElementCollector(doc).OfClass(typeof(PointCloudInstance)).Cast<PointCloudInstance>().ToList();
            if (allClouds.Count == 0)
            {
                return new
                {
                    feature = Feature,
                    readOnly = true,
                    documentIdentity = RevitCommandRouter.Identity(doc),
                    pointCloudCount = 0,
                    instances = Array.Empty<object>(),
                    points = Array.Empty<double[]>()
                };
            }
            cloud = allClouds[0];
        }

        var bb = cloud.get_BoundingBox(null)
            ?? throw new BridgeException("point_cloud_unreadable", $"PointCloudInstance {cloud.Id.Value} has no readable bounding box.");

        var min = bb.Min;
        var max = bb.Max;
        if (parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("regionBoxMm", out var region) && region.ValueKind == JsonValueKind.Object)
        {
            var rMin = region.GetProperty("min");
            var rMax = region.GetProperty("max");
            min = new XYZ(rMin.GetProperty("xMm").GetDouble() * FeetPerMm, rMin.GetProperty("yMm").GetDouble() * FeetPerMm, rMin.GetProperty("zMm").GetDouble() * FeetPerMm);
            max = new XYZ(rMax.GetProperty("xMm").GetDouble() * FeetPerMm, rMax.GetProperty("yMm").GetDouble() * FeetPerMm, rMax.GetProperty("zMm").GetDouble() * FeetPerMm);
        }

        var planes = new List<Plane>
        {
            Plane.CreateByNormalAndOrigin(XYZ.BasisX, min),
            Plane.CreateByNormalAndOrigin(-XYZ.BasisX, max),
            Plane.CreateByNormalAndOrigin(XYZ.BasisY, min),
            Plane.CreateByNormalAndOrigin(-XYZ.BasisY, max),
            Plane.CreateByNormalAndOrigin(XYZ.BasisZ, min),
            Plane.CreateByNormalAndOrigin(-XYZ.BasisZ, max)
        };
        var filter = PointCloudFilterFactory.CreateMultiPlaneFilter(planes);
        var xform = cloud.GetTransform();
        var rawPoints = cloud.GetPoints(filter, averageDistanceMm * FeetPerMm, maxPoints);

        var coordsMm = new List<double[]>(rawPoints.Count);
        foreach (var pt in rawPoints)
        {
            var world = xform.OfPoint(new XYZ(pt.X, pt.Y, pt.Z));
            coordsMm.Add([Math.Round(world.X * MmPerFoot, 2), Math.Round(world.Y * MmPerFoot, 2), Math.Round(world.Z * MmPerFoot, 2)]);
        }

        return new
        {
            feature = Feature,
            readOnly = true,
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            pointCloudInstanceId = cloud.Id.Value,
            pointCloudName = cloud.Name,
            averageDistanceMm,
            requestedMaxPoints = maxPoints,
            sampledCount = coordsMm.Count,
            boundsMm = new
            {
                min = new { xMm = Math.Round(min.X * MmPerFoot, 2), yMm = Math.Round(min.Y * MmPerFoot, 2), zMm = Math.Round(min.Z * MmPerFoot, 2) },
                max = new { xMm = Math.Round(max.X * MmPerFoot, 2), yMm = Math.Round(max.Y * MmPerFoot, 2), zMm = Math.Round(max.Z * MmPerFoot, 2) }
            },
            pointsMm = coordsMm
        };
    }
}
