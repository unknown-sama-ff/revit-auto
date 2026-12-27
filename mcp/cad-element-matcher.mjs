const round1 = n => Math.round(n * 10) / 10;

function parseTypeSection(typeName = '', allowRotation = false) {
  const s = String(typeName).normalize('NFKC');
  const m = /(?:^|[^\d])(\d{2,4})\s*[xX×*]\s*(\d{2,4})(?:\s*mm)?(?:[^\d]|$)/.exec(s);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  if (a < 100 || a > 3000 || b < 100 || b > 4000) return null;
  return allowRotation ? { widthMm: Math.min(a, b), depthMm: Math.max(a, b) } : { widthMm:a, depthMm:b };
}

function median(vals) {
  if (!vals.length) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function orientationOf(dx, dy) {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !(dx > 0 || dy > 0)) return null;
  if (dx >= dy * 2) return 'H';
  if (dy >= dx * 2) return 'V';
  return 'D';
}

// The BOQ has axis-aligned boxes. With native axis evidence, opposite
// diagonals are distinguishable and reversed start/end order is immaterial.
function axisAngle(axis) {
  if (!Array.isArray(axis) || axis.length !== 4 || !axis.every(Number.isFinite)) return null;
  const dx = axis[2] - axis[0], dy = axis[3] - axis[1];
  return Math.hypot(dx, dy) > 1 ? Math.atan2(dy, dx) : null;
}

function bearingDifference(c, r) {
  return c.axis != null && r.axis != null
    ? Math.acos(Math.min(1, Math.abs(Math.cos(c.axis - r.axis))))
    : Math.abs(c.angle - r.angle);
}

function compatibleDirection(c, r) {
  if (c.axis != null && r.axis != null) return bearingDifference(c, r) <= Math.atan(0.5);
  if (!c.ori || !r.ori || c.ori === r.ori) return true;
  if (c.ori !== 'D' && r.ori !== 'D') return false;
  return Math.abs(c.angle - r.angle) <= Math.atan(0.5);
}

// Use the same span guard in the histogram, both refinements and final
// pairing. For a diagonal, a box side is not the axial length.
function spanConflict(c, r) {
  return c.ori && c.ori !== 'D' && c.ori === r.ori && c.spanMm > 0 && r.spanMm > 0 &&
    Math.abs(r.spanMm - c.spanMm) > 2500;
}

function isNearlyAligned(across, span) {
  return span > 0 && Math.abs(across) <= Math.min(5, span * 0.005);
}

function buildSpatialGrid(pts, cellSize) {
  const inv = 1 / Math.max(1, cellSize);
  const cells = new Map();
  for (let i = 0; i < pts.length; i++) {
    const gx = Math.floor(pts[i].x * inv);
    const gy = Math.floor(pts[i].y * inv);
    const key = `${gx},${gy}`;
    let bucket = cells.get(key);
    if (!bucket) { bucket = []; cells.set(key, bucket); }
    bucket.push(i);
  }
  return { cells, inv };
}

function querySpatialGrid(grid, x, y, visit) {
  const gx = Math.floor(x * grid.inv);
  const gy = Math.floor(y * grid.inv);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const bucket = grid.cells.get(`${gx + dx},${gy + dy}`);
      if (!bucket) continue;
      for (let k = 0; k < bucket.length; k++) visit(bucket[k]);
    }
  }
}

function beamPositionIssue(c, r, cx, cy) {
  // Only use plan extents on straight axis-aligned CAD beams (allowing tiny CAD drafting jitter <= 5 mm and 0.5% slope).
  // Inclined bounding boxes can include empty space at the ends.
  if (!r.orientation || r.orientation === 'D') return null;
  const horizontal = r.orientation === 'H';
  const across = horizontal ? c.dy : c.dx;
  const span = Math.abs(horizontal ? c.dx : c.dy);
  if (!isNearlyAligned(across, span)) return null;
  const transverseMm = Math.abs(horizontal ? r.y - cy : r.x - cx);
  const breadth = horizontal ? r.dy : r.dx;
  if (breadth > 0 && c.widthMm > 0 && transverseMm >= (breadth + c.widthMm) / 2) {
    return { reason: 'transverse_separation', transverseMm: round1(transverseMm) };
  }
  const longitudinalMm = Math.abs(horizontal ? r.x - cx : r.y - cy);
  if (longitudinalMm >= (span + r.spanMm) / 2) return { reason: 'disjoint_spans' };
  return null;
}

// One drawn span may cover several modeled pieces or vice versa. This is
// evidence for review only. Never turn box coverage into a second assignment.
function projectedCoverage(c, cx, cy, rows) {
  const dxAbs = Math.abs(c.dx ?? 0), dyAbs = Math.abs(c.dy ?? 0);
  const horizontal = isNearlyAligned(dyAbs, dxAbs);
  const vertical = !horizontal && isNearlyAligned(dxAbs, dyAbs);
  if (!horizontal && !vertical) return null;
  const span = horizontal ? dxAbs : dyAbs;
  const half = span / 2;
  const intervals = [];
  for (const r of rows) {
    if (r.orientation !== (horizontal ? 'H' : 'V')) continue;
    const offset = Math.abs(horizontal ? r.y - cy : r.x - cx);
    if (offset >= (horizontal ? r.dy : r.dx) / 2) continue;
    const center = horizontal ? r.x - cx : r.y - cy;
    const start = Math.max(-half, center - r.spanMm / 2);
    const end = Math.min(half, center + r.spanMm / 2);
    if (end > start) intervals.push({ start, end, elementId: r.elementId });
  }
  intervals.sort((a, b) => a.start - b.start);
  let length = 0, last = -half;
  for (const { start, end } of intervals) {
    length += Math.max(0, end - Math.max(start, last));
    last = Math.max(last, end);
  }
  return {
    status: !intervals.length ? 'none' : length >= span - 0.001 ? 'full' : 'partial',
    coveragePct: round1(length / span * 100),
    elementIds: intervals.map(r => r.elementId)
  };
}

