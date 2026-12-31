namespace RevitAutoV27;

// All planar coordinates are in the model's internal frame, in millimetres.
// The area computation does not count footprints twice and never substitutes a bounding box.
internal static class CompletenessAuditRules
{
    internal readonly record struct Point(double XMm, double YMm)
    {
        public static Point operator -(Point a, Point b) => new(a.XMm - b.XMm, a.YMm - b.YMm);
        public static Point operator +(Point a, Point b) => new(a.XMm + b.XMm, a.YMm + b.YMm);
        public static Point operator *(Point a, double f) => new(a.XMm * f, a.YMm * f);
        public double Dot(Point b) => XMm * b.XMm + YMm * b.YMm;
        public double Cross(Point b) => XMm * b.YMm - YMm * b.XMm;
        public double Length() => Math.Sqrt(Dot(this));
    }
    internal sealed record Polygon(Point[] Outer, Point[][]? Holes = null);
    internal sealed record Bounds(double MinXMm, double MinYMm, double MaxXMm, double MaxYMm);
    internal sealed record Issue(string Code, string Severity, string Message, Point? Coordinates = null,
        long? ElementId = null, long? RelatedId = null, double? MeasuredMm = null, string? Endpoint = null, Bounds? Bounds = null);
    internal sealed record CoverageResult(double ExpectedM2, double CoveredM2, double Ratio, double Threshold,
        bool MeetsThreshold, IReadOnlyList<Bounds> UncoveredBounds);
    private const double Eps = 1e-6;

    private readonly record struct Segment(Point A, Point B, int Group, int PolygonIndex, int RingIndex, int Index, int Count)
    {
        public double MinX => Math.Min(A.XMm, B.XMm);
        public double MaxX => Math.Max(A.XMm, B.XMm);
        public double Y(double x) => A.YMm + (B.YMm - A.YMm) * ((x - A.XMm) / (B.XMm - A.XMm));
    }

    internal static double SignedArea(Point[] ring)
    {
        double a = 0;
        for (var i = 2; i < ring.Length; i++) a += (ring[i - 1] - ring[0]).Cross(ring[i] - ring[0]);
        return a / 2;
    }

    private static bool Contains(Point[] ring, Point p)
    {
        var inside = false;
        for (var i = 0; i < ring.Length; i++)
        {
            var a = ring[i]; var b = ring[(i + 1) % ring.Length];
            if ((a.YMm > p.YMm) != (b.YMm > p.YMm) &&
                p.XMm < a.XMm + (p.YMm - a.YMm) * (b.XMm - a.XMm) / (b.YMm - a.YMm))
                inside = !inside;
        }
        return inside;
    }

