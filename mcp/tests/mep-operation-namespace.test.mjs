import test from 'node:test';
import assert from 'node:assert/strict';
import {planMepAutoConnect} from '../mep-autoconnect-planner.mjs';

test('CAD MEP route namespaces permit safe concatenation and preserve numeric host references', async () => {
  const p=(xMm,yMm)=>({xMm,yMm,zMm:3000});
  const common={levelId:1,pipeTypeId:2,systemTypeId:3,diameterMm:100};
  const runs=[{...common,start:p(0,0),end:p(2000,0)}, {...common,start:p(2000,0),end:p(2000,2500)}];
  const base={domain:'pipe',runs,existingTargets:[{elementId:55,connectorId:2,point:p(0,0)}]};
  const a=await planMepAutoConnect({...base,operationIdPrefix:'blue'});
  const b=await planMepAutoConnect({...base,operationIdPrefix:'red'});
  const combined=[...a.combinedOperations,...b.combinedOperations];
  assert.equal(new Set(combined.map(op=>op.id)).size,combined.length);
  assert.equal(a.fittingOperations[0].firstElementId,'@blue_pipe_1');
  assert.equal(a.connectionOperations[0].firstElementId,55);
  assert.equal(b.connectionOperations[0].secondElementId,'@red_pipe_1');
  assert.equal((await planMepAutoConnect(base)).fittingOperations[0].id,'fit_1');
  await assert.rejects(planMepAutoConnect({...base,operationIdPrefix:'unsafe.scope'}), /operationIdPrefix/);
});const pipeRun = (id, levelId, zMm, x1, x2, yMm = 0, diameterMm = 100) => ({
  id, levelId, pipeTypeId: 2, systemTypeId: 3, diameterMm,
  start: { xMm: x1, yMm, zMm }, end: { xMm: x2, yMm, zMm }
});
const riserPlan = (runs, input = {}) => planMepAutoConnect({
  domain: 'pipe', autoGenerateRisers: true, runs, ...input
});

test('multilevel rectangle aligns four exact ports and emits two risers and four elbows', async () => {
  const runs = [pipeRun('lower', 11, 500, 0, 2000), pipeRun('upper', 12, 3500, 0, 2000, 0.8)];
  const plan = await riserPlan(runs, { operationIdPrefix: 'test' });
  assert.equal(plan.status, 'auto_connect_complete');
  assert.equal(plan.summary.generatedRiserCount, 2);
  assert.deepEqual(plan.summary.fittingsByType, { elbow: 4 });
  const byRef = new Map(plan.straightOperations.map(o => ['@' + o.id, o]));
  for (const f of plan.fittingOperations) {
    for (const side of ['first', 'second']) {
      const run = byRef.get(f[side + 'ElementId']);
      assert.ok(run);
      assert.ok([run.start, run.end].some(p => JSON.stringify(p) === JSON.stringify(f[side + 'Connector'].point)));
    }
  }
  for (const r of plan.straightOperations.filter(o => o.id.includes('riser'))) {
    assert.equal(r.start.yMm, r.end.yMm);
    assert.equal(r.start.xMm, r.end.xMm);
    assert.equal(r.levelId, 11);
  }
  assert.equal(runs[1].start.yMm, 0.8, 'preview does not mutate supplied endpoints');
});

test('three-floor riser emits adjacent nonoverlapping spans and an intermediate tee', async () => {
  const plan = await riserPlan([
    pipeRun('lower', 11, 0, 0, 2000),
    pipeRun('upper', 13, 6000, 0, 2600),
    pipeRun('middle', 12, 3000, 0, 2300)
  ]);
  const spans = plan.straightOperations.filter(o => o.id.startsWith('riser'));
  assert.deepEqual(spans.map(o => [o.levelId, o.start.zMm, o.end.zMm]), [[11,0,3000], [12,3000,6000]]);
  assert.deepEqual(plan.summary.fittingsByType, { elbow: 2, tee: 1 });
  assert.equal(plan.fittingOperations.find(o => o.fittingType === 'tee').thirdElementId, '@middle');
});

