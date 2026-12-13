import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { adjustMepElevationForBeamClearance, buildMepStageOperations, inferMepDomainFromSource } from '../cad-mep-stage.mjs';
import { runCadBuildPipeline } from '../cad-build-pipeline.mjs';
import { runCli } from '../cad-build-cli.mjs';
import { runExecuteCli } from '../cad-execute-cli.mjs';
import { validateOperations } from '../workflows.mjs';

const line = (l, p1, p2) => ({ t: 'LINE', l, p1, p2 });
const caption = (v) => ({ t: 'TEXT', l: 'TITLE', v, p: [0, 0] });
const arch = {
  label: 'architecture.jsonl',
  records: [caption('一层建筑平面图'), ...Array.from({ length: 8 }, (_, i) =>
    line('A-WALL', [0, i * 300], [5000, i * 300]))]
};
const pipeLayer = 'M-PIPE';
const plumbing = {
  label: 'services.jsonl',
  records: [
    caption('一层给排水平面图'),
    line(pipeLayer, [1000, 1000], [4000, 1000]),
    line(pipeLayer, [2500, 1000], [2500, 2000]),
    line(pipeLayer, [4000, 1000], [4000, 2000]),
    line('A-WALL', [0, 0], [5000, 0])
  ]
};
const nativePipe = { pipeTypeId: 61, pipeSystemTypeId: 62 };
const mepStage = result => result.executionPlan.stages.find(stage => stage.stageKey === '06_mep');
const runMixed = (sources, options = {}) => runCadBuildPipeline({
  sourceRecords: [arch, ...sources], solveFloors: false, ...options
});

function captureOutput() {
  const capture = { stdout: '', stderr: '' };
  const io = Object.fromEntries(Object.keys(capture).map(key => [key, {
    write: text => { capture[key] += text; }
  }]));
  return { capture, io };
}

test('MEP domain inference uses filenames, layers, text and the generic fallback', () => {
  assert.equal(inferMepDomainFromSource({ label: '2F_HVAC.jsonl' }, []), 'duct');
  assert.equal(inferMepDomainFromSource({}, [line('E-TRAY', [0, 0], [100, 0])]), 'cable_tray');
  assert.equal(inferMepDomainFromSource({}, [caption('强电穿线管平面图')]), 'conduit');
  assert.equal(inferMepDomainFromSource({}, [caption('屋面消防喷淋平面图')]), 'pipe');
  assert.equal(inferMepDomainFromSource({ label: 'MEP.jsonl' }, []), 'pipe');
});