    // Sweep vertical strips. All vertices and all segment crossings are breakpoints;
    // between them the ordered boundaries are affine and midpoint integration is exact.
    internal static CoverageResult Coverage(Polygon[] expected, Polygon[] built, Polygon[] excluded, double threshold = .9)
    {
        if (!double.IsFinite(threshold) || threshold <= 0 || threshold > 1) throw new ArgumentOutOfRangeException(nameof(threshold));
        var edges = new List<Segment>();
        var xs = new SortedSet<double>();
        var areas = new[] { expected, built, excluded };
        int poly = 0;
        for (var group = 0; group < areas.Length; group++)
        foreach (var shape in areas[group])
        {
            var rings = new[] { shape.Outer }.Concat(shape.Holes ?? []).ToArray();
            for (var k = 0; k < rings.Length; k++)
            {
                var ring = rings[k];
                if (ring.Length < 3 || ring.Any(p => !(Math.Abs(p.XMm) <= 1e9 && Math.Abs(p.YMm) <= 1e9)) ||
                    Math.Abs(SignedArea(ring)) < Eps || edges.Count + ring.Length > 6000)
                    throw new ArgumentException("Invalid or excessive projection.");
                if (k != 0 && (!Contains(rings[0], ring[0]) ||
                    rings.Skip(1).Where(other => other != ring).Any(other => Contains(other, ring[0]))))
                    throw new ArgumentException("Hole outside parent or nested holes.");
                for (var i = 0; i < ring.Length; i++)
                {
                    var edge = new Segment(ring[i], ring[(i + 1) % ring.Length], group, poly, k, i, ring.Length);
                    var d = edge.B - edge.A;
                    var next = ring[(i + 2) % ring.Length] - edge.B;
                    if (d.Length() < Eps || (Math.Abs(d.Cross(next)) < Eps && d.Dot(next) < 0))
                        throw new ArgumentException("Degenerate polygon edge.");
                    edges.Add(edge);
                    xs.Add(edge.A.XMm);
                }
            }
            poly++;
        }
        var sorted = edges.OrderBy(e => e.MinX).ToArray();
        for (var i = 0; i < sorted.Length; i++)
        {
            var a = sorted[i]; var u = a.B - a.A;
            for (var j = i + 1; j < sorted.Length && sorted[j].MinX <= a.MaxX; j++)
            {
                var b = sorted[j]; var v = b.B - b.A; var q = b.A - a.A;
                var det = u.Cross(v);
                if (a.PolygonIndex == b.PolygonIndex && a.RingIndex == b.RingIndex &&
                    (Math.Abs(a.Index - b.Index) == 1 || Math.Abs(a.Index - b.Index) == a.Count - 1)) continue;
                if (Math.Abs(det) < Eps)
                {
                    if (a.PolygonIndex == b.PolygonIndex && Math.Abs(q.Cross(u)) < Eps &&
                        Math.Max(q.Dot(u), (b.B - a.A).Dot(u)) >= 0 &&
                        Math.Min(q.Dot(u), (b.B - a.A).Dot(u)) <= u.Dot(u))
                        throw new ArgumentException("Overlapping outline edges.");
                    continue;
                }
                var t = q.Cross(v) / det; var s = q.Cross(u) / det;
                if (t is < 0 or > 1 || s is < 0 or > 1) continue;
                if (a.PolygonIndex == b.PolygonIndex) throw new ArgumentException("Self-intersecting or touching polygon.");
                xs.Add(a.A.XMm + t * u.XMm);
                if ((long)xs.Count * edges.Count > 40000000) throw new ArgumentException("Projection sweep budget exceeded.");
            }
        }
        var x = xs.ToArray();
        var uncovered = new List<Bounds>();
        double denominator = 0, numerator = 0;
        for (var i = 1; i < x.Length; i++)
        {
            var left = x[i - 1]; var right = x[i]; var mid = (left + right) / 2;
            if (right - left < Eps) continue;
            var active = new int[3]; var inside = new bool[poly];
            Segment? previous = null;
            foreach (var edge in edges.Where(e => e.MinX < mid && e.MaxX > mid).OrderBy(e => e.Y(mid)))
            {
                if (previous is Segment lo && active[0] > 0 && active[2] == 0)
                {
                    var gap = edge.Y(mid) - lo.Y(mid);
                    if (gap > Eps)
                    {
                        var area = gap * (right - left);
                        denominator += area;
                        if (active[1] > 0) numerator += area;
                        else
                        {
                            if (uncovered.Count >= 10000) throw new ArgumentException("Coverage gap budget exceeded.");
                            uncovered.Add(new(left, Math.Min(lo.Y(left), lo.Y(right)), right, Math.Max(edge.Y(left), edge.Y(right))));
                        }
                    }
                }
                inside[edge.PolygonIndex] = !inside[edge.PolygonIndex];
                active[edge.Group] += inside[edge.PolygonIndex] ? 1 : -1;
                previous = edge;
            }
            if (active.Any(n => n != 0)) throw new ArgumentException("Unclosed projected ring.");
        }
        if (denominator < Eps) throw new ArgumentException("No usable reference projection.");
        var ratio = numerator / denominator;
        return new(denominator / 1e6, numerator / 1e6, ratio, threshold, ratio + 1e-12 >= threshold, uncovered);
    }

    internal static Issue? CoverageIssue(CoverageResult result, long levelId)
    {
        if (result.MeetsThreshold) return null;
        var bounds = result.UncoveredBounds[0];
        return new("FLOOR_COVERAGE_LOW", "P0", "First-floor net coverage below threshold; see coverage.uncoveredBounds.",
            new((bounds.MinXMm + bounds.MaxXMm) / 2, (bounds.MinYMm + bounds.MaxYMm) / 2), levelId, Bounds: bounds);
    }

    internal static IEnumerable<Issue> CheckFrame(long id, long? host, Point? at, double? frameMm, double? symbolMm, double tolerance = 2)
    {
        if (!double.IsFinite(tolerance) || tolerance < 0 || tolerance > 20) throw new ArgumentOutOfRangeException(nameof(tolerance));
        foreach (var (dimension, value) in new[] { ("3D", frameMm), ("2D", symbolMm) })
        {
            if (host is null or <= 0 || !value.HasValue || !double.IsFinite(value.Value))
                yield return new(dimension == "3D" ? "OPENING_FRAME_UNVERIFIED" : "OPENING_SYMBOL_UNVERIFIED", "unknown",
                    $"No unique host and {dimension} frame reference.", at, id, host);
            else if (Math.Abs(value.Value) > tolerance + Eps)
                yield return new("OPENING_OFFSET_" + dimension, "P0", $"{dimension} frame off host mid-plane.",
                    at, id, host, value.Value);
        }
    }

