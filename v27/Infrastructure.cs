using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class RuntimeFiles
{
    public static string Root { get; } = FindRoot();
    public static string DirectoryPath => Path.Combine(Root, "runtime");
    public static string SettingsFile => Path.Combine(DirectoryPath, "bridge.json");
    private static string FindRoot()
    {
        var envRoot = Environment.GetEnvironmentVariable("REVIT_AUTO_PACKAGE_ROOT");
        if (!string.IsNullOrWhiteSpace(envRoot) && File.Exists(Path.Combine(envRoot, "mcp", "package.json")))
            return envRoot;
        var loc = Assembly.GetExecutingAssembly().Location;
        var dir = string.IsNullOrWhiteSpace(loc) ? null : Path.GetDirectoryName(loc);
        var d = string.IsNullOrWhiteSpace(dir) ? null : new DirectoryInfo(dir);
        while (d is not null)
        {
            if (File.Exists(Path.Combine(d.FullName, "mcp", "package.json"))) return d.FullName;
            d = d.Parent;
        }
        throw new InvalidOperationException("Cannot locate the RevitAuto package root.");
    }
    public static BridgeSettings ReadSettings()
    {
        var result = JsonSerializer.Deserialize<BridgeSettings>(File.ReadAllText(SettingsFile).TrimStart('\uFEFF'), JsonDefaults.Options);
        if (result is null || result.Port is < 1024 or > 65535 || string.IsNullOrEmpty(result.Token) || result.Token.Length < 40)
            throw new InvalidOperationException("Run install-v27.ps1 to create a private bridge.json before starting Revit.");
        PlanLifetimePolicy.Expires(DateTime.UtcNow, result.PlanLifetimeMinutes);
        return result;
    }
}
internal static class Log
{
    private static readonly object Gate = new();
    public static void Write(string message)
    {
        try
        {
            Directory.CreateDirectory(RuntimeFiles.DirectoryPath);
            lock (Gate) File.AppendAllText(Path.Combine(RuntimeFiles.DirectoryPath, "revit-ai.log"), $"{DateTimeOffset.Now:O} {message}{Environment.NewLine}");
        }
        catch { /* Logging must not invalidate a committed Revit transaction. */ }
    }
}
internal sealed class QueuedCommand(CommandEnvelope envelope, CancellationToken cancellation)
{
    public CommandEnvelope Envelope { get; } = envelope;
    public CancellationToken Cancellation { get; } = cancellation;
    public TaskCompletionSource<CommandResult> Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
}
internal sealed record CommandQueueTelemetry(
    bool UiThreadBusy,
    string? ActiveCommandMethod,
    long? ActiveCommandElapsedMs,
    DateTimeOffset? ActiveCommandStartedUtc,
    int QueuedCommandCount);

internal sealed class RevitCommandHandler : IExternalEventHandler, IDisposable
{
    private readonly Queue<QueuedCommand> queue = new();
    private readonly object queueGate = new();
    private ExternalEvent? externalEvent;
    private volatile bool disposed;
    private int executing;
    private string? activeCommandMethod;
    private long activeCommandStartedTicks;
    private DateTimeOffset? activeCommandStartedUtc;

    public void Attach(ExternalEvent e) => externalEvent = e;

    private bool HasQueuedDocumentCommandsUnlocked() =>
        queue.Any(item => LifecycleQueuePolicy.CountsAsPendingDocumentCommand(item.Envelope.Method));

    public bool HasQueuedDocumentCommands()
    {
        lock (queueGate) return HasQueuedDocumentCommandsUnlocked();
    }

    // Atomically checks queue emptiness and activates a lifecycle lease under the
    // microsecond queueGate, without ever holding queueGate during UI execution.
    public bool TryAcquireLifecycleLease(Func<bool> predicateAndActivate)
    {
        lock (queueGate)
        {
            if (disposed || HasQueuedDocumentCommandsUnlocked()) return false;
            return predicateAndActivate();
        }
    }

    private CommandQueueTelemetry GetTelemetryUnlocked()
    {
        var busy = activeCommandMethod is not null;
        long? elapsedMs = busy && activeCommandStartedTicks > 0
            ? Math.Max(0L, (long)Stopwatch.GetElapsedTime(activeCommandStartedTicks).TotalMilliseconds)
            : null;
        return new CommandQueueTelemetry(busy, activeCommandMethod, elapsedMs, activeCommandStartedUtc, queue.Count);
    }

