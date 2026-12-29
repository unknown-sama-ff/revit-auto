import { readCadGeometrySource } from './local-files.mjs';
import { circularPileDiameterPoints, extractClosedRects } from './cad-topology-solver.mjs';

export const structuralSectionRequestsKey = Symbol('structuralSectionRequests');

const groundBeamTitle = /基础梁|地梁|(?:GROUND|GRADE|FOUNDATION)[\s_-]*BEAMS?/iu;
const genericBasementTitle = /地下室|BASEMENT/iu;
export function classifySteelMemberCode(value) {
  const m = /^(KFZ|GJL|GZ|GL|WJ|LT|QL|XG|SC|YC|ZC|Z)(?:-?\d+[A-Z]?)?(?=$|[\s(（:：])/i.exec(String(value ?? '').trim());
  const code = m?.[1].toUpperCase() ?? null;
  const memberRole = !code ? null : code === 'KFZ' ? 'wind_column'
    : ['GZ','Z'].includes(code) ? 'column'
    : ['GL','GJL','WJ'].includes(code) ? 'beam'
    : ({ LT: 'purlin', QL: 'girt', XG: 'tie', SC: 'brace', YC: 'brace', ZC: 'brace' })[code];
  return { memberRole, steelCode: m?.[0].toUpperCase() ?? null };
}

const nonMemberLayer = /TEXT|DIM|(?:^|[_\s-])(?:DETAIL|AUX|STIFFENER)(?:$|[_\s-])|详图|大样|辅助|加劲/i;
const defaultBeamLayer = /(?:^|[_ -])(?:GJL|GL|WJ)(?:-?\d+[A-Z]?)?(?:$|[_ -])|BEAM|^梁$|结构梁|框架梁|基础梁|地梁/i;

const pileLayer = /(?:^|[-_ ])PILE(?:$|[-_ ])|桩/i;
const capLayer = /^BASE(?:[-_](?:DE|DASH))?$|承台|独基|基础|foundation|footing|pile[-_ ]cap/i;
const stripFootingLayer = /条(?:形)?基|wall[-_ ]foundation|strip[-_ ]footing/i;

function round2(v) {
  return Math.round(v * 100) / 100;
}

function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

export function cleanStructCadText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\\P/g, ' ')
    .replace(/\\~/g, ' ')
    .replace(/\{\\[^;]*;|\\[A-Za-z][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .replace(/%%[uUcCdDpP]/g, '')
    .replace(/%%\d{3}/g, 'Φ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLayer(rec) {
  return String(rec?.l ?? rec?.layer ?? '').trim();
}

function getType(rec) {
  return String(rec?.t ?? rec?.type ?? '').toUpperCase();
}

function getRecordPoint(rec) {
  const p = rec?.p ?? rec?.pos ?? rec?.c;
  if (Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
    return [p[0], p[1]];
  }
  if (Number.isFinite(rec?.x) && Number.isFinite(rec?.y)) return [rec.x, rec.y];
  return null;
}

function getLineEndpoints(rec) {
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

function getPolylinePoints(rec) {
  const pts = rec?.pts ?? rec?.points ?? rec?.vertices;
  if (!Array.isArray(pts) || pts.length < 2) return null;
  const out = [];
  for (const pt of pts) {
    if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
      out.push([pt[0], pt[1]]);
    } else if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
      out.push([pt.x, pt.y]);
    }
  }
  return out.length >= 2 ? out : null;
}

function getRecordBBox(rec) {
  const t = getType(rec);
  if (t === 'LINE') {
    const ep = getLineEndpoints(rec);
    if (!ep) return null;
    return [Math.min(ep[0], ep[2]), Math.min(ep[1], ep[3]), Math.max(ep[0], ep[2]), Math.max(ep[1], ep[3])];
  }
  if (t === 'LWPOLYLINE' || t === 'POLYLINE') {
    const pts = getPolylinePoints(rec);
    if (!pts) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return [minX, minY, maxX, maxY];
  }
  const pt = getRecordPoint(rec);
  if (!pt) return null;
  const r = t === 'CIRCLE' && Number.isFinite(rec.r) ? Math.abs(rec.r) : 0;
  return [pt[0] - r, pt[1] - r, pt[0] + r, pt[1] + r];
}

// ---------------------------------------------------------------------------
// 1. Universal Structural Callout Parsers (GB 22G101 / PKPM / YJK / EN)
// ---------------------------------------------------------------------------

function beamElevationEvidence(text) {
  const absolute = [...text.matchAll(/梁顶标高\s*[=:为]?\s*([+-]?\d+(?:\.\d+)?)\s*(毫米|mm|米|m)?(?![.\dA-Za-z])/giu)];
  const relative = [...text.matchAll(/\(\s*([+-]\d+(?:\.\d+)?)\s*(毫米|mm|米|m)?\s*\)/gi)];
  const unresolved = { topOffsetMm:null, absoluteTopElevationMm:null, elevationIssue:'ambiguous_elevation' };
  if (absolute.length !== (text.match(/梁顶标高/g) ?? []).length ||
      absolute.length > 1 || relative.length > 1 || (absolute.length && relative.length)) return unresolved;
  const mark = absolute[0] ?? relative[0];
  if (!mark) return { topOffsetMm:null, absoluteTopElevationMm:null };
  const token = mark[1], val = Number(token), unit = mark[2]?.toLowerCase();
  // Never consume the first number of a range or interpret explicit mm as m.
  const tail = text.slice(mark.index + mark[0].length);
  if (!Number.isFinite(val) || /^\s*(?:[~～至到→/]|[-+]\s*\d)/u.test(tail)) return unresolved;
  if (!absolute.length && !unit && !token.includes('.')) return unresolved;
  const meters = unit ? (unit === 'm' || unit === '米') :
    (token.includes('.') || Math.abs(val) <= 200);
  const mm = Math.round(val * (meters ? 1000 : 1));
  if (Math.abs(mm) > (absolute.length ? 1000000 : 10000)) return unresolved;
  return absolute.length ? { absoluteTopElevationMm:mm, topOffsetMm:null } :
    { topOffsetMm:mm, absoluteTopElevationMm:null };
}

/**
 * Parse a structural beam callout from Chinese flat-method (KL1(2) 300x600),
 * plain section layers (300×700, 300x700(斜梁)), steel H-sections (H 350X200X6X12),
 * or English structural labels (B1 300x600, FB2 350x700).
 */
export function parseStructuralBeamCallout(rawText) {
  const text = cleanStructCadText(rawText).normalize('NFKC').replace(/−/g, '-');
  if (!text || text.length > 100) return null;

  // Exclude rebar / note sentences that happen to have dimensions like 120x240x8 plate
  if (/连接板|焊缝|箍筋|锚固|说明|图例|加劲肋|预埋件|比例/u.test(text)) return null;

  const isSloped = /斜梁|坡梁|SLOPED/i.test(text);

  const elevation = beamElevationEvidence(text);

  const classification = classifySteelMemberCode(text);
  const tapered = /\bH\s*[(（]\s*(\d+(?:\.\d+)?)\s*[~～]\s*(\d+(?:\.\d+)?)\s*[)）]\s*[xX×*]\s*(\d+(?:\.\d+)?)\s*[xX×*]\s*(\d+(?:\.\d+)?)\s*[xX×*]\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (tapered) {
    const [depthAmm, depthBmm, widthMm, webThicknessMm, flangeThicknessMm] = tapered.slice(1).map(Number);
    return { ...classification, code: classification.steelCode ?? 'H', prefix: 'H', widthMm,
      depthMm: null, sectionProfile: { kind: 'tapered_h', depthAmm, depthBmm, widthMm, webThicknessMm, flangeThicknessMm },
      materialHint: 'steel', isSloped, ...elevation, rawText: text };
  }
  // 1) Steel H/I-beam: H 350X200X6X12, HN400x200x8x13, HW300x300x10x15
  const steelMatch = /\b(H[NWML]?|I)\s*(\d{2,4})\s*[xX×*]\s*(\d{2,4})(?:\s*[xX×*]\s*(\d+(?:\.\d+)?)\s*[xX×*]\s*(\d+(?:\.\d+)?))?/i.exec(text);
  if (steelMatch && Number(steelMatch[2]) >= 100 && Number(steelMatch[3]) >= 50) {
    const depthMm = Number(steelMatch[2]);
    const widthMm = Number(steelMatch[3]);
    return {
      ...classification,
      code: classification.steelCode ?? `${steelMatch[1].toUpperCase()}${depthMm}x${widthMm}`,
      sectionProfile: { kind: 'constant_h', depthMm, widthMm, webThicknessMm: Number(steelMatch[4]) || null, flangeThicknessMm: Number(steelMatch[5]) || null },
      prefix: steelMatch[1].toUpperCase(),
      spanCount: null,
      widthMm,
      depthMm,
      ...elevation,
      materialHint: 'steel',
      isSloped,
      rawText: text
    };
  }

  if (classification.memberRole && !/^GL-?\d/i.test(classification.steelCode)) {
    return { ...classification, code: classification.steelCode, prefix: classification.steelCode.replace(/-?\d.*$/, ''),
      widthMm: null, depthMm: null, materialHint: 'steel', isSloped, ...elevation, rawText: text };
  }

  // 2) Full Chinese flat-method or English tagged beam: KL1(2) 300×600, WKL3A(4) 350x750, L12(1A) 200x450, JL1 500x1050, B1 300x600
  const taggedRegex = /\b(WKL|KZL|JKL|BKL|PTL|KL|JL|LL|XL|DL|TL|GL|FB|SB|GB|MB|L|B)-?(\d+[A-Za-z]?)(?:\s*[（(](\d+[ABab]?)[）)])?(?:\s+(\d{2,4})\s*[xX×*]\s*(\d{2,4}))?/i;
  const tm = taggedRegex.exec(text);
  if (tm) {
    const prefix = tm[1].toUpperCase();
    // Avoid false match on standalone "L1" inside non-beam strings unless followed by size, span, or exact token
    const isShortPrefix = prefix === 'L' || prefix === 'B';
    const hasSize = Boolean(tm[4] && tm[5]);
    const hasSpan = Boolean(tm[3]);
    const isStandaloneCode = new RegExp(`^${prefix}-?${tm[2]}(?:[（(]\\d+[ABab]?[）)])?$`, 'i').test(text.trim());
    if (!isShortPrefix || hasSize || hasSpan || isStandaloneCode) {
      let widthMm = hasSize ? Number(tm[4]) : null;
      let depthMm = hasSize ? Number(tm[5]) : null;
      // Fallback: look for size elsewhere in the same MTEXT line
      if (!widthMm) {
        const sm = /\b(\d{3,4})\s*[xX×*]\s*(\d{3,4})\b/.exec(text);
        if (sm) {
          widthMm = Number(sm[1]);
          depthMm = Number(sm[2]);
        }
      }
      if (widthMm && (widthMm < 100 || widthMm > 2000 || depthMm < 120 || depthMm > 3000)) {
        widthMm = null;
        depthMm = null;
      }
      const spanNum = tm[3] ? parseInt(tm[3], 10) : null;
      return {
        code: `${prefix}${tm[2].toUpperCase()}`,
        prefix,
        spanCount: Number.isFinite(spanNum) ? spanNum : null,
        widthMm,
        depthMm,
        ...elevation,
        materialHint: 'concrete',
        isSloped,
        rawText: text
      };
    }
  }

  // 3) Plain section callout (e.g. PKPM/YJK 截面 layer: "300×700", "350x750", "300×700(斜梁)")
  const plainMatch = /^(\d{3,4})\s*[xX×*]\s*(\d{3,4})(?:\s*\([^)]*\))?(?:\s*梁顶标高.*)?$/.exec(text);
  if (plainMatch) {
    const widthMm = Number(plainMatch[1]);
    const depthMm = Number(plainMatch[2]);
    if (widthMm >= 120 && widthMm <= 1600 && depthMm >= 150 && depthMm <= 2600) {
      return {
        code: null,
        prefix: 'SEC',
        spanCount: null,
        widthMm,
        depthMm,
        ...elevation,
        materialHint: 'concrete',
        isSloped,
        rawText: text
      };
    }
  }

  return null;
}

/**
 * Parse a structural column callout (KZ1, KZ-5D*, KZ-2A(5.050~9.850), GZ1, AZ1, C1 600x600).
 */
export function parseStructuralColumnCallout(rawText) {
  const text = cleanStructCadText(rawText);
  if (!text || text.length > 90) return null;

  let topElevationMm = null;
  const topElMatch = /柱顶标高[为=:：]?\s*([+-]?\d+\.\d{2,3})/u.exec(text);
  if (topElMatch) {
    const v = Number(topElMatch[1]);
    if (Number.isFinite(v)) topElevationMm = Math.round(v * 1000);
  }

  let elevRangeMm = null;
  const rangeMatch = /\(([+-]?\d+\.\d{2,3})\s*[~～-]\s*([+-]?\d+\.\d{2,3})\)/.exec(text);
  if (rangeMatch) {
    const a = Number(rangeMatch[1]), b = Number(rangeMatch[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) {
      elevRangeMm = [Math.round(a * 1000), Math.round(b * 1000)];
    }
  }

  const classification = classifySteelMemberCode(text);
  const steel = (classification.memberRole === 'wind_column' || (classification.memberRole === 'column' && /\bH[NWML]?\s*[(\d]/i.test(text))) ? parseStructuralBeamCallout(text) : null;
  const codeMatch = /\b(KFZ|KZ|GZ|AZ|TZ|DZ|XZ|YBZ|GBZ|Z|C)-?(\d+[A-Za-z]{0,3}\*?)/i.exec(text);
  const sizeMatch = /\b(\d{3,4})\s*[xX×*]\s*(\d{3,4})\b/.exec(text);

  if (!steel && !codeMatch && !sizeMatch && topElevationMm === null) return null;
  if (codeMatch && codeMatch[1].toUpperCase() === 'C' && !sizeMatch) return null; // avoid matching window codes C1821

  let widthMm = null, depthMm = null;
  if (sizeMatch) {
    const w = Number(sizeMatch[1]), d = Number(sizeMatch[2]);
    if (w >= 150 && w <= 2500 && d >= 150 && d <= 2500) {
      widthMm = w;
      depthMm = d;
    }
  }

  return {
    sectionProfile: steel?.sectionProfile ?? null,
    memberRole: steel?.memberRole ?? null,
    code: codeMatch ? `${codeMatch[1].toUpperCase()}${codeMatch[2].toUpperCase()}` : null,
    prefix: codeMatch ? codeMatch[1].toUpperCase() : null,
    widthMm,
    depthMm,
    topElevationMm,
    elevRangeMm,
    rawText: text
  };
}

/**
 * Parse a slab thickness / drop-slab callout (h=120, H=150, 板厚120, 未注板厚均为120, (-0.050), 降板300).
 */
export function parseSlabCallout(rawText) {
  const text = cleanStructCadText(rawText);
  if (!text || text.length > 160) return null;

  let thicknessMm = null;
  let isDefaultNote = false;
  let dropOffsetMm = null;
  let spotElevationMm = null;

  const defMatch = /未注(?:明)?板厚(?:均)?为\s*(\d{2,3})/u.exec(text);
  if (defMatch) {
    thicknessMm = Number(defMatch[1]);
    isDefaultNote = true;
  } else {
    const hMatch = /(?:^|[\s(（,，])(?:h|H|t|T|板厚|SLAB)\s*[=:：]?\s*(\d{2,3})(?:\s*mm)?(?=$|[\s)）,，;；])/i.exec(text);
    if (hMatch) {
      const val = Number(hMatch[1]);
      if (val >= 60 && val <= 600) thicknessMm = val;
    }
  }

  const dropMatch = /降板\s*[=:：为]?\s*(\d{2,4})/u.exec(text);
  if (dropMatch) {
    const d = Number(dropMatch[1]);
    if (d >= 10 && d <= 2000) dropOffsetMm = -d;
  } else {
    const relMatch = /^\(([+-]\d+\.\d{2,3})\)$/.exec(text);
    if (relMatch) {
      const v = Number(relMatch[1]);
      if (Number.isFinite(v) && Math.abs(v) <= 5) dropOffsetMm = Math.round(v * 1000);
    }
  }

  const spotMatch = /^([+-]?\d{1,2}\.\d{3})$/.exec(text);
  if (spotMatch) {
    const v = Number(spotMatch[1]);
    if (Number.isFinite(v) && v >= -30 && v <= 300) {
      spotElevationMm = Math.round(v * 1000);
    }
  }

  if (thicknessMm === null && dropOffsetMm === null && spotElevationMm === null) return null;
  return { thicknessMm, isDefaultNote, dropOffsetMm, spotElevationMm, rawText: text };
}

// ---------------------------------------------------------------------------
// 2. Built-in Fallback Grid Extractor (used when called standalone)
// ---------------------------------------------------------------------------

const NON_GRID_CODES = new Set('WC EL UP DN FL RL GL OK NO ID AC DC PE TV AV FM MQ KZ KL LL GZ JL QL XL DL ML BY PM BG CAD CL EQ IN ON OF TO MM CM KM'.split(' '));

export function normalizeGridLabel(raw, allowBuilding = false) {
  const name = cleanStructCadText(raw).normalize('NFKC').toUpperCase().replace(/\s+/g,'');
  if (!name || name.length > 10) return null;
  const tail = allowBuilding ? name.replace(/^\d{1,3}[-－]/,'') : name;
  if (NON_GRID_CODES.has(tail)) return null;
  return /^(?:[1-9]\d?|[A-Z]{1,2}|\d{1,2}\/[A-Z0-9]{1,2}|[A-Z]\/\d{1,2}|0[A-Z0-9])$/.test(tail) ? name : null;
}

export function classifyGridAxis(label) {
  const suffix = label.replace(/^\d{1,3}-/,'');
  if (/^\d+(?:\/\d+)?$/.test(suffix)) return 'vertical';
  return /^(?:(?:\d+\/)?[A-Z]{1,2}|0[A-Z]|[A-Z]\/\d+)$/.test(suffix) ? 'horizontal' : null;
}

function defaultExtractGridSystem(frameRecords) {
  const vRaw = new Map();
  const hRaw = new Map();
  let bubbleCount = 0;

  // Tier 1: attributed _AXISO / AXIS INSERT blocks
  for (const r of frameRecords) {
    if (getType(r) !== 'INSERT' || !Array.isArray(r.a)) continue;
    const bn = String(r.b || r.block || '').toUpperCase();
    const pt = getRecordPoint(r);
    if (!pt) continue;
    if (!/AXIS|AXISO|GRID|DOTE/i.test(bn) && !/AXIS|轴号/i.test(normalizeLayer(r))) continue;
    for (const attr of r.a) {
      const lbl = normalizeGridLabel(attr?.val ?? attr?.value, true);
      if (!lbl) continue;
      const axis = classifyGridAxis(lbl);
      if (axis === 'vertical') {
        if (!vRaw.has(lbl)) vRaw.set(lbl, []);
        vRaw.get(lbl).push(pt[0]);
        bubbleCount++;
      } else if (axis === 'horizontal') {
        if (!hRaw.has(lbl)) hRaw.set(lbl, []);
        hRaw.get(lbl).push(pt[1]);
        bubbleCount++;
      }
    }
  }

  // Tier 2: CIRCLE + TEXT bubbles (PKPM/YJK/AutoCAD)
  if (bubbleCount < 4) {
    const circles = [];
    const texts = [];
    for (const r of frameRecords) {
      const t = getType(r);
      const pt = getRecordPoint(r);
      if (!pt) continue;
      if (t === 'CIRCLE' && Number.isFinite(r.r) && r.r >= 100 && r.r <= 2500) {
        circles.push({ x: pt[0], y: pt[1], r: r.r });
      } else if (t === 'TEXT' || t === 'MTEXT') {
        const lbl = normalizeGridLabel(r.v ?? r.text, /axis|grid|轴/i.test(normalizeLayer(r)));
        if (lbl) texts.push({ x: pt[0], y: pt[1], lbl });
      }
    }
    for (const c of circles) {
      let best = null, bestD = c.r * 1.45;
      for (const tx of texts) {
        const d = Math.hypot(tx.x - c.x, tx.y - c.y);
        if (d <= bestD) { bestD = d; best = tx; }
      }
      if (!best) continue;
      const axis = classifyGridAxis(best.lbl);
      if (axis === 'vertical') {
        if (!vRaw.has(best.lbl)) vRaw.set(best.lbl, []);
        vRaw.get(best.lbl).push(c.x);
        bubbleCount++;
      } else if (axis === 'horizontal') {
        if (!hRaw.has(best.lbl)) hRaw.set(best.lbl, []);
        hRaw.get(best.lbl).push(c.y);
        bubbleCount++;
      }
    }
  }

  const collapse = (map) => {
    const out = {};
    for (const [k, vals] of map.entries()) {
      out[k] = { coord: round2(median(vals)), count: vals.length, tier: 2 };
    }
    return out;
  };
  const vertical = collapse(vRaw);
  const horizontal = collapse(hRaw);
  return {
    vertical,
    horizontal,
    verticalCount: Object.keys(vertical).length,
    horizontalCount: Object.keys(horizontal).length,
    bubbleCount
  };
}

// ---------------------------------------------------------------------------
// 3. Structural Frame Title Parser & 2D Frame Detector
// ---------------------------------------------------------------------------

const CN_NUM = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 首: 1, 底: 1 };

export function parseCnNum(tok) {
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

function basementFloorKey(text) {
  const match = /(?:地下|负)([一二三四五六七八九十两\d]+)层|(?<![A-Z0-9])(?:B(?:ASEMENT)?\s*(\d+)\s*F?|-(\d+)\s*F)(?![A-Z0-9])/iu.exec(text);
  const number = match && parseCnNum(match[1] || match[2] || match[3]);
  return number > 0 ? `B${number}` : null;
}

// "三、二十三" names two storeys. A range separator expands only its
// endpoints, even in a mixed title such as "四~二十二、二十四层".
export function planStoreys(text) {
  const normalized = text.normalize('NFKC').replace(/\s+/gu,'');
  const m = /(?<![B\d.地下负])([首底一二三四五六七八九十两\d]+(?:(?:层|F)?[、,~－—–至到-][首底一二三四五六七八九十两\d]+)+)(?:层|F\b)/iu.exec(normalized);
  if (!m) return null;
  const ids = new Set(), keys = [];
  for (const part of m[1].replace(/[层F]/giu,'').split(/[、,]/u)) {
    const pair = part.split(/[~－—–至到-]/u).map(parseCnNum);
    const [a,b=a] = pair;
    if (pair.length > 2 || !a || !b || b < a || b > 99) return null;
    keys.push(a===b ? a+'F' : a+'F-'+b+'F');
    for (let i=a;i<=b;i++) ids.add(i);
  }
  return { floorKey:keys.join(','), floors:[...ids].map(n=>n+'F'), sortOrder:Math.min(...ids) };
}

// Some title fonts export the left endpoint and the range mark as separate
// TEXT entities. Only use unambiguous neighbours on the same drawn baseline.
export function planCaptionReader(records) {
  const rows = new Map();
  const key = r => [r.cadSourceIndex ?? r.__src ?? '',r.l ?? r.layer,r.p[1],r.ht].join('|');
  const eligible = r => r?.t==='TEXT' && Array.isArray(r.p) && r.ht>0 && !r.fb && Math.abs(r.r ?? 0)<0.01;
  for (const r of records) {
    if (!eligible(r) || !/^(?:[首一二三四五六七八九十两\d]{1,3}|[~～至到－—–-]|\d{1,3}#)$/u.test(r.v?.trim?.() ?? '')) continue;
    const k=key(r);
    if (!rows.has(k)) rows.set(k,[]);
    rows.get(k).push(r);
  }
  return r => {
    const text=r.v ?? r.text ?? '';
    if (!eligible(r) || !/平面|布置图|配筋图|平法/.test(text)) return text;
    const near = rows.get(key(r));
    if (!near) return text;
    const left = x => near.filter(a=>a.p[0]<x && x-a.p[0]<=1.8*r.ht).sort((a,b)=>b.p[0]-a.p[0]);
    const [sep,other] = left(r.p[0]);
    if (!sep || other?.p[0]===sep.p[0]) return text;
    if (/^\d+#$/.test(sep.v) && /^楼/.test(text)) return sep.v+text;
    if (!/^[~～至到－—–-]$/u.test(sep.v) || !/^[一二三四五六七八九十两\d]/u.test(text)) return text;
    const [start,alt] = left(sep.p[0]);
    return start && alt?.p[0]!==start.p[0] && parseCnNum(start.v) ? start.v+sep.v+text : text;
  };
}

// Storey schedules embedded as INSERT text keep a shared parent handle.
// Read each separately, requiring independent floor, level and height columns.
// Do not infer a structural datum from a nearby stair or finished-floor note.
export function structuralStoreyTables(records) {
  const tables=[],groups=new Map();
  for (const r of records) {
    if (!r.fb || !r.h || !['TEXT','MTEXT'].includes(r.t) || !Array.isArray(r.p) || !r.p.slice(0,2).every(Number.isFinite)) continue;
    const k=JSON.stringify([r.cadSourceIndex??r.__src??0,r.h,r.fb]);
    if (!groups.has(k)) groups.set(k,[]);
    groups.get(k).push({v:cleanStructCadText(r.v??r.text).normalize('NFKC').replace(/\s/g,''),x:r.p[0],y:r.p[1],ht:r.ht,id:r.childHandle});
  }
  for (const [key,items] of groups) {
    const split=items.some(t=>t.v==='主楼层号');
    const headers=(split
      ? [/^主楼层号$/, /^标高H\(m\)$/i, /^层高\(m\)$/i, /^结构板面$/]
      : [/^层号$/, /^结构标高(?:\(m\))?$/i, /^层高\(m\)$/i]).map(re=>items.filter(t=>re.test(t.v)));
    if (!headers.every(h=>h.length===1)) continue;
    const [f,z,h,slab]=headers.map(g=>g[0]), pitch=Math.min(z.x-f.x,h.x-z.x);
    if (!(pitch>0) || !(f.ht>0) || Math.abs(h.y-f.y)>f.ht) continue;
    if (split ? Math.abs(slab.x-z.x)>pitch*.35 || !(z.y<f.y && f.y<slab.y && slab.y-z.y<=f.ht*2.5)
              : Math.abs(z.y-f.y)>f.ht) continue;
    const rows=[],issues=[],unresolved=[],used=new Set();
    const names=items.filter(t=>Math.abs(t.x-f.x)<pitch*.47 && /^(?:-?[1-9]\d?|屋面层?|楼梯屋面|屋顶)$/.test(t.v));
    for (const n of names) {
      // Split headers denote a slab boundary below the storey label. Heights
      // remain centred on the storey; a range must never become a single RF.
      const inColumn=(t,col)=>Math.abs(t.x-col.x)<pitch*.47 && (split && col===z
        ? t.y>=n.y-f.ht*1.25 && t.y<=n.y+f.ht*.4 : Math.abs(t.y-n.y)<f.ht*.6);
      const values=items.filter(t=>inColumn(t,z) && /\d/.test(t.v));
      const variable=values.some(t=>/[~～至]/.test(t.v));
      if (n.v==='屋顶' || variable) {
        issues.push(!variable?'unresolved_roof':/屋/.test(n.v)?'variable_roof_elevation':'variable_storey_elevation');
        unresolved.push({label:n.v,value:values.map(t=>t.v).join(' / '),handles:[n.id,...values.map(t=>t.id)].filter(Boolean)});
        continue;
      }
      const numeric=t=>/^[-+±]?\d{1,3}\.\d{2,3}$/.test(t.v);
      const level=values.filter(numeric),height=items.filter(t=>inColumn(t,h) && numeric(t));
      if (values.length!==1 || level.length!==1 || height.length>1 || used.has(level[0]) || used.has(height[0])) {
        issues.push('ambiguous_cells'); continue;
      }
      used.add(level[0]);
      if (height.length) used.add(height[0]);
      const mm=t=>Math.round(Number(t.v.replace('±',''))*1000);
      const floorKey=n.v.startsWith('屋面')?'RF':n.v==='楼梯屋面'?'STAIR_RF':n.v.startsWith('-')?'B'+n.v.slice(1):n.v+'F';
      rows.push({floorKey,elevationMm:mm(level[0]),heightMm:height.length?mm(height[0]):null,
        handles:[n.id,level[0].id,height[0]?.id].filter(Boolean)});
    }
    rows.sort((a,b)=>a.elevationMm-b.elevationMm);
    if (rows.length<2 || new Set(rows.map(r=>r.floorKey)).size!==rows.length) issues.push('missing_or_repeated_storey');
    for(let i=1;i<rows.length;i++){
      const prev=rows[i-1];
      if (!(prev.heightMm>0) || rows[i].elevationMm-prev.elevationMm!==prev.heightMm) issues.push('height_mismatch');
    }
    const [sourceIndex,handle,block]=JSON.parse(key);
    tables.push({sourceIndex,handle,block,rows,verified:!issues.length,issues:[...new Set(issues)],
      ...(unresolved.length ? {unresolved} : {})});
  }
  return tables;
}

// Both disciplines can use a dedicated printed rectangle. For expanded
// geometry only trust a plot block on the matching plotting layer.
export function plotBorderBounds(r) {
  if (!/^(?:LW)?POLYLINE$/i.test(r.t || r.type) || (r.c!==true && r.closed!==true)) return null;
  const layer=normalizeLayer(r);
  if (r.fb ? !(/^yichutu$/i.test(layer) && /^yct-/i.test(r.fb))
           : !/图框|图幅|(?:^|[-_ ])(?:PLOT|BORDER|FRAME)(?:$|[-_ ])/i.test(layer)) return null;
  if (!Array.isArray(r.pts) || r.pts.length!==4 || !r.pts.every(p=>Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) ||
      (r.bulges!=null && (!Array.isArray(r.bulges) || r.bulges.some(b=>b!==0)))) return null;
  const [minX,minY,maxX,maxY]=getRecordBBox(r);
  if (Math.min(maxX-minX,maxY-minY)<15000 || new Set(r.pts.map(([x,y])=>x+','+y)).size!==4) return null;
  if (!r.pts.every(([x,y],i)=>{
    const [u,v]=r.pts[(i+1)%4];
    return (x===minX || x===maxX) && (y===minY || y===maxY) && ((x===u)!==(y===v));
  })) return null;
  return {minX,minY,maxX,maxY};
}

export function parseStructuralTitle(rawText) {
  const text = cleanStructCadText(rawText);
  if (!text || text.length < 3 || text.length > 60) return null;
  if (/(?:^|[，,、]|梁|板|柱)\s*(?:详见|参见|见)(?:梁|板|柱|基础)?平面/.test(text)) return null;
  if (/[。；]|总说明|设计说明|专篇|目录|详图汇总|修改|移动|配筋同|同底板|兼作过梁|板厚(?:度)?\s*\d|按.*配筋$|未注明|柱平面定位[：:]/u.test(text)) return null;

  // Require an explicit drawing/plan/schedule keyword so stray revision notes ("悬挑楼梯h=250mm", "加梁加柱") never masquerade as plan titles.
  const hasDrawingKeyword = /平面|配筋|施工图|布置图|模板|结构图|剖面|柱表|平法|PLAN|SECTION|FRAMING|SLAB|COLUMN|FOUNDATION|PILE|FOOTING/i.test(text);
  if (!hasDrawingKeyword) return null;

  let planKind = 'unknown';
  if (/楼梯|STAIR/i.test(text)) planKind = 'stair_struct';
  else if (groundBeamTitle.test(text)) planKind = 'beam_plan';
  // A layout commonly includes a full copy of the background beams and
  // columns. Only a layout title can demote it, never a cross-reference in a
  // note or a combined primary reinforcement drawing.
  else if (!/详见|参见|见图|说明|注[:：]|梁平法|梁配筋|梁平面|柱平法|结构平面|基础|桩位|FRAMING|BEAM/i.test(text) &&
    /(?:叠合(?:楼|底)?板|预制(?:混凝土)?(?:叠合)?(?:楼板|底板|板|构件))\s*(?:平面(?:布置)?|布置)图|PRECAST[\s_-]+(?:FLOOR[\s_-]+)?SLAB[\s_-]+(?:LAYOUT|PLAN)/i.test(text)) planKind = 'precast_layout';
  else if (/柱平面布置图$/.test(text)) planKind = 'column_plan';
  else if (/桩位|桩基|承台|基础|底板|FOUNDATION|PILE|FOOTING/i.test(text)) planKind = 'foundation_plan';
  else if (/柱平法|柱布置|柱表|墙柱平法|COLUMN/i.test(text)) planKind = 'column_plan';
  else if (/梁平法|梁配筋|梁(?:结构)?(?:平面|布置)|FRAMING|BEAM/i.test(text)) planKind = 'beam_plan';
  else if (/板配筋|模板|结构平面布置|板平面布置图$|SLAB/i.test(text)) planKind = 'slab_plan';
  else if (/结构平面/u.test(text)) planKind = 'framing_plan';
  else return null;

  let floors = [];
  let floorKey = null;
  let elevRangeMm = null;
  let minElevationMm = null;

  // Elevation range like (-0.050~9.850) or 9.850标高以上
  const rng = /[（(]([+-]?\d+\.\d{2,3})\s*[~～-]\s*([+-]?\d+\.\d{2,3})[）)]/.exec(text)
    ?? /^([+-]?\d+\.\d{2,3})\s*[~～]\s*([+-]?\d+\.\d{2,3})\s*柱平面布置图$/.exec(text);
  if (rng) {
    elevRangeMm = [Math.round(Number(rng[1]) * 1000), Math.round(Number(rng[2]) * 1000)];
  }
  const above = /([+-]?\d+\.\d{2,3})\s*(?:标高以上|以上(?=柱平面布置图$))/u.exec(text);
  if (above) {
    minElevationMm = Math.round(Number(above[1]) * 1000);
  }

  const listed=planStoreys(text);
  if (listed) ({floors,floorKey}=listed);
  if (!floorKey) {
    const basementKey = basementFloorKey(text);
    if (basementKey) {
      floorKey = basementKey;
      floors = [floorKey];
    } else if (/机房顶|屋顶机房/u.test(text)) {
      floorKey = 'ROOF_MR';
      floors = ['ROOF_MR'];
    } else if (/屋面|屋顶|ROOF|\bRF\b/iu.test(text)) {
      floorKey = 'RF';
      floors = ['RF'];
    } else if (!genericBasementTitle.test(text)) {
      const sm = /([一二三四五六七八九十首底\d]+)\s*层|\b(\d{1,2})\s*F\b/iu.exec(text);
      if (sm) {
        const n = parseCnNum(sm[1] || sm[2]);
        if (n && n >= 1 && n <= 99) {
          floorKey = `${n}F`;
          floors = [floorKey];
        }
      }
    }
  }

  const datum = /[（(]([+-]?\d+\.\d{2,3})[）)]|([+-]?\d+\.\d{2,3})\s*标高(?!以上)|标高\s*([+-]?\d+\.\d{2,3})/u.exec(text);
  const titleElevationMm = datum ? Math.round(Number(datum[1] || datum[2] || datum[3]) * 1000) : null;
  return { rawTitle: text, planKind, floorKey, floors, elevRangeMm, minElevationMm, titleElevationMm };
}

/**
 * Detect structural plan frames in 2D space by clustering AXIS/BEAM/COLU connected
 * bounding boxes, then binding nearby titleblock INSERT attributes, caption texts,
 * and structural spot elevations.
 */
export function detectStructuralFrames(records, options = {}) {
  // Coordinates, block handles and title locations are local to each DWG.
  // Only combine the solved frames, after their captions have been bound.
  if (!records.some(r => r?.cadSourceIndex != null)) return detectDrawingFrames(records, options);
  const drawings = new Map();
  for (const record of records) {
    const index = record?.cadSourceIndex ?? 0;
    if (!drawings.has(index)) drawings.set(index, []);
    drawings.get(index).push(record);
  }
  const frames = [];
  for (const [index, rows] of drawings) {
    for (const frame of detectDrawingFrames(rows, options)) {
      frame.cadSourceIndex = index;
      if (drawings.size > 1) frame.frameId = 'src_' + index + '_' + frame.frameId;
      frames.push(frame);
    }
  }
  return frames;
}

export function splitStructuralFrames(records, options = {}) {
  const all = detectStructuralFrames(records, options);
  const layouts = all.filter(f => f.planKind === 'precast_layout');
  if (!layouts.length) return { frames: all, referenceLayouts: [], primaryRecords: records };
  const frames = all.filter(f => f.planKind !== 'precast_layout');
  const background = new Set();
  for (const frame of layouts) for (const record of frame.records) background.add(record);
  // A record on a shared clip boundary still belongs to the primary sheet.
  for (const frame of frames) for (const record of frame.records) background.delete(record);
  const referenceLayouts = layouts.map(f => ({
    sourceIndex: f.cadSourceIndex ?? null, title: f.rawTitle, floorKey: f.floorKey,
    beamLineCount: f.metrics.beamLineCount, columnOutlineCount: f.metrics.colPolyCount,
    bounds: f.cadBounds
  }));
  return { frames, referenceLayouts, primaryRecords: records.filter(r => !background.has(r)) };
}

function detectDrawingFrames(records, options) {
  const mergeGapMm = Number.isFinite(options.mergeGapMm) ? options.mergeGapMm : 10000;
  const beamLayerRe = options.beamLayerRegex || defaultBeamLayer;
  const colLayerRe = options.columnLayerRegex || /^COLU?$|^COL_|结构柱|S-COLS/i;
  const axisLayerRe = options.axisLayerRegex || (options.includeFoundation
    ? /AXIS|GRID|轴线|轴号|DOTE/i : /AXIS|轴线|DOTE/i);
  const sectionLayerRe = options.sectionLayerRegex || /截面|BEAM_TEXT|梁标注/i;
  const includeStairStruct = options.includeStairStruct === true;
  const includeFoundation = options.includeFoundation === true;

  // 1. Seed 2D spatial clusters from structural geometry (AXIS lines, BEAM lines, COLU polylines)
  const boxes = [];
  const sheetTitleBlocks = [];
  const borders = [];
  const captionCandidates = [];
  const caption = planCaptionReader(records);

  for (const r of records) {
    const t = getType(r);
    const l = normalizeLayer(r);

    if (t==='LWPOLYLINE' || t==='POLYLINE') {
      const bounds=plotBorderBounds(r);
      if (bounds) borders.push({...bounds,handle:r.h});
    }

    // Collect titleblock INSERTs carrying drawing titles (图名 / TITLE / DRAWING_NAME)
    if (t === 'INSERT' && Array.isArray(r.a)) {
      const titleAttr = r.a.find(a => /^(?:图名|图纸名称|TITLE|DRAWING_NAME|SHEET_NAME)$/i.test(String(a?.tag || '').trim()) && String(a?.val ?? a?.value ?? '').trim());
      const pt = getRecordPoint(r);
      if (titleAttr && pt) {
        const parsed = parseStructuralTitle(titleAttr.val ?? titleAttr.value);
        if (parsed) {
          const sx = Array.isArray(r.s) && Number.isFinite(r.s[0]) ? Math.abs(r.s[0]) : 100;
          const attrPt = Array.isArray(titleAttr.p) && titleAttr.p.length >= 2 && Number.isFinite(titleAttr.p[0]) && Number.isFinite(titleAttr.p[1])
            ? titleAttr.p
            : pt;
          sheetTitleBlocks.push({ ...parsed, x: pt[0], y: pt[1], tx: attrPt[0], ty: attrPt[1], scale: sx });
        }
      }
    }

    if ((t === 'TEXT' || t === 'MTEXT') && !/修改|修订|REV|CLOUD/i.test(l)) {
      const pt = getRecordPoint(r);
      const parsed = parseStructuralTitle(caption(r));
      if (pt && parsed) {
        captionCandidates.push({ ...parsed, x: pt[0], y: pt[1], layer: l, nested:!!r.fb, ht: Number(r.ht ?? r.h ?? 0) });
      }
    }

    if ((t === 'LINE' && axisLayerRe.test(l)) ||
        (t === 'LINE' && beamLayerRe.test(l) && !nonMemberLayer.test(l)) ||
        ((t === 'LWPOLYLINE' || t === 'POLYLINE') && colLayerRe.test(l)) ||
        (includeFoundation && ((t === 'INSERT' && axisLayerRe.test(l)) ||
          ((t === 'LWPOLYLINE' || t === 'POLYLINE') && capLayer.test(l))))) {
      const bb = getRecordBBox(r);
      if (bb) boxes.push(bb);
    }
  }

  // Filter out drawing-index catalog tables (many titles stacked vertically at nearly identical X)
  const xBucketCounts = new Map();
  for (const c of captionCandidates) {
    const xb = Math.round(c.x / 5000);
    xBucketCounts.set(xb, (xBucketCounts.get(xb) || 0) + 1);
  }
  const filteredCaptions = captionCandidates.filter(c => (xBucketCounts.get(Math.round(c.x / 5000)) || 0) < 6);

  // Build coarse 2D connected clusters using grid-bucketed AABBs for O(N) speed
  const clusters = [];
  for (const bb of boxes) {
    let hit = null;
    for (const cl of clusters) {
      if (bb[0] <= cl.maxX + mergeGapMm && bb[2] >= cl.minX - mergeGapMm &&
          bb[1] <= cl.maxY + mergeGapMm && bb[3] >= cl.minY - mergeGapMm) {
        hit = cl;
        break;
      }
    }
    if (!hit) {
      clusters.push({ minX: bb[0], minY: bb[1], maxX: bb[2], maxY: bb[3], count: 1 });
    } else {
      if (bb[0] < hit.minX) hit.minX = bb[0];
      if (bb[1] < hit.minY) hit.minY = bb[1];
      if (bb[2] > hit.maxX) hit.maxX = bb[2];
      if (bb[3] > hit.maxY) hit.maxY = bb[3];
      hit.count++;
    }
  }
  // Iteratively merge any overlapping clusters
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i], b = clusters[j];
        if (a.minX <= b.maxX + mergeGapMm && a.maxX >= b.minX - mergeGapMm &&
            a.minY <= b.maxY + mergeGapMm && a.maxY >= b.minY - mergeGapMm) {
          a.minX = Math.min(a.minX, b.minX);
          a.minY = Math.min(a.minY, b.minY);
          a.maxX = Math.max(a.maxX, b.maxX);
          a.maxY = Math.max(a.maxY, b.maxY);
          a.count += b.count;
          clusters.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }

  // Keep substantial structural plan clusters (span >= 10 m and >= 15 primitives)
  const planClusters = clusters
    .filter(c => includeFoundation
      ? c.count >= 2 && c.maxX > c.minX && c.maxY > c.minY
      : c.count >= 15 && (c.maxX - c.minX) >= 6000 && (c.maxY - c.minY) >= 6000)
    .sort((a, b) => a.minX - b.minX || b.minY - a.minY);

  const pad = 12000;
  const frames = [];
  const usedSheetIdx = new Set();

  // Catalogues and vertically stacked plans can have identical title Xs.
  // A single substantial cluster and one distinct caption within its own
  // closed sheet take precedence over the global catalogue heuristic.
  const sheetByCluster=new Map();
  for (const b of borders) {
    if (borders.some(o=>o!==b && b.minX<o.maxX && b.maxX>o.minX && b.minY<o.maxY && b.maxY>o.minY)) continue;
    const inside=planClusters.filter(c=>c.minX>=b.minX && c.maxX<=b.maxX && c.minY>=b.minY && c.maxY<=b.maxY &&
      c.count>=15 && Math.min(c.maxX-c.minX,c.maxY-c.minY)>=6000);
    if (inside.length!==1) continue;
    const contains=(x,y)=>x>b.minX && x<b.maxX && y>b.minY && y<b.maxY;
    const titles=captionCandidates.filter(c=>!c.nested && contains(c.x,c.y) &&
      /平面布置图$/.test(c.rawTitle) && !/详见|参见|见图|说明|注[:：]/.test(c.rawTitle));
    if (!titles.length) continue;
    for (let i=0;i<sheetTitleBlocks.length;i++) {
      const block=sheetTitleBlocks[i];
      if (!contains(block.tx,block.ty)) continue;
      usedSheetIdx.add(i);
      titles.push(block);
    }
    const unique=titles.every(c=>c.rawTitle===titles[0].rawTitle);
    sheetByCluster.set(inside[0],{border:b,title:unique?titles[0]:null,
      ...(unique?{}:{conflictingTitles:[...new Set(titles.map(c=>c.rawTitle))]})});
  }

  // Precompute clipped bounds per cluster and compute each record's bbox center ONCE
  // instead of rescanning all records × planClusters times.
  const clusterMeta = planClusters.map((cl, idx) => {
    const bounds = {
      minX: round2(cl.minX - pad),
      minY: round2(cl.minY - pad),
      maxX: round2(cl.maxX + pad),
      maxY: round2(cl.maxY + pad)
    };
    let clipMinX = bounds.minX, clipMaxX = bounds.maxX, clipMinY = bounds.minY, clipMaxY = bounds.maxY;
    const border=sheetByCluster.get(cl)?.border;
    if (border) {
      clipMinX=Math.max(clipMinX,border.minX);
      clipMinY=Math.max(clipMinY,border.minY);
      clipMaxX=Math.min(clipMaxX,border.maxX);
      clipMaxY=Math.min(clipMaxY,border.maxY);
    }
    for (let j = 0; j < planClusters.length; j++) {
      if (j === idx) continue;
      const o = planClusters[j];
      const yOverlap = Math.min(cl.maxY, o.maxY) - Math.max(cl.minY, o.minY) > -pad;
      const xOverlap = Math.min(cl.maxX, o.maxX) - Math.max(cl.minX, o.minX) > -pad;
      if (yOverlap && o.minX > cl.maxX) clipMaxX = Math.min(clipMaxX, (cl.maxX + o.minX) * 0.5);
      if (yOverlap && o.maxX < cl.minX) clipMinX = Math.max(clipMinX, (o.maxX + cl.minX) * 0.5);
      if (xOverlap && o.minY > cl.maxY) clipMaxY = Math.min(clipMaxY, (cl.maxY + o.minY) * 0.5);
      if (xOverlap && o.maxY < cl.minY) clipMinY = Math.max(clipMinY, (o.maxY + cl.minY) * 0.5);
    }
    return {
      cl, bounds, clipMinX, clipMaxX, clipMinY, clipMaxY,
      frameRecords: [], beamLineCount: 0, colPolyCount: 0, sectionTextCount: 0, slabCalloutCount: 0,
      spotElevationsMm: []
    };
  });

  if (clusterMeta.length > 0) {
    for (const r of records) {
      const bb = getRecordBBox(r);
      if (!bb) continue;
      const cx = (bb[0] + bb[2]) * 0.5;
      const cy = (bb[1] + bb[3]) * 0.5;
      let t = null, l = null, txt = null, parsedSlab = undefined;
      for (let idx = 0; idx < clusterMeta.length; idx++) {
        const cm = clusterMeta[idx];
        if (cx < cm.clipMinX || cx > cm.clipMaxX || cy < cm.clipMinY || cy > cm.clipMaxY) continue;
        cm.frameRecords.push(r);
        if (t === null) {
          t = getType(r);
          l = normalizeLayer(r);
        }
        if (t === 'LINE' && beamLayerRe.test(l) && !nonMemberLayer.test(l)) cm.beamLineCount++;
        if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && colLayerRe.test(l)) cm.colPolyCount++;
        if (t === 'TEXT' || t === 'MTEXT') {
          if (txt === null) txt = cleanStructCadText(r.v ?? r.text);
          if (sectionLayerRe.test(l) && parseStructuralBeamCallout(txt)) cm.sectionTextCount++;
          if (parsedSlab === undefined) parsedSlab = parseSlabCallout(txt);
          if (parsedSlab) {
            if (parsedSlab.thicknessMm !== null) cm.slabCalloutCount++;
            if (parsedSlab.spotElevationMm !== null) cm.spotElevationsMm.push(parsedSlab.spotElevationMm);
          }
        }
      }
    }
  }

  for (let idx = 0; idx < clusterMeta.length; idx++) {
    const { cl, bounds, clipMinX, clipMaxX, clipMinY, clipMaxY, frameRecords, beamLineCount, colPolyCount, sectionTextCount, slabCalloutCount, spotElevationsMm } = clusterMeta[idx];

    // Infer intrinsic structural kind from geometry/layer composition first (used to disambiguate sheet titleblocks)
    let intrinsicKind = 'unknown';
    if (beamLineCount >= 4 && sectionTextCount >= 1) intrinsicKind = 'beam_plan';
    else if (beamLineCount >= 4 && slabCalloutCount >= 1 && sectionTextCount === 0) intrinsicKind = 'slab_plan';
    else if (beamLineCount >= 4) intrinsicKind = 'beam_plan';
    else if (colPolyCount >= 2 && beamLineCount < 4) intrinsicKind = 'column_plan';

    // Bind best titleblock INSERT (invariant to top-left vs bottom-left sheet origin using title attribute anchor + kind affinity)
    const cx = (cl.minX + cl.maxX) * 0.5;
    const cy = (cl.minY + cl.maxY) * 0.5;
    const sheet=sheetByCluster.get(cl);
    let bestTitle = sheet?.title ?? null;
    let bestSheetIdx = -1;
    let bestScore = Infinity;

    for (let si = 0; !sheet && si < sheetTitleBlocks.length; si++) {
      if (usedSheetIdx.has(si)) continue;
      const sb = sheetTitleBlocks[si];
      const wSpan = 950 * sb.scale;
      const hSpan = 720 * sb.scale;
      // Support both bottom-left (y..y+hSpan) and top-left (y-hSpan..y) titleblock anchors
      const inX = cx >= sb.x - 15000 && cx <= sb.x + wSpan + 15000;
      const inY = (cy >= sb.y - 12000 && cy <= sb.y + hSpan + 12000) ||
                  (cy <= sb.y + 12000 && cy >= sb.y - hSpan - 12000) ||
                  (Math.abs(cy - sb.ty) <= hSpan * 0.85);
      if (!inX || !inY) continue;
      // Measure distance from cluster center to titleblock text anchor (and sheet center)
      const distToAttr = Math.hypot(cx - sb.tx, cy - sb.ty);
      const distToOrigin = Math.hypot(cx - (sb.x + wSpan * 0.45), cy - sb.ty);
      let kindPenalty = 0;
      if (intrinsicKind === 'beam_plan' && sb.planKind === 'beam_plan') kindPenalty = -40000;
      else if (intrinsicKind === 'slab_plan' && sb.planKind === 'slab_plan') kindPenalty = -40000;
      else if (intrinsicKind === 'column_plan' && sb.planKind === 'column_plan') kindPenalty = -40000;
      else if (intrinsicKind === 'slab_plan' && sb.planKind === 'beam_plan') kindPenalty = 60000;
      else if (intrinsicKind === 'beam_plan' && sb.planKind === 'slab_plan') kindPenalty = 60000;
      else if (intrinsicKind === 'column_plan' && (sb.planKind === 'beam_plan' || sb.planKind === 'slab_plan')) kindPenalty = 60000;
      const score = Math.min(distToAttr, distToOrigin) + kindPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestTitle = sb;
        bestSheetIdx = si;
      }
    }
    if (bestSheetIdx >= 0) usedSheetIdx.add(bestSheetIdx);

    // Fallback: bind nearest filtered caption inside clipped bounds
    if (!sheet && !bestTitle) {
      let bestCapDist = Infinity;
      for (const cap of filteredCaptions) {
        if (cap.x >= clipMinX && cap.x <= clipMaxX && cap.y >= clipMinY && cap.y <= clipMaxY) {
          const d = Math.hypot(cap.x - cx, cap.y - cy);
          if (d < bestCapDist) { bestCapDist = d; bestTitle = cap; }
        }
      }
    }

    // Resolve final planKind (preferring beam_plan when >=20 beam section callouts exist, or slab_plan when 0 section texts + slab title)
    let planKind = bestTitle?.planKind || intrinsicKind;
    if (planKind === 'unknown' || planKind === 'framing_plan') {
      planKind = intrinsicKind;
    }
    if (planKind === 'slab_plan' && sectionTextCount >= 20) {
      planKind = 'beam_plan';
    }
    if (planKind === 'beam_plan' && sectionTextCount === 0 && slabCalloutCount > 0 && bestTitle?.planKind !== 'beam_plan') {
      planKind = 'slab_plan';
    }

    if (planKind === 'stair_struct' && !includeStairStruct) continue;
    if (planKind === 'foundation_plan' && !includeFoundation) continue;
    if (planKind === 'unknown') continue;

    // Dominant structural elevation (median of distinct/sorted spot elevations avoids rooftop machine-room outliers)
    let inferredElevationMm = bestTitle?.titleElevationMm ?? null;
    if (inferredElevationMm === null && spotElevationsMm.length > 0) {
      const sorted = [...spotElevationsMm].sort((a, b) => a - b);
      inferredElevationMm = sorted[Math.floor(sorted.length * 0.5)];
    }

    frames.push({
      frameId: `struct_${idx + 1}_${planKind}`,
      ...(sheet ? {plotBorderHandle:sheet.border.handle,captionConflict:!sheet.title} : {}),
      ...(sheet?.conflictingTitles ? {conflictingTitles:sheet.conflictingTitles} : {}),
      planKind,
      rawTitle: bestTitle?.rawTitle || null,
      floorKey: bestTitle?.floorKey || null,
      floors: bestTitle?.floors ? [...bestTitle.floors] : [],
      elevRangeMm: bestTitle?.elevRangeMm || null,
      minElevationMm: bestTitle?.minElevationMm ?? null,
      inferredElevationMm,
      spotElevationsMm: [...new Set(spotElevationsMm)].sort((a, b) => a - b),
      cadBounds: {
        minX: round2(cl.minX),
        minY: round2(cl.minY),
        maxX: round2(cl.maxX),
        maxY: round2(cl.maxY)
      },
      clipBounds: {
        minX: round2(clipMinX),
        minY: round2(clipMinY),
        maxX: round2(clipMaxX),
        maxY: round2(clipMaxY)
      },
      metrics: {
        recordCount: frameRecords.length,
        beamLineCount,
        colPolyCount,
        sectionTextCount,
        slabCalloutCount
      },
      records: frameRecords
    });
  }

  return frames;
}

// ---------------------------------------------------------------------------
// 4. Cross-Discipline Grid Alignment onto Architectural globalGridTable
// ---------------------------------------------------------------------------

export function alignStructuralFrameToGridTable(frame, referenceGrids, options = {}) {
  const extractGrid = options.extractFrameGridSystem || defaultExtractGridSystem;
  const gridSystem = frame.gridSystem || extractGrid(frame.records || []);

  const refV = new Map();
  const refH = new Map();
  for (const [k, v] of Object.entries(referenceGrids?.verticalMm || referenceGrids?.vertical || {})) {
    if (Number.isFinite(v)) refV.set(String(k).toUpperCase(), v);
  }
  for (const [k, v] of Object.entries(referenceGrids?.horizontalMm || referenceGrids?.horizontal || {})) {
    if (Number.isFinite(v)) refH.set(String(k).toUpperCase(), v);
  }

  const matchedVPairs = [];
  const matchedHPairs = [];
  for (const [name, info] of Object.entries(gridSystem.vertical || {})) {
    const key = name.toUpperCase();
    if (refV.has(key)) matchedVPairs.push({ name: key, cad: info.coord, refMm: refV.get(key), alts: info.alternateCoords });
  }
  for (const [name, info] of Object.entries(gridSystem.horizontal || {})) {
    const key = name.toUpperCase();
    if (refH.has(key)) matchedHPairs.push({ name: key, cad: info.coord, refMm: refH.get(key), alts: info.alternateCoords });
  }

  if (matchedVPairs.length === 0 || matchedHPairs.length === 0) {
    return {
      aligned: false,
      gridSystem,
      calibration: null,
      registration: {
        matchedVerticalCount: matchedVPairs.length,
        matchedHorizontalCount: matchedHPairs.length,
        residualMaxMm: null,
        confidence: 'uncalibrated'
      }
    };
  }

  // Estimate scale from pairwise grid distances (handles 1:1 mm vs scaled sheets automatically)
  const scaleCands = [];
  for (let i = 0; i < matchedVPairs.length; i++) {
    for (let j = i + 1; j < matchedVPairs.length; j++) {
      const dRef = Math.abs(matchedVPairs[j].refMm - matchedVPairs[i].refMm);
      const dCad = Math.abs(matchedVPairs[j].cad - matchedVPairs[i].cad);
      if (dRef >= 1000 && dCad >= 10) scaleCands.push(dRef / dCad);
    }
  }
  for (let i = 0; i < matchedHPairs.length; i++) {
    for (let j = i + 1; j < matchedHPairs.length; j++) {
      const dRef = Math.abs(matchedHPairs[j].refMm - matchedHPairs[i].refMm);
      const dCad = Math.abs(matchedHPairs[j].cad - matchedHPairs[i].cad);
      if (dRef >= 1000 && dCad >= 10) scaleCands.push(dRef / dCad);
    }
  }
  let scaleMmPerUnit = options.scaleMmPerUnit ?? 1;
  if (!Number.isFinite(options.scaleMmPerUnit) && scaleCands.length > 0) {
    const medScale = median(scaleCands);
    // Snap to clean CAD scale if close (1, 10, 1000, etc.)
    const cleanScales = [1, 10, 20, 50, 100, 1000];
    const nearest = cleanScales.find(s => Math.abs(medScale - s) / s <= 0.02);
    scaleMmPerUnit = nearest ?? round2(medScale);
  }

  const oxCands = matchedVPairs.map(p => p.cad - p.refMm / scaleMmPerUnit);
  const oyCands = matchedHPairs.map(p => p.cad - p.refMm / scaleMmPerUnit);
  const ox = median(oxCands);
  const oy = median(oyCands);

  let maxResMm = 0;
  for (const p of matchedVPairs) {
    const cands = [p.cad, ...(Array.isArray(p.alts) ? p.alts : [])];
    const bestErr = Math.min(...cands.map(c => Math.abs((c - ox) * scaleMmPerUnit - p.refMm)));
    if (bestErr > maxResMm) maxResMm = bestErr;
  }
  for (const p of matchedHPairs) {
    const cands = [p.cad, ...(Array.isArray(p.alts) ? p.alts : [])];
    const bestErr = Math.min(...cands.map(c => Math.abs((c - oy) * scaleMmPerUnit - p.refMm)));
    if (bestErr > maxResMm) maxResMm = bestErr;
  }
  maxResMm = round2(maxResMm);

  const totalMatched = matchedVPairs.length + matchedHPairs.length;
  const confidence = (totalMatched >= 4 && maxResMm <= 25)
    ? 'high'
    : (totalMatched >= 2 && maxResMm <= 100 ? 'medium' : 'low');

  // Retain diagnostic matches without offering a transform for model writes.
  const aligned = confidence !== 'low' && Number.isFinite(scaleMmPerUnit) && scaleMmPerUnit > 0;
  return {
    aligned,
    gridSystem,
    calibration: aligned ? {
      origin: { x: round2(ox), y: round2(oy) },
      scaleMmPerUnit,
      offsetMm: { x: 0, y: 0 }
    } : null,
    registration: {
      matchedVerticalCount: matchedVPairs.length,
      matchedHorizontalCount: matchedHPairs.length,
      matchedVerticalGrids: matchedVPairs.map(p => p.name),
      matchedHorizontalGrids: matchedHPairs.map(p => p.name),
      scaleMmPerUnit,
      residualMaxMm: maxResMm,
      confidence
    }
  };
}

// ---------------------------------------------------------------------------
// 5. Floor / Elevation Matching for Structural Frames
// ---------------------------------------------------------------------------

/**
 * Match a structural frame to architectural floor(s) using:
 * 1) Explicit title floorKey(s)
 * 2) Elevation range (e.g. (-0.050~9.850) or 9.850标高以上 for multi-floor column plans)
 * 3) Dominant structural spot elevation matched against archLevels (allowing standard -50..-200 mm finish drop)
 */
export function matchStructuralFrameToFloors(frame, archLevels = []) {
  if (frame.captionConflict) return {floorKeys:[],primaryFloorKey:null,matchMethod:'conflicting_captions',elevationDiffMm:null};
  const levels = [...archLevels]
    .filter(l => l && l.floorKey && Number.isFinite(l.elevationMm))
    .sort((a, b) => a.elevationMm - b.elevationMm);
  const byKey = new Map(levels.map(l => [String(l.floorKey).toUpperCase(), l]));
  const byBasementKey = new Map(levels.flatMap(l =>
    [l.name, l.floorKey].map(basementFloorKey).filter(Boolean).map(key => [key, l])
  ));
  const unnumberedBasement = levels.find(l =>
    !basementFloorKey(l.floorKey) && !basementFloorKey(l.name)
    && (genericBasementTitle.test(l.floorKey) || genericBasementTitle.test(l.name))
  );
  const basementLevels = levels.filter(l =>
    l.elevationMm < -10 || basementFloorKey(l.floorKey) || basementFloorKey(l.name)
    || genericBasementTitle.test(l.floorKey) || genericBasementTitle.test(l.name)
  );
  const title = frame.rawTitle ?? '';
  const explicitFloors = Array.isArray(frame.floors) && frame.floors.length
    ? frame.floors
    : [basementFloorKey(frame.floorKey) ?? basementFloorKey(title)].filter(Boolean);

  // 1) Explicit floorKey(s) from title
  if (explicitFloors.length > 0) {
    const matched = explicitFloors.map(key => {
      const k = String(key).toUpperCase();
      const basementKey = basementFloorKey(k);
      const level = byKey.get(k) ?? byBasementKey.get(basementKey)
        ?? (basementKey === 'B1' ? unnumberedBasement ?? (basementLevels.length === 1 ? basementLevels[0] : null) : null);
      return level ? String(level.floorKey).toUpperCase() : k;
    });
    return {
      floorKeys: matched,
      primaryFloorKey: matched[0],
      matchMethod: 'explicit_title',
      elevationDiffMm: 0
    };
  }

  // 2) Elevation range (e.g. column plans spanning multiple stories)
  if (frame.elevRangeMm && levels.length > 0) {
    const [zMin, zMax] = frame.elevRangeMm;
    const matched = levels
      .filter(l => l.elevationMm >= zMin - 150 && l.elevationMm < zMax - 100)
      .map(l => String(l.floorKey).toUpperCase());
    if (matched.length > 0) {
      return {
        floorKeys: matched,
        primaryFloorKey: matched[0],
        matchMethod: 'elevation_range',
        elevationDiffMm: 0
      };
    }
  }
  if (Number.isFinite(frame.minElevationMm) && levels.length > 0) {
    const matched = levels
      .filter(l => l.elevationMm >= frame.minElevationMm - 150 && l.floorKey.toUpperCase() !== 'RF' && l.floorKey.toUpperCase() !== 'ROOF_MR')
      .map(l => String(l.floorKey).toUpperCase());
    if (matched.length > 0) {
      return {
        floorKeys: matched,
        primaryFloorKey: matched[0],
        matchMethod: 'elevation_above',
        elevationDiffMm: 0
      };
    }
  }

  // 3) Structural spot elevation -> architectural level matching
  // Standard structural top of beam/slab sits 0..150 mm below architectural finish level.
  const isBasement = genericBasementTitle.test(title);
  const isGroundBeam = groundBeamTitle.test(title);
  const spotLevels = isBasement || (isGroundBeam && basementLevels.length > 0) ? basementLevels : levels;
  const elevation = frame.inferredElevationMm ?? frame.titleElevationMm ?? parseStructuralTitle(title)?.titleElevationMm;
  if (Number.isFinite(elevation) && spotLevels.length > 0) {
    let best = null;
    let bestScore = Infinity;
    for (const lv of spotLevels) {
      const diff = elevation - lv.elevationMm; // typically -50 mm
      // Prefer diff in [-250, +80] mm; heavily penalize larger offsets
      const score = (diff >= -250 && diff <= 80) ? Math.abs(diff + 50) : Math.abs(diff) + 1000;
      if (score < bestScore) {
        bestScore = score;
        best = { lv, diff };
      }
    }
    if (best && Math.abs(best.diff) <= 600) {
      const k = String(best.lv.floorKey).toUpperCase();
      return {
        floorKeys: [k],
        primaryFloorKey: k,
        matchMethod: 'spot_elevation',
        elevationDiffMm: round2(best.diff)
      };
    }
  }

  const lowest = basementLevels[0] ?? (isGroundBeam ? levels[0] : null);
  if ((isBasement || isGroundBeam) && lowest) {
    const k = String(lowest.floorKey).toUpperCase();
    return { floorKeys: [k], primaryFloorKey: k, matchMethod: 'basement_title', elevationDiffMm: null };
  }

  const explicitLevel = byKey.get(String(frame.floorKey).toUpperCase());
  if (explicitLevel) {
    const k = String(explicitLevel.floorKey).toUpperCase();
    return { floorKeys: [k], primaryFloorKey: k, matchMethod: 'explicit_title', elevationDiffMm: 0 };
  }

  return { floorKeys: [], primaryFloorKey: null, matchMethod: 'unmatched', elevationDiffMm: null };
}

// ---------------------------------------------------------------------------
// 6. Double-Line Beam Collapse, Callout Binding, Columns & Slabs
// ---------------------------------------------------------------------------

// On dedicated X/Y beam annotation layers the transverse line by the text
// starts or ends on the intended centreline. Never share it with a neighbour.
function beamLeaderTargets(records, labels, beams, scale) {
  const lines=new Map(), targets=new Map();
  for (const row of records) {
    const layer=normalizeLayer(row);
    if (!/BeamText[-_][XY]$/i.test(layer)) continue;
    const type=getType(row);
    let ends, anchor;
    if (type==='LINE') {
      const ep=getLineEndpoints(row);
      if (!ep) continue;
      ends=[[ep[0],ep[1]],[ep[2],ep[3]]];
    } else if (['LWPOLYLINE','POLYLINE'].includes(type) && !row.c && !row.closed &&
        !(row.b??row.bulges)?.some?.(n=>n!==0)) {
      const pts=getPolylinePoints(row);
      if (pts?.length!==3) continue;
      const axis=/X$/i.test(layer)?0:1;
      const [first,elbow,last]=pts;
      const across=p=>Math.abs(p[axis]-elbow[axis])*scale<=2;
      if (across(first)===across(last)) continue;
      const tip=across(first)?first:last;
      const tail=across(first)?last:first;
      if (Math.abs(tail[1-axis]-elbow[1-axis])*scale>2) continue;
      anchor=tail;
      ends=[elbow,tip];
    } else continue;
    if (!lines.has(layer)) lines.set(layer,[]);
    lines.get(layer).push({ends,anchor,handle:row.h??row.handle});
  }
  for (const [label,height] of labels) {
    const candidates=lines.get(label.layer);
    if (!candidates) continue;
    const horizontal=/X$/i.test(label.layer);
    const [u,v]=horizontal?[label.x,label.y]:[label.y,label.x];
    const hits=[];
    let leaderCount=0;
    let tail, crossbar;
    for (const {ends,anchor,handle} of candidates) {
      const i=horizontal?0:1;
      const [a,b]=[ends[0][i],ends[0][1-i]], [c,d]=[ends[1][i],ends[1][1-i]];
      if (Math.abs(a-c)*scale>2) continue;
      if (anchor) {
        if (Math.abs(anchor[i]-a)<height || Math.abs(b-d)<height*.5 ||
            Math.hypot(label.x-anchor[0],label.y-anchor[1])>height*.5) continue;
      } else if (Math.abs(b-d)<height || Math.abs(u-a)>height*.4 ||
                 v<Math.min(b,d) || v>Math.max(b,d)) continue;
      leaderCount++;
      if (anchor) tail=anchor;
      else crossbar={i,a,b,d};
      for (const beam of beams) {
        if (Math.abs(horizontal?beam.ux:beam.uy)<.999) continue;
        // The elbow itself may fall on a different member.
        for (const [x,y] of anchor ? [ends[1]] : ends) {
          const along=x*beam.ux+y*beam.uy;
          if (along<beam.tMin || along>beam.tMax) continue;
          if (Math.abs(x*beam.nx+y*beam.ny-beam.pCoord)*scale<=2) hits.push({beam,handle,anchor});
        }
      }
    }
    // A short bar crossing the label end of a bent leader is part of the
    // annotation. A second beam hit must still block the entire association.
    if (leaderCount===2 && tail && crossbar && hits.length===1 && hits[0].anchor===tail) {
      const {i,a,b,d}=crossbar;
      if (Math.abs(tail[i]-a)*scale<=2 && tail[1-i]>Math.min(b,d) && tail[1-i]<Math.max(b,d)) leaderCount--;
    }
    // A visible leader that misses the extracted spans is still evidence
    // against assigning that label to another member by proximity.
    if (leaderCount) targets.set(label,leaderCount===1 && hits.length===1?hits[0]:null);
  }
  return targets;
}

/**
 * Collapse double-line structural beam segments into centerlines with measured widths,
 * merge collinear touching spans, and bind nearby beam callouts / section sizes.
 */
export function extractStructuralBeams(frameRecords, options = {}) {
  const beamLayerRe = options.beamLayerRegex || defaultBeamLayer;
  const excludeLayerRe = options.excludeBeamLayerRegex || nonMemberLayer;
  const minWidthMm = options.minWidthMm ?? 120;
  const maxWidthMm = options.maxWidthMm ?? 1200;
  const minSpanMm = options.minSpanMm ?? 300;
  const scale = options.scaleMmPerUnit ?? 1;

  // 1. Collect raw beam edge segments
  const rawSegs = [];
  const callouts = [];
  const directionalLabels = new Map();

  for (const r of frameRecords) {
    const t = getType(r);
    const l = normalizeLayer(r);

    if (t === 'TEXT' || t === 'MTEXT') {
      const pt = getRecordPoint(r);
      const parsed = parseStructuralBeamCallout(r.v ?? r.text);
      if (pt && parsed) {
        callouts.push({
          ...parsed,
          x: pt[0],
          y: pt[1],
          // Native CAD preflight emits DXF group 50 in radians.
          rotationRad: Number.isFinite(r.r) ? r.r : null,
          rotationDeg: Number.isFinite(r.r) ? round2(r.r * 180 / Math.PI) : 0,
          handle: r.h ?? r.handle ?? undefined,
          layer: l
        });
        if (parsed.code && Number.isFinite(r.ht) && r.ht>0 && /BeamText[-_][XY]$/i.test(l))
          directionalLabels.set(callouts.at(-1),r.ht);
      }
      continue;
    }

    if (!beamLayerRe.test(l) || excludeLayerRe.test(l)) continue;
    const layerRole = l.split(/[_\s]+/).map(token => classifySteelMemberCode(token).memberRole).find(Boolean);
    if (layerRole && layerRole !== 'beam') continue;
    const steelLayer = layerRole === 'beam' || /STEEL/i.test(l);

    if (t === 'LINE') {
      const ep = getLineEndpoints(r);
      if (!ep) continue;
      const len = Math.hypot(ep[2] - ep[0], ep[3] - ep[1]) * scale;
      if (len >= minSpanMm) {
        rawSegs.push({ x1: ep[0], y1: ep[1], x2: ep[2], y2: ep[3], len, steelLayer, handle: r.h ?? r.handle });
      }
    } else if (t === 'LWPOLYLINE' || t === 'POLYLINE') {
      const pts = getPolylinePoints(r);
      if (!pts) continue;
      const closed = r.closed || r.c === true;
      const n = closed ? pts.length : pts.length - 1;
      // Ignore end caps of a rectangular outline. A long side can also form
      // the inside edge of a beam around a shaft, so allow real side overlaps.
      const rectangle = closed && (pts.length === 4 || pts.length === 5) && extractClosedRects(
        [{...r,t,l,pts,b:r.b ?? r.bulges}],[l],([x,y])=>({x:x*scale,y:y*scale}),null,
        { minMm:minWidthMm,maxMm:Infinity,requireRectangularContour:true })[0];
      const longSide = rectangle ? Math.max(...pts.slice(0,4).map((p,i) =>
        Math.hypot(p[0]-pts[(i+1)%4][0],p[1]-pts[(i+1)%4][1])*scale)) : 0;
      for (let i = 0; i < n; i++) {
        if (Number((r.b ?? r.bulges)?.[i] ?? 0) !== 0) continue;
        const a = pts[i], b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) * scale;
        if (len >= minSpanMm && len >= longSide - 2) {
          rawSegs.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1], len, steelLayer, handle: r.h ?? r.handle,
            outline: rectangle || undefined });
        }
      }
    }
  }

  // Canonicalize each segment direction into [0, PI)
  const segs = rawSegs.map((s, idx) => {
    let dx = s.x2 - s.x1, dy = s.y2 - s.y1;
    const rawLen = Math.hypot(dx, dy);
    let ux = dx / rawLen, uy = dy / rawLen;
    if (ux < -1e-6 || (Math.abs(ux) <= 1e-6 && uy < 0)) {
      ux = -ux; uy = -uy;
    }
    const nx = -uy, ny = ux;
    const t1 = s.x1 * ux + s.y1 * uy;
    const t2 = s.x2 * ux + s.y2 * uy;
    const pCoord = s.x1 * nx + s.y1 * ny;
    return {
      idx,
      ux, uy, nx, ny,
      tMin: Math.min(t1, t2),
      tMax: Math.max(t1, t2),
      pCoord,
      steelLayer: s.steelLayer,
      len: rawLen * scale
    };
  });

  // 2. Pair opposing parallel beam edge segments to collapse double-lines to centerlines
  const used = new Set();
  const centerlines = [];
  // Compare both lines in the same basis. Subtracting their independent
  // normal offsets multiplies a small angular error by the DWG world origin.
  const project = (a,b,raw) => {
    if (a.ux === b.ux && a.uy === b.uy) return { lo:b.tMin,hi:b.tMax,pLo:b.pCoord,pHi:b.pCoord };
    const t1 = raw.x1*a.ux + raw.y1*a.uy, t2 = raw.x2*a.ux + raw.y2*a.uy;
    const p1 = raw.x1*a.nx + raw.y1*a.ny, p2 = raw.x2*a.nx + raw.y2*a.ny;
    return t1 < t2 ? {lo:t1,hi:t2,pLo:p1,pHi:p2} : {lo:t2,hi:t1,pLo:p2,pHi:p1};
  };

  // Sort longest first so primary girder edges pair first cleanly.
  // Bucket by 10-degree direction bin (mod 180 deg) so nearly-parallel (dot >= 0.996, ~5.1 deg)
  // candidates are guaranteed to lie in the same or immediate neighbor bin with identical tie-breaking.
  const order = segs.map((_, i) => i).sort((a, b) => segs[b].len - segs[a].len);
  const rankOf = new Int32Array(segs.length);
  const numAngleBins = 18;
  const binOf = new Int32Array(segs.length);
  const angleBins = Array.from({ length: numAngleBins }, () => []);
  for (let rank = 0; rank < order.length; rank++) {
    const idx = order[rank];
    rankOf[idx] = rank;
    let ang = Math.atan2(segs[idx].uy, segs[idx].ux);
    if (ang < 0) ang += Math.PI;
    const bin = Math.min(numAngleBins - 1, Math.floor((ang / Math.PI) * numAngleBins));
    binOf[idx] = bin;
    angleBins[bin].push(idx);
  }

  // Reserve pairs whose preferred edges agree at both ends before a longer
  // neighbouring line can take one side of a shorter span. Still rank all
  // widths first, so a distant coextensive edge cannot displace a nearer one.
  const deferred = [];
  for (const pass of [order, deferred]) for (const i of pass) {
    if (used.has(i)) continue;
    const a = segs[i];
    let bestJ = -1;
    let bestGeometry = null;
    let bestScore = Infinity;
    let bestRank = Infinity;
    const baseBin = binOf[i];

    for (let db = -1; db <= 1; db++) {
      const bucket = angleBins[(baseBin + db + numAngleBins) % numAngleBins];
      for (let k = 0; k < bucket.length; k++) {
        const j = bucket[k];
        if (j === i || used.has(j)) continue;
        const b = segs[j];
        if (a.steelLayer !== b.steelLayer) continue;
        const dot = Math.abs(a.ux * b.ux + a.uy * b.uy);
        if (dot < 0.996) continue; // within ~5 degrees
        const q = project(a,b,rawSegs[j]);
        const tStart = Math.max(a.tMin,q.lo), tEnd = Math.min(a.tMax,q.hi);
        const overlap = (tEnd-tStart)*scale;
        if (overlap < minSpanMm || overlap < Math.min(200, Math.min(a.len,b.len)*0.5)) continue;
        if (rawSegs[i].outline !== rawSegs[j].outline && overlap < Math.min(a.len,b.len)*0.5) continue;
        const slope = (q.pHi-q.pLo)/(q.hi-q.lo);
        const w1 = q.pLo-a.pCoord + slope*(tStart-q.lo);
        const w2 = q.pLo-a.pCoord + slope*(tEnd-q.lo);
        if (w1*w2 <= 0 || Math.min(Math.abs(w1),Math.abs(w2))*scale < minWidthMm-1e-6 ||
            Math.max(Math.abs(w1),Math.abs(w2))*scale > maxWidthMm+1e-6 ||
            Math.abs(w1-w2)*scale > (options.maxWidthMismatchMm ?? 30)) continue;
        const gapMm = Math.abs((w1+w2)/2)*scale;
        // Prefer tight width and high longitudinal overlap ratio
        const overlapRatio = overlap / Math.max(a.len, b.len);
        const score = gapMm - overlapRatio * 400;
        const r = rankOf[j];
        if (score < bestScore || (score === bestScore && r < bestRank)) {
          bestScore = score;
          bestJ = j;
          bestRank = r;
          bestGeometry = { tStart, tEnd, pMid:a.pCoord + (w1+w2)/4, widthMm:Math.round(gapMm+1e-7) };
        }
      }
    }

    if (bestJ >= 0) {
      // Closed shafts also have coextensive sides. Leave their edges in
      // the original longest-first pass so adjacent side beams take priority.
      const pairedLength=(bestGeometry.tEnd-bestGeometry.tStart)*scale;
      if (pass===order && (rawSegs[i].outline || rawSegs[bestJ].outline ||
          Math.max(a.len,segs[bestJ].len)-pairedLength>2)) {
        deferred.push(i);
        continue;
      }
      used.add(i);
      used.add(bestJ);
      const b = segs[bestJ];
      const {pMid,tStart,tEnd,widthMm} = bestGeometry;
      const spanMm = (tEnd - tStart) * scale;
      if (spanMm >= minSpanMm) {
        centerlines.push({
          x1: a.ux * tStart + a.nx * pMid,
          y1: a.uy * tStart + a.ny * pMid,
          x2: a.ux * tEnd + a.nx * pMid,
          y2: a.uy * tEnd + a.ny * pMid,
          ux: a.ux, uy: a.uy, nx: a.nx, ny: a.ny,
          tMin: tStart, tMax: tEnd, pCoord: pMid,
          geometricWidthMm: widthMm,
          spanMm: round2(spanMm),
          steelLayer: a.steelLayer,
          edgeHandles: [...new Set([rawSegs[a.idx].handle, rawSegs[b.idx].handle].filter(Boolean))],
          sourceKind: 'double_line'
        });
      }
    }
  }

  // Fallback for single-centerline CADs: if very few double-line pairs formed (< 25% of raw segs), keep unpaired lines too
  if (centerlines.length * 2 < segs.length * 0.3) {
    for (const s of segs) {
      if (used.has(s.idx) || s.steelLayer || rawSegs[s.idx].outline) continue;
      centerlines.push({
        x1: s.ux * s.tMin + s.nx * s.pCoord,
        y1: s.uy * s.tMin + s.ny * s.pCoord,
        x2: s.ux * s.tMax + s.nx * s.pCoord,
        y2: s.uy * s.tMax + s.ny * s.pCoord,
        ux: s.ux, uy: s.uy, nx: s.nx, ny: s.ny,
        tMin: s.tMin, tMax: s.tMax, pCoord: s.pCoord,
        geometricWidthMm: null,
        spanMm: round2(s.len),
        edgeHandles: [rawSegs[s.idx].handle].filter(Boolean),
        sourceKind: 'single_line'
      });
    }
  }

  // 3. Merge collinear touching / nearly-touching beam segments with matching width
  const merged = [];
  const consumed = new Set();
  for (let i = 0; i < centerlines.length; i++) {
    if (consumed.has(i)) continue;
    let cur = { ...centerlines[i] };
    consumed.add(i);
    let grew = true;
    while (grew) {
      grew = false;
      for (let j = 0; j < centerlines.length; j++) {
        if (consumed.has(j)) continue;
        const o = centerlines[j];
        if (cur.steelLayer !== o.steelLayer) continue;
        if (Math.abs(cur.ux * o.ux + cur.uy * o.uy) < 0.996) continue;
        const q = project(cur,o,o);
        const pDiffMm = Math.max(Math.abs(cur.pCoord - q.pLo), Math.abs(cur.pCoord - q.pHi)) * scale;
        if (pDiffMm > 50) continue;
        if (cur.geometricWidthMm && o.geometricWidthMm && Math.abs(cur.geometricWidthMm - o.geometricWidthMm) > 60) continue;
        const overlap = Math.min(cur.tMax, q.hi) - Math.max(cur.tMin, q.lo);
        if (overlap >= 0.8 * Math.min(cur.tMax - cur.tMin, q.hi - q.lo)) continue;
        const gapMm = Math.max(cur.tMin - q.hi, q.lo - cur.tMax) * scale;
        if (gapMm <= 150) {
          cur.tMin = Math.min(cur.tMin, q.lo);
          cur.tMax = Math.max(cur.tMax, q.hi);
          cur.pCoord = (cur.pCoord + (q.pLo+q.pHi)/2) * 0.5;
          cur.x1 = cur.ux * cur.tMin + cur.nx * cur.pCoord;
          cur.y1 = cur.uy * cur.tMin + cur.ny * cur.pCoord;
          cur.x2 = cur.ux * cur.tMax + cur.nx * cur.pCoord;
          cur.y2 = cur.uy * cur.tMax + cur.ny * cur.pCoord;
          cur.spanMm = round2((cur.tMax - cur.tMin) * scale);
          cur.edgeHandles = [...new Set([...cur.edgeHandles, ...o.edgeHandles])];
          consumed.add(j);
          grew = true;
        }
      }
    }
    merged.push(cur);
  }

  // 4. Bind beam callouts (code + WxD + topOffsetMm) to nearest matching beam centerline
  const maxBindDistMm = options.maxCalloutDistMm ?? 1800;
  const targets = directionalLabels.size ? beamLeaderTargets(frameRecords,directionalLabels,merged,scale) : new Map();
  let boundCalloutCount = 0;
  // A drawing can use horizontal lettering for every member. Trust direction
  // only for plain section layers that actually use both axial orientations.
  const horizontalLabels = new Set();
  const verticalLabels = new Set();
  for (const c of callouts) {
    if (c.prefix !== 'SEC' || c.rotationRad === null) continue;
    if (Math.abs(Math.cos(c.rotationRad)) >= 0.996) horizontalLabels.add(c.layer);
    if (Math.abs(Math.sin(c.rotationRad)) >= 0.996) verticalLabels.add(c.layer);
  }

  for (const beam of merged) {
    let bestCallout = null;
    let projection = null;
    let bestScore = Infinity;

    for (const c of callouts) {
      const target=targets.get(c);
      if (target===null || (target && target.beam!==beam)) continue;
      if (directionalLabels.has(c) && Math.abs(/X$/i.test(c.layer)?beam.ux:beam.uy)<.999) continue;
      const tProj = c.x * beam.ux + c.y * beam.uy;
      const pProj = c.x * beam.nx + c.y * beam.ny;
      const alongOutMm = Math.max(0, beam.tMin - tProj, tProj - beam.tMax) * scale;
      const perpDistMm = Math.abs(pProj - beam.pCoord) * scale;
      const distMm = Math.hypot(alongOutMm, perpDistMm);
      if (distMm > maxBindDistMm || (!target && alongOutMm > 600)) continue;
      if (c.prefix === 'SEC' && c.rotationRad !== null && horizontalLabels.has(c.layer) && verticalLabels.has(c.layer) &&
          Math.abs(beam.ux * Math.sin(c.rotationRad) - beam.uy * Math.cos(c.rotationRad)) >= 0.996) continue;

      // Reject callouts whose declared width disagrees with the beam's measured double-line width
      // (prevents mixed-layer column callouts like 700x1000 or neighboring beam labels from contaminating beams).
      const maxWidthMismatchMm = options.maxWidthMismatchMm ?? 30;
      let widthPenalty = 0;
      if (c.widthMm && beam.geometricWidthMm) {
        const wDiff = Math.abs(c.widthMm - beam.geometricWidthMm);
        if (wDiff > maxWidthMismatchMm) continue;
        widthPenalty = wDiff <= 15 ? -250 : 0;
      }
      // Prefer callouts carrying a code + size over plain section-only text
      const richBonus = (c.code ? -120 : 0) + (c.widthMm && c.depthMm ? -100 : 0);
      const score = distMm + widthPenalty + richBonus - (target ? maxBindDistMm+500 : 0);
      if (score < bestScore) {
        bestScore = score;
        bestCallout = c;
        projection = { alongOutsideMm:round2(alongOutMm), transverseMm:round2(perpDistMm),
          ...(target ? {leaderHandle:target.handle} : {}) };
      }
    }

    if (bestCallout) {
      beam.callout = bestCallout;
      beam.calloutProjection = projection;
      beam.code = bestCallout.code;
      beam.widthMm = bestCallout.widthMm ?? beam.geometricWidthMm;
      beam.depthMm = bestCallout.depthMm ?? null;
      beam.topOffsetMm = bestCallout.topOffsetMm ?? null;
      beam.absoluteTopElevationMm = bestCallout.absoluteTopElevationMm ?? null;
      beam.elevationIssue = bestCallout.elevationIssue ?? (bestCallout.isSloped ? 'slope_endpoints_required' : null);
      beam.materialHint = beam.steelLayer ? 'steel' : bestCallout.materialHint;
      beam.isSloped = bestCallout.isSloped;
      beam.memberRole = bestCallout.memberRole;
      beam.sectionProfile = bestCallout.sectionProfile;
      beam.sectionEvidence = bestCallout.rawText;
      beam.sectionEvidenceSource = 'direct_callout';
      boundCalloutCount++;
    } else {
      beam.callout = null;
      beam.code = null;
      beam.widthMm = beam.geometricWidthMm;
      beam.depthMm = null;
      beam.topOffsetMm = null;
      beam.absoluteTopElevationMm = null;
      beam.materialHint = beam.steelLayer ? 'steel' : 'concrete';
      beam.isSloped = false;
    }
  }

  // 4B. Propagate direct callouts along collinear continuous multi-span beams (22G101 / PKPM convention):
  // when a continuous beam is broken at column supports, its section label is often drawn on only one bay.
  const maxPropagateGapMm = options.maxCollinearPropagateGapMm ?? 12000;
  const maxPropagateCenterOffsetMm = options.maxCollinearCenterOffsetMm ?? 80;
  const maxPropagateDepthMm = options.maxCollinearPropagateDepthMm ?? 1200;
  const maxWidthMismatchMm = options.maxWidthMismatchMm ?? 30;
  const directBound = merged.filter(b => b.callout && b.widthMm && b.depthMm && b.geometricWidthMm);
  const calloutUses = new Map();
  for (const b of merged) if (b.callout) {
    const uses = calloutUses.get(b.callout) ?? { count:0, inside:false };
    uses.count++;
    if (b.calloutProjection.alongOutsideMm <= 1) uses.inside = true;
    calloutUses.set(b.callout, uses);
  }
  for (const b of merged) {
    const uses = calloutUses.get(b.callout);
    if (uses?.count > 1) {
      b.sectionEvidenceSource = 'shared_callout';
      if (b.isSloped && uses.inside && b.calloutProjection.alongOutsideMm > 1) {
        b.elevationIssue = 'slope_mark_outside_span';
      } else if (b.topOffsetMm !== null || b.absoluteTopElevationMm !== null) {
        b.elevationIssue = 'shared_elevation';
      }
      if (b.elevationIssue) {
        b.topOffsetMm = null;
        b.absoluteTopElevationMm = null;
      }
    }
  }
  let propagatedCalloutCount = 0;
  let conflictingCalloutCount = 0;
  for (const beam of merged) {
    if (beam.callout || !beam.geometricWidthMm || beam.steelLayer) continue;
    const neighbors = [];
    for (const src of directBound) {
      if (Math.abs(beam.ux * src.ux + beam.uy * src.uy) < 0.996) continue;
      // Project both ends into the same local frame. Comparing coordinates
      // along slightly different normals depends on the drawing origin.
      const x1 = src.x1 - beam.x1, y1 = src.y1 - beam.y1;
      const x2 = src.x2 - beam.x1, y2 = src.y2 - beam.y1;
      if (Math.max(Math.abs(x1 * beam.nx + y1 * beam.ny), Math.abs(x2 * beam.nx + y2 * beam.ny)) * scale > maxPropagateCenterOffsetMm) continue;
      const t1 = x1 * beam.ux + y1 * beam.uy, t2 = x2 * beam.ux + y2 * beam.uy;
      const left = -Math.max(t1, t2), right = Math.min(t1, t2) - (beam.tMax - beam.tMin);
      const gapMm = Math.max(left, right) * scale;
      if (gapMm < -0.01) continue;
      if (gapMm > maxPropagateGapMm) continue;
      neighbors.push({ src, gapMm: round2(Math.max(0, gapMm)), side: left > right ? -1 : 1 });
    }
    // Do not jump over an intervening marked change in section or material.
    neighbors.sort((a, b) => a.gapMm - b.gapMm || a.side - b.side);
    const nearest = new Map();
    const available = neighbors.filter(({ src, gapMm, side }) => {
      if (!nearest.has(side)) nearest.set(side, gapMm);
      return nearest.get(side) === gapMm &&
        !src.steelLayer && src.materialHint === 'concrete' && !src.isSloped &&
        src.callout.spanCount !== 1 && src.depthMm < maxPropagateDepthMm &&
        Math.abs(beam.geometricWidthMm - src.geometricWidthMm) <= maxWidthMismatchMm &&
        Math.abs(beam.geometricWidthMm - src.widthMm) <= maxWidthMismatchMm;
    });
    // A shared label can contradict another donor, but cannot independently
    // establish a section for a third member.
    const donor = available.find(n => n.src.sectionEvidenceSource === 'direct_callout');
    if (!donor && available.length < 2) continue;
    const bestSrc = (donor ?? available[0]).src;
    if (available.some(({ src }) => src.widthMm !== bestSrc.widthMm || src.depthMm !== bestSrc.depthMm)) {
      beam.sectionEvidenceSource = 'conflicting_span_callouts';
      beam.sectionCandidates = available.map(({ src, gapMm }) => ({
        widthMm: src.widthMm, depthMm: src.depthMm, gapMm,
        x: src.callout.x, y: src.callout.y, handle: src.callout.handle
      }));
      conflictingCalloutCount++;
      continue;
    }
    // Only the section is inferred. Local elevations, slopes and member
    // identifiers are not evidence for the adjacent bay.
    if (!donor) continue;
    beam.callout = bestSrc.callout;
    beam.widthMm = bestSrc.widthMm;
    beam.depthMm = bestSrc.depthMm;
    beam.sectionEvidence = bestSrc.sectionEvidence;
    beam.sectionEvidenceSource = 'collinear_span_propagation';
    beam.propagationGapMm = donor.gapMm;
    propagatedCalloutCount++;
    boundCalloutCount++;
  }

  return {
    beams: merged,
    calloutCount: callouts.length,
    boundCalloutCount,
    propagatedCalloutCount,
    conflictingCalloutCount
  };
}

