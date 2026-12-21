using System.Reflection;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class ApiHelpService
{
    internal static object Read(UIApplication app, JsonElement parameters)
    {
        var request = ApiHelpRules.Parse(parameters);
        // Fixed references only: neither assembly resolution nor reflection targets come from caller text.
        var allowed = new[] { typeof(Document).Assembly, typeof(UIApplication).Assembly };
        var selected = allowed.Where(a => request.Assembly == "all" || a.GetName().Name == request.Assembly).ToArray();
        try
        {
            var exports = selected.SelectMany(a => a.GetExportedTypes().Where(t => t.Assembly == a));
            var result = ApiHelpRules.Describe(request, exports);
            return new
            {
                revitVersion = app.Application.VersionNumber, revitBuild = app.Application.VersionBuild,
                assemblies = selected.Select(a => new { name = a.GetName().Name, version = a.GetName().Version?.ToString() }).ToArray(),
                request.Mode, result.Status, result.TotalCount, result.Truncated, request.Offset, request.Limit,
                result.Types, result.Candidates, result.Type, result.Members
            };
        }
        catch (Exception error) when (error is ReflectionTypeLoadException or TypeLoadException or FileLoadException
            or FileNotFoundException or BadImageFormatException or NotSupportedException)
        {
            // Never report partial type coverage or echo loader diagnostics that can contain local paths.
            throw new BridgeException("api_help_metadata_unavailable", "The selected Revit API metadata could not be read completely.");
        }
    }
}
