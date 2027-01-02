import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { orchestrateMultiStoryCad } from '../cad-multistory-orchestrator.mjs';
import { extractCadSemantics } from '../cad-semantic-extractor.mjs';

function makeFloorPrimitives({ title, ox, oy, elevText, openingCodes = ['M1021', 'C1821'], roomNames = ['办公室', '走廊'] }) {
  const prims = [];
  prims.push({ t: 'TEXT', l: 'PUB_TEXT', v: title, p: [ox + 26000, oy - 3000] });
  for (const [name, dx] of [['1', 0], ['2', 6000], ['3', 12000]]) {
    prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox + dx, oy - 2500], s: [800, 800], r: 0, a: [{ tag: 'A', val: name }] });
    prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox + dx, oy + 10500], s: [800, 800], r: 0, a: [{ tag: 'A', val: name }] });
  }
  for (const [name, dy] of [['A', 0], ['B', 8000]]) {
    prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox - 2500, oy + dy], s: [800, 800], r: 0, a: [{ tag: 'A', val: name }] });
    prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox + 14500, oy + dy], s: [800, 800], r: 0, a: [{ tag: 'A', val: name }] });
  }
  const addWall = (x1, y1, x2, y2) => {
    if (y1 === y2) {
      prims.push({ t: 'LINE', l: 'A-WALL', p1: [ox + x1, oy + y1 - 100], p2: [ox + x2, oy + y2 - 100] });
      prims.push({ t: 'LINE', l: 'A-WALL', p1: [ox + x1, oy + y1 + 100], p2: [ox + x2, oy + y2 + 100] });
    } else {
      prims.push({ t: 'LINE', l: 'A-WALL', p1: [ox + x1 - 100, oy + y1], p2: [ox + x2 - 100, oy + y2] });
      prims.push({ t: 'LINE', l: 'A-WALL', p1: [ox + x1 + 100, oy + y1], p2: [ox + x2 + 100, oy + y2] });
    }
  };
  addWall(0, 0, 12000, 0);
  addWall(0, 8000, 12000, 8000);
  addWall(0, 0, 0, 8000);
  addWall(6000, 0, 6000, 8000);
  addWall(12000, 0, 12000, 8000);
  for (const cx of [0, 6000, 12000]) {
    for (const cy of [0, 8000]) {
      prims.push({ t: 'INSERT', l: 'S-COL', b: '_FZH', p: [ox + cx, oy + cy], s: [500, 500], r: 0 });
    }
  }
  openingCodes.forEach((code, idx) => {
    const isWin = code.startsWith('C');
    prims.push({
      t: 'INSERT', l: 'A-OPEN', h: `${title}_${idx}`, b: isWin ? 'WIN2D' : 'DOR2D',
      p: [ox + 2500 + idx * 3500, oy], s: [isWin ? 1800 : 1000, 200], r: 0,
      a: [{ tag: 'A', val: code }]
    });
  });
  roomNames.forEach((name, idx) => {
    prims.push({ t: 'TEXT', l: 'A-ROOM', v: name, p: [ox + 3000 + idx * 6000, oy + 4000] });
  });
  if (elevText) {
    prims.push({ t: 'TEXT', l: 'A-ELEV', v: elevText, p: [ox + 1500, oy + 2000] });
  }
  return prims;
}

