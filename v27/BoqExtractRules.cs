using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace RevitAutoV27;

internal sealed record BoqExtractRequest(
    HashSet<string>? Disciplines,
    HashSet<string>? Categories,
    HashSet<string>? Levels,
    bool IncludeDetails,
    int MaxDetailRows);


internal readonly record struct BoqOpeningDimensions(double? WidthM, double? HeightM, string Source)
{
    public double AreaM2 => WidthM.GetValueOrDefault() * HeightM.GetValueOrDefault();
    public bool IsCalibrated => Source is "parameter" or "code_fallback";
}

internal readonly record struct BoqSlabBounds(double MinXM, double MinYM, double MaxXM, double MaxYM, double TopM, double ThicknessM)
{
    public bool IsValid =>
        double.IsFinite(MinXM) && double.IsFinite(MinYM) && double.IsFinite(MaxXM) &&
        double.IsFinite(MaxYM) && double.IsFinite(TopM) && double.IsFinite(ThicknessM) &&
        MaxXM > MinXM && MaxYM > MinYM && ThicknessM > 0;
}

internal readonly record struct BoqHealthElement(
    long ElementId, string Category, double LengthM, double AreaM2, double VolumeM3,
    long? HostId = null, BoqOpeningDimensions Opening = default, BoqSlabBounds? Slab = null, string? Level = null);

internal sealed record BoqHealthWarning(
    [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("message")] string Message);

internal sealed record BoqOpeningCalibration(
    [property: JsonPropertyName("count")] int Count,
    [property: JsonPropertyName("surfaceAreaM2")] double SurfaceAreaM2,
    [property: JsonPropertyName("openingAreaM2")] double OpeningAreaM2,
    [property: JsonPropertyName("ratio")] double? Ratio,
    [property: JsonPropertyName("uncalibratedCount")] int UncalibratedCount,
    [property: JsonPropertyName("warning")] bool Warning,
    [property: JsonPropertyName("comparableCount")] int ComparableCount,
    [property: JsonPropertyName("comparableSurfaceAreaM2")] double ComparableSurfaceAreaM2,
    [property: JsonPropertyName("comparableOpeningAreaM2")] double ComparableOpeningAreaM2);

internal sealed record BoqElementFindings(
    [property: JsonPropertyName("count")] int Count,
    [property: JsonPropertyName("elementIds")] long[] ElementIds);

internal sealed record BoqHealthSummary(
    [property: JsonPropertyName("warningCount")] int WarningCount,
    [property: JsonPropertyName("blockerCount")] int BlockerCount,
    [property: JsonPropertyName("status")] string Status);

internal sealed record BoqOpeningCalibrations(
    [property: JsonPropertyName("doors")] BoqOpeningCalibration Doors,
    [property: JsonPropertyName("windows")] BoqOpeningCalibration Windows);

internal sealed record BoqHealthCheck(
    [property: JsonPropertyName("openingAreaCalibration")] BoqOpeningCalibrations OpeningAreaCalibration,
    [property: JsonPropertyName("missingHost")] BoqElementFindings MissingHost,
    [property: JsonPropertyName("zeroQuantityElements")] BoqElementFindings ZeroQuantityElements,
    [property: JsonPropertyName("categoryPresenceWarnings")] BoqHealthWarning[] CategoryPresenceWarnings,
    [property: JsonPropertyName("ratioSanityWarnings")] BoqHealthWarning[] RatioSanityWarnings,
    [property: JsonPropertyName("summary")] BoqHealthSummary Summary);

// Pure validation and classification rules for revit.boq.extract.
internal static class BoqExtractRules
{
    public const int DefaultMaxDetailRows = 2000;
    public const int MaxDetailRowsLimit = 5000;
    public const double FeetToMeters = 0.3048;
    public const double SquareFeetToSquareMeters = 0.09290304;
    public const double CubicFeetToCubicMeters = 0.028316846592;

    public static readonly HashSet<string> ValidDisciplines = new(StringComparer.OrdinalIgnoreCase)
    {
        "Architecture", "Structure", "MEP", "Site", "Other"
    };

    private static readonly HashSet<string> AllowedFields = new(StringComparer.Ordinal)
    {
        "documentIdentity", "expectedRevision", "disciplines", "categories", "levels", "includeDetails", "maxDetailRows"
    };

