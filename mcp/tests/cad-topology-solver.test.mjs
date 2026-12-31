import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeConnectivity, classifyWallAxisIntersection, healWallGeometryGapsAndColumnBoxes, solveCadTopology, summarizeRailingCurbs, unsupportedRailingPaths} from '../cad-topology-solver.mjs';
import {validateOperations} from '../workflows.mjs';

const thickness = 200;
const width = 1000;
const wallLayer = 'WALL';
const glassLayer = 'GLAZING';
const symbolLayer = 'OPENING-SYMBOL';
const annotationLayer = 'ANNOTATION';
const [levelId, wallTypeId, doorSymbolId, doubleDoorSymbolId, windowSymbolId, curtainWallTypeId, entranceWallTypeId] =
  Array.from({length: 7}, (_, index) => index + 1);
const line = (l, p1, p2) => ({t: 'LINE', l, p1, p2});
const faces = (from, to, l = wallLayer) => [
  ...[-thickness / 2, thickness / 2].map(side => line(l, [from, side], [to, side])),
  ...[from, to].map(end => line(l, [end, -thickness / 2], [end, thickness / 2]))
];
const label = (v, p) => ({t: 'TEXT', l: annotationLayer, v, p});
const insert = (b, p, s, code) => ({t: 'INSERT', l: symbolLayer, b, p, s: [s, thickness],
  a: code ? [{tag: 'COMMENT', val: 'opening reference'}, {tag: 'MARK', val: code}] : []});
const solve = (primitives, options) => solveCadTopology({
  primitives, wallLayers: [wallLayer], curtainWallLayers: [glassLayer], doorLayers: [symbolLayer],
  windowLayers: [symbolLayer], wallThicknessRules: [{cadWidthMm: thickness, wallTypeId}],
  levelId, heightMm: width * 4, doorSymbolId, doubleDoorSymbolId, windowSymbolId, ...options
});

test('cross-layer numbering restores a door between two wall jambs without a block', async () => {
  const code = 'M1021';
  const walls = [...faces(-3 * width, -width / 2), ...faces(width / 2, 3 * width)];
  const solved = await solve([...walls, label(code, [width / 6, width / 3])], {bridgeMode: 'evidence_only'});
  const door = solved.operations.find(op => op.mark === code);
  assert.ok(door);
  assert.deepEqual([door.xMm, door.yMm], [0, 0]);
  assert.equal(solved.summary.placedOpeningCountsByCode[code], 1);
  assert.equal(solved.summary.openingPerpendicularWallCollisionCount, 0);
  validateOperations(solved.operations);
  assert.equal((await solve(walls, {bridgeMode: 'evidence_only'})).summary.placedOpeningCount, 0);

  const ambiguous = await solve([...walls, label(code, [0, width / 4]), label('M1022', [0, -width / 4])]);
  assert.equal(ambiguous.summary.placedOpeningCount, 0);
  assert.equal(ambiguous.summary.openingMappingIssueCount, 1);
});

test('quarter-circle swing matches the wall break and ignores the open leaf orientation', async () => {
  const wallLength = 3 * width;
  const arc = {t: 'ARC', l: symbolLayer, p: [-width / 2, 0], r: width, a1: 0, a2: Math.PI / 2};
  const solved = await solve([...faces(-wallLength, -width / 2), ...faces(width / 2, wallLength), arc]);
  const door = solved.operations.find(op => op.operationType === 'create_family_instance');
  assert.ok(door);
  assert.deepEqual([door.symbolId, door.xMm, door.yMm], [doorSymbolId, 0, 0]);
  assert.equal(solved.summary.placedOpeningCount, 1);
  assert.equal(solved.summary.openingPerpendicularWallCollisionCount, 0);
  validateOperations(solved.operations);
});