test('mixed input directory emits a same-batch elbow and tee, reports Stage 6 and supports --no-mep', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-mep-stage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outputDir = path.join(root, 'output');
  for (const source of [arch, plumbing]) {
    await fs.writeFile(path.join(root, source.label), source.records.map(record => JSON.stringify(record)).join('\n'));
  }
  const { capture, io } = captureOutput();
  assert.equal(await runCli(['--input', root, '--output', outputDir], io), 0, capture.stderr);
  assert.match(capture.stdout, /06_mep: 1 batch\(es\), 6 ops \[PASS\]/);
  const manifest = JSON.parse(await fs.readFile(path.join(outputDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.classification.files.find(file => file.label === plumbing.label).role, 'mep_plan');
  assert.equal(manifest.classification.files.find(file => file.label === arch.label).role, 'arch_plan');
  assert.equal(manifest.summary.mepSourceCount, 1);
  assert.equal(manifest.summary.mepRunsEmitted, 4);
  assert.equal(manifest.summary.mepFittingsEmitted, 2);
  const stage = mepStage(manifest);
  assert.equal(stage.allBatchesValid, true);
  const [{ batchId }] = stage.batches;
  const { operations } = JSON.parse(await fs.readFile(path.join(outputDir, 'stages', batchId + '.json'), 'utf8'));
  assert.doesNotThrow(() => validateOperations(operations));
  const level = manifest.catalogBinding.boundLevels.find(item => item.floorKey === '1F');
  const runs = operations.filter(op => op.operationType === 'create_pipe');
  assert.equal(runs.length, 4);
  assert.ok(runs.every(op => op.levelId === level.levelId && op.start.zMm === level.elevationMm + 2800));
  assert.ok(runs.every(op => [op.pipeTypeId, op.systemTypeId].every(id => Number.isSafeInteger(id) && id >= 900000)));
  assert.deepEqual(operations.filter(op => op.operationType === 'create_fitting')
    .map(op => op.fittingType).sort(), ['elbow', 'tee']);
  assert.match(await fs.readFile(path.join(outputDir, 'report.md'), 'utf8'), /06_mep.*PASS \(100%\)/);

  const disabled = captureOutput();
  assert.equal(await runCli(['--input', root, '--no-mep', '--json'], disabled.io), 0, disabled.capture.stderr);
  const result = JSON.parse(disabled.capture.stdout);
  assert.equal(result.mepSummary.enabled, false);
  assert.equal(mepStage(result).operationCount, 0);
  assert.deepEqual(result.executionPlan.stages.slice(0, 5), manifest.executionPlan.stages.slice(0, 5));
});

test('a live catalog skips only unbound domains and uses supplied native IDs and elevation for the remainder', async () => {
  const mixed = { ...plumbing, records: [...plumbing.records,
    line('M-DUCT', [1000, 3000], [4000, 3000]), line('E-TRAY', [0, 4000], [2000, 4000]),
    line('E-CONDUIT', [0, 5000], [2000, 5000])] };
  const levels = [{ id: 21, elevationMm: 0 }];
  const result = await runMixed([mixed], {
    revitCatalog: { levels, mep: { ...nativePipe, ductTypeId: 63, ductSystemTypeId: 0, cableTrayTypeId: 65, conduitTypeId: 66 } },
    mepDefaultOffsetMm: 2400
  });
  assert.ok(result.blockers.some(blocker => blocker.severity === 'P1' &&
    blocker.category === 'revit_catalog_gap' && blocker.message.includes('ductSystemTypeId')));
  assert.equal(result.catalogBinding.readyForLiveRevitExecution, false);
  assert.equal(result.mepSummary.sources.find(row => row.domain === 'duct').skippedReason, 'revit_catalog_gap');
  const ops = mepStage(result).batches.flatMap(batch => {
    assert.doesNotThrow(() => validateOperations(batch.operations));
    return batch.operations;
  });
  assert.equal(ops.length, 8);
  assert.equal(ops.some(op => op.operationType === 'create_duct'), false);
  const pipe = ops.find(op => op.operationType === 'create_pipe');
  assert.equal(pipe.pipeTypeId, nativePipe.pipeTypeId);
  assert.equal(pipe.systemTypeId, nativePipe.pipeSystemTypeId);
  assert.equal(pipe.levelId, levels[0].id);
  assert.equal(pipe.start.zMm, 2400);
  assert.equal(ops.find(op => op.operationType === 'create_cable_tray').cableTrayTypeId, 65);
  assert.equal(ops.find(op => op.operationType === 'create_conduit').conduitTypeId, 66);

  const missing = await runMixed([plumbing], { revitCatalog: { levels } });
  assert.equal(mepStage(missing).operationCount, 0);
  assert.ok(missing.blockers.some(blocker => blocker.category === 'revit_catalog_gap' &&
    blocker.message.includes('pipeSystemTypeId')));
});

test('ducts bind to the named basement floor and use project XY from matched CAD grids', async () => {
  const bubble = (name, p) => ({ t: 'INSERT', l: 'A-GRID', p, a: [{ val: name }] });
  const records = [
    caption('B1 HVAC PLAN'),
    line('A-GRID', [10000, 14000], [10000, 21000]),
    line('A-GRID', [9000, 15000], [16000, 15000]),
    bubble('1', [10000, 14000]), bubble('A', [9000, 15000]),
    line('M-DUCT', [11000, 16000], [14000, 16000]),
    line('M-DUCT', [14000, 16000], [14000, 18000])
  ];
  const stage = await buildMepStageOperations({
    sources: [{ label: 'plan.jsonl', records }],
    catalogBinding: {
      boundLevels: [{ floorKey: 'B1', levelId: 21, elevationMm: -3600 }, { floorKey: '1F', levelId: 22, elevationMm: 0 }],
      mep: { ductTypeId: 63, ductSystemTypeId: 64 }
    },
    globalGridTable: { verticalMm: { 1: 0 }, horizontalMm: { A: 0 } }
  });
  assert.equal(stage.summary.sources[0].xyBinding, 'matched_grids');
  const [{ operations, floorKey }] = stage.batches;
  assert.equal(floorKey, 'B1');
  assert.equal(operations[0].levelId, 21);
  assert.deepEqual(operations[0].start, { xMm: 1000, yMm: 1000, zMm: -800 });
  assert.equal(operations[0].systemTypeId, 64);
  assert.equal(operations[2].fittingType, 'elbow');
  assert.doesNotThrow(() => validateOperations(operations));
});

test('empty sources are skipped and prefixes obey both the MEP segment ceiling and alias-safe batch limit', async () => {
  const input = [
    { label: 'duct.jsonl', role: 'mep_plan', records: [line('M-DUCT', [0, 0], [0, 0]),
      { t: 'LWPOLYLINE', l: 'M-DUCT', pts: [null, [1, 1]] }] },
    { label: 'pipe.jsonl', role: 'mep_plan', records: Array.from({ length: 501 }, (_, i) =>
      line(pipeLayer, [i * 1000, 0], [(i + 1) * 1000, 0])) },
    { label: 'MEP.jsonl', records: [] }
  ];
  const result = await runMixed(input, { maxOpsPerBatch: 50 });
  const [invalid, capped, empty] = result.mepSummary.sources;
  assert.equal(invalid.skippedReason, 'no_valid_runs');
  assert.equal(empty.skippedReason, 'no_valid_runs');
  assert.equal(capped.extractedRunCount, 501);
  assert.equal(capped.segmentLimitOmittedCount, 1);
  assert.ok(capped.batchLimitOmittedCount > 0);
  assert.ok(capped.inputRunCount > 0);
  assert.equal(capped.omittedRunCount, 501 - capped.inputRunCount);
  assert.ok(capped.fittingsEmitted > 0);
  for (const batch of mepStage(result).batches) {
    assert.ok(batch.operationCount <= 50);
    assert.doesNotThrow(() => validateOperations(batch.operations));
  }
});

test('Runner previews exported 06_mep only, remaps its level and cancels the plan', async t => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-mep-preview-'));
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
  const result = await runCadBuildPipeline({
    sourceRecords: [arch, plumbing], outputDir, solveFloors: false, revitCatalog: { mep: nativePipe }
  }, { allowArbitraryOutputDir: true });
  const [level] = result.catalogBinding.boundLevels;
  assert.equal(level.isSyntheticLevelId, true);
  assert.equal(mepStage(result).batchCount, 1);

  const { capture, io } = captureOutput();
  const calls = [];
  const liveId = 23;
  const callRevitImpl = async (method, params) => {
    calls.push(method);
    if (method === 'revit.context.get') return { active: true, document: { identity: 'fixture-session', revision: 0 },
      levels: [{ id: liveId, name: level.name, elevationMm: level.elevationMm }] };
    if (method === 'revit.plan.create') {
      assert.equal(params.operations.length, 6);
      const runs = params.operations.filter(op => op.operationType === 'create_pipe');
      assert.equal(runs.length, 4);
      assert.ok(runs.every(op => op.levelId === liveId && op.pipeTypeId === nativePipe.pipeTypeId));
      assert.doesNotThrow(() => validateOperations(params.operations));
      return { planId: 'preview-plan', status: 'pending' };
    }
    if (method === 'revit.plan.cancel') {
      assert.equal(params.planId, 'preview-plan');
      return { status: 'cancelled' };
    }
    assert.fail('Unexpected preview call ' + method);
  };
  assert.equal(await runExecuteCli(['--input', outputDir, '--stages', '06_mep', '--dry-run-preview', '--json'],
    io, { callRevitImpl }), 0, capture.stderr || capture.stdout);
  assert.deepEqual(calls, ['revit.context.get', 'revit.plan.create', 'revit.plan.cancel']);
  const [batch] = JSON.parse(capture.stdout).batches;
  assert.equal(batch.stageKey, '06_mep');
  assert.equal(batch.status, 'preview_passed');
  assert.equal(batch.remappedCount, 4);
});

