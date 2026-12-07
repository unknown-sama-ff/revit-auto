namespace RevitAutoV27;

internal static class BimParameterRules
{
    internal static bool BatchAllowed(int pairs, int mappings) =>
        pairs > 0 && mappings > 0 && (long)pairs * mappings <= 1000;

    internal static bool Compatible(string sourceStorage, string targetStorage, string sourceSpec, string targetSpec) =>
        sourceStorage == targetStorage && sourceSpec == targetSpec;
}

