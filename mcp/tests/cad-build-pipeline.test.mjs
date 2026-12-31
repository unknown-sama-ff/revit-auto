import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { extractCadSemantics } from '../cad-semantic-extractor.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  normalizeFloorLabelToken,
  classifyCadSourceRecords,
  extractLevelTableFromElevations,
  buildDatumOperations,
  buildLouverPatternOperations,
  buildStagedExecutionPlan,
  resolveCatalogBindings,
  renderBuildPipelineMarkdownReport,
  runCadBuildPipeline
} from '../cad-build-pipeline.mjs';
import { parseCliArgs, runCli } from '../cad-build-cli.mjs';
import { extractStructuralColumns, extractStructuralFoundations } from '../cad-structural-solver.mjs';
import { validateOperations } from '../workflows.mjs';
import { detectDrawingFrames, extractFrameGridSystem } from '../cad-multistory-orchestrator.mjs';

test('dedicated rectangular plot borders prevent off-centre captions from clipping axes or stealing adjacent floors',()=>{
  const sheet=(v,y,h)=>[
    {t:'LWPOLYLINE',l:'A_PLOT',h,c:true,pts:[[0,y],[120000,y],[120000,y+95000],[0,y+95000]]},
    {t:'TEXT',l:'T',v,p:[1000,y+2000]},
    {t:'INSERT',l:'AXIS',b:'_AXISO',p:[110000,y+90000],a:[{value:'2-C'}]}
  ];
  const r=[...sheet('一层平面图',105000,'AA'),...sheet('二层平面图',0,'AB')];
  const frames=()=>detectDrawingFrames(r,{discipline:'arch',minRecordsPerFrame:1});
  assert.deepEqual(frames().map(f=>[f.plotBorderHandle,f.records.filter(e=>e.t==='INSERT').map(e=>e.p[1])]),
    [['AA',[195000]],['AB',[90000]]]);
  r[0].pts[0][0]=999;
  assert.ok(frames().every(f=>!f.plotBorderHandle));
  r[0].pts[0][0]=0;
  r[0].pts[0][1]=r[0].pts[1][1]=92500;
  assert.ok(frames().every(f=>!f.plotBorderHandle));
});

test('mixed grids accept connected exploded axis tags and reject incidental detail circles',()=>{
  const blocks=['A','B','C','D'].map((v,i)=>({t:'INSERT',l:'AXIS',p:[0,i*4000],a:[{value:'2-'+v}]}));
  const pair=(v,x,l='AXIS')=>[
    {t:'CIRCLE',l,p:[x,25000],r:480},{t:'TEXT',l:l+'_TEXT',v,p:[x-250,24900]}];
  const g=extractFrameGridSystem([...blocks,...pair('2-1',12000),...pair('2-2',18000),...pair('2-3',24000,'DIM'),
    {t:'LINE',l:'AXIS',p1:[12000,24520],p2:[12000,500]}]);
  assert.deepEqual(Object.keys(g.vertical),['2-1']);
  assert.equal(g.vertical['2-1'].coord,12000);
  assert.equal(g.horizontalCount,4);
  assert.equal(g.tierCounts.circleText,1);
});

test('nested grid attributes require one label, an axis bubble and a leader from the same source and insert',()=>{
  const part={h:'FA',cadSourceIndex:1,fb:'PLAN'};
  const tag={...part,t:'ATTRIB',v:'2-C',l:'AXIS_TEXT',p:[-310,4790]};
  const circle={...part,t:'CIRCLE',l:'AXIS',fb:'_AXISO',p:[0,4900],r:480};
  const line={...part,t:'LINE',l:'AXIS',p1:[480,4900],p2:[12000,4900]};
  const read=(...rs)=>extractFrameGridSystem(rs);
  const opposite=[{...tag,p:[12170,4790]},{...circle,p:[12480,4900]}];
  const grid=read(tag,line,circle,...opposite);
  assert.deepEqual(grid.horizontal['2-C'],{coord:4900,count:2,spreadMm:0});
  assert.equal(grid.bubbleCount,2);
  for (const invalid of [
    [tag,line], [tag,circle], [tag,circle,{...line,l:'DIM'}],
    [tag,circle,{...line,h:'FB'}], [tag,circle,{...line,cadSourceIndex:0}],
    [{...tag,h:'FB'},circle,line], [tag,{...circle,cadSourceIndex:2},line],
    [{...tag,p:[-500,4900]},circle,line], [{...tag,l:'DOOR'},circle,line],
    [tag,circle,line,{...tag,v:'2-D'}], [tag,{...circle,fb:'DETAIL'},line],
    [{...tag,t:'ATTDEF'},circle,line], [{...tag,visible:false},circle,line]
  ]) assert.equal(read(...invalid).bubbleCount,0,JSON.stringify(invalid));
  const direct={t:'INSERT',l:'AXIS',p:circle.p,a:[{value:'2-C'}]};
  assert.equal(read(direct,tag,circle,line).bubbleCount,1);
});

test('offset axis bubbles use the connected orthogonal leader, never the displaced circle centre',()=>{
  const parts=[
    {t:'CIRCLE',l:'AXIS',fb:'_AXISO',r:500,p:[10000,8500]},
    {t:'ATTRIB',l:'AXIS_TEXT',fb:'PLAN',v:'2-K',p:[9700,8400]},
    {t:'LINE',l:'AXIS',fb:'PLAN',p1:[9500,8000],p2:[9646.45,8146.45]},
    {t:'LINE',l:'AXIS',fb:'PLAN',p1:[9500,8000],p2:[3000,8000]}
  ].map(r=>({...r,h:'DA'}));
  const [circle,label,bend,line]=parts;
  const grid=(...rows)=>extractFrameGridSystem(rows);
  assert.equal(grid(...parts).horizontal['2-K'].coord,8000);
  const direct={t:'INSERT',b:'_AXISO',l:'AXIS',s:[1000,1000],p:circle.p,a:[{value:'2-K'}]};
  const top=r=>({...r,fb:undefined});
  assert.equal(grid(direct,top(line),top(bend)).horizontal['2-K'].coord,8000);
  assert.equal(grid(direct,top(bend)).bubbleCount,0);
  assert.equal(grid(direct,top(bend),{...top(line),cadSourceIndex:3}).bubbleCount,0);
  const swap=p=>[p[1],p[0]];
  assert.equal(grid(...parts.map(r=>({...r,p:r.p&&swap(r.p),p1:r.p2&&swap(r.p2),p2:r.p1&&swap(r.p1),
    v:r.v?'2-5':undefined}))).vertical['2-5'].coord,8000);
  for (const bad of [{h:'DB'},{cadSourceIndex:2},{l:'DIM'},{p2:[9700,8200]},{p1:[9540,8040]}])
    assert.equal(grid(circle,label,{...bend,...bad},line).bubbleCount,0);
  assert.equal(grid(...parts,{...line,p2:[9500,2000]}).bubbleCount,0);
});

test('detail numbers next to bare material codes stay out of basement elevations',()=>{
  const pair=(v,l='PUB_TEXT')=>extractLevelTableFromElevations([
    {h:'C1',t:'TEXT',l,p:[10,5],v:'B6'},{h:'E2',t:'TEXT',l,p:[3000,5],v}]);
  const detail=pair('15.000');
  assert.equal(detail.levelCount,0);
  assert.equal(detail.ambiguousPairs[0].valueHandle,'E2');
  assert.equal(pair('0.25').levelCount,0);
  assert.equal(pair('-3.800').levels[0].elevationMm,-3800);
  assert.equal(pair('15.000','A-ELEV').levels[0].elevationMm,15000);
});

