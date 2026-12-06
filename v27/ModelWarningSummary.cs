namespace RevitAutoV27;

// Modified from bimwright/rvt-mcp's GetModelWarningsSummaryHandler grouping
// and ranked examples, commit 52974e51e4ee026339fda9e9d9777a3c4a367c7b.
// Apache-2.0; see THIRD_PARTY_NOTICES.md.
internal static class ModelWarningSummary
{
    internal const int MaxGroups = 30, MaxExamplesPerGroup = 3, MaxIdsPerExample = 12;
    internal sealed record Row(Guid DefinitionId, string Severity, string Description,
        Func<IEnumerable<long>> FailingElementIds);
    internal sealed record Example(long[] FailingElementIds, bool Truncated);

    internal static object Build(IReadOnlyCollection<Row> warnings)
    {
        var grouped = warnings
            .GroupBy(w => (w.DefinitionId, w.Severity))
            .OrderByDescending(g => g.Count())
            .ThenBy(g => g.Key.DefinitionId)
            .ThenBy(g => g.Key.Severity, StringComparer.Ordinal)
            .ToArray();
        var rows = grouped.Take(MaxGroups).Select(g => new
        {
            failureDefinitionId = g.Key.DefinitionId,
            severity = g.Key.Severity,
            description = Clip(g.First().Description),
            count = g.Count(),
            examples = g.Take(MaxExamplesPerGroup).Select(w => Sample(w.FailingElementIds())).ToArray(),
            examplesTruncated = g.Count() > MaxExamplesPerGroup
        }).ToArray();
        return new { totalWarnings = warnings.Count, uniqueTypes = grouped.Length,
            returnedTypes = rows.Length, truncated = rows.Length < grouped.Length, groups = rows };
    }

    private static Example Sample(IEnumerable<long> values)
    {
        var ids = values.Take(MaxIdsPerExample + 1).ToArray();
        return new(ids.Take(MaxIdsPerExample).ToArray(), ids.Length > MaxIdsPerExample);
    }

    private static string Clip(string description)
    {
        const int max = 200;
        if (description.Length <= max) return description;
        var length = char.IsHighSurrogate(description[max - 1]) ? max - 1 : max;
        return description[..length] + "…";
    }
}
