// Opt-in read-only response compaction (REVIT_AUTO_COMPACT_RESPONSE=1).
// Never alters write receipts, error payloads, or partial/coverage flags.

const PROTECTED_KEYS = new Set([
  'partial', 'coverageComplete', 'complete', 'verdict', 'status', 'ready', 'code', 'message',
  'documentIdentity', 'documentRevision', 'planId', 'sha256', 'hasAssumptions', 'assumptions'
]);

export function isCompactResponseEnabled(env = process.env) {
  const v = String(env?.REVIT_AUTO_COMPACT_RESPONSE ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'compact';
}

export function compactReadOnlyPayload(data, { maxArrayItems = 50, maxStringLength = 400 } = {}) {
  function walk(val, depth = 0) {
    if (val === null || val === undefined || depth > 8) return val;
    if (typeof val === 'string') {
      return val.length > maxStringLength ? `${val.slice(0, maxStringLength)}…[+${val.length - maxStringLength} chars]` : val;
    }
    if (Array.isArray(val)) {
      const sliced = val.slice(0, maxArrayItems).map(item => walk(item, depth + 1));
      if (val.length > maxArrayItems) {
        return { items: sliced, totalCount: val.length, compacted: true };
      }
      return sliced;
    }
    if (typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === null || v === undefined) continue;
        out[k] = PROTECTED_KEYS.has(k) ? v : walk(v, depth + 1);
      }
      return out;
    }
    return val;
  }
  return walk(data);
}
