using System.Text.Json;

namespace RevitAutoV27;

internal sealed record BoqExtractRequest(
    HashSet<string>? Disciplines,
    HashSet<string>? Categories,
    HashSet<string>? Levels,
    bool IncludeDetails,
    int MaxDetailRows);

// Pure validation and classification rules for R21 Slice #48: revit.boq.extract.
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