function cadEvidence(c, cal) {
  return {
    sourceIndex: c.sourceIndex,
    registeredAxisMm: axisAngle(c.axisMm) === null ? undefined :
      c.axisMm.map((value,i) => round1(value + (i % 2 ? cal.offsetYMm : cal.offsetXMm))),
    topOffsetMm: c.topOffsetMm,
    absoluteTopElevationMm: c.absoluteTopElevationMm,
    elevationIssue: c.elevationIssue,
    calloutProjection: c.calloutProjection,
    cadCoordsMm: `${round1(c.centerXMm)}, ${round1(c.centerYMm)}`,
    registeredCoordsMm: `${round1(c.centerXMm + cal.offsetXMm)}, ${round1(c.centerYMm + cal.offsetYMm)}`,
    cadSection: c.widthMm && c.depthMm ? `${c.widthMm}×${c.depthMm}` : '—',
    explicitSection: c.explicitSection ?? true,
    sectionEvidenceSource: c.sectionEvidenceSource ?? (c.explicitSection === false ? 'default_section' : 'unspecified'),
    calloutPointMm: c.calloutPointMm,
    edgeHandles: c.edgeHandles,
    calloutHandle: c.calloutHandle,
    calloutRotationDeg: c.calloutRotationDeg,
    propagationGapMm: c.propagationGapMm,
    sectionCandidates: c.sectionCandidates,
    spanMm: c.spanMm ?? null
  };
}

function calibrateFloorOffset(cadPts, revitPts, { refineTolMm = 2000, binMm = 500, requireOrientation = false, uniquePeak = false } = {}) {
  if (!cadPts.length || !revitPts.length) return null;

  // Primary: 2D pairwise offset histogram voting (immune to bbox setbacks & missing edge elements)
  // When orientation matching is required, an H vector (>= 2:1) and V vector (>= 1:2) are always >= 36.87 deg apart (> atan(0.5) = 26.57 deg),
  // so partitioning revitPts by orientation eliminates impossible pairs with identical output.
  const revitForH = requireOrientation ? revitPts.filter(r => r.ori !== 'V') : revitPts;
  const revitForV = requireOrientation ? revitPts.filter(r => r.ori !== 'H') : revitPts;
  let ox = null;
  let oy = null;
  let method = 'bbox_seed';
  const bins = new Map();
  for (const c of cadPts) {
    const candidates = requireOrientation ? (c.ori === 'H' ? revitForH : c.ori === 'V' ? revitForV : revitPts) : revitPts;
    for (const r of candidates) {
      if (requireOrientation && (!compatibleDirection(c, r) || spanConflict(c, r))) continue;
      const dx = r.x - c.x;
      const dy = r.y - c.y;
      const bx = Math.round(dx / binMm);
      const by = Math.round(dy / binMm);
      const key = `${bx},${by}`;
      let entry = bins.get(key);
      if (!entry) { entry = { bx, by, count: 0, sumX: 0, sumY: 0 }; bins.set(key, entry); }
      entry.count++;
      entry.sumX += dx;
      entry.sumY += dy;
    }
  }

  let bestBin = null;
  let bestClusterScore = 0;
  for (const entry of bins.values()) {
    // Score each bin together with immediate 3x3 neighbors so peaks split on bin edges win cleanly
    let score = 0;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const nb = bins.get(`${entry.bx + dx},${entry.by + dy}`);
        if (nb) score += nb.count;
      }
    }
    if (uniquePeak) entry.clusterScore = score;
    if (score > bestClusterScore || (score === bestClusterScore && bestBin && entry.count > bestBin.count)) {
      bestClusterScore = score;
      bestBin = entry;
    }
  }

  if (uniquePeak && bestBin) {
    for (const b of bins.values()) {
      if (b.clusterScore === bestClusterScore && (Math.abs(b.bx-bestBin.bx)>2 || Math.abs(b.by-bestBin.by)>2)) return null;
    }
  }
  if (bestBin && bestClusterScore >= Math.min(2, cadPts.length, revitPts.length)) {
    const dxs = [];
    const dys = [];
    const cx0 = bestBin.sumX / bestBin.count;
    const cy0 = bestBin.sumY / bestBin.count;
    const winMm = binMm * 1.5;
    const winGrid = buildSpatialGrid(revitPts, winMm);
    for (const c of cadPts) {
      querySpatialGrid(winGrid, c.x + cx0, c.y + cy0, ri => {
        const r = revitPts[ri];
        if (requireOrientation && (!compatibleDirection(c, r) || spanConflict(c, r))) return;
        const dx = r.x - c.x;
        const dy = r.y - c.y;
        if (Math.abs(dx - cx0) <= winMm && Math.abs(dy - cy0) <= winMm) {
          dxs.push(dx);
          dys.push(dy);
        }
      });
    }
    if (dxs.length) {
      ox = median(dxs);
      oy = median(dys);
      method = 'histogram_2d';
    }
  }

  if (ox === null || oy === null) {
    const cMinX = Math.min(...cadPts.map(p => p.x)), cMinY = Math.min(...cadPts.map(p => p.y));
    const rMinX = Math.min(...revitPts.map(p => p.x)), rMinY = Math.min(...revitPts.map(p => p.y));
    ox = rMinX - cMinX;
    oy = rMinY - cMinY;
    refineTolMm = Math.max(refineTolMm, 3000);
  }

  // Two-pass median nearest-neighbor refinement (orientation-aware, spatial-grid accelerated)
  const refineGrid = buildSpatialGrid(revitPts, refineTolMm);
  for (let pass = 0; pass < 2; pass++) {
    const dxs = [], dys = [];
    for (const c of cadPts) {
      const cx = c.x + ox, cy = c.y + oy;
      let best = null, bestD = refineTolMm, bestIdx = Infinity;
      querySpatialGrid(refineGrid, cx, cy, ri => {
        const r = revitPts[ri];
        if (requireOrientation && (!compatibleDirection(c, r) || spanConflict(c, r))) return;
        const d = Math.hypot(r.x - cx, r.y - cy);
        if (d < bestD || (d === bestD && ri < bestIdx)) { bestD = d; best = r; bestIdx = ri; }
      });
      if (best) {
        dxs.push(best.x - c.x);
        dys.push(best.y - c.y);
      }
    }
    if (dxs.length >= Math.min(3, cadPts.length)) {
      ox = median(dxs);
      oy = median(dys);
    }
  }
  return { offsetXMm: round1(ox), offsetYMm: round1(oy), method };
}

