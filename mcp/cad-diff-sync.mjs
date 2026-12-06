import { createHash } from 'node:crypto';
import { validateOperations } from './workflows.mjs';

function quantizeValue(value, toleranceMm = 1) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const step = toleranceMm > 0 ? toleranceMm : 1;
    return Math.round(value / step) * step;
  }
  if (Array.isArray(value)) return value.map(item => quantizeValue(item, toleranceMm));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (key === 'id' || key === 'dependencies') continue;
      out[key] = quantizeValue(value[key], toleranceMm);
    }
    return out;
  }
  return value;
}

/**
 * Compute a deterministic SHA-256 fingerprint for a normalized CAD-to-Revit modeling operation.
 * Numeric geometry values are quantized (default 1 mm) so negligible floating-point drift
 * does not trigger spurious updates.
 */
export function computeCadElementHash(operation, { toleranceMm = 1 } = {}) {
  if (!operation || typeof operation !== 'object') {
    throw new TypeError('operation must be a non-null object.');
  }
  const canonical = JSON.stringify(quantizeValue(operation, toleranceMm));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * Diff an incoming CAD revision's modeling items against existing Revit elements indexed by
 * `revit.cad.trace_index` (`cadSourceUid` + `cadHash`), and emit a validated incremental sync plan.
 */
export function diffCadAgainstRevitTrace({
  incomingItems = [],
  existingTraceItems = [],
  options = {}
} = {}) {
  const includeDeletes = options.includeDeletes === true;
  const attachTraceMetadata = options.attachTraceMetadata !== false;
  const toleranceMm = options.toleranceMm ?? 1;
  const maxOperations = options.maxOperations ?? 900;

  const existingByUid = new Map();
  const duplicateExistingUids = [];
  for (const row of existingTraceItems) {
    const uid = String(row?.cadSourceUid ?? '').trim();
    if (!uid) continue;
    if (existingByUid.has(uid)) {
      duplicateExistingUids.push(uid);
      continue;
    }
    existingByUid.set(uid, row);
  }

  const incomingByUid = new Map();
  const unchanged = [];
  const added = [];
  const modified = [];
  const deleted = [];
  const operations = [];

  let opCounter = 0;
  const nextId = (prefix) => `${prefix}_${++opCounter}`;

  for (const rawItem of incomingItems) {
    const uid = String(rawItem?.cadSourceUid ?? '').trim();
    if (!uid) throw new Error('Every incoming CAD item must declare a non-empty cadSourceUid.');
    if (!rawItem.operation || typeof rawItem.operation !== 'object') {
      throw new Error(`Incoming CAD item '${uid}' is missing its modeling operation.`);
    }
    if (incomingByUid.has(uid)) {
      throw new Error(`Duplicate incoming cadSourceUid '${uid}'.`);
    }

    const hash = rawItem.cadHash ? String(rawItem.cadHash) : computeCadElementHash(rawItem.operation, { toleranceMm });
    const layer = rawItem.cadLayer ? String(rawItem.cadLayer) : undefined;
    incomingByUid.set(uid, { uid, hash, layer, item: rawItem });

    const existing = existingByUid.get(uid);
    if (!existing) {
      const createId = rawItem.operation.id ?? nextId('cad_add');
      const createOp = { ...rawItem.operation, id: createId };
      operations.push(createOp);
      if (attachTraceMetadata) {
        operations.push({
          operationType: 'write_element_storage_metadata',
          id: nextId('cad_trace'),
          elementId: `@${createId}`,
          fields: {
            cad_source_uid: uid,
            cad_hash: hash,
            ...(layer ? { cad_layer: layer } : {})
          }
        });
      }
      added.push({ cadSourceUid: uid, cadHash: hash, operationType: createOp.operationType, operationId: createId });
      continue;
    }

    if (String(existing.cadHash ?? '') === hash) {
      unchanged.push({ cadSourceUid: uid, elementId: existing.elementId, cadHash: hash });
      continue;
    }

    // Modified element: prefer in-place parameter updates if explicitly provided; otherwise replace cleanly.
    if (Array.isArray(rawItem.parameterUpdates) && rawItem.parameterUpdates.length > 0) {
      for (const upd of rawItem.parameterUpdates) {
        operations.push({
          operationType: 'set_parameter',
          id: nextId('cad_param'),
          elementId: existing.elementId,
          parameter: upd.parameter,
          value: upd.value
        });
      }
      if (attachTraceMetadata) {
        operations.push({
          operationType: 'write_element_storage_metadata',
          id: nextId('cad_trace'),
          elementId: existing.elementId,
          fields: {
            cad_source_uid: uid,
            cad_hash: hash,
            ...(layer ? { cad_layer: layer } : {})
          }
        });
      }
      modified.push({
        cadSourceUid: uid,
        elementId: existing.elementId,
        strategy: 'in_place_parameter_update',
        previousHash: existing.cadHash ?? '',
        newHash: hash
      });
    } else {
      const replaceId = rawItem.operation.id ?? nextId('cad_replace');
      operations.push({
        operationType: 'delete_element',
        id: nextId('cad_del_old'),
        elementId: existing.elementId
      });
      operations.push({ ...rawItem.operation, id: replaceId });
      if (attachTraceMetadata) {
        operations.push({
          operationType: 'write_element_storage_metadata',
          id: nextId('cad_trace'),
          elementId: `@${replaceId}`,
          fields: {
            cad_source_uid: uid,
            cad_hash: hash,
            ...(layer ? { cad_layer: layer } : {})
          }
        });
      }
      modified.push({
        cadSourceUid: uid,
        previousElementId: existing.elementId,
        replacementOperationId: replaceId,
        strategy: 'replace_geometry',
        previousHash: existing.cadHash ?? '',
        newHash: hash
      });
    }
  }

  for (const [uid, existing] of existingByUid.entries()) {
    if (incomingByUid.has(uid)) continue;
    deleted.push({
      cadSourceUid: uid,
      elementId: existing.elementId,
      category: existing.category ?? 'Unknown',
      deleteQueued: includeDeletes
    });
    if (includeDeletes) {
      operations.push({
        operationType: 'delete_element',
        id: nextId('cad_del'),
        elementId: existing.elementId
      });
    }
  }

  if (operations.length > maxOperations) {
    throw new Error(`Incremental diff generated ${operations.length} operations, exceeding maxOperations (${maxOperations}). Split by floor or category.`);
  }
  if (operations.length > 0) {
    validateOperations(operations);
  }

  return {
    summary: {
      incomingCount: incomingItems.length,
      existingTrackedCount: existingByUid.size,
      unchangedCount: unchanged.length,
      addedCount: added.length,
      modifiedCount: modified.length,
      deletedCandidateCount: deleted.length,
      deletedQueuedCount: includeDeletes ? deleted.length : 0,
      operationCount: operations.length,
      duplicateExistingUidCount: duplicateExistingUids.length
    },
    unchanged,
    added,
    modified,
    deleted,
    duplicateExistingUids,
    operations
  };
}
