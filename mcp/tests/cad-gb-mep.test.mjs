import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCadEvidence, parseGravityPipeEvidence, classifyGbCadLayer, parseGbCadSpec, reviewGbCadMep } from '../cad-gb-mep.mjs';
import { runCadPreflight, cadPreflightRequestSchema } from '../cad-preflight.mjs';

const regions = [
  { id:'L1', name:'首层平面图', min:[0,0], max:[500,500] },
  { id:'D1', name:'节点大样', min:[250,250], max:[400,400] },
  { id:'S1', name:'设备表', min:[501,0], max:[600,500] }
];
const line = (h,l,p1,p2) => ({t:'LINE',h,l,p1,p2});
const label = (h,l,p,v) => ({t:'MTEXT',h,l,p,v});
const sample = [
  line('1','给水',[10,20],[110,20]),
  label('2','给水注释',[25,22],'DN100'),
  line('3','暖通-送风',[10,50],[110,50]),
  label('4','暖通',[15,51],'500x320'),
  line('5','弱电-桥架',[10,80],[110,80]),
  label('6','弱电',[15,81],'CT300×100'),
  line('7','强电-线管',[10,110],[110,110]),
  label('8','强电',[15,111],'SC25'),
  line('9','暖通',[245,245],[280,280]),
  label('A','图签',[20,22],'DN125'),
  label('B','给水',[525,20],'DN200'),
  {t:'INSERT',h:'C',l:'0',p:[13,14],b:'TCH_PIPE'},
  {t:'ACAD_PROXY_ENTITY',h:'D',l:'0'},
  {...label('E','给水',[25,20],'DN150'),fb:'nested-definition'},
  line('F','风管',[1000,0],[1100,0])
];
test('normalizes Chinese layer semantics and nominal specifications without resolving ambiguous labels', () => {
  assert.equal(classifyGbCadLayer('强电桥架'), 'power');
  assert.equal(classifyGbCadLayer('给排水-暖通'), 'ambiguous');
  assert.deepEqual(parseGbCadSpec('规格 ＤＮ１００'), {kind:'pipe',nominalMm:100});
  assert.equal(parseGbCadSpec('DN100 / DN125'), null);
  assert.equal(parseGbCadSpec('500x320x200'), null);
});
test('review binds native JSONL labels only inside an evidence-backed plan, excludes details and flags proxies', () => {
  const r=reviewGbCadMep({entities:sample,regions,maxBindingDistance:5});
  assert.deepEqual(r.bindings.map(x=>[x.routeId,x.labelId,x.spec]), [
    ['1','2',{kind:'pipe',nominalMm:100}],['3','4',{kind:'rectangular',widthMm:500,heightMm:320}],
    ['5','6',{kind:'tray',widthMm:300,heightMm:100}],['7','8',{kind:'conduit',nominalMm:25}]
  ]);
  assert.deepEqual(r.rows.slice(8).map(x=>x.reason??x.status),['detail','frame','schedule','plan','missing-geometry','plan','no-confirmed-plan-region']);
  assert.equal(r.proxyCount,2);
  assert.match(r.proxyGuidance,/Tianzheng/);
});
test('overlapping plan evidence, tied labels and bounded pair budget fail closed', () => {
  const s=[...sample,label('10','给水',[25,18],'DN50')];
  assert.equal(reviewGbCadMep({entities:s,regions,maxBindingDistance:5}).unresolved[0].reason,'equidistant-labels');
  const overlapping=[...regions,{id:'2',kind:'plan',min:[1,1],max:[150,150]}];
  assert.equal(reviewGbCadMep({entities:s,regions:overlapping,maxBindingDistance:5}).routeCount,0);
  assert.equal(reviewGbCadMep({entities:s,regions,maxBindingDistance:5,maxPairChecks:1}).bindingStatus,'budget-exhausted');
  assert.equal(reviewGbCadMep({entities:s,regions,maxBindingDistance:5,maxPairChecks:1}).bindings.length,0);
  assert.equal(reviewGbCadMep({entities:s,maxBindingDistance:5}).bindings.length,0);
  const titleOnly=reviewGbCadMep({entities:[label('PLAN','0',[5,5],'首层给排水平面图'),...s],maxBindingDistance:5});
  assert.deepEqual(titleOnly.regionTitleHints.map(x=>[x.id,x.kind]),[['PLAN','plan']]);
  assert.equal(titleOnly.routeCount,0);
});
test('preflight accepts explicit review options and discloses missing geometry', async () => {
  const gbMepReview=cadPreflightRequestSchema.gbMepReview.parse({regions,maxBindingDistance:5});
  const result=await runCadPreflight({preflightData:{entities:sample},gbMepReview});
  assert.equal(result.gbMepReview.bindings.length,4);
  assert.equal((await runCadPreflight({preflightData:{insunits:4},gbMepReview})).gbMepReview.bindingStatus,'incomplete-geometry');
});

