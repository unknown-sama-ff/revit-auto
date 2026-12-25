import test from 'node:test';
import assert from 'node:assert/strict';
import { alignAndSolveStructuralCad, matchStructuralFrameToFloors, classifySteelMemberCode, parseStructuralBeamCallout, parseStructuralColumnCallout, deduplicateBeams, extractStructuralBeams, extractStructuralColumns, snapBeamEndpoints } from '../cad-structural-solver.mjs';
import { validateOperations } from '../workflows.mjs';

function beam(start, end, layer = 'BEAM') {
  const dx = end[0] - start[0], dy = end[1] - start[1];
  const length = Math.hypot(dx, dy);
  return [-120, 120].map(offset => {
    const shift = ([x, y]) => [x - dy / length * offset, y + dx / length * offset];
    return { t: 'LINE', l: layer, p1: shift(start), p2: shift(end) };
  });
}

function column(x, y, size = 600) {
  const half = size / 2;
  return {
    t: 'LWPOLYLINE', l: 'COLU', closed: true,
    pts: [[x - half, y - half], [x + half, y - half], [x + half, y + half], [x - half, y + half]]
  };
}

function framingSheet(title, primitives, offset = 0) {
  const grids = [];
  for (let i = 0; i < 8; i++) {
    const c = i * 1500;
    grids.push({ t: 'LINE', l: 'AXIS', p1: [c, 0], p2: [c, 10500] });
    grids.push({ t: 'LINE', l: 'AXIS', p1: [0, c], p2: [10500, c] });
  }
  const shift = ([x, y]) => [x + offset, y];
  return [...grids, ...primitives, { t: 'TEXT', l: 'TEXT', p: [4000, -2000], v: title }]
    .map(record => {
      if (record.p1) return { ...record, p1: shift(record.p1), p2: shift(record.p2) };
      if (record.pts) return { ...record, pts: record.pts.map(shift) };
      return { ...record, p: shift(record.p) };
    });
}

const groundLevel = { floorKey: '1F', levelId: 1, topLevelId: 2, elevationMm: 0 };

async function solve(primitives, overrides = {}) {
  return alignAndSolveStructuralCad({
    primitives,
    referenceGrids: { vertical: { '1': 0 }, horizontal: { A: 0 } },
    extractFrameGridSystem(records) {
      const firstGrid = records.find(record => record.l === 'AXIS');
      return { vertical: { '1': { coord: firstGrid.p1[0] } }, horizontal: { A: { coord: firstGrid.p1[1] } } };
    },
    archLevels: [groundLevel],
    defaultBeamSymbolId: 3,
    defaultColumnSymbolId: 4,
    ...overrides
  });
}

const beamOps = floor => floor.operations.filter(op => op.operationType === 'create_structural_beam');
const xy = ({ xMm, yMm }) => [xMm, yMm];

test('extends clear spans to columns and cross-beam axes across registered sheets', async () => {
  const primitives = [
    ...framingSheet('一层梁平面图', [
      ...beam([300, 0], [3700, 0]),
      ...beam([4300, 5000], [7500, 5000]),
      ...beam([7750, 5050], [10000, 5050])
    ]),
    ...framingSheet('一层梁平面图', beam([4000, 80], [4000, 3500]), 30000),
    ...framingSheet('一层柱布置图', [column(0, 110)], 60000)
  ];
  const result = await solve(primitives);
  const ops = beamOps(result.floorFusions['1F']);
  assert.equal(ops.length, 4);
  assert.deepEqual(xy(ops[0].start), [0, 110]);
  assert.equal(ops[0].end.xMm, 4000);
  assert.ok(Math.abs(ops[0].end.yMm) < 11);
  assert.deepEqual(xy(ops[1].end), [7625, 5025]);
  assert.deepEqual(ops[1].end, ops[2].start);
  assert.ok(ops.every(op => op.disallowJoin === true));
  validateOperations(ops);
  assert.deepEqual((await solve(primitives)).floorFusions, result.floorFusions);

  const unsnapped = beamOps((await solve(primitives, { beamEndpointSnapMm: 0 })).floorFusions['1F']);
  assert.deepEqual(xy(unsnapped[0].start), [300, 0]);
  assert.deepEqual(xy(unsnapped[0].end), [3700, 0]);
  assert.deepEqual(xy(unsnapped[1].end), [7500, 5000]);
  const shortReach = beamOps((await solve(primitives, { beamEndpointSnapMm: 100 })).floorFusions['1F']);
  assert.deepEqual(xy(shortReach[0].start), [300, 0]);
  assert.deepEqual(xy(shortReach[0].end), [3700, 0]);
});