test('native CAD sidecars require a completed run and matching bytes even when the last line is valid', async t => {
  const dir = path.join(import.meta.dirname, '../../exports', 'cad-preflight-' + randomUUID().replaceAll('-', ''));
  await fs.mkdir(dir, { recursive: true });
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'geometry.jsonl');
  const text = '{"t":"TEXT","v":"A","p":[0,0]}\r\n';
  await fs.writeFile(file, text);
  const read = () => extractCadSemantics({ geometryJsonlPath: file });
  const writeReceipt = data => fs.writeFile(path.join(dir, 'manifest.json'), '\uFEFF' + JSON.stringify(data));
  const incomplete = { code: 'cad_geometry_incomplete' };
  await assert.rejects(read(), incomplete);
  await writeReceipt({ status: 'failed-unaccepted', stallReason: 'total_timeout' });
  await assert.rejects(read(), { ...incomplete, message: /total_timeout/ });
  for (const allowLocalFs of [false, true]) {
    await assert.rejects(runCadBuildPipeline({ files: [file] }, { allowLocalFs }), incomplete);
  }
  const receipt = { status: 'cad-preflight-complete-review-logs', consoleExitCode: 0,
    artifacts: { 'geometry.jsonl': { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex').toUpperCase() } } };
  await writeReceipt({ ...receipt, status: 'cad-preflight-window-review-logs', modelWindow: {} });
  await assert.rejects(read(), incomplete);
  await writeReceipt(receipt);
  assert.equal((await read()).totalRecordsScanned, 1);
  await fs.writeFile(file, text.replace('"A"', '"B"'));
  await assert.rejects(read(), { ...incomplete, message: /SHA-256/ });
});

test('commercial CAD pipeline rejects malformed rows and empty files before classifying a partial input', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-invalid-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'drawing.jsonl');
  for (const bad of ['{"t":', '[]', 'null', '42', '']) {
    await fs.writeFile(file, bad ? '{"t":"LINE"}\n' + bad : '\n');
    await assert.rejects(runCadBuildPipeline({ files: [file] }, { allowLocalFs: true }),
      { code: 'cad_geometry_incomplete', message: bad ? /line 2/ : /Empty/ });
  }
});

function makeGridBubble(label, x, y, layer = 'A-GRID-BUBBLE') {
  return {
    t: 'INSERT',
    l: layer,
    n: 'GRID_BUBBLE',
    p: [x, y],
    a: [{ tag: 'A', val: label }]
  };
}

function makeRectWallBox(x0, y0, x1, y1, thick, layer = 'A-WALL') {
  // Four double-line walls forming a closed rectangle (outer + inner faces)
  const out = [];
  // Bottom wall (horizontal)
  out.push({ t: 'LINE', l: layer, p1: [x0, y0], p2: [x1, y0] });
  out.push({ t: 'LINE', l: layer, p1: [x0, y0 + thick], p2: [x1, y0 + thick] });
  // Top wall (horizontal)
  out.push({ t: 'LINE', l: layer, p1: [x0, y1 - thick], p2: [x1, y1 - thick] });
  out.push({ t: 'LINE', l: layer, p1: [x0, y1], p2: [x1, y1] });
  // Left wall (vertical)
  out.push({ t: 'LINE', l: layer, p1: [x0, y0], p2: [x0, y1] });
  out.push({ t: 'LINE', l: layer, p1: [x0 + thick, y0], p2: [x0 + thick, y1] });
  // Right wall (vertical)
  out.push({ t: 'LINE', l: layer, p1: [x1 - thick, y0], p2: [x1 - thick, y1] });
  out.push({ t: 'LINE', l: layer, p1: [x1, y0], p2: [x1, y1] });
  return out;
}

function makeSyntheticArchPlanRecords() {
  const recs = [];
  // Two floors side-by-side in model space: 1F at X=0, 2F at X=50000
  const floors = [
    { title: '一层平面图', ox: 0, oy: 0, room: '办公室' },
    { title: '二层平面图', ox: 50000, oy: 0, room: '会议室' }
  ];
  for (const fl of floors) {
    const { ox, oy } = fl;
    // Grid lines + bubbles (1, 2, 3 at X=0, 6000, 12000; A, B at Y=0, 8000)
    for (const [lbl, gx] of [['1', 0], ['2', 6000], ['3', 12000]]) {
      recs.push({ t: 'LINE', l: 'A-GRID', p1: [ox + gx, oy - 1500], p2: [ox + gx, oy + 9500] });
      recs.push(makeGridBubble(lbl, ox + gx, oy - 2000));
    }
    for (const [lbl, gy] of [['A', 0], ['B', 8000]]) {
      recs.push({ t: 'LINE', l: 'A-GRID', p1: [ox - 1500, oy + gy], p2: [ox + 13500, oy + gy] });
      recs.push(makeGridBubble(lbl, ox - 2000, oy + gy));
    }
    // Exterior walls (200mm) + interior partition (200mm)
    recs.push(...makeRectWallBox(ox, oy, ox + 12000, oy + 8000, 200, 'A-WALL'));
    recs.push({ t: 'LINE', l: 'A-WALL', p1: [ox + 5900, oy + 200], p2: [ox + 5900, oy + 7800] });
    recs.push({ t: 'LINE', l: 'A-WALL', p1: [ox + 6100, oy + 200], p2: [ox + 6100, oy + 7800] });
    // Columns (500x500) at 4 corners
    for (const [cx, cy] of [[0, 0], [12000, 0], [0, 8000], [12000, 8000]]) {
      recs.push({
        t: 'LWPOLYLINE', l: 'A-COL', c: true,
        pts: [
          [ox + cx - 250, oy + cy - 250],
          [ox + cx + 250, oy + cy - 250],
          [ox + cx + 250, oy + cy + 250],
          [ox + cx - 250, oy + cy + 250]
        ]
      });
    }
    // Door + Window inserts on combined door/window layer
    recs.push({ t: 'INSERT', l: 'A-门窗', p: [ox + 3000, oy + 100], a: [{ tag: 'CODE', val: 'M1021' }] });
    recs.push({ t: 'INSERT', l: 'A-门窗', p: [ox + 9000, oy + 7900], a: [{ tag: 'CODE', val: 'C1821' }] });
    // Room label + floor title
    recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 3000, oy + 4000], v: fl.room });
    recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 6000, oy - 4500], v: fl.title });
  }
  return recs;
}

function makeSyntheticElevationRecords() {
  const recs = [];
  // Three elevation views voting consistently for B1=-4.500, 1F=±0.000, 2F=4.200, RF=8.400
  const levelPairs = [
    ['-1F', '-4.500', -4500],
    ['1F', '%%P0.000', 0],
    ['2F', '4.200', 4200],
    ['RF', '8.400', 8400]
  ];
  for (let view = 0; view < 3; view++) {
    const vx = view * 25000;
    recs.push({ t: 'TEXT', l: 'A-ELEV-TEXT', p: [vx + 5000, -8000], v: `${view + 1}立面图` });
    for (const [fl, elevStr, y] of levelPairs) {
      recs.push({ t: 'TEXT', l: 'A-ELEV-DIM', p: [vx - 2000, y], v: fl });
      recs.push({ t: 'TEXT', l: 'A-ELEV-DIM', p: [vx - 500, y + 100], v: elevStr });
      recs.push({ t: 'LINE', l: 'A-ELEV-LINE', p1: [vx, y], p2: [vx + 12000, y] });
    }
    for (let i = 0; i < 20; i++) {
      recs.push({ t: 'LINE', l: 'A-ELEV-FACADE', p1: [vx + i * 500, 0], p2: [vx + i * 500, 8400] });
    }
  }
  return recs;
}

function makeSyntheticScheduleRecords() {
  const recs = [];
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [0, 12000], v: '门窗表' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [0, 11000], v: '建筑设计总说明' });
  // Schedule table header + rows (with sillHeightMm)
  const headers = [['编号', 0], ['宽', 1000], ['高', 2000], ['窗台高', 3000], ['一层', 4000], ['二层', 5000], ['总数', 6000]];
  for (const [h, x] of headers) recs.push({ t: 'TEXT', l: 'A-TEXT', p: [x, 10000], v: h });
  const rows = [
    ['M1021', '1000', '2100', '0', '1', '1', '2'],
    ['C1821', '1800', '2100', '900', '1', '1', '2'],
    ['FM1523', '1500', '2300', '0', '1', '0', '1']
  ];
  rows.forEach((row, rIdx) => {
    const y = 9000 - rIdx * 800;
    row.forEach((cell, cIdx) => {
      recs.push({ t: 'TEXT', l: 'A-TEXT', p: [cIdx * 1000, y], v: cell });
    });
  });
  for (let i = 0; i < 25; i++) {
    recs.push({ t: 'TEXT', l: 'A-TEXT', p: [0, 6000 - i * 200], v: `设计说明条目 ${i + 1}：混凝土强度等级 C30` });
  }
  return recs;
}

function makeSyntheticStructRecords() {
  const recs = [];
  // 2F Beam framing plan offset at (100000, 20000)
  const ox = 100000, oy = 20000;
  for (const [lbl, gx] of [['1', 0], ['2', 6000], ['3', 12000]]) {
    recs.push({ t: 'LINE', l: 'AXIS', p1: [ox + gx, oy - 1500], p2: [ox + gx, oy + 9500] });
    recs.push(makeGridBubble(lbl, ox + gx, oy - 2000, 'AXIS'));
  }
  for (const [lbl, gy] of [['A', 0], ['B', 8000]]) {
    recs.push({ t: 'LINE', l: 'AXIS', p1: [ox - 1500, oy + gy], p2: [ox + 13500, oy + gy] });
    recs.push(makeGridBubble(lbl, ox - 2000, oy + gy, 'AXIS'));
  }
  // Double-line structural beams (300mm wide) along grid A and grid B
  for (const gy of [0, 8000]) {
    recs.push({ t: 'LINE', l: 'BEAM', p1: [ox, oy + gy - 150], p2: [ox + 12000, oy + gy - 150] });
    recs.push({ t: 'LINE', l: 'BEAM', p1: [ox, oy + gy + 150], p2: [ox + 12000, oy + gy + 150] });
    recs.push({ t: 'TEXT', l: 'BEAM_TEXT', p: [ox + 6000, oy + gy + 400], v: 'KL1(2) 300x600' });
  }
  // Double-line secondary beams along grids 1, 2, 3
  for (const gx of [0, 6000, 12000]) {
    recs.push({ t: 'LINE', l: 'BEAM', p1: [ox + gx - 150, oy], p2: [ox + gx - 150, oy + 8000] });
    recs.push({ t: 'LINE', l: 'BEAM', p1: [ox + gx + 150, oy], p2: [ox + gx + 150, oy + 8000] });
    recs.push({ t: 'TEXT', l: 'BEAM_TEXT', p: [ox + gx + 300, oy + 4000], v: 'KL2(1) 300x650' });
  }
  recs.push({ t: 'TEXT', l: 'TEXT', p: [ox + 6000, oy - 3500], v: '二层梁平法施工图' });
  recs.push({ t: 'TEXT', l: 'TEXT', p: [ox + 2000, oy + 2000], v: 'h=120' });
  // Add pile & cap records in foundation zone to verify foundation inventory
  recs.push({ t: 'CIRCLE', l: 'PILE', c: [ox + 500, oy + 500], r: 400 });
  recs.push({ t: 'CIRCLE', l: 'PILE', c: [ox + 6000, oy + 500], r: 400 });
  recs.push({
    t: 'LWPOLYLINE', l: 'BASE_DE', c: true,
    pts: [[ox, oy], [ox + 1600, oy], [ox + 1600, oy + 1600], [ox, oy + 1600]]
  });
  recs.push({ t: 'TEXT', l: 'BASE_DASH', p: [ox + 800, oy + 800], v: 'CT1' });
  return recs;
}

function makeSyntheticStairRecords() {
  const recs = [];
  const ox = 200000, oy = 0;
  // Grids 1, 2 and A, B matching arch plan
  recs.push({ t: 'LINE', l: 'A-GRID', p1: [ox, oy - 1500], p2: [ox, oy + 9500] });
  recs.push(makeGridBubble('1', ox, oy - 2000));
  recs.push({ t: 'LINE', l: 'A-GRID', p1: [ox + 6000, oy - 1500], p2: [ox + 6000, oy + 9500] });
  recs.push(makeGridBubble('2', ox + 6000, oy - 2000));
  recs.push({ t: 'LINE', l: 'A-GRID', p1: [ox - 1500, oy], p2: [ox + 7500, oy] });
  recs.push(makeGridBubble('A', ox - 2000, oy));
  recs.push({ t: 'LINE', l: 'A-GRID', p1: [ox - 1500, oy + 8000], p2: [ox + 7500, oy + 8000] });
  recs.push(makeGridBubble('B', ox - 2000, oy + 8000));

  // Dog-leg U-turn stair inside X[1000..4400], Y[1500..6500]
  // Flight 1 (left run, X=1200..2600, width 1400mm, 12 treads @ 280mm along Y=2000..5360)
  for (let i = 0; i <= 11; i++) {
    const y = oy + 2000 + i * 280;
    recs.push({ t: 'LINE', l: 'A-STAIR', p1: [ox + 1200, y], p2: [ox + 2600, y] });
  }
  // Flight 2 (right run, X=2800..4200, width 1400mm, 12 treads @ 280mm along Y=2000..5360)
  for (let i = 0; i <= 11; i++) {
    const y = oy + 2000 + i * 280;
    recs.push({ t: 'LINE', l: 'A-STAIR', p1: [ox + 2800, y], p2: [ox + 4200, y] });
  }
  // Split single-baseline caption & spot elevations
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 1500, oy - 3500], v: '楼梯' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 2100, oy - 3500], v: 'LT1' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 2700, oy - 3500], v: '标高' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 3400, oy - 3500], v: '0.000' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 4300, oy - 3500], v: '平面详图' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 1900, oy + 1600], v: '0.000' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 2700, oy + 5800], v: '2.100' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 3500, oy + 1600], v: '4.200' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 1900, oy + 2500], v: '上' });
  recs.push({ t: 'TEXT', l: 'A-TEXT', p: [ox + 3500, oy + 2500], v: '下' });
  return recs;
}

test('content-based CAD classifier identifies all 5 disciplines + MEP with obfuscated filenames', () => {
  const cArch = classifyCadSourceRecords(makeSyntheticArchPlanRecords(), { label: 'opaque_01.jsonl' });
  const cElev = classifyCadSourceRecords(makeSyntheticElevationRecords(), { label: 'opaque_02.jsonl' });
  const cSched = classifyCadSourceRecords(makeSyntheticScheduleRecords(), { label: 'opaque_03.jsonl' });
  const cStruct = classifyCadSourceRecords(makeSyntheticStructRecords(), { label: 'opaque_04.jsonl' });
  const cStair = classifyCadSourceRecords(makeSyntheticStairRecords(), { label: 'opaque_05.jsonl' });
  const cMep = classifyCadSourceRecords(
    Array.from({ length: 40 }, (_, i) => ({ t: 'LINE', l: 'M-DUCT-SUPPLY', p1: [0, i * 100], p2: [5000, i * 100] })),
    { label: 'opaque_06.jsonl' }
  );

  assert.equal(cArch.role, 'arch_plan');
  assert.equal(cElev.role, 'arch_elev_sec');
  assert.equal(cSched.role, 'arch_notes_schedule');
  assert.equal(cStruct.role, 'struct_framing');
  assert.equal(cStair.role, 'arch_stair_detail');
  assert.equal(cMep.role, 'mep_plan');
});

