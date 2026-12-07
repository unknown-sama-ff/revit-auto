namespace RevitAutoV27;

// Operation outcomes only; the native event receipt remains independent evidence.
internal sealed record OperationReceipt(List<long> Created, List<long> Changed)
{
    public object? Evidence { get; init; }
    // Called before assimilating the containing transaction group; failures can still roll back.
    internal Action? VerifyBimReadback { get; init; }
    // Some native operations can replace their reviewed element while preserving
    // the business operation. Keep the actual result ID and the bounded readback
    // expectation alongside the ordinary created/changed receipt.
    public long? ResultingElementId { get; init; }
    public object? ReadbackBinding { get; init; }
    public static OperationReceipt New(long elementId) => new([elementId], []);
    public static OperationReceipt ForParameter(long elementId, string parameter, bool writePerformed)
    {
        if (elementId <= 0 || string.IsNullOrWhiteSpace(parameter))
            throw new ArgumentException("A parameter outcome requires a real element ID and parameter name.");
        return new([], writePerformed ? [elementId] : [])
        {
            Evidence = new
            {
                elementId, parameter,
                outcome = writePerformed ? "write_performed" : "no_change",
                parameterWritePerformed = writePerformed,
                noOp = !writePerformed,
                nativeReadbackVerified = false,
                sideEffectsVerified = false
            }
        };
    }
}
