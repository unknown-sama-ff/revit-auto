import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFoundationStageOperations, extractFoundationSpecFromNotes } from '../cad-foundation-stage.mjs';
import { buildDatumOperations } from '../cad-build-pipeline.mjs';
import { remapBatchOperations } from '../cad-execution-runner.mjs';
import { validateOperations } from '../workflows.mjs';

const globalGridTable = { verticalMm: { 1: 0, 2: 6000 }, horizontalMm: { A: 0, B: 6000 } };
const cap = (x, y, width = 1200, depth = 900) => ({
  t: 'LWPOLYLINE', l: 'BASE', c: true,
  pts: [[x, y], [x + width, y], [x + width, y + depth], [x, y + depth]]
});
const pile = { t: 'CIRCLE', l: 'PILE', c: [2200, 2300], r: 300 };
const ox = 20000, oy = 30000;
const origin = ([x, y]) => [x + ox, y + oy];
const axis = (code, from, to) => [
  { t: 'LINE', l: 'AXIS', p1: origin(from), p2: origin(to) },
  { t: 'INSERT', l: 'AXIS', b: 'AXIS', p: origin(from), a: [{ tag: 'GRID', val: code }] }
];
const frame = [
  ...axis('1', [0, -500], [0, 6500]), ...axis('2', [6000, -500], [6000, 6500]),
  ...axis('A', [-500, 0], [6500, 0]), ...axis('B', [-500, 6000], [6500, 6000]),
  { t: 'TEXT', l: 'TITLE', p: origin([3000, -1000]), v: 'Foundation Plan' }
];
const boundLevels = [{ levelId: 12, elevationMm: 0 }];
const input = {
  structRecords: [...frame, cap(ox + 1000, oy + 2000), cap(ox + 3500, oy + 2500, 300, 500),
    { t: 'TEXT', l: 'LABEL', p: origin([1200, 2200]), v: 'CT-8' }],
  globalGridTable, boundLevels
};
const specBlockers = result => result.blockers.filter(blocker =>
  blocker.severity === 'P1' && blocker.category === 'structural_foundation_spec');

test('aligned caps use normalized codes and size maps before fallback and stage batches validate', () => {
  const result = buildFoundationStageOperations({
    ...input, isLiveCatalog: true,
    revitCatalog: { defaultFoundationSymbolId: 20, foundationSymbolMap: { 'ct-8': 21, '300×500': 22 } },
    options: { foundationElevationMm: -800, maxOpsPerBatch: 1 }
  });
  assert.equal(result.alignedCapCount, 2);
  assert.equal(result.skippedCapCount, 0);
  assert.equal(result.resolvedCapSpec, true);
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.batches.map(batch => batch.batchId), [
    '02_structure_batch_00_foundations_1', '02_structure_batch_00_foundations_2'
  ]);
  assert.deepEqual(result.operations, [
    { operationType: 'create_isolated_foundation', id: 'fnd_1', levelId: 12, symbolId: 21,
      point: { xMm: 1600, yMm: 2450, zMm: -800 }, expectedPlanSize: { widthMm: 1200, depthMm: 900 } },
    { operationType: 'create_isolated_foundation', id: 'fnd_2', levelId: 12, symbolId: 22,
      point: { xMm: 3650, yMm: 2750, zMm: -800 }, expectedPlanSize: { widthMm: 300, depthMm: 500 } }
  ]);
  for (const batch of result.batches) {
    assert.equal(batch.stage, '02_structure');
    validateOperations(batch.operations);
  }
});

test('missing isolated types or native level bindings never use synthetic live IDs', () => {
  for (const revitCatalog of [null, { defaultFoundationSymbolId: 19, pileFoundationSymbolIds: [19] }]) {
    const result = buildFoundationStageOperations({
      ...input, isLiveCatalog: true, revitCatalog,
      options: { foundationElevationMm: -800, syntheticFoundationSymbolId: 900090 }
    });
    assert.deepEqual(result.operations, []);
    assert.match(result.catalogGaps[0], /OST_StructuralFoundation/);
    assert.ok(result.blockers.some(blocker => blocker.severity === 'P1' && blocker.category === 'revit_catalog_gap'));
    assert.equal(result.resolvedCapSpec, false);
  }
  const missingLevel = buildFoundationStageOperations({
    ...input, isLiveCatalog: true, revitCatalog: { defaultFoundationSymbolId: 19 },
    boundLevels: [{ ...boundLevels[0], isSyntheticLevelId: true }],
    options: { foundationElevationMm: -800 }
  });
  assert.deepEqual(missingLevel.operations, []);
  assert.equal(specBlockers(missingLevel).length, 1);
});

test('pile specs stay open, and only an explicit cap elevation resolves its spec', () => {
  const pileOnly = buildFoundationStageOperations({ structRecords: [pile], boundLevels });
  assert.equal(pileOnly.pileCount, 1);
  assert.equal(pileOnly.operations.length, 0);
  assert.equal(specBlockers(pileOnly).length, 1);
  const inputs = { structRecords: [cap(1000, 2000), pile], boundLevels };
  const blocked = buildFoundationStageOperations({ ...inputs, options: { foundationElevationMm: -800 } });
  assert.equal(blocked.operations.length, 0);
  assert.ok(blocked.warnings.length);
  const options = { allowUnalignedFoundations: true, syntheticFoundationSymbolId: 23 };
  const candidate = buildFoundationStageOperations({ ...inputs, options });
  assert.equal(candidate.operations[0].point.zMm, 0);
  assert.equal(candidate.resolvedCapSpec, false);
  assert.equal(specBlockers(candidate).length, 2);
  const resolved = buildFoundationStageOperations({ ...inputs, options: { ...options, foundationElevationMm: -800 } });
  assert.equal(resolved.operations[0].symbolId, 23);
  assert.equal(resolved.resolvedCapSpec, true);
  assert.equal(specBlockers(resolved).length, 1);
  assert.match(specBlockers(resolved)[0].message, /桩/);
  const disabled = buildFoundationStageOperations({ ...inputs, options: { ...options, includeFoundations: false } });
  for (const field of ['operations', 'batches', 'warnings', 'blockers']) assert.deepEqual(disabled[field], []);
});

