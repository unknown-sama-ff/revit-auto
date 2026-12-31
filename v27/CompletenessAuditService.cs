using System.Text.Json;
using System.Text.RegularExpressions;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;
using static RevitAutoV27.CompletenessAuditRules;
using Point = RevitAutoV27.CompletenessAuditRules.Point;
using Polygon = RevitAutoV27.CompletenessAuditRules.Polygon;

namespace RevitAutoV27;

// Read-only, UI-thread snapshot. Absence of a usable plane/profile is unverified, never a pass.
internal static class CompletenessAuditService
{
    private static readonly VerticalContactBatchStore ContactBatches = new();
    private sealed record Surface(long Id, long LevelId, double MinXMm, double MinYMm, double MaxXMm,
        double MaxYMm, double BaseZMm, double TopZMm, bool Sloped, bool? Structural, Polygon[] Polygons,
        double? MinimumTopZMm = null, double? MaximumTopZMm = null, string? ElevationEvidence = null,
        RoofFacet[]? Facets = null, string? ProjectionSource = null);
    private sealed record OpeningRow(long Id, long? HostId, long LevelId, string Kind, string FamilyName, string TypeName,
        string? Mark, string? TypeMark, double? XMm, double? YMm, double? FrameOffsetMm, double? SymbolOffsetMm, long? PlanViewId);
    private static double Mm(double x) => JsonDefaults.InternalToMm(x);
    private static Point XY(XYZ p) => new(Mm(p.X), Mm(p.Y));
    private static BridgeException Invalid() => new("invalid_completeness_options", "Invalid or excessive native completeness options.");
    private static Point[] Ring(JsonElement ring)
    {
        if (ring.ValueKind != JsonValueKind.Array || ring.GetArrayLength() is < 3 or > 6000) throw Invalid();
        var points = ring.EnumerateArray().Select(p =>
            new Point(JsonDefaults.Double(p, "xMm") ?? throw Invalid(), JsonDefaults.Double(p, "yMm") ?? throw Invalid())).ToArray();
        return points[0] == points[^1] ? points[..^1] : points;
    }
    private static Polygon[] Profiles(JsonElement options, string key)
    {
        if (!options.TryGetProperty(key, out var shapes)) return [];
        if (shapes.ValueKind != JsonValueKind.Array || shapes.GetArrayLength() > 512) throw Invalid();
        var result = new List<Polygon>();
        foreach (var shape in shapes.EnumerateArray())
        {
            if (key == "exclusions" && (JsonDefaults.String(shape, "kind") is not ("pilotis" or "courtyard" or "stairs" or "shaft") ||
                JsonDefaults.String(shape, "basis")?.Trim().Length is not (>= 10 and <= 512))) throw Invalid();
            var outer = Ring(JsonDefaults.Get(shape, "outer"));
            if (shape.TryGetProperty("holes", out _)) throw Invalid(); // Use basis-backed exclusions.
            result.Add(new(outer));
        }
        return result.ToArray();
    }

