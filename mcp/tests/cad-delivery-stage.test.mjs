import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCliArgs, runCli } from '../cad-build-cli.mjs';
import { runCadBuildPipeline } from '../cad-build-pipeline.mjs';
import { buildDeliveryStageOperations } from '../cad-delivery-stage.mjs';
import { runStagedExecution } from '../cad-execution-runner.mjs';
import { synthesizeRevitCatalogFromSnapshot } from '../cad-live-catalog.mjs';
import { validateOperations } from '../workflows.mjs';

const boundLevels = [0, 3400].map((elevationMm, i) => ({ name: `Level ${i + 1}`, levelId: i + 1, elevationMm }));
const globalGridTable = { verticalMm: { A: -2000, B: 6000 }, horizontalMm: { 1: 1000, 2: 5000 } };
const archRecords = [
  { t: 'TEXT', l: 'TITLE', v: '一层建筑平面图', p: [0, 0] },
  ...Array.from({ length: 8 }, (_, i) => ({ t: 'LINE', l: 'A-WALL', p1: [0, i * 300], p2: [5000, i * 300] }))
];
const deliveryStage = result => result.executionPlan.stages.find(({ stageKey }) => stageKey === '07_delivery');
const byType = ({ operations }, operationType) => operations.filter(op => op.operationType === operationType);

test('Stage 7 is empty unless delivery is explicitly enabled', () => {
  const empty = { operations: [], batches: [], warnings: [],
    summary: { planViewCount: 0, view3dCount: 0, sectionCount: 0, scheduleCount: 0, sheetCount: 0 } };
  assert.deepEqual(buildDeliveryStageOperations({ boundLevels, globalGridTable }), empty);
  assert.deepEqual(buildDeliveryStageOperations({ boundLevels, globalGridTable,
    options: { includeDelivery: false, includeSheets: true } }), empty);
  assert.equal(parseCliArgs([]).includeDelivery, false);
  assert.throws(() => parseCliArgs(['--plan-scale', '1.5']), /must be an integer/);
});

test('dry-run delivery emits validated native-shaped plans, 3D, orthogonal sections and schedules', () => {
  const result = buildDeliveryStageOperations({ boundLevels, globalGridTable,
    options: { includeDelivery: true, planScale: 50, sectionScale: 200, maxOpsPerBatch: 3 } });
  assert.deepEqual(result.summary, { planViewCount: 2, view3dCount: 1, sectionCount: 2, scheduleCount: 3, sheetCount: 0 });
  assert.deepEqual(result.warnings, []);
  assert.doesNotThrow(() => validateOperations(result.operations));
  assert.deepEqual(result.batches.map(batch => batch.batchId), ['07_delivery_batch_01', '07_delivery_batch_02', '07_delivery_batch_03']);
  assert.deepEqual(result.batches.flatMap(batch => batch.operations), result.operations);
  for (const batch of result.batches) {
    assert.equal(batch.stage, '07_delivery');
    assert.ok(batch.selfContained && batch.operationCount <= 3);
    assert.doesNotThrow(() => validateOperations(batch.operations));
  }
  const plans = byType(result, 'create_view_plan');
  assert.ok(plans[0].viewFamilyTypeId >= 900000);
  assert.deepEqual(plans, boundLevels.map(({ levelId, name }, index) => ({
    operationType: 'create_view_plan', id: `view_plan_${index + 1}`, viewFamilyTypeId: plans[0].viewFamilyTypeId,
    levelId, name: `AI-平面-${name}`, scale: 50
  })));
  assert.deepEqual(byType(result, 'create_view_3d'), [{ operationType: 'create_view_3d', id: 'view_3d_overview',
    name: 'AI-三维总览', perspective: false, displayStyle: 'ShadingWithEdges', detailLevel: 'Fine' }]);
  const sections = byType(result, 'create_view_section');
  assert.deepEqual(sections.map(({ name, start, end, depthMm }) => [name, start, end, depthMm]), [
    ['AI-纵剖面-1', { xMm: -2000, yMm: 3000 }, { xMm: 6000, yMm: 3000 }, 4000],
    ['AI-横剖面-1', { xMm: 2000, yMm: 1000 }, { xMm: 2000, yMm: 5000 }, 6000]
  ]);
  assert.ok(sections.every(section => section.minZMm === -1000 && section.maxZMm === 7400 && section.scale === 200));
  assert.deepEqual(byType(result, 'create_schedule').map(({ category, fields }) => [category, fields]), [
    ['OST_Doors', [-1001203, -1001301, -1001300]], ['OST_Windows', [-1001203, -1001301, -1001300]],
    ['OST_Rooms', [-1006901, -1006900, -1006902]]
  ]);
});

