import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { callRevit } from '../bridge.mjs';

async function fixture(handler, {oldVersion=false,confirmationMode='chat',features=[], runtimeHealth, handshakeDrops=0} = {}) {
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'revit-bridge-test-'));
  const token='test-only-token-'.repeat(4);
  const sockets=new Set();
  let bridgeInfoCalls=0;
  const bridge=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));
    let buffer='';socket.on('data',chunk=>{
      buffer+=chunk.toString('utf8');const i=buffer.indexOf('\n');if(i<0)return;
      const request=JSON.parse(buffer.slice(0,i));buffer='';
      assert.equal(request.token,token);assert.ok(request.deadlineUnixMs>Date.now());
      if(request.method==='revit.bridge.info') {bridgeInfoCalls++;if(bridgeInfoCalls<=handshakeDrops){socket.end();return;}if(oldVersion)socket.end(JSON.stringify({ok:true,result:{}})+'\n');else send(socket,{protocol:'revit-auto-2027-v2',confirmationMode,features,runtimeHealth});return;}
      handler(request,socket);
    });
  });
  await new Promise(resolve=>bridge.listen(0,'127.0.0.1',resolve));
  const config=path.join(folder,'bridge.json');
  await fs.writeFile(config,JSON.stringify({port:bridge.address().port,token}));
  return {config,get bridgeInfoCalls(){return bridgeInfoCalls;},close:async()=>{for(const s of sockets)s.destroy();await new Promise(r=>bridge.close(r));await fs.rm(folder,{recursive:true,force:true});}};
}
const send=(socket,result)=>socket.end(JSON.stringify({protocol:'revit-auto-2027-v2',ok:true,result})+'\n');

test('scoped audits select one native section, verify pins and preserve older full-only bridges',async()=>{
  const previous=process.env.REVIT_AI_CONFIG;
  for(const modern of [false,true]) {
    const requests=[];
    let wrongScope=false;
    const f=await fixture((request,socket)=>{
      requests.push(request.params);
      const {auditScope}=request.params;
      if (!auditScope) return send(socket,{warningCount:1});
      const full=auditScope==='full',architecture=full||auditScope==='architecture';
      const overview=auditScope!=='completeness',completeness=full||!overview;
      send(socket,{auditScope,documentIdentity:'sample',documentRevision:8,
        auditCoverage:{countsAndWarnings:overview,architectureGeometry:architecture,
          equipmentPorts:full,electricalMarks:full,completeness:wrongScope?!completeness:completeness,
          bimHealth:false,deepSteelGeometry:false},
        ...(overview?{warningCount:1}:{}),...(architecture?{architectureGeometryAudit:{}}:{}),
        ...(completeness?{completenessAudit:{complete:false}}:{})});
    },{features:['mechanical-port-audit-tristate',...(modern?['scoped-model-audit-v1']:[])]});
    try {
      process.env.REVIT_AI_CONFIG=f.config;
      const call=(params,preferredAuditScope)=>callRevit('revit.audit.run',params,undefined,{preferredAuditScope});
      const pins={documentIdentity:'sample',expectedRevision:8};
      const overview=await call(pins,'overview');
      assert.equal(overview.warningCount,1);
      assert.deepEqual(requests[0],modern?{...pins,auditScope:'overview'}:pins);
      assert.ok(!Object.hasOwn(pins,'auditScope'));
      if(!modern){
        await assert.rejects(call({...pins,auditScope:'overview'}),{code:'feature_not_loaded'});
        assert.equal(requests.length,1);
        continue;
      }
      for(const auditScope of ['overview','architecture','completeness','full'])
        assert.equal((await call({...pins,auditScope})).auditScope,auditScope);
      await assert.rejects(call({...pins,auditScope:'overview',deepSteelGeometry:true}),{code:'invalid_audit_scope'});
      await assert.rejects(call({...pins,auditScope:'architecture',completenessOptions:{}}),{code:'invalid_audit_scope'});
      await assert.rejects(call({...pins,auditScope:'completeness',includeBimHealth:true}),{code:'invalid_audit_scope'});
      assert.equal(requests.length,5);
      await assert.rejects(call({...pins,expectedRevision:9,auditScope:'architecture'}),{code:'audit_scope_mismatch'});
      wrongScope=true;
      await assert.rejects(call(pins,'completeness'),{code:'audit_scope_mismatch'});
      assert.equal(requests.length,7);
    } finally {
      if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;
      await f.close();
    }
  }
});

test('read-only runtime health performs only an authenticated bridge-info query',async t=>{
  const sample={schemaVersion:1,readOnly:true,scope:'current-core-completed-authenticated-commands',
    loadedVersion:'0.6.1.0',hotReloadHostAvailable:true,hotReloadReady:false,bridge:{completed:20,failed:1,
      recentSampleCount:20,recentFailures:1,recentMaxDurationMs:23,lastErrorCategory:'busy'}};
  const f=await fixture(()=>assert.fail('Health must not call document/API tools.'),{features:['bridge-runtime-health-v1'],runtimeHealth:sample});
  t.after(f.close);
  const client=new Client({name:'health-test',version:'1'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config}}));
  const tools=await client.listTools();
  assert.equal(tools.tools.find(v=>v.name==='revit_bridge_health')?.annotations?.readOnlyHint,true);
  const outcome=await client.callTool({name:'revit_bridge_health',arguments:{}});
  assert.notEqual(outcome.isError,true);
  assert.deepEqual(JSON.parse(outcome.content[0].text),sample);
  assert.equal(f.bridgeInfoCalls,1);
});


test('quantity tool requires document pins and distinguishes unavailable quantities from zero',async t=>{
  const requests=[];
  const f=await fixture((request,socket)=>{
    requests.push({method:request.method,params:request.params});
    send(socket,{items:[{elementId:5,status:'partial',materials:[{materialId:31,name:'Fixture',areaM2:0,volumeM3:null}]}]});
  },{features:['readonly-material-quantities']});
  t.after(f.close);
  const client=new Client({name:'quantity-test',version:'1'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config}}));
  const name='revit_material_quantities';
  const invalid=await client.callTool({name,arguments:{elementIds:[5],documentIdentity:'fixture'}});
  assert.equal(invalid.isError,true);
  assert.equal(requests.length,0);
  const args={elementIds:[5],documentIdentity:'fixture',expectedRevision:0};
  const result=await client.callTool({name,arguments:args});
  assert.notEqual(result.isError,true);
  const quantity=JSON.parse(result.content[0].text).items[0].materials[0];
  assert.equal(quantity.areaM2,0);
  assert.equal(quantity.volumeM3,null);
  assert.deepEqual(requests,[{method:'revit.material.quantities',params:args}]);
});

