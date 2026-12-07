using System.Text.Json;

namespace RevitAutoV27;

internal sealed record CollisionCheckInput(string DocumentIdentity, long? ExpectedRevision,
    long[] TargetElementIds, long[] ExcludeElementIds, string[] CandidateCategories,
    double ClearanceMm, double ToleranceMm, int MaxCandidates, LinkedCollisionCandidate[] LinkedCandidates, long? LinkInstanceId);
internal sealed record LinkedCollisionCandidate(long LinkInstanceId, long LinkedElementId);
internal sealed record CollisionBounds(double MinX, double MinY, double MinZ, double MaxX, double MaxY, double MaxZ)
{
    public bool Valid => new[] { MinX, MinY, MinZ, MaxX, MaxY, MaxZ }.All(double.IsFinite)
        && MinX <= MaxX && MinY <= MaxY && MinZ <= MaxZ;
    public bool Intersects(CollisionBounds other, double expansionMm = 0) => Valid && other.Valid
        && double.IsFinite(expansionMm) && expansionMm >= 0
        && MaxX + expansionMm >= other.MinX && MinX - expansionMm <= other.MaxX
        && MaxY + expansionMm >= other.MinY && MinY - expansionMm <= other.MaxY
        && MaxZ + expansionMm >= other.MinZ && MinZ - expansionMm <= other.MaxZ;
}
internal enum CollisionPairState { Collision, ClearanceCandidate, NoIntersectionAboveTolerance, Unknown }
internal static class CollisionCheckRules
{
    public const int MaxTargets = 50;
    public const int MaxExcluded = 500;
    public const int MaxCandidateLimit = 1000;
    public const int MaxSolidPairs = 10000;
    public const int MaxSolidsPerElement = 128;
    public const int MaxGeometryDepth = 16;
    public const int MaxAnalysisSeconds = 20;
    private static readonly string[] DefaultCategories = ["OST_MechanicalEquipment", "OST_PipeCurves", "OST_PipeFitting",
        "OST_DuctCurves", "OST_DuctFitting", "OST_Walls", "OST_Floors", "OST_StructuralColumns",
        "OST_StructuralFraming", "OST_StructuralFoundation", "OST_Columns", "OST_Ceilings", "OST_Roofs"];
    public static readonly string[] Categories = [.. DefaultCategories, "OST_GenericModel", "OST_StructConnections"];
    private static readonly HashSet<string> Fields = new(StringComparer.Ordinal)
        { "documentIdentity", "expectedRevision", "targetElementIds", "excludeElementIds", "candidateCategories", "clearanceMm", "toleranceMm", "maxCandidates", "linkedCandidates", "linkInstanceId" };
    private static BridgeException Invalid(string message) => new("invalid_collision_request", message);
    public static CollisionCheckInput Parse(JsonElement request)
    {
        if (request.ValueKind != JsonValueKind.Object) throw Invalid("Collision request must be an object.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var field in request.EnumerateObject())
            if (!Fields.Contains(field.Name) || !seen.Add(field.Name)) throw Invalid($"Unknown or duplicate field '{field.Name}'.");
        if (!request.TryGetProperty("documentIdentity", out var identity) || identity.ValueKind != JsonValueKind.String
            || string.IsNullOrWhiteSpace(identity.GetString()) || identity.GetString()!.Length > 200)
            throw Invalid("Read the current documentIdentity before checking collisions.");
        long? revision = null;
        if (request.TryGetProperty("expectedRevision", out var r))
        {
            if (r.ValueKind != JsonValueKind.Number || !r.TryGetInt64(out var value) || value < 0 || value > 9007199254740991) throw Invalid("expectedRevision must be a nonnegative safe integer.");
            revision = value;
        }
        var targets = Ids(request, "targetElementIds", MaxTargets, required: true);
        var exclusions = Ids(request, "excludeElementIds", MaxExcluded, required: false);
        if (targets.Intersect(exclusions).Any()) throw Invalid("A target cannot also be excluded.");
        string[] categories = [.. DefaultCategories];
        if (request.TryGetProperty("candidateCategories", out var c))
        {
            if (c.ValueKind != JsonValueKind.Array || c.GetArrayLength() > Categories.Length) throw Invalid("candidateCategories must be a bounded category array.");
            if (c.GetArrayLength() > 0)
            {
                if (c.EnumerateArray().Any(v => v.ValueKind != JsonValueKind.String)) throw Invalid("Categories must be exact OST_... strings.");
                categories = c.EnumerateArray().Select(v => v.GetString()!).ToArray();
                if (categories.Distinct().Count() != categories.Length || categories.Any(v => !Categories.Contains(v, StringComparer.Ordinal)))
                    throw Invalid("Unsupported or duplicate collision candidate category.");
            }
        }
        var clearance = Number(request, "clearanceMm", 0, 0, 10000, inclusiveMin: true);
        var tolerance = Number(request, "toleranceMm", 0.1, 0, 10, inclusiveMin: false);
        var maxCandidates = 500;
        if (request.TryGetProperty("maxCandidates", out var m))
        {
            if (m.ValueKind != JsonValueKind.Number || !m.TryGetInt32(out maxCandidates) || maxCandidates < 1 || maxCandidates > MaxCandidateLimit)
                throw Invalid($"maxCandidates must be an integer in [1,{MaxCandidateLimit}].");
        }
        var linked = new List<LinkedCollisionCandidate>();
        if (request.TryGetProperty("linkedCandidates", out var links))
        {
            if (links.ValueKind != JsonValueKind.Array || links.GetArrayLength() is < 1 or > 100)
                throw Invalid("linkedCandidates must contain 1..100 explicit reviewed link/element pairs.");
            foreach (var row in links.EnumerateArray())
            {
                if (row.ValueKind != JsonValueKind.Object || row.EnumerateObject().Count() != 2 ||
                    !row.TryGetProperty("linkInstanceId", out var link) || !row.TryGetProperty("linkedElementId", out var element) ||
                    !PositiveId(link, out var li) || !PositiveId(element, out var ei))
                    throw Invalid("Each linked collision candidate needs exactly one linkInstanceId and linkedElementId.");
                linked.Add(new(li, ei));
            }
            if (linked.Distinct().Count() != linked.Count) throw Invalid("Duplicate linked collision candidates are not allowed.");
        }
        long? linkInstanceId = null;
        if (request.TryGetProperty("linkInstanceId", out var batch))
        {
            if (!PositiveId(batch, out var batchId))
                throw Invalid("linkInstanceId must be a positive safe integer.");
            if (!request.TryGetProperty("candidateCategories", out var selected) || selected.GetArrayLength() == 0)
                throw Invalid("A linked batch requires explicit nonempty candidateCategories.");
            linkInstanceId = batchId;
        }
        return new(identity.GetString()!, revision, targets, exclusions, categories, clearance, tolerance, maxCandidates, [.. linked], linkInstanceId);
    }
    private static bool PositiveId(JsonElement value, out long id)
    {
        id = 0;
        return value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out id) && id is > 0 and <= 9007199254740991;
    }
    private static long[] Ids(JsonElement request, string name, int limit, bool required)
    {
        if (!request.TryGetProperty(name, out var ids))
        {
            if (required) throw Invalid($"{name} is required.");
            return [];
        }
        if (ids.ValueKind != JsonValueKind.Array || ids.GetArrayLength() > limit || required && ids.GetArrayLength() == 0)
            throw Invalid($"{name} must be an array of at most {limit} current element IDs.");
        var values = new List<long>();
        foreach (var id in ids.EnumerateArray())
        {
            if (id.ValueKind != JsonValueKind.Number || !id.TryGetInt64(out var value) || value < 1 || value > 9007199254740991)
                throw Invalid("Element IDs must be positive safe integers, not predicted references.");
            values.Add(value);
        }
        if (values.Distinct().Count() != values.Count) throw Invalid($"{name} contains duplicate IDs.");
        return [.. values];
    }
    private static double Number(JsonElement request, string name, double fallback, double min, double max, bool inclusiveMin)
    {
        if (!request.TryGetProperty(name, out var number)) return fallback;
        if (number.ValueKind != JsonValueKind.Number || !number.TryGetDouble(out var value) || !double.IsFinite(value)
            || (inclusiveMin ? value < min : value <= min) || value > max) throw Invalid($"{name} must be finite in {(inclusiveMin ? "[" : "(")}{min},{max}] mm.");
        return value;
    }
    // Native planar/linear solids are entirely contained in the half-spaces
    // bounding all their edge vertices. No tessellation or AABB fallback.
    internal const double ContactNumericalEpsilonMm = 1e-7;
    internal static bool SupportsContactPlane(IReadOnlyList<ClearancePoint> first,
        IReadOnlyList<ClearancePoint> second, ClearancePoint origin, ClearancePoint normal)
    {
        if (first.Count < 4 || second.Count < 4 || Math.Abs(normal.LengthSquared - 1) > 1e-10) return false;
        var a = first.Select(p => (p-origin).Dot(normal)).ToArray();
        var b = second.Select(p => (p-origin).Dot(normal)).ToArray();
        return a.Concat(b).All(double.IsFinite)
            && a.Max() <= ContactNumericalEpsilonMm && b.Min() >= -ContactNumericalEpsilonMm
            && a.Max() >= -0.1 && b.Min() <= 0.1
            && b.Min() - a.Max() <= 0.1
            && a.Min() < -ContactNumericalEpsilonMm && b.Max() > ContactNumericalEpsilonMm;
    }
    public static double VolumeThreshold(double toleranceMm) => Math.Max(1, Math.Pow(toleranceMm, 3));
    public static CollisionPairState Classify(bool geometryComplete, bool booleanComplete, double maxIntersectionMm3,
        double toleranceMm, double clearanceMm)
    {
        if (!geometryComplete || !double.IsFinite(maxIntersectionMm3) || maxIntersectionMm3 < 0)
            return CollisionPairState.Unknown;
        if (maxIntersectionMm3 > VolumeThreshold(toleranceMm)) return CollisionPairState.Collision;
        if (!booleanComplete) return CollisionPairState.Unknown;
        return clearanceMm > 0 ? CollisionPairState.ClearanceCandidate : CollisionPairState.NoIntersectionAboveTolerance;
    }
}
internal readonly record struct ClearancePoint(double X, double Y, double Z)
{
    public static ClearancePoint operator +(ClearancePoint a, ClearancePoint b) => new(a.X+b.X,a.Y+b.Y,a.Z+b.Z);
    public static ClearancePoint operator -(ClearancePoint a, ClearancePoint b) => new(a.X-b.X,a.Y-b.Y,a.Z-b.Z);
    public static ClearancePoint operator *(ClearancePoint a, double b) => new(a.X*b,a.Y*b,a.Z*b);
    public double Dot(ClearancePoint b) => X*b.X+Y*b.Y+Z*b.Z;
    public ClearancePoint Cross(ClearancePoint b) => new(Y*b.Z-Z*b.Y,Z*b.X-X*b.Z,X*b.Y-Y*b.X);
    public double LengthSquared => Dot(this);
}
internal readonly record struct ClearanceEdge(ClearancePoint Start, ClearancePoint End)
{
    public ClearancePoint Project(ClearancePoint p)
    {
        var v = End - Start;
        return v.LengthSquared == 0 ? Start : Start + v * Math.Clamp((p - Start).Dot(v) / v.LengthSquared,0,1);
    }
}
internal readonly record struct ClearanceWitness(ClearancePoint Target, ClearancePoint Candidate)
{
    public double DistanceSquared => (Target-Candidate).LengthSquared;
    public double Distance => Math.Sqrt(DistanceSquared);
}
internal static class ExactClearanceRules
{
    // A lower bound, never a published distance or witness.
    public static double BoundsLowerBound(CollisionBounds a, CollisionBounds b)
    {
        static double Gap(double a0, double a1, double b0, double b1) => Math.Max(0,Math.Max(a0-b1,b0-a1));
        var x = Gap(a.MinX,a.MaxX,b.MinX,b.MaxX);
        var y = Gap(a.MinY,a.MaxY,b.MinY,b.MaxY);
        var z = Gap(a.MinZ,a.MaxZ,b.MinZ,b.MaxZ);
        return Math.Sqrt(x*x+y*y+z*z);
    }

    public static ClearanceWitness ClosestEdges(ClearanceEdge first, ClearanceEdge second)
    {
        var min = new ClearanceWitness(first.Start, second.Project(first.Start));
        void Consider(ClearancePoint a, ClearancePoint b)
        {
            var witness = new ClearanceWitness(a,b);
            if (witness.DistanceSquared < min.DistanceSquared) min = witness;
        }
        Consider(first.End,second.Project(first.End));
        Consider(first.Project(second.Start),second.Start);
        Consider(first.Project(second.End),second.End);
        var u = first.End - first.Start;
        var v = second.End - second.Start;
        var n = u.Cross(v);
        var determinant = n.LengthSquared;
        if (determinant > 0)
        {
            var bridge = second.Start - first.Start;
            var s = bridge.Cross(v).Dot(n) / determinant;
            var t = bridge.Cross(u).Dot(n) / determinant;
            if (s is >= 0 and <= 1 && t is >= 0 and <= 1)
                Consider(first.Start+u*s,second.Start+v*t);
        }
        return min;
    }

    // The reverse triangle inequality gives the global lower bound:
    // every point in each finite cylinder is within its radius of the finite axis.
    // A radial witness certifies that bound, even for a circular tube with a bore.
    // End-rim/axial cases are not certified by this method.
    public static ClearanceWitness? TransverseCylinders(ClearanceEdge first, double firstRadius,
        ClearanceEdge second, double secondRadius)
    {
        var axes = ClosestEdges(first,second);
        var distance = axes.Distance;
        if (!double.IsFinite(distance) || !double.IsFinite(firstRadius) || !double.IsFinite(secondRadius)
            || firstRadius <= 0 || secondRadius <= 0 || distance < firstRadius+secondRadius) return null;
        var direction = (axes.Candidate-axes.Target)*(1/distance);
        static ClearancePoint? Radial(ClearancePoint direction, ClearancePoint axis)
        {
            if (!(axis.LengthSquared > 0)) return null;
            var radial = direction-axis*(direction.Dot(axis)/axis.LengthSquared);
            return radial.LengthSquared > 0 ? radial*(1/Math.Sqrt(radial.LengthSquared)) : null;
        }
        var firstNormal = Radial(direction,first.End-first.Start);
        var secondNormal = Radial(direction,second.End-second.Start);
        if (firstNormal is null || secondNormal is null) return null;
        var result = new ClearanceWitness(axes.Target+firstNormal.Value*firstRadius,axes.Candidate-secondNormal.Value*secondRadius);
        var lower = distance-firstRadius-secondRadius;
        return Math.Abs(result.Distance-lower) <= 1e-5 ? result : null;
    }

    // For disjoint (including zero-volume tangency) planar straight-edge
    // polyhedra, a global minimum exists at a vertex/face or edge/edge pair.
    public static ClearanceWitness? Measure(IReadOnlyList<ClearanceEdge> first, IReadOnlyList<ClearanceEdge> second,
        IReadOnlyList<Func<ClearancePoint,ClearancePoint?>> firstFaces, IReadOnlyList<Func<ClearancePoint,ClearancePoint?>> secondFaces,
        Action budget)
    {
        ClearanceWitness? min = null;
        void Consider(ClearanceWitness w)
        {
            if (double.IsFinite(w.DistanceSquared) && (min is null || w.DistanceSquared < min.Value.DistanceSquared)) min = w;
        }
        foreach (var edge in first)
        {
            budget();
            foreach (var other in second) Consider(ClosestEdges(edge, other));
            foreach (var face in secondFaces)
            {
                if (face(edge.Start) is { } start) Consider(new(edge.Start,start));
                if (face(edge.End) is { } end) Consider(new(edge.End,end));
            }
        }
        foreach (var edge in second)
        {
            budget();
            foreach (var face in firstFaces)
            {
                if (face(edge.Start) is { } start) Consider(new(start,edge.Start));
                if (face(edge.End) is { } end) Consider(new(end,edge.End));
            }
        }
        return min;
    }
}
