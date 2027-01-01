import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { createBridgeSession } from '../bridge.mjs';
import { createTargetRouter } from '../bridge-targets.mjs';
import { randomBytes } from 'node:crypto';

const protocol='revit-auto-2027-v2';
const token='synthetic-auth-material-for-a-loopback-only-test';
const start='2026-01-01T11:01:01.0220001Z';
const reused='2026-01-01T11:01:01.0220002Z';

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'bridge-targets-'));
  const old=process.env.REVIT_AI_CONFIG;
  const oldCache=process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS;
  const oldTransport=process.env.REVIT_AUTO_TRANSPORT;
  delete process.env.REVIT_AI_CONFIG;
  delete process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS;
  delete process.env.REVIT_AUTO_TRANSPORT;
  const servers=[];
  t.after(async()=>{
    if (old===undefined) delete process.env.REVIT_AI_CONFIG; else process.env.REVIT_AI_CONFIG=old;
    if (oldCache===undefined) delete process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS; else process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS=oldCache;
    if (oldTransport===undefined) delete process.env.REVIT_AUTO_TRANSPORT; else process.env.REVIT_AUTO_TRANSPORT=oldTransport;
    await Promise.all(servers.filter(s=>s.listening).map(s=>new Promise(resolve=>s.close(resolve))));
    await fs.rm(dir,{recursive:true,force:true});
  });
  async function add(pid=2101,revitYear=2027,{onSocket}={}) {
    const targetId='revit-'+revitYear+'-'+pid;
    const file=path.join(dir,'bridge-'+revitYear+'-'+pid+'.json');
    const info={protocol,confirmationMode:'chat',features:['multi-instance-bridge-v1'],
      pid,revitVersion:String(revitYear),targetId,processStartUtc:start};
    const calls=[];
    const server=net.createServer(socket=>{
      if (onSocket && onSocket(socket)===false) return;
      let buffer='';
      socket.on('data',chunk=>{
        buffer+=chunk.toString('utf8');
        if (!buffer.includes('\n')) return;
        const request=JSON.parse(buffer);
        assert.equal(request.token,token);
        const {method,targetIdentity}=request;
        calls.push({method,targetIdentity});
        if (onSocket && onSocket(socket,request)===false) return;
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

async function maxStatMsCeil(filePath) {
  const st=await fs.lstat(filePath,{bigint:true});
  const maxNs=st.mtimeNs>st.ctimeNs?st.mtimeNs:st.ctimeNs;
  return Number((maxNs+999_999n)/1_000_000n);
}

test('readonly resolve cache reduces aged single-target batch RPCs from 2N to N+1 while staying strictly opt-in and guarded',async t=>{
  const f=await fixture(t), a=await f.add();
  process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS='120000';

  // Within the 2s racy window (real clock right after file creation), cache must stay bypassed.
  await f.callRevit('revit.context.get');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,2);
  a.calls.length=0;

  // Advance clock past the 2s racy window so bridge-*.json is aged.
  const agedNow=(await maxStatMsCeil(a.file))+5000;
  t.mock.method(Date,'now',()=>agedNow);

  const N=6;
  for (let i=0;i<N;i++) {
    assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  }
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,1,'expected 1 bridge.info probe for aged readonly batch');
  assert.equal(a.calls.filter(c=>c.method==='revit.context.get').length,N);
  assert.equal(a.calls.length,N+1,'expected N+1 total RPCs instead of 2N');

  // revit.bridge.info, capability-gated reads, writes/plans, and cacheMs<=0 must bypass and invalidate cache.
  await f.callRevit('revit.bridge.info');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,2);
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,3,'prior bridge.info call must have invalidated cache');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,3,'re-cached after aged readonly call');

  await f.callRevit('revit.search',{},undefined,{requiredFeatures:['multi-instance-bridge-v1']});
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,4,'capability-gated call must bypass cache');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,5,'capability-gated call must invalidate cache');

  await f.callRevit('revit.plan.create',{operations:[]});
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,6,'plan write call must bypass cache');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,7,'plan write call must invalidate cache');

  process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS='0';
  await f.callRevit('revit.context.get');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,9,'cacheMs=0 must probe on every call');
});

