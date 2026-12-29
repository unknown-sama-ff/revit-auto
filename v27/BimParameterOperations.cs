using System.Text.Json;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class BimParameterOperations
{
    private sealed record Change(long SourceId, long TargetId, string SourceName, string TargetName,
        Parameter Target, object Value, object? Previous, string? Spec);
    private static BridgeException Invalid(string message) => new("invalid_parameter_table", message);
    private static string Name(JsonElement row, string key) =>
        row.GetProperty(key).GetString() is { } name && !string.IsNullOrWhiteSpace(name)
            ? name : throw Invalid($"A nonblank {key} is required.");

    private static Parameter Find(Element e, string name)
    {
        if (name.StartsWith("BIP:", StringComparison.Ordinal))
            return Enum.TryParse<BuiltInParameter>(name[4..], false, out var bip) && Enum.IsDefined(bip)
                ? e.get_Parameter(bip) ?? throw Invalid($"Element {e.Id.Value}: parameter {name} is missing.")
                : throw Invalid($"Invalid built-in parameter name {name}.");
        var matches = e.GetParameters(name).Where(p => p.Definition.Name == name).ToArray();
        if (matches.Length == 1) return matches[0];
        if (matches.Length == 0 && BilingualRevitNameMap.TryResolveBuiltInParameterName(name, out var mappedBip) &&
            Enum.TryParse<BuiltInParameter>(mappedBip, false, out var resolvedBip) && Enum.IsDefined(resolvedBip))
        {
            if (e.get_Parameter(resolvedBip) is { } fallbackParam) return fallbackParam;
        }
        throw Invalid($"Element {e.Id.Value}: parameter {name} is {(matches.Length == 0 ? "missing" : "ambiguous")}.");
    }

    private static object? Value(Parameter p) => !p.HasValue ? null : p.StorageType switch
    {
        StorageType.Double => p.AsDouble(),
        StorageType.Integer => p.AsInteger(),
        StorageType.String => p.AsString(),
        StorageType.ElementId => p.AsElementId(),
        _ => throw Invalid("Unsupported parameter storage.")
    };

    private static object? Serializable(object? value) => value is ElementId id ? id.Value : value;

    private static List<Change> Prepare(Document doc, JsonElement op)
    {
        var pairs = op.GetProperty("pairs").EnumerateArray().ToArray();
        var mappings = op.GetProperty("mappings").EnumerateArray().ToArray();
        if (!BimParameterRules.BatchAllowed(pairs.Length, mappings.Length))
            throw Invalid("Provide 1 through 1000 pair-by-mapping assignments.");
        var changes = new List<Change>();
        var targets = new HashSet<(long ElementId, long ParameterId)>();
        foreach (var pair in pairs)
        {
            if (pair.ValueKind != JsonValueKind.Object || pair.EnumerateObject().Select(p => p.Name).Distinct().Count() != pair.EnumerateObject().Count()
                || pair.EnumerateObject().Any(p => p.Name is not ("sourceElementId" or "targetElementId")))
                throw Invalid("Pair fields must be explicit sourceElementId and optional targetElementId.");
            var sourceId = pair.GetProperty("sourceElementId").GetInt64();
            var targetId = pair.TryGetProperty("targetElementId", out var targetValue) ? targetValue.GetInt64() : sourceId;
            if (sourceId <= 0 || targetId <= 0) throw Invalid("Element IDs must be positive.");
            var source = doc.GetElement(new ElementId(sourceId)) ?? throw Invalid($"Source element {sourceId} is missing.");
            var target = doc.GetElement(new ElementId(targetId)) ?? throw Invalid($"Target element {targetId} is missing.");
            foreach (var map in mappings)
            {
                if (map.ValueKind != JsonValueKind.Object || map.EnumerateObject().Count() != 2 || !map.TryGetProperty("sourceParameter", out _) || !map.TryGetProperty("targetParameter", out _))
                    throw Invalid("Each mapping requires exactly sourceParameter and targetParameter.");
                var sourceName = Name(map, "sourceParameter");
                var targetName = Name(map, "targetParameter");
                var from = Find(source, sourceName);
                var to = Find(target, targetName);
                if (to.IsReadOnly) throw Invalid($"Target element {targetId}: {targetName} is read-only.");
                if (!BimParameterRules.Compatible(from.StorageType.ToString(), to.StorageType.ToString(), from.Definition.GetDataType().TypeId, to.Definition.GetDataType().TypeId))
                    throw Invalid($"Element {sourceId}.{sourceName} and {targetId}.{targetName} have incompatible parameter types/specs.");
                if (!targets.Add((targetId, to.Id.Value))) throw Invalid($"Duplicate assignment to {targetId}.{targetName}.");
                var value = Value(from) ?? throw Invalid($"Source element {sourceId}: {sourceName} has no value.");
                if (value is double d && !double.IsFinite(d)) throw Invalid("Source number is not finite.");
                changes.Add(new Change(sourceId, targetId, sourceName, targetName, to, value, Value(to), from.Definition.GetDataType().TypeId));
            }
        }
        return changes;
    }

    private static object Receipt(Change change) => new
    {
        sourceElementId = change.SourceId, targetElementId = change.TargetId,
        sourceParameter = change.SourceName, targetParameter = change.TargetName,
        storageType = change.Target.StorageType.ToString(), spec = change.Spec,
        previousValue = Serializable(change.Previous), targetValue = Serializable(change.Value),
        written = !Equals(change.Previous, change.Value),
        numericUnit = change.Target.StorageType == StorageType.Double ? "Revit internal units (matching spec)" : null
    };

    internal static object Preview(Document doc, JsonElement op) =>
        new { changes = Prepare(doc, op).Select(Receipt).ToArray() };

    internal static OperationReceipt Apply(Document doc, JsonElement op)
    {
        var changes = Prepare(doc, op);
        foreach (var c in changes)
        {
            if (Equals(c.Previous, c.Value)) continue;
            var ok = c.Value switch
            {
                int i => c.Target.Set(i),
                double d => c.Target.Set(d),
                string s => c.Target.Set(s),
                ElementId id => c.Target.Set(id),
                _ => false
            };
            if (!ok) throw Invalid($"Native parameter write failed: {c.TargetId}.{c.TargetName}.");
        }
        doc.Regenerate();
        foreach (var c in changes)
            if (!Equals(Value(c.Target), c.Value))
                throw Invalid($"Native parameter readback differs: {c.TargetId}.{c.TargetName}.");
        return new OperationReceipt([], changes.Where(c => !Equals(c.Previous, c.Value)).Select(c => c.TargetId).Distinct().ToList())
        {
            Evidence = new { changes = changes.Select(c => new { expected = Receipt(c), actualValue = Serializable(Value(c.Target)) }).ToArray(), nativeReadbackVerified = true },
            VerifyBimReadback = () =>
            {
                foreach (var c in changes)
                    if (doc.GetElement(new ElementId(c.TargetId)) is not { } output || !Equals(Value(Find(output, c.TargetName)), c.Value))
                        throw Invalid($"Final parameter readback differs: {c.TargetId}.{c.TargetName}.");
            }
        };
    }

    private static string? Mark(Element item) => item.get_Parameter(BuiltInParameter.ALL_MODEL_MARK)?.AsString();

    internal static object ResolveTable(Document doc, JsonElement args)
    {
        
        var rows = args.GetProperty("rows").EnumerateArray().ToArray();
        if (rows.Length is < 1 or > 1000) throw Invalid("Provide 1 through 1000 table selectors.");
        var marks = rows.Where(r => Name(r, "kind") == "Mark").Select(r => Name(r, "value")).ToHashSet(StringComparer.Ordinal);
        var index = new Dictionary<string, List<long>>(StringComparer.Ordinal);
        if (marks.Count > 0)
            using (var _fec = new FilteredElementCollector(doc))
            foreach (var element in _fec.WhereElementIsNotElementType())
                if (Mark(element) is { } mark && marks.Contains(mark))
                {
                    if (!index.TryGetValue(mark, out var matches)) index[mark] = matches = new List<long>();
                    matches.Add(element.Id.Value);
                }
        return new { rows = rows.Select(row =>
        {
            var kind = Name(row, "kind");
            var value = Name(row, "value");
            long[] matches = kind switch
            {
                "Mark" => index.TryGetValue(value, out var idsForMark) ? idsForMark.ToArray() : Array.Empty<long>(),
                "UniqueId" => doc.GetElement(value) is { } e && e.UniqueId == value ? new[] { e.Id.Value } : Array.Empty<long>(),
                _ => throw Invalid("Unknown selector; expected Mark or UniqueId.")
            };
            return new { matches };
        }).ToArray() };
    }

    private static object ExportValue(Parameter p, object value)
    {
        if (value is not double number) return value;
        (string Name, ForgeTypeId Unit)[] units = [("mm", UnitTypeId.Millimeters), ("V", UnitTypeId.Volts),
            ("A", UnitTypeId.Amperes), ("W", UnitTypeId.Watts), ("m2", UnitTypeId.SquareMeters), ("deg", UnitTypeId.Degrees)];
        foreach (var unit in units)
            if (UnitUtils.IsValidUnit(p.Definition.GetDataType(), unit.Unit))
                return new { value = UnitUtils.ConvertFromInternalUnits(number, unit.Unit), unit = unit.Name };
        throw Invalid($"Parameter {p.Definition.Name} has no supported round-trip CSV unit.");
    }

    internal static object ExportTable(Document doc, JsonElement args)
    {
        var key = Name(args, "key");
        if (key is not ("ElementId" or "Mark" or "UniqueId")) throw Invalid("Invalid table key.");
        var elementIds = args.GetProperty("elementIds").EnumerateArray().Select(x => x.GetInt64()).ToArray();
        var parameters = args.GetProperty("parameters").EnumerateArray().Select(x => x.GetString() ?? "").ToArray();
        if (elementIds.Length == 0 || parameters.Length == 0 || (long)elementIds.Length * parameters.Length > 1000
            || elementIds.Distinct().Count() != elementIds.Length || parameters.Distinct(StringComparer.Ordinal).Count() != parameters.Length)
            throw Invalid("Provide distinct element IDs and parameters for 1 through 1000 table values.");
        var elements = elementIds.Select(id => doc.GetElement(new ElementId(id)) ?? throw Invalid($"Element {id} is missing.")).ToArray();
        var keys = elements.Select(e => key switch
        {
            "Mark" => Mark(e) ?? "",
            "UniqueId" => e.UniqueId,
            _ => e.Id.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)
        }).ToArray();
        if (keys.Any(string.IsNullOrWhiteSpace) || keys.Distinct(StringComparer.Ordinal).Count() != keys.Length)
            throw Invalid("Export selectors must be nonblank and unambiguous.");
        if (key == "Mark")
        {
            var requested = keys.ToHashSet(StringComparer.Ordinal);
            var seen = new HashSet<string>(StringComparer.Ordinal);
            using (var _fec2 = new FilteredElementCollector(doc))
            foreach (var element in _fec2.WhereElementIsNotElementType())
                if (Mark(element) is { } mark && requested.Contains(mark) && !seen.Add(mark))
                    throw Invalid($"Mark '{mark}' is ambiguous in the project.");
        }
        return new { key, rows = elements.SelectMany((element, i) => parameters.Select(parameter =>
        {
            var p = Find(element, parameter);
            var value = Serializable(Value(p));
            if (value is null || value is string { Length: 0 })
                throw Invalid($"Element {element.Id.Value}: {parameter} has no exportable value.");
            return new { selector = keys[i], parameter, valueJson = JsonSerializer.Serialize(ExportValue(p, value)), storageType = p.StorageType.ToString(), spec = p.Definition.GetDataType().TypeId };
        })).ToArray() };
    }
}

