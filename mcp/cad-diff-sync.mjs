import { createHash } from 'node:crypto';
import { validateOperations } from './workflows.mjs';

const MEP_CURVE_OPERATION_TYPES = new Set([
  'create_pipe',
  'create_duct',
  'create_cable_tray',
  'create_conduit'
]);

const OPENING_CATEGORIES = new Set(['OST_Doors', 'OST_Windows']);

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

function stripKeys(obj, excludedKeys) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const key of Object.keys(obj).sort()) {
    if (excludedKeys.has(key)) continue;
    out[key] = obj[key];
  }
  return out;
}

function sameQuantized(a, b, toleranceMm = 1) {
  return JSON.stringify(quantizeValue(a, toleranceMm)) === JSON.stringify(quantizeValue(b, toleranceMm));
}

function pointDelta(fromPt, toPt) {
  if (!fromPt || !toPt || typeof fromPt !== 'object' || typeof toPt !== 'object') return null;
  if (!Number.isFinite(fromPt.xMm) || !Number.isFinite(fromPt.yMm) || !Number.isFinite(toPt.xMm) || !Number.isFinite(toPt.yMm)) {
    return null;
  }
  const zFrom = Number.isFinite(fromPt.zMm) ? fromPt.zMm : 0;
  const zTo = Number.isFinite(toPt.zMm) ? toPt.zMm : 0;
  return {
    xMm: Number((toPt.xMm - fromPt.xMm).toFixed(3)),
    yMm: Number((toPt.yMm - fromPt.yMm).toFixed(3)),
    zMm: Number((zTo - zFrom).toFixed(3))
  };
}

function translationMagnitude(t) {
  if (!t || typeof t !== 'object') return 0;
  return Math.hypot(t.xMm ?? 0, t.yMm ?? 0, t.zMm ?? 0);
}

/**
 * Detect whether `nextOp` is a pure symbol/type change on a hosted opening (door/window)
 * relative to `prevOp`, keeping host/location/level unchanged.
 */
export function detectOpeningTypeOnlyChange(prevOp, nextOp, { existingCategory, toleranceMm = 1 } = {}) {
  if (!prevOp || !nextOp || prevOp.operationType !== 'create_family_instance' || nextOp.operationType !== 'create_family_instance') {
    return null;
  }
  const isHostedOpening = OPENING_CATEGORIES.has(existingCategory) || prevOp.hostElementId !== undefined || nextOp.hostElementId !== undefined;
  if (!isHostedOpening) return null;
  if (!Number.isSafeInteger(nextOp.symbolId) || nextOp.symbolId <= 0) return null;
  if (prevOp.symbolId === nextOp.symbolId) return null;

  const excluded = new Set(['id', 'dependencies', 'symbolId']);
  if (!sameQuantized(stripKeys(prevOp, excluded), stripKeys(nextOp, excluded), toleranceMm)) {
    return null;
  }
  return { typeId: nextOp.symbolId };
}

/**
 * Detect whether `nextOp` is a pure rigid translation of `prevOp` (either `location` or `start`+`end`),
 * with all non-coordinate properties unchanged.
 */
