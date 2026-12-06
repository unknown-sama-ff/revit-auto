import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseExecuteCliArgs, runExecuteCli } from '../cad-execute-cli.mjs';
import { remapBatchOperations, runStagedExecution } from '../cad-execution-runner.mjs';
import { buildOpeningTypeCopyPlan } from '../cad-opening-types.mjs';

const projectPath = path.win32.join('X:/', 'Models', 'Example.rvt');
const stageKeys = ['01_datums', '02_structure', '03_architecture', '04_stairs_and_shafts', '05_rooms'];
const point = (xMm, yMm) => ({ xMm, yMm });
const boundLevels = [0, 3000].map((elevationMm, index) => ({
  floorKey: 'L' + index, name: 'Level ' + index, elevationMm,
  levelId: 900001 + index, isSyntheticLevelId: true
}));
const nativeLevels = boundLevels.map(({ name, elevationMm }, index) => ({ id: 501 + index, name, elevationMm }));
const datums = boundLevels.map(({ name, elevationMm }, index) => ({
  operationType: 'create_level', id: 'level_' + index, name, elevationMm
}));
const column = {
  operationType: 'create_structural_column', symbolId: 81, baseLevelId: 900001,
  topLevelId: 900002, baseOffsetMm: 0, topOffsetMm: 0, point: point(0, 0)
};
const wall = {
  operationType: 'create_wall', wallTypeId: 82, levelId: 900001, heightMm: 3000,
  start: point(0, 0), end: point(4000, 0)
};
const floor = {
  operationType: 'create_floor', floorTypeId: 83, levelId: 900002,
  boundary: [point(0, 0), point(4000, 0), point(4000, 4000)]
};

async function fixture(t, { catalogMode = 'live_revit_catalog', batches = [[datums], [[column]], [[wall, floor]]],
  openingTypePlan } = {}) {
  const artifactDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-runner-test-'));
  t.after(() => fs.rm(artifactDir, { force: true, recursive: true }));
  await fs.mkdir(path.join(artifactDir, 'stages'));
  const stages = [];
  for (const [index, stageKey] of stageKeys.entries()) {
    const metadata = [];
    const stageBatches = (batches[index] ?? []).map((operations, batchIndex) => ({
      batchId: stageKey + '_batch_' + String(batchIndex + 1).padStart(2, '0'), operations
    }));
    if (stageKey === '03_architecture' && openingTypePlan) stageBatches.push(...openingTypePlan.batches);
    for (const { batchId, operations } of stageBatches) {
      const meta = { batchId, operationCount: operations.length, valid: true };
      await fs.writeFile(path.join(artifactDir, 'stages', batchId + '.json'),
        JSON.stringify({ ...meta, stageKey, operations }));
      metadata.push(meta);
    }
    stages.push({ stageKey, batchCount: metadata.length, allBatchesValid: true, batches: metadata });
  }
  await fs.writeFile(path.join(artifactDir, 'manifest.json'), JSON.stringify({
    catalogBinding: { catalogMode, boundLevels, boundLevelCount: boundLevels.length },
    ...(openingTypePlan && { openingTypeBindings: openingTypePlan.typeBindings }),
    executionPlan: { stages, summary: { allValid: true } }
  }));
  return artifactDir;
}

function mockRevit({ levels = [], identity = 'session-a' } = {}) {
  const calls = [];
  const state = { levels, identity, revision: 10, path: projectPath };
  const pending = new Map();
  async function callRevitImpl(method, params) {
    calls.push([method, params]);
    switch (method) {
      case 'revit.context.get':
        return { active: true, document: { identity: state.identity, revision: state.revision, path: state.path }, levels: state.levels };
      case 'revit.plan.create': {
        assert.equal(params.documentIdentity, state.identity);
        assert.equal(params.expectedRevision, state.revision);
        const planId = 'plan-' + calls.length;
        pending.set(planId, params.operations);
        return { planId, status: 'pending', documentIdentity: state.identity, documentRevision: state.revision };
      }
      case 'revit.plan.cancel':
        assert.ok(pending.delete(params.planId));
        return { status: 'cancelled' };
      case 'revit.plan.confirm': {
        assert.equal(path.win32.normalize(params.allowDocumentPath).toLowerCase(), path.win32.normalize(state.path).toLowerCase());
        const ops = pending.get(params.planId);
        assert.ok(pending.delete(params.planId));
        if (ops.some(op => op.operationType === 'create_level')) state.levels = nativeLevels;
        const startRevision = state.revision++;
        return { status: 'committed', planId: params.planId, nativeChanges: {
          documentIdentity: state.identity, startRevision, endRevision: state.revision
        } };
      }
      case 'revit.audit.run':
        return { documentIdentity: state.identity, documentRevision: state.revision, warningCount: 2,
          architectureGeometryAudit: { openingCollisionTotalCount: 0, scannedRoomCount: 4 } };
      default: assert.fail('Unexpected bridge method ' + method);
    }
  }
  return { callRevitImpl, calls, state };
}

