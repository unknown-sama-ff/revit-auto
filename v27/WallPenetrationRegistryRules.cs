namespace RevitAutoV27;

internal static class WallPenetrationRegistryRules
{
    internal sealed record PenetrationEntry(
        string PenetrationId,
        long HostElementId,
        long LinkInstanceId,
        long LinkedWallId,
        string WallCategory,
        bool NonLoadBearingConfirmed,
        bool HoleCut,
        bool LinkedModelModified,
        string? Note = null);

    internal sealed record CollisionPair(
        long HostElementId,
        long? LinkInstanceId,
        long CandidateElementId,
        string CandidateCategory,
        double VolumeMm3);

    internal sealed record CollisionSplitResult(
        CollisionPair[] UnregisteredHardCollisions,
        (CollisionPair Collision, PenetrationEntry Registration)[] RegisteredPenetrations);

    private static readonly HashSet<string> StructuralOrProtectedCategories = new(StringComparer.Ordinal)
    {
        "OST_StructuralColumns",
        "OST_StructuralFraming",
        "OST_StructuralFoundation",
        "OST_Floors",
        "OST_Roofs",
        "OST_Columns"
    };

    internal static PenetrationEntry ValidateEntry(PenetrationEntry entry)
    {
        if (entry is null || string.IsNullOrWhiteSpace(entry.PenetrationId) ||
            entry.HostElementId <= 0 || entry.LinkInstanceId <= 0 || entry.LinkedWallId <= 0)
            throw new BridgeException("invalid_penetration_registration",
                "Penetration registration requires a non-empty penetrationId and positive hostElementId, linkInstanceId, and linkedWallId.");

        if (!string.Equals(entry.WallCategory, "OST_Walls", StringComparison.Ordinal) ||
            StructuralOrProtectedCategories.Contains(entry.WallCategory))
            throw new BridgeException("invalid_penetration_registration",
                $"Penetration '{entry.PenetrationId}' may only register non-load-bearing OST_Walls crossings (got '{entry.WallCategory}').");

        if (!entry.NonLoadBearingConfirmed)
            throw new BridgeException("invalid_penetration_registration",
                $"Penetration '{entry.PenetrationId}' requires explicit nonLoadBearingConfirmed=true.");

        if (entry.HoleCut || entry.LinkedModelModified)
            throw new BridgeException("invalid_penetration_registration",
                $"Penetration '{entry.PenetrationId}' must preserve linked models untouched (holeCut=false, linkedModelModified=false).");

        return entry;
    }

    internal static CollisionSplitResult SplitCollisions(
        IReadOnlyList<CollisionPair> collisions,
        IReadOnlyList<PenetrationEntry> registry)
    {
        var lookup = new Dictionary<(long HostId, long LinkId, long WallId), PenetrationEntry>();
        foreach (var raw in registry ?? [])
        {
            var entry = ValidateEntry(raw);
            var key = (entry.HostElementId, entry.LinkInstanceId, entry.LinkedWallId);
            if (!lookup.TryAdd(key, entry))
                throw new BridgeException("duplicate_penetration_registration",
                    $"Duplicate penetration registration for host {entry.HostElementId} / link {entry.LinkInstanceId} / wall {entry.LinkedWallId}.");
        }

        var unregistered = new List<CollisionPair>();
        var registered = new List<(CollisionPair, PenetrationEntry)>();

        foreach (var collision in collisions ?? [])
        {
            if (collision.LinkInstanceId is long linkId &&
                string.Equals(collision.CandidateCategory, "OST_Walls", StringComparison.Ordinal) &&
                lookup.TryGetValue((collision.HostElementId, linkId, collision.CandidateElementId), out var entry))
            {
                registered.Add((collision, entry));
            }
            else
            {
                unregistered.Add(collision);
            }
        }

        return new([.. unregistered], [.. registered]);
    }
}