export function detectPureTranslation(prevOp, nextOp, { toleranceMm = 1 } = {}) {
  if (!prevOp || !nextOp || prevOp.operationType !== nextOp.operationType) return null;
  // Never translate MEP curves blindly (their connectors/fittings require reroute semantics).
  if (MEP_CURVE_OPERATION_TYPES.has(nextOp.operationType)) return null;

  const minMoveMm = Math.max(0.01, toleranceMm * 0.5);

  if (prevOp.point && nextOp.point) {
    const excluded = new Set(['id', 'dependencies', 'point']);
    if (!sameQuantized(stripKeys(prevOp, excluded), stripKeys(nextOp, excluded), toleranceMm)) return null;
    const delta = pointDelta(prevOp.point, nextOp.point);
    if (!delta || translationMagnitude(delta) < minMoveMm) return null;
    return delta;
  }

  if (prevOp.location && nextOp.location) {
    const excluded = new Set(['id', 'dependencies', 'location']);
    if (!sameQuantized(stripKeys(prevOp, excluded), stripKeys(nextOp, excluded), toleranceMm)) return null;
    const delta = pointDelta(prevOp.location, nextOp.location);
    if (!delta || translationMagnitude(delta) < minMoveMm) return null;
    return delta;
  }

  if (prevOp.start && prevOp.end && nextOp.start && nextOp.end) {
    const excluded = new Set(['id', 'dependencies', 'start', 'end']);
    if (!sameQuantized(stripKeys(prevOp, excluded), stripKeys(nextOp, excluded), toleranceMm)) return null;
    const dStart = pointDelta(prevOp.start, nextOp.start);
    const dEnd = pointDelta(prevOp.end, nextOp.end);
    if (!dStart || !dEnd) return null;
    const drift = Math.hypot(dStart.xMm - dEnd.xMm, dStart.yMm - dEnd.yMm, dStart.zMm - dEnd.zMm);
    if (drift > Math.max(0.5, toleranceMm)) return null;
    if (translationMagnitude(dStart) < minMoveMm) return null;
    return dStart;
  }

  return null;
}

