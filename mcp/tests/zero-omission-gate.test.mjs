
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { extractCadSemantics } from '../cad-semantic-extractor.mjs';
import { evaluateZeroOmission, nativeCompletenessOptionsSchema } from '../zero-omission-gate.mjs';

const mm = (xMm,yMm) => ({xMm,yMm});
const documentIdentity = 'a'.repeat(32);
const revision = 4;
const rawSheet = [{t:'TEXT',h:'A1',v:'二层平面图',p:[0,0]},
  {t:'TEXT',h:'A2',l:'ROOM-NAME',v:'Room A',p:[10,20]}];
async function bundle() {
  const {expectedScopeLedger} = await extractCadSemantics({
    scopeOptions:{coordinateFrame:'revit-internal-mm'},primitives:rawSheet,
  });
  assert.ok(expectedScopeLedger.items.some(x=>x.kind==='level'&&x.status==='confirmed'));
  const {scopeDigest}=expectedScopeLedger;
  return {documentIdentity,revision,scopeDigest,expectedScopeLedger,
    nativeReadback:{complete:true,verified:true,coordinateFrame:'revit-internal-mm',
      documentIdentity,documentRevision:revision,scopeDigest,
      levels:[{id:1,name:'2F',elevationMm:3300}],rooms:[{id:2,name:'RoomA',levelId:1,xMm:10,yMm:20,closed:true,areaM2:9}],
      coverage:{ratio:1,expectedM2:20,coveredM2:20,threshold:0.9,meetsThreshold:true,uncoveredBounds:[]},
      issues:[]}};
}
test('complete ledger and model evidence can pass; changing scope or revision fails closed',async()=>{
  const a=await bundle();
  const pass=evaluateZeroOmission(a);
  assert.equal(pass.readyForIssue,true,JSON.stringify(pass));
  for (const variant of [
    {...a, revision:revision+1},
    {...a, scopeDigest:'b'.repeat(64)},
    {...a, nativeReadback:{...a.nativeReadback,complete:false}},
    {...a, expectedScopeLedger:{...a.expectedScopeLedger,items:[]}},
  ]) assert.equal(evaluateZeroOmission(variant).readyForIssue,false);
});
test('known P0 in fast is a stage list, in precision is a location-bound blocker',async()=>{
  const a=await bundle();
  a.nativeReadback.issues.push({severity:'P0',code:'OPENING_OFFSET_3D',elementId:20,coordinates:mm(0,10),measuredMm:75});
  const fast=evaluateZeroOmission({...a,modelingMode:'fast'});
  assert.equal(fast.blocking,false);
  assert.equal(fast.readyForIssue,false);
  assert.match(fast.title,/阶段/);
  const precision=evaluateZeroOmission(a);
  assert.equal(precision.blocking,true);
  assert.equal(precision.readyForIssue,false);
  assert.deepEqual(precision.findings[0].coordinates,mm(0,10));
  assert.match(precision.markdown,/0, 10/);
});
test('only exact structured exemption for observed instance and offset resolves this finding',async()=>{
  const a=await bundle();
  a.nativeReadback.issues.push({severity:'P0',code:'OPENING_OFFSET_3D',elementId:20,coordinates:mm(0,10),measuredMm:75});
  const declaration={issueCode:'OPENING_OFFSET_3D',elementId:20,reasonCategory:'approved_offset',
    coordinates:mm(0,10),measuredMm:75,cadHandles:['F01A'],basis:'Confirmed signed architectural detail'};
  for (const changed of [{...declaration,measuredMm:65},{...declaration,coordinates:mm(0,30)},{...declaration,elementId:21}]){
    assert.equal(evaluateZeroOmission({...a,constructionExemptions:[changed]}).readyForIssue,false);
  }
  const accepted=evaluateZeroOmission({...a,constructionExemptions:[declaration]});
  assert.equal(accepted.readyForIssue,true,JSON.stringify(accepted));
  assert.equal(accepted.waived.length,1);
});
test('2D symbol unknown keeps result unknown even with no measured drift',async()=>{
  const a=await bundle();
  a.nativeReadback.issues.push({severity:'unknown',code:'OPENING_SYMBOL_UNVERIFIED',elementId:20,coordinates:mm(0,10)});
  const result=evaluateZeroOmission(a);
  assert.equal(result.status,'unknown');
  assert.equal(result.readyForIssue,false);
});
export { bundle };