function sampleAcrossFloors(items, limit = 120) {
  if (items.length <= limit) return items;
  const byFloor = new Map();
  for (const it of items) {
    const k = it.floorKey ?? 'UNKNOWN';
    if (!byFloor.has(k)) byFloor.set(k, []);
    byFloor.get(k).push(it);
  }
  const queues = [...byFloor.values()];
  const out = [];
  let idx = 0;
  while (out.length < limit) {
    let added = false;
    for (const q of queues) {
      if (idx < q.length) {
        out.push(q[idx]);
        added = true;
        if (out.length >= limit) break;
      }
    }
    if (!added) break;
    idx++;
  }
  return out;
}

function matchByFloor({ cadItems, expectedCount, itemsTruncated, revitItems, normalizeFloor, blockedFloors, nativeAxes, kind, distTolMm, requireOrientation = false }) {
  const cadByFloor = new Map();
  const revitByFloor = new Map();
  for (const c of cadItems) {
    if (!c.floorKey || !Number.isFinite(c.centerXMm) || !Number.isFinite(c.centerYMm)) continue;
    if (!cadByFloor.has(c.floorKey)) cadByFloor.set(c.floorKey, []);
    cadByFloor.get(c.floorKey).push(c);
  }
  for (const r of revitItems) {
    const fk = normalizeFloor(r.level);
    const bb = r.boundsMm;
    if (!fk || !bb || !Number.isFinite(bb.centerXMm) || !Number.isFinite(bb.centerYMm)) continue;
    if (!revitByFloor.has(fk)) revitByFloor.set(fk, []);
    const dx = Math.abs((bb.maxXMm ?? bb.centerXMm) - (bb.minXMm ?? bb.centerXMm));
    const dy = Math.abs((bb.maxYMm ?? bb.centerYMm) - (bb.minYMm ?? bb.centerYMm));
    revitByFloor.get(fk).push({
      elementId: r.elementId,
      level: r.level,
      floorKey: fk,
      typeName: r.typeName ?? '',
      section: parseTypeSection(r.typeName, kind === 'column'),
      x: bb.centerXMm,
      y: bb.centerYMm,
      dx, dy,
      spanMm: Math.max(dx, dy),
      orientation: orientationOf(dx, dy),
      volumeM3: Number(r.volumeM3 ?? 0)
    });
  }

  const registrations = [];
  const missingInModel = [];
  const extraInModel = [];
  const sectionMismatches = [];
  const inferredMismatches = [];
  const matchedPairs = [];
  const sectionCounts = { match: 0, mismatch: 0, inferred_match: 0, inferred_mismatch: 0, conflict: 0, fallback: 0, unknown: 0 };
  const sectionMismatchByFloor = {};
  const missingByFloor = {};
  const extraByFloor = {};
  const patternMap = new Map();
  const ambiguousPairs = [];
  const unregisteredFloors = [];
  let matchedCount = 0;
  let totalCad = 0;
  let totalRevit = 0;

  const floors = [...new Set([...cadByFloor.keys(), ...revitByFloor.keys()])].sort();
  for (const fk of floors) {
    const cList = cadByFloor.get(fk) ?? [];
    const rList = revitByFloor.get(fk) ?? [];
    totalCad += cList.length;
    totalRevit += rList.length;
    if (!cList.length || !rList.length || blockedFloors.has(fk)) {
      unregisteredFloors.push({ floorKey: fk, cadCount: cList.length, revitCount: rList.length,
        ...(blockedFloors.has(fk) ? { reason: 'multiple_levels' } : {}) });
      continue;
    }

    const cadPts = cList.map(c => ({
      x: c.centerXMm,
      y: c.centerYMm,
      ori: requireOrientation ? orientationOf(c.dx, c.dy) : null,
      axis: requireOrientation ? axisAngle(c.axisMm) : null,
      angle: Math.atan2(c.dy, c.dx),
      spanMm: c.spanMm ?? Math.max(c.dx ?? 0, c.dy ?? 0)
    }));
    const revitPts = rList.map(r => ({
      x: r.x, y: r.y, ori: r.orientation, spanMm: r.spanMm, angle: Math.atan2(r.dy, r.dx),
      axis: nativeAxes?.get(r.elementId)
    }));
    const cal = calibrateFloorOffset(cadPts, revitPts, { requireOrientation });
    if (!cal) continue;

    // Build candidate pairs via 2D spatial grid (cellSize = distTolMm), then sort deterministically by distance
    const rGrid = buildSpatialGrid(rList, distTolMm);
    const pairs = [];
    for (let ci = 0; ci < cList.length; ci++) {
      const c = cList[ci];
      const cx = c.centerXMm + cal.offsetXMm;
      const cy = c.centerYMm + cal.offsetYMm;
      querySpatialGrid(rGrid, cx, cy, ri => {
        const r = rList[ri];
        const d = Math.hypot(r.x - cx, r.y - cy);
        if (d > distTolMm) return;
        let issue = null;
        if (requireOrientation) {
          if (!compatibleDirection(cadPts[ci], revitPts[ri])) {
            if (cadPts[ci].ori !== 'D' && r.orientation !== 'D') return;
            issue = { reason: 'direction_conflict', angleDiffDeg: round1(bearingDifference(cadPts[ci], revitPts[ri]) * 180 / Math.PI) };
          } else if (spanConflict(cadPts[ci], revitPts[ri])) {
            issue = { reason: 'span_conflict', modelSpanMm: round1(r.spanMm) };
          } else {
            issue = beamPositionIssue(c, r, cx, cy);
          }
        }
        pairs.push({ ci, ri, d, issue });
      });
    }
    pairs.sort((a, b) => a.d - b.d || a.ci - b.ci || a.ri - b.ri);

    const usedC = new Set();
    const usedR = new Set();
    const residuals = [];
    const deferred = [];
    for (const p of pairs) {
      if (usedC.has(p.ci) || usedR.has(p.ri)) continue;
      if (p.issue) {
        deferred.push(p);
        continue;
      }

      const c = cList[p.ci];
      const r = rList[p.ri];
      const inferred = c.sectionEvidenceSource === 'collinear_span_propagation' || c.sectionEvidenceSource === 'shared_callout';
      let sectionStatus = 'unknown';
      if (c.sectionEvidenceSource === 'conflicting_span_callouts') {
        sectionStatus = 'conflict';
      } else if (!inferred && (c.explicitSection === false || c.sectionEvidenceSource === 'default_section')) {
        sectionStatus = 'fallback';
      } else if (c.widthMm && c.depthMm && r.section) {
        const cw = kind === 'beam' ? c.widthMm : Math.min(c.widthMm, c.depthMm);
        const cd = kind === 'beam' ? c.depthMm : Math.max(c.widthMm, c.depthMm);
        const rw = r.section.widthMm, rd = r.section.depthMm;
        const matchesPrimary = Math.abs(cw - rw) <= 25 && Math.abs(cd - rd) <= 25;
        const matchesAlternate = kind === 'column' && !matchesPrimary && Array.isArray(c.alternateSections) && c.alternateSections.some(s => {
          const aw = Math.min(s.widthMm, s.depthMm), ad = Math.max(s.widthMm, s.depthMm);
          return Math.abs(aw - rw) <= 25 && Math.abs(ad - rd) <= 25;
        });
        if (matchesPrimary || matchesAlternate) {
          sectionStatus = inferred ? 'inferred_match' : 'match';
        } else {
          // Guard against forced pairing of distant parallel beams with starkly different widths (e.g. >800mm offset & >=150mm width diff)
          if (kind === 'beam' && p.d > 800 && Math.abs(cw - rw) >= 150) {
            deferred.push({ ...p, issue: { reason: 'distant_width_conflict' } });
            continue;
          }
          sectionStatus = inferred ? 'inferred_mismatch' : 'mismatch';
        }
      }
      const pair = {
        kind, floorKey: fk, elementId: r.elementId, ...cadEvidence(c, cal),
        coordsMm: `${round1(r.x)}, ${round1(r.y)}`,
        revitSection: r.section ? `${r.section.widthMm}×${r.section.depthMm}` : null,
        revitType: r.typeName, distMm: round1(p.d), sectionStatus
      };
      sectionCounts[sectionStatus]++;
      matchedPairs.push(pair);
      if (sectionStatus === 'inferred_mismatch') inferredMismatches.push(pair);
      if (sectionStatus === 'mismatch') {
        const { cadSection, revitSection } = pair;
        const patKey = `${cadSection}→${revitSection}`;
        const curPat = patternMap.get(patKey) ?? { pattern: patKey, cadSection, revitSection, count: 0 };
        curPat.count++;
        patternMap.set(patKey, curPat);
        sectionMismatchByFloor[fk] = (sectionMismatchByFloor[fk] ?? 0) + 1;
        sectionMismatches.push(pair);
      }
      usedC.add(p.ci);
      usedR.add(p.ri);
      residuals.push(p.d);
      matchedCount++;
    }

    // Give valid matches priority. Pending pairs contribute no residual or match credit.
    const pendingC = new Set();
    const pendingR = new Set();
    for (const { ci, ri, d, issue } of deferred) {
      if (usedC.has(ci) || usedR.has(ri) || pendingC.has(ci) || pendingR.has(ri)) continue;
      pendingC.add(ci);
      pendingR.add(ri);
      const c = cList[ci], r = rList[ri];
      ambiguousPairs.push({
        floorKey: fk, elementId: r.elementId, distMm: round1(d), ...issue,
        ...cadEvidence(c, cal),
        modelCoordsMm: `${round1(r.x)}, ${round1(r.y)}`,
        coordsMm: `${round1(c.centerXMm + cal.offsetXMm)}, ${round1(c.centerYMm + cal.offsetYMm)}`,
        revitType: r.typeName
      });
    }

    for (let ci = 0; ci < cList.length; ci++) {
      if (usedC.has(ci) || pendingC.has(ci)) continue;
      const c = cList[ci];
      missingByFloor[fk] = (missingByFloor[fk] ?? 0) + 1;
      missingInModel.push({
        kind, floorKey: fk, ...cadEvidence(c, cal),
        coordsMm: `${round1(c.centerXMm + cal.offsetXMm)}, ${round1(c.centerYMm + cal.offsetYMm)}`,
        projection: kind === 'beam' ? projectedCoverage(c, c.centerXMm + cal.offsetXMm, c.centerYMm + cal.offsetYMm, rList) : undefined
      });
    }
    for (let ri = 0; ri < rList.length; ri++) {
      if (usedR.has(ri) || pendingR.has(ri)) continue;
      const r = rList[ri];
      extraByFloor[fk] = (extraByFloor[fk] ?? 0) + 1;
      extraInModel.push({
        kind, floorKey: fk, elementId: r.elementId,
        coordsMm: `${round1(r.x)}, ${round1(r.y)}`,
        revitType: r.typeName,
        volumeM3: round1(r.volumeM3)
      });
    }

    const medRes = residuals.length ? round1(median(residuals)) : null;
    registrations.push({
      floorKey: fk,
      cadCount: cList.length,
      revitCount: rList.length,
      matchedCount: usedC.size,
      offsetXMm: cal.offsetXMm,
      offsetYMm: cal.offsetYMm,
      medianResidualMm: medRes,
      registrationMethod: cal.method,
      ambiguousSkippedCount: pendingC.size,
      registrationStatus: medRes === null || medRes > 300 || usedC.size < 2 || cal.method === 'bbox_seed' ? 'warning' : 'ok'
    });
  }

  const topSectionMismatchPatterns = [...patternMap.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);

  return {
    kind,
    totalCad,
    totalRevit,
    matchedCount,
    matchRatePct: totalCad > 0 ? round1((matchedCount / totalCad) * 100) : null,
    missingCount: missingInModel.length,
    extraCount: extraInModel.length,
    sectionMismatchCount: sectionMismatches.length,
    inferredMismatchCount: inferredMismatches.length,
    sectionCounts,
    matchedPairs,
    inferredMismatches,
    fallbackSkippedCount: sectionCounts.fallback,
    inputCoverage: {
      expectedCad: expectedCount ?? cadItems.length,
      returnedCad: cadItems.length,
      truncated: itemsTruncated === true || expectedCount > cadItems.length,
      invalidCad: cadItems.length - totalCad,
      invalidModel: revitItems.length - totalRevit
    },
    ambiguousSkippedCount: ambiguousPairs.length,
    ambiguousPairs,
    unregisteredFloors,
    sectionMismatchByFloor,
    missingByFloor,
    extraByFloor,
    topSectionMismatchPatterns,
    registrations,
    missingInModel,
    extraInModel,
    sectionMismatches
  };
}

