// Durable append-only write-commit idempotency ledger with in_doubt crash/timeout protection.
// Before a mutating commit is dispatched to Revit, a 'claimed' record is written durably to disk.
// After a definitive outcome arrives, a 'terminal' record is appended.
// If the server crashes, times out, or loses connection mid-write, the key stays 'in_doubt'
// across restarts and refuses blind replay until explicitly inspected and resolved.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_KEY_LENGTH = 160;
const MAX_RECEIPT_BYTES = 64 * 1024;
const STAT_CACHE_MIN_AGE_NS = 2_000_000_000n;

function stableJson(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableJson).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',') + '}';
}

export function computeRequestFingerprint(method, payload) {
  const hash = createHash('sha256');
  hash.update(String(method ?? ''));
  hash.update('\0');
  hash.update(stableJson(payload ?? {}));
  return hash.digest('hex');
}

function keyFileName(key) {
  const hash = createHash('sha256').update(key).digest('hex');
  return `${hash}.jsonl`;
}

function validateKey(key) {
  if (typeof key !== 'string' || key.trim().length === 0 || key.length > MAX_KEY_LENGTH || /[\r\n\0]/.test(key)) {
    throw Object.assign(new Error('idempotencyKey must be a non-empty string of 1..160 characters without control newlines.'), {
      code: 'invalid_idempotency_key',
    });
  }
  return key.trim();
}

function trimReceiptForLedger(receipt) {
  if (receipt === undefined || receipt === null) return null;
  try {
    const serialized = JSON.stringify(receipt);
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_RECEIPT_BYTES) return receipt;
    return {
      truncated: true,
      originalBytes: Buffer.byteLength(serialized, 'utf8'),
      planId: receipt.planId ?? null,
      status: receipt.status ?? null,
      documentIdentity: receipt.documentIdentity ?? null,
      documentRevision: receipt.documentRevision ?? null,
      summary: typeof receipt.summary === 'string' ? receipt.summary.slice(0, 500) : null,
    };
  } catch {
    return { unserializable: true };
  }
}

function toSummaryEntry(parsed) {
  return {
    state: parsed.state,
    key: parsed.key,
    method: parsed.method ?? null,
    planId: parsed.planId ?? null,
    claimedAtUtc: parsed.claimedAtUtc ?? null,
    corrupt: Boolean(parsed.corrupt),
  };
}

function parseLedgerFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
  const lines = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length === 0) {
    return { state: 'corrupt', corruptReason: 'empty_file', events: [] };
  }
  const events = [];
  let corrupt = false;
  let corruptReason = null;
  for (let i = 0; i < lines.length; i++) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1 || typeof parsed.event !== 'string') {
        corrupt = true;
        corruptReason = `invalid_event_line_${i + 1}`;
        break;
      }
      events.push(parsed);
    } catch {
      corrupt = true;
      corruptReason = `torn_json_line_${i + 1}`;
      break;
    }
  }
  const claimed = events.find(e => e.event === 'claimed');
  const terminal = [...events].reverse().find(e => e.event === 'terminal');
  const resolved = [...events].reverse().find(e => e.event === 'resolved');

  if (corrupt && !terminal && !resolved) {
    return {
      state: 'in_doubt',
      corrupt: true,
      corruptReason,
      key: claimed?.key ?? null,
      method: claimed?.method ?? null,
      requestFingerprint: claimed?.requestFingerprint ?? null,
      claimedAtUtc: claimed?.claimedAtUtc ?? null,
      events,
    };
  }
  if (!claimed) {
    return { state: 'corrupt', corrupt: true, corruptReason: 'missing_claim_event', events };
  }
  if (resolved) {
    return {
      state: 'resolved',
      key: claimed.key,
      method: claimed.method,
      requestFingerprint: claimed.requestFingerprint,
      claimedAtUtc: claimed.claimedAtUtc,
      resolvedAtUtc: resolved.resolvedAtUtc,
      resolution: resolved.resolution,
      note: resolved.note ?? null,
      planId: claimed.planId ?? null,
      events,
    };
  }
  if (terminal) {
    return {
      state: 'terminal',
      outcome: terminal.outcome,
      key: claimed.key,
      method: claimed.method,
      requestFingerprint: claimed.requestFingerprint,
      claimedAtUtc: claimed.claimedAtUtc,
      completedAtUtc: terminal.completedAtUtc,
      planId: claimed.planId ?? null,
      receipt: terminal.receipt ?? null,
      errorCode: terminal.errorCode ?? null,
      events,
    };
  }
  return {
    state: 'in_doubt',
    key: claimed.key,
    method: claimed.method,
    requestFingerprint: claimed.requestFingerprint,
    claimedAtUtc: claimed.claimedAtUtc,
    planId: claimed.planId ?? null,
    pid: claimed.pid ?? null,
    events,
  };
}