/**
 * Extract structural columns (closed LWPOLYLINE rectangles/polygons or scaled INSERT blocks)
 * and bind nearby structural column callouts (KZ*, WxD, top elevation).
 */
export function extractStructuralColumns(frameRecords, options = {}) {
  const colLayerRe = options.columnLayerRegex || /^COLU?$|^COL_|结构柱|S-COLS/i;
  const scale = options.scaleMmPerUnit ?? 1;
  const columns = [];
  const callouts = [];

  for (const r of frameRecords) {
    const t = getType(r);
    const l = normalizeLayer(r);
    if (t === 'TEXT' || t === 'MTEXT') {
      const pt = getRecordPoint(r);
      const parsed = parseStructuralColumnCallout(r.v ?? r.text);
      if (pt && parsed) callouts.push({ ...parsed, x: pt[0], y: pt[1] });
      continue;
    }
    if (!colLayerRe.test(l)) continue;

    if (t === 'LWPOLYLINE' || t === 'POLYLINE') {
      const pts = getPolylinePoints(r);
      if (!pts || pts.length < 3) continue;
      // Check closed or nearly closed
      const first = pts[0], last = pts[pts.length - 1];
      const closed = r.closed === true || Math.hypot(first[0] - last[0], first[1] - last[1]) * scale <= 50;
      if (!closed && pts.length < 4) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of pts) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const wMm = Math.round((maxX - minX) * scale);
      const dMm = Math.round((maxY - minY) * scale);
      if (wMm >= 150 && wMm <= 2500 && dMm >= 150 && dMm <= 2500) {
        columns.push({
          cx: (minX + maxX) * 0.5,
          cy: (minY + maxY) * 0.5,
          widthMm: wMm,
          depthMm: dMm,
          rotationDegrees: 0,
          sourceKind: 'polyline'
        });
      }
    } else if (t === 'INSERT') {
      const pt = getRecordPoint(r);
      if (!pt || !Array.isArray(r.s) || r.s.length < 2) continue;
      const wMm = Math.round(Math.abs(r.s[0]) * scale);
      const dMm = Math.round(Math.abs(r.s[1]) * scale);
      if (wMm >= 150 && wMm <= 2500 && dMm >= 150 && dMm <= 2500) {
        columns.push({
          cx: pt[0],
          cy: pt[1],
          widthMm: wMm,
          depthMm: dMm,
          rotationDegrees: Number.isFinite(r.r) ? round2(r.r * 180 / Math.PI) : 0,
          sourceKind: 'insert'
        });
      }
    }
  }

  // Deduplicate concentric or flush-edge tapered column outlines on multi-floor plans
  // (e.g. 700x1000 / 700x800 / 700x700 sharing an edge, where center shifts up to 150 mm).
  // Keep the largest outline as primary and preserve distinct nested sizes in alternateSections.
  const sameColumnOutline = (a, b) => {
    if (Math.hypot(a.cx - b.cx, a.cy - b.cy) * scale <= 100) return true;
    const sameSize = Math.abs(Math.min(a.widthMm, a.depthMm) - Math.min(b.widthMm, b.depthMm)) <= 15 &&
      Math.abs(Math.max(a.widthMm, a.depthMm) - Math.max(b.widthMm, b.depthMm)) <= 15;
    if (sameSize) return false;
    const ax1 = a.cx - a.widthMm / (2 * scale), ax2 = a.cx + a.widthMm / (2 * scale);
    const ay1 = a.cy - a.depthMm / (2 * scale), ay2 = a.cy + a.depthMm / (2 * scale);
    const bx1 = b.cx - b.widthMm / (2 * scale), bx2 = b.cx + b.widthMm / (2 * scale);
    const by1 = b.cy - b.depthMm / (2 * scale), by2 = b.cy + b.depthMm / (2 * scale);
    const ox = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
    const oy = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
    const overlapArea = ox * oy;
    const minArea = Math.min((ax2 - ax1) * (ay2 - ay1), (bx2 - bx1) * (by2 - by1));
    return minArea > 0 && overlapArea / minArea >= 0.7;
  };
  const addAltSection = (target, widthMm, depthMm) => {
    const sw = Math.min(widthMm, depthMm), sd = Math.max(widthMm, depthMm);
    const tw = Math.min(target.widthMm, target.depthMm), td = Math.max(target.widthMm, target.depthMm);
    if (Math.abs(sw - tw) <= 15 && Math.abs(sd - td) <= 15) return;
    if (!target.alternateSections) target.alternateSections = [];
    if (!target.alternateSections.some(s => Math.abs(Math.min(s.widthMm, s.depthMm) - sw) <= 15 && Math.abs(Math.max(s.widthMm, s.depthMm) - sd) <= 15)) {
      target.alternateSections.push({ widthMm, depthMm });
    }
  };
  const deduped = [];
  for (const col of columns) {
    const existing = deduped.find(e => sameColumnOutline(e, col));
    if (!existing) {
      deduped.push(col);
      continue;
    }
    const existingArea = existing.widthMm * existing.depthMm;
    const colArea = col.widthMm * col.depthMm;
    if (colArea > existingArea) {
      const prevW = existing.widthMm, prevD = existing.depthMm;
      existing.cx = col.cx;
      existing.cy = col.cy;
      existing.widthMm = col.widthMm;
      existing.depthMm = col.depthMm;
      existing.sourceKind = col.sourceKind;
      addAltSection(existing, prevW, prevD);
    } else {
      addAltSection(existing, col.widthMm, col.depthMm);
    }
  }

  // Pair stacked 22G101 column legend callouts (e.g., KZ-4A directly above 500x500)
  const columnCodeSizeMap = {};
  const codeCallouts = callouts.filter(c => c.code);
  const sizeOnlyCallouts = callouts.filter(c => !c.code && c.widthMm && c.depthMm);
  for (const c of codeCallouts) {
    if (c.widthMm && c.depthMm) {
      if (!columnCodeSizeMap[c.code]) columnCodeSizeMap[c.code] = { widthMm: c.widthMm, depthMm: c.depthMm };
      continue;
    }
    let bestSize = null, bestScore = Infinity;
    for (const s of sizeOnlyCallouts) {
      const dx = Math.abs(s.x - c.x) * scale;
      const dy = Math.abs(s.y - c.y) * scale;
      if (dx > 750 || dy > 950) continue;
      const score = dx * 2 + dy;
      if (score < bestScore) { bestScore = score; bestSize = s; }
    }
    if (bestSize) {
      c.widthMm = bestSize.widthMm;
      c.depthMm = bestSize.depthMm;
      if (!columnCodeSizeMap[c.code]) {
        columnCodeSizeMap[c.code] = { widthMm: bestSize.widthMm, depthMm: bestSize.depthMm };
      }
    }
  }
  // Propagate legend sizes to all callouts sharing the same code
  for (const c of codeCallouts) {
    if ((!c.widthMm || !c.depthMm) && columnCodeSizeMap[c.code]) {
      c.widthMm = columnCodeSizeMap[c.code].widthMm;
      c.depthMm = columnCodeSizeMap[c.code].depthMm;
    }
  }

  // Bind nearby column callouts (prefer code-bearing callouts over bare sizes)
  let boundCalloutCount = 0;
  for (const col of deduped) {
    let best = null, bestScore = Infinity;
    for (const c of callouts) {
      const d = Math.hypot(c.x - col.cx, c.y - col.cy) * scale;
      if (d >= 2500) continue;
      const score = d - (c.code ? 400 : 0);
      if (score < bestScore) { bestScore = score; best = c; }
    }
    if (best) {
      col.code = best.code;
      col.calloutWidthMm = best.widthMm ?? (best.code && columnCodeSizeMap[best.code]?.widthMm) ?? null;
      col.calloutDepthMm = best.depthMm ?? (best.code && columnCodeSizeMap[best.code]?.depthMm) ?? null;
      col.topElevationMm = best.topElevationMm;
      col.elevRangeMm = best.elevRangeMm;
      col.sectionProfile = best.sectionProfile;
      col.memberRole = best.memberRole;
      boundCalloutCount++;
    }
  }

  // Filter out oversized non-column boxes (e.g., 2000x2000 shaft/detail boxes on COLU layer without column code)
  const filtered = deduped.filter(col => Math.max(col.widthMm, col.depthMm) <= 1600 || Boolean(col.code));

  return { columns: filtered, calloutCount: callouts.length, boundCalloutCount, columnCodeSizeMap };
}

