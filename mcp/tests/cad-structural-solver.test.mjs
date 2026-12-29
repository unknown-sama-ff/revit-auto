import test from 'node:test';
import assert from 'node:assert/strict';
import { alignAndSolveStructuralCad, matchStructuralFrameToFloors, classifySteelMemberCode, parseStructuralBeamCallout, parseStructuralColumnCallout, deduplicateBeams, detectStructuralFrames, parseStructuralTitle, extractStructuralBeams, extractStructuralColumns, snapBeamEndpoints } from '../cad-structural-solver.mjs';
import { validateOperations } from '../workflows.mjs';
import { estimateStructuralConcreteFromCad } from '../cad-concrete-takeoff.mjs';
import { structuralStoreyTables } from '../cad-structural-solver.mjs';

test('split structural slab headers keep staggered storeys and variable roof elevations review-only',async()=>{
  const cells=[
    ['主楼层号',0,0],['结构板面',1500,260],['标高H（m）',1500,-350],['层高（m）',3000,0],
    ['1',0,1900],['-0.600',1500,1580],['5.100',3000,1900],
    ['2',0,2700],['4.500',1500,2380],['4.200',3000,2700],
    ['屋面',0,3500],['8.700',1500,3180],['按实',3000,3500],
    ['屋顶',0,4300],['9.700~11.700',1500,3980]
  ].map(([v,x,y],i)=>({t:'TEXT',fb:'SCHED',h:'BA',ht:320,v,p:[x,y],childHandle:String(i)}));
  const report=await alignAndSolveStructuralCad({primitives:cells});
  const [table]=report.structuralStoreyTables;
  assert.deepEqual(table.rows.map(r=>[r.floorKey,r.elevationMm,r.heightMm]),
    [['1F',-600,5100],['2F',4500,4200],['RF',8700,null]]);
  assert.equal(table.verified,false);
  assert.deepEqual(table.issues,['variable_roof_elevation']);
  assert.deepEqual(table.unresolved,[{label:'屋顶',value:'9.700~11.700',handles:['13','14']}]);
  assert.equal(report.summary.fusedFloorCount,0);
  const flat=cells.slice(0,13);
  assert.equal(structuralStoreyTables(flat)[0].verified,true);
  assert.equal(structuralStoreyTables(flat.slice(1)).length,0);
  assert.equal(structuralStoreyTables(flat.map((r,i)=>i===1?{...r,cadSourceIndex:2}:r)).length,0);
  assert.equal(structuralStoreyTables([...flat,{...flat[8],v:'4.600'}])[0].verified,false);
  assert.equal(structuralStoreyTables(flat.map((r,i)=>i===6?{...r,v:'5.000'}:r))[0].verified,false);
  assert.equal(structuralStoreyTables(flat.map((r,i)=>i===1?{...r,p:[3200,260]}:r)).length,0);
});

test('single-line structural schedules still bind the original height and elevation columns',()=>{
  const rows=[['层号','结构标高(m)','层高(m)'],['1','0.000','3.600'],['2','3.600','']];
  const [table]=structuralStoreyTables(rows.flatMap((row,y)=>row.map((v,x)=>({
    t:'TEXT',p:[1000*x,700*y],v,ht:250,h:'DA',fb:'TABLE'}))));
  assert.equal(table.verified,true);
  assert.equal(table.rows[1].elevationMm,3600);
});

function beam(start, end, layer = 'BEAM') {
  const dx = end[0] - start[0], dy = end[1] - start[1];
  const length = Math.hypot(dx, dy);
  return [-120, 120].map(offset => {
    const shift = ([x, y]) => [x - dy / length * offset, y + dx / length * offset];
    return { t: 'LINE', l: layer, p1: shift(start), p2: shift(end) };
  });
}