export function classifyCommitErrorOutcome(error) {
  const details = error?.details;
  if (details?.neverStarted === true && details?.provenUnderQueueLock === true) {
    return 'not_applied';
  }
  if (details?.executionOutcome === 'not_sent' || details?.requestMayHaveBeenSent === false) {
    return 'not_applied';
  }
  const code = String(error?.code ?? '');
  // Transport ambiguity, timeout, disconnect, or unknown cancellation MUST stay in_doubt!
  const ambiguousCodes = new Set([
    'bridge_timeout',
    'bridge_connection_closed',
    'bridge_cancelled',
    'bridge_response_too_large',
    'invalid_bridge_response',
    'bridge_protocol_mismatch',
    'scope_commit_returned_unverified',
  ]);
  if (ambiguousCodes.has(code) || details?.requestMayHaveBeenSent === true) {
    return 'in_doubt';
  }
  // Clean synchronous rejection before commit (authorization, validation, pin/plan mismatch, already rolled back).
  const safeRejectionCodes = new Set([
    'plan_not_found',
    'plan_expired',
    'plan_not_pending',
    'revision_mismatch',
    'document_mismatch',
    'target_identity_mismatch',
    'invalid_plan_id',
    'execution_authorization_blocked',
    'execution_authorization_changed',
    'execution_action_not_authorized',
    'execution_document_not_authorized',
    'exact_bim_approval_required',
    'diagnostic_preview_only',
    'confirmation_mode_mismatch',
    'feature_not_loaded',
    'unauthorized',
    'host_stopped',
    'host_busy',
    'lifecycle_busy',
    'request_expired',
    'bridge_connection_unavailable',
  ]);
  if (safeRejectionCodes.has(code)) {
    return 'not_applied';
  }
  if (details?.rolledBack === true) {
    return 'rolled_back';
  }
  return 'in_doubt';
}