test('an assembled door-window unit retains its drawn door and two side lights', async () => {
  const code = 'MLC2826';
  const leaf = width * 1.6;
  const side = width * 0.6;
  const half = leaf / 2 + side;
  const shift = leaf / 2 + side / 2;
  const sillHeight = width * 0.6;
  const geometry = [
    ...faces(-3 * width, -half), ...faces(half, 3 * width),
    insert('DOOR', [0, 0], leaf, code),
    insert('WINDOW', [-shift, 0], side),
    insert('WINDOW', [shift, 0], side)
  ];
  const solved = await solve(geometry, {decomposeDoorWindowCombos: true, openingSillMap: {[code]: sillHeight}});
  const parts = solved.operations.filter(op => op.operationType === 'create_family_instance');
  assert.deepEqual(parts.map(op => [op.mark, op.symbolId, op.xMm, op.zMm]), [
    [`${code}-D`, doubleDoorSymbolId, 0, 0],
    [`${code}-W`, windowSymbolId, -shift, sillHeight],
    [`${code}-W2`, windowSymbolId, shift, sillHeight]
  ]);
  assert.equal(solved.summary.placedOpeningCount, 1);
  assert.equal(solved.summary.comboDecomposedCount, 1);
  assert.equal(new Set(parts.map(op => op.hostElementId)).size, 1);
  validateOperations(solved.operations);

  const assembledSymbol = entranceWallTypeId + 1;
  const mapped = await solve(geometry, {decomposeDoorWindowCombos: true, doorSymbolMap: {[code]: assembledSymbol}});
  assert.deepEqual(mapped.operations.filter(op => op.operationType === 'create_family_instance').map(op => op.symbolId), [assembledSymbol]);
});

test('a documented curtain entrance has a dedicated host and leaves two adjacent glazed spans', async () => {
  const length = 3 * width;
  const code = 'M1021';
  const geometry = [
    line(glassLayer, [-length, 0], [length, 0]),
    insert('DOOR', [0, 0], width, code),
    ...faces(-length, length).map(primitive => ({
      ...primitive, p1: [primitive.p1[0], primitive.p1[1] + length], p2: [primitive.p2[0], primitive.p2[1] + length]
    }))
  ];
  const solved = await solve(geometry, {curtainWallTypeId, curtainEntranceHostWallTypeId: entranceWallTypeId});
  const door = solved.operations.find(op => op.mark === code);
  const host = solved.operations.find(op => `@${op.id}` === door?.hostElementId);
  assert.equal(host?.wallTypeId, entranceWallTypeId);
  assert.equal(host.end.xMm - host.start.xMm, width);
  assert.equal(solved.summary.curtainEntranceCount, 1);
  assert.equal(solved.summary.placedExteriorDoorCount, 1);
  assert.equal(solved.summary.openingPerpendicularWallCollisionCount, 0);
  const curtain = solved.operations.filter(op => op.operationType === 'create_wall' && op.wallTypeId === curtainWallTypeId);
  assert.deepEqual(curtain.map(op => [op.start.xMm, op.end.xMm]), [[-length, -width / 2], [width / 2, length]]);
  validateOperations(solved.operations);
  const blocked = await solve(geometry, {curtainWallTypeId});
  assert.equal(blocked.summary.placedOpeningCount, 0);
});

test('curtain fragments merge across small gaps and preserve separate runs and returns', async () => {
  const gap = thickness / 4;
  const start = width;
  const seam = 2 * width;
  const end = 4 * width;
  const far = end + 3 * thickness;
  const parallel = thickness + gap;
  const geometry = [
    line(glassLayer, [seam, 0], [start, 0]),
    line(glassLayer, [seam + gap, 0], [end, 0]),
    line(glassLayer, [end, 0], [end, -width]),
    line(glassLayer, [far, 0], [far + width, 0]),
    line(glassLayer, [start, parallel], [seam, parallel])
  ];
  const horizontalSpans = solved => solved.operations.filter(op => op.wallTypeId === curtainWallTypeId &&
    op.start.yMm === 0 && op.end.yMm === 0).map(op => [op.start.xMm, op.end.xMm]);
  const merged = await solve(geometry, { curtainWallTypeId });
  assert.deepEqual(horizontalSpans(merged), [[start, end], [far, far + width]]);
  assert.equal(merged.summary.emittedCurtainWallCount, 4);
  assert.ok(merged.operations.some(op => op.wallTypeId === curtainWallTypeId &&
    op.start.xMm === end && op.end.xMm === end && op.start.yMm === -width));
  const protectedSeam = await solve(geometry, { curtainWallTypeId, noBridgeZones: [{
    min: { xMm: seam, yMm: -gap }, max: { xMm: seam + gap, yMm: gap }
  }] });
  assert.deepEqual(horizontalSpans(protectedSeam), [[start, seam], [seam + gap, end], [far, far + width]]);
  validateOperations(merged.operations);
});