    public CommandQueueTelemetry GetTelemetry()
    {
        lock (queueGate) return GetTelemetryUnlocked();
    }

    public Task<CommandResult> EnqueueAsync(CommandEnvelope envelope, CancellationToken cancellation)
    {
        QueuedCommand item;
        CommandQueueTelemetry? fastInfoTelemetry = null;
        lock (queueGate)
        {
            if (disposed) return Task.FromResult(CommandResult.Failure("host_stopped", "Revit is shutting down.", NeverStartedProofRules.FailureDetails("host_stopped", true)));
            if (!DocumentLifecycleService.Allows(envelope.Method))
                return Task.FromResult(CommandResult.Failure("lifecycle_busy", "The local test-copy lifecycle holds the command queue. No document command was queued.", NeverStartedProofRules.FailureDetails("lifecycle_busy", true)));
            if (string.Equals(envelope.Method, "revit.bridge.info", StringComparison.Ordinal))
            {
                fastInfoTelemetry = GetTelemetryUnlocked();
            }
            else
            {
                if (queue.Count >= 50) return Task.FromResult(CommandResult.Failure("host_busy", "Revit command queue is full.", NeverStartedProofRules.FailureDetails("host_busy", true)));
                item = new QueuedCommand(envelope, cancellation);
                queue.Enqueue(item);
                goto wakeAndReturn;
            }
        }
        // Serve revit.bridge.info directly off the bridge thread when host version metadata
        // is already cached, so concurrent health/liveness checks never stall behind long
        // Revit transactions or modal dialogs.
        if (fastInfoTelemetry is not null && RevitCommandRouter.TryBuildBridgeInfoFast(fastInfoTelemetry, out var fastInfo))
            return Task.FromResult(fastInfo);

        lock (queueGate)
        {
            if (disposed) return Task.FromResult(CommandResult.Failure("host_stopped", "Revit is shutting down.", NeverStartedProofRules.FailureDetails("host_stopped", true)));
            if (!DocumentLifecycleService.Allows(envelope.Method))
                return Task.FromResult(CommandResult.Failure("lifecycle_busy", "The local test-copy lifecycle holds the command queue. No document command was queued.", NeverStartedProofRules.FailureDetails("lifecycle_busy", true)));
            if (queue.Count >= 50) return Task.FromResult(CommandResult.Failure("host_busy", "Revit command queue is full.", NeverStartedProofRules.FailureDetails("host_busy", true)));
            item = new QueuedCommand(envelope, cancellation);
            queue.Enqueue(item);
        }
    wakeAndReturn:
        Wake();
        return item.Completion.Task;
    }

    public void Wake()
    {
        if (disposed) return;
        bool hasWork;
        lock (queueGate) hasWork = queue.Count > 0;
        if (!hasWork) return;
        var ev = externalEvent;
        if (ev is null) return;
        try
        {
            if (!ev.IsPending) ev.Raise();
        }
        catch (Exception ex) { Log.Write("ExternalEvent scheduling error: " + ex.Message); }
    }