    internal static object Run(Document doc, JsonElement parameters)
    {
        var options = JsonDefaults.ObjectOrEmpty(parameters, "completenessOptions");
        if (JsonDefaults.Has(parameters, "completenessOptions") &&
            JsonDefaults.Get(parameters, "completenessOptions").ValueKind != JsonValueKind.Object) throw Invalid();
        double Get(string key, double fallback) => options.TryGetProperty(key, out _) ? JsonDefaults.Double(options, key) ?? throw Invalid() : fallback;
        var threshold = Get("floorCoverageThreshold", .90);
        var tolerance = Get("offsetToleranceMm", 2);
        var digest = JsonDefaults.String(options, "scopeDigest");
        long? first = JsonDefaults.Int64(options, "firstFloorLevelId");
        if (threshold is <= 0 or > 1 || tolerance is < 0 or > 20 ||
            (options.TryGetProperty("scopeDigest", out _) && (string.IsNullOrWhiteSpace(digest) || digest.Length > 256)) ||
            (options.TryGetProperty("firstFloorLevelId", out _) && first is null or <= 0)) throw Invalid();
        var footprint = Profiles(options, "footprint");
        var exclusions = Profiles(options, "exclusions");
        var issues = new List<Issue>();
        var floors = new List<Surface>(); var roofs = new List<Surface>();
        var rooms = new List<object>(); var openings = new List<OpeningRow>();
        var walls = new List<WallRow>(); var columns = new List<ColumnRow>(); var breaks = new List<WallOpening>();
        var documentIdentity = RevitCommandRouter.Identity(doc);
        var documentRevision = RevitCommandRouter.Revision(doc);
        var complete = true;
        void Incomplete(long? id, string message)
        {
            complete = false;
            issues.Add(new("NATIVE_SCOPE_INCOMPLETE", "unknown", message, ElementId: id));
        }
        var levels = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Level)).Cast<Level>()
            .Select(l => new { id = l.Id.Value, name = l.Name, elevationMm = Mm(l.ProjectElevation) }).OrderBy(l => l.id).ToArray());
        var plans = NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewPlan)).Cast<ViewPlan>()
            .Where(p => !p.IsTemplate && p.ViewType == ViewType.FloorPlan && p.GenLevel is not null)
            .GroupBy(p => p.GenLevel.Id.Value).ToDictionary(g => g.Key, g => g.OrderBy(p => p.Id.Value).First()));
        var names = levels.Where(l => Regex.IsMatch(l.name.Trim(), @"^(?:首层|一层|第?1层|1F|F1|L0?1|Level\s*0?1|Ground Floor|First Floor)$",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)).ToArray();
        if (first is null && names.Length == 1) first = names[0].id;
        if (first is null && names.Length == 0)
        {
            var atOrigin = levels.Where(l => Math.Abs(l.elevationMm) <= 1).ToArray();
            if (atOrigin.Length == 1 && Regex.IsMatch(atOrigin[0].name.Trim(), @"^标高\s*0?1$", RegexOptions.CultureInvariant))
                first = atOrigin[0].id;
        }
        var ground = levels.FirstOrDefault(l => l.id == first);
        if (ground is null) issues.Add(new("FLOOR_LEVEL_UNVERIFIED", "unknown", "Supply an unambiguous first-floor level ID."));

        var categories = new[] { BuiltInCategory.OST_Walls, BuiltInCategory.OST_StructuralColumns, BuiltInCategory.OST_Columns,
            BuiltInCategory.OST_Doors, BuiltInCategory.OST_Windows, BuiltInCategory.OST_Floors, BuiltInCategory.OST_Roofs, BuiltInCategory.OST_Rooms };
        const int maxElements = 12000;
        Element[] elements;
        using (var catFilter = new ElementMulticategoryFilter(categories))
        using (var elementCollector = new FilteredElementCollector(doc))
        {
            elements = elementCollector.WherePasses(catFilter)
                .WhereElementIsNotElementType().Take(maxElements + 1).ToArray();
        }
        if (elements.Length > maxElements) Incomplete(null, "Native read exceeded the element budget.");
        var timer = System.Diagnostics.Stopwatch.StartNew();
        int edges = 0;
        foreach (var e in elements.Take(maxElements))
        {
            try
            {
                if (timer.ElapsedMilliseconds > 15000)
                {
                    Incomplete(e.Id.Value, "Native read time budget exceeded.");
                    break;
                }
                var id = e.Id.Value;
                var levelId = e.LevelId.Value;
                var category = (BuiltInCategory)(e.Category?.Id.Value ?? 0);
                switch (e)
                {
                    case Room room:
                        var pos = (room.Location as LocationPoint)?.Point;
                        var areaM2 = JsonDefaults.SquareMeters(room.Area);
                        rooms.Add(new { id, levelId, name = room.get_Parameter(BuiltInParameter.ROOM_NAME)?.AsString() ?? room.Name,
                            number = room.Number, closed = pos != null && areaM2 > 0 && room.GetBoundarySegments(new SpatialElementBoundaryOptions())?.Count > 0,
                            areaM2, xMm = pos == null ? (double?)null : Mm(pos.X), yMm = pos == null ? (double?)null : Mm(pos.Y) });
                        break;
                    case Wall wall:
                        walls.Add(ReadWall(wall));
                        break;
                    case HostObject h when e is Floor or RoofBase:
                        var surface = ReadSurface(h);
                        edges += surface.Polygons.Sum(p => p.Outer.Length + (p.Holes?.Sum(r => r.Length) ?? 0));
                        if (edges > 50000) throw new InvalidOperationException("Profile budget");
                        (e is Floor ? floors : roofs).Add(surface);
                        break;
                    case FamilyInstance fi when category is BuiltInCategory.OST_Doors or BuiltInCategory.OST_Windows:
                        var row = ReadOpening(fi, category == BuiltInCategory.OST_Doors ? "door" : "window",
                            plans.GetValueOrDefault(levelId), breaks);
                        openings.Add(row);
                        issues.AddRange(CheckFrame(id, row.HostId, row.XMm is double x && row.YMm is double y ? new Point(x, y) : null,
                            row.FrameOffsetMm, row.SymbolOffsetMm, tolerance));
                        break;
                    case FamilyInstance c when category is BuiltInCategory.OST_StructuralColumns or BuiltInCategory.OST_Columns:
                        var bb = c.get_BoundingBox(null) ?? throw new InvalidOperationException();
                        var column = ReadColumn(c, levelId, bb);
                        columns.Add(column);
                        if (!column.GeometryVerified)
                        {
                            complete = false;
                            issues.Add(new("COLUMN_GEOMETRY_UNVERIFIED", "unknown",
                                "Column cannot be partitioned into verified orthogonal native solids.", ElementId: id,
                                Bounds: new(column.MinXMm, column.MinYMm, column.MaxXMm, column.MaxYMm)));
                        }
                        break;
                    default:
                        Incomplete(id, "Unsupported native element in the audited categories.");
                        break;
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                Incomplete(e.Id.Value, $"Unable to establish native {e.GetType().Name} geometry ({ex.GetType().Name}).");
            }
            if (edges > 50000) break;
        }
        var contacts = Array.Empty<WallVerticalContact>();
        var sideContacts=Array.Empty<WallSideContactRules.Proof>();
        VerticalContactBatch.Receipt? contactBatch = null;
        try
        {
            var endpointIssues = CheckWallEndpoints(walls, columns, breaks);
            if (complete)
            {
                var sideTargets=endpointIssues.Where(i=>i.Code=="WALL_ISOLATED" && i.ElementId.HasValue)
                    .Select(i=>i.ElementId!.Value).ToHashSet();
                var manifest = VerticalContactBatch.Build(documentIdentity,documentRevision,digest,walls,sideTargets);
                var token = JsonDefaults.String(options,"wallContactBatchToken");
                var offset = JsonDefaults.Int64(options,"wallContactBatchOffset") ?? 0;
                if (offset < 0 || offset > int.MaxValue || (token is null && offset != 0)) throw Invalid();
                var state=token is null
                    ? ContactBatches.Start(documentIdentity,documentRevision,manifest)
                    : ContactBatches.Find(documentIdentity);
                if(state is null)
                {
                    Incomplete(null, "Wall continuation session missing, expired or at capacity; restart from batch zero.");
                }
                else
                {
                    token??=state.Token;
                    var wallById=walls.ToDictionary(w=>w.Id);
                    contactBatch=state.Check(documentIdentity,documentRevision,manifest,token,(int)offset,
                        p=>p.Kind=="side"?MeasureSideWallContact(doc,p,wallById[p.LowerId],wallById[p.UpperId]):
                            MeasureVerticalWallContact(doc,p,wallById[p.LowerId],wallById[p.UpperId]),
                        ()=>timer.ElapsedMilliseconds>15000);
                    contacts=contactBatch.Contacts;
                    sideContacts=contactBatch.SideContacts;
                    if (!contactBatch.Complete) Incomplete(null, "Wall continuation proof incomplete: "+contactBatch.Status);
                }
            }
            else Incomplete(null,"Wall continuation proof requires a complete native snapshot.");
            issues.AddRange(ResolveWallContacts(walls, endpointIssues, contacts, sideContacts));
        }
        catch (ArgumentException) { Incomplete(null, "Wall topology incomplete or pair budget exceeded."); }
        var footprintSource = "declared";
        if (footprint.Length == 0)
        {
            // A multi-face projected void can lie between distinct facets (not inside an
            // individual loop). Do not infer exemptions for those gaps from roof geometry.
            footprint = roofs.Count > 0 && roofs.All(r => r.Polygons.Length == 1)
                ? roofs.Select(r => new Polygon(r.Polygons[0].Outer)).ToArray() : [];
            footprintSource = footprint.Length == 0 ? "unknown" : "roofProjection";
        }
        CoverageResult? coverage = null;
        if (footprint.Length == 0)
            issues.Add(new("FLOOR_FOOTPRINT_UNVERIFIED", "unknown", "No projection; supply the expected footprint."));
        else if (ground != null)
        {
            try
            {
                var built = floors.Where(f => f.LevelId == first && f.Structural == false &&
                    Math.Abs(f.TopZMm - ground.elevationMm) <= 500).SelectMany(f => f.Polygons).ToArray();
                coverage = Coverage(footprint, built, exclusions, threshold);
                if (CoverageIssue(coverage, ground.id) is Issue issue) issues.Add(issue);
            }
            catch (ArgumentException) { issues.Add(new("FLOOR_GEOMETRY_UNVERIFIED", "unknown", "Invalid, empty or excessive geometry for net coverage.")); }
        }
        var snapshot = NativeReadSnapshot.Freeze(new { documentIdentity, documentRevision, scopeDigest = digest, coordinateFrame = "revit-internal-mm",
            complete, verified = complete && issues.All(i => i.Severity != "unknown"), levels, rooms, openings, roofs, floors, walls,
            columns, issues, coverage, verticalWallContinuations = contacts, wallSideContinuations=sideContacts, wallContactBatch = contactBatch,
            planSampling = "one-representative-floor-plan-per-level-not-all-views", firstFloorLevelId = ground?.id, footprintSource, exclusions = JsonDefaults.Get(options, "exclusions").ValueKind == JsonValueKind.Array
                ? (JsonElement?)JsonDefaults.Get(options, "exclusions") : null, offsetToleranceMm = tolerance });
        if (System.Text.Encoding.UTF8.GetByteCount(snapshot.GetRawText()) <= 8 * 1024 * 1024) return snapshot;
        return new { documentIdentity, documentRevision, scopeDigest = digest, coordinateFrame = "revit-internal-mm",
            complete = false, verified = false, issues = new[] { new Issue("NATIVE_SCOPE_INCOMPLETE", "unknown", "Native read exceeds 8 MiB.") } };
    }

    // The element box can include controls or geometry removed by a join. Only the
    // native solid may establish occupied space. Keep an unproven box for triage.
    private static ColumnRow ReadColumn(FamilyInstance c, long levelId, BoundingBoxXYZ bb)
    {
        var unknown = new ColumnRow(c.Id.Value, levelId, Mm(bb.Min.X), Mm(bb.Min.Y),
            Mm(bb.Max.X), Mm(bb.Max.Y), Mm(bb.Min.Z), Mm(bb.Max.Z), GeometryVerified:false);
        try
        {
            using var opts = new Options { DetailLevel = ViewDetailLevel.Fine };
            using var geometry = c.get_Geometry(opts);
            if (geometry is null) return unknown;
            ColumnCell[]? cells = null;
            foreach (var (item, transform) in Walk(geometry, Transform.Identity))
            {
                if (item is Mesh) return unknown;
                if (item is not Solid solid || solid.Faces.Size == 0) continue;
                if (cells is not null || solid.Faces.Size > 128 || solid.Edges.Size > 1024) return unknown;
                var faces = new List<PlanarFaceEvidence>();
                foreach (Face face in solid.Faces)
                {
                    if (face is not PlanarFace plane) return unknown;
                    faces.Add(ReadFace(plane, transform));
                }
                cells = ColumnCells(faces, solid.Volume * 304.8 * 304.8 * 304.8);
            }
            if (cells is null || cells.Any(cell => cell.MinXMm < unknown.MinXMm-.1 || cell.MinYMm < unknown.MinYMm-.1 ||
                cell.MaxXMm > unknown.MaxXMm+.1 || cell.MaxYMm > unknown.MaxYMm+.1 ||
                cell.BaseZMm < unknown.BaseZMm-.1 || cell.TopZMm > unknown.TopZMm+.1)) return unknown;
            return new(c.Id.Value, levelId, cells.Min(x=>x.MinXMm),cells.Min(x=>x.MinYMm),
                cells.Max(x=>x.MaxXMm),cells.Max(x=>x.MaxYMm),cells.Min(x=>x.BaseZMm),cells.Max(x=>x.TopZMm),
                GeometryVerified:true,Cells:cells.Length>1?cells:null);
        }
        catch (Exception ex) when (ex is not (OperationCanceledException or OutOfMemoryException))
        {
            return unknown;
        }
    }

    private static Surface ReadSurface(HostObject e)
    {
        var bb = e.get_BoundingBox(null) ?? throw new InvalidOperationException();
        if (e is RoofBase)
        {
            var (faceProjection, readMethod) = ReadRoofProjection(e);
            return new(e.Id.Value, e.LevelId.Value, Mm(bb.Min.X), Mm(bb.Min.Y), Mm(bb.Max.X), Mm(bb.Max.Y),
                Mm(bb.Min.Z), Mm(bb.Max.Z), faceProjection.Sloped, null, faceProjection.Facets.Select(f => f.Polygon).ToArray(),
                faceProjection.MinimumTopZMm, faceProjection.MaximumTopZMm, "native-planar-top-facets", faceProjection.Facets, readMethod);
        }
        var polygons = new List<Polygon>();
        var sloped = false;
        foreach (var reference in HostObjectUtils.GetTopFaces(e))
        {
            if (e.GetGeometryObjectFromReference(reference) is not PlanarFace face || face.FaceNormal.Z <= 1e-6)
                throw new InvalidOperationException();
            sloped |= face.FaceNormal.Z < .999999;
            var loops = face.GetEdgesAsCurveLoops().Select(loop => loop.Select(c =>
                c is Line { IsBound: true } ? XY(c.GetEndPoint(0)) : throw new InvalidOperationException()).ToArray())
                .OrderByDescending(r => Math.Abs(SignedArea(r))).ToArray();
            if (loops.Length == 0) throw new InvalidOperationException();
            var net = Math.Abs(SignedArea(loops[0])) - loops.Skip(1).Sum(r => Math.Abs(SignedArea(r)));
            if (Math.Abs(net - face.Area * 304.8 * 304.8 * face.FaceNormal.Z) > Math.Max(1, net * 1e-6))
                throw new InvalidOperationException();
            polygons.Add(new(loops[0], loops.Skip(1).ToArray()));
        }
        if (polygons.Count == 0) throw new InvalidOperationException();
        bool? structural = e is Floor ? (e.get_Parameter(BuiltInParameter.FLOOR_PARAM_IS_STRUCTURAL)?.AsInteger()
            ?? throw new InvalidOperationException()) != 0 : null;
        return new(e.Id.Value, e.LevelId.Value, Mm(bb.Min.X), Mm(bb.Min.Y), Mm(bb.Max.X), Mm(bb.Max.Y),
            Mm(bb.Min.Z), Mm(bb.Max.Z), sloped, structural, polygons.ToArray());
    }

    private static Point3 PointMillimeters(XYZ point) => new(Mm(point.X), Mm(point.Y), Mm(point.Z));

    private static PlanarFaceEvidence ReadFace(PlanarFace face, Transform transform, bool upsideDown = false)
    {
        // GeometryInstance transforms in this audit are rigid. A scaling transform may
        // otherwise make the native Face.Area incomparable with transformed vertices.
        if (new[] { transform.BasisX, transform.BasisY, transform.BasisZ }.Any(v => Math.Abs(v.GetLength() - 1) > 1e-8))
            throw new InvalidOperationException("Non-rigid face transform.");
        var normal = transform.OfVector(face.FaceNormal).Normalize();
        if (upsideDown) normal = -normal;
        var rings = face.GetEdgesAsCurveLoops().Select(loop =>
        {
            var segments = loop.Select(curve =>
            {
                if (curve is not Line { IsBound: true } line)
                    throw new InvalidOperationException("A nonlinear top edge cannot be projected as an exact polygon.");
                return (Start: transform.OfPoint(line.GetEndPoint(0)), End: transform.OfPoint(line.GetEndPoint(1)));
            }).ToArray();
            if (segments.Length < 3 || segments.Where((s, i) =>
                Mm(s.End.DistanceTo(segments[(i + 1) % segments.Length].Start)) > .01).Any())
                throw new InvalidOperationException("Native face loop is not closed.");
            return segments.Select(s => PointMillimeters(s.Start)).ToArray();
        }).ToArray();
        return new(rings, new(normal.X, normal.Y, normal.Z), face.Area * 304.8 * 304.8);
    }

    internal static (RoofProjection Projection, string ReadMethod) ReadRoofProjection(HostObject roof)
    {
        try
        {
            var native = HostObjectUtils.GetTopFaces(roof).Select(r =>
                roof.GetGeometryObjectFromReference(r) is PlanarFace face
                    ? ReadFace(face, Transform.Identity) : throw new InvalidOperationException("Not a planar roof face.")).ToArray();
            return (ProjectRoofTop(native), "native-top-face-references");
        }
        catch (Exception ex) when (roof is FootPrintRoof && ex is not (OperationCanceledException or OutOfMemoryException))
        {
            // The native reference path is authoritative. For a footprint roof it can
            // fail on joined/modified facets; independent closed, planar solid faces
            // may still prove a disjoint projection. Never infer geometry from bounding boxes.
            using var roofOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
            using var geo = roof.get_Geometry(roofOpts)
                ?? throw new InvalidOperationException("No native roof geometry.");
            var top = new List<PlanarFaceEvidence>();
            var faceBudget = 0;
            foreach (var (item, transform) in Walk(geo, Transform.Identity))
            {
                if (item is Mesh) throw new InvalidOperationException("Roof solid projection cannot include mesh approximations.");
                if (item is not Solid solid || solid.Faces.Size == 0) continue;
                if (solid.Volume <= 1e-10) throw new InvalidOperationException("Roof faces have no proven solid volume.");
                foreach (var surface in solid.Faces.Cast<Face>())
                {
                    if (++faceBudget > 512 || surface is not PlanarFace face)
                        throw new InvalidOperationException("Nonplanar or excessive roof solid faces.");
                    if (transform.OfVector(face.FaceNormal).Normalize().Z <= 1e-6) continue;
                    top.Add(ReadFace(face, transform));
                }
            }
            return (ProjectRoofTop(top), "native-footprint-roof-solid-faces");
        }
    }

    private static VerticalContactBatch.Row MeasureSideWallContact(Document doc,VerticalContactBatch.Pair pair,WallRow host,WallRow branch)
    {
        try
        {
            var c=WallSideContactRules.Get(host,branch);
            if(c is null||doc.GetElement(new ElementId(host.Id)) is not Wall h||
                doc.GetElement(new ElementId(branch.Id)) is not Wall b)return new(pair,"unknown",null);
            if(!WallSideContactRules.CompatiblePhase(h.DesignOption?.Id.Value,h.CreatedPhaseId.Value,h.DemolishedPhaseId.Value,
                b.DesignOption?.Id.Value,b.CreatedPhaseId.Value,b.DemolishedPhaseId.Value))return new(pair,"noncontact",null);
            (Polygon[] Polygons,double[] Offsets) Faces(Wall wall,bool outward)
            {
                using var opts=new Options{DetailLevel=ViewDetailLevel.Fine};
                using var geometry=wall.get_Geometry(opts)??throw new InvalidOperationException();
                List<Polygon> polys=[];List<double> offsets=[];
                foreach(var (item,xf) in Walk(geometry,Transform.Identity))
                {
                    if(item is Mesh)throw new InvalidOperationException("Mesh cannot prove side face contact.");
                    if(item is not Solid solid||solid.Faces.Size==0||solid.Volume<=1e-10)continue;
                    foreach(var surface in solid.Faces.OfType<PlanarFace>())
                    {
                        var n=xf.OfVector(surface.FaceNormal).Normalize();
                        var dot=n.X*c.Outward.XMm+n.Y*c.Outward.YMm;
                        if(Math.Abs(dot-(outward?1:-1))>1e-8||Math.Abs(n.Z)>1e-8)continue;
                        double Plane(Point p)=>(p-c.PlaneOrigin).Dot(c.Outward);
                        var distance=Plane(XY(xf.OfPoint(surface.Origin)));
                        if(Math.Abs(distance)>.100001)continue;
                        var read=ReadFace(surface,xf);
                        if(read.Rings.SelectMany(r=>r).Any(p=>Math.Abs(Plane(p.XY)-distance)>1e-5))
                            throw new InvalidOperationException("Non coplanar side-face vertices.");
                        var rings=read.Rings.Select(r=>r.Select(p=>new Point((p.XY-c.PlaneOrigin).Dot(c.Tangent),p.ZMm)).ToArray())
                            .OrderByDescending(r=>Math.Abs(SignedArea(r))).ToArray();
                        var area=Math.Abs(SignedArea(rings[0]))-rings.Skip(1).Sum(r=>Math.Abs(SignedArea(r)));
                        if(Math.Abs(area-read.NativeAreaMm2)>Math.Max(1,area*1e-6))
                            throw new InvalidOperationException("Side face projection area mismatch.");
                        polys.Add(new(rings[0],rings.Skip(1).ToArray()));offsets.Add(distance);
                        if(polys.Count>128)throw new InvalidOperationException("Side face budget.");
                    }
                }
                return (polys.ToArray(),offsets.ToArray());
            }
            var a=Faces(h,true);var z=Faces(b,false);
            if(a.Polygons.Length==0||z.Polygons.Length==0)return new(pair,"unknown",null);
            // Candidate envelope allows numerical preselection; actual opposed planes must coincide.
            if(a.Offsets.Max()-a.Offsets.Min()>1e-5||z.Offsets.Max()-z.Offsets.Min()>1e-5)
                return new(pair,"unknown",null);
            if(!WallSideContactRules.PlanesCoincident(a.Offsets,z.Offsets))return new(pair,"noncontact",null);
            var proof=WallSideContactRules.Prove(c,a.Polygons,z.Polygons);
            return proof is null?new(pair,"noncontact",null):new(pair,"contact",null,proof);
        }
        catch(Exception ex)when(ex is not (OperationCanceledException or OutOfMemoryException))
        {return new(pair,"unknown",null);}
    }


    private static VerticalContactBatch.Row MeasureVerticalWallContact(Document doc, VerticalContactBatch.Pair pair,WallRow lower,WallRow upper)
    {
        try
        {
            if(doc.GetElement(new ElementId(lower.Id)) is not Wall lo||doc.GetElement(new ElementId(upper.Id)) is not Wall hi)
                return new(pair,"unknown",null);
            if(lo.DesignOption?.Id != hi.DesignOption?.Id || lo.CreatedPhaseId != hi.CreatedPhaseId || lo.DemolishedPhaseId != hi.DemolishedPhaseId)
                return new(pair,"noncontact",null);
                    Polygon[] Faces(Wall wall, bool upward, double planeMm)
                    {
                        using var wallOpts = new Options { DetailLevel = ViewDetailLevel.Fine };
                        using var geometry = wall.get_Geometry(wallOpts);
                        if (geometry is null) throw new InvalidOperationException();
                        var faces = new List<PlanarFaceEvidence>();
                        foreach (var (item, xf) in Walk(geometry, Transform.Identity))
                        {
                            if (item is not Solid solid || solid.Faces.Size == 0 || solid.Volume <= 1e-10) continue;
                            foreach (var face in solid.Faces.OfType<PlanarFace>())
                            {
                                var normalZ = xf.OfVector(face.FaceNormal).Normalize().Z;
                                if (Math.Abs(normalZ - (upward ? 1 : -1)) > 1e-8 ||
                                    Math.Abs(Mm(xf.OfPoint(face.Origin).Z) - planeMm) > .0500001) continue;
                                var profile = ReadFace(face, xf, !upward);
                                if (profile.Rings.SelectMany(r => r).Any(p => Math.Abs(p.ZMm - planeMm) > .0500001)) continue;
                                faces.Add(profile);
                                if (faces.Count > 128) throw new InvalidOperationException();
                            }
                        }
                        return faces.Count == 0 ? [] : ProjectRoofTop(faces).Facets.Select(f => f.Polygon).ToArray();
                    }
                    // Both physical faces must be within half tolerance of the same seam.
                    var seamMm = (lower.TopZMm + upper.BaseZMm) / 2;
                    var a=Faces(lo,true,seamMm);var b=Faces(hi,false,seamMm);
                    if(a.Length==0||b.Length==0)return new(pair,"unknown",null);
                    var proof=ProveVerticalWallContact(lower,upper,a,b);
                    return proof is null ? new(pair,"noncontact",null) : new(pair,"contact",proof with {ContactZMm=seamMm});
                }
        catch(Exception ex) when(ex is not (OperationCanceledException or OutOfMemoryException))
        { return new(pair,"unknown",null); }
    }

    // Read the two actual parallel side planes rather than assuming a location reference is the wall centre.
    private static (XYZ Origin, XYZ Normal, XYZ Tangent) PlaneOf(Wall wall)
    {
        if (wall.Location is not LocationCurve { Curve: Line { IsBound: true } line } ||
            Math.Abs(line.Direction.Z) > 1e-8 || wall.CrossSection != WallCrossSection.Vertical) throw new InvalidOperationException();
        var p = line.GetEndPoint(0); var normal = wall.Orientation.Normalize();
        double Side(ShellLayerType side)
        {
            var offsets = HostObjectUtils.GetSideFaces(wall, side).Select(r =>
                wall.GetGeometryObjectFromReference(r) is PlanarFace face && Math.Abs(face.FaceNormal.DotProduct(normal)) > .999999
                    ? (face.Origin - p).DotProduct(normal) : throw new InvalidOperationException()).ToArray();
            if (offsets.Length == 0 || Mm(offsets.Max() - offsets.Min()) > .1) throw new InvalidOperationException();
            return offsets[0];
        }
        var a = Side(ShellLayerType.Exterior); var b = Side(ShellLayerType.Interior);
        if (Math.Abs(Mm(Math.Abs(a - b) - wall.Width)) > .5) throw new InvalidOperationException();
        return (p + normal * ((a + b) / 2), normal, line.Direction.Normalize());
    }

    private static WallRow ReadWall(Wall wall)
    {
        var bb = wall.get_BoundingBox(null) ?? throw new InvalidOperationException();
        var (p, _, dir) = PlaneOf(wall);
        var q = p + dir * ((LocationCurve)wall.Location).Curve.Length;
        return new(wall.Id.Value, wall.LevelId.Value, Mm(p.X), Mm(p.Y), Mm(q.X), Mm(q.Y),
            Mm(wall.Width), Mm(bb.Min.Z), Mm(bb.Max.Z));
    }

    private static IEnumerable<(GeometryObject Item, Transform Transform)> Walk(GeometryElement geometry, Transform xf, int depth = 0)
    {
        if (depth > 12) throw new InvalidOperationException();
        foreach (var item in geometry)
            if (item is GeometryInstance gi)
            {
                foreach (var child in Walk(gi.GetSymbolGeometry(), xf.Multiply(gi.Transform), depth + 1)) yield return child;
            }
            else yield return (item, xf);
    }

    // Reject ambiguous family geometry rather than treating the insertion point, a knob or
    // a door's swing arc as proof of jamb centring. The plane is measured independently in each view.
    private static double? FrameOffset(FamilyInstance fi, XYZ center, XYZ tangent, XYZ normal, double width,
        double wallWidth, ViewPlan? view)
    {
        using var opts = view is null ? new Options { DetailLevel = ViewDetailLevel.Fine } : new Options { View = view };
        using var geometry = fi.get_Geometry(opts);
        if (geometry is null || width <= 0) return null;
        var left = new List<double>(); var right = new List<double>();
        var plan = new List<PlanMark>();
        double Along(XYZ p) => Mm((p - center).DotProduct(tangent));
        double Offset(XYZ p) => Mm((p - center).DotProduct(normal));
        Point3 Local(XYZ p) => new(Along(p), Offset(p), Mm(p.Z));
        foreach (var (item, xf) in Walk(geometry, Transform.Identity))
        {
            if (view is not null && item is Line { IsBound: true } l)
            {
                if (plan.Count >= 2048) return null;
                var tagged = fi.Document.GetElement(l.GraphicsStyleId) is GraphicsStyle gs &&
                    gs.GraphicsStyleCategory?.Name == ParametricFamilyGeneratorRules.WindowPlanEvidence;
                plan.Add(new(Local(xf.OfPoint(l.GetEndPoint(0))), Local(xf.OfPoint(l.GetEndPoint(1))), tagged));
            }
            if (view is not null || item is not Solid solid || solid.Edges.Size == 0 || solid.Volume <= 1e-10) continue;
            var pts = solid.Edges.Cast<Edge>().SelectMany(edge => edge.Tessellate()).Select(xf.OfPoint).ToArray();
            if (pts.Length == 0 || Mm(pts.Max(p => p.Z) - pts.Min(p => p.Z)) < 100) continue;
            var lo = pts.Min(Along); var hi = pts.Max(Along);
            var mid = (pts.Min(Offset) + pts.Max(Offset)) / 2;
            if (hi - lo <= Math.Min(200, width * .30) && Math.Abs(Math.Abs((lo + hi) / 2) - width / 2) <= Math.Min(120, width * .15))
                ((lo + hi) < 0 ? left : right).Add(mid);
            else if (lo <= -.4 * width && hi >= .4 * width &&
                fi.Document.GetElement(solid.GraphicsStyleId) is GraphicsStyle style &&
                Regex.IsMatch(style.Name, "frame|jamb|门框|窗框", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
            {
                left.Add(mid); right.Add(mid);
            }
        }
        if (view is not null) return PlanJambOffset(plan,width,wallWidth);
        if (left.Count == 0 || right.Count == 0) return null;
        var offsets = left.Concat(right).ToArray();
        return offsets.Max() - offsets.Min() <= .5 ? offsets.Average() : null;
    }

    private static OpeningRow ReadOpening(FamilyInstance fi, string kind, ViewPlan? plan, List<WallOpening> openings)
    {
        var p = (fi.Location as LocationPoint)?.Point;
        double? frame = null, symbol = null;
        if (fi.Host is Wall wall && p != null)
        {
            try
            {
                var (origin, normal, tangent) = PlaneOf(wall);
                var center = origin + tangent * (p - origin).DotProduct(tangent);
                var width = ArchitecturalGeometryAuditRules.ResolveOpeningWidthMm(
                    Mm(fi.get_Parameter(BuiltInParameter.FAMILY_WIDTH_PARAM)?.AsDouble() ?? 0),
                    Mm(fi.Symbol.get_Parameter(BuiltInParameter.FAMILY_WIDTH_PARAM)?.AsDouble() ?? 0));
                if (width is double w && w > 0)
                {
                    if (wall.FindInserts(true, true, true, true).Contains(fi.Id))
                        openings.Add(new(fi.Id.Value, wall.Id.Value, XY(center - tangent * (w / 609.6)), XY(center + tangent * (w / 609.6))));
                    frame = FrameOffset(fi, center, tangent, normal, w, Mm(wall.Width), null);
                    if (plan != null) symbol = FrameOffset(fi, center, tangent, normal, w, Mm(wall.Width), plan);
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // The caller reports a separate unknown for every missing frame / plan observation.
            }
        }
        return new(fi.Id.Value, fi.Host?.Id.Value, fi.LevelId.Value, kind, fi.Symbol.FamilyName, fi.Symbol.Name,
            fi.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString(), fi.Symbol.get_Parameter(BuiltInParameter.ALL_MODEL_TYPE_MARK)?.AsString(),
            p == null ? null : Mm(p.X), p == null ? null : Mm(p.Y), frame, symbol, plan?.Id.Value);
    }
}
