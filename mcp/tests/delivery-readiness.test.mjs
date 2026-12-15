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
test('public offline tool lists read-only and returns a report with no bridge config',async()=>{
  const [{Client},{StdioClientTransport},{mkdtemp,rm},{tmpdir},path]=await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('node:fs/promises'),import('node:os'),import('node:path')]);
  const dir=await mkdtemp(path.join(tmpdir(),'delivery-readiness-'));
  const client=new Client({name:'readiness-contract',version:'1.0.0'});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[path.resolve(import.meta.dirname,'../revit-custom.mjs')],stderr:'pipe',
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
  } finally {
    await client.close();
    await rm(dir,{recursive:true,force:true});
  }
});