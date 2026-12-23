import {
  cleanStructCadText,
  detectStructuralFrames,
  extractStructuralBeams,
  extractStructuralColumns,
  extractStructuralFoundations
} from './cad-structural-solver.mjs';

const round2 = n => Math.round(n * 100) / 100;
const round4 = n => Math.round(n * 10000) / 10000;

/**
 * Parse key concrete design rules from structural CAD notes (PKPM/YJK/16G101/22G101).
 */
export function parseStructuralDesignNotes(records = []) {
  const notes = {
    defaultSlabThicknessMm: null,
    defaultSquareColumnMm: null,
    defaultRectColumnMm: null,
    defaultSecondaryBeamMm: null,
    defaultConcreteGrades: {
      beam: null,
      slab: null,
      column: null,
      foundation: null,
      stair: null
    },
    pileDiameterMm: null,
    pileLengthMm: null,
    capHeightMm: null,
    capBottomElevationMm: null,
    basementSlabElevationMm: null,
    rawHits: []
  };

  for (const r of records) {
    if ((r?.t !== 'TEXT' && r?.t !== 'MTEXT') || !r?.v) continue;
    const text = cleanStructCadText(String(r.v)).normalize('NFKC');
    if (!text) continue;

    if (notes.defaultSlabThicknessMm === null) {
      const m = /未注[明]?板厚(?:均?为)?\s*(\d{2,3})\s*(?:mm)?/i.exec(text);
      if (m) {
        const v = Number(m[1]);
        if (v >= 80 && v <= 400) {
          notes.defaultSlabThicknessMm = v;
          notes.rawHits.push(`未注板厚=${v}mm`);
        }
      }
    }
    if (notes.defaultSquareColumnMm === null) {
      const m = /未注[明]?(?:方形)?框架柱截面(?:均?为)?\s*(\d{3,4})\s*[xX×*]\s*(\d{3,4})/i.exec(text);
      if (m) {
        notes.defaultSquareColumnMm = { widthMm: Number(m[1]), depthMm: Number(m[2]) };
        notes.rawHits.push(`未注框架柱=${m[1]}×${m[2]}mm`);
      }
    }
    if (notes.defaultRectColumnMm === null) {
      const m = /长方形柱截面(?:均?为)?\s*(\d{3,4})\s*[xX×*]\s*(\d{3,4})/i.exec(text);
      if (m) {
        notes.defaultRectColumnMm = { widthMm: Number(m[1]), depthMm: Number(m[2]) };
        notes.rawHits.push(`未注长方形柱=${m[1]}×${m[2]}mm`);
      }
    }
    if (notes.defaultSecondaryBeamMm === null) {
      const m = /未注[明]?次梁截面(?:均?为)?\s*(\d{3,4})\s*[xX×*]\s*(\d{3,4})/i.exec(text);
      if (m) {
        notes.defaultSecondaryBeamMm = { widthMm: Number(m[1]), depthMm: Number(m[2]) };
        notes.rawHits.push(`未注次梁=${m[1]}×${m[2]}mm`);
      }
    }
    if (!notes.defaultConcreteGrades.beam) {
      const m = /梁[、,和与]?板混凝土强度等级(?:均?为)?\s*(C\d{2})/i.exec(text);
      if (m) {
        notes.defaultConcreteGrades.beam = m[1].toUpperCase();
        notes.defaultConcreteGrades.slab = m[1].toUpperCase();
        notes.rawHits.push(`梁板=${m[1].toUpperCase()}`);
      }
    }
    if (!notes.defaultConcreteGrades.stair) {
      const m = /梯板混凝土强度等级(?:均?为)?\s*(C\d{2})/i.exec(text);
      if (m) {
        notes.defaultConcreteGrades.stair = m[1].toUpperCase();
        notes.rawHits.push(`梯板=${m[1].toUpperCase()}`);
      }
    }
    if (notes.pileLengthMm === null) {
      const m = /(?:有效)?桩长\s*[:：=为约]?\s*(\d+(?:\.\d+)?)\s*(mm|m)\b/i.exec(text);
      if (m) {
        const val = Number(m[1]);
        notes.pileLengthMm = m[2].toLowerCase() === 'm' ? Math.round(val * 1000) : Math.round(val);
        notes.rawHits.push(`桩长=${notes.pileLengthMm}mm`);
      }
    }
    if (notes.capHeightMm === null) {
      const m = /(?:承台高[度]?|承台厚[度]?)\s*[:：=为]?\s*(\d{3,4})\s*(?:mm)?/i.exec(text);
      if (m) {
        notes.capHeightMm = Number(m[1]);
        notes.rawHits.push(`承台高=${notes.capHeightMm}mm`);
      }
    }
  }
  return notes;
}