test('live delivery skips only views with missing bindings and never invents a title block', () => {
  const revitCatalog = synthesizeRevitCatalogFromSnapshot({ elementTypes: [
    { id: 20, className: 'ViewFamilyType', viewFamily: 'CeilingPlan' },
    { id: 21, className: 'ViewFamilyType', viewFamily: 'ThreeDimensional' },
    { id: 22, className: 'ViewFamilyType', viewFamily: 'Section' }
  ] });
  const input = { boundLevels, globalGridTable, revitCatalog, isLiveCatalog: true };
  const result = buildDeliveryStageOperations({ ...input, options: { includeDelivery: true, includeSheets: true } });
  assert.equal(result.summary.planViewCount, 0);
  assert.deepEqual(result.warnings.map(warning => warning.match(/floorPlanViewFamilyTypeId/)?.[0]), ['floorPlanViewFamilyTypeId']);
  assert.deepEqual(result.operations.filter(op => 'viewFamilyTypeId' in op).map(op => op.viewFamilyTypeId), [21, 22, 22]);
  assert.equal(result.summary.scheduleCount, 3);
  assert.deepEqual(byType(result, 'create_sheet').map(op => [op.number, op.titleBlockId]), [['A-01', undefined], ['A-02', undefined]]);
  assert.doesNotThrow(() => validateOperations(result.operations));

  const partial = buildDeliveryStageOperations({ ...input, revitCatalog: {},
    options: { includeDelivery: true, includeSheets: true, includeSchedules: false, titleBlockId: 23, floorPlanViewFamilyTypeId: 24 } });
  assert.equal(partial.summary.view3dCount, 0);
  assert.equal(partial.summary.sectionCount, 0);
  assert.equal(partial.summary.scheduleCount, 0);
  assert.equal(partial.warnings.length, 2);
  assert.ok(partial.warnings.some(warning => warning.includes('view3dFamilyTypeId')));
  assert.ok(partial.warnings.some(warning => warning.includes('sectionViewFamilyTypeId')));
  assert.deepEqual(byType(partial, 'create_sheet').map(op => op.titleBlockId), [23, 23]);
  assert.deepEqual(byType(partial, 'create_view_plan').map(op => op.viewFamilyTypeId), [24, 24]);
  assert.doesNotThrow(() => validateOperations(partial.operations));
});

test('CLI opt-in adds delivery artifacts while preserving the first six stages', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-delivery-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'architecture.jsonl');
  const output = path.join(dir, 'output');
  await fs.writeFile(input, archRecords.map(row => JSON.stringify(row)).join('\n'));
  const run = async flags => {
    let stdout = '';
    let stderr = '';
    const io = { stdout: { write: value => { stdout += value; } }, stderr: { write: value => { stderr += value; } } };
    assert.equal(await runCli(['--input', input, ...flags], io), 0, stderr);
    return stdout;
  };
  assert.match(await run([]), /07_delivery: 0 batch\(es\), 0 ops \[PASS\]/);
  const baseline = JSON.parse(await run(['--json']));
  assert.match(await run(['--include-delivery', '--plan-scale', '75', '--output', output]), /Delivery\s+: /);
  const result = JSON.parse(await fs.readFile(path.join(output, 'manifest.json'), 'utf8'));
  assert.deepEqual(result.executionPlan.stages.slice(0, 6), baseline.executionPlan.stages.slice(0, 6));
  const [{ batchId }] = deliveryStage(result).batches;
  const batch = JSON.parse(await fs.readFile(path.join(output, 'stages', `${batchId}.json`), 'utf8'));
  assert.equal(batch.stageKey, '07_delivery');
  assert.equal(result.summary.totalOperations, baseline.summary.totalOperations + batch.operations.length);
  const plans = byType(batch, 'create_view_plan');
  assert.ok(plans.length && plans.every(op => op.scale === 75));
  assert.match(await fs.readFile(path.join(output, 'report.md'), 'utf8'), /交付 \(Delivery\)/);
});

