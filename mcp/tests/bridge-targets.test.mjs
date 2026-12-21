import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { createBridgeSession } from '../bridge.mjs';

const protocol='revit-auto-2027-v2';
const token='synthetic-auth-material-for-a-loopback-only-test';
const start='2026-01-01T11:01:01.0220001Z';
const reused='2026-01-01T11:01:01.0220002Z';

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-targets-'));
  const old=process.env.REVIT_AI_CONFIG;
  delete process.env.REVIT_AI_CONFIG;
  const servers=[];
  t.after(async()=>{
    if (old===undefined) delete process.env.REVIT_AI_CONFIG; else process.env.REVIT_AI_CONFIG=old;
    await Promise.all(servers.filter(s=>s.listening).map(s=>new Promise(resolve=>s.close(resolve))));
    await fs.rm(dir,{recursive:true,force:true});
  });
  async function add(pid=2101,revitYear=2027) {
    const targetId='revit-'+revitYear+'-'+pid;
    const file=path.join(dir,'bridge-'+revitYear+'-'+pid+'.json');
    const info={protocol,confirmationMode:'chat',features:['multi-instance-bridge-v1'],
      pid,revitVersion:String(revitYear),targetId,processStartUtc:start};
    const calls=[];
    const server=net.createServer(socket=>{
      let buffer='';
      socket.on('data',chunk=>{
        buffer+=chunk.toString('utf8');
        if (!buffer.includes('\n')) return;
        const request=JSON.parse(buffer);
        assert.equal(request.token,token);
        const {method,targetIdentity}=request;
        calls.push({method,targetIdentity});
        const result=method==='revit.bridge.info'?info:method==='revit.plan.create'?{planId:'plan-1'}:{pid};
        socket.end(JSON.stringify({protocol,ok:true,result})+'\n');
      });
    });
    servers.push(server);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const record={schemaVersion:1,targetId,pid,revitYear,port:server.address().port,token,
      processStartUtc:start,startedUtc:'2026-01-01T11:01:02Z'};
    const write=changes=>fs.writeFile(file,JSON.stringify({...record,...changes}));
    await write();
    return {pid,record,targetId,info,calls,file,write,server};
  }
  return {dir,add,...createBridgeSession(dir)};
}

test('one verified active instance routes automatically; stale registration stays on disk',async t=>{
  const f=await fixture(t), a=await f.add(), stale=await f.add(2202);
  await new Promise(resolve=>stale.server.close(resolve));
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  const list=await f.listRevitTargets();
  assert.equal(list.source,'registry');
  assert.equal(list.boundTarget,null);
  assert.equal(list.pinnedTarget.pid,a.pid);
  assert.deepEqual(list.targets.map(r=>r.status),['active','stale']);
  assert(!JSON.stringify(list).includes(token));
  assert.deepEqual(JSON.parse(await fs.readFile(stale.file)),stale.record);
  assert.deepEqual(a.calls[1],{method:'revit.context.get',targetIdentity:{pid:a.pid,targetId:a.targetId,processStartUtc:start}});
});

test('multiple live targets require explicit switch; list, error and switch never expose secrets',async t=>{
  const f=await fixture(t), a=await f.add(), b=await f.add(2202,2025);
  await assert.rejects(f.callRevit('revit.plan.create',{operations:[]}),e=>{
    assert.equal(e.code,'ambiguous_target');
    assert.equal(e.details.candidates.length,2);
    assert.deepEqual(Object.keys(e.details.candidates[0]).sort(),['pid','port','processStartUtc','revitYear','targetId']);
    assert(!JSON.stringify(e).includes(token));
    return true;
  });
  assert([...a.calls,...b.calls].every(c=>c.method==='revit.bridge.info'));
  const switched=await f.switchRevitTarget({targetId:b.targetId});
  assert.equal(switched.boundTarget.pid,b.pid);
  assert(!JSON.stringify(switched).includes(token));
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:b.pid});
  assert.equal((await f.listRevitTargets()).boundTarget.pid,b.pid);
  await f.switchRevitTarget({pid:a.pid,revitYear:2027});
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  await f.switchRevitTarget({reset:true});
  await assert.rejects(f.callRevit('revit.context.get'),{code:'ambiguous_target'});
  assert.equal((await f.listRevitTargets()).pinnedTarget,null);
  assert.deepEqual(JSON.parse(await fs.readFile(a.file)),a.record);
});

test('PID reuse within one millisecond is rejected before a write, even after registration replacement',async t=>{
  const f=await fixture(t), a=await f.add();
  await f.switchRevitTarget({pid:a.pid});
  await a.write({startedUtc:'2026-01-01T11:04:00Z',processStartUtc:start.replace('Z','+00:00')});
  assert.equal((await f.callRevit('revit.bridge.info')).pid,a.pid);
  a.info.processStartUtc=reused;
  await assert.rejects(f.callRevit('revit.plan.create',{operations:[]}),{code:'target_identity_mismatch'});
  await a.write({processStartUtc:reused});
  await assert.rejects(f.callRevit('revit.plan.create',{operations:[]}),{code:'target_identity_mismatch'});
  assert(a.calls.every(c=>c.method==='revit.bridge.info'));
});

