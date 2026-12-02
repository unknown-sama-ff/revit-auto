import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildOpeningTypeCopyPlan } from '../cad-opening-types.mjs';
import { synthesizeRevitCatalogFromSnapshot } from '../cad-live-catalog.mjs';
import { validateArchitectureTypeCopyPlan } from '../architecture-type-copy.mjs';
import { runStagedExecution } from '../cad-execution-runner.mjs';
import { validateOperations } from '../workflows.mjs';

const dimensions = {
  width: { parameterId: -21, name: 'Width' },
  height: { parameterId: -22, name: 'Height' }
};
const revitCatalog = {
  defaultDoorSymbolId: 11, doubleDoorSymbolId: 12, fireDoorSymbolId: 13,
  defaultWindowSymbolId: 14, louverWindowSymbolId: 15,
  doorDimensionParams: dimensions, windowDimensionParams: dimensions,
  doorSymbolMap: { M0820: 16 }, windowSymbolMap: { C1010: 17 }
};
const opening = (code, category, widthMm = 1000, heightMm = 2000) => ({ code, category, widthMm, heightMm });

test('unmapped schedule types get a dedicated validated copy batch and unique safe names', () => {
  const rows = [
    opening('M0920', 'door', 902.5, 2000.3), opening('FM1020', 'fire_door'),
    opening('M1520', 'door', 1500), opening('C1210', 'window', 1200, 1000),
    opening('LBY1210', 'louver', 1200, 1000), opening('M0820', 'door'), opening('C1010', 'window'),
    opening('C/A', 'window'), opening('C:A', 'window'), opening('MQ1224', 'curtain_wall')
  ];
  const result = buildOpeningTypeCopyPlan({ semanticReport: { openings: { inventory: rows } }, revitCatalog, isLiveCatalog: true });
  assert.deepEqual(result.operations.map(op => op.sourceTypeId), [11, 13, 12, 14, 15, 14, 14]);
  assert.deepEqual(result.operations[0].dimensions.map(dimension => dimension.valueMm), [903, 2000]);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.batches[0].batchId, '03_architecture_batch_00_opening_types');
  assert.equal(result.batches[0].stage, '03_architecture');
  assert.deepEqual(result.batches[0].operations, result.operations);
  assert.equal(new Set(result.operations.map(op => op.id)).size, result.operations.length);
  assert.notEqual(result.operations[5].name, result.operations[6].name);
  assert.deepEqual(result.typeBindings.filter(binding => binding.opId).map(binding => binding.code),
    ['M0920', 'FM1020', 'M1520', 'C1210', 'LBY1210', 'C/A', 'C:A']);
  assert.deepEqual(result.skippedExisting.map(({ code, symbolId }) => [code, symbolId]), [['M0820', 16], ['C1010', 17]]);
  validateOperations(result.operations);
  validateArchitectureTypeCopyPlan(result.operations);
});

test('wide or explicitly double-leaf doors cannot copy a single-leaf source', () => {
  const semanticReport = { openings: {
    M1420: { category: 'door', widthMm: 1400, heightMm: 2000 },
    M1421: { category: 'door', widthMm: 1399.6, heightMm: 2100 },
    M1220: { category: 'fire_door', isDoubleLeaf: true, widthMm: 1200, heightMm: 2000 },
    M1320: { category: 'double_leaf_door', widthMm: 1300, heightMm: 2000 }
  } };
  for (const doubleDoorSymbolId of [undefined, revitCatalog.defaultDoorSymbolId]) {
    const result = buildOpeningTypeCopyPlan({ semanticReport, revitCatalog: { ...revitCatalog, doubleDoorSymbolId } });
    assert.deepEqual(result.operations, []);
    assert.deepEqual(result.skippedCodes.map(row => row.reason), Array(4).fill('missing_double_door_source'));
    assert.equal(result.warnings.length, 4);
  }
});