    public void Execute(UIApplication app)
    {
        if (Interlocked.Exchange(ref executing, 1) != 0) return;
        try
        {
            RevitCommandRouter.CacheHostApplicationInfo(app.Application.VersionNumber, app.Application.VersionBuild);
            var count = 0;
            while (count++ < 4)
            {
                QueuedCommand? item;
                lock (queueGate)
                {
                    if (!queue.TryDequeue(out item)) break;
                    activeCommandMethod = item.Envelope.Method;
                    activeCommandStartedTicks = Stopwatch.GetTimestamp();
                    activeCommandStartedUtc = DateTimeOffset.UtcNow;
                }

                // Execute Revit UI/DB work completely outside queueGate so concurrent
                // bridge requests, disconnect monitors, health checks, and shutdown never block.
                try
                {
                    if (!DocumentLifecycleService.Allows(item.Envelope.Method))
                        item.Completion.TrySetResult(CommandResult.Failure("lifecycle_busy", "The lifecycle lease rejects this queued document command. No action was dispatched.", NeverStartedProofRules.FailureDetails("lifecycle_busy", true)));
                    else if (item.Cancellation.IsCancellationRequested || item.Envelope.DeadlineUnixMs < DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
                        item.Completion.TrySetResult(CommandResult.Failure("request_expired", "Request was cancelled or expired before execution; the model was not changed.", NeverStartedProofRules.FailureDetails("request_expired", true)));
                    else
                        RevitCommandRouter.DispatchQueued(app, item);
                }
                catch (Exception ex)
                {
                    item.Completion.TrySetResult(CommandResult.Failure("host_error", ex.Message, NeverStartedProofRules.FailureDetails("host_error", false)));
                    Log.Write(ex.ToString());
                }
                finally
                {
                    lock (queueGate)
                    {
                        activeCommandMethod = null;
                        activeCommandStartedTicks = 0;
                        activeCommandStartedUtc = null;
                        if (DocumentLifecycleService.ExitPosted)
                        {
                            // Return the API context immediately after PostCommand. Never
                            // dispatch another command in this ExternalEvent batch.
                            while (queue.TryDequeue(out var remaining))
                                remaining.Completion.TrySetResult(CommandResult.Failure("lifecycle_exit_posted", "Normal Revit exit has been posted. Read the durable lifecycle evidence; no queued command was dispatched.", NeverStartedProofRules.FailureDetails("lifecycle_exit_posted", true)));
                        }
                    }
                }

                if (DocumentLifecycleService.ExitPosted) break;
            }
        }
        finally
        {
            Volatile.Write(ref executing, 0);
        }
        // Promptly schedule any remaining queued items without waiting for an Idling tick.
        Wake();
    }

    public string GetName() => "RevitAuto AI serialized command queue";

    public void Dispose()
    {
        List<QueuedCommand> drained;
        lock (queueGate)
        {
            disposed = true;
            drained = [.. queue];
            queue.Clear();
        }
        foreach (var q in drained)
            q.Completion.TrySetResult(CommandResult.Failure("host_stopped", "Revit is shutting down.", NeverStartedProofRules.FailureDetails("host_stopped", true)));
    }
}
internal sealed class TcpCommandServer(RevitCommandHandler handler) : IDisposable
{
    private readonly CancellationTokenSource stop = new();
    private readonly ConcurrentDictionary<int, TcpClient> clients = new();
    private readonly SemaphoreSlim capacity = new(32);
    private BridgeSettings settings = RuntimeFiles.ReadSettings();
    private BridgeInstanceRegistration? registration;
    // Reading the status panel's counters must not resolve native API types.
    // The bridge still validates the actual loaded host before registration.
    private static readonly Lazy<BridgeInstanceIdentity> HostIdentity = new(CurrentIdentity);
    internal static BridgeInstanceIdentity Identity => HostIdentity.Value;
    private static BridgeInstanceIdentity CurrentIdentity()
    {
        using var process = Process.GetCurrentProcess();
        int major = typeof(UIApplication).Assembly.GetName().Version!.Major;
        return BridgeInstanceRules.Identify(2000 + major, process.Id, process.StartTime.ToUniversalTime());
    }
    private TcpListener? listener;
    internal static BridgeHealthCounters Health { get; } = new();
    private int connectionId;
    public int Port => settings.Port;
    internal string Token => settings.Token;
    private static string RegistrationPath => Path.Combine(RuntimeFiles.DirectoryPath, Identity.FileName);
    private static BridgeInstanceRegistration? ReadRegistration()
    {
        DocumentLifecycleStore.RequireNoAliases(RegistrationPath);
        return ModelingModePreference.ReadJson(RuntimeFiles.DirectoryPath, Identity.FileName) is { } json
            ? BridgeInstanceRules.Parse(Identity.FileName, json) : null;
    }
    private static TcpListener Bind(int port)
    {
        var bound = new TcpListener(IPAddress.Loopback, port);
        try
        {
            bound.Server.ExclusiveAddressUse = true;
            bound.Start();
            return bound;
        }
        catch { bound.Stop(); throw; }
    }
    public void Start()
    {
        var previous = ReadRegistration();
        if (BridgeInstanceRules.ResumeSecondary(previous, Identity, settings.Port, settings.Token))
            settings = settings with { Port = previous!.Port, Token = previous.Token };
        try { listener = Bind(settings.Port); }
        catch (SocketException ex) when (BridgeInstanceRules.TryFallback(settings.Port, ex.SocketErrorCode, out int fallback))
        {
            listener = Bind(fallback);
            settings = settings with
            {
                Port = ((IPEndPoint)listener.LocalEndpoint).Port,
                Token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32))
            };
        }
        try
        {
            if (!BridgeInstanceRules.ValidPort(settings.Port) || !BridgeInstanceRules.ValidToken(settings.Token))
                throw new InvalidOperationException("Invalid local bridge registration.");
            var record = new BridgeInstanceRegistration(Identity, settings.Port, settings.Token, BridgeInstanceRules.Utc(DateTime.UtcNow));
            DocumentLifecycleStore.RequireNoAliases(RegistrationPath);
            if (!ModelingModePreference.Store(RuntimeFiles.DirectoryPath, Identity.FileName, record.ToPrivateFile()))
                throw new IOException("Local bridge registration failed.");
            registration = record;
            _ = Task.Run(AcceptLoop);
            Log.Write($"Bridge listening on 127.0.0.1:{settings.Port}; PID={Environment.ProcessId}.");
        }
        catch { listener.Stop(); throw; }
    }
    // Only final shutdown unregisters. HotStop merely disposes the old listener, leaving
    // its identity in place for HotStart (including a rollback to the previous core).
    internal void RemoveInstanceRegistration()
    {
        if (!stop.IsCancellationRequested || registration is null) return;
        try
        {
            if (ReadRegistration() == registration) File.Delete(RegistrationPath);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or BridgeException)
        { Log.Write("Bridge registration retained for stale detection during shutdown."); }
    }
    private async Task AcceptLoop()
    {
        var reportedAcceptError = false;
        try
        {
            while (!stop.IsCancellationRequested)
            {
                TcpClient client;
                try
                {
                    client = await listener!.AcceptTcpClientAsync(stop.Token);
                    reportedAcceptError = false;
                }
                catch (SocketException ex) when (!stop.IsCancellationRequested)
                {
                    if (!reportedAcceptError)
                        Log.Write($"Bridge accept failed ({ex.SocketErrorCode}); retrying the local listener.");
                    reportedAcceptError = true;
                    await Task.Delay(TimeSpan.FromMilliseconds(150), stop.Token);
                    continue;
                }
                if (stop.IsCancellationRequested || !await capacity.WaitAsync(TimeSpan.FromMilliseconds(500), stop.Token)) { client.Dispose(); continue; }
                var id = Interlocked.Increment(ref connectionId);
                clients[id] = client;
                _ = Serve(client, id);
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException or SocketException) { }
    }
    private async Task Serve(TcpClient client, int id)
    {
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
        lifetime.CancelAfter(TimeSpan.FromMinutes(3));
        try
        {
            var stream = client.GetStream(); // The client owns it through error reporting and final disposal.
            using var reader = new StreamReader(stream, new UTF8Encoding(false, true), leaveOpen: true);
            using var writer = new StreamWriter(stream, new UTF8Encoding(false), leaveOpen: true) { AutoFlush = true };
            var frame = await BridgeFraming.ReadAsync(reader, lifetime.Token);
            if (frame is not { } message || message.TrailingInput) return;
            using var json = JsonDocument.Parse(message.Text);
            var root = json.RootElement;
            var token = JsonDefaults.String(root, "token") ?? "";
            if (!CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(token), Encoding.UTF8.GetBytes(settings.Token)))
            { await writer.WriteLineAsync(CommandResult.Failure("unauthorized", "Local bridge authentication failed.").Serialize()); return; }
            if (!BridgeInstanceRules.AllowsEnvelope(root, Identity))
            { await writer.WriteLineAsync(CommandResult.Failure("target_identity_mismatch", "The selected Revit instance changed; no command was queued.").Serialize()); return; }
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
                // Detect client cancellation/disconnection so queued writes cannot execute later unnoticed.
                var disconnected = reader.ReadAsync(new char[1].AsMemory(), lifetime.Token).AsTask();
                if (await Task.WhenAny(task, disconnected) == disconnected) { lifetime.Cancel(); return; }
            }
            var result = await task;
            if (!string.Equals(envelope.Method, "revit.bridge.info", StringComparison.Ordinal))
                Health.Record(result, started);
            await writer.WriteLineAsync(result.Serialize());
        }
        catch (Exception ex)
        {
            if (ex is not OperationCanceledException && !stop.IsCancellationRequested)
            {
                Log.Write("Bridge request rejected: " + ex.Message);
                try
                {
                    var result = CommandResult.Failure(ex is BridgeException b ? b.Code : "bridge_error", ex.Message).Serialize();
                    await client.GetStream().WriteAsync(Encoding.UTF8.GetBytes(result + "\n"), stop.Token);
                }
                catch { }
            }
        }
        finally { lifetime.Cancel(); client.Dispose(); clients.TryRemove(id, out _); capacity.Release(); }
    }
    public void Dispose()
    {
        stop.Cancel(); listener?.Stop();
        foreach (var client in clients.Values) client.Dispose();
    }
}