for(const [style,layer,block,leader,system] of [
  ['Chinese','地下二层·消防水·喷淋','直立喷淋头','喷淋 DN65','sprinkler'],
  ['English','Level 05::PLUMB::DOMESTIC COLD WATER','DCW METER','Domestic cold water DN:65','domestic-cold-water'],
  ['abbreviated','B2F_P_SPRK','SPKL_HEAD','SPRK\\PDN65','sprinkler'],
  ['mixed','３Ｆ｜ＭＥＰ／消火栓','FH-箱体','消火栓：ＤＮ＿６５','hydrant']
]) test('preflight resolves route, block and leader: '+style,async()=>{
  const entities=[line('1',layer,[10,10],[100,10]),
    {t:'INSERT',h:'2',l:'0',b:block,p:[10,10]},
    {t:'MLEADER',h:'3',l:'0',v:leader,p:[20,12]}];
  const result=await runCadPreflight({preflightData:{entities},gbMepReview:{regions,maxBindingDistance:5}});
  const r=result.gbMepReview;
  assert.deepEqual(r.rows.map(x=>x.system),[system,system,system]);
  assert.equal(r.bindings[0].system,system);
  assert.equal(r.bindings[0].spec.nominalMm,65);
});
test('conflicting disciplines, same-domain service conflicts and damaged names never bind',()=>{
  assert.equal(classifyGbCadLayer('PIPELINE_SAMPLE_DUCTILE'), 'unknown');
  assert.equal(classifyGbCadLayer('B1_DCw_DHW'), 'ambiguous');
  assert.equal(classifyGbCadLayer('B1-ELV-CT-POWER'), 'ambiguous');
  assert.equal(classifyGbCadLayer('水管\u0000DN20'), 'ambiguous');
  assert.equal(parseGbCadSpec('DN-65'),null);
  assert.equal(parseGbCadSpec({text:'DN50'}),null);
  const entities=[line('1','DCW',[10,10],[100,10]),
    label('2','0',[20,11],'DHW DN65'), label('3','DCW',[20,12],'SPRK DN50'),
    {t:'INSERT',h:'4',l:'消火栓',b:'SPKL',p:[20,10]}];
  const r=reviewGbCadMep({entities,regions,maxBindingDistance:5});
  assert.equal(r.bindings.length,0);
  assert.equal(r.rows[3].reviewReason,'conflicting-evidence');
  entities[0].l='PIPE';
  entities[2].l='0';
  assert.equal(reviewGbCadMep({entities,regions,maxBindingDistance:5}).unresolved[0].reason,'conflicting-system-labels');
});

test('drainage tokens respect boundaries and reject mixed services',()=>{
  for(const layer of ['雨水管线','雨水井','B1_YS_PIPE','Y-PIPE','Y1-Y2','STORMWATER']) {
    assert.equal(resolveCadEvidence(layer).system,'stormwater',layer);
  }
  for(const layer of ['污水管','废水','WS_管线','W-井','W12','SANITARY']) {
    assert.equal(resolveCadEvidence(layer).system,'sanitary',layer);
  }
  for(const t of ['WINDOW','YARD','WAYS','OWS','WATER','SYSTEM','36 W','YELLOW']) {
    assert.equal(resolveCadEvidence(t).system,null,t);
  }
  assert.equal(resolveCadEvidence('WS','Y1').reviewReason,'conflicting-evidence');
  assert.equal(resolveCadEvidence('雨水','生活给水').reviewReason,'conflicting-evidence');
});

