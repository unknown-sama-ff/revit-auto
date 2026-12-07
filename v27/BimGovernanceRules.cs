using System;
using System.Collections.Generic;
using System.Linq;
using System.IO;

namespace RevitAutoV27;

internal static class BimGovernanceRules
{
    public static (int Warnings, int UnplacedViews, int ImportedCad, int LargeFamilyProxies, int HighLineCountViews)
        Penalties(int warnings, int unplaced, int imports, int families, int views)
    {
        if (new[] { warnings, unplaced, imports, families, views }.Any(x => x < 0))
            throw new ArgumentOutOfRangeException(nameof(warnings), "Negative health counters are invalid.");
        return (Math.Min(40, warnings), Math.Min(10, unplaced), Math.Min(10, imports) * 2,
            Math.Min(5, families) * 3, Math.Min(5, views) * 3);
    }

    public static bool IsSafeExportName(string name) =>
        !string.IsNullOrWhiteSpace(name) && !name.Any(c => c < 32 || "\\/:*?\"<>|".Contains(c)) &&
        !name.EndsWith('.') && !name.EndsWith(' ') &&
        !IsDeviceName(name.Split('.')[0].TrimEnd());

    private static bool IsDeviceName(string name)
    {
        var n = name.ToUpperInvariant();
        return n is "CON" or "PRN" or "AUX" or "NUL" or "CONIN$" or "CONOUT$" ||
            (n.Length == 4 && (n.StartsWith("COM", StringComparison.Ordinal) || n.StartsWith("LPT", StringComparison.Ordinal)) &&
            "123456789¹²³".Contains(n[3]));
    }

    public static bool ExactDeletion(IEnumerable<long> approved, IEnumerable<long> observed) =>
        approved.ToHashSet().SetEquals(observed);
}
