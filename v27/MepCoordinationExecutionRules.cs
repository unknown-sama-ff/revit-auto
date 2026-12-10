using System.Text.Json;
namespace RevitAutoV27;

internal static class MepCoordinationExecutionRules
{
    public const string Offset = "split_and_offset_mep_run";
    public const string Reduce = "split_and_reduce_duct_run";
    public const string ReduceFeature = "mep-bottom-aligned-duct-reduction-v1";
    public const string DeviceFeature = "coordination-device-guard-v1";
    public const string Branch = "connect_duct_terminal_branch";
    public const string Feature = "mep-coordination-executors-v1";
    public static bool IsOperation(string? name) => name is Offset or Branch or Reduce;
    internal static bool Device(JsonElement op) => JsonDefaults.String(op,"operationType")=="create_family_instance" && JsonDefaults.Has(op,"coordinationDeviceKind");
    internal static void ValidateDevice(JsonElement op)
    {
        if (!Device(op)) return;
        var role=JsonDefaults.String(op,"coordinationDeviceKind");
        var host=JsonDefaults.Get(op,"coordinationHost");
        if (role is not ("wall" or "overhead") ||
            JsonDefaults.Int64(op,"symbolId") is not >0 || JsonDefaults.Int64(op,"levelId") is not >0 ||
            JsonDefaults.Get(op,"point").ValueKind!=JsonValueKind.Object ||
            JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS") is not string marker ||
            (marker!="RevitAuto_Coord_QuickDefault" && !marker.StartsWith("RevitAuto_Coord_QuickDefault: ",StringComparison.Ordinal)) ||
            new[]{"hostElementId","linkedFloorUnderside","hostFace","fixedStructuralRole","steelSeatNormal","clearanceMm"}.Any(k=>JsonDefaults.Has(op,k)) ||
            (role=="wall" && (host.ValueKind!=JsonValueKind.Object || host.EnumerateObject().Count()!=2 ||
                JsonDefaults.Int64(host,"linkInstanceId") is not >0 || JsonDefaults.Int64(host,"linkedWallId") is not >0)) ||
            (role=="overhead" && JsonDefaults.Has(op,"coordinationHost")))
            throw new BridgeException("invalid_coordination_device","Device placement requires one exact native type, point, level, coordination label and a linked wall for wall-mounted units.");
    }
    internal static double? WallDeviceDatumMm(string? marker) => marker switch
    {
        "RevitAuto_Coord_QuickDefault: wall_hydrant" => 1100,
        "RevitAuto_Coord_QuickDefault: wall_panel" => 1500,
        "RevitAuto_Coord_QuickDefault: wall_evacuation_sign" => 500,
        _ => null
    };

    public static void Validate(JsonElement op)
    {
        var kind = JsonDefaults.String(op, "operationType");
        var allowed = kind == Offset
            ? new[] { "operationType", "elementId", "startDistMm", "endDistMm", "offsetZMm", "offsetLateralMm", "angleDegrees", "minClearanceMm", "wallRegistration", "wallLinkId", "wallElementId" }
            : kind == Reduce ? new[] { "operationType", "elementId", "startDistMm", "endDistMm", "transitionLengthMm", "widthMm", "heightMm", "minClearanceMm", "wallRegistration", "wallLinkId", "wallElementId" }
            : new[] { "operationType", "hostDuctId", "terminalId", "terminalConnectorId", "branchWidthMm", "branchHeightMm", "transitionLengthMm", "minClearanceMm" };
        BridgeException Invalid(string detail) => new("invalid_coordination_execution", $"{kind}: {detail}");
        if (op.EnumerateObject().Any(p => !allowed.Contains(p.Name)) || op.EnumerateObject().GroupBy(p => p.Name).Any(g => g.Count() != 1)) throw Invalid("Unexpected or duplicate fields.");
        double Number(string key, double min, double max, double? fallback = null)
        {
            if (!op.TryGetProperty(key, out var value) && fallback is double def) return def;
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var n) || !double.IsFinite(n) || n < min || n > max) throw Invalid($"Invalid {key}.");
            return n;
        }
        long Id(string key, long min, long max = 9007199254740991L)
        {
            if (!op.TryGetProperty(key, out var value) || value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var n) || n < min || n > max) throw Invalid($"Invalid {key}.");
            return n;
        }
        _ = Number("minClearanceMm", 2200, 10000);
        if (kind == Offset)
        {
            _ = Id("elementId", 1);
            var start = Number("startDistMm", 0.01, 1000000);
            var end = Number("endDistMm", 0.01, 1000000);
            var z = Number("offsetZMm", -300, 300, 0);
            var lateral = Number("offsetLateralMm", -500, 500, 0);
            var angle = Number("angleDegrees", 45, 90, 45);
            if (op.TryGetProperty("wallRegistration", out _) || op.TryGetProperty("wallLinkId", out _) || op.TryGetProperty("wallElementId", out _))
            {
                _ = Id("wallLinkId", 1);
                _ = Id("wallElementId", 1);
                var registration = JsonDefaults.String(op, "wallRegistration");
                if (lateral != 0 || registration is null || registration.Length is < 1 or > 80 ||
                    registration.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-' && c != '_'))
                    throw Invalid("An existing wall registration is transferable only for a vertical shift without lateral displacement.");
            }
            var shift = Math.Sqrt(z*z + lateral*lateral);
            if (shift < 1 || angle is not (45 or 90) || end - start <= (angle == 45 ? 2*shift : 0))
                throw Invalid("Invalid displacement, angle or transition stock.");
        }
        else if (kind == Reduce)
        {
            _ = Id("elementId", 1);
            var start = Number("startDistMm", 0.01, 1000000);
            var end = Number("endDistMm", 0.01, 1000000);
            var length = Number("transitionLengthMm", 100, 5000);
            _ = Number("widthMm", 20, 5000);
            _ = Number("heightMm", 20, 5000);
            if (end - start <= 2 * length + 100) throw Invalid("Transition stock leaves no flat section.");
            if (op.TryGetProperty("wallRegistration", out _) || op.TryGetProperty("wallLinkId", out _) || op.TryGetProperty("wallElementId", out _))
            {
                _ = Id("wallLinkId", 1); _ = Id("wallElementId", 1);
                var tag = JsonDefaults.String(op, "wallRegistration");
                if (tag is null || tag.Length is <1 or >80 || tag.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-' && c != '_'))
                    throw Invalid("Invalid wall registration.");
            }
        }
        else
        {
            if (Id("hostDuctId", 1) == Id("terminalId", 1)) throw Invalid("Host and terminal must differ.");
            _ = Id("terminalConnectorId", 0, int.MaxValue);
            _ = Number("branchWidthMm", 20, 5000);
            _ = Number("branchHeightMm", 20, 5000);
            _ = Number("transitionLengthMm", 1, 5000);
        }
    }
}