test('a directional section leader binds only to the indicated span, even across a closer edge',()=>{
  const tag={t:'TEXT',l:'S-PJ-SBeamText-X',p:[1060,340],ht:300,r:0,v:'KL7(1) 240x450'};
  const leader={t:'LINE',l:tag.l,h:'AB',p1:[1000,0],p2:[1000,1300]};
  const rows=[...beam([0,0],[3000,0]),...beam([0,800],[3000,800]),tag,leader];
  const result=extractStructuralBeams(rows);
  assert.equal(result.beams.length,2);
  const bound=result.beams.filter(b=>b.code==='KL7');
  assert.equal(bound.length,1);
  assert.equal(bound[0].y1,0);
  assert.equal(bound[0].calloutProjection.leaderHandle,'AB');
  assert.equal(bound[0].sectionEvidenceSource,'direct_callout');
  const swap=([x,y])=>[y,x];
  const rotated=extractStructuralBeams(rows.map(r=>({...r,l:r.l.replace('Text-X','Text-Y'),
    p:r.p&&swap(r.p),p1:r.p2&&swap(r.p2),p2:r.p1&&swap(r.p1)})));
  assert.deepEqual(rotated.beams.filter(b=>b.code==='KL7').map(b=>Math.abs(b.x1)),[0]);
  const ambiguous=extractStructuralBeams([...rows,{...leader,p2:[1000,800]}]);
  assert.ok(ambiguous.beams.every(b=>!b.code));
  const missed=extractStructuralBeams([...beam([0,800],[3000,800]),tag,leader]);
  assert.equal(missed.beams[0].code,null,'a dangling leader cannot lend its size to the nearest beam');
});

test('a bent beam leader uses its transverse tip even when the label is beyond the span',()=>{
  const layer='SBeamText-Y';
  const tag={t:'TEXT',l:layer,p:[530,3200],ht:300,v:'XL3 240x500',r:1.57};
  const leader={t:'LWPOLYLINE',l:layer,h:'AB',pts:[[590,3140],[590,1800],[1000,1800]]};
  const bar={t:'LINE',l:layer,p1:[250,3140],p2:[1300,3140]};
  const run=l=>extractStructuralBeams([...beam([1000,0],[1000,2500]),...beam([500,0],[500,3400]),bar,l,tag]).beams;
  for (const pts of [leader.pts,[...leader.pts].reverse()]) {
    const hits=run({...leader,pts}).filter(b=>b.code==='XL3');
    assert.equal(hits.length,1);
    assert.equal(hits[0].x1,1000);
    assert.equal(hits[0].calloutProjection.leaderHandle,'AB');
  }
  assert.ok(run({...leader,pts:[[590,3140],[590,1800],[850,1800]]}).every(b=>!b.code));
  for (const extra of [{c:true},{bulges:[0.1,0]},{l:'DETAIL'}])
    assert.ok(run({...leader,...extra}).every(b=>!b.calloutProjection?.leaderHandle));
});

test('a plain Chinese beam layer pairs with its structural edge without accepting reinforcement lines',()=>{
  const [a,b]=beam([0,0],[4200,0],'BEAM_SE');
  const rows=[a,{...b,l:'梁'},...beam([0,2000],[4200,2000],'次梁箍筋'),
    {t:'TEXT',l:'SBeamText-X',p:[360,500],ht:300,v:'LL6(1) 240x550'},
    {t:'LINE',l:'SBeamText-X',h:'DA',p1:[300,1000],p2:[300,0]}];
  const {beams}=extractStructuralBeams(rows);
  assert.deepEqual(beams.map(t=>[t.sourceKind,t.geometricWidthMm,t.depthMm,t.calloutProjection?.leaderHandle]),
    [['double_line',240,550,'DA']]);
  assert.equal(extractStructuralBeams(rows,{beamLayerRegex:/^BEAM_SE$/}).beams[0]?.geometricWidthMm??null,null);
});

test('a long neighbouring line cannot take an edge from a complete double-line span',()=>{
  const rows=[{t:'LINE',l:'梁',p1:[0,-720],p2:[6000,-720]},
    ...beam([300,0],[2400,0],'BEAM_SE'),...beam([3400,0],[5500,0],'BEAM_SE')];
  for (const records of [rows,[...rows].reverse()]) {
    const {beams}=extractStructuralBeams(records);
    assert.deepEqual(beams.map(t=>[t.spanMm,t.geometricWidthMm,Math.abs(t.y1)]),[[2100,240,0],[2100,240,0]]);
  }
});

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

