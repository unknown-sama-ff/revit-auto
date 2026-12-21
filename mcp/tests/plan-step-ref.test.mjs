
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {inspectPlanStepReferences} from '../plan-step-ref.mjs';
const source={operationType:'copy_elements',id:'copy',elementIds:[14,18],translation:{xMm:20,yMm:0,zMm:0}};
const operation={operationType:'move_elements',elementIds:['@copy',{'$ref':'copy.created[1]'}],translation:{xMm:0,yMm:20,zMm:0}};
const operations=[source,operation];
function ref(s){return {'$ref':s};}
test('step object references are projected for validation without touching the original plan',()=>{
  const before=structuredClone(operations);
  const p=inspectPlanStepReferences(operations,{project:true});
  assert.equal(p.hasReferences,true);
  assert.deepEqual(p.operations[1].elementIds,['@copy','@copy']);
  assert.deepEqual(operations,before);
  assert.equal(inspectPlanStepReferences([source,{...operation,elementIds:['@copy']}]).hasReferences,false);
  assert.equal(inspectPlanStepReferences([source,{operationType:'set_parameter',elementId:17,parameter:'Material',value:ref('copy.evidence.materialId')}]).hasReferences,true);
});
test('bad reference object, syntax, order, depth and group fail before dispatch',()=>{
  for(const value of [
    ref('later.elementId'),ref('copy.created[-1]'),ref('copy.created[01]'),ref('copy.created[10000]'),
    ref('copy.evidence.__proto__'),ref('copy.evidence.unknownId'),ref('copy.changed[0].owner'),{'$ref':'copy.elementId',extra:1}
  ])assert.throws(()=>inspectPlanStepReferences([source,{...operation,elementIds:[value]}]),{code:'invalid_plan_reference'});
  assert.throws(()=>inspectPlanStepReferences([operation,source]),{code:'invalid_plan_reference'});
  assert.throws(()=>inspectPlanStepReferences([{...source,groupKey:'a'},{...operation,groupKey:'b'}],{executionMode:'group_isolated'}),{code:'invalid_plan_reference'});
  assert.equal(inspectPlanStepReferences([{...source,groupKey:'a'},{...operation,groupKey:'a'}],{executionMode:'group_isolated'}).hasReferences,true);
  let nested=ref('copy.elementId');
  for(let i=0;i<13;i++)nested=[nested];
  assert.throws(()=>inspectPlanStepReferences([source,{...operation,nested}]),{code:'invalid_plan_reference'});
});

async function fixture(enabled,body){
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'revit-step-ref-'));
  const token='fixture-plan-ref-'.repeat(4),calls=[];
  const server=net.createServer(socket=>{
    socket.setEncoding('utf8');let input='';
    socket.on('data',chunk=>{
      input+=chunk;
      if(!input.includes('\n'))return;
      const row=JSON.parse(input.slice(0,input.indexOf('\n')));
      input='';
      assert.equal(row.token,token);
      calls.push({method:row.method,params:row.params});
      const result=row.method==='revit.bridge.info'?{
        protocol:'revit-auto-2027-v2',confirmationMode:'chat',features:['controlled-element-transforms',...(enabled?['plan-step-ref-v1']:[])]
      }:{status:'pending',planId:'preview-only'};
      socket.end(JSON.stringify({protocol:'revit-auto-2027-v2',ok:true,result})+'\n');
    });
  });
  const client=new Client({name:'plan-step-ref-test',version:'1.0'});
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const config=path.join(folder,'bridge.json');
    await fs.writeFile(config,JSON.stringify({port:server.address().port,token}));
    await client.connect(new StdioClientTransport({command:process.execPath,stderr:'pipe',
      args:[path.resolve(import.meta.dirname,'../revit-custom.mjs')],
      env:{REVIT_AI_CONFIG:config,REVIT_AUTO_TOOL_PROFILE:'full',REVIT_AUTO_SCHEMA_MODE:'direct'}}));
    await body(client,calls);
  } finally {
    await client.close();await new Promise(resolve=>server.close(resolve));
    await fs.rm(folder,{recursive:true,force:true});
  }
}
test('stdio rejects old plugins before any plan and forwards original structured reference to capable plugins',async()=>{
  const args={summary:'Two-step copy',documentIdentity:'fixture-doc',expectedRevision:1,operations};
  for(const enabled of [false,true])await fixture(enabled,async(client,calls)=>{
    const result=await client.callTool({name:'revit_plan_create',arguments:args});
    const data=JSON.parse(result.content[0].text);
    const native=calls.filter(r=>r.method==='revit.plan.create');
    if(!enabled){
      assert.equal(result.isError,true);
      assert.equal(data.code,'feature_not_loaded');
      assert(data.details.requiredFeatures.includes('plan-step-ref-v1'));
      assert.equal(native.length,0);
    } else {
      assert.notEqual(result.isError,true);
      assert.equal(data.status,'pending');
      assert.equal(native.length,1);
      assert.deepEqual(native[0].params.operations,operations);
    }
  });
});