// Keep artifact exports complete. Only the interactive tool response is sampled.
export function compactElementMatching(matching, limit = 120) {
  if (!matching) return null;
  const compact = group => {
    const { matchedPairs, ...result } = group;
    result.sampled = false;
    for (const key of ['missingInModel', 'extraInModel', 'ambiguousPairs', 'sectionMismatches', 'inferredMismatches']) {
      if (group[key].length > limit) result.sampled = true;
      result[key] = sampleAcrossFloors(group[key], limit);
    }
    return result;
  };
  return { columns: compact(matching.columns), beams: compact(matching.beams) };
}

/**
 * One-to-one spatial matching between standalone CAD structural items and Revit BOQ boundsMm elements.
 */
export function matchCadElementsToModel({ structuralTakeoff, modelBoqDetails = [], normalizeFloor, fullDetails = false, blockedFloors = new Set(), nativeMembers = [] }) {
  if (!structuralTakeoff || !Array.isArray(modelBoqDetails)) return null;
  if (!modelBoqDetails.length && !structuralTakeoff.beamTakeoff?.items?.length && !structuralTakeoff.columnTakeoff?.items?.length) return null;
  const revitCols = modelBoqDetails.filter(d => d.category === 'OST_StructuralColumns');
  const revitBeams = modelBoqDetails.filter(d => d.category === 'OST_StructuralFraming');

  const columns = matchByFloor({
    cadItems: structuralTakeoff.columnTakeoff?.items ?? [],
    expectedCount: structuralTakeoff.columnTakeoff?.instanceCount,
    itemsTruncated: structuralTakeoff.columnTakeoff?.itemsTruncated,
    revitItems: revitCols,
    blockedFloors,
    normalizeFloor,
    kind: 'column',
    distTolMm: 1000,
    requireOrientation: false
  });
  const nativeAxes = new Map();
  for (const m of nativeMembers) {
    if (m.category !== 'Framing') continue;
    const angle = axisAngle([m.startMm?.x, m.startMm?.y, m.endMm?.x, m.endMm?.y]);
    if (angle !== null) nativeAxes.set(m.elementId, angle);
  }
  const beams = matchByFloor({
    cadItems: structuralTakeoff.beamTakeoff?.items ?? [],
    expectedCount: structuralTakeoff.beamTakeoff?.count,
    itemsTruncated: structuralTakeoff.beamTakeoff?.itemsTruncated,
    revitItems: revitBeams,
    nativeAxes,
    blockedFloors,
    normalizeFloor,
    kind: 'beam',
    distTolMm: 1500,
    requireOrientation: true
  });

  return fullDetails ? { columns, beams } : compactElementMatching({ columns, beams });
}