test('projects off-axis columns and caps rotation and over-shortening', async () => {
  const floor = (await solve(framingSheet('一层梁平面图', [
    ...beam([300, 0], [4300, 0]),
    ...beam([300, 3000], [650, 3000]),
    ...beam([300, 6000], [600, 6000]),
    column(0, 300, 800),
    column(0, 3110),
    column(400, 6000),
    column(550, 6000)
  ]))).floorFusions['1F'];
  const [wideSupport, shortSpan, retractingSpan] = [...beamOps(floor)].sort((a, b) => a.start.yMm - b.start.yMm);
  assert.deepEqual(xy(wideSupport.start), [0, 0]);
  assert.deepEqual(xy(shortSpan.start), [0, 3000]);
  assert.deepEqual(xy(retractingSpan.start), [400, 6000]);
  assert.deepEqual(xy(retractingSpan.end), [600, 6000]);
});

test('keeps longer overlapping beams and the primary column without collapsing distinct positions or stories', async () => {
  const primitives = [
    ...framingSheet('一~二层梁平法施工图', [
      ...beam([0, 0], [4000, 0]),
      ...beam([0, 7000], [4000, 7000]),
      column(800, 3000), column(920, 3000)
    ]),
    ...framingSheet('一层梁平面图', [
      ...beam([400, 60], [4200, 60]),
      ...beam([1000, 7100], [4100, 7100]),
      { t: 'TEXT', l: 'BEAM_TEXT', p: [5200, 7100], v: '240x500 (-0.160)' },
      column(820, 3000)
    ], 30000),
    ...framingSheet('一层柱布置图', [column(770, 3000)], 60000)
  ];
  const secondLevel = { floorKey: '2F', levelId: 2, topLevelId: 5, elevationMm: 3600 };
  const result = await solve(primitives, {
    archLevels: [groundLevel, secondLevel],
    emitStructuralColumns: true,
    beamEndpointSnapMm: 0
  });
  const first = result.floorFusions['1F'], second = result.floorFusions['2F'];
  const firstBeams = beamOps(first);
  assert.equal(firstBeams.length, 3);
  assert.deepEqual(xy(firstBeams[0].start), [0, 0]);
  assert.deepEqual(xy(firstBeams[0].end), [4000, 0]);
  assert.equal(beamOps(second).length, 2);
  assert.deepEqual(first.operations.filter(op => op.point).map(op => xy(op.point)), [[770, 3000], [920, 3000]]);
  assert.deepEqual(second.operations.filter(op => op.point).map(op => xy(op.point)), [[800, 3000], [920, 3000]]);
  assert.equal(result.summary.totalBeamsEmitted, 5);
  assert.equal(result.summary.totalColumnsEmitted, 4);
  assert.deepEqual(result.frames.map(frame => frame.emitted.beamOperations), [4, 1, 0]);
  validateOperations([...first.operations, ...second.operations]);
});

test('beam dedup checks elevation even when centerlines coincide', async () => {
  const result = await solve([
    ...framingSheet('一层梁平面图', beam([0, 0], [4000, 0])),
    ...framingSheet('一层梁平面图', [
      ...beam([0, 0], [4000, 0]),
      { t: 'TEXT', l: 'BEAM_TEXT', p: [2000, 200], v: '240x500 (-0.160)' }
    ], 30000),
    ...framingSheet('一层梁平面图', [
      ...beam([0, 0], [4000, 0]),
      { t: 'TEXT', l: 'BEAM_TEXT', p: [2000, 200], v: '240x500 (-0.100)' }
    ], 60000)
  ]);
  assert.deepEqual(beamOps(result.floorFusions['1F']).map(op => op.start.zMm), [-50, -160]);
});

test('beam dedup distinguishes angular overlap and insufficient span overlap', async () => {
  const result = await solve([
    ...framingSheet('一层梁平面图', beam([0, 0], [3000, 0])),
    ...framingSheet('一层梁平面图', beam([400, -40], [2600, 40]), 30000),
    ...framingSheet('一层梁平面图', beam([1050, -35], [1950, 35]), 60000),
    ...framingSheet('一层梁平面图', beam([2250, 0], [5250, 0]), 90000)
  ], { beamEndpointSnapMm: 0 });
  const beams = beamOps(result.floorFusions['1F']);
  assert.equal(beams.length, 3);
  assert.deepEqual(beams.map(op => xy(op.start)), [[0, 0], [1050, -35], [2250, 0]]);
});