test('missing, duplicate or invalid dimension parameters skip cleanly', () => {
  const semanticReport = { openings: [opening('M0920', 'door'), opening('C1210', 'window')] };
  const catalog = { defaultDoorSymbolId: 11, defaultWindowSymbolId: 14 };
  const result = buildOpeningTypeCopyPlan({ semanticReport, revitCatalog: catalog, isLiveCatalog: true,
    options: { doorDimensionParams: { width: dimensions.width, height: dimensions.width } } });
  assert.deepEqual(result.operations, []);
  assert.deepEqual(result.batches, []);
  assert.deepEqual(result.skippedCodes.map(row => row.reason), Array(2).fill('missing_dimension_params'));
  assert.equal(result.warnings.length, 2);
  const disabled = buildOpeningTypeCopyPlan({ semanticReport, revitCatalog, options: { autoCreateOpeningTypes: false } });
  assert.deepEqual(disabled, { operations: [], batches: [], typeBindings: [], skippedExisting: [], skippedCodes: [], warnings: [] });
});

test('a refreshed native catalog makes schedule type copies idempotent and retains their IDs', () => {
  const semanticReport = { openings: [
    opening('M1021', 'door', 1000, 2100),
    opening('c-1518', 'window', 1500, 1800),
    opening('FM甲1021', 'fire_door', 1000, 2100),
    opening('C/A', 'window'), opening('C:A', 'window')
  ] };
  const initial = buildOpeningTypeCopyPlan({ semanticReport, revitCatalog });
  assert.equal(initial.operations.length, 5);
  const familyTypes = initial.operations.map(({ category, name }, index) => ({
    category, type: index === 1 ? 'win_C 1518_2' : ' ' + name.toLowerCase() + ' ', id: 30 + index
  }));
  const liveCatalog = synthesizeRevitCatalogFromSnapshot({ familyTypes: familyTypes.slice(0, 3) });
  const partial = buildOpeningTypeCopyPlan({ semanticReport, revitCatalog: { ...revitCatalog, ...liveCatalog,
    defaultWindowSymbolId: revitCatalog.defaultWindowSymbolId } });
  assert.equal(partial.operations.length, 2);
  assert.deepEqual(partial.skippedExisting.map(row => row.symbolId), [30, 31, 32]);

  const refreshed = synthesizeRevitCatalogFromSnapshot({ familyTypes });
  const rerun = buildOpeningTypeCopyPlan({ semanticReport, revitCatalog: refreshed, isLiveCatalog: true });
  assert.deepEqual(rerun.operations, []);
  assert.deepEqual(rerun.batches, []);
  assert.deepEqual(rerun.skippedExisting.map(({ code, symbolId }) => [code, symbolId]), [
    ['M1021', 30], ['C-1518', 31], ['FM甲1021', 32], ['C/A', 33], ['C:A', 34]
  ]);
  assert.deepEqual(rerun.typeBindings, rerun.skippedExisting.map(row => ({ ...row, sourceTypeId: row.symbolId })));
  assert.deepEqual(rerun.warnings, []);
});

test('existing bindings accept normalized code maps and live family names without copy prerequisites', () => {
  const semanticReport = { openings: [
    { code: 'm1021', category: 'door' }, { code: 'c 1518', category: 'window' },
    { code: 'FM甲1021', category: 'fire_door' }
  ] };
  const result = buildOpeningTypeCopyPlan({ semanticReport, revitCatalog: {
    doorTypeByCode: { 'door_M1021_1': { symbolId: 61 } },
    windowTypeByCode: { 'C-1518': 62 },
    liveCatalog: { familyTypes: [
      { category: 'Doors', type: 'fm甲1021 (1000x2100)', id: 63 },
      { category: 'Windows', type: 'FM甲1021 (1000x2100)', id: 64 }
    ] }
  } });
  assert.deepEqual(result.operations, []);
  assert.deepEqual(result.skippedExisting.map(row => row.symbolId), [61, 62, 63]);
  assert.deepEqual(result.warnings, []);
});