/**
 * Extract foundation pile and cap/footing inventory from structural records.
 * Reports exact detected primitives, callout codes (CT*, JC*, ZJ*, D=...), and
 * explicit specification blockers when pile length / cap thickness / RFA family specs are absent.
 */
export function extractStructuralFoundations(records, options = {}) {
  const pileLayerRe = options.pileLayerRegex || pileLayer;
  const capLayerRe = options.capLayerRegex || capLayer;
  const scale = options.scaleMmPerUnit ?? 1;
  const placementCandidates = options.placementCandidates === true;
  const quantityEvidence = options.quantityEvidence === true;

  const piles = [];
  const caps = [];
  const pileInserts = [];
  const expanded = new Set();
  const unresolvedCapBlocks = [];
  const sourceKey = (record, name) => {
    const handle = record.h ?? record.handle;
    return handle && name ? JSON.stringify([record.cadSourceIndex ?? 0,handle,String(name).toUpperCase()]) : null;
  };
  const callouts = [];
  const pileDiametersMm = new Set();

  for (const r of (records || [])) {
    const t = getType(r);
    const l = normalizeLayer(r);

    if (t === 'TEXT' || t === 'MTEXT') {
      const text = cleanStructCadText(r.v ?? r.text);
      if (!text || text.length > 100) continue;
      const pt = getRecordPoint(r);
      const capMatch = /\b(CT|JC|DJ|ZJ|ZH|GZJ)-?(\d+[A-Za-z]?)\b/i.exec(text);
      const diaMatch = /(?:桩径|D\s*=|[ΦφФ∅])\s*(\d{3,4})\b/.exec(text);
      if (capMatch && pt) {
        callouts.push({ code: `${capMatch[1].toUpperCase()}${capMatch[2].toUpperCase()}`, x: pt[0], y: pt[1], rawText: text });
      }
      if (diaMatch) {
        const d = Number(diaMatch[1]);
        if (d >= 200 && d <= 3000) pileDiametersMm.add(d);
      }
      continue;
    }

    const isPileLayer = pileLayerRe.test(l) && !/承台|pile[-_ ]cap/i.test(l);
    const isCapLayer = capLayerRe.test(l) && !isPileLayer && !stripFootingLayer.test(l);
    if (isPileLayer) {
      const pt = getRecordPoint(r);
      const ends = circularPileDiameterPoints({t, p:pt, r:r.r, c:r.c ?? r.closed, pts:r.pts, b:r.b ?? r.bulges});
      if (ends) {
        const [[x1,y1],[x2,y2]] = ends;
        const dia = Math.round(Math.hypot(x2-x1,y2-y1)*scale);
        if (dia >= 200 && dia <= 3000) {
          const key = sourceKey(r,r.fb);
          if (key) expanded.add(key);
          piles.push({ cx:(x1+x2)/2, cy:(y1+y2)/2, diameterMm:dia,
            sourceKind:t === 'CIRCLE' ? 'circle' : 'semicircle_pair', layer:l, handle:r.h ?? r.handle,
            sourceBlock:r.fb, cadSourceIndex:r.cadSourceIndex });
          pileDiametersMm.add(dia);
        }
      } else if (t === 'INSERT') {
        if (pt) {
          const blockName = r.b || r.n || r.name || null;
          pileInserts.push({key:sourceKey(r,blockName),item:{cx:pt[0],cy:pt[1],diameterMm:null,
            sourceKind:'insert',blockName,layer:l,handle:r.h ?? r.handle,cadSourceIndex:r.cadSourceIndex}});
        }
      }
    } else if (isCapLayer) {
      if (t === 'LWPOLYLINE' || t === 'POLYLINE') {
        const pts = getPolylinePoints(r);
        if (pts && pts.length >= 3) {
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const [x, y] of pts) {
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
          }
          const wMm = Math.round((maxX - minX) * scale);
          const dMm = Math.round((maxY - minY) * scale);
          const minMm = placementCandidates ? 300 : 400;
          const maxMm = placementCandidates ? Math.ceil(12000 * Math.SQRT2) : 12000;
          if (wMm >= minMm && dMm >= minMm && wMm <= maxMm && dMm <= maxMm) {
            const cap = { cx: (minX + maxX) * 0.5, cy: (minY + maxY) * 0.5, widthMm: wMm, depthMm: dMm, layer: l };
            if (quantityEvidence) {
              // A repeated first vertex explicitly closes a path even when
              // the DXF closed flag is unset. Do not fill an open bounding box.
              const closed = r.c === true || r.closed === true ||
                Math.hypot(pts[0][0]-pts.at(-1)[0],pts[0][1]-pts.at(-1)[1])*scale <= 0.01;
              const [rectangle] = closed ? extractClosedRects([{...r,t,l,pts,c:true,closed:true,b:r.b ?? r.bulges}],
                [l],([x,y])=>({x:x*scale,y:y*scale}),null,{minMm,maxMm:12000,requireRectangularContour:true}) : [];
              Object.assign(cap, {handle:r.h ?? r.handle,sourceBlock:r.fb,cadSourceIndex:r.cadSourceIndex,closed,rectangle});
            }
            if (placementCandidates) {
              const [rectangle] = extractClosedRects([{ ...r, t, l, pts }], [l],
                ([x, y]) => ({ x: x * scale, y: y * scale }), null,
                { minMm, maxMm: 12000, requireRectangularContour: true });
              Object.assign(cap, { rectangle, bounds: [minX, minY, maxX, maxY] });
            }
            caps.push(cap);
          }
        }
      }
    }
  }

  for (const {key,item} of pileInserts) {
    if (key && expanded.has(key)) continue;
    if (/^(?:CT[-_]?\d|承台|PILE[-_ ]?CAP)/i.test(item.blockName ?? '')) unresolvedCapBlocks.push(item);
    else piles.push(item);
  }
  const blockers = [];
  if (unresolvedCapBlocks.length) blockers.push('存在未取得内部桩位轮廓的承台块，不能按每块一桩统计。');
  if (piles.length > 0 || caps.length > 0) {
    if (pileDiametersMm.size === 0 && piles.length > 0) {
      blockers.push('检测到桩位图元但缺少显式桩径/桩长标注，需补全桩基表与经核验的桩基础 RFA 族后再建模。');
    } else if (piles.length > 0) {
      blockers.push(`检测到 ${piles.length} 处桩位（识别桩径 ${[...pileDiametersMm].sort((a, b) => a - b).join('/')} mm），需核对桩顶/桩底标高表与经核验的 OST_StructuralFoundation 族后再提交落模。`);
    }
    if (caps.length > 0) {
      blockers.push(`检测到 ${caps.length} 处基础/承台轮廓（识别编号 ${[...new Set(callouts.map(c => c.code))].slice(0, 8).join('、') || '待核对'}），需核对承台厚度与基底标高后再提交落模。`);
    }
  }

  return {
    pileCount: piles.length,
    capCount: caps.length,
    distinctCalloutCodes: [...new Set(callouts.map(c => c.code))].sort(),
    pileDiametersMm: [...pileDiametersMm].sort((a, b) => a - b),
    measuredPileDiametersMm: [...new Set(piles.map(p=>p.diameterMm).filter(Number.isFinite))].sort((a,b)=>a-b),
    blockers,
    unresolvedCapBlocks,
    piles: quantityEvidence ? piles : piles.slice(0, 500),
    caps: placementCandidates ? caps.map(cap => {
      const [minX, minY, maxX, maxY] = cap.bounds;
      const codes = new Set(callouts.filter(({ x, y }) =>
        x >= minX && x <= maxX && y >= minY && y <= maxY).map(({ code }) => code));
      return { ...cap, code: codes.size === 1 ? [...codes][0] : null, ambiguousCode: codes.size > 1 };
    }) : quantityEvidence ? caps : caps.slice(0, 500)
  };
}