test('basement titles and foundation beam layers reach the basement level in the operation pipeline', async () => {
  const basement = { floorKey: 'B1', levelId: 2, elevationMm: -3600 };
  for (const title of ['B1梁平面图', '负一层梁平法施工图', '地下室结构平面图', '基础梁平面图', '地梁布置图']) {
    const result = await solve(framingSheet(title, [
      ...beam([0, 0], [3000, 0], '地梁'), ...beam([0, 4000], [3000, 4000], '基础梁')
    ]), { archLevels: [groundLevel, basement] });
    const floor = result.floorFusions.B1;
    assert.ok(floor, title);
    assert.equal(beamOps(floor).length, 2, title);
    assert.ok(beamOps(floor).every(op => op.levelId === basement.levelId), title);
  }
});

test('resolves basement level aliases, title elevations, and lowest fallback without changing upper-floor matches', () => {
  const levels = [
    groundLevel,
    { floorKey: '2F', elevationMm: 3600 },
    { floorKey: '负一层', elevationMm: -3600 },
    { floorKey: 'B2', elevationMm: -7200 }
  ];
  const match = frame => matchStructuralFrameToFloors(frame, levels);
  assert.equal(match({ floors: ['B1'] }).primaryFloorKey, '负一层');
  assert.equal(match({ rawTitle: '地下室梁平面图 (-3.650)' }).primaryFloorKey, '负一层');
  assert.equal(match({ rawTitle: '基础梁平面图' }).primaryFloorKey, 'B2');
  assert.equal(match({ inferredElevationMm: -3650 }).primaryFloorKey, '负一层');
  assert.deepEqual(match({ floors: ['1F', '2F'] }).floorKeys, ['1F', '2F']);
  assert.equal(match({ inferredElevationMm: 3550 }).primaryFloorKey, '2F');
});

test('structural steel roles and tapered H dimensions are preserved', () => {
  for (const [code, role] of Object.entries({ KFZ:'wind_column', GZ:'column', Z:'column', GL:'beam', GJL:'beam', WJ:'beam', LT:'purlin', QL:'girt', XG:'tie', SC:'brace', YC:'brace', ZC:'brace' })) {
    assert.equal(classifySteelMemberCode(code+'1').memberRole,role);
  }
  assert.equal(classifySteelMemberCode('WJ_HELPER').memberRole,null);
  const hit = parseStructuralBeamCallout('GJL2 H(410~690)x240x8x12');
  assert.equal(hit.memberRole,'beam');
  assert.deepEqual(hit.sectionProfile,{kind:'tapered_h',depthAmm:410,depthBmm:690,widthMm:240,webThicknessMm:8,flangeThicknessMm:12});
  assert.equal(parseStructuralColumnCallout('KFZ2 H300x240x8x12').memberRole,'wind_column');
});

test('no default-section beam for steel layers without an exact supported profile', async () => {
  const input = framingSheet('\u4e00\u5c42\u6881\u5e73\u9762\u56fe', [
    ...beam([0,0],[5000,0],'STEEL_BEAM'),
    {t:'TEXT',p:[2400,300],l:'BEAM_TEXT',v:'GJL2 H(410~690)x240x8x12'}
  ]);
  const result = await solve(input);
  assert.equal(beamOps(result.floorFusions['1F']).length,0);
  assert.ok(result.floorFusions['1F'].unmappedBeamSizes.some(label=>label.includes('410~690')));
});

test('sloped steel duplicates merge only along the common 3D axis; separate floors survive', () => {
  const mk=(id,a,b)=>({id,levelId:1,symbolId:10,start:{xMm:a[0],yMm:0,zMm:a[1]},end:{xMm:b[0],yMm:0,zMm:b[1]}});
  const a=mk('a',[0,0],[3000,300]), b=mk('b',[2500,250],[4500,450]), other=mk('other',[0,10],[3000,310]);
  const kept=deduplicateBeams([a,b,other]);
  assert.deepEqual(kept.map(x=>x.id),['a','other']);
  assert.ok(Math.abs(a.end.xMm-4500)<1e-8);
  assert.ok(Math.abs(a.end.zMm-450)<1e-8);
});

