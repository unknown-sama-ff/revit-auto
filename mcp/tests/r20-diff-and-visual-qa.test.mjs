import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { computeCadElementHash, diffCadAgainstRevitTrace } from '../cad-diff-sync.mjs';
import { collectVisualQaBundle, buildVisualRepairPlan } from '../visual-qa-repair.mjs';

const packageRoot = path.resolve(import.meta.dirname, '..', '..');

test('computeCadElementHash is deterministic and ignores sub-mm float jitter and transient ids', () => {
  const opA = {
    operationType: 'create_wall',
    id: 'wall_1',
    wallTypeId: 398,
    levelId: 311,
    start: { xMm: 0.001, yMm: 0.002 },
    end: { xMm: 6000.004, yMm: 0 },
    heightMm: 3600
  };
  const opB = {
    operationType: 'create_wall',
    id: 'wall_999',
    wallTypeId: 398,
    levelId: 311,
    start: { xMm: 0, yMm: 0 },
    end: { xMm: 6000, yMm: 0 },
    heightMm: 3600
  };
  assert.equal(computeCadElementHash(opA), computeCadElementHash(opB));
});

test('diffCadAgainstRevitTrace classifies unchanged, added, modified (in-place & replace), and guarded deletes', () => {
  const wall1Op = { operationType: 'create_wall', wallTypeId: 398, levelId: 311, start: { xMm: 0, yMm: 0 }, end: { xMm: 5000, yMm: 0 }, heightMm: 3600 };
  const wall2NewOp = { operationType: 'create_wall', wallTypeId: 398, levelId: 311, start: { xMm: 0, yMm: 4000 }, end: { xMm: 7000, yMm: 4000 }, heightMm: 3600 };
  const wall3Op = { operationType: 'create_wall', wallTypeId: 398, levelId: 311, start: { xMm: 1000, yMm: 0 }, end: { xMm: 1000, yMm: 3000 }, heightMm: 3600 };

  const existingTraceItems = [
    { elementId: 1001, cadSourceUid: 'wall:A1', cadHash: computeCadElementHash(wall1Op), category: 'OST_Walls' },
    { elementId: 1002, cadSourceUid: 'wall:A2', cadHash: 'old_hash_0001', category: 'OST_Walls' },
    { elementId: 1003, cadSourceUid: 'wall:A3', cadHash: 'old_hash_0002', category: 'OST_Walls' },
    { elementId: 1004, cadSourceUid: 'wall:OBSOLETE', cadHash: 'old_hash_0003', category: 'OST_Walls' }
  ];

  const incomingItems = [
    { cadSourceUid: 'wall:A1', operation: wall1Op, cadLayer: 'WALL' },
    { cadSourceUid: 'wall:A2', operation: wall2NewOp, cadLayer: 'WALL' },
    { cadSourceUid: 'wall:A3', operation: wall3Op, cadLayer: 'WALL', parameterUpdates: [{ parameter: 'Comments', value: 'Updated v2' }] },
    { cadSourceUid: 'wall:NEW_4', operation: wall1Op, cadLayer: 'WALL' }
  ];

  // Default: deletes are detected as candidates but NOT queued unless includeDeletes=true
  const diffSafe = diffCadAgainstRevitTrace({ incomingItems, existingTraceItems });
  assert.equal(diffSafe.summary.unchangedCount, 1);
  assert.equal(diffSafe.summary.addedCount, 1);
  assert.equal(diffSafe.summary.modifiedCount, 2);
  assert.equal(diffSafe.summary.deletedCandidateCount, 1);
  assert.equal(diffSafe.summary.deletedQueuedCount, 0);
  assert.ok(diffSafe.modified.some(m => m.cadSourceUid === 'wall:A2' && m.strategy === 'replace_geometry'));
  assert.ok(diffSafe.modified.some(m => m.cadSourceUid === 'wall:A3' && m.strategy === 'in_place_parameter_update'));

  // With includeDeletes=true: delete_element is queued for wall:OBSOLETE
  const diffWithDeletes = diffCadAgainstRevitTrace({ incomingItems, existingTraceItems, options: { includeDeletes: true } });
  assert.equal(diffWithDeletes.summary.deletedQueuedCount, 1);
  assert.ok(diffWithDeletes.operations.some(op => op.operationType === 'delete_element' && op.elementId === 1004));
});

