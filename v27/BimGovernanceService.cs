using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Security.Cryptography;
using Autodesk.Revit.DB;

namespace RevitAutoV27;

internal static class BimGovernanceAudit
{
    public static object Build(Document doc, int topN = 20)
    {
        if (topN is < 1 or > 100) throw new ArgumentOutOfRangeException(nameof(topN));
        var families = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Family)).Cast<Family>()
            .Select(f => new { familyId = f.Id.Value, f.Name, typeCount = f.GetFamilySymbolIds().Count }).ToArray());
        var nested = NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>()
            .Select(e => (Child: e.Symbol.Id.Value, Parent: (e.SuperComponent as FamilyInstance)?.Symbol.Family.Id.Value))
            .Where(e => e.Parent.HasValue).GroupBy(e => e.Parent.GetValueOrDefault())
            .ToDictionary(g => g.Key, g => g.Select(e => e.Child).Distinct().Count()));
        var familyRank = families.Select(f => new { f.familyId, f.Name, f.typeCount,
            observedDistinctNestedTypes = nested.GetValueOrDefault(f.familyId) })
            .OrderByDescending(x => x.typeCount + x.observedDistinctNestedTypes).ThenBy(x => x.familyId).ToArray();

        var views = NativeCollector.Run(doc,_c => _c.OfClass(typeof(View)).Cast<View>().Where(v => !v.IsTemplate)
            .ToDictionary(v => v.Id.Value));
        var curves = NativeCollector.Run(doc,_c => _c.OfClass(typeof(CurveElement)).Cast<CurveElement>()
            .Where(e => e is DetailLine || e is ModelLine).ToArray());
        var details = curves.OfType<DetailLine>().GroupBy(c => c.OwnerViewId.Value)
            .ToDictionary(g => g.Key, g => g.Count());
        var eligibleViews = views.Values.Where(v => FilteredElementCollector.IsViewValidForElementIteration(doc, v.Id))
            .OrderByDescending(v => details.GetValueOrDefault(v.Id.Value)).ThenBy(v => v.Id.Value).ToArray();
        const int maxViewScans = 200;
        var viewLines = eligibleViews.Take(maxViewScans).Select(v =>
        {
            using var collector = new FilteredElementCollector(doc, v.Id);
            var count = collector.OfClass(typeof(CurveElement)).Cast<CurveElement>().Count(c => c is ModelLine);
            return new { viewId = v.Id.Value, v.Name, detailLines = details.GetValueOrDefault(v.Id.Value), modelLines = count };
        }).OrderByDescending(x => x.detailLines + x.modelLines).ThenBy(x => x.viewId).ToArray();
        var placed = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Viewport)).Cast<Viewport>()
            .Select(v => v.ViewId.Value).Concat(NativeCollector.Run(doc,_c => _c.OfClass(typeof(ScheduleSheetInstance))
            .Cast<ScheduleSheetInstance>().Select(v => v.ScheduleId.Value).ToList())).ToHashSet());
        var warnings = doc.GetWarnings().Count;
        var unplaced = views.Values.Count(v => (v is ViewPlan || v is ViewSection || v is View3D ||
            v is ViewDrafting || v is ViewSchedule) && !placed.Contains(v.Id.Value));
        var imports = NativeCollector.Run(doc,_c => _c.OfClass(typeof(ImportInstance)).Cast<ImportInstance>()
            .Count(i => !i.IsLinked));
        var complex = familyRank.Count(x => x.typeCount + x.observedDistinctNestedTypes >= 100);
        var lineHeavy = viewLines.Count(x => x.detailLines + x.modelLines >= 500);
        var p = BimGovernanceRules.Penalties(warnings, unplaced, imports, complex, lineHeavy);
        var penalties = new { warnings = p.Warnings, unplacedViews = p.UnplacedViews,
            importedCad = p.ImportedCad, largeFamilyProxies = p.LargeFamilyProxies, highLineCountViews = p.HighLineCountViews };
        return new { score = 100 - penalties.warnings - penalties.unplacedViews - penalties.importedCad -
            penalties.largeFamilyProxies - penalties.highLineCountViews, penalties, warningCount = warnings,
            unplacedViewCount = unplaced, importedCadInstanceCount = imports, familyCount = families.Length,
            largeFamilyProxyCount = complex, highLineCountViewCount = lineHeavy,
            familySizeMetric = "type count plus distinct observed shared nested types in project instances; not RFA bytes or total nested definitions",
            modelLineScope = "native potentially visible elements in each scanned view; not rendered pixel visibility",
            eligibleViewCount = eligibleViews.Length, scannedViewCount = viewLines.Length,
            viewLineCoverageTruncated = eligibleViews.Length > maxViewScans,
            unassignedModelLineCount = curves.Count(c => c is ModelLine && !views.ContainsKey(c.OwnerViewId.Value)),
            familyRank = familyRank.Take(topN).ToArray(), viewLineRank = viewLines.Take(topN).ToArray() };
    }
}

