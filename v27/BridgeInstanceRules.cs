using System.Globalization;
using System.Net.Sockets;
using System.Text.Json;

namespace RevitAutoV27;

internal sealed record BridgeInstanceIdentity(int RevitYear, int Pid, string ProcessStartUtc)
{
    internal string TargetId => FormattableString.Invariant($"revit-{RevitYear}-{Pid}");
    internal string FileName => FormattableString.Invariant($"bridge-{RevitYear}-{Pid}.json");
}

internal sealed record BridgeInstanceRegistration(BridgeInstanceIdentity Identity, int Port, string Token, string StartedUtc)
{
    // Do not accidentally print the credential when logging a record.
    public override string ToString() => Identity.TargetId;
    internal object ToPrivateFile() => new
    {
        schemaVersion = 1, targetId = Identity.TargetId, port = Port, token = Token, pid = Identity.Pid,
        processStartUtc = Identity.ProcessStartUtc, revitYear = Identity.RevitYear, startedUtc = StartedUtc
    };
}

// Protocol rules only. An ID is a selector, not proof of process identity:
// PID reuse requires an exact match of the UTC process start, including sub-ms ticks.
internal static class BridgeInstanceRules
{
    internal const string Feature = "multi-instance-bridge-v1";
    internal static string Utc(DateTime value) => value.Kind == DateTimeKind.Utc
        ? value.ToString("O", CultureInfo.InvariantCulture) : throw new ArgumentException("UTC required.");

    private static bool ValidUtc(string? value) => value is { Length: 28 } && value.EndsWith('Z') &&
        DateTime.TryParseExact(value, "O", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var time) &&
        time.Kind == DateTimeKind.Utc && time > DateTime.UnixEpoch;

    private static bool ValidIdentity(int year, int pid, string? start) =>
        year is >= 2025 and <= 2099 && pid > 0 && ValidUtc(start);

    internal static BridgeInstanceIdentity Identify(int year, int pid, DateTime processStartUtc)
    {
        var start = Utc(processStartUtc);
        if (!ValidIdentity(year, pid, start)) throw new ArgumentException("Invalid bridge process identity.");
        return new(year, pid, start);
    }

    internal static bool ValidPort(int port) => port is >= 1024 and <= 65535;
    internal static bool ValidToken(string? token) => token is { Length: >= 40 and <= 512 } &&
        token.All(c => c is >= '!' and <= '~');

    private static int Number(JsonElement value, string key) =>
        value.TryGetProperty(key, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt32(out int n) ? n : -1;
    private static string? Text(JsonElement value, string key) =>
        value.TryGetProperty(key, out var prop) && prop.ValueKind == JsonValueKind.String ? prop.GetString() : null;

    internal static BridgeInstanceRegistration? Parse(string fileName, JsonElement value)
    {
        // Requiring each of the eight fields as well as the exact count rejects duplicates and extensions.
        if (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Count() != 8 ||
            Number(value, "schemaVersion") != 1) return null;
        int year = Number(value, "revitYear"), pid = Number(value, "pid"), port = Number(value, "port");
        string? start = Text(value, "processStartUtc"), started = Text(value, "startedUtc"), token = Text(value, "token");
        if (!ValidIdentity(year, pid, start) || !ValidUtc(started) || string.CompareOrdinal(started, start) < 0 ||
            !ValidPort(port) || !ValidToken(token)) return null;
        var identity = new BridgeInstanceIdentity(year, pid, start!);
        return fileName == identity.FileName && Text(value, "targetId") == identity.TargetId
            ? new(identity, port, token!, started!) : null;
    }

    internal static bool IsLive(BridgeInstanceRegistration? registration, BridgeInstanceIdentity? observed) =>
        observed is not null && registration?.Identity == observed;

    // Preserve the secondary listener's endpoint over a core swap, never adopt another process's credentials.
    internal static bool ResumeSecondary(BridgeInstanceRegistration? previous, BridgeInstanceIdentity current,
        int configuredPort, string configuredToken) => IsLive(previous, current) &&
        previous!.Port != configuredPort && previous.Token != configuredToken;

    internal static bool TryFallback(int attemptedPort, SocketError error, out int port)
    {
        port = 0; // Ask the OS directly. No probe-then-bind race.
        return ValidPort(attemptedPort) && error == SocketError.AddressAlreadyInUse;
    }

    // Existing single-instance clients have no pin. Discovery clients pin the actual request,
    // not just an earlier handshake on a different connection.
    internal static bool AllowsEnvelope(JsonElement envelope, BridgeInstanceIdentity current)
    {
        if (envelope.ValueKind != JsonValueKind.Object) return false;
        bool seen = false;
        foreach (var property in envelope.EnumerateObject())
        {
            if (!string.Equals(property.Name, "targetIdentity", StringComparison.OrdinalIgnoreCase)) continue;
            var pin = property.Value;
            if (seen || property.Name != "targetIdentity" || pin.ValueKind != JsonValueKind.Object ||
                pin.EnumerateObject().Count() != 3 || Number(pin, "pid") != current.Pid ||
                Text(pin, "targetId") != current.TargetId || Text(pin, "processStartUtc") != current.ProcessStartUtc)
                return false;
            seen = true;
        }
        return true;
    }
}