test('runner applies committed Stage 1 level IDs to Stage 7 plan views', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-delivery-runner-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'output');
  const planTypeId = 91;
  const pipeline = await runCadBuildPipeline({
    sourceRecords: [{ label: 'Architecture', role: 'arch_plan', records: archRecords }], solveFloors: false,
    outputDir: output, includeDelivery: true, includeSchedules: false, revitCatalog: { floorPlanViewFamilyTypeId: planTypeId }
  }, { allowLocalFs: true, allowArbitraryOutputDir: true });
  const plans = deliveryStage(pipeline).batches.flatMap(batch => byType(batch, 'create_view_plan'));
  assert.ok(plans.length);
  const doc = { identity: 'mock-project', revision: 0, path: path.join(dir, 'example.rvt') };
  const levels = [];
  let pending;
  const result = await runStagedExecution({ artifactDir: output, mode: 'execute', allowDocumentPath: doc.path,
    stagesFilter: ['07_delivery', '01_datums'], auditAfter: false, async callRevitImpl(method, args) {
      if (method === 'revit.context.get') return { active: true, document: { ...doc }, levels: [...levels] };
      if (method === 'revit.plan.create') {
        assert.equal(args.expectedRevision, doc.revision);
        pending = args.operations;
        if (doc.revision === 1) {
          assert.deepEqual(pending, plans.map(op => ({ ...op,
            levelId: levels.find(level => op.name === `AI-平面-${level.name}`).id, viewFamilyTypeId: planTypeId })));
        }
        return { planId: `mock-plan-${doc.revision}`, status: 'pending' };
      }
      assert.equal(method, 'revit.plan.confirm');
      const references = {};
      for (const op of pending.filter(op => op.operationType === 'create_level')) {
        const id = 200 + levels.length;
        levels.push({ id, name: op.name, elevationMm: op.elevationMm });
        references[op.id] = id;
      }
      doc.revision++;
      return { status: 'committed', planId: args.planId, references };
    }
  });
  assert.equal(result.status, 'completed', JSON.stringify(result.batches));
  assert.deepEqual(result.batches.map(({ stageKey, status }) => [stageKey, status]), [['01_datums', 'committed'], ['07_delivery', 'committed']]);
  assert.equal(result.batches[1].remappedCount, plans.length);
});

test('Stage 7 supports structural schedules, sheet viewport placement, and live missing-titleblock degradation', () => {
  const levels = [{ floorKey: '1F', name: '1F', levelId: 1, elevationMm: 0 }, { floorKey: '2F', name: '2F', levelId: 2, elevationMm: 4000 }];
  const grid = { verticalMm: { '1': 0, '2': 6000 }, horizontalMm: { A: 0, B: 6000 } };
  const full = buildDeliveryStageOperations({
    boundLevels: levels, globalGridTable: grid,
    options: { includeDelivery: true, includeStructuralSchedules: true, includeSheets: true, autoPlaceViewports: true }
  });
  assert.equal(full.summary.scheduleCount, 5);
  assert.equal(full.summary.sheetCount, 2);
  assert.equal(full.summary.viewportCount, 2);
  assert.doesNotThrow(() => validateOperations(full.operations));

  const liveMissingTb = buildDeliveryStageOperations({
    boundLevels: levels, globalGridTable: grid, isLiveCatalog: true,
    revitCatalog: { floorPlanViewFamilyTypeId: 10, view3dFamilyTypeId: 11, sectionViewFamilyTypeId: 12 },
    options: { includeDelivery: true, includeSheets: true, requireTitleBlock: true }
  });
  assert.equal(liveMissingTb.summary.sheetCount, 0);
  assert.ok(liveMissingTb.warnings.some(w => /titleBlockId/i.test(w)));
});