// Register a single foundation plan by pile locations, then independently
// check the caps in that same coordinate system. Never fit each group to itself.
export function reviewFoundationPositions({ takeoff, model, nativeMembers = [], foundationHeads = [], truncated = false }) {
  if (!Array.isArray(takeoff?.piles) || !Array.isArray(takeoff?.caps) ||
      (!takeoff.piles.length && !takeoff.caps.length && !takeoff.unresolvedCapBlocks?.length)) return null;
  const fine = new Map(nativeMembers.filter(m=>m.category==='Foundation' && m.fineSolidCount>0).map(m=>[m.elementId,m]));
  const heads = new Map();
  for (const h of foundationHeads ?? []) {
    if (!h || ![h.diameterMm,h.topZMm,h.bottomZMm,h.centerXMm,h.centerYMm].every(Number.isFinite) ||
        h.diameterMm<=0 || h.topZMm<=h.bottomZMm || !fine.has(h.elementId)) continue;
    heads.set(h.elementId,heads.has(h.elementId) ? null : h);
  }
  const valid = p => Number.isFinite(p.x) && Number.isFinite(p.y);
  const xy = p => valid(p) ? [round1(p.x),round1(p.y)] : null;
  const actual = model.map(r => {
    const m = fine.get(r.elementId);
    const head = r.subKind==='pile' ? heads.get(r.elementId) : null;
    const b = m && [m.minXMm,m.minYMm,m.maxXMm,m.maxYMm].every(Number.isFinite) ? m : r.boundsMm;
    const x = (b?.minXMm+b?.maxXMm)/2, y = (b?.minYMm+b?.maxYMm)/2;
    return {
      kind:r.subKind, elementId:r.elementId, typeName:r.typeName, level:r.level,
      x:head?.centerXMm ?? (Number.isFinite(x) ? x : b?.centerXMm),
      y:head?.centerYMm ?? (Number.isFinite(y) ? y : b?.centerYMm),
      dx:b?.maxXMm-b?.minXMm, dy:b?.maxYMm-b?.minYMm, fine:m, head
    };
  });
  const drawn = [...takeoff.piles.map(p=>({...p,kind:'pile'})), ...takeoff.caps.map(c=>({...c,kind:'cap'}))]
    .map(c=>({...c,x:c.cx,y:c.cy}));
  const cadPiles = drawn.filter(c=>c.kind==='pile' && valid(c) && c.diameterMm>0);
  const modelPiles = actual.filter(r=>r.kind==='pile' && valid(r));
  const searchMm = 100, anchorMm = 20;
  // Bound histogram memory only; the final candidate pass includes every row.
  const step = Math.max(1,Math.ceil(cadPiles.length*modelPiles.length/250000));
  const voters = cadPiles.filter((_,i)=>i%step===0);
  const seed = voters.length >= 3 && modelPiles.length >= 3
    ? calibrateFloorOffset(voters,modelPiles,{binMm:50,refineTolMm:searchMm,uniquePeak:true}) : null;
  const candidates = new Map(), uses = new Map();
  if (seed?.method === 'histogram_2d') {
    const grid = buildSpatialGrid(actual,searchMm);
    for (const c of drawn.filter(valid)) {
      const x = c.x + seed.offsetXMm, y = c.y + seed.offsetYMm;
      const hits = [];
      querySpatialGrid(grid,x,y,i=>{
        const target = actual[i];
        if (target.kind !== c.kind) return;
        const d = Math.hypot(target.x-x,target.y-y);
        if (d <= searchMm) {
          hits.push({target,d});
          uses.set(target.elementId,(uses.get(target.elementId) ?? 0)+1);
        }
      });
      candidates.set(c,hits);
    }
  }
  const single = c => {
    const hits = candidates.get(c);
    return hits?.length === 1 && uses.get(hits[0].target.elementId) === 1 ? hits[0] : null;
  };
  const anchors = cadPiles.filter(p=>single(p)?.d<=anchorMm);
  const first = anchors[0];
  const far = anchors.find(p=>Math.hypot(p.x-first.x,p.y-first.y)>anchorMm);
  const distributed = far && anchors.some(p=>
    Math.abs((p.x-first.x)*(far.y-first.y)-(p.y-first.y)*(far.x-first.x)) >
      anchorMm*Math.hypot(far.x-first.x,far.y-first.y));
  const ready = !truncated && actual.every(r=>r.elementId!=null) &&
    new Set(actual.map(r=>r.elementId)).size === actual.length &&
    !!distributed && anchors.length >= Math.max(3,Math.min(cadPiles.length,modelPiles.length)/2)
    && new Set(drawn.map(c=>c.cadSourceIndex ?? 0)).size === 1;
  const registration = { status:ready ? 'registered' : 'unverified', anchorCount:anchors.length,
    cadPileCount:cadPiles.length, modelPileCount:modelPiles.length, voterCount:voters.length, searchMm,anchorMm,
    ...(ready ? { offsetXMm:seed.offsetXMm,offsetYMm:seed.offsetYMm,medianResidualMm:round1(median(anchors.map(p=>single(p).d))) } : {}) };
  const rows = [], matched = new Set();
  const modelInfo = r => ({
    elementId:r.elementId, modelXYMm:xy(r), typeName:r.typeName, level:r.level,
    nativeDiameterMm:r.head ? round1(r.head.diameterMm) : null,
    modelSizeMm:[r.dx,r.dy].every(n=>Number.isFinite(n)&&n>0) ? [round1(r.dx),round1(r.dy)] : null,
    topZMm:Number.isFinite(r.fine?.topZMm) ? round1(r.fine.topZMm) : null,
    bottomZMm:Number.isFinite(r.fine?.bottomZMm) ? round1(r.fine.bottomZMm) : null
  });
  for (const c of drawn) {
    const hit = ready ? single(c) : null;
    const r = hit?.target;
    const status = !ready || !valid(c) ? 'unregistered' : hit ? 'matched' : candidates.get(c)?.length ? 'ambiguous' : 'cad_only';
    const row = {
      kind:c.kind, status, handle:c.handle, sourceBlock:c.sourceBlock, sourceIndex:c.cadSourceIndex,
      sourceKind:c.sourceKind, shapeStatus:c.shapeStatus, outlines:c.outlines,
      diameterMm:c.diameterMm, diameterSource:c.diameterSource, cadXYMm:xy(c),
      registeredXYMm:ready && valid(c) ? xy({x:c.x+seed.offsetXMm,y:c.y+seed.offsetYMm}) : null,
      ...(r ? {...modelInfo(r),residualMm:round1(hit.d)} : {})
    };
    if (r) {
      matched.add(r.elementId);
      const o = c.outlines?.[0];
      const ref = c.kind==='pile' && c.diameterMm>0 ? [c.diameterMm,c.diameterMm] :
        c.shapeStatus==='rectangle' && o?.rotationDegrees===0 ? [o.boundsWidthMm,o.boundsDepthMm] : null;
      if (ref && r.head) row.sizeStatus = Math.abs(c.diameterMm-r.head.diameterMm)<=2 ? 'same_diameter' : 'different_diameter';
      else row.sizeStatus = ref && row.modelSizeMm ? (ref.every((v,i)=>Math.abs(v-row.modelSizeMm[i])<=2)
        ? 'same_projection' : c.kind==='pile' ? 'unverified' : 'different_projection') : 'unverified';
    }
    rows.push(row);
  }
  for (const r of actual) if (!matched.has(r.elementId)) {
    rows.push({kind:r.kind, status:!ready || !valid(r) ? 'unregistered' : uses.has(r.elementId) ? 'ambiguous' : 'model_only',...modelInfo(r)});
  }
  // Link a pile only to the unique cap of its own exploded insert.
  const owner = r => r.handle && r.sourceBlock ? JSON.stringify([r.sourceIndex ?? 0,r.handle,r.sourceBlock]) : null;
  const byParent = new Map();
  for (const cap of rows.filter(r=>r.kind==='cap' && owner(r))) {
    const k = owner(cap);
    byParent.set(k,byParent.has(k) ? null : cap);
  }
  for (const pile of rows.filter(r=>r.kind==='pile' && r.status==='matched')) {
    const cap = byParent.get(owner(pile));
    if (cap?.status !== 'matched') continue;
    pile.capId = cap.elementId;
    if (!Number.isFinite(cap.bottomZMm) || !Number.isFinite(pile.topZMm) || !cap.modelSizeMm || !pile.modelSizeMm) continue;
    const contained = [0,1].every(i=>Math.abs(cap.modelXYMm[i]-pile.modelXYMm[i])+pile.modelSizeMm[i]/2<=cap.modelSizeMm[i]/2+2);
    pile.capBottomMinusPileTopMm = round1(cap.bottomZMm-pile.topZMm);
    pile.jointStatus = !contained ? 'outside_projection' : Math.abs(pile.capBottomMinusPileTopMm)<=2 ?
      'same_elevation' : pile.capBottomMinusPileTopMm>0 ? 'vertical_separation' : 'embedment_review';
    const head = heads.get(pile.elementId);
    if (head) {
      pile.contactTargetIds = head.contactTargetIds ?? [];
      pile.headSampleCount = head.sampleCount;
      if (pile.jointStatus === 'same_elevation') {
        pile.jointStatus = head.incomplete === false && head.sampleCount===9 &&
          pile.contactTargetIds.length===1 && pile.contactTargetIds[0]===pile.capId ? 'sampled_contact' : 'contact_unverified';
      }
    }
  }
  const summarize = kind => {
    const part = rows.filter(r=>r.kind===kind);
    return {
      cad:drawn.filter(c=>c.kind===kind).length, model:actual.filter(r=>r.kind===kind).length,
      matched:part.filter(r=>r.status==='matched').length, cadOnly:part.filter(r=>r.status==='cad_only').length,
      modelOnly:part.filter(r=>r.status==='model_only').length, ambiguousRows:part.filter(r=>r.status==='ambiguous').length,
      differentSize:part.filter(r=>['different_projection','different_diameter'].includes(r.sizeStatus)).length,
      sameDiameter:part.filter(r=>r.sizeStatus==='same_diameter').length
    };
  };
  const rank = r => r.status!=='matched' ? 0 : r.sizeStatus!==(r.kind==='pile' ? 'same_diameter':'same_projection') || r.residualMm>2 ||
    (r.kind==='pile' && r.jointStatus!=='sampled_contact') ? 1 : 2;
  rows.sort((a,b)=>rank(a)-rank(b) || (a.elementId??0)-(b.elementId??0));
  for (const row of rows) row.reviewRequired = rank(row)<2;
  return {registration,truncated,pile:summarize('pile'),cap:summarize('cap'),rows,
    pileCountsByDiameter:takeoff.pileCountsByDiameter, unresolvedCapCount:takeoff.unresolvedCapCount ?? 0,
    unresolvedCapBlocks:takeoff.unresolvedCapBlocks ?? [], outsidePlan:takeoff.outsidePlan,
    equalElevationCount:rows.filter(r=>Number.isFinite(r.capBottomMinusPileTopMm)&&Math.abs(r.capBottomMinusPileTopMm)<=2).length,
    sampledContactCount:rows.filter(r=>r.jointStatus==='sampled_contact').length,
    positionReviewCount:rows.filter(r=>rank(r)<2).length};
}

