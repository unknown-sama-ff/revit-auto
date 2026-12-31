
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {ToolListChangedNotificationSchema} from '@modelcontextprotocol/sdk/types.js';
import {parseToolProfileConfig,TOOL_GROUP_BY_NAME,TOOL_GROUPS,TOOL_PROFILES} from '../tool-profiles.mjs';

async function session(fn,{args=[],env={},invalidAuthorization=false,notifications}={}){
  const dir=await mkdtemp(path.join(tmpdir(),'revit-tool-profile-'));
  const client=new Client({name:'tool-profiles',version:'1.0.0'});
  const policy=path.join(dir,'execution-authorization.json');
  try {
    if(invalidAuthorization) await writeFile(policy,'{invalid');
    if(notifications) client.setNotificationHandler(ToolListChangedNotificationSchema,notifications);
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[path.resolve(import.meta.dirname,'../revit-custom.mjs'),...args],stderr:'pipe',
      env:{REVIT_AI_CONFIG:path.join(dir,'unused.json'),REVIT_AI_EXECUTION_AUTHORIZATION:policy,
        ...env}}));
    return await fn(client);
  } finally {
    await client.close();
    await rm(dir,{recursive:true,force:true});
  }
}
const list=client=>client.listTools();
const call=(client,name,args)=>client.callTool({name,arguments:args});
const data=res=>JSON.parse(res.content[0].text);

test('startup profile selection and schema mode are fail closed',()=>{
  assert.equal(parseToolProfileConfig().mode,'facade');
  assert.equal(parseToolProfileConfig(['--profile=full']).mode,'direct');
  assert.equal(parseToolProfileConfig([],{REVIT_AUTO_TOOL_PROFILE:'cad_modeling'}).mode,'direct');
  assert.equal(parseToolProfileConfig(['--profile=full'],{REVIT_AUTO_SCHEMA_MODE:'facade'}).mode,'facade');
  assert.deepEqual([...parseToolProfileConfig().initial],TOOL_GROUPS);
  assert.deepEqual([...parseToolProfileConfig(['--profile','mep_coord'],{REVIT_AUTO_TOOL_PROFILE:'core'}).initial],TOOL_PROFILES.mep_coord);
  assert.deepEqual([...parseToolProfileConfig([],{REVIT_AUTO_TOOL_PROFILE:'cad,structure'}).initial],['core','cad','structure']);
  for(const argv of [['--profile'],['--profile','missing'],['--profile','core','--profile','full'],['--bogus']])
    assert.throws(()=>parseToolProfileConfig(argv));
  assert.throws(()=>parseToolProfileConfig([],{REVIT_AUTO_TOOL_PROFILE:'cad,unknown'}),{code:'unknown_tool_group'});
  assert.throws(()=>parseToolProfileConfig([],{REVIT_AUTO_SCHEMA_MODE:'unknown'}),{code:'unknown_tool_schema_mode'});
});

test('real MCP lists all registered tools exactly once and reduced profiles meet schema budgets',async t=>{
  const [full,core,cad,facade]=await Promise.all([
    session(list,{args:['--profile=full']}),session(list,{args:['--profile','core']}),session(list,{env:{REVIT_AUTO_TOOL_PROFILE:'cad_modeling'}}),
    session(list)]);
  await session(async client=>{
      for(const row of full.tools){
        const search=data(await call(client,'revit_toolsets',{action:'search',query:row.name}));
        assert.equal(search.matches[0]?.name,row.name);
        const description=await call(client,'revit_describe_tool',{name:row.name});
        assert.equal(description.isError,undefined,row.name+': '+JSON.stringify(description.content));
        assert.equal(data(description).inputSchema.type,'object',row.name);
      }
  });
  const names=full.tools.map(t=>t.name);
  assert.equal(names.length,new Set(names).size);
  assert.deepEqual(names.toSorted(),Object.keys(TOOL_GROUP_BY_NAME).map(x=>x.replaceAll('.','_')).toSorted());
  assert.deepEqual(facade.tools,core.tools);
  const size=Object.fromEntries(Object.entries({full,core,cad,facade}).map(([k,v])=>[k,Buffer.byteLength(JSON.stringify(v))]));
  t.diagnostic(JSON.stringify({tools:[full,core,cad,facade].map(x=>x.tools.length),bytes:size,
    estimatedTokensAt4Bytes:Object.fromEntries(Object.entries(size).map(([k,v])=>[k,Math.ceil(v/4)]))}));
  assert(size.core<size.full*.35);
  assert(size.cad<size.full*.8);
  assert(size.facade<size.full*.35);
});