test('CLI defaults to preview and requires an explicit execute allowlist', () => {
  assert.equal(parseExecuteCliArgs(['-i', 'output']).mode, 'dry-run-preview');
  assert.throws(() => parseExecuteCliArgs(['output', '--execute', '--dry-run-preview']), /mutually exclusive/);
  assert.throws(() => parseExecuteCliArgs(['output', '--execute']), /requires --allow-document/);
  assert.deepEqual(parseExecuteCliArgs(['output', '--execute', '--allow-document', projectPath,
    '--stages', '01_datums,02_structure', '--resume', '--no-audit-after', '--continue-on-error']), {
    artifactDir: 'output', mode: 'execute', allowDocumentPath: projectPath,
    stagesFilter: stageKeys.slice(0, 2), resume: true, auditAfter: false, stopOnError: false
  });
});

test('preview cancels every plan, records output and resumes without re-previewing', async t => {
  const artifactDir = await fixture(t);
  const { callRevitImpl, calls, state } = mockRevit({ levels: nativeLevels });
  const result = await runStagedExecution({ artifactDir, callRevitImpl });
  assert.equal(result.status, 'completed');
  assert.equal(result.batchesSucceeded, 3);
  assert.deepEqual(calls.map(([method]) => method),
    ['revit.context.get', ...Array.from({ length: 3 }, () => ['revit.plan.create', 'revit.plan.cancel']).flat()]);
  assert.equal(state.revision, 10);
  assert.equal(JSON.parse(await fs.readFile(result.checkpointPath, 'utf8')).batches[2].status, 'preview_passed');
  assert.doesNotMatch(await fs.readFile(result.reportPath, 'utf8'), /Ctrl \+ S/);
  const resumed = await runStagedExecution({ artifactDir, resume: true, callRevitImpl });
  assert.equal(resumed.batchesSkipped, 3);
  assert.equal(calls.length, 8);
});

test('execute rejects absent or different paths before creating a plan', async t => {
  const artifactDir = await fixture(t);
  for (const allowDocumentPath of [undefined, path.win32.join('X:/', 'Other.rvt')]) {
    const { callRevitImpl, calls } = mockRevit();
    const result = await runStagedExecution({ artifactDir, mode: 'execute', allowDocumentPath, callRevitImpl });
    assert.equal(result.status, 'blocked_document_mismatch');
    assert.deepEqual(calls.map(([method]) => method), ['revit.context.get']);
  }
});

test('synthetic catalog IDs block even after synthetic levels resolve', async t => {
  const artifactDir = await fixture(t, {
    catalogMode: 'dry_run_synthetic', batches: [[], [[{ ...wall, wallTypeId: 900080 }]]]
  });
  const { callRevitImpl, calls } = mockRevit({ levels: nativeLevels });
  const result = await runStagedExecution({ artifactDir, mode: 'execute', allowDocumentPath: projectPath, callRevitImpl });
  assert.equal(result.status, 'blocked_unmapped_synthetic_ids');
  assert.deepEqual(result.batches[0].unmappedSyntheticIds, [900080]);
  assert.deepEqual(calls.map(([method]) => method), ['revit.context.get']);
});

test('remapping is pure and preserves verified catalog IDs', () => {
  const ops = [{ hostLevelId: 900001, roofLevelId: 900002, nested: { beamLevelId: 900001 }, roofTypeId: 900080 }];
  const result = remapBatchOperations(ops, new Map([[900001, 501]]), {
    syntheticLevelIds: new Set([900001, 900002]), isDryRunSyntheticCatalog: true, liveCatalogIds: new Set([900080])
  });
  assert.equal(result.remappedCount, 2);
  assert.deepEqual(result.unmappedSyntheticIds, [900002]);
  assert.deepEqual(result.operations, [{ ...ops[0], hostLevelId: 501, nested: { beamLevelId: 501 } }]);
  assert.equal(ops[0].hostLevelId, 900001);
});