test('separate plot borders preserve stacked structural captions at the same X',()=>{
  const sheets=Array.from({length:6},(_,i)=>{
    const x=i*40000;
    const title=(i+1)+'层'+(i%2?'板':'梁')+'平面布置图';
    const records=framingSheet(title,[]).map(r=>r.p?{...r,p:[20000,r.p[1]+x]}:
      {...r,p1:[r.p1[0],r.p1[1]+x],p2:[r.p2[0],r.p2[1]+x]});
    return [...records,{t:'TEXT',p:[21000,x-3500],v:title},
      {t:'LWPOLYLINE',h:'A'+i,fb:'yct-A1',l:'yichutu',c:true,
        pts:[[-5000,x-5000],[25000,x-5000],[25000,x+35000],[-5000,x+35000]]}];
  });
  const found=detectStructuralFrames(sheets.flat());
  assert.equal(found.length,6);
  for(const f of found){
    const i=f.cadBounds.minY/40000;
    assert.equal(f.plotBorderHandle,'A'+i);
    assert.equal(f.floorKey,(i+1)+'F');
    assert.equal(f.planKind,i%2?'slab_plan':'beam_plan');
  }
  const conflicting=detectStructuralFrames([...sheets[0],...beam([0,500],[9000,500]),...beam([0,5500],[9000,5500]),
    {t:'TEXT',p:[22000,-1000],v:'二层梁平面布置图'}]);
  assert.equal(conflicting[0].captionConflict,true);
  assert.deepEqual(conflicting[0].conflictingTitles,['1层梁平面布置图','二层梁平面布置图']);
  assert.equal(conflicting[0].floorKey,null);
  assert.deepEqual(matchStructuralFrameToFloors({...conflicting[0],inferredElevationMm:0},[groundLevel]).floorKeys,[]);
});

test('unparenthesized structural column ranges do not become foundation drawings',()=>{
  assert.equal(parseStructuralTitle('基础~4.700柱平面布置图').planKind,'column_plan');
  assert.deepEqual(parseStructuralTitle('4.70~9.250柱平面布置图').elevRangeMm,[4700,9250]);
  assert.equal(parseStructuralTitle('9.250以上柱平面布置图').minElevationMm,9250);
  assert.equal(parseStructuralTitle('二层叠合板平面布置图').planKind,'precast_layout');
  assert.equal(parseStructuralTitle('楼层梁,见梁平面图'),null);
  assert.equal(parseStructuralTitle('基础梁见平面'),null);
});

test('a conflicting grid keeps its diagnostic residual but cannot emit framing',async()=>{
  const sheet=framingSheet('一层梁平面图',[...beam([0,0],[9000,0]),...beam([0,5000],[9000,5000])]);
  const run=offset=>solve(sheet,{
    referenceGrids:{vertical:{1:0,2:4500,3:9000},horizontal:{A:0,B:5000}},
    extractFrameGridSystem:()=>({vertical:{1:{coord:0},2:{coord:4500+offset},3:{coord:9000}},
      horizontal:{A:{coord:0},B:{coord:5000}}})
  });
  const rejected=await run(800);
  assert.equal(rejected.frames[0].registration.residualMaxMm,800);
  assert.equal(rejected.frames[0].registration.confidence,'low');
  assert.equal(rejected.summary.alignedFrameCount,0);
  assert.equal(rejected.frames[0].calibration,null);
  assert.equal(rejected.summary.totalBeamsEmitted,0);
  assert.equal(rejected.summary.fusedFloorCount,0);
  const accepted=await run(0);
  assert.equal(accepted.summary.alignedFrameCount,1);
  assert.equal(accepted.summary.totalBeamsEmitted,2);
});

