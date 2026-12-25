using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Structure;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class RebarAuditService
{
    public const string Feature = "rebar-audit-v1";
    private const double MmPerFoot = 304.8;

    public static object Audit(UIApplication app, JsonElement parameters)
    {
        var doc = app.ActiveUIDocument?.Document ?? throw new BridgeException("no_active_document", "Open a project first.");
        var minCoverMm = parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("minCoverMm", out var c) && c.ValueKind == JsonValueKind.Number
            ? Math.Clamp(c.GetDouble(), 5.0, 200.0) : 20.0;
        var minClearSpacingMm = parameters.ValueKind == JsonValueKind.Object && parameters.TryGetProperty("minClearSpacingMm", out var s) && s.ValueKind == JsonValueKind.Number
            ? Math.Clamp(s.GetDouble(), 10.0, 200.0) : 25.0;

        var bars = new FilteredElementCollector(doc)
            .OfClass(typeof(Rebar))
            .WhereElementIsNotElementType()
            .Cast<Rebar>()
            .ToList();

        var findings = new List<object>();
        var orphanCount = 0;
        var spacingViolationCount = 0;
        var coverViolationCount = 0;
        double totalWeightKg = 0;

        foreach (var bar in bars)
        {
            var hostId = bar.GetHostId();
            var host = hostId != ElementId.InvalidElementId ? doc.GetElement(hostId) : null;
            if (host is null)
            {
                orphanCount++;
                findings.Add(new { rebarId = bar.Id.Value, uniqueId = bar.UniqueId, issue = "missing_host", severity = "Blocker" });
            }

            var barType = doc.GetElement(bar.GetTypeId()) as RebarBarType;
            var diaMm = barType is not null ? barType.BarNominalDiameter * MmPerFoot : 0.0;
            var totalLenMm = bar.TotalLength * MmPerFoot;
            if (diaMm > 0 && totalLenMm > 0)
            {
                // Standard steel unit weight: 0.006165 * d(mm)^2 kg/m
                totalWeightKg += 0.006165 * diaMm * diaMm * (totalLenMm / 1000.0) * Math.Max(1, bar.Quantity);
            }

            if (bar.Quantity > 1)
            {
                try
                {
                    var spacingMm = bar.MaxSpacing * MmPerFoot;
                    var clearSpacingMm = spacingMm - diaMm;
                    if (spacingMm > 0 && clearSpacingMm < minClearSpacingMm - 0.5)
                    {
                        spacingViolationCount++;
                        findings.Add(new
                        {
                            rebarId = bar.Id.Value,
                            uniqueId = bar.UniqueId,
                            issue = "clear_spacing_below_minimum",
                            severity = "Warning",
                            measuredClearSpacingMm = Math.Round(clearSpacingMm, 2),
                            requiredMinMm = minClearSpacingMm,
                            diameterMm = Math.Round(diaMm, 1)
                        });
                    }
                }
                catch { /* Free-form or non-uniform rebar layout */ }
            }

            if (host is not null)
            {
                var hostBox = host.get_BoundingBox(null);
                var barBox = bar.get_BoundingBox(null);
                if (hostBox is not null && barBox is not null)
                {
                    var minClear = Math.Min(
                        Math.Min(barBox.Min.X - hostBox.Min.X, hostBox.Max.X - barBox.Max.X),
                        Math.Min(barBox.Min.Y - hostBox.Min.Y, hostBox.Max.Y - barBox.Max.Y)) * MmPerFoot;
                    if (minClear < minCoverMm - 2.0)
                    {
                        coverViolationCount++;
                        findings.Add(new
                        {
                            rebarId = bar.Id.Value,
                            uniqueId = bar.UniqueId,
                            hostId = host.Id.Value,
                            issue = "cover_below_minimum",
                            severity = minClear < 0 ? "Blocker" : "Warning",
                            measuredCoverMm = Math.Round(minClear, 2),
                            requiredMinCoverMm = minCoverMm
                        });
                    }
                }
            }
        }

        return new
        {
            feature = Feature,
            readOnly = true,
            documentIdentity = RevitCommandRouter.Identity(doc),
            documentRevision = RevitCommandRouter.Revision(doc),
            minCoverMm,
            minClearSpacingMm,
            rebarSetCount = bars.Count,
            totalEstimatedSteelKg = Math.Round(totalWeightKg, 2),
            orphanCount,
            spacingViolationCount,
            coverViolationCount,
            findingCount = findings.Count,
            findings = findings.Take(200).ToArray(),
            truncated = findings.Count > 200
        };
    }
}
