# CAD safe batch previews

Use MCP tool `revit_cad_safe_batch_preview` with the current document identity, revision, and exact local test RVT path. It never commits a plan or saves the model.

- **blank**: checks an unchanged saved test copy. Existing model instances, grids, linked or imported content prevent a blank confirmation. Existing type definitions are not placements.
- **sections**: a saved local target may contain levels and grids but no placed model instances. Each of up to 20 reviewed rectangular concrete sections supplies the exact seed element type, beam or column category, unique target name and two dimension parameter IDs, names, and CAD values in millimeters. A second batch can follow without saving between batches; refresh the document revision and use a new preview. Only types are created; the existing native dimension readback verifies the copy.
- **wallJoins**: supply the two existing Basic wall IDs in reviewed cutting order, first cuts second. The native check only admits partial parallel end overlaps with positive solid intersection, bounded overlap and no containment. Grouped, pinned, joined, hosted, non-qualifying, or ambiguously shaped walls are held for review. The native executor checks the pair again immediately before the join. This is not a general duplicate-wall cleanup.

Review the returned pending plan and confirm it through the existing single plan-confirm flow, with the exact local document path. Do not automatically retry after a lost confirmation response; read the original plan status and native receipt. Plan output does not establish engineering correctness or persistence.

Next acceptance backlog: slab-region matching, slab thickness/elevation and shaft cutouts; hosted opening/column conflicts and specialized opening families. Add generic tests only after a repeatable offline contract and a verified Revit sample. Do not embed project geometry, paths or IDs.

## Read-only DWG window extraction

For oversized local DWGs, use revit_cad_preflight_window with filePath and modelWindowLimit. Configure REVIT_AI_DWG_CONSOLE_PATH in the local MCP environment. Pass the returned resumeManifestPath to read the next window of the same unchanged source. Each result describes its exact ModelSpace selection bounds and total. A window, including the last one, does not certify complete geometry or semantic coverage and must not satisfy the full-geometry modeling gate. The tool uses a read-only copied input and never changes the source DWG.