    internal readonly record struct Point3(double XMm, double YMm, double ZMm)
    {
        internal Point XY => new(XMm, YMm);
        internal bool Finite => double.IsFinite(XMm) && double.IsFinite(YMm) && double.IsFinite(ZMm);
        internal double Dot(Point3 other) => XMm * other.XMm + YMm * other.YMm + ZMm * other.ZMm;
        internal double Length() => Math.Sqrt(Dot(this));
        public static Point3 operator -(Point3 a, Point3 b) => new(a.XMm - b.XMm, a.YMm - b.YMm, a.ZMm - b.ZMm);
    }
    internal sealed record PlanarFaceEvidence(Point3[][] Rings, Point3 Normal, double NativeAreaMm2);
    // Points in the local wall frame: X along the wall, Y normal to its physical
    // mid-plane, Z vertical. Generated window marks run ALONG the two jambs.
    internal sealed record PlanMark(Point3 Start, Point3 End, bool Tagged);
    internal static double? PlanJambOffset(IReadOnlyList<PlanMark> lines, double widthMm, double wallWidthMm)
    {
        if (!double.IsFinite(widthMm) || widthMm <= 0 || !double.IsFinite(wallWidthMm) ||
            wallWidthMm <= 0 || lines.Count is 0 or > 2048) return null;
        var tagged = lines.Where(l => l.Tagged).ToArray();
        if (tagged.Length is not (0 or 2)) return null;
        var left = false;
        var right = false;
        var offsets = new List<double>();
        foreach (var line in tagged.Length == 2 ? tagged : lines)
        {
            var a = line.Start;
            var b = line.End;
            if (!a.Finite || !b.Finite) return null;
            if (Math.Abs(a.ZMm - b.ZMm) > .5) continue;
            var lo = Math.Min(a.XMm, b.XMm);
            var hi = Math.Max(a.XMm, b.XMm);
            var depth = Math.Abs(a.YMm - b.YMm);
            if (line.Tagged)
            {
                if (depth > .5 || hi - lo < 2 || hi - lo >= widthMm / 2) return null;
                if (Math.Abs(lo + widthMm / 2) <= 2 && hi < 0) left = true;
                else if (Math.Abs(hi - widthMm / 2) <= 2 && lo > 0) right = true;
                else return null;
                offsets.Add(a.YMm);
                offsets.Add(b.YMm);
            }
            else
            {
                // A leaf drawn open at 90 degrees is also transverse to its wall,
                // but a stroke longer than the host depth is not jamb evidence.
                if (hi - lo > .5 || depth < 10 || depth > Math.Min(wallWidthMm + 2, widthMm / 2) ||
                    Math.Abs(Math.Abs((lo + hi) / 2) - widthMm / 2) > Math.Min(120, widthMm * .15)) continue;
                if (lo < 0) left = true; else right = true;
                offsets.Add((a.YMm + b.YMm) / 2);
            }
        }
        return left && right && offsets.Max() - offsets.Min() <= .5 ? offsets.Average() : null;
    }

    internal sealed record ColumnCell(double MinXMm, double MinYMm, double MaxXMm,
        double MaxYMm, double BaseZMm, double TopZMm);