test('adjustMepElevationForBeamClearance lowers colliding runs below beam soffit and reports headroom conflicts', () => {
  const ok = adjustMepElevationForBeamClearance({
    levelElevationMm: 0, requestedOffsetMm: 2800, beamBottomEnvelopeMm: 3100, runHeightMm: 300, minClearanceMm: 100
  });
  assert.equal(ok.adjustedElevationMm, 2800);
  assert.equal(ok.loweredMm, 0);
  assert.equal(ok.headroomConflict, false);

  const lowered = adjustMepElevationForBeamClearance({
    levelElevationMm: 0, requestedOffsetMm: 2900, beamBottomEnvelopeMm: 2850, runHeightMm: 300, minClearanceMm: 100
  });
  assert.equal(lowered.adjustedElevationMm, 2600);
  assert.equal(lowered.loweredMm, 300);
  assert.equal(lowered.headroomConflict, false);

  const conflict = adjustMepElevationForBeamClearance({
    levelElevationMm: 0, requestedOffsetMm: 2800, beamBottomEnvelopeMm: 2300, runHeightMm: 400, minClearanceMm: 100, minHeadroomMm: 2100
  });
  assert.equal(conflict.adjustedElevationMm, 2000);
  assert.equal(conflict.headroomConflict, true);
});

test('MEP planning refuses conflicting names and mixed services sharing one pipe binding',async()=>{
  const sources=[{label:'MEP.jsonl',records:['B1_DCw_DHW','B1_DCw','B1_SPRK'].map((layer,i)=>
    line(layer,[i*1000,0],[(i+1)*1000,0]))}];
  const result=await buildMepStageOperations({sources,catalogBinding:{boundLevels:[],mep:nativePipe}});
  assert.deepEqual(result.summary.semanticReviews.map(x=>x.reason),['conflicting-evidence','mixed-or-unassigned-services']);
  assert.equal(result.batches.length,0);
  assert.equal(inferMepDomainFromSource({},[line('L1::M::SA',[0,0],[500,0])]),'duct');
});

test('generic and contradictory source titles do not promote unidentified curves to pipes',async()=>{
  for(const name of ['MEP','DCW_DHW','HVAC_PIPE']){
    const sources=[{label:name+'.jsonl',records:[line('0',[0,0],[2000,0])]}];
    const result=await buildMepStageOperations({sources,catalogBinding:{boundLevels:[{levelId:1,elevationMm:0}],mep:nativePipe}});
    assert.equal(result.summary.semanticReviews[0].reason,'unresolved-source-domain');
    assert.equal(result.batches.length,0);
  }
});
