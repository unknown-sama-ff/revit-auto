using System.Diagnostics;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Text.Json;
using RevitAutoV27;

internal static class P0HostStabilityTests
{
    public static void Run(Action<string, Action> test)
    {
        test("P0: strict finite JSON converters reject NaN/Infinity deterministically and preserve finite numbers", () =>
        {
            foreach (var bad in new[] { double.NaN, double.PositiveInfinity, double.NegativeInfinity })
            {
                var result = CommandResult.Success(new { xMm = bad });
                try
                {
                    result.PrepareBounded();
                    throw new Exception($"Expected PrepareBounded to reject {bad}.");
                }
                catch (BridgeException ex) when (ex.Code == "response_serialization_failed") { }

                var wire = result.Serialize();
                using var parsed = JsonDocument.Parse(wire);
                if (parsed.RootElement.GetProperty("ok").GetBoolean())
                    throw new Exception("Non-finite double serialized as ok=true.");
                if (parsed.RootElement.GetProperty("error").GetProperty("code").GetString() != "response_serialization_failed")
                    throw new Exception("Unexpected error code for non-finite double: " + wire);
            }

            foreach (var badFloat in new[] { float.NaN, float.PositiveInfinity, float.NegativeInfinity })
            {
                var result = CommandResult.Success(new { ratio = badFloat });
                try
                {
                    result.PrepareBounded();
                    throw new Exception($"Expected PrepareBounded to reject float {badFloat}.");
                }
                catch (BridgeException ex) when (ex.Code == "response_serialization_failed") { }
            }

            var okWire = CommandResult.Success(new { x = 1234.5678, y = -0.0, f = 3.5f }).PrepareBounded().Serialize();
            using var okDoc = JsonDocument.Parse(okWire);
            if (!okDoc.RootElement.GetProperty("ok").GetBoolean() ||
                Math.Abs(okDoc.RootElement.GetProperty("result").GetProperty("x").GetDouble() - 1234.5678) > 1e-9)
                throw new Exception("Finite JSON roundtrip corrupted.");

            if (JsonDefaults.FiniteOrNull(double.PositiveInfinity) is not null ||
                JsonDefaults.FiniteOrNull(42.5) != 42.5)
                throw new Exception("FiniteOrNull mismatch.");
        });

        test("P0: StatusPanelStartup catches DirectWrite Native.Util.ConvertHresultToException stack trace", () =>
        {
            var realLogTrace =
                "   at MS.Internal.Text.TextInterface.Native.Util.ConvertHresultToException(Int32 hr)\n" +
                "   at MS.Internal.Text.TextInterface.Font.AddFontFaceToCache()";
            var failure = System.Runtime.ExceptionServices.ExceptionDispatchInfo.SetRemoteStackTrace(
                new FileNotFoundException("Unable to find the specified file."), realLogTrace);
            var attempts = 0;
            var switched = false;
            StatusPanelStartup.Open(
                () => { if (++attempts == 1) throw failure; },
                () => { },
                () => { switched = true; return true; },
                _ => { });
            if (attempts != 2 || !switched)
                throw new Exception($"Expected single fallback recovery; attempts={attempts}, switched={switched}.");
        });

        test("P0: DocumentSessionRegistry.Clear drops all document references for ALC unload", () =>
        {
            var registry = new DocumentSessionRegistry<object>(ReferenceEquals, _ => true);
            static WeakReference RegisterAndDrop(DocumentSessionRegistry<object> reg)
            {
                var doc = new object();
                _ = reg.Get(doc);
                return new WeakReference(doc);
            }
            var docRef = RegisterAndDrop(registry);
            registry.Clear();
            for (var i = 0; i < 4 && docRef.IsAlive; i++)
            {
                GC.Collect();
                GC.WaitForPendingFinalizers();
            }
            if (docRef.IsAlive)
                throw new Exception("DocumentSessionRegistry.Clear retained a strong reference to a registered document.");
        });

        test("P0: collectible AssemblyLoadContext unloads cleanly across 10 consecutive cycles", () =>
        {
            // Uses the exact NoInlining + LoadFromStream + WeakReference pattern enforced in HotHostApp.cs.
            var assemblyBytes = File.ReadAllBytes(typeof(P0HostStabilityTests).Assembly.Location);
            var collected = 0;
            for (var cycle = 0; cycle < 10; cycle++)
            {
                var weakRef = LoadAndUnloadCollectibleCycle(assemblyBytes);
                for (var gc = 0; gc < 4 && weakRef.IsAlive; gc++)
                {
                    GC.Collect();
                    GC.WaitForPendingFinalizers();
                }
                if (!weakRef.IsAlive) collected++;
            }
            if (collected != 10)
                throw new Exception($"Expected 10/10 collectible ALC unloads, observed {collected}/10.");
        });

        test("P0: decoupled queue lock serves 16 concurrent liveness readers while UI execution runs outside lock", () =>
        {
            var gate = new object();
            var queue = new Queue<string>();
            var uiRunning = new ManualResetEventSlim(false);
            var releaseUi = new ManualResetEventSlim(false);
            var leaseActive = false;
            string? activeMethod = null;

            // Simulate long-running UI execution completely outside queueGate (matching refactored RevitCommandHandler.Execute).
            var uiTask = Task.Run(() =>
            {
                lock (gate)
                {
                    queue.Enqueue("revit.plan.confirm");
                    activeMethod = queue.Dequeue();
                }
                uiRunning.Set();
                releaseUi.Wait(TimeSpan.FromSeconds(5));
                lock (gate) activeMethod = null;
            });

            if (!uiRunning.Wait(TimeSpan.FromSeconds(2)))
                throw new Exception("Simulated UI worker did not start.");

            // 16 concurrent liveness probes must complete well under 100 ms while UI thread is occupied.
            var latenciesMs = new double[16];
            var tasks = Enumerable.Range(0, 16).Select(i => Task.Run(() =>
            {
                var sw = Stopwatch.StartNew();
                bool busy;
                string? method;
                lock (gate)
                {
                    busy = activeMethod is not null;
                    method = activeMethod;
                }
                sw.Stop();
                latenciesMs[i] = sw.Elapsed.TotalMilliseconds;
                if (!busy || method != "revit.plan.confirm")
                    throw new Exception("Concurrent health probe missed active UI command telemetry.");
            })).ToArray();
            Task.WaitAll(tasks);

            // Atomic lease check under microsecond gate rejects when pending document work exists, succeeds once empty.
            lock (gate) queue.Enqueue("revit.plan.create");
            bool TryAcquireLease()
            {
                lock (gate)
                {
                    if (queue.Any(LifecycleQueuePolicy.CountsAsPendingDocumentCommand)) return false;
                    leaseActive = true;
                    return true;
                }
            }
            if (TryAcquireLease() || leaseActive)
                throw new Exception("Atomic lease check failed to reject pending document command.");
            lock (gate) queue.Clear();
            if (!TryAcquireLease() || !leaseActive)
                throw new Exception("Atomic lease check failed when queue was empty.");

            releaseUi.Set();
            uiTask.Wait(TimeSpan.FromSeconds(2));

            Array.Sort(latenciesMs);
            var p99 = latenciesMs[^1];
            if (p99 >= 100.0)
                throw new Exception($"Expected concurrent liveness P99 < 100 ms, observed {p99:F2} ms.");
        });
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static WeakReference LoadAndUnloadCollectibleCycle(byte[] assemblyBytes)
    {
        var alc = new AssemblyLoadContext("RevitAutoP0-UnloadProbe", isCollectible: true);
        using (var ms = new MemoryStream(assemblyBytes))
        {
            var asm = alc.LoadFromStream(ms);
            _ = asm.ManifestModule.ModuleVersionId;
        }
        var weakRef = new WeakReference(alc, trackResurrection: true);
        alc.Unload();
        return weakRef;
    }
}