internal static class BimGovernanceService
{
    public static object PreviewCadCleanup(Document doc, IReadOnlyList<ElementId> ids)
    {
        if (ids.Count is < 1 or > 500 || ids.Distinct().Count() != ids.Count)
            throw new InvalidOperationException("Select 1–500 distinct CAD instance IDs.");
        var approved = ids.ToHashSet();
        return ids.Select(id =>
        {
            if (doc.GetElement(id) is not ImportInstance item || item.Pinned)
                throw new InvalidOperationException($"CAD instance {id.Value} does not exist or is pinned.");
            if (item.GetDependentElements(null).Any(x => x != id && !approved.Contains(x)))
                throw new InvalidOperationException($"CAD instance {id.Value} has unapproved dependents.");
            return new { elementId = id.Value, item.Name, item.IsLinked };
        }).ToArray();
    }

    public static OperationReceipt ExecuteCadCleanup(Document doc, IReadOnlyList<ElementId> ids)
    {
        if (!doc.IsModifiable) throw new InvalidOperationException("CAD cleanup requires the approved plan transaction.");
        var targets = PreviewCadCleanup(doc, ids);
        var removed = doc.Delete(ids.ToList()).ToHashSet();
        doc.Regenerate();
        if (!BimGovernanceRules.ExactDeletion(ids.Select(x => x.Value), removed.Select(x => x.Value)) || ids.Any(x => doc.GetElement(x) != null))
            throw new InvalidOperationException("CAD cleanup produced an unapproved or incomplete deletion; roll back the plan.");
        return new([], []) {
            Evidence = new { targets, deletedIds = removed.Select(v => v.Value).OrderBy(v => v).ToArray() },
            VerifyBimReadback = () =>
            {
                if (ids.Any(x => doc.GetElement(x) is not null))
                    throw new BridgeException("bim_post_commit_readback", "An approved CAD deletion did not persist in the transaction.");
            }
        };
    }

    public static object ExportFamilies(Document doc, JsonElement request, string documentIdentity, long revision)
    {
        var ids = request.GetProperty("familyIds").EnumerateArray().Select(x => new ElementId(x.GetInt64())).ToArray();
        var output = request.GetProperty("outputDirectory").GetString() ?? throw new ArgumentException("Missing output directory.");
        var overwrite = request.TryGetProperty("overwrite", out var o) && o.GetBoolean();
        var preview = !request.TryGetProperty("preview", out var p) || p.GetBoolean();
        var approvalToken = request.TryGetProperty("approvalToken", out var t) ? t.GetString() : null;
        return ExportFamilies(doc, ids, output, overwrite, preview, documentIdentity, revision, approvalToken);
    }

