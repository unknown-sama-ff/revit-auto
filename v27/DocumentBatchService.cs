using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class DocumentBatchService
{
    public static object Run(UIApplication app, JsonElement parameters, CancellationToken cancellation)
    {
        var req = DocumentBatchRules.Parse(parameters);
        var openKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (Document openDoc in app.Application.Documents)
        {
            if (openDoc is { IsValidObject: true } && !string.IsNullOrWhiteSpace(openDoc.PathName))
            {
                try { openKeys.Add(DocumentBatchRules.NormalizePathKey(openDoc.PathName)); }
                catch { /* ignore cloud/non-local path */ }
            }
        }

        var clock = Stopwatch.StartNew();
        var rows = new List<object>();
        var allAssumptions = new List<DocumentBatchRules.BatchAssumption>();
        var succeeded = 0;
        var failed = 0;
        var skipped = 0;
        var budgetStopped = false;

        foreach (var model in req.Models)
        {
            if (cancellation.IsCancellationRequested)
            {
                skipped++;
                rows.Add(new { filePath = model.FilePath, status = "skipped", reason = "client_abandoned" });
                continue;
            }
            if (req.UiBudgetMs.HasValue && clock.ElapsedMilliseconds >= req.UiBudgetMs.Value)
            {
                budgetStopped = true;
                skipped++;
                rows.Add(new { filePath = model.FilePath, status = "not_measured", reason = "ui_budget_exhausted" });
                continue;
            }

            if (!File.Exists(model.FilePath))
            {
                failed++;
                rows.Add(new { filePath = model.FilePath, status = "failed", reason = "file_not_found" });
                continue;
            }

            string? sha256 = null;
            try
            {
                using var stream = File.OpenRead(model.FilePath);
                sha256 = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
            }
            catch { /* unreadable hash reported below */ }

            bool isWorkshared = false;
            string? formatVersion = null;
            try
            {
                using var info = BasicFileInfo.Extract(model.FilePath);
                isWorkshared = info.IsWorkshared;
                formatVersion = info.Format;
            }
            catch (Exception ex)
            {
                failed++;
                rows.Add(new { filePath = model.FilePath, sha256, status = "failed", reason = "basic_file_info_failed", error = ex.Message });
                continue;
            }

            var isAlreadyOpen = openKeys.Contains(model.NormalizedPathKey);
            var (shouldDetach, rowAssumptions, rejection) = DocumentBatchRules.DecideOpenPolicy(model, isWorkshared, isAlreadyOpen, formatVersion);
            allAssumptions.AddRange(rowAssumptions);

            if (rejection is not null)
            {
                failed++;
                rows.Add(new
                {
                    filePath = model.FilePath,
                    sha256,
                    isWorkshared,
                    formatVersion,
                    status = "rejected",
                    reason = rejection
                });
                continue;
            }

            if (req.DryRun)
            {
                succeeded++;
                rows.Add(new
                {
                    filePath = model.FilePath,
                    sha256,
                    isWorkshared,
                    formatVersion,
                    detach = shouldDetach,
                    reads = model.Reads,
                    close = model.CloseMode,
                    status = "rehearsed",
                    hasAssumptions = rowAssumptions.Length > 0,
                    assumptions = rowAssumptions.Length > 0 ? rowAssumptions : null
                });
                continue;
            }

            Document? opened = null;
            string? cleanupError = null;
            try
            {
                var modelPath = ModelPathUtils.ConvertUserVisiblePathToModelPath(model.FilePath);
                using var openOptions = new OpenOptions
                {
                    Audit = false,
                    DetachFromCentralOption = shouldDetach
                        ? DetachFromCentralOption.DetachAndPreserveWorksets
                        : DetachFromCentralOption.DoNotDetach
                };
                opened = app.Application.OpenDocumentFile(modelPath, openOptions);

                var readOutputs = new Dictionary<string, object>(StringComparer.Ordinal);
                foreach (var readName in model.Reads)
                {
                    readOutputs[readName] = ExecuteRead(opened, readName);
                }

                if (!opened.Close(false))
                    cleanupError = "Revit returned false when closing the detached/batch document.";
                opened = null;

                if (cleanupError is not null)
                {
                    failed++;
                    rows.Add(new { filePath = model.FilePath, sha256, isWorkshared, formatVersion, status = "cleanup_error", cleanupError, reads = readOutputs });
                }
                else
                {
                    succeeded++;
                    rows.Add(new
                    {
                        filePath = model.FilePath,
                        sha256,
                        isWorkshared,
                        formatVersion,
                        detach = shouldDetach,
                        status = "ok",
                        reads = readOutputs,
                        hasAssumptions = rowAssumptions.Length > 0,
                        assumptions = rowAssumptions.Length > 0 ? rowAssumptions : null
                    });
                }
            }
            catch (Exception ex)
            {
                if (opened is { IsValidObject: true })
                {
                    try { if (!opened.Close(false)) cleanupError = "Close(false) returned false during error recovery."; }
                    catch (Exception closeEx) { cleanupError = closeEx.Message; }
                }
                failed++;
                rows.Add(new
                {
                    filePath = model.FilePath,
                    sha256,
                    isWorkshared,
                    formatVersion,
                    status = "failed",
                    error = ex.Message,
                    cleanupError
                });
            }
        }

        clock.Stop();
        var complete = !budgetStopped && skipped == 0;
        return new
        {
            feature = DocumentBatchRules.Feature,
            dryRun = req.DryRun,
            readOnly = true,
            total = req.Models.Length,
            succeeded,
            failed,
            skipped,
            elapsedMs = clock.ElapsedMilliseconds,
            complete,
            partial = !complete,
            coverageComplete = complete,
            hasAssumptions = allAssumptions.Count > 0,
            assumptions = allAssumptions.Count > 0 ? allAssumptions.ToArray() : null,
            rows
        };
    }

    private static object ExecuteRead(Document doc, string readName)
    {
        return readName switch
        {
            "document_info" => new
            {
                title = doc.Title,
                isWorkshared = doc.IsWorkshared,
                isFamilyDocument = doc.IsFamilyDocument,
                isModified = doc.IsModified,
                activePhaseCount = doc.Phases.Size
            },
            "counts" => new
            {
                walls = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Wall)).GetElementCount()),
                floors = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Floor)).GetElementCount()),
                levels = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Level)).GetElementCount()),
                grids = NativeCollector.Run(doc,_c => _c.OfClass(typeof(Grid)).GetElementCount()),
                familyInstances = NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilyInstance)).GetElementCount()),
                views = NativeCollector.Run(doc,_c => _c.OfClass(typeof(View)).GetElementCount()),
                sheets = NativeCollector.Run(doc,_c => _c.OfClass(typeof(ViewSheet)).GetElementCount()
)
            },
            "warnings" => BuildWarningsSummary(doc),
            "health_summary" => new
            {
                warningCount = doc.GetWarnings().Count,
                cadImports = NativeCollector.Run(doc,_c => _c.OfClass(typeof(ImportInstance)).GetElementCount()),
                revitLinks = NativeCollector.Run(doc,_c => _c.OfClass(typeof(RevitLinkInstance)).GetElementCount()),
                inPlaceFamilies = NativeCollector.Run(doc,_c => _c.OfClass(typeof(FamilyInstance)).Cast<FamilyInstance>().Count(fi => fi.Symbol?.Family?.IsInPlace == true)
)
            },
            _ => throw new BridgeException("invalid_document_batch", $"Unknown read inspection '{readName}'.")
        };
    }

    private static object BuildWarningsSummary(Document doc)
    {
        var warnings = doc.GetWarnings();
        var topGroups = warnings
            .GroupBy(w => w.GetDescriptionText())
            .OrderByDescending(g => g.Count())
            .Take(10)
            .Select(g => new { description = g.Key, count = g.Count() })
            .ToArray();
        return new { warningCount = warnings.Count, topGroups };
    }
}