test('bridge preserves a native deadline receipt that arrives during transport grace without extending the native deadline',async t=>{
  const requests=[];
  const f=await fixture((request,socket)=>{
    requests.push(request);
    assert.ok(request.deadlineUnixMs<=Date.now()+1100,'Transport grace leaked into the native execution deadline.');
    const timer=setTimeout(()=>{
      if(!socket.destroyed)socket.end(JSON.stringify({protocol:'revit-auto-2027-v2',ok:false,
        error:{code:'request_expired',message:'Native deadline reached; rolled back.',details:{planId:'late-plan',rolledBack:true}}})+'\n');
    },1100);
    t.after(()=>clearTimeout(timer));
  });t.after(f.close);
  const oldConfig=process.env.REVIT_AI_CONFIG,oldTimeout=process.env.REVIT_AI_TIMEOUT_MS;
  process.env.REVIT_AI_CONFIG=f.config;process.env.REVIT_AI_TIMEOUT_MS='1000';
  t.after(()=>{if(oldConfig===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=oldConfig;
    if(oldTimeout===undefined)delete process.env.REVIT_AI_TIMEOUT_MS;else process.env.REVIT_AI_TIMEOUT_MS=oldTimeout;});
  await assert.rejects(callRevit('revit.plan.confirm',{planId:'late-plan'}),error=>error.code==='request_expired'&&error.details?.rolledBack===true);
  assert.equal(requests.length,1);
});

test('bridge disconnect after sending a plan preserves one original recovery query and unknown outcome without retry or parameter leakage',async t=>{
  const requests=[];const f=await fixture((request,socket)=>{
    requests.push(request);
    if(request.method==='revit.plan.get') return send(socket,{status:'committed'});
    socket.end();
  });t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  await assert.rejects(callRevit('revit.plan.confirm',{planId:'original-plan',privateValue:'TEST_DO_NOT_ECHO'}),error=>{
    assert.equal(error.code,'bridge_connection_closed');
    assert.equal(error.details.requestMayHaveBeenSent,true);
    assert.equal(error.details.executionOutcome,'unknown');
    assert.equal(error.details.automaticRetryAllowed,false);
    assert.equal(error.details.requestId,requests[0].requestId);
    assert.deepEqual(error.details.recovery,{method:'revit.plan.get',params:{planId:'original-plan'}});
    assert.equal(JSON.stringify(error.details).includes('TEST_DO_NOT_ECHO'),false);
    const verification=error.details.stallReceipt.postTimeoutVerification;
    assert.equal(verification.committed,true);
    assert.equal(verification.observedStatus,'committed');
    return true;
  });
  assert.deepEqual(requests.map(r=>r.method),['revit.plan.confirm','revit.plan.get']);
  assert.deepEqual(requests[1].params,{planId:'original-plan'});
});

async function withBridge(t, handler, options) {
  const f=await fixture(handler,options);t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
}
test('allowlisted reads reconnect at most twice; native errors never trigger replay',async t=>{
  let calls=0, mode='recover';
  await withBridge(t,(_request,socket)=>{
    calls++;
    if(mode==='native') return socket.end(JSON.stringify({protocol:'revit-auto-2027-v2',ok:false,error:{code:'bridge_connection_closed',message:'Native rejection.'}})+'\n');
    if(mode==='recover'&&calls===3) return send(socket,{ok:true});
    socket.end();
  });
  assert.deepEqual(await callRevit('revit.search',{limit:1}),{ok:true});
  assert.equal(calls,3);
  mode='fail';calls=0;
  await assert.rejects(callRevit('revit.search'),error=>error.details.readOnlyReconnectRetries===2);
  assert.equal(calls,3);
  mode='native';calls=0;
  await assert.rejects(callRevit('revit.search'),/Native rejection/);
  assert.equal(calls,1);
});

test('unavailable write plan falls back to native revision evidence, never a write replay',async t=>{
  const requests=[];
  await withBridge(t,(request,socket)=>{
    requests.push(request.method);
    if(request.method==='revit.context.get') return send(socket,{document:{identity:'fixture',revision:8}});
    socket.end();
  });
  await assert.rejects(callRevit('revit.import.commit',{planId:'import-fixture',documentIdentity:'fixture',expectedRevision:7}),error=>{
    assert.equal(error.details.executionOutcome,'unknown');
    assert.deepEqual(error.details.stallReceipt.postTimeoutVerification,{
      attempted:true, method:'revit.context.get', planId:'import-fixture', verified:false,
      observedRevision:8, expectedRevision:7, documentMatches:true
    });
    return true;
  });
  assert.deepEqual(requests,['revit.import.commit','revit.plan.get','revit.context.get']);
});

test('CAD JSONL export is not replayed even though inline CAD geometry is read-only',async t=>{
  const requests=[];
  await withBridge(t,(request,socket)=>{
    requests.push(request.method);
    if(request.method==='revit.context.get') return send(socket,{document:{identity:'fixture',revision:7}});
    socket.end();
  },{features:['readonly-cad-link-geometry','confined-cad-jsonl-export']});
  await assert.rejects(callRevit('revit.links.cad_geometry',{outputJsonlPath:'fixture-output.jsonl'}),error=>error.details.automaticRetryAllowed===false);
  assert.deepEqual(requests,['revit.links.cad_geometry','revit.context.get']);
});

test('the handshake can reconnect without ever replaying the subsequent write',async t=>{
  const requests=[];
  await withBridge(t,(request,socket)=>{requests.push(request.method);send(socket,{status:'committed'});},{handshakeDrops:2});
  assert.deepEqual(await callRevit('revit.plan.confirm',{planId:'fixture'}),{status:'committed'});
  assert.deepEqual(requests,['revit.plan.confirm']);
});

test('bridge cancellation before sending reports not_sent without a handshake or model request',async t=>{
  const requests=[];const f=await fixture(request=>requests.push(request));t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  const controller=new AbortController();controller.abort();
  await assert.rejects(callRevit('revit.plan.confirm',{planId:'never-sent'},controller.signal),error=>{
    assert.equal(error.code,'bridge_cancelled');
    assert.equal(error.details.requestMayHaveBeenSent,false);
    assert.equal(error.details.executionOutcome,'not_sent');
    assert.equal(error.details.method,'revit.bridge.info');
    assert.equal(error.details.automaticRetryAllowed,false);
    return true;
  });
  assert.equal(f.bridgeInfoCalls,0);assert.equal(requests.length,0);
});

test('bridge.info is queried once instead of being redundantly queried for its own call',async t=>{
  const f=await fixture(()=>{});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  const info=await callRevit('revit.bridge.info');
  assert.equal(info.protocol,'revit-auto-2027-v2');
  assert.equal(f.bridgeInfoCalls,1);
});

test('room previews stop before forwarding when native room creation readback is not loaded',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:['room-boundaries','architecture-primary-readback']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'create_room',levelId:311,xMm:1000,yMm:2000,name:'Office',number:'101'}]}),
    error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes('room-creation-readback'));
  assert.deepEqual(requests,[]);
});

test('reviewed room area stops before forwarding to an older native host',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:['room-creation-readback']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'create_room',levelId:311,xMm:1000,yMm:2000,name:'Office',number:'101',expectedAreaM2:16,areaToleranceM2:0.1}]}),error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes('room-expected-area-gate-v1'));
  assert.deepEqual(requests,[]);
});

