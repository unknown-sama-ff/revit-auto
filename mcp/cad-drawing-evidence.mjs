const round1 = n => Math.round(n * 10) / 10;
const round2 = n => Math.round(n * 100) / 100;
const dist2 = (a, b) => Math.hypot((a?.[0] ?? 0) - (b?.[0] ?? 0), (a?.[1] ?? 0) - (b?.[1] ?? 0));

const SECTION_TEXT_RE = /(?:^|[^\d])(\d{2,4})\s*[xX×*]\s*(\d{2,4})(?:\s*mm)?(?:[^\d]|$)/;
const CAP_LABEL_RE = /^(?:CT|JC|ZJ|DJ|承台)\s*[-_]?\d+[A-Z0-9-]*$/i;
const OPEN_CAP_LAYER_RE = /(?:^|[-_$])(?:BASE|CAP|FOUND|JCT|JC|CT|承台|基础)(?:$|[-_$\d])/i;
const AXIS_LAYER_RE = /(?:^|[-_$])(?:AXIS|DOTE|轴线)(?:$|[-_$\d])/i;
const BOUNDARY_TEXT_RE = /接\s*[A-Z0-9一二三四五六七八九十]+栋|分界|变形缝|后浇带|伸缩缝|沉降缝|施工缝|抗震缝|拟建|连廊|相邻/i;

function normalizeAngleDeg(rad) {
  if (!Number.isFinite(rad)) return 0;
  let deg = ((rad * 180) / Math.PI) % 180;
  if (deg < 0) deg += 180;
  if (Math.abs(deg - 180) < 0.05) deg = 0;
  return round1(deg);
}

function angleDiffMod180(degA, degB) {
  const diff = Math.abs((degA % 180) - (degB % 180));
  return Math.min(diff, 180 - diff);
}

function pointToSegmentDistance(pt, a, b) {
  const vx = b[0] - a[0], vy = b[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-9) return dist2(pt, a);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * vx + (pt[1] - a[1]) * vy) / lenSq));
  return Math.hypot(pt[0] - (a[0] + t * vx), pt[1] - (a[1] + t * vy));
}

function parseSectionToken(raw) {
  const s = String(raw ?? '').normalize('NFKC');
  const m = SECTION_TEXT_RE.exec(s);
  if (!m) return null;
  const w = Number(m[1]), d = Number(m[2]);
  if (w < 100 || w > 3000 || d < 100 || d > 4000) return null;
  return `${w}×${d}`;
}