// Compare only an aligned member's actual fine extents to the registered CAD
// edges. These offsets include intentional trims at supports and are not gaps.
function endInsets(pair, member) {
  const axis = pair?.registeredAxisMm;
  if (!Array.isArray(axis) || axis.length !== 4 || !axis.every(Number.isFinite) ||
      !member?.startMm || !member.endMm || !(member.fineSolidCount > 0)) return null;
  const [x1,y1,x2,y2] = axis;
  const dx = Math.abs(x2 - x1), dy = Math.abs(y2 - y1);
  const h = isNearlyAligned(dy, dx);
  const v = !h && isNearlyAligned(dx, dy);
  if (!h && !v) return null;
  const key = h ? 'x' : 'y', other = h ? 'y' : 'x';
  const start = member.startMm[key], end = member.endMm[key];
  if (![member.startMm[other],member.endMm[other]].every(Number.isFinite)) return null;
  const cross = member.startMm[other] - member.endMm[other];
  const low = h ? member.minXMm : member.minYMm;
  const high = h ? member.maxXMm : member.maxYMm;
  if (![start, end, cross, low, high].every(Number.isFinite) || Math.abs(cross) > 1 ||
      Math.abs(start-end) < 1 || high <= low) return null;
  const cad = [{x:x1,y:y1},{x:x2,y:y2}];
  if ((start < end) !== (cad[0][key] < cad[1][key])) cad.reverse();
  return [member.startMm,member.endMm].map((p,i) => {
    const sign = (start < end) === (i === 0) ? 1 : -1;
    const face = sign === 1 ? low : high;
    return {
      cadXYMm: [cad[i].x,cad[i].y],
      axisInsetMm: round1(sign * (p[key] - cad[i][key])),
      transverseMm: round1(Math.abs(p[other] - cad[i][other])),
      insetMm: round1(sign * (face - cad[i][key])),
      planTrimMm: round1(sign * (face - p[key]))
    };
  });
}