    // A joined rectangular column can have a stepped end or a notch. In an
    // orthogonal solid the occupied Z intervals are constant inside each XY cell
    // cut by the horizontal face vertices. Check every cap area and total volume.
    internal static ColumnCell[] ColumnCells(IReadOnlyList<PlanarFaceEvidence> faces, double solidVolumeMm3)
    {
        if (faces.Count is < 6 or > 128 || !double.IsFinite(solidVolumeMm3) || solidVolumeMm3 <= 0)
            throw new ArgumentException("No bounded positive solid.");
        var caps = new List<(double Z, bool Top, Point[][] Loops, double Area)>();
        var vertices = 0;
        foreach (var face in faces)
        {
            var n = face.Normal;
            if (!n.Finite || Math.Abs(n.Length() - 1) > 1e-8 ||
                new[] { n.XMm, n.YMm, n.ZMm }.Count(x => Math.Abs(x) > 1e-8) != 1 ||
                !double.IsFinite(face.NativeAreaMm2) || face.NativeAreaMm2 <= 0 ||
                face.Rings.Length == 0 || face.Rings[0].Length == 0)
                throw new ArgumentException("Non-orthogonal or degenerate column face.");
            var origin = face.Rings[0][0];
            foreach (var ring in face.Rings)
            {
                if (ring.Length < 4 || (vertices += ring.Length) > 2048)
                    throw new ArgumentException("Invalid or excessive column loop.");
                for (int i = 0; i < ring.Length; i++)
                {
                    var a = ring[i]; var delta = ring[(i+1) % ring.Length] - a;
                    if (!a.Finite || Math.Abs(n.Dot(a - origin)) > Eps ||
                        new[] { delta.XMm, delta.YMm, delta.ZMm }.Count(x => Math.Abs(x) > Eps) != 1)
                        throw new ArgumentException("Oblique or nonplanar column edge.");
                }
            }
            if (Math.Abs(n.ZMm) > .5)
                caps.Add((origin.ZMm, n.ZMm > 0, face.Rings.Select(r=>r.Select(p=>p.XY).ToArray()).ToArray(), face.NativeAreaMm2));
        }
        caps.Sort((a,b) => a.Z.CompareTo(b.Z));
        var points = caps.SelectMany(c => c.Loops).SelectMany(loop => loop).ToArray();
        static double[] Cuts(IEnumerable<double> values)
        {
            var cuts = new List<double>();
            foreach (var value in values.Order())
                if (cuts.Count == 0 || value - cuts[^1] > Eps) cuts.Add(value);
            return cuts.ToArray();
        }
        var xs = Cuts(points.Select(p=>p.XMm));
        var ys = Cuts(points.Select(p=>p.YMm));
        if (xs.Length < 2 || ys.Length < 2 || (long)xs.Length * ys.Length * points.Length > 500000)
            throw new ArgumentException("Column section is missing or exceeds the partition budget.");
        var areas = new double[caps.Count];
        var cells = new List<ColumnCell>();
        double volume = 0;
        for (int i = 1; i < xs.Length; i++)
        for (int j = 1; j < ys.Length; j++)
        {
            var sample = new Point((xs[i-1]+xs[i])/2, (ys[j-1]+ys[j])/2);
            var area = (xs[i]-xs[i-1])*(ys[j]-ys[j-1]);
            double? bottom = null;
            for (int k = 0; k < caps.Count; k++)
            {
                var cap = caps[k];
                if (cap.Loops.Count(loop=>Contains(loop,sample)) % 2 == 0) continue;
                areas[k] += area;
                if (cap.Top != bottom.HasValue) throw new ArgumentException("Unpaired column faces.");
                if (!cap.Top) { bottom = cap.Z; continue; }
                if (cap.Z - bottom!.Value <= Eps || cells.Count >= 128)
                    throw new ArgumentException("Invalid or excessive column intervals.");
                cells.Add(new(xs[i-1],ys[j-1],xs[i],ys[j],bottom.Value,cap.Z));
                volume += area*(cap.Z-bottom.Value);
                bottom = null;
            }
            if (bottom.HasValue) throw new ArgumentException("Missing upper column face.");
        }
        if (cells.Count == 0 || caps.Where((c,i)=>Math.Abs(c.Area-areas[i]) > Math.Max(.01,c.Area*1e-6)).Any() ||
            !double.IsFinite(volume) || Math.Abs(volume-solidVolumeMm3) > Math.Max(1,solidVolumeMm3*1e-6))
            throw new ArgumentException("Column cells disagree with native areas or volume.");
        return cells.ToArray();
    }
    internal sealed record RoofFacet(Polygon Polygon, double MinZMm, double MaxZMm, double PlanarAreaM2,
        double ProjectedAreaM2, Point3[] Outer3dMm, Point3[][] Holes3dMm, double[] UnitNormal);
    internal sealed record RoofProjection(RoofFacet[] Facets, double MinimumTopZMm, double MaximumTopZMm, bool Sloped);

    // Native loop order is arbitrary. Group exact linear outlines by containment, preserving holes.
    internal static RoofProjection ProjectRoofTop(IReadOnlyList<PlanarFaceEvidence> source)
    {
        if (source.Count is < 1 or > 128) throw new ArgumentException("Missing or excessive native top faces.");
        var facets = new List<RoofFacet>();
        int edgeCount = 0;
        var sloped = false;
        foreach (var f in source)
        {
            var normal = f.Normal;
            if (!normal.Finite || Math.Abs(normal.Length() - 1) > 1e-8 || normal.ZMm <= 1e-6 ||
                !double.IsFinite(f.NativeAreaMm2) || f.NativeAreaMm2 <= 0 || f.Rings.Length == 0)
                throw new ArgumentException("Unusable native top plane.");
            if (f.Rings.Any(r => r.Length < 3) || (edgeCount += f.Rings.Sum(r => r.Length)) > 6000)
                throw new ArgumentException("Missing or excessive native top face edges.");
            var origin = f.Rings[0][0];
            if (f.Rings.SelectMany(r => r).Any(p => !p.Finite || Math.Abs((p - origin).Dot(normal)) > .05))
                throw new ArgumentException("Non-planar top face loop.");
            var rings = f.Rings.Select(r => r.Select(v => v.XY).ToArray()).ToArray();
            var ringAreas = rings.Select(r => Math.Abs(SignedArea(r))).ToArray();
            if (ringAreas.Any(a => !double.IsFinite(a) || a < Eps))
                throw new ArgumentException("Degenerate top face loop.");
            var parents = rings.Select((r, i) => Enumerable.Range(0, rings.Length)
                .Where(j => ringAreas[j] > ringAreas[i] && Contains(rings[j], r[0]))
                .OrderBy(j => ringAreas[j]).DefaultIfEmpty(-1).First()).ToArray();
            int Depth(int i)
            {
                int depth = 0;
                while ((i = parents[i]) >= 0) depth++;
                return depth;
            }
            var partArea = 0d;
            for (var j = 0; j < rings.Length; j++)
            {
                if (Depth(j) % 2 != 0) continue;
                var children = Enumerable.Range(0, rings.Length).Where(k => parents[k] == j).ToArray();
                var area = ringAreas[j] - children.Sum(k => ringAreas[k]);
                if (area <= Eps) throw new ArgumentException("Invalid top-face opening.");
                var holes3d = children.Select(k => f.Rings[k]).ToArray();
                var vertices = f.Rings[j].Concat(holes3d.SelectMany(r => r)).ToArray();
                facets.Add(new(new(rings[j], children.Select(k => rings[k]).ToArray()), vertices.Min(v => v.ZMm),
                    vertices.Max(v => v.ZMm), area / normal.ZMm / 1e6, area / 1e6, f.Rings[j], holes3d,
                    [normal.XMm, normal.YMm, normal.ZMm]));
                partArea += area;
            }
            var expected = f.NativeAreaMm2 * normal.ZMm;
            if (Math.Abs(partArea - expected) > Math.Max(1, expected * 1e-6))
                throw new ArgumentException("Projected loops do not reconcile with native face area.");
            sloped |= normal.ZMm < .999999;
        }
        if (facets.Count == 0) throw new ArgumentException("No valid top facets.");
        var projected = facets.Select(f => f.Polygon).ToArray();
        var union = Coverage(projected, projected, []);
        if (Math.Abs(facets.Sum(f => f.ProjectedAreaM2) - union.ExpectedM2) > .000001)
            throw new ArgumentException("Overlapping top faces do not establish one confirmed roof projection.");
        return new(facets.ToArray(), facets.Min(f => f.MinZMm), facets.Max(f => f.MaxZMm), sloped);
    }