/**
 * Extract standalone orthogonal axis lines from a structural drawing (without requiring arch plans).
 */
export function extractStandaloneAxisGrid(records = [], { tolMm = 50, minLenMm = 3000 } = {}) {
  const xs = [];
  const ys = [];
  for (const r of records) {
    if (r?.t !== 'LINE' || !/axis|grid|轴/i.test(String(r.l ?? ''))) continue;
    const p1 = r.p1, p2 = r.p2;
    if (!Array.isArray(p1) || !Array.isArray(p2)) continue;
    const dx = Math.abs(p2[0] - p1[0]);
    const dy = Math.abs(p2[1] - p1[1]);
    if (dx <= tolMm && dy >= minLenMm) xs.push((p1[0] + p2[0]) / 2);
    else if (dy <= tolMm && dx >= minLenMm) ys.push((p1[1] + p2[1]) / 2);
  }
  const cluster = vals => {
    vals.sort((a, b) => a - b);
    const groups = [];
    for (const v of vals) {
      const last = groups[groups.length - 1];
      if (!last || v - last.mean > 150) groups.push({ sum: v, count: 1, mean: v });
      else { last.sum += v; last.count++; last.mean = last.sum / last.count; }
    }
    return groups.map(g => round2(g.mean));
  };
  const verticalXs = cluster(xs);
  const horizontalYs = cluster(ys);
  return {
    verticalCount: verticalXs.length,
    horizontalCount: horizontalYs.length,
    verticalXs,
    horizontalYs,
    hasGrid: verticalXs.length >= 2 && horizontalYs.length >= 2
  };
}

/**
 * Pair parallel LINE segments on the WALL layer into RC wall segments with thickness and length.
 */
export function extractRcWallsFromLayer(records = [], { minThicknessMm = 150, maxThicknessMm = 650, minOverlapMm = 300 } = {}) {
  const hLines = [];
  const vLines = [];
  for (const r of records) {
    if (r?.t !== 'LINE' || String(r.l ?? '').toUpperCase() !== 'WALL') continue;
    const p1 = r.p1, p2 = r.p2;
    if (!Array.isArray(p1) || !Array.isArray(p2)) continue;
    const dx = Math.abs(p2[0] - p1[0]);
    const dy = Math.abs(p2[1] - p1[1]);
    const len = Math.hypot(dx, dy);
    if (len < minOverlapMm) continue;
    if (dy <= 5) hLines.push({ y: (p1[1] + p2[1]) / 2, a: Math.min(p1[0], p2[0]), b: Math.max(p1[0], p2[0]) });
    else if (dx <= 5) vLines.push({ x: (p1[0] + p2[0]) / 2, a: Math.min(p1[1], p2[1]), b: Math.max(p1[1], p2[1]) });
  }

  const pairLines = (lines, isHorizontal) => {
    const used = new Set();
    const walls = [];
    lines.sort((u, v) => (isHorizontal ? u.y - v.y : u.x - v.x));
    for (let i = 0; i < lines.length; i++) {
      if (used.has(i)) continue;
      const l1 = lines[i];
      const pos1 = isHorizontal ? l1.y : l1.x;
      let best = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (used.has(j)) continue;
        const l2 = lines[j];
        const pos2 = isHorizontal ? l2.y : l2.x;
        const dist = pos2 - pos1;
        if (dist < minThicknessMm) continue;
        if (dist > maxThicknessMm) break;
        const lo = Math.max(l1.a, l2.a);
        const hi = Math.min(l1.b, l2.b);
        const overlap = hi - lo;
        if (overlap >= minOverlapMm) {
          if (!best || dist < best.thicknessMm) {
            best = { j, thicknessMm: Math.round(dist), lengthMm: round2(overlap), lo, hi, mid: (pos1 + pos2) / 2 };
          }
        }
      }
      if (best) {
        used.add(i);
        used.add(best.j);
        walls.push({
          orientation: isHorizontal ? 'H' : 'V',
          thicknessMm: best.thicknessMm,
          lengthMm: best.lengthMm,
          centerXMm: round2(isHorizontal ? (best.lo + best.hi) / 2 : best.mid),
          centerYMm: round2(isHorizontal ? best.mid : (best.lo + best.hi) / 2)
        });
      }
    }
    return walls;
  };

  return [...pairLines(hLines, true), ...pairLines(vLines, false)];
}