test('a merged curtain run still leaves the full opening for a documented embedded entrance', async () => {
  const length = 3 * width;
  const seam = thickness / 4;
  const code = 'M1021';
  const solved = await solve([
    line(glassLayer, [-length, 0], [-seam, 0]),
    line(glassLayer, [seam, 0], [length, 0]),
    insert('DOOR', [0, 0], width, code)
  ], { curtainWallTypeId, curtainEntranceHostWallTypeId: entranceWallTypeId });
  const glazed = solved.operations.filter(op => op.wallTypeId === curtainWallTypeId);
  assert.deepEqual(glazed.map(op => [op.start.xMm, op.end.xMm]), [[-length, -width / 2], [width / 2, length]]);
  const placement = solved.operations.find(op => op.mark === code);
  const host = solved.operations.find(op => `@${op.id}` === placement?.hostElementId);
  assert.equal(host?.wallTypeId, entranceWallTypeId);
  assert.equal(solved.summary.placedOpeningCount, 1);
  validateOperations(solved.operations);
});

test('solid walls yield the overlapping interval and retain the original door and window apertures', async () => {
  const extent = 7 * width;
  const curtainStart = -5 * width;
  const curtainEnd = 5 * width;
  const doorCode = 'M1021', windowCode = 'C1012';
  const stations = new Map([[doorCode, -2 * width], [windowCode, 2 * width]]);
  const base = [
    ...faces(-extent, extent),
    insert('DOOR', [stations.get(doorCode), 0], width, doorCode),
    insert('WINDOW', [stations.get(windowCode), 0], width, windowCode)
  ];
  const reference = await solve(base);
  const combined = await solve([...base, line(glassLayer, [curtainStart, 0], [curtainEnd, 0])], { curtainWallTypeId });
  const solid = combined.operations.filter(op => op.wallTypeId === wallTypeId);
  const curtain = combined.operations.filter(op => op.wallTypeId === curtainWallTypeId);
  const packed = [...solid, ...curtain].sort((a, b) => a.start.xMm - b.start.xMm);
  assert.equal(solid.length, 4);
  assert.equal(curtain.length, 3);
  assert.equal(packed[0].start.xMm, -extent);
  assert.equal(packed.at(-1).end.xMm, extent);
  for (const [index, wall] of packed.entries()) {
    if (index > 0) assert.equal(packed[index - 1].end.xMm, wall.start.xMm);
  }
  for (const placement of combined.operations.filter(op => op.operationType === 'create_family_instance')) {
    const previous = reference.operations.find(op => op.mark === placement.mark);
    const host = solid.find(op => `@${op.id}` === placement.hostElementId);
    assert.ok(host);
    assert.deepEqual([placement.xMm, placement.yMm, placement.zMm, placement.symbolId],
      [stations.get(placement.mark), previous.yMm, previous.zMm, previous.symbolId]);
    assert.ok(host.start.xMm <= placement.xMm - width / 2 && host.end.xMm >= placement.xMm + width / 2);
  }
  assert.equal(combined.summary.placedOpeningCount, 2);
  assert.equal(combined.summary.curtainSolidWallOverlapCount, 0);
  assert.equal(combined.summary.curtainSolidWallTrimmedCount, 1);
  validateOperations(combined.operations);
});

test('typed windows use their separate sill heights above the placement level', async () => {
  const variants = [
    ['C1012', 'window', 600, 'windowSymbolId'],
    ['PC1012', 'casement_window', 900, 'casementWindowSymbolId'],
    ['GDC1012', 'fixed_window', 1200, 'fixedWindowSymbolId'],
    ['FCY1012', 'fire_window', 1500, 'fireWindowSymbolId']
  ];
  const levelElevationMm = 4 * width;
  const openingSillMap = Object.fromEntries(variants.map(([code, , height]) => [code, height]));
  const options = Object.fromEntries(variants.map(([, , , key], index) => [key, windowSymbolId + index]));
  const solved = await solve([
    ...faces(0, (variants.length + 1) * 2 * width),
    ...variants.map(([code], index) => insert('WINDOW', [2 * (index + 1) * width, 0], width, code))
  ], {...options, openingSillMap, levelElevationMm});
  const placed = solved.operations.filter(op => op.operationType === 'create_family_instance');
  assert.deepEqual(placed.map(op => [op.mark, op.zMm, op.symbolId]),
    variants.map(([code, , height, key]) => [code, levelElevationMm + height, options[key]]));
  assert.deepEqual(solved.summary.placedOpeningCountsByCategory,
    Object.fromEntries(variants.map(([, category]) => [category, 1])));
  validateOperations(solved.operations);
});