test('collectVisualQaBundle writes visual-qa-manifest.json under exports/ using read-only calls', async () => {
  const tempOut = path.join(packageRoot, 'exports', `test-visual-qa-${Date.now()}`);
  const calls = [];
  const mockCallRevit = async (method, params) => {
    calls.push(method);
    if (method === 'revit.view.export_images') {
      assert.equal('outputDirectory' in params, false, 'revit.view.export_images rejects unknown outputDirectory field');
      return { exported: true, files: [{ viewId: params.viewIds[0], path: 'plan.png' }] };
    }
    if (method === 'revit.audit.run') return { warningSummary: { totalWarnings: 3 } };
    if (method === 'revit.structural.analytical_audit') return { analyticalMemberCount: 4, danglingEndpoints: 0 };
    if (method === 'revit.mep.system_balance') return { mechanicalSystemCount: 1, pipingSystemCount: 0 };
    throw new Error('Unexpected method: ' + method);
  };

  try {
    const { manifestPath, manifest } = await collectVisualQaBundle({
      callRevit: mockCallRevit,
      documentIdentity: 'doc-123',
      expectedRevision: 5,
      viewIds: [312],
      outputDirectory: tempOut
    });
    assert.deepEqual(calls, ['revit.view.export_images', 'revit.audit.run', 'revit.structural.analytical_audit', 'revit.mep.system_balance']);
    assert.equal(manifest.audits.geometryWarningCount, 3);
    const onDisk = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    assert.equal(onDisk.schema, 'revit-auto-visual-qa-bundle-v1');
  } finally {
    await fs.rm(tempOut, { recursive: true, force: true });
  }
});

test('buildVisualRepairPlan compiles deterministic repair operations and routes unknown defects to manualReviewItems', () => {
  const plan = buildVisualRepairPlan({
    documentIdentity: 'doc-123',
    expectedRevision: 5,
    findings: [
      { kind: 'floating_element', elementId: 2001, targetOffsetMm: 0 },
      { kind: 'overlap_wall_join', cuttingElementId: 2002, cutElementId: 2003 },
      { kind: 'missing_wall_sweep', wallId: 2004, distanceMm: 0, fromTop: true },
      { kind: 'highlight_defect_in_view', viewId: 312, categories: ['OST_Walls'] },
      { kind: 'wrong_opening_type', elementId: 2005, symbolId: 900 },
      { kind: 'orphan_delete', elementId: 2006 },
      { kind: 'aesthetic_facade_critique', note: 'Consider warmer stone texture' }
    ]
  });

  assert.equal(plan.autoRepairCount, 6);
  assert.equal(plan.manualReviewCount, 1);
  assert.deepEqual(
    plan.operations.map(o => o.operationType),
    ['set_parameter', 'switch_join_order', 'create_wall_sweep', 'set_view_filter_override', 'change_hosted_opening_type', 'delete_element']
  );
  assert.equal(plan.manualReviewItems[0].kind, 'aesthetic_facade_critique');
});

test('diffCadAgainstRevitTrace auto-detects hosted opening type swap without deleting host links', () => {
  const prevDoor = {
    operationType: 'create_family_instance',
    symbolId: 501,
    levelId: 311,
    hostElementId: 1001,
    point: { xMm: 2500, yMm: 0, zMm: 0 }
  };
  const nextDoor = { ...prevDoor, symbolId: 502 };

  const diff = diffCadAgainstRevitTrace({
    existingTraceItems: [
      { elementId: 3001, cadSourceUid: 'door:D1', cadHash: computeCadElementHash(prevDoor), category: 'OST_Doors' }
    ],
    incomingItems: [
      {
        cadSourceUid: 'door:D1',
        cadLayer: 'DOOR',
        previousOperation: prevDoor,
        operation: nextDoor,
        parameterUpdates: [{ parameter: 'Comments', value: 'Upgraded to 1500mm double door' }]
      }
    ]
  });

  assert.equal(diff.summary.strategyCounts.in_place_opening_type_change, 1);
  assert.equal(diff.modified[0].strategy, 'in_place_opening_type_change');
  assert.deepEqual(
    diff.operations.map(op => op.operationType),
    ['change_hosted_opening_type', 'set_parameter', 'write_element_storage_metadata']
  );
  assert.equal(diff.operations[0].elementId, 3001);
  assert.equal(diff.operations[0].typeId, 502);
});

test('diffCadAgainstRevitTrace auto-detects pure rigid translation and emits move_elements', () => {
  const prevWall = {
    operationType: 'create_wall',
    wallTypeId: 398,
    levelId: 311,
    start: { xMm: 0, yMm: 0 },
    end: { xMm: 5000, yMm: 0 },
    heightMm: 3600
  };
  const shiftedWall = {
    ...prevWall,
    start: { xMm: 0, yMm: 600 },
    end: { xMm: 5000, yMm: 600 }
  };

  const diff = diffCadAgainstRevitTrace({
    existingTraceItems: [
      { elementId: 4001, cadSourceUid: 'wall:SHIFT1', cadHash: computeCadElementHash(prevWall), category: 'OST_Walls' }
    ],
    incomingItems: [
      {
        cadSourceUid: 'wall:SHIFT1',
        cadLayer: 'WALL',
        previousOperation: prevWall,
        operation: shiftedWall
      }
    ]
  });

  assert.equal(diff.summary.strategyCounts.in_place_translate, 1);
  assert.equal(diff.modified[0].strategy, 'in_place_translate');
  assert.equal(diff.operations[0].operationType, 'move_elements');
  assert.deepEqual(diff.operations[0].elementIds, [4001]);
  assert.deepEqual(diff.operations[0].translation, { xMm: 0, yMm: 600, zMm: 0 });
});

