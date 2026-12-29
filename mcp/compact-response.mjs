// Opt-in / local-mode read-only response compaction (REVIT_AUTO_COMPACT_RESPONSE=1 or local/compact schema modes).
// Never alters write receipts, error payloads, contentSafety warnings, or partial/coverage flags.

const PROTECTED_KEYS = new Set([
  'partial', 'coverageComplete', 'complete', 'verdict', 'status', 'ready', 'code', 'message',
  'documentIdentity', 'documentRevision', 'planId', 'sha256', 'hasAssumptions', 'assumptions',
  'contentSafety', 'schemaHelpUri', 'idempotency', 'inDoubtCount', 'neverStarted', 'provenUnderQueueLock'
]);

export function isCompactResponseEnabled(env = process.env, schemaMode = null) {
  const raw = String(env?.REVIT_AUTO_COMPACT_RESPONSE ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'full') return false;
  if (raw === '1' || raw === 'true' || raw === 'compact') return true;
  return schemaMode === 'local' || schemaMode === 'compact';
}

export function compactReadOnlyPayload(data, {
  maxArrayItems = 50,
  maxStringLength = 400,
  maxResponseBytes = 24 * 1024,
} = {}) {
  function walk(val, depth = 0, arrCap = maxArrayItems, strCap = maxStringLength) {
    if (val === null || val === undefined || depth > 8) return val;
    if (typeof val === 'string') {
      return val.length > strCap ? `${val.slice(0, strCap)}…[+${val.length - strCap} chars]` : val;
    }
    if (Array.isArray(val)) {
      const sliced = val.slice(0, arrCap).map(item => walk(item, depth + 1, arrCap, strCap));
      if (val.length > arrCap) {
        return { items: sliced, totalCount: val.length, omittedItems: val.length - arrCap, compacted: true };
      }
      return sliced;
    }
    if (typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === null || v === undefined) continue;
        out[k] = PROTECTED_KEYS.has(k) ? v : walk(v, depth + 1, arrCap, strCap);
      }
      return out;
    }
    return val;
  }

  let compacted = walk(data, 0, maxArrayItems, maxStringLength);
  if (maxResponseBytes > 0 && compacted && typeof compacted === 'object' && !Array.isArray(compacted)) {
    const firstBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8');
    if (firstBytes > maxResponseBytes) {
      // Progressive tightening while preserving all protected status/coverage/safety keys.
      const tighter = walk(data, 0, Math.min(maxArrayItems, 15), Math.min(maxStringLength, 180));
      if (tighter && typeof tighter === 'object' && !Array.isArray(tighter)) {
        tighter._responseCompacted = {
          compacted: true,
          originalEstimatedBytes: firstBytes,
          hint: 'Narrow filter/category or paginate with offset/limit for full details.',
        };
      }
      compacted = tighter;
    }
  }
  return compacted;
}

export function serializeToolPayload(data, { compactJson = false } = {}) {
  return compactJson ? JSON.stringify(data) : JSON.stringify(data, null, 2);
}
