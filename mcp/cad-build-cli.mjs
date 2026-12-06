#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCadBuildPipeline } from './cad-build-pipeline.mjs';
import { fetchLiveRevitCatalog } from './cad-live-catalog.mjs';

const HELP_TEXT = `RevitAuto Commercial CAD-to-RVT End-to-End Build Pipeline CLI

Usage:
  node mcp/cad-build-cli.mjs --input <dir|file> [options]

Inputs (repeatable; positional paths also supported):
  -i, --input <path>        Directory of CAD files (.jsonl/.dwg/.dxf) or a single CAD file
  -c, --catalog <file.json> Optional Revit catalog JSON (levels, grids, building, MEP and view types)
  --from-revit-live        Discover types in the open Revit document (read-only, exclusive with --catalog)
  -o, --output <dir>        Write manifest.json, report.md, and stages/*.json to this directory

Options:
  --floors <1F,2F,...>      Comma-separated floor filter
  --max-ops <50..1000>      Max operations per self-contained plan batch (default: 900)
  --default-height <mm>     Fallback story height in mm when elevation drawings are absent (default: 3600)
  --extract-dwg             Run read-only revit_cad_preflight automatically for raw .dwg/.dxf files
  --emit-struct-columns     Emit create_structural_column ops from aligned structural column plans
  --no-foundations          Disable Stage 2 isolated foundation candidates
  --foundation-elevation-mm <mm>  Explicit absolute elevation for isolated foundations
  --no-opening-types        Disable Stage 3 opening schedule type copies
  --no-rooms                Disable Stage 5 create_room placement
  --no-mep                  Disable Stage 6 MEP run and fitting planning
  --auto-load-families      Plan registered family loads; requires --from-revit-live
  --include-delivery        Enable Stage 7 plan views, 3D overview, sections and schedules
  --plan-scale <n>          Stage 7 floor plan scale denominator (default: 100)
  --no-auto-slabs           Disable automated slab and roof perimeter closure
  --include-site-ground     Emit an exterior site ground slab around ground floor (-150 mm)
  --no-merge-slabs          Keep extracted slab and roof contours separate
  --no-louver-pattern       Disable automatic louver fill pattern binding
  --no-join                 Disable join_geometry generation
  --json                    Print JSON summary to stdout instead of console dashboard
  -h, --help                Show this help text
`;

