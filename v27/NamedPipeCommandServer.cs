using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace RevitAutoV27;

// Local-only Windows Named Pipe server secured by an explicit current-user SID DACL
// (no Everyone/Users/NETWORK access) plus constant-time 256-bit token authentication.
// Shares the same serialized RevitCommandHandler queue as TcpCommandServer.
internal sealed class NamedPipeCommandServer(RevitCommandHandler handler, string token) : IDisposable
{
    private const int ListenerBacklog = 8;
    private readonly CancellationTokenSource stop = new();
    private readonly ConcurrentDictionary<int, NamedPipeServerStream> activePipes = new();
    private readonly SemaphoreSlim capacity = new(32);
    private NamedPipeBridgeRegistration? registration;
    private int connectionId;

    public string? PipeName => registration?.PipeName;

    private static string DescriptorPath =>
        Path.Combine(RuntimeFiles.DirectoryPath, NamedPipeBridgeRules.FileName(TcpCommandServer.Identity));

    private static NamedPipeBridgeRegistration? ReadDescriptor()
    {
        var identity = TcpCommandServer.Identity;
        var fileName = NamedPipeBridgeRules.FileName(identity);
        DocumentLifecycleStore.RequireNoAliases(DescriptorPath);
        return ModelingModePreference.ReadJson(RuntimeFiles.DirectoryPath, fileName) is { } json
            ? NamedPipeBridgeRules.Parse(fileName, json)
            : null;
    }

    private static PipeSecurity BuildCurrentUserPipeSecurity()
    {
        var security = new PipeSecurity();
        using var identity = WindowsIdentity.GetCurrent();
        if (identity.User is null)
            throw new InvalidOperationException("Cannot determine current Windows user SID for Named Pipe DACL.");
        security.AddAccessRule(new PipeAccessRule(
            identity.User,
            PipeAccessRights.FullControl,
            AccessControlType.Allow));
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        return security;
    }

    private static NamedPipeServerStream CreateServerStream(string pipeName)
    {
        var security = BuildCurrentUserPipeSecurity();
        // .NET rejects PipeOptions.CurrentUserOnly when an explicit PipeSecurity DACL is supplied;
        // BuildCurrentUserPipeSecurity already restricts access exclusively to the current user's Windows SID.
        return NamedPipeServerStreamAcl.Create(
            pipeName,
            PipeDirection.InOut,
            NamedPipeServerStream.MaxAllowedServerInstances,
            PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous,
            inBufferSize: 65536,
            outBufferSize: 65536,
            pipeSecurity: security);
    }

    public void Start()
    {
        if (!BridgeInstanceRules.ValidToken(token))
            throw new InvalidOperationException("Invalid local bridge token for Named Pipe listener.");

        var identity = TcpCommandServer.Identity;
        var previous = ReadDescriptor();
        var pipeName = previous is not null && previous.Identity == identity && previous.Token == token
            ? previous.PipeName
            : NamedPipeBridgeRules.CreatePipeName(identity, Convert.ToHexString(RandomNumberGenerator.GetBytes(8)).ToLowerInvariant());

        // Validate that we can actually create the ACL-protected pipe before publishing the descriptor.
        using (var probe = CreateServerStream(pipeName))
        {
            _ = probe.IsConnected;
        }

        var record = new NamedPipeBridgeRegistration(
            identity,
            pipeName,
            token,
            BridgeInstanceRules.Utc(DateTime.UtcNow));

        DocumentLifecycleStore.RequireNoAliases(DescriptorPath);
        if (!ModelingModePreference.Store(RuntimeFiles.DirectoryPath, NamedPipeBridgeRules.FileName(identity), record.ToPrivateFile()))
            throw new IOException("Local Named Pipe bridge registration failed.");

        registration = record;
        // Windows Named Pipes have no kernel listen backlog: maintain multiple concurrent
        // listening server instances so simultaneous client bursts never hit ERROR_PIPE_BUSY.
        for (var i = 0; i < ListenerBacklog; i++)
            _ = Task.Run(() => AcceptLoop(pipeName));
        Log.Write($"NamedPipe bridge listening on \\\\.\\pipe\\{pipeName} (backlog={ListenerBacklog}); PID={Environment.ProcessId}.");
    }

    internal void RemoveInstanceRegistration()
    {
        if (!stop.IsCancellationRequested || registration is null) return;
        try
        {
            if (ReadDescriptor() == registration) File.Delete(DescriptorPath);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or BridgeException)
        {
            Log.Write("NamedPipe registration retained for stale detection during shutdown.");
        }
    }