test('session visibility activates and deactivates a group, notifies, then restores the startup profile',async()=>{
  let notify;const notice=new Promise(resolve=>{notify=resolve});
  await session(async client=>{
    const name='revit_cad_revision_diff';
    const start=(await list(client)).tools;
    assert(!start.some(t=>t.name===name));
    assert.equal(data(await call(client,'revit_toolsets',{action:'activate',group:'cad'})).activeGroups.includes('cad'),true);
    await Promise.race([notice,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('Missing list_changed')),3000);timer.unref()})]);
    assert((await list(client)).tools.some(t=>t.name===name));
    assert.equal((await call(client,'revit_toolsets',{action:'activate',group:'unknown'})).isError,true);
    assert.equal((await call(client,'revit_toolsets',{action:'profile',profile:'unknown'})).isError,true);
    assert.equal((await call(client,'revit_toolsets',{action:'list',group:'cad'})).isError,true);
    assert.equal((await call(client,'revit_toolsets',{action:'deactivate',group:'core'})).isError,true);
    await call(client,'revit_toolsets',{action:'deactivate',group:'cad'});
    assert.deepEqual((await list(client)).tools,start);
    await call(client,'revit_toolsets',{action:'profile',profile:'audit_delivery'});
    await call(client,'revit_toolsets',{action:'reset'});
    assert.deepEqual((await list(client)).tools,start);
  },{args:['--profile=core'],notifications:()=>notify()});
});

test('facade resolves exact aliases, enforces target schema and honors blocked write policy',async()=>{
  await session(async client=>{
    const hidden='revit_delivery_readiness';
    const search=data(await call(client,'revit_toolsets',{action:'search',query:hidden}));
    assert.equal(search.matches[0].name,hidden);
    assert.equal(search.matches[0].visible,false);
    const inspected=data(await call(client,'revit_describe_tool',{name:hidden}));
    assert.equal(inspected.logicalName,'revit.delivery.readiness');
    assert.equal(inspected.group,'delivery');
    assert.equal(inspected.visible,false);
    assert.equal(inspected.inputSchema.additionalProperties,false);
    assert.equal((await call(client,hidden,{scopeDigest:'a'.repeat(64),revision:1})).isError,true);
    const valid=await call(client,'revit_call_tool',{name:inspected.logicalName,arguments:{scopeDigest:'a'.repeat(64),revision:1}});
    assert.equal(data(valid).totals.unknown,7);
    const extra=await call(client,'revit_call_tool',{name:hidden,arguments:{scopeDigest:'a'.repeat(64),revision:1,unexpected:true}});
    assert.equal(data(extra).code,'invalid_tool_arguments');
    assert.equal((await call(client,'revit_operations_list',{unexpected:true})).isError,true);
    const denied=await call(client,'revit_call_tool',{name:'revit_plan_confirm',arguments:{planId:'synthetic'}});
    assert.equal(data(denied).code,'execution_authorization_blocked');
    const hiddenWrite=await call(client,'revit_call_tool',{name:'revit_import_commit',arguments:{planId:'synthetic'}});
    assert.equal(data(hiddenWrite).code,'execution_authorization_blocked');
    const nested=await call(client,'revit_call_tool',{name:'revit_call_tool',arguments:{}});
    assert.equal(data(nested).code,'nested_tool_control_denied');
  },{invalidAuthorization:true});
});