test('area room preview stops at host without existing-boundary seal feature',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:['room-creation-readback','room-expected-area-gate-v1']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  await assert.rejects(callRevit('revit.plan.create',{documentIdentity:'reviewed-room-document',expectedRevision:0,operations:[{operationType:'create_room',levelId:311,xMm:1000,yMm:2000,name:'Office',number:'101',expectedAreaM2:16,areaToleranceM2:0.1}]}),error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes('room-existing-boundary-seal-v1'));
  assert.deepEqual(requests,[]);
});

test('area room preview with both gates sends exactly one reviewed write preview',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:['room-creation-readback','room-expected-area-gate-v1','room-existing-boundary-seal-v1']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  const input={documentIdentity:'reviewed-room-document',expectedRevision:0,operations:[{operationType:'create_room',levelId:311,xMm:1000,yMm:2000,name:'Office',number:'101',expectedAreaM2:16,areaToleranceM2:0.1}]};
  assert.equal((await callRevit('revit.plan.create',input)).status,'pending');
  assert.deepEqual(requests.map(request=>request.method),['revit.plan.create']);
  assert.deepEqual(requests[0].params,input);
});

test('room topology probe stops before forwarding to a native host without diagnostic capability',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:['room-creation-readback','room-expected-area-gate-v1','room-existing-boundary-seal-v1','controlled-room-separation']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  const sep={operationType:'create_room_separation',id:'separator',viewId:21,path:[{xMm:0,yMm:0},{xMm:1000,yMm:0}]};
  const probe={operationType:'create_room',dependencies:['separator'],levelId:311,xMm:1000,yMm:2000,name:'Office',number:'101',expectedAreaM2:16,areaToleranceM2:0.1,roomTopologyProbeOnly:true,reviewedViewId:21,reviewedPhaseId:0};
  await assert.rejects(callRevit('revit.plan.create',{documentIdentity:'reviewed-room-document',expectedRevision:0,operations:[sep,probe]}),error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes('native-room-topology-probe-v1'));
  assert.deepEqual(requests,[]);
});

test('a capable room host receives exactly one pinned preview without confirmation',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:['room-creation-readback']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  const input={documentIdentity:'reviewed-room-document',expectedRevision:0,operations:[{operationType:'create_room',levelId:311,xMm:1000,yMm:2000,name:'Office',number:'101'}]};
  assert.equal((await callRevit('revit.plan.create',input)).status,'pending');
  assert.deepEqual(requests.map(request=>request.method),['revit.plan.create']);
  assert.deepEqual(requests[0].params,input);
});

test('read-only bridge identity can be reused only when explicitly enabled',async t=>{
  const f=await fixture((request,socket)=>send(socket,{active:true,document:{identity:'d',revision:0,path:'x.rvt',isModified:false},counts:{}}));t.after(f.close);
  const previousConfig=process.env.REVIT_AI_CONFIG;const previousCache=process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS;
  process.env.REVIT_AI_CONFIG=f.config;process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS='120000';
  t.after(()=>{if(previousConfig===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previousConfig;if(previousCache===undefined)delete process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS;else process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS=previousCache;});
  await callRevit('revit.search',{}); await callRevit('revit.search',{});
  assert.equal(f.bridgeInfoCalls,1);
});
test('explicit read-pin requirements bypass optional cached capability evidence',async t=>{
  const features=['readonly-query-pins'],forwarded=[];
  const f=await fixture((req,socket)=>{forwarded.push(req.method);send(socket,{items:[]});},{features});t.after(f.close);
  const prevConfig=process.env.REVIT_AI_CONFIG,prevCache=process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS;
  process.env.REVIT_AI_CONFIG=f.config;process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS='120000';
  t.after(()=>{if(prevConfig===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=prevConfig;
    if(prevCache===undefined)delete process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS;else process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS=prevCache;});
  // Establish this fixture's capability snapshot instead of inheriting another test's optional cache.
  await callRevit('revit.search',{},undefined,{requiredFeatures:['readonly-query-pins']});
  await callRevit('revit.search',{});features.length=0;
  await assert.rejects(callRevit('revit.search',{documentIdentity:'doc-a',expectedRevision:0},undefined,{requiredFeatures:['readonly-query-pins']}),
    e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('readonly-query-pins'));
  assert.equal(f.bridgeInfoCalls,3);assert.deepEqual(forwarded,['revit.search','revit.search']);
});
test('malformed internal capability requirements fail before bridge I/O',async()=>{
  await assert.rejects(callRevit('revit.search',{},undefined,{requiredFeatures:[' ']}),{code:'invalid_required_features'});
});

test('architecture type-copy requires its exact capability before forwarding a preview',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:['controlled-structural-columns','controlled-family-loading']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'duplicate_architecture_type'}]}),error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes('architecture-type-copy'));
  assert.deepEqual(requests,[]);
});

test('native storage schema audit requires its exact capability before forwarding',async t=>{
  let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});},{features:['bounded-element-dependencies']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  await assert.rejects(callRevit('revit.element.storage_schemas',{documentIdentity:'doc',expectedRevision:0,elementIds:[10]}),
    error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes('element-storage-schema-audit'));
  assert.equal(forwarded,0);
});

test('native storage schema audit forwards only a pinned bounded read to capable plugins',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'captured'});},{features:['element-storage-schema-audit']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  const params={documentIdentity:'reviewed-doc',expectedRevision:4,elementIds:[86962,293247]};
  assert.deepEqual(await callRevit('revit.element.storage_schemas',params),{status:'captured'});
  assert.deepEqual(requests.map(request=>request.method),['revit.element.storage_schemas']);
  assert.deepEqual(requests[0].params,params);
});

test('document version diff requires the exact loaded read-only capability before forwarding',async t=>{
  let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{})},{features:[]});t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  await assert.rejects(callRevit('revit.document.version_diff',{documentIdentity:'doc',expectedRevision:0,baseVersionGuid:'954250cd-d791-45e4-8053-602edef74272'}),error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes('document-version-diff'));
  assert.equal(forwarded,0);
});

test('document version diff forwards one explicitly pinned read after capability verification',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{complete:true})},{features:['document-version-diff']});t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  const params={documentIdentity:'reviewed-doc',expectedRevision:0,baseVersionGuid:'954250cd-d791-45e4-8053-602edef74272'};
  assert.deepEqual(await callRevit('revit.document.version_diff',params),{complete:true});
  assert.deepEqual(requests.map(request=>request.method),['revit.document.version_diff']);assert.deepEqual(requests[0].params,params);
});

test('architecture type-copy capability forwards one pinned preview with unchanged native parameter IDs',async t=>{
  const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:['architecture-type-copy']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  const params={documentIdentity:'reviewed-document',expectedRevision:0,operations:[{operationType:'duplicate_architecture_type',id:'door-type',sourceTypeId:10,name:'Reviewed 900',category:'OST_Doors',dimensions:[{parameterId:-1001301,name:'Width',valueMm:900},{parameterId:102,name:'Height',valueMm:2100}]}]};
  assert.equal((await callRevit('revit.plan.create',params)).status,'pending');
  assert.deepEqual(requests.map(request=>request.method),['revit.plan.create']);assert.deepEqual(requests[0].params,params);
});