test('elevation level-table extractor pairs floor labels unanimously and flags competing elevation conflicts', () => {
  assert.equal(normalizeFloorLabelToken('-1F').floorKey, 'B1');
  assert.equal(normalizeFloorLabelToken('首层').floorKey, '1F');
  assert.equal(normalizeFloorLabelToken('屋面层').floorKey, 'RF');

  const elevRecs = makeSyntheticElevationRecords();
  // Inject a competing 2F vote (2 times) to verify conflict reporting without overriding 3-vote consensus
  elevRecs.push({ t: 'TEXT', l: 'A-ELEV-DIM', p: [90000, 4500], v: '2F' });
  elevRecs.push({ t: 'TEXT', l: 'A-ELEV-DIM', p: [91000, 4550], v: '4.500' });
  elevRecs.push({ t: 'TEXT', l: 'A-ELEV-DIM', p: [95000, 4500], v: '2F' });
  elevRecs.push({ t: 'TEXT', l: 'A-ELEV-DIM', p: [96000, 4550], v: '4.500' });

  const table = extractLevelTableFromElevations(elevRecs);
  assert.equal(table.status, 'levels_extracted');
  assert.equal(table.levelCount, 4);
  assert.deepEqual(
    table.levels.map(l => [l.floorKey, l.elevationMm, l.heightToNextMm]),
    [['B1', -4500, 4500], ['1F', 0, 4200], ['2F', 4200, 4200], ['RF', 8400, null]]
  );
  assert.equal(table.totalBuildingHeightMm, 8400);
  assert.equal(table.conflicts.length, 1);
  assert.equal(table.conflicts[0].floorKey, '2F');
  assert.equal(table.conflicts[0].selectedElevationMm, 4200);
  assert.equal(table.conflicts[0].competingElevationMm, 4500);
});

test('structural column legend pairing & foundation inventory parse 22G101 stacked callouts and filter shaft boxes', () => {
  const frameRecs = [
    // True column polyline 500x500 near KZ-4Ba* stacked legend
    { t: 'LWPOLYLINE', l: 'COLU', c: true, pts: [[0, 0], [500, 0], [500, 500], [0, 500]] },
    { t: 'TEXT', l: 'TEXT', p: [600, 450], v: 'KZ-4Ba*' },
    { t: 'TEXT', l: 'TEXT', p: [600, 50], v: '600×700' },
    // Another KZ-4Ba* column elsewhere inheriting 600x700 from legend map
    { t: 'LWPOLYLINE', l: 'COLU', c: true, pts: [[8000, 0], [8500, 0], [8500, 500], [8000, 500]] },
    { t: 'TEXT', l: 'TEXT', p: [8600, 250], v: 'KZ-4Ba*' },
    // Oversized 2000x2000 shaft box on COLU layer without column code -> must be filtered out
    { t: 'LWPOLYLINE', l: 'COLU', c: true, pts: [[20000, 0], [22000, 0], [22000, 2000], [20000, 2000]] }
  ];
  const colRes = extractStructuralColumns(frameRecs);
  assert.equal(colRes.columns.length, 2);
  assert.deepEqual(colRes.columnCodeSizeMap['KZ4BA*'], { widthMm: 600, depthMm: 700 });
  assert.equal(colRes.columns[1].calloutWidthMm, 600);
  assert.equal(colRes.columns[1].calloutDepthMm, 700);

  const foundRes = extractStructuralFoundations(makeSyntheticStructRecords());
  assert.equal(foundRes.pileCount, 2);
  assert.equal(foundRes.capCount, 1);
  assert.deepEqual(foundRes.pileDiametersMm, [800]);
  assert.deepEqual(foundRes.distinctCalloutCodes, ['CT1']);
  assert.ok(foundRes.blockers.length >= 2);
});

test('buildDatumOperations creates validated levels and grids while skipping existing Revit datums', () => {
  const levels = [
    { floorKey: '1F', name: '1F', elevationMm: 0 },
    { floorKey: '2F', name: '2F', elevationMm: 4200 }
  ];
  const gridTable = {
    originGridX: '1',
    originGridY: 'A',
    verticalMm: { '1': 0, '2': 6000 },
    horizontalMm: { A: 0, B: 8000 }
  };
  const res = buildDatumOperations(levels, gridTable, {
    levels: [{ id: 311, name: 'Level 1', elevationMm: 0 }],
    grids: [{ name: '1' }]
  });
  assert.equal(res.matchedLevelCount, 1);
  assert.equal(res.createdLevelCount, 1);
  assert.equal(res.createdGridCount, 3);
  assert.equal(res.skippedExistingGridCount, 1);
  assert.deepEqual(res.skippedExistingGridNames, ['1']);
  assert.doesNotThrow(() => validateOperations(res.operations));
});

test('buildDatumOperations matches existing grids across width, case and whitespace variants', () => {
  const gridTable = {
    verticalMm: { '  ｂ2 ': 0, 'Ａ1': 6000, 'Ｃ3': 12000 },
    horizontalMm: { ' b２': 0, ' c３ ': 8000, ' d４ ': 16000 }
  };
  const existing = [{ name: ' B2 ' }, { name: 'ａ１' }];
  const partial = buildDatumOperations([], gridTable, { grids: existing });
  assert.deepEqual(partial.operations.map(({ operationType, name }) => [operationType, name]), [
    ['create_grid', 'Ｃ3'], ['create_grid', 'd４']
  ]);
  assert.equal(partial.createdGridCount, 2);
  assert.equal(partial.skippedExistingGridCount, 2);
  assert.deepEqual(partial.skippedExistingGridNames, ['ａ１', 'B2']);
  assert.doesNotThrow(() => validateOperations(partial.operations));

  const all = buildDatumOperations([], gridTable, { grids: [...existing, 'Ｄ４', { name: 'c3' }] });
  assert.deepEqual(all.operations, []);
  assert.equal(all.createdGridCount, 0);
  assert.equal(all.skippedExistingGridCount, 4);
  assert.deepEqual(all.skippedExistingGridNames, ['ａ１', 'B2', 'c3', 'Ｄ４']);
});

