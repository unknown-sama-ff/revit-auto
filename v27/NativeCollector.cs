using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class NativeCollector
{
    internal static TResult Run<TResult>(Document doc, Func<FilteredElementCollector, TResult> query)
    {
        using var collector = new FilteredElementCollector(doc);
        return query(collector);
    }

    internal static TResult Run<TResult>(Document doc, ElementId viewId, Func<FilteredElementCollector, TResult> query)
    {
        using var collector = new FilteredElementCollector(doc, viewId);
        return query(collector);
    }

    internal static TResult Run<TResult>(Document doc, ICollection<ElementId> elementIds, Func<FilteredElementCollector, TResult> query)
    {
        using var collector = new FilteredElementCollector(doc, elementIds);
        return query(collector);
    }

    internal static bool HasGeometry(Element element)
    {
        using var options = new Options();
        using var geometry = element.get_Geometry(options);
        return geometry is not null;
    }
}
