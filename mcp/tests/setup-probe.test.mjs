import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {probeSetup} from '../setup-probe.mjs';

const version = JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version;
const entry = path.resolve(import.meta.dirname,'../revit-custom-hot.mjs');

async function withBridge(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(),'revit-probe-'));
  const config = path.join(dir,'fixture.json');
  const token = 'local-probe-fixture-'.repeat(3);
  const sockets = new Set();
  const calls = [];
  const identity = {pid:2345,revitYear:2027,targetId:'revit-2027-2345',processStartUtc:'2026-01-01T01:01:01.1234567Z'};
  const info = {protocol:'revit-auto-2027-v2',version,features:['bridge-runtime-health-v1','multi-instance-bridge-v1'],
    confirmationMode:'chat',runtimeHealth:{loadedVersion:version+'.0',hotReloadHostAvailable:true,hotReloadReady:true}};
  const bridge = net.createServer(socket=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
    let text='';
    socket.on('data',chunk=>{
      text+=chunk;
      if(!text.includes('\n'))return;
      const request=JSON.parse(text.trim());
      assert.equal(request.token,token);
      calls.push(request.method);
      socket.end(JSON.stringify({ok:true,protocol:info.protocol,result:{...info,...identity}})+'\n');
    });
  });
  try {
    bridge.listen(0,'127.0.0.1');
    await once(bridge,'listening');
    const writeRecord=()=>writeFile(config,JSON.stringify({schemaVersion:1,port:bridge.address().port,
      token,...identity,startedUtc:'2026-01-01T01:01:02Z'}));
    await writeRecord();
    const env={REVIT_AI_CONFIG:config,REVIT_AUTO_TRANSPORT:'tcp_only',
      REVIT_AUTO_MCP_HOT_LOG:path.join(dir,'hot.log'),REVIT_AUTO_MCP_TRIGGER:path.join(dir,'reload.trigger')};
    await run({env,info,identity,writeRecord,calls,token});
    assert.ok(calls.every(method=>method==='revit.bridge.info'),'probe must never query or modify a document');
  } finally {
    for(const socket of sockets)socket.destroy();
    await new Promise(resolve=>bridge.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
}

test('offline self-check actually invokes a hidden read-only tool with no CAD or bridge traffic',async()=>{
  await withBridge(async ({env,calls})=>{
    const result=await probeSetup({year:2025,offline:true,env});
    assert.equal(result.failure,null);
    assert.ok(result.mcp && result.facade && result.onDemand && result.visibleTools>0);
    assert.equal(result.mcpHot,false);
    assert.equal(result.bridge,'skipped');
    assert.equal(result.nativeHot,null);
    assert.deepEqual(calls,[]);
  });
});

test('self-check verifies the selected year, loaded add-in and both hot layers without a document',async()=>{
  await withBridge(async ({env,calls,info,token})=>{
    const result=await probeSetup({year:2027,hot:true,env});
    assert.equal(result.failure,null);
    assert.equal(result.bridge,'verified');
    assert.equal(result.loadedVersion,version+'.0');
    assert.ok(result.onDemand && result.mcpHot && result.nativeHot);
    assert.ok(!JSON.stringify(result).includes(token));
    assert.ok(calls.length>=3);
    const wrong=await probeSetup({year:2025,env});
    assert.equal(wrong.bridge,'year_unverified');
    assert.equal(wrong.nativeHot,null);
    info.runtimeHealth.loadedVersion='0.0.1.0';
    const drift=await probeSetup({year:2027,hot:true,env:{...env,REVIT_AUTO_MCP_HOT_RELOAD:'off'}});
    assert.equal(drift.bridge,'version_mismatch');
    assert.equal(drift.mcpHot,false);
  });
});

test('hot proxy replays a verified target, refuses PID reuse and can recover by explicit reset',async()=>{
  await withBridge(async ({env,identity,writeRecord})=>{
    const client=new Client({name:'target-pin-restore',version:'1'});
    const call=(name,args={})=>client.callTool({name,arguments:args});
    const decode=res=>JSON.parse(res.content[0].text);
    try {
      await client.connect(new StdioClientTransport({command:process.execPath,args:[entry],env,stderr:'ignore'}));
      const pin=await call('revit_target_switch',{pid:identity.pid});
      assert.equal(decode(pin).boundTarget.targetId,identity.targetId);
      assert.equal(pin._meta?.['revit-auto/hotState'],undefined);
      const first=decode(await call('revit_bridge_health')).mcpHotReload;
      await writeFile(env.REVIT_AUTO_MCP_TRIGGER,'first');
      const second=decode(await call('revit_bridge_health')).mcpHotReload;
      assert.equal(second.reloadCount,1);
      assert.notEqual(second.workerPid,first.workerPid);
      assert.equal(decode(await call('revit_target_list')).boundTarget.processStartUtc,identity.processStartUtc);
      identity.processStartUtc='2026-01-01T01:01:01.1234568Z';
      await writeRecord();
      await writeFile(env.REVIT_AUTO_MCP_TRIGGER,'next');
      const blocked=await call('revit_toolsets',{action:'list'});
      assert.equal(blocked.isError,true);
      assert.equal(decode(blocked).code,'mcp_hot_reload_failed');
      assert.equal(decode(blocked).fallbackWorkerAlive,true);
      assert.equal(decode(await call('revit_target_switch',{reset:true})).reset,true);
      const recovered=decode(await call('revit_bridge_health')).mcpHotReload;
      assert.equal(recovered.reloadCount,2);
      assert.equal(recovered.lastReloadError,undefined);
    } finally {await client.close();}
  });
});
