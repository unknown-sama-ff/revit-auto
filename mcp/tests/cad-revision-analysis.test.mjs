import test from 'node:test';
import assert from 'node:assert/strict';
import { compareCadRevisions, checkCadAlignment } from '../cad-revision-analysis.mjs';

const point=(key,opts={})=>({key,kind:'立管',xMm:100,yMm:100,spec:'DN 65',system:'生活冷水',elevationMm:120,...opts});
const floor=(items,n=1)=>({levelId:'F'+n,frameId:'shared',floorIndex:n,elevationMm:n*3000,items});
const diff=(a,b,opts={})=>compareCadRevisions({before:floor(a),after:floor(b),...opts});
const align=(...levels)=>checkCadAlignment({levels});
const line=(key,kind)=>({key,kind,xMm:0,yMm:0,end:{xMm:0,yMm:1000}});
function score(results,expected) {
  const hits=results.filter(x=>expected.includes(x)).length;
  assert.equal(hits/results.length,1,'precision');
  assert.equal(hits/expected.length,1,'recall');
  assert.deepEqual(results.sort(),expected.sort());
}
test('CAD revision: independent gold labels include additions, removals and compound edits',()=>{
  const a=['removed','move','resize','both','rename','raise','quiet','zone'].map(k=>point(k));
  const b=[point('new'),point('move',{xMm:106}),point('resize',{spec:'DN80'}),
    point('both',{xMm:180,yMm:40,spec:'DN100'}),point('rename',{system:'DHW'}),
    point('raise',{elevationMm:135}),point('quiet',{kind:'riser',system:'domestic cold water',xMm:100.001,spec:'DN65'}),
    point('zone',{system:'DCW-high'})].reverse();
  const report=diff(a,b);
  score(report.changes.flatMap(c=>c.fields.map(f=>c.key+':'+f)),[
    'removed:deleted','new:added','move:translation','resize:specification','both:translation',
    'both:specification','rename:system','raise:elevation','zone:system']);
  assert.equal(report.readOnly,true);
  assert.equal(report.unchanged,1);
  assert.deepEqual(report.changes.filter(c=>c.impact==='minor_adjustment').map(c=>c.key),['move']);
});
test('CAD revision: Unicode aliases, rectangular duct and submillimetre noise do not trigger work',()=>{
  const a=point('a',{kind:'风管',system:'排烟',spec:'1600 × 400'});
  assert.equal(diff([a],[{...a,xMm:100.49,elevationMm:119.99,kind:'duct',system:'SMOKE_EXHAUST',spec:'1600x400'}]).unchanged,1);
});
test('CAD revision: reversed line is unchanged but geometry edits require review',()=>{
  const a=line('g','grid');
  assert.equal(diff([a],[{...a,yMm:1000,end:{xMm:0,yMm:0}}]).unchanged,1);
  assert.equal(diff([a],[{...a,yMm:50}]).review[0].reason,'shape_changed');
});
test('CAD revision: duplicate identity and conflicting systems are not adds or deletes',()=>{
  const r=diff([point('a'),point('ａ'),point('b',{system:'DCW DHW'})],[]);
  assert.deepEqual(r.review.map(x=>x.reason),['ambiguous_key','conflicting_system']);
  assert.equal(r.changes.length,0);
  assert.equal(r.complete,false);
});
test('CAD revision: frame mismatch, nonfinite coordinates, wrong floor and unsafe tolerance rejected',()=>{
  const a=floor([point('a')]);
  assert.throws(()=>compareCadRevisions({before:a,after:{...a,frameId:'other'}}),/frame_mismatch/);
  assert.throws(()=>compareCadRevisions({before:a,after:floor([],2)}),/level_mismatch/);
  assert.throws(()=>diff([point('a',{xMm:NaN})],[]));
  assert.throws(()=>diff([],[],{toleranceMm:1,minorOffsetMm:0.1}),/minorOffsetMm/);
});
test('CAD alignment: three floors with missing riser, column drift, shaft, wall and reversed grid',()=>{
  const a=point('r'),b=point('c',{kind:'结构柱'}),c=point('s',{kind:'竖井桥架'});
  const g=line('g','轴网'), w=line('w','剪力墙');
  const report=align(floor([a,b,c,g,w]),floor([
    {...a,xMm:103,yMm:104},{...b,xMm:100.001,kind:'column'},c,
    {...g,yMm:2000,end:{xMm:0,yMm:-10}},w],2),floor([{...b,xMm:178},c,g,w],3));
  score(report.checks.map(r=>[r.lower,r.key,r.status].join(':')),[
    'F1:r:offset','F1:c:continuous','F1:s:continuous','F1:g:continuous','F1:w:continuous',
    'F2:r:break','F2:c:break','F2:s:continuous','F2:g:continuous','F2:w:continuous']);
  assert.deepEqual(report.checks[0].offset,{dxMm:3,dyMm:4,distanceMm:5});
  assert.deepEqual(report.checks.filter(x=>x.status==='break').map(x=>x.reason),['missing_above','excess_offset']);
});
test('CAD alignment: do not join through skipped levels, empty evidence, wrong order or same name',()=>{
  const a=floor([point('r')]);
  assert.equal(align(a,floor(a.items,3)).checks[0].reason,'floor_gap');
  assert.equal(align(floor([]),floor([],2)).allAligned,false);
  assert.throws(()=>align(floor([],2),a),/non_ascending/);
  assert.throws(()=>align(a,a),/duplicate_level/);
});
test('CAD alignment: ambiguous identity, missing endpoints, rotated grid and cross-system fail closed',()=>{
  const a=point('r'),g=line('g','grid'),w=point('wall',{kind:'shear wall'}),b=point('v');
  const r=align(floor([a,a,g,w,b]),floor([a,{...g,end:{xMm:1100,yMm:0}},w,{...b,system:'FH'}],2));
  assert.deepEqual(r.checks.map(x=>x.reason),['ambiguous_key','axis_rotated','missing_end','system_mismatch']);
  assert.equal(r.counts.review,4);
});
test('CAD alignment: movement thresholds are inclusive, missing lower end is explicit',()=>{
  const a=point('r');
  const status=x=>align(floor([a]),floor([{...a,xMm:100+x}],2)).checks[0].status;
  assert.equal(status(0.5),'continuous');
  assert.equal(status(20),'offset');
  assert.equal(status(20.001),'break');
  assert.equal(align(floor([]),floor([a],2)).checks[0].reason,'missing_below');
});test('CAD alignment: coincident XY is not native connectivity and span evidence catches Z gaps',()=>{
  const a=point('r',{verticalSpanMm:{bottomMm:3000,topMm:6000}});
  const b=point('r',{verticalSpanMm:{bottomMm:6010,topMm:9000}});
  const noSpan=point('s');
  const unilateral=point('u',{verticalSpanMm:a.verticalSpanMm});
  const continuous=point('c',{verticalSpanMm:a.verticalSpanMm});
  const withB=point('c',{verticalSpanMm:{bottomMm:6000.5,topMm:9000}});
  const r=align(floor([a,noSpan,unilateral,continuous]),floor([b,noSpan,point('u'),withB],2));
  score(r.checks.map(x=>x.key+':'+(x.reason??x.evidence)),[
    'r:vertical_gap','s:planar_only','u:unilateral_vertical_span','c:reviewed_vertical_spans']);
  assert.equal(r.checks[0].status,'break');
  assert.equal(r.checks[0].spanGapMm,10);
  assert.equal(r.checks[3].status,'continuous');
  assert.equal(r.alignmentOnly,true);
  assert.equal(r.nativeConnectivityVerified,false);
});