/**
 * Extract slab thickness distribution and depressed-slab callouts inside a structural frame.
 */
export function extractStructuralSlabs(frameRecords) {
  const thicknesses = [];
  let defaultThicknessMm = null;
  const dropCallouts = [];
  const spotElevationsMm = [];

  for (const r of frameRecords) {
    const t = getType(r);
    if (t !== 'TEXT' && t !== 'MTEXT') continue;
    const pt = getRecordPoint(r);
    const parsed = parseSlabCallout(r.v ?? r.text);
    if (!parsed) continue;
    if (parsed.thicknessMm !== null) {
      if (parsed.isDefaultNote) defaultThicknessMm = parsed.thicknessMm;
      else thicknesses.push({ thicknessMm: parsed.thicknessMm, x: pt?.[0] ?? null, y: pt?.[1] ?? null });
    }
    if (parsed.dropOffsetMm !== null && pt) {
      dropCallouts.push({ offsetMm: parsed.dropOffsetMm, x: pt[0], y: pt[1], rawText: parsed.rawText });
    }
    if (parsed.spotElevationMm !== null && pt) {
      spotElevationsMm.push({ elevationMm: parsed.spotElevationMm, x: pt[0], y: pt[1] });
    }
  }

  const histogram = {};
  for (const item of thicknesses) {
    histogram[item.thicknessMm] = (histogram[item.thicknessMm] || 0) + 1;
  }
  if (defaultThicknessMm === null && thicknesses.length > 0) {
    const top = Object.entries(histogram).sort((a, b) => b[1] - a[1])[0];
    if (top) defaultThicknessMm = Number(top[0]);
  }

  return {
    defaultThicknessMm,
    thicknessHistogram: histogram,
    thicknessCalloutCount: thicknesses.length,
    dropCallouts,
    spotElevations: spotElevationsMm
  };
}