test('old running plugins block standalone drawing movement before native plan creation',async t=>{
  let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});},{features:['view-configuration']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'move_drawing_placement',placementId:10,sheetId:20,viewId:30,xMm:420,yMm:280}]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('drawing-placement-move'));
  assert.equal(forwarded,0);
});
test('capable plugins receive only the reviewed standalone drawing movement plan',async t=>{
  const requests=[];const f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending',operations:request.params.operations});},{features:['drawing-placement-move']});t.after(f.close);
  const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
  const operation={operationType:'move_drawing_placement',placementId:10,sheetId:20,viewId:30,xMm:420,yMm:280};
  const preview=await callRevit('revit.plan.create',{operations:[operation]});
  assert.equal(preview.status,'pending');assert.deepEqual(preview.operations,[operation]);
  assert.deepEqual(requests.map(request=>request.method),['revit.plan.create']);
});

test('SDK client completes authenticated tool round-trip with Chinese UTF-8 split across TCP frames',async t=>{
  const f=await fixture((request,socket)=>{
    const bytes=Buffer.from(JSON.stringify({protocol:'revit-auto-2027-v2',ok:true,result:{title:'照明项目',method:request.method}})+'\n');
    let i=0;const timer=setInterval(()=>{if(i===bytes.length){clearInterval(timer);socket.end();return;}socket.write(bytes.subarray(i,i+1));i++;},1);
    socket.on('close',()=>clearInterval(timer));
  });t.after(f.close);
  const transport=new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'});
  const client=new Client({name:'Claude-compatible-test',version:'1.0'});t.after(()=>client.close());
  await client.connect(transport);
  const tools=await client.listTools();assert.ok(tools.tools.some(tool=>tool.name==='revit_plan_get'));
  const result=await client.callTool({name:'revit_context_get',arguments:{}});
  assert.equal(JSON.parse(result.content[0].text).title,'照明项目');
});
test('Claude and Codex compatible clients share one serialized plan host and confirm the same plan without duplicate writes (mock)',async t=>{
  let commits=0;let committed=false;const f=await fixture((request,socket)=>{
    if(request.method==='revit.plan.confirm'){if(!committed){committed=true;commits++;}send(socket,{status:'committed',planId:'same',createdElementIds:[100]});}
    else send(socket,{status:'pending'});
  });t.after(f.close);
  const clients=[];for(const name of ['Claude','Codex']){
    const c=new Client({name,version:'1.0'});clients.push(c);t.after(()=>c.close());
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'}));
  }
  await Promise.all(clients.map(c=>c.callTool({name:'revit_plan_confirm',arguments:{planId:'same'}})));
  assert.equal(commits,1);
});
test('SDK preserves titleblock replacement self-dependency evidence without retrying or promoting acceptance (mock)',async t=>{
  // Synthetic native evidence tests the MCP transport, not Revit replacement behavior.
  const planId='reviewed-titleblock-replacement',requests=[];
  const dependencyPreservation={requiredDependentElementIds:[50],exemptOriginalSelfReferenceIds:[10],missingDependentElementIds:[],verified:true};
  const evidence={titleBlockInstanceId:10,resultingTitleBlockInstanceId:42,sheetId:20,oldTypeId:40,targetTypeId:30,
    noOp:false,typeWritePerformed:true,replacementOccurred:true,nativeReturnedElementId:42,deletedOriginalInstanceIds:[10],
    beforeDependentElementIds:[10,50],afterDependentElementIds:[42,50],reviewedDependentsStillExist:false,
    dependencyPreservation,nativeReadbackVerified:true,sideEffectsVerified:false};
  const check={phase:'after-transaction-commit',titleBlockInstanceId:10,resultingTitleBlockInstanceId:42,sheetId:20,targetTypeId:30,
    reviewedDependentsStillExist:false,dependencyPreservation,nativeReadbackVerified:true,writePerformed:true,
    sideEffectsVerified:false,persistenceVerified:false,visualVerified:false};
  const receipt={planId,status:'committed',completedOperationCount:1,createdElementIds:[42],changedElementIds:[42],
    operationEvidence:[{operationIndex:1,operationType:'change_titleblock_type',evidence}],
    documentationTitleBlockVerification:{phase:'after-transaction-commit',completedTitleBlockCount:1,checks:[check],
      nativeReadbackVerified:true,sideEffectsVerified:false,persistenceVerified:false,visualVerified:false},
    nativeChanges:{observedAddedElementIds:[42],observedModifiedElementIds:[20],observedDeletedElementIds:[10],
      unreportedModifiedElementIds:[20],captureComplete:true,netModelDiffVerified:false,sideEffectsVerified:false},
    saved:false,confirmationMode:'chat'};
  const committedPlan={planId,status:'committed',receipt};
  const f=await fixture((request,socket)=>{
    requests.push(request);assert.deepEqual(request.params,{planId});
    if(request.method==='revit.plan.confirm')send(socket,receipt);
    else {assert.equal(request.method,'revit.plan.get');send(socket,committedPlan);}
  },{features:['controlled-titleblock-change','native-change-receipts']});t.after(f.close);
  const client=new Client({name:'titleblock-receipt-test',version:'1.0'});t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'}));
  const confirmed=await client.callTool({name:'revit_plan_confirm',arguments:{planId}});
  assert.notEqual(confirmed.isError,true);assert.deepEqual(JSON.parse(confirmed.content[0].text),receipt);
  const original=await client.callTool({name:'revit_plan_get',arguments:{planId}});
  assert.notEqual(original.isError,true);assert.deepEqual(JSON.parse(original.content[0].text),committedPlan);
  assert.deepEqual(requests.map(request=>request.method),['revit.plan.confirm','revit.plan.get']);
});


test('bridge errors propagate as actionable codes',async t=>{
  const f=await fixture((_,socket)=>socket.end(JSON.stringify({protocol:'revit-auto-2027-v2',ok:false,error:{code:'stale_plan',message:'Re-preview'}})+'\n'));t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  await assert.rejects(callRevit('revit.plan.confirm',{planId:'x'}),error=>error.code==='stale_plan');
});
test('cancellation closes a dispatched TCP request instead of leaving a queued write', {timeout:10000},async t=>{
  let received,closed;
  const dispatched=new Promise(resolve=>received=resolve),disconnect=new Promise(resolve=>closed=resolve);
  const f=await fixture((request,socket)=>{assert.equal(request.method,'revit.plan.confirm');socket.on('close',closed);received();});t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  const abort=new AbortController();t.after(()=>abort.abort());
  const pending=callRevit('revit.plan.confirm',{planId:'x'},abort.signal);
  const rejected=assert.rejects(pending,/cancelled/);
  let timer;
  try{
    await Promise.race([dispatched,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Mock native request was not dispatched')),5000);})]);
  }finally{clearTimeout(timer);abort.abort();}
  await rejected;
  try{
    await Promise.race([disconnect,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Cancelled socket did not close')),5000);})]);
  }finally{clearTimeout(timer);}
});

test('old unauthenticated bridge is blocked before any model command is sent',async t=>{
  let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});},{oldVersion:true});t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  await assert.rejects(callRevit('revit.plan.confirm',{planId:'x'}),/old.*incompatible/);assert.equal(forwarded,0);
});

