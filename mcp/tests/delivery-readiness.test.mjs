import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryReadiness,readinessInputShape} from '../delivery-readiness.mjs';
import {z} from 'zod';

const scopeDigest='a'.repeat(32), revision=4, sha256='b'.repeat(64);
const envelope={scopeDigest,revision,sha256,complete:true};
const coverage={...envelope,checked:10,expected:10};
const audit=()=>({scopeDigest,revision,evidence:{
  clashes:{...coverage,hardClashes:0,warnings:0},
  clearance:{...coverage,lowestMm:2200},
  mep:{...coverage,openEnds:0,islands:0,oneWay:0},
  ifc:{...coverage,identityCovered:10,identityConflicts:0,schema:'IFC4',inventoryScope:'allDisciplines'},
  boq:{...coverage,missing:0,inventoryScope:'allDisciplines'},
  drawing:{...coverage,awaitingReview:0,overlaps:0,outOfBounds:0},
  bridge:{sha256,complete:true,schemaVersion:1,readOnly:true,scope:'current-core-completed-authenticated-commands',
    loadedVersion:'0.6.1',hotReloadHostAvailable:true,hotReloadReady:false,
    bridge:{completed:10,failed:0,recentSampleCount:10,recentFailures:0,recentMaxDurationMs:5}}
}});
test('complete equal-revision evidence yields seven verified checks and both output formats',()=>{
  const args=audit();
  assert.equal(z.object(readinessInputShape).strict().safeParse(args).success,true);
  const out=deliveryReadiness(args);
  assert.equal(out.modelAccess,false);
  assert.equal(out.ready,true);
  assert.deepEqual(out.totals,{Blocker:0,Warning:0,Pass:7,unknown:0});
  assert.equal(out.items.every(i=>i.evidenceRef===sha256),true);
  assert.equal(out.markdown.split('\n').length,9);
  assert.match(out.evidenceBoundary,/not_authenticated/);
});
test('proven collision in a partial scan still blocks; checked-only pass is unverified',()=>{
  const args=audit();
  args.evidence.clashes.checked=4;
  args.evidence.clashes.hardClashes=2;
  const out=deliveryReadiness(args);
  const row=out.items[0];
  assert.equal(out.status,'Blocker');
  assert.equal(row.gapCount,6);
  assert.deepEqual(row.checks.map(x=>x.status),['Blocker','unverified']);
});
test('unknown evidence cannot be made a pass by overrides; stale source has no quality verdict',()=>{
  const args=audit();
  delete args.evidence.clashes;
  args.evidence.clearance.revision--;
  args.evidence.ifc.schema='IFC2X3';
  args.evidence.boq.inventoryScope='legacy';
  args.evidence.mep.complete=false;
  assert.deepEqual(deliveryReadiness(args).items.slice(0,5).map(i=>i.reason),
    ['missing_evidence','scope_or_revision_mismatch','incomplete_coverage','insufficient_discipline_or_ifc_scope','insufficient_discipline_or_ifc_scope']);
  const blank=deliveryReadiness({scopeDigest,revision});
  assert.equal(blank.totals.unknown,7);
  assert.equal(blank.ready,false);
});
test('threshold overrides report effective limit, retain hard identity and drawing guards',()=>{
  const args=audit();
  args.evidence.mep.openEnds=3;
  args.evidence.bridge.bridge.failed=args.evidence.bridge.bridge.recentFailures=1;
  assert.equal(deliveryReadiness(args).status,'Warning');
  args.thresholds={maxOpenEnds:3,maxBridgeRecentFailures:1};
  assert.equal(deliveryReadiness(args).ready,true);
  args.evidence.drawing.overlaps=1;
  args.evidence.ifc.identityConflicts=1;
  assert.equal(deliveryReadiness(args).totals.Blocker,2);
  assert.throws(()=>deliveryReadiness({...args,thresholds:{minHeadroomMm:2199}}),{code:'invalid_readiness_input'});
});
test('coverage inconsistencies, invalid digests, and unknown fields cannot leak input',()=>{
  const args=audit();
  args.evidence.ifc.identityCovered=11;
  args.evidence.bridge.bridge.recentSampleCount=0;
  args.evidence.clearance.lowestMm=undefined;
  assert.equal(deliveryReadiness(args).totals.unknown,3);
  args.evidence.clashes.sha256='private notes or path';
  assert.throws(()=>deliveryReadiness(args),e=>e.code==='invalid_readiness_input'&&!e.message.includes('private'));
  const clean=audit(); clean.evidence.bridge.bridge.lastErrorCategory='private error contents';
  assert.equal(JSON.stringify(deliveryReadiness(clean)).includes('private error contents'),false);
});
test('empty and partially absent IFC cannot mint passes or count an unscanned item as confirmed missing',()=>{
  const args=audit();
  args.evidence.ifc.checked=8;
  args.evidence.ifc.identityCovered=8;
  const row=deliveryReadiness(args).items.find(i=>i.key==='ifc');
  assert.equal(row.status,'unknown');
  assert.equal(row.gapCount,2);
  assert.equal(row.checks.some(c=>c.metric==='missing_identity'),false);
  args.evidence.ifc.checked=10;
  assert.equal(deliveryReadiness(args).status,'Blocker');
  args.evidence.boq.expected=args.evidence.boq.checked=0;
  assert.equal(deliveryReadiness(args).items.find(i=>i.key==='boq').status,'unknown');
});
const closure=()=>({...envelope,specialFamilyFit:{expected:2,checked:2,defects:0},
  endpointConstruction:{expected:8,checked:8,defects:0},sheetVisual:{expected:10,checked:10,defects:0},
  matchedUniqueIds:10,unmatchedIds:0,duplicateIds:0});