test('spawning a second bridge-*.json immediately busts readonly resolve cache and raises ambiguous_target',async t=>{
  const f=await fixture(t), a=await f.add();
  process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS='120000';
  const agedNow=(await maxStatMsCeil(a.file))+5000;
  t.mock.method(Date,'now',()=>agedNow);

  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,1);

  const b=await f.add(2202,2026);
  const contextBefore=a.calls.filter(c=>c.method==='revit.context.get').length;
  await assert.rejects(f.callRevit('revit.context.get'),e=>{
    assert.equal(e.code,'ambiguous_target');
    assert.equal(e.details.candidates.length,2);
    return true;
  });
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,2);
  assert.equal(b.calls.filter(c=>c.method==='revit.bridge.info').length,1);
  assert.equal(a.calls.filter(c=>c.method==='revit.context.get').length,contextBefore,'must not send context.get when ambiguous');
  assert.equal(b.calls.filter(c=>c.method==='revit.context.get').length,0);
});

test('presence of a stale second bridge-*.json disables unpinned readonly resolve cache so sibling wake-up triggers ambiguous_target',async t=>{
  const f=await fixture(t), a=await f.add();
  let bAlive=false;
  const b=await f.add(2202,2027,{
    onSocket(socket,request) {
      if (!request && !bAlive) { socket.destroy(); return false; }
      return true;
    }
  });
  process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS='120000';
  const agedNow=Math.max(await maxStatMsCeil(a.file),await maxStatMsCeil(b.file))+5000;
  t.mock.method(Date,'now',()=>agedNow);

  // bound === null with 2 bridge-*.json files (one stale): MUST NEVER cache, always probe.
  for (let i=1;i<=3;i++) {
    assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
    assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,i);
  }

  // Wake up the stale sibling WITHOUT modifying b.file on disk!
  bAlive=true;
  await assert.rejects(f.callRevit('revit.context.get'),{code:'ambiguous_target'});
  assert.equal(b.calls.filter(c=>c.method==='revit.bridge.info').length,1);

  // Explicit switch binds target a (bound !== null) -> safe to cache bound target; reset invalidates cache.
  await f.switchRevitTarget({targetId:a.targetId});
  const probesAfterSwitch=a.calls.filter(c=>c.method==='revit.bridge.info').length;
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,probesAfterSwitch+1);

  await f.switchRevitTarget({reset:true});
  await assert.rejects(f.callRevit('revit.context.get'),{code:'ambiguous_target'});
});

test('switching REVIT_AUTO_TRANSPORT or creating/mutating/deleting pipe-*.json immediately busts readonly resolve cache',async t=>{
  const f=await fixture(t), a=await f.add();
  process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS='120000';
  process.env.REVIT_AUTO_TRANSPORT='pipe_preferred';

  let mockNow=(await maxStatMsCeil(a.file))+5000;
  t.mock.method(Date,'now',()=>mockNow);

  await f.callRevit('revit.context.get');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,1);

  // 1. Switching REVIT_AUTO_TRANSPORT immediately busts cache.
  process.env.REVIT_AUTO_TRANSPORT='tcp_only';
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,2);
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,2);

  // 2. Creating sibling pipe-*.json immediately busts cache (even under tcp_only / non-Windows).
  const pipeFile=path.join(f.dir,`pipe-2027-${a.pid}.json`);
  const nonce=randomBytes(8).toString('hex');
  const pipeRecord={
    schemaVersion:1,targetId:a.targetId,pipeName:`revit-auto-2027-${a.pid}-${nonce}`,
    token,pid:a.pid,processStartUtc:start,revitYear:2027,startedUtc:'2026-01-01T11:01:02Z'
  };
  await fs.writeFile(pipeFile,JSON.stringify(pipeRecord));
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,3,'creating pipe-*.json must bust cache');
  // Since mockNow is already >2s ahead of pipeFile stat, the new aged pipe-*.json is now cached.
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,3);

  // 3. Mutating pipe-*.json within the 2s racy window immediately busts and keeps cache bypassed until aged.
  await fs.writeFile(pipeFile,JSON.stringify({...pipeRecord,startedUtc:'2026-01-01T11:01:02.0000001Z'}));
  mockNow=await maxStatMsCeil(pipeFile);
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,4,'mutating pipe-*.json must bust cache');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,5,'racy <2s pipe-*.json must stay uncached');

  // 4. Re-age pipe-*.json, confirm hit, then mutate while aged -> pipeKey mismatch busts cache immediately.
  mockNow=Math.max(await maxStatMsCeil(a.file),await maxStatMsCeil(pipeFile))+5000;
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,6);
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,6);

  await fs.writeFile(pipeFile,JSON.stringify({...pipeRecord,startedUtc:'2026-01-01T11:01:02.0000002Z'})+' ');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,7,'aged pipe-*.json size/stat mutation must bust cache');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,7);

  // 5. Deleting pipe-*.json immediately busts cache (pipeMissing flips false -> true).
  await fs.unlink(pipeFile);
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,8,'deleting pipe-*.json must bust cache');
  await f.callRevit('revit.context.get');
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,8);
});