// ---------------------------------------------------------------------------
// 7. End-to-End Structural CAD Alignment & Native Operation Generator
// ---------------------------------------------------------------------------

function resolveSectionSymbol(widthMm, depthMm, symbolMap, defaultSymbolId, allowColumnRotation = false) {
  if (symbolMap && typeof symbolMap === 'object' && widthMm && depthMm) {
    const k1 = `${widthMm}x${depthMm}`;
    const k2 = `${widthMm}×${depthMm}`;
    if (Number.isSafeInteger(symbolMap[k1]) && symbolMap[k1] > 0) return { symbolId: symbolMap[k1], rotated90: false, sizeKey: k1 };
    if (Number.isSafeInteger(symbolMap[k2]) && symbolMap[k2] > 0) return { symbolId: symbolMap[k2], rotated90: false, sizeKey: k1 };
    // For columns, allow transposed WxD -> DxW with +90 deg rotation
    if (allowColumnRotation) {
      for (const key of [`${depthMm}x${widthMm}`, `${depthMm}×${widthMm}`]) {
        if (Number.isSafeInteger(symbolMap[key]) && symbolMap[key] > 0) return { symbolId: symbolMap[key], rotated90: true, sizeKey: key };
      }
    }
  }
  if (Number.isSafeInteger(defaultSymbolId) && defaultSymbolId > 0) {
    return { symbolId: defaultSymbolId, rotated90: false, fallback: true, sizeKey: widthMm && depthMm ? `${widthMm}x${depthMm}` : 'default' };
  }
  return null;
}