test('pipeline exports validated foundation and opening pre-batches before dependent operations', async t => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-pipeline-pre-batches-'));
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
  const arch = makeSyntheticArchPlanRecords();
  arch.find(record => record.a?.[0]?.val === 'M1021').a[0].val = 'M1521';
  const ox = 30000;
  const foundation = [
    makeGridBubble('1', ox, -1000), makeGridBubble('2', ox + 6000, -1000),
    makeGridBubble('A', ox - 1000, 0), makeGridBubble('B', ox - 1000, 8000),
    { t: 'TEXT', l: 'TITLE', p: [ox + 3000, -3000], v: 'Footing Plan' },
    { t: 'LWPOLYLINE', l: 'BASE', c: true, pts: [[ox + 900, 2000], [ox + 2100, 2000], [ox + 2100, 2800], [ox + 900, 2800]] }
  ];
  const dimensionParams = { width: { parameterId: -21, name: 'Width' }, height: { parameterId: -22, name: 'Height' } };
  const input = {
    sourceRecords: [
      { role: 'arch_plan', records: arch },
      { role: 'arch_elev_sec', records: makeSyntheticElevationRecords() },
      { role: 'arch_notes_schedule', records: makeSyntheticScheduleRecords() },
      { records: foundation }
    ],
    foundationElevationMm: -5100, outputDir,
    revitCatalog: {
      levels: [-4500, 0, 4200, 8400].map((elevationMm, i) => ({ id: i + 10, elevationMm })),
      defaultWallTypeId: 20, defaultColumnSymbolId: 21, defaultBeamSymbolId: 22, defaultDoorSymbolId: 23,
      defaultWindowSymbolId: 24, doubleDoorSymbolId: 25, defaultFoundationSymbolId: 26,
      doorDimensionParams: dimensionParams, windowDimensionParams: dimensionParams
    }
  };
  const result = await runCadBuildPipeline(input, { allowLocalFs: true, allowArbitraryOutputDir: true });
  assert.equal(result.classification.files[3].role, 'struct_framing');
  assert.equal(result.summary.validationPassRatePct, 100);
  assert.equal(result.foundationInventory.resolvedCapSpec, true);
  assert.equal(result.blockers.some(blocker => blocker.category === 'structural_foundation_spec'), false);
  const manifest = JSON.parse(await fs.readFile(path.join(outputDir, 'manifest.json'), 'utf8'));
  const structure = manifest.executionPlan.stages.find(stage => stage.stageKey === '02_structure');
  const architecture = manifest.executionPlan.stages.find(stage => stage.stageKey === '03_architecture');
  assert.deepEqual(manifest.openingCoverage, result.openingCoverage);
  assert.ok(manifest.openingCoverage.inventoryMatchedCount > 0);
  assert.ok(manifest.openingCoverage.inventoryMatchedCount <= manifest.openingCoverage.placedCount);
  assert.equal(manifest.openingCoverage.perpendicularWallCollisionCount, 0);
  assert.equal(structure.batches[0].batchId, '02_structure_batch_00_foundations');
  assert.equal(architecture.batches[0].batchId, '03_architecture_batch_00_opening_types');
  assert.deepEqual(manifest.openingTypeBindings, result.openingTypeBindings);
  const placed = result.executionPlan.stages.find(stage => stage.stageKey === '03_architecture').batches.slice(1)
    .flatMap(batch => batch.operations).filter(op => op.operationType === 'create_family_instance');
  for (const [mark, symbolId] of [['M1521', 25], ['M1021', 23], ['C1821', 24]]) {
    assert.ok(placed.some(op => op.mark === mark && op.symbolId === symbolId), mark);
  }
  for (const meta of [...structure.batches, ...architecture.batches]) {
    const batch = JSON.parse(await fs.readFile(path.join(outputDir, 'stages', meta.batchId + '.json'), 'utf8'));
    validateOperations(batch.operations);
  }
  const missing = await runCadBuildPipeline({
    ...input, outputDir: undefined, revitCatalog: { ...input.revitCatalog, defaultFoundationSymbolId: null, doubleDoorSymbolId: null }
  });
  assert.ok(missing.blockers.some(blocker => blocker.category === 'revit_catalog_gap' && /OST_StructuralFoundation/.test(blocker.message)));
  assert.equal(missing.summary.structFoundationCapsEmitted, 0);
  assert.equal(missing.openingTypeBindings.some(binding => binding.code === 'M1521'), false);
  assert.equal(missing.executionPlan.stages.flatMap(stage => stage.batches).flatMap(batch => batch.operations)
    .some(op => op.operationType === 'create_family_instance' && op.mark === 'M1521'), false);
});

test('instance Marks are deduplicated across stages and floors with non-digit suffixes', () => {
  const instance = id => ({
    id, operationType: 'create_family_instance', symbolId: 1, mark: 'FIXTURE',
    point: { xMm: 0, yMm: 0, zMm: 0 }
  });
  const plan = buildStagedExecutionPlan({
    foundationStage: { batches: [{ operations: [instance('base_fixture')] }] },
    orchestrationResult: {
      floors: ['LOWER', 'UPPER'].map(key => ({
        floorKey: key,
        stagedBatches: [{ operations: [instance(`fixture_${key}`)] }]
      }))
    }
  });
  assert.ok(plan.stages.every(stage => stage.allBatchesValid));
  const marks = plan.stages.flatMap(stage => stage.batches.flatMap(batch => batch.operations.map(op => op.mark)));
  assert.deepEqual(marks, ['FIXTURE', 'FIXTURE#2x', 'FIXTURE#3x']);
});

test('Stage 4 isolates each stair from other stairs and shaft openings', () => {
  const point = (xMm, yMm) => ({ xMm, yMm, zMm: 0 });
  const stair = id => ({
    id, operationType: 'create_stair', stairTypeId: 3, baseLevelId: 1, topLevelId: 2,
    desiredRisersNumber: 11, treadDepthMm: 260, geometryToleranceMm: 20, landingMode: 'none',
    runs: [{ start: point(0, 0), end: point(2600, 0), widthMm: 1200, risersNumber: 11 }]
  });
  const shaft = {
    id: 'shaft', operationType: 'create_opening', openingKind: 'shaft', baseLevelId: 1, topLevelId: 2,
    hostToleranceMm: 20, boundary: [point(0, 0), point(2800, 0), point(2800, 1400), point(0, 1400)]
  };
  const plan = buildStagedExecutionPlan({
    orchestrationResult: { stairReport: { stagedBatches: [{ operations: [stair('stair_a'), shaft, stair('stair_b')] }] } }
  });
  const stage = plan.stages.find(item => item.stageKey === '04_stairs_and_shafts');
  assert.equal(stage.allBatchesValid, true);
  assert.deepEqual(stage.batches.map(batch => batch.operations.map(op => op.id)), [['stair_a'], ['stair_b'], ['shaft']]);
});

test('pipeline solver defaults disallow wall and beam joins', () => {
  const { solverDefaults } = resolveCatalogBindings({}, {}, []);
  assert.equal(solverDefaults.wallDisallowJoin, true);
  assert.equal(solverDefaults.beamDisallowJoin, true);
});

test('runCadBuildPipeline preserves all five building stages when MEP has no sources', async () => {
  const result = await runCadBuildPipeline({
    sourceRecords: [
      { label: 'f1.jsonl', records: makeSyntheticArchPlanRecords() },
      { label: 'f2.jsonl', records: makeSyntheticElevationRecords() },
      { label: 'f3.jsonl', records: makeSyntheticScheduleRecords() },
      { label: 'f4.jsonl', records: makeSyntheticStructRecords() },
      { label: 'f5.jsonl', records: makeSyntheticStairRecords() }
    ]
  });

  assert.equal(result.status, 'cad_build_pipeline_ready');
  assert.equal(result.summary.allBatchesValid, true);
  assert.equal(result.summary.validationPassRatePct, 100);
  assert.equal(result.summary.completenessScore, 100);
  assert.equal(result.summary.levelCount, 4);
  assert.equal(result.summary.archCalibratedFloorCount, 2);
  assert.equal(result.summary.structAlignedFrameCount, 1);
  assert.ok(result.summary.structBeamsEmitted >= 4);
  assert.equal(result.summary.stairsEmitted, 1);
  assert.equal(result.summary.stairOpeningsEmitted, 1);
  assert.ok(result.summary.totalOperations >= 30);
  assert.deepEqual(result.executionPlan.stages.map(({ stageKey, batchCount, operationCount }) =>
    [stageKey, batchCount, operationCount]), [
    ['01_datums', 1, 9],
    ['02_structure', 1, 5],
    ['03_architecture', 2, 40],
    ['04_stairs_and_shafts', 2, 2],
    ['05_rooms', 2, 2],
    ['06_mep', 0, 0],
    ['07_delivery', 0, 0]
  ]);
  assert.equal(result.summary.mepSourceCount, 0);
  assert.equal(result.summary.mepRunsEmitted, 0);
  assert.equal(result.summary.mepFittingsEmitted, 0);

  // Check every stage passed validateOperations independently
  for (const st of result.executionPlan.stages) {
    assert.equal(st.allBatchesValid, true, `stage ${st.stageKey} failed`);
    for (const b of st.batches) {
      assert.doesNotThrow(() => validateOperations(b.operations), `batch ${b.batchId} invalid`);
    }
  }

  // Markdown report includes key sections
  const md = renderBuildPipelineMarkdownReport(result);
  assert.match(md, /商业级 CAD → RVT 端到端自动建模流水线报告/);
  assert.match(md, /1 × A/);
  assert.match(md, /01_datums/);
  assert.match(md, /04_stairs_and_shafts/);
});

