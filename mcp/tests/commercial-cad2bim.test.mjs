import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { validateOperations, OPERATIONS } from '../workflows.mjs';
import { classifyOpeningCode, extractCadSemantics } from '../cad-semantic-extractor.mjs';
import { draftCadMappingSpec } from '../cad-mapping-spec.mjs';
import { solveCadTopology, planFacadeStructuralFinish, planSlopedWallProfile } from '../cad-topology-solver.mjs';
import {
  parseFloorTitle,
  detectDrawingFrames,
  extractFrameGridSystem,
  registerMultiStoryOrigins,
  reconcileFloorBom,
  orchestrateMultiStoryCad
} from '../cad-multistory-orchestrator.mjs';
import {
  parseStructuralBeamCallout,
  parseStructuralColumnCallout,
  parseSlabCallout,
  parseStructuralTitle,
  detectStructuralFrames,
  alignStructuralFrameToGridTable,
  matchStructuralFrameToFloors,
  extractStructuralBeams,
  alignAndSolveStructuralCad
} from '../cad-structural-solver.mjs';
import {
  mergeBaselineTextTokens,
  parseStairCallout,
  extractStairFlightsFromLines,
  detectStairFrames,
  solveStairDetails
} from '../cad-stair-solver.mjs';

function wallFaces(start, end, thickness, layer = 'A-WALL') {
  const [dx, dy] = [end[0] - start[0], end[1] - start[1]];
  const length = Math.hypot(dx, dy);
  const offset = ([x, y], sign) => [x - sign * thickness * dy / length / 2, y + sign * thickness * dx / length / 2];
  return [-1, 1].map(sign => ({ t: 'LINE', l: layer, p1: offset(start, sign), p2: offset(end, sign) }));
}

const openingInsert = (code, x, y, layer = 'A-WINDOW') => ({
  t: 'INSERT', l: layer, p: [x, y], a: [{ tag: 'CODE', val: code }]
});

test('window sill evidence agrees with absolute native placement for standard, tall, explicit and floor-level openings', async () => {
  const levelElevationMm = 4200;
  const result = await solveCadTopology({
    primitives: [...wallFaces([0, 0], [15000, 0], 200),
      openingInsert('C1518', 1500, 0), openingInsert('C1523', 3900, 0), openingInsert('C1524', 6300, 0),
      openingInsert('LC1518', 8700, 0), openingInsert('C1215', 11000, 0), openingInsert('M0921', 13400, 0, 'A-DOOR')],
    wallLayers: ['A-WALL'], windowLayers: ['A-WINDOW'], doorLayers: ['A-DOOR'],
    levelId: 1, levelElevationMm, heightMm: 3600, wallThicknessRules: [{ cadWidthMm: 200, wallTypeId: 2 }],
    openingSillMap: { C1215: 0, M0921: 600 }, windowSymbolId: 3, doorSymbolId: 4
  });
  const expected = { C1518: 900, C1523: 650, C1524: 0, LC1518: 0, C1215: 0, M0921: 0 };
  assert.deepEqual(Object.fromEntries(result.componentTableRows.filter(row => row.tagCode)
    .map(row => [row.tagCode, row.sillHeightMm])), expected);
  assert.deepEqual(Object.fromEntries(result.operations.filter(op => op.operationType === 'create_family_instance')
    .map(op => [op.mark, op.zMm - levelElevationMm])), expected);
  validateOperations(result.operations);
});

test('host projection reaches offset CAD symbols, shifts away from a T-wall, and skips a short host', async () => {
  const result = await solveCadTopology({
    primitives: [...wallFaces([0, 0], [8200, 0], 500, 'A-OUTER'),
      ...wallFaces([3200, 0], [3200, 2800], 300), ...wallFaces([9200, 0], [10200, 0], 300),
      openingInsert('C1215', 2760, 500), openingInsert('M0921', 9700, 0, 'A-DOOR')],
    wallLayers: ['A-WALL', 'A-OUTER'], windowLayers: ['A-WINDOW'], doorLayers: ['A-DOOR'],
    levelId: 1, wallThicknessRules: [{ cadWidthMm: 500, wallTypeId: 2, layers: ['A-OUTER'] },
      { cadWidthMm: 300, wallTypeId: 3, layers: ['A-WALL'] }], windowSymbolId: 4, doorSymbolId: 5,
    bridgeGapRangeMm: [0, 0]
  });
  const placed = result.operations.find(op => op.mark === 'C1215');
  assert.ok(placed, JSON.stringify(result.unboundOpenings));
  assert.equal(placed.yMm, 0);
  assert.ok(placed.xMm + 600 <= 3200 - 150 - 50);
  assert.ok(placed.xMm - 600 >= 100);
  assert.equal(result.summary.shiftedOpeningCount, 1);
  assert.ok(result.unboundOpenings.some(o => o.tagCode === 'M0921'));
  assert.equal(result.operations.some(op => op.mark === 'M0921'), false);
  validateOperations(result.operations);
});

test('wall cleanup migrates openings to a retained duplicate and removes detached solid and curtain stubs', async () => {
  const result = await solveCadTopology({
    primitives: [...wallFaces([0, 0], [5200, 0], 300, 'A-OUTER'),
      ...wallFaces([100, 120], [5100, 120], 200), ...wallFaces([7200, 0], [7560, 0], 200),
      ...wallFaces([0, 2200], [4500, 2200], 200),
      { t: 'LINE', l: 'A-GLAZING', p1: [0, 2260], p2: [4500, 2260] },
      { t: 'LINE', l: 'A-GLAZING', p1: [7200, 2200], p2: [7560, 2200] },
      openingInsert('C1215', 2600, 120)],
    wallLayers: ['A-WALL', 'A-OUTER'], curtainWallLayers: ['A-GLAZING'], windowLayers: ['A-WINDOW'],
    levelId: 1, wallThicknessRules: [{ cadWidthMm: 300, wallTypeId: 2, layers: ['A-OUTER'] },
      { cadWidthMm: 200, wallTypeId: 3, layers: ['A-WALL'] }], curtainWallTypeId: 4, windowSymbolId: 5,
    bridgeGapRangeMm: [0, 0]
  });
  const walls = result.operations.filter(op => op.operationType === 'create_wall');
  assert.deepEqual(walls.map(op => op.wallTypeId), [2, 4]);
  assert.equal(result.summary.deduplicatedWallCount, 2);
  assert.equal(result.summary.isolatedWallStubCount, 2);
  assert.equal(result.operations.find(op => op.mark === 'C1215')?.hostElementId, `@${walls[0].id}`);
  validateOperations(result.operations);
});

test('a matching wide window bridges its CAD wall gap while explicit no-bridge zones still block it', async () => {
  const input = {
    primitives: [...wallFaces([0, 0], [3000, 0], 200), ...wallFaces([4800, 0], [7800, 0], 200),
      openingInsert('C1815', 3900, 200)],
    wallLayers: ['A-WALL'], windowLayers: ['A-WINDOW'], levelId: 1,
    wallThicknessRules: [{ cadWidthMm: 200, wallTypeId: 2 }], windowSymbolId: 3
  };
  const placed = await solveCadTopology(input);
  assert.equal(placed.summary.solvedWallCount, 1);
  assert.equal(placed.operations.find(op => op.mark === 'C1815')?.xMm, 3900);
  validateOperations(placed.operations);
  const blocked = await solveCadTopology({ ...input,
    noBridgeZones: [{ min: { xMm: 3500, yMm: -300 }, max: { xMm: 4300, yMm: 300 } }] });
  assert.equal(blocked.summary.solvedWallCount, 2);
  assert.equal(blocked.summary.unboundOpeningCount, 1);
});

test('hosted opening replacement accepts only explicit existing element and type IDs', () => {
  const operation = {operationType:'change_hosted_opening_type', elementId:20, typeId:21};
  assert.deepEqual(validateOperations([operation]), [operation]);
  for(const allowSizeChange of [true,false]) {
    const opt={...operation,allowSizeChange};
    assert.deepEqual(validateOperations([opt]), [opt]);
  }
  for(const allowSizeChange of ['true',1,null]) {
    assert.throws(() => validateOperations([{...operation,allowSizeChange}]), /optional boolean/);
  }
  assert.throws(() => validateOperations([{...operation, elementId:undefined}]), /explicit existing/);
  assert.throws(() => validateOperations([{...operation, fireRating:'A'}]), /explicit existing/);
});

test('overlaid contours inside a foundation block require a choice before placing a cap', async () => {
  const rect = (h, cx, halfX) => ({
    t: 'LWPOLYLINE', l: 'BASE', h, fb: 'Cap detail', c: true,
    pts: [[cx - halfX, -1000], [cx + halfX, -1000], [cx + halfX, 1000], [cx - halfX, 1000]]
  });
  const result = await solveCadTopology({
    primitives: [
      rect('A', 4000, 1000), rect('A', 4000, 1500), rect('A', 9000, 1000),
      {...rect('C1', 4000, 200), l:'COLUMN'}, {...rect('C2', 9000, 200), l:'COLUMN'}
    ],
    foundationLayers: ['BASE'],
    columnLayers: ['COLUMN'],
    columnSymbolId: 52,
    foundationSymbolId: 51,
    levelId: 42,
    topLevelId: 43
  });
  assert.equal(result.summary.foundationCount, 3);
  assert.equal(result.summary.foundationContourIssueCount, 1);
  assert.deepEqual(result.foundationContourIssues.map(issue => [issue.handle, issue.reason,
    issue.contours.map(c => c.widthMm)]), [['A', 'coincident_foundation_contours_in_block', [2000, 3000]]]);
  const [foundation] = result.operations.filter(op => op.operationType === 'create_isolated_foundation');
  assert.equal(foundation.point.xMm, 9000);
  assert.deepEqual(result.operations.filter(op => op.operationType === 'join_geometry')
    .map(op => op.firstElementId), [`@${foundation.id}`]);
  validateOperations(result.operations);
});

test('mixed rectangular foundation sizes do not share an unmapped default symbol', async () => {
  const input = {
    primitives: [
      {t:'LWPOLYLINE',l:'BASE',c:true,pts:[[0,0],[800,0],[800,1200],[0,1200]]},
      {t:'LWPOLYLINE',l:'BASE',c:true,pts:[[3000,0],[4200,0],[4200,800],[3000,800]]}
    ],
    foundationLayers:['BASE'], levelId:42, foundationSymbolId:51
  };
  const blocked = await solveCadTopology(input);
  assert.equal(blocked.summary.foundationMappingIssueCount, 2);
  assert.equal(blocked.operations.length, 0);
  const partial = await solveCadTopology({...input, foundationSymbolMap:{'800x1200':52}});
  assert.deepEqual(partial.operations.map(op => op.symbolId), [52]);
  assert.deepEqual(partial.foundationMappingIssues, [
    {size:'1200x800',count:1,reason:'foundation_symbol_required_for_size'}
  ]);
});

test('foundation column joins follow the rotated rectangle rather than its circumscribed search radius', async () => {
  for (const angle of [0, Math.PI / 4]) {
    const rotate = ([x,y]) => [x*Math.cos(angle)-y*Math.sin(angle),x*Math.sin(angle)+y*Math.cos(angle)];
    const rectangle = (layer,x,y,width,depth) => ({
      t:'LWPOLYLINE', l:layer, c:true,
      pts:[[x-width/2,y-depth/2],[x+width/2,y-depth/2],[x+width/2,y+depth/2],[x-width/2,y+depth/2]].map(rotate)
    });
    const result = await solveCadTopology({
      primitives:[rectangle('BASE',0,0,1400,3500),rectangle('COLUMN',1000,0,400,400),rectangle('COLUMN',100,1200,400,400)],
      foundationLayers:['BASE'], columnLayers:['COLUMN'],
      levelId:42, topLevelId:43, foundationSymbolId:51, columnSymbolId:52
    });
    const [join] = result.operations.filter(op => op.operationType==='join_geometry');
    assert.equal(join?.firstElementId,'@fndn_1');
    assert.equal(join?.secondElementId,'@col_2');
    validateOperations(result.operations);
  }
});

