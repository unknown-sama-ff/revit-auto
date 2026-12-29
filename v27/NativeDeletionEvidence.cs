using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class NativeDeletionEvidence
{
    // Scalable two-tier pre-write deletion fingerprint capture:
    //  1) Always fingerprint explicit operation target IDs and their direct dependents first
    //     so commercial models > 20,000 elements never lose provenance on targeted edits/deletes.
    //  2) Fill remaining budget from model elements (capped at 20,000) with deterministic disposal.
    internal static NativeDeletionBaseline Capture(Document doc, IEnumerable<long>? priorityTargetIds = null)
    {
        const int limit = 20000;
        List<NativeDeletionFingerprint> evidence = [];
        var seen = new HashSet<long>();
        bool complete = true;

        void TryRecord(Element? element)
        {
            if (element is null || !element.IsValidObject) return;
            var id = element.Id.Value;
            if (!seen.Add(id)) return;
            var type = element.GetType();
            evidence.Add(new(id, element.Category is not null,
                type.FullName ?? string.Empty, type.Assembly == typeof(Element).Assembly));
        }

        try
        {
            if (priorityTargetIds is not null)
            {
                foreach (var targetId in priorityTargetIds)
                {
                    if (evidence.Count >= limit) { complete = false; break; }
                    if (targetId <= 0) continue;
                    try
                    {
                        var el = doc.GetElement(new ElementId(targetId));
                        TryRecord(el);
                        if (el is { IsValidObject: true })
                        {
                            foreach (var depId in el.GetDependentElements(null))
                            {
                                if (evidence.Count >= limit) { complete = false; break; }
                                if (seen.Contains(depId.Value)) continue;
                                TryRecord(doc.GetElement(depId));
                            }
                        }
                    }
                    catch (Exception) { complete = false; }
                }
            }

            if (evidence.Count < limit)
            {
                using (var _fec = new FilteredElementCollector(doc))
                foreach (var element in _fec.WhereElementIsNotElementType())
                {
                    if (seen.Contains(element.Id.Value)) continue;
                    if (evidence.Count >= limit) { complete = false; break; }
                    try { TryRecord(element); }
                    catch (Exception) { complete = false; }
                }
            }
        }
        catch (Exception) { complete = false; }
        return new(evidence.ToArray(), complete);
    }
}
