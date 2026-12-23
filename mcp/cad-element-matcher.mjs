const round1 = n => Math.round(n * 10) / 10;

function parseTypeSection(typeName = '') {
  const s = String(typeName).normalize('NFKC');
  const m = /(?:^|[^\d])(\d{2,4})\s*[xX×*]\s*(\d{2,4})(?:\s*mm)?(?:[^\d]|$)/.exec(s);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  if (a < 100 || a > 3000 || b < 100 || b > 4000) return null;
  return { widthMm: Math.min(a, b), depthMm: Math.max(a, b) };
}

function median(vals) {
  if (!vals.length) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function orientationOf(dx, dy) {
  if (dx >= dy * 2) return 'H';
  if (dy >= dx * 2) return 'V';
  return 'D';
}

function calibrateFloorOffset(cadPts, revitPts, { refineTolMm = 2000, binMm = 500, requireOrientation = false } = {}) {
  if (!cadPts.length || !revitPts.length) return null;

  // Primary: 2D pairwise offset histogram voting (immune to bbox setbacks & missing edge elements)
  let ox = null;
  let oy = null;
  let method = 'bbox_seed';
  const bins = new Map();
  for (const c of cadPts) {
    for (const r of revitPts) {
      if (requireOrientation && c.ori !== 'D' && r.ori !== 'D' && c.ori !== r.ori) continue;
      if (requireOrientation && c.spanMm > 0 && r.spanMm > 0 && Math.abs(r.spanMm - c.spanMm) > 2500) continue;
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
    if (score > bestClusterScore || (score === bestClusterScore && bestBin && entry.count > bestBin.count)) {
      bestClusterScore = score;
      bestBin = entry;
    }
  }

  if (bestBin && bestClusterScore >= Math.min(2, cadPts.length, revitPts.length)) {
    const dxs = [];
    const dys = [];
    const cx0 = bestBin.sumX / bestBin.count;
    const cy0 = bestBin.sumY / bestBin.count;
    const winMm = binMm * 1.5;
    for (const c of cadPts) {
      for (const r of revitPts) {
        if (requireOrientation && c.ori !== 'D' && r.ori !== 'D' && c.ori !== r.ori) continue;
        const dx = r.x - c.x;
        const dy = r.y - c.y;
        if (Math.abs(dx - cx0) <= winMm && Math.abs(dy - cy0) <= winMm) {
          dxs.push(dx);
          dys.push(dy);
        }
      }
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

  // Two-pass median nearest-neighbor refinement (orientation-aware when requested)
  for (let pass = 0; pass < 2; pass++) {
    const dxs = [], dys = [];
    for (const c of cadPts) {
      const cx = c.x + ox, cy = c.y + oy;
      let best = null, bestD = refineTolMm;
      for (const r of revitPts) {
        if (requireOrientation && c.ori !== 'D' && r.ori !== 'D' && c.ori !== r.ori) continue;
        const d = Math.hypot(r.x - cx, r.y - cy);
        if (d < bestD) { bestD = d; best = r; }
      }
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

function matchByFloor({ cadItems, revitItems, normalizeFloor, kind, distTolMm, requireOrientation = false }) {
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
      section: parseTypeSection(r.typeName),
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
  const sectionMismatchByFloor = {};
  const missingByFloor = {};
  const extraByFloor = {};
  const patternMap = new Map();
  let fallbackSkippedCount = 0;
  let ambiguousSkippedCount = 0;
  let matchedCount = 0;
  let totalCad = 0;
  let totalRevit = 0;

  const floors = [...new Set([...cadByFloor.keys(), ...revitByFloor.keys()])].sort();
  for (const fk of floors) {
    const cList = cadByFloor.get(fk) ?? [];
    const rList = revitByFloor.get(fk) ?? [];
    totalCad += cList.length;
    totalRevit += rList.length;
    if (!cList.length || !rList.length) continue;

    const cal = calibrateFloorOffset(
      cList.map(c => ({
        x: c.centerXMm,
        y: c.centerYMm,
        ori: requireOrientation ? orientationOf(c.dx ?? 0, c.dy ?? 0) : 'D',
        spanMm: c.spanMm ?? Math.max(c.dx ?? 0, c.dy ?? 0)
      })),
      rList.map(r => ({ x: r.x, y: r.y, ori: r.orientation, spanMm: r.spanMm })),
      { requireOrientation }
    );
    if (!cal) continue;

    // Build candidate pairs sorted by distance
    const pairs = [];
    for (let ci = 0; ci < cList.length; ci++) {
      const c = cList[ci];
      const cx = c.centerXMm + cal.offsetXMm;
      const cy = c.centerYMm + cal.offsetYMm;
      const cOri = requireOrientation ? orientationOf(c.dx ?? 0, c.dy ?? 0) : null;
      for (let ri = 0; ri < rList.length; ri++) {
        const r = rList[ri];
        if (requireOrientation && cOri !== 'D' && r.orientation !== 'D' && cOri !== r.orientation) continue;
        const d = Math.hypot(r.x - cx, r.y - cy);
        if (d <= distTolMm) pairs.push({ ci, ri, d });
      }
    }
    pairs.sort((a, b) => a.d - b.d);

    const usedC = new Set();
    const usedR = new Set();
    const residuals = [];
    for (const p of pairs) {
      if (usedC.has(p.ci) || usedR.has(p.ri)) continue;
      usedC.add(p.ci);
      usedR.add(p.ri);
      residuals.push(p.d);
      matchedCount++;

      const c = cList[p.ci];
      const r = rList[p.ri];
      if (c.explicitSection === false) {
        fallbackSkippedCount++;
      } else if (c.widthMm && c.depthMm && r.section) {
        const cw = Math.min(c.widthMm, c.depthMm), cd = Math.max(c.widthMm, c.depthMm);
        const rw = r.section.widthMm, rd = r.section.depthMm;
        const matchesPrimary = Math.abs(cw - rw) <= 25 && Math.abs(cd - rd) <= 25;
        const matchesAlternate = !matchesPrimary && Array.isArray(c.alternateSections) && c.alternateSections.some(s => {
          const aw = Math.min(s.widthMm, s.depthMm), ad = Math.max(s.widthMm, s.depthMm);
          return Math.abs(aw - rw) <= 25 && Math.abs(ad - rd) <= 25;
        });
        if (!matchesPrimary && !matchesAlternate) {
          // Guard against forced pairing of distant parallel beams with starkly different widths (e.g. >800mm offset & >=150mm width diff)
          if (kind === 'beam' && p.d > 800 && Math.abs(cw - rw) >= 150) {
            ambiguousSkippedCount++;
            continue;
          }
          const cadSection = `${cw}×${cd}`;
          const revitSection = `${rw}×${rd}`;
          const patKey = `${cadSection}→${revitSection}`;
          const curPat = patternMap.get(patKey) ?? { pattern: patKey, cadSection, revitSection, count: 0 };
          curPat.count++;
          patternMap.set(patKey, curPat);
          sectionMismatchByFloor[fk] = (sectionMismatchByFloor[fk] ?? 0) + 1;
          sectionMismatches.push({
            kind, floorKey: fk, elementId: r.elementId,
            coordsMm: `${round1(r.x)}, ${round1(r.y)}`,
            cadSection,
            revitSection,
            revitType: r.typeName,
            distMm: round1(p.d),
            explicitSection: true
          });
        }
      }
    }

    for (let ci = 0; ci < cList.length; ci++) {
      if (usedC.has(ci)) continue;
      const c = cList[ci];
      missingByFloor[fk] = (missingByFloor[fk] ?? 0) + 1;
      missingInModel.push({
        kind, floorKey: fk,
        coordsMm: `${round1(c.centerXMm + cal.offsetXMm)}, ${round1(c.centerYMm + cal.offsetYMm)}`,
        cadSection: c.widthMm && c.depthMm ? `${c.widthMm}×${c.depthMm}` : '—',
        spanMm: c.spanMm ?? null,
        explicitSection: c.explicitSection ?? true
      });
    }
    for (let ri = 0; ri < rList.length; ri++) {
      if (usedR.has(ri)) continue;
      const r = rList[ri];
      extraByFloor[fk] = (extraByFloor[fk] ?? 0) + 1;
      extraInModel.push({
        kind, floorKey: fk, elementId: r.elementId,
        coordsMm: `${round1(r.x)}, ${round1(r.y)}`,
        revitType: r.typeName,
        volumeM3: round1(r.volumeM3)
      });
    }

    const medRes = round1(median(residuals));
    registrations.push({
      floorKey: fk,
      cadCount: cList.length,
      revitCount: rList.length,
      matchedCount: usedC.size,
      offsetXMm: cal.offsetXMm,
      offsetYMm: cal.offsetYMm,
      medianResidualMm: medRes,
      registrationMethod: cal.method,
      registrationStatus: medRes > 300 ? 'warning' : 'ok'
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
    fallbackSkippedCount,
    ambiguousSkippedCount,
    sectionMismatchByFloor,
    missingByFloor,
    extraByFloor,
    topSectionMismatchPatterns,
    registrations,
    missingInModel: sampleAcrossFloors(missingInModel, 120),
    extraInModel: sampleAcrossFloors(extraInModel, 120),
    sectionMismatches: sampleAcrossFloors(sectionMismatches, 120)
  };
}

/**
 * One-to-one spatial matching between standalone CAD structural items and Revit BOQ boundsMm elements.
 */
export function matchCadElementsToModel({ structuralTakeoff, modelBoqDetails = [], normalizeFloor }) {
  if (!structuralTakeoff || !Array.isArray(modelBoqDetails) || !modelBoqDetails.length) return null;
  const revitCols = modelBoqDetails.filter(d => d.category === 'OST_StructuralColumns' && d.boundsMm);
  const revitBeams = modelBoqDetails.filter(d => d.category === 'OST_StructuralFraming' && d.boundsMm);

  const columns = matchByFloor({
    cadItems: structuralTakeoff.columnTakeoff?.items ?? [],
    revitItems: revitCols,
    normalizeFloor,
    kind: 'column',
    distTolMm: 1000,
    requireOrientation: false
  });
  const beams = matchByFloor({
    cadItems: structuralTakeoff.beamTakeoff?.items ?? [],
    revitItems: revitBeams,
    normalizeFloor,
    kind: 'beam',
    distTolMm: 1500,
    requireOrientation: true
  });

  return { columns, beams };
}