test('unsupportedRailingPaths keeps exposed perimeter and void railings while rejecting interior noise and covered seams', () => {
  const slab = {
    operationType: 'create_floor', levelId,
    boundary: [{xMm: 0, yMm: 0, zMm: 0}, {xMm: 10000, yMm: 0, zMm: 0}, {xMm: 10000, yMm: 8000, zMm: 0}, {xMm: 0, yMm: 8000, zMm: 0}],
    innerLoops: [[{xMm: 3000, yMm: 3000, zMm: 0}, {xMm: 5000, yMm: 3000, zMm: 0}, {xMm: 5000, yMm: 5000, zMm: 0}, {xMm: 3000, yMm: 5000, zMm: 0}]]
  };
  const adjacentSlab = {
    operationType: 'create_floor', levelId,
    boundary: [{xMm: 10000, yMm: 0, zMm: 0}, {xMm: 16000, yMm: 0, zMm: 0}, {xMm: 16000, yMm: 8000, zMm: 0}, {xMm: 10000, yMm: 8000, zMm: 0}]
  };
  const perimeterRail = [{xMm: 500, yMm: 200}, {xMm: 4500, yMm: 200}];
  const voidEdgeRail = [{xMm: 3000, yMm: 2900}, {xMm: 5000, yMm: 2900}];
  const interiorNoise = [{xMm: 7000, yMm: 4000}, {xMm: 8200, yMm: 4000}];
  const coveredSeamRail = [{xMm: 10000, yMm: 1000}, {xMm: 10000, yMm: 4000}];
  const rejected = unsupportedRailingPaths([perimeterRail, voidEdgeRail, interiorNoise, coveredSeamRail], [slab, adjacentSlab], []);
  assert.equal(rejected.has(perimeterRail), false);
  assert.equal(rejected.has(voidEdgeRail), false);
  assert.equal(rejected.has(interiorNoise), true);
  assert.equal(rejected.has(coveredSeamRail), true);
});

test('summarizeRailingCurbs verifies exact railing-to-curb top elevation alignment and flags mismatches', async () => {
  const railingLayer = 'RAILING';
  const railingTypeId = 11;
  const curbWallTypeId = 12;
  const curbHeightMm = 200;
  const solved = await solve([
    line(railingLayer, [0, 0], [3000, 0])
  ], {
    railingLayers: [railingLayer], railingTypeId,
    railingCurbWallTypeId: curbWallTypeId, railingCurbHeightMm: curbHeightMm, railingCurbThicknessMm: 150
  });
  const stats = summarizeRailingCurbs(solved.operations);
  assert.equal(stats.railingCurbCount, 1);
  assert.equal(stats.railingCurbPairCount, 1);
  assert.equal(stats.railingCurbMismatch, 0);
  validateOperations(solved.operations);

  const tampered = solved.operations.map(op => op.operationType === 'create_railing' ? {...op, offsetMm: 50} : op);
  assert.equal(summarizeRailingCurbs(tampered).railingCurbMismatch, 1);
});