for (const method of ['revit.plan.confirm','revit.import.commit']) {
  test(method+' refuses a running double-confirmation plugin before sending a write',async t=>{
    let forwarded=0;
    const f=await fixture((_,socket)=>{forwarded++;send(socket,{status:'committed'});},{confirmationMode:'revit-dialog'});
    t.after(f.close);
    const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
    t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
    await assert.rejects(callRevit(method,{planId:'reviewed-plan'}),error=>error.code==='confirmation_mode_mismatch');
    assert.equal(forwarded,0);
  });
}
test('older plugin remains available for read-only queries while waiting for restart',async t=>{
  const f=await fixture((_,socket)=>send(socket,{active:true}),{confirmationMode:'revit-dialog'});t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  assert.equal((await callRevit('revit.context.get')).active,true);
});

test('new read tools return a version/capability diagnostic when old DLL is running',async t=>{
 let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});},{features:[]});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 await assert.rejects(callRevit('revit.room.get',{roomId:1}),e=>e.code==='feature_not_loaded');assert.equal(forwarded,0);
});

test('legacyPoint capability is required before any plan is sent to an older DLL',async t=>{
 let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'create_family_instance',placementMode:'legacyPoint'}]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('legacy-point-placement'));
 assert.equal(forwarded,0);
});
test('panel schedule naming requires a loaded native capability rather than silently ignoring the name',async t=>{
 let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'create_panel_schedule',name:'AI配电盘表'}]}),e=>e.code==='feature_not_loaded');assert.equal(forwarded,0);
});
test('matching legacyPoint capability forwards only the plan preview',async t=>{
 let forwarded=0;const f=await fixture((request,socket)=>{assert.equal(request.method,'revit.plan.create');forwarded++;send(socket,{status:'pending'});},{features:['legacy-point-placement']});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 assert.equal((await callRevit('revit.plan.create',{operations:[{operationType:'create_family_instance',placementMode:'legacyPoint'}]})).status,'pending');assert.equal(forwarded,1);
});

test('view query and configuration are blocked on older native hosts before any method is forwarded',async t=>{
 let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 await assert.rejects(callRevit('revit.view.get',{viewId:2}),e=>e.code==='feature_not_loaded');
 await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'configure_view',viewId:2,referenceViewId:1,settings:['crop']}]}),e=>e.code==='feature_not_loaded');assert.equal(forwarded,0);
});


test('explicit crop is blocked on an otherwise capable old plugin before planning',async t=>{
 let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});},{features:['view-configuration']});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'configure_view',viewId:2,referenceViewId:1,settings:['crop'],cropBounds:{min:{xMm:32000,yMm:16000},max:{xMm:38000,yMm:22000}}}]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('explicit-crop-bounds'));assert.equal(forwarded,0);
});
test('explicit crop traverses the real MCP SDK to native preview only; malformed crop never forwards',async t=>{
 const calls=[];const f=await fixture((request,socket)=>{calls.push(request);assert.equal(request.method,'revit.plan.create');send(socket,{planId:'explicit-crop-preview',status:'pending',operations:request.params.operations});},{features:['view-configuration','explicit-crop-bounds']});t.after(f.close);
 const client=new Client({name:'explicit-crop-test',version:'1.0'});t.after(()=>client.close());await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'}));
 const op={operationType:'configure_view',viewId:2,referenceViewId:1,settings:['crop'],cropBounds:{min:{xMm:32000,yMm:16000},max:{xMm:38000,yMm:22000}}};
 const result=await client.callTool({name:'revit_plan_create',arguments:{documentIdentity:'test-copy',expectedRevision:2,summary:'explicit crop preview',operations:[op]}});assert.ok(!result.isError);assert.deepEqual(calls[0].params.operations,[op]);assert.equal(calls[0].params.expectedRevision,2);assert.equal(JSON.parse(result.content[0].text).status,'pending');
 const invalid=await client.callTool({name:'revit_plan_create',arguments:{documentIdentity:'test-copy',summary:'invalid crop',operations:[{...op,cropBounds:{...op.cropBounds,rotation:90}}]}});assert.equal(invalid.isError,true);assert.equal(calls.length,1);
});

test('criteria plan refuses a resolver-only old plugin before forwarding any preview',async t=>{
 let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});},{features:['connector-resolution']});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 const op={operationType:'connect_elements',firstElementId:1,firstConnectorId:3,secondElementId:2,secondConnector:{domain:'DomainPiping',shape:'Round',point:{xMm:1,yMm:2,zMm:3},toleranceMm:1}};
 await assert.rejects(callRevit('revit.plan.create',{operations:[op]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('connector-criteria-connections'));assert.equal(forwarded,0);
});
test('criteria selectors survive SDK planning without generated port IDs or writes',async t=>{
 const calls=[];const f=await fixture((request,socket)=>{calls.push(request);send(socket,{planId:'criteria-only-preview',status:'pending',operations:request.params.operations});},{features:['connector-criteria-connections']});t.after(f.close);
 const client=new Client({name:'criteria-preview-test',version:'1.0'});t.after(()=>client.close());await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'}));
 const point={xMm:34000,yMm:18772,zMm:495.312};const ops=[{operationType:'create_pipe',id:'stub',pipeTypeId:1887580,systemTypeId:1887577,levelId:311,start:point,end:{...point,yMm:19772},diameterMm:100},{operationType:'connect_elements',firstElementId:2295837,firstConnectorId:3,secondElementId:'@stub',secondConnector:{domain:'DomainPiping',shape:'Round',point,toleranceMm:1}}];
 const result=await client.callTool({name:'revit_plan_create',arguments:{documentIdentity:'copy-session',expectedRevision:0,summary:'criteria connection preview',operations:ops}});assert.ok(!result.isError,result.content[0].text);assert.deepEqual(calls[0].params.operations,ops);assert.equal(calls[0].method,'revit.plan.create');assert.equal(calls.length,1);
 const invalid=await client.callTool({name:'revit_plan_create',arguments:{documentIdentity:'copy-session',summary:'invalid',operations:[{...ops[1],secondElementId:2,secondConnectorId:0}]}});assert.equal(invalid.isError,true);assert.equal(calls.length,1);
});


test('stair capability is required before any preview reaches an old native host',async t=>{
 let forwarded=0;const f=await fixture((_,socket)=>{forwarded++;send(socket,{});});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'create_stair'}]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('controlled-stairs-edit-scope'));
 assert.equal(forwarded,0);
});
test('matching stair capability forwards exactly one preview and no commit',async t=>{
 const methods=[];const f=await fixture((request,socket)=>{methods.push(request.method);send(socket,{status:'pending'});},{features:['controlled-stairs-edit-scope','explicit-stair-geometry']});t.after(f.close);
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
 assert.equal((await callRevit('revit.plan.create',{operations:[{operationType:'create_stair'}]})).status,'pending');assert.deepEqual(methods,['revit.plan.create']);
});

