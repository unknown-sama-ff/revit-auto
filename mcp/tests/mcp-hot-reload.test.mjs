import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { computeWatchFingerprint, resolveLogicalToolCall } from '../revit-custom-hot.mjs';

const mcpDir = path.resolve(import.meta.dirname, '..');
const packageVersion=JSON.parse(await fs.readFile(path.join(mcpDir, 'package.json'),'utf8')).version;
const hotProxyPath = path.join(mcpDir, 'revit-custom-hot.mjs');
const sdkServerUrl = pathToFileURL(path.join(mcpDir, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js')).href;
const sdkStdioUrl = pathToFileURL(path.join(mcpDir, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')).href;
const zodUrl = pathToFileURL(path.join(mcpDir, 'node_modules/zod/index.js')).href;

test('resolveLogicalToolCall normalizes direct and facade calls', () => {
  assert.deepEqual(
    resolveLogicalToolCall({ name: 'revit_bridge_health', arguments: { includeDiagnostics: true } }),
    { toolName: 'revit_bridge_health', toolArgs: { includeDiagnostics: true } }
  );
  assert.deepEqual(
    resolveLogicalToolCall({ name: 'revit_call_tool', arguments: { name: 'revit.target.switch', arguments: { pid: 1234 } } }),
    { toolName: 'revit_target_switch', toolArgs: { pid: 1234 } }
  );
  assert.equal(resolveLogicalToolCall(null), null);
});

test('computeWatchFingerprint detects same-size file content changes and trigger updates', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-hot-fp-'));
  try {
    const mod = path.join(dir, 'sample.mjs');
    const trigger = path.join(dir, 'mcp-hot-reload.trigger');
    await fs.writeFile(mod, 'export const v = "v1";\n', 'utf8');
    const fp1 = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger });
    await fs.writeFile(mod, 'export const v = "v2";\n', 'utf8');
    const fp2 = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger });
    assert.notEqual(fp1, fp2);

    await fs.writeFile(trigger, '2026-12-29T00:00:00Z', 'utf8');
    const fp3 = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger });
    assert.notEqual(fp2, fp3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('computeWatchFingerprint bypasses fileCache within the 2s racy-git recency window and for future timestamps', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-hot-fp-racy-'));
  try {
    const mod = path.join(dir, 'sample.mjs');
    const trigger = path.join(dir, 'mcp-hot-reload.trigger');
    const fileCache = new Map();

    // Immediate back-to-back same-size overwrites with fileCache enabled
    await fs.writeFile(mod, 'export const v = "v1";\n', 'utf8');
    const fp1 = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger, fileCache });
    assert.equal(fileCache.has('sample.mjs'), false);
    assert.equal(fp1, computeWatchFingerprint({ watchDir: dir, triggerPath: trigger }));

    await fs.writeFile(mod, 'export const v = "v2";\n', 'utf8');
    const fp2 = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger, fileCache });
    assert.notEqual(fp1, fp2);
    assert.equal(fileCache.has('sample.mjs'), false);
    assert.equal(fp2, computeWatchFingerprint({ watchDir: dir, triggerPath: trigger }));

    // Even when a later scan arrives >2s afterward, the un-aged write must not have poisoned fileCache
    const st = await fs.stat(mod, { bigint: true });
    const maxTs = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
    const fpAgedAfterRacy = computeWatchFingerprint({
      watchDir: dir,
      triggerPath: trigger,
      fileCache,
      nowNs: maxTs + 5_000_000_000n,
    });
    assert.equal(fpAgedAfterRacy, fp2);
    assert.equal(fileCache.has('sample.mjs'), true);

    // Exact 2s boundary and future timestamps must bypass and evict the stat cache
    const fpAtBoundary = computeWatchFingerprint({
      watchDir: dir,
      triggerPath: trigger,
      fileCache,
      nowNs: maxTs + 2_000_000_000n,
    });
    assert.equal(fpAtBoundary, fp2);
    assert.equal(fileCache.has('sample.mjs'), false);

    // Repopulate aged cache, then simulate a file timestamp in the future relative to scanNowNs
    computeWatchFingerprint({
      watchDir: dir,
      triggerPath: trigger,
      fileCache,
      nowNs: maxTs + 5_000_000_000n,
    });
    assert.equal(fileCache.has('sample.mjs'), true);
    const fpFuture = computeWatchFingerprint({
      watchDir: dir,
      triggerPath: trigger,
      fileCache,
      nowNs: maxTs - 5_000_000_000n,
    });
    assert.equal(fpFuture, fp2);
    assert.equal(fileCache.has('sample.mjs'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('computeWatchFingerprint reuses cached hashes for aged files with deterministic parity and never caches triggerPath', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-hot-fp-aged-'));
  try {
    const fileA = path.join(dir, 'alpha.mjs');
    const fileB = path.join(dir, 'beta.json');
    const trigger = path.join(dir, 'mcp-hot-reload.trigger');
    await fs.writeFile(fileA, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(fileB, '{"b":2}\n', 'utf8');
    await fs.writeFile(trigger, 'trigger-v1', 'utf8');

    const [stA, stB, stT] = await Promise.all([
      fs.stat(fileA, { bigint: true }),
      fs.stat(fileB, { bigint: true }),
      fs.stat(trigger, { bigint: true }),
    ]);
    const maxTs = [stA.mtimeNs, stA.ctimeNs, stB.mtimeNs, stB.ctimeNs, stT.mtimeNs, stT.ctimeNs]
      .reduce((acc, cur) => (cur > acc ? cur : acc), 0n);
    const agedNowNs = maxTs + 5_000_000_000n;

    const fileCache = new Map();
    const fpUncached = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger });
    const fpCold = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger, fileCache, nowNs: agedNowNs });
    assert.equal(fpCold, fpUncached);
    assert.equal(fileCache.size, 2);
    assert.equal(fileCache.has('alpha.mjs'), true);
    assert.equal(fileCache.has('beta.json'), true);
    assert.equal(fileCache.has('mcp-hot-reload.trigger'), false);

    // Warm hit preserves cached entry and returns identical digest
    const cachedA = fileCache.get('alpha.mjs');
    const fpWarm = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger, fileCache, nowNs: agedNowNs });
    assert.equal(fpWarm, fpUncached);
    assert.equal(fileCache.get('alpha.mjs'), cachedA);

    // Prove the cached fileHash is actually consumed without re-reading disk on aged cache hits
    fileCache.set('alpha.mjs', { ...cachedA, fileHash: '0'.repeat(64) });
    const fpSentinel = computeWatchFingerprint({ watchDir: dir, triggerPath: trigger, fileCache, nowNs: agedNowNs });
    assert.notEqual(fpSentinel, fpUncached);
    fileCache.set('alpha.mjs', cachedA);
    assert.equal(
      computeWatchFingerprint({ watchDir: dir, triggerPath: trigger, fileCache, nowNs: agedNowNs }),
      fpUncached
    );

    // Trigger updates are always observed even when agedNowNs is far in the future
    await fs.writeFile(trigger, 'trigger-v2', 'utf8');
    const fpTriggerUpdated = computeWatchFingerprint({
      watchDir: dir,
      triggerPath: trigger,
      fileCache,
      nowNs: agedNowNs + 60_000_000_000n,
    });
    assert.notEqual(fpTriggerUpdated, fpUncached);
    assert.equal(fpTriggerUpdated, computeWatchFingerprint({ watchDir: dir, triggerPath: trigger }));
    assert.equal(fileCache.has('mcp-hot-reload.trigger'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('computeWatchFingerprint prunes deleted files and clears unreadable directories from fileCache', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-hot-fp-prune-'));
  try {
    const fileA = path.join(dir, 'keep.mjs');
    const fileB = path.join(dir, 'remove.json');
    await fs.writeFile(fileA, 'export const keep = true;\n', 'utf8');
    await fs.writeFile(fileB, '{"remove":true}\n', 'utf8');

    const [stA, stB] = await Promise.all([
      fs.stat(fileA, { bigint: true }),
      fs.stat(fileB, { bigint: true }),
    ]);
    const maxTs = [stA.mtimeNs, stA.ctimeNs, stB.mtimeNs, stB.ctimeNs]
      .reduce((acc, cur) => (cur > acc ? cur : acc), 0n);
    const agedNowNs = maxTs + 5_000_000_000n;

    const fileCache = new Map();
    const fpBefore = computeWatchFingerprint({ watchDir: dir, fileCache, nowNs: agedNowNs });
    assert.equal(fileCache.size, 2);
    assert.equal(fileCache.has('remove.json'), true);

    await fs.unlink(fileB);
    const fpAfterDelete = computeWatchFingerprint({ watchDir: dir, fileCache, nowNs: agedNowNs });
    assert.notEqual(fpAfterDelete, fpBefore);
    assert.equal(fpAfterDelete, computeWatchFingerprint({ watchDir: dir }));
    assert.equal(fileCache.has('remove.json'), false);
    assert.equal(fileCache.has('keep.mjs'), true);
    assert.equal(fileCache.size, 1);

    await fs.rm(dir, { recursive: true, force: true });
    const fpUnreadable = computeWatchFingerprint({ watchDir: dir, fileCache, nowNs: agedNowNs });
    assert.equal(fpUnreadable, computeWatchFingerprint({ watchDir: dir }));
    assert.equal(fileCache.size, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('revit-custom-hot.mjs transparently wraps real revit-custom.mjs, reloads on trigger, and preserves toolset state', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-hot-real-'));
  const token = 'hot-proxy-test-token-'.repeat(3);
  const sockets = new Set();
  const bridge = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let input = '';
    socket.on('data', chunk => {
      input += chunk.toString('utf8');
      if (!input.includes('\n')) return;
      const req = JSON.parse(input.slice(0, input.indexOf('\n')));
      assert.equal(req.token, token);
      const result = req.method === 'revit.bridge.info'
        ? {
          protocol: 'revit-auto-2027-v2',
          version: packageVersion,
          features: ['bridge-runtime-health-v1'],
          confirmationMode: 'chat',
          runtimeHealth: { loadedVersion: packageVersion, healthy: true },
        }
        : { ok: true };
      socket.end(JSON.stringify({ protocol: 'revit-auto-2027-v2', ok: true, result }) + '\n');
    });
  });

  let client;
  try {
    await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
    const configPath = path.join(dir, 'bridge.json');
    const triggerPath = path.join(dir, 'mcp-hot-reload.trigger');
    const logPath = path.join(dir, 'mcp-hot-reload.log');
    await fs.writeFile(configPath, JSON.stringify({ port: bridge.address().port, token }), 'utf8');

    client = new Client({ name: 'hot-proxy-real-test', version: '1.0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [hotProxyPath, '--profile=core'],
      env: {
        REVIT_AUTO_TRANSPORT:'tcp_only',
        REVIT_AI_CONFIG: configPath,
        REVIT_AUTO_SCHEMA_MODE: 'direct',
        REVIT_AUTO_MCP_TRIGGER: triggerPath,
        REVIT_AUTO_MCP_HOT_LOG: logPath,
      },
      stderr: 'pipe',
    }));

    const health1Res = await client.callTool({ name: 'revit_bridge_health', arguments: {} });
    assert.notEqual(health1Res.isError, true);
    const health1 = JSON.parse(health1Res.content[0].text);
    assert.equal(health1.mcpHotReload.enabled, true);
    assert.equal(health1.mcpHotReload.reloadCount, 0);
    const pid1 = health1.mcpHotReload.workerPid;
    assert.ok(Number.isInteger(pid1) && pid1 > 0);

    // Mutate session toolsets (activate cad group) before triggering hot reload
    const ts1Res = await client.callTool({ name: 'revit_toolsets', arguments: { action: 'activate', group: 'cad' } });
    assert.notEqual(ts1Res.isError, true);
    const ts1 = JSON.parse(ts1Res.content[0].text);
    assert.ok(ts1.activeGroups.includes('cad'));

    // Touch trigger file to force MCP worker hot reload
    await fs.writeFile(triggerPath, new Date().toISOString(), 'utf8');

    const health2Res = await client.callTool({ name: 'revit_bridge_health', arguments: {} });
    assert.notEqual(health2Res.isError, true);
    const health2 = JSON.parse(health2Res.content[0].text);
    assert.equal(health2.mcpHotReload.reloadCount, 1);
    assert.notEqual(health2.mcpHotReload.workerPid, pid1);
    assert.ok(health2.mcpHotReload.lastReloadUtc);

    // Verify toolset state was replayed onto the new worker
    const ts2Res = await client.callTool({ name: 'revit_toolsets', arguments: { action: 'list' } });
    assert.notEqual(ts2Res.isError, true);
    const ts2 = JSON.parse(ts2Res.content[0].text);
    assert.ok(ts2.activeGroups.includes('cad'));

    const logText = await fs.readFile(logPath, 'utf8');
    assert.match(logText, /\[McpHotProxy\] HotReload #1 .* OK:/);
  } finally {
    try { await client?.close(); } catch { }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => bridge.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('revit-custom-hot.mjs reloads edited code, protects in-flight calls, survives syntax errors, and emits tools/list_changed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-hot-edit-'));
  const workerFile = path.join(dir, 'worker.mjs');
  const logicFile = path.join(dir, 'logic.mjs');
  const logPath = path.join(dir, 'mcp-hot-reload.log');
  const triggerPath = path.join(dir, 'mcp-hot-reload.trigger');

  const writeLogic = async ({ version, extraTool = false, broken = false }) => {
    if (broken) {
      await fs.writeFile(logicFile, 'export const VERSION = {{{ BROKEN_SYNTAX;\n', 'utf8');
      return;
    }
    await fs.writeFile(logicFile, `export const VERSION = ${JSON.stringify(version)};\nexport const EXTRA_TOOL = ${extraTool};\n`, 'utf8');
  };

  await writeLogic({ version: 'v1', extraTool: false });
  await fs.writeFile(workerFile, `
import { McpServer } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { z } from ${JSON.stringify(zodUrl)};
import { VERSION, EXTRA_TOOL } from './logic.mjs';
import {writeFileSync} from 'node:fs';

const server = new McpServer({ name: 'hot-fixture', version: '1.0.0' });
server.registerTool('demo_echo', {
  description: 'Return fixture version and pid',
  inputSchema: { delayMs: z.number().int().min(0).max(2000).optional() },
}, async ({ delayMs = 0 }) => {
  if (delayMs > 0) {
    writeFileSync(new URL('started.flag',import.meta.url), 'started');
    await new Promise(r => setTimeout(r, delayMs));
  }
  return { content: [{ type: 'text', text: JSON.stringify({ version: VERSION, pid: process.pid }) }] };
});
server.registerTool('demo_review', { inputSchema: {pending:z.boolean()} }, async ({pending})=>({
  _meta: {'revit-auto/hotState':{partialWrite:pending,target:null,local:false}},
  isError:pending,content:[{type:'text',text:'{}'}]
}));
server.registerTool('revit_bridge_health', {
  description: 'Fixture bridge health',
  inputSchema: {},
}, async () => ({ content: [{ type: 'text', text: JSON.stringify({ loadedVersion: VERSION }) }] }));
if (EXTRA_TOOL) {
  server.registerTool('demo_extra', {
    description: 'Newly added tool',
    inputSchema: {},
  }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ extra: true, version: VERSION }) }] }));
}
await server.connect(new StdioServerTransport());
`, 'utf8');

  let client;
  let listChangedCount = 0;
  try {
    client = new Client(
      { name: 'hot-proxy-edit-test', version: '1.0' },
      {
        capabilities: {},
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => { listChangedCount += 1; },
          },
        },
      }
    );
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [hotProxyPath],
      env: {
        REVIT_AUTO_TRANSPORT:'tcp_only',
        REVIT_AUTO_MCP_WORKER: workerFile,
        REVIT_AUTO_MCP_WATCH_DIR: dir,
        REVIT_AUTO_MCP_TRIGGER: triggerPath,
        REVIT_AUTO_MCP_HOT_LOG: logPath,
      },
      stderr: 'pipe',
    }));

    // Seed initial tools digest
    const initialTools = await client.listTools();
    assert.equal(initialTools.tools.some(t => t.name === 'demo_extra'), false);

    // 1. In-flight protection: start slow v1 call, edit to v2 mid-flight -> v1 finishes intact, next call gets v2
    const slowPromise = client.callTool({ name: 'demo_echo', arguments: { delayMs: 350 } });
    const started=path.join(dir,'started.flag');
    const deadline=Date.now()+5000;
    while(!(await fs.stat(started).catch(()=>null))) {
      assert(Date.now()<deadline,'Fixture never accepted the first request');
      await new Promise(r=>setTimeout(r,10));
    }
    await writeLogic({ version: 'v2', extraTool: false });
    const slowRes = await slowPromise;
    assert.notEqual(slowRes.isError, true);
    const slowData = JSON.parse(slowRes.content[0].text);
    assert.equal(slowData.version, 'v1');

    // Next call after quiescence hot-reloads to v2
    const v2Res = await client.callTool({ name: 'demo_echo', arguments: {} });
    assert.notEqual(v2Res.isError, true);
    const v2Data = JSON.parse(v2Res.content[0].text);
    assert.equal(v2Data.version, 'v2');
    assert.notEqual(v2Data.pid, slowData.pid);

    // 2. Broken edit: candidate fails, MCP connection stays alive, error surfaced clearly, health still works
    await writeLogic({ version: 'broken', broken: true });
    const brokenRes = await client.callTool({ name: 'demo_echo', arguments: {} });
    assert.equal(brokenRes.isError, true);
    const brokenPayload = JSON.parse(brokenRes.content[0].text);
    assert.equal(brokenPayload.code, 'mcp_hot_reload_failed');
    assert.equal(brokenPayload.fallbackWorkerAlive, true);
    assert.match(brokenPayload.reloadError.stderrExcerpt ?? '', /SyntaxError/);

    const healthDuringBroken = await client.callTool({ name: 'revit_bridge_health', arguments: {} });
    assert.notEqual(healthDuringBroken.isError, true);
    const healthData = JSON.parse(healthDuringBroken.content[0].text);
    assert.equal(healthData.loadedVersion, 'v2');
    assert.ok(healthData.mcpHotReload.lastReloadError);

    // 3. Recovery + new tool added: reloads cleanly, clears lastReloadError, emits tools/list_changed
    await writeLogic({ version: 'v3', extraTool: true });
    const v3Res = await client.callTool({ name: 'demo_echo', arguments: {} });
    assert.notEqual(v3Res.isError, true);
    const v3Data = JSON.parse(v3Res.content[0].text);
    assert.equal(v3Data.version, 'v3');
    assert.notEqual(v3Data.pid, v2Data.pid);

    const updatedTools = await client.listTools();
    assert.equal(updatedTools.tools.some(t => t.name === 'demo_extra'), true);
    assert.ok(listChangedCount >= 1, 'Expected notifications/tools/list_changed after adding a new tool');

    const extraRes = await client.callTool({ name: 'demo_extra', arguments: {} });
    assert.notEqual(extraRes.isError, true);
    assert.deepEqual(JSON.parse(extraRes.content[0].text), { extra: true, version: 'v3' });
    // A pending write review cannot be cleared by swapping workers after an edit.
    const pending=await client.callTool({name:'demo_review',arguments:{pending:true}});
    assert.equal(pending.isError,true);
    assert.equal(pending._meta?.['revit-auto/hotState'],undefined);
    await writeLogic({version:'v4',extraTool:true});
    const during=JSON.parse((await client.callTool({name:'revit_bridge_health',arguments:{}})).content[0].text);
    assert.equal(during.loadedVersion,'v3');
    assert.equal(during.mcpHotReload.deferredForPartialWrite,true);
    await client.callTool({name:'demo_review',arguments:{pending:false}});
    const after=JSON.parse((await client.callTool({name:'revit_bridge_health',arguments:{}})).content[0].text);
    assert.equal(after.loadedVersion,'v4');
    assert.equal(after.mcpHotReload.deferredForPartialWrite,false);
  } finally {
    try { await client?.close(); } catch { }
    await fs.rm(dir, { recursive: true, force: true });
  }
});