test('healWallGeometryGapsAndColumnBoxes snaps L/T gaps and wall-column gaps, prunes column boxes, and heals floating hosted walls', () => {
  const col = { cx: 0, cy: 0, halfX: 400, halfY: 400 };
  const colBox = [
    { opId: 'cb1', x1: -400, y1: -400, x2: 400, y2: -400, len: 800 },
    { opId: 'cb2', x1: 400, y1: -400, x2: 400, y2: 400, len: 800 },
    { opId: 'cb3', x1: 400, y1: 400, x2: -400, y2: 400, len: 800 },
    { opId: 'cb4', x1: -400, y1: 400, x2: -400, y2: -400, len: 800 }
  ];
  const wallToCol = { opId: 'w_col', x1: 600, y1: 0, x2: 4000, y2: 0, len: 3400 };
  const wallT = { opId: 'w_t', x1: 4000, y1: 200, x2: 4000, y2: 3000, len: 2800 };
  const floatingHosted = { opId: 'w_host', x1: 4450, y1: 1500, x2: 7000, y2: 1500, len: 2550 };
  const res = healWallGeometryGapsAndColumnBoxes(
    [...colBox, wallToCol, wallT, floatingHosted],
    [col],
    [{ hostWallId: 'w_host' }]
  );
  assert.equal(res.stats.prunedColumnBoxWallCount, 4);
  assert.equal(res.stats.snappedWallColumnEndpointCount, 1);
  assert.equal(res.stats.snappedWallEndpointCount, 2);
  assert.equal(res.stats.healedFloatingHostedWallCount, 1);
  const wCol = res.walls.find(w => w.opId === 'w_col');
  const wT = res.walls.find(w => w.opId === 'w_t');
  const wHost = res.walls.find(w => w.opId === 'w_host');
  assert.equal(wCol.x1, 400);
  assert.equal(wCol.disallowJoinStart, true);
  assert.equal(wT.y1, 0);
  assert.equal(wT.disallowJoinStart, true);
  assert.equal(wHost.x1, 4000);
  assert.equal(wHost.disallowJoinStart, true);
});

test('close parallel wall disallowJoin applies symmetrically to both walls regardless of order, and malformed regex layers fall back safely', async () => {
  const mkPair = (y, layer = '/WALL[1/') => [
    { t: 'LINE', l: layer, p1: [0, y - 50], p2: [3000, y - 50] },
    { t: 'LINE', l: layer, p1: [0, y + 50], p2: [3000, y + 50] }
  ];
  for (const primitives of [[...mkPair(0), ...mkPair(160)], [...mkPair(160), ...mkPair(0)]]) {
    const solved = await solveCadTopology({
      primitives,
      wallLayers: ['/WALL[1/'],
      wallThicknessRules: [{ cadWidthMm: 100, toleranceMm: 10, wallTypeId: 1, name: 'W100' }],
      levelId: 1,
      heightMm: 3000
    });
    const wallOps = solved.operations.filter(op => op.operationType === 'create_wall');
    assert.equal(wallOps.length, 2);
    assert.ok(wallOps.every(op => op.disallowJoin === true));
    validateOperations(wallOps);
  }
});

