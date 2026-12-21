using System.Net.Sockets;
using System.Text.Json;
using RevitAutoV27;

internal static class BridgeInstanceRulesTests
{
    private static readonly DateTime Start = new DateTime(2026, 2, 3, 4, 5, 6, DateTimeKind.Utc).AddTicks(1234567);
    private static readonly BridgeInstanceIdentity Current = BridgeInstanceRules.Identify(2027, 12345, Start);
    private static readonly BridgeInstanceRegistration Row = new(Current, 12345, new string('x', 40), BridgeInstanceRules.Utc(Start.AddSeconds(1)));
    private static void Require(bool ok)
    {
        if (!ok) throw new Exception("Bridge instance boundary violated.");
    }

    internal static void Run(Action<string, Action> test)
    {
        test("bridge registration file name, selector and UTC tick fidelity", () =>
        {
            Require(Current.FileName == "bridge-2027-12345.json" && Current.TargetId == "revit-2027-12345" &&
                Current.ProcessStartUtc == "2026-02-03T04:05:06.1234567Z");
            var parsed = BridgeInstanceRules.Parse(Current.FileName, JsonSerializer.SerializeToElement(Row.ToPrivateFile()));
            Require(parsed == Row && !Row.ToString().Contains(Row.Token, StringComparison.Ordinal));
        });

        test("bridge rejects malformed, ambiguous or renamed registration", () =>
        {
            var wire = JsonSerializer.Serialize(Row.ToPrivateFile());
            foreach (var invalid in new[]
            {
                "{}", "[]", "null", wire.Replace("\"schemaVersion\":1", "\"schemaVersion\":2"),
                wire.Replace("\"port\":12345", "\"port\":65536"), wire.Replace("\"port\":12345", "\"port\":\"12345\""),
                wire.Replace("\"pid\":12345", "\"pid\":0"), wire.Replace("\"revitYear\":2027", "\"revitYear\":2025"),
                wire.Replace(Current.TargetId, "unrelated"), wire.Replace(Row.Token, new string('x', 39)),
                wire.Replace(Row.Token, new string(' ', 40)), wire.Replace(Current.ProcessStartUtc, "not-utc"),
                wire.Replace(Row.StartedUtc, BridgeInstanceRules.Utc(Start.AddTicks(-1))),
                wire.Replace("\"token\":", "\"other\":"), wire.Replace("{", "{\"unknown\":true,"),
                wire.Replace("{", "{\"pid\":12345,")
            })
            {
                using var doc = JsonDocument.Parse(invalid);
                Require(BridgeInstanceRules.Parse(Current.FileName, doc.RootElement) is null);
            }
            Require(BridgeInstanceRules.Parse("bridge-2027-999.json", JsonSerializer.SerializeToElement(Row.ToPrivateFile())) is null);
        });

        test("bridge stale filter rejects unreachable process, PID reuse even within a millisecond, and other years", () =>
        {
            var probes = new BridgeInstanceIdentity?[] { null, Current with { Pid = 2 }, Current with { RevitYear = 2025 },
                BridgeInstanceRules.Identify(Current.RevitYear, Current.Pid, Start.AddTicks(1)), Current };
            Require(probes.Where(x => BridgeInstanceRules.IsLive(Row, x)).SequenceEqual([Current]));
            Require(!BridgeInstanceRules.IsLive(null, null));
        });

        test("bridge OS-assigned port fallback only for an occupied configured port", () =>
        {
            Require(BridgeInstanceRules.TryFallback(8091, SocketError.AddressAlreadyInUse, out int port) && port == 0);
            foreach (var error in new[] { SocketError.AccessDenied, SocketError.AddressNotAvailable, SocketError.Success })
                Require(!BridgeInstanceRules.TryFallback(8091, error, out _));
            Require(!BridgeInstanceRules.TryFallback(0, SocketError.AddressAlreadyInUse, out _));
        });

        test("bridge hot start only reuses its own secondary credential and endpoint", () =>
        {
            var legacy = new string('a', 43);
            Require(BridgeInstanceRules.ResumeSecondary(Row, Current, 8091, legacy));
            Require(!BridgeInstanceRules.ResumeSecondary(Row, Current, Row.Port, legacy));
            Require(!BridgeInstanceRules.ResumeSecondary(Row, Current, 8091, Row.Token));
            Require(!BridgeInstanceRules.ResumeSecondary(Row, Current with { Pid = 999 }, 8091, legacy));
            Require(!BridgeInstanceRules.ResumeSecondary(null, Current, 8091, legacy));
        });

        test("bridge request pin rejects changed process after handshake while legacy omission remains valid", () =>
        {
            var pin = JsonSerializer.Serialize(new { pid = Current.Pid, targetId = Current.TargetId, processStartUtc = Current.ProcessStartUtc });
            bool Allowed(string payload)
            {
                using var doc = JsonDocument.Parse(payload);
                return BridgeInstanceRules.AllowsEnvelope(doc.RootElement, Current);
            }
            var valid = "{\"targetIdentity\":" + pin + "}";
            Require(Allowed("{}") && Allowed(valid));
            Require(!Allowed(valid.Replace("1234567Z", "1234568Z")) && !Allowed(valid.Replace(Current.TargetId, "other")));
            Require(!Allowed(valid.Replace("\"pid\":12345", "\"pid\":42")) && !Allowed(valid.Replace("targetIdentity", "TargetIdentity")));
            Require(!Allowed("{\"targetIdentity\":null}") && !Allowed("{\"targetIdentity\":{}}"));
            Require(!Allowed("{\"targetIdentity\":" + pin + ",\"targetIdentity\":" + pin + "}"));
            Require(!Allowed(valid.Replace("\"pid\":", "\"extra\":1,\"pid\":")));
        });
    }
}