test('Stage 3 uses a curtain wall and same-level Stage 2 beams in one synthesized floor plate', async () => {
  const base = 50000;
  const width = 12000;
  const depth = 8000;
  const line = (l, p1, p2) => ({ t: 'LINE', l, p1, p2 });
  const architecture = makeSyntheticArchPlanRecords().filter(record => record.l !== 'A-WALL' || record.p1[0] < base);
  for (const shift of [0, 200]) {
    architecture.push(line('A-WALL', [base + shift, 0], [base + shift, depth]));
    architecture.push(line('A-WALL', [base, shift], [base + 4300, shift]));
    architecture.push(line('A-WALL', [base + 5700, shift], [base + width, shift]));
  }
  architecture.push(line('A-CURTAIN', [base + width, 0], [base + width, depth]));
  const framing = makeSyntheticStructRecords().filter(record =>
    record.l !== 'BEAM' || (record.p1[1] === record.p2[1] && record.p1[1] > 25000) ||
      (record.p1[0] === record.p2[0] && Math.abs(record.p1[0] - 106000) <= 150));
  for (const x of [100000, 106000, 112000]) {
    for (const y of [20000, 28000]) {
      framing.push({ t: 'LWPOLYLINE', l: 'COLU', c: true,
        pts: [[x - 200, y - 200], [x + 200, y - 200], [x + 200, y + 200], [x - 200, y + 200]] });
    }
  }
  const result = await runCadBuildPipeline({
    sourceRecords: [
      { role: 'arch_plan', records: architecture },
      { role: 'struct_framing', records: framing },
      { role: 'arch_elev_sec', records: makeSyntheticElevationRecords() }
    ],
    solverDefaults: { curtainWallLayers: ['A-CURTAIN'] },
    autoPlaceRooms: false
  });
  const stage = key => result.executionPlan.stages.find(item => item.stageKey === key);
  const operations = key => stage(key).batches.filter(batch => batch.floorKey === '2F').flatMap(batch => batch.operations);
  const structure = operations('02_structure');
  assert.equal(structure.filter(op => op.operationType === 'create_structural_beam').length, 2);
  const arch = operations('03_architecture');
  assert.ok(arch.some(op => op.operationType === 'create_wall' && op.id.startsWith('cw_')));
  const slabs = arch.filter(op => op.operationType === 'create_floor');
  assert.equal(slabs.length, 1);
  const loop = slabs[0].boundary;
  const area = loop.reduce((sum, p, i) => {
    const q = loop[(i + 1) % loop.length];
    return sum + p.xMm * q.yMm - q.xMm * p.yMm;
  }, 0) / 2;
  assert.ok(area > 0.85 * width * depth);
  assert.equal(result.summary.validationPassRatePct, 100);
});

test('roof plan batches distinguish perimeter parapets from a closed penthouse core', async () => {
  const offset = 50000;
  const architecture = makeSyntheticArchPlanRecords().filter(record => /A-GRID/.test(record.l) &&
    (record.p?.[0] ?? record.p1?.[0]) >= offset - 2000);
  architecture.push(
    { t: 'TEXT', l: 'A-TEXT', p: [offset + 6000, -4500], v: '屋面层平面图' },
    ...makeRectWallBox(offset + 4000, 3000, offset + 7500, 5600, 200)
  );
  const perimeter = makeRectWallBox(offset, 0, offset + 12000, 8000, 200);
  for (const [roofPerimeter, semanticHeight, expectedHeight, expectedWallCount] of [
    [perimeter, undefined, 1200, 4],
    [perimeter, 1350, 1350, 4],
    [perimeter.slice(0, 2), 1350, 1350, 1],
    [[], 1350, undefined, 0]
  ]) {
    const elevation = makeSyntheticElevationRecords();
    if (semanticHeight) elevation.push({ t: 'TEXT', l: 'A-TEXT', p: [0, 9600], v: `女儿墙高${semanticHeight}mm` });
    const result = await runCadBuildPipeline({
      sourceRecords: [{ role: 'arch_plan', records: [...architecture, ...roofPerimeter] },
        { role: 'arch_elev_sec', records: elevation }],
      solverDefaults: { wallLayers: ['A-WALL'] }, autoPlaceRooms: false
    });
    const stage = result.executionPlan.stages.find(item => item.stageKey === '03_architecture');
    const batches = stage.batches.filter(batch => batch.floorKey === 'RF');
    const walls = batches.flatMap(batch => batch.operations).filter(op => op.operationType === 'create_wall');
    assert.equal(walls.length, expectedWallCount + 4, JSON.stringify(result.blockers));
    const outer = walls.filter(wall => Math.hypot(wall.end.xMm - wall.start.xMm, wall.end.yMm - wall.start.yMm) > 6000);
    assert.equal(outer.length, expectedWallCount);
    assert.ok(outer.every(wall => wall.heightMm === expectedHeight));
    assert.ok(walls.filter(wall => !outer.includes(wall)).every(wall => wall.heightMm === 3600));
    for (const batch of batches) validateOperations(batch.operations);
  }
});

test('facade zoning reaches each floor solver and packages valid exterior face paint', async () => {
  const inputZone = { directions: ['+X'], materialId: 51 };
  const catalogZone = { directions: ['+X'], materialId: 52 };
  const revitCatalog = { defaultColumnSymbolId: 31, defaultWallTypeId: 32, wallTypes: [{ id: 32, widthMm: 200 }],
    facadeFinishZones: [catalogZone], facadeDefaultColumnMaterialId: 53,
    facadeDefaultBeamMaterialId: 54, paintFacadeBeamSoffits: true, paintFacadeColumnRevealCheeks: true };
  const binds = resolveCatalogBindings({}, {}, [], revitCatalog, {
    facadeFinishZones: [], facadeDefaultBeamMaterialId: 55,
    paintFacadeBeamSoffits: false, paintFacadeColumnRevealCheeks: false
  }).solverDefaults;
  assert.deepEqual(binds.facadeFinishZones, []);
  assert.equal(binds.exteriorColumnFinishMaterialId, 53);
  assert.equal(binds.exteriorBeamFinishMaterialId, 55);
  assert.equal(binds.paintBeamSoffits, false);
  assert.equal(binds.paintColumnRevealCheeks, false);

  const sourceRecords = [
    { role: 'arch_plan', records: makeSyntheticArchPlanRecords() },
    { role: 'arch_elev_sec', records: makeSyntheticElevationRecords() }
  ];
  for (const directInput of [true, false]) {
    const result = await runCadBuildPipeline({ sourceRecords, revitCatalog,
      ...(directInput && { facadeFinishZones: [inputZone], paintFacadeColumnRevealCheeks: false }) });
    const stage = result.executionPlan.stages.find(s => s.stageKey === '03_architecture');
    assert.equal(stage.allBatchesValid, true, JSON.stringify(result.executionPlan.validationErrors));
    const paintedFloors = new Set();
    for (const batch of stage.batches) {
      validateOperations(batch.operations);
      const paints = batch.operations.filter(op => op.operationType === 'paint_face');
      assert.ok(paints.every(op => op.faceFilter === 'normal' && op.elementId.startsWith('@')));
      if (paints.some(op => op.materialId === (directInput ? 51 : 52))) paintedFloors.add(batch.floorKey);
      if (directInput) assert.ok(paints.every(op => op.materialId !== 52));
    }
    assert.equal(paintedFloors.size, 2);
  }
});