test('pile planning reads scaled circles and closed semicircle pairs and requires diameter mappings for mixed sizes', async () => {
  const input = {
    primitives: [
      { t: 'CIRCLE', h: 'C', l: 'PILES', p: [1, 1], r: 0.35 },
      { t: 'LWPOLYLINE', h: 'P', l: 'PILES', fb: 'Example pile group', c: true, pts: [[3.375, 1], [2.625, 1]], b: [-1, -1] },
      { t: 'LWPOLYLINE', h: 'O', l: 'PILES', c: false, pts: [[5.35, 1], [4.65, 1]], b: [1, 1] },
      { t: 'LWPOLYLINE', h: 'M', l: 'PILES', c: true, pts: [[7.35, 1], [6.65, 1]], b: [1, -1] }
    ],
    calibration: { scaleMmPerUnit: 1000 },
    pileLayers: ['PILES'],
    levelId: 42,
    pileSymbolId: 100
  };
  const unresolved = await solveCadTopology(input);
  assert.deepEqual(unresolved.pileCandidates.map(p => [p.handle, p.cx, p.diameterMm, p.sourceBlock]), [
    ['C', 1000, 700, undefined],
    ['P', 3000, 750, 'Example pile group']
  ]);
  assert.equal(unresolved.operations.length, 0);
  assert.deepEqual(unresolved.pileMappingIssues.map(issue => [issue.diameterMm, issue.count]), [[700, 1], [750, 1]]);
  const mapped = await solveCadTopology({ ...input, pileSymbolMap: { '700': 100, '750': 101 } });
  assert.equal(mapped.pileMappingIssues.length, 0);
  assert.deepEqual(mapped.operations.map(op => [op.operationType, op.symbolId, op.point.xMm]), [
    ['create_isolated_foundation', 100, 1000],
    ['create_isolated_foundation', 101, 3000]
  ]);
});

test('CAD room operations exclude labels outside the selected floor crop', async () => {
  const result = await solveCadTopology({
    primitives: [{ t: 'LWPOLYLINE', l: 'SLAB', c: true, pts: [[0, 0], [10000, 0], [10000, 8000], [0, 8000]] }],
    floorLayers: ['SLAB'],
    floorTypeId: 51,
    levelId: 42,
    cropBounds: { min: { xMm: 0, yMm: 0 }, max: { xMm: 10000, yMm: 8000 } },
    roomLabels: [
      { name: '办公室', xMm: 5000, yMm: 4000 },
      { name: '设备间', xMm: 16000, yMm: 4000 }
    ]
  });
  assert.deepEqual(result.operations.filter(op => op.operationType === 'create_room').map(op => op.name), ['办公室']);
  assert.equal(result.summary.roomPlacementIssueCount, 1);
  assert.deepEqual(result.roomPlacementIssues, [
    { name: '设备间', xMm: 16000, yMm: 4000, reason: 'room_label_outside_crop' }
  ]);
});

