using System.Diagnostics;
using System.Text;
using System.Text.Json;
using RevitAutoV27;

internal static class BridgeRuntimeHealthTests
{
    private static BridgeFrame? Read(string input, int limit = BridgeFraming.MaxCharacters) =>
        BridgeFraming.ReadAsync(new StringReader(input), CancellationToken.None, limit).GetAwaiter().GetResult();

    internal static void Frames()
    {
        if (Read("one\r\n",4) != new BridgeFrame("one\r",false) ||
            Read("unfinished") is not null || Read("one\ntwo") != new BridgeFrame("one",true))
            throw new Exception("Framing, EOF, CRLF, or extra-input contract changed.");
        var wide = new string('测',4095) + "BIM";
        if (Read(wide + "\n",wide.Length) != new BridgeFrame(wide,false))
            throw new Exception("Chunk boundary or exact limit failed.");
        try { Read(wide + "\n",wide.Length - 1); }
        catch(BridgeException ex) when(ex.Code=="request_too_large") { return; }
        throw new Exception("Framing failed to enforce a hard limit.");
    }

    internal static void Cancellation()
    {
        using var cancel = new CancellationTokenSource();
        cancel.Cancel();
        using var reader = new StreamReader(new MemoryStream("command\n"u8.ToArray()));
        try { BridgeFraming.ReadAsync(reader, cancel.Token).GetAwaiter().GetResult(); }
        catch (OperationCanceledException) { return; }
        throw new Exception("Buffered framing did not preserve stream cancellation.");
    }

    internal static void Counters()
    {
        var stats = new BridgeHealthCounters();
        var started = Stopwatch.GetTimestamp();
        if (stats.Snapshot().Completed != 0 || stats.Snapshot().LastErrorUtc is not null)
            throw new Exception("An empty health snapshot must not guess an error.");
        stats.Record(CommandResult.Failure("internal-token-fixture","private source location"),started);
        for (int i=0;i<64;i++) stats.Record(CommandResult.Success(),started);
        var first = stats.Snapshot();
        if (first is not {Completed:65,Failed:1,RecentSampleCount:64,RecentFailures:0,LastErrorCategory:"rejected"}
            || first.LastErrorUtc is null || JsonSerializer.Serialize(first).Contains("private"))
            throw new Exception("Health failed to bound or redact history.");
        Parallel.For(0,1000,_=>stats.Record(CommandResult.Failure("host_busy","hidden"),started));
        if(stats.Snapshot() is not {Completed:1065,Failed:1001,RecentFailures:64,LastErrorCategory:"busy"})
            throw new Exception("Concurrent totals diverged.");
    }

    internal static void Benchmark()
    {
        static async ValueTask<string?> Old(TextReader reader)
        {
            var one = new char[1];
            var line = new StringBuilder();
            while (await reader.ReadAsync(one.AsMemory(), CancellationToken.None) != 0)
            {
                if (one[0]=='\n') return line.ToString();
                if (line.Length>2*1024*1024) throw new InvalidDataException();
                line.Append(one[0]);
            }
            return null;
        }
        var frame = JsonSerializer.Serialize(Enumerable.Range(0,16000)
            .Select(i => new { elementId = i, label = "BIM" + (char)0x4E00 }));
        var wire = Encoding.UTF8.GetBytes(frame + "\n");
        (double Ms, long Bytes) Run(bool buffered)
        {
            const int count=16;
            var started=Stopwatch.GetTimestamp();
            var mem=GC.GetAllocatedBytesForCurrentThread();
            for(int i=0;i<count;i++)
            {
                using var reader=new StreamReader(new MemoryStream(wire), new UTF8Encoding(false,true));
                string? actual=buffered
                    ? BridgeFraming.ReadAsync(reader,CancellationToken.None).GetAwaiter().GetResult()?.Text
                    : Old(reader).GetAwaiter().GetResult();
                if(actual!=frame) throw new Exception("Benchmark frame bytes changed.");
            }
            return (Stopwatch.GetElapsedTime(started).TotalMilliseconds, GC.GetAllocatedBytesForCurrentThread()-mem);
        }
        Run(false); Run(true);
        Console.WriteLine($"bytes={wire.Length}; frames=16; runs=7; native-runtime={Environment.Version}");
        var old = new List<(double Ms,long Bytes)>(); var updated = new List<(double Ms,long Bytes)>();
        for(int i=0;i<7;i++)
        {
            if(i%2==0) { old.Add(Run(false)); updated.Add(Run(true)); }
            else { updated.Add(Run(true)); old.Add(Run(false)); }
        }
        Console.WriteLine($"baseline_ms={old.Select(x=>x.Ms).Order().ElementAt(3):F3}; current_ms={updated.Select(x=>x.Ms).Order().ElementAt(3):F3}; baseline_alloc_bytes={old.Select(x=>x.Bytes).Order().ElementAt(3)}; current_alloc_bytes={updated.Select(x=>x.Bytes).Order().ElementAt(3)}");
    }
}