function buildLevelHeightMap(levelTable) {
  const levels = [...(levelTable?.levels ?? [])]
    .filter(l => Number.isFinite(l?.elevationMm))
    .sort((a, b) => a.elevationMm - b.elevationMm);
  const byKey = new Map();
  for (let i = 0; i < levels.length; i++) {
    const cur = levels[i];
    const next = levels[i + 1];
    const h = Number.isFinite(cur.heightToNextMm) && cur.heightToNextMm > 0
      ? cur.heightToNextMm
      : (next && next.elevationMm > cur.elevationMm ? next.elevationMm - cur.elevationMm : null);
    byKey.set(cur.floorKey, { ...cur, heightMm: h });
  }
  return { levels, byKey };
}

function inferFrameFloorFromElevation(records, levelMap) {
  if (!levelMap.levels.length) return null;
  const counts = new Map();
  for (const r of records) {
    if ((r?.t !== 'TEXT' && r?.t !== 'MTEXT') || !r?.v) continue;
    const v = cleanStructCadText(String(r.v)).trim();
    if (!/^[+-]?\d{1,2}\.\d{3}$/.test(v)) continue;
    const mm = Number(v) * 1000;
    // Match structural top elevation (typically arch elevation - 50mm) within ±200mm
    let best = null, bestDiff = Infinity;
    for (const lv of levelMap.levels) {
      const diff = Math.abs((lv.elevationMm - 50) - mm);
      const diffExact = Math.abs(lv.elevationMm - mm);
      const d = Math.min(diff, diffExact);
      if (d < bestDiff && d <= 200) { best = lv.floorKey; bestDiff = d; }
    }
    if (best) counts.set(best, (counts.get(best) ?? 0) + 1);
  }
  if (!counts.size) return null;
  // Pick highest-frequency matched floor (break ties toward higher floor)
  let pick = null, maxCnt = 0;
  for (const [fk, cnt] of counts.entries()) {
    const elev = levelMap.byKey.get(fk)?.elevationMm ?? -Infinity;
    const pickElev = pick ? (levelMap.byKey.get(pick)?.elevationMm ?? -Infinity) : -Infinity;
    if (cnt > maxCnt || (cnt === maxCnt && elev > pickElev)) { pick = fk; maxCnt = cnt; }
  }
  return pick;
}

function matchColumnPlanToFloors(frame, levelMap) {
  const title = cleanStructCadText(String(frame.rawTitle ?? '')).normalize('NFKC');
  const { levels } = levelMap;
  if (!levels.length) return [];

  if (/地下室|负一|B1/i.test(title)) {
    const b1 = levels.find(l => l.floorKey === 'B1');
    return b1 ? [b1.floorKey] : ['B1'];
  }
  const elevRange = /([+-]?\d+\.\d{2,3})\s*[~～-]\s*([+-]?\d+\.\d{2,3})/.exec(title);
  if (elevRange) {
    const lowMm = Number(elevRange[1]) * 1000 - 200;
    const highMm = Number(elevRange[2]) * 1000 - 200;
    const matched = levels
      .filter(l => l.floorKey !== 'RF' && l.floorKey !== 'MRF' && l.elevationMm >= lowMm && l.elevationMm < highMm)
      .map(l => l.floorKey);
    if (matched.length) return matched;
  }
  const aboveMatch = /([+-]?\d+\.\d{2,3})\s*(?:m|米)?\s*标高以上/i.exec(title);
  if (aboveMatch) {
    const minMm = Number(aboveMatch[1]) * 1000 - 200;
    const matched = levels
      .filter(l => l.floorKey !== 'RF' && l.floorKey !== 'MRF' && l.elevationMm >= minMm)
      .map(l => l.floorKey);
    if (matched.length) return matched;
  }
  if (frame.floorKey) return [frame.floorKey];
  return [];
}

