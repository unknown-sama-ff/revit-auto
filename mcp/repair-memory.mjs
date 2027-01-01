import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const MAX_ENTRIES = 500;
const RACY_STAT_WINDOW_NS = 2_000_000_000n;
const PATH_PATTERN = /(?:[A-Za-z]:\\[^\s"'<>|]+|\/(?:Users|home|var|tmp|etc|mnt)\/[^\s"'<>|]+)/g;
const HEX_TOKEN_PATTERN = /\b[a-f0-9]{32,128}\b/gi;
const GUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_NUMBER_PATTERN = /\b\d{5,}\b/g;

export function normalizeFailureShape(toolName, errorCode, message) {
  const cleanTool = String(toolName || 'unknown').trim().toLowerCase();
  const cleanCode = String(errorCode || 'unknown_error').trim().toLowerCase();
  const rawMsg = String(message || '').trim();
  const redacted = rawMsg
    .replace(PATH_PATTERN, '<path>')
    .replace(GUID_PATTERN, '<guid>')
    .replace(HEX_TOKEN_PATTERN, '<token>')
    .replace(LONG_NUMBER_PATTERN, '<id>')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
  const shapeKey = crypto
    .createHash('sha256')
    .update(`${cleanTool}|${cleanCode}|${redacted}`)
    .digest('hex')
    .slice(0, 24);
  return { shapeKey, toolName: cleanTool, errorCode: cleanCode, normalizedMessage: redacted };
}

// Fingerprints tool + normalized argument key/type structure only — never stores raw values.
export function computeCallFingerprint(toolName, args) {
  function describeShape(val, depth = 0) {
    if (depth > 4) return 'depth_cap';
    if (val === null) return 'null';
    if (Array.isArray(val)) {
      if (val.length === 0) return 'array[0]';
      const elemShapes = [...new Set(val.slice(0, 5).map(v => describeShape(v, depth + 1)))].sort();
      return `array[${elemShapes.join('|')}]`;
    }
    if (typeof val === 'object') {
      const keys = Object.keys(val).sort();
      return '{' + keys.map(k => {
        if (k === 'operationType' && typeof val[k] === 'string') return `operationType=${val[k]}`;
        if (k === 'action' && typeof val[k] === 'string') return `action=${val[k]}`;
        if (k === 'operation' && typeof val[k] === 'string') return `operation=${val[k]}`;
        return `${k}:${describeShape(val[k], depth + 1)}`;
      }).join(',') + '}';
    }
    return typeof val;
  }
  const canonical = `${String(toolName || '').trim().toLowerCase()}|${describeShape(args ?? {})}`;
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

export const repairMemoryInputShape = {
  operation: z.enum(['list', 'advice', 'observe', 'remedy', 'quarantine', 'release', 'idempotency_status', 'idempotency_resolve', 'idempotency_prune']),
  toolName: z.string().min(1).max(120).optional(),
  errorCode: z.string().min(1).max(120).optional(),
  message: z.string().min(1).max(1000).optional(),
  shapeKey: z.string().regex(/^[a-f0-9]{12,64}$/).optional(),
  callFingerprint: z.string().regex(/^[a-f0-9]{12,64}$/).optional(),
  remedy: z.string().min(1).max(600).optional(),
  reason: z.string().min(1).max(400).optional(),
  author: z.string().min(1).max(80).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
  resolution: z.enum(['confirmed_committed', 'confirmed_not_applied', 'abandoned']).optional(),
  note: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(100).optional()
};

export function createRepairMemoryStore(filePath, { idempotencyLedger = null } = {}) {
  let cacheStatKey = null;
  let cacheEntries = [];
  const quarantinedByFingerprint = new Map();

  function clearCache() {
    cacheStatKey = null;
    cacheEntries = [];
    quarantinedByFingerprint.clear();
  }

  function rebuildQuarantineIndex(entries) {
    quarantinedByFingerprint.clear();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry?.quarantined !== true || !Array.isArray(entry.callFingerprints)) continue;
      for (let j = 0; j < entry.callFingerprints.length; j += 1) {
        const fp = entry.callFingerprints[j];
        if (typeof fp === 'string' && !quarantinedByFingerprint.has(fp)) {
          quarantinedByFingerprint.set(fp, entry);
        }
      }
    }
  }

  function readEntriesUnsafe() {
    let st;
    try {
      st = fs.statSync(filePath, { throwIfNoEntry: false, bigint: true });
    } catch (err) {
      clearCache();
      throw err;
    }
    if (!st) {
      clearCache();
      return [];
    }
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const canCache = st.isFile()
      && st.mtimeNs <= nowNs
      && st.ctimeNs <= nowNs
      && (nowNs - st.mtimeNs) >= RACY_STAT_WINDOW_NS
      && (nowNs - st.ctimeNs) >= RACY_STAT_WINDOW_NS;
    const key = canCache ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : null;
    if (canCache && cacheStatKey === key) return cacheEntries;

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      clearCache();
      return [];
    }
    if (!parsed || !Array.isArray(parsed.entries)) {
      clearCache();
      return [];
    }
    cacheEntries = parsed.entries;
    rebuildQuarantineIndex(cacheEntries);
    cacheStatKey = canCache ? key : null;
    return cacheEntries;
  }

  function saveEntries(entries) {
    const trimmed = entries.slice(-MAX_ENTRIES);
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, updatedAtUtc: new Date().toISOString(), entries: trimmed }, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } finally {
      clearCache();
    }
  }

  function loadForWrite() {
    try {
      return [...readEntriesUnsafe()];
    } catch {
      return [];
    }
  }

  function checkQuarantine(toolName, args) {
    if (toolName === 'revit_repair_memory' || toolName === 'revit.repair_memory') return null;
    try {
      readEntriesUnsafe();
    } catch {
      // Fail open on damaged memory file so a corrupt JSON never bricks the bridge.
      return null;
    }
    if (quarantinedByFingerprint.size === 0) return null;
    const fp = computeCallFingerprint(toolName, args);
    const hit = quarantinedByFingerprint.get(fp) ?? null;
    if (!hit) return null;
    return {
      code: 'call_quarantined',
      message: `Tool call '${toolName}' matches quarantined failure shape '${hit.shapeKey}' (${hit.quarantineReason || 'no reason provided'}).`,
      shapeKey: hit.shapeKey,
      callFingerprint: fp,
      reason: hit.quarantineReason || null,
      author: hit.quarantineAuthor || null,
      remedy: hit.remedies?.find(r => r.validated)?.text ?? hit.remedies?.[0]?.text ?? null,
      liftWith: { tool: 'revit_repair_memory', arguments: { operation: 'release', shapeKey: hit.shapeKey } }
    };
  }

  function handle(args) {
    const parsed = z.strictObject(repairMemoryInputShape).parse(args);
    const now = new Date().toISOString();

    if (parsed.operation === 'list') {
      let entries = [];
      try { entries = readEntriesUnsafe(); } catch { entries = []; }
      const filtered = parsed.toolName
        ? entries.filter(e => e.toolName === parsed.toolName.trim().toLowerCase())
        : entries;
      const limit = parsed.limit ?? 25;
      const newest = [...filtered].reverse().slice(0, limit);
      return { schemaVersion: 1, hostResident: true, total: filtered.length, entries: newest };
    }

    if (parsed.operation === 'advice') {
      let entries = [];
      try { entries = readEntriesUnsafe(); } catch { entries = []; }
      let hit = null;
      if (parsed.shapeKey) {
        hit = entries.find(e => e.shapeKey === parsed.shapeKey);
      } else if (parsed.toolName && (parsed.errorCode || parsed.message)) {
        const shape = normalizeFailureShape(parsed.toolName, parsed.errorCode, parsed.message);
        hit = entries.find(e => e.shapeKey === shape.shapeKey)
          ?? entries.find(e => e.toolName === shape.toolName && e.errorCode === shape.errorCode);
      } else {
        throw Object.assign(new Error('advice requires shapeKey, or toolName with errorCode/message.'), { code: 'invalid_repair_memory_request' });
      }
      if (!hit) return { schemaVersion: 1, hostResident: true, found: false, advice: null };
      return {
        schemaVersion: 1,
        hostResident: true,
        found: true,
        entry: hit,
        validatedRemedy: hit.remedies?.find(r => r.validated)?.text ?? null
      };
    }

    if (parsed.operation === 'observe') {
      if (!parsed.toolName || !parsed.errorCode || !parsed.message)
        throw Object.assign(new Error('observe requires toolName, errorCode, and message.'), { code: 'invalid_repair_memory_request' });
      const shape = normalizeFailureShape(parsed.toolName, parsed.errorCode, parsed.message);
      const entries = loadForWrite();
      let entry = entries.find(e => e.shapeKey === shape.shapeKey);
      if (!entry) {
        entry = {
          shapeKey: shape.shapeKey,
          toolName: shape.toolName,
          errorCode: shape.errorCode,
          normalizedMessage: shape.normalizedMessage,
          occurrences: 0,
          firstSeenUtc: now,
          lastSeenUtc: now,
          callFingerprints: [],
          remedies: [],
          quarantined: false,
          quarantineReason: null,
          quarantineAuthor: null
        };
        entries.push(entry);
      }
      entry.occurrences += 1;
      entry.lastSeenUtc = now;
      if (parsed.callFingerprint && !entry.callFingerprints.includes(parsed.callFingerprint)) {
        entry.callFingerprints.push(parsed.callFingerprint);
        if (entry.callFingerprints.length > 32) entry.callFingerprints.shift();
      }
      saveEntries(entries);
      return { schemaVersion: 1, hostResident: true, observed: true, entry };
    }

    if (parsed.operation === 'remedy') {
      if (!parsed.shapeKey || !parsed.remedy)
        throw Object.assign(new Error('remedy requires shapeKey and remedy text.'), { code: 'invalid_repair_memory_request' });
      const entries = loadForWrite();
      const entry = entries.find(e => e.shapeKey === parsed.shapeKey);
      if (!entry) throw Object.assign(new Error(`Unknown repair memory shapeKey '${parsed.shapeKey}'.`), { code: 'repair_shape_not_found' });
      const cleanRemedy = parsed.remedy.trim();
      let existing = entry.remedies.find(r => r.text === cleanRemedy);
      if (existing) {
        existing.confirmations += 1;
        existing.validated = existing.confirmations >= 2;
        existing.lastConfirmedUtc = now;
      } else {
        existing = {
          text: cleanRemedy,
          author: parsed.author ?? 'operator',
          confirmations: 1,
          validated: false,
          recordedUtc: now,
          lastConfirmedUtc: now
        };
        entry.remedies.push(existing);
      }
      saveEntries(entries);
      return { schemaVersion: 1, hostResident: true, recorded: true, remedy: existing, shapeKey: entry.shapeKey };
    }

    if (parsed.operation === 'quarantine') {
      if (!parsed.shapeKey || !parsed.reason || !parsed.author)
        throw Object.assign(new Error('quarantine requires shapeKey, reason, and author.'), { code: 'invalid_repair_memory_request' });
      const entries = loadForWrite();
      const entry = entries.find(e => e.shapeKey === parsed.shapeKey);
      if (!entry) throw Object.assign(new Error(`Unknown repair memory shapeKey '${parsed.shapeKey}'.`), { code: 'repair_shape_not_found' });
      if (parsed.callFingerprint && !entry.callFingerprints.includes(parsed.callFingerprint))
        entry.callFingerprints.push(parsed.callFingerprint);
      entry.quarantined = true;
      entry.quarantineReason = parsed.reason.trim();
      entry.quarantineAuthor = parsed.author.trim();
      entry.quarantinedUtc = now;
      saveEntries(entries);
      return { schemaVersion: 1, hostResident: true, quarantined: true, entry };
    }

    if (parsed.operation === 'release') {
      if (!parsed.shapeKey)
        throw Object.assign(new Error('release requires shapeKey.'), { code: 'invalid_repair_memory_request' });
      const entries = loadForWrite();
      const entry = entries.find(e => e.shapeKey === parsed.shapeKey);
      if (!entry) throw Object.assign(new Error(`Unknown repair memory shapeKey '${parsed.shapeKey}'.`), { code: 'repair_shape_not_found' });
      entry.quarantined = false;
      entry.quarantineReason = null;
      entry.quarantineAuthor = null;
      entry.releasedUtc = now;
      saveEntries(entries);
      return { schemaVersion: 1, hostResident: true, released: true, entry };
    }

    if (parsed.operation === 'idempotency_status') {
      if (!idempotencyLedger) {
        return { schemaVersion: 1, hostResident: true, configured: false, inDoubtCount: 0, totalCount: 0 };
      }
      if (parsed.idempotencyKey) {
        const record = idempotencyLedger.inspect(parsed.idempotencyKey);
        return { schemaVersion: 1, hostResident: true, configured: true, found: Boolean(record), record };
      }
      return { schemaVersion: 1, hostResident: true, configured: true, ...idempotencyLedger.summary() };
    }

    if (parsed.operation === 'idempotency_resolve') {
      if (!idempotencyLedger) {
        throw Object.assign(new Error('Idempotency ledger is not configured.'), { code: 'idempotency_not_configured' });
      }
      if (!parsed.idempotencyKey || !parsed.resolution) {
        throw Object.assign(new Error('idempotency_resolve requires idempotencyKey and resolution.'), { code: 'invalid_repair_memory_request' });
      }
      return {
        schemaVersion: 1,
        hostResident: true,
        ...idempotencyLedger.resolveInDoubt(parsed.idempotencyKey, { resolution: parsed.resolution, note: parsed.note }),
      };
    }

    if (parsed.operation === 'idempotency_prune') {
      if (!idempotencyLedger) {
        return { schemaVersion: 1, hostResident: true, configured: false, removedCount: 0, freedBytes: 0 };
      }
      return { schemaVersion: 1, hostResident: true, configured: true, ...idempotencyLedger.prune() };
    }

    throw Object.assign(new Error(`Unsupported repair memory operation '${parsed.operation}'.`), { code: 'invalid_repair_memory_request' });
  }

  return {
    handle,
    checkQuarantine,
    resetCache: clearCache
  };
}

