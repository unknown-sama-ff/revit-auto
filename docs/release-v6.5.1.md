# Release v6.5.1

## Summary

Patch release bundling post-v6.5.0 visual QA, CAD preflight resilience, geometry audit, solver, status panel, and agent self-improvement updates:

- **Metric region inspection & temporary scale (`view-region-inspect-v2`):** `revit_view_inspect_region` now supports explicit millimeter `cropBoundsMm` (mutually exclusive with normalized `region`) and optional `temporaryScale` (`1..24000`), with strict native crop readback and empty-rollback verification (`view_region_state_unverified`).
- **CAD preflight read-only guard & sharded manifest hardening:** Added native read-only rejection detection (`drawing-already-modified-on-open` / `drawing-modified-during-extraction`) in `tools/inspect-cad-preflight.ps1` and `mcp/cad-preflight.mjs` that preempts timeout watchdogs without degraded retries, plus stricter sharded JSONL handle and completeness checks in `mcp/local-files.mjs`.
- **Structural shear-wall T-butt audit precision:** `ArchitecturalGeometryAuditRules` and `ArchitecturalGeometryAuditService` now recognize deliberate unjoined rectangular structural wall butt contacts (`StructuralButtContact`) so valid shear-wall returns are not flagged as isolated short wall stubs or endpoint gaps.
- **CAD structural/topology solver & multistory orchestration refinements:** Updated `cad-structural-solver.mjs`, `cad-topology-solver.mjs`, `cad-multistory-orchestrator.mjs`, `cad-build-pipeline.mjs`, `cad-model-review.mjs`, `cad-drawing-evidence.mjs`, `cad-element-matcher.mjs`, and `cad-concrete-takeoff.mjs`.
- **Obsidian Prism status panel polish:** Extracted shared theme tokens into `v27/ObsidianPrismTheme.cs` and refined `v27/ObsidianPrismStatusWindow.cs` layout and controls.
- **Agent hot-reload & upstream contribution guidance:** Added explicit hot-reload (`dev-hot-reload.ps1`), local bug-fix authorization, and Fork/PR contribution guidance to `AGENTS.md` and the `revit-custom` MCP server `instructions`.