    private static BridgeException Invalid(string message) => new("invalid_boq_extract_request", message);

    public static BoqExtractRequest Parse(JsonElement parameters)
    {
        if (parameters.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
            return new BoqExtractRequest(null, null, null, true, DefaultMaxDetailRows);
        if (parameters.ValueKind != JsonValueKind.Object)
            throw Invalid("BOQ extract parameters must be an object.");

        foreach (var prop in parameters.EnumerateObject())
        {
            if (!AllowedFields.Contains(prop.Name))
                throw Invalid($"Unknown BOQ extract parameter '{prop.Name}'.");
        }

        var disciplines = ParseStringSet(parameters, "disciplines", 10);
        if (disciplines is not null)
        {
            foreach (var d in disciplines)
            {
                if (!ValidDisciplines.Contains(d))
                    throw Invalid($"Unsupported discipline '{d}'. Allowed: Architecture, Structure, MEP, Site, Other.");
            }
        }

        var categories = ParseStringSet(parameters, "categories", 60);
        var levels = ParseStringSet(parameters, "levels", 200);

        var includeDetails = true;
        if (parameters.TryGetProperty("includeDetails", out var incEl))
        {
            if (incEl.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw Invalid("includeDetails must be a boolean.");
            includeDetails = incEl.GetBoolean();
        }

        var maxDetailRows = DefaultMaxDetailRows;
        if (parameters.TryGetProperty("maxDetailRows", out var maxEl))
        {
            if (maxEl.ValueKind != JsonValueKind.Number || !maxEl.TryGetInt32(out maxDetailRows) || maxDetailRows < 1 || maxDetailRows > MaxDetailRowsLimit)
                throw Invalid($"maxDetailRows must be an integer in [1, {MaxDetailRowsLimit}].");
        }

        return new BoqExtractRequest(disciplines, categories, levels, includeDetails, maxDetailRows);
    }

    public static string ClassifyDiscipline(string builtInCategory) => builtInCategory switch
    {
        "OST_Truss" or "OST_StructuralTruss" or "OST_StructuralColumns" or "OST_StructuralFraming" or "OST_StructuralFoundation" or "OST_Rebar" or "OST_AreaRein" or "OST_PathRein" => "Structure",
        "OST_PipeCurves" or "OST_PipeFitting" or "OST_PipeAccessory" or "OST_FlexPipeCurves" or
        "OST_DuctCurves" or "OST_DuctFitting" or "OST_DuctAccessory" or "OST_FlexDuctCurves" or "OST_DuctTerminal" or
        "OST_CableTray" or "OST_CableTrayFitting" or "OST_Conduit" or "OST_ConduitFitting" or
        "OST_MechanicalEquipment" or "OST_ElectricalEquipment" or "OST_ElectricalFixtures" or "OST_LightingFixtures" or
        "OST_PipeInsulations" or "OST_DuctInsulations" or "OST_FireAlarmDevices" or "OST_PlumbingFixtures" or "OST_Sprinklers" => "MEP",
        "OST_Toposolid" or "OST_Topography" or "OST_Site" or "OST_Parking" or "OST_Planting" => "Site",
        "OST_Walls" or "OST_Floors" or "OST_Roofs" or "OST_Ceilings" or "OST_Doors" or "OST_Windows" or
        "OST_Stairs" or "OST_StairsRailing" or "OST_Columns" or "OST_CurtainWallPanels" or "OST_CurtainWallMullions" or
        "OST_Ramps" or "OST_Rooms" => "Architecture",
        _ => "Other"
    };

    // A door or window remains a distinct instance even when its host cannot be verified.
    // Preserve its quantity but expose the missing evidence instead of inventing a host.
    public static bool MissingHost(string category, long? hostId) =>
        category is "OST_Doors" or "OST_Windows" && hostId is not > 0;


    // Both built-in dimensions must come from the same parameter pair on the same element/type.
    // Never mix a probable or name-derived dimension with a partial native parameter pair.
    public static BoqOpeningDimensions CalibrateOpening(
        string category, IEnumerable<(double WidthFt, double HeightFt)> nativePairs, string? familyName, string? typeName)
    {
        if (!IsOpening(category)) return UnavailableOpening;
        foreach (var (width, height) in nativePairs)
        {
            if (!HasPositiveValue(width) || !HasPositiveValue(height)) continue;
            var w = width * FeetToMeters;
            var h = height * FeetToMeters;
            if (HasPositiveValue(w * h)) return new(w, h, "parameter");
        }

        (int Width, int Height)? candidate = null;
        // Use ASCII word boundaries so a token surrounded by Chinese characters is allowed,
        // but an embedded English word, longer identifier, or trailing numeral is not.
        foreach (var value in new[] { familyName, typeName })
        {
            if (value is null) continue;
            foreach (Match match in OpeningCode.Matches(value))
            {
                static int Digits(Group group) => (group.Value[0] - '0') * 10 + group.Value[1] - '0';
                var dimensions = (Width: Digits(match.Groups[1]), Height: Digits(match.Groups[2]));
                if (dimensions.Width == 0 || dimensions.Height == 0 || (candidate.HasValue && candidate != dimensions))
                    return UnavailableOpening;
                candidate = dimensions;
            }
        }
        return candidate is { } size ? new(size.Width / 10d, size.Height / 10d, "code_fallback") : UnavailableOpening;
    }

    public static string SummarizeOpeningSource(int parameterCount, int codeFallbackCount, int uncalibratedCount) =>
        (parameterCount > 0, codeFallbackCount > 0, uncalibratedCount > 0) switch
        {
            (true, false, false) => "parameter",
            (false, true, false) => "code_fallback",
            (false, false, _) => "unavailable",
            _ => "mixed"
        };

    private static readonly Regex OpeningCode = new(
        @"(?<![A-Za-z0-9])[A-Z]{1,3}([0-9]{2})([0-9]{2})(?![A-Za-z0-9])", RegexOptions.CultureInvariant);

    private static readonly BoqOpeningDimensions UnavailableOpening = new(null, null, "unavailable");

    public static bool IsOpening(string category) => category is "OST_Doors" or "OST_Windows";

    private static bool IsMeasuredBody(string category) => category is
        "OST_Walls" or "OST_Columns" or "OST_StructuralColumns" or "OST_StructuralFraming" or
        "OST_Floors" or "OST_StructuralFoundation" or "OST_Roofs";

    public static bool IsHealthCategory(string category) =>
        IsOpening(category) || IsMeasuredBody(category) || category == "OST_Ceilings";

    private static bool HasPositiveValue(double value) => double.IsFinite(value) && value > 0;

    public static BoqHealthCheck EvaluateHealth(
        IReadOnlyList<BoqHealthElement> elements, IReadOnlySet<string> coveredCategories, bool hasPlacedRoom,
        bool compareRoofAreaScale = true)
    {
        var door = Calibrate("OST_Doors");
        var window = Calibrate("OST_Windows");
        var missingHost = Findings(elements.Where(e => MissingHost(e.Category, e.HostId)));
        var zeroQuantity = Findings(elements.Where(e => IsMeasuredBody(e.Category) &&
            !HasPositiveValue(e.LengthM) && !HasPositiveValue(e.AreaM2) && !HasPositiveValue(e.VolumeM3)));

        var present = elements.Select(e => e.Category).ToHashSet(StringComparer.Ordinal);
        var categoryWarnings = new List<BoqHealthWarning>();
        if (present.Contains("OST_Walls") && (door.Count > 0 || window.Count > 0))
        {
            if (coveredCategories.Contains("OST_Ceilings") && !present.Contains("OST_Ceilings"))
                categoryWarnings.Add(new("BOQ_MISSING_CEILINGS", "Walls and openings are present but no ceilings were found in scope; verify design intent."));
            if (coveredCategories.Contains("OST_Rooms") && !hasPlacedRoom)
                categoryWarnings.Add(new("BOQ_MISSING_ROOMS", "Walls and openings are present but no placed rooms were found in scope; verify design intent."));
        }
        if ((present.Contains("OST_StructuralColumns") || present.Contains("OST_StructuralFraming")) &&
            coveredCategories.Contains("OST_Floors") && coveredCategories.Contains("OST_Roofs") &&
            !present.Contains("OST_Floors") && !present.Contains("OST_Roofs"))
            categoryWarnings.Add(new("BOQ_MISSING_FLOORS_AND_ROOFS", "Structural columns or framing are present but no floors or roofs were found in scope; verify design intent."));

        var ratioWarnings = new List<BoqHealthWarning>();
        var measuredWalls = elements.Where(e => e.Category == "OST_Walls" && HasPositiveValue(e.AreaM2))
            .Select(e => e.ElementId).ToHashSet();
        var wallArea = elements.Where(e => measuredWalls.Contains(e.ElementId)).Sum(e => e.AreaM2);
        var wallOpeningArea = elements.Where(e => IsOpening(e.Category) && e.HostId is { } host && measuredWalls.Contains(host))
            .Sum(e => e.Opening.AreaM2);
        if (HasPositiveValue(wallArea) && wallOpeningArea / wallArea > 0.8 + 1e-12)
            ratioWarnings.Add(new("BOQ_HIGH_OPENING_TO_WALL_RATIO",
                "Calibrated openings hosted by measured in-scope walls exceed 80% of those walls' scheduled area; verify quantities."));

        if (compareRoofAreaScale && coveredCategories.Contains("OST_Floors") && coveredCategories.Contains("OST_Roofs"))
        {
            var floors = elements.Where(e => e.Category == "OST_Floors").ToArray();
            var roofs = elements.Where(e => e.Category == "OST_Roofs").ToArray();
            if (floors.Length > 0 && roofs.Length > 0 &&
                floors.All(e => HasPositiveValue(e.AreaM2) && e.Level is not (null or "Unknown" or "Unassigned")) &&
                roofs.All(e => HasPositiveValue(e.AreaM2)))
            {
                // Comparing to the largest single floor level avoids a spurious low ratio in tall buildings.
                var largestLevelArea = floors.GroupBy(e => e.Level, StringComparer.OrdinalIgnoreCase)
                    .Max(group => group.Sum(e => e.AreaM2));
                var roofToFloor = roofs.Sum(e => e.AreaM2) / largestLevelArea;
                if (roofToFloor < 0.10 || roofToFloor > 3.0)
                    ratioWarnings.Add(new("BOQ_EXTREME_ROOF_TO_FLOOR_RATIO",
                        FormattableString.Invariant($"Total roof area / largest measured floor level = {roofToFloor:0.00}, outside the broad 0.10–3.00 review band. Check scope, slope and measured quantities; this is not a compliance finding.")));
            }
        }

        if (FindPossibleThinSlabOverlay(elements) is { } overlap)
            ratioWarnings.Add(new("BOQ_POSSIBLE_THIN_SLAB_OVERLAY",
                FormattableString.Invariant($"Floors {overlap.FirstId} and {overlap.SecondId} have nearly equal area, coincident plan bounds and top elevations, with at least one thin slab; verify overlapping scope or duplicate takeoff.")));

        var warnings = (door.Warning ? 1 : 0) + (window.Warning ? 1 : 0) +
            (door.UncalibratedCount > 0 ? 1 : 0) + (window.UncalibratedCount > 0 ? 1 : 0) +
            categoryWarnings.Count + ratioWarnings.Count;
        var blockers = missingHost.Count + zeroQuantity.Count;
        return new(
            new(door, window), missingHost, zeroQuantity, categoryWarnings.ToArray(), ratioWarnings.ToArray(),
            new(warnings, blockers, blockers > 0 ? "blockers" : warnings > 0 ? "warnings" : "clean"));

        BoqOpeningCalibration Calibrate(string category)
        {
            var count = 0;
            var uncalibrated = 0;
            var comparable = 0;
            double surface = 0, opening = 0, pairedSurface = 0, pairedOpening = 0;
            foreach (var element in elements)
            {
                if (element.Category != category) continue;
                count++;
                var validSurface = HasPositiveValue(element.AreaM2);
                if (validSurface) surface += element.AreaM2;
                if (!element.Opening.IsCalibrated) { uncalibrated++; continue; }
                opening += element.Opening.AreaM2;
                if (validSurface)
                {
                    comparable++;
                    pairedSurface += element.AreaM2;
                    pairedOpening += element.Opening.AreaM2;
                }
            }
            // Ratio compares matched rows only: an unmeasured opening or surface is not a zero-area pair.
            double? ratio = HasPositiveValue(pairedOpening) ? pairedSurface / pairedOpening : null;
            return new(count, RoundMetric(surface), RoundMetric(opening),
                ratio.HasValue ? RoundMetric(ratio.Value) : null, uncalibrated,
                ratio is { } value && Math.Abs(value - 1) > 0.15 + 1e-12,
                comparable, RoundMetric(pairedSurface), RoundMetric(pairedOpening));
        }

        static BoqElementFindings Findings(IEnumerable<BoqHealthElement> entries)
        {
            var ids = entries.Select(e => e.ElementId).Distinct().Order().ToArray();
            return new(ids.Length, ids.Take(20).ToArray());
        }
    }

    private static (long FirstId, long SecondId)? FindPossibleThinSlabOverlay(IReadOnlyList<BoqHealthElement> elements)
    {
        const double planToleranceM = 0.02, topToleranceM = 0.01, thinSlabM = 0.075;
        var floors = elements.Where(e => e.Category == "OST_Floors" && e.Slab is { IsValid: true } && HasPositiveValue(e.AreaM2))
            .OrderBy(e => e.Slab!.Value.MinXM).ThenBy(e => e.ElementId).ToArray();
        for (var i = 0; i < floors.Length; ++i)
        {
            var a = floors[i].Slab!.Value;
            for (var j = i + 1; j < floors.Length; ++j)
            {
                var b = floors[j].Slab!.Value;
                if (b.MinXM - a.MinXM > planToleranceM) break;
                if (Math.Min(a.ThicknessM, b.ThicknessM) > thinSlabM ||
                    Math.Abs(a.MinYM - b.MinYM) > planToleranceM ||
                    Math.Abs(a.MaxXM - b.MaxXM) > planToleranceM ||
                    Math.Abs(a.MaxYM - b.MaxYM) > planToleranceM ||
                    Math.Min(a.MaxXM, b.MaxXM) <= Math.Max(a.MinXM, b.MinXM) ||
                    Math.Min(a.MaxYM, b.MaxYM) <= Math.Max(a.MinYM, b.MinYM) ||
                    Math.Abs(a.TopM - b.TopM) > topToleranceM ||
                    Math.Abs(floors[i].AreaM2 - floors[j].AreaM2) > 0.01 * Math.Max(floors[i].AreaM2, floors[j].AreaM2)) continue;
                return (Math.Min(floors[i].ElementId, floors[j].ElementId), Math.Max(floors[i].ElementId, floors[j].ElementId));
            }
        }
        return null;
    }

    // Only IDs of document levels are provided by the native adapter; do not infer by elevation.
    public static (long? LevelId, string Source) ResolveRailingLevel(long? ownLevel, long? hostLevel, IEnumerable<long> associatedStairLevels)
    {
        if (ownLevel is > 0) return (ownLevel, "native-railing-level");
        if (hostLevel is > 0) return (hostLevel, "native-host-level");
        var levels = associatedStairLevels.Distinct().Take(2).ToArray();
        return levels.Length == 1 && levels[0] > 0
            ? (levels[0], "native-stair-association")
            : (null, "unknown");
    }

    public static double RoundMetric(double value) => Math.Round(value, 4, MidpointRounding.AwayFromZero);

    private static HashSet<string>? ParseStringSet(JsonElement obj, string name, int maxItems)
    {
        if (!obj.TryGetProperty(name, out var el) || el.ValueKind == JsonValueKind.Null) return null;
        if (el.ValueKind != JsonValueKind.Array) throw Invalid($"{name} must be an array of non-empty strings.");
        var result = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var count = 0;
        foreach (var item in el.EnumerateArray())
        {
            if (++count > maxItems) throw Invalid($"{name} supports at most {maxItems} entries.");
            var text = item.ValueKind == JsonValueKind.String ? item.GetString()?.Trim() : null;
            if (string.IsNullOrWhiteSpace(text)) throw Invalid($"{name} entries must be non-empty strings.");
            result.Add(text);
        }
        return result.Count == 0 ? null : result;
    }
}
