# Release v6.6.0

## Summary

Feature and stability release bundling MCP tool metadata & progressive-enhancement QA viewer apps, CAD solver/multistory improvements, domain engineering SOPs, and native Revit/WPF resilience fixes (GFC export remains excluded from public release):

- **MCP tool annotations, experimental gate & QA Viewer Apps:**
  - Added centralized tool metadata (`mcp/tool-annotations.mjs`) with human-readable titles, honest `readOnlyHint` / `destructiveHint` / `idempotentHint` annotations, and deterministic tool ordering.
  - Added opt-in experimental tool quarantine (`mcp/experimental-gate.mjs`, gated by `REVIT_AUTO_EXPERIMENTAL=1`) wired into `mcp/revit-custom.mjs` and `mcp/tool-profiles.mjs`.
  - Added self-contained single-file MCP Apps (`mcp/qa-viewer-apps.mjs`, `io.modelcontextprotocol/ui`, zero external CDN assets) for `revit.collision.check` and `revit.cad.completeness_diff` with automatic JSON fallback for non-App hosts.
  - Added static QA/QC gate runner (`tools/qa-static-gates.mjs`) and 8 engineering domain SOPs under `domain/`.
- **CAD solver, wall-outline & multistory orchestration upgrades:**
  - `mcp/cad-structural-solver.mjs`: supports split structural storey table headers (`主楼层号` / `标高H(m)` / `层高(m)` / `结构板面`) and standalone `^梁$` beam layers.
  - `mcp/cad-multistory-orchestrator.mjs`: partitions multi-plan CAD sheets using exact plot border bounds (`plotBorders`) when every caption lies inside a distinct sheet.
  - `mcp/cad-topology-solver.mjs`: adds area-based wall-outline comparison (`compareWallOutlines`) and bulge-array curved-edge checks.
  - `mcp/cad-build-pipeline.mjs`: guards bare `B<n>` codes near unsigned positive numbers (`ambiguousPairs`) against false basement level inference.
  - `tools/inspect-cad-preflight.ps1`: refactors unbuffered log writer into `Open-PreflightLogWriter`.
- **Native Revit & status panel resilience fixes:**
  - `v27/ObsidianPrismTheme.cs`, `v27/StatusViewModel.cs`, `v27/ConnectionStatus.cs`, `v27/ObsidianPrismStatusWindow.cs`: switches default monospace font from `Cascadia Code` to `Consolas, Microsoft YaHei UI` to avoid DirectWrite cache failures after WindowsApps updates, adds automatic fallback-font startup recovery (`StatusPanelStartup.Open` + `TryUseFallbackFonts`), and guards window refresh when hidden.
  - `v27/SurfaceAndShapeService.cs`: mutates the host's native `CompoundStructure` copy in `set_compound_layers` (preserving `EndCap`/`OpeningWrapping` with proper `using` disposal) so floor and roof types are not rejected by wall-wrapping defaults.
  - `v27/Infrastructure.cs` & `v27/IfcExportService.cs`: defers `TcpCommandServer.Identity` via `Lazy<T>` and constructs IFC category arrays on demand to avoid premature Revit API type resolution.

## Installation & Verification

Select the prebuilt DLL matching your Revit year (`RevitAutoV27-2027.dll` or `RevitAutoV27-2025.dll`), update the matching MCP source, and reload your MCP host. Prebuilt Revit 2026 binaries are not attached.