function endpointMeasurements(records) {
  const index = new Map();
  for (const m of records) {
    const key = `${m?.elementId}:${m?.endpoint}`;
    const contact = m?.result === 'sampled_contact';
    if (index.has(key) || !['sampled_contact','embedded','gap','uneven','unknown'].includes(m?.result) ||
        ![m.tipMinZMm,m.tipMaxZMm,m.solidInsetFromAxisMm].every(Number.isFinite) || m.tipMinZMm > m.tipMaxZMm ||
        !Number.isInteger(m.tipPointCount) || m.tipPointCount <= 0 || !Number.isInteger(m.projectedPointCount) ||
        m.projectedPointCount < 0 || m.projectedPointCount > m.tipPointCount ||
        (m.result !== 'unknown' && (m.tipPointCount < 3 || m.projectedPointCount !== m.tipPointCount ||
          m.targetId == null || m.targetId === m.elementId || !Number.isFinite(m.sampledMinimumMm) ||
          !Number.isFinite(m.sampledMaximumMm) || m.sampledMinimumMm < 0 || m.sampledMaximumMm < m.sampledMinimumMm ||
          (contact && m.sampledMaximumMm > 2)))) {
      index.set(key,{status:'not_verified',reasonCode:'invalid_endpoint_evidence'});
      continue;
    }
    index.set(key,{
      status:m.result, reasonCode:m.reasonCode, measured:true, targetId:m.targetId, targetKind:m.targetKind,
      minimumMm:m.sampledMinimumMm, maximumMm:m.sampledMaximumMm, tipPointCount:m.tipPointCount,
      projectedPointCount:m.projectedPointCount, tipMinZMm:round1(m.tipMinZMm), tipMaxZMm:round1(m.tipMaxZMm),
      solidInsetFromAxisMm:round1(m.solidInsetFromAxisMm)
    });
  }
  return index;
}

