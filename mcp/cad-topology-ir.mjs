// Stage 2 of CAD -> Revit pipeline: Pure Evidence-Lineage Topology Intermediate Representation (IR).
// Decouples raw CAD extraction from Revit operation emission with explicit error budgets,
// per-element lineage/confidence, and deterministic review/block queues (zero silent guessing).

export const CAD_TOPOLOGY_IR_SCHEMA_VERSION = 1;

export const DEFAULT_CAD_ERROR_BUDGET = Object.freeze({
  minConfidence: 0.75,
  maxCornerGapMm: 25,
  maxDimOverrideMismatchMm: 10,
  maxCoordFromOriginMm: 16_000_000, // 16 km hard safety wall matching v27/RevitCoordinates.cs
  maxProxyRatioForAutoEmit: 0.05,
  maxOffAxisFixDegrees: 1.5,
  minSegmentLengthMm: 10,
});

function round3(n) {
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : NaN;
}

function isFinitePoint(p) {
  return p && Number.isFinite(p.xMm) && Number.isFinite(p.yMm);
}

function segLength(x1, y1, x2, y2) {
  return Math.hypot(x2 - x1, y2 - y1);
}

function polygonSignedAreaMm2(pts) {
  if (!Array.isArray(pts) || pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (!isFinitePoint(a) || !isFinitePoint(b)) return NaN;
    sum += a.xMm * b.yMm - b.xMm * a.yMm;
  }
  return sum * 0.5;
}

function segmentsProperlyIntersect(a1, a2, b1, b2) {
  const cross = (o, p, q) => (p.xMm - o.xMm) * (q.yMm - o.yMm) - (p.yMm - o.yMm) * (q.xMm - o.xMm);
  const d1 = cross(a1, a2, b1);
  const d2 = cross(a1, a2, b2);
  const d3 = cross(b1, b2, a1);
  const d4 = cross(b1, b2, a2);
  const eps = 1e-6;
  return ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
         ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps));
}