test('complete native audit envelopes require consistent inner and outer document pins and coverage',async()=>{
  const a=await bundle();
  const receipt={documentIdentity,documentRevision:revision,auditScope:'full',auditCoverage:{completeness:true},
    completenessAudit:a.nativeReadback};
  assert.equal(evaluateZeroOmission({...a,nativeReadback:receipt}).readyForIssue,true);
  for(const patch of [{documentIdentity:'b'.repeat(32)},{documentRevision:1},{auditScope:'overview'},
    {auditCoverage:{completeness:false}},{completenessAudit:{...a.nativeReadback,documentRevision:1}}]){
    const result=evaluateZeroOmission({...a,nativeReadback:{...receipt,...patch}});
    assert.equal(result.readyForIssue,false);
    assert.equal(result.uncertainties[0].code,'scope_or_revision_mismatch');
  }
});

test('report groups repeated unknowns, shows measured values and counts coverage once per floor',async()=>{
  const a=await bundle();
  const area={minXMm:10,minYMm:20,maxXMm:40,maxYMm:90};
  a.nativeReadback.coverage={ratio:.75,coveredM2:15,expectedM2:20,threshold:.9,meetsThreshold:false,
    uncoveredBounds:[area,{...area,minXMm:40,maxXMm:70}]};
  a.nativeReadback.issues.push({code:'OPENING_OFFSET_3D',severity:'P0',elementId:19,relatedId:20,
    coordinates:mm(100.00000001,200),measuredMm:-120});
  for(let i=0;i<220;i++) a.nativeReadback.issues.push({
    code:'OPENING_SYMBOL_UNVERIFIED',severity:'unknown',elementId:1000+i,message:'private path and notes'});
  const result=evaluateZeroOmission(a);
  assert.equal(result.unresolvedOmissionCount,2);
  assert.equal(result.uncertainties.length,220);
  assert.equal(result.coverageSummary.uncoveredM2,5);
  assert.equal(result.coverageSummary.locationCount,2);
  assert.equal(result.reviewGroups.find(g=>g.code==='OPENING_SYMBOL_UNVERIFIED').count,220);
  assert.match(result.markdown,/75\.00%/);
  assert.match(result.markdown,/220/);
  assert.match(result.markdown,/-120/);
  assert.match(result.markdown,/100, 200/);
  assert.doesNotMatch(JSON.stringify(result),/private path and notes/);
  assert.ok(result.markdown.length<5000);
});

test('non-object coverage, inconsistent revisions and contradictory or stale pins cannot produce issue-ready evidence',async()=>{
  const a=await bundle();
  for (const change of [{coverage:true},{revision:revision+1},{coverage:'ok'},
    {coverage:{...a.nativeReadback.coverage,uncoveredBounds:[{}]}}, {issues:[null]}]) {
    const result=evaluateZeroOmission({...a,nativeReadback:{...a.nativeReadback,...change}});
    assert.equal(result.readyForIssue,false,JSON.stringify(change));
  }
});

test('CAD location includes the first actual gap and its dimensions, not the start of the original wall',async()=>{
  const a=await bundle();
  const primitives=[rawSheet[0],{t:'LINE',h:'A9',l:'A-WALL',p1:[100,0],p2:[3000,0]}];
  const {expectedScopeLedger}=await extractCadSemantics({scopeOptions:{coordinateFrame:'revit-internal-mm'},primitives});
  const {scopeDigest}=expectedScopeLedger;
  const wall=(id,x1,x2)=>({id,levelId:1,startXMm:x1,startYMm:0,endXMm:x2,endYMm:0,thicknessMm:200});
  const r=evaluateZeroOmission({...a,scopeDigest,expectedScopeLedger,nativeReadback:{...a.nativeReadback,
    scopeDigest,walls:[wall(1,100,1400),wall(2,1800,3000)]}});
  assert.equal(r.findings[0].gapLengthMm,400);
  assert.deepEqual(r.findings[0].gapStart,mm(1400,0));
  assert.deepEqual(r.findings[0].gapEnd,mm(1800,0));
  assert.match(r.markdown,/1400, 0/);
  assert.match(r.markdown,/400 mm/);
});

test('half-paved floor cannot pass from empty issue array, missing region stays locatable',async()=>{
  const a=await bundle();
  const box={minXMm:0,minYMm:20,maxXMm:300,maxYMm:450};
  a.nativeReadback.coverage={ratio:0.5,coveredM2:10,expectedM2:20,threshold:0.9,meetsThreshold:false,uncoveredBounds:[box]};
  const gate=evaluateZeroOmission(a);
  assert.equal(gate.status,'Blocker');
  assert.equal(gate.readyForIssue,false);
  assert.deepEqual(gate.findings.find(x=>x.code==='FLOOR_COVERAGE_LOW').boundsMm,{min:mm(0,20),max:mm(300,450)});
});