test('louver pattern planning uses explicit material identity and keeps pattern and binding in the first architecture batch', async () => {
  const semanticReport = { openings: { louverTypeCount: 1 } };
  const revitCatalog = { defaultWallTypeId: 32, wallTypes: [{ id: 32, widthMm: 200 }],
    louverWindowSymbolId: 59, louverMaterialId: 60 };
  const operations = buildLouverPatternOperations(semanticReport, revitCatalog);
  assert.deepEqual(operations.map(op => op.operationType), ['create_fill_pattern', 'set_material_appearance']);
  assert.equal(operations[0].target, 'Model');
  assert.equal(operations[0].gridSpacingMm, 150);
  assert.equal(operations[0].angleDegrees, 0);
  assert.equal(operations[1].materialId, 60);
  assert.equal(operations[1].surfaceForegroundPatternId, `@${operations[0].id}`);
  validateOperations(operations);

  const existingPattern = { ...revitCatalog, louverMaterialHasModelPattern: true };
  assert.deepEqual(buildLouverPatternOperations(semanticReport, existingPattern), []);
  assert.deepEqual(buildLouverPatternOperations(semanticReport, revitCatalog, { autoConfigureLouverPattern: false }), []);
  assert.deepEqual(buildLouverPatternOperations(semanticReport, revitCatalog, { louverMaterialId: '60' }), []);
  const override = buildLouverPatternOperations(semanticReport, existingPattern, {
    louverMaterialId: 61, louverPatternName: '水平条纹', louverPatternColor: { red: 60, green: 60, blue: 60 }
  });
  assert.equal(override[0].name, '水平条纹');
  assert.equal(override[1].materialId, 61);
  validateOperations(override);
  assert.equal(parseCliArgs(['--no-louver-pattern']).autoConfigureLouverPattern, false);
  assert.equal(parseCliArgs(['--no-merge-slabs']).mergeAdjacentContours, false);

  const schedule = makeSyntheticScheduleRecords();
  schedule.find(record => record.v === 'C1821').v = 'LBY1821';
  const input = { sourceRecords: [
    { role: 'arch_plan', records: makeSyntheticArchPlanRecords() },
    { role: 'arch_notes_schedule', records: schedule }
  ] };
  const configured = await runCadBuildPipeline({ ...input, revitCatalog });
  const architecture = configured.executionPlan.stages.find(stage => stage.stageKey === '03_architecture');
  assert.ok(architecture.batches.length > 1);
  assert.deepEqual(architecture.batches[0].operations, operations);
  assert.equal(architecture.batches[0].selfContained, true);
  assert.equal(configured.summary.validationPassRatePct, 100);

  const unrelatedCatalog = { louverWindowSymbolId: 59, facadeDefaultColumnMaterialId: 60 };
  assert.deepEqual(buildLouverPatternOperations(semanticReport, unrelatedCatalog), []);
  const unconfigured = await runCadBuildPipeline({ ...input, revitCatalog: unrelatedCatalog });
  assert.equal(unconfigured.warnings.length, 1);
  assert.match(unconfigured.warnings[0], /louverMaterialId/);
  assert.equal(unconfigured.summary.validationPassRatePct, 100);
  assert.equal(unconfigured.executionPlan.stages.some(stage => stage.batches.some(batch =>
    batch.operations.some(op => op.operationType === 'create_fill_pattern' || op.operationType === 'set_material_appearance'))), false);
});

