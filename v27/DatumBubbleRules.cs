using System.Text.Json;

namespace RevitAutoV27;

internal static class DatumBubbleRules
{
    internal const string Operation = "move_datum_bubble";
    internal sealed record Move(long ViewId, long ElementId, int End, int Scale, string Extent,
        double X, double Y, string Along, double Delta, double? Stagger=null, long? BayLeft=null, long? BayRight=null, double? PriorGridStagger=null);
    private static BridgeException Invalid(string message) => new("invalid_datum_bubble", message);

    internal sealed record ExtentWitness(long Id, string Uid, long ViewId, string ViewUid, int Scale,
        long TemplateId, string Name, string ViewName, bool Pinned);
    internal static long? VerifiedExtent(ExtentWitness? before, ExtentWitness? after, long viewId) =>
        before is { Id: >0, Name: "ExtentElem" } && before.Id!=viewId && before.ViewId==viewId &&
        !string.IsNullOrWhiteSpace(before.Uid) && !string.IsNullOrWhiteSpace(before.ViewUid) && before==after
            ? before.Id : null;

    // A view-specific display edit may report only the actual owner-view
    // ExtentElem. Require the complete raw event (not an incomplete business
    // id projection), a sealed pre/post witness and no other changed id.
    internal static bool CacheOnly(NativeChangeEvidence raw,long? extentId) =>
        extentId is >0 && raw.CaptureComplete && raw.RevisionCoverageComplete &&
        raw.ElementEvidenceComplete && !raw.ElementIdsTruncated && !raw.EventMetadataTruncated &&
        raw.ObservedEventCount==1 && raw.Events.Length==1 &&
        raw.Events[0] is {AddedCount:0,DeletedCount:0,ModifiedCount:1} &&
        raw.ObservedAddedElementIds.Length==0 && raw.ObservedDeletedElementIds.Length==0 &&
        raw.ObservedModifiedElementIds.Length==1 && raw.ObservedModifiedElementIds[0]==extentId;

    public static Move Parse(JsonElement op)
    {
        if (op.ValueKind != JsonValueKind.Object || JsonDefaults.String(op,"operationType") != Operation)
            throw Invalid("Expected a datum bubble move.");
        var fields = op.EnumerateObject().Select(p=>p.Name).ToArray();
        if (fields.Distinct().Count() != fields.Length ||
            fields.Any(f=>f is not ("operationType" or "id" or "viewId" or "elementId" or "end" or
                "expectedScale" or "expectedExtent" or "expectedXMm" or "expectedYMm" or "along" or "deltaMm" or "staggerMm" or "expectedGridStaggerMm" or "bayLeftGridId" or "bayRightGridId")))
            throw Invalid("Unexpected or duplicate datum field.");
        var view = JsonDefaults.Int64(op,"viewId");
        var datum = JsonDefaults.Int64(op,"elementId");
        var stagger=JsonDefaults.Double(op,"staggerMm");
        if (op.TryGetProperty("staggerMm",out _) && (stagger==null || Math.Abs(stagger.Value) is <0.1 or >40))
            throw Invalid("Requested transverse leader shift must be 0.1 to 40 signed paper mm.");
        var bay=op.TryGetProperty("bayLeftGridId",out _) || op.TryGetProperty("bayRightGridId",out _);
        var left=JsonDefaults.Int64(op,"bayLeftGridId");
        var right=JsonDefaults.Int64(op,"bayRightGridId");
        if (view is not (>0 and <=9007199254740991) || datum is not (>0 and <=9007199254740991) || datum==view ||
            JsonDefaults.Int64(op,"end") is not long end || end is not (0 or 1) ||
            JsonDefaults.Int64(op,"expectedScale") is not long scale || scale is <1 or >24000 ||
            JsonDefaults.String(op,"expectedExtent") is not string extent || extent is not ("Model" or "ViewSpecific") ||
            JsonDefaults.String(op,"along") is not string axis || axis is not ("x" or "y") ||
            JsonDefaults.Double(op,"expectedXMm") is not double x || Math.Abs(x)>1e8 ||
            JsonDefaults.Double(op,"expectedYMm") is not double y || Math.Abs(y)>1e8 ||
            JsonDefaults.Double(op,"deltaMm") is not double delta || Math.Abs(delta)>(bay?250:40) || Math.Abs(delta)<0.1 && !(delta==0 && stagger!=null))
            throw Invalid("Use an existing view and datum, visible end 0/1, scale, extent, original paper XY, axis x/y and signed paper delta of 0.1 to 40 mm.");
        if (bay && (left is not (>0 and <=9007199254740991) || right is not (>0 and <=9007199254740991) ||
            left==right || left==datum || right==datum || left==view || right==view ||
            axis!="x" || extent!="ViewSpecific" || stagger==null || Math.Abs(delta)<0.1))
            throw Invalid("A level bay requires two distinct visible grid ids and the unchanged existing leader stagger.");
        var prior=JsonDefaults.Double(op,"expectedGridStaggerMm");
        if (op.TryGetProperty("expectedGridStaggerMm",out _) &&
            (bay || extent!="ViewSpecific" || stagger==null || prior==null || Math.Abs(prior.Value) is <0.1 or >40 ||
             delta==0 && Math.Abs(prior.Value-stagger.Value)<0.1))
            throw Invalid("Repositioning a grid leader requires its existing measured stagger and a different target.");
        return new(view.Value,datum.Value,(int)end,(int)scale,extent,x,y,axis,delta,stagger,left,right,prior);
    }

    // Reserve space for a horizontal leader on the left and the name on
    // the right. This verifies empty grid spacing, not rendered glyph bounds.
    public static bool InsideBay(double x,double left,double right) =>
        double.IsFinite(x) && double.IsFinite(left) && double.IsFinite(right) &&
        x-left>=18 && right-x>=50;

    public static void ValidatePlan(IReadOnlyList<JsonElement> operations)
    {
        if (!operations.Any(row=>JsonDefaults.String(row,"operationType")==Operation)) return;
        if (operations.Count>64) throw Invalid("Limit a single-view plan to 64 datum ends.");
        var moves = operations.Select(Parse).ToArray();
        if (moves.Any(m=>m.ViewId!=moves[0].ViewId || m.Scale!=moves[0].Scale ||
            m.BayLeft!=moves[0].BayLeft || m.BayRight!=moves[0].BayRight) ||
            moves.Select(m=>m.ElementId).Distinct().Count()!=moves.Length)
            throw Invalid("One view at one scale and at most one end per datum per reviewed plan.");
    }
}