    internal sealed record WallRow(long Id, long LevelId, double StartXMm, double StartYMm, double EndXMm,
        double EndYMm, double ThicknessMm, double BaseZMm, double TopZMm);
    internal sealed record ColumnRow(long Id, long LevelId, double MinXMm, double MinYMm, double MaxXMm,
        double MaxYMm, double BaseZMm, double TopZMm, bool GeometryVerified = true, ColumnCell[]? Cells = null);
    internal sealed record WallOpening(long Id, long HostId, Point Start, Point End);
    internal sealed record WallVerticalContact(long LowerWallId, long UpperWallId, double ContactZMm,
        double ContactAreaM2, string Basis = "native-opposed-horizontal-solid-faces");
    private sealed record Target(long Id, Point[] Corners, double Low, double High, Point? Axis, bool Verified = true);

    private const double StackToleranceMm = .1;
    internal static Polygon WallFootprint(WallRow wall)
    {
        var a = new Point(wall.StartXMm, wall.StartYMm);
        var b = new Point(wall.EndXMm, wall.EndYMm);
        var d = b - a;
        var len = d.Length();
        if (!(len > Eps && wall.ThicknessMm > 0)) throw new ArgumentException("Invalid wall stack geometry.");
        var n = new Point(-d.YMm, d.XMm) * (wall.ThicknessMm / 2 / len);
        return new([a + n, b + n, b - n, a - n]);
    }

    internal static bool VerticallyCoaxial(WallRow lower, WallRow upper)
    {
        if (lower.Id == upper.Id || lower.LevelId != upper.LevelId ||
            !(lower.TopZMm > lower.BaseZMm && upper.TopZMm > upper.BaseZMm) ||
            Math.Abs(lower.TopZMm - upper.BaseZMm) > StackToleranceMm + Eps ||
            Math.Abs(lower.ThicknessMm - upper.ThicknessMm) > StackToleranceMm + Eps) return false;
        var a = new Point(lower.StartXMm, lower.StartYMm);
        var b = new Point(lower.EndXMm, lower.EndYMm);
        var p = new Point(upper.StartXMm, upper.StartYMm) - a;
        var q = new Point(upper.EndXMm, upper.EndYMm) - a;
        var len = (b - a).Length();
        if (!(len > Eps) || !((q - p).Length() > Eps)) return false;
        var axis = (b - a) * (1 / len);
        return Math.Abs(axis.Cross(p)) <= StackToleranceMm + Eps &&
               Math.Abs(axis.Cross(q)) <= StackToleranceMm + Eps &&
               Math.Min(axis.Dot(p), axis.Dot(q)) <= StackToleranceMm + Eps &&
               Math.Max(axis.Dot(p), axis.Dot(q)) >= len - StackToleranceMm - Eps;
    }

    internal static WallVerticalContact? ProveVerticalWallContact(WallRow lower, WallRow upper,
        Polygon[] lowerTopFaces, Polygon[] upperBottomFaces)
    {
        if (!VerticallyCoaxial(lower, upper) || lowerTopFaces.Length == 0 || upperBottomFaces.Length == 0) return null;
        var footprint = WallFootprint(lower);
        var below = Coverage([footprint], lowerTopFaces, []);
        var above = Coverage([footprint], upperBottomFaces, []);
        if (below.ExpectedM2 - below.CoveredM2 > .000001 || above.ExpectedM2 - above.CoveredM2 > .000001)
            return null;
        return new(lower.Id, upper.Id, lower.TopZMm, Math.Min(below.CoveredM2, above.CoveredM2));
    }