test('fast and legacy readiness are never formal issue authority',()=>{
  for(const modelingMode of [undefined,'fast']){
    const report=deliveryReadiness({...audit(),modelingMode,precisionClosure:closure()});
    assert.equal(report.ready,true);
    assert.equal(report.formalIssueReady,false);
  }
  assert.throws(()=>deliveryReadiness({...audit(),modelingMode:'third'}),{code:'invalid_readiness_input'});
});
test('precision needs current complete five-dimensional closure evidence',()=>{
  const args={...audit(),modelingMode:'precision'};
  assert.equal(deliveryReadiness(args).status,'unknown');
  args.precisionClosure=closure();
  const withoutCompleteness=deliveryReadiness(args);
  assert.equal(withoutCompleteness.items.find(x=>x.key==='precisionClosure').status,'Pass');
  assert.equal(withoutCompleteness.items.find(x=>x.key==='zeroOmission').status,'unknown');
  assert.equal(withoutCompleteness.formalIssueReady,false);
  args.precisionClosure.revision--;
  assert.equal(deliveryReadiness(args).status,'unknown');
  for(const key of ['specialFamilyFit','endpointConstruction','sheetVisual']){
    args.precisionClosure=closure();
    args.precisionClosure[key].checked--;
    assert.equal(deliveryReadiness(args).status,'unknown');
    args.precisionClosure[key].defects++;
    assert.equal(deliveryReadiness(args).status,'Blocker');
  }
});
test('precision cannot use thresholds or equal totals to hide warnings and mismatches',()=>{
  for(const change of [a=>a.precisionClosure.duplicateIds++,a=>a.precisionClosure.matchedUniqueIds--,
    a=>a.precisionClosure.unmatchedIds++,a=>a.evidence.clashes.warnings++,a=>a.evidence.drawing.awaitingReview++]){
    const args={...audit(),modelingMode:'precision',precisionClosure:closure(),thresholds:{maxWarnings:9,maxDrawingReview:9}};
    change(args);
    assert.equal(deliveryReadiness(args).ready,false);
    assert.equal(deliveryReadiness(args).formalIssueReady,false);
  }
});
const boqItem=report=>report.items.find(i=>i.key==='boq');
test('BOQ health is opt-in, reports explicit known counts, and preserves the legacy result',()=>{
  const args=audit();
  const legacy=deliveryReadiness(args);
  assert.deepEqual(boqItem(legacy).checks,[{metric:'missing_quantities',value:0,op:'<=',limit:0,status:'Pass'}]);
  assert.equal(Object.hasOwn(legacy.thresholds,'maxBoqHealthBlockers'),false);
  assert.equal(Object.hasOwn(legacy.thresholds,'maxBoqMissingHost'),false);
  assert.doesNotMatch(legacy.markdown,/zero_quantity_bodies|opening_area_uncalibrated|health_blockers|missing_host/);
  Object.assign(args.evidence.boq,{missingHostCount:0,zeroQuantityCount:0,openingAreaUncalibrated:2,healthWarnings:3,healthBlockers:0});
  const observed=deliveryReadiness(args);
  assert.equal(boqItem(observed).status,'Warning');
  assert.equal(observed.thresholds.maxBoqHealthBlockers,0);
  assert.equal(observed.thresholds.maxBoqMissingHost,0);
  assert.match(observed.markdown,/missing_host 0/);
  assert.match(observed.markdown,/zero_quantity_bodies 0/);
  assert.match(observed.markdown,/opening_area_uncalibrated 2/);
  assert.match(observed.markdown,/health_warnings 3/);
  assert.match(observed.markdown,/health_blockers 0/);
});
test('missing hosts, all-zero quantities and BOQ health blockers are strict only in precision',()=>{
  for(const [field,metric] of [['missingHostCount','missing_host'],['zeroQuantityCount','zero_quantity_bodies'],
    ['healthBlockers','health_blockers']]){
    const args=audit();
    args.evidence.boq[field]=1;
    const warning=deliveryReadiness({...args,modelingMode:'fast'});
    assert.equal(boqItem(warning).status,'Warning');
    assert.equal(warning.status,'Warning');
    for(const mode of ['fast','precision']){
      const report=deliveryReadiness({...args,modelingMode:mode,precisionClosure:closure()});
      const row=boqItem(report);
      assert.equal(row.status,mode==='precision'?'Blocker':'Warning',field);
      assert.deepEqual(row.checks.find(c=>c.metric===metric),{metric,value:1,op:'<=',limit:0,status:row.status});
      assert.match(report.markdown,new RegExp(metric+' 1'));
      assert.equal(report.readyForIssue,false);
    }
  }
  for(const field of ['openingAreaUncalibrated','healthWarnings']){
    const args={...audit(),modelingMode:'precision',precisionClosure:closure()};
    args.evidence.boq[field]=1;
    assert.equal(boqItem(deliveryReadiness(args)).status,'Warning');
  }
});
test('BOQ health rejects unsafe values and forged tolerances; partial evidence stays fail-closed',()=>{
  for(const field of ['missingHostCount','zeroQuantityCount','openingAreaUncalibrated','healthWarnings','healthBlockers']){
    for(const value of [-1,.1,Number.MAX_SAFE_INTEGER+1,'0',null]){
      const args=audit();
      args.evidence.boq[field]=value;
      assert.throws(()=>deliveryReadiness(args),{code:'invalid_readiness_input'},field);
    }
  }
  for(const field of ['maxBoqHealthBlockers','maxBoqMissingHost']){
    assert.throws(()=>deliveryReadiness({...audit(),thresholds:{[field]:1}}),{code:'invalid_readiness_input'},field);
    assert.equal(deliveryReadiness({...audit(),thresholds:{[field]:0}}).thresholds[field],0);
  }
  for(const field of ['missingHostCount','zeroQuantityCount']){
    const args=audit();
    args.evidence.boq[field]=11;
    const row=boqItem(deliveryReadiness(args));
    assert.equal(row.status,'unknown');
    assert.equal(row.reason,'inconsistent_counts');
  }
  const args={...audit(),modelingMode:'precision',precisionClosure:closure()};
  Object.assign(args.evidence.boq,{checked:4,missingHostCount:0,healthBlockers:1});
  const partial=boqItem(deliveryReadiness(args));
  assert.equal(partial.status,'Blocker');
  assert.equal(partial.checks.find(c=>c.metric==='missing_host').status,'unverified');
  assert.equal(partial.gapCount,6);
  args.evidence.boq.revision--;
  assert.deepEqual(boqItem(deliveryReadiness(args)).checks,[]);
});
test('public offline tool lists read-only and returns a report with no bridge config',async()=>{
  const [{Client},{StdioClientTransport},{mkdtemp,rm},{tmpdir},path]=await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('node:fs/promises'),import('node:os'),import('node:path')]);
  const dir=await mkdtemp(path.join(tmpdir(),'delivery-readiness-'));
  const client=new Client({name:'readiness-contract',version:'1.0.0'});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],stderr:'pipe',
      env:{REVIT_AI_CONFIG:path.join(dir,'not-configured.json')}}));
    // getTool must succeed without a native backend
    const tools=(await client.listTools()).tools;
    for(const name of ['revit_delivery_readiness','revit_cad_revision_diff','revit_cad_vertical_alignment','revit_coordination_route_preflight']) {
      const tool=tools.find(t=>t.name===name);
      assert.equal(tool?.annotations.readOnlyHint,true,name);
      assert.equal(tool.annotations.destructiveHint,false,name);
    }
    const response=await client.callTool({name:'revit_delivery_readiness',arguments:{scopeDigest,revision}});
    assert.notEqual(response.isError,true);
    assert.equal(JSON.parse(response.content[0].text).totals.unknown,7);
    const withBoqHealth={...audit(),modelingMode:'precision'};
    withBoqHealth.evidence.boq.healthBlockers=1;
    const guarded=await client.callTool({name:'revit_delivery_readiness',arguments:withBoqHealth});
    assert.notEqual(guarded.isError,true);
    assert.equal(boqItem(JSON.parse(guarded.content[0].text)).status,'Blocker');
  } finally {
    await client.close();
    await rm(dir,{recursive:true,force:true});
  }
});
test('optional PDF vector receipt adds an eighth check without changing legacy input',()=>{
  const args=audit();
  const counts={blankPages:0,outOfFrameTexts:0,textOverlaps:0,severeTextOverlaps:0,fontWarnings:0,noteWarnings:0};
  assert.equal(deliveryReadiness(args).items.length,7);
  args.pdfQa={schemaVersion:1,sha256:'c'.repeat(64),verdict:'clean',pageCount:10,counts};
  const good=deliveryReadiness(args);
  assert.equal(good.ready,true);
  assert.equal(good.totals.Pass,8);
  assert.equal(good.items.at(-1).evidenceRef,args.pdfQa.sha256);
  assert.equal(good.items.at(-1).source,'revit_pdf_qa.deliveryReceipt');
});
test('PDF font warnings, critical issues and partial evidence remain distinct',()=>{
  const args=audit();
  const counts={blankPages:0,outOfFrameTexts:0,textOverlaps:0,severeTextOverlaps:0,fontWarnings:1,noteWarnings:0};
  args.pdfQa={sha256,verdict:'findings',pageCount:10,counts};
  assert.equal(deliveryReadiness(args).status,'Warning');
  for(const field of ['blankPages','outOfFrameTexts','severeTextOverlaps']){
    args.pdfQa.counts={...counts,[field]:1,textOverlaps:field==='severeTextOverlaps'?1:0};
    assert.equal(deliveryReadiness(args).status,'Blocker',field);
  }
  args.pdfQa.verdict='partial';
  assert.equal(deliveryReadiness(args).status,'unknown');
  args.pdfQa.verdict='clean';
  assert.equal(deliveryReadiness(args).items.at(-1).reason,'inconsistent_pdf_verdict');
  args.pdfQa={sha256,verdict:'clean'};
  assert.equal(deliveryReadiness(args).status,'unknown');
  assert.throws(()=>deliveryReadiness({...args,pdfQa:{...args.pdfQa,rawText:'untrusted'}}),{code:'invalid_readiness_input'});
});