test('precast layouts retain drawing evidence without emitting or estimating background framing', async () => {
  const lines = Array.from({length:12}, (_,i) => beam([0,i*900], [9000,i*900])).flat();
  const primary = framingSheet('一层梁平面图', [...lines, {t:'TEXT',p:[200,200],v:'未注板厚为130mm'}]);
  const layout = framingSheet('一层叠合楼板平面布置图', [...lines, column(0,0),
    {t:'TEXT',p:[300,400],v:'未注板厚为60mm'}]);
  const reference = await solve(layout, {emitStructuralColumns:true});
  assert.equal(reference.summary.totalBeamsEmitted,0);
  assert.equal(reference.summary.totalColumnsEmitted,0);
  assert.equal(reference.referenceLayouts.length,1);
  assert.equal(reference.referenceLayouts[0].floorKey,'1F');
  assert.equal(reference.referenceLayouts[0].beamLineCount,24);

  // Two drawings can both start at the same CAD origin. Interleaving their
  // entities must not mix titles, axes, notes or quantities.
  const tag = (rows, cadSourceIndex) => rows.map(r => ({...r,cadSourceIndex}));
  const sameOrigin = [...tag(layout,1),...tag(primary,2)];
  const separateFrames = [...primary,...framingSheet('一层预制叠合板布置图',lines,50000)];
  const baseline = estimateStructuralConcreteFromCad(primary);
  assert.equal(baseline.beamTakeoff.count,12);
  for (const rows of [sameOrigin,separateFrames]) {
    const takeoff = estimateStructuralConcreteFromCad(rows);
    assert.equal(takeoff.beamTakeoff.count,baseline.beamTakeoff.count);
    assert.equal(takeoff.slabTakeoff.grossEnvelopeVolumeM3,baseline.slabTakeoff.grossEnvelopeVolumeM3);
    assert.equal(takeoff.notes.defaultSlabThicknessMm,130);
    assert.equal(takeoff.referenceLayouts.length,1);
    assert.equal(takeoff.frameCount,1);
    assert.equal((await solve(rows)).summary.totalBeamsEmitted,12);
  }
  assert.equal(estimateStructuralConcreteFromCad(sameOrigin).referenceLayouts[0].sourceIndex,1);
});

test('separate precast layout titles from primary plans, references and pile plans', () => {
  for (const title of ['四层叠合板平面布置图','预制楼板平面图','二层预制构件布置图','3F PRECAST SLAB LAYOUT PLAN']) {
    assert.equal(parseStructuralTitle(title)?.planKind,'precast_layout',title);
  }
  assert.equal(parseStructuralTitle('基础预制桩位平面布置图').planKind,'foundation_plan');
  assert.equal(parseStructuralTitle('首层梁平法及叠合板布置图').planKind,'beam_plan');
  assert.equal(parseStructuralTitle('二层结构平面布置及板配筋图').planKind,'slab_plan');
  assert.notEqual(parseStructuralTitle('注：做法详见叠合板平面布置图')?.planKind,'precast_layout');
  const sheet = framingSheet('',[...beam([0,0],[9000,0]),...beam([0,9000],[9000,9000]),
    {t:'INSERT',p:[0,0],a:[{tag:'图名',value:'一层叠合板平面布置图'}]}]);
  assert.equal(detectStructuralFrames(sheet)[0]?.planKind,'precast_layout');
});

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

test('double edges and short continuation merges use one coordinate basis even near a large survey origin', () => {
  const line = (a,b) => ({t:'LINE',l:'BEAM',p1:a,p2:b});
  const run = (x,y) => {
    const raw = [line([x,y],[x+6000,y]),line([x+6000,y+301],[x,y+300]),
      line([x+6100,y],[x+9900,y]),line([x+6100,y+300],[x+9900,y+300])];
    const result=extractStructuralBeams(raw);
    assert.equal(result.beams.length,1);
    const b=result.beams[0];
    return [b.geometricWidthMm,b.spanMm,...[b.x1-x,b.y1-y,b.x2-x,b.y2-y].map(n=>Math.round(n*100)/100)];
  };
  const atOrigin=run(0,0);
  assert.ok(Math.abs(atOrigin[1]-9900)<1);
  for(const [x,y] of [[1500000,0],[10000000,-45000000],[-8500000,5000000]]) assert.deepEqual(run(x,y),atOrigin);
  const vertical=extractStructuralBeams([line([0,0],[-1,6000]),line([300,0],[301,6000])]);
  assert.equal(vertical.beams.length,1);
  assert.ok(Math.abs(vertical.beams[0].geometricWidthMm-301)<=1);
});

test('a closed shaft edge cannot pair its short tail with a distant bay but may bound a real side beam', () => {
  const recs = [
    {t:'LINE',l:'BEAM',h:'A',p1:[0,0],p2:[0,2300]},
    {t:'LWPOLYLINE',l:'BEAM',c:true,h:'B',pts:[[200,300],[950,300],[950,-1400],[200,-1400]]},
    {t:'LINE',l:'BEAM',h:'C',p1:[1150,2300],p2:[1150,-1400]}
  ];
  const {beams}=extractStructuralBeams(recs);
  assert.deepEqual(beams.map(b=>[b.spanMm,b.geometricWidthMm]),[[1700,200]]);
  assert.deepEqual(beams[0].edgeHandles.sort(),['B','C']);
  const rect = { t:'LWPOLYLINE',l:'BEAM',c:true,pts:[[0,0],[240,0],[240,6500],[0,6500]] };
  assert.equal(extractStructuralBeams([rect]).beams[0].spanMm,6500);
  assert.equal(extractStructuralBeams([{...rect,b:[0,0.1,0,0]}]).beams.some(b=>b.sourceKind==='double_line'),false);
});