// Session-scoped partial write gate: blocks further writes after a partial failed write
// until the model state is re-read or rolled back.
export function createPartialWriteGate() {
  let armed = null;

  const READ_CLEAR_TOOLS = new Set([
    'revit_context_get', 'revit.context.get',
    'revit_changes_get', 'revit.changes.get',
    'revit_audit_run', 'revit.audit.run',
    'revit_ai_batch_list', 'revit.ai.batch.list'
  ]);

  const WRITE_TOOLS = new Set([
    'revit_plan_confirm', 'revit.plan.confirm',
    'revit_import_commit', 'revit.import.commit'
  ]);

  return {
    status() {
      return armed ? { armed: true, ...armed } : { armed: false };
    },
    checkBeforeCall(toolName) {
      if (!armed) return null;
      if (!WRITE_TOOLS.has(toolName)) return null;
      return {
        code: 'partial_write_gate_active',
        message: `Blocked '${toolName}' because an earlier write ('${armed.toolName}') failed after starting without confirmed rollback. Re-read context/changes (revit_context_get or revit_changes_get) or roll back before writing again.`,
        armedSinceUtc: armed.armedUtc,
        failedTool: armed.toolName,
        failedCode: armed.errorCode
      };
    },
    observeOutcome(toolName, { isError, payload }) {
      if (!isError && READ_CLEAR_TOOLS.has(toolName)) {
        armed = null;
        return;
      }
      if (!WRITE_TOOLS.has(toolName)) return;
      if (!isError) {
        armed = null;
        return;
      }
      const writeStarted = payload?.writeStarted === true
        || payload?.details?.writeStarted === true
        || (payload?.details?.neverStarted === false && payload?.details?.rolledBack !== true);
      const rolledBack = payload?.rolledBack === true || payload?.details?.rolledBack === true;
      if (writeStarted && !rolledBack) {
        armed = {
          toolName,
          errorCode: payload?.code ?? 'partial_write_failure',
          armedUtc: new Date().toISOString()
        };
      }
    },
    reset() { armed = null; }
  };
}