test('opening placement remaps normalized marks to committed and existing symbols across resume', async t => {
  const dimensions = { width: { parameterId: -21, name: 'Width' }, height: { parameterId: -22, name: 'Height' } };
  const openings = [
    { code: 'm1021 (1000x2100)', category: 'door', widthMm: 1000, heightMm: 2100 },
    { code: 'GFMY1123', category: 'fire_door', widthMm: 1100, heightMm: 2300 },
    { code: 'C 1518', category: 'window', widthMm: 1500, heightMm: 1800 },
    { code: 'FM甲1021', category: 'fire_door', widthMm: 1000, heightMm: 2100 },
    { code: 'C1212', category: 'window', widthMm: 1200, heightMm: 1200 }
  ];
  const openingTypePlan = buildOpeningTypeCopyPlan({
    semanticReport: { openings }, revitCatalog: {
      defaultDoorSymbolId: 21, fireDoorSymbolId: 22, defaultWindowSymbolId: 23,
      doorDimensionParams: dimensions, windowDimensionParams: dimensions,
      existingOpeningTypeNames: [{ name: 'C1212 (1200x1200)', category: 'OST_Windows', symbolId: 24 }]
    }, options: { maxOpsPerBatch: 2 }
  });
  assert.equal(openingTypePlan.batches.length, 2);
  const created = Object.fromEntries(openingTypePlan.operations.map((op, index) => [op.id, 71 + index]));
  const placements = [
    ['M1021#2x', 21, 71], ['door_m1021_1', 21, 71], ['GFMY1123#3x', 21, 72],
    ['C-1518', 23, 73], ['win_C1518_2', 23, 73], ['C 1518', 23, 73],
    ['FM甲1021 (1000x2100)', 21, 74], ['c1212#2', 23, 24],
    ['C1212', 24, 24], ['C-1518', 25, 25], ['M1021-D', 21, 21]
  ];
  const operations = placements.map(([mark, symbolId], index) => ({
    operationType: 'create_family_instance', id: 'placement_' + index, symbolId,
    mark, levelId: nativeLevels[0].id, xMm: index * 500, yMm: 0, zMm: 0
  }));
  const artifactDir = await fixture(t, {
    batches: [[], [], [operations.slice(0, 4), operations.slice(4)]], openingTypePlan
  });
  const { callRevitImpl, state } = mockRevit({ levels: nativeLevels });
  const modelPath = path.join(artifactDir, 'Example.rvt');
  state.path = modelPath;
  let pendingOperations, copyCommits = 0, interrupt = true;
  const actualSymbols = [];
  const request = { artifactDir, mode: 'execute', allowDocumentPath: modelPath, auditAfter: false,
    async callRevitImpl(method, params) {
      if (method === 'revit.context.get') {
        return { ...await callRevitImpl(method, params), familyTypes: [{ id: 25, category: 'Furniture' }] };
      }
      if (method === 'revit.plan.create') {
        pendingOperations = params.operations;
        if (pendingOperations[0].operationType === 'create_family_instance') {
          actualSymbols.push(pendingOperations.map(op => op.symbolId));
          if (interrupt) { interrupt = false; throw new Error('mock placement preview interruption'); }
        }
      }
      const response = await callRevitImpl(method, params);
      if (method === 'revit.plan.confirm' && pendingOperations[0].operationType === 'duplicate_architecture_type') {
        copyCommits++;
        const references = Object.fromEntries(pendingOperations.map(op => [op.id, created[op.id]]));
        return { ...response, references, createdElementIds: Object.values(references) };
      }
      return response;
    }
  };
  const first = await runStagedExecution(request);
  assert.equal(first.status, 'failed_preview');
  assert.deepEqual(JSON.parse(await fs.readFile(first.checkpointPath, 'utf8')).createdOpeningTypes, created);
  const resumed = await runStagedExecution({ ...request, resume: true });
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.batchesSkipped, 2);
  assert.equal(copyCommits, 2);
  const expected = placements.map(([, , id]) => id);
  assert.deepEqual(actualSymbols, [expected.slice(0, 4), expected.slice(0, 4), expected.slice(4)]);
});