const idsReceipt=()=>({
  schemaVersion:1,ifcSha256:'e'.repeat(64),idsSha256:'f'.repeat(64),verdict:'pass',
  specificationCount:3,passedSpecifications:2,failedSpecifications:0,partialSpecifications:0,
  applicableEntities:12,failedEntities:0
});
test('optional IDS evidence keeps the seven legacy checks and coexists with PDF',()=>{
  const args=audit();
  assert.equal(deliveryReadiness(args).items.length,7);
  args.idsAudit=idsReceipt();
  const result=deliveryReadiness(args);
  assert.equal(result.items.length,8);
  assert.equal(result.status,'Pass');
  assert.equal(result.items.at(-1).evidenceRef,args.idsAudit.ifcSha256);
  assert.equal(result.items.at(-1).idsEvidenceRef,args.idsAudit.idsSha256);
  args.pdfQa={schemaVersion:1,sha256,verdict:'clean',pageCount:1,counts:{
    blankPages:0,outOfFrameTexts:0,textOverlaps:0,severeTextOverlaps:0,fontWarnings:0,noteWarnings:0}};
  assert.equal(deliveryReadiness(args).totals.Pass,9);
});
test('verified failed IDS cardinality blocks even with no failing element sample',()=>{
  const args={...audit(),idsAudit:{...idsReceipt(),verdict:'fail',applicableEntities:0,
    passedSpecifications:0,failedSpecifications:1,partialSpecifications:1}};
  const row=deliveryReadiness(args).items.at(-1);
  assert.equal(row.status,'Blocker');
  assert.equal(row.gapCount,1);
  assert.equal(row.checks[0].value,1);
  assert.equal(deliveryReadiness(args).ready,false);
});
test('partial, unverified or contradictory IDS receipts can never pass',()=>{
  const args=audit();
  for(const [changes,reason] of [
    [{verdict:'partial',partialSpecifications:1,failedEntities:1},'incomplete_ids_coverage'],
    [{passedSpecifications:0},'no_verified_ids_specification'],
    [{passedSpecifications:4},'inconsistent_ids_counts_or_verdict'],
    [{partialSpecifications:1},'inconsistent_ids_counts_or_verdict'],
    [{failedEntities:1},'inconsistent_ids_counts_or_verdict'],
    [{verdict:'fail'},'inconsistent_ids_counts_or_verdict'],
    [{verdict:'partial',failedSpecifications:1},'inconsistent_ids_counts_or_verdict']
  ]){
    const report=deliveryReadiness({...args,idsAudit:{...idsReceipt(),...changes}});
    assert.equal(report.status,'unknown');
    assert.equal(report.items.at(-1).reason,reason);
    assert.equal(report.ready,false);
  }
  assert.throws(()=>deliveryReadiness({...args,idsAudit:{...idsReceipt(),localFile:'private'}}),{code:'invalid_readiness_input'});
});


