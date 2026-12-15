using System.Diagnostics;
using System.Text;

namespace RevitAutoV27;

internal readonly record struct BridgeFrame(string Text, bool TrailingInput);

internal static class BridgeFraming
{
    internal const int MaxCharacters = 2 * 1024 * 1024;

    // One request per connection. Never dispatch a frame followed by a second
    // request already received in the same read.
    internal static async ValueTask<BridgeFrame?> ReadAsync(TextReader reader, CancellationToken cancellation, int max = MaxCharacters)
    {
        var buffer = new char[4096];
        var text = new StringBuilder();
        while (true)
        {
            int read = await reader.ReadAsync(buffer.AsMemory(), cancellation).ConfigureAwait(false);
            if (read == 0) return null;
            int newline = Array.IndexOf(buffer, '\n', 0, read);
            int count = newline < 0 ? read : newline;
            if (count > max - text.Length)
                throw new BridgeException("request_too_large", "Bridge requests must be at most 2 Mi characters.");
            text.Append(buffer, 0, count);
            if (newline >= 0) return new BridgeFrame(text.ToString(), newline + 1 < read);
        }
    }
}

internal sealed record BridgeHealthSnapshot(long Completed, long Failed, int RecentSampleCount,
    int RecentFailures, long RecentMaxDurationMs, string? LastErrorCategory, DateTimeOffset? LastErrorUtc);

internal sealed class BridgeHealthCounters
{
    private const int Capacity = 64;
    private readonly object gate = new();
    private readonly (bool Failed, long DurationMs)[] recent = new (bool, long)[Capacity];
    private long completed, failed;
    private string? lastCategory;
    private DateTimeOffset? lastErrorUtc;

    internal void Record(CommandResult result, long started)
    {
        long duration = Math.Max(0L, (long)Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        lock (gate)
        {
            recent[(int)(completed % Capacity)] = (!result.Ok, duration);
            completed++;
            if (result.Ok) return;
            failed++;
            // Do not expose a native message, params, file paths, or arbitrary codes.
            lastCategory = result.Error?.Code switch
            {
                "host_busy" or "lifecycle_busy" => "busy",
                "request_expired" => "expired",
                "host_stopped" => "stopped",
                "host_error" => "host_error",
                _ => "rejected"
            };
            lastErrorUtc = DateTimeOffset.UtcNow;
        }
    }

    internal BridgeHealthSnapshot Snapshot()
    {
        lock (gate)
        {
            int count = (int)Math.Min(completed, Capacity);
            int errors = 0;
            long max = 0;
            for (int i = 0; i < count; i++)
            {
                if (recent[i].Failed) errors++;
                max = Math.Max(max, recent[i].DurationMs);
            }
            return new(completed, failed, count, errors, max, lastCategory, lastErrorUtc);
        }
    }
}