const beamEnds = ['start', 'end'];
const beamParallelSin = Math.sin(3 * Math.PI / 180);
const beamSnapTan = Math.tan(2 * Math.PI / 180);

const xyDelta = (a, b) => ({ x: a.xMm - b.xMm, y: a.yMm - b.yMm });
const dotXY = (a, b) => a.x * b.x + a.y * b.y;
const crossXY = (a, b) => a.x * b.y - a.y * b.x;
const moveXY = (p, axis, distance) => ({ ...p, xMm: p.xMm + axis.x * distance, yMm: p.yMm + axis.y * distance });

function beamAxis(beam) {
  const delta = xyDelta(beam.end, beam.start);
  const length = Math.hypot(delta.x, delta.y);
  return { x: delta.x / length, y: delta.y / length, length };
}

const beamSectionWidth = Symbol('beamSectionWidth');
const legacyConcreteBeam = Symbol('legacyConcreteBeam');
const delta3 = (a, b) => [a.xMm-b.xMm, a.yMm-b.yMm, a.zMm-b.zMm];
const dot3 = (a, b) => a.reduce((sum, v, i) => sum + v*b[i], 0);
const pointAt = (p, d, t) => ({ xMm: p.xMm+d[0]*t, yMm: p.yMm+d[1]*t, zMm: p.zMm+d[2]*t });
const axis3 = beam => {
  const delta = delta3(beam.end, beam.start);
  const length = Math.hypot(...delta);
  return { length, direction: delta.map(v => v / length) };
};

