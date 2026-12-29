using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace RevitAutoV27;

internal sealed record NamedPipeBridgeRegistration(
    BridgeInstanceIdentity Identity,
    string PipeName,
    string Token,
    string StartedUtc)
{
    public override string ToString() => Identity.TargetId;

    internal object ToPrivateFile() => new
    {
        schemaVersion = 1,
        targetId = Identity.TargetId,
        pipeName = PipeName,
        token = Token,
        pid = Identity.Pid,
        processStartUtc = Identity.ProcessStartUtc,
        revitYear = Identity.RevitYear,
        startedUtc = StartedUtc
    };
}

// Pure protocol & validation rules for Windows Named Pipe local bridge transport.
// Zero Revit API dependencies so CoreTests runs offline on all platforms.
internal static class NamedPipeBridgeRules
{
    internal const string Feature = "named-pipe-bridge-v1";
    internal const string TransportPipePreferred = "pipe_preferred";
    internal const string TransportPipeOnly = "pipe_only";
    internal const string TransportTcpOnly = "tcp_only";

    private static readonly Regex PipeNamePattern = new(
        @"^revit-auto-20\d\d-[1-9]\d{0,9}-[a-f0-9]{16}$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex NoncePattern = new(
        @"^[a-f0-9]{16}$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    internal static string FileName(BridgeInstanceIdentity identity) =>
        FormattableString.Invariant($"pipe-{identity.RevitYear}-{identity.Pid}.json");

    internal static string CreatePipeName(BridgeInstanceIdentity identity, string nonceHex)
    {
        var normalized = (nonceHex ?? "").Trim().ToLowerInvariant();
        if (!NoncePattern.IsMatch(normalized))
            throw new BridgeException("invalid_pipe_nonce", "Named pipe nonce must be 16 hexadecimal characters.");
        return FormattableString.Invariant($"revit-auto-{identity.RevitYear}-{identity.Pid}-{normalized}");
    }

    internal static bool IsValidPipeName(string? pipeName) =>
        pipeName is { Length: >= 24 and <= 64 } && PipeNamePattern.IsMatch(pipeName);

    internal static string ParseTransportMode(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return TransportPipePreferred;
        var mode = raw.Trim().ToLowerInvariant();
        return mode switch
        {
            TransportPipePreferred => TransportPipePreferred,
            TransportPipeOnly => TransportPipeOnly,
            TransportTcpOnly => TransportTcpOnly,
            _ => throw new BridgeException("invalid_transport_mode",
                $"Unsupported bridge transport mode '{raw}'. Expected pipe_preferred, pipe_only, or tcp_only.")
        };
    }

    private static int Number(JsonElement value, string key) =>
        value.TryGetProperty(key, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt32(out int n) ? n : -1;

    private static string? Text(JsonElement value, string key) =>
        value.TryGetProperty(key, out var prop) && prop.ValueKind == JsonValueKind.String ? prop.GetString() : null;

    private static bool ValidUtc(string? value) =>
        value is { Length: 28 } && value.EndsWith('Z') &&
        DateTime.TryParseExact(value, "O", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var time) &&
        time.Kind == DateTimeKind.Utc && time > DateTime.UnixEpoch;

    internal static NamedPipeBridgeRegistration? Parse(string fileName, JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Count() != 8 ||
            Number(value, "schemaVersion") != 1)
            return null;

        int year = Number(value, "revitYear");
        int pid = Number(value, "pid");
        string? start = Text(value, "processStartUtc");
        string? started = Text(value, "startedUtc");
        string? token = Text(value, "token");
        string? pipeName = Text(value, "pipeName");
        string? targetId = Text(value, "targetId");

        if (year is < 2025 or > 2099 || pid <= 0 || !ValidUtc(start) || !ValidUtc(started) ||
            string.CompareOrdinal(started, start) < 0 || !BridgeInstanceRules.ValidToken(token) ||
            !IsValidPipeName(pipeName))
            return null;

        var identity = new BridgeInstanceIdentity(year, pid, start!);
        if (fileName != FileName(identity) || targetId != identity.TargetId)
            return null;

        var expectedPrefix = FormattableString.Invariant($"revit-auto-{year}-{pid}-");
        if (!pipeName!.StartsWith(expectedPrefix, StringComparison.Ordinal))
            return null;

        return new NamedPipeBridgeRegistration(identity, pipeName, token!, started!);
    }
}