test('a prior target disappearing cannot redirect writes, including after reset or explicit switch for an old plan',async t=>{
  const f=await fixture(t), a=await f.add();
  const plan=await f.callRevit('revit.plan.create',{operations:[]});
  assert.equal(a.calls.at(-1).targetIdentity.processStartUtc,start);
  await fs.unlink(a.file);
  const b=await f.add(2202);
  await assert.rejects(f.callRevit('revit.plan.confirm',plan),{code:'target_identity_mismatch'});
  await f.switchRevitTarget({reset:true});
  await assert.rejects(f.callRevit('revit.plan.confirm',plan),{code:'target_identity_mismatch'});
  await f.switchRevitTarget({pid:b.pid});
  await assert.rejects(f.callRevit('revit.plan.confirm',plan),{code:'target_identity_mismatch'});
  assert(b.calls.every(c=>c.method==='revit.bridge.info'));
});

test('malformed selectors never clear binding and a compound operation interlocks target changes',async t=>{
  const f=await fixture(t), a=await f.add();
  await f.switchRevitTarget({pid:a.pid});
  for (const selector of [{}, {reset:false},{pid:a.pid,reset:true},{pid:a.pid,targetId:a.targetId},{pid:'1'}])
    await assert.rejects(f.switchRevitTarget(selector),{code:'invalid_target_selector'});
  await f.withRevitTargetScope(async()=>{
    await f.callRevit('revit.context.get');
    await assert.rejects(f.switchRevitTarget({reset:true}),{code:'target_busy'});
    assert.equal((await f.listRevitTargets()).boundTarget.pid,a.pid);
  });
});

test('explicit legacy config never scans or routes to the registry and still supports legacy servers',async t=>{
  const f=await fixture(t), a=await f.add(), b=await f.add(2202);
  for(const key of ['targetId','processStartUtc','features']) delete a.info[key];
  const file=path.join(f.dir,'explicit.json');
  await fs.writeFile(file,JSON.stringify({port:a.record.port,token,planLifetimeMinutes:12}));
  process.env.REVIT_AI_CONFIG=file;
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.equal(a.calls.at(-1).targetIdentity,undefined);
  const list=await f.listRevitTargets();
  assert.equal(list.source,'explicit');
  assert.equal(list.targets.length,1);
  assert.equal(list.targets[0].legacy,true);
  await assert.rejects(f.switchRevitTarget({pid:b.pid}),{code:'target_unavailable'});
  await fs.writeFile(file,'{"token":"'+token+'"');
  await assert.rejects(f.callRevit('revit.context.get'),e=>e.code==='invalid_bridge_settings'&&!e.message.includes(token));
  assert.equal(b.calls.length,0);
});

test('legacy single bridge fallback only without instance files; reject malformed records and linked paths',async t=>{
  const f=await fixture(t), a=await f.add();
  await fs.writeFile(path.join(f.dir,'bridge.json'),JSON.stringify({port:a.record.port,token}));
  for (const changes of [{extra:true},{schemaVersion:2},{pid:3},{token:'short'},{startedUtc:'bad'}]) {
    await a.write(changes);
    const row=(await f.listRevitTargets()).targets[0];
    assert.equal(row.status,'stale');
    assert.equal(row.reason,'invalid_bridge_settings');
    await assert.rejects(f.callRevit('revit.context.get'),{code:'target_unavailable'});
  }
  await fs.writeFile(a.file,JSON.stringify(a.record).replace('{','{"pid":123,'));
  assert.equal((await f.listRevitTargets()).targets[0].reason,'invalid_bridge_settings');
  assert.equal(a.calls.length,0);
  await fs.unlink(a.file);
  assert.equal((await f.listRevitTargets()).source,'legacy');
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  const real=path.join(f.dir,'actual');
  await fs.mkdir(real);
  await fs.writeFile(path.join(real,'bridge.json'),JSON.stringify({port:a.record.port,token}));
  const link=path.join(f.dir,'linked');
  await fs.symlink(real,link,process.platform==='win32'?'junction':'dir');
  process.env.REVIT_AI_CONFIG=path.join(link,'bridge.json');
  const before=a.calls.length;
  await assert.rejects(f.callRevit('revit.context.get'),{code:'target_unavailable'});
  assert.equal(a.calls.length,before);
});

test('identity feature is mandatory, and an echoed credential never appears in diagnostic output',async t=>{
  const f=await fixture(t), a=await f.add();
  a.info.features=[];
  await assert.rejects(f.switchRevitTarget({pid:a.pid}),{code:'target_identity_mismatch'});
  a.info.features=['multi-instance-bridge-v1'];
  a.info.unsafe=token;
  const result=await f.listRevitTargets();
  assert.equal(result.targets[0].status,'stale');
  assert(!JSON.stringify(result).includes(token));
});