function computeFrameBounds(records) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let pts = 0;
  for (const r of records) {
    if (r?.l === 'BEAM' || r?.l === 'COLU' || r?.l === 'COL') {
      if (r.t === 'LINE' && Array.isArray(r.p1) && Array.isArray(r.p2)) {
        for (const p of [r.p1, r.p2]) {
          if (Number.isFinite(p[0]) && Number.isFinite(p[1])) {
            minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
            minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
            pts++;
          }
        }
      } else if (r.t === 'LWPOLYLINE' && Array.isArray(r.pts)) {
        for (const p of r.pts) {
          if (Number.isFinite(p[0]) && Number.isFinite(p[1])) {
            minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
            minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
            pts++;
          }
        }
      }
    }
  }
  if (pts < 4 || !Number.isFinite(maxX - minX) || maxX <= minX || maxY <= minY) return null;
  return {
    minXMm: round2(minX), maxXMm: round2(maxX),
    minYMm: round2(minY), maxYMm: round2(maxY),
    widthMm: round2(maxX - minX),
    depthMm: round2(maxY - minY),
    areaM2: round2(((maxX - minX) * (maxY - minY)) / 1e6)
  };
}

/**
 * Deterministic standalone structural CAD concrete takeoff engine.
 * Reuses cad-structural-solver.mjs directly; never requires arch plans to produce estimates.
 */