export function deduplicateBeams(beams) {
  const kept = [];
  for (const beam of [...beams].sort((a, b) => axis3(b).length-axis3(a).length)) {
    const { direction, length } = axis3(beam);
    if (!(length >= 200)) continue;
    let duplicate = false;
    for (const primary of kept) {
      if (beam.levelId !== primary.levelId || beam.symbolId !== primary.symbolId) continue;
      const { direction: axis, length: primaryLength } = axis3(primary);
      const alignment = dot3(axis, direction);
      if (Math.abs(alignment) < Math.cos(3*Math.PI/180)) continue;
      const endpoints = [beam.start, beam.end].map(p => {
        const delta = delta3(p, primary.start);
        const t = dot3(delta, axis);
        return { p, t, distance: Math.hypot(...delta3(p, pointAt(primary.start,axis,t))) };
      }).sort((a,b) => a.t-b.t);
      const [a,b] = endpoints;
      const overlap = Math.min(primaryLength,b.t)-Math.max(0,a.t);
      if (overlap <= 1) continue;
      const legacy = beam[legacyConcreteBeam] === true && primary[legacyConcreteBeam] === true;
      if (legacy && overlap < .8*Math.min(primaryLength,b.t-a.t)) continue;
      // Section width hints bound a duplicate candidate; vertical axes are still
      // checked independently so members at different elevations never collapse.
      const width = Math.min(beam[beamSectionWidth] ?? 240, primary[beamSectionWidth] ?? 240);
      const lateralTolerance = Math.max(1, Math.min(60, width*0.25));
      if (endpoints.some(({p,t,distance}) => Math.hypot(p.xMm-pointAt(primary.start,axis,t).xMm,p.yMm-pointAt(primary.start,axis,t).yMm) > lateralTolerance
        || Math.abs(p.zMm-pointAt(primary.start,axis,t).zMm)>(legacy ? 50 : 1))) continue;
      if (a.t < -1 || b.t > primaryLength+1) {
        // Never invent extension for parallel offset representations.
        if (a.distance>1 || b.distance>1) {
          if (overlap < .8*Math.min(primaryLength,b.t-a.t)) continue;
        } else if (!legacy) {
          if (b.t > primaryLength+1) primary.end = pointAt(primary.start,axis,b.t);
          if (a.t < -1) primary.start = pointAt(primary.start,axis,a.t);
        }
      }
      duplicate = true;
      break;
    }
    if (!duplicate) kept.push(beam);
  }
  return beams.filter(beam => kept.includes(beam));
}

export function snapBeamEndpoints(beams, columns, maxSnapMm) {
  if (!(maxSnapMm > 0)) return;
  // Both ends must use the same original grade. Recomputing the rise after
  // the first end moves, while retaining the old run, shifts the second end.
  const entries = [];
  for (const beam of beams) {
    const originalAxis = beamAxis(beam);
    const start = beam.start;
    if (!Number.isFinite(originalAxis.length) || originalAxis.length <= 0 ||
        !Number.isFinite(start.zMm) || !Number.isFinite(beam.end.zMm)) continue;
    const slope = (beam.end.zMm - start.zMm) / originalAxis.length;
    const zAt = point => start.zMm + slope * dotXY(xyDelta(point, start), originalAxis);
    entries.push({ beam, originalAxis, zAt, supported: new Set() });
  }
  const ray = (axis, key) => key === 'end' ? axis : { x: -axis.x, y: -axis.y };
  const canMove = (entry, key, point) => {
    const delta = key === 'end' ? xyDelta(point, entry.beam.start) : xyDelta(entry.beam.end, point);
    const along = dotXY(delta, entry.originalAxis);
    return along > 0 && Math.hypot(delta.x, delta.y) >= 200
      && Math.abs(crossXY(delta, entry.originalAxis)) <= along * beamSnapTan;
  };

  for (const entry of entries) {
    const { beam, originalAxis, supported } = entry;
    for (const key of beamEnds) {
      const point = beam[key];
      const outward = ray(originalAxis, key);
      const candidates = [];
      for (const column of columns) {
        const delta = xyDelta(column, point);
        const along = dotXY(delta, outward);
        const lateral = Math.abs(crossXY(outward, delta));
        const angle = column.rotationDegrees * Math.PI / 180;
        const widthAxis = { x: Math.cos(angle), y: Math.sin(angle) };
        const halfWidth = (Math.abs(crossXY(outward, widthAxis)) * column.widthMm
          + Math.abs(dotXY(outward, widthAxis)) * column.depthMm) / 2;
        if (along >= -150 && along <= maxSnapMm && lateral <= Math.max(250, halfWidth)) {
          candidates.push({ column, along, lateral, distance: Math.hypot(along, lateral) });
        }
      }
      candidates.sort((a, b) => a.distance - b.distance);
      for (const { column, along, lateral } of candidates) {
        const center = { ...point, xMm: column.xMm, yMm: column.yMm };
        const target = lateral <= 120 && canMove(entry, key, center) ? center : moveXY(point, outward, along);
        target.zMm = entry.zAt(target);
        if (Number.isFinite(column.topElevationMm) && Math.abs(column.topElevationMm-target.zMm)>1) continue;
        if (!canMove(entry, key, target)) continue;
        beam[key] = target;
        supported.add(key);
        break;
      }
    }
  }

  const supports = () => entries.map(({ beam, zAt }) => ({ beam, start: beam.start, axis: beamAxis(beam), zAt }));
  function crossBeamTarget(entry, key, axes) {
    const point = entry.beam[key];
    const outward = ray(beamAxis(entry.beam), key);
    let best = null, distance = Infinity;
    for (const { beam, axis, start, zAt } of axes) {
      if (beam === entry.beam) continue;
      const crossing = crossXY(outward, axis);
      if (Math.abs(crossing) <= beamParallelSin) continue;
      const delta = xyDelta(start, point);
      const along = crossXY(delta, axis) / crossing;
      const onSupport = crossXY(delta, outward) / crossing;
      if (along < 0 || along > maxSnapMm || along >= distance || onSupport < -100 || onSupport > axis.length + 100) continue;
      const target = moveXY(point, outward, along);
      target.zMm = entry.zAt(target);
      const supportZ = zAt(target);
      if (Math.abs(target.zMm - supportZ) > 1 || !canMove(entry, key, target)) continue;
      best = target;
      distance = along;
    }
    return best;
  }

  // Reserve the cross-beam endpoints before pairing unsupported collinear ends.
  const axes = supports();
  const free = entries.flatMap(entry => beamEnds
    .filter(key => !entry.supported.has(key) && !crossBeamTarget(entry, key, axes))
    .map(key => ({ entry, key, outward: ray(beamAxis(entry.beam), key) })));
  const joints = [];
  for (let i = 0; i < free.length; i++) {
    const a = free[i];
    for (let j = i + 1; j < free.length; j++) {
      const b = free[j];
      if (a.entry === b.entry || dotXY(a.outward, b.outward) >= 0
        || Math.abs(crossXY(a.outward, b.outward)) > beamParallelSin) continue;
      const p = a.entry.beam[a.key], q = b.entry.beam[b.key];
      const delta = xyDelta(q, p);
      if ([a, b].some(end => Math.abs(dotXY(delta, end.outward)) > 300
        || Math.abs(crossXY(delta, end.outward)) > 60)) continue;
      const distance = Math.hypot(delta.x, delta.y);
      if (distance > 2 * maxSnapMm) continue;
      const midpoint = moveXY(p, delta, 0.5);
      const za = a.entry.zAt(midpoint), zb = b.entry.zAt(midpoint);
      if (Math.abs(za-zb) > 1) continue;
      midpoint.zMm = (za+zb)/2;
      joints.push({ a, b, midpoint, distance });
    }
  }
  joints.sort((a, b) => a.distance - b.distance);
  for (const { a, b, midpoint } of joints) {
    if ([a, b].some(({ entry, key }) => entry.supported.has(key) || !canMove(entry, key, midpoint))) continue;
    for (const { entry, key } of [a, b]) {
      entry.beam[key] = { ...midpoint };
      entry.supported.add(key);
    }
  }

  const finalAxes = supports();
  for (const entry of entries) {
    for (const key of beamEnds) {
      if (entry.supported.has(key)) continue;
      const target = crossBeamTarget(entry, key, finalAxes);
      if (target) entry.beam[key] = target;
    }
  }
}

async function loadStructuralRecords(input) {
  if (Array.isArray(input.primitives)) {
    return { records: input.primitives, sources: [{ label: 'inline_struct', count: input.primitives.length }] };
  }
  const paths = [];
  if (typeof input.structJsonlPath === 'string' && input.structJsonlPath.trim()) {
    paths.push({ label: 'struct_1', path: input.structJsonlPath.trim() });
  }
  if (Array.isArray(input.structJsonlPaths)) {
    for (let i = 0; i < input.structJsonlPaths.length; i++) {
      const entry = input.structJsonlPaths[i];
      if (typeof entry === 'string' && entry.trim()) paths.push({ label: `struct_${i + 1}`, path: entry.trim() });
      else if (entry && typeof entry.path === 'string' && entry.path.trim()) {
        paths.push({ label: entry.label || `struct_${i + 1}`, path: entry.path.trim() });
      }
    }
  }
  const records = [];
  const sources = [];
  const seen = new Set();
  for (const src of paths) {
    const drawing = await readCadGeometrySource(src.path);
    if (seen.has(drawing.geometryDigest)) continue;
    seen.add(drawing.geometryDigest);
    const sourceIndex = sources.length + 1;
    for (const record of drawing.records) records.push({...record,cadSourceIndex:sourceIndex});
    sources.push({ label: src.label, path: src.path, count:drawing.records.length, sourceIndex });
  }
  return { records, sources };
}

/**
 * Align structural CAD drawings onto an architectural grid table + level table,
 * extract beams/columns/slab thickness metadata, and emit validated
 * `create_structural_beam` & `create_structural_column` operations grouped per floor.
 */