    // Clip the target's oriented rectangle to the outgoing wall strip. The nearest longitudinal
    // coordinate is the physical face gap, rather than a centre-to-centre or Euclidean distance.
    private static double Gap(Point[] corners, Point origin, Point dir, double halfWidth)
    {
        var min = double.PositiveInfinity; var max = double.NegativeInfinity;
        void Include(double d) { min = Math.Min(min, d); max = Math.Max(max, d); }
        for (int i = 0; i < corners.Length; i++)
        {
            var a = corners[i] - origin; var b = corners[(i + 1) % corners.Length] - origin;
            var y = dir.Cross(a); var dy = dir.Cross(b - a);
            if (Math.Abs(y) <= halfWidth + Eps) Include(a.Dot(dir));
            if (Math.Abs(dy) <= Eps) continue;
            for (int sign = -1; sign <= 1; sign += 2)
            {
                var t = (sign * halfWidth - y) / dy;
                if (t is >= 0 and <= 1) Include((a + (b - a) * t).Dot(dir));
            }
        }
        return max >= -2 ? Math.Max(min, 0) : double.PositiveInfinity;
    }

    // Broad phase only. Never use a bounding box as a contact or aperture proof.
    private readonly record struct TargetBox(double X0, double Y0, double Z0, double X1, double Y1, double Z1)
    {
        public static TargetBox FromPoints(Point[] p, double lo, double hi)
        {
            var b = new TargetBox(p.Min(x => x.XMm), p.Min(x => x.YMm), lo, p.Max(x => x.XMm), p.Max(x => x.YMm), hi);
            if (new[]{b.X0,b.Y0,b.Z0,b.X1,b.Y1,b.Z1}.Any(x => !double.IsFinite(x)) || lo > hi ||
                p.Any(x => !double.IsFinite(x.XMm) || !double.IsFinite(x.YMm)))
                throw new ArgumentException("Invalid topology bounds.");
            return b;
        }
        public TargetBox Union(TargetBox b) => new(Math.Min(X0,b.X0),Math.Min(Y0,b.Y0),Math.Min(Z0,b.Z0),
            Math.Max(X1,b.X1),Math.Max(Y1,b.Y1),Math.Max(Z1,b.Z1));
        public bool Intersects(TargetBox b) => X0 <= b.X1 && b.X0 <= X1 && Y0 <= b.Y1 && b.Y0 <= Y1 && Z0 <= b.Z1 && b.Z0 <= Z1;
        public double Center(int axis) => axis == 0 ? X0/2+X1/2 : axis == 1 ? Y0/2+Y1/2 : Z0/2+Z1/2;
    }

    private sealed class TargetIndex
    {
        private sealed record Entry(int Index, TargetBox Box);
        private sealed record Node(TargetBox Box, Entry[]? Entries, Node? Left, Node? Right);
        private readonly Node? root;
        private long work;
        internal void Charge()
        {
            if (++work > 12000000) throw new ArgumentException("Topology pair budget exceeded.");
        }
        internal TargetIndex(IEnumerable<TargetBox> boxes)
        {
            var entries = boxes.Select((box,i) => new Entry(i, box)).ToArray();
            root = entries.Length == 0 ? null : Build(entries);
        }
        private static Node Build(Entry[] a)
        {
            var b = a.Select(x => x.Box).Aggregate((x,y) => x.Union(y));
            if (a.Length <= 8) return new(b,a,null,null);
            var spans = new[]{b.X1-b.X0,b.Y1-b.Y0,b.Z1-b.Z0};
            var axis = Array.IndexOf(spans,spans.Max());
            Array.Sort(a,(x,y) => x.Box.Center(axis).CompareTo(y.Box.Center(axis)));
            var mid = a.Length/2;
            return new(b,null,Build(a[..mid]),Build(a[mid..]));
        }
        internal IEnumerable<int> Query(Point origin, Point dir, double halfWidth, double low, double high)
        {
            // Conservative padding only shrinks the set of rejected pairs, never relaxes narrow-phase tolerances.
            var pad = Math.Max(1e-3, Math.Max(Math.Abs(origin.XMm),Math.Abs(origin.YMm))*1e-12);
            var n = new Point(-dir.YMm,dir.XMm)*(halfWidth+pad);
            var a = origin-dir*(2+pad); var b = origin+dir*(ArchitecturalGeometryAuditRules.MaxWallColumnGapMm+pad);
            return Query(TargetBox.FromPoints([a+n,a-n,b+n,b-n],low,high));
        }
        internal IEnumerable<int> Query(TargetBox box)
        {
            var found = new List<int>();
            void Visit(Node? node)
            {
                if (node is null) return;
                Charge();
                if (!node.Box.Intersects(box)) return;
                if (node.Entries is not null)
                    foreach (var e in node.Entries) { Charge(); if (e.Box.Intersects(box)) found.Add(e.Index); }
                else { Visit(node.Left); Visit(node.Right); }
            }
            Visit(root);
            found.Sort(); // original traversal order is part of tie-breaking
            return found;
        }
    }