test('extractStructuralBeams rejects mismatched-width callouts instead of binding nearby column labels', () => {
  // Two horizontal BEAM lines spaced 200mm apart (y = -100, +100)
  const records = [
    { t: 'LINE', l: 'BEAM', p1: [0, -100], p2: [6000, -100] },
    { t: 'LINE', l: 'BEAM', p1: [0, 100], p2: [6000, 100] },
    // Mixed-layer column label 700x1000 sitting only 400mm away must NOT bind to a 200mm beam
    { t: 'TEXT', l: '截面', p: [2000, -400], v: '700×1000' },
  ];
  const res = extractStructuralBeams(records);
  assert.equal(res.beams.length, 1);
  assert.equal(res.beams[0].widthMm, 200);
  assert.equal(res.beams[0].depthMm, null);
  assert.equal(res.boundCalloutCount, 0);

  // When a matching-width callout exists alongside the column label, only the matching one binds
  records.push({ t: 'TEXT', l: '截面', p: [3500, 450], v: '200×600' });
  const res2 = extractStructuralBeams(records);
  assert.equal(res2.beams[0].widthMm, 200);
  assert.equal(res2.beams[0].depthMm, 600);
  assert.equal(res2.boundCalloutCount, 1);
});

test('extractStructuralColumns merges flush-edge tapered nested COLU outlines and preserves alternateSections', () => {
  const rect = (x0, y0, w, h) => ({
    t: 'LWPOLYLINE', l: 'COLU', closed: true,
    pts: [[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h]]
  });
  // Flush at left/bottom edge: 700x700 center is shifted 150mm from 700x1000 center
  const records = [rect(0, 0, 700, 700), rect(0, 0, 700, 1000), rect(0, 0, 700, 800)];
  const res = extractStructuralColumns(records);
  assert.equal(res.columns.length, 1);
  assert.equal(res.columns[0].widthMm, 700);
  assert.equal(res.columns[0].depthMm, 1000);
  assert.equal(res.columns[0].alternateSections.length, 2);
});

test('extractStructuralBeams propagates direct callouts along collinear continuous multi-span beams of matching width', () => {
  // Span 1 (0..5000) has a direct callout 400x750; Span 2 (5700..10700) is collinear across a 700mm column with same 400mm width
  // A parallel 200mm beam at y=2000 must NOT inherit 400x750
  const records = [
    { t: 'LINE', l: 'BEAM', p1: [0, -200], p2: [5000, -200] },
    { t: 'LINE', l: 'BEAM', p1: [0, 200], p2: [5000, 200] },
    { t: 'TEXT', l: '截面', p: [2500, 500], v: '400×750' },
    { t: 'LINE', l: 'BEAM', p1: [5700, -200], p2: [10700, -200] },
    { t: 'LINE', l: 'BEAM', p1: [5700, 200], p2: [10700, 200] },
    { t: 'LINE', l: 'BEAM', p1: [5700, 1900], p2: [10700, 1900] },
    { t: 'LINE', l: 'BEAM', p1: [5700, 2100], p2: [10700, 2100] },
  ];
  const res = extractStructuralBeams(records);
  assert.equal(res.beams.length, 3);
  const span1 = res.beams.find(b => b.x1 < 100);
  const span2 = res.beams.find(b => b.x1 > 5000 && Math.abs(b.y1) < 100);
  const parallel = res.beams.find(b => Math.abs(b.y1 - 2000) < 100);
  assert.equal(span1.sectionEvidenceSource, 'direct_callout');
  assert.equal(span2.sectionEvidenceSource, 'collinear_span_propagation');
  assert.equal(span2.widthMm, 400);
  assert.equal(span2.depthMm, 750);
  assert.equal(parallel.depthMm, null);
  assert.equal(res.propagatedCalloutCount, 1);
});

test('extractStructuralBeams does not propagate deep/transfer beams (h >= 1200mm) across spans', () => {
  const records = [
    { t: 'LINE', l: 'BEAM', p1: [0, -250], p2: [5000, -250] },
    { t: 'LINE', l: 'BEAM', p1: [0, 250], p2: [5000, 250] },
    { t: 'TEXT', l: '截面', p: [2500, 600], v: '500×1500' },
    { t: 'LINE', l: 'BEAM', p1: [5700, -250], p2: [10700, -250] },
    { t: 'LINE', l: 'BEAM', p1: [5700, 250], p2: [10700, 250] },
  ];
  const res = extractStructuralBeams(records);
  assert.equal(res.beams.length, 2);
  const span1 = res.beams.find(b => b.x1 < 100);
  const span2 = res.beams.find(b => b.x1 > 5000);
  assert.equal(span1.sectionEvidenceSource, 'direct_callout');
  assert.equal(span1.depthMm, 1500);
  assert.equal(span2.depthMm, null);
  assert.equal(res.propagatedCalloutCount, 0);
});