function resolveSelfAlias(value, targetAlias) {
  if (value === '@self') return targetAlias;
  if (Array.isArray(value)) return value.map(item => resolveSelfAlias(item, targetAlias));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveSelfAlias(v, targetAlias);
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
 *
 * Fine-grained modification strategies (auto-selected in priority order):
 * 1. `in_place_opening_type_change` — swap door/window symbol via `change_hosted_opening_type` without deleting host links.
 * 2. `in_place_translate` — rigid translation via `move_elements` preserving element IDs, tags, and parameters.
 * 3. `in_place_parameter_update` — non-geometric property updates via `set_parameter`.
 * 4. `replace_mep_reroute` — MEP curve replacement with related-fitting cleanup, multi-segment reroute, and reconnect ops.
 * 5. `replace_geometry` — atomic delete + recreate fallback, with automatic host-replacement cascade rebinding for hosted openings.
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
  const reboundHostedItems = [];
  const strategyCounts = {
    in_place_opening_type_change: 0,
    in_place_translate: 0,
    in_place_parameter_update: 0,
    replace_mep_reroute: 0,
    replace_geometry: 0
  };

  let opCounter = 0;
  const nextId = (prefix) => `${prefix}_${++opCounter}`;

  const traceOpFor = (elementRef, uid, hash, layer) => ({
    operationType: 'write_element_storage_metadata',
    id: nextId('cad_trace'),
    elementId: elementRef,
    fields: {
      cad_source_uid: uid,
      cad_hash: hash,
      ...(layer ? { cad_layer: layer } : {})
    }
  });

  const appendParameterUpdates = (bucket, elementRef, parameterUpdates) => {
    if (!Array.isArray(parameterUpdates)) return;
    for (const upd of parameterUpdates) {
      bucket.push({
        operationType: 'set_parameter',
        id: nextId('cad_param'),
        elementId: elementRef,
        parameter: upd.parameter,
        value: upd.value
      });
    }
  };

  // Separate primary host/structure/MEP operations from hosted family instances so host replacements
  // are always ordered before hosted openings that may rebind to `@replacementId`.
  const primaryOps = [];
  const hostedOps = [];
  const deleteOps = [];
  const replacedHostElementIdToAlias = new Map();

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

    const isHostedItem = rawItem.operation.hostElementId !== undefined;
    const targetBucket = isHostedItem ? hostedOps : primaryOps;

    const existing = existingByUid.get(uid);
    if (!existing) {
      const createId = rawItem.operation.id ?? nextId('cad_add');
      const createOp = { ...rawItem.operation, id: createId };
      targetBucket.push(createOp);
      if (attachTraceMetadata) {
        targetBucket.push(traceOpFor(`@${createId}`, uid, hash, layer));
      }
      added.push({ cadSourceUid: uid, cadHash: hash, operationType: createOp.operationType, operationId: createId });
      continue;
    }

    if (String(existing.cadHash ?? '') === hash) {
      unchanged.push({ cadSourceUid: uid, elementId: existing.elementId, cadHash: hash });
      continue;
    }

    // Strategy 1: In-place hosted opening type swap (doors/windows)
    const explicitOpeningTypeId = (rawItem.changeKind === 'opening_type_change' || Number.isSafeInteger(rawItem.newTypeId))
      ? (rawItem.newTypeId ?? rawItem.operation.symbolId)
      : null;
    const detectedOpeningType = explicitOpeningTypeId
      ? { typeId: explicitOpeningTypeId }
      : detectOpeningTypeOnlyChange(rawItem.previousOperation, rawItem.operation, { existingCategory: existing.category, toleranceMm });

    if (detectedOpeningType && Number.isSafeInteger(detectedOpeningType.typeId) && detectedOpeningType.typeId > 0) {
      targetBucket.push({
        operationType: 'change_hosted_opening_type',
        id: nextId('cad_swap_type'),
        elementId: existing.elementId,
        typeId: detectedOpeningType.typeId
      });
      appendParameterUpdates(targetBucket, existing.elementId, rawItem.parameterUpdates);
      if (attachTraceMetadata) {
        targetBucket.push(traceOpFor(existing.elementId, uid, hash, layer));
      }
      strategyCounts.in_place_opening_type_change++;
      modified.push({
        cadSourceUid: uid,
        elementId: existing.elementId,
        newTypeId: detectedOpeningType.typeId,
        strategy: 'in_place_opening_type_change',
        previousHash: existing.cadHash ?? '',
        newHash: hash
      });
      continue;
    }

    // Strategy 2: In-place rigid translation (move_elements)
    const explicitTranslation = rawItem.translation && typeof rawItem.translation === 'object' ? rawItem.translation : null;
    const detectedTranslation = explicitTranslation
      ?? detectPureTranslation(rawItem.previousOperation, rawItem.operation, { toleranceMm });

    if (detectedTranslation && translationMagnitude(detectedTranslation) >= 0.01) {
      targetBucket.push({
        operationType: 'move_elements',
        id: nextId('cad_move'),
        elementIds: [existing.elementId],
        translation: {
          xMm: detectedTranslation.xMm,
          yMm: detectedTranslation.yMm,
          zMm: detectedTranslation.zMm ?? 0
        }
      });
      appendParameterUpdates(targetBucket, existing.elementId, rawItem.parameterUpdates);
      if (attachTraceMetadata) {
        targetBucket.push(traceOpFor(existing.elementId, uid, hash, layer));
      }
      strategyCounts.in_place_translate++;
      modified.push({
        cadSourceUid: uid,
        elementId: existing.elementId,
        translation: detectedTranslation,
        strategy: 'in_place_translate',
        previousHash: existing.cadHash ?? '',
        newHash: hash
      });
      continue;
    }

    // Strategy 3: In-place parameter update
    if (Array.isArray(rawItem.parameterUpdates) && rawItem.parameterUpdates.length > 0 && rawItem.changeKind !== 'replace_geometry') {
      appendParameterUpdates(targetBucket, existing.elementId, rawItem.parameterUpdates);
      if (attachTraceMetadata) {
        targetBucket.push(traceOpFor(existing.elementId, uid, hash, layer));
      }
      strategyCounts.in_place_parameter_update++;
      modified.push({
        cadSourceUid: uid,
        elementId: existing.elementId,
        strategy: 'in_place_parameter_update',
        previousHash: existing.cadHash ?? '',
        newHash: hash
      });
      continue;
    }

    // Strategy 4: MEP curve reroute (delete old curve + obsolete fittings, emit new route segments + reconnects)
    const isMepReroute = MEP_CURVE_OPERATION_TYPES.has(rawItem.operation.operationType)
      || Array.isArray(rawItem.rerouteOperations);

    if (isMepReroute) {
      targetBucket.push({
        operationType: 'delete_element',
        id: nextId('cad_mep_del_old'),
        elementId: existing.elementId
      });
      if (Array.isArray(rawItem.relatedElementIds)) {
        for (const relId of rawItem.relatedElementIds) {
          if (Number.isSafeInteger(relId) && relId > 0) {
            targetBucket.push({
              operationType: 'delete_element',
              id: nextId('cad_mep_del_rel'),
              elementId: relId
            });
          }
        }
      }

      const routeSegments = Array.isArray(rawItem.rerouteOperations) && rawItem.rerouteOperations.length > 0
        ? rawItem.rerouteOperations
        : [rawItem.operation];
      const createdSegmentIds = [];
      for (const seg of routeSegments) {
        const segId = seg.id ?? nextId('cad_mep_seg');
        createdSegmentIds.push(segId);
        targetBucket.push({ ...seg, id: segId });
      }
      const primaryAlias = `@${createdSegmentIds[0]}`;

      if (Array.isArray(rawItem.reconnectOperations)) {
        for (const connOp of rawItem.reconnectOperations) {
          const resolvedConn = resolveSelfAlias(connOp, primaryAlias);
          targetBucket.push({ ...resolvedConn, id: resolvedConn.id ?? nextId('cad_mep_conn') });
        }
      }

      if (attachTraceMetadata) {
        targetBucket.push(traceOpFor(primaryAlias, uid, hash, layer));
      }
      strategyCounts.replace_mep_reroute++;
      modified.push({
        cadSourceUid: uid,
        previousElementId: existing.elementId,
        replacementOperationIds: createdSegmentIds,
        deletedRelatedElementIds: Array.isArray(rawItem.relatedElementIds) ? rawItem.relatedElementIds : [],
        reconnectOperationCount: Array.isArray(rawItem.reconnectOperations) ? rawItem.reconnectOperations.length : 0,
        strategy: 'replace_mep_reroute',
        previousHash: existing.cadHash ?? '',
        newHash: hash
      });
      continue;
    }

    // Strategy 5: Atomic geometry replacement fallback
    const replaceId = rawItem.operation.id ?? nextId('cad_replace');
    targetBucket.push({
      operationType: 'delete_element',
      id: nextId('cad_del_old'),
      elementId: existing.elementId
    });
    targetBucket.push({ ...rawItem.operation, id: replaceId });
    if (attachTraceMetadata) {
      targetBucket.push(traceOpFor(`@${replaceId}`, uid, hash, layer));
    }
    replacedHostElementIdToAlias.set(existing.elementId, `@${replaceId}`);
    strategyCounts.replace_geometry++;
    modified.push({
      cadSourceUid: uid,
      previousElementId: existing.elementId,
      replacementOperationId: replaceId,
      strategy: 'replace_geometry',
      previousHash: existing.cadHash ?? '',
      newHash: hash
    });
  }

  // Second pass: cascade-rebind hosted openings whose host wall was replaced in the same diff batch.
  if (replacedHostElementIdToAlias.size > 0) {
    for (const op of hostedOps) {
      if (op.hostElementId !== undefined && replacedHostElementIdToAlias.has(op.hostElementId)) {
        const oldHostId = op.hostElementId;
        const newHostAlias = replacedHostElementIdToAlias.get(oldHostId);
        op.hostElementId = newHostAlias;
        reboundHostedItems.push({
          operationId: op.id,
          operationType: op.operationType,
          previousHostElementId: oldHostId,
          reboundHostElementId: newHostAlias
        });
      }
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
      deleteOps.push({
        operationType: 'delete_element',
        id: nextId('cad_del'),
        elementId: existing.elementId
      });
    }
  }

  const operations = [...primaryOps, ...hostedOps, ...deleteOps];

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
      reboundHostedCount: reboundHostedItems.length,
      operationCount: operations.length,
      duplicateExistingUidCount: duplicateExistingUids.length,
      strategyCounts
    },
    unchanged,
    added,
    modified,
    deleted,
    reboundHostedItems,
    duplicateExistingUids,
    operations
  };
}