test('native batch cursor contract rejects malformed token or offset',()=>{
  const token='a'.repeat(32);
  assert.equal(nativeCompletenessOptionsSchema.safeParse({}).success,true);
  assert.equal(nativeCompletenessOptionsSchema.safeParse({wallContactBatchToken:token,wallContactBatchOffset:96}).success,true);
  for(const invalid of [{wallContactBatchToken:'bad'},{wallContactBatchOffset:-1},{wallContactBatchOffset:1.2},
    {wallContactBatchOffset:12001}])assert.equal(nativeCompletenessOptionsSchema.safeParse(invalid).success,false);
});
test('partial/mismatched native contact batches cannot authorize delivery even with optimistic top-level flags',async()=>{
  const a=await bundle();
  const finished={token:'a'.repeat(32),manifestHash:'b'.repeat(64),documentIdentity,revision,total:757,next:757,
    complete:true,status:'complete',unverified:[],contacts:[]};
  assert.equal(evaluateZeroOmission({...a,nativeReadback:{...a.nativeReadback,wallContactBatch:finished}}).readyForIssue,true);
  for(const wallContactBatch of [null,{...finished,next:96},{...finished,complete:false},{...finished,revision:revision+1},
    {...finished,documentIdentity:'c'.repeat(32)},{...finished,manifestHash:'bad'},{...finished,unverified:[{lowerId:1,upperId:2}]},{...finished,sideContacts:{}},{...finished,total:0,next:0,sideContacts:[{}]}])
    assert.equal(evaluateZeroOmission({...a,nativeReadback:{...a.nativeReadback,wallContactBatch}}).readyForIssue,false);
});

test('manifest v2 side proofs are complete, finite, unique, and match the native top-level aggregate',async()=>{
  const a=await bundle();
  const p={hostId:11,branchId:12,u0:10,u1:210,z0:0,z1:2900,areaM2:.58};
  const q={hostId:13,branchId:14,u0:20,u1:220,z0:0,z1:2900,areaM2:.58};
  const finished={manifestVersion:2,token:'a'.repeat(32),manifestHash:'b'.repeat(64),documentIdentity,revision,total:2,next:2,
    complete:true,status:'complete',unverified:[],contacts:[],sideContacts:[p,q]};
  const run=(batch,side)=>evaluateZeroOmission({...a,nativeReadback:{...a.nativeReadback,wallContactBatch:batch,wallSideContinuations:side}});
  assert.equal(run(finished,[q,p]).readyForIssue,true);
  assert.equal(run({...finished,total:0,next:0,sideContacts:[]},[]).readyForIssue,true);
  const {sideContacts:discard,...missing}=finished;
  for(const [batch,side] of [[missing,[p,q]],[finished,undefined],[{...finished,sideContacts:{}},[p,q]],
    [{...finished,sideContacts:[{}]},[{}]],[{...finished,sideContacts:[p,p]},[p,p]],[finished,[p,p]],
    [finished,[p]],[finished,[p,{...q,branchId:15}]],[finished,[p,{...q,areaM2:.59}]],
    [{...finished,sideContacts:[{...p,hostId:0}]},[{...p,hostId:0}]],
    [{...finished,sideContacts:[{...p,hostId:12}]},[{...p,hostId:12}]],
    [{...finished,sideContacts:[{...p,z1:Infinity}]},[{...p,z1:Infinity}]],
    [{...finished,sideContacts:[{...p,u1:p.u0}]},[{...p,u1:p.u0}]],
    [{...finished,sideContacts:[{...p,areaM2:.59}]},[{...p,areaM2:.59}]],
    [{...finished,manifestVersion:3},[p,q]], [{...finished,manifestVersion:undefined},[p,q]]])
    assert.equal(run(batch,side).readyForIssue,false,JSON.stringify([batch,side]));
  const {manifestVersion:version,sideContacts:contacts,...legacy}=finished;
  assert.equal(evaluateZeroOmission({...a,nativeReadback:{...a.nativeReadback,wallContactBatch:legacy}}).readyForIssue,true);
  assert.equal(run(legacy,[p,q]).readyForIssue,false);
  assert.equal(evaluateZeroOmission({...a,nativeReadback:{...a.nativeReadback,wallContactBatch:{...legacy,sideContacts:[]}}}).readyForIssue,false);
  assert.equal(evaluateZeroOmission({...a,nativeReadback:{...a.nativeReadback,wallSideContinuations:[p]}}).readyForIssue,false);
});