export async function alignAndSolveStructuralCad(input = {}) {
  const { records, sources } = await loadStructuralRecords(input);
  const referenceGrids = input.referenceGrids || { vertical: {}, horizontal: {} };
  const archLevels = Array.isArray(input.archLevels) ? input.archLevels : [];
  const levelByFloorKey = new Map(archLevels.map(l => [String(l.floorKey).toUpperCase(), l]));
  const beamTopOffsetMm = Number.isFinite(input.beamTopOffsetMm) ? input.beamTopOffsetMm : -50;
  const sectionRequests = Object.create(null);
  const beamSymbolMap = input.beamSymbolMap || {};
  const defaultBeamSymbolId = input.defaultBeamSymbolId ?? null;
  const columnSymbolMap = input.columnSymbolMap || {};
  const defaultColumnSymbolId = input.defaultColumnSymbolId ?? null;
  const emitStructuralColumns = input.emitStructuralColumns === true;
  const maxSnapMm = input.beamEndpointSnapMm ?? 450;

  const {frames: detectedFrames, referenceLayouts, primaryRecords} = splitStructuralFrames(records, {
    mergeGapMm: input.mergeGapMm,
    beamLayerRegex: input.beamLayerRegex,
    columnLayerRegex: input.columnLayerRegex,
    axisLayerRegex: input.axisLayerRegex,
    includeStairStruct: input.includeStairStruct === true,
    includeFoundation: input.includeFoundation === true
  });

  const frameReports = [];
  const perFloorFusion = new Map();
  const operationSources = new Map();

  const ensureFloor = (fk) => {
    const key = String(fk).toUpperCase();
    if (!perFloorFusion.has(key)) {
      perFloorFusion.set(key, {
        floorKey: key,
        sourceFrames: [],
        beams: [],
        columns: [],
        slabInfo: null,
        operations: [],
        unmappedBeamSizes: new Set(),
        unresolvedBeamElevations: [],
        unmappedColumnSizes: new Set()
      });
    }
    return perFloorFusion.get(key);
  };

  let alignedCount = 0;
  let totalBeamsExtracted = 0;
  let totalBeamsEmitted = 0;
  let totalColumnsExtracted = 0;
  let totalColumnsEmitted = 0;

  for (const frame of detectedFrames) {
    const alignment = alignStructuralFrameToGridTable(frame, referenceGrids, {
      extractFrameGridSystem: input.extractFrameGridSystem,
      scaleMmPerUnit: input.scaleMmPerUnit
    });
    if (alignment.aligned) alignedCount++;

    const floorMatch = matchStructuralFrameToFloors(frame, archLevels);
    const cal = alignment.calibration;
    const scale = cal?.scaleMmPerUnit ?? 1;

    const beamRes = (frame.planKind === 'beam_plan' || frame.planKind === 'framing_plan')
      ? extractStructuralBeams(frame.records, { scaleMmPerUnit: scale, beamLayerRegex: input.beamLayerRegex })
      : { beams: [], calloutCount: 0, boundCalloutCount: 0 };
    const colRes = (frame.planKind === 'column_plan' || frame.planKind === 'beam_plan' || frame.planKind === 'framing_plan')
      ? extractStructuralColumns(frame.records, { scaleMmPerUnit: scale, columnLayerRegex: input.columnLayerRegex })
      : { columns: [], calloutCount: 0, boundCalloutCount: 0 };
    const slabRes = extractStructuralSlabs(frame.records);

    totalBeamsExtracted += beamRes.beams.length;
    totalColumnsExtracted += colRes.columns.length;

    const emitted = { beamOperations: 0, columnOperations: 0 };

    if (alignment.aligned && floorMatch.floorKeys.length > 0) {
      const ox = cal.origin.x, oy = cal.origin.y;
      const toModel = (x, y) => [round2((x - ox) * scale), round2((y - oy) * scale)];

      for (const fk of floorMatch.floorKeys) {
        const bucket = ensureFloor(fk);
        bucket.sourceFrames.push({ frameId: frame.frameId, planKind: frame.planKind, matchMethod: floorMatch.matchMethod });
        const levelInfo = levelByFloorKey.get(fk);

        if (slabRes.defaultThicknessMm !== null || slabRes.dropCallouts.length > 0) {
          bucket.slabInfo = {
            defaultThicknessMm: slabRes.defaultThicknessMm ?? bucket.slabInfo?.defaultThicknessMm ?? null,
            thicknessHistogram: { ...(bucket.slabInfo?.thicknessHistogram || {}), ...slabRes.thicknessHistogram },
            dropCallouts: [
              ...(bucket.slabInfo?.dropCallouts || []),
              ...slabRes.dropCallouts.map(d => {
                const [mx, my] = toModel(d.x, d.y);
                return { offsetMm: d.offsetMm, xMm: mx, yMm: my, rawText: d.rawText };
              })
            ]
          };
        }

        // Emit structural beams for beam_plan / framing_plan
        if (frame.planKind === 'beam_plan' || frame.planKind === 'framing_plan') {
          for (let bi = 0; bi < beamRes.beams.length; bi++) {
            const b = beamRes.beams[bi];
            const [sx, sy] = toModel(b.x1, b.y1);
            const [ex, ey] = toModel(b.x2, b.y2);
            if (Math.hypot(ex - sx, ey - sy) < 100) continue;
            const baseZ = levelInfo ? levelInfo.elevationMm : (frame.inferredElevationMm ?? 0);
            const zMm = b.elevationIssue ? null : round2(
              b.absoluteTopElevationMm !== null
                ? b.absoluteTopElevationMm
                : baseZ + (b.topOffsetMm !== null ? b.topOffsetMm : beamTopOffsetMm)
            );
            const beamRecord = {
              code: b.code,
              widthMm: b.widthMm,
              depthMm: b.depthMm,
              start: { xMm: sx, yMm: sy, zMm },
              end: { xMm: ex, yMm: ey, zMm },
              materialHint: b.materialHint,
              isSloped: b.isSloped,
              memberRole: b.memberRole ?? null,
              sectionProfile: b.sectionProfile ?? null,
              sectionEvidence: b.sectionEvidence ?? null,
              sectionEvidenceSource: b.sectionEvidenceSource ?? null,
              edgeHandles: b.edgeHandles,
              calloutHandle: b.callout?.handle,
              propagationGapMm: b.propagationGapMm,
              sectionCandidates: b.sectionCandidates
            };
            bucket.beams.push(beamRecord);

            if (b.elevationIssue) {
              bucket.unresolvedBeamElevations.push({
                reason: b.elevationIssue, frameId: frame.frameId, code: b.code,
                calloutHandle: b.callout?.handle, edgeHandles: b.edgeHandles,
                source: b.sectionEvidence, planAxisMm: [sx,sy,ex,ey]
              });
              continue;
            }
            if (levelInfo && Number.isSafeInteger(levelInfo.levelId) && levelInfo.levelId > 0) {
              if (b.sectionEvidenceSource === 'conflicting_span_callouts') {
                bucket.unmappedBeamSizes.add(`conflicting sections: ${b.sectionCandidates.map(s => `${s.widthMm}x${s.depthMm}`).join('/')}`);
                continue;
              }
              if (b.sectionProfile?.kind === 'tapered_h' || (b.memberRole && b.memberRole !== 'beam')) {
                bucket.unmappedBeamSizes.add(b.sectionEvidence ?? b.code ?? 'unresolved steel member');
                continue;
              }
              const steel = b.materialHint === 'steel';
              const key = b.sectionProfile?.webThicknessMm && b.sectionProfile?.flangeThicknessMm
                ? `H${b.depthMm}x${b.widthMm}x${b.sectionProfile.webThicknessMm}x${b.sectionProfile.flangeThicknessMm}` : null;
              const sym = steel
                ? (key && Number.isSafeInteger(beamSymbolMap?.[key]) && beamSymbolMap[key] > 0 ? { symbolId: beamSymbolMap[key] } : null)
                : resolveSectionSymbol(b.widthMm, b.depthMm, beamSymbolMap, defaultBeamSymbolId);
              if (sym) {
                const op = {
                  id: `struct_beam_${fk.toLowerCase()}_${bucket.beams.length}`,
                  operationType: 'create_structural_beam',
                  symbolId: sym.symbolId,
                  levelId: levelInfo.levelId,
                  start: beamRecord.start,
                  end: beamRecord.end,
                  ...(input.beamDisallowJoin !== false ? { disallowJoin: true } : {})
                };
                Object.defineProperty(op, beamSectionWidth, { value: b.widthMm });
                Object.defineProperty(op, legacyConcreteBeam, { value: !steel });
                bucket.operations.push(op);
                operationSources.set(op, emitted);
                if (sym.fallback && Number.isSafeInteger(b.widthMm) && Number.isSafeInteger(b.depthMm) && b.widthMm > 0 && b.depthMm > 0 && !/steel|型钢|钢梁/i.test(b.materialHint ?? '')) {
                  sectionRequests[op.id] = { kind: 'beam', widthMm: b.widthMm, depthMm: b.depthMm, sourceTypeId: sym.symbolId };
                }
              } else if (b.widthMm && b.depthMm) {
                bucket.unmappedBeamSizes.add(`${b.widthMm}x${b.depthMm}`);
              }
            }
          }
        }

        // All registered column outlines can support beams, including columns modeled by another workflow.
        for (const col of colRes.columns) {
          const [mx, my] = toModel(col.cx, col.cy);
          const colRec = {
            code: col.code || null,
            xMm: mx,
            yMm: my,
            widthMm: col.calloutWidthMm ?? col.widthMm,
            depthMm: col.calloutDepthMm ?? col.depthMm,
            rotationDegrees: col.rotationDegrees,
            topElevationMm: col.topElevationMm ?? null,
            sectionProfile: col.sectionProfile ?? null,
            memberRole: col.memberRole ?? null
          };
          bucket.columns.push({ spec: colRec, primary: frame.planKind === 'column_plan', emitted });
        }
      }
    }

    frameReports.push({
      frameId: frame.frameId,
      sourceIndex: frame.cadSourceIndex,
      ...(frame.plotBorderHandle ? {plotBorderHandle:frame.plotBorderHandle} : {}),
      ...(frame.captionConflict ? {captionConflict:true,conflictingTitles:frame.conflictingTitles} : {}),
      planKind: frame.planKind,
      rawTitle: frame.rawTitle,
      inferredElevationMm: frame.inferredElevationMm,
      floorMatch,
      aligned: alignment.aligned,
      calibration: alignment.calibration,
      registration: alignment.registration,
      extracted: {
        beamCount: beamRes.beams.length,
        beamCalloutBoundCount: beamRes.boundCalloutCount,
        columnCount: colRes.columns.length,
        columnCalloutBoundCount: colRes.boundCalloutCount,
        columnCodeSizeMap: colRes.columnCodeSizeMap || {},
        defaultSlabThicknessMm: slabRes.defaultThicknessMm,
        dropSlabCount: slabRes.dropCallouts.length
      },
      emitted
    });
  }

  const floorFusions = {};
  const beamsByLevel = new Map();
  const columnsByLevelSpan = new Map();
  for (const [fk, bucket] of perFloorFusion) {
    const level = levelByFloorKey.get(fk);
    if (!level || !Number.isSafeInteger(level.levelId) || level.levelId <= 0) continue;
    if (!beamsByLevel.has(level.levelId)) beamsByLevel.set(level.levelId, { beams: [], columns: [] });
    const levelGeometry = beamsByLevel.get(level.levelId);
    for (const op of bucket.operations) levelGeometry.beams.push(op);
    levelGeometry.columns.push(...bucket.columns);
  }
  const sameCenter = (a, b) => Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) <= 100;
  const prioritizeColumns = (a, b) => Number(b.primary) - Number(a.primary);
  const keptBeams = new Set();
  for (const { beams, columns } of beamsByLevel.values()) {
    const unique = deduplicateBeams(beams);
    if (maxSnapMm > 0) {
      const supports = [];
      columns.sort(prioritizeColumns);
      for (const { spec } of columns) {
        if (!supports.some(other => sameCenter(other, spec))) supports.push(spec);
      }
      snapBeamEndpoints(unique, supports, maxSnapMm);
    }
    for (const beam of maxSnapMm > 0 ? deduplicateBeams(unique) : unique) keptBeams.add(beam);
  }

  for (const [fk, bucket] of perFloorFusion.entries()) {
    bucket.operations = bucket.operations.filter(op => keptBeams.has(op));
    for (const op of bucket.operations) operationSources.get(op).beamOperations++;
    totalBeamsEmitted += bucket.operations.length;

    const level = levelByFloorKey.get(fk);
    const canEmitColumn = emitStructuralColumns && Number.isSafeInteger(level?.levelId) && level.levelId > 0
      && Number.isSafeInteger(level.topLevelId) && level.topLevelId > 0 && level.topLevelId !== level.levelId;
    const levelSpan = canEmitColumn ? `${level.levelId}:${level.topLevelId}` : null;
    if (canEmitColumn && !columnsByLevelSpan.has(levelSpan)) columnsByLevelSpan.set(levelSpan, []);
    const emittedColumns = columnsByLevelSpan.get(levelSpan);
    const specs = [];
    bucket.columns.sort(prioritizeColumns);
    for (const [i, { spec, emitted }] of bucket.columns.entries()) {
      if (!specs.some(other => sameCenter(other, spec))) specs.push(spec);
      if (!canEmitColumn || emittedColumns.some(other => sameCenter(other, spec))) continue;
      const profile = spec.sectionProfile;
      const steelColumn = Boolean(spec.memberRole) || profile !== null;
      const steelKey = profile?.kind === 'constant_h' && profile.webThicknessMm && profile.flangeThicknessMm
        ? 'H' + profile.depthMm + 'x' + profile.widthMm + 'x' + profile.webThicknessMm + 'x' + profile.flangeThicknessMm : null;
      const exactId = steelKey ? columnSymbolMap?.[steelKey] : null;
      const sym = steelColumn
        ? (Number.isSafeInteger(exactId) && exactId > 0 && (spec.memberRole !== 'wind_column' ||
          (Number.isFinite(spec.topElevationMm) && Number.isFinite(level.topElevationMm)))
          ? { symbolId: exactId, rotated90: false } : null)
        : resolveSectionSymbol(spec.widthMm, spec.depthMm, columnSymbolMap, defaultColumnSymbolId, true);
      if (!sym) {
        bucket.unmappedColumnSizes.add(`${spec.widthMm}x${spec.depthMm}`);
        continue;
      }
      const op = {
        id: `struct_col_${fk.toLowerCase()}_${i + 1}`,
        operationType: 'create_structural_column',
        symbolId: sym.symbolId,
        baseLevelId: level.levelId,
        topLevelId: level.topLevelId,
        baseOffsetMm: 0,
        topOffsetMm: steelColumn && Number.isFinite(spec.topElevationMm) && Number.isFinite(level.topElevationMm) ? round2(spec.topElevationMm - level.topElevationMm) : 0,
        point: { xMm: spec.xMm, yMm: spec.yMm }
      };
      const rotation = (spec.rotationDegrees + (sym.rotated90 ? 90 : 0)) % 360;
      if (Math.abs(rotation) > 0.01) op.rotationDegrees = round2(rotation);
      bucket.operations.push(op);
      emittedColumns.push(spec);
      if (sym.fallback && Number.isSafeInteger(spec.widthMm) && Number.isSafeInteger(spec.depthMm) && spec.widthMm > 0 && spec.depthMm > 0) {
        sectionRequests[op.id] = { kind: 'column', widthMm: spec.widthMm, depthMm: spec.depthMm, sourceTypeId: sym.symbolId };
      }
      emitted.columnOperations++;
      totalColumnsEmitted++;
    }
    floorFusions[fk] = {
      floorKey: bucket.floorKey,
      sourceFrames: bucket.sourceFrames,
      beamCount: bucket.beams.length,
      columnCount: specs.length,
      columnSpecs: specs,
      slabInfo: bucket.slabInfo,
      emittedOperationCount: bucket.operations.length,
      unmappedBeamSizes: [...bucket.unmappedBeamSizes].sort(),
      unresolvedBeamElevations: bucket.unresolvedBeamElevations,
      unmappedColumnSizes: [...bucket.unmappedColumnSizes].sort(),
      operations: bucket.operations
    };
  }

  const foundationInventory = extractStructuralFoundations(primaryRecords, { scaleMmPerUnit: input.scaleMmPerUnit ?? 1 });

  return {
    status: 'cad_structural_aligned',
    sources,
    referenceLayouts,
    // Evidence only. Structural slab elevations do not define finished levels.
    structuralStoreyTables: structuralStoreyTables(primaryRecords),
    summary: {
      detectedFrameCount: detectedFrames.length,
      alignedFrameCount: alignedCount,
      unalignedFrameCount: detectedFrames.length - alignedCount,
      fusedFloorCount: Object.keys(floorFusions).length,
      totalBeamsExtracted,
      totalBeamsEmitted,
      unresolvedBeamElevationCount: Object.values(floorFusions).reduce((n,f) => n + f.unresolvedBeamElevations.length,0),
      totalColumnsExtracted,
      totalColumnsEmitted,
      [structuralSectionRequestsKey]: sectionRequests,
      foundationPileCount: foundationInventory.pileCount,
      foundationCapCount: foundationInventory.capCount
    },
    frames: frameReports,
    floorFusions,
    foundationInventory
  };
}

/** Make one structural copy from previously inspected, exact native dimensions. */
export function createCadStructuralTypeCopy({ kind, widthMm, depthMm, source, dimensions }) {
  const categoryId = kind === 'beam' ? -2001320 : kind === 'column' ? -2001330 : null;
  const placement = kind === 'beam' ? 'CurveDrivenStructural' : 'TwoLevelsBased';
  const spec = [widthMm, depthMm];
  const names = dimensions?.map(d => d.name);
  if (categoryId === null || source?.categoryId !== categoryId || source?.placement !== placement ||
      source?.className !== 'FamilySymbol' || !Number.isSafeInteger(source.id) || source.id <= 0 ||
      typeof source.family !== 'string' || !source.family ||
      !spec.every(mm => Number.isSafeInteger(mm) && mm > 0 && mm <= 15000) ||
      names?.length !== 2 || new Set(names).size !== 2 ||
      !dimensions.every(d => typeof d.name === 'string' && d.name.trim() === d.name && d.name.length > 0 &&
        Number.isSafeInteger(d.id) && d.id !== 0 && d.storageType === 'Double' && d.readOnly === false) ||
      dimensions[0].id === dimensions[1].id) return null;
  const id = `section_${kind}_${widthMm}x${depthMm}`;
  const name = `CAD ${kind} ${widthMm}x${depthMm}`;
  return {
    operation: { operationType: 'duplicate_type', id, sourceTypeId: source.id, name,
      parameters: Object.fromEntries(names.map((key, index) => [key, { value: spec[index], unit: 'mm' }])) },
    binding: { id, name, sourceTypeId: source.id, family: source.family, categoryId, placement,
      dimensions: dimensions.map((d, index) => ({ id: d.id, name: d.name, mm: spec[index] })) }
  };
}

/** Never use a source or arbitrary catalog ID in place of a verified new section. */
export function verifyCadStructuralTypeCopy(binding, committedId, inspected) {
  const s = inspected?.summary;
  if (!Number.isSafeInteger(committedId) || committedId <= 0 || committedId === binding.sourceTypeId ||
      s?.id !== committedId || s.className !== 'FamilySymbol' || s.categoryId !== binding.categoryId ||
      s.placement !== binding.placement || s.name !== binding.name || s.family !== binding.family ||
      !Array.isArray(inspected.parameters)) return null;
  for (const expected of binding.dimensions) {
    const matches = inspected.parameters.filter(p => p.id === expected.id && p.name === expected.name);
    const [p] = matches;
    if (matches.length !== 1 || p.storageType !== 'Double' || p.valueSupported !== true ||
        !Number.isFinite(p.value) || Math.abs(p.value * 304.8 - expected.mm) > 0.01) return null;
  }
  return committedId;
}

/**
 * Compile structural-vs-architectural join priority operations (`switch_join_order`)
 * so columns/beams cut infill walls and slabs cut non-structural partitions.
 */
export function buildStructuralJoinPriorityOperations(pairs = []) {
  if (!Array.isArray(pairs) || pairs.length === 0) return [];
  return pairs.map((pair, idx) => ({
    operationType: 'switch_join_order',
    id: pair.id ?? `struct_join_priority_${idx + 1}`,
    firstElementId: pair.cuttingElementId ?? pair.firstElementId,
    secondElementId: pair.cutElementId ?? pair.secondElementId,
    autoJoinIfNeeded: pair.autoJoinIfNeeded !== false
  }));
}

/**
 * Compile advanced structural R19 operations (area reinforcement, beam systems, braces).
 */
export function buildStructuralAdvancedOperations({ areaReinforcements = [], beamSystems = [], braces = [] } = {}) {
  const ops = [];
  for (const [idx, item] of areaReinforcements.entries()) {
    ops.push({
      operationType: 'create_area_reinforcement',
      id: item.id ?? `area_rebar_${idx + 1}`,
      hostElementId: item.hostElementId,
      boundary: item.boundary,
      ...(item.majorDirection ? { majorDirection: item.majorDirection } : {}),
      ...(item.rebarBarTypeId ? { rebarBarTypeId: item.rebarBarTypeId } : {})
    });
  }
  for (const [idx, item] of beamSystems.entries()) {
    ops.push({
      operationType: 'create_beam_system',
      id: item.id ?? `beam_system_${idx + 1}`,
      levelId: item.levelId,
      boundary: item.boundary,
      ...(item.beamTypeId ? { beamTypeId: item.beamTypeId } : {}),
      ...(item.direction ? { direction: item.direction } : {}),
      ...(item.spacingMm !== undefined ? { spacingMm: item.spacingMm } : {})
    });
  }
  for (const [idx, item] of braces.entries()) {
    ops.push({
      operationType: 'create_structural_brace',
      id: item.id ?? `struct_brace_${idx + 1}`,
      levelId: item.levelId,
      symbolId: item.symbolId,
      start: item.start,
      end: item.end
    });
  }
  return ops;
}
