// Stage 3 of CAD -> Revit pipeline: Pure Deterministic IR -> Revit Operations Emitter.
// Consumes ONLY validated CadTopologyIR. Deterministically blocks on IR blockers and holds
// low-confidence / contradictory elements in reviewQueue rather than silently guessing.

import { validateCadTopologyIR } from './cad-topology-ir.mjs';

function round2(n) {
  return Math.round(n * 100) / 100;
}

function resolveThicknessKey(map, thicknessMm) {
  if (!map || typeof map !== 'object') return null;
  const exact = map[String(Math.round(thicknessMm))];
  if (Number.isSafeInteger(exact) && exact > 0) return exact;
  for (const [k, v] of Object.entries(map)) {
    const num = Number(k);
    if (Number.isFinite(num) && Math.abs(num - thicknessMm) <= 5 && Number.isSafeInteger(v) && v > 0) {
      return v;
    }
  }
  return null;
}

export function emitRevitOperationsFromIR(ir, options = {}) {
  const validation = validateCadTopologyIR(ir);
  if (!validation.ok) {
    return {
      status: 'blocked_invalid_ir',
      irSchemaVersion: ir?.schemaVersion ?? null,
      blockedReasons: validation.errors.map(message => ({ code: 'invalid_ir', message })),
      heldForReview: [],
      emissionManifest: {
        totalIrElements: 0,
        emittedCount: 0,
        heldForReviewCount: 0,
        blockedCount: validation.errors.length,
        emittedByCategory: {},
      },
      operations: [],
    };
  }

  if (ir.blockedReasons.length > 0) {
    return {
      status: 'blocked',
      irSchemaVersion: ir.schemaVersion,
      errorBudget: ir.errorBudget,
      blockedReasons: ir.blockedReasons,
      heldForReview: ir.reviewQueue,
      emissionManifest: {
        totalIrElements: ir.elements.length,
        emittedCount: 0,
        heldForReviewCount: ir.reviewQueue.length,
        blockedCount: ir.blockedReasons.length,
        emittedByCategory: {},
      },
      operations: [],
    };
  }

  const {
    levelId,
    heightMm = 3000,
    levelElevationMm = 0,
    wallTypeByThicknessMm = {},
    defaultWallTypeId = null,
    columnSymbolBySize = {},
    defaultColumnSymbolId = null,
    doorSymbolByWidthMm = {},
    defaultDoorSymbolId = null,
    windowSymbolByWidthMm = {},
    defaultWindowSymbolId = null,
    floorTypeId = null,
    approvedReviewIds = [],
  } = options;

  if (!Number.isSafeInteger(levelId) || levelId <= 0) {
    return {
      status: 'blocked',
      irSchemaVersion: ir.schemaVersion,
      errorBudget: ir.errorBudget,
      blockedReasons: [{ code: 'missing_target_level_id', message: 'Positive integer levelId is required for Revit emission.' }],
      heldForReview: ir.reviewQueue,
      emissionManifest: {
        totalIrElements: ir.elements.length,
        emittedCount: 0,
        heldForReviewCount: ir.reviewQueue.length,
        blockedCount: 1,
        emittedByCategory: {},
      },
      operations: [],
    };
  }

  const approvedSet = new Set(Array.isArray(approvedReviewIds) ? approvedReviewIds : []);
  const operations = [];
  const heldForReview = [...ir.reviewQueue];
  const emittedByCategory = {};
  const emittedWallIds = new Set();

  const bump = cat => { emittedByCategory[cat] = (emittedByCategory[cat] || 0) + 1; };
  const makeTrace = el => ({
    irId: el.irId,
    confidence: el.confidence,
    uncertaintyMm: el.uncertaintyMm,
    handles: el.lineage.entityHandles,
    layers: el.lineage.layers,
  });

  // 1. Emit walls first so hosted openings can reference @wallId deterministically
  for (const el of ir.elements) {
    if (el.category !== 'wall') continue;
    if (el.status !== 'accepted' && !approvedSet.has(el.irId)) {
      continue;
    }
    const wallTypeId = resolveThicknessKey(wallTypeByThicknessMm, el.geometry.thicknessMm) ?? defaultWallTypeId;
    if (!Number.isSafeInteger(wallTypeId) || wallTypeId <= 0) {
      heldForReview.push({
        reviewId: `unmapped_type_${el.irId}`,
        kind: 'unmapped_revit_type',
        elementRef: el.irId,
        severity: 'review_required',
        detail: `No Revit wallTypeId mapped for thickness ${el.geometry.thicknessMm} mm.`,
        evidence: { irId: el.irId, thicknessMm: el.geometry.thicknessMm },
      });
      continue;
    }
    operations.push({
      operationType: 'create_wall',
      id: el.irId,
      wallTypeId,
      levelId,
      heightMm: round2(heightMm),
      structural: Boolean(el.geometry.structural),
      start: { xMm: round2(el.geometry.start.xMm), yMm: round2(el.geometry.start.yMm) },
      end: { xMm: round2(el.geometry.end.xMm), yMm: round2(el.geometry.end.yMm) },
      cadTrace: makeTrace(el),
    });
    emittedWallIds.add(el.irId);
    bump('wall');
  }

  // 2. Emit columns
  for (const el of ir.elements) {
    if (el.category !== 'column') continue;
    if (el.status !== 'accepted' && !approvedSet.has(el.irId)) continue;
    const sizeKey = `${Math.round(el.geometry.widthMm)}x${Math.round(el.geometry.depthMm)}`;
    const symbolId = columnSymbolBySize[sizeKey] ?? defaultColumnSymbolId;
    if (!Number.isSafeInteger(symbolId) || symbolId <= 0) {
      heldForReview.push({
        reviewId: `unmapped_type_${el.irId}`,
        kind: 'unmapped_revit_type',
        elementRef: el.irId,
        severity: 'review_required',
        detail: `No Revit column symbolId mapped for size ${sizeKey}.`,
        evidence: { irId: el.irId, sizeKey },
      });
      continue;
    }
    operations.push({
      operationType: 'create_structural_column',
      id: el.irId,
      symbolId,
      levelId,
      xMm: round2(el.geometry.center.xMm),
      yMm: round2(el.geometry.center.yMm),
      rotationDeg: round2(el.geometry.rotationDeg || 0),
      cadTrace: makeTrace(el),
    });
    bump('column');
  }

  // 3. Emit floors
  for (const el of ir.elements) {
    if (el.category !== 'floor') continue;
    if (el.status !== 'accepted' && !approvedSet.has(el.irId)) continue;
    if (!Number.isSafeInteger(floorTypeId) || floorTypeId <= 0) {
      heldForReview.push({
        reviewId: `unmapped_type_${el.irId}`,
        kind: 'unmapped_revit_type',
        elementRef: el.irId,
        severity: 'review_required',
        detail: 'No Revit floorTypeId mapped for floor boundary.',
        evidence: { irId: el.irId },
      });
      continue;
    }
    operations.push({
      operationType: 'create_floor',
      id: el.irId,
      floorTypeId,
      levelId,
      boundary: el.geometry.boundary.map(p => ({ xMm: round2(p.xMm), yMm: round2(p.yMm) })),
      cadTrace: makeTrace(el),
    });
    bump('floor');
  }

  // 4. Emit openings (only when host wall was emitted!)
  for (const el of ir.elements) {
    if (el.category !== 'door' && el.category !== 'window') continue;
    if (el.status !== 'accepted' && !approvedSet.has(el.irId)) continue;
    if (!el.geometry.hostWallId || !emittedWallIds.has(el.geometry.hostWallId)) {
      heldForReview.push({
        reviewId: `missing_emitted_host_${el.irId}`,
        kind: 'missing_emitted_host_wall',
        elementRef: el.irId,
        severity: 'review_required',
        detail: `Opening ${el.irId} references host wall "${el.geometry.hostWallId ?? 'none'}" which was not emitted.`,
        evidence: { irId: el.irId, hostWallId: el.geometry.hostWallId },
      });
      continue;
    }
    const isWindow = el.category === 'window';
    const symbolId = resolveThicknessKey(isWindow ? windowSymbolByWidthMm : doorSymbolByWidthMm, el.geometry.widthMm)
      ?? (isWindow ? defaultWindowSymbolId : defaultDoorSymbolId);
    if (!Number.isSafeInteger(symbolId) || symbolId <= 0) {
      heldForReview.push({
        reviewId: `unmapped_type_${el.irId}`,
        kind: 'unmapped_revit_type',
        elementRef: el.irId,
        severity: 'review_required',
        detail: `No Revit ${el.category} symbolId mapped for width ${el.geometry.widthMm} mm.`,
        evidence: { irId: el.irId, widthMm: el.geometry.widthMm },
      });
      continue;
    }
    operations.push({
      operationType: 'create_family_instance',
      id: el.irId,
      symbolId,
      hostElementId: `@${el.geometry.hostWallId}`,
      levelId,
      xMm: round2(el.geometry.center.xMm),
      yMm: round2(el.geometry.center.yMm),
      zMm: round2(levelElevationMm + (isWindow ? (el.geometry.sillHeightMm || 0) : 0)),
      ...(el.geometry.tagCode ? { mark: el.geometry.tagCode } : {}),
      cadTrace: makeTrace(el),
    });
    bump(el.category);
  }

  return {
    status: heldForReview.length > 0 ? 'emitted_with_review_queue' : 'emitted_clean',
    irSchemaVersion: ir.schemaVersion,
    errorBudget: ir.errorBudget,
    blockedReasons: [],
    heldForReview,
    emissionManifest: {
      totalIrElements: ir.elements.length,
      emittedCount: operations.length,
      heldForReviewCount: heldForReview.length,
      blockedCount: 0,
      emittedByCategory,
    },
    operations,
  };
}