for(const [operationType,feature] of [
 ['create_structural_column','controlled-structural-columns'],
 ['create_structural_beam','controlled-structural-elements'],
 ['create_isolated_foundation','controlled-structural-elements'],
 ['create_wall_foundation','controlled-wall-foundation'],
 ['create_rebar_set','controlled-rebar-creation'],
 ['create_rebar_stirrup','controlled-rebar-creation'],
 ['create_ceiling','controlled-ceiling-creation'],
 ['create_material','controlled-material-creation'],
 ['duplicate_material','controlled-material-creation'],
 ['assign_material','controlled-material-assignment'],
 ['set_compound_layer_material','controlled-compound-material-assignment'],
 ['set_compound_layer_width','controlled-compound-material-assignment'],
 ['create_railing','controlled-railing-creation'],
 ['move_elements','controlled-element-transforms'],
 ['rotate_elements','controlled-element-transforms'],
 ['copy_elements','controlled-element-transforms'],
 ['mirror_elements','controlled-element-transforms'],
 ['paint_face','controlled-face-painting'],
 ['set_material_appearance','controlled-material-appearance'],
 ['create_direct_shape','controlled-direct-shape'],
 ['edit_slab_shape','controlled-slab-shape'],
 ['create_toposolid','controlled-toposolid'],
 ['create_room_separation','controlled-room-separation'],
 ['create_model_line','controlled-model-lines'],
 ['create_view_3d','controlled-view-creation'],
 ['create_view_section','controlled-view-creation'],
 ['set_view_display','controlled-view-display'],
 ['create_filled_region','controlled-2d-annotations'],
 ['create_footprint_roof','controlled-roof-creation'],
 ['create_grid','explicit-grid-geometry'],
 ['create_fitting','fitting-connection-readback'],
 ['change_titleblock_type','controlled-titleblock-change'],
 ['change_hosted_opening_type','controlled-hosted-opening-type-change']
]){
 test(operationType+' refuses an old host before forwarding the new operation',async t=>{
  const methods=[];const f=await fixture((request,socket)=>{methods.push(request.method);send(socket,{status:'pending'});},{features:[]});t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType}]}),error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes(feature));
  assert.deepEqual(methods,[]);
 });
 test(operationType+' forwards one preview only when its exact capability is loaded',async t=>{
  const methods=[],operations=[{operationType}];
  const f=await fixture((request,socket)=>{methods.push(request.method);assert.deepEqual(request.params.operations,operations);send(socket,{status:'pending'});},{features:[feature]});t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  assert.equal((await callRevit('revit.plan.create',{operations})).status,'pending');
  assert.deepEqual(methods,['revit.plan.create']);
 });
}

