using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static class ConfigurePipeTypeService
{
    private const RoutingPreferenceRuleGroupType SegmentRules = RoutingPreferenceRuleGroupType.Segments;
    private static BridgeException Invalid(string message) => new("invalid_pipe_type_config", message);
    private static BridgeException Mismatch(string message) => new("pipe_type_readback_mismatch", message);
    internal sealed record SizeRow(double Nominal, double Inner, double Outer, bool Sizing, bool SizeLists);
    internal sealed record SegmentState(long Id, string Name, long MaterialId, long ScheduleTypeId, SizeRow[] Sizes);
    internal sealed record CriterionState(string Kind, double? Minimum, double? Maximum);
    internal sealed record RuleState(long PartId, string Description, CriterionState[] Criteria);
    internal sealed record RuleSet(RoutingPreferenceRuleGroupType Group, RuleState[] Rules);
    internal sealed record ReadbackBinding(long PipeTypeId, SegmentState Target, SegmentState? Source, RuleSet[] Expected);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> check)
    {
        var input = ConfigurePipeTypeRules.Parse(op);
        var target = check(input.PipeTypeId);
        if ((target is null && input.PipeTypeId.ValueKind == JsonValueKind.Number) || (target is not null && target is not PipeType))
            throw Invalid("pipeTypeId is not a native PipeType.");
        _ = Resolve(doc, input);
    }

    private static PipeSegment[] Segments(Document doc) =>
        new FilteredElementCollector(doc).OfClass(typeof(PipeSegment)).Cast<PipeSegment>().ToArray();

    private static PipeSegment Resolve(Document doc, ConfigurePipeTypeInput input)
    {
        if (input.SegmentId is { } id)
            return doc.GetElement(new ElementId(id)) as PipeSegment ?? throw Invalid("segmentId is not an existing PipeSegment.");
        if (input.SegmentName is { } name)
        {
            var matches = Segments(doc).Where(s => string.Equals(s.Name, name, StringComparison.Ordinal)).Take(2).ToArray();
            if (matches.Length != 1) throw Invalid("segmentName must identify exactly one project PipeSegment; use an explicit segmentId for ambiguous names.");
            return matches[0];
        }
        var source = doc.GetElement(new ElementId(input.SourceSegmentId!.Value)) as PipeSegment ??
            throw Invalid("sourceSegmentId is not an existing PipeSegment.");
        if (doc.GetElement(new ElementId(input.MaterialId!.Value)) is not Material ||
            doc.GetElement(new ElementId(input.ScheduleTypeId!.Value)) is not PipeScheduleType)
            throw Invalid("Clone materialId/scheduleTypeId must identify an existing Material/PipeScheduleType.");
        if (Segments(doc).Any(s => s.MaterialId.Value == input.MaterialId && s.ScheduleTypeId.Value == input.ScheduleTypeId
            || string.Equals(s.Name, input.NewSegmentName, StringComparison.Ordinal)))
            throw Invalid("Clone would conflict with an existing segment name or the native unique material/schedule pair; use segmentId explicitly to reuse an existing segment.");
        if (ReadSizes(source).Length == 0) throw Invalid("Source PipeSegment has no dimension rows.");
        return source;
    }
    private static SizeRow[] ReadSizes(PipeSegment segment)
    {
        var result = new List<SizeRow>();
        foreach (var size in segment.GetSizes())
        {
            using (size)
                result.Add(new(size.NominalDiameter, size.InnerDiameter, size.OuterDiameter, size.UsedInSizing, size.UsedInSizeLists));
        }
        return result.OrderBy(s => s.Nominal).ToArray();
    }
    private static SegmentState ReadSegment(PipeSegment segment) =>
        new(segment.Id.Value, segment.Name, segment.MaterialId.Value, segment.ScheduleTypeId.Value, ReadSizes(segment));

    private static RuleSet[] ReadRules(PipeType type)
    {
        using var manager = type.RoutingPreferenceManager;
        return Enum.GetValues<RoutingPreferenceRuleGroupType>().Where(g => g != RoutingPreferenceRuleGroupType.Undefined).Select(group =>
        {
            var rules = Enumerable.Range(0, manager.GetNumberOfRules(group)).Select(i =>
            {
                using var rule = manager.GetRule(group, i);
                var criteria = Enumerable.Range(0, rule.NumberOfCriteria).Select(c =>
                {
                    using var criterion = rule.GetCriterion(c);
                    return Criterion(criterion);
                }).ToArray();
                return new RuleState(rule.MEPPartId.Value, rule.Description, criteria);
            }).ToArray();
            return new RuleSet(group, rules);
        }).ToArray();
    }
    private static CriterionState Criterion(RoutingCriterionBase criterion)
    {
        if (criterion is not PrimarySizeCriterion size)
            throw Invalid("Unrecognized routing criterion; existing rules cannot be safely compared.");
        return new(nameof(PrimarySizeCriterion), size.MinimumSize, size.MaximumSize);
    }
    private static bool EqualRules(RuleState a, RuleState b) => a.PartId == b.PartId &&
        a.Description == b.Description && a.Criteria.SequenceEqual(b.Criteria);
    private static void VerifySegment(Document doc, SegmentState expected)
    {
        if (doc.GetElement(new ElementId(expected.Id)) is not PipeSegment segment)
            throw Mismatch("A reviewed PipeSegment no longer exists.");
        var actual = ReadSegment(segment);
        if (actual.Name != expected.Name || actual.MaterialId != expected.MaterialId ||
            actual.ScheduleTypeId != expected.ScheduleTypeId || !actual.Sizes.SequenceEqual(expected.Sizes))
            throw Mismatch("Pipe segment name, material/schedule, or native size table changed.");
    }

    public static void Verify(Document doc, ReadbackBinding binding)
    {
        if (doc.GetElement(new ElementId(binding.PipeTypeId)) is not PipeType pipeType)
            throw Mismatch("The configured PipeType no longer exists.");
        VerifySegment(doc, binding.Target);
        if (binding.Source is { } source) VerifySegment(doc, source);
        var actual = ReadRules(pipeType);
        if (actual.Length != binding.Expected.Length || actual.Zip(binding.Expected).Any(pair =>
            pair.First.Group != pair.Second.Group || pair.First.Rules.Length != pair.Second.Rules.Length ||
            pair.First.Rules.Zip(pair.Second.Rules).Any(r => !EqualRules(r.First, r.Second))))
            throw Mismatch("Routing-rule order/content differs from the approved default plus existing rules.");
        using var manager = pipeType.RoutingPreferenceManager;
        foreach (var size in binding.Target.Sizes)
        {
            using var conditions = new RoutingConditions(RoutingPreferenceErrorLevel.None);
            using var condition = new RoutingCondition(size.Nominal);
            conditions.AppendCondition(condition);
            if (manager.GetMEPPartId(SegmentRules, conditions).Value != binding.Target.Id)
                throw Mismatch("Native resolver did not select the reviewed default segment at a supported diameter.");
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var input = ConfigurePipeTypeRules.Parse(op);
        if (doc.GetElement(resolveId(input.PipeTypeId)) is not PipeType pipeType)
            throw Invalid("pipeTypeId is not a native PipeType.");
        var resolved = Resolve(doc, input);
        var before = ReadRules(pipeType);
        var cloned = input.SourceSegmentId.HasValue;
        SegmentState? source = null;
        SegmentState expected;
        if (cloned)
        {
            source = ReadSegment(resolved);
            var copied = source.Sizes.Select(s => new MEPSize(s.Nominal, s.Inner, s.Outer, s.Sizing, s.SizeLists)).ToArray();
            PipeSegment newSegment;
            try
            {
                newSegment = PipeSegment.Create(doc, new ElementId(input.MaterialId!.Value), new ElementId(input.ScheduleTypeId!.Value), copied);
            }
            finally
            {
                foreach (var row in copied) row.Dispose();
            }
            // Revit creates the name from material/schedule. Never rename a shared asset.
            expected = new(newSegment.Id.Value, input.NewSegmentName!, input.MaterialId!.Value, input.ScheduleTypeId!.Value, source.Sizes);
            if (!string.Equals(newSegment.Name, expected.Name, StringComparison.Ordinal))
                throw Mismatch($"Revit generated segment name '{newSegment.Name}', not requested '{expected.Name}'. Use the matching native name and re-preview.");
            VerifySegment(doc, expected);
        }
        else expected = ReadSegment(resolved);
        if (expected.Sizes.Length == 0) throw Invalid("Default PipeSegment has no dimension rows.");

        using var manager = pipeType.RoutingPreferenceManager;
        using var allSizes = PrimarySizeCriterion.All();
        var initial = before.Single(g => g.Group == SegmentRules).Rules;
        var allState = Criterion(allSizes);
        var noChange = initial.FirstOrDefault() is { } first && first.PartId == expected.Id &&
            first.Criteria.SequenceEqual(new[] { allState });
        var expectedRules = before;
        if (!noChange)
        {
            using var rule = new RoutingPreferenceRule(new ElementId(expected.Id), "Reviewed default pipe segment");
            rule.AddCriterion(allSizes);
            if (initial.Length == 0) manager.AddRule(SegmentRules, rule);
            else manager.AddRule(SegmentRules, rule, 0);
            expectedRules = before.Select(g => g.Group != SegmentRules ? g :
                g with { Rules = [new(expected.Id, "Reviewed default pipe segment", [allState]), .. g.Rules] }).ToArray();
        }
        var binding = new ReadbackBinding(pipeType.Id.Value, expected, source, expectedRules);
        Verify(doc, binding);
        var materialName = (doc.GetElement(new ElementId(expected.MaterialId)) as Material)?.Name
            ?? throw Mismatch("Default PipeSegment has no readable native material.");
        return new(cloned ? [expected.Id] : [], noChange ? [] : [pipeType.Id.Value])
        {
            ReadbackBinding = binding,
            Evidence = new { pipeTypeId = pipeType.Id.Value, pipeTypeName = pipeType.Name, materialName, segmentId = expected.Id, segmentName = expected.Name,
                sourceSegmentId = source?.Id, expected.MaterialId, expected.ScheduleTypeId, sizeRowCount = expected.Sizes.Length,
                cloned, noOp = noChange, segmentPriority = 0, previousSegmentRuleCount = initial.Length,
                nativeReadbackVerified = true, scope = "PipeTypeRoutingPreferences" }
        };
    }
}