test('finite target intersection separates short midpoint T from actual L endpoints', () => {
  for (const len of [100,200,300,900,3000]) {
    assert.equal(classifyWallAxisIntersection(len/2,len).kind,'T_ABUT');
    assert.equal(classifyWallAxisIntersection(0,len).kind,'L_MITER');
    assert.equal(classifyWallAxisIntersection(len,len).kind,'L_MITER');
    assert.equal(classifyWallAxisIntersection(-1,len).kind,'L_MITER');
    assert.equal(classifyWallAxisIntersection(len+20,len).kind,'L_MITER');
    assert.equal(classifyWallAxisIntersection(len+20,len).axisMeetingEvidence,'extension_candidate');
    assert.equal(classifyWallAxisIntersection(len/2,len).axisMeetingEvidence,'finite_interior');
  }
  assert.equal(classifyWallAxisIntersection(NaN,200),null);
});
test('offset end contacts are machine-readable room topology review hints, not joins or native proof', () => {
  const w=(opId,x1,y1,x2,y2,thicknessMm,extra={})=>({opId,x1,y1,x2,y2,thicknessMm,len:Math.hypot(x2-x1,y2-y1),paired:true,...extra});
  const a=w('a',1000,50,1250,50,100,{disallowJoinStart:true,handles:['A']});
  const b=w('b',0,0,1000,0,200,{handles:['B']});
  const original=JSON.stringify([a,b]);
  const r=analyzeConnectivity([a,b],[]);
  const q=r.roomTopologyRisks.find(x=>x.wallId==='a'&&x.endpoint==='start');
  assert.ok(q);
  assert.equal(q.code,'room_topology_face_contact_axis_disconnected');
  assert.equal(q.axisDistanceMm,50);
  assert.equal(q.projectedContactLengthMm,100);
  assert.equal(q.evidenceStatus,'candidate_projected_orthogonal_face');
  assert.equal(q.nativeFaceContactProven,false);
  assert.equal(q.requiresNativeRoomReview,true);
  assert.equal(q.joinDisallowed,true);
  assert.deepEqual(q.cadHandles,['A','B']);
  assert.equal(JSON.stringify([a,b]),original);
  // Perpendicular corner, actual physical edge contact and disconnected location lines.
  const c=w('c',1250,50,1250,600,100);
  const d=w('d',1000,0,1200,0,100);
  assert.equal(analyzeConnectivity([c,d],[]).roomTopologyRisks.length,0); // corner-only point
  const t=w('true-face',500,100,500,650,100);
  assert.equal(analyzeConnectivity([t,b],[]).roomTopologyRisks.find(x=>x.wallId==='true-face').projectedContactLengthMm,100);
  const e=w('e',1000,50,1250,50,100,{centerlineFallback:true});
  assert.equal(analyzeConnectivity([e,b],[]).roomTopologyRisks.find(x=>x.wallId==='e').evidenceStatus,'unknown_inferred_wall_width');
  assert.equal(analyzeConnectivity([a,b],[],{locationLine:'FinishFaceExterior'}).roomTopologyRisks.find(x=>x.wallId==='a').evidenceStatus,'unknown_nonorthogonal_or_location_line');
  const sameAxis=w('axis',1000,0,1250,0,100);
  assert.equal(analyzeConnectivity([sameAxis,b],[]).roomTopologyRisks.length,0);
  const lining=w('lining',0,150,1000,150,100);
  assert.equal(analyzeConnectivity([lining,b],[]).roomTopologyRisks.length,0);
  const doorGap=w('real-door',1800,0,2300,0,100);
  assert.equal(analyzeConnectivity([doorGap,b],[]).roomTopologyRisks.length,0);
});

test('solver preserves accepted wall geometry and IR carries endpoint risk; only reviewed room scope is held',async()=>{
  const L=(p1,p2)=>line(wallLayer,p1,p2);
  const input={primitives:[L([0,-100],[1000,-100]),L([0,100],[1000,100]),
    L([1000,0],[1650,0]),L([1000,100],[1650,100])],wallLayers:[wallLayer],
    wallThicknessRules:[{cadWidthMm:100,wallTypeId:1},{cadWidthMm:200,wallTypeId:2}],
    levelId:1,heightMm:3000,bridgeMode:'evidence_only',healWallGapsAndColumnBoxes:false};
  const result=await solveCadTopology(input);
  const walls=result.operations.filter(o=>o.operationType==='create_wall');
  assert.equal(walls.length,2);
  assert.deepEqual(walls.map(w=>[w.start,w.end]),[
    [{xMm:0,yMm:0},{xMm:1000,yMm:0}],[{xMm:1000,yMm:50},{xMm:1650,yMm:50}]]);
  assert.ok(walls[0].disallowJoinEnd&&walls[1].disallowJoinStart);
  assert.equal(result.topologyIR.summary.acceptedCount,2);
  assert.equal(result.topologyIR.summary.roomTopologyReviewRequired,true);
  assert.equal(result.summary.roomTopologyRiskCount,2);
  assert.equal(result.topologyIR.reviewQueue.filter(x=>x.kind==='room_topology_face_contact_axis_disconnected').length,2);
  const scoped=await solveCadTopology({...input,roomLabels:[
    {name:'Reviewed room',xMm:500,yMm:500,boundaryWallIds:walls.map(x=>x.id)},
    {name:'Unscoped label',xMm:5000,yMm:5000}]});
  assert.deepEqual(scoped.operations.filter(o=>o.operationType==='create_wall'),walls);
  assert.equal(scoped.operations.filter(o=>o.operationType==='create_room').length,1);
  assert.equal(scoped.operations.find(o=>o.operationType==='create_room').name,'Unscoped label');
  assert.equal(scoped.roomPlacementIssues[0].reason,'room_topology_face_contact_axis_disconnected');
});
