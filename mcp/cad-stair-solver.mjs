import { readCadText } from './local-files.mjs';

function round2(v) {
  return Math.round(v * 100) / 100;
}

function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

export function cleanStairCadText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\\P/g, ' ')
    .replace(/\\~/g, ' ')
    .replace(/\{\\[^;]*;|\\[A-Za-z][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .replace(/%%[uUcCdDpP]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getType(rec) {
  return String(rec?.t ?? rec?.type ?? '').toUpperCase();
}

function getLayer(rec) {
  return String(rec?.l ?? rec?.layer ?? '').trim();
}

function getPoint(rec) {
  const p = rec?.p ?? rec?.pos ?? rec?.c;
  if (Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) return [p[0], p[1]];
  if (Number.isFinite(rec?.x) && Number.isFinite(rec?.y)) return [rec.x, rec.y];
  return null;
}

function getLine(rec) {
  if (Array.isArray(rec?.p1) && Array.isArray(rec?.p2) &&
      Number.isFinite(rec.p1[0]) && Number.isFinite(rec.p1[1]) &&
      Number.isFinite(rec.p2[0]) && Number.isFinite(rec.p2[1])) {
    return [rec.p1[0], rec.p1[1], rec.p2[0], rec.p2[1]];
  }
  if (Number.isFinite(rec?.x1) && Number.isFinite(rec?.y1) && Number.isFinite(rec?.x2) && Number.isFinite(rec?.y2)) {
    return [rec.x1, rec.y1, rec.x2, rec.y2];
  }
  return null;
}

function getPoly(rec) {
  const pts = rec?.pts ?? rec?.points ?? rec?.vertices;
  if (!Array.isArray(pts) || pts.length < 2) return null;
  const out = [];
  for (const pt of pts) {
    if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) out.push([pt[0], pt[1]]);
    else if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) out.push([pt.x, pt.y]);
  }
  return out.length >= 2 ? out : null;
}

function getBBox(rec) {
  const t = getType(rec);
  if (t === 'LINE') {
    const ep = getLine(rec);
    if (!ep) return null;
    return [Math.min(ep[0], ep[2]), Math.min(ep[1], ep[3]), Math.max(ep[0], ep[2]), Math.max(ep[1], ep[3])];
  }
  if (t === 'LWPOLYLINE' || t === 'POLYLINE') {
    const pts = getPoly(rec);
    if (!pts) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    return [minX, minY, maxX, maxY];
  }
  const pt = getPoint(rec);
  if (!pt) return null;
  const r = t === 'CIRCLE' && Number.isFinite(rec.r) ? Math.abs(rec.r) : 0;
  return [pt[0] - r, pt[1] - r, pt[0] + r, pt[1] + r];
}

// ---------------------------------------------------------------------------
// 1. Universal Baseline Text Token Merger (reconstructs split TArch/AutoCAD text)
// ---------------------------------------------------------------------------

function estimateTokenWidth(text, height) {
  const h = height > 0 ? height : 200;
  let w = 0;
  for (const ch of text) {
    w += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? h * 1.0 : h * 0.62;
  }
  return w;
}

/**
 * Merge adjacent single-line TEXT/MTEXT primitives sharing the same horizontal
 * baseline (typical of TArch exploded captions like ["楼梯", "LT13", "标高", "9.900", "平面详图"]
 * or split spot elevations ["9.880", "(", "建", ")"]).
 */
export function mergeBaselineTextTokens(records, options = {}) {
  const maxGapFactor = options.maxGapFactor ?? 4.5;
  const yTolFactor = options.yTolFactor ?? 0.6;

  const tokens = [];
  for (const r of records) {
    const t = getType(r);
    if (t !== 'TEXT' && t !== 'MTEXT') continue;
    const pt = getPoint(r);
    if (!pt) continue;
    const text = cleanStairCadText(r.v ?? r.text);
    if (!text) continue;
    const rot = Number.isFinite(r.r) ? ((r.r % 360) + 360) % 360 : 0;
    // Only merge near-horizontal tokens (within 5 deg of 0 or 360)
    const horizontal = rot <= 5 || rot >= 355;
    const ht = Number.isFinite(r.ht ?? r.h) && (r.ht ?? r.h) > 0 ? (r.ht ?? r.h) : 200;
    tokens.push({ text, x: pt[0], y: pt[1], ht, layer: getLayer(r), horizontal, rot });
  }

  const horiz = tokens.filter(t => t.horizontal).sort((a, b) => b.y - a.y || a.x - b.x);
  const nonHoriz = tokens.filter(t => !t.horizontal).map(t => ({
    text: t.text,
    x: t.x,
    y: t.y,
    minX: t.x,
    maxX: t.x,
    ht: t.ht,
    layer: t.layer,
    tokenCount: 1
  }));

  // Group horizontal tokens into baseline rows
  const rows = [];
  for (const tok of horiz) {
    const row = rows.find(r => Math.abs(r.y - tok.y) <= Math.max(r.maxHt, tok.ht) * yTolFactor);
    if (row) {
      row.items.push(tok);
      row.maxHt = Math.max(row.maxHt, tok.ht);
    } else {
      rows.push({ y: tok.y, maxHt: tok.ht, items: [tok] });
    }
  }

  const merged = [...nonHoriz];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    let cur = null;
    for (const tok of row.items) {
      if (!cur) {
        cur = {
          parts: [tok.text],
          minX: tok.x,
          lastEndX: tok.x + estimateTokenWidth(tok.text, tok.ht),
          y: tok.y,
          ht: tok.ht,
          layer: tok.layer
        };
        continue;
      }
      const refHt = Math.max(cur.ht, tok.ht);
      const gap = tok.x - cur.lastEndX;
      // Avoid merging vastly different font heights (e.g. 263 caption vs 131 note)
      const heightRatio = Math.max(cur.ht, tok.ht) / Math.max(1, Math.min(cur.ht, tok.ht));
      if (gap <= refHt * maxGapFactor && gap >= -refHt * 1.5 && heightRatio <= 1.8) {
        cur.parts.push(tok.text);
        cur.lastEndX = Math.max(cur.lastEndX, tok.x + estimateTokenWidth(tok.text, tok.ht));
        cur.ht = Math.max(cur.ht, tok.ht);
      } else {
        const joined = joinMergedTokens(cur.parts);
        merged.push({
          text: joined,
          x: round2((cur.minX + cur.lastEndX) * 0.5),
          y: round2(cur.y),
          minX: round2(cur.minX),
          maxX: round2(cur.lastEndX),
          ht: round2(cur.ht),
          layer: cur.layer,
          tokenCount: cur.parts.length
        });
        cur = {
          parts: [tok.text],
          minX: tok.x,
          lastEndX: tok.x + estimateTokenWidth(tok.text, tok.ht),
          y: tok.y,
          ht: tok.ht,
          layer: tok.layer
        };
      }
    }
    if (cur) {
      const joined = joinMergedTokens(cur.parts);
      merged.push({
        text: joined,
        x: round2((cur.minX + cur.lastEndX) * 0.5),
        y: round2(cur.y),
        minX: round2(cur.minX),
        maxX: round2(cur.lastEndX),
        ht: round2(cur.ht),
        layer: cur.layer,
        tokenCount: cur.parts.length
      });
    }
  }
  return merged;
}

function joinMergedTokens(parts) {
  let out = '';
  for (const p of parts) {
    if (!out) { out = p; continue; }
    // Keep punctuation tight: (建), 9.880(建)
    if (/^[()（）\[\].,。，：:]$/.test(p) || /[（(\[]$/.test(out)) {
      out += p;
    } else if (/[\u4e00-\u9fff]$/.test(out) && /^[\u4e00-\u9fff]/.test(p)) {
      out += p;
    } else {
      out += ' ' + p;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// 2. Stair Caption & Step-Formula Callout Parsers
// ---------------------------------------------------------------------------

const CN_NUM = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 首: 1, 底: 1 };
function parseCnNum(tok) {
  const s = String(tok || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.includes('十')) {
    const [a, b] = s.split('十');
    const v = (a ? (CN_NUM[a] ?? NaN) : 1) * 10 + (b ? (CN_NUM[b] ?? NaN) : 0);
    return Number.isFinite(v) ? v : null;
  }
  return Object.hasOwn(CN_NUM, s) ? CN_NUM[s] : null;
}

/**
 * Parse stair captions ("楼梯 LT13 标高 9.900 平面详图", "楼梯 LT11 四层平面详图",
 * "#1楼梯 剖面详图", "ST-1 2F STAIR PLAN") and step-count formulas ("12×280=3360", "16踏").
 */
export function parseStairCallout(rawText) {
  const text = cleanStairCadText(rawText);
  if (!text || text.length > 80) return null;

  // Step formula callouts: 12×280=3360, 11x260, 14T@280, 16踏
  const stepMatch = /\b(\d{1,2})\s*[xX×*@]\s*(\d{3})(?:\s*=\s*(\d{3,5}))?\b/.exec(text);
  if (stepMatch) {
    const count = Number(stepMatch[1]);
    const stepMm = Number(stepMatch[2]);
    if (count >= 2 && count <= 40 && stepMm >= 120 && stepMm <= 450) {
      return {
        kind: 'step_formula',
        count,
        stepMm,
        totalMm: stepMatch[3] ? Number(stepMatch[3]) : count * stepMm,
        isRiserFormula: stepMm < 200,
        isTreadFormula: stepMm >= 200,
        rawText: text
      };
    }
  }

  // Direction indicator: 上 / 下 / UP / DN
  if (/^(?:上|下|UP|DN|DOWN)$/i.test(text)) {
    return {
      kind: 'direction',
      direction: /^(?:上|UP)$/i.test(text) ? 'up' : 'down',
      rawText: text
    };
  }

  // Spot elevation: 9.880(建), +7.500, -3.000(结), ±0.000
  const elevMatch = /^([±+-]?\d{1,2}\.\d{3})(?:\s*[（(]([建结])[）)])?$/.exec(text);
  if (elevMatch) {
    const numStr = elevMatch[1].replace('±', '');
    const val = Number(numStr);
    if (Number.isFinite(val) && val >= -30 && val <= 300) {
      return {
        kind: 'spot_elevation',
        elevationMm: Math.round(val * 1000),
        disciplineTag: elevMatch[2] === '结' ? 'struct' : (elevMatch[2] === '建' ? 'arch' : 'unknown'),
        rawText: text
      };
    }
  }

  // Exclude prose / code notes when classifying stair drawing titles
  if (/[。，、；]|不低于|参见|做法|规范|无障碍|滑溜|交接处/u.test(text)) return null;

  const isStairTitle = /(?:楼梯|LT\s*\d+|ST-?\d+|STAIR)/i.test(text) && /(?:平面|剖面|详图|大样|PLAN|SECTION)/i.test(text);
  if (!isStairTitle) return null;

  const scope = /剖面|SECTION/i.test(text) ? 'section' : (/平面|PLAN/i.test(text) ? 'plan' : 'detail');

  // Extract stair identifier (LT13, LT5&LT6, #14楼梯, #3室内楼梯, ST-1)
  let stairId = null;
  const idMatch = /(?:\b(LT\d+(?:\s*[&、/]\s*LT\d+)?|ST-?\d+|DT\d+(?:\s*[&、/]\s*DT\d+)?)|(#\d+\s*(?:室外|室内)?楼梯))/i.exec(text);
  if (idMatch) stairId = (idMatch[1] || idMatch[2]).replace(/\s+/g, '').toUpperCase();
  else if (/室内楼梯/u.test(text)) stairId = 'INDOOR_STAIR';
  else if (/室外楼梯/u.test(text)) stairId = 'OUTDOOR_STAIR';

  // Extract elevation (标高 9.900 / -3.000 标高)
  let elevationMm = null;
  const capElev = /(?:标高\s*([±+-]?\d{1,2}\.\d{3})|([±+-]?\d{1,2}\.\d{3})\s*标高)/u.exec(text);
  if (capElev) {
    const v = Number((capElev[1] || capElev[2]).replace('±', ''));
    if (Number.isFinite(v)) elevationMm = Math.round(v * 1000);
  }

  // Extract floor key (四层平面详图 / 地下一层 / 2F / 屋面)
  let floorKey = null;
  const bm = /(?:地下|负)([一二三四五六七八九十\d]+)层|\bB(\d{1,2})F?\b|(?<![A-Z0-9])-(\d{1,2})F\b/iu.exec(text);
  if (bm) floorKey = `B${parseCnNum(bm[1] || bm[2] || bm[3]) || 1}`;
  else if (/屋面|ROOF|\bRF\b/iu.test(text)) floorKey = 'RF';
  else {
    const fm = /([一二三四五六七八九十首底\d]+)\s*层|\b(\d{1,2})\s*F\b/iu.exec(text);
    if (fm) {
      const n = parseCnNum(fm[1] || fm[2]);
      if (n && n >= 1 && n <= 99) floorKey = `${n}F`;
    }
  }

  return {
    kind: 'title',
    scope,
    stairId,
    elevationMm,
    floorKey,
    rawText: text
  };
}

// ---------------------------------------------------------------------------
// 3. Parallel Tread-Line Flight Extractor & Multi-Flight Stair Assembler
// ---------------------------------------------------------------------------

/**
 * Detect stair flights directly from parallel evenly-spaced tread lines on stair layers,
 * orient them ascending using `上`/`下`/`UP`/`DN` or spot elevation callouts,
 * pair multi-flight dog-leg / L-turn runs, derive landing & stairwell opening polygons,
 * and run architectural stair code pre-checks.
 */
export function extractStairFlightsFromLines(frameRecords, options = {}) {
  const stairLayerRe = options.stairLayerRegex || /楼梯|STAIR|STRS/i;
  const scale = options.scaleMmPerUnit ?? 1;
  const minRunWidthMm = options.minRunWidthMm ?? 650;
  const maxRunWidthMm = options.maxRunWidthMm ?? 6500;
  const minTreadMm = options.minTreadMm ?? 200;
  const maxTreadMm = options.maxTreadMm ?? 420;
  const minTreadLines = options.minTreadLines ?? 3;

  // 1. Collect candidate tread segments
  const rawSegs = [];
  for (const r of frameRecords) {
    const t = getType(r);
    const l = getLayer(r);
    if (!stairLayerRe.test(l)) continue;

    if (t === 'LINE') {
      const ep = getLine(r);
      if (!ep) continue;
      const lenMm = Math.hypot(ep[2] - ep[0], ep[3] - ep[1]) * scale;
      if (lenMm >= minRunWidthMm && lenMm <= maxRunWidthMm) {
        rawSegs.push({ x1: ep[0], y1: ep[1], x2: ep[2], y2: ep[3], lenMm });
      }
    } else if (t === 'LWPOLYLINE' || t === 'POLYLINE') {
      const pts = getPoly(r);
      if (!pts) continue;
      const n = r.closed ? pts.length : pts.length - 1;
      for (let i = 0; i < n; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        const lenMm = Math.hypot(b[0] - a[0], b[1] - a[1]) * scale;
        if (lenMm >= minRunWidthMm && lenMm <= maxRunWidthMm) {
          rawSegs.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1], lenMm });
        }
      }
    }
  }

  // Canonicalize each segment's tread direction (along segment) & run axis (perpendicular)
  const segs = rawSegs.map((s, idx) => {
    const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
    const rawLen = Math.hypot(dx, dy);
    let tx = dx / rawLen, ty = dy / rawLen;
    if (tx < -1e-6 || (Math.abs(tx) <= 1e-6 && ty < 0)) { tx = -tx; ty = -ty; }
    const rx = -ty, ry = tx; // run travel direction (normal to tread line)
    const u1 = s.x1 * tx + s.y1 * ty;
    const u2 = s.x2 * tx + s.y2 * ty;
    const vCoord = ((s.x1 + s.x2) * rx + (s.y1 + s.y2) * ry) * 0.5;
    return {
      idx,
      ...s,
      tx, ty, rx, ry,
      uMin: Math.min(u1, u2),
      uMax: Math.max(u1, u2),
      vCoord,
      lenMm: s.lenMm
    };
  });

  // 2. Group segments that share orientation, matching length, and >=70% span overlap along tread axis
  const groups = [];
  for (const s of segs) {
    let target = null;
    let projected = s;
    for (const g of groups) {
      const ref = g.ref;
      if (Math.abs(ref.tx * s.tx + ref.ty * s.ty) < 0.998) continue; // within ~3.5 deg
      if (Math.abs(ref.lenMm - s.lenMm) > Math.max(180, ref.lenMm * 0.12)) continue;
      const u1 = s.x1 * ref.tx + s.y1 * ref.ty;
      const u2 = s.x2 * ref.tx + s.y2 * ref.ty;
      const uMin = Math.min(u1, u2), uMax = Math.max(u1, u2);
      const overlap = Math.min(ref.uMax, uMax) - Math.max(ref.uMin, uMin);
      const minSpan = Math.min(ref.uMax - ref.uMin, uMax - uMin);
      if (minSpan <= 0 || overlap / minSpan < 0.7) continue;
      target = g;
      const vCoord = ((s.x1 + s.x2) * ref.rx + (s.y1 + s.y2) * ref.ry) * 0.5;
      projected = { ...s, uMin, uMax, vCoord, tx: ref.tx, ty: ref.ty, rx: ref.rx, ry: ref.ry };
      break;
    }
    if (target) {
      target.items.push(projected);
    } else {
      groups.push({ ref: s, items: [s] });
    }
  }

  // 3. Inside each parallel group, sort along run axis vCoord, collapse double-nosing lines (<120 mm),
  //    and extract maximal uniform-spacing tread flights!
  const flights = [];
  for (const g of groups) {
    if (g.items.length < minTreadLines) continue;
    const sorted = [...g.items].sort((a, b) => a.vCoord - b.vCoord);

    // Deduplicate identical / nosing double lines (< 120 mm apart)
    const dedup = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const dMm = (sorted[i].vCoord - dedup[dedup.length - 1].vCoord) * scale;
      if (dMm >= 120) dedup.push(sorted[i]);
    }
    if (dedup.length < minTreadLines) continue;

    // Split into contiguous uniform-spacing runs (spacing in [minTreadMm, maxTreadMm], delta <= 25 mm)
    let runStart = 0;
    const flushRun = (aIdx, bIdx) => {
      const slice = dedup.slice(aIdx, bIdx + 1);
      if (slice.length < minTreadLines) return;
      const gaps = [];
      for (let k = 1; k < slice.length; k++) {
        gaps.push((slice[k].vCoord - slice[k - 1].vCoord) * scale);
      }
      const treadDepthMm = round2(median(gaps));
      const maxDev = Math.max(...gaps.map(gp => Math.abs(gp - treadDepthMm)));
      if (treadDepthMm < minTreadMm || treadDepthMm > maxTreadMm || maxDev > 25) return;

      const uMid = median(slice.map(s => (s.uMin + s.uMax) * 0.5));
      const runWidthMm = round2(median(slice.map(s => s.lenMm)));
      const vStart = slice[0].vCoord;
      const vEnd = slice[slice.length - 1].vCoord;
      const { tx, ty, rx, ry } = slice[0];
      const startPt = [round2(tx * uMid + rx * vStart), round2(ty * uMid + ry * vStart)];
      const endPt = [round2(tx * uMid + rx * vEnd), round2(ty * uMid + ry * vEnd)];
      const uMin = Math.min(...slice.map(s => s.uMin));
      const uMax = Math.max(...slice.map(s => s.uMax));
      const corners = [
        [tx * uMin + rx * vStart, ty * uMin + ry * vStart],
        [tx * uMax + rx * vStart, ty * uMax + ry * vStart],
        [tx * uMax + rx * vEnd, ty * uMax + ry * vEnd],
        [tx * uMin + rx * vEnd, ty * uMin + ry * vEnd]
      ];
      const minX = Math.min(...corners.map(c => c[0]));
      const maxX = Math.max(...corners.map(c => c[0]));
      const minY = Math.min(...corners.map(c => c[1]));
      const maxY = Math.max(...corners.map(c => c[1]));

      flights.push({
        treadLineCount: slice.length,
        treadCount: slice.length - 1,
        riserCount: slice.length, // N tread lines in plan = N-1 treads, N risers (standard CAD convention)
        treadDepthMm,
        runWidthMm,
        runLengthMm: round2((vEnd - vStart) * scale),
        startPt,
        endPt,
        dir: [rx, ry],
        treadAxis: [tx, ty],
        bbox: { minX: round2(minX), minY: round2(minY), maxX: round2(maxX), maxY: round2(maxY) },
        center: [round2((startPt[0] + endPt[0]) * 0.5), round2((startPt[1] + endPt[1]) * 0.5)],
        directionSource: 'default'
      });
    };

    for (let i = 1; i < dedup.length; i++) {
      const gap = (dedup[i].vCoord - dedup[i - 1].vCoord) * scale;
      const validGap = gap >= minTreadMm && gap <= maxTreadMm;
      let consistent = validGap;
      if (consistent && i - runStart >= 2) {
        const prevGap = (dedup[i - 1].vCoord - dedup[i - 2].vCoord) * scale;
        if (Math.abs(gap - prevGap) > 25) consistent = false;
      }
      if (!consistent) {
        flushRun(runStart, i - 1);
        runStart = i;
      }
    }
    flushRun(runStart, dedup.length - 1);
  }

  // 4. Bind merged callouts (上/下, spot elevations, step formulas) to orient flights ascending
  const mergedTexts = mergeBaselineTextTokens(frameRecords);
  const dirMarkers = [];
  const spotElevs = [];
  const stepFormulas = [];

  for (const mt of mergedTexts) {
    const parsed = parseStairCallout(mt.text);
    if (!parsed) continue;
    if (parsed.kind === 'direction') dirMarkers.push({ ...parsed, x: mt.x, y: mt.y });
    else if (parsed.kind === 'spot_elevation') spotElevs.push({ ...parsed, x: mt.x, y: mt.y });
    else if (parsed.kind === 'step_formula') stepFormulas.push({ ...parsed, x: mt.x, y: mt.y });
  }

  const flipFlight = (f) => {
    const tmp = f.startPt;
    f.startPt = f.endPt;
    f.endPt = tmp;
    f.dir = [-f.dir[0], -f.dir[1]];
  };

  for (const f of flights) {
    // Check spot elevations near startPt vs endPt first (highest reliability!)
    const nearestElev = (pt) => {
      let best = null, bestD = 3500 / scale;
      for (const se of spotElevs) {
        if (se.disciplineTag === 'struct') continue;
        const d = Math.hypot(se.x - pt[0], se.y - pt[1]);
        if (d < bestD) { bestD = d; best = se; }
      }
      return best;
    };
    const eStart = nearestElev(f.startPt);
    const eEnd = nearestElev(f.endPt);
    if (eStart && eEnd && eStart.elevationMm !== eEnd.elevationMm) {
      if (eStart.elevationMm > eEnd.elevationMm) {
        flipFlight(f);
        f.startElevationMm = eEnd.elevationMm;
        f.endElevationMm = eStart.elevationMm;
      } else {
        f.startElevationMm = eStart.elevationMm;
        f.endElevationMm = eEnd.elevationMm;
      }
      f.directionSource = 'spot_elevations';
    } else {
      // Fallback: bind nearby `上` / `UP` marker — in Chinese stair plans `上` sits at the
      // bottom/start of the ascending flight pointing toward the arrow head, or near the start landing.
      let nearUp = null, nearUpDist = 2500 / scale;
      let nearDown = null, nearDownDist = 2500 / scale;
      for (const dm of dirMarkers) {
        const dStart = Math.hypot(dm.x - f.startPt[0], dm.y - f.startPt[1]);
        const dEnd = Math.hypot(dm.x - f.endPt[0], dm.y - f.endPt[1]);
        const dMin = Math.min(dStart, dEnd);
        if (dm.direction === 'up' && dMin < nearUpDist) { nearUpDist = dMin; nearUp = { dm, dStart, dEnd }; }
        if (dm.direction === 'down' && dMin < nearDownDist) { nearDownDist = dMin; nearDown = { dm, dStart, dEnd }; }
      }
      if (nearUp && nearUp.dEnd < nearUp.dStart) {
        // `上` is closer to endPt -> flip so flight ascends starting from `上`
        flipFlight(f);
        f.directionSource = 'up_marker';
      } else if (nearUp) {
        f.directionSource = 'up_marker';
      } else if (nearDown && nearDown.dStart < nearDown.dEnd) {
        // Only `下` is near startPt (top of descending flight) -> ascend toward startPt
        flipFlight(f);
        f.directionSource = 'down_marker';
      } else if (nearDown) {
        // `下` is near endPt -> flight already ascends toward the descending top marker
        f.directionSource = 'down_marker';
      }
    }

    // Bind nearby step formula (e.g., 12×280) if consistent
    for (const sf of stepFormulas) {
      const d = Math.hypot(sf.x - f.center[0], sf.y - f.center[1]) * scale;
      if (d <= 3500 && sf.isTreadFormula && Math.abs(sf.stepMm - f.treadDepthMm) <= 20) {
        f.treadDepthMm = sf.stepMm;
        f.calloutFormula = sf.rawText;
        break;
      }
    }
  }

  // Order flights by ascending elevation (if known), otherwise preserve detected order
  flights.sort((a, b) => {
    const za = a.startElevationMm ?? Infinity;
    const zb = b.startElevationMm ?? Infinity;
    if (za !== zb) return za - zb;
    return a.bbox.minX - b.bbox.minX || a.bbox.minY - b.bbox.minY;
  });

  // 5. Pair adjacent flights (e.g. U-turn dog-leg) and compute landing & stairwell opening polygons
  let layoutKind = 'single_flight';
  let landingPolygonCad = null;
  let landingElevationMm = null;

  if (flights.length >= 2) {
    const f1 = flights[0];
    const f2 = flights[1];
    const dot = f1.dir[0] * f2.dir[0] + f1.dir[1] * f2.dir[1];
    // For parallel side-by-side flights without elevation tags, ensure U-turn anti-parallel travel
    if (dot > 0.9 && f2.directionSource === 'default') {
      flipFlight(f2);
    }
    const dotAfter = f1.dir[0] * f2.dir[0] + f1.dir[1] * f2.dir[1];
    if (dotAfter < -0.8) layoutKind = 'dog_leg_u_turn';
    else if (Math.abs(dotAfter) < 0.3) layoutKind = 'l_turn';
    else layoutKind = 'multi_flight';

    // Derive intermediate landing rectangle connecting f1.endPt -> f2.startPt
    const landingDepth = Math.max(1200, Math.min(f1.runWidthMm, f2.runWidthMm)) / scale;
    const endBBoxMinX = Math.min(f1.bbox.minX, f2.bbox.minX);
    const endBBoxMaxX = Math.max(f1.bbox.maxX, f2.bbox.maxX);
    const endBBoxMinY = Math.min(f1.bbox.minY, f2.bbox.minY);
    const endBBoxMaxY = Math.max(f1.bbox.maxY, f2.bbox.maxY);

    if (layoutKind === 'dog_leg_u_turn') {
      // Extend beyond f1.endPt along f1.dir by landingDepth across full stairwell width
      const dx = f1.dir[0], dy = f1.dir[1];
      if (Math.abs(dx) >= Math.abs(dy)) {
        const edgeX = dx > 0 ? Math.max(f1.endPt[0], f2.startPt[0]) : Math.min(f1.endPt[0], f2.startPt[0]);
        const farX = edgeX + (dx > 0 ? landingDepth : -landingDepth);
        const x0 = Math.min(edgeX, farX), x1 = Math.max(edgeX, farX);
        landingPolygonCad = [
          [round2(x0), round2(endBBoxMinY)],
          [round2(x1), round2(endBBoxMinY)],
          [round2(x1), round2(endBBoxMaxY)],
          [round2(x0), round2(endBBoxMaxY)]
        ];
      } else {
        const edgeY = dy > 0 ? Math.max(f1.endPt[1], f2.startPt[1]) : Math.min(f1.endPt[1], f2.startPt[1]);
        const farY = edgeY + (dy > 0 ? landingDepth : -landingDepth);
        const y0 = Math.min(edgeY, farY), y1 = Math.max(edgeY, farY);
        landingPolygonCad = [
          [round2(endBBoxMinX), round2(y0)],
          [round2(endBBoxMaxX), round2(y0)],
          [round2(endBBoxMaxX), round2(y1)],
          [round2(endBBoxMinX), round2(y1)]
        ];
      }
    }

    // Look for an intermediate spot elevation near the landing polygon
    if (landingPolygonCad) {
      const lcx = (landingPolygonCad[0][0] + landingPolygonCad[2][0]) * 0.5;
      const lcy = (landingPolygonCad[0][1] + landingPolygonCad[2][1]) * 0.5;
      let bestSe = null, bestD = 3000 / scale;
      for (const se of spotElevs) {
        if (se.disciplineTag === 'struct') continue;
        const d = Math.hypot(se.x - lcx, se.y - lcy);
        if (d < bestD) { bestD = d; bestSe = se; }
      }
      if (bestSe) landingElevationMm = bestSe.elevationMm;
    }
  }

  // Compute overall stairwell opening footprint bounding all flights (+ landing if present)
  let openingPolygonCad = null;
  if (flights.length > 0) {
    let minX = Math.min(...flights.map(f => f.bbox.minX));
    let maxX = Math.max(...flights.map(f => f.bbox.maxX));
    let minY = Math.min(...flights.map(f => f.bbox.minY));
    let maxY = Math.max(...flights.map(f => f.bbox.maxY));
    if (landingPolygonCad) {
      for (const [x, y] of landingPolygonCad) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    if ((maxX - minX) * scale >= 600 && (maxY - minY) * scale >= 600) {
      openingPolygonCad = [
        [round2(minX), round2(minY)],
        [round2(maxX), round2(minY)],
        [round2(maxX), round2(maxY)],
        [round2(minX), round2(maxY)]
      ];
    }
  }

  return {
    flights,
    layoutKind,
    landingPolygonCad,
    landingElevationMm,
    openingPolygonCad,
    spotElevations: spotElevs,
    directionMarkerCount: dirMarkers.length
  };
}

// ---------------------------------------------------------------------------
// 4. Stair Detail Frame Detector (2D Sub-Plan Partitioning)
// ---------------------------------------------------------------------------

/**
 * Detect individual stair plan frames from stair detail CAD files (e.g. TArch
 * multi-stair detail sheets with merged captions + _AXISO grid bubbles + stair lines).
 */
export function detectStairFrames(records, options = {}) {
  const stairLayerRe = options.stairLayerRegex || /楼梯|STAIR|STRS/i;
  const mergedTexts = mergeBaselineTextTokens(records);

  // Find all stair plan captions (exclude section views for 3D stair plan generation)
  const planCaptions = [];
  const sectionCaptions = [];
  for (const mt of mergedTexts) {
    const parsed = parseStairCallout(mt.text);
    if (!parsed || parsed.kind !== 'title') continue;
    if (parsed.scope === 'plan') planCaptions.push({ ...parsed, x: mt.x, y: mt.y, ht: mt.ht });
    else if (parsed.scope === 'section') sectionCaptions.push({ ...parsed, x: mt.x, y: mt.y, ht: mt.ht });
  }

  // Deduplicate captions that sit within 1200 mm of each other
  const dedupCaptions = [];
  for (const cap of planCaptions.sort((a, b) => a.x - b.x || b.y - a.y)) {
    if (!dedupCaptions.some(e => Math.hypot(e.x - cap.x, e.y - cap.y) <= 1200)) {
      dedupCaptions.push(cap);
    }
  }

  // Partition space around each stair plan caption using Voronoi/window clipping against sibling captions
  // (captions normally sit directly below their stair plan, ~1..12 m below the plan centroid).
  const frames = [];
  const allAnchors = [...dedupCaptions, ...sectionCaptions];
  const windows = dedupCaptions.map((cap, i) => {
    // Default local stair detail window: centered around caption X (±14 m), extending up 16 m and down 2.5 m
    let minX = cap.x - 16000;
    let maxX = cap.x + 16000;
    let minY = cap.y - 2500;
    let maxY = cap.y + 16000;

    for (const other of allAnchors) {
      if (other === cap) continue;
      const dx = other.x - cap.x;
      const dy = other.y - cap.y;
      // Same vertical stack (sibling floor plans of the same stairwell)
      if (Math.abs(dx) <= 6000 && dy > 1500 && dy < 20000) {
        maxY = Math.min(maxY, other.y - 1000);
      }
      if (Math.abs(dx) <= 6000 && dy < -1500 && dy > -20000) {
        minY = Math.max(minY, cap.y - 1500);
      }
      // Horizontal neighbors in the same band
      if (Math.abs(dy) <= 12000 && dx > 3000 && dx < 32000) {
        maxX = Math.min(maxX, cap.x + dx * 0.5);
      }
      if (Math.abs(dy) <= 12000 && dx < -3000 && dx > -32000) {
        minX = Math.max(minX, cap.x + dx * 0.5);
      }
    }
    return { i, cap, minX, maxX, minY, maxY, frameRecords: [], stairLineCount: 0 };
  });

  if (windows.length > 0) {
    for (const r of records) {
      const bb = getBBox(r);
      if (!bb) continue;
      const cx = (bb[0] + bb[2]) * 0.5;
      const cy = (bb[1] + bb[3]) * 0.5;
      let isStairLine = null;
      for (let wIdx = 0; wIdx < windows.length; wIdx++) {
        const w = windows[wIdx];
        if (cx < w.minX || cx > w.maxX || cy < w.minY || cy > w.maxY) continue;
        w.frameRecords.push(r);
        if (isStairLine === null) {
          const t = getType(r);
          isStairLine = (t === 'LINE' || t === 'LWPOLYLINE') && stairLayerRe.test(getLayer(r));
        }
        if (isStairLine) w.stairLineCount++;
      }
    }
  }

  for (const { i, cap, minX, maxX, minY, maxY, frameRecords, stairLineCount } of windows) {
    if (stairLineCount < 3) continue;

    frames.push({
      frameId: `stair_${i + 1}_${(cap.stairId || 'ST').replace(/[^A-Za-z0-9]/g, '_')}`,
      stairId: cap.stairId || `ST${i + 1}`,
      rawTitle: cap.rawText,
      floorKey: cap.floorKey,
      elevationMm: cap.elevationMm,
      bounds: { minX: round2(minX), minY: round2(minY), maxX: round2(maxX), maxY: round2(maxY) },
      stairLineCount,
      records: frameRecords
    });
  }

  // Fallback for standalone / synthetic stair primitives without a plan title caption: treat all records as one frame
  if (frames.length === 0 && records.length > 0) {
    const stairLines = records.filter(r => (getType(r) === 'LINE' || getType(r) === 'LWPOLYLINE') && stairLayerRe.test(getLayer(r))).length;
    if (stairLines >= 3) {
      frames.push({
        frameId: 'stair_1_default',
        stairId: options.defaultStairId || 'ST1',
        rawTitle: options.defaultTitle || 'Stair Plan',
        floorKey: options.defaultFloorKey || null,
        elevationMm: Number.isFinite(options.defaultElevationMm) ? options.defaultElevationMm : null,
        bounds: null,
        stairLineCount: stairLines,
        records
      });
    }
  }

  return {
    frames,
    sectionCaptionCount: sectionCaptions.length
  };
}

// ---------------------------------------------------------------------------
// 5. Grid Registration & End-to-End `create_stair` + `create_opening` Generator
// ---------------------------------------------------------------------------

function normalizeGridName(raw) {
  const s = cleanStairCadText(raw).toUpperCase().replace(/\s+/g, '');
  if (!s || s.length > 6) return null;
  if (/^(?:[1-9]\d?|[A-Z]|[1-9]\d?\/[1-9A-Z]|[A-Z]\/[1-9])$/.test(s)) return s;
  return null;
}

function classifyGridAxis(lbl) {
  if (/^\d+(?:\/\d+)?$/.test(lbl)) return 'vertical';
  if (/^[A-Z](?:\/\d+)?$/.test(lbl) || /^\d+\/[A-Z]$/.test(lbl)) return 'horizontal';
  return 'unknown';
}

function defaultExtractStairGrids(frameRecords) {
  const vRaw = new Map(), hRaw = new Map();
  for (const r of frameRecords) {
    if (getType(r) === 'INSERT' && Array.isArray(r.a)) {
      const bn = String(r.b || r.block || '').toUpperCase();
      if (!/AXIS|AXISO|GRID|DOTE/i.test(bn) && !/AXIS|轴号/i.test(getLayer(r))) continue;
      const pt = getPoint(r);
      if (!pt) continue;
      for (const a of r.a) {
        const lbl = normalizeGridName(a?.val ?? a?.value);
        if (!lbl) continue;
        const axis = classifyGridAxis(lbl);
        if (axis === 'vertical') { if (!vRaw.has(lbl)) vRaw.set(lbl, []); vRaw.get(lbl).push(pt[0]); }
        else if (axis === 'horizontal') { if (!hRaw.has(lbl)) hRaw.set(lbl, []); hRaw.get(lbl).push(pt[1]); }
      }
    }
  }
  const collapse = (m) => {
    const o = {};
    for (const [k, vals] of m.entries()) o[k] = { coord: round2(median(vals)), count: vals.length };
    return o;
  };
  return { vertical: collapse(vRaw), horizontal: collapse(hRaw) };
}

function alignStairFrameToReferenceGrids(frameRecords, referenceGrids, extractGridFn) {
  if (!referenceGrids) return null;
  const gs = (extractGridFn || defaultExtractStairGrids)(frameRecords);
  const refV = new Map(Object.entries(referenceGrids.verticalMm || referenceGrids.vertical || {}).map(([k, v]) => [k.toUpperCase(), v]));
  const refH = new Map(Object.entries(referenceGrids.horizontalMm || referenceGrids.horizontal || {}).map(([k, v]) => [k.toUpperCase(), v]));

  const mv = [], mh = [];
  for (const [k, info] of Object.entries(gs.vertical || {})) {
    if (refV.has(k.toUpperCase())) mv.push({ name: k.toUpperCase(), cad: info.coord, refMm: refV.get(k.toUpperCase()) });
  }
  for (const [k, info] of Object.entries(gs.horizontal || {})) {
    if (refH.has(k.toUpperCase())) mh.push({ name: k.toUpperCase(), cad: info.coord, refMm: refH.get(k.toUpperCase()) });
  }
  if (mv.length === 0 || mh.length === 0) return null;

  // Detect detail scale (e.g. 1:50 detail drawn 1:1 in model space vs 2x scaled)
  const scales = [];
  for (let i = 0; i < mv.length; i++) {
    for (let j = i + 1; j < mv.length; j++) {
      const dr = Math.abs(mv[j].refMm - mv[i].refMm), dc = Math.abs(mv[j].cad - mv[i].cad);
      if (dr >= 500 && dc >= 10) scales.push(dr / dc);
    }
  }
  for (let i = 0; i < mh.length; i++) {
    for (let j = i + 1; j < mh.length; j++) {
      const dr = Math.abs(mh[j].refMm - mh[i].refMm), dc = Math.abs(mh[j].cad - mh[i].cad);
      if (dr >= 500 && dc >= 10) scales.push(dr / dc);
    }
  }
  let scaleMmPerUnit = 1;
  if (scales.length > 0) {
    const med = median(scales);
    const snaps = [0.5, 1, 2, 10, 50, 100];
    scaleMmPerUnit = snaps.find(s => Math.abs(med - s) / s <= 0.03) ?? round2(med);
  }

  const ox = median(mv.map(p => p.cad - p.refMm / scaleMmPerUnit));
  const oy = median(mh.map(p => p.cad - p.refMm / scaleMmPerUnit));
  let maxResMm = 0;
  for (const p of mv) maxResMm = Math.max(maxResMm, Math.abs((p.cad - ox) * scaleMmPerUnit - p.refMm));
  for (const p of mh) maxResMm = Math.max(maxResMm, Math.abs((p.cad - oy) * scaleMmPerUnit - p.refMm));

  return {
    calibration: { origin: { x: round2(ox), y: round2(oy) }, scaleMmPerUnit, offsetMm: { x: 0, y: 0 } },
    matchedVerticalGrids: mv.map(p => p.name),
    matchedHorizontalGrids: mh.map(p => p.name),
    residualMaxMm: round2(maxResMm),
    confidence: maxResMm <= 30 && (mv.length + mh.length) >= 3 ? 'high' : (maxResMm <= 120 ? 'medium' : 'low')
  };
}

function resolveBaseAndTopLevels(frame, archLevels = []) {
  const levels = [...archLevels]
    .filter(l => l && Number.isSafeInteger(l.levelId) && l.levelId > 0 && Number.isFinite(l.elevationMm))
    .sort((a, b) => a.elevationMm - b.elevationMm);
  if (levels.length < 2) return null;

  let baseIdx = -1;
  if (frame.floorKey) {
    const target = String(frame.floorKey).toUpperCase();
    baseIdx = levels.findIndex(l => String(l.floorKey || '').toUpperCase() === target);
  }
  if (baseIdx < 0 && Number.isFinite(frame.elevationMm)) {
    let bestD = Infinity;
    for (let i = 0; i < levels.length - 1; i++) {
      const d = Math.abs(levels[i].elevationMm - frame.elevationMm);
      if (d < bestD) { bestD = d; baseIdx = i; }
    }
    if (bestD > 1500) baseIdx = -1;
  }
  if (baseIdx < 0 || baseIdx >= levels.length - 1) return null;
  return { base: levels[baseIdx], top: levels[baseIdx + 1] };
}

const stairTurnTolerance = 3 * Math.PI / 180;
const stairwellGapMm = 50;
const stairNormal = ([x, y]) => [-y, x];
const stairDot = ([x, y], [u, v]) => x * u + y * v;
const stairDelta = (a, b) => [a.xMm - b.xMm, a.yMm - b.yMm];
const stairMove = (point, [x, y], mm) => ({ ...point, xMm: point.xMm + x * mm, yMm: point.yMm + y * mm });

function snapStairDirection([x, y]) {
  const axis = Math.abs(x) >= Math.abs(y) ? [Math.sign(x), 0] : [0, Math.sign(y)];
  return stairDot([x, y], axis) >= Math.cos(stairTurnTolerance) ? axis : [x, y];
}

function normalizeStairRuns(flights, toModel, baseZ, riserHeight, treadDepth) {
  const runs = [], turns = [];
  let previousDirection = null;
  let precedingRisers = 0;
  for (const [index, flight] of flights.entries()) {
    let direction = snapStairDirection(flight.dir);
    const [xMm, yMm] = toModel(flight.startPt);
    let start = { xMm, yMm, zMm: baseZ + precedingRisers * riserHeight };
    let widthMm = flight.runWidthMm;
    const previous = runs[index - 1];
    if (previous) {
      const delta = stairDelta(start, previous.end);
      const dot = stairDot(previousDirection, direction);
      const normal = stairNormal(previousDirection);
      if (dot <= -Math.cos(stairTurnTolerance)) {
        const lateral = stairDot(delta, normal);
        const availableWidth = Math.abs(lateral) - stairwellGapMm;
        const widthScale = Math.min(1, availableWidth / ((previous.widthMm + widthMm) / 2));
        if (widthScale < 1) {
          const lowerWidth = Math.floor(previous.widthMm * widthScale * 100) / 100;
          widthMm = Math.floor(widthMm * widthScale * 100) / 100;
          if (lowerWidth <= 0 || widthMm <= 0) return { runs: [], turns: [], blockedFlight: index };
          previous.widthMm = lowerWidth;
        }
        direction = previousDirection.map(axis => -axis);
        start = { ...stairMove(previous.end, normal, lateral), zMm: start.zMm };
        turns.push({ kind: 'dog_leg_u_turn', direction: previousDirection });
      } else if (Math.abs(dot) <= Math.sin(stairTurnTolerance)) {
        direction = stairDot(direction, normal) > 0 ? normal : normal.map(axis => -axis);
        const forward = Math.max(stairDot(delta, previousDirection), widthMm / 2 + stairwellGapMm);
        const side = Math.max(stairDot(delta, direction), previous.widthMm / 2 + stairwellGapMm);
        start = {
          ...stairMove(stairMove(previous.end, previousDirection, forward), direction, side),
          zMm: start.zMm
        };
        turns.push({ kind: 'l_turn', direction: previousDirection, outward: direction });
      } else {
        turns.push(null);
      }
    }

    // Native CreateStraightRun derives risers from the horizontal path and configured tread depth.
    const length = (flight.riserCount - 1) * treadDepth;
    runs.push({ start, end: stairMove(start, direction, length), widthMm, risersNumber: flight.riserCount });
    previousDirection = direction;
    precedingRisers += flight.riserCount;
  }
  return { runs, turns, blockedFlight: null };
}

function normalizedLanding(turn, lower, upper) {
  if (!turn) return null;
  const edge = { ...lower.end, zMm: upper.start.zMm };
  const delta = stairDelta(upper.start, edge);
  if (turn.kind === 'dog_leg_u_turn') {
    const normal = stairNormal(turn.direction);
    const offset = stairDot(delta, normal);
    const min = Math.min(-lower.widthMm / 2, offset - upper.widthMm / 2);
    const max = Math.max(lower.widthMm / 2, offset + upper.widthMm / 2);
    const depth = Math.max(1200, Math.min(lower.widthMm, upper.widthMm));
    const a = stairMove(edge, normal, min);
    const b = stairMove(edge, normal, max);
    return [a, b, stairMove(b, turn.direction, depth), stairMove(a, turn.direction, depth)];
  }
  const length = stairDot(delta, turn.direction) + upper.widthMm / 2;
  const a = stairMove(edge, turn.outward, -lower.widthMm / 2);
  const b = stairMove(edge, turn.outward, stairDot(delta, turn.outward));
  return [a, stairMove(a, turn.direction, length), stairMove(b, turn.direction, length), b];
}

function encloseStairFootprints(opening, runs, landings, baseZ) {
  const points = [...opening, ...landings.filter(Boolean).flat()];
  for (const run of runs) {
    const [dx, dy] = stairDelta(run.end, run.start);
    const length = Math.hypot(dx, dy);
    const normal = stairNormal([dx / length, dy / length]);
    for (const p of [run.start, run.end]) {
      points.push(stairMove(p, normal, -run.widthMm / 2), stairMove(p, normal, run.widthMm / 2));
    }
  }
  const xs = points.map(p => p.xMm), ys = points.map(p => p.yMm);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  return [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]]
    .map(([xMm, yMm]) => ({ xMm, yMm, zMm: baseZ }));
}

function buildCodeChecks(flights, baseZMm, topZMm, landingPolygonModel) {
  const issues = [];
  const totalRisers = flights.reduce((s, f) => s + f.riserCount, 0);
  const storeyHeightMm = (Number.isFinite(baseZMm) && Number.isFinite(topZMm) && topZMm > baseZMm)
    ? (topZMm - baseZMm)
    : null;
  const riserHeightMm = (storeyHeightMm && totalRisers > 0) ? round2(storeyHeightMm / totalRisers) : null;

  for (let i = 0; i < flights.length; i++) {
    const f = flights[i];
    if (f.runWidthMm < 1100) {
      issues.push({ code: 'narrow_run_width', flightIndex: i, actualMm: f.runWidthMm, minRecommendedMm: 1100 });
    }
    if (f.treadDepthMm < 260) {
      issues.push({ code: 'shallow_tread_depth', flightIndex: i, actualMm: f.treadDepthMm, minRecommendedMm: 260 });
    }
  }
  if (riserHeightMm !== null && (riserHeightMm < 130 || riserHeightMm > 185)) {
    issues.push({ code: 'riser_height_out_of_range', actualMm: riserHeightMm, rangeMm: [130, 185], totalRisers, storeyHeightMm });
  }
  if (landingPolygonModel && landingPolygonModel.length >= 4 && flights.length > 0) {
    const xs = landingPolygonModel.map(p => p.xMm);
    const ys = landingPolygonModel.map(p => p.yMm);
    const minDim = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    const maxRunW = Math.max(...flights.map(f => f.runWidthMm));
    if (minDim < Math.min(1100, maxRunW) - 20) {
      issues.push({ code: 'shallow_landing_depth', actualMm: round2(minDim), minRecommendedMm: Math.min(1100, maxRunW) });
    }
  }

  return {
    passed: issues.length === 0,
    riserHeightMm,
    totalRisers,
    storeyHeightMm,
    issues
  };
}

async function loadStairRecords(input) {
  if (Array.isArray(input.primitives)) {
    return { records: input.primitives, sources: [{ label: 'inline_stair', count: input.primitives.length }] };
  }
  const paths = [];
  if (typeof input.stairJsonlPath === 'string' && input.stairJsonlPath.trim()) {
    paths.push({ label: 'stair_1', path: input.stairJsonlPath.trim() });
  }
  if (Array.isArray(input.stairJsonlPaths)) {
    for (let i = 0; i < input.stairJsonlPaths.length; i++) {
      const entry = input.stairJsonlPaths[i];
      if (typeof entry === 'string' && entry.trim()) paths.push({ label: `stair_${i + 1}`, path: entry.trim() });
      else if (entry && typeof entry.path === 'string' && entry.path.trim()) {
        paths.push({ label: entry.label || `stair_${i + 1}`, path: entry.path.trim() });
      }
    }
  }
  const records = [];
  const sources = [];
  for (const src of paths) {
    const raw = await readCadText(src.path, '.jsonl');
    let count = 0;
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try { records.push(JSON.parse(s)); count++; } catch { /* skip malformed line */ }
    }
    sources.push({ label: src.label, path: src.path, count });
  }
  return { records, sources };
}

/**
 * End-to-end Stair Detail CAD Solver:
 * Detects stair plan frames, extracts flights/treads/risers/landings/openings,
 * aligns each stair frame onto architectural referenceGrids (or uses explicit calibration),
 * runs stair code pre-checks, and emits validated `create_stair` + `create_opening` operations.
 */
export async function solveStairDetails(input = {}) {
  const { records, sources } = await loadStairRecords(input);
  const referenceGrids = input.referenceGrids || null;
  const archLevels = Array.isArray(input.archLevels) ? input.archLevels : [];
  const stairTypeId = Number.isSafeInteger(input.stairTypeId) && input.stairTypeId > 0 ? input.stairTypeId : null;
  const requestedMinTread = input.minTreadDepthMm ?? 260;
  const minTreadDepthMm = Number.isFinite(requestedMinTread) ? Math.max(250, Math.min(400, requestedMinTread)) : 260;
  const geometryToleranceMm = Number.isFinite(input.geometryToleranceMm) ? input.geometryToleranceMm : 20;
  const hostToleranceMm = Number.isFinite(input.hostToleranceMm) ? input.hostToleranceMm : 20;
  const preferredLandingMode = input.landingMode || 'sketched';
  const emitShaftOpenings = input.emitShaftOpenings !== false;
  const explicitCalibration = input.calibration || null;

  const { frames, sectionCaptionCount } = detectStairFrames(records, {
    stairLayerRegex: input.stairLayerRegex,
    defaultStairId: input.defaultStairId,
    defaultFloorKey: input.defaultFloorKey,
    defaultElevationMm: input.defaultElevationMm
  });

  const stairResults = [];
  const operations = [];
  let alignedCount = 0;
  let totalFlights = 0;
  let emittedStairCount = 0;
  let emittedOpeningCount = 0;

  for (let idx = 0; idx < frames.length; idx++) {
    const frame = frames[idx];
    const gridAlign = explicitCalibration
      ? { calibration: explicitCalibration, matchedVerticalGrids: [], matchedHorizontalGrids: [], residualMaxMm: 0, confidence: 'explicit' }
      : alignStairFrameToReferenceGrids(frame.records, referenceGrids, input.extractFrameGridSystem);

    const cal = gridAlign?.calibration || null;
    if (cal) alignedCount++;
    const scale = cal?.scaleMmPerUnit ?? 1;
    const ox = cal?.origin?.x ?? 0;
    const oy = cal?.origin?.y ?? 0;
    const offX = cal?.offsetMm?.x ?? 0;
    const offY = cal?.offsetMm?.y ?? 0;
    const toModel = (pt) => [round2((pt[0] - ox) * scale + offX), round2((pt[1] - oy) * scale + offY)];

    const geom = extractStairFlightsFromLines(frame.records, {
      stairLayerRegex: input.stairLayerRegex,
      scaleMmPerUnit: scale
    });
    totalFlights += geom.flights.length;

    const levelPair = resolveBaseAndTopLevels(frame, archLevels);
    const baseZMm = levelPair?.base.elevationMm ?? frame.elevationMm ?? 0;
    const topZMm = levelPair?.top.elevationMm ?? null;

    const selectedFlights = geom.flights.slice(0, 8);
    const totalRisers = selectedFlights.reduce((s, f) => s + f.riserCount, 0);
    const storeyH = (topZMm !== null && topZMm > baseZMm) ? (topZMm - baseZMm) : null;
    const treadDepthMm = selectedFlights.length
      ? Math.max(minTreadDepthMm, Math.min(400, round2(median(selectedFlights.map(f => f.treadDepthMm)))))
      : null;
    const { runs: modelRuns, turns, blockedFlight } = normalizeStairRuns(
      selectedFlights, toModel, baseZMm, totalRisers ? (storeyH ?? 0) / totalRisers : 0, treadDepthMm
    );
    const landings = turns.map((turn, i) => normalizedLanding(turn, modelRuns[i], modelRuns[i + 1]));
    const openingBoundaryModel = cal && geom.openingPolygonCad && modelRuns.length
      ? encloseStairFootprints(
          geom.openingPolygonCad.map(pt => {
            const [xMm, yMm] = toModel(pt);
            return { xMm, yMm, zMm: baseZMm };
          }), modelRuns, landings, baseZMm
        )
      : null;

    const runWidthsMm = selectedFlights.map((f, i) => modelRuns[i]?.widthMm ?? f.runWidthMm);
    const codeChecks = buildCodeChecks(selectedFlights.map((f, i) => ({
      ...f, runWidthMm: runWidthsMm[i], treadDepthMm
    })), baseZMm, topZMm, landings[0]);
    if (blockedFlight !== null) {
      codeChecks.issues.push({ code: 'insufficient_stairwell_spacing', flightIndex: blockedFlight, minimumGapMm: stairwellGapMm });
      codeChecks.passed = false;
    }

    let stairOp = null;
    let openingOp = null;

    if (cal && stairTypeId && levelPair && storeyH && modelRuns.length >= 1 && totalRisers <= 1000) {
      const useSketched = modelRuns.length >= 2 && preferredLandingMode === 'sketched'
        && turns.every(turn => turn?.kind === 'dog_leg_u_turn');
      const landingMode = modelRuns.length === 1
        ? 'none'
        : (useSketched ? 'sketched' : 'automaticBetweenRuns');

      stairOp = {
        id: `stair_${idx + 1}_${frame.stairId.replace(/[^A-Za-z0-9]/g, '_')}`,
        operationType: 'create_stair',
        stairTypeId,
        baseLevelId: levelPair.base.levelId,
        topLevelId: levelPair.top.levelId,
        desiredRisersNumber: totalRisers,
        treadDepthMm,
        geometryToleranceMm,
        landingMode,
        runs: modelRuns
      };
      if (landingMode === 'sketched') {
        stairOp.landings = landings.map(boundary => ({ elevationMm: boundary[0].zMm, boundary }));
      }
      operations.push(stairOp);
      emittedStairCount++;

      if (emitShaftOpenings && openingBoundaryModel && openingBoundaryModel.length >= 3) {
        openingOp = {
          id: `stair_opening_${idx + 1}_${frame.stairId.replace(/[^A-Za-z0-9]/g, '_')}`,
          operationType: 'create_opening',
          openingKind: 'shaft',
          baseLevelId: levelPair.base.levelId,
          topLevelId: levelPair.top.levelId,
          boundary: openingBoundaryModel,
          hostToleranceMm
        };
        operations.push(openingOp);
        emittedOpeningCount++;
      }
    }

    stairResults.push({
      frameId: frame.frameId,
      stairId: frame.stairId,
      rawTitle: frame.rawTitle,
      floorKey: frame.floorKey,
      elevationMm: frame.elevationMm,
      aligned: Boolean(cal),
      registration: gridAlign ? {
        matchedVerticalGrids: gridAlign.matchedVerticalGrids,
        matchedHorizontalGrids: gridAlign.matchedHorizontalGrids,
        residualMaxMm: gridAlign.residualMaxMm,
        confidence: gridAlign.confidence
      } : null,
      levelSpan: levelPair ? {
        baseFloorKey: levelPair.base.floorKey,
        baseLevelId: levelPair.base.levelId,
        baseElevationMm: levelPair.base.elevationMm,
        topFloorKey: levelPair.top.floorKey,
        topLevelId: levelPair.top.levelId,
        topElevationMm: levelPair.top.elevationMm
      } : null,
      layoutKind: turns[0]?.kind ?? geom.layoutKind,
      flightCount: selectedFlights.length,
      totalRisers,
      treadDepthMm,
      runWidthsMm,
      landingElevationMm: storeyH ? (modelRuns[1]?.start.zMm ?? null) : geom.landingElevationMm,
      codeChecks,
      emittedStairOpId: stairOp?.id || null,
      emittedOpeningOpId: openingOp?.id || null
    });
  }

  return {
    status: 'cad_stairs_solved',
    sources,
    summary: {
      detectedStairFrameCount: frames.length,
      sectionCaptionCount,
      alignedStairFrameCount: alignedCount,
      totalFlightsExtracted: totalFlights,
      emittedStairCount,
      emittedOpeningCount,
      codeCheckPassCount: stairResults.filter(r => r.codeChecks.passed).length,
      codeCheckIssueCount: stairResults.filter(r => !r.codeChecks.passed).length
    },
    stairs: stairResults,
    operations
  };
}
