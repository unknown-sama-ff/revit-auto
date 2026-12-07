using Autodesk.Revit.DB;
using System.Text.Json;
using static RevitAutoV27.StructuralEndpointRules;

namespace RevitAutoV27;

internal sealed class StructuralEndpointService
{
    private const double Mm = 304.8;
    private sealed record Binding(long Id, string UniqueId, long Type, long Level, XYZ Start, XYZ End, long StartHost, long EndHost, long[] Obstacles);
    private readonly List<Binding> completed = [];

    private static XYZ Point(JsonElement p, string key)
    {
        var value = JsonDefaults.Get(p, key);
        double Get(string k) => JsonDefaults.Double(value, k) is double n && Math.Abs(n) <= 1e8 ? n / Mm : throw Invalid($"Finite {key}.{k} required.");
        return new XYZ(Get("xMm"), Get("yMm"), Get("zMm"));
    }
    private static Element Element(Document d, long id) => d.GetElement(new ElementId(id)) ?? throw Invalid($"Element {id} is not available.");
    private static (FamilyInstance Member, LocationCurve Location, Line Line) Member(Document d, long id)
    {
        if (Element(d, id) is not FamilyInstance fi || fi.Category?.Id.Value != (long)BuiltInCategory.OST_StructuralFraming ||
            fi.Location is not LocationCurve lc || lc.Curve is not Line line || !line.IsBound)
            throw Invalid("A straight structural framing instance is required.");
        return (fi, lc, line);
    }
    internal static object Read(Document d, JsonElement p)
    {
        ReadInput(p);
        if (JsonDefaults.String(p, "documentIdentity") != RevitCommandRouter.Identity(d) ||
            JsonDefaults.Int64(p, "expectedRevision") != RevitCommandRouter.Revision(d))
            throw Invalid("Supply current document identity and revision.");
        var id = Id(p, "elementId"); var h0 = Id(p, "startHostId"); var h1 = Id(p, "endHostId");
        if (id == h0 || id == h1) throw Invalid("Member and hosts must differ.");
        var (member, _, line) = Member(d, id);
        return Contacts(d, member, line, h0, h1);
    }
    private static Binding Build(Document d, JsonElement p)
    {
        Operation(p);
        var id = Id(p, "elementId"); var h0 = Id(p, "startHostId"); var h1 = Id(p, "endHostId");
        var (fi, _, line) = Member(d, id);
        if (fi.Pinned || fi.GroupId != ElementId.InvalidElementId || fi.SuperComponent is not null || fi.Host is not null and not Level || fi.MEPModel is not null)
            throw Invalid("Adjustment requires an unpinned, ungrouped, unnested, unhosted non-MEP member.");
        var obstacles = JsonDefaults.Get(p, "obstacleIds").EnumerateArray().Select(x => x.GetInt64()).ToArray();
        foreach (var target in obstacles.Append(h0).Append(h1).Distinct()) _ = Element(d, target);
        var a = Point(p, "start"); var b = Point(p, "end");
        var u = line.Direction.Normalize();
        var da = a - line.GetEndPoint(0); var db = b - line.GetEndPoint(1);
        if (!IsAxialEdit(da.GetLength() * Mm, db.GetLength() * Mm, da.CrossProduct(u).GetLength() * Mm,
            db.CrossProduct(u).GetLength() * Mm, (b - a).DotProduct(u) * Mm))
            throw Invalid("Axial trim/extension only, up to 500 mm, with no reversal or lateral movement.");
        return new(id, fi.UniqueId, fi.GetTypeId().Value, fi.LevelId.Value, a, b, h0, h1, obstacles);
    }
    internal static object Preview(Document d, JsonElement p)
    {
        var x = Build(d, p);
        return new { elementId = x.Id, startHostId = x.StartHost, endHostId = x.EndHost, obstacleIds = x.Obstacles,
            note = "Original ID/type/level retained. Native contact and hard collision are checked only against explicitly scoped hosts and obstacles." };
    }
    internal OperationReceipt Apply(Document d, JsonElement p)
    {
        var x = Build(d, p); var (_, lc, _) = Member(d, x.Id);
        using var newLine = Line.CreateBound(x.Start, x.End);
        lc.Curve = newLine;
        d.Regenerate();
        var evidence = VerifyOne(d, x);
        completed.Add(x);
        return new OperationReceipt([], [x.Id]) { Evidence = evidence, ResultingElementId = x.Id };
    }
    internal object[] Verify(Document d) => completed.Select(x => VerifyOne(d, x)).ToArray();
    private static object VerifyOne(Document d, Binding x)
    {
        var (fi, _, line) = Member(d, x.Id);
        if (fi.UniqueId != x.UniqueId || fi.GetTypeId().Value != x.Type || fi.LevelId.Value != x.Level ||
            line.GetEndPoint(0).DistanceTo(x.Start) * Mm > .1 || line.GetEndPoint(1).DistanceTo(x.End) * Mm > .1)
            throw Invalid("Adjusted member identity, type, level or axes failed readback.");
        var contact = Contacts(d, fi, line, x.StartHost, x.EndHost);
        if (!contact.Start.Passed || !contact.End.Passed) throw Invalid("Both native end caps must make verified contact; no floating endpoint permitted.");
        foreach (var id in x.Obstacles.Append(x.StartHost).Append(x.EndHost).Distinct())
        {
            var target = Element(d, id);
            var leftCount = 0; var rightCount = 0; var pairs = 0;
            RoundMemberEndSeatsService.WithSolids(fi, left =>
            {
                leftCount++;
                RoundMemberEndSeatsService.WithSolids(target, right =>
                {
                    rightCount++;
                    if (++pairs > 128) throw Invalid("Native solid pair budget exceeded.");
                    using var intersection = BooleanOperationsUtils.ExecuteBooleanOperation(left, right, BooleanOperationsType.Intersect);
                    if (!double.IsFinite(intersection.Volume) || intersection.Volume * Mm * Mm * Mm > 1e-6)
                        throw Invalid($"Hard intersection or unknown native volume for target {id}.");
                });
            });
            if (leftCount == 0 || rightCount == 0) throw Invalid("No native collision solids; clearance unknown.");
        }
        return new { elementId = x.Id, contact, collisionTargets = x.Obstacles.Append(x.StartHost).Append(x.EndHost).Distinct().ToArray(),
            scopedHardIntersectionCount = 0 };
    }
    internal sealed record EndEvidence(long HostId, int SampleCount, int PassingSamples, double? MaxPassingGapMm, bool Passed);
    internal sealed record ContactEvidence(long ElementId, EndEvidence Start, EndEvidence End,
        string Method = "native planar cap triangle interior samples against native host solid intervals; not full-face certification");
    private static ContactEvidence Contacts(Document d, FamilyInstance fi, Line axis, long h0, long h1)
    {
        var u = axis.Direction.Normalize(); var origin = axis.GetEndPoint(0);
        var caps = new List<(double Station, double Facing, XYZ Point)>();
        RoundMemberEndSeatsService.WithSolids(fi, s =>
        {
            foreach (var f in s.Faces.OfType<PlanarFace>())
            {
                var facing = f.FaceNormal.Normalize().DotProduct(u);
                if (Math.Abs(facing) < 1 - 1e-8) continue;
                using var mesh = f.Triangulate();
                if (mesh.NumTriangles > 256 || caps.Count + mesh.NumTriangles > 512) throw Invalid("End cap sampling budget exceeded.");
                for (int i = 0; i < mesh.NumTriangles; i++)
                {
                    var t = mesh.get_Triangle(i);
                    var a = t.get_Vertex(0); var b = t.get_Vertex(1); var c = t.get_Vertex(2);
                    if ((b - a).CrossProduct(c - a).GetLength() < 1e-12) continue;
                    var point = (a + b + c).Multiply(1.0 / 3);
                    if (f.Project(point) is { } hit && f.IsInside(hit.UVPoint))
                        caps.Add(((point - origin).DotProduct(u), facing, point));
                }
            }
        });
        EndEvidence End(long id, bool start)
        {
            var target = Element(d, id);
            var directional = caps.Where(c => start ? c.Facing < 0 : c.Facing > 0).ToArray();
            if (directional.Length == 0) return new(id, 0, 0, null, false);
            var station = start ? directional.Min(c => c.Station) : directional.Max(c => c.Station);
            var points = directional.Where(c => Math.Abs(c.Station - station) * Mm <= .001).Select(c => c.Point).ToArray();
            var outward = start ? u.Negate() : u;
            int ok = 0, hostSolidReads = 0;
            double? maximum = null;
            foreach (var p in points)
            {
                double? nearest = null;
                var penetration = false;
                using var ray = Line.CreateBound(p - outward.Multiply(20 / Mm), p + outward.Multiply(20 / Mm));
                using var options = new SolidCurveIntersectionOptions();
                RoundMemberEndSeatsService.WithSolids(target, s =>
                {
                    if (++hostSolidReads > 2048) throw Invalid("Native host sampling budget exceeded.");
                    using var hit = s.IntersectWithCurve(ray, options);
                    if (hit.SegmentCount > 64) throw Invalid("Native intersection segment budget exceeded.");
                    for (var j = 0; j < hit.SegmentCount; j++)
                    {
                        using var segment = hit.GetCurveSegment(j);
                        var a = (segment.GetEndPoint(0) - p).DotProduct(outward) * Mm;
                        var b = (segment.GetEndPoint(1) - p).DotProduct(outward) * Mm;
                        var near = Math.Min(a, b); var far = Math.Max(a, b);
                        if (near < -.1 && far > -.1) penetration = true;
                        if (IsSeated(near, far)) nearest = Math.Min(nearest ?? double.PositiveInfinity, Math.Abs(near));
                    }
                });
                if (nearest is double gap && !penetration) { ok++; maximum = Math.Max(maximum ?? 0, gap); }
            }
            return new(id, points.Length, ok, maximum, points.Length >= 2 && ok == points.Length);
        }
        return new(fi.Id.Value, End(h0, true), End(h1, false));
    }
}
