using System.Text.Json;
using RevitAutoV27;

internal static class NamedPipeBridgeRulesTests
{
    internal static void Run(Action<string, Action> test)
    {
        test("named pipe bridge rules validate pipe names, transport modes, and private descriptor schema", () =>
        {
            var start = new DateTime(2026, 12, 29, 6, 0, 0, DateTimeKind.Utc);
            var id = BridgeInstanceRules.Identify(2027, 4321, start);
            var pipeName = NamedPipeBridgeRules.CreatePipeName(id, "0123456789abcdef");
            if (pipeName != "revit-auto-2027-4321-0123456789abcdef")
                throw new Exception("Unexpected pipeName: " + pipeName);
            if (!NamedPipeBridgeRules.IsValidPipeName(pipeName))
                throw new Exception("Valid pipe name rejected.");
            if (NamedPipeBridgeRules.IsValidPipeName("revit-auto-2027-4321-../evil") ||
                NamedPipeBridgeRules.IsValidPipeName("other-pipe-name") ||
                NamedPipeBridgeRules.IsValidPipeName("revit-auto-2027-4321-short"))
                throw new Exception("Invalid pipe name accepted.");

            var token = new string('a', 48);
            var reg = new NamedPipeBridgeRegistration(id, pipeName, token, BridgeInstanceRules.Utc(start.AddSeconds(2)));
            var fileName = NamedPipeBridgeRules.FileName(id);
            var json = JsonSerializer.SerializeToElement(reg.ToPrivateFile());
            var parsed = NamedPipeBridgeRules.Parse(fileName, json);
            if (parsed is null || parsed != reg)
                throw new Exception("Valid NamedPipeBridgeRegistration failed to round-trip.");

            // Reject mismatched filename or pid prefix
            if (NamedPipeBridgeRules.Parse("pipe-2027-9999.json", json) is not null)
                throw new Exception("Mismatched descriptor fileName should fail.");
            var badPipe = JsonDocument.Parse(json.GetRawText().Replace(pipeName, "revit-auto-2027-9999-0123456789abcdef")).RootElement;
            if (NamedPipeBridgeRules.Parse(fileName, badPipe) is not null)
                throw new Exception("Cross-PID pipeName should fail.");

            // Transport mode parsing fails closed
            if (NamedPipeBridgeRules.ParseTransportMode(null) != NamedPipeBridgeRules.TransportPipePreferred ||
                NamedPipeBridgeRules.ParseTransportMode("pipe_only") != NamedPipeBridgeRules.TransportPipeOnly ||
                NamedPipeBridgeRules.ParseTransportMode("tcp_only") != NamedPipeBridgeRules.TransportTcpOnly)
                throw new Exception("Valid transport modes failed.");

            bool threw = false;
            try { NamedPipeBridgeRules.ParseTransportMode("http_insecure"); }
            catch (BridgeException ex) when (ex.Code == "invalid_transport_mode") { threw = true; }
            if (!threw) throw new Exception("Unknown transport mode must fail closed.");
        });
    }
}