function makeSchedulePrimitives() {
  return [
    { t: 'TEXT', l: 'SCHED', v: '门窗表', p: [0, -40000] },
    { t: 'TEXT', l: 'SCHED', v: '编号', p: [0, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '洞口尺寸', p: [1500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '窗台高', p: [3000, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [4500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '2', p: [5500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '总数', p: [6500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: 'M1021', p: [0, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '1000x2100', p: [1500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '0', p: [3000, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [4500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [5500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '2', p: [6500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: 'C1821', p: [0, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '1800x2100', p: [1500, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '1100', p: [3000, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [4500, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [5500, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '2', p: [6500, -43000] }
  ];
}

const SOLVER_DEFAULTS = {
  wallLayers: ['A-WALL'],
  columnLayers: ['S-COL'],
  doorLayers: ['A-OPEN'],
  windowLayers: ['A-OPEN'],
  wallThicknessRules: [{ cadWidthMm: 200, toleranceMm: 10, wallTypeId: 701 }],
  levelId: 20,
  topLevelId: 21,
  heightMm: 3600,
  columnSymbolId: 501,
  doorSymbolId: 601,
  windowSymbolId: 602
};

async function withTempImportRoot(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'multistory-single-read-'));
  const prev = process.env.REVIT_AI_IMPORT_ROOTS;
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  t.after(async () => {
    if (prev === undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = prev;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function spyFsOpen(t) {
  const counts = new Map();
  const origOpen = fs.open;
  fs.open = async function trackedOpen(filePath, ...rest) {
    if (typeof filePath === 'string') {
      const key = path.resolve(filePath);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return origOpen.call(this, filePath, ...rest);
  };
  t.after(() => {
    fs.open = origOpen;
  });
  return counts;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

test('orchestrateMultiStoryCad reads each plan JSONL file exactly once and preserves multi-file + schedule parity', async t => {
  const dir = await withTempImportRoot(t);
  const f1Prims = makeFloorPrimitives({ title: '一层平面图', ox: 100000, oy: 50000, elevText: '±0.000' });
  // Raw __src inside JSONL must be overwritten by src.label (matching extractCadSemantics)
  f1Prims[0] = { ...f1Prims[0], __src: 'raw_stale_src' };
  const f2Prims = makeFloorPrimitives({ title: '二层平面图', ox: 160000, oy: 50000, elevText: '+3.600' });
  const schedPrims = makeSchedulePrimitives();

  const plan1Path = path.join(dir, 'plan_1f.jsonl');
  const plan2Path = path.join(dir, 'plan_2f.jsonl');
  const schedPath = path.join(dir, 'schedule.jsonl');

  await fs.writeFile(plan1Path, f1Prims.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  await fs.writeFile(plan2Path, f2Prims.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  await fs.writeFile(schedPath, schedPrims.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const openCounts = spyFsOpen(t);

  const orch = await orchestrateMultiStoryCad({
    geometryJsonlPaths: [
      { label: 'floor_1f', path: plan1Path },
      { label: 'floor_2f', path: plan2Path }
    ],
    scheduleJsonlPaths: [
      { label: 'openings_sched', path: schedPath }
    ],
    discipline: 'arch',
    minRecordsPerFrame: 15,
    solveFloors: true,
    solverDefaults: SOLVER_DEFAULTS
  });

  // Each plan file and schedule file MUST be opened/read EXACTLY ONCE (not twice!)
  assert.equal(openCounts.get(path.resolve(plan1Path)), 1, 'plan_1f.jsonl must be read exactly once');
  assert.equal(openCounts.get(path.resolve(plan2Path)), 1, 'plan_2f.jsonl must be read exactly once');
  assert.equal(openCounts.get(path.resolve(schedPath)), 1, 'schedule.jsonl must be read exactly once');

  assert.deepEqual(orch.sources, [
    { label: 'floor_1f', path: plan1Path, count: f1Prims.length },
    { label: 'floor_2f', path: plan2Path, count: f2Prims.length }
  ]);
  assert.equal(orch.summary.detectedFrameCount, 2);
  assert.equal(orch.summary.calibratedFrameCount, 2);
  assert.equal(orch.summary.solvedFloorCount, 2);
  assert.equal(orch.summary.autoSillCodeCount, 2);

  // Schedule sillHeight (1100mm for C1821) and per-floor BOM reconciliation applied cleanly
  const f1 = orch.floors.find(f => f.floorKey === '1F');
  const f2 = orch.floors.find(f => f.floorKey === '2F');
  assert.ok(f1 && f2);
  assert.equal(f1.stagedBatches.flatMap(b => b.operations).find(o => o.mark === 'C1821')?.zMm, 1100);
  assert.equal(f2.stagedBatches.flatMap(b => b.operations).find(o => o.mark === 'C1821')?.zMm, 1100);
  assert.equal(f1.bomReconciliation.coverageRatio, 1);
  assert.equal(f2.bomReconciliation.coverageRatio, 1);

  // Exact semantic parity with direct extractCadSemantics across the same sources
  const directSem = await extractCadSemantics({
    geometryJsonlPaths: [
      { label: 'floor_1f', path: plan1Path },
      { label: 'floor_2f', path: plan2Path },
      { label: 'openings_sched', path: schedPath }
    ]
  });
  assert.deepEqual(orch.semanticHighlights, {
    distinctOpeningCodes: directSem.openings.distinctCodeCount,
    openingCategoryTotals: directSem.openings.categoryTotals,
    elevationDistinctValuesM: directSem.elevations.distinctValuesM,
    guardrailHeightCalloutCount: directSem.guardrailsAndParapets.heightCalloutCount,
    facadeMaterialCount: directSem.facadeMaterials.detectedMaterialCount,
    commercialRequirements: directSem.commercialRequirements
  });

  // Single geometryJsonlPath also reads exactly once with label 'primary'
  openCounts.clear();
  const singleOrch = await orchestrateMultiStoryCad({
    geometryJsonlPath: plan1Path,
    discipline: 'arch',
    minRecordsPerFrame: 15,
    solveFloors: false
  });
  assert.equal(openCounts.get(path.resolve(plan1Path)), 1, 'single geometryJsonlPath must be read exactly once');
  assert.deepEqual(singleOrch.sources, [{ label: 'primary', path: plan1Path, count: f1Prims.length }]);
  assert.equal(singleOrch.summary.detectedFrameCount, 1);
  assert.deepEqual(singleOrch.semanticHighlights.elevationDistinctValuesM, [0]);
});

test('orchestrateMultiStoryCad preserves cad_geometry_incomplete integrity gate on malformed, array, empty, and uncertified JSONL', async t => {
  const dir = await withTempImportRoot(t);
  const validLine = JSON.stringify({ t: 'TEXT', l: 'PUB_TEXT', v: '一层平面图', p: [0, 0] });

  const malformedPath = path.join(dir, 'malformed.jsonl');
  await fs.writeFile(malformedPath, `${validLine}\n{broken json\n`, 'utf8');

  const arrayRowPath = path.join(dir, 'array_row.jsonl');
  await fs.writeFile(arrayRowPath, `${validLine}\n[1, 2, 3]\n`, 'utf8');

  const emptyPath = path.join(dir, 'empty.jsonl');
  await fs.writeFile(emptyPath, '', 'utf8');

  const whitespacePath = path.join(dir, 'whitespace.jsonl');
  await fs.writeFile(whitespacePath, '   \r\n\t\n', 'utf8');

  const preflightDir = path.join(dir, 'cad-preflight-0123456789abcdef0123456789abcdef');
  await fs.mkdir(preflightDir, { recursive: true });
  const uncertifiedPreflightPath = path.join(preflightDir, 'geometry.jsonl');
  await fs.writeFile(uncertifiedPreflightPath, `${validLine}\n`, 'utf8');

  const badFiles = [
    ['malformed JSON line', malformedPath],
    ['JSON-array row', arrayRowPath],
    ['empty .jsonl file', emptyPath],
    ['whitespace-only .jsonl file', whitespacePath],
    ['cad-preflight bundle missing manifest', uncertifiedPreflightPath]
  ];

  for (const [desc, badPath] of badFiles) {
    await assert.rejects(
      orchestrateMultiStoryCad({ geometryJsonlPath: badPath, solveFloors: false }),
      { code: 'cad_geometry_incomplete' },
      `${desc} must reject with cad_geometry_incomplete`
    );
    // Even when a precomputed semanticReport is supplied, loadAllPrimitives itself must reject
    await assert.rejects(
      orchestrateMultiStoryCad({ geometryJsonlPath: badPath, semanticReport: {}, solveFloors: false }),
      { code: 'cad_geometry_incomplete' },
      `${desc} must still reject with cad_geometry_incomplete when semanticReport is provided`
    );
  }
});

test('orchestrateMultiStoryCad never mutates inline input.primitives and preserves them alongside scheduleJsonlPaths', async t => {
  const dir = await withTempImportRoot(t);
  const schedPath = path.join(dir, 'schedule.jsonl');
  await fs.writeFile(schedPath, makeSchedulePrimitives().map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const inlinePrims = makeFloorPrimitives({ title: '一层平面图', ox: 100000, oy: 50000, elevText: '+3.600' });
  const snapshotBefore = JSON.stringify(inlinePrims);
  // Deeply freeze every primitive object and array: any in-place mutation throws TypeError in strict mode
  deepFreeze(inlinePrims);

  const openCounts = spyFsOpen(t);

  const orch = await orchestrateMultiStoryCad({
    primitives: inlinePrims,
    scheduleJsonlPaths: [{ label: 'sched_1', path: schedPath }],
    discipline: 'arch',
    minRecordsPerFrame: 15,
    solveFloors: true,
    solverDefaults: SOLVER_DEFAULTS
  });

  // Inline caller objects untouched
  assert.equal(JSON.stringify(inlinePrims), snapshotBefore);
  for (const rec of inlinePrims) {
    assert.equal(Object.hasOwn(rec, '__src'), false, 'caller inline primitive must not have __src mutated onto it');
  }

  // Schedule file read exactly once
  assert.equal(openCounts.get(path.resolve(schedPath)), 1);

  // Both inline primitives AND scheduleJsonlPaths contributed to semantic extraction
  assert.deepEqual(orch.semanticHighlights.elevationDistinctValuesM, [3.6]);
  assert.equal(orch.summary.autoSillCodeCount, 2);
  const f1 = orch.floors.find(f => f.floorKey === '1F');
  assert.equal(f1.stagedBatches.flatMap(b => b.operations).find(o => o.mark === 'C1821')?.zMm, 1100);
  assert.equal(f1.bomReconciliation.coverageRatio, 1);
});

test('loadAllPrimitives overwrites raw __src from JSONL with src.label so same-file gridContext stays consistent', async t => {
  const dir = await withTempImportRoot(t);
  // Jogged axis bubble + radial 45-deg stub + orthogonal axis line from the SAME expanded block handle in ONE file,
  // intentionally seeded with mismatched raw __src values in the JSONL.
  // Because loadAllPrimitives overwrites __src with src.label, gridContext matches and the jogged grid resolves cleanly.
  const floorPrims = [
    ...makeFloorPrimitives({ title: '一层平面图', ox: 0, oy: 0 }),
    { t: 'CIRCLE', l: 'AXIS-TAG', fb: 'AXIS_SYM', h: 'A1', __src: 'spoof_a', p: [18000, -2500], r: 400 },
    { t: 'ATTRIB', l: 'AXIS-TAG', fb: 'AXIS_PARENT', h: 'A1', __src: 'spoof_b', v: '4', p: [18000, -2500] },
    // 45-degree radial stub from rim (18000 - 400/sqrt2, -2500 + 400/sqrt2) to (18000 - 1000/sqrt2, -2500 + 1000/sqrt2)
    {
      t: 'LINE', l: 'AXIS-TAG', fb: 'AXIS_SYM', h: 'A1', __src: 'spoof_c',
      p1: [18000 - 400 / Math.SQRT2, -2500 + 400 / Math.SQRT2],
      p2: [18000 - 1000 / Math.SQRT2, -2500 + 1000 / Math.SQRT2]
    },
    // Vertical axis line meeting the far end of the stub
    {
      t: 'LINE', l: 'AXIS-TAG', fb: 'AXIS_SYM', h: 'A1', __src: 'spoof_d',
      p1: [18000 - 1000 / Math.SQRT2, -2500 + 1000 / Math.SQRT2],
      p2: [18000 - 1000 / Math.SQRT2, 9500]
    }
  ];
  const filePath = path.join(dir, 'jogged_grid.jsonl');
  await fs.writeFile(filePath, floorPrims.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const orch = await orchestrateMultiStoryCad({
    geometryJsonlPaths: [{ label: 'plan_main', path: filePath }],
    discipline: 'arch',
    minRecordsPerFrame: 15,
    solveFloors: false
  });

  // Grid '4' must resolve to the jogged vertical line coordinate (~17292.89), NOT the displaced circle center (18000)!
  const grid4X = orch.globalGridTable.verticalMm['4'];
  assert.ok(Number.isFinite(grid4X), 'jogged grid 4 must be detected');
  assert.ok(Math.abs(grid4X - (18000 - 1000 / Math.SQRT2)) <= 2, `expected jogged grid 4 at ~17292.89, got ${grid4X}`);
});
