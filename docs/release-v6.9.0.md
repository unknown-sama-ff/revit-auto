# Release v6.9.0

## Summary

Strict deletion intent enforcement, hardened kernel arbitration checks, indexed wall vertical continuation, native room/structural topology guards, and ribbon/hot-reload reliability improvements:

### 1. Strict Deletion Intent & Pre-Assimilate Enforcement
- **Ordinary `delete_element` Intent Pinning (`v27/ProtocolTypes.cs`, `v27/ModelExecutor.cs`, `v27/RevitCommandRouter.cs`):** Removed ordinary `delete_element` from specialized deleting expansion so native `receipt.Changed` IDs can never widen declared deletions. Deletion intent is frozen from the reviewed preview operation (root ID by default, or explicit `allowedDeletionIds` in a standalone pinned atomic plan), checked immediately on `Doc.Delete` return via `StrictDeletionRules.RequireExact`, and re-verified before `Assimilate()` via `StrictDeletionRules.VerifyIntent` and `SideEffectReconciliationRules.Reconcile` across both atomic and group-isolated modes.

### 2. Hardened Kernel Arbitration Verification
- **Strict Scratch-Copy & Multi-Year Audit Verification (`tools/revit-kernel-arbitration-checks.mjs`, `tools/verify-revit-kernel-arbitration.mjs`, `tools/tests/revit-kernel-arbitration-checks.test.mjs`):** Replaced substring title matching and template overrides with a fixed direct scratch root (`work/kernel-arbitration-scratch`), exact `--expect-path` / `--expect-identity` pinning, single-link non-template/non-workshared file checks, and pre-request context re-verification before kickoff, plan creation, and confirmation. Separated query failures, unreadable journals, insufficient evidence, and corruption markers across version-matched Revit 2025/2027 journal directories.

### 3. Indexed Wall Completeness & Native Room / Structural Safeguards
- **Spatial Vertical Continuation Index (`v27/CompletenessAuditRules.cs`, `v27/CompletenessAuditService.cs`, `v27/VerticalContactBatch.cs`, `v27/WallSideContactRules.cs`):** Reused the tolerance-padded `TargetIndex` AABB tree for same-elevation vertical wall continuation while preserving exact `VerticallyCoaxial` checks, single-pass endpoint diagnostics, full target coverage assertions, and fail-closed pair budgets.
- **Native Room & Structural Topology Probes (`v27/RoomAreaNativeGuard*`, `v27/RoomTopologyReadOnly*`, `v27/IsolatedWallEndProbe*`, `v27/SupportTopFace*`, `v27/FloorProfileRepair*`, `mcp/room-topology-read.mjs`, `mcp/isolated-wall-end-probe.mjs`, `mcp/cad-topology-solver.mjs`):** Added read-only room topology/wall-end/support-top-face probes, area-gated room creation native guards, floor profile repair rules, structural endpoint safeguards, and ribbon/hot-reload icon lifecycle updates.

## Installation & Verification

Select the prebuilt DLL matching your Revit year (`RevitAutoV27-2027.dll` or `RevitAutoV27-2025.dll`), verify its SHA-256 against `checksums.sha256`, update the matching MCP source, and reload your MCP host (or hot-reload via `dev-hot-reload.ps1` / `mcp/revit-custom-hot.mjs`). Prebuilt Revit 2026 binaries are not attached.