test('gravity diameters, invert elevations, slope ratios, wells and interval IDs are independent of strict spec parsing',()=>{
  for(const t of ['DN600','De600','d600','Φ600','φ600','%%C600']) {
    assert.equal(parseGravityPipeEvidence(t).diameterMm,600,t);
    if (t!=='DN600') assert.equal(parseGbCadSpec(t),null,t);
  }
  for(const s of ['i=0.003','i=3‰','0.3%','坡度：0.3％']) assert.equal(parseGravityPipeEvidence(s).slopeRatio,0.003,s);
  for(const s of ['管内底 -1.235','管底标高:-1.235m','内底标高=-1235mm','底标高-1.235米'])
    assert.equal(parseGravityPipeEvidence(s).invertElevationM,-1.235,s);
  const a=parseGravityPipeEvidence('Y1-Y2 De600 i=3‰ 管内底+1.235');
  assert.deepEqual(a.wellIds,['Y1','Y2']);
  assert.equal(a.system,'stormwater');
  assert.equal(a.diameterMm,600);
  assert.equal(a.invertElevationM,1.235);
  assert.deepEqual(parseGravityPipeEvidence('W2-1').wellIds,['W2-1']);
  const b=parseGravityPipeEvidence('W12 检查井 Φ1000');
  assert.equal(b.diameterMm,null);
  assert.deepEqual(b.wellSizeMm,{diameterMm:1000});
  assert.deepEqual(parseGravityPipeEvidence('雨水井1100*1100').wellSizeMm,{widthMm:1100,heightMm:1100});
  assert.deepEqual(parseGravityPipeEvidence('W12 1100×1100×1.62').wellSizeMm,{widthMm:1100,heightMm:1100,depthRaw:1.62});
  assert.equal(parseGravityPipeEvidence('DN400 DN800').diameterMm,null);
  assert.equal(parseGravityPipeEvidence('DN400 DN800').reviewReason,'multiple-values');
  assert.equal(parseGravityPipeEvidence('WIDTH600').diameterMm,null);
  assert.equal(parseGravityPipeEvidence({}).reviewReason,'invalid-text');
});

test('compact slope is opt-in with a verified legend, never inferred from arbitrary numeric sequences',()=>{
  const text='DN650-32.4-0.8';
  assert.equal(parseGravityPipeEvidence(text).slopeRatio,null);
  const a=parseGravityPipeEvidence(text,{diameterLengthSlopePercent:true});
  assert.equal(a.diameterMm,650);
  assert.equal(a.lengthM,32.4);
  assert.equal(a.slopeRatio,0.008);
  assert.equal(parseGravityPipeEvidence('DN650-32.4-0.8',{diameterLengthSlopePercent:'true'}).slopeRatio,null);
});

test('native review reports drainage labels but never binds a pipe across systems',()=>{
  const r=reviewGbCadMep({regions,maxBindingDistance:10,entities:[
    line('A','YS',[10,20],[110,20]),label('B','WS',[60,20],'W12 DN600 i=3‰')]});
  assert.equal(r.rows[1].gravity.slopeRatio,0.003);
  assert.equal(r.bindings.length,0);
});

test('MCP opt-in gravity samples preserve unknown services without proximity inference or paper-space contamination',async()=>{
  const gbMepReview=cadPreflightRequestSchema.gbMepReview.parse({diameterLengthSlopePercent:true});
  const preflightData={entities:[
    ...Array.from({length:1000},(_,i)=>line(String(i),'0',[0,0],[1,1])),
    label('Z','0',[12,10],'DN350-48.2-0.6'),
    {...label('P','0',[12,11],'DN300-10.1-0.3'),space:'PaperSpace'},
    label('Q','YS-PIPE',[24,15],'d300 i=3‰')
  ]};
  const r=(await runCadPreflight({preflightData,gbMepReview})).gbMepReview;
  assert.equal(r.gravityCount,2);
  assert.equal(r.gravitySamples[0].system,null);
  assert.equal(r.gravitySamples[0].slopeRatio,0.006);
  assert.equal(r.gravitySamples[1].system,'stormwater');
  assert.equal(r.bindings.length,0);
  assert.throws(()=>reviewGbCadMep({diameterLengthSlopePercent:'true'}));
});