    internal static IEnumerable<(WallRow Lower, WallRow Upper)> VerticalCandidates(IReadOnlyList<WallRow> walls)
    {
        // Index each upper axis at its base Z. No level or region partition: both ends
        // of an extended or reversed upper axis can lie outside the lower wall.
        var index = new TargetIndex(walls.Select(w => TargetBox.FromPoints(
            [new(w.StartXMm,w.StartYMm), new(w.EndXMm,w.EndYMm)], w.BaseZMm, w.BaseZMm)));
        const double zPad = StackToleranceMm + Eps;
        // The exact test permits both axial and lateral error. Their sum bounds
        // either world-coordinate error, including at oblique axis angles.
        const double xyPad = 2 * zPad;
        foreach (var lower in walls)
        {
            var box = new TargetBox(Math.Min(lower.StartXMm,lower.EndXMm) - xyPad,
                Math.Min(lower.StartYMm,lower.EndYMm) - xyPad, lower.TopZMm - zPad,
                Math.Max(lower.StartXMm,lower.EndXMm) + xyPad,
                Math.Max(lower.StartYMm,lower.EndYMm) + xyPad, lower.TopZMm + zPad);
            foreach (var i in index.Query(box))
            {
                index.Charge();
                if (VerticallyCoaxial(lower, walls[i])) yield return (lower, walls[i]);
            }
        }
    }

    internal static IEnumerable<Issue> CheckWalls(IReadOnlyList<WallRow> walls, IReadOnlyList<ColumnRow> columns,
        IReadOnlyList<WallOpening> openings, IReadOnlyList<WallVerticalContact>? verticalContacts = null,
        IReadOnlyList<WallSideContactRules.Proof>? sideContacts = null) =>
        ResolveWallContacts(walls, CheckWallEndpoints(walls, columns, openings), verticalContacts, sideContacts);

    // Native contact evidence can clear isolation only. Retain every endpoint diagnostic
    // from the same full pass that selected the native side-contact targets.
    internal static IEnumerable<Issue> ResolveWallContacts(IReadOnlyList<WallRow> walls, IReadOnlyList<Issue> endpoints,
        IReadOnlyList<WallVerticalContact>? verticalContacts, IReadOnlyList<WallSideContactRules.Proof>? sideContacts)
    {
        var byId = walls.ToDictionary(w => w.Id);
        var continued = (verticalContacts ?? []).Where(v =>
            byId.TryGetValue(v.LowerWallId, out var lower) && byId.TryGetValue(v.UpperWallId, out var upper) &&
            VerticallyCoaxial(lower, upper) && Math.Abs(v.ContactZMm - lower.TopZMm) <= StackToleranceMm + Eps &&
            Math.Abs(v.ContactAreaM2 - Math.Abs(SignedArea(WallFootprint(lower).Outer)) / 1e6) <= .000001)
            .Select(v => v.LowerWallId).ToHashSet();
        var sideways=(sideContacts ?? []).Where(p=>byId.TryGetValue(p.HostId,out var h)&&byId.TryGetValue(p.BranchId,out var b)&&WallSideContactRules.Verify(h,b,p)).Select(p=>p.HostId).ToHashSet();
        return endpoints.Where(i => i.Code != "WALL_ISOLATED" || i.ElementId is not long id ||
            (!continued.Contains(id) && !sideways.Contains(id)));
    }