test('transport or protocol errors immediately invalidate readonly resolve cache and returned route/info clones cannot poison cache',async t=>{
  let failureMode=null;
  const f=await fixture(t);
  const a=await f.add(2101,2027,{
    onSocket(socket,request) {
      if (!request || request.method==='revit.bridge.info') return true;
      if (failureMode==='disconnect') { socket.destroy(); return false; }
      if (failureMode==='protocol') {
        socket.end(JSON.stringify({protocol:'legacy-v1',ok:true,result:{}})+'\n');
        return false;
      }
      return true;
    }
  });
  process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS='120000';
  const agedNow=(await maxStatMsCeil(a.file))+5000;
  t.mock.method(Date,'now',()=>agedNow);

  // Warm cache
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,1);

  // 1. Transport disconnect error must invalidate cache so next call re-discovers.
  failureMode='disconnect';
  await assert.rejects(f.callRevit('revit.context.get'),{code:'bridge_connection_closed'});
  failureMode=null;
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,2,'must re-discover after transport disconnect');
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,2);

  // 2. Protocol mismatch error must invalidate cache so next call re-discovers.
  failureMode='protocol';
  await assert.rejects(f.callRevit('revit.context.get'),{code:'bridge_protocol_mismatch'});
  failureMode=null;
  assert.deepEqual(await f.callRevit('revit.context.get'),{pid:a.pid});
  assert.equal(a.calls.filter(c=>c.method==='revit.bridge.info').length,3,'must re-discover after protocol mismatch');

  // 3. Direct router check: cached resolve returns isolated route/info clones and skips redundant per-file checkDirectory walks.
  let probeCalls=0;
  const router=createTargetRouter(f.dir,async()=>{
    probeCalls++;
    return {...a.info,features:[...a.info.features]};
  });
  const first=await router.resolve(undefined,{readonlyCacheMs:120000});
  first.route.port=1;
  first.route.targetIdentity.pid=999999;
  first.info.features.push('poisoned');
  const second=await router.resolve(undefined,{readonlyCacheMs:120000});
  assert.equal(probeCalls,1);
  assert.equal(second.route.port,a.record.port);
  assert.equal(second.route.targetIdentity.pid,a.pid);
  assert.deepEqual(second.info.features,['multi-instance-bridge-v1']);
  second.route.port=2;
  second.info.features.push('poisoned-again');
  const third=await router.resolve(undefined,{readonlyCacheMs:120000});
  assert.equal(probeCalls,1);
  assert.equal(third.route.port,a.record.port);
  assert.deepEqual(third.info.features,['multi-instance-bridge-v1']);

  // 4. Verify (1a): registry discovery runs checkDirectory once per batch instead of repeating ancestor lstat per file.
  await f.add(2202,2027);
  const resolvedDir=path.resolve(f.dir);
  let dirLstatCount=0;
  const origLstat=fs.lstat;
  t.mock.method(fs,'lstat',async(targetPath,...rest)=>{
    if (path.resolve(String(targetPath))===resolvedDir) dirLstatCount++;
    return origLstat.call(fs,targetPath,...rest);
  });
  const listed=await f.listRevitTargets();
  assert.equal(listed.targets.length,2);
  assert.equal(dirLstatCount,1,'registry discovery must check runtimeDirectory once per batch, not once per file');
});