test('execution runner remaps a foundation level without touching the symbol or absolute elevation', () => {
  const { operations } = buildFoundationStageOperations({ ...input, options: { foundationElevationMm: -800 } });
  const remapped = remapBatchOperations(operations, new Map([[12, 32]]), { syntheticLevelIds: new Set([12]) });
  assert.equal(remapped.remappedCount, 2);
  assert.deepEqual(remapped.unmappedSyntheticIds, []);
  assert.deepEqual(remapped.operations, operations.map(op => ({ ...op, levelId: 32 })));
  assert.equal(operations[0].levelId, 12);
  validateOperations(remapped.operations);
});

test('extractFoundationSpecFromNotes parses pile and cap elevations and unblocks complete specs while preserving incomplete blockers', () => {
  const notes = [
    { t: 'MTEXT', v: '桩径Φ800mm，桩顶标高：-6.200m，桩底标高：-24.500m' },
    { t: 'TEXT', v: '承台厚度1200mm，承台底标高-6.400m' }
  ];
  const spec = extractFoundationSpecFromNotes(notes);
  assert.equal(spec.pileDiameterMm, 800);
  assert.equal(spec.pileTopElevationMm, -6200);
  assert.equal(spec.pileBottomElevationMm, -24500);
  assert.equal(spec.capThicknessMm, 1200);
  assert.equal(spec.capBottomElevationMm, -6400);

  const records = [
    ...notes,
    { t: 'TEXT', l: 'TITLE', v: '基础平面布置图', p: [0, 0] },
    cap(0, 0, 2000, 1600, 'CT1')
  ];
  const stage = buildFoundationStageOperations({
    structRecords: records,
    globalGridTable: { verticalMm: { '1': 0 }, horizontalMm: { A: 0 } },
    boundLevels: [{ floorKey: 'B1', levelId: 10, elevationMm: -5400 }],
    revitCatalog: { defaultFoundationSymbolId: 500, pileFoundationSymbolIds: [501] },
    isLiveCatalog: true,
    options: { allowUnalignedFoundations: true }
  });
  assert.equal(stage.resolvedCapSpec, true);
  assert.equal(stage.operations.length, 1);
  assert.equal(stage.operations[0].point.zMm, -6400);
  assert.deepEqual(stage.capSizeGroups, [{ sizeKey: '2000X1600', widthMm: 2000, depthMm: 1600, count: 1 }]);
});

test('foundation notes keep explicit metre units and reject conflicting or incomplete schedules', () => {
  const r = extractFoundationSpecFromNotes([{t:'TEXT',v:'桩顶标高 +120.000m，桩底标高 -300mm，承台厚1.25米，桩长18m，桩长 18000mm'}]);
  assert.equal(r.pileTopElevationMm,120000);
  assert.equal(r.pileBottomElevationMm,-300);
  assert.equal(r.capThicknessMm,1250);
  assert.equal(r.pileLengthMm,18000);
  assert.deepEqual(r.conflicts,[]);
  const conflict = extractFoundationSpecFromNotes([{t:'MTEXT',v:'桩长18m~25m，桩径700mm，桩径750mm，承台厚1400mm，承台高1200mm'}]);
  assert.equal(conflict.pileLengthMm,null);
  assert.equal(conflict.pileDiameterMm,null);
  assert.equal(conflict.capThicknessMm,null);
  const records = [cap(0,0),pile,{t:'TEXT',v:'桩径800mm，桩顶标高-1.2m，桩底标高-20m，承台底标高-1.2m，承台底标高-2.3m'}];
  const stage = buildFoundationStageOperations({structRecords:records, boundLevels,
    revitCatalog:{pileFoundationSymbolIds:[11]},options:{allowUnalignedFoundations:true,syntheticFoundationSymbolId:22}});
  assert.equal(stage.resolvedPileSpec,false);
  assert.equal(stage.resolvedCapSpec,false);
  assert.equal(stage.operations.length,0);
  assert.ok(stage.blockers.some(b=>b.message.includes('桩径说明')));
  assert.ok(stage.blockers.some(b=>b.message.includes('承台底标高')));
});

test('buildDatumOperations detects unmatched redundant template levels without creating duplicate matches', () => {
  const res = buildDatumOperations(
    [{ floorKey: '1F', name: '1F', elevationMm: 0 }, { floorKey: '2F', name: '2F', elevationMm: 5100 }],
    { verticalMm: { '1': 0 }, horizontalMm: { A: 0 } },
    { levels: [{ id: 311, name: '标高 1', elevationMm: 0 }, { id: 694, name: '标高 2', elevationMm: 4000 }] }
  );
  assert.equal(res.matchedLevelCount, 1);
  assert.equal(res.createdLevelCount, 1);
  assert.equal(res.redundantExistingLevelCount, 1);
  assert.deepEqual(res.redundantExistingLevels, [{ id: 694, name: '标高 2', elevationMm: 4000 }]);
});