export function isPolygonSelfIntersecting(pts) {
  if (!Array.isArray(pts) || pts.length < 4) return false;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a1 = pts[i];
    const a2 = pts[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const b1 = pts[j];
      const b2 = pts[(j + 1) % n];
      if (segmentsProperlyIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function parseNumericDimensionText(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/\\[^;]*;/g, '').replace(/[{}]/g, '').trim();
  if (!cleaned || cleaned === '<>') return null;
  const match = cleaned.match(/^-?\d+(?:\.\d+)?$/);
  if (!match) return null;
  const val = Number(match[0]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

function collectBounds(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let maxRadius = 0;
  let hasNonFinite = false;
  for (const p of points) {
    if (!p || !Number.isFinite(p.xMm) || !Number.isFinite(p.yMm)) {
      hasNonFinite = true;
      continue;
    }
    if (p.xMm < minX) minX = p.xMm;
    if (p.yMm < minY) minY = p.yMm;
    if (p.xMm > maxX) maxX = p.xMm;
    if (p.yMm > maxY) maxY = p.yMm;
    const r = Math.hypot(p.xMm, p.yMm);
    if (r > maxRadius) maxRadius = r;
  }
  if (minX === Infinity) {
    return { empty: true, hasNonFinite, minXMm: 0, minYMm: 0, maxXMm: 0, maxYMm: 0, maxRadiusMm: 0 };
  }
  return {
    empty: false,
    hasNonFinite,
    minXMm: round3(minX),
    minYMm: round3(minY),
    maxXMm: round3(maxX),
    maxYMm: round3(maxY),
    maxRadiusMm: round3(maxRadius),
  };
}

function makeLineage(sourceMetadata, handles, layers, blockPath = []) {
  const uniqueHandles = [...new Set((handles || []).filter(h => typeof h === 'string' && h.trim()).map(h => h.trim()))];
  const uniqueLayers = [...new Set((layers || []).filter(l => typeof l === 'string' && l.trim()).map(l => l.trim()))];
  return {
    sourceFile: sourceMetadata?.sourceFile ?? null,
    sourceSha256: sourceMetadata?.sourceSha256 ?? null,
    entityHandles: uniqueHandles,
    layers: uniqueLayers,
    blockPath: Array.isArray(blockPath) ? blockPath.filter(Boolean) : [],
    transformApplied: sourceMetadata?.calibration ?? null,
  };
}

/**
 * Build a strictly typed, evidence-bearing CadTopologyIR from raw/solved CAD geometry.
 * Never silently discards contradictions, non-finite values, oversized coordinates, or proxy uncertainty.
 */
export function buildCadTopologyIR(solved = {}, { sourceMetadata = {}, errorBudget = {} } = {}) {
  const budget = { ...DEFAULT_CAD_ERROR_BUDGET, ...errorBudget };
  const elements = [];
  const reviewQueue = [];
  const blockedReasons = [];
  const allPoints = [];

  const suspiciousWallIds = new Set();
  for (const gap of solved.connectivity?.suspiciousGaps ?? []) {
    if (gap?.wallId) suspiciousWallIds.add(gap.wallId);
    reviewQueue.push({
      reviewId: `gap_${reviewQueue.length + 1}`,
      kind: 'suspicious_corner_gap',
      elementRef: gap?.wallId ?? null,
      severity: 'review_required',
      detail: `Wall corner gap ${gap?.clearGapMm ?? '?'} mm exceeds seal threshold (${budget.maxCornerGapMm} mm).`,
      evidence: gap,
    });
  }

  // 1. Audit Tianzheng / ACAD proxy ratio
  const totalModelEntities = Number(sourceMetadata?.modelSpaceEntityCount ?? 0);
  const proxyCount = Number(sourceMetadata?.proxyEntityCount ?? 0);
  const proxyRatio = totalModelEntities > 0 ? proxyCount / totalModelEntities : (proxyCount > 0 ? 1 : 0);
  if (proxyCount > 0 && proxyRatio > budget.maxProxyRatioForAutoEmit) {
    blockedReasons.push({
      code: 'proxy_entity_ratio_exceeded',
      severity: 'blocked',
      proxyEntityCount: proxyCount,
      modelSpaceEntityCount: totalModelEntities,
      proxyRatio: round3(proxyRatio),
      limitRatio: budget.maxProxyRatioForAutoEmit,
      message: `Drawing contains ${proxyCount} proxy entities (${(proxyRatio * 100).toFixed(1)}% > ${(budget.maxProxyRatioForAutoEmit * 100).toFixed(1)}%). Explode proxies (e.g. Tianzheng T3 export) before auto-modeling.`,
    });
  } else if (proxyCount > 0) {
    reviewQueue.push({
      reviewId: `proxy_${reviewQueue.length + 1}`,
      kind: 'proxy_entities_present',
      elementRef: null,
      severity: 'review_required',
      detail: `${proxyCount} proxy entities detected; geometry may be partially incomplete.`,
      evidence: { proxyCount, totalModelEntities, proxyRatio: round3(proxyRatio) },
    });
  }

  // 2. Audit dimension text overrides contradicting measured CAD geometry
  for (const dim of sourceMetadata?.dimensions ?? []) {
    const overrideVal = parseNumericDimensionText(dim?.textOverride);
    const measured = Number(dim?.measurement);
    if (overrideVal !== null && Number.isFinite(measured) && measured > 0) {
      const diffMm = Math.abs(overrideVal - measured);
      if (diffMm > budget.maxDimOverrideMismatchMm) {
        reviewQueue.push({
          reviewId: `dim_override_${reviewQueue.length + 1}`,
          kind: 'dimension_override_contradiction',
          elementRef: dim.handle ?? null,
          severity: 'review_required',
          detail: `Dimension override "${dim.textOverride}" contradicts measured CAD length ${round3(measured)} mm by ${round3(diffMm)} mm (> ${budget.maxDimOverrideMismatchMm} mm).`,
          evidence: { handle: dim.handle ?? null, layer: dim.layer ?? null, textOverride: dim.textOverride, measuredMm: round3(measured), diffMm: round3(diffMm) },
        });
      }
    }
  }

  // 3. Ingest walls
  const walls = Array.isArray(solved.walls) ? solved.walls : [];
  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    const irId = w.opId || w.id || `wall_${i + 1}`;
    const start = { xMm: Number(w.x1 ?? w.start?.xMm), yMm: Number(w.y1 ?? w.start?.yMm) };
    const end = { xMm: Number(w.x2 ?? w.end?.xMm), yMm: Number(w.y2 ?? w.end?.yMm) };
    allPoints.push(start, end);
    const thicknessMm = Number(w.thicknessMm ?? 200);
    const finite = isFinitePoint(start) && isFinitePoint(end) && Number.isFinite(thicknessMm) && thicknessMm > 0;
    const lenMm = finite ? segLength(start.xMm, start.yMm, end.xMm, end.yMm) : NaN;
    const reasons = [];
    let confidence = 0.95;
    let uncertaintyMm = 1.0;

    if (!finite) {
      confidence = 0;
      reasons.push('non_finite_geometry');
    } else if (lenMm < budget.minSegmentLengthMm) {
      confidence = 0.1;
      reasons.push('degenerate_short_wall');
    } else {
      if (w.paired === false || w.centerlineFallback === true) {
        confidence = Math.min(confidence, 0.72);
        uncertaintyMm = Math.max(uncertaintyMm, 15);
        reasons.push('single_line_inferred_thickness');
      }
      if (suspiciousWallIds.has(irId)) {
        confidence = Math.min(confidence, 0.55);
        uncertaintyMm = Math.max(uncertaintyMm, budget.maxCornerGapMm);
        reasons.push('suspicious_corner_gap');
      }
      if (Number.isFinite(w.offAxisFixDeg) && Math.abs(w.offAxisFixDeg) > budget.maxOffAxisFixDegrees) {
        confidence = Math.min(confidence, 0.65);
        reasons.push('excessive_off_axis_snap');
      }
    }

    const status = !finite ? 'blocked' : (confidence >= budget.minConfidence && reasons.length === 0 ? 'accepted' : 'review_required');
    const el = {
      irId,
      category: w.curtain ? 'curtain_wall' : 'wall',
      geometry: {
        start: { xMm: round3(start.xMm), yMm: round3(start.yMm) },
        end: { xMm: round3(end.xMm), yMm: round3(end.yMm) },
        lengthMm: round3(lenMm),
        thicknessMm: round3(thicknessMm),
        structural: Boolean(w.structural),
      },
      lineage: makeLineage(sourceMetadata, w.handles ?? (w.handle ? [w.handle] : []), w.layers ?? (w.layer ? [w.layer] : []), w.blockPath),
      confidence: round3(confidence),
      uncertaintyMm: round3(uncertaintyMm),
      status,
      reasons,
    };
    elements.push(el);
    if (status === 'review_required') {
      reviewQueue.push({
        reviewId: `el_${irId}`,
        kind: 'low_confidence_element',
        elementRef: irId,
        severity: 'review_required',
        detail: `Wall ${irId} confidence ${el.confidence} < ${budget.minConfidence} (${reasons.join(', ')})`,
        evidence: { irId, confidence: el.confidence, reasons },
      });
    } else if (status === 'blocked') {
      blockedReasons.push({ code: 'non_finite_element_geometry', elementRef: irId, reasons });
    }
  }

  // 4. Ingest columns
  const columns = Array.isArray(solved.columns) ? solved.columns : [];
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i];
    const irId = c.opId || c.id || `col_${i + 1}`;
    const center = { xMm: Number(c.cx ?? c.xMm), yMm: Number(c.cy ?? c.yMm) };
    allPoints.push(center);
    const widthMm = Number(c.widthMm ?? (c.halfX ? c.halfX * 2 : NaN));
    const depthMm = Number(c.depthMm ?? (c.halfY ? c.halfY * 2 : NaN));
    const finite = isFinitePoint(center) && Number.isFinite(widthMm) && widthMm > 0 && Number.isFinite(depthMm) && depthMm > 0;
    const reasons = [];
    let confidence = finite ? 0.94 : 0;
    if (!finite) reasons.push('non_finite_geometry');
    else if (widthMm < 50 || depthMm < 50) { confidence = 0.3; reasons.push('degenerate_column_section'); }
    const status = !finite ? 'blocked' : (confidence >= budget.minConfidence ? 'accepted' : 'review_required');
    elements.push({
      irId,
      category: 'column',
      geometry: {
        center: { xMm: round3(center.xMm), yMm: round3(center.yMm) },
        widthMm: round3(widthMm),
        depthMm: round3(depthMm),
        rotationDeg: round3(Number(c.rotationDeg ?? 0)),
      },
      lineage: makeLineage(sourceMetadata, c.handles ?? (c.handle ? [c.handle] : []), c.layers ?? (c.layer ? [c.layer] : []), c.blockPath),
      confidence: round3(confidence),
      uncertaintyMm: 1.0,
      status,
      reasons,
    });
    if (status === 'review_required') {
      reviewQueue.push({ reviewId: `el_${irId}`, kind: 'low_confidence_element', elementRef: irId, severity: 'review_required', detail: `Column ${irId} flagged (${reasons.join(', ')})`, evidence: { irId, reasons } });
    } else if (status === 'blocked') {
      blockedReasons.push({ code: 'non_finite_element_geometry', elementRef: irId, reasons });
    }
  }

  // 5. Ingest openings (bound + unbound)
  const openings = Array.isArray(solved.openings) ? solved.openings : [];
  for (let i = 0; i < openings.length; i++) {
    const o = openings[i];
    const irId = o.opId || o.id || `opening_${i + 1}`;
    const pt = { xMm: Number(o.xMm), yMm: Number(o.yMm) };
    allPoints.push(pt);
    const widthMm = Number(o.widthMm);
    const finite = isFinitePoint(pt) && Number.isFinite(widthMm) && widthMm > 0;
    const reasons = [];
    let confidence = finite ? 0.9 : 0;
    if (!finite) reasons.push('non_finite_geometry');
    if (!o.hostWallId && !o.standalone) { confidence = Math.min(confidence, 0.4); reasons.push('unbound_opening_host'); }
    if (o.ambiguousSpecialtyTags) { confidence = Math.min(confidence, 0.45); reasons.push('ambiguous_opening_tag'); }
    const status = !finite ? 'blocked' : (confidence >= budget.minConfidence && reasons.length === 0 ? 'accepted' : 'review_required');
    elements.push({
      irId,
      category: o.kind === 'window' ? 'window' : 'door',
      geometry: {
        center: { xMm: round3(pt.xMm), yMm: round3(pt.yMm) },
        widthMm: round3(widthMm),
        heightMm: Number.isFinite(o.heightMm) ? round3(o.heightMm) : null,
        sillHeightMm: Number.isFinite(o.sillHeightMm) ? round3(o.sillHeightMm) : 0,
        hostWallId: o.hostWallId ?? null,
        tagCode: o.tagCode ?? null,
      },
      lineage: makeLineage(sourceMetadata, o.handles ?? (o.handle ? [o.handle] : []), o.layers ?? (o.layer ? [o.layer] : []), o.blockPath),
      confidence: round3(confidence),
      uncertaintyMm: Number.isFinite(o.hostShiftMm) ? round3(Math.abs(o.hostShiftMm)) : 2.0,
      status,
      reasons,
    });
    if (status === 'review_required') {
      reviewQueue.push({ reviewId: `el_${irId}`, kind: 'opening_review_required', elementRef: irId, severity: 'review_required', detail: `Opening ${irId} requires review (${reasons.join(', ')})`, evidence: { irId, reasons } });
    } else if (status === 'blocked') {
      blockedReasons.push({ code: 'non_finite_element_geometry', elementRef: irId, reasons });
    }
  }

  for (const uo of solved.unboundOpenings ?? []) {
    reviewQueue.push({
      reviewId: `unbound_opening_${reviewQueue.length + 1}`,
      kind: 'unbound_opening',
      elementRef: uo?.opId ?? uo?.tagCode ?? null,
      severity: 'review_required',
      detail: `Opening at (${uo?.xMm ?? '?'}, ${uo?.yMm ?? '?'}) could not bind to any solved wall.`,
      evidence: uo,
    });
  }

  // 6. Ingest floors / slabs (with self-intersection & degenerate area guard)
  const floors = Array.isArray(solved.floors) ? solved.floors : [];
  for (let i = 0; i < floors.length; i++) {
    const fl = floors[i];
    const irId = fl.opId || fl.id || `floor_${i + 1}`;
    const boundary = Array.isArray(fl.boundary) ? fl.boundary : [];
    for (const p of boundary) allPoints.push(p);
    const finite = boundary.length >= 3 && boundary.every(isFinitePoint);
    const areaMm2 = finite ? Math.abs(polygonSignedAreaMm2(boundary)) : NaN;
    const selfIntersects = finite && isPolygonSelfIntersecting(boundary);
    const reasons = [];
    let confidence = finite ? 0.92 : 0;
    if (!finite) reasons.push('non_finite_or_open_boundary');
    else {
      if (selfIntersects) { confidence = 0.0; reasons.push('self_intersecting_polygon'); }
      if (!(areaMm2 > 1e4)) { confidence = Math.min(confidence, 0.2); reasons.push('degenerate_polygon_area'); }
    }
    const status = (!finite || selfIntersects) ? 'blocked' : (confidence >= budget.minConfidence ? 'accepted' : 'review_required');
    elements.push({
      irId,
      category: 'floor',
      geometry: {
        boundary: boundary.map(p => ({ xMm: round3(p.xMm), yMm: round3(p.yMm) })),
        areaSqM: Number.isFinite(areaMm2) ? round3(areaMm2 / 1e6) : NaN,
      },
      lineage: makeLineage(sourceMetadata, fl.handles ?? [], fl.layers ?? (fl.layer ? [fl.layer] : []), fl.blockPath),
      confidence: round3(confidence),
      uncertaintyMm: 2.0,
      status,
      reasons,
    });
    if (status === 'blocked') {
      blockedReasons.push({ code: selfIntersects ? 'self_intersecting_floor_boundary' : 'invalid_floor_boundary', elementRef: irId, reasons });
    } else if (status === 'review_required') {
      reviewQueue.push({ reviewId: `el_${irId}`, kind: 'floor_review_required', elementRef: irId, severity: 'review_required', detail: `Floor ${irId} flagged (${reasons.join(', ')})`, evidence: { irId, reasons } });
    }
  }

  // 7. Coordinate frame & Revit 16 km large-coordinate guard
  const bounds = collectBounds(allPoints);
  if (bounds.hasNonFinite) {
    blockedReasons.push({
      code: 'non_finite_coordinates',
      severity: 'blocked',
      message: 'Non-finite (NaN/Infinity) coordinates detected in CAD geometry.',
    });
  }
  const hasExplicitDatumShift = Boolean(sourceMetadata?.calibration?.originShiftApplied);
  if (!bounds.empty && bounds.maxRadiusMm > budget.maxCoordFromOriginMm && !hasExplicitDatumShift) {
    blockedReasons.push({
      code: 'large_coordinate_exceeds_revit_limit',
      severity: 'blocked',
      maxRadiusMm: bounds.maxRadiusMm,
      limitMm: budget.maxCoordFromOriginMm,
      message: `CAD geometry extends to ${round3(bounds.maxRadiusMm / 1000)} m from origin (exceeds Revit safe radius ${budget.maxCoordFromOriginMm / 1000} m). Apply explicit Survey/PBP datum shift before Revit emission.`,
    });
  }

  const acceptedCount = elements.filter(e => e.status === 'accepted').length;
  const reviewCount = elements.filter(e => e.status === 'review_required').length;
  const blockedCount = elements.filter(e => e.status === 'blocked').length;

  return {
    schemaVersion: CAD_TOPOLOGY_IR_SCHEMA_VERSION,
    coordinateFrame: {
      unit: 'mm',
      bounds,
      datumShiftApplied: hasExplicitDatumShift,
    },
    errorBudget: budget,
    summary: {
      totalElements: elements.length,
      acceptedCount,
      reviewRequiredElementCount: reviewCount,
      blockedElementCount: blockedCount,
      reviewQueueCount: reviewQueue.length,
      blockedReasonCount: blockedReasons.length,
      readyForAutoEmission: blockedReasons.length === 0 && reviewCount === 0,
    },
    elements,
    reviewQueue,
    blockedReasons,
  };
}

export function validateCadTopologyIR(ir) {
  const errors = [];
  if (!ir || typeof ir !== 'object') return { ok: false, errors: ['IR must be an object.'] };
  if (ir.schemaVersion !== CAD_TOPOLOGY_IR_SCHEMA_VERSION) errors.push(`Unsupported IR schemaVersion: ${ir.schemaVersion}`);
  if (!Array.isArray(ir.elements)) errors.push('IR.elements must be an array.');
  if (!Array.isArray(ir.reviewQueue)) errors.push('IR.reviewQueue must be an array.');
  if (!Array.isArray(ir.blockedReasons)) errors.push('IR.blockedReasons must be an array.');
  const seenIds = new Set();
  for (const el of ir.elements ?? []) {
    if (!el?.irId || typeof el.irId !== 'string') errors.push('Element missing string irId.');
    else if (seenIds.has(el.irId)) errors.push(`Duplicate irId: ${el.irId}`);
    else seenIds.add(el.irId);
    if (typeof el.confidence !== 'number' || !Number.isFinite(el.confidence) || el.confidence < 0 || el.confidence > 1) {
      errors.push(`Element ${el?.irId}: invalid confidence ${el?.confidence}`);
    }
    if (!el.lineage || !Array.isArray(el.lineage.entityHandles) || !Array.isArray(el.lineage.layers)) {
      errors.push(`Element ${el?.irId}: missing structured lineage.`);
    }
    if (el.status === 'accepted' && el.category === 'wall') {
      if (!isFinitePoint(el.geometry?.start) || !isFinitePoint(el.geometry?.end)) {
        errors.push(`Accepted wall ${el.irId} contains non-finite coordinates.`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Compute quantitative geometric invariance / ground-truth comparison metrics between two IRs.
 * Used for metamorphic rigid-transform tests and holdout benchmark evaluation.
 */
export function compareCadTopologyIRs(referenceIr, candidateIr, { scale = 1, positionToleranceMm = 2.0 } = {}) {
  const refWalls = (referenceIr.elements || []).filter(e => e.category === 'wall' && e.status === 'accepted');
  const candWalls = (candidateIr.elements || []).filter(e => e.category === 'wall' && e.status === 'accepted');

  const refTotalLen = refWalls.reduce((s, w) => s + (w.geometry.lengthMm || 0), 0) * scale;
  const candTotalLen = candWalls.reduce((s, w) => s + (w.geometry.lengthMm || 0), 0);
  const lengthRelErr = refTotalLen > 0 ? Math.abs(candTotalLen - refTotalLen) / refTotalLen : (candTotalLen === 0 ? 0 : 1);

  const refFloors = (referenceIr.elements || []).filter(e => e.category === 'floor' && e.status === 'accepted');
  const candFloors = (candidateIr.elements || []).filter(e => e.category === 'floor' && e.status === 'accepted');
  const refArea = refFloors.reduce((s, f) => s + (f.geometry.areaSqM || 0), 0) * scale * scale;
  const candArea = candFloors.reduce((s, f) => s + (f.geometry.areaSqM || 0), 0);
  const areaRelErr = refArea > 0 ? Math.abs(candArea - refArea) / refArea : (candArea === 0 ? 0 : 1);

  // Sorted wall length distribution Hausdorff deviation (rigid-transform invariant!)
  const refLens = refWalls.map(w => w.geometry.lengthMm * scale).sort((a, b) => a - b);
  const candLens = candWalls.map(w => w.geometry.lengthMm).sort((a, b) => a - b);
  let maxLengthDiffMm = 0;
  let matchedCount = 0;
  const used = new Set();
  for (const rl of refLens) {
    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let j = 0; j < candLens.length; j++) {
      if (used.has(j)) continue;
      const d = Math.abs(candLens[j] - rl);
      if (d < bestDiff) { bestDiff = d; bestIdx = j; }
    }
    if (bestIdx >= 0 && bestDiff <= positionToleranceMm) {
      used.add(bestIdx);
      matchedCount++;
      if (bestDiff > maxLengthDiffMm) maxLengthDiffMm = bestDiff;
    } else if (bestIdx >= 0) {
      if (bestDiff > maxLengthDiffMm) maxLengthDiffMm = bestDiff;
    }
  }

  const precision = candLens.length > 0 ? matchedCount / candLens.length : (refLens.length === 0 ? 1 : 0);
  const recall = refLens.length > 0 ? matchedCount / refLens.length : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    wallCountRef: refWalls.length,
    wallCountCandidate: candWalls.length,
    columnCountRef: (referenceIr.elements || []).filter(e => e.category === 'column' && e.status === 'accepted').length,
    columnCountCandidate: (candidateIr.elements || []).filter(e => e.category === 'column' && e.status === 'accepted').length,
    precision: round3(precision),
    recall: round3(recall),
    f1: round3(f1),
    maxLengthDiffMm: round3(maxLengthDiffMm),
    totalLengthRelError: round3(lengthRelErr),
    totalFloorAreaRelError: round3(areaRelErr),
  };
}