export function estimateStructuralConcreteFromCad(structRecords = [], options = {}) {
  const {
    levelTable = null,
    slabThicknessOverrideMm = null,
    roofThicknessOverrideMm = null,
    includeUnannotatedBeams = true,
    filterUnannotatedArtifacts = true,
    maxUnannotatedBeamWidthMm = 600,
    minUnannotatedBeamSpanMm = 1000,
    maxUnannotatedBeamSpanMm = 15000,
    maxSaneBeamSpanMm = 24000,
    pileLengthOverrideMm = null,
    capHeightOverrideMm = null
  } = options;

  const notes = parseStructuralDesignNotes(structRecords);
  const axisGrid = extractStandaloneAxisGrid(structRecords);
  const levelMap = buildLevelHeightMap(levelTable);
  const frames = detectStructuralFrames(structRecords, { includeFoundation: true });

  const defaultSecBeam = notes.defaultSecondaryBeamMm ?? { widthMm: 200, depthMm: 400 };
  const slabThkMm = Number.isFinite(slabThicknessOverrideMm) && slabThicknessOverrideMm > 0
    ? slabThicknessOverrideMm
    : notes.defaultSlabThicknessMm;
  const roofThkMm = Number.isFinite(roofThicknessOverrideMm) && roofThicknessOverrideMm > 0
    ? roofThicknessOverrideMm
    : slabThkMm;

  // --- Beams & Slabs / Roofs ---
  const beamFrames = [];
  const beamItems = [];
  let beamCount = 0;
  let beamExplicitCount = 0;
  let beamFallbackCount = 0;
  let beamSteelSkipped = 0;
  let beamExplicitVolumeM3 = 0;
  let beamFallbackVolumeM3 = 0;
  let beamTotalLengthM = 0;
  let beamExplicitDepthLenMm = 0;
  let beamExplicitLenMm = 0;
  let beamArtifactSkipped = 0;
  let beamArtifactWideSkipped = 0;
  let beamArtifactSpanSkipped = 0;
  let beamArtifactSkippedVolM3 = 0;
  const oversizedSpans = [];
  const beamByFloor = {};

  const slabFrames = [];
  let slabEnvelopeVolumeM3 = 0;
  const slabByFloor = {};

  const roofFrames = [];
  let roofEnvelopeVolumeM3 = 0;
  const roofByFloor = {};

  for (const frame of frames) {
    if (frame.planKind !== 'beam_plan') continue;
    const rawBeams = extractStructuralBeams(frame.records);
    const list = Array.isArray(rawBeams) ? rawBeams : (rawBeams?.beams ?? []);
    if (list.length < 10) continue;

    const fk = frame.floorKey ?? inferFrameFloorFromElevation(frame.records, levelMap);
    const isRoof = fk === 'RF' || fk === 'MRF' || /屋面|屋顶/.test(String(frame.rawTitle ?? ''));
    const bounds = computeFrameBounds(frame.records);

    let fExpCnt = 0, fFbCnt = 0, fExpVol = 0, fFbVol = 0, fLenM = 0;
    for (const b of list) {
      if (b.materialHint === 'steel') { beamSteelSkipped++; continue; }
      const spanMm = Number.isFinite(b.spanMm) && b.spanMm > 0
        ? b.spanMm
        : Math.hypot((b.x2 ?? 0) - (b.x1 ?? 0), (b.y2 ?? 0) - (b.y1 ?? 0));
      if (!(spanMm > 100)) continue;
      if (spanMm > maxSaneBeamSpanMm && oversizedSpans.length < 10) {
        oversizedSpans.push({
          floorKey: fk, title: frame.rawTitle, spanMm: Math.round(spanMm),
          widthMm: b.widthMm ?? b.geometricWidthMm ?? null, depthMm: b.depthMm ?? null,
          xMm: Math.round(b.x1 ?? 0), yMm: Math.round(b.y1 ?? 0)
        });
      }
      let w, d, explicit;
      if (Number.isFinite(b.widthMm) && b.widthMm > 0 && Number.isFinite(b.depthMm) && b.depthMm > 0) {
        w = b.widthMm; d = b.depthMm; explicit = true;
        const v = (spanMm * w * d) / 1e9;
        fExpCnt++; fExpVol += v; beamExplicitCount++; beamExplicitVolumeM3 += v;
        beamExplicitDepthLenMm += d * spanMm; beamExplicitLenMm += spanMm;
      } else if (includeUnannotatedBeams) {
        w = (Number.isFinite(b.geometricWidthMm) && b.geometricWidthMm >= 120 && b.geometricWidthMm <= 1200)
          ? b.geometricWidthMm : defaultSecBeam.widthMm;
        d = defaultSecBeam.depthMm; explicit = false;
        const isWideArtifact = filterUnannotatedArtifacts && w > maxUnannotatedBeamWidthMm;
        const isSpanArtifact = filterUnannotatedArtifacts && (spanMm > maxUnannotatedBeamSpanMm || spanMm < minUnannotatedBeamSpanMm);
        if (isWideArtifact || isSpanArtifact) {
          beamArtifactSkipped++;
          if (isWideArtifact) beamArtifactWideSkipped++;
          else beamArtifactSpanSkipped++;
          beamArtifactSkippedVolM3 += (spanMm * w * d) / 1e9;
          continue;
        }
        const v = (spanMm * w * d) / 1e9;
        fFbCnt++; fFbVol += v; beamFallbackCount++; beamFallbackVolumeM3 += v;
      } else continue;
      const lenM = spanMm / 1000;
      fLenM += lenM;
      beamTotalLengthM += lenM;
      beamCount++;

      if (beamItems.length < 3000) {
        beamItems.push({
          floorKey: fk,
          frameMinXMm: bounds?.minXMm ?? null,
          frameMinYMm: bounds?.minYMm ?? null,
          centerXMm: round2(((b.x1 ?? 0) + (b.x2 ?? 0)) / 2),
          centerYMm: round2(((b.y1 ?? 0) + (b.y2 ?? 0)) / 2),
          dx: round2(Math.abs((b.x2 ?? 0) - (b.x1 ?? 0))),
          dy: round2(Math.abs((b.y2 ?? 0) - (b.y1 ?? 0))),
          spanMm: round2(spanMm),
          widthMm: w,
          depthMm: d,
          explicitSection: explicit
        });
      }
    }

    beamFrames.push({
      floorKey: fk, title: frame.rawTitle, isRoof,
      bounds,
      beamCount: fExpCnt + fFbCnt, explicitCount: fExpCnt, fallbackCount: fFbCnt,
      lengthM: round2(fLenM), explicitVolumeM3: round2(fExpVol), fallbackVolumeM3: round2(fFbVol),
      grossVolumeM3: round2(fExpVol + fFbVol)
    });
    if (fk) beamByFloor[fk] = round2((beamByFloor[fk] ?? 0) + fExpVol + fFbVol);

    if (bounds && bounds.areaM2 > 10 && bounds.areaM2 < 20000) {
      if (isRoof && roofThkMm) {
        const estVol = bounds.areaM2 * (roofThkMm / 1000);
        roofEnvelopeVolumeM3 += estVol;
        roofFrames.push({ floorKey: fk ?? 'RF', title: frame.rawTitle, envelopeAreaM2: bounds.areaM2, thicknessMm: roofThkMm, grossVolumeM3: round2(estVol) });
        const rKey = fk ?? 'RF';
        roofByFloor[rKey] = round2((roofByFloor[rKey] ?? 0) + estVol);
      } else if (slabThkMm) {
        const estVol = bounds.areaM2 * (slabThkMm / 1000);
        slabEnvelopeVolumeM3 += estVol;
        slabFrames.push({ floorKey: fk, title: frame.rawTitle, envelopeAreaM2: bounds.areaM2, thicknessMm: slabThkMm, grossVolumeM3: round2(estVol) });
        if (fk) slabByFloor[fk] = round2((slabByFloor[fk] ?? 0) + estVol);
      }
    }
  }

  // --- Columns & RC Shear/Basement Walls ---
  const columnFrames = [];
  const columnItems = [];
  let columnTotalInstances = 0;
  let columnGrossVolumeM3 = 0;
  let columnUnboundFrames = 0;
  const columnByFloor = {};

  let rcWallCount = 0;
  let rcWallLengthM = 0;
  let rcWallGrossVolumeM3 = 0;
  const rcWallByFloor = {};

  for (const frame of frames) {
    if (frame.planKind !== 'column_plan') continue;
    const rawCols = extractStructuralColumns(frame.records);
    const cols = Array.isArray(rawCols) ? rawCols : (rawCols?.columns ?? []);
    const bounds = computeFrameBounds(frame.records);
    const floorKeys = matchColumnPlanToFloors(frame, levelMap);

    // Extract RC basement / shear walls on WALL layer inside this column/wall plan
    const wallSegs = extractRcWallsFromLayer(frame.records);
    if (wallSegs.length > 0 && floorKeys.length > 0) {
      for (const fk of floorKeys) {
        const hMm = levelMap.byKey.get(fk)?.heightMm ?? null;
        if (!Number.isFinite(hMm) || hMm <= 0) continue;
        let wVol = 0;
        for (const ws of wallSegs) {
          wVol += (ws.lengthMm * ws.thicknessMm * hMm) / 1e9;
          rcWallLengthM += ws.lengthMm / 1000;
          rcWallCount++;
        }
        rcWallGrossVolumeM3 += wVol;
        rcWallByFloor[fk] = round2((rcWallByFloor[fk] ?? 0) + wVol);
      }
    }

    if (!cols.length) continue;
    if (!floorKeys.length) {
      columnUnboundFrames++;
      columnFrames.push({ title: frame.rawTitle, columnCountPerFloor: cols.length, floorKeys: [], status: 'unmatched_floor_height', grossVolumeM3: 0 });
      continue;
    }
    let frameVol = 0;
    const areaPerFloorM2 = cols.reduce((sum, c) => {
      const w = Number.isFinite(c.widthMm) && c.widthMm > 0 ? c.widthMm : (notes.defaultSquareColumnMm?.widthMm ?? 0);
      const d = Number.isFinite(c.depthMm) && c.depthMm > 0 ? c.depthMm : (notes.defaultSquareColumnMm?.depthMm ?? 0);
      return sum + (w * d) / 1e6;
    }, 0);
    for (const fk of floorKeys) {
      const hMm = levelMap.byKey.get(fk)?.heightMm ?? null;
      if (!Number.isFinite(hMm) || hMm <= 0) continue;
      const vol = areaPerFloorM2 * (hMm / 1000);
      frameVol += vol;
      columnTotalInstances += cols.length;
      columnByFloor[fk] = round2((columnByFloor[fk] ?? 0) + vol);
      for (const c of cols) {
        if (columnItems.length < 1500) {
          columnItems.push({
            floorKey: fk,
            frameMinXMm: bounds?.minXMm ?? null,
            frameMinYMm: bounds?.minYMm ?? null,
            centerXMm: round2(c.cx ?? 0),
            centerYMm: round2(c.cy ?? 0),
            widthMm: c.widthMm ?? notes.defaultSquareColumnMm?.widthMm ?? null,
            depthMm: c.depthMm ?? notes.defaultSquareColumnMm?.depthMm ?? null,
            alternateSections: Array.isArray(c.alternateSections) && c.alternateSections.length ? c.alternateSections : undefined,
            code: c.code ?? null
          });
        }
      }
    }
    columnGrossVolumeM3 += frameVol;
    columnFrames.push({
      title: frame.rawTitle, columnCountPerFloor: cols.length, floorKeys, bounds,
      crossSectionAreaM2: round4(areaPerFloorM2), grossVolumeM3: round2(frameVol),
      status: frameVol > 0 ? 'estimated' : 'missing_level_height'
    });
  }

  // --- Foundations ---
  const fInv = extractStructuralFoundations(structRecords);
  const pileLenMm = pileLengthOverrideMm ?? notes.pileLengthMm;
  const capHMm = capHeightOverrideMm ?? notes.capHeightMm;
  const capBlockCount = structRecords.filter(r => r?.t === 'INSERT' && /^CT\d+/i.test(String(r.b ?? ''))).length;
  let foundationVolumeM3 = null;
  const foundationMissing = [];
  if ((fInv?.pileCount ?? 0) > 0 && !Number.isFinite(pileLenMm)) {
    foundationMissing.push(`桩 ${fInv.pileCount} 根缺桩长/表一（可能为独立图块或外部参照）`);
  }
  if ((fInv?.capCount ?? 0) > 0 && !Number.isFinite(capHMm)) {
    foundationMissing.push(`承台 ${fInv.capCount} 个（含CT图块 ${capBlockCount} 个）缺承台高度参数`);
  }
  if (foundationMissing.length === 0 && ((fInv?.pileCount ?? 0) > 0 || (fInv?.capCount ?? 0) > 0)) {
    let fVol = 0;
    if (fInv.pileCount > 0 && fInv.pileDiametersMm?.[0] && pileLenMm) {
      const rM = fInv.pileDiametersMm[0] / 2000;
      fVol += Math.PI * rM * rM * (pileLenMm / 1000) * fInv.pileCount;
    }
    if (fInv.capCount > 0 && capHMm && Array.isArray(fInv.caps)) {
      for (const cap of fInv.caps) {
        if (cap.rectangle?.widthMm && cap.rectangle?.depthMm) {
          fVol += (cap.rectangle.widthMm * cap.rectangle.depthMm * capHMm) / 1e9;
        }
      }
    }
    if (fVol > 0) foundationVolumeM3 = round2(fVol);
  }

  const beamGrossTotal = beamExplicitVolumeM3 + beamFallbackVolumeM3;
  const avgExplicitBeamDepthMm = beamExplicitLenMm > 0 ? beamExplicitDepthLenMm / beamExplicitLenMm : null;
  const hasPhysicsSlabOverlap = Number.isFinite(slabThkMm) && slabThkMm > 0 && Number.isFinite(avgExplicitBeamDepthMm) && avgExplicitBeamDepthMm > 0;
  const beamDeductionFactor = hasPhysicsSlabOverlap
    ? Number((1 - Math.min(0.24, Math.max(0.08, slabThkMm / avgExplicitBeamDepthMm))).toFixed(3))
    : 0.92;
  const beamDeductionNote = hasPhysicsSlabOverlap
    ? `毛体积 = Σ(b×h×L)；物理参考净量按 1 - 板厚(${slabThkMm}mm)/明标梁均高(${round2(avgExplicitBeamDepthMm)}mm) = ${beamDeductionFactor} 扣减梁板重叠（范围 0.76~0.92）`
    : '毛体积 = Σ(b×h×L)；国标参考净量按 0.92 折减估算梁柱节点重叠';
  const beamNetRef = beamGrossTotal * beamDeductionFactor;
  const colNetRef = columnGrossVolumeM3 * 1.0;
  const slabNetRef = slabEnvelopeVolumeM3 * 0.90;
  const roofNetRef = roofEnvelopeVolumeM3 * 0.95;
  const rcWallNetRef = rcWallGrossVolumeM3 * 0.92;

  return {
    schemaVersion: 2,
    notes,
    axisGrid,
    frameCount: frames.length,
    beamTakeoff: {
      frameCount: beamFrames.length,
      count: beamCount,
      explicitCount: beamExplicitCount,
      fallbackCount: beamFallbackCount,
      steelSkippedCount: beamSteelSkipped,
      artifactFilter: {
        enabled: filterUnannotatedArtifacts,
        maxWidthMm: maxUnannotatedBeamWidthMm,
        minSpanMm: minUnannotatedBeamSpanMm,
        maxSpanMm: maxUnannotatedBeamSpanMm,
        skippedCount: beamArtifactSkipped,
        skippedWideCount: beamArtifactWideSkipped,
        skippedSpanCount: beamArtifactSpanSkipped,
        skippedVolumeM3: round2(beamArtifactSkippedVolM3)
      },
      totalLengthM: round2(beamTotalLengthM),
      explicitGrossVolumeM3: round2(beamExplicitVolumeM3),
      fallbackGrossVolumeM3: round2(beamFallbackVolumeM3),
      grossVolumeM3: round2(beamGrossTotal),
      deductionFactor: beamDeductionFactor,
      avgExplicitDepthMm: avgExplicitBeamDepthMm !== null ? round2(avgExplicitBeamDepthMm) : null,
      netDeductedReferenceM3: round2(beamNetRef),
      deductionNote: beamDeductionNote,
      oversizedSpans,
      frames: beamFrames,
      byFloor: beamByFloor,
      items: beamItems
    },
    columnTakeoff: {
      frameCount: columnFrames.length,
      unboundFrameCount: columnUnboundFrames,
      instanceCount: columnTotalInstances,
      grossVolumeM3: round2(columnGrossVolumeM3),
      netDeductedReferenceM3: round2(colNetRef),
      deductionNote: '柱通高按各层层高×柱截面面积计算，节点区归柱计（系数 1.00）',
      frames: columnFrames,
      byFloor: columnByFloor,
      items: columnItems
    },
    slabTakeoff: {
      frameCount: slabFrames.length,
      defaultThicknessMm: slabThkMm,
      grossEnvelopeVolumeM3: round2(slabEnvelopeVolumeM3),
      netDeductedReferenceM3: round2(slabNetRef),
      deductionNote: '按主体楼层梁板平面外包面积×未注板厚估算（已分离屋面层；未精确扣除中庭/楼梯洞口）',
      frames: slabFrames,
      byFloor: slabByFloor
    },
    roofTakeoff: {
      frameCount: roofFrames.length,
      defaultThicknessMm: roofThkMm,
      grossEnvelopeVolumeM3: round2(roofEnvelopeVolumeM3),
      netDeductedReferenceM3: round2(roofNetRef),
      deductionNote: '按屋面结构平面外包面积×未注板厚估算（不含女儿墙/泛水/保温层）',
      frames: roofFrames,
      byFloor: roofByFloor
    },
    rcWallTakeoff: {
      count: rcWallCount,
      totalLengthM: round2(rcWallLengthM),
      grossVolumeM3: round2(rcWallGrossVolumeM3),
      netDeductedReferenceM3: round2(rcWallNetRef),
      deductionNote: '由 WALL 图层成对平行线×对应层高计算（净参按 0.92 估算洞口与暗柱重叠扣减）',
      byFloor: rcWallByFloor
    },
    foundationTakeoff: {
      pileCount: fInv?.pileCount ?? 0,
      pileDiametersMm: fInv?.pileDiametersMm ?? [],
      capCount: fInv?.capCount ?? 0,
      capBlockCount,
      distinctCalloutCodes: fInv?.distinctCalloutCodes ?? [],
      volumeM3: foundationVolumeM3,
      missingBasis: foundationMissing
    }
  };
}