export function createIdempotencyLedger(directoryPath, {
  retentionDays = DEFAULT_RETENTION_DAYS,
  maxBytes = DEFAULT_MAX_BYTES,
  clock = () => new Date(),
  metaCache = null,
} = {}) {
  const activeKeys = new Set();
  const scanMetaCache = metaCache instanceof Map ? metaCache : new Map();

  function ensureDir() {
    fs.mkdirSync(directoryPath, { recursive: true });
  }

  function filePathFor(key) {
    return path.join(directoryPath, keyFileName(key));
  }

  function appendEvent(filePath, eventObj) {
    ensureDir();
    const line = JSON.stringify({ schemaVersion: 1, ...eventObj }) + '\n';
    const fd = fs.openSync(filePath, 'a');
    try {
      fs.writeSync(fd, line, null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  function claim(rawKey, { method, payload, planId = null } = {}) {
    const key = validateKey(rawKey);
    const fingerprint = computeRequestFingerprint(method, payload);
    const file = keyFileName(key);
    const fp = path.join(directoryPath, file);
    scanMetaCache.delete(file);

    if (activeKeys.has(key)) {
      return {
        action: 'in_doubt',
        code: 'idempotency_in_flight',
        key,
        message: `Idempotency key "${key}" is currently in flight. Wait for the original commit to finish rather than submitting a duplicate write.`,
      };
    }

    const existing = parseLedgerFile(fp);
    if (existing) {
      if (existing.state === 'corrupt') {
        return {
          action: 'in_doubt',
          code: 'idempotency_in_doubt',
          key,
          corrupt: true,
          corruptReason: existing.corruptReason,
          message: `Idempotency record for "${key}" is unreadable (${existing.corruptReason}). Treated as in_doubt; inspect the model before taking further action.`,
        };
      }
      if (existing.requestFingerprint && existing.requestFingerprint !== fingerprint) {
        return {
          action: 'reject',
          code: 'idempotency_key_conflict',
          key,
          message: `Idempotency key "${key}" was already claimed for a different commit payload. Use a new idempotencyKey for a different plan.`,
        };
      }
      if (existing.state === 'terminal') {
        if (existing.outcome === 'committed') {
          return {
            action: 'replay',
            key,
            outcome: existing.outcome,
            claimedAtUtc: existing.claimedAtUtc,
            completedAtUtc: existing.completedAtUtc,
            receipt: existing.receipt,
          };
        }
        if (existing.outcome === 'not_applied' || existing.outcome === 'rolled_back') {
          // A definitively unapplied or rolled-back attempt keeps its terminal evidence; caller must use a fresh key for any new attempt.
          return {
            action: 'reject',
            code: 'idempotency_already_terminated',
            key,
            outcome: existing.outcome,
            errorCode: existing.errorCode,
            message: `Idempotency key "${key}" already terminated with outcome "${existing.outcome}". Create or submit a new request with a fresh idempotencyKey if retrying after fixing the cause.`,
          };
        }
      }
      if (existing.state === 'resolved') {
        return {
          action: 'reject',
          code: 'idempotency_already_resolved',
          key,
          resolution: existing.resolution,
          message: `Idempotency key "${key}" was previously resolved as "${existing.resolution}". Use a fresh idempotencyKey for any new write plan.`,
        };
      }
      // state === 'in_doubt'
      return {
        action: 'in_doubt',
        code: 'idempotency_in_doubt',
        key,
        planId: existing.planId ?? planId,
        claimedAtUtc: existing.claimedAtUtc,
        message: `Write commit for key "${key}" has no terminal receipt (possible timeout, disconnect, or Revit crash) and is marked in_doubt. Automatic replay is refused. Inspect revit_plan_get / revit_context_get / revit_changes_get, then resolve via revit_repair_memory(operation="idempotency_resolve").`,
      };
    }

    const claimedAtUtc = clock().toISOString();
    appendEvent(fp, {
      event: 'claimed',
      key,
      method: String(method ?? ''),
      requestFingerprint: fingerprint,
      planId,
      pid: process.pid,
      claimedAtUtc,
    });
    activeKeys.add(key);
    return { action: 'proceed', key, requestFingerprint: fingerprint, claimedAtUtc };
  }

  function complete(rawKey, { outcome, receipt = null, errorCode = null } = {}) {
    const key = validateKey(rawKey);
    activeKeys.delete(key);
    if (!['committed', 'not_applied', 'rolled_back', 'failed'].includes(outcome)) {
      throw new Error(`Invalid idempotency terminal outcome: ${outcome}`);
    }
    const file = keyFileName(key);
    const fp = path.join(directoryPath, file);
    scanMetaCache.delete(file);
    appendEvent(fp, {
      event: 'terminal',
      key,
      outcome,
      errorCode,
      completedAtUtc: clock().toISOString(),
      receipt: trimReceiptForLedger(receipt),
    });
  }

  function leaveInDoubt(rawKey) {
    const key = validateKey(rawKey);
    activeKeys.delete(key);
    scanMetaCache.delete(keyFileName(key));
  }

  function abortNotStarted(rawKey) {
    const key = validateKey(rawKey);
    activeKeys.delete(key);
    const file = keyFileName(key);
    const fp = path.join(directoryPath, file);
    scanMetaCache.delete(file);
    try {
      const parsed = parseLedgerFile(fp);
      if (parsed && parsed.state === 'in_doubt' && parsed.events.length === 1) {
        fs.unlinkSync(fp);
      }
    } catch {
      // Never mask original preflight rejection error.
    }
  }

  function inspect(rawKey) {
    const key = validateKey(rawKey);
    return parseLedgerFile(filePathFor(key));
  }

  function resolveInDoubt(rawKey, { resolution, note = '' } = {}) {
    const key = validateKey(rawKey);
    if (!['confirmed_committed', 'confirmed_not_applied', 'abandoned'].includes(resolution)) {
      throw Object.assign(new Error('resolution must be confirmed_committed, confirmed_not_applied, or abandoned.'), {
        code: 'invalid_idempotency_resolution',
      });
    }
    if (activeKeys.has(key)) {
      throw Object.assign(new Error(`Idempotency key "${key}" is currently in flight and cannot be resolved yet.`), {
        code: 'idempotency_in_flight',
      });
    }
    const file = keyFileName(key);
    const fp = path.join(directoryPath, file);
    const existing = parseLedgerFile(fp);
    if (!existing) {
      throw Object.assign(new Error(`No idempotency record found for key "${key}".`), {
        code: 'idempotency_not_found',
      });
    }
    if (existing.state !== 'in_doubt' && existing.state !== 'corrupt') {
      throw Object.assign(new Error(`Idempotency key "${key}" is in state "${existing.state}", not in_doubt.`), {
        code: 'idempotency_not_in_doubt',
      });
    }
    const resolvedAtUtc = clock().toISOString();
    scanMetaCache.delete(file);
    appendEvent(fp, {
      event: 'resolved',
      key,
      resolution,
      note: String(note ?? '').slice(0, 500),
      resolvedAtUtc,
    });
    return { key, state: 'resolved', resolution, note: String(note ?? '').slice(0, 500), resolvedAtUtc };
  }

  function scanAll() {
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(directoryPath);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        scanMetaCache.clear();
        return [];
      }
      throw err;
    }
    const entries = dirEntries.filter(f => f.endsWith('.jsonl')).sort();
    // Always compare stat timestamps against real OS wall clock, never the injected clock().
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const seenFiles = new Set();
    const records = [];

    for (const file of entries) {
      seenFiles.add(file);
      const fp = path.join(directoryPath, file);
      let stat;
      try {
        stat = fs.lstatSync(fp, { bigint: true });
      } catch {
        scanMetaCache.delete(file);
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        scanMetaCache.delete(file);
        continue;
      }

      const isAged = stat.mtimeNs <= nowNs
        && stat.ctimeNs <= nowNs
        && (nowNs - stat.mtimeNs) >= STAT_CACHE_MIN_AGE_NS
        && (nowNs - stat.ctimeNs) >= STAT_CACHE_MIN_AGE_NS;

      let entry = null;
      if (isAged) {
        const cached = scanMetaCache.get(file);
        if (
          cached
          && cached.dev === stat.dev
          && cached.ino === stat.ino
          && cached.size === stat.size
          && cached.mtimeNs === stat.mtimeNs
          && cached.ctimeNs === stat.ctimeNs
        ) {
          entry = cached.entry;
        }
      } else {
        scanMetaCache.delete(file);
      }

      if (!entry) {
        const parsed = parseLedgerFile(fp);
        if (!parsed) {
          scanMetaCache.delete(file);
          continue;
        }
        entry = toSummaryEntry(parsed);
        if (isAged && (entry.state === 'terminal' || entry.state === 'resolved')) {
          scanMetaCache.set(file, {
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeNs: stat.mtimeNs,
            ctimeNs: stat.ctimeNs,
            entry,
          });
        } else {
          scanMetaCache.delete(file);
        }
      }

      const mtimeMs = Number(stat.mtimeNs / 1_000_000n) + Number(stat.mtimeNs % 1_000_000n) / 1e6;
      records.push({
        file,
        filePath: fp,
        sizeBytes: Number(stat.size),
        mtimeMs,
        ...entry,
      });
    }

    for (const cachedFile of scanMetaCache.keys()) {
      if (!seenFiles.has(cachedFile)) {
        scanMetaCache.delete(cachedFile);
      }
    }
    return records;
  }

  function summary() {
    const records = scanAll();
    const inDoubt = records.filter(r => r.state === 'in_doubt' || r.state === 'corrupt');
    const terminal = records.filter(r => r.state === 'terminal');
    const resolved = records.filter(r => r.state === 'resolved');
    return {
      directoryPresent: fs.existsSync(directoryPath),
      totalCount: records.length,
      inDoubtCount: inDoubt.length,
      terminalCount: terminal.length,
      resolvedCount: resolved.length,
      totalBytes: records.reduce((sum, r) => sum + r.sizeBytes, 0),
      inDoubtKeys: inDoubt.slice(0, 20).map(r => ({
        key: r.key,
        planId: r.planId ?? null,
        method: r.method ?? null,
        claimedAtUtc: r.claimedAtUtc ?? null,
        corrupt: Boolean(r.corrupt),
      })),
    };
  }

  function prune() {
    const records = scanAll();
    const nowMs = clock().getTime();
    const cutoffMs = retentionDays > 0 ? nowMs - retentionDays * 86400 * 1000 : null;
    // Never delete active, in_doubt, or corrupt records.
    const eligible = records
      .filter(r => (r.state === 'terminal' || r.state === 'resolved') && !activeKeys.has(r.key))
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    let removedCount = 0;
    let freedBytes = 0;
    let remainingBytes = records.reduce((sum, r) => sum + r.sizeBytes, 0);

    for (const rec of eligible) {
      const expired = cutoffMs !== null && rec.mtimeMs < cutoffMs;
      const overBudget = maxBytes > 0 && remainingBytes > maxBytes;
      if (!expired && !overBudget) continue;
      try {
        fs.unlinkSync(rec.filePath);
        scanMetaCache.delete(rec.file);
        removedCount += 1;
        freedBytes += rec.sizeBytes;
        remainingBytes -= rec.sizeBytes;
      } catch {
        scanMetaCache.delete(rec.file);
        // Ignore transient cleanup failure; keep durable ledger safe.
      }
    }
    return { removedCount, freedBytes, remainingBytes };
  }

  return {
    directoryPath,
    claim,
    complete,
    leaveInDoubt,
    abortNotStarted,
    inspect,
    resolveInDoubt,
    summary,
    prune,
  };
}