test('execute binds stage-one native levels, pins all batches and reports the read-only audit', async t => {
  const artifactDir = await fixture(t);
  const { callRevitImpl, calls } = mockRevit();
  const result = await runStagedExecution({
    artifactDir, mode: 'execute', allowDocumentPath: projectPath.toLowerCase().replaceAll('\\', '/'), callRevitImpl
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.finalRevision, 13);
  assert.deepEqual(result.remappedLevelIds, { 900001: 501, 900002: 502 });
  const previews = calls.filter(([method]) => method === 'revit.plan.create').map(([, params]) => params);
  assert.deepEqual(previews.map(preview => preview.expectedRevision), [10, 11, 12]);
  assert.deepEqual(previews[1].operations, [{ ...column, baseLevelId: 501, topLevelId: 502 }]);
  assert.deepEqual(previews[2].operations, [{ ...wall, levelId: 501 }, { ...floor, levelId: 502 }]);
  assert.equal(calls.filter(([method]) => method === 'revit.plan.confirm').length, 3);
  assert.equal(calls.at(-1)[0], 'revit.audit.run');
  assert.equal(result.auditSummary.warningCount, 2);
  assert.equal(result.auditSummary.scannedRoomCount, 4);
  assert.match(await fs.readFile(result.reportPath, 'utf8'), /Ctrl \+ S/);
});

test('resume skips committed work, then refuses a changed identity or revision', async t => {
  const artifactDir = await fixture(t);
  const { callRevitImpl, calls, state } = mockRevit();
  const options = { artifactDir, mode: 'execute', allowDocumentPath: projectPath, callRevitImpl, auditAfter: false };
  const first = await runStagedExecution({ ...options, stagesFilter: ['01_datums'] });
  assert.equal(first.batchesSucceeded, 1);
  const resumed = await runStagedExecution({ ...options, resume: true });
  assert.equal(resumed.batchesSkipped, 1);
  assert.equal(resumed.batchesSucceeded, 2);
  const count = calls.length;
  state.revision++;
  assert.equal((await runStagedExecution({ ...options, resume: true })).status, 'blocked_resume_state_mismatch');
  state.identity = 'session-b';
  assert.equal((await runStagedExecution({ ...options, resume: true })).status, 'blocked_resume_identity_mismatch');
  assert.deepEqual(calls.slice(count).map(([method]) => method), ['revit.context.get', 'revit.context.get']);
});

test('a preview with errors is cancelled and never confirmed', async t => {
  const artifactDir = await fixture(t);
  const mock = mockRevit();
  const callRevitImpl = async (method, params) => {
    const response = await mock.callRevitImpl(method, params);
    return method === 'revit.plan.create' ? { ...response, errors: ['validation failed'] } : response;
  };
  const result = await runStagedExecution({ artifactDir, mode: 'execute', allowDocumentPath: projectPath, callRevitImpl });
  assert.equal(result.status, 'failed_preview');
  assert.deepEqual(mock.calls.map(([method]) => method), ['revit.context.get', 'revit.plan.create', 'revit.plan.cancel']);
});

test('confirmation interruption keeps its original plan and cannot be retried on resume', async t => {
  const artifactDir = await fixture(t);
  const mock = mockRevit();
  const callRevitImpl = async (method, params) => {
    if (method === 'revit.plan.confirm') throw new Error('Confirmation transport closed');
    return mock.callRevitImpl(method, params);
  };
  const options = { artifactDir, mode: 'execute', allowDocumentPath: projectPath, callRevitImpl, stopOnError: false };
  const interrupted = await runStagedExecution(options);
  assert.equal(interrupted.status, 'confirm_pending');
  assert.ok(JSON.parse(await fs.readFile(interrupted.checkpointPath, 'utf8')).batches[0].planId);
  assert.equal((await runStagedExecution({ ...options, resume: true })).status, 'blocked_unresolved_confirm');
  assert.equal(mock.calls.filter(([method]) => method === 'revit.plan.create').length, 1);
});

test('a path change after preview stops confirmation even when the session and revision match', async t => {
  const artifactDir = await fixture(t);
  const mock = mockRevit();
  const callRevitImpl = async (method, params) => {
    const response = await mock.callRevitImpl(method, params);
    if (method === 'revit.plan.create') mock.state.path = path.win32.join('X:/', 'Renamed.rvt');
    return response;
  };
  const result = await runStagedExecution({
    artifactDir, mode: 'execute', allowDocumentPath: projectPath, callRevitImpl, stopOnError: false
  });
  assert.equal(result.status, 'blocked_document_changed');
  assert.deepEqual(mock.calls.map(([method]) => method),
    ['revit.context.get', 'revit.plan.create', 'revit.context.get', 'revit.plan.cancel']);
});

test('CLI accepts an injected bridge and prints dashboard or clean JSON', async t => {
  const artifactDir = await fixture(t);
  for (const json of [false, true]) {
    let output = '';
    let errors = '';
    const io = { stdout: { write: text => output += text }, stderr: { write: text => errors += text } };
    const { callRevitImpl } = mockRevit({ levels: nativeLevels });
    assert.equal(await runExecuteCli([artifactDir, ...(json ? ['--json'] : [])], io, { callRevitImpl }), 0);
    assert.equal(errors, '');
    if (json) assert.equal(JSON.parse(output).batchesSucceeded, 3);
    else assert.match(output, /3 succeeded/);
  }
});