    private static object ExportFamilies(Document doc, IReadOnlyList<ElementId> familyIds, string outputDirectory,
        bool overwrite, bool preview, string documentIdentity, long revision, string? approvalToken)
    {
        if (doc.IsModifiable) throw new InvalidOperationException("Family export cannot run in a project transaction.");
        if (familyIds.Count is < 1 or > 100 || familyIds.Distinct().Count() != familyIds.Count)
            throw new InvalidOperationException("Select 1–100 distinct family IDs.");
        if (!Path.IsPathFullyQualified(outputDirectory) || !Directory.Exists(outputDirectory))
            throw new InvalidOperationException("Supply an explicit existing absolute output directory.");
        if (outputDirectory.StartsWith(@"\\", StringComparison.Ordinal))
            throw new IOException("Network and device paths are not supported for family export.");
        var output = Path.GetFullPath(outputDirectory);
        if (new DriveInfo(Path.GetPathRoot(output)!).DriveType == DriveType.Network)
            throw new IOException("Mapped network drives are not supported for family export.");
        for (DirectoryInfo? dir = new(output); dir != null; dir = dir.Parent)
            if (dir.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("Family export directory may not traverse reparse points.");
        string? TargetState(string target)
        {
            try
            {
                var attrs = File.GetAttributes(target);
                if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.ReadOnly |
                    FileAttributes.System | FileAttributes.Hidden)) != 0)
                    throw new IOException("Family export target is a directory, reparse point, or protected file.");
                using var inStream = File.OpenRead(target);
                return Convert.ToHexString(SHA256.HashData(inStream));
            }
            catch (FileNotFoundException) { return null; }
        }
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var jobs = familyIds.Select(id =>
        {
            if (doc.GetElement(id) is not Family f || !f.IsEditable || f.IsInPlace)
                throw new InvalidOperationException($"Family {id.Value} is not an editable loaded family.");
            var name = f.Name;
            if (!BimGovernanceRules.IsSafeExportName(name) || !names.Add(name))
                throw new InvalidOperationException($"Family {id.Value} has an invalid or duplicate export name.");
            var target = Path.Combine(output, name + ".rfa");
            var state = TargetState(target);
            if (!overwrite && state != null)
                throw new IOException($"Export target already exists for family {id.Value}.");
            return (Family: f, Target: target, State: state);
        }).ToArray();
        var token = Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new {
            documentIdentity, revision, output, overwrite, files = jobs.Select(x => new { familyId = x.Family.Id.Value,
                x.Target, x.State }).ToArray()
        })));
        if (preview)
            return new { preview = true, overwrite, approvalToken = token, files = jobs.Select(x => new {
                familyId = x.Family.Id.Value, path = x.Target, alreadyExists = x.State != null }).ToArray() };
        if (!string.Equals(token, approvalToken, StringComparison.Ordinal))
            throw new InvalidOperationException("Family export requires a matching approval token from a fresh preview.");
        var stage = Directory.CreateDirectory(Path.Combine(output, ".family-export-" + Guid.NewGuid().ToString("N")));
        try
        {
            foreach (var job in jobs)
            {
                var staged = Path.Combine(stage.FullName, Path.GetFileName(job.Target));
                // Refuse to reuse an existing editor document: closing it may discard a user's work.
                var open = doc.Application.Documents.Cast<Document>().ToHashSet();
                var familyDoc = doc.EditFamily(job.Family);
                if (familyDoc.Equals(doc) || open.Any(d => d.Equals(familyDoc))) throw new InvalidOperationException("Family already open; export refused.");
                try { using var options = new SaveAsOptions(); familyDoc.SaveAs(staged, options); }
                finally { familyDoc.Close(false); }
                if (new FileInfo(staged).Length <= 0) throw new IOException("Export produced an empty RFA.");
            }
            if (jobs.Any(job => !string.Equals(TargetState(job.Target), job.State, StringComparison.Ordinal)))
                throw new IOException("An export destination changed after preview; no files published.");
            var published = new List<object>();
            foreach (var job in jobs)
            {
                try
                {
                    if (!string.Equals(TargetState(job.Target), job.State, StringComparison.Ordinal))
                        throw new IOException("An export destination changed while publishing.");
                    File.Move(Path.Combine(stage.FullName, Path.GetFileName(job.Target)), job.Target, job.State != null);
                    published.Add(new { familyId = job.Family.Id.Value, path = job.Target, bytes = new FileInfo(job.Target).Length });
                }
                catch (IOException ex) { return new { completed = false, files = published,
                    failedFamilyId = job.Family.Id.Value, reason = ex.Message }; }
                catch (UnauthorizedAccessException ex) { return new { completed = false, files = published,
                    failedFamilyId = job.Family.Id.Value, reason = ex.Message }; }
            }
            return new { completed = true, files = published };
        }
        finally { stage.Delete(true); }
    }
}