test('commercial CLI writes manifest.json, report.md, and stages/*.json from disk directory with obfuscated filenames', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-cad-pipeline-cli-'));
  const inDir = path.join(tmpRoot, 'in');
  const outDir = path.join(tmpRoot, 'out');
  await fs.mkdir(inDir, { recursive: true });

  const dumpJsonl = async (name, recs) => {
    await fs.writeFile(path.join(inDir, name), recs.map(r => JSON.stringify(r)).join('\n'), 'utf8');
  };
  await dumpJsonl('sheet_alpha.jsonl', makeSyntheticArchPlanRecords());
  await dumpJsonl('sheet_beta.jsonl', makeSyntheticElevationRecords());
  await dumpJsonl('sheet_gamma.jsonl', makeSyntheticScheduleRecords());
  await dumpJsonl('sheet_delta.jsonl', makeSyntheticStructRecords());
  await dumpJsonl('sheet_epsilon.jsonl', makeSyntheticStairRecords());

  try {
    let stdout = '';
    let stderr = '';
    const code = await runCli(['--input', inDir, '--output', outDir, '--json'], {
      stdout: { write: (s) => { stdout += s; } },
      stderr: { write: (s) => { stderr += s; } }
    });
    assert.equal(code, 0, `CLI exited non-zero: ${stderr}`);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, 'cad_build_pipeline_ready');
    assert.equal(parsed.summary.allBatchesValid, true);
    assert.ok(parsed.writtenArtifacts.stageFileCount >= 5);

    const manifest = JSON.parse(await fs.readFile(path.join(outDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.summary.totalOperations, parsed.summary.totalOperations);
    assert.equal(manifest.catalogBinding.boundLevels.length, manifest.catalogBinding.boundLevelCount);
    assert.ok(manifest.catalogBinding.boundLevels.some(level =>
      level.isSyntheticLevelId && Number.isFinite(level.elevationMm)));
    const report = await fs.readFile(path.join(outDir, 'report.md'), 'utf8');
    assert.match(report, /PASS \(100%\)/);

    const stageFiles = await fs.readdir(path.join(outDir, 'stages'));
    assert.ok(stageFiles.some(f => f.startsWith('01_datums_batch_')));
    assert.ok(stageFiles.some(f => f.startsWith('02_structure_batch_')));
    assert.ok(stageFiles.some(f => f.startsWith('03_architecture_batch_')));
    assert.ok(stageFiles.some(f => f.startsWith('04_stairs_and_shafts_batch_')));
    assert.ok(stageFiles.some(f => f.startsWith('05_rooms_batch_')));

    // Verify CLI help & argument parser
    assert.equal(parseCliArgs(['--help']).help, true);
    assert.throws(() => parseCliArgs(['--max-ops', '5000']), /\[50, 1000\]/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('live_revit_catalog mode binds real native IDs and missing-elevation fallback raises P0 blocker', async () => {
  const liveCatalog = {
    levels: [
      { id: 101, name: 'B1', elevationMm: -4500 },
      { id: 102, name: '1F', elevationMm: 0 },
      { id: 103, name: '2F', elevationMm: 4200 },
      { id: 104, name: 'RF', elevationMm: 8400 }
    ],
    grids: [{ name: '1' }, { name: '2' }, { name: '3' }, { name: 'A' }, { name: 'B' }],
    wallTypes: [{ id: 201, widthMm: 200 }],
    defaultWallTypeId: 201,
    defaultColumnSymbolId: 301,
    defaultBeamSymbolId: 302,
    defaultDoorSymbolId: 401,
    doubleDoorSymbolId: 402,
    fireDoorSymbolId: 403,
    defaultWindowSymbolId: 501,
    louverWindowSymbolId: 502,
    curtainWallTypeId: 205,
    railingTypeId: 601,
    floorTypeId: 701,
    roofTypeId: 702,
    stairTypeId: 801
  };
  const liveRes = await runCadBuildPipeline({
    sourceRecords: [
      { label: 'a.jsonl', records: makeSyntheticArchPlanRecords() },
      { label: 'b.jsonl', records: makeSyntheticElevationRecords() },
      { label: 'c.jsonl', records: makeSyntheticScheduleRecords() },
      { label: 'd.jsonl', records: makeSyntheticStructRecords() },
      { label: 'e.jsonl', records: makeSyntheticStairRecords() }
    ],
    revitCatalog: liveCatalog
  });
  assert.equal(liveRes.catalogBinding.catalogMode, 'live_revit_catalog');
  assert.equal(liveRes.catalogBinding.readyForLiveRevitExecution, true);
  // All levels & grids already exist in liveCatalog -> Stage 1 datums batch is empty (0 redundant creates)
  assert.equal(liveRes.executionPlan.stages[0].operationCount, 0);
  // Emitted stair uses native stairTypeId=801 and native levelIds 102->103
  const stairOp = liveRes.executionPlan.stages[3].batches[0].operations.find(o => o.operationType === 'create_stair');
  assert.equal(stairOp.stairTypeId, 801);
  assert.equal(stairOp.baseLevelId, 102);
  assert.equal(stairOp.topLevelId, 103);

  // Missing elevation drawings triggers explicit fallback synthesis + P0 blocker
  const noElevRes = await runCadBuildPipeline({
    sourceRecords: [{ label: 'only_plan.jsonl', records: makeSyntheticArchPlanRecords() }],
    defaultFloorHeightMm: 3900
  });
  assert.equal(noElevRes.levelTable.status, 'levels_synthesized_fallback');
  assert.ok(noElevRes.blockers.some(b => b.severity === 'P0' && b.category === 'missing_elevation_drawings'));
  assert.equal(noElevRes.summary.allBatchesValid, true);
});

test('manifest surfaces live catalog material and wall gaps for the operations being planned', async t => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-catalog-gaps-'));
  t.after(() => fs.rm(outputDir, { recursive: true, force: true }));
  const curtainLayer = 'A-CURTAIN';
  const curtain = { t: 'LINE', l: curtainLayer, p1: [12000, 1000], p2: [12000, 7000] };
  const liveCatalog = {
    defaultBeamSymbolId: 1, defaultColumnSymbolId: 2, defaultWallTypeId: 3, curtainWallTypeId: 4,
    catalogDiagnostics: {
      beamSteelOnlyFallback: true, columnSteelOnlyFallback: true,
      curtainWallBareDefault: true, interiorWallOnlyFallback: true
    }
  };
  const input = {
    sourceRecords: [
      { role: 'arch_plan', records: [...makeSyntheticArchPlanRecords(), curtain] },
      { role: 'arch_elev_sec', records: makeSyntheticElevationRecords() }
    ],
    solverDefaults: { curtainWallLayers: [curtainLayer] }
  };
  const result = await runCadBuildPipeline({ ...input, liveCatalog, outputDir }, { allowArbitraryOutputDir: true });
  const manifest = JSON.parse(await fs.readFile(result.writtenArtifacts.manifestPath, 'utf8'));
  assert.equal(manifest.catalogBinding.catalogMode, 'live_revit_catalog');
  assert.equal(manifest.catalogBinding.readyForLiveRevitExecution, false);
  const mismatch = manifest.blockers.filter(item => item.category === 'revit_catalog_material_mismatch');
  assert.equal(mismatch.length, 1);
  assert.equal(mismatch[0].severity, 'P1');
  assert.match(mismatch[0].message, /矩形混凝土梁 \.rfa/);
  assert.match(mismatch[0].message, /矩形混凝土柱 \.rfa/);
  const gaps = manifest.blockers.filter(item => item.severity === 'P1' && item.category === 'revit_catalog_gap');
  assert.ok(gaps.some(item => /没有网格和竖梃/.test(item.message)));
  assert.ok(gaps.some(item => /外墙已回退到内墙/.test(item.message)));

  const steel = await runCadBuildPipeline({
    ...input, revitCatalog: liveCatalog, solveFloors: false,
    solverDefaults: { ...input.solverDefaults, structuralMaterial: 'steel' }
  });
  assert.ok(steel.blockers.some(item => /外墙已回退到内墙/.test(item.message)));
  assert.ok(steel.blockers.every(item => item.category !== 'revit_catalog_material_mismatch' &&
    !/没有网格和竖梃/.test(item.message)));
});

test('a bare curtain type gets one controlled grid and border-mullion batch before placement', async () => {
  const [defaultWallTypeId, curtainWallTypeId, defaultCurtainMullionTypeId] =
    Array.from({ length: 3 }, (_, i) => i + 1);
  const curtainLayer = 'A-CURTAIN';
  const architecture = makeSyntheticArchPlanRecords();
  const { p1: [x, y], p2: [end] } = architecture.find(record =>
    record.t === 'LINE' && record.l === 'A-WALL' && record.p1[1] === record.p2[1]);
  const length = Math.abs(end - x);
  architecture.push({ t: 'LINE', l: curtainLayer, p1: [x, y + length / 4], p2: [x + length / 6, y + length / 4] });
  const input = {
    sourceRecords: [
      { role: 'arch_plan', records: architecture },
      { role: 'arch_elev_sec', records: makeSyntheticElevationRecords() }
    ],
    solverDefaults: { curtainWallLayers: [curtainLayer] },
    revitCatalog: {
      defaultWallTypeId, curtainWallTypeId, defaultCurtainMullionTypeId,
      catalogDiagnostics: { curtainWallBareDefault: true }
    }
  };
  const result = await runCadBuildPipeline(input);
  const stage = result.executionPlan.stages.find(item => item.stageKey === '03_architecture');
  const setups = stage.batches.flatMap(batch => batch.operations).filter(op => op.operationType === 'configure_curtain_wall_type');
  assert.equal(setups.length, 1);
  const [setup] = setups;
  assert.equal(setup.wallTypeId, curtainWallTypeId);
  assert.equal(setup.verticalGridLayout, 'maximum_spacing');
  assert.equal(setup.horizontalGridLayout, 'maximum_spacing');
  for (const axis of ['vertical', 'horizontal']) {
    for (const slot of ['Interior', 'Border1', 'Border2']) {
      assert.equal(setup[`${axis}${slot}MullionTypeId`], defaultCurtainMullionTypeId);
    }
  }
  const setupBatch = stage.batches.findIndex(batch => batch.operations.includes(setup));
  const firstCurtainBatch = stage.batches.findIndex(batch => batch.operations.some(op =>
    op.operationType === 'create_wall' && op.wallTypeId === curtainWallTypeId));
  assert.ok(setupBatch >= 0 && firstCurtainBatch > setupBatch);
  assert.deepEqual(stage.batches[setupBatch].operations, [setup]);
  assert.ok(stage.batches.every(batch => batch.valid && batch.selfContained));
  assert.ok(result.blockers.every(blocker => !/没有网格和竖梃/.test(blocker.message)));

  const preconfigured = await runCadBuildPipeline({ ...input, revitCatalog: {
    ...input.revitCatalog, catalogDiagnostics: { curtainWallBareDefault: false }
  } });
  assert.ok(preconfigured.executionPlan.stages.flatMap(item => item.batches)
    .every(batch => batch.operations.every(op => op.operationType !== 'configure_curtain_wall_type')));
});

test('revit.cad.build_pipeline is registered in live MCP stdio server tool list', async () => {
  const mcpDir = path.resolve(import.meta.dirname, '..');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(mcpDir, 'revit-custom.mjs'), '--profile=full'],
    cwd: mcpDir
  });
  const client = new Client({ name: 'cad-build-pipeline-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const names = new Set(tools.map(t => t.name));
    assert.ok(names.has('revit_cad_build_pipeline'), 'expected revit_cad_build_pipeline to be registered');
    assert.ok(names.has('revit_cad_orchestrate_multistory'));
    assert.ok(names.has('revit_cad_align_structure'));
    assert.ok(names.has('revit_cad_solve_stairs'));
  } finally {
    await client.close();
  }
});