export function parseCliArgs(argv) {
  const opts = {
    inputs: [],
    outputDir: null,
    catalogPath: null,
    fromRevitLive: false,
    floorsFilter: null,
    maxOpsPerBatch: 900,
    defaultFloorHeightMm: 3600,
    extractDwg: false,
    emitStructuralColumns: false,
    includeFoundations: true,
    autoCreateOpeningTypes: true,
    autoPlaceRooms: true,
    autoConnectMep: true,
    includeDelivery: false,
    includeSiteGround: false,
    autoCloseSlabsAndRoofs: true,
    mergeAdjacentContours: true,
    autoConfigureLouverPattern: true,
    emitJoinGeometry: true,
    json: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-i' || arg === '--input') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} requires a directory or file path.`);
      opts.inputs.push(val);
    } else if (arg === '-o' || arg === '--output') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} requires an output directory path.`);
      opts.outputDir = val;
    } else if (arg === '-c' || arg === '--catalog') {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} requires a Revit catalog JSON file path.`);
      opts.catalogPath = val;
    } else if (arg === '--from-revit-live') {
      opts.fromRevitLive = true;
    } else if (arg === '--floors') {
      const val = argv[++i];
      if (!val) throw new Error('--floors requires a comma-separated list of floor keys (e.g. 1F,2F).');
      opts.floorsFilter = val.split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg === '--max-ops') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 50 || val > 1000) throw new Error('--max-ops must be an integer in [50, 1000].');
      opts.maxOpsPerBatch = val;
    } else if (arg === '--default-height') {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val < 1800 || val > 12000) throw new Error('--default-height must be in [1800, 12000] mm.');
      opts.defaultFloorHeightMm = val;
    } else if (arg === '--extract-dwg') {
      opts.extractDwg = true;
    } else if (arg === '--emit-struct-columns') {
      opts.emitStructuralColumns = true;
    } else if (arg === '--no-foundations') {
      opts.includeFoundations = false;
    } else if (arg === '--foundation-elevation-mm') {
      const raw = argv[++i];
      const elevation = Number(raw);
      if (!raw?.trim() || !Number.isFinite(elevation) || Math.abs(elevation) > 1e8) {
        throw new Error('--foundation-elevation-mm requires a finite absolute elevation in millimeters.');
      }
      opts.foundationElevationMm = elevation;
    } else if (arg === '--no-opening-types') {
      opts.autoCreateOpeningTypes = false;
    } else if (arg === '--no-auto-slabs') {
      opts.autoCloseSlabsAndRoofs = false;
    } else if (arg === '--include-site-ground') {
      opts.includeSiteGround = true;
    } else if (arg === '--no-merge-slabs') {
      opts.mergeAdjacentContours = false;
    } else if (arg === '--no-louver-pattern') {
      opts.autoConfigureLouverPattern = false;
    } else if (arg === '--no-rooms') {
      opts.autoPlaceRooms = false;
    } else if (arg === '--no-mep') {
      opts.autoConnectMep = false;
    } else if (arg === '--auto-load-families') {
      opts.autoLoadFamilies = true;
    } else if (arg === '--include-delivery') {
      opts.includeDelivery = true;
    } else if (arg === '--plan-scale') {
      const scale = Number(argv[++i]);
      if (!Number.isInteger(scale) || scale < 1 || scale > 24000) throw new Error('--plan-scale must be an integer in [1, 24000].');
      opts.planScale = scale;
    } else if (arg === '--no-join') {
      opts.emitJoinGeometry = false;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown CLI flag: ${arg}`);
    } else {
      opts.inputs.push(arg);
    }
  }
  if (opts.autoLoadFamilies && !opts.fromRevitLive) throw new Error('--auto-load-families requires --from-revit-live.');
  if (opts.fromRevitLive && opts.catalogPath) throw new Error('--from-revit-live cannot be combined with --catalog.');
  return opts;
}

function formatConsoleDashboard(result) {
  const s = result.summary;
  const out = [];
  out.push('========================================================================');
  out.push('  RevitAuto Commercial CAD -> RVT End-to-End Build Pipeline');
  out.push('========================================================================');
  out.push(`Status          : ${result.status} (${result.elapsedMs} ms)`);
  out.push(`Completeness    : ${s.completenessScore} / 100`);
  out.push(`Catalog Mode    : ${result.catalogBinding.catalogMode} (liveReady=${result.catalogBinding.readyForLiveRevitExecution})`);
  out.push(`Sources         : ${s.sourceFileCount} files, ${s.totalRecordsScanned.toLocaleString('en-US')} primitives`);
  out.push('  Classification:');
  for (const f of result.classification.files) {
    out.push(`    - ${f.label} -> ${f.role} [${f.confidence}] (${f.recordCount} recs)`);
  }
  out.push(`Levels          : ${s.levelCount} levels (${result.levelTable.status}, building height ${result.levelTable.totalBuildingHeightMm ?? '?'} mm)`);
  const anchorX = result.globalGridTable?.originGridX ?? result.globalGridTable?.anchor?.xLabel ?? '?';
  const anchorY = result.globalGridTable?.originGridY ?? result.globalGridTable?.anchor?.yLabel ?? '?';
  out.push(`Global Grid     : ${s.gridVerticalCount}V x ${s.gridHorizontalCount}H (anchor ${anchorX} x ${anchorY})`);
  out.push(`Arch Floors     : ${s.archCalibratedFloorCount}/${s.archDetectedFloorCount} calibrated (max residual ${s.archMaxResidualMm ?? 'n/a'} mm), ${s.archSolvedFloorCount} solved`);
  out.push(`Struct Framing  : ${s.structAlignedFrameCount}/${s.structDetectedFrameCount} frames aligned -> ${s.structFusedFloorCount} floors, ${s.structBeamsEmitted}/${s.structBeamsExtracted} beams emitted`);
  out.push(`Stairs          : ${s.stairAlignedFrameCount}/${s.stairDetectedFrameCount} frames aligned -> ${s.stairsEmitted} stairs + ${s.stairOpeningsEmitted} shaft openings`);
  out.push(`Auto Closure    : ${s.autoFloorsEmitted} slabs, ${s.autoRoofsEmitted} roofs, ${s.autoInnerOpeningsNested} nested openings`);
  out.push(`MEP             : ${s.mepSourceCount} source(s), ${s.mepRunsEmitted} runs, ${s.mepFittingsEmitted} fittings${result.mepSummary.enabled ? '' : ' (disabled)'}`);
  if (result.executionPlan.stages.find(stage => stage.stageKey === '07_delivery')?.operationCount) {
    const { planViewCount, view3dCount, sectionCount, scheduleCount, sheetCount } = result.deliverySummary;
    out.push(`Delivery        : ${planViewCount} plans, ${view3dCount} 3D, ${sectionCount} sections, ${scheduleCount} schedules, ${sheetCount} sheets`);
  }
  out.push(`Validation Gate : ${s.validatedOperations}/${s.totalOperations} ops PASSED (${s.validationPassRatePct}%) across ${s.totalBatches} batches`);
  out.push('  Stages:');
  for (const st of result.executionPlan.stages) {
    out.push(`    - ${st.stageKey}: ${st.batchCount} batch(es), ${st.operationCount} ops [${st.allBatchesValid ? 'PASS' : 'FAIL'}]`);
  }
  for (const warning of result.warnings ?? []) out.push(`Warning: ${warning}`);
  if (result.blockers.length > 0) {
    out.push(`Blockers (${result.blockers.length}):`);
    for (const blk of result.blockers.slice(0, 12)) {
      out.push(`    - [${blk.severity}/${blk.category}] ${blk.message}`);
    }
    if (result.blockers.length > 12) out.push(`    ... +${result.blockers.length - 12} more (see report.md)`);
  }
  if (result.writtenArtifacts) {
    out.push(`Artifacts       : ${result.writtenArtifacts.outputDir}`);
    out.push(`    - manifest  : ${result.writtenArtifacts.manifestPath}`);
    out.push(`    - report    : ${result.writtenArtifacts.reportPath}`);
    out.push(`    - stages    : ${result.writtenArtifacts.stageFileCount} batch JSON file(s)`);
    if (result.liveCatalogPath) out.push(`    - live catalog: ${result.liveCatalogPath}`);
  }
  out.push('========================================================================');
  return out.join('\n');
}

export async function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }, {
  fetchLiveRevitCatalogImpl = fetchLiveRevitCatalog
} = {}) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    io.stderr.write(`Error: ${err.message}\n\n${HELP_TEXT}`);
    return 1;
  }

  if (opts.help) {
    io.stdout.write(HELP_TEXT);
    return 0;
  }
  if (opts.inputs.length === 0) {
    io.stderr.write(`Error: At least one --input directory or CAD file is required.\n\n${HELP_TEXT}`);
    return 1;
  }

  // Separate directory inputs vs file inputs
  const files = [];
  let inputDir = null;
  for (const raw of opts.inputs) {
    const resolved = path.resolve(raw);
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      io.stderr.write(`Error: Input path does not exist: ${resolved}\n`);
      return 1;
    }
    if (stat.isDirectory()) {
      if (!inputDir) {
        inputDir = resolved;
      } else {
        const entries = await fs.readdir(resolved, { withFileTypes: true });
        for (const e of entries) {
          if (e.isFile()) files.push(path.join(resolved, e.name));
        }
      }
    } else if (stat.isFile()) {
      files.push(resolved);
    }
  }

  try {
    const revitCatalog = opts.fromRevitLive
      ? await fetchLiveRevitCatalogImpl({ includeOpeningTypeParams: opts.autoCreateOpeningTypes, includeFamilyLibrary: opts.autoLoadFamilies === true }) : null;
    const result = await runCadBuildPipeline({
      ...(inputDir ? { inputDir } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(opts.outputDir ? { outputDir: opts.outputDir } : {}),
      ...(opts.catalogPath ? { revitCatalogPath: opts.catalogPath } : {}),
      ...(revitCatalog ? { revitCatalog } : {}),
      ...(opts.floorsFilter ? { floorsFilter: opts.floorsFilter } : {}),
      maxOpsPerBatch: opts.maxOpsPerBatch,
      defaultFloorHeightMm: opts.defaultFloorHeightMm,
      extractDwg: opts.extractDwg,
      emitStructuralColumns: opts.emitStructuralColumns,
      includeFoundations: opts.includeFoundations,
      foundationElevationMm: opts.foundationElevationMm,
      autoCreateOpeningTypes: opts.autoCreateOpeningTypes,
      autoLoadFamilies: opts.autoLoadFamilies === true,
      autoPlaceRooms: opts.autoPlaceRooms,
      autoConnectMep: opts.autoConnectMep,
      includeDelivery: opts.includeDelivery,
      includeSiteGround: opts.includeSiteGround,
      planScale: opts.planScale,
      autoCloseSlabsAndRoofs: opts.autoCloseSlabsAndRoofs,
      mergeAdjacentContours: opts.mergeAdjacentContours,
      autoConfigureLouverPattern: opts.autoConfigureLouverPattern,
      emitJoinGeometry: opts.emitJoinGeometry,
      includeOperations: true
    }, {
      allowLocalFs: true,
      allowArbitraryOutputDir: true
    });

    if (revitCatalog && opts.outputDir) {
      result.liveCatalogPath = path.join(result.writtenArtifacts.outputDir, 'live-catalog.json');
      await fs.writeFile(result.liveCatalogPath, JSON.stringify(revitCatalog, null, 2), 'utf8');
    }

    if (opts.json) {
      const compact = {
        ...result,
        executionPlan: {
          ...result.executionPlan,
          stages: result.executionPlan.stages.map(st => ({
            ...st,
            batches: st.batches.map(({ operations: _ops, ...meta }) => meta)
          }))
        }
      };
      io.stdout.write(`${JSON.stringify(compact, null, 2)}\n`);
    } else {
      io.stdout.write(`${formatConsoleDashboard(result)}\n`);
    }

    return result.summary.allBatchesValid ? 0 : 2;
  } catch (err) {
    io.stderr.write(`Pipeline failed: ${err.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
