# Release v6.8.0

## Summary

Deep engineering hardening, compile-time contract guards, 16.1× dirty-DWG single-process streaming extraction, and live-verified Revit 2027 kernel arbitration — with **zero MCP tool inflation** (`local`: 11 tools / ~1.5k tokens, `facade`: 18 tools / ~7.1k tokens):

### 1. Host Stability & Concurrency Hardening
- **Lock-Free Bridge Telemetry & NamedPipe Backlog (`v27/Infrastructure.cs`, `v27/NamedPipeCommandServer.cs`):** Released `queueGate` before `DispatchQueued`, routed `revit.bridge.info` through a lock-free fast path (`uiThreadBusy`, `activeCommandMethod`, `activeCommandElapsedMs`, `queuedCommandCount`), and added `ListenerBacklog = 8` + `WaitForPipeDrain()` to eliminate Windows Named Pipe `ERROR_PIPE_BUSY` / `EPIPE` races under burst traffic (verified live at 16/16 concurrent probes, P99 = 26.1 ms during full audit).
- **Native `IDisposable` Cleanup (`v27/NativeCollector.cs` + 70+ services):** Eliminated 314 unmanaged Revit API wrapper leaks (`FilteredElementCollector`, `Options`, `SolidOptions`, `Outline`, `ElementFilter` subclasses).
- **Hot-Reload ALC Unload Tracking & Strict JSON (`v27-hotload/HotHostApp.cs`, `v27/ProtocolTypes.cs`, `v27/ObsidianPrismTheme.cs`):** Added `NoInlining` ALC unload barrier + `WeakReference` collection tracking, `DocumentSessionRegistry.Clear()`, `RibbonIconEnhancer.Shutdown()`, strict finite JSON converters rejecting `NaN`/`Infinity`, and DirectWrite composite font fallback.

### 2. Unified Failure Kernel, Universal Side-Effect Reconciliation & Production Boundaries
- **Single Failure Kernel (`v27/UnifiedFailureKernel.cs`, `v27/FailurePolicyRules.cs`):** Consolidated all 11 scattered `IFailuresPreprocessor` classes into one `BuiltInFailures` GUID-driven kernel with zero blind `DeleteWarning`; routed 33/33 `Transaction` instantiations through `RevitTransactionRunner`.
- **Universal `DocumentChanged` Reconciliation & Zero-Warning Gate (`v27/SideEffectReconciliationRules.cs`, `v27/NativeDeletionEvidence.cs`):** Wired pre-`Assimilate()` reconciliation and `FindNewPersistentWarnings` into both `Confirm()` and `ConfirmIsolated()`, blocking undeclared cascade deletions, fabricated creates, incomplete captures, and unexpected persistent warning increases.
- **Strongly Typed Coordinates & Production Boundary Guards (`v27/RevitCoordinates.cs`, `v27/RevitCoordinateFrame.cs`, `v27/ProductionBoundaryRules.cs`, `v27/ProductionBoundaryService.cs`):** Enforced Revit's 16 km internal-origin wall, orthogonal link-transform validation, pre-write guards for worksharing checkout/stale central, design options, model groups, demolished phases, and unloaded links (`productionBoundaries` surfaced in `revit_context_get`, `unloadedHostLinks` disclosed in collision audits).
- **Native Modal Block Telemetry (`v27/ModalDialogPolicyRules.cs`, `mcp/bridge.mjs`, `mcp/stall-recovery.mjs`):** Exposed native `suspectedModalDialogBlock` / `blockingModalDialogId` directly on `revit.bridge.info` and wired read-only post-timeout verification without retrying writes.

### 3. Compile-Time Roslyn Analyzers & Cross-Version Binary ApiCompat
- **Zero-NuGet Roslyn Analyzer (`analyzers/RevitAuto.Analyzers/`):** Enforces 5 compile-time error rules (`RA001`–`RA005`) directly during `dotnet build` (single `IFailuresPreprocessor` / `RevitTransactionRunner`, Native `IDisposable` release, AL-008 static `BuiltInCategory`/`BuiltInParameter` array ban, read-only query honesty, and exact unit conversion / finite JSON).
- **Cross-Version PE Binary Contract Checker (`tools/ApiCompatTool/`, `tools/check-revit-api-compat.mjs`):** Verified 0 missing types/members against real Revit 2027 (`.NET 10`) and Revit 2025 (`.NET 8`) `RevitAPI.dll` / `RevitAPIUI.dll` binaries.
- **Debt Consolidation:** Normalized 2027 output path to `net10.0-windows-revit2027`, extracted `v27/RevitFeatureCatalog.cs`, converted `mcp/bridge.mjs` feature checks to declarative tables, consolidated fragmented `Wave2*` C# rules/views into `v27/Wave2ComplianceRules.cs` and `v27/Wave2HeatmapService.cs`, and defaulted `scripts/revit2027-mcp.example.json` to `REVIT_AUTO_SCHEMA_MODE=facade`.

### 4. CAD Three-Stage Decoupling & 16.1× Dirty-DWG Single-Process Streaming Sharding
- **Three-Stage Pipeline (`mcp/cad-topology-ir.mjs`, `mcp/cad-revit-emitter.mjs`, `mcp/cad-topology-solver.mjs`):** Decoupled raw CAD parsing → lineage/confidence/error-budget Topology IR (16 km wall, proxy ratio wall, dimension override conflict detection, self-intersection guard) → deterministic Revit operation emitter, verified by metamorphic rigid-transform & degenerate-geometry fuzz suites (`mcp/tests/cad-metamorphic-fuzz.test.mjs`).
- **Single-Process Streaming Sharding (`tools/cad-preflight-readonly.lsp`, `tools/inspect-cad-preflight.ps1`, `mcp/cad-preflight.mjs`):** Replaced repeated `accoreconsole.exe` cold boots on giant dirty DWGs with single-process streaming shard rotation (including proactive pre-`INSERT` rotation before heavy nested blocks) while preserving full cryptographic verification (`verifyShardedBundle` SHA-256, 20 MB per-part budget, handle continuity, and `DBMOD = 0`), accelerating a 10.42 MB / 761,083-row drawing from **765.6 s → 47.7 s (16.1×)** with zero single-file regression.

### 5. Live & Clean-Environment Arbitration Verification
- **Live Revit 2027 Kernel Arbitration (`tools/verify-revit-kernel-arbitration.mjs`):** Verified on a real 9,000+ element model copy — `DocumentChanged` 100% receipt match, 0 persistent warning delta, single `Ctrl+Z` zero-residue undo, and Save → Full Revit Restart → Audit Reopen with 0 corruptions in Revit's native journal (`32 ms` cold load, `NoError`).
- **Dev-Tool-Free Cold-Start Arbitration (`tools/verify-clean-coldstart.mjs`):** Passed 17/17 checks under a stripped PATH (no `dotnet`, `git`, `msbuild`, `csc`) and isolated `APPDATA` covering Revit 2027 & 2025 install, `facade` / `local` MCP stdio startup, bridge-down fault recovery, `Assert-RevitClosed` guard, and 0-leftover uninstall.

## Installation & Verification

Select the prebuilt DLL matching your Revit year (`RevitAutoV27-2027.dll` or `RevitAutoV27-2025.dll`), verify its SHA-256 against `checksums.sha256`, update the matching MCP source, and reload your MCP host (or hot-reload via `dev-hot-reload.ps1` / `mcp/revit-custom-hot.mjs`). Prebuilt Revit 2026 binaries are not attached.
