#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installParentLifetimeGuard } from './parent-lifetime.mjs';

const DEFAULT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const DEFAULT_RELOAD_TIMEOUT_MS = 20000;
const MAX_STDERR_BYTES = 8192;
const WATCH_FILE_PATTERN = /\.(?:m?js|cjs|json)$/i;
const DEFAULT_EXCLUDES = new Set(['package-lock.json', 'revit-custom-hot.mjs']);
const MAX_HASHED_FILE_BYTES = 4n * 1024n * 1024n;
const STAT_CACHE_MIN_AGE_NS = 2_000_000_000n;

class LineSplitter {
  constructor(maxBytes = DEFAULT_MAX_BUFFER_BYTES) {
    this.maxBytes = maxBytes;
    this.buf = null;
  }

  push(chunk) {
    const nextSize = (this.buf?.length ?? 0) + chunk.length;
    if (nextSize > this.maxBytes) {
      this.buf = null;
      throw new Error(`JSON-RPC line buffer exceeded ${this.maxBytes} bytes.`);
    }
    this.buf = this.buf ? Buffer.concat([this.buf, chunk]) : chunk;
    const lines = [];
    while (this.buf) {
      const idx = this.buf.indexOf(0x0a);
      if (idx === -1) break;
      const line = this.buf.toString('utf8', 0, idx).replace(/\r$/, '');
      this.buf = idx + 1 < this.buf.length ? this.buf.subarray(idx + 1) : null;
      if (line.length > 0) lines.push(line);
    }
    return lines;
  }
}

function idKey(id) {
  return `${typeof id}:${String(id)}`;
}

function isHotReloadEnabled(env) {
  const raw = env.REVIT_AUTO_MCP_HOT_RELOAD;
  if (raw === undefined) return true;
  const norm = String(raw).trim().toLowerCase();
  return norm !== '0' && norm !== 'false' && norm !== 'off';
}

export function computeWatchFingerprint({
  watchDir,
  triggerPath,
  excludeNames = DEFAULT_EXCLUDES,
  fileCache = null,
  nowNs = null,
} = {}) {
  const hash = createHash('sha256');
  const scanNowNs = nowNs === null || nowNs === undefined
    ? BigInt(Date.now()) * 1_000_000n
    : (typeof nowNs === 'bigint' ? nowNs : BigInt(Math.trunc(nowNs)));
  const cutoffNs = scanNowNs - STAT_CACHE_MIN_AGE_NS;

  if (watchDir) {
    const seen = fileCache ? new Set() : null;
    try {
      const names = fs.readdirSync(watchDir)
        .filter(name => !excludeNames.has(name) && WATCH_FILE_PATTERN.test(name))
        .sort();
      for (const name of names) {
        const full = path.join(watchDir, name);
        try {
          const st = fs.statSync(full, { bigint: true });
          if (!st.isFile()) continue;
          if (st.size <= MAX_HASHED_FILE_BYTES) {
            const isAged = st.mtimeNs < cutoffNs
              && st.ctimeNs < cutoffNs
              && st.mtimeNs <= scanNowNs
              && st.ctimeNs <= scanNowNs;
            let fileHash = null;
            if (fileCache && isAged) {
              const cached = fileCache.get(name);
              if (
                cached
                && cached.full === full
                && cached.dev === st.dev
                && cached.ino === st.ino
                && cached.size === st.size
                && cached.mtimeNs === st.mtimeNs
                && cached.ctimeNs === st.ctimeNs
              ) {
                fileHash = cached.fileHash;
              }
            }
            if (fileHash === null) {
              fileHash = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
              if (fileCache) {
                if (isAged) {
                  fileCache.set(name, {
                    full,
                    dev: st.dev,
                    ino: st.ino,
                    size: st.size,
                    mtimeNs: st.mtimeNs,
                    ctimeNs: st.ctimeNs,
                    fileHash,
                  });
                } else {
                  fileCache.delete(name);
                }
              }
            }
            if (seen && isAged) seen.add(name);
            hash.update(`F|${name}|${st.size}|${fileHash}\n`);
          } else {
            hash.update(`F|${name}|${st.size}|${st.mtimeNs}|${st.ctimeNs}\n`);
          }
        } catch {
          // File may be mid-rename during atomic save; next scan picks it up.
        }
      }
      if (fileCache) {
        for (const cachedName of fileCache.keys()) {
          if (!seen.has(cachedName)) fileCache.delete(cachedName);
        }
      }
    } catch {
      fileCache?.clear();
      hash.update('watchDir:unreadable\n');
    }
  } else if (fileCache) {
    fileCache.clear();
  }

  if (triggerPath) {
    try {
      const st = fs.statSync(triggerPath, { bigint: true });
      if (st.isFile()) {
        hash.update(`T|${st.mtimeNs}|${st.ctimeNs}|${st.size}|`);
        if (st.size <= 65536n) hash.update(fs.readFileSync(triggerPath));
        hash.update('\n');
      }
    } catch {
      // Optional trigger file does not exist yet.
    }
  }
  return hash.digest('hex');
}