    private async Task AcceptLoop(string pipeName)
    {
        var reportedError = false;
        try
        {
            while (!stop.IsCancellationRequested)
            {
                NamedPipeServerStream? pipe = null;
                try
                {
                    pipe = CreateServerStream(pipeName);
                    await pipe.WaitForConnectionAsync(stop.Token);
                    reportedError = false;
                }
                catch (OperationCanceledException)
                {
                    pipe?.Dispose();
                    break;
                }
                catch (Exception ex) when (!stop.IsCancellationRequested)
                {
                    pipe?.Dispose();
                    if (!reportedError)
                        Log.Write($"NamedPipe accept failed ({ex.Message}); retrying.");
                    reportedError = true;
                    await Task.Delay(TimeSpan.FromMilliseconds(150), stop.Token);
                    continue;
                }

                if (stop.IsCancellationRequested || !await capacity.WaitAsync(TimeSpan.FromMilliseconds(500), stop.Token))
                {
                    pipe.Dispose();
                    continue;
                }

                var id = Interlocked.Increment(ref connectionId);
                activePipes[id] = pipe;
                _ = Serve(pipe, id);
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException) { }
    }

    private async Task Serve(NamedPipeServerStream pipe, int id)
    {
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        lifetime.CancelAfter(TimeSpan.FromMinutes(3));
        try
        {
            using var reader = new StreamReader(pipe, new UTF8Encoding(false, true), leaveOpen: true);
            using var writer = new StreamWriter(pipe, new UTF8Encoding(false), leaveOpen: true) { AutoFlush = true };
            var frame = await BridgeFraming.ReadAsync(reader, lifetime.Token);
            if (frame is not { } message || message.TrailingInput) return;

            using var json = JsonDocument.Parse(message.Text);
            var root = json.RootElement;
            var presented = JsonDefaults.String(root, "token") ?? "";
            if (!CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(presented), Encoding.UTF8.GetBytes(token)))
            {
                await writer.WriteLineAsync(CommandResult.Failure("unauthorized", "Local bridge authentication failed.").Serialize());
                return;
            }
            if (!BridgeInstanceRules.AllowsEnvelope(root, TcpCommandServer.Identity))
            {
                await writer.WriteLineAsync(CommandResult.Failure("target_identity_mismatch", "The selected Revit instance changed; no command was queued.").Serialize());
                return;
            }

            var envelope = root.Deserialize<CommandEnvelope>(JsonDefaults.Options);
            if (envelope is null || string.IsNullOrWhiteSpace(envelope.RequestId) || string.IsNullOrWhiteSpace(envelope.Method) || envelope.Params.ValueKind != JsonValueKind.Object)
                throw new BridgeException("invalid_request", "method, requestId, object params, and deadlineUnixMs are required.");

            var remaining = envelope.DeadlineUnixMs - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (remaining <= 0) throw new BridgeException("request_expired", "Request deadline has expired.");
            lifetime.CancelAfter(TimeSpan.FromMilliseconds(Math.Min(remaining, 180000)));

            var started = Stopwatch.GetTimestamp();
            var task = handler.EnqueueAsync(envelope, lifetime.Token);
            if (!task.IsCompleted)
            {
                var disconnected = reader.ReadAsync(new char[1].AsMemory(), lifetime.Token).AsTask();
                if (await Task.WhenAny(task, disconnected) == disconnected) { lifetime.Cancel(); return; }
            }

            var result = await task;
            if (!string.Equals(envelope.Method, "revit.bridge.info", StringComparison.Ordinal))
                TcpCommandServer.Health.Record(result, started);
            await writer.WriteLineAsync(result.Serialize());
            await writer.FlushAsync(lifetime.Token);
            // Windows NamedPipeServerStream.Disconnect() discards unread bytes in the kernel pipe
            // buffer unless drained first. Wait briefly for the client to read or close the pipe.
            if (pipe.IsConnected)
            {
                try { await Task.Run(() => { try { if (pipe.IsConnected) pipe.WaitForPipeDrain(); } catch { } }, CancellationToken.None).WaitAsync(TimeSpan.FromMilliseconds(250)); }
                catch { }
            }
        }
        catch (Exception ex)
        {
            if (ex is not OperationCanceledException && !stop.IsCancellationRequested)
            {
                Log.Write("NamedPipe request rejected: " + ex.Message);
                try
                {
                    if (pipe.IsConnected)
                    {
                        var payload = CommandResult.Failure(ex is BridgeException b ? b.Code : "bridge_error", ex.Message).Serialize();
                        var bytes = Encoding.UTF8.GetBytes(payload + "\n");
                        await pipe.WriteAsync(bytes, stop.Token);
                        await pipe.FlushAsync(stop.Token);
                    }
                }
                catch { }
            }
        }
        finally
        {
            lifetime.Cancel();
            try { if (pipe.IsConnected) pipe.Disconnect(); } catch { }
            pipe.Dispose();
            activePipes.TryRemove(id, out _);
            capacity.Release();
        }
    }

    public void Dispose()
    {
        stop.Cancel();
        foreach (var p in activePipes.Values)
        {
            try { p.Dispose(); } catch { }
        }
        activePipes.Clear();
    }
}