test('conflicting neighboring callouts leave the intermediate bay unresolved and out of creation plans', async () => {
  const rows = [
    ...beam([0, 1000], [3000, 1000]), ...beam([3500, 1000], [6500, 1000]), ...beam([7000, 1000], [10000, 1000]),
    { t: 'TEXT', l: '截面', p: [1000, 1300], v: '240×500' },
    { t: 'TEXT', l: '截面', p: [9000, 1300], v: '240×700' }
  ];
  for (const records of [rows, [...rows].reverse()]) {
    const result = extractStructuralBeams(records);
    const middle = result.beams.find(b => b.x1 === 3500);
    assert.equal(result.conflictingCalloutCount, 1);
    assert.equal(middle.depthMm, null);
    assert.equal(middle.sectionEvidenceSource, 'conflicting_span_callouts');
    assert.deepEqual(middle.sectionCandidates.map(c => c.depthMm), [500, 700]);
    assert.equal(result.propagatedCalloutCount, 0);
  }
  const result = await solve(framingSheet('一层梁平面图', rows));
  assert.equal(beamOps(result.floorFusions['1F']).length, 2);
  assert.ok(result.floorFusions['1F'].unmappedBeamSizes.some(s => s.includes('240x500/240x700')));
});

test('a section inherited across a support never carries a local beam elevation or code', () => {
  for (const [label, field, expected] of [
    ['KL3(2) 240x500 (-0.050)', 'topOffsetMm', -50],
    ['KL3(2) 240x500 梁顶标高4.500', 'absoluteTopElevationMm', 4500]
  ]) {
    const { beams } = extractStructuralBeams([
      ...beam([0, 0], [4000, 0]), ...beam([4500, 0], [8500, 0]),
      { t: 'TEXT', l: '截面', p: [2000, 350], v: label }
    ]);
    const [source, target] = beams.sort((a,b) => a.x1 - b.x1);
    assert.equal(source[field], expected);
    assert.equal(target.depthMm, 500);
    assert.equal(target.propagationGapMm, 500);
    assert.equal(target.topOffsetMm, null);
    assert.equal(target.absoluteTopElevationMm, null);
    assert.equal(target.code, null);
  }
});

test('single-span, sloped and steel sources cannot size the next concrete bay', () => {
  for (const label of ['KL3(1) 240x500', '240×500(斜梁)', 'H 500X240X8X12']) {
    const result = extractStructuralBeams([
      ...beam([0, 0], [4000, 0]), ...beam([4500, 0], [8500, 0]),
      { t: 'TEXT', l: '截面', p: [2000, 350], v: label }
    ]);
    assert.equal(result.beams.find(b => b.x1 === 0).depthMm, 500, label);
    assert.equal(result.beams.find(b => b.x1 === 4500).depthMm, null, label);
  }
});

test('a marked change blocks a farther eligible donor, and propagation is invariant to a translated origin', () => {
  const result = extractStructuralBeams([
    ...beam([0, 0], [3000, 0]), ...beam([3600, 0], [6600, 0]), ...beam([7200, 0], [10200, 0]),
    { t: 'TEXT', l: '截面', p: [1200, 300], v: '240x600' },
    { t: 'TEXT', l: '截面', p: [5100, 300], v: '240x1300' }
  ]);
  assert.equal(result.beams.find(b => b.x1 === 7200).depthMm, null);
  for (const x of [0, 1000000]) {
    const set = extractStructuralBeams([
      ...beam([x, 0], [x + 4000, 20]), ...beam([x + 4500, 0], [x + 8500, 0]),
      { t: 'TEXT', l: '截面', p: [x + 2000, 350], v: '240x500' }
    ]);
    assert.equal(set.propagatedCalloutCount, 1);
    assert.equal(set.beams.find(b => b.x1 === x + 4500).depthMm, 500);
  }
});