test('diffCadAgainstRevitTrace handles MEP curve reroute with related fitting cleanup and @self reconnect binding', () => {
  const newPipeSeg1 = {
    operationType: 'create_pipe',
    pipeTypeId: 701,
    systemTypeId: 702,
    levelId: 311,
    diameterMm: 100,
    start: { xMm: 0, yMm: 1000, zMm: 2800 },
    end: { xMm: 3000, yMm: 1000, zMm: 2800 }
  };
  const newPipeSeg2 = {
    operationType: 'create_pipe',
    pipeTypeId: 701,
    systemTypeId: 702,
    levelId: 311,
    diameterMm: 100,
    start: { xMm: 3000, yMm: 1000, zMm: 2800 },
    end: { xMm: 3000, yMm: 4000, zMm: 2800 }
  };

  const diff = diffCadAgainstRevitTrace({
    existingTraceItems: [
      { elementId: 5001, cadSourceUid: 'pipe:MAIN_1', cadHash: 'old_pipe_hash', category: 'OST_PipeCurves' }
    ],
    incomingItems: [
      {
        cadSourceUid: 'pipe:MAIN_1',
        cadLayer: 'P-SUPPLY',
        operation: newPipeSeg1,
        relatedElementIds: [5002, 5003],
        rerouteOperations: [newPipeSeg1, newPipeSeg2],
        reconnectOperations: [
          {
            operationType: 'connect_elements',
            firstElementId: '@self',
            firstConnector: { domain: 'DomainPiping', shape: 'Round', point: { xMm: 0, yMm: 1000, zMm: 2800 }, toleranceMm: 20 },
            secondElementId: 5100,
            secondConnector: { domain: 'DomainPiping', shape: 'Round', point: { xMm: 0, yMm: 1000, zMm: 2800 }, toleranceMm: 20 }
          }
        ]
      }
    ]
  });

  assert.equal(diff.summary.strategyCounts.replace_mep_reroute, 1);
  assert.equal(diff.modified[0].strategy, 'replace_mep_reroute');
  assert.deepEqual(diff.modified[0].deletedRelatedElementIds, [5002, 5003]);
  assert.equal(diff.modified[0].reconnectOperationCount, 1);
  const connOp = diff.operations.find(op => op.operationType === 'connect_elements');
  assert.ok(connOp);
  assert.ok(String(connOp.firstElementId).startsWith('@cad_mep_seg_'));
});

test('diffCadAgainstRevitTrace cascade-rebinds hosted openings when their host wall is replaced in the same diff batch', () => {
  const newWall = {
    operationType: 'create_wall',
    wallTypeId: 398,
    levelId: 311,
    start: { xMm: 0, yMm: 0 },
    end: { xMm: 8000, yMm: 0 },
    heightMm: 3600
  };
  const newWindow = {
    operationType: 'create_family_instance',
    symbolId: 601,
    levelId: 311,
    hostElementId: 6001,
    point: { xMm: 4000, yMm: 0, zMm: 900 }
  };

  const diff = diffCadAgainstRevitTrace({
    existingTraceItems: [
      { elementId: 6001, cadSourceUid: 'wall:EXT_S1', cadHash: 'old_wall_hash', category: 'OST_Walls' }
    ],
    incomingItems: [
      { cadSourceUid: 'win:W1', cadLayer: 'WINDOW', operation: newWindow },
      { cadSourceUid: 'wall:EXT_S1', cadLayer: 'WALL', operation: newWall }
    ]
  });

  assert.equal(diff.summary.reboundHostedCount, 1);
  assert.equal(diff.reboundHostedItems[0].previousHostElementId, 6001);
  assert.ok(diff.reboundHostedItems[0].reboundHostElementId.startsWith('@cad_replace_'));
  const wallOpIndex = diff.operations.findIndex(op => op.operationType === 'create_wall');
  const winOpIndex = diff.operations.findIndex(op => op.operationType === 'create_family_instance');
  assert.ok(wallOpIndex >= 0 && winOpIndex > wallOpIndex, 'Host wall replacement must precede rebound hosted opening');
  assert.equal(diff.operations[winOpIndex].hostElementId, diff.reboundHostedItems[0].reboundHostElementId);
});
