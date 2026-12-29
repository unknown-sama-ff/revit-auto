# Release v6.7.0

## Summary

Security hardening, anti-MCP/token-bloat architecture, Chinese BIM engineering suite, and native Revit geometry/framing upgrades (GFC export remains excluded from public release):

- **Anti-MCP & Token Bloat Architecture (`local` / `compact` modes & on-demand schemas):**
  - Added `--profile local` / `REVIT_AUTO_SCHEMA_MODE=local` exposing 11 essential tools with abbreviated schemas (~1.5K tokens, -98.5% vs full) and `REVIT_AUTO_SCHEMA_MODE=compact` exposing all tools with compact schemas (-71% tokens) while enforcing 100% strict runtime Zod validation and returning `schemaHelpUri` on validation errors.
  - Added on-demand `revit-custom://contract/tools/{name}` `ResourceTemplate` and bilingual Chinese/English intent search (`revit_toolsets(action="search")`, `mcp/tool-finder.mjs`).
  - Upgraded `mcp/compact-response.mjs` with auto-compaction in `local`/`compact` modes, progressive 24 KiB response folding with honest `_responseCompacted` metadata, and non-pretty JSON serialization; enforced by CI token-budget guardrails (`mcp/tests/token-budget-ledger.test.mjs`).
- **Security Hardening & Transport Isolation:**
  - Added Windows Named Pipe dual-stack transport (`v27/NamedPipeBridgeRules.cs`, `v27/NamedPipeCommandServer.cs`) protected by current-user Windows SID `FullControl` DACL + constant-time token verification (`REVIT_AUTO_TRANSPORT=pipe_preferred|pipe_only|tcp_only`), preferring Named Pipe with automatic loopback TCP fallback.
  - Added reversible prompt-injection/bidi/control-character sanitization (`mcp/content-safety.mjs`) tagging model/CAD/PDF/IFC/Excel outputs as untrusted data without corrupting element IDs.
  - Added append-only crash-safe commit idempotency ledger (`mcp/idempotency-ledger.mjs`) wired automatically into `revit_plan_confirm` and `revit_import_commit`, locking `in_doubt` commits across restarts and exposing status/resolve/prune inside `revit_repair_memory`.
- **Chinese BIM & Native Geometry / Framing Capabilities:**
  - Added 100+ Chinese/English Revit category and parameter alias resolution (`v27/BilingualRevitNameMap.cs`) wired into `RevitQueryService`, `BimParameterOperations`, and `ModelExecutor`.
  - Added native `revit_geometry_inspect` (`v27/ModelRelationsAndMeasureRules.cs`, `v27/ModelRelationsAndMeasureService.cs`) for element relation graphs (`relations`: joined/cut/host/dependents/near) and exact solid measurements (`measure`: volume m³, area m², bbox mm, curves, face normals; naming unreadable elements explicitly).
  - Added 6 native framing & detailing write operations (`v27/FramingAndDetailingOpsRules.cs`, `v27/FramingAndDetailingOpsService.cs`): `attach_wall_top_base` (Revit 2026+ via reflection; clean unsupported diagnostic on 2025), `fix_wall_corners`, `set_polygonal_view_crop`, `resolve_annotation_overlaps`, `create_wall_stud_framing`, and `create_ceiling_grid_framing`.
  - Added offline declarative Chinese GB building code tri-state engine (`revit_gb_code_check`, `mcp/gb-code-check.mjs`), zero-COM bidirectional `.xlsx` table reader/writer with backup + readback verification (`revit_excel_table`, `mcp/xlsx-reader.mjs`), cross-delivery model snapshot diff (`revit_model_snapshot_diff`, `mcp/model-snapshot-diff.mjs`), and a reproducible 30-task Chinese BIM benchmark suite (`docs/benchmarks/cn-bim-30-tasks.json`, `scripts/benchmark-suite.mjs`, `docs/BENCHMARK-REPORT.md`).

## Installation & Verification

Select the prebuilt DLL matching your Revit year (`RevitAutoV27-2027.dll` or `RevitAutoV27-2025.dll`), update the matching MCP source, and reload your MCP host (or hot-reload via `dev-hot-reload.ps1` / `mcp/revit-custom-hot.mjs`). Prebuilt Revit 2026 binaries are not attached.