function normalizeTextValue(raw) {
  return String(raw ?? '')
    .replace(/\\P/g, ' ')
    .replace(/\\~/g, ' ')
    .replace(/\\[A-Za-z][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .trim();
}

function indexRecords(structRecords) {
  const byHandle = new Map();
  const sources = new Set();
  const textsBySource = new Map();
  const openCapsBySource = new Map();
  const axesBySource = new Map();

  for (const r of structRecords) {
    if (!r || typeof r !== 'object') continue;
    const src = r.cadSourceIndex ?? 0;
    sources.add(src);
    const h = typeof r.h === 'string' ? r.h.toUpperCase() : '';
    const t = String(r.t ?? '').toUpperCase();
    const l = String(r.l ?? '');
    if (h && ['LINE','TEXT','MTEXT','CIRCLE','LWPOLYLINE','POLYLINE','INSERT'].includes(t)) {
      const key = `${src}:${h}:${t}`;
      // An expanded block may repeat its parent handle. Never select the
      // first child as though the handle located a unique edge or annotation.
      byHandle.set(key, byHandle.has(key) ? null : r);
    }
    if ((t === 'TEXT' || t === 'MTEXT') && Array.isArray(r.p) && r.p.length >= 2 && Number.isFinite(r.p[0]) && Number.isFinite(r.p[1])) {
      if (!textsBySource.has(src)) textsBySource.set(src, []);
      textsBySource.get(src).push(r);
    }
    if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && r.c === false && Array.isArray(r.pts) && r.pts.length >= 3 &&
        OPEN_CAP_LAYER_RE.test(l) && !/PILE/i.test(l)) {
      if (!openCapsBySource.has(src)) openCapsBySource.set(src, []);
      openCapsBySource.get(src).push(r);
    }
    if (t === 'LINE' && AXIS_LAYER_RE.test(l) && Array.isArray(r.p1) && Array.isArray(r.p2) &&
        r.p1.length >= 2 && r.p2.length >= 2) {
      if (!axesBySource.has(src)) axesBySource.set(src, []);
      axesBySource.get(src).push(r);
    }
  }
  const soleSource = sources.size === 1 ? sources.values().next().value : null;
  return { byHandle, textsBySource, openCapsBySource, axesBySource, soleSource };
}

function lookupRaw(index, src, handle, type) {
  if (!handle) return null;
  const h = String(handle).toUpperCase();
  const source = src ?? index.soleSource;
  if (source == null) return null;
  const row = index.byHandle.get(`${source}:${h}:${type}`);
  if (!row) return null;
  const point = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
  if (type === 'LINE' && (!point(row.p1) || !point(row.p2))) return null;
  if ((type === 'TEXT' || type === 'MTEXT') && !point(row.p)) return null;
  return row;
}

function verifyBeamSectionEvidence(index, elementMatching, memberEndpoints) {
  const beams = elementMatching?.beams;
  if (!beams) return [];
  const targets = [...(beams.sectionMismatches ?? []), ...(beams.inferredMismatches ?? [])];
  if (!targets.length) return [];

  const endpointById = new Map((memberEndpoints?.rows ?? []).map(r => [r.elementId, r]));
  const results = [];

  for (const b of targets) {
    const edgeHandles = Array.isArray(b.edgeHandles) ? b.edgeHandles : [];
    const rawLines = edgeHandles
      .map(h => lookupRaw(index, b.sourceIndex, h, 'LINE'))
      .filter(Boolean);
    const src = b.sourceIndex ?? index.soleSource;

    const edgeLines = rawLines.map(ln => {
      const dx = ln.p2[0] - ln.p1[0];
      const dy = ln.p2[1] - ln.p1[1];
      const lengthMm = round2(Math.hypot(dx, dy));
      const angleDeg = normalizeAngleDeg(Math.atan2(dy, dx));
      const orientation = Math.abs(dy) <= 1 ? 'H' : Math.abs(dx) <= 1 ? 'V' : 'D';
      return {
        handle: String(ln.h).toUpperCase(),
        layer: ln.l,
        p1: [round2(ln.p1[0]), round2(ln.p1[1])],
        p2: [round2(ln.p2[0]), round2(ln.p2[1])],
        lengthMm,
        orientation,
        angleDeg
      };
    });

    let edgesParallel = false;
    let drawnWidthMm = null;
    let drawnSpanMm = null;
    let axisAngleDeg = null;
    let segA = null, segB = null;
    let beamMinX = Infinity, beamMinY = Infinity, beamMaxX = -Infinity, beamMaxY = -Infinity;

    for (const ln of edgeLines) {
      for (const p of [ln.p1, ln.p2]) {
        beamMinX = Math.min(beamMinX, p[0]);
        beamMinY = Math.min(beamMinY, p[1]);
        beamMaxX = Math.max(beamMaxX, p[0]);
        beamMaxY = Math.max(beamMaxY, p[1]);
      }
    }

    if (edgeLines.length >= 2) {
      const [a, z] = edgeLines;
      axisAngleDeg = a.angleDeg;
      edgesParallel = angleDiffMod180(a.angleDeg, z.angleDeg) <= 1.0;
      if (edgesParallel) {
        const rad = (a.angleDeg * Math.PI) / 180;
        const ux = Math.cos(rad), uy = Math.sin(rad);
        const nx = -uy, ny = ux;
        const midA = [(a.p1[0] + a.p2[0]) / 2, (a.p1[1] + a.p2[1]) / 2];
        const midZ = [(z.p1[0] + z.p2[0]) / 2, (z.p1[1] + z.p2[1]) / 2];
        drawnWidthMm = round2(Math.abs((midZ[0] - midA[0]) * nx + (midZ[1] - midA[1]) * ny));
        drawnSpanMm = round2((a.lengthMm + z.lengthMm) / 2);
        const cx = (midA[0] + midZ[0]) / 2;
        const cy = (midA[1] + midZ[1]) / 2;
        const half = drawnSpanMm / 2;
        segA = [cx - ux * half, cy - uy * half];
        segB = [cx + ux * half, cy + uy * half];
      }
    } else if (edgeLines.length === 1) {
      axisAngleDeg = edgeLines[0].angleDeg;
      drawnSpanMm = edgeLines[0].lengthMm;
      segA = edgeLines[0].p1;
      segB = edgeLines[0].p2;
    }

    const rawMark = lookupRaw(index, src, b.calloutHandle, 'TEXT') ?? lookupRaw(index, src, b.calloutHandle, 'MTEXT');
    let primaryCallout = null;
    if (rawMark) {
      const text = normalizeTextValue(rawMark.v);
      const rotDeg = normalizeAngleDeg(Number.isFinite(rawMark.r) ? rawMark.r : 0);
      let projectsInsideSpan = null;
      let perpendicularDistMm = null;
      let alignedWithBeam = null;
      if (axisAngleDeg !== null && segA && segB && Array.isArray(rawMark.p)) {
        alignedWithBeam = angleDiffMod180(rotDeg, axisAngleDeg) <= 15;
        const vx = segB[0] - segA[0], vy = segB[1] - segA[1];
        const len = Math.hypot(vx, vy);
        if (len > 1) {
          const ux = vx / len, uy = vy / len;
          const proj = (rawMark.p[0] - segA[0]) * ux + (rawMark.p[1] - segA[1]) * uy;
          projectsInsideSpan = proj >= -5 && proj <= len + 5;
          perpendicularDistMm = round2(Math.abs((rawMark.p[0] - segA[0]) * (-uy) + (rawMark.p[1] - segA[1]) * ux));
        }
      }
      primaryCallout = {
        handle: String(rawMark.h).toUpperCase(),
        layer: rawMark.l,
        text,
        parsedSection: parseSectionToken(text),
        point: [round2(rawMark.p[0]), round2(rawMark.p[1])],
        rotationDeg: rotDeg,
        alignedWithBeam,
        projectsInsideSpan,
        perpendicularDistMm
      };
    }

    const nearbyCompetingCallouts = [];
    if (segA && segB && Number.isFinite(beamMinX)) {
      const searchPad = 2500;
      const texts = index.textsBySource.get(src) ?? [];
      const primaryHandle = primaryCallout?.handle ?? String(b.calloutHandle ?? '').toUpperCase();
      for (const tx of texts) {
        const th = String(tx.h ?? '').toUpperCase();
        if (th && th === primaryHandle) continue;
        const [px, py] = tx.p;
        if (px < beamMinX - searchPad || px > beamMaxX + searchPad ||
            py < beamMinY - searchPad || py > beamMaxY + searchPad) continue;
        const clean = normalizeTextValue(tx.v);
        const parsedSection = parseSectionToken(clean);
        if (!parsedSection) continue;
        const distMm = round2(pointToSegmentDistance(tx.p, segA, segB));
        if (distMm > searchPad) continue;
        const rotDeg = normalizeAngleDeg(Number.isFinite(tx.r) ? tx.r : 0);
        const angleDiff = axisAngleDeg !== null ? angleDiffMod180(rotDeg, axisAngleDeg) : null;
        nearbyCompetingCallouts.push({
          handle: th,
          layer: tx.l,
          text: clean,
          parsedSection,
          point: [round2(px), round2(py)],
          rotationDeg: rotDeg,
          distMm,
          matchesRevitSection: parsedSection === b.revitSection,
          orthogonalToBeam: angleDiff !== null && angleDiff >= 75 && angleDiff <= 105
        });
      }
      nearbyCompetingCallouts.sort((x, y) =>
        Number(y.matchesRevitSection) - Number(x.matchesRevitSection) || x.distMm - y.distMm || x.handle.localeCompare(y.handle)
      );
    }

    const ep = endpointById.get(b.elementId);
    const elevationBasis = {
      modelLevelMm: ep?.modelLevelMm ?? null,
      axisStartZMm: ep?.axisStartZMm ?? null,
      axisEndZMm: ep?.axisEndZMm ?? null,
      cadTopMm: ep?.cadTopMm ?? null,
      hasCadTopBasis: Number.isFinite(ep?.cadTopMm)
    };

    const parts = [];
    if (edgeLines.length >= 2 && edgesParallel) {
      parts.push(`边线 ${edgeLines.map(e => e.handle).join('、')} 平行，图示宽 ${drawnWidthMm} mm、跨长 ${drawnSpanMm} mm`);
    }
    if (primaryCallout) {
      parts.push(`主标注 ${primaryCallout.handle}（${primaryCallout.text}，${primaryCallout.rotationDeg}°${primaryCallout.projectsInsideSpan ? '，投影在跨内' : ''}${primaryCallout.perpendicularDistMm != null ? `，距轴线 ${primaryCallout.perpendicularDistMm} mm` : ''}）`);
    }
    const orthoRevit = nearbyCompetingCallouts.find(c => c.matchesRevitSection && c.orthogonalToBeam);
    if (orthoRevit) {
      parts.push(`邻近标注 ${orthoRevit.handle} 为 ${orthoRevit.text}（${orthoRevit.rotationDeg}°），与本梁正交，不能作为本梁截面依据`);
    }
    if (!elevationBasis.hasCadTopBasis) {
      parts.push('原图无足够梁顶标高依据，禁止从截面差推导整体抬降');
    }

    results.push({
      elementId: b.elementId,
      sourceIndex: src,
      floorKey: b.floorKey,
      sectionStatus: b.sectionStatus,
      cadSection: b.cadSection,
      revitSection: b.revitSection,
      revitType: b.revitType,
      registeredAxisMm: b.registeredAxisMm ?? null,
      edgeLines,
      edgesParallel,
      drawnWidthMm,
      drawnSpanMm,
      primaryCallout,
      nearbyCompetingCallouts: nearbyCompetingCallouts.slice(0, 5),
      elevationBasis,
      reviewNote: parts.join('；')
    });
  }

  return results;
}

function verifyFoundationEvidence(index, foundationMatching) {
  const rows = foundationMatching?.rows ?? [];
  const cadOnly = rows.filter(r => r.status === 'cad_only');
  if (!cadOnly.length) {
    return { cadOnlyCount: 0, openCapOutlines: [], axisAlignedGroups: [], unclassifiedCadOnly: [] };
  }

  const matchedModelPts = rows
    .filter(r => r.status === 'matched' && Array.isArray(r.cadXYMm) && r.cadXYMm.length >= 2)
    .map(r => r.cadXYMm);
  const mainCentroid = matchedModelPts.length
    ? [
        matchedModelPts.reduce((s, p) => s + p[0], 0) / matchedModelPts.length,
        matchedModelPts.reduce((s, p) => s + p[1], 0) / matchedModelPts.length
      ]
    : null;

  const explained = new Set();
  const openCapOutlines = [];

  // 1. Detect unclosed foundation polylines enclosing cad_only piles
  const cadOnlyPiles = cadOnly
    .map((r, idx) => ({ row: r, idx }))
    .filter(({ row }) => row.kind === 'pile' && Array.isArray(row.cadXYMm) && row.cadXYMm.length >= 2);

  for (const [src, polylines] of index.openCapsBySource.entries()) {
    const texts = index.textsBySource.get(src) ?? [];
    for (const poly of polylines) {
      const xs = poly.pts.map(p => p[0]);
      const ys = poly.pts.map(p => p[1]);
      const minX = Math.min(...xs), maxX = Math.max(...xs);
      const minY = Math.min(...ys), maxY = Math.max(...ys);
      const enclosed = cadOnlyPiles.filter(({ row, idx }) => {
        if (explained.has(idx)) return false;
        if ((row.sourceIndex ?? index.soleSource) !== src) return false;
        const [x, y] = row.cadXYMm;
        return x >= minX - 50 && x <= maxX + 50 && y >= minY - 50 && y <= maxY + 50;
      });
      if (!enclosed.length) continue;

      const endpointGapMm = round2(dist2(poly.pts[0], poly.pts.at(-1)));
      const enclosedPiles = [];
      for (const { row, idx } of enclosed) {
        explained.add(idx);
        const rawPoly = lookupRaw(index, src, row.handle, 'LWPOLYLINE') ?? lookupRaw(index, src, row.handle, 'POLYLINE');
        const rawCircle = rawPoly ? null : lookupRaw(index, src, row.handle, 'CIRCLE');
        let rawMeasuredDiameterMm = null;
        let isDoubleSemicircle = false;
        if (rawPoly && Array.isArray(rawPoly.pts) && rawPoly.pts.length === 2 &&
            rawPoly.c === true && Array.isArray(rawPoly.b) && rawPoly.b.length === 2 &&
            rawPoly.b.every(v => Math.abs(Math.abs(v) - 1) < 0.05)) {
          isDoubleSemicircle = true;
          rawMeasuredDiameterMm = round2(dist2(rawPoly.pts[0], rawPoly.pts[1]));
        } else if (rawCircle && Number.isFinite(rawCircle.r)) {
          rawMeasuredDiameterMm = round2(rawCircle.r * 2);
        }
        enclosedPiles.push({
          handle: String(row.handle ?? '').toUpperCase(),
          sourceBlock: row.sourceBlock ?? null,
          diameterMm: row.diameterMm ?? null,
          rawType: rawPoly?.t ?? rawCircle?.t ?? null,
          rawLayer: rawPoly?.l ?? rawCircle?.l ?? null,
          isDoubleSemicircle,
          rawMeasuredDiameterMm,
          cadXYMm: row.cadXYMm,
          registeredXYMm: row.registeredXYMm ?? null
        });
      }

      // Also mark any cad_only cap matching this same open handle as explained
      for (let i = 0; i < cadOnly.length; i++) {
        const r = cadOnly[i];
        if (!explained.has(i) && r.kind === 'cap' && String(r.handle ?? '').toUpperCase() === String(poly.h ?? '').toUpperCase()) {
          explained.add(i);
        }
      }

      const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
      let nearestLabel = null;
      let bestLabelDist = 4500;
      for (const tx of texts) {
        const clean = normalizeTextValue(tx.v);
        if (!CAP_LABEL_RE.test(clean)) continue;
        const d = Math.hypot(tx.p[0] - cx, tx.p[1] - cy);
        if (d < bestLabelDist) {
          bestLabelDist = d;
          nearestLabel = {
            handle: String(tx.h ?? '').toUpperCase(),
            layer: tx.l,
            text: clean,
            point: [round2(tx.p[0]), round2(tx.p[1])],
            distMm: round1(d)
          };
        }
      }

      const diametersMm = enclosedPiles.map(p => p.diameterMm).filter(Number.isFinite).sort((a, b) => a - b);
      openCapOutlines.push({
        handle: String(poly.h ?? '').toUpperCase(),
        layer: poly.l,
        cadSourceIndex: src,
        closed: false,
        vertexCount: poly.pts.length,
        endpointGapMm,
        bboxMm: [round2(minX), round2(minY), round2(maxX), round2(maxY)],
        nearestLabel,
        enclosedPiles,
        diametersMm,
        reviewNote: `${nearestLabel ? `${nearestLabel.text}（${nearestLabel.handle}）附近 ` : ''}${poly.l} 折线 ${String(poly.h ?? '').toUpperCase()} 首尾相距 ${endpointGapMm} mm（未闭合），外包范围内含 ${enclosedPiles.length} 根仅图示桩位（直径 ${diametersMm.join(' / ')} mm），需核对承台详图、转角及相邻坑壁，不能直接补成矩形。`
      });
    }
  }
  openCapOutlines.sort((a, b) => b.enclosedPiles.length - a.enclosedPiles.length || a.handle.localeCompare(b.handle));

  // 2. Detect cad_only foundation anchors aligned along a shared AXIS line
  const remaining = cadOnly
    .map((row, idx) => ({ row, idx }))
    .filter(({ idx }) => !explained.has(idx));

  const anchorMap = new Map();
  for (const { row, idx } of remaining) {
    const src = row.sourceIndex ?? 0;
    const h = String(row.handle ?? '').toUpperCase();
    const key = h ? `${src}:${h}` : `anon:${idx}`;
    if (!anchorMap.has(key)) {
      anchorMap.set(key, {
        key,
        cadSourceIndex: src,
        handle: h,
        sourceBlock: row.sourceBlock ?? null,
        cadXYMm: row.cadXYMm ?? null,
        registeredXYMm: row.registeredXYMm ?? null,
        rowIndices: [],
        items: []
      });
    }
    const anchor = anchorMap.get(key);
    anchor.rowIndices.push(idx);
    anchor.items.push(row);
    if (!anchor.cadXYMm && row.cadXYMm) anchor.cadXYMm = row.cadXYMm;
    if (!anchor.registeredXYMm && row.registeredXYMm) anchor.registeredXYMm = row.registeredXYMm;
  }

  const anchors = [...anchorMap.values()].filter(a => Array.isArray(a.cadXYMm) && a.cadXYMm.length >= 2);
  const axisAlignedGroups = [];
  const usedAnchorKeys = new Set();

  for (const orientation of ['H', 'V']) {
    const coordIdx = orientation === 'H' ? 1 : 0;
    const spanIdx = orientation === 'H' ? 0 : 1;
    const bySource = new Map();
    for (const a of anchors) {
      if (usedAnchorKeys.has(a.key)) continue;
      if (!bySource.has(a.cadSourceIndex)) bySource.set(a.cadSourceIndex, []);
      bySource.get(a.cadSourceIndex).push(a);
    }

    for (const [src, list] of bySource.entries()) {
      const sorted = [...list].sort((a, b) => a.cadXYMm[coordIdx] - b.cadXYMm[coordIdx]);
      const clusters = [];
      for (const a of sorted) {
        const last = clusters.at(-1);
        if (last && Math.abs(a.cadXYMm[coordIdx] - last.coord) <= 50) {
          last.members.push(a);
          last.coord = last.members.reduce((s, m) => s + m.cadXYMm[coordIdx], 0) / last.members.length;
        } else {
          clusters.push({ coord: a.cadXYMm[coordIdx], members: [a] });
        }
      }

      const axes = index.axesBySource.get(src) ?? [];
      const texts = index.textsBySource.get(src) ?? [];

      for (const cl of clusters) {
        if (cl.members.length < 2) continue;
        const spanCoords = cl.members.map(m => m.cadXYMm[spanIdx]);
        const minSpan = Math.min(...spanCoords), maxSpan = Math.max(...spanCoords);
        const parallelAxes = axes.filter(ln => {
          const isH = Math.abs(ln.p1[1] - ln.p2[1]) <= 1;
          const isV = Math.abs(ln.p1[0] - ln.p2[0]) <= 1;
          return orientation === 'H' ? isH : isV;
        }).map(ln => {
          const coord = (ln.p1[coordIdx] + ln.p2[coordIdx]) / 2;
          const lo = Math.min(ln.p1[spanIdx], ln.p2[spanIdx]);
          const hi = Math.max(ln.p1[spanIdx], ln.p2[spanIdx]);
          const overlap = Math.min(hi, maxSpan + 2000) - Math.max(lo, minSpan - 2000);
          return {
            handle: String(ln.h ?? '').toUpperCase(),
            layer: ln.l,
            coord: round2(coord),
            spanMm: round2(hi - lo),
            lo,
            hi,
            overlap
          };
        });

        const sharedAxisCandidates = parallelAxes
          .filter(ax => Math.abs(ax.coord - cl.coord) <= 50 && ax.overlap > 0)
          .sort((a, b) => Math.abs(a.coord - cl.coord) - Math.abs(b.coord - cl.coord) || b.spanMm - a.spanMm);
        const sharedAxis = sharedAxisCandidates[0]
          ? {
              handle: sharedAxisCandidates[0].handle,
              layer: sharedAxisCandidates[0].layer,
              orientation,
              cadCoordMm: sharedAxisCandidates[0].coord,
              spanMm: sharedAxisCandidates[0].spanMm
            }
          : null;

        let nearestInnerAxis = null;
        if (sharedAxis) {
          const towardSign = mainCentroid ? Math.sign(mainCentroid[coordIdx] - sharedAxis.cadCoordMm) : 0;
          const innerCandidates = parallelAxes
            .filter(ax => {
              if (ax.handle === sharedAxis.handle) return false;
              const delta = ax.coord - sharedAxis.cadCoordMm;
              const absD = Math.abs(delta);
              if (absD < 200 || absD > 15000 || ax.overlap <= 0) return false;
              return towardSign === 0 || Math.sign(delta) === towardSign;
            })
            .sort((a, b) => Math.abs(a.coord - sharedAxis.cadCoordMm) - Math.abs(b.coord - sharedAxis.cadCoordMm) || b.spanMm - a.spanMm);
          if (innerCandidates[0]) {
            nearestInnerAxis = {
              handle: innerCandidates[0].handle,
              layer: innerCandidates[0].layer,
              cadCoordMm: innerCandidates[0].coord,
              spacingMm: round2(Math.abs(sharedAxis.cadCoordMm - innerCandidates[0].coord))
            };
          }
        }

        const boundaryAnnotations = [];
        for (const tx of texts) {
          const clean = normalizeTextValue(tx.v);
          if (!BOUNDARY_TEXT_RE.test(clean)) continue;
          const d = Math.min(...cl.members.map(m => dist2(tx.p, m.cadXYMm)));
          if (d <= 12000) {
            boundaryAnnotations.push({
              handle: String(tx.h ?? '').toUpperCase(),
              layer: tx.l,
              text: clean,
              point: [round2(tx.p[0]), round2(tx.p[1])],
              distMm: round1(d)
            });
          }
        }
        boundaryAnnotations.sort((a, b) => a.distMm - b.distMm || a.handle.localeCompare(b.handle));

        if (!sharedAxis && !boundaryAnnotations.length) continue;

        const regCoords = cl.members
          .map(m => m.registeredXYMm?.[coordIdx])
          .filter(Number.isFinite);
        const registeredCoordMm = regCoords.length
          ? round1(regCoords.reduce((s, v) => s + v, 0) / regCoords.length)
          : null;

        const groupAnchors = cl.members.map(m => {
          usedAnchorKeys.add(m.key);
          for (const idx of m.rowIndices) explained.add(idx);
          const rawIns = lookupRaw(index,src,m.handle,'INSERT');
          const capItem = m.items.find(it => it.kind === 'cap');
          const pileItem = m.items.find(it => it.kind === 'pile');
          return {
            handle: m.handle,
            sourceBlock: m.sourceBlock,
            insertVerified: Boolean(rawIns && (!m.sourceBlock || rawIns.b === m.sourceBlock)),
            kinds: [...new Set(m.items.map(it => it.kind))].sort(),
            diameterMm: pileItem?.diameterMm ?? null,
            capShapeStatus: capItem?.shapeStatus ?? null,
            cadXYMm: m.cadXYMm,
            registeredXYMm: m.registeredXYMm
          };
        });

        const pileCount = cl.members.reduce((s, m) => s + m.items.filter(it => it.kind === 'pile').length, 0);
        const capCount = cl.members.reduce((s, m) => s + m.items.filter(it => it.kind === 'cap').length, 0);
        const sourceBlocks = [...new Set(groupAnchors.map(a => a.sourceBlock).filter(Boolean))];
        const coordLabel = orientation === 'H' ? 'Y' : 'X';
        const noteParts = [
          `${groupAnchors.map(a => a.handle).join('、')}（${sourceBlocks.join('/') || '基础'}，桩 ${pileCount}、承台 ${capCount}）`
        ];
        if (registeredCoordMm !== null) noteParts.push(`配准 ${coordLabel}=${registeredCoordMm} mm`);
        if (sharedAxis) noteParts.push(`位于轴线 ${sharedAxis.handle}`);
        if (nearestInnerAxis) noteParts.push(`距内侧轴线 ${nearestInnerAxis.handle} 为 ${nearestInnerAxis.spacingMm} mm`);
        if (boundaryAnnotations.length) {
          noteParts.push(`邻近「${boundaryAnnotations[0].text}」（${boundaryAnnotations[0].handle}）`);
        }
        noteParts.push('须核对分栋/施工界线归属，不能仅凭单条文字直接排除或判定漏建');

        axisAlignedGroups.push({
          cadSourceIndex: src,
          orientation,
          cadCoordMm: round2(cl.coord),
          registeredCoordMm,
          sharedAxis,
          nearestInnerAxis,
          boundaryAnnotations: boundaryAnnotations.slice(0, 5),
          distinctHandleCount: groupAnchors.length,
          pileCount,
          capCount,
          sourceBlocks,
          anchors: groupAnchors,
          reviewNote: noteParts.join('，') + '。'
        });
      }
    }
  }

  // 3. Any remaining unexplained cad_only rows
  const unclassifiedCadOnly = cadOnly
    .map((row, idx) => ({ row, idx }))
    .filter(({ idx }) => !explained.has(idx))
    .map(({ row }) => {
      const src = row.sourceIndex ?? 0;
      const h = String(row.handle ?? '').toUpperCase();
      const raw = ['LWPOLYLINE', 'POLYLINE', 'CIRCLE', 'INSERT'].map(t => lookupRaw(index, src, h, t)).find(Boolean) ?? null;
      return {
        kind: row.kind,
        handle: h,
        sourceBlock: row.sourceBlock ?? null,
        diameterMm: row.diameterMm ?? null,
        shapeStatus: row.shapeStatus ?? null,
        cadXYMm: row.cadXYMm ?? null,
        registeredXYMm: row.registeredXYMm ?? null,
        rawEntityFound: Boolean(raw),
        rawType: raw?.t ?? null,
        rawLayer: raw?.l ?? null
      };
    });

  return {
    cadOnlyCount: cadOnly.length,
    openCapOutlines,
    axisAlignedGroups,
    unclassifiedCadOnly
  };
}

function verifyBeamConflictEvidence(index, elementMatching) {
  const matched = elementMatching?.beams?.matchedPairs ?? [];
  const conflicts = matched.filter(p => p.sectionStatus === 'conflict');
  if (!conflicts.length) {
    return { totalMatched: 0, matchesCandidateCount: 0, outsideCandidatesCount: 0, outsideCandidates: [] };
  }
  let matchesCandidateCount = 0;
  const outsideCandidates = [];
  for (const p of conflicts) {
    const cands = (p.sectionCandidates ?? []).map(c => ({
      section: `${c.widthMm}×${c.depthMm}`,
      widthMm: c.widthMm,
      depthMm: c.depthMm,
      gapMm: c.gapMm ?? null,
      handle: c.handle ? String(c.handle).toUpperCase() : null
    }));
    const revitSec = p.revitSection ?? null;
    if (revitSec && cands.some(c => c.section === revitSec)) {
      matchesCandidateCount++;
      continue;
    }
    const edgeHandles = Array.isArray(p.edgeHandles) ? p.edgeHandles : [];
    const rawLines = edgeHandles
      .map(h => lookupRaw(index, p.sourceIndex, h, 'LINE'))
      .filter(Boolean);
    let drawnWidthMm = null;
    let drawnSpanMm = null;
    if (rawLines.length >= 2) {
      const [a, z] = rawLines;
      const dx = a.p2[0] - a.p1[0], dy = a.p2[1] - a.p1[1];
      const lenA = Math.hypot(dx, dy);
      const lenZ = Math.hypot(z.p2[0] - z.p1[0], z.p2[1] - z.p1[1]);
      if (lenA > 1) {
        const ux = dx / lenA, uy = dy / lenA;
        const midA = [(a.p1[0] + a.p2[0]) / 2, (a.p1[1] + a.p2[1]) / 2];
        const midZ = [(z.p1[0] + z.p2[0]) / 2, (z.p1[1] + z.p2[1]) / 2];
        drawnWidthMm = round2(Math.abs((midZ[0] - midA[0]) * (-uy) + (midZ[1] - midA[1]) * ux));
        drawnSpanMm = round2((lenA + lenZ) / 2);
      }
    }
    const candDesc = cands.map(c => `${c.section}${c.handle ? `(${c.handle})` : ''}`).join(' / ');
    outsideCandidates.push({
      elementId: p.elementId,
      floorKey: p.floorKey,
      revitSection: revitSec,
      revitType: p.revitType ?? '',
      drawnWidthMm,
      drawnSpanMm,
      edgeHandles: edgeHandles.map(h => String(h).toUpperCase()),
      candidates: cands,
      reviewNote: `相邻标注冲突候选为 ${candDesc}，模型截面 ${revitSec ?? '未识别'} 均不命中两侧候选，优先按原图复核本跨截面。`
    });
  }
  outsideCandidates.sort((a, b) => String(a.floorKey).localeCompare(String(b.floorKey)) || (a.elementId ?? 0) - (b.elementId ?? 0));
  return {
    totalMatched: conflicts.length,
    matchesCandidateCount,
    outsideCandidatesCount: outsideCandidates.length,
    outsideCandidates
  };
}

export function buildCadDrawingEvidence({
  structRecords = [],
  elementMatching = null,
  foundationMatching = null,
  memberEndpoints = null
} = {}) {
  if (!Array.isArray(structRecords) || !structRecords.length) return null;
  const index = indexRecords(structRecords);
  const beams = verifyBeamSectionEvidence(index, elementMatching, memberEndpoints);
  const beamConflicts = verifyBeamConflictEvidence(index, elementMatching);
  const foundation = verifyFoundationEvidence(index, foundationMatching);
  const hasFindings = beams.length > 0 ||
    beamConflicts.outsideCandidatesCount > 0 ||
    foundation.openCapOutlines.length > 0 ||
    foundation.axisAlignedGroups.length > 0 ||
    foundation.unclassifiedCadOnly.length > 0;
  return {
    schemaVersion: 1,
    hasFindings,
    beams,
    beamConflicts,
    foundation
  };
}