test('riser XY can be tightened; ambiguous chains and mixed sizes fail closed', async () => {
  const lower = pipeRun('lower', 11, 0, 0, 2000);
  const middle = pipeRun('middle', 12, 3000, 0, 2300, 0.8);
  const upper = pipeRun('upper', 13, 6000, 0, 2600, 1.6);
  assert.equal((await riserPlan([lower, middle], { riserXyToleranceMm: 0.5 })).summary.generatedRiserCount, 0);
  await assert.rejects(riserPlan([lower, middle], { riserXyToleranceMm: 1.01 }), /at most 1/);
  const ambiguous = await riserPlan([lower, middle, upper]);
  assert.equal(ambiguous.summary.generatedRiserCount, 0);
  assert.equal(ambiguous.skippedJunctions[0].reason, 'ambiguous_riser_xy_cluster');
  const mismatch = await riserPlan([lower, { ...middle, diameterMm: 80 }]);
  assert.equal(mismatch.summary.generatedRiserCount, 0);
  assert.equal(mismatch.skippedJunctions[0].reason, 'incompatible_riser_stack');
  const distinctSystem = await riserPlan([lower, { ...middle, systemTypeId: 4 }]);
  assert.equal(distinctSystem.summary.generatedRiserCount, 0);
});
test('separate CAD floors register rotation and translation into one Revit host frame', async () => {
  const input = {
    domain: 'pipe', autoGenerateRisers: true, pipeTypeId: 2, systemTypeId: 3, diameterMm: 100,
    floorInputs: [
      { levelId: 11, elevationMm: 350, primitives: [{ t: 'LINE', p1: [0, 0], p2: [2000, 0] }],
        calibration: { origin: { x: 0, y: 0 }, offsetMm: { x: 500, y: -200 }, scaleMmPerUnit: 1, rotationDegrees: 0 } },
      { levelId: 12, elevationMm: 3350, primitives: [{ t: 'LINE', p1: [440, 550], p2: [440, -1450] }],
        calibration: { origin: { x: 440, y: 550 }, offsetMm: { x: 500, y: -200 }, scaleMmPerUnit: 1, rotationDegrees: 90 } }
    ]
  };
  const plan = await planMepAutoConnect(input);
  assert.equal(plan.summary.inputRunCount, 2);
  assert.equal(plan.summary.generatedRiserCount, 2);
  assert.deepEqual(plan.summary.fittingsByType, { elbow: 4 });
  const upper = plan.straightOperations.find(o => o.levelId === 12);
  assert.equal(upper.start.yMm, -200);
  assert.equal(upper.end.xMm, 2500);
  assert.equal(upper.end.zMm, 3350);
  await assert.rejects(planMepAutoConnect({ ...input, floorInputs: [
    input.floorInputs[0], { ...input.floorInputs[1], calibration: undefined }
  ] }), /explicit CAD-to-host calibration/);
});

test('collinear overlapping 3-way and 4-way MEP runs never emit degenerate 0-deg tee or cross fittings', async () => {
  const mk = (id, x1, x2) => pipeRun(id, 11, 3000, x1, x2, 0, 100);
  const threeCollinear = await planMepAutoConnect({
    domain: 'pipe',
    runs: [mk('a', -1000, 0), mk('b', 0, 1000), mk('c', 0, 1500)]
  });
  assert.equal(threeCollinear.fittingOperations.length, 0);
  assert.equal(threeCollinear.skippedJunctions[0].reason, 'non_collinear_3way_junction');

  const fourCollinear = await planMepAutoConnect({
    domain: 'pipe',
    runs: [mk('a', -1000, 0), mk('b', 0, 1000), mk('c', -1200, 0), mk('d', 0, 1200)]
  });
  assert.equal(fourCollinear.fittingOperations.length, 0);
  assert.equal(fourCollinear.skippedJunctions[0].reason, 'non_orthogonal_4way_junction');
});

test('MEP auto-connect keeps opIds unique under explicit/auto collisions and selects the nearest existing target port', async () => {
  const common = { levelId: 11, pipeTypeId: 2, systemTypeId: 3, diameterMm: 100 };
  const plan = await planMepAutoConnect({
    domain: 'pipe',
    runs: [
      { ...common, start: { xMm: 0, yMm: 0, zMm: 3000 }, end: { xMm: 2000, yMm: 0, zMm: 3000 } },
      { ...common, id: 'pipe_1', start: { xMm: 2000, yMm: 0, zMm: 3000 }, end: { xMm: 2000, yMm: 2000, zMm: 3000 } }
    ],
    existingTargets: [
      { elementId: 101, connectorId: 1, point: { xMm: 18, yMm: 0, zMm: 3000 } },
      { elementId: 202, connectorId: 2, point: { xMm: 2, yMm: 0, zMm: 3000 } }
    ]
  });
  const ids = plan.straightOperations.map(o => o.id);
  assert.equal(new Set(ids).size, 2);
  assert.equal(plan.connectionOperations.length, 1);
  assert.equal(plan.connectionOperations[0].firstElementId, 202);
  assert.equal(plan.connectionOperations[0].firstConnectorId, 2);
});