test('formal issue hard-gates zero omissions while fast uses the same nonblocking evidence',async()=>{
  const {extractCadSemantics}=await import('../cad-semantic-extractor.mjs');
  const {expectedScopeLedger}=await extractCadSemantics({
    scopeOptions:{coordinateFrame:'revit-internal-mm'},
    primitives:[{t:'TEXT',h:'A1',v:'二层平面图',p:[0,0]},
      {t:'TEXT',h:'A2',l:'ROOM-NAME',v:'Room A',p:[10,20]}],
  });
  const {scopeDigest:pin}=expectedScopeLedger, documentIdentity='a'.repeat(32);
  const a=audit();
  a.scopeDigest=pin;
  for (const e of Object.values(a.evidence)) if (e.scopeDigest) e.scopeDigest=pin;
  a.precisionClosure={...closure(),scopeDigest:pin};
  a.modelingMode='precision';
  a.completeness={documentIdentity,expectedScopeLedger,nativeReadback:{
    complete:true,verified:true,documentIdentity,documentRevision:revision,scopeDigest:pin,
    coordinateFrame:'revit-internal-mm',levels:[{id:1,name:'2F',elevationMm:3300}],
    rooms:[{id:2,name:'RoomA',levelId:1,xMm:10,yMm:20,closed:true,areaM2:9}],
    issues:[],coverage:{ratio:1,expectedM2:20,coveredM2:20,threshold:0.9,meetsThreshold:true,uncoveredBounds:[]},
  }};
  const pass=deliveryReadiness(a);
  assert.equal(pass.readyForIssue,true,JSON.stringify(pass));
  a.completeness.nativeReadback.issues.push({code:'WALL_END_GAP',severity:'P0',elementId:12,
    relatedId:13,coordinates:{xMm:120,yMm:300},measuredMm:330});
  const blocked=deliveryReadiness(a);
  assert.equal(blocked.readyForIssue,false);
  assert.equal(blocked.status,'Blocker');
  assert.equal(blocked.completeness.findings[0].measuredMm,330);
  const fast=deliveryReadiness({...a,modelingMode:'fast'});
  assert.equal(fast.ready,true);
  assert.equal(fast.readyForIssue,false);
  assert.equal(fast.stageOmissions.blocking,false);
  assert.equal(fast.stageOmissions.findings[0].code,'WALL_END_GAP');
});