    internal static IReadOnlyList<Issue> CheckWallEndpoints(IReadOnlyList<WallRow> walls,
        IReadOnlyList<ColumnRow> columns, IReadOnlyList<WallOpening> openings, bool exhaustiveForTests = false)
    {
        var issues = new List<Issue>();
        var wallIds = walls.Select(w => w.Id).ToHashSet();
        if (wallIds.Count != walls.Count) throw new ArgumentException("Duplicate wall.");
        var targets = new List<Target>();
        foreach (var w in walls)
        {
            var a = new Point(w.StartXMm, w.StartYMm); var b = new Point(w.EndXMm, w.EndYMm);
            var len = (b - a).Length();
            if (!(len > Eps && w.ThicknessMm > 0 && w.TopZMm > w.BaseZMm)) throw new ArgumentException("Invalid wall.");
            var axis = (b - a) * (1 / len);
            var n = new Point(-axis.YMm, axis.XMm) * (w.ThicknessMm / 2);
            targets.Add(new(w.Id, [a + n, b + n, b - n, a - n], w.BaseZMm, w.TopZMm, axis));
        }
        foreach (var c in columns)
        {
            var cells = c.Cells ?? [new ColumnCell(c.MinXMm,c.MinYMm,c.MaxXMm,c.MaxYMm,c.BaseZMm,c.TopZMm)];
            if (cells.Length == 0) throw new ArgumentException("Column has no target geometry.");
            foreach (var cell in cells)
                targets.Add(new(c.Id, [new(cell.MinXMm,cell.MinYMm), new(cell.MaxXMm,cell.MinYMm),
                    new(cell.MaxXMm,cell.MaxYMm), new(cell.MinXMm,cell.MaxYMm)],
                    cell.BaseZMm, cell.TopZMm, null, c.GeometryVerified));
        }

        var index = new TargetIndex(targets.Select(t => TargetBox.FromPoints(t.Corners, t.Low, t.High)));
        var byHost = openings.ToLookup(o => o.HostId);
        foreach (var w in walls)
        {
            var a = new Point(w.StartXMm, w.StartYMm); var b = new Point(w.EndXMm, w.EndYMm);
            var axis = (b - a) * (1 / (b - a).Length());
            int touches = 0;
            bool uncertainSupport = false;
            foreach (var (endpoint, p, dir) in new[] { ("start",a,axis * -1), ("end",b,axis) })
            {
                var best = double.PositiveInfinity; long? targetId = null; bool joined = false;
                long? uncertainColumn = null;
                double uncertainDistance = double.PositiveInfinity;
                var candidates = exhaustiveForTests ? Enumerable.Range(0, targets.Count) :
                    index.Query(p,dir,w.ThicknessMm/2,w.BaseZMm,w.TopZMm);
                foreach (var targetIndex in candidates)
                {
                    index.Charge();
                    var target = targets[targetIndex];
                    if (target.Id == w.Id || Math.Min(target.High, w.TopZMm) - Math.Max(target.Low, w.BaseZMm) <= 2) continue;
                    var gap = Gap(target.Corners, p, dir, w.ThicknessMm / 2);
                    if (!target.Verified)
                    {
                        if (gap <= ArchitecturalGeometryAuditRules.MaxWallColumnGapMm + Eps && gap < uncertainDistance)
                        {
                            uncertainColumn = target.Id;
                            uncertainDistance = gap;
                        }
                        continue;
                    }
                    // Neighbouring parallel finish layers are not end supports.
                    if (target.Axis is Point t && Math.Abs(t.Dot(dir)) > .999 &&
                        Math.Abs(dir.Cross(target.Corners[0] - p) + dir.Cross(target.Corners[3] - p)) >= w.ThicknessMm - Eps)
                        continue;
                    if (gap <= 2) { joined = true; break; }
                    if (target.Axis is Point u && Math.Abs(u.Dot(dir)) > .01) continue;
                    if (gap >= ArchitecturalGeometryAuditRules.MinWallColumnGapMm - Eps &&
                        gap <= ArchitecturalGeometryAuditRules.MaxWallColumnGapMm + Eps && gap < best)
                    { best = gap; targetId = target.Id; }
                }
                if (joined) { touches++; continue; }
                if (uncertainColumn.HasValue && uncertainDistance < best)
                {
                    uncertainSupport = true;
                    issues.Add(new("WALL_SUPPORT_UNVERIFIED", "unknown", "Column envelope alone cannot establish wall support.",
                        p, w.Id, uncertainColumn, Endpoint: endpoint));
                    continue;
                }

                // Only a verified opening on this host that spans the exact axial break explains it.
                // An aperture anywhere else on the wall, or a door count, never dismisses this endpoint.
                if (targetId.HasValue && byHost[w.Id].Any(o =>
                {
                    index.Charge();
                    if (o.Id <= 0 || o.HostId != w.Id) return false;
                    var s = o.Start - p; var e = o.End - p;
                    return Math.Abs(dir.Cross(s)) <= 2 && Math.Abs(dir.Cross(e)) <= 2 &&
                           Math.Min(s.Dot(dir), e.Dot(dir)) <= 2 && Math.Max(s.Dot(dir), e.Dot(dir)) >= best - 2;
                })) { touches++; continue; }
                if (targetId.HasValue)
                    issues.Add(new("WALL_END_GAP", "P0", "Unjoined endpoint facing a column or transverse wall.",
                        p, w.Id, targetId, best, endpoint));
            }
            if (touches == 0 && !uncertainSupport)
                issues.Add(new("WALL_ISOLATED", "P0", "Neither endpoint touches a wall or column; no coaxial native upper-face continuation was established.", (a + b) * .5, w.Id));
            // Account even for walls with no candidates, two supports, or no reported issues.
            if (!wallIds.Remove(w.Id)) throw new ArgumentException("Unexpected wall audit target.");
        }
        if (wallIds.Count != 0) throw new ArgumentException("Incomplete wall endpoint coverage.");
        return issues;
    }
}