export function resolveLogicalToolCall(params) {
  if (!params || typeof params !== 'object') return null;
  if (params.name === 'revit_call_tool' && params.arguments && typeof params.arguments.name === 'string') {
    return {
      toolName: params.arguments.name.replaceAll('.', '_'),
      toolArgs: params.arguments.arguments && typeof params.arguments.arguments === 'object'
        ? params.arguments.arguments
        : {},
    };
  }
  if (typeof params.name === 'string') {
    return {
      toolName: params.name.replaceAll('.', '_'),
      toolArgs: params.arguments && typeof params.arguments === 'object' ? params.arguments : {},
    };
  }
  return null;
}

function digestToolsResult(result) {
  if (!result || !Array.isArray(result.tools)) return null;
  const compact = result.tools
    .map(t => ({
      name: t?.name,
      description: t?.description,
      inputSchema: t?.inputSchema,
      outputSchema: t?.outputSchema,
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return createHash('sha256').update(JSON.stringify(compact)).digest('hex');
}

function appendHotLog(logPath, line) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${new Date().toISOString()} [McpHotProxy] ${line}\n`, 'utf8');
  } catch {
    // Logging must never break stdio JSON-RPC transport.
  }
}

function safeWriteJson(stream, message) {
  if (!stream || stream.destroyed || !stream.writable) return false;
  try {
    stream.write(JSON.stringify(message) + '\n');
    return true;
  } catch {
    return false;
  }
}

export function startMcpHotProxy({
  workerPath = process.env.REVIT_AUTO_MCP_WORKER
    ? path.resolve(process.env.REVIT_AUTO_MCP_WORKER)
    : path.join(import.meta.dirname, 'revit-custom.mjs'),
  workerArgs = process.argv.slice(2),
  watchDir = process.env.REVIT_AUTO_MCP_WATCH_DIR
    ? path.resolve(process.env.REVIT_AUTO_MCP_WATCH_DIR)
    : import.meta.dirname,
  triggerPath = process.env.REVIT_AUTO_MCP_TRIGGER
    ? path.resolve(process.env.REVIT_AUTO_MCP_TRIGGER)
    : path.resolve(import.meta.dirname, '..', 'runtime', 'mcp-hot-reload.trigger'),
  logPath = process.env.REVIT_AUTO_MCP_HOT_LOG
    ? path.resolve(process.env.REVIT_AUTO_MCP_HOT_LOG)
    : path.resolve(import.meta.dirname, '..', 'runtime', 'mcp-hot-reload.log'),
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  reloadTimeoutMs = Number(process.env.REVIT_AUTO_MCP_RELOAD_TIMEOUT_MS) || DEFAULT_RELOAD_TIMEOUT_MS,
  onExit = code => process.exit(code),
} = {}) {
  const hotReloadEnabled = isHotReloadEnabled(env);
  let activeWorker = null;
  let candidateWorker = null;
  let shuttingDown = false;
  let internalSeq = 0;

  let savedInitializeParams = null;
  let clientInitialized = false;
  let pinnedTarget = null;
  let localMode = false;
  let partialWrite = false;
  let savedToolsetMutations = [];
  let lastKnownToolsDigest = null;

  let reloadCount = 0;
  let lastReloadUtc = null;
  let lastReloadError = null;
  let failedCandidateFingerprint = null;

  const inflightClientRequests = new Map();
  const workerOriginatedRequests = new Map();
  const fileCache = new Map();
  const incomingQueue = [];
  let pumping = false;

  const getFingerprint = () => computeWatchFingerprint({
    watchDir,
    triggerPath,
    fileCache,
  });

  const hotStatusSnapshot = () => ({
    enabled: hotReloadEnabled,
    proxyPid: process.pid,
    workerPid: activeWorker?.child?.pid ?? null,
    reloadCount,
    deferredForPartialWrite: partialWrite,
    lastReloadUtc,
    workerStartedUtc: activeWorker?.startedUtc ?? null,
    ...(lastReloadError ? { lastReloadError } : {}),
  });

  function annotateHotStatus(msg) {
    if (!msg?.result || msg.result.isError || !Array.isArray(msg.result.content)) return msg;
    const first = msg.result.content[0];
    if (!first || first.type !== 'text' || typeof first.text !== 'string') return msg;
    try {
      const parsed = JSON.parse(first.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const enriched = { ...parsed, mcpHotReload: hotStatusSnapshot() };
        return {
          ...msg,
          result: {
            ...msg.result,
            content: [{ ...first, text: JSON.stringify(enriched, null, 2) }, ...msg.result.content.slice(1)],
          },
        };
      }
    } catch {
      // Preserve non-JSON content verbatim.
    }
    return msg;
  }

  function recordSessionStateMutation(reqInfo, msg) {
    const meta = msg?.result?._meta;
    const state = meta?.['revit-auto/hotState'];
    if (state && reqInfo.method === 'tools/call') {
      pinnedTarget = state.target;
      localMode = state.local;
      partialWrite = state.partialWrite;
      delete meta['revit-auto/hotState'];
      if (!Object.keys(meta).length) delete msg.result._meta;
    }
    if (msg?.error || msg?.result?.isError) return;
    if (reqInfo.method === 'tools/list' && msg?.result) {
      const digest = digestToolsResult(msg.result);
      if (digest) lastKnownToolsDigest = digest;
      return;
    }
    if (reqInfo.method !== 'tools/call') return;
    const logical = resolveLogicalToolCall(reqInfo.params);
    if (!logical) return;
    if (logical.toolName === 'revit_target_switch') {
      // A successful explicit switch can recover a stale binding on the old worker.
      failedCandidateFingerprint = null;
      return;
    }
    if (logical.toolName === 'revit_toolsets') {
      const action = logical.toolArgs?.action;
      if (action === 'reset') savedToolsetMutations = [];
      else if (action === 'profile') savedToolsetMutations = [structuredClone(logical.toolArgs)];
      else if (action === 'activate' || action === 'deactivate') {
        savedToolsetMutations.push(structuredClone(logical.toolArgs));
      }
    }
  }

  function retireWorker(worker) {
    if (!worker || worker.retired) return;
    worker.retired = true;
    try { worker.child.stdin?.end(); } catch { }
    const timer = setTimeout(() => {
      if (!worker.exited) {
        try { worker.child.kill(); } catch { }
      }
    }, 2000);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function spawnWorker(fingerprint) {
    const childEnv = {
      ...env,
      REVIT_AUTO_HOT_PROXY_CHILD: '1',
      REVIT_AUTO_HOT_STATE_V1: '1',
    };
    const child = spawn(process.execPath, [workerPath, ...workerArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
      windowsHide: true,
    });

    const worker = {
      child,
      fingerprint,
      startedUtc: new Date().toISOString(),
      exited: false,
      retired: false,
      exitCode: null,
      exitSignal: null,
      stderrChunks: [],
      stderrBytes: 0,
      internalPending: new Map(),
      splitter: new LineSplitter(),
    };

    // Do not return source lines, local paths or credentials from worker stderr.
    const getStderrExcerpt = () => Buffer.concat(worker.stderrChunks).toString('utf8')
      .match(/\b(?:SyntaxError|TypeError|ReferenceError|RangeError|ERR_MODULE_NOT_FOUND|ERR_MODULE_NOT_ALLOWED)\b/)?.[0];
    worker.getStderrExcerpt = getStderrExcerpt;

    child.stdin.on('error', () => { /* exit/error handles outstanding requests */ });
    child.stderr.on('data', chunk => {
      worker.stderrChunks.push(chunk);
      worker.stderrBytes += chunk.length;
      while (worker.stderrBytes > MAX_STDERR_BYTES && worker.stderrChunks.length > 1) {
        const dropped = worker.stderrChunks.shift();
        worker.stderrBytes -= dropped.length;
      }
      if (worker === activeWorker && stderr && !stderr.destroyed && stderr.writable) {
        try { stderr.write(chunk); } catch { }
      }
    });

    child.stdout.on('data', chunk => {
      let lines;
      try {
        lines = worker.splitter.push(chunk);
      } catch (err) {
        appendHotLog(logPath, `Worker stdout framing error: ${err.message}`);
        return;
      }
      for (const line of lines) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        handleWorkerMessage(worker, msg);
      }
    });

    child.on('error', err => {
      worker.exited = true;
      worker.spawnError = err;
      rejectAllInternal(worker, err);
      handleWorkerUnexpectedExit(worker, err.message);
    });

    child.on('exit', (code, signal) => {
      worker.exited = true;
      worker.exitCode = code;
      worker.exitSignal = signal;
      const reason = `MCP worker exited (code=${code}, signal=${signal ?? 'none'})`;
      rejectAllInternal(worker, new Error(reason));
      handleWorkerUnexpectedExit(worker, reason);
    });

    return worker;
  }

  function rejectAllInternal(worker, err) {
    for (const [, pending] of worker.internalPending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    worker.internalPending.clear();
  }

  function handleWorkerUnexpectedExit(worker, reason) {
    if (shuttingDown || worker.retired) return;
    if (worker !== activeWorker) return;
    activeWorker = null;
    for (const [key, reqInfo] of inflightClientRequests) {
      if (reqInfo.worker !== worker) continue;
      inflightClientRequests.delete(key);
      if (reqInfo.method === 'tools/call') partialWrite = true;
      safeWriteJson(stdout, {
        jsonrpc: '2.0',
        id: reqInfo.rawId,
        error: {
          code: -32000,
          message: `${reason} while "${reqInfo.method}" was in flight. Do not blindly retry mutating plans; inspect revit_plan_get or revit_context_get first.`,
          data: {
            code: 'mcp_worker_exited_in_flight',
            stderrExcerpt: worker.getStderrExcerpt() || undefined,
          },
        },
      });
    }
    for (const [key, owner] of workerOriginatedRequests) {
      if (owner === worker) workerOriginatedRequests.delete(key);
    }
  }

  function sendInternalRequest(worker, method, params, timeoutMs = reloadTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (worker.exited) {
        reject(new Error(`Worker exited before "${method}" could be sent.`));
        return;
      }
      const id = `__hot_proxy_${process.pid}_${++internalSeq}`;
      const key = idKey(id);
      const timer = setTimeout(() => {
        worker.internalPending.delete(key);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for "${method}" during MCP hot reload.`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      worker.internalPending.set(key, { resolve, reject, timer });
      if (!safeWriteJson(worker.child.stdin, { jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer);
        worker.internalPending.delete(key);
        reject(new Error(`Failed to write "${method}" to candidate worker stdin.`));
      }
    });
  }

  function handleWorkerMessage(worker, msg) {
    // 1. Responses to internal proxy handshake/replay requests
    if (msg.id !== undefined && msg.method === undefined) {
      const key = idKey(msg.id);
      const internal = worker.internalPending.get(key);
      if (internal) {
        clearTimeout(internal.timer);
        worker.internalPending.delete(key);
        if (msg.error) {
          internal.reject(Object.assign(new Error(msg.error.message || 'Internal RPC error'), { rpcError: msg.error }));
        } else {
          internal.resolve(msg.result);
        }
        return;
      }

      // 2. Responses to client-originated requests
      const reqInfo = inflightClientRequests.get(key);
      if (reqInfo && reqInfo.worker === worker) {
        inflightClientRequests.delete(key);
        recordSessionStateMutation(reqInfo, msg);
        let outbound = msg;
        const toolsList = reqInfo.method === 'tools/call' && reqInfo.params?.name === 'revit_toolsets'
          && reqInfo.params.arguments?.action === 'list';
        if (reqInfo.isBridgeHealth || toolsList) outbound = annotateHotStatus(msg);
        safeWriteJson(stdout, outbound);
        if (inflightClientRequests.size === 0 && incomingQueue.length > 0) {
          void pumpQueue();
        }
        return;
      }
      return;
    }

    // Ignore notifications/requests from non-active (retired or candidate) workers
    if (worker !== activeWorker) return;

    // 3. Worker-originated request to client
    if (msg.id !== undefined && msg.method !== undefined) {
      workerOriginatedRequests.set(idKey(msg.id), worker);
      safeWriteJson(stdout, msg);
      return;
    }

    // 4. Worker-originated notification to client
    if (msg.id === undefined && msg.method !== undefined) {
      safeWriteJson(stdout, msg);
    }
  }

  async function bootAndSwapCandidate(fingerprint, reason) {
    const startedAt = Date.now();
    const candidate = spawnWorker(fingerprint);
    candidateWorker = candidate;
    try {
      const initResult = await sendInternalRequest(candidate, 'initialize', savedInitializeParams);
      if (!initResult || typeof initResult !== 'object') {
        throw new Error('Candidate worker returned an invalid initialize response.');
      }
      safeWriteJson(candidate.child.stdin, { jsonrpc: '2.0', method: 'notifications/initialized' });

      if (pinnedTarget) {
        // Re-bind by target, then compare the original process start including .NET ticks.
        // A reused PID or a rejected switch must never fall back to a different model.
        const select = { name: 'revit_target_switch', arguments: { targetId: pinnedTarget.targetId } };
        const reply = await sendInternalRequest(candidate, 'tools/call',
          localMode ? { name: 'revit_call_tool', arguments: select } : select, Math.min(reloadTimeoutMs, 8000));
        const restored = reply?._meta?.['revit-auto/hotState']?.target;
        if (reply?.isError || !restored || restored.targetId !== pinnedTarget.targetId ||
            restored.pid !== pinnedTarget.pid || restored.processStartUtc !== pinnedTarget.processStartUtc)
          throw new Error('Cannot restore the pinned Revit process. List targets and explicitly switch or reset.');
      }

      for (const toolsetArgs of savedToolsetMutations) {
        const reply = await sendInternalRequest(candidate, 'tools/call', {
          name: 'revit_toolsets', arguments: toolsetArgs,
        }, Math.min(reloadTimeoutMs, 5000));
        if (!reply || reply.isError) throw new Error('Cannot restore the selected tool groups.');
      }

      let toolsChanged = false;
      try {
        const toolsRes = await sendInternalRequest(candidate, 'tools/list', {}, Math.min(reloadTimeoutMs, 8000));
        const nextDigest = digestToolsResult(toolsRes);
        if (!nextDigest || !toolsRes.tools.length) throw new Error('Empty or invalid tool list');
        if (nextDigest && lastKnownToolsDigest && nextDigest !== lastKnownToolsDigest) {
          toolsChanged = true;
        }
        if (nextDigest) lastKnownToolsDigest = nextDigest;
      } catch (err) {
        throw new Error(`Candidate tools/list verification failed: ${err.message}`);
      }

      const previous = activeWorker;
      activeWorker = candidate;
      candidateWorker = null;
      reloadCount += 1;
      lastReloadUtc = new Date().toISOString();
      lastReloadError = null;
      failedCandidateFingerprint = null;

      const elapsedMs = Date.now() - startedAt;
      appendHotLog(
        logPath,
        `HotReload #${reloadCount} (${reason}) OK: pid=${candidate.child.pid}, elapsedMs=${elapsedMs}, toolsChanged=${toolsChanged}`
      );

      if (toolsChanged) {
        safeWriteJson(stdout, { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
      if (previous) retireWorker(previous);
      return { ok: true };
    } catch (err) {
      candidateWorker = null;
      const stderrExcerpt = candidate.getStderrExcerpt();
      retireWorker(candidate);
      try { candidate.child.kill(); } catch { }
      failedCandidateFingerprint = fingerprint;
      lastReloadError = {
        occurredUtc: new Date().toISOString(),
        message: err.message,
        ...(stderrExcerpt ? { stderrExcerpt } : {}),
        ...(candidate.exitCode !== null ? { exitCode: candidate.exitCode } : {}),
      };
      appendHotLog(logPath, `HotReload FAILED (${reason}): ${err.message}${stderrExcerpt ? ' | ' + stderrExcerpt.split(/\r?\n/)[0] : ''}`);
      return { ok: false, error: lastReloadError };
    }
  }

  function isBridgeHealthRequest(msg) {
    if (msg?.method !== 'tools/call') return false;
    const logical = resolveLogicalToolCall(msg.params);
    return logical?.toolName === 'revit_bridge_health';
  }

  function sendHotReloadFailedToolError(msg) {
    const payload = {
      code: 'mcp_hot_reload_failed',
      message: 'MCP hot reload failed after disk edits; fix the error below and retry. The previous worker remains alive so the MCP connection stays intact.',
      reloadError: lastReloadError,
      fallbackWorkerAlive: Boolean(activeWorker && !activeWorker.exited),
    };
    safeWriteJson(stdout, {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      },
    });
  }

  async function ensureWorkerReadyForMessage(msg) {
    const isRequest = msg.id !== undefined && msg.method !== undefined;
    const recovery = isBridgeHealthRequest(msg) || (msg.method === 'tools/call' &&
      ['revit_target_switch', 'revit_target_list'].includes(resolveLogicalToolCall(msg.params)?.toolName));

    // Pre-initialize path (startup / initialize request itself)
    if (msg.method === 'initialize') {
      if (savedInitializeParams) {
        safeWriteJson(stdout, { jsonrpc:'2.0', id:msg.id, error:{code:-32600,message:'Session already initialized.'} });
        return { proceed:false };
      }
      savedInitializeParams = structuredClone(msg.params ?? {});
      const fp = getFingerprint();
      if (!activeWorker || activeWorker.exited || (hotReloadEnabled && activeWorker.fingerprint !== fp)) {
        const old = activeWorker;
        activeWorker = spawnWorker(fp);
        if (old) retireWorker(old);
      }
      return { proceed: true };
    }

    // If worker died while idle after initialization, respawn seamlessly
    if ((!activeWorker || activeWorker.exited) && savedInitializeParams) {
      if (partialWrite) {
        if (isRequest) safeWriteJson(stdout, {jsonrpc:'2.0',id:msg.id,error:{
          code:-32000,message:'Worker lost with unresolved write state. Reconnect and verify context and plan before any further writes.'
        }});
        return {proceed:false};
      }
      const fp = getFingerprint();
      const outcome = await bootAndSwapCandidate(fp, 'respawn-after-exit');
      if (!outcome.ok && isRequest && msg.method === 'tools/call') {
        sendHotReloadFailedToolError(msg);
        return { proceed: false };
      }
      return { proceed: true };
    }

    // Hot-reload check ONLY at quiescence (no in-flight requests) and after initialize
    if (hotReloadEnabled && !partialWrite && isRequest && clientInitialized && savedInitializeParams &&
        inflightClientRequests.size === 0 && workerOriginatedRequests.size === 0) {
      const fp = getFingerprint();
      if (activeWorker && fp === activeWorker.fingerprint && failedCandidateFingerprint) {
        failedCandidateFingerprint = null;
        lastReloadError = null;
      }
      if (activeWorker && fp !== activeWorker.fingerprint) {
        if (failedCandidateFingerprint === fp && lastReloadError) {
          if (msg.method === 'tools/call' && !recovery) {
            sendHotReloadFailedToolError(msg);
            return { proceed: false };
          }
          return { proceed: true };
        }
        const outcome = await bootAndSwapCandidate(fp, 'disk-change');
        if (!outcome.ok && msg.method === 'tools/call' && !recovery) {
          sendHotReloadFailedToolError(msg);
          return { proceed: false };
        }
      }
    }

    return { proceed: true };
  }

  async function processClientMessage(msg) {
    // Client response to a worker-originated request
    if (msg.id !== undefined && msg.method === undefined) {
      const key = idKey(msg.id);
      const owner = workerOriginatedRequests.get(key);
      workerOriginatedRequests.delete(key);
      if (owner && !owner.exited) safeWriteJson(owner.child.stdin, msg);
      return;
    }

    if (msg.method === 'notifications/initialized') {
      clientInitialized = true;
    }

    const { proceed } = await ensureWorkerReadyForMessage(msg);
    if (!proceed) return;

    if (!activeWorker || activeWorker.exited) {
      if (msg.id !== undefined) {
        safeWriteJson(stdout, {
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32000,
            message: lastReloadError?.message || 'MCP worker is unavailable.',
            data: lastReloadError ? { code: 'mcp_hot_reload_failed', reloadError: lastReloadError } : undefined,
          },
        });
      }
      return;
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      inflightClientRequests.set(idKey(msg.id), {
        rawId: msg.id,
        method: msg.method,
        params: msg.params,
        worker: activeWorker,
        isBridgeHealth: isBridgeHealthRequest(msg),
      });
    }

    safeWriteJson(activeWorker.child.stdin, msg);
  }

  async function pumpQueue() {
    if (pumping || shuttingDown) return;
    pumping = true;
    try {
      while (incomingQueue.length > 0 && !shuttingDown) {
        const msg = incomingQueue.shift();
        await processClientMessage(msg);
      }
    } finally {
      pumping = false;
    }
  }

  function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (candidateWorker) {
      retireWorker(candidateWorker);
      try { candidateWorker.child.kill(); } catch { }
      candidateWorker = null;
    }
    if (activeWorker) {
      retireWorker(activeWorker);
      try { activeWorker.child.kill(); } catch { }
      activeWorker = null;
    }
    parentGuard.stop();
    onExit(code);
  }

  // Spawn initial worker eagerly so cold-start overlaps with host setup.
  activeWorker = spawnWorker(getFingerprint());

  const clientSplitter = new LineSplitter();
  const onStdinData = chunk => {
    let lines;
    try {
      lines = clientSplitter.push(chunk);
    } catch (err) {
      appendHotLog(logPath, `Client stdin framing error: ${err.message}`);
      return;
    }
    for (const line of lines) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      incomingQueue.push(msg);
    }
    void pumpQueue();
  };

  stdin.on('data', onStdinData);
  stdin.on('end', () => shutdown(0));
  stdin.on('close', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  const parentGuard = installParentLifetimeGuard({
    env,
    stdin,
    onOrphan: () => shutdown(0),
  });

  return {
    shutdown,
    getStatus: hotStatusSnapshot,
  };
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const norm = p => {
    let resolved = path.resolve(p);
    try { resolved = fs.realpathSync.native(resolved); } catch { }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(process.argv[1]) === norm(fileURLToPath(import.meta.url));
}

if (isDirectEntrypoint()) {
  startMcpHotProxy();
}