test('mixed CAD text bearings keep a nearer vertical section off the horizontal beam, preserving handles', () => {
  const lines = beam([1000, 2000], [6000, 2000]).map((line, i) => ({ ...line, h: 'E' + i }));
  const horizontal = { t: 'TEXT', h: 'AB', p: [1400,1450], l: '截面', r: 0, v: '240×600' };
  const vertical = { t: 'TEXT', h: 'CD', p: [710,1840], l: '截面', r: Math.PI / 2, v: '240×700' };
  const other = beam([900, 0], [900, 5600]);
  for (const records of [[...lines,...other,horizontal,vertical],[vertical,horizontal,...other,...lines]]) {
    const result = extractStructuralBeams(records);
    const x=result.beams.find(b => b.ux===1);
    const y=result.beams.find(b => b.uy===1);
    assert.equal(x.depthMm,600);
    assert.equal(x.callout.handle,'AB');
    assert.deepEqual(x.edgeHandles,['E0','E1']);
    assert.equal(y.depthMm,700);
    assert.equal(y.callout.handle,'CD');
    assert.equal(y.callout.rotationDeg,90);
    assert.equal(y.sectionEvidenceSource,'direct_callout');
  }
  const uniform = extractStructuralBeams([...other, { ...vertical, r:0 }]);
  assert.equal(uniform.beams[0].depthMm,700,'all-horizontal annotation convention');
});

test('scaled column INSERT converts CAD radians to Revit operation degrees once', async () => {
  const block = {t:'INSERT',h:'C1',l:'COLU',s:[500,650],r:Math.PI/2,p:[3200,3200]};
  const {columns}=extractStructuralColumns([block]);
  assert.equal(columns[0].rotationDegrees,90);
  const result=await solve(framingSheet('一层柱布置图',[block]), { emitStructuralColumns: true });
  const op=result.floorFusions['1F'].operations.find(op=>op.operationType==='create_structural_column');
  assert.equal(op.rotationDegrees,90);
});

test('a label shared by parallel beams never becomes the only donor to another bay', () => {
  const {beams}=extractStructuralBeams([
    ...beam([0,0],[3000,0]), ...beam([0,1000],[3000,1000]), ...beam([3500,0],[6500,0]),
    {t:'TEXT',p:[1500,300],v:'240x600',l:'截面'}
  ]);
  assert.equal(beams.filter(b=>b.sectionEvidenceSource==='shared_callout').length,2);
  assert.equal(beams.find(b=>b.x1===3500).depthMm,null);
});

test('snapping both ends of a sloped member preserves grade in either drawing direction', () => {
  const columns = [0,4000].map(xMm => ({
    xMm,yMm:0,topElevationMm:1000 + xMm/10,widthMm:800,depthMm:800,rotationDegrees:0
  }));
  const pt = xMm => ({xMm,yMm:0,zMm:1000 + xMm/10});
  for (const reversed of [false,true]) {
    const b = { start:pt(reversed?3600:400), end:pt(reversed?400:3600) };
    snapBeamEndpoints([b],columns,450);
    assert.deepEqual(b.start,pt(reversed?4000:0));
    assert.deepEqual(b.end,pt(reversed?0:4000));
    const again=structuredClone(b);
    snapBeamEndpoints([b],columns,450);
    assert.deepEqual(b,again);
  }
  const wrong = { start:pt(400),end:pt(3600) };
  snapBeamEndpoints([wrong],[columns[0],{...columns[1],topElevationMm:1405}],450);
  assert.deepEqual(wrong.start,pt(0));
  assert.deepEqual(wrong.end,pt(3600));
});

test('cross-beam and splice snapping use the original sloped datum and never a different elevation', () => {
  const pt=(xMm,yMm=0,offset=0)=>({xMm,yMm,zMm:1000+xMm/10+offset});
  const c={xMm:0,yMm:0,widthMm:800,depthMm:800,rotationDegrees:0,topElevationMm:1000};
  for (const offset of [0,10]) {
    const left={start:pt(400),end:pt(3600)};
    const trans={start:pt(4000,-1500,offset),end:pt(4000,1500,offset)};
    snapBeamEndpoints([left,trans],[c],450);
    assert.deepEqual(left.end,pt(offset?3600:4000));
    const a={start:pt(400),end:pt(3600)},b={start:pt(3800,0,offset),end:pt(7400,0,offset)};
    snapBeamEndpoints([a,b],[c],450);
    assert.deepEqual(a.end,pt(offset?3600:3700));
    assert.deepEqual(b.start,pt(offset?3800:3700,0,offset));
  }
  const zero={start:pt(400),end:pt(400)};
  snapBeamEndpoints([zero],[c],450);
  assert.deepEqual(zero.start,pt(400));
});