test('CAD semantic artifact retains room labels and foundation primitives for reconciliation', async () => {
  const exportRoot = path.resolve(import.meta.dirname, '..', '..', 'exports');
  await fs.mkdir(exportRoot, { recursive: true });
  const dir = await fs.mkdtemp(path.join(exportRoot, 'room-labels-'));
  try {
    const primitives = Array.from({ length: 101 }, (_, index) => ({
      t: 'TEXT', h: String(index), l: 'room-names', v: '办公室', p: [index + 0.25, 0]
    }));
    primitives.push({ t: 'MTEXT', h: 'missing', l: 'room-names', v: '会议室' });
    primitives.push(
      { t: 'INSERT', h: 'F1', l: 'PILE', b: 'Foundation Layout', p: [450, 250], s: [1, 1], r: 0 },
      { t: 'LWPOLYLINE', h: 'F1', l: 'PILE_DASH', fb: 'Foundation Layout', c: true, pts: [[800, 250], [100, 250]], b: [1, 1] },
      { t: 'LWPOLYLINE', h: 'F2', l: 'BASE_DE', c: true, pts: [[100, 100], [300, 100], [300, 300], [100, 300]] }
    );
    const result = await extractCadSemantics({ primitives, outputJsonPath: path.join(dir, 'report.json') });
    assert.equal(result.rooms.detectedLabelCount, 102);
    assert.equal(result.rooms.locatedLabelCount, 101);
    assert.equal(result.rooms.missingPositionCount, 1);
    assert.equal(result.rooms.sampleLocationsTruncated, true);
    assert.equal(result.rooms.sampleLocations.length, 100);
    assert.equal(result.rooms.labels, undefined);
    assert.equal(result.structure.pileEntityCount, 2);
    assert.equal(result.structure.pilePrimitives, undefined);
    assert.match(result.commercialRequirements.find(item => item.id === 'structural_foundations_and_slabs').summary, /图元.*核对构件数量/);
    const artifact = JSON.parse(await fs.readFile(result.outputJsonPath, 'utf8'));
    assert.equal(artifact.rooms.labels.length, 102);
    assert.deepEqual(artifact.rooms.labels[100], { src: 'inline', layer: 'room-names', handle: '100', name: '办公室', x: 100.25, y: 0 });
    assert.deepEqual(artifact.rooms.labels[101], { src: 'inline', layer: 'room-names', handle: 'missing', name: '会议室', x: null, y: null });
    assert.deepEqual(artifact.structure.pilePrimitives, [
      { src: 'inline', layer: 'PILE', type: 'INSERT', handle: 'F1', p: [450, 250], b: 'Foundation Layout', s: [1, 1], r: 0 },
      { src: 'inline', layer: 'PILE_DASH', type: 'LWPOLYLINE', handle: 'F1', sourceBlock: 'Foundation Layout', c: true, pts: [[800, 250], [100, 250]], b: [1, 1] }
    ]);
    assert.deepEqual(artifact.structure.foundationCapPrimitives, [
      { src: 'inline', layer: 'BASE_DE', type: 'LWPOLYLINE', handle: 'F2', c: true, pts: [[100, 100], [300, 100], [300, 300], [100, 300]] }
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CAD specialty openings retain their semantics and skip generic placement', async () => {
  assert.equal(classifyOpeningCode('MQ2440').category, 'curtain_wall');
  assert.equal(classifyOpeningCode('FJM3028').category, 'fire_shutter');

  const input = {
    primitives: [
      {t:'LINE', l:'walls', p1:[0,-100], p2:[8000,-100]},
      {t:'LINE', l:'walls', p1:[0,100], p2:[8000,100]},
      {t:'LINE', l:'openings', p1:[2500,-80], p2:[5500,-80]},
      {t:'LINE', l:'openings', p1:[2500,80], p2:[5500,80]},
      {t:'TEXT', l:'openings-编号', p:[4000,300], v:'FJM3028'}
    ],
    wallLayers:['walls'], doorLayers:['openings'], levelId:10, heightMm:3300,
    wallThicknessRules:[{cadWidthMm:200, toleranceMm:10, wallTypeId:11}],
    doorSymbolId:12, doubleDoorSymbolId:13, doorSymbolMap:{'3000':14}
  };
  const blocked = await solveCadTopology(input);
  assert.equal(blocked.summary.boundOpeningCount, 1);
  assert.equal(blocked.summary.openingMappingIssueCount, 1);
  assert.deepEqual(blocked.openingMappingIssues[0].codes, ['FJM3028']);
  assert.equal(blocked.operations.some(op => op.operationType === 'create_family_instance'), false);

  const mapped = await solveCadTopology({...input, doorSymbolMap:{FJM3028:15}});
  assert.equal(mapped.summary.openingMappingIssueCount, 0);
  assert.equal(mapped.operations.find(op => op.mark === 'FJM3028').symbolId, 15);
});

test('commercial operations reject impossible and mismatched fields before preview', () => {
  assert.throws(() => validateOperations([{operationType:'set_compound_layers', typeId:10,
    layers:[{function:'Structure', widthMm:150}, {function:'Membrane', widthMm:5}]}]), /membrane widthMm must be 0/);
  assert.throws(() => validateOperations([{operationType:'create_material', name:'Example', syncAppearanceAsset:true}]),
    /requires color or transparency/);
  assert.throws(() => validateOperations([{operationType:'configure_railing_type', railingTypeId:10, topRailHeightMM:1100}]),
    /rejects unknown fields/);
  assert.throws(() => validateOperations([{operationType:'configure_curtain_wall_type', wallTypeId:10, verticalInteriorMullionTypeId:-1}]),
    /positive element id/i);
});

test('MCP OPERATIONS exposes commercial curtain wall, railing and compound-layer operations', () => {
  for (const op of ['configure_curtain_wall_type', 'configure_railing_type', 'set_compound_layers']) {
    assert.ok(OPERATIONS.has(op), `Missing operation ${op}`);
  }
  validateOperations([
    {
      operationType: 'configure_curtain_wall_type',
      wallTypeId: 111,
      verticalGridLayout: 'fixed_distance',
      verticalGridSpacingMm: 1500,
      horizontalGridLayout: 'fixed_distance',
      horizontalGridSpacingMm: 2400,
      verticalInteriorMullionTypeId: 113,
      curtainPanelTypeId: 114,
      automaticallyEmbed: true,
      joinCondition: 'border_and_vertical_continuous'
    },
    {
      operationType: 'configure_railing_type',
      railingTypeId: 112,
      topRailHeightMm: 1100,
      useTopRail: true,
      topRailTransitions: 'simple',
      topRailMaterialId: 378493,
      isolateSubTypes: true
    },
    {
      operationType: 'set_compound_layers',
      typeId: 398,
      layers: [
        { function: 'Finish1', widthMm: 30, materialId: 378498, isCore: false },
        { function: 'ThermalAir', widthMm: 50, materialId: 116, isCore: false },
        { function: 'Structure', widthMm: 200, materialId: 116, isCore: true }
      ]
    },
    {
      operationType: 'create_wall',
      wallTypeId: 398,
      levelId: 311,
      heightMm: 4000,
      locationLine: 'FinishFaceExterior',
      start: { xMm: 0, yMm: 0 },
      end: { xMm: 6000, yMm: 0 }
    },
    {
      operationType: 'create_floor',
      floorTypeId: 339,
      levelId: 311,
      structural: true,
      offsetMm: 0,
      boundary: [{ xMm: 0, yMm: 0 }, { xMm: 10000, yMm: 0 }, { xMm: 10000, yMm: 8000 }, { xMm: 0, yMm: 8000 }],
      innerLoops: [[{ xMm: 2000, yMm: 2000 }, { xMm: 4000, yMm: 2000 }, { xMm: 4000, yMm: 5000 }, { xMm: 2000, yMm: 5000 }]]
    },
    {
      operationType: 'create_material',
      id: 'm1',
      name: 'Commercial Terracotta',
      materialClass: '其他',
      color: { red: 214, green: 116, blue: 62 },
      transparency: 0,
      syncAppearanceAsset: true
    },
    {
      operationType: 'duplicate_material',
      id: 'm2',
      sourceMaterialId: 117,
      name: 'Commercial Aluminum',
      color: { red: 56, green: 60, blue: 66 },
      syncAppearanceAsset: true
    }
  ]);

  assert.throws(() => validateOperations([{
    operationType: 'create_wall', wallTypeId: 398, levelId: 311, heightMm: 3000,
    locationLine: 'InvalidAlign', start: { xMm: 0, yMm: 0 }, end: { xMm: 3000, yMm: 0 }
  }]));
  assert.throws(() => validateOperations([{
    operationType: 'configure_railing_type', railingTypeId: 112, topRailTransitions: 'bad'
  }]));
});

test('extractCadSemantics mines schedules, guardrails vs parapets, facade materials, piles/steel, and rooms', async () => {
  const primitives = [
    // Schedule table rows
    { t: 'TEXT', l: 'TEXT', p: [0, 10000], v: '门表' },
    { t: 'TEXT', l: 'TEXT', p: [0, 9500], v: '设计编号' },
    { t: 'TEXT', l: 'TEXT', p: [3000, 9500], v: '洞口尺寸' },
    { t: 'TEXT', l: 'TEXT', p: [8000, 9500], v: '总计' },
    { t: 'TEXT', l: 'TEXT', p: [0, 9000], v: 'GFMJ1523' },
    { t: 'TEXT', l: 'TEXT', p: [3000, 9000], v: '1500X2300' },
    { t: 'TEXT', l: 'TEXT', p: [8000, 9000], v: '12' },
    { t: 'TEXT', l: 'TEXT', p: [0, 8500], v: 'FJM9028' },
    { t: 'TEXT', l: 'TEXT', p: [3000, 8500], v: '9000X2800' },
    { t: 'TEXT', l: 'TEXT', p: [8000, 8500], v: '4' },
    { t: 'TEXT', l: 'TEXT', p: [0, 8000], v: 'LBY3631' },
    { t: 'TEXT', l: 'TEXT', p: [3000, 8000], v: '3600X3150' },
    { t: 'TEXT', l: 'TEXT', p: [8000, 8000], v: '6' },
    // Plan inserts
    { t: 'INSERT', l: '_A05-门窗', p: [1000, 1000], b: '$Dor', a: [{ tag: 'A', val: 'GFMJ1523' }] },
    { t: 'INSERT', l: '_A05-门窗', p: [5000, 1000], b: '$Win', a: [{ tag: 'A', val: 'LBY3631' }] },
    // Elevation guardrails, parapets & materials
    { t: 'LWPOLYLINE', l: '_A10-立面-3-栏杆', pts: [[0, 10000], [6000, 10000]] },
    { t: 'TEXT', l: 'PUB_TEXT', p: [2000, 11200], v: '金属栏杆' },
    { t: 'TEXT', l: 'PUB_TEXT', p: [2000, 23850], v: '深灰色铝单板压顶' },
    { t: 'TEXT', l: 'PUB_TEXT', p: [2000, 5000], v: '30厚橙色陶板' },
    { t: 'TEXT', l: 'PUB_TEXT', p: [2000, 18000], v: '30厚深灰色平板陶板' },
    // Structural piles, caps, steel beams, grades & room labels
    { t: 'CIRCLE', l: 'PILE', p: [0, 0], r: 400 },
    { t: 'LWPOLYLINE', l: 'BASE_DE', pts: [[-1000, -1000], [1000, -1000], [1000, 1000], [-1000, 1000]], c: true },
    { t: 'LINE', l: 'BEAM_STEEL', p1: [0, 0], p2: [8000, 0] },
    { t: 'TEXT', l: 'TEXT', p: [0, 0], v: '竖向构件采用C50混凝土占比大于60%，钢梁采用Q355B H350X200X6X12，板厚h=150' },
    { t: 'TEXT', l: 'PUB_TEXT', p: [3000, 3000], v: '实验室' },
    { t: 'TEXT', l: 'PUB_TEXT', p: [9000, 3000], v: '门厅' }
  ];

  const sem = await extractCadSemantics({ primitives });
  assert.equal(sem.status, 'cad_semantics_extracted');
  assert.equal(sem.openings.fireDoorTypeCount, 1);
  assert.equal(sem.openings.doubleLeafDoorTypeCount, 1);
  assert.equal(sem.openings.fireShutterTypeCount, 1);
  assert.equal(sem.openings.louverTypeCount, 1);
  assert.equal(sem.guardrailsAndParapets.guardrailCalloutCount, 1);
  assert.equal(sem.guardrailsAndParapets.parapetCalloutCount, 1);
  assert.ok(sem.facadeMaterials.detectedMaterialCount >= 2);
  assert.equal(sem.structure.pileEntityCount, 1);
  assert.equal(sem.structure.foundationCapEntityCount, 1);
  assert.equal(sem.structure.steelBeamEntityCount, 1);
  assert.ok(sem.structure.concreteGrades.C50 >= 1);
  assert.ok(sem.structure.steelGrades.includes('Q355B'));
  assert.ok(sem.structure.steelSections.some(s => /H350/i.test(s)));
  assert.deepEqual(sem.rooms.distinctRoomNames, ['实验室', '门厅']);
  assert.ok(sem.commercialRequirements.length >= 5);
});

test('draftCadMappingSpec v3 classifies curtain walls, railings, piles, steel beams and drop slabs', async () => {
  const res = await draftCadMappingSpec({
    primitives: [
      { t: 'LINE', l: '_A04-墙-陶板幕墙', p1: [0, 0], p2: [6000, 0] },
      { t: 'LINE', l: '_A10-立面-3-栏杆', p1: [0, 0], p2: [4000, 0] },
      { t: 'CIRCLE', l: 'PILE', p: [0, 0], r: 400 },
      { t: 'LINE', l: 'BEAM_STEEL', p1: [0, 0], p2: [6000, 0] },
      { t: 'LWPOLYLINE', l: '结构降板区', pts: [[0, 0], [3000, 0], [3000, 3000], [0, 3000]], c: true }
    ]
  });
  assert.equal(res.spec.schemaVersion, 3);
  assert.deepEqual(res.spec.layerMapping.curtainWallLayers, ['_A04-墙-陶板幕墙']);
  assert.deepEqual(res.spec.layerMapping.railingLayers, ['_A10-立面-3-栏杆']);
  assert.deepEqual(res.spec.layerMapping.pileLayers, ['PILE']);
  assert.deepEqual(res.spec.layerMapping.steelBeamLayers, ['BEAM_STEEL']);
  assert.deepEqual(res.spec.layerMapping.dropSlabLayers, ['结构降板区']);
});

test('solveCadTopology emits structural floors, circular piles, railings, semantic door routing, locationLine and rooms', async () => {
  const primitives = [
    // 200mm horizontal wall at Y=0 (y=-100 and y=+100)
    { t: 'LINE', l: 'WALL', p1: [0, -100], p2: [10000, -100] },
    { t: 'LINE', l: 'WALL', p1: [0, 100], p2: [10000, 100] },
    // Wide fire door GFMJ1824 (width 1800) + narrow door M0921 (width 900)
    { t: 'INSERT', l: 'DOOR', p: [3000, 0], b: '$Dor', s: [1800, 1, 1], r: 0, a: [{ tag: 'A', val: 'GFMJ1824' }] },
    { t: 'INSERT', l: 'DOOR', p: [7000, 0], b: '$Dor', s: [900, 1, 1], r: 0, a: [{ tag: 'A', val: 'M0921' }] },
    // Structural slab polygon
    { t: 'LWPOLYLINE', l: 'SLAB', pts: [[0, 0], [10000, 0], [10000, 8000], [0, 8000]], c: true },
    // Circular bored pile
    { t: 'CIRCLE', l: 'PILE', p: [0, 0], r: 400 },
    // Balcony railing line
    { t: 'LINE', l: 'RAIL', p1: [0, -2000], p2: [6000, -2000] }
  ];

  const solved = await solveCadTopology({
    primitives,
    wallLayers: ['WALL'],
    doorLayers: ['DOOR'],
    floorLayers: ['SLAB'],
    pileLayers: ['PILE'],
    railingLayers: ['RAIL'],
    wallThicknessRules: [{ cadWidthMm: 200, toleranceMm: 10, wallTypeId: 398 }],
    wallLocationLine: 'FinishFaceExterior',
    levelId: 311,
    heightMm: 4000,
    floorTypeId: 339,
    floorStructural: true,
    pileSymbolId: 5001,
    railingTypeId: 112,
    railingOffsetMm: 200,
    doorSymbolId: 118,
    doubleDoorSymbolId: 119,
    doorSymbolMap: { GFMJ: 99001 },
    roomLabels: [{ name: '实验室', number: '101', xMm: 5000, yMm: 4000 }]
  });

  assert.equal(solved.summary.pileCount, 1);
  assert.equal(solved.summary.railingPathCount, 1);
  const wallOp = solved.operations.find(o => o.operationType === 'create_wall');
  assert.equal(wallOp.locationLine, 'FinishFaceExterior');
  const floorOp = solved.operations.find(o => o.operationType === 'create_floor');
  assert.equal(floorOp.structural, true);
  const pileOp = solved.operations.find(o => o.operationType === 'create_isolated_foundation' && o.symbolId === 5001);
  assert.ok(pileOp, 'Expected circular pile foundation op');
  const railOp = solved.operations.find(o => o.operationType === 'create_railing');
  assert.equal(railOp.offsetMm, 200);
  const fireDoorOp = solved.operations.find(o => o.operationType === 'create_family_instance' && o.mark === 'GFMJ1824');
  assert.equal(fireDoorOp.symbolId, 99001);
  const stdDoorOp = solved.operations.find(o => o.operationType === 'create_family_instance' && o.mark === 'M0921');
  assert.equal(stdDoorOp.symbolId, 118);
  const roomOp = solved.operations.find(o => o.operationType === 'create_room');
  assert.equal(roomOp.name, '实验室');
  assert.equal(roomOp.number, '101');
});

test('paint_face validates optional skipUnpaintableFaces boolean', () => {
  const ok = [
    { operationType: 'paint_face', elementId: 101, materialId: 201, faceFilter: 'all', skipUnpaintableFaces: true },
    { operationType: 'paint_face', elementId: 101, materialId: 201, faceFilter: 'normal', normal: { x: 1, y: 0, z: 0 }, skipUnpaintableFaces: false }
  ];
  assert.deepEqual(validateOperations(ok), ok);
  assert.throws(
    () => validateOperations([{ operationType: 'paint_face', elementId: 101, materialId: 201, faceFilter: 'all', skipUnpaintableFaces: 'yes' }]),
    /skipUnpaintableFaces must be a boolean/
  );
});

test('extractCadSemantics mines spot elevations, curb/guardrail numeric heights, schedule sill heights, and commercial room variants', async () => {
  const primitives = [
    // Door/window schedule table with sill height column
    { t: 'TEXT', l: 'TEXT', v: '门窗表', p: [0, 1000] },
    { t: 'TEXT', l: 'TEXT', v: '设计编号', p: [0, 0] },
    { t: 'TEXT', l: 'TEXT', v: '洞口尺寸', p: [2000, 0] },
    { t: 'TEXT', l: 'TEXT', v: '窗台高', p: [4200, 0] },
    { t: 'TEXT', l: 'TEXT', v: '1', p: [5000, 0] },
    { t: 'TEXT', l: 'TEXT', v: '3', p: [5500, 0] },
    { t: 'TEXT', l: 'TEXT', v: '总计', p: [6200, 0] },
    { t: 'TEXT', l: 'TEXT', v: '类型', p: [7400, 0] },
    { t: 'TEXT', l: 'TEXT', v: 'GC1506', p: [0, -500] },
    { t: 'TEXT', l: 'TEXT', v: '1500x600', p: [2000, -500] },
    { t: 'TEXT', l: 'TEXT', v: '2100', p: [4200, -500] },
    { t: 'TEXT', l: 'TEXT', v: '3', p: [5000, -500] },
    { t: 'TEXT', l: 'TEXT', v: '5', p: [5500, -500] },
    { t: 'TEXT', l: 'TEXT', v: '8', p: [6200, -500] },
    { t: 'TEXT', l: 'TEXT', v: '铝合金高窗', p: [7400, -500] },
    { t: 'TEXT', l: 'TEXT', v: 'C1232', p: [0, -1000] },
    { t: 'TEXT', l: 'TEXT', v: '1200x3200', p: [2000, -1000] },
    { t: 'TEXT', l: 'TEXT', v: '0', p: [4200, -1000] },
    { t: 'TEXT', l: 'TEXT', v: '4', p: [5500, -1000] },
    { t: 'TEXT', l: 'TEXT', v: '4', p: [6200, -1000] },
    // Elevations (arch vs struct)
    { t: 'TEXT', l: 'ELEV_ARCH', v: '-0.020(建)', p: [1000, 2000] },
    { t: 'TEXT', l: 'ELEV_STRUCT', v: '-0.600(结)', p: [1000, 2500] },
    { t: 'TEXT', l: 'ELEV_ARCH', v: '±0.000', p: [1000, 3000] },
    { t: 'TEXT', l: 'ELEV_ARCH', v: '标高 17.000', p: [1000, 3500] },
    // Curb / guardrail / parapet numeric height callouts (and thickness note that MUST NOT match height!)
    { t: 'TEXT', l: 'NOTE', v: '混凝土反坎高300mm', p: [2000, 2000] },
    { t: 'TEXT', l: 'NOTE', v: '混凝土翻边 厚度300', p: [2000, 2200] },
    { t: 'TEXT', l: 'NOTE', v: '金属栏杆净高1.2m', p: [2000, 2500] },
    { t: 'TEXT', l: 'NOTE', v: '女儿墙高1200', p: [2000, 3000] },
    // Commercial room name variants
    { t: 'TEXT', l: 'ROOM', v: '1F门厅', p: [3000, 1000] },
    { t: 'TEXT', l: 'ROOM', v: '消防水泵房', p: [3000, 2000] },
    { t: 'TEXT', l: 'ROOM', v: '学术报告厅', p: [3000, 3000] },
    { t: 'TEXT', l: 'ROOM', v: '屋面电梯机房', p: [3000, 4000] },
    { t: 'TEXT', l: 'ROOM', v: '楼梯间1', p: [3000, 5000] }
  ];

  const sem = await extractCadSemantics({ primitives });
  const gc = sem.openings.inventory.find(i => i.code === 'GC1506');
  const c12 = sem.openings.inventory.find(i => i.code === 'C1232');
  assert.equal(gc?.sillHeightMm, 2100);
  assert.deepEqual(gc?.perFloorQty, { '1': 3, '3': 5 });
  assert.equal(gc?.typeNote, '铝合金高窗');
  assert.equal(c12?.sillHeightMm, 0);
  assert.deepEqual(c12?.perFloorQty, { '3': 4 });
  assert.deepEqual(sem.elevations.distinctValuesMm, [-600, -20, 0, 17000]);
  assert.equal(sem.elevations.calloutCount, 4);
  assert.equal(sem.elevations.sampleCallouts.find(e => e.valueMm === -600)?.kind, 'struct');
  assert.equal(sem.elevations.sampleCallouts.find(e => e.valueMm === -20)?.kind, 'arch');
  assert.equal(sem.guardrailsAndParapets.heightCalloutCount, 3);
  assert.deepEqual(
    sem.guardrailsAndParapets.heightCallouts.map(h => [h.kind, h.heightMm]),
    [['curb', 300], ['guardrail', 1200], ['parapet', 1200]]
  );
  assert.deepEqual(sem.rooms.distinctRoomNames, ['1F门厅', '学术报告厅', '屋面电梯机房', '楼梯间1', '消防水泵房']);
});

test('solveCadTopology handles columnSymbolMap with 90-deg swap, nested slab innerLoops, chained double-line railings with flush curbs, roof perimeter joins, openingSillMap, and facade paint_face zones', async () => {
  const rect = (l, cx, cy, w, d) => ({
    t: 'LWPOLYLINE', l, c: true,
    pts: [[cx - w / 2, cy - d / 2], [cx + w / 2, cy - d / 2], [cx + w / 2, cy + d / 2], [cx - w / 2, cy + d / 2]]
  });
  const wallPair = (x1, y1, x2, y2, half = 100) => {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const nx = -(y2 - y1) / len * half;
    const ny = (x2 - x1) / len * half;
    return [
      { t: 'LINE', l: 'WALL', p1: [x1 + nx, y1 + ny], p2: [x2 + nx, y2 + ny] },
      { t: 'LINE', l: 'WALL', p1: [x1 - nx, y1 - ny], p2: [x2 - nx, y2 - ny] }
    ];
  };

  const primitives = [
    // Perimeter 200mm walls: 16000 x 10000 box
    ...wallPair(0, 0, 16000, 0),
    ...wallPair(16000, 0, 16000, 10000),
    ...wallPair(16000, 10000, 0, 10000),
    ...wallPair(0, 10000, 0, 0),
    // Mixed structural columns: 700x700 (south perimeter, protrudes outside), 900x600 (swapped to 600x900 +90 deg), 500x500 (unmapped -> issue), 700x700 interior (must NOT be painted!)
    rect('COL', 8000, 0, 700, 700),
    rect('COL', 16000, 5000, 900, 600),
    rect('COL', 8000, 5000, 700, 700),
    rect('COL', 4000, 5000, 500, 500),
    // Exterior spandrel beam along South wall + interior beam (interior beam must NOT be painted!)
    { t: 'LINE', l: 'BEAM', p1: [0, 0], p2: [16000, 0] },
    { t: 'LINE', l: 'BEAM', p1: [0, 5000], p2: [16000, 5000] },
    // Outer slab + nested atrium void on FLOOR + explicit stairwell void on VOID + orphan void outside
    { t: 'LWPOLYLINE', l: 'FLOOR', c: true, pts: [[0, 0], [16000, 0], [16000, 10000], [0, 10000]] },
    { t: 'LWPOLYLINE', l: 'FLOOR', c: true, pts: [[2000, 2000], [5000, 2000], [5000, 4000], [2000, 4000]] },
    { t: 'LWPOLYLINE', l: 'VOID', c: true, pts: [[10000, 6000], [13000, 6000], [13000, 8500], [10000, 8500]] },
    { t: 'LWPOLYLINE', l: 'VOID', c: true, pts: [[20000, 2000], [22000, 2000], [22000, 4000], [20000, 4000]] },
    // Terrace roof touching south & east walls
    { t: 'LWPOLYLINE', l: 'ROOF', c: true, pts: [[0, 0], [16000, 0], [16000, 4000], [0, 4000]] },
    // Double-line L-shaped railing path (50mm apart) along terrace edge -> collapses & chains into 1 continuous polyline
    { t: 'LINE', l: 'RAIL', p1: [0, 4000], p2: [6000, 4000] },
    { t: 'LINE', l: 'RAIL', p1: [0, 4050], p2: [6000, 4050] },
    { t: 'LINE', l: 'RAIL', p1: [6000, 4025], p2: [6000, 8000] },
    // High clerestory window GC1506 on south wall
    { t: 'INSERT', l: 'WIN', p: [4000, 0], b: '$Win', s: [1500, 1, 1], r: 0, a: [{ tag: 'A', val: 'GC1506' }] }
  ];

  const solved = await solveCadTopology({
    primitives,
    wallLayers: ['WALL'],
    columnLayers: ['COL'],
    beamLayers: ['BEAM'],
    floorLayers: ['FLOOR'],
    floorOpeningLayers: ['VOID'],
    roofLayers: ['ROOF'],
    railingLayers: ['RAIL'],
    windowLayers: ['WIN'],
    wallThicknessRules: [{ cadWidthMm: 200, toleranceMm: 10, wallTypeId: 398 }],
    levelId: 311,
    topLevelId: 312,
    levelElevationMm: 4000,
    beamElevationMm: 8000,
    heightMm: 4000,
    columnSymbolMap: { '700x700': 501, '600x900': 502 },
    beamSymbolId: 601,
    floorTypeId: 339,
    roofTypeId: 701,
    switchWallRoofJoinOrder: true,
    railingTypeId: 801,
    railingCurbWallTypeId: 802,
    railingCurbHeightMm: 300,
    windowSymbolId: 901,
    openingSillMap: { GC: 2100 },
    facadeFinishZones: [
      { directions: ['+X'], materialId: 378499, beamMaterialId: 378499 },
      { directions: ['-Y'], materialId: 378498, beamMaterialId: 378498, paintBeamSoffits: true }
    ]
  });

  // Every emitted operation must pass strict MCP schema validation!
  validateOperations(solved.operations);

  // 1. Multi-size columns + 90-degree swap + unmapped issue reporting
  assert.equal(solved.summary.columnMappingIssueCount, 1);
  assert.deepEqual(solved.columnMappingIssues, [{ size: '500x500', count: 1, reason: 'column_symbol_required_for_size' }]);
  const colOps = solved.operations.filter(o => o.operationType === 'create_structural_column');
  assert.equal(colOps.length, 3);
  const swappedCol = colOps.find(c => c.point.xMm === 16000);
  assert.equal(swappedCol.symbolId, 502);
  assert.equal(swappedCol.rotationDegrees, 90);

  // 2. Nested floor voids (1 auto-nested + 1 explicit) + 1 orphan issue
  assert.equal(solved.summary.floorCount, 1);
  assert.equal(solved.summary.floorInnerLoopCount, 2);
  assert.equal(solved.summary.floorOpeningIssueCount, 1);
  const floorOp = solved.operations.find(o => o.operationType === 'create_floor');
  assert.equal(floorOp.innerLoops.length, 2);

  // 3. Double-line collapsed & chained L-railing + flush 300mm curb walls + offsetMm=300
  assert.equal(solved.summary.railingPathCount, 1);
  assert.equal(solved.summary.railingCurbCount, 2);
  const railOp = solved.operations.find(o => o.operationType === 'create_railing');
  assert.equal(railOp.offsetMm, 300);
  assert.equal(railOp.path.length, 3);
  const curbOps = solved.operations.filter(o => o.operationType === 'create_wall' && o.wallTypeId === 802);
  assert.equal(curbOps.length, 2);
  assert.ok(curbOps.every(c => c.heightMm === 300));

  // 4. Roof emission + perimeter wall/curb join_geometry & switch_order
  assert.equal(solved.summary.roofCount, 1);
  const roofOp = solved.operations.find(o => o.operationType === 'create_footprint_roof');
  assert.equal(roofOp.edgeSlopes.length, 4);
  const roofJoins = solved.operations.filter(o => o.operationType === 'join_geometry' && o.secondElementId === '@roof_1');
  assert.ok(roofJoins.some(j => j.action === 'join'));
  assert.ok(roofJoins.some(j => j.action === 'switch_order'));

  // 5. Opening sill height routing (level 4000 + sill 2100 = 6100)
  const winOp = solved.operations.find(o => o.operationType === 'create_family_instance' && o.mark === 'GC1506');
  assert.equal(winOp.zMm, 6100);

  // 6. Facade finish paint_face: exterior columns + south spandrel beam + soffit painted, interior column/beam untouched, emitted AFTER join_geometry
  assert.equal(solved.summary.facadeColumnPaintCount, 2);
  assert.equal(solved.summary.facadeBeamPaintCount, 1);
  assert.equal(solved.summary.facadeBeamSoffitPaintCount, 1);
  const paintOps = solved.operations.filter(o => o.operationType === 'paint_face');
  const lastJoinIdx = solved.operations.map(o => o.operationType).lastIndexOf('join_geometry');
  const firstPaintIdx = solved.operations.findIndex(o => o.operationType === 'paint_face');
  assert.ok(firstPaintIdx > lastJoinIdx, 'paint_face must execute after join_geometry so FamilyInstance solids are joined first');
  // Interior column col_3 at (8000, 5000) and interior beam must NOT appear in paintOps
  assert.equal(paintOps.some(p => p.elementId === '@col_3'), false);
  // East column +X painted 378499, South column -Y painted 378498, South beam soffit painted 378498
  assert.ok(paintOps.some(p => p.elementId === '@col_2' && p.normal?.x === 1 && p.materialId === 378499));
  assert.ok(paintOps.some(p => p.elementId === '@col_1' && p.normal?.y === -1 && p.materialId === 378498));
  assert.ok(paintOps.some(p => p.faceFilter === 'bottom' && p.materialId === 378498));

  // Direct standalone planFacadeStructuralFinish check on existing integer IDs
  const standalone = planFacadeStructuralFinish({
    walls: [{ id: 10, x1: 0, y1: 0, x2: 10000, y2: 0, thicknessMm: 200 }, { id: 11, x1: 0, y1: 8000, x2: 10000, y2: 8000, thicknessMm: 200 }],
    columns: [{ elementId: 201, cx: 5000, cy: 0, halfX: 350, halfY: 350 }],
    defaultColumnMaterialId: 9001,
    paintColumnRevealCheeks: false
  });
  assert.equal(standalone.columnPaintCount, 1);
  assert.equal(standalone.operations[0].elementId, 201);
  assert.deepEqual(standalone.operations[0].normal, { x: 0, y: -1, z: 0 });
});

test('deterministic join_geometry ensure_first_cuts & ensureFirstCutting contract validation', () => {
  const validOps = [
    { operationType: 'create_wall', id: 'w1', wallTypeId: 100, levelId: 10, heightMm: 3000, start: { xMm: 0, yMm: 0 }, end: { xMm: 6000, yMm: 0 } },
    { operationType: 'create_footprint_roof', id: 'rf1', roofTypeId: 120, levelId: 10, boundary: [{ xMm: 0, yMm: 0, zMm: 3000 }, { xMm: 6000, yMm: 0, zMm: 3000 }, { xMm: 6000, yMm: 4000, zMm: 3000 }, { xMm: 0, yMm: 4000, zMm: 3000 }], edgeSlopes: [0, 0, 0, 0] },
    { operationType: 'join_geometry', firstElementId: '@w1', secondElementId: '@rf1', action: 'ensure_first_cuts', skipIfUnjoinable: true },
    { operationType: 'join_geometry', firstElementId: 50, secondElementId: 60, action: 'join', ensureFirstCutting: true, ignoreAlreadyJoined: true }
  ];
  assert.equal(validateOperations(validOps).length, 4);

  assert.throws(() => validateOperations([
    { operationType: 'join_geometry', firstElementId: 50, secondElementId: 60, action: 'unjoin', ensureFirstCutting: true }
  ]), /ensureFirstCutting/);
  assert.throws(() => validateOperations([
    { operationType: 'join_geometry', firstElementId: 50, secondElementId: 60, action: 'switch_order', ensureFirstCutting: true }
  ]), /ensureFirstCutting/);
  assert.throws(() => validateOperations([
    { operationType: 'join_geometry', firstElementId: 50, secondElementId: 60, action: 'ensure_first_cuts', ensureFirstCutting: false }
  ]), /ensureFirstCutting/);
  assert.throws(() => validateOperations([
    { operationType: 'join_geometry', firstElementId: 50, secondElementId: 60, ensureFirstCutting: 'yes' }
  ]), /boolean/);
});

test('solveCadTopology v3: curtain walls with grid config, fire shutters, door-window combos, INSERT columns, sloped wall profiles, and deterministic ensure_first_cuts', async () => {
  // Standalone sloped & stepped wall profile solver
  const sloped = planSlopedWallProfile({
    id: 'ramp_parapet',
    wallTypeId: 700,
    levelId: 20,
    start: { xMm: 0, yMm: 0 },
    end: { xMm: 6000, yMm: 0 },
    startBaseZMm: 0,
    endBaseZMm: 1200,
    topStations: [
      { t: 0, zMm: 1100 },
      { t: 0.5, zMm: 2200 },
      { t: 1, zMm: 3300 }
    ],
    disallowJoin: true
  });
  assert.equal(sloped.lengthMm, 6000);
  // Collinear midpoint (0.5, 2200) between (0, 1100) and (1, 3300) is simplified away -> clean 4-vertex quad!
  assert.equal(sloped.vertexCount, 4);
  assert.equal(sloped.minZMm, 0);
  assert.equal(sloped.maxZMm, 3300);
  assert.equal(sloped.operation.operationType, 'create_wall');
  assert.equal(sloped.operation.start, undefined);
  assert.equal(validateOperations([sloped.operation]).length, 1);

  // Reject inverted or too-short sloped wall
  assert.throws(() => planSlopedWallProfile({
    wallTypeId: 700, levelId: 20,
    start: { xMm: 0, yMm: 0 }, end: { xMm: 3000, yMm: 0 },
    startBaseZMm: 1000, startTopZMm: 1005
  }), /height/);

  const primitives = [
    // South wall (x=0..16000, y=-100..+100) hosting MQ curtain wall, FJM fire shutter, MLC combo, and combined layer M/C
    { t: 'LINE', l: 'A-WALL', p1: [0, -100], p2: [16000, -100] },
    { t: 'LINE', l: 'A-WALL', p1: [0, 100], p2: [16000, 100] },
    // North wall (x=0..16000, y=5900..6100)
    { t: 'LINE', l: 'A-WALL', p1: [0, 5900], p2: [16000, 5900] },
    { t: 'LINE', l: 'A-WALL', p1: [0, 6100], p2: [16000, 6100] },
    // Double-line standalone curtain wall along east facade (x=15920 / 16080, y=200..5800)
    { t: 'LINE', l: 'A-CURTAIN', p1: [15920, 200], p2: [15920, 5800] },
    { t: 'LINE', l: 'A-CURTAIN', p1: [16080, 200], p2: [16080, 5800] },
    // Scaled rectangular INSERT structural column (500x600mm rotated 90 deg -> 600x500mm)
    { t: 'INSERT', l: 'S-COL', h: 'COL1', b: '_RECT_COL', p: [0, 0], s: [500, 600], r: Math.PI / 2 },
    // Roof slab aligned with walls
    { t: 'LWPOLYLINE', l: 'A-ROOF', c: true, pts: [[0, 0], [16000, 0], [16000, 6000], [0, 6000]] },
    // Combined door/window layer with: MQ curtain opening, FJM fire shutter, MLC door-window combo, and regular window
    { t: 'INSERT', l: 'A-OPEN', h: 'OP_MQ', b: 'WIN2D', p: [3000, 0], s: [3000, 200], r: 0, a: [{ tag: 'A', val: 'MQ3027' }] },
    { t: 'INSERT', l: 'A-OPEN', h: 'OP_FJM', b: 'DOR2D', p: [7500, 0], s: [3000, 200], r: 0, a: [{ tag: 'A', val: 'FJM3024' }] },
    { t: 'INSERT', l: 'A-OPEN', h: 'OP_MLC', b: 'DOR2D', p: [12000, 0], s: [2400, 200], r: 0, a: [{ tag: 'A', val: 'MLC2424' }] },
    { t: 'INSERT', l: 'A-OPEN', h: 'OP_C1', b: 'WIN2D', p: [8000, 6000], s: [1800, 200], r: 0, a: [{ tag: 'A', val: 'C1821' }] }
  ];

  const solved = await solveCadTopology({
    primitives,
    wallLayers: ['A-WALL'],
    curtainWallLayers: ['A-CURTAIN'],
    columnLayers: ['S-COL'],
    roofLayers: ['A-ROOF'],
    doorLayers: ['A-OPEN'],
    windowLayers: ['A-OPEN'],
    wallThicknessRules: [{ cadWidthMm: 200, toleranceMm: 10, wallTypeId: 701 }],
    levelId: 20,
    topLevelId: 21,
    levelElevationMm: 0,
    heightMm: 3600,
    columnSymbolMap: { '600x500': 501 },
    curtainWallTypeId: 710,
    curtainWallGridConfig: {
      verticalGridLayout: 'fixed_distance',
      verticalGridSpacingMm: 1500,
      horizontalGridLayout: 'fixed_distance',
      horizontalGridSpacingMm: 2400,
      verticalInteriorMullionTypeId: 711,
      horizontalInteriorMullionTypeId: 711,
      automaticallyEmbed: true
    },
    fireShutterWallTypeId: 712,
    decomposeDoorWindowCombos: true,
    comboDoorWidthMm: 1000,
    doorSymbolId: 601,
    windowSymbolId: 602,
    roofTypeId: 801,
    ensureWallCutsRoof: true,
    ensureColumnCutsWall: true,
    slopedWalls: [{
      id: 'west_sloped_parapet',
      wallTypeId: 701,
      start: { xMm: 0, yMm: 0 },
      end: { xMm: 0, yMm: 6000 },
      startBaseZMm: 0,
      endBaseZMm: 0,
      startTopZMm: 1200,
      endTopZMm: 2400,
      disallowJoin: true
    }]
  });

  // All emitted operations must pass strict MCP schema validation!
  validateOperations(solved.operations);

  // 1. Combined door+window layer deduplicated to exact 4 openings, zero unresolved mapping issues!
  assert.equal(solved.summary.boundOpeningCount, 4);
  assert.equal(solved.summary.openingMappingIssueCount, 0);

  // 2. INSERT structural column rotated 90 deg -> 600x500 matched columnSymbolMap
  assert.equal(solved.summary.columnCount, 1);
  assert.ok(solved.operations.some(o => o.operationType === 'create_structural_column' && o.symbolId === 501));

  // 3. Curtain wall: configure_curtain_wall_type emitted BEFORE first curtain wall (1 standalone + 1 MQ3027 opening = 2)
  assert.equal(solved.summary.curtainWallSegmentCount, 1);
  assert.equal(solved.summary.emittedCurtainWallCount, 2);
  const cfgIdx = solved.operations.findIndex(o => o.operationType === 'configure_curtain_wall_type');
  const firstCwIdx = solved.operations.findIndex(o => o.operationType === 'create_wall' && o.wallTypeId === 710);
  assert.ok(cfgIdx >= 0 && firstCwIdx > cfgIdx, 'configure_curtain_wall_type must precede curtain wall creation');

  // 4. Fire shutter routed to solid wallTypeId=712 (NOT glass curtain wall 710!)
  assert.equal(solved.summary.emittedFireShutterWallCount, 1);
  assert.ok(solved.operations.some(o => o.operationType === 'create_wall' && o.wallTypeId === 712));

  // 5. Door-window combo MLC2424 decomposed cleanly into 1000mm door + 1400mm window hosted sub-openings
  assert.equal(solved.summary.comboDecomposedCount, 1);
  assert.equal(solved.comboDecompositions[0].doorWidthMm, 1000);
  assert.equal(solved.comboDecompositions[0].windowWidthMm, 1400);
  const comboDoor = solved.operations.find(o => o.mark === 'MLC2424-D');
  const comboWin = solved.operations.find(o => o.mark === 'MLC2424-W');
  assert.ok(comboDoor && comboWin);
  assert.equal(comboDoor.zMm, 0);
  assert.equal(comboWin.zMm, 900);
  assert.ok(Math.abs((comboWin.xMm - comboDoor.xMm) - 1200) <= 1, 'Door and side window centers must be separated by (1000+1400)/2 = 1200mm');

  // 6. Sloped wall profile emitted and deterministically joined to roof via ensure_first_cuts!
  assert.equal(solved.summary.slopedWallCount, 1);
  const roofJoins = solved.operations.filter(o => o.operationType === 'join_geometry' && o.secondElementId === '@roof_1');
  assert.ok(roofJoins.length >= 2);
  assert.ok(roofJoins.every(j => j.action === 'ensure_first_cuts'));
  assert.ok(roofJoins.some(j => j.firstElementId === '@west_sloped_parapet'));
  const colJoins = solved.operations.filter(o => o.operationType === 'join_geometry' && o.firstElementId === '@col_1');
  assert.ok(colJoins.length >= 1 && colJoins.every(j => j.action === 'ensure_first_cuts'));
});

test('multi-story CAD orchestrator: floor title parsing, whitespace-gap frame splitting (right title blocks + catalog rejection), 3-tier grids + shared-grid chaining, BOM reconciliation, and self-contained batches', async () => {
  // 1. Floor title parser
  assert.equal(parseFloorTitle('地下一层平面图')?.floorKey, 'B1');
  assert.equal(parseFloorTitle('首层平面图')?.floorKey, '1F');
  assert.equal(parseFloorTitle('三~六层标准层平面图')?.floorKey, '3F-6F');
  assert.equal(parseFloorTitle('屋顶层平面图')?.floorKey, 'RF');
  assert.equal(parseFloorTitle('挡烟垂壁位置及高度详见平面图中引注。'), null);
  assert.equal(parseFloorTitle('#2楼梯 一层结构平面图')?.scope, 'detail');

  // Helper to build a synthetic floor drawing shifted to (ox, oy) with right-side title block!
  const makeFloorPrimitives = ({ title, ox, oy, includeGrid1 = true, includeInset = false, openingCodes = ['M1021', 'C1821'], roomNames = ['办公室', '走廊'] }) => {
    const prims = [];
    // Floor title in RIGHT-SIDE title block (+18000mm to the right of the plan, just like real CAD!)
    prims.push({ t: 'TEXT', l: 'PUB_TEXT', v: title, p: [ox + 26000, oy - 3000] });
    // Grid bubbles: Grid 1 (optional for partial rooftop test!), Grid 2 (+6000), Grid 3 (+12000), Grid A (0), Grid B (+8000)
    const vGrids = includeGrid1 ? [['1', 0], ['2', 6000], ['3', 12000]] : [['2', 6000], ['3', 12000]];
    for (const [name, dx] of vGrids) {
      prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox + dx, oy - 2500], s: [800, 800], r: 0, a: [{ tag: 'A', val: name }] });
      prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox + dx, oy + 10500], s: [800, 800], r: 0, a: [{ tag: 'A', val: name }] });
    }
    for (const [name, dy] of [['A', 0], ['B', 8000]]) {
      prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox - 2500, oy + dy], s: [800, 800], r: 0, a: [{ tag: 'A', val: name }] });
      prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox + 14500, oy + dy], s: [800, 800], r: 0, a: [{ tag: 'A', val: name }] });
    }
    // Optional inset machine-room sub-plan with shifted Grid B bubble inside the same sheet!
    if (includeInset) {
      prims.push({ t: 'INSERT', l: 'AXIS-TAG', b: '_AXISO', p: [ox + 18500, oy + 2000], s: [800, 800], r: 0, a: [{ tag: 'A', val: 'B' }] });
    }
    // Rectangular room walls (double-line 200mm walls spanning [0..12000] x [0..8000], plus extra filler segments to pass minRecordsPerFrame)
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
    // Columns
    for (const cx of [0, 6000, 12000]) {
      for (const cy of [0, 8000]) {
        prims.push({ t: 'INSERT', l: 'S-COL', b: '_FZH', p: [ox + cx, oy + cy], s: [500, 500], r: 0 });
      }
    }
    // Openings along south wall
    openingCodes.forEach((code, idx) => {
      const isWin = code.startsWith('C');
      prims.push({
        t: 'INSERT', l: 'A-OPEN', h: `${title}_${idx}`, b: isWin ? 'WIN2D' : 'DOR2D',
        p: [ox + 2500 + idx * 3500, oy], s: [isWin ? 1800 : 1000, 200], r: 0,
        a: [{ tag: 'A', val: code }]
      });
    });
    // Room labels
    roomNames.forEach((name, idx) => {
      prims.push({ t: 'TEXT', l: 'A-ROOM', v: name, p: [ox + 3000 + idx * 6000, oy + 4000] });
    });
    return prims;
  };

  // Synthetic 3-floor multi-plan file + vertical drawing-index catalog table (which MUST be ignored!) + opening schedule table!
  const allPrimitives = [
    ...makeFloorPrimitives({ title: '一层平面图', ox: 100000, oy: 50000, includeGrid1: true, openingCodes: ['M1021', 'C1821'] }),
    ...makeFloorPrimitives({ title: '二层平面图', ox: 160000, oy: 50000, includeGrid1: true, openingCodes: ['M1021', 'C1821'] }),
    // Partial rooftop shifted in Y (+4000) and MISSING Grid 1 -> MUST chain-register via shared Grids 2, 3, A, B!
    ...makeFloorPrimitives({ title: '屋顶层平面图', ox: 220000, oy: 54000, includeGrid1: false, includeInset: true, openingCodes: ['M1021'], roomNames: ['设备机房'] }),
    // Dense vertical drawing catalog table (should be filtered out as index table, NOT frames!)
    { t: 'TEXT', l: '0', v: '一层平面图', p: [10000, 10000] },
    { t: 'TEXT', l: '0', v: '二层平面图', p: [10000, 11000] },
    { t: 'TEXT', l: '0', v: '三层平面图', p: [10000, 12000] },
    { t: 'TEXT', l: '0', v: '屋顶层平面图', p: [10000, 13000] },
    // Schedule table (per-floor quantities + sill height) placed far away
    { t: 'TEXT', l: 'SCHED', v: '门窗表', p: [0, -40000] },
    { t: 'TEXT', l: 'SCHED', v: '编号', p: [0, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '洞口尺寸', p: [1500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '窗台高', p: [3000, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [4500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '2', p: [5500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: 'RF', p: [6500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: '总数', p: [7500, -41000] },
    { t: 'TEXT', l: 'SCHED', v: 'M1021', p: [0, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '1000x2100', p: [1500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '0', p: [3000, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [4500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [5500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [6500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: '3', p: [7500, -42000] },
    { t: 'TEXT', l: 'SCHED', v: 'C1821', p: [0, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '1800x2100', p: [1500, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '1100', p: [3000, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '1', p: [4500, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '2', p: [5500, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '0', p: [6500, -43000] },
    { t: 'TEXT', l: 'SCHED', v: '3', p: [7500, -43000] }
  ];

  const orch = await orchestrateMultiStoryCad({
    primitives: allPrimitives,
    discipline: 'arch',
    minRecordsPerFrame: 15,
    solveFloors: true,
    solverDefaults: {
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
    }
  });

  // 1. Exact 3 real frames detected (vertical catalog table rejected!), 3/3 calibrated
  assert.equal(orch.summary.detectedFrameCount, 3);
  assert.equal(orch.summary.calibratedFrameCount, 3);
  assert.equal(orch.summary.uncalibratedFrameCount, 0);
  assert.equal(orch.summary.solvedFloorCount, 3);
  assert.equal(orch.globalGridTable.originGridX, '1');
  assert.equal(orch.globalGridTable.originGridY, 'A');
  assert.equal(orch.globalGridTable.verticalMm['2'], 6000);
  assert.equal(orch.globalGridTable.verticalMm['3'], 12000);
  assert.equal(orch.globalGridTable.horizontalMm['B'], 8000);

  // 2. Exact auto-registered origins across all 3 floors (including partial RF chained via Grids 2/3/A/B!)
  const f1 = orch.floors.find(f => f.floorKey === '1F');
  const f2 = orch.floors.find(f => f.floorKey === '2F');
  const fRf = orch.floors.find(f => f.floorKey === 'RF');
  assert.deepEqual(f1.calibration.origin, { x: 100000, y: 50000 });
  assert.deepEqual(f2.calibration.origin, { x: 160000, y: 50000 });
  assert.deepEqual(fRf.calibration.origin, { x: 220000, y: 54000 });
  assert.equal(fRf.registration.method, 'shared_grid_chain');
  assert.equal(f1.registration.residualMaxMm, 0);
  assert.equal(f2.registration.residualMaxMm, 0);
  assert.equal(fRf.registration.residualMaxMm, 0);

  // 3. Auto-derived sillHeightMm (1100mm for C1821 from schedule!) applied automatically!
  const allF1Ops = f1.stagedBatches.flatMap(b => b.operations);
  const f1Win = allF1Ops.find(o => o.mark === 'C1821');
  assert.equal(f1Win.zMm, 1100);

  // 4. BOM reconciliation: 1F exact 100% match; 2F catches 1 missing C1821; RF exact 100% match!
  assert.equal(f1.bomReconciliation.coverageRatio, 1);
  assert.equal(f1.bomReconciliation.missingInPlan.length, 0);
  assert.equal(f2.bomReconciliation.missingInPlan.length, 1);
  assert.equal(f2.bomReconciliation.missingInPlan[0].code, 'C1821');
  assert.equal(f2.bomReconciliation.missingInPlan[0].delta, 1);
  assert.equal(fRf.bomReconciliation.coverageRatio, 1);

  // 5. All batches self-contained and pass validateOperations()
  for (const fl of orch.floors) {
    assert.ok(fl.stagedBatches.length >= 1);
    for (const batch of fl.stagedBatches) {
      assert.equal(batch.selfContained, true);
      validateOperations(batch.operations);
    }
  }

  // 6. Verify Tier 2 CIRCLE + TEXT grid extraction (structural/PKPM style)
  const tier2Grids = extractFrameGridSystem([
    { t: 'CIRCLE', l: 'DIM', p: [1000, 0], r: 250 },
    { t: 'TEXT', l: 'DIM', v: '1', p: [1000, 0] },
    { t: 'CIRCLE', l: 'DIM', p: [1000, 9000], r: 250 },
    { t: 'TEXT', l: 'DIM', v: '1', p: [1000, 9000] },
    { t: 'CIRCLE', l: 'DIM', p: [7000, 0], r: 250 },
    { t: 'TEXT', l: 'DIM', v: '2', p: [7000, 0] },
    { t: 'CIRCLE', l: 'DIM', p: [-500, 2000], r: 250 },
    { t: 'TEXT', l: 'DIM', v: 'A', p: [-500, 2000] },
    { t: 'CIRCLE', l: 'DIM', p: [8500, 2000], r: 250 },
    { t: 'TEXT', l: 'DIM', v: 'A', p: [8500, 2000] }
  ]);
  assert.equal(tier2Grids.tierCounts.circleText, 5);
  assert.equal(tier2Grids.vertical['1']?.coord, 1000);
  assert.equal(tier2Grids.vertical['2']?.coord, 7000);
  assert.equal(tier2Grids.horizontal['A']?.coord, 2000);
});

test('structural CAD callout parsers handle GB 22G101 flat-method, PKPM section layers, steel H-beams, columns, and slabs', () => {
  const kl = parseStructuralBeamCallout('KL1(2) 300×600 (-0.050)');
  assert.equal(kl.code, 'KL1');
  assert.equal(kl.spanCount, 2);
  assert.equal(kl.widthMm, 300);
  assert.equal(kl.depthMm, 600);
  assert.equal(kl.topOffsetMm, -50);
  assert.equal(kl.materialHint, 'concrete');

  const sec = parseStructuralBeamCallout('350x750(斜梁)');
  assert.equal(sec.prefix, 'SEC');
  assert.equal(sec.widthMm, 350);
  assert.equal(sec.depthMm, 750);
  assert.equal(sec.isSloped, true);

  const steel = parseStructuralBeamCallout('H 350X200X6X12');
  assert.equal(steel.materialHint, 'steel');
  assert.equal(steel.depthMm, 350);
  assert.equal(steel.widthMm, 200);

  const absBeam = parseStructuralBeamCallout('WKL2(1) 250x550 梁顶标高-1.850');
  assert.equal(absBeam.code, 'WKL2');
  assert.equal(absBeam.absoluteTopElevationMm, -1850);

  const col = parseStructuralColumnCallout('KZ-2A(5.050~9.850) 700×700 柱顶标高为9.850');
  assert.equal(col.code, 'KZ2A');
  assert.equal(col.widthMm, 700);
  assert.equal(col.depthMm, 700);
  assert.deepEqual(col.elevRangeMm, [5050, 9850]);
  assert.equal(col.topElevationMm, 9850);

  const slab1 = parseSlabCallout('h=120');
  assert.equal(slab1.thicknessMm, 120);
  assert.equal(slab1.isDefaultNote, false);
  const slabDef = parseSlabCallout('未注板厚均为130');
  assert.equal(slabDef.thicknessMm, 130);
  assert.equal(slabDef.isDefaultNote, true);
  const drop = parseSlabCallout('降板300');
  assert.equal(drop.dropOffsetMm, -300);
});

test('cross-discipline structural alignment auto-registers PKPM framing plans onto arch globalGridTable and fuses validated beams', async () => {
  const mkStructPlan = (ox, oy, opts = {}) => {
    const out = [];
    // Axis lines (12m x 8m)
    out.push({ t: 'LINE', l: 'AXIS', p1: [ox, oy - 1500], p2: [ox, oy + 9500] });
    out.push({ t: 'LINE', l: 'AXIS', p1: [ox + 12000, oy - 1500], p2: [ox + 12000, oy + 9500] });
    out.push({ t: 'LINE', l: 'AXIS', p1: [ox - 1500, oy], p2: [ox + 13500, oy] });
    out.push({ t: 'LINE', l: 'AXIS', p1: [ox - 1500, oy + 8000], p2: [ox + 13500, oy + 8000] });
    // Tier 2 CIRCLE + TEXT grid bubbles
    for (const [gx, lbl] of [[ox, '1'], [ox + 12000, '2']]) {
      out.push({ t: 'CIRCLE', l: 'DIM', p: [gx, oy - 2200], r: 300 });
      out.push({ t: 'TEXT', l: 'DIM', v: lbl, p: [gx, oy - 2200] });
    }
    for (const [gy, lbl] of [[oy, 'A'], [oy + 8000, 'B']]) {
      out.push({ t: 'CIRCLE', l: 'DIM', p: [ox - 2200, gy], r: 300 });
      out.push({ t: 'TEXT', l: 'DIM', v: lbl, p: [ox - 2200, gy] });
    }
    // 4 double-line perimeter beams (width 300mm) + 1 interior girder (width 250mm)
    const addDoubleBeam = (x1, y1, x2, y2, w) => {
      const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
      const nx = -dy / len * w / 2, ny = dx / len * w / 2;
      out.push({ t: 'LINE', l: 'BEAM', p1: [x1 + nx, y1 + ny], p2: [x2 + nx, y2 + ny] });
      out.push({ t: 'LINE', l: 'BEAM', p1: [x1 - nx, y1 - ny], p2: [x2 - nx, y2 - ny] });
    };
    addDoubleBeam(ox, oy, ox + 12000, oy, 300);
    addDoubleBeam(ox, oy + 8000, ox + 12000, oy + 8000, 300);
    addDoubleBeam(ox, oy, ox, oy + 8000, 300);
    addDoubleBeam(ox + 12000, oy, ox + 12000, oy + 8000, 300);
    addDoubleBeam(ox + 6000, oy, ox + 6000, oy + 8000, 250);
    // Beam section callouts
    out.push({ t: 'TEXT', l: '截面', v: 'KL1(1) 300×600', p: [ox + 6000, oy - 350] });
    out.push({ t: 'TEXT', l: '截面', v: '300×600', p: [ox + 6000, oy + 8350] });
    out.push({ t: 'TEXT', l: '截面', v: '300×600', p: [ox - 350, oy + 4000] });
    out.push({ t: 'TEXT', l: '截面', v: '300×600', p: [ox + 12350, oy + 4000] });
    out.push({ t: 'TEXT', l: '截面', v: 'L1(1) 250×500 (-0.100)', p: [ox + 6350, oy + 4000] });
    // Columns (4 corner 600x600 polygons)
    for (const [cx, cy] of [[ox, oy], [ox + 12000, oy], [ox, oy + 8000], [ox + 12000, oy + 8000]]) {
      out.push({ t: 'LWPOLYLINE', l: 'COLU', closed: true, pts: [[cx - 300, cy - 300], [cx + 300, cy - 300], [cx + 300, cy + 300], [cx - 300, cy + 300]] });
    }
    // Slab thickness + structural spot elevation
    out.push({ t: 'TEXT', l: 'THIN', v: 'h=120', p: [ox + 3000, oy + 4000] });
    if (opts.spotElev) out.push({ t: 'TEXT', l: 'THIN', v: opts.spotElev, p: [ox + 3000, oy + 4500] });
    if (opts.titleBlock) {
      out.push({ t: 'INSERT', l: '0', b: 'PMSheet_A1', p: [ox - 5000, oy - 6000], s: [50, 50], a: [{ tag: '图名', val: opts.titleBlock }] });
    }
    return out;
  };

  // Frame 1: explicit titleblock "二层梁平法施工图" at (500000, -40000)
  // Frame 2: NO titleblock — matched purely by structural spot elevation "7.950" -> 3F (8000mm arch level - 50mm)!
  const structPrims = [
    ...mkStructPlan(500000, -40000, { titleBlock: '二层梁平法施工图', spotElev: '3.950' }),
    ...mkStructPlan(560000, -40000, { spotElev: '7.950' })
  ];
  const res = await alignAndSolveStructuralCad({
    primitives: structPrims,
    referenceGrids: { vertical: { '1': 0, '2': 12000 }, horizontal: { A: 0, B: 8000 } },
    archLevels: [
      { floorKey: '1F', levelId: 101, elevationMm: 0 },
      { floorKey: '2F', levelId: 102, elevationMm: 4000 },
      { floorKey: '3F', levelId: 103, elevationMm: 8000 }
    ],
    extractFrameGridSystem,
    beamSymbolMap: { '300x600': 601, '250x500': 602 },
    beamTopOffsetMm: -50
  });

  assert.equal(res.summary.detectedFrameCount, 2);
  assert.equal(res.summary.alignedFrameCount, 2);
  assert.equal(res.summary.fusedFloorCount, 2);
  assert.equal(res.frames[0].registration.residualMaxMm, 0);
  assert.equal(res.frames[1].registration.residualMaxMm, 0);
  assert.equal(res.frames[0].floorMatch.primaryFloorKey, '2F');
  assert.equal(res.frames[0].floorMatch.matchMethod, 'explicit_title');
  assert.equal(res.frames[1].floorMatch.primaryFloorKey, '3F');
  assert.equal(res.frames[1].floorMatch.matchMethod, 'spot_elevation');

  const f2 = res.floorFusions['2F'];
  const f3 = res.floorFusions['3F'];
  assert.equal(f2.beamCount, 5);
  assert.equal(f2.emittedOperationCount, 5);
  assert.equal(f2.slabInfo.defaultThicknessMm, 120);
  assert.equal(f3.beamCount, 5);
  validateOperations([...f2.operations, ...f3.operations]);

  // Verify interior depressed beam (-0.100) got Z = 4000 - 100 = 3900 while regular beams got Z = 3950
  const depressedBeam = f2.operations.find(o => o.symbolId === 602);
  assert.ok(depressedBeam);
  assert.equal(depressedBeam.start.zMm, 3900);
  assert.equal(depressedBeam.start.xMm, 6000);
  const girder = f2.operations.find(o => o.symbolId === 601);
  assert.equal(girder.start.zMm, 3950);
});

test('stair detail solver merges split TArch captions, aligns via _AXISO, extracts dog-leg flights/landings, and emits validated create_stair + shaft opening', async () => {
  const ox = -200000, oy = -50000;
  const stairPrims = [
    // Split baseline caption tokens (TArch pattern): "楼梯" "LT1" "标高" "0.000" "平面详图"
    { t: 'TEXT', l: 'PUB_TEXT', v: '楼梯', p: [ox + 1000, oy - 2000], ht: 260, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: 'LT1', p: [ox + 1700, oy - 2000], ht: 260, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: '标高', p: [ox + 2450, oy - 2000], ht: 260, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: '0.000', p: [ox + 3150, oy - 2000], ht: 260, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: '平面详图', p: [ox + 4050, oy - 2000], ht: 260, r: 0 },
    // _AXISO grid bubbles placing stair relative to Grids 1 (x=0), 2 (x=6000), A (y=0), B (y=4000)
    { t: 'INSERT', l: '_A02-轴线-轴号标注', b: '_AXISO', p: [ox, oy - 1200], a: [{ tag: 'A', val: '1' }] },
    { t: 'INSERT', l: '_A02-轴线-轴号标注', b: '_AXISO', p: [ox + 6000, oy - 1200], a: [{ tag: 'A', val: '2' }] },
    { t: 'INSERT', l: '_A02-轴线-轴号标注', b: '_AXISO', p: [ox - 1200, oy], a: [{ tag: 'A', val: 'A' }] },
    { t: 'INSERT', l: '_A02-轴线-轴号标注', b: '_AXISO', p: [ox - 1200, oy + 4000], a: [{ tag: 'A', val: 'B' }] },
    // Flight 1 (south run, Y=400..1800 -> width 1400mm, 12 tread lines along X=1000..4080 @ 280mm)
    ...Array.from({ length: 12 }, (_, i) => ({
      t: 'LINE', l: '_A06-楼梯栏杆', p1: [ox + 1000 + i * 280, oy + 400], p2: [ox + 1000 + i * 280, oy + 1800]
    })),
    // Flight 2 (north run, Y=2000..3400 -> width 1400mm, 12 tread lines along X=1000..4080 @ 280mm)
    ...Array.from({ length: 12 }, (_, i) => ({
      t: 'LINE', l: '_A06-楼梯栏杆', p1: [ox + 1000 + i * 280, oy + 2000], p2: [ox + 1000 + i * 280, oy + 3400]
    })),
    // Split spot elevations: 0.000(建) at bottom of Flight 1, 2.000(建) at east landing, 4.000(建) at top of Flight 2
    { t: 'TEXT', l: 'PUB_TEXT', v: '0.000', p: [ox + 400, oy + 1100], ht: 200, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: '(', p: [ox + 1020, oy + 1100], ht: 200, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: '建', p: [ox + 1120, oy + 1100], ht: 200, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: ')', p: [ox + 1320, oy + 1100], ht: 200, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: '2.000(建)', p: [ox + 4800, oy + 1900], ht: 200, r: 0 },
    { t: 'TEXT', l: 'PUB_TEXT', v: '4.000(建)', p: [ox + 400, oy + 2700], ht: 200, r: 0 }
  ];

  // Verify baseline text merger reconstructed the full title & split spot elevation
  const merged = mergeBaselineTextTokens(stairPrims);
  assert.ok(merged.some(m => /楼梯\s+LT1\s+标高\s+0\.000\s+平面详图/.test(m.text)));
  assert.ok(merged.some(m => m.text === '0.000(建)'));

  const solved = await solveStairDetails({
    primitives: stairPrims,
    referenceGrids: { vertical: { '1': 0, '2': 6000 }, horizontal: { A: 0, B: 4000 } },
    archLevels: [
      { floorKey: '1F', levelId: 101, elevationMm: 0 },
      { floorKey: '2F', levelId: 102, elevationMm: 4000 }
    ],
    extractFrameGridSystem,
    stairTypeId: 777
  });

  assert.equal(solved.summary.detectedStairFrameCount, 1);
  assert.equal(solved.summary.alignedStairFrameCount, 1);
  assert.equal(solved.summary.emittedStairCount, 1);
  assert.equal(solved.summary.emittedOpeningCount, 1);
  assert.equal(solved.stairs[0].stairId, 'LT1');
  assert.equal(solved.stairs[0].layoutKind, 'dog_leg_u_turn');
  assert.equal(solved.stairs[0].flightCount, 2);
  assert.equal(solved.stairs[0].totalRisers, 24);
  assert.equal(solved.stairs[0].treadDepthMm, 280);
  assert.equal(solved.stairs[0].landingElevationMm, 2000);
  assert.equal(solved.stairs[0].codeChecks.passed, true);
  assert.equal(solved.stairs[0].registration.residualMaxMm, 0);

  // Strict MCP validateOperations() on create_stair + create_opening (shaft)!
  validateOperations(solved.operations);
  const stairOp = solved.operations.find(o => o.operationType === 'create_stair');
  assert.equal(stairOp.landingMode, 'sketched');
  assert.equal(stairOp.runs.length, 2);
  assert.equal(stairOp.runs[0].start.zMm, 0);
  assert.equal(stairOp.runs[1].start.zMm, 2000);
  // Flight 1 ascends +X (1000 -> 4080), Flight 2 ascends -X (4080 -> 1000)
  assert.ok(stairOp.runs[0].end.xMm > stairOp.runs[0].start.xMm);
  assert.ok(stairOp.runs[1].end.xMm < stairOp.runs[1].start.xMm);
  const openOp = solved.operations.find(o => o.operationType === 'create_opening');
  assert.equal(openOp.openingKind, 'shaft');
  assert.equal(openOp.boundary.length, 4);
});

test('schedule sill extractor parses expanded sill columns (+0.900, 1.05m) and embedded notes remarks (窗台高900mm, 离地1.2m)', async () => {
  const sem = await extractCadSemantics({
    primitives: [
      // Table 1: explicit 窗台标高 column with "+0.900" & "1.05m"
      { t: 'TEXT', l: 'T', v: '编号', p: [0, 5000] },
      { t: 'TEXT', l: 'T', v: '洞口尺寸', p: [2000, 5000] },
      { t: 'TEXT', l: 'T', v: '窗台标高', p: [4000, 5000] },
      { t: 'TEXT', l: 'T', v: '总数', p: [5500, 5000] },
      { t: 'TEXT', l: 'T', v: 'C1518', p: [0, 4400] },
      { t: 'TEXT', l: 'T', v: '1500X1800', p: [2000, 4400] },
      { t: 'TEXT', l: 'T', v: '+0.900', p: [4000, 4400] },
      { t: 'TEXT', l: 'T', v: '6', p: [5500, 4400] },
      { t: 'TEXT', l: 'T', v: 'C1815', p: [0, 3800] },
      { t: 'TEXT', l: 'T', v: '1800X1500', p: [2000, 3800] },
      { t: 'TEXT', l: 'T', v: '1.05m', p: [4000, 3800] },
      { t: 'TEXT', l: 'T', v: '4', p: [5500, 3800] },
      // Table 2: NO sill column, sill embedded in 备注 column
      { t: 'TEXT', l: 'T', v: '门窗编号', p: [0, 1000] },
      { t: 'TEXT', l: 'T', v: '洞口尺寸', p: [2000, 1000] },
      { t: 'TEXT', l: 'T', v: '备注', p: [5000, 1000] },
      { t: 'TEXT', l: 'T', v: '总计', p: [3500, 1000] },
      { t: 'TEXT', l: 'T', v: 'GC1209', p: [0, 400] },
      { t: 'TEXT', l: 'T', v: '1200X900', p: [2000, 400] },
      { t: 'TEXT', l: 'T', v: '3', p: [3500, 400] },
      { t: 'TEXT', l: 'T', v: '高窗，离地高度1.8m', p: [5000, 400] },
      { t: 'TEXT', l: 'T', v: 'C2421', p: [0, -200] },
      { t: 'TEXT', l: 'T', v: '2400X2100', p: [2000, -200] },
      { t: 'TEXT', l: 'T', v: '2', p: [3500, -200] },
      { t: 'TEXT', l: 'T', v: '窗台高900mm，安全玻璃', p: [5000, -200] }
    ]
  });
  const byCode = new Map(sem.openings.inventory.map(x => [x.code, x]));
  assert.equal(byCode.get('C1518')?.sillHeightMm, 900);
  assert.equal(byCode.get('C1815')?.sillHeightMm, 1050);
  assert.equal(byCode.get('GC1209')?.sillHeightMm, 1800);
  assert.equal(byCode.get('C2421')?.sillHeightMm, 900);
});

test('orchestrateMultiStoryCad fuses Arch + Struct + Stair disciplines into single validated multi-story plan', async () => {
  // Minimal 1F Arch plan at (0, 0) + Struct 1F beam plan at (100000, 0) + Stair LT1 detail at (-100000, 0)
  const wallPair = (x1, y1, x2, y2) => {
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
    const nx = -dy / len * 100, ny = dx / len * 100;
    return [
      { t: 'LINE', l: 'WALL', p1: [x1 + nx, y1 + ny], p2: [x2 + nx, y2 + ny] },
      { t: 'LINE', l: 'WALL', p1: [x1 - nx, y1 - ny], p2: [x2 - nx, y2 - ny] }
    ];
  };
  const archPrims = [
    { t: 'TEXT', l: 'TITLE', v: '一层平面图', p: [5000, -3500], ht: 600 },
    { t: 'INSERT', l: 'AXIS', b: '_AXISO', p: [0, -1500], a: [{ tag: 'A', val: '1' }] },
    { t: 'INSERT', l: 'AXIS', b: '_AXISO', p: [10000, -1500], a: [{ tag: 'A', val: '2' }] },
    { t: 'INSERT', l: 'AXIS', b: '_AXISO', p: [-1500, 0], a: [{ tag: 'A', val: 'A' }] },
    { t: 'INSERT', l: 'AXIS', b: '_AXISO', p: [-1500, 8000], a: [{ tag: 'A', val: 'B' }] },
    ...wallPair(0, 0, 10000, 0),
    ...wallPair(10000, 0, 10000, 8000),
    ...wallPair(10000, 8000, 0, 8000),
    ...wallPair(0, 8000, 0, 0)
  ];
  const sx = 100000;
  const structPrims = [
    { t: 'INSERT', l: '0', b: 'PMSheet_A1', p: [sx - 4000, -5000], s: [40, 40], a: [{ tag: '图名', val: '一层梁平法施工图' }] },
    { t: 'LINE', l: 'AXIS', p1: [sx, -1000], p2: [sx, 9000] },
    { t: 'LINE', l: 'AXIS', p1: [sx + 10000, -1000], p2: [sx + 10000, 9000] },
    { t: 'LINE', l: 'AXIS', p1: [sx - 1000, 0], p2: [sx + 11000, 0] },
    { t: 'LINE', l: 'AXIS', p1: [sx - 1000, 8000], p2: [sx + 11000, 8000] },
    { t: 'CIRCLE', l: 'DIM', p: [sx, -1800], r: 250 }, { t: 'TEXT', l: 'DIM', v: '1', p: [sx, -1800] },
    { t: 'CIRCLE', l: 'DIM', p: [sx + 10000, -1800], r: 250 }, { t: 'TEXT', l: 'DIM', v: '2', p: [sx + 10000, -1800] },
    { t: 'CIRCLE', l: 'DIM', p: [sx - 1800, 0], r: 250 }, { t: 'TEXT', l: 'DIM', v: 'A', p: [sx - 1800, 0] },
    { t: 'CIRCLE', l: 'DIM', p: [sx - 1800, 8000], r: 250 }, { t: 'TEXT', l: 'DIM', v: 'B', p: [sx - 1800, 8000] },
    // 10 double-line beam edges (5 beams -> 10 BEAM lines + 4 AXIS + 4 COLU = 18 primitives >= 15 threshold)
    ...[0, 2000, 4000, 6000, 8000].flatMap(by => [
      { t: 'LINE', l: 'BEAM', p1: [sx, by - 150], p2: [sx + 10000, by - 150] },
      { t: 'LINE', l: 'BEAM', p1: [sx, by + 150], p2: [sx + 10000, by + 150] }
    ]),
    ...[[sx, 0], [sx + 10000, 0], [sx, 8000], [sx + 10000, 8000]].map(([cx, cy]) => ({
      t: 'LWPOLYLINE', l: 'COLU', closed: true, pts: [[cx - 250, cy - 250], [cx + 250, cy - 250], [cx + 250, cy + 250], [cx - 250, cy + 250]]
    })),
    { t: 'TEXT', l: '截面', v: 'KL1(1) 300×600', p: [sx + 5000, -350] },
    { t: 'TEXT', l: 'THIN', v: 'h=120', p: [sx + 5000, 1000] }
  ];
  const tx = -100000;
  const stairPrims = [
    { t: 'TEXT', l: 'PUB_TEXT', v: '楼梯 LT1 一层平面详图', p: [tx + 3000, -2000], ht: 260, r: 0 },
    { t: 'INSERT', l: 'AXIS', b: '_AXISO', p: [tx, -1200], a: [{ tag: 'A', val: '1' }] },
    { t: 'INSERT', l: 'AXIS', b: '_AXISO', p: [tx + 10000, -1200], a: [{ tag: 'A', val: '2' }] },
    { t: 'INSERT', l: 'AXIS', b: '_AXISO', p: [tx - 1200, 0], a: [{ tag: 'A', val: 'A' }] },
    { t: 'INSERT', l: 'AXIS', b: '_AXISO', p: [tx - 1200, 8000], a: [{ tag: 'A', val: 'B' }] },
    ...Array.from({ length: 14 }, (_, i) => ({
      t: 'LINE', l: '_A06-楼梯栏杆', p1: [tx + 1000 + i * 280, 1000], p2: [tx + 1000 + i * 280, 2400]
    })),
    { t: 'TEXT', l: 'PUB_TEXT', v: '上', p: [tx + 800, 1700], ht: 200, r: 0 }
  ];

  const orch = await orchestrateMultiStoryCad({
    primitives: archPrims,
    structPrimitives: structPrims,
    stairPrimitives: stairPrims,
    archLevels: [
      { floorKey: '1F', levelId: 311, elevationMm: 0 },
      { floorKey: '2F', levelId: 312, elevationMm: 4000 }
    ],
    beamSymbolMap: { '300x600': 601 },
    defaultBeamSymbolId: 601,
    stairTypeId: 777,
    solverDefaults: {
      wallLayers: ['WALL'],
      wallThicknessRules: [{ cadWidthMm: 200, toleranceMm: 10, wallTypeId: 398 }],
      heightMm: 4000
    },
    floorConfigs: { '1F': { levelId: 311, levelElevationMm: 0 } }
  });

  assert.equal(orch.summary.structuralAlignedFrameCount, 1);
  assert.equal(orch.summary.structuralFusedFloorCount, 1);
  assert.equal(orch.summary.structuralBeamsEmitted, 5);
  assert.equal(orch.summary.stairFramesAligned, 1);
  assert.equal(orch.summary.stairsEmitted, 1);
  assert.equal(orch.summary.stairOpeningsEmitted, 1);

  const f1Ops = orch.floors[0].stagedBatches.flatMap(b => b.operations);
  assert.ok(f1Ops.some(o => o.operationType === 'create_wall'));
  assert.equal(f1Ops.filter(o => o.operationType === 'create_structural_beam').length, 5);
  validateOperations(f1Ops);

  const stOps = orch.stairReport.stagedBatches.flatMap(b => b.operations);
  assert.equal(stOps.filter(o => o.operationType === 'create_stair').length, 1);
  assert.equal(stOps.filter(o => o.operationType === 'create_opening').length, 1);
  validateOperations(stOps);
});
