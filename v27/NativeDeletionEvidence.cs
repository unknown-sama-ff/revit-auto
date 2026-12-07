using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class NativeDeletionEvidence
{
    // Bounded core API snapshot. A deleted object is no longer resolvable in DocumentChanged.
    // Unreadable or out-of-budget fingerprints are left unknown rather than guessed.
    internal static NativeDeletionBaseline Capture(Document doc)
    {
        const int limit = 20000;
        List<NativeDeletionFingerprint> evidence = [];
        bool complete = true;
        try
        {
            foreach (var element in new FilteredElementCollector(doc).WhereElementIsNotElementType())
            {
                if (evidence.Count >= limit) { complete = false; break; }
                try
                {
                    var type = element.GetType();
                    evidence.Add(new(element.Id.Value, element.Category is not null,
                        type.FullName ?? string.Empty, type.Assembly == typeof(Element).Assembly));
                }
                catch (Exception) { complete = false; }
            }
        }
        catch (Exception) { complete = false; }
        return new(evidence.ToArray(), complete);
    }
}