async function runnerFixture(t) {
  const artifactDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-opening-types-'));
  t.after(() => fs.rm(artifactDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(artifactDir, 'stages'));
  const copy = buildOpeningTypeCopyPlan({ semanticReport: { openings: [opening('M0920', 'door')] }, revitCatalog });
  const stageKey = '03_architecture';
  const batches = [
    { batchId: stageKey + '_batch_01', operations: [
      { operationType: 'create_wall', id: 'host', levelId: 21, wallTypeId: 22, heightMm: 3000,
        start: { xMm: 0, yMm: 0 }, end: { xMm: 4000, yMm: 0 } },
      { operationType: 'create_family_instance', id: 'door', symbolId: 11, levelId: 21, hostElementId: '@host',
        mark: 'M0920', xMm: 2000, yMm: 0, zMm: 0 }
    ] },
    { batchId: copy.batches[0].batchId, operations: copy.operations }
  ];
  const metadata = [];
  for (const { batchId, operations } of batches) {
    validateOperations(operations);
    const meta = { batchId, operationCount: operations.length, valid: true };
    await fs.writeFile(path.join(artifactDir, 'stages', batchId + '.json'), JSON.stringify({ ...meta, stageKey, operations }));
    metadata.push(meta);
  }
  await fs.writeFile(path.join(artifactDir, 'manifest.json'), JSON.stringify({
    catalogBinding: { catalogMode: 'live_revit_catalog', boundLevels: [] },
    openingTypeBindings: copy.typeBindings,
    executionPlan: { summary: { allValid: true }, stages: [{ stageKey, batches: metadata }] }
  }));
  return { artifactDir, opId: copy.operations[0].id, placement: batches[0].operations };
}

test('runner persists created type IDs before resuming dependent placements', async t => {
  const { artifactDir, opId, placement } = await runnerFixture(t);
  const modelPath = path.resolve(artifactDir, 'Example.rvt');
  let revision = 1, firstPlacement = true, typesConfirmed = 0, pending = null;
  const placementSymbols = [];
  const request = { artifactDir, mode: 'execute', allowDocumentPath: modelPath, auditAfter: false,
    async callRevitImpl(method, params) {
      switch (method) {
        case 'revit.context.get': return { active: true, document: { identity: 'mock', revision, path: modelPath } };
        case 'revit.plan.create': {
          assert.equal(params.expectedRevision, revision);
          validateOperations(params.operations);
          const isCopy = params.operations[0].operationType === 'duplicate_architecture_type';
          if (!isCopy) {
            placementSymbols.push(params.operations[1].symbolId);
            if (firstPlacement) { firstPlacement = false; throw new Error('mock preview interruption'); }
          }
          pending = isCopy ? 'type-copy' : 'placement';
          return { planId: pending, status: 'pending' };
        }
        case 'revit.plan.confirm': {
          assert.equal(params.planId, pending);
          revision++;
          if (pending !== 'type-copy') return { status: 'committed' };
          typesConfirmed++;
          return { status: 'committed', references: { [opId]: 42 }, createdElementIds: [42] };
        }
        default: assert.fail('Unexpected bridge method ' + method);
      }
    }
  };
  const first = await runStagedExecution(request);
  assert.equal(first.status, 'failed_preview');
  const checkpoint = JSON.parse(await fs.readFile(first.checkpointPath, 'utf8'));
  assert.deepEqual(checkpoint.createdOpeningTypes, { [opId]: 42 });
  const resumed = await runStagedExecution({ ...request, resume: true });
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.batchesSkipped, 1);
  assert.equal(typesConfirmed, 1);
  assert.deepEqual(placementSymbols, [42, 42]);
  assert.equal(placement[1].symbolId, 11);
});

test('a committed type copy without an identified result blocks dependent placement and retry', async t => {
  const { artifactDir } = await runnerFixture(t);
  const modelPath = path.resolve(artifactDir, 'Example.rvt');
  let revision = 1, previews = 0;
  const request = { artifactDir, mode: 'execute', allowDocumentPath: modelPath, auditAfter: false,
    async callRevitImpl(method) {
      if (method === 'revit.context.get') return { active: true, document: { identity: 'mock', revision, path: modelPath } };
      if (method === 'revit.plan.create') {
        previews++;
        return { planId: 'type-copy', status: 'pending' };
      }
      assert.equal(method, 'revit.plan.confirm');
      revision++;
      return { status: 'committed', createdElementIds: [42] };
    }
  };
  const first = await runStagedExecution(request);
  assert.equal(first.status, 'commit_unverified');
  assert.match(first.batches[0].error, /did not identify the created opening type/);
  const resumed = await runStagedExecution({ ...request, resume: true });
  assert.equal(resumed.status, 'blocked_unresolved_confirm');
  assert.equal(previews, 1);
});
