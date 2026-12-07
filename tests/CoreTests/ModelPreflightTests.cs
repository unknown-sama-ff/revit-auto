using RevitAutoV27;

internal static class ModelPreflightTests
{
    internal static void Run(Action<string, Action> test)
    {
        const string tracker = "Autodesk.Revit.DB.AutomaticJoinTracker";
        static void Check(bool value) { if (!value) throw new Exception("Unexpected model preflight evidence."); }
        test("native deletion partition requires exact pre-event API fingerprint and keeps raw event counts", () =>
        {
            var receipt = new NativeChangeReceipt("test-session", 0);
            receipt.LoadDeletionBaseline(new([
                new(1, false, tracker, true), new(2, true, tracker, true),
                new(3, false, tracker, false), new(4, false, "Autodesk.Revit.DB.Element", true),
                new(5, false, tracker, true), new(6, false, tracker, true)
            ], false));
            receipt.Record("test-session", 1, "TransactionCommitted", ["fixture"], [5], [6], [1,2,3,4,5,6,7]);
            var observed = receipt.Snapshot(1,"committed",[],[]);
            var result = observed.DeletionClassification;
            Check(observed.ObservedDeletedElementIds.Length == 7 && observed.Events.Single().DeletedCount == 7);
            Check(result.InternalDerivedElementIds.SequenceEqual(new long[]{1}));
            Check(result.BusinessElementIds.SequenceEqual(new long[]{2}));
            Check(result.UnknownElementIds.SequenceEqual(new long[]{3,4,5,6,7}));
            Check(!result.BaselineComplete && !observed.SideEffectsVerified);
        });
        test("native deletion baseline may not be installed after the first event", () =>
        {
            var receipt = new NativeChangeReceipt("test-session", 0);
            receipt.Record("test-session", 1, "TransactionCommitted", ["fixture"], [], [], [1]);
            try { receipt.LoadDeletionBaseline(new([new(1,false,tracker,true)], true)); }
            catch (InvalidOperationException) { return; }
            throw new Exception("Late fingerprint was accepted.");
        });
        test("outlier bounds distinguish true planar or vertical separation from overlapping envelopes", () =>
        {
            var a = new OutlierBounds(0,0,0,5,5,5);
            var b = new OutlierBounds(8,9,0,10,10,4);
            var c = new OutlierBounds(4,4,17,9,9,18);
            Check(a.PlanGap(b)==5 && a.VerticalGap(b)==0 && b.Gap(a)==5);
            Check(a.PlanGap(c)==0 && a.VerticalGap(c)==12 && a.Gap(c)==12);
            Check(OutlierBounds.Envelope([a,b,c]) == new OutlierBounds(0,0,0,10,10,18));
        });
    }
}