test('slope mark distinguishes the labelled bay from a close adjacent bay sharing the same text', () => {
  const {beams}=extractStructuralBeams([...beam([0,0],[2000,0]),...beam([2200,0],[7200,0]),
    {t:'TEXT',l:'截面',p:[2500,200],h:'A1',v:'240×700(斜梁)'}]);
  const [first,second]=beams.sort((a,b)=>a.x1-b.x1);
  assert.equal(first.elevationIssue,'slope_mark_outside_span');
  assert.equal(first.calloutProjection.alongOutsideMm,500);
  assert.equal(second.elevationIssue,'slope_endpoints_required');
  assert.equal(second.calloutProjection.alongOutsideMm,0);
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

test('beam top marks respect explicit units, signs and multiple unresolved heights', () => {
  for (const [note,mm] of [['-150mm',-150],['150 毫米',150],['＋２０５．５００ｍ',205500],['-1.850',-1850],['6300',6300],['0.000',0]]) {
    const result = parseStructuralBeamCallout('KL1(2) 240×500 梁顶标高：'+note);
    assert.equal(result.absoluteTopElevationMm,mm,note);
    assert.equal(result.topOffsetMm,null);
  }
  assert.equal(parseStructuralBeamCallout('240×500（−50 mm）').topOffsetMm,-50);
  assert.equal(parseStructuralBeamCallout('240×500(+0.1米)').topOffsetMm,100);
  for (const text of ['梁顶标高5.100~6.300','梁顶标高5.100 梁顶标高6.300','梁顶标高同详图','(-50mm) 梁顶标高6.300']) {
    const result = parseStructuralBeamCallout('KL1 240×500 '+text);
    assert.equal(result.absoluteTopElevationMm,null);
    assert.equal(result.elevationIssue,'ambiguous_elevation');
  }
});

test('shared top mark, slope without endpoint heights and contradictory levels never create flat beams', async () => {
  for (const [v,reason] of [['240×500(斜梁)','slope_endpoints_required'],['KL1 240×500 梁顶标高5.1~6.3','ambiguous_elevation'],
    ['240×500(-0.050)','shared_elevation']]) {
    const res = await solve(framingSheet('一层梁平面图',[
      ...beam([0,0],[4000,0]), ...beam([0,1000],[4000,1000]),
      {t:'TEXT',l:'截面',p:[2000,500],h:'A1',v}
    ]));
    const fl = res.floorFusions['1F'];
    assert.equal(beamOps(fl).length,0);
    assert.equal(res.summary.unresolvedBeamElevationCount,2);
    assert.ok(fl.unresolvedBeamElevations.every(r=>r.reason===reason && r.calloutHandle==='A1' && r.planAxisMm.length===4));
  }
});

test('wide shallow beams use the first dimension as width and never rotate a column-style symbol', async () => {
  const wide = [
    {t:'LINE',l:'BEAM',p1:[0,0],p2:[6000,0]},
    {t:'LINE',l:'BEAM',p1:[0,600],p2:[6000,600]},
    {t:'TEXT',l:'截面',v:'600×240 梁顶标高150mm',p:[3000,350]}
  ];
  const input = framingSheet('一层梁平面图',wide);
  const b = extractStructuralBeams(wide).beams[0];
  assert.deepEqual([b.widthMm,b.depthMm,b.absoluteTopElevationMm],[600,240,150]);
  const swapped = await solve(input,{defaultBeamSymbolId:null,beamSymbolMap:{'240x600':77}});
  assert.equal(beamOps(swapped.floorFusions['1F']).length,0);
  assert.deepEqual(swapped.floorFusions['1F'].unmappedBeamSizes,['600x240']);
  const exact = await solve(input,{beamSymbolMap:{'600×240':88}});
  const [op] = beamOps(exact.floorFusions['1F']);
  assert.deepEqual([op.symbolId,op.start.zMm,op.end.zMm],[88,150,150]);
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
