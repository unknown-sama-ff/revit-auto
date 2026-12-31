// Original implementation for revit-auto (Apache-2.0).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {roomTopologyRequestSchema,roomTopologyResponseSchema,roomTopologyFeature,readRoomTopology} from '../room-topology-read.mjs';
import {runReadonlyBatch} from '../readonly-batch.mjs';
const root=path.resolve(import.meta.dirname,'../..');
const input={documentIdentity:'synthetic-doc',expectedRevision:12,levelId:10,viewId:20,phaseId:0,expectedActiveOptionId:null,targetXMm:1000,targetYMm:1000,targetZAboveLevelMm:100,expectedAreaM2:4.36,areaToleranceM2:.0551,wallIds:[100,101],wallPairs:[{firstId:100,secondId:101}],roomIds:[300]};
const context={active:true,document:{identity:'synthetic-doc',revision:12,path:'synthetic.rvt',isModified:false,isReadOnly:false,isFamilyDocument:false},counts:{OST_Rooms:1,OST_Walls:2}};
const p=(xMm,yMm,zMm=3100)=>({xMm,yMm,zMm});
const wall=(id,start,end)=>({id,levelId:10,createdPhaseId:0,demolishedPhaseId:-1,phaseStatus:'Existing',roomBounding:1,locationLine:0,joinAllowedStart:false,joinAllowedEnd:false,widthMm:100,flipped:false,curveType:'Line',start,end,sameLevel:true,sameOptionContext:true,boxCrossesComputationPlane:true});
const seg=(elementId,start,end)=>({elementId,linkElementId:-1,curveType:'Line',start,end,lengthMm:Math.hypot(end.xMm-start.xMm,end.yMm-start.yMm)});
const loop=()=>({complete:true,segments:[seg(100,p(0,0),p(2000,0)),seg(101,p(2000,0),p(2000,2000)),seg(102,p(2000,2000),p(0,2000)),seg(103,p(0,2000),p(0,0))]});
const report=()=>({
  documentIdentity:input.documentIdentity,documentRevision:12,readOnly:true,modelTransactionEntered:false,isModifiedUnchanged:true,modelWritesRequested:false,automaticSave:false,planCreated:false,targetContainmentForUnoccupiedCircuitProven:false,engineeringComplianceVerified:false,
  levelId:10,viewId:20,phaseId:0,projectElevationMm:3000,computationHeightMm:0,computationPlaneZmm:3000,targetSample:p(1000,1000),expectedAreaM2:4.36,areaToleranceM2:.0551,
  walls:[wall(100,p(0,0),p(0,100)),wall(101,p(50,50),p(100,50))],pairs:[{firstId:100,secondId:101,axisDistanceMm:50,physicalFaceContactProven:false}],
  circuitCount:1,circuitsObserved:1,circuitsComplete:true,circuits:[{observation:{index:0,areaM2:4.36,sideNum:8,located:false,representative:{x:1000,y:1500}},areaWithinTolerance:true,representativeDistanceMm:500}],
  circuitStatus:'UNLOCATED_AREA_MATCH_REQUIRES_CONTAINMENT_PROOF',rooms:[{id:300,levelId:10,phaseId:0,areaM2:4,volumeM3:12,targetInNativeRoomAtSampleZ:false,finish:[loop()],center:[loop()],complete:true}],allRequestedRoomBoundariesComplete:true,elapsedMs:1,limitations:['Representative point is not target containment.']
});
const mutate=(data,change)=>{const x=structuredClone(data);change(x);return x;};
test('request requires exact pin, explicit current option, finite coordinates, safe native IDs and unique reviewed pairs',()=>{
  assert.deepEqual(roomTopologyRequestSchema.parse(input),input);
  for(const x of [mutate(input,i=>delete i.expectedRevision),mutate(input,i=>delete i.expectedActiveOptionId),{...input,phaseId:-1},{...input,viewId:0},{...input,targetXMm:Infinity},{...input,wallIds:[100,100]},{...input,wallPairs:[{firstId:100,secondId:999}]},{...input,wallPairs:[{firstId:100,secondId:101},{firstId:101,secondId:100}]},{...input,targetZAboveLevelMm:10001},{...input,path:'x'}, {...input,trialJoins:[]},{...input,areaToleranceM2:99}])assert.equal(roomTopologyRequestSchema.safeParse(x).success,false);
});
test('preserves observed native data without inferring unoccupied target membership; null representative remains unknown',()=>{
  const r=report();assert.deepEqual(roomTopologyResponseSchema.parse(r),r);
  delete r.circuits[0].observation.representative;delete r.circuits[0].representativeDistanceMm;
  assert.equal(roomTopologyResponseSchema.safeParse(r).success,true);
});
test('rejects fabricated containment, write flags, false area/count/status, wrong phase or boundary completeness',()=>{
  for(const edit of [r=>r.targetContainmentForUnoccupiedCircuitProven=true,r=>r.engineeringComplianceVerified=true,r=>r.modelTransactionEntered=true,r=>r.pairs[0].physicalFaceContactProven=true,r=>r.circuitCount=2,r=>r.circuitStatus='NO_AREA_MATCH_IN_CURRENT_NATIVE_TOPOLOGY',r=>r.circuits[0].areaWithinTolerance=false,r=>delete r.circuits[0].observation.representative,r=>r.computationPlaneZmm=2000,r=>r.rooms[0].phaseId=1,r=>r.rooms[0].finish[0].complete=false,r=>delete r.rooms[0].finish[0].segments[0].start])assert.equal(roomTopologyResponseSchema.safeParse(mutate(report(),edit)).success,false);
});
test('truncated native circuit count refuses a negative inference; foreign Room remains unknown',()=>{
  const a=report();a.circuitCount=2;a.circuitsComplete=false;a.circuitStatus='INCOMPLETE_NOT_PROOF';assert.equal(roomTopologyResponseSchema.safeParse(a).success,true);
  a.rooms[0]={id:300,levelId:99,phaseId:1,finish:[],center:[],complete:false,problem:'context mismatch'};a.allRequestedRoomBoundariesComplete=false;assert.equal(roomTopologyResponseSchema.safeParse(a).success,true);
});
test('native read only method and exact scope, feature and post-context pin',async()=>{
  const calls=[];const r=await readRoomTopology(input,async(m,args,signal,options)=>{calls.push({m,args,options});return m==='revit.context.get'?context:report();});
  assert.deepEqual(r,report());assert.deepEqual(calls.map(c=>c.m),['revit.context.get','revit.room.topology','revit.context.get']);assert.deepEqual(calls[1].args,input);assert.deepEqual(calls[1].options.requiredFeatures,[roomTopologyFeature]);
});
test('rejects stale document, wrong native target or pair list, count drift and cancellation',async()=>{
  for(const edit of [r=>r.documentRevision=13,r=>r.documentIdentity='wrong',r=>r.viewId=99,r=>r.targetSample.xMm=2000,r=>r.walls[0].id=999,r=>r.pairs[0].secondId=100,r=>r.rooms[0].id=999]){
    await assert.rejects(readRoomTopology(input,async m=>m==='revit.context.get'?context:mutate(report(),edit)));
  }
  let n=0;await assert.rejects(readRoomTopology(input,async m=>m==='revit.room.topology'?report():++n===1?context:mutate(context,c=>c.counts.OST_Rooms=2)),{code:'room_topology_state_changed'});
  const controller=new AbortController();controller.abort();await assert.rejects(readRoomTopology(input,async()=>{throw new Error('must not call')},controller.signal),{name:'AbortError'});
});
async function sdk(t,{old=false}={}){
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'room-topology-sdk-')),token='synthetic-readonly-token-'.repeat(4),requests=[],sockets=new Set();
  const plugin={protocol:'revit-auto-2027-v2',version:'0.4.0',informationalVersion:'mock-room-query',moduleVersionId:'11111111-2222-4333-8444-555555555555',features:old?['readonly-query-pins']:['readonly-query-pins',roomTopologyFeature],confirmationMode:'chat',revitVersion:'2027',revitBuild:'27.3',pid:42};
  const server=net.createServer(s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));let b='';s.on('data',chunk=>{b+=chunk.toString('utf8');if(!b.includes('\n'))return;const req=JSON.parse(b.slice(0,b.indexOf('\n')));assert.equal(req.token,token);requests.push({method:req.method,args:req.params});let result;if(req.method==='revit.bridge.info')result=plugin;else if(req.method==='revit.context.get')result=context;else if(req.method==='revit.room.topology')result=report();else{s.end(JSON.stringify({protocol:plugin.protocol,ok:false,error:{code:'unexpected_native_query',message:req.method}})+'\n');return;}s.end(JSON.stringify({protocol:plugin.protocol,ok:true,result})+'\n');});});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const config=path.join(folder,'bridge.json');await fs.writeFile(config,JSON.stringify({port:server.address().port,token}));
  const client=new Client({name:'room-topology-sdk-test',version:'1'});
  t.after(async()=>{await client.close();for(const s of sockets)s.destroy();await new Promise(resolve=>server.close(resolve));const target=path.resolve(folder);assert.equal(path.dirname(target),path.resolve(os.tmpdir()));assert.ok(path.basename(target).startsWith('room-topology-sdk-'));await fs.rm(target,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp/revit-custom.mjs')],stderr:'pipe',env:{REVIT_AI_CONFIG:config,REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS:'0',REVIT_AUTO_TRANSPORT:'tcp_only',REVIT_AUTO_TOOL_PROFILE:'full'}}));
  const call=async(name,args={})=>{const r=await client.callTool({name,arguments:args});const v=JSON.parse(r.content.find(c=>c.type==='text').text);if(r.isError)throw Object.assign(new Error(v.message),v);return v;};
  return {client,requests,plugin,call};
}
test('SDK old plugin rejects capability before native dispatch',async t=>{
  const f=await sdk(t,{old:true});await assert.rejects(f.call('revit_room_topology',input),{code:'feature_not_loaded'});assert.ok(!f.requests.some(r=>r.method==='revit.room.topology'));assert.ok(!f.requests.some(r=>/plan|save|restart/.test(r.method)));
});
test('SDK exposes readonly public tool with strict contract and exact read-only native invocation',async t=>{
  const f=await sdk(t);const tool=(await f.client.listTools()).tools.find(x=>x.name==='revit_room_topology');assert.ok(tool);assert.equal(tool.annotations.readOnlyHint,true);assert.equal(tool.annotations.destructiveHint,false);assert.equal(tool.inputSchema.additionalProperties,false);assert.deepEqual(await f.call(tool.name,input),report());assert.deepEqual(f.requests.filter(r=>r.method==='revit.room.topology').map(r=>r.args),[input]);assert.ok(!f.requests.some(r=>/plan|save|restart/.test(r.method)));
});
test('public room topology participates in pinned readonly batch contract',async t=>{
  const f=await sdk(t);const args={...input};delete args.documentIdentity;delete args.expectedRevision;
  const b=await runReadonlyBatch({runId:'01a17740-0000-7000-8000-000000000000',taskId:'architecture.room-topology-readonly',project:'synthetic.rvt',expectedMvid:f.plugin.moduleVersionId,tools:(await f.client.listTools()).tools,scopes:[{id:'native-room-topology',tool:'revit_room_topology',args}],toolCall:f.call,bridgeCall:async()=>f.plugin});assert.equal(b.status,'accepted');assert.deepEqual(b.scopes[0].result,report());
});