test('resize opt-in refuses the old opening-change feature and forwards only on resize-capable hosts', async () => {
 const legacy = 'controlled-hosted-opening-type-change', resize = 'controlled-hosted-opening-resize';
 const base = {operationType:'change_hosted_opening_type',elementId:20,typeId:21};
 for(const capable of [false,true]){
  const calls=[];const f=await fixture((request,socket)=>{calls.push(request.params.operations);send(socket,{status:'pending'});},{features:capable?[legacy,resize]:[legacy]});
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  try{
   await callRevit('revit.plan.create',{operations:[base]});
   const opted={...base,allowSizeChange:true};
   if(capable)await callRevit('revit.plan.create',{operations:[opted]});
   else await assert.rejects(callRevit('revit.plan.create',{operations:[opted]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes(resize));
   assert.deepEqual(calls,capable?[[base],[opted]]:[[base]]);
  }finally{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;await f.close();}
 }
});

test('tee cross and known-unassigned branches require their exact loaded native feature before forwarding',async t=>{
 for(const [operation,feature]of [[{operationType:'create_fitting',fittingType:'tee'},'multiport-fitting-readback'],[{operationType:'create_fitting',fittingType:'cross'},'multiport-fitting-readback'],[{operationType:'connect_elements',allowUnassignedEquipmentPort:true},'known-unassigned-equipment-connection'],[{operationType:'create_wall',profile:[]},'wall-profile-creation']]){
  const methods=[];const f=await fixture((request,socket)=>{methods.push(request.method);send(socket,{status:'pending'});},{features:[]});
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  try{await assert.rejects(callRevit('revit.plan.create',{operations:[operation]}),error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes(feature));assert.deepEqual(methods,[]);}
  finally{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;await f.close();}
 }
});
for(const hasVertical of [false,true]){
 test('strict isolated foundation native extent feature '+(hasVertical?'forwards preview':'blocks old add-in'),async t=>{
  const calls=[];const features=['controlled-structural-elements',...(hasVertical?['foundation-vertical-extent-readback']:[])];
  const f=await fixture((request,socket)=>{calls.push(request);send(socket,{status:'pending'});},{features});t.after(f.close);
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;});
  const operations=[{operationType:'create_isolated_foundation',expectedVerticalExtent:{topMm:-750,bottomMm:-1400,depthMm:650}}];
  if(hasVertical){
   assert.equal((await callRevit('revit.plan.create',{operations})).status,'pending');
   assert.deepEqual(calls.map(request=>request.method),['revit.plan.create']);
   assert.deepEqual(calls[0].params.operations,operations);
  }else{
   await assert.rejects(callRevit('revit.plan.create',{operations}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('foundation-vertical-extent-readback'));
   assert.deepEqual(calls,[]);
  }
 });
}

test('new native foundation family kinds only preview on a matching host',async()=>{
 const feature='controlled-structural-foundation-family-generation';
 for(const capable of [false,true]){
  const calls=[];const f=await fixture((request,socket)=>{calls.push(request.params.operations);send(socket,{status:'pending'});},{features:capable?[feature]:[]});
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  try{
   const legacy={operationType:'generate_parametric_family',geometryKind:'box_extrusion'};
   await callRevit('revit.plan.create',{operations:[legacy]});
   const cases=['round_pile','rectangular_cap','polygon_cap'].map(geometryKind=>[{operationType:'generate_parametric_family',geometryKind}]);
   for(const operations of cases){
    if(capable)await callRevit('revit.plan.create',{operations});
    else await assert.rejects(callRevit('revit.plan.create',{operations}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes(feature));
   }
   assert.deepEqual(calls,capable?[[legacy],...cases]:[[legacy]]);
  }finally{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;await f.close();}
 }
});

test('foundation RFA and strict placement requests traverse real MCP as separate previews',async()=>{
 const calls=[];
 const f=await fixture((request,socket)=>{calls.push(request);send(socket,{status:'pending'});},{
  features:['controlled-structural-foundation-family-generation','controlled-structural-elements','foundation-plan-size-readback','foundation-vertical-extent-readback']});
 const client=new Client({name:'foundation-preview-test',version:'1'});
 try{
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'}));
  const generation={operationType:'generate_parametric_family',geometryKind:'round_pile',familyName:'FixturePile',widthMm:700,depthMm:700,heightMm:51000,
   templatePath:'C:/synthetic/foundation.rft',saveRfaPath:'C:/synthetic/generated/pile.rfa',loadIntoProject:false};
  const placement={operationType:'create_isolated_foundation',symbolId:31,levelId:51,point:{xMm:0,yMm:0,zMm:-2000},
   expectedPlanSize:{widthMm:700,depthMm:700},expectedVerticalExtent:{topMm:-2000,bottomMm:-53000,depthMm:51000}};
  const preview=operations=>client.callTool({name:'revit_plan_create',arguments:{documentIdentity:'fixture',expectedRevision:2,summary:'P3 foundation preview only',operations}});
  assert.equal((await preview([generation,placement])).isError,true);
  assert.equal((await preview([{...placement,expectedVerticalExtent:{...placement.expectedVerticalExtent,depthMm:51001}}])).isError,true);
  assert.equal((await preview([generation])).isError,undefined);
  assert.equal((await preview([placement])).isError,undefined);
  assert.deepEqual(calls.map(c=>[c.method,c.params.operations]),[['revit.plan.create',[generation]],['revit.plan.create',[placement]]]);
 }finally{await client.close();await f.close();}
});

test('beam material requires a capable host and preserves legacy beam preview',async()=>{
 const feature='structural-beam-material-v1';
 const legacy={operationType:'create_structural_beam'};
 const bound={...legacy,structuralMaterialId:54};
 for(const capable of [false,true]){
  const received=[];
  const f=await fixture((request,socket)=>{received.push(request.params.operations);send(socket,{status:'pending'});},
   {features:['controlled-structural-elements',...(capable?[feature]:[])]});
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  try{
   await callRevit('revit.plan.create',{operations:[legacy]});
   if(capable)await callRevit('revit.plan.create',{operations:[bound]});
   else await assert.rejects(callRevit('revit.plan.create',{operations:[bound]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes(feature));
   assert.deepEqual(received,capable?[[legacy],[bound]]:[[legacy]]);
  }finally{
   if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;
   await f.close();
  }
 }
});
test('explicit steel end controls or overlap policy cannot preview on older native plugins',async()=>{
 const feature='steel-creation-end-controls-v1';
 const fixtures=[
   {operationType:'create_structural_beam',startJoinCutbackMm:0,endExtensionMm:-6,zJustification:'top'},
   {operationType:'create_structural_beam',allowOverlap:false},
   {operationType:'create_structural_column',allowOverlap:true}
 ];
 for(const capable of [false,true]){
  const requests=[];
  const features=['controlled-structural-elements','controlled-structural-columns',...(capable?[feature]:[])];
  const f=await fixture((request,socket)=>{requests.push(request.params.operations);send(socket,{status:'pending'});},{features});
  const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
  try{
   for(const operation of fixtures){
    const args={operations:[operation]};
    if(capable)assert.equal((await callRevit('revit.plan.create',args)).status,'pending');
    else await assert.rejects(callRevit('revit.plan.create',args), e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes(feature));
   }
   assert.deepEqual(requests,capable?fixtures.map(op=>[op]):[]);
  }finally{
   if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;
   await f.close();
  }
 }
});

test('isolated plan uses the real MCP schema, preserves group metadata and requires a capable native plugin',async()=>{
  const requests=[];
  let f,legacy,client;
  try {
    f=await fixture((request,socket)=>{requests.push(request);send(socket,{planId:'preview',status:'pending'});},{features:['plan-group-isolated-v1']});
    legacy=await fixture(()=>assert.fail('Legacy plugin must not receive an isolated plan'));
    client=new Client({name:'grouped-plan-test',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'}));
    const args={summary:'Group preview',documentIdentity:'test-copy',expectedRevision:2,
      executionMode:'group_isolated',operations:[{operationType:'create_level',name:'Test',elevationMm:3000,groupKey:'run-a'}]};
    const result=await client.callTool({name:'revit_plan_create',arguments:args});
    assert.equal(result.isError??false,false,JSON.stringify(result.content));
    assert.deepEqual(requests.map(({method,params})=>({method,params})),[{method:'revit.plan.create',params:args}]);

    const invalid=[
      {...args,executionMode:'best_effort'},
      {...args,operations:[{...args.operations[0],groupKey:'$reserved'}]},
      {...args,topologicalBuildOrder:true},
    ];
    for(const bad of invalid) assert.equal((await client.callTool({name:'revit_plan_create',arguments:bad})).isError,true);
    assert.equal(requests.length,1);

    const old=process.env.REVIT_AI_CONFIG;
    process.env.REVIT_AI_CONFIG=legacy.config;
    try {
      await assert.rejects(callRevit('revit.plan.create',{...args,operations:[{operationType:'rename_workset',groupKey:'a'}]}),
        error=>error.code==='bim_requires_atomic');
      assert.equal(legacy.bridgeInfoCalls,0);
      await assert.rejects(callRevit('revit.plan.create',args),
        error=>error.code==='feature_not_loaded'&&error.details.requiredFeatures.includes('plan-group-isolated-v1'));
      assert.equal(legacy.bridgeInfoCalls,1);
    } finally {if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;}
  } finally {
    await client?.close();
    await f?.close();
    await legacy?.close();
  }
});

test('MCP reroute preflight returns a tray setback hold without contacting native Revit',async()=>{
  const f=await fixture(()=>assert.fail('Read-only local preflight must not send native requests'));
  const client=new Client({name:'reroute-preflight-test',version:'1'});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'}));
    const documentIdentity='copy', documentRevision=7;
    const boundsMm={min:{xMm:0,yMm:0,zMm:2240},max:{xMm:1000,yMm:100,zMm:2350}};
    const args={documentIdentity,documentRevision,runs:[
      {elementId:1,system:'tray',movable:true,boundsMm,ports:[]},
      {elementId:2,linkInstanceId:3,system:'gravity',boundsMm,ports:[]}
    ],collisionResult:{documentIdentity,documentRevision,collisions:[
      {targetElementId:1,candidateElementId:2,linkInstanceId:3,evidence:'exact-solid-intersection',intersectionVolumeMm3:200}
    ],clearanceViolations:[],unknown:[],scope:{clearanceMm:0,truncated:false},diagnostics:{complete:true}},
    localBend:{elementId:1,system:'tray',angleDegrees:90,availableSetbackBeforeMm:599,availableSetbackAfterMm:900,
      startMm:{xMm:0,yMm:0,zMm:2300},endMm:{xMm:1000,yMm:0,zMm:2400},envelopeBelowAxisMm:100,
      floorEvidence:{documentIdentity,documentRevision,complete:true,maxBareFloorTopMm:0}}};
    const result=await client.callTool({name:'revit_mep_reroute_plan',arguments:args});
    assert.equal(result.isError??false,false,JSON.stringify(result.content));
    const receipt=JSON.parse(result.content[0].text);
    assert.equal(receipt.errorCode,'insufficient_vertical_setback');
    assert.deepEqual(receipt.operations,[]);
    assert.equal(f.bridgeInfoCalls,0);
  } finally {await client.close(); await f.close();}
});

test('MEP authoring and v0.3.6 operations require their loaded features before native dispatch',async()=>{
  for (const [op, feature] of [
    [{operationType:'generate_parametric_family',geometryKind:'mep_inline_pipe_accessory',familyName:'Valve',
      templatePath:'X:/fixture/mock.rft',saveRfaPath:'X:/fixture/new.rfa',loadIntoProject:false,
      lengthMm:240,diameterMm:80,systemType:'FireProtectWet'},'mep-inline-accessory-family-v1'],
    [{operationType:'create_family_instance',hostFace:'bottom',hostElementId:21,symbolId:22,point:{xMm:1,yMm:2,zMm:3}},'duct-face-hosting-v1'],
    [{operationType:'configure_pipe_type',pipeTypeId:18,segmentId:19},'pipe-type-segments-v1'],
    [{operationType:'configure_mep_system_type',systemTypeId:10,calculationLevel:'None'},'mep-system-type-config-v1'],
    [{operationType:'set_view_filter_override',viewId:3,filterName:'Audit',removeFromView:true},'view-parameter-filter-v1'],
    [{operationType:'adjust_mep_curve_endpoint',elementId:21,endpoint:'end',offset:{xMm:0.35,yMm:0,zMm:0}},'mep-curve-endpoint-nudge-v1'],
    [{operationType:'generate_parametric_family',geometryKind:'mep_penetration_sleeve_round',familyName:'Sleeve',innerDiameterMm:100,lengthMm:200,saveRfaPath:'X:/fixture/new.rfa',loadIntoProject:false},'parametric-penetration-sleeve-family-v1'],
    [{operationType:'generate_parametric_family',geometryKind:'mep_duct_terminal_flush',familyName:'Terminal',templatePath:'X:/fixture/mock.rft',saveRfaPath:'X:/fixture/new.rfa',loadIntoProject:false,widthMm:300,heightMm:200,depthMm:20,systemType:'ExhaustAir'},'mep-flush-terminal-family-v1'],
    [{operationType:'create_pipe',pipeTypeId:3,systemTypeId:4,levelId:2,start:{xMm:0,yMm:0,zMm:10},end:{xMm:1000,yMm:0,zMm:0},diameterMm:50,slopePercent:-1},'mep-sloped-pipe-v1'],
    [{operationType:'configure_cable_tray_type',typeId:3,fittings:{elbow:7}},'mep-routing-preferences-v1'],
    [{operationType:'resize_mep_run',elementId:3,widthMm:100,heightMm:70,anchor:'top'},'mep-curve-resize-v1'],
    [{operationType:'place_penetration_sleeves',symbolId:3,levelId:6,penetrations:[{registrationId:'PEN-1',pipeId:10,linkInstanceId:11,linkedHostId:12,center:{xMm:0,yMm:0,zMm:0},thicknessMm:200,diameterMm:65}]},'mep-penetration-sleeves-v1'],
  ]) {
    for (const supported of [false,true]) {
      const requests=[];
      const f=await fixture((req,socket)=>{requests.push(req);send(socket,{status:'pending'});},{features:supported?[feature]:[]});
      const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
      try {
        const args={summary:'Test MEP operation',documentIdentity:'fixture',expectedRevision:0,operations:[op]};
        if (supported) assert.deepEqual(await callRevit('revit.plan.create',args),{status:'pending'});
        else await assert.rejects(callRevit('revit.plan.create',args),e=>e.code==='feature_not_loaded' &&
          e.details.requiredFeatures.includes(feature));
        assert.equal(requests.length,supported?1:0);
        if (supported) assert.deepEqual(requests[0].params,args);
      } finally {
        if (old===undefined) delete process.env.REVIT_AI_CONFIG; else process.env.REVIT_AI_CONFIG=old;
        await f.close();
      }
    }
  }
});

test('native modal policy is passed through the read-only MCP health tool without native model requests',async()=>{
  const sample={schemaVersion:1,readOnly:true,modalDialogPolicy:{configStatus:'loaded',autoCloseSaveReminder:true,
    autoCloseExternalToolFailure:false,modalDialogsClosed:[{dialogId:'TaskDialog_Project_Not_Saved_Recently',rule:'save_reminder_cancel',overrideResult:2}],
    revitSaid:[{dialogId:'fixture-unknown',action:'left_open',messageSummary:'A dialog was left for the operator.'}]}};
  const f=await fixture(()=>assert.fail('Modal health must not call a document/API operation.'),{
    features:['bridge-runtime-health-v1','modal-dialog-policy-v1'],runtimeHealth:sample});
  const client=new Client({name:'modal-health-contract',version:'1.0'});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'), '--profile=full'],
      env:{REVIT_AI_CONFIG:f.config},stderr:'pipe'}));
    const tool=(await client.listTools()).tools.find(t=>t.name==='revit_bridge_health');
    assert.equal(tool?.annotations.readOnlyHint,true);
    assert.equal(tool.annotations.destructiveHint,false);
    const out=await client.callTool({name:tool.name,arguments:{}});
    assert.notEqual(out.isError,true);
    assert.deepEqual(JSON.parse(out.content[0].text).modalDialogPolicy,sample.modalDialogPolicy);
    assert.equal(f.bridgeInfoCalls,1);
  } finally { await client.close(); await f.close(); }
});

test('strict cascade deletion will not reach an older native core',async t=>{
 const requests=[],f=await fixture((request,socket)=>{requests.push(request);send(socket,{status:'pending'});},{features:[]});t.after(f.close);
 const previous=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;t.after(()=>{if(previous===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=previous;});
 await assert.rejects(callRevit('revit.plan.create',{documentIdentity:'synthetic',expectedRevision:3,operations:[{operationType:'delete_element',elementId:10,allowedDeletionIds:[10,11]}]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('strict-cascade-deletion-v1'));
 assert.deepEqual(requests,[]);
});

test('hollow square pile never forwards to a native core missing true hole support',async()=>{
 const calls=[],f=await fixture((request,socket)=>{calls.push(request);send(socket,{status:'pending'});},{features:['controlled-structural-foundation-family-generation']});
 const old=process.env.REVIT_AI_CONFIG;process.env.REVIT_AI_CONFIG=f.config;
 try{await assert.rejects(callRevit('revit.plan.create',{operations:[{operationType:'generate_parametric_family',geometryKind:'hollow_square_pile'}]}),e=>e.code==='feature_not_loaded'&&e.details.requiredFeatures.includes('hollow-square-pile-v1'));
 assert.deepEqual(calls,[]);}finally{if(old===undefined)delete process.env.REVIT_AI_CONFIG;else process.env.REVIT_AI_CONFIG=old;await f.close();}
});