export function reviewMemberEndpoints({ matching, nativeMembers, geometry, measurements, samples, modelBoqDetails,
  cadLevels, levelRows = [], levelToleranceMm = 20, normalizeFloor, steelIds }) {
  if (!geometry) return null;
  const members = new Map((nativeMembers ?? []).map(m => [m.elementId, m]));
  const measured = Array.isArray(measurements);
  const evidence = endpointMeasurements(measured ? measurements : []);
  for (const [status, rows] of [['unknown', geometry.unknown], ['uneven', samples?.unevenFaceContacts], ['gap', samples?.beamEndpointGaps]]) {
    for (const item of rows ?? []) {
      const id = item.beamId ?? item.elementId;
      if (id == null || !item.endpoint) continue;
      const key = `${id}:${item.endpoint}`;
      const detail = evidence.get(key);
      evidence.set(key, {
        ...(detail?.status === status ? detail : {}), status, reasonCode: item.reasonCode,
        targetId: item.nearestTargetId ?? item.targetId, targetKind:item.nearestTargetKind ?? item.targetKind,
        minimumMm: item.clearGapMm ?? item.sampledMinimumMm, maximumMm: item.sampledMaximumMm
      });
    }
  }
  const pairs = new Map();
  for (const group of [matching?.beams, matching?.columns]) {
    for (const p of group?.matchedPairs ?? []) pairs.set(p.elementId, p);
  }
  const ambiguous = new Set([
    ...(matching?.beams?.ambiguousPairs ?? []),
    ...(matching?.columns?.ambiguousPairs ?? [])
  ].map(p => p.elementId));
  const levels = new Map((cadLevels ?? []).map(l => [l.floorKey, l.elevationMm]));
  const modelLevels = new Map(levelRows.filter(l=>l.status !== 'ambiguous_level').map(l => [l.floorKey,l.modelElevationMm]));
  const registrations = new Map((matching?.beams?.registrations ?? []).map(g=>[g.floorKey,g.registrationStatus]));
  const coverage = geometry.coverage;
  const examined = !measured && !geometry.truncated && coverage && coverage.examinedEndpointCount === coverage.structuralMemberCount * 2;
  const rows = [];
  for (const r of modelBoqDetails) {
    const beam = r.category === 'OST_StructuralFraming';
    if ((!beam && r.category !== 'OST_StructuralColumns') || r.elementId == null) continue;
    const m = members.get(r.elementId);
    const floorKey = normalizeFloor(r.level);
    const pair = pairs.get(r.elementId);
    const insets = beam ? endInsets(pair, m) : null;
    const names = beam ? ['start', 'end'] : ['bottom', 'top'];
    const axis = [m?.startMm,m?.endMm];
    if (!beam && axis[0]?.z > axis[1]?.z) axis.reverse();
    const registration = registrations.get(floorKey);
    const ends = names.map((name,i) => {
      const point = axis[i];
      const e = {
        name, insetMm:null, ...insets?.[i],
        axisXYZMm:[point?.x,point?.y,point?.z].every(Number.isFinite) ? [point.x,point.y,point.z].map(round1) : null,
        ...(evidence.get(`${r.elementId}:${name}`) ??
          { status: examined && m?.startMm && m.endMm && m.fineSolidCount > 0 ? 'no_finding' : 'not_verified' })
      };
      // A recessed location line is distinct from a solid cut at the support.
      // This is a review cue, never an instruction to extend the beam.
      e.reviewAxisPosition = e.status === 'unknown' && registration === 'ok' && e.insetMm > 2 &&
        e.axisInsetMm > 2 && Math.abs(e.planTrimMm) <= 2 && e.transverseMm <= 2;
      return e;
    });
    const level = levels.get(floorKey);
    const cadTopMm = !pair?.elevationIssue && pair?.sectionEvidenceSource === 'direct_callout'
      ? (Number.isFinite(pair.absoluteTopElevationMm) ? pair.absoluteTopElevationMm :
        Number.isFinite(level) && Number.isFinite(pair.topOffsetMm) ? level + pair.topOffsetMm : null)
      : null;
    const datum = modelLevels.get(floorKey);
    const offsets = axis.map(p => Number.isFinite(datum) && Number.isFinite(p?.z) ? round1(p.z-datum) : null);
    const horizontal = beam && Number.isFinite(axis[0]?.z) && Number.isFinite(axis[1]?.z) && Math.abs(axis[0].z-axis[1].z) <= 1;
    const elevationReview = !beam ? null : pair?.elevationIssue ??
      (horizontal && Number.isFinite(cadTopMm) && Math.abs(axis[0].z-cadTopMm) > levelToleranceMm ? 'axis_differs_from_cad_top' :
       horizontal && cadTopMm === null && offsets.every(n=>n !== null && Math.abs(n)>levelToleranceMm) ? 'level_offset_unconfirmed' : null);
    rows.push({
      elementId: r.elementId, kind: beam ? 'beam' : 'column', floorKey, typeName: r.typeName,
      coordsMm: pair?.coordsMm ?? (Number.isFinite(r.boundsMm?.centerXMm) && Number.isFinite(r.boundsMm?.centerYMm)
        ? `${round1(r.boundsMm.centerXMm)}, ${round1(r.boundsMm.centerYMm)}` : null),
      sectionStatus: steelIds?.has(r.elementId) ? 'steel_separate' : pair?.sectionStatus ?? (ambiguous.has(r.elementId) ? 'ambiguous' : 'unpaired'),
      cadSection: pair?.cadSection, calloutHandle: pair?.calloutHandle, cadTopMm,
      modelLevelMm: datum ?? null, axisOffsetsMm: offsets, elevationReview, edgeHandles:pair?.edgeHandles,
      registrationStatus: beam ? registration : undefined,
      axisStartZMm: m?.startMm?.z, axisEndZMm: m?.endMm?.z, bottomZMm: m?.bottomZMm, topZMm: m?.topZMm,
      ends, unknownEnds: ends.filter(e => e.status === 'unknown').length
    });
  }
  const priority = r => r.sectionStatus === 'mismatch' || r.ends.some(e => e.status === 'gap') ? 0 :
    r.elevationReview ? 1 : ['inferred_mismatch','conflict','ambiguous'].includes(r.sectionStatus) ? 2 :
      r.ends.some(e => e.status === 'uneven') ? 3 : 6 - r.unknownEnds;
  rows.sort((a,b) => priority(a)-priority(b) || a.elementId-b.elementId);
  const ends = rows.flatMap(r=>r.ends);
  const endpointCounts = {};
  for (const e of ends) endpointCounts[e.status] = (endpointCounts[e.status] ?? 0) + 1;
  return {
    count: rows.length,
    measuredEndpointCount: ends.filter(e=>e.measured).length,
    endpointCounts,
    axisPositionReviewCount: ends.filter(e=>e.reviewAxisPosition).length,
    axisPositionMemberCount: rows.filter(r=>r.ends.some(e=>e.reviewAxisPosition)).length,
    elevationReviewCount: rows.filter(r=>r.elevationReview).length,
    bothUnknownCount: rows.filter(r => r.unknownEnds === 2).length,
    oneUnknownCount: rows.filter(r => r.unknownEnds === 1).length,
    unverifiedCount: rows.filter(r => r.ends.some(e => e.status === 'not_verified')).length,
    rows
  };
}
