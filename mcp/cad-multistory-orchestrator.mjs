import { readCadText, writeNewArtifact } from './local-files.mjs';
import { extractCadSemantics, classifyOpeningCode } from './cad-semantic-extractor.mjs';
import { solveCadTopology } from './cad-topology-solver.mjs';
import { alignAndSolveStructuralCad, classifyGridAxis, normalizeGridLabel, parseCnNum as parseChineseOrArabicNumber, planCaptionReader, planStoreys, plotBorderBounds } from './cad-structural-solver.mjs';
import { solveStairDetails } from './cad-stair-solver.mjs';

function round2(v) {
  return Math.round(v * 100) / 100;
}

function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function cleanCadText(raw) {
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


const TITLE_EXCLUDE_REGEX = /[。；]|详见|改为此层|尺寸标注|说明|引注|总说明|目录|图例|大样|节点|详图|做法|表中|如下/u;
const DETAIL_SCOPE_REGEX = /(?:#?\d+\s*(?:室外|室内)?楼梯|楼梯间?\s*#?\d+|卫生间|电梯井|核心筒|局部|放大|大样|节点)/u;
const STRUCT_DISCIPLINE_REGEX = /结构|梁配筋|板配筋|配筋|叠合|基础|桩位|柱平法|柱表|剪力墙/u;

export function parseFloorTitle(rawText, options = {}) {
  const text = cleanCadText(rawText);
  if (!text || text.length < 3 || text.length > 36) return null;
  if (TITLE_EXCLUDE_REGEX.test(text)) return null;

  const hasPlanKeyword = /平面图|平面布置图|平面布置|配筋图|桩位图|平面|FLOOR\s*PLAN|ROOF\s*PLAN|PLAN\b/i.test(text);
  if (!hasPlanKeyword) return null;

  const isDetail = DETAIL_SCOPE_REGEX.test(text) || /^(?:\d+#)?(?:楼梯(?:间)?|自行车坡道|车库坡道|坡道)/u.test(text);
  const discipline = STRUCT_DISCIPLINE_REGEX.test(text) ? 'structure' : 'arch';
  let planKind = discipline === 'structure' ? 'framing' : 'arch_plan';
  if (/桩位/u.test(text)) planKind = 'pile';
  else if (/基础/u.test(text)) planKind = 'foundation';

  // 1. Basement: 地下一层 / 地下二层 / 负一层 / B1 / B2 / BASEMENT 1
  let m = /(?:地下|负)([一二三四五六七八九十\d]+)层/u.exec(text) || /\bB([1-9])\s*(?:F|层|平面|PLAN)/i.exec(text) || /\bBASEMENT\s*([1-9])\b/i.exec(text);
  if (m) {
    const n = parseChineseOrArabicNumber(m[1]);
    if (n && n >= 1 && n <= 9) {
      return {
        rawTitle: text,
        floorKey: `B${n}`,
        floors: [`B${n}`],
        sortOrder: -n,
        discipline,
        planKind,
        scope: isDetail ? 'detail' : 'full_plan'
      };
    }
  }
  if (/地下室/u.test(text)) {
    return {
      rawTitle: text,
      floorKey: 'B1',
      floors: ['B1'],
      sortOrder: -1,
      discipline,
      planKind,
      scope: isDetail ? 'detail' : 'full_plan'
    };
  }

  const listed=planStoreys(text);
  if (listed) return { rawTitle:text,...listed,discipline,planKind,scope:isDetail?'detail':'full_plan' };

  // 3. Roof machine room / penthouse: 机房层 / 屋顶机房 / 出屋面 / 构架层
  if (/机房层|屋顶机房|屋面机房|出屋面|构架层|PENTHOUSE/i.test(text)) {
    return {
      rawTitle: text,
      floorKey: 'ROOF_MR',
      floors: ['ROOF_MR'],
      sortOrder: 1010,
      discipline,
      planKind: discipline === 'structure' ? 'framing' : 'roof_plan',
      scope: isDetail ? 'detail' : 'full_plan'
    };
  }

  // 4. Roof: 屋顶层 / 屋面层 / 屋顶平面 / 屋面平面 / RF / ROOF PLAN
  if (/屋顶层|屋面层|屋顶平面|屋面平面|屋面结构|屋顶结构|\bRF\b|\bROOF\b/i.test(text)) {
    return {
      rawTitle: text,
      floorKey: 'RF',
      floors: ['RF'],
      sortOrder: 1000,
      discipline,
      planKind: discipline === 'structure' ? 'framing' : 'roof_plan',
      scope: isDetail ? 'detail' : 'full_plan'
    };
  }

  // 5. Foundation / Pile without floor number
  if (planKind === 'pile' || planKind === 'foundation') {
    return {
      rawTitle: text,
      floorKey: planKind === 'pile' ? 'PILE' : 'FNDN',
      floors: [planKind === 'pile' ? 'PILE' : 'FNDN'],
      sortOrder: planKind === 'pile' ? -100 : -90,
      discipline: 'structure',
      planKind,
      scope: isDetail ? 'detail' : 'full_plan'
    };
  }

  // 6. Mezzanine: 夹层 / 标高夹层
  if (/夹层|MEZZANINE/i.test(text)) {
    const elevMatch = /([+-]?\d+(?:\.\d+)?)\s*标高/u.exec(text);
    const key = elevMatch ? `MEZZ_${elevMatch[1]}` : 'MEZZ';
    return {
      rawTitle: text,
      floorKey: key,
      floors: [key],
      sortOrder: 0.5,
      discipline,
      planKind,
      scope: isDetail ? 'detail' : 'full_plan'
    };
  }

  // 7. Standard / Above-ground single floor: 首层 / 底层 / 一层..九十九层 / 1F..99F / LEVEL N
  m = /(首|底|[一二三四五六七八九十\d]+)层/u.exec(text) ||
    /\b([1-9]\d?)\s*F\b/i.exec(text) ||
    /\b(?:LEVEL|FLOOR|L)\s*([1-9]\d?)\b/i.exec(text) ||
    /\bGROUND\s*FLOOR\b/i.exec(text);
  if (m) {
    const n = m[1] ? parseChineseOrArabicNumber(m[1]) : 1;
    if (n && n >= 1 && n <= 99) {
      return {
        rawTitle: text,
        floorKey: `${n}F`,
        floors: [`${n}F`],
        sortOrder: n,
        discipline,
        planKind,
        scope: isDetail ? 'detail' : 'full_plan'
      };
    }
  }

  if (/标准层/u.test(text)) {
    return {
      rawTitle: text,
      floorKey: 'TYP',
      floors: ['TYP'],
      sortOrder: 500,
      discipline,
      planKind,
      scope: isDetail ? 'detail' : 'full_plan'
    };
  }

  return null;
}

function recordPosition(rec) {
  const t = rec.t || rec.type;
  if (Array.isArray(rec.p) && Number.isFinite(rec.p[0]) && Number.isFinite(rec.p[1])) {
    return { x: rec.p[0], y: rec.p[1] };
  }
  if (t === 'LINE' && Array.isArray(rec.p1) && Array.isArray(rec.p2)) {
    return { x: (rec.p1[0] + rec.p2[0]) * 0.5, y: (rec.p1[1] + rec.p2[1]) * 0.5 };
  }
  if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && Array.isArray(rec.pts) && rec.pts.length > 0) {
    let sx = 0, sy = 0, c = 0;
    for (const pt of rec.pts) {
      if (Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
        sx += pt[0]; sy += pt[1]; c++;
      }
    }
    if (c > 0) return { x: sx / c, y: sy / c };
  }
  return null;
}

function recordExtent(rec) {
  const t = rec.t || rec.type;
  if (Array.isArray(rec.p) && Number.isFinite(rec.p[0]) && Number.isFinite(rec.p[1])) {
    const r = Number.isFinite(rec.r) ? Math.abs(rec.r) : 0;
    return { minX: rec.p[0] - r, maxX: rec.p[0] + r, minY: rec.p[1] - r, maxY: rec.p[1] + r };
  }
  if (t === 'LINE' && Array.isArray(rec.p1) && Array.isArray(rec.p2)) {
    return {
      minX: Math.min(rec.p1[0], rec.p2[0]),
      maxX: Math.max(rec.p1[0], rec.p2[0]),
      minY: Math.min(rec.p1[1], rec.p2[1]),
      maxY: Math.max(rec.p1[1], rec.p2[1])
    };
  }
  if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && Array.isArray(rec.pts) && rec.pts.length > 0) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const pt of rec.pts) {
      if (Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[1] > maxY) maxY = pt[1];
      }
    }
    if (minX <= maxX) return { minX, maxX, minY, maxY };
  }
  return null;
}

function filterTitleIndexTables(candidates) {
  if (candidates.length < 4) return candidates;
  // Detect dense vertical drawing-catalog lists (e.g. sheet directory tables where >=4 floor titles
  // stack tightly within dx <= 5000 and median dy <= 4000 CAD units).
  const excluded = new Set();
  const visited = new Set();
  for (let i = 0; i < candidates.length; i++) {
    if (visited.has(i)) continue;
    const col = [i];
    for (let j = i + 1; j < candidates.length; j++) {
      if (Math.abs(candidates[j].x - candidates[i].x) <= 5000) {
        col.push(j);
      }
    }
    if (col.length >= 4) {
      col.sort((a, b) => candidates[a].y - candidates[b].y);
      const dys = [];
      for (let k = 1; k < col.length; k++) {
        dys.push(candidates[col[k]].y - candidates[col[k - 1]].y);
      }
      const medDy = median(dys);
      if (medDy !== null && medDy <= 4500) {
        for (const idx of col) {
          excluded.add(idx);
          visited.add(idx);
        }
      }
    }
  }
  return candidates.filter((_, idx) => !excluded.has(idx));
}

function deduplicateTitleAnchors(candidates) {
  // Prefer cleaner/explicit titles (e.g., ending with 平面图/PLAN, higher title score).
  const score = c => {
    let s = 0;
    if (/平面图$|PLAN$/i.test(c.rawTitle)) s += 10;
    if (/PUB_TEXT|TITLE|文字|标题/i.test(c.layer)) s += 4;
    if (/房间名称|ROOM/i.test(c.layer)) s -= 6;
    if (c.rawTitle.length <= 12) s += 2;
    return s;
  };
  const sorted = [...candidates].sort((a, b) => score(b) - score(a));
  const kept = [];
  for (const cand of sorted) {
    // Drop near-duplicate anchor within 25,000 units of an already-selected anchor
    const dupSpatial = kept.some(k => Math.hypot(k.x - cand.x, k.y - cand.y) <= 25000);
    if (dupSpatial) continue;
    // Drop duplicate floorKey with strictly lower score if far from dominant row/strip
    const sameKey = kept.find(k => k.floorKey === cand.floorKey && k.discipline === cand.discipline);
    if (sameKey && score(cand) < score(sameKey)) continue;
    kept.push(cand);
  }
  return kept;
}

// A plot border is stronger than a midpoint estimate when every caption is
// inside a distinct sheet. Never mix partial borders with inferred partitions.
function plotBorders(records, anchors) {
  if (anchors.length < 2) return null;
  const found = new Map();
  for (const r of records) {
    if (r.fb) continue;
    const b = plotBorderBounds(r);
    if (!b) continue;
    const inside = anchors.filter(a=>a.x>b.minX && a.x<b.maxX && a.y>b.minY && a.y<b.maxY);
    if (inside.length!==1) continue;
    const anchor=inside[0], prev=found.get(anchor);
    if (prev && Object.keys(b).some(k=>prev.bounds[k]!==b[k])) return null;
    found.set(anchor,{bounds:b,handle:r.h??null});
  }
  if (found.size!==anchors.length) return null;
  const sheets=[...found.values()].map(s=>s.bounds);
  if (sheets.some((a,i)=>sheets.slice(i+1).some(b=>
    a.minX<b.maxX && a.maxX>b.minX && a.minY<b.maxY && a.maxY>b.minY))) return null;
  return found;
}

export function detectDrawingFrames(records, options = {}) {
  const disciplineFilter = options.discipline || 'all';
  const includeDetails = options.includeDetails === true;

  const rawTitleCandidates = [];
  const caption = planCaptionReader(records);
  for (const rec of records) {
    const t = rec.t || rec.type;
    if (t !== 'TEXT' && t !== 'MTEXT') continue;
    if (!Array.isArray(rec.p) || !Number.isFinite(rec.p[0]) || !Number.isFinite(rec.p[1])) continue;
    const parsed = parseFloorTitle(caption(rec));
    if (!parsed) continue;
    if (!includeDetails && parsed.scope === 'detail') continue;
    if (disciplineFilter !== 'all' && parsed.discipline !== disciplineFilter) continue;
    rawTitleCandidates.push({
      ...parsed,
      layer: String(rec.l || rec.layer || '0'),
      handle: rec.h || null,
      x: rec.p[0],
      y: rec.p[1]
    });
  }

  const withoutCatalog = filterTitleIndexTables(rawTitleCandidates);
  const anchors = deduplicateTitleAnchors(withoutCatalog);

  if (anchors.length === 0) {
    // Fallback: single-plan file with no explicit floor title.
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const rec of records) {
      const ext = recordExtent(rec);
      if (!ext) continue;
      if (ext.minX < minX) minX = ext.minX;
      if (ext.maxX > maxX) maxX = ext.maxX;
      if (ext.minY < minY) minY = ext.minY;
      if (ext.maxY > maxY) maxY = ext.maxY;
    }
    if (minX > maxX) return [];
    return [{
      frameId: 'frame_1',
      floorKey: options.defaultFloorKey || '1F',
      floors: [options.defaultFloorKey || '1F'],
      sortOrder: 1,
      rawTitle: '(unlabeled single plan)',
      discipline: disciplineFilter === 'all' ? 'arch' : disciplineFilter,
      planKind: 'arch_plan',
      titleAnchor: null,
      partitionBounds: { minX, maxX, minY, maxY },
      cadBounds: { minX: round2(minX), maxX: round2(maxX), minY: round2(minY), maxY: round2(maxY) },
      records
    }];
  }

  // Cluster anchors into horizontal rows (within 25,000 CAD units in Y) to support
  // single-row strips, single-column stacks, and 2D multi-row sheet matrices!
  const sortedByY = [...anchors].sort((a, b) => a.y - b.y);
  const rows = [];
  for (const a of sortedByY) {
    const existingRow = rows.find(r => Math.abs(r.refY - a.y) <= 25000);
    if (existingRow) {
      existingRow.items.push(a);
      existingRow.refY = median(existingRow.items.map(it => it.y));
    } else {
      rows.push({ refY: a.y, items: [a] });
    }
  }
  rows.sort((a, b) => a.refY - b.refY);

  // Estimate global typical spacing between adjacent frames
  const xGaps = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    for (let i = 1; i < row.items.length; i++) {
      const gap = row.items[i].x - row.items[i - 1].x;
      if (gap >= 15000) xGaps.push(gap);
    }
  }
  const yGaps = [];
  for (let r = 1; r < rows.length; r++) {
    const gap = rows[r].refY - rows[r - 1].refY;
    if (gap >= 15000) yGaps.push(gap);
  }
  const typicalXSpan = median(xGaps) ?? 120000;
  const typicalYSpan = median(yGaps) ?? Math.max(85000, typicalXSpan * 0.9);

  // Compute clean non-overlapping partition box per anchor.
  // Detect physical whitespace gaps (geometry clusters) along X inside each row so drawings whose
  // title sits in a bottom-right / bottom-left title block NEVER bleed into the adjacent floor!
  const minRecordsPerFrame = options.minRecordsPerFrame ?? 20;
  const frameDefs = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const rowMinY = r > 0
      ? (rows[r - 1].refY + row.refY) * 0.5
      : row.refY - typicalYSpan * 0.22;
    const rowMaxY = r < rows.length - 1
      ? (row.refY + rows[r + 1].refY) * 0.5
      : row.refY + typicalYSpan * 0.95;

    // Collect primary building-body entity X positions inside this row band (excluding frames,
    // symbols, dimensions, axis labels, and text notes that sit in inter-plan whitespace margins).
    const bodyGeomXs = [];
    const fallbackGeomXs = [];
    for (const rec of records) {
      const l = String(rec.l || rec.layer || '0');
      if (/图框|FRAME|BORDER|Defpoints|PUB_TEXT/i.test(l)) continue;
      const t = rec.t || rec.type;
      if (t === 'TEXT' || t === 'MTEXT') continue;
      const pos = recordPosition(rec);
      if (!pos || pos.y < rowMinY || pos.y > rowMaxY) continue;
      const ext = recordExtent(rec);
      if (ext && (ext.maxX - ext.minX > typicalXSpan * 0.95 || ext.maxY - ext.minY > typicalYSpan * 0.95)) continue;
      fallbackGeomXs.push(pos.x);
      if (!/符号|标注|轴|AXIS|GRID|DIM|SYMB|TEXT|文字|铺地|总平面|^0$/i.test(l)) {
        bodyGeomXs.push(pos.x);
      }
    }
    const rowGeomXs = bodyGeomXs.length >= row.items.length * Math.max(4, Math.min(20, minRecordsPerFrame))
      ? bodyGeomXs
      : fallbackGeomXs;

    // Build contiguous occupied X-clusters separated by whitespace valleys >= gapThreshold.
    let clusterSplits = null;
    if (row.items.length >= 2 && rowGeomXs.length >= row.items.length * Math.max(4, Math.min(20, minRecordsPerFrame))) {
      rowGeomXs.sort((a, b) => a - b);
      const gapThreshold = Math.max(4000, Math.min(12000, typicalXSpan * 0.08));
      const rawClusters = [];
      let cMin = rowGeomXs[0], cPrev = rowGeomXs[0], cCount = 1;
      for (let i = 1; i < rowGeomXs.length; i++) {
        if (rowGeomXs[i] - cPrev > gapThreshold) {
          rawClusters.push({ minX: cMin, maxX: cPrev, midX: (cMin + cPrev) * 0.5, count: cCount });
          cMin = rowGeomXs[i];
          cCount = 1;
        } else {
          cCount++;
        }
        cPrev = rowGeomXs[i];
      }
      rawClusters.push({ minX: cMin, maxX: cPrev, midX: (cMin + cPrev) * 0.5, count: cCount });

      // Keep major drawing clusters near the row's anchor X span.
      const rowLeftBound = row.items[0].x - typicalXSpan * 1.1;
      const rowRightBound = row.items[row.items.length - 1].x + typicalXSpan * 1.1;
      const minClusterPts = Math.max(5, Math.min(30, Math.floor(rowGeomXs.length / (row.items.length * 10))));
      const majorClusters = rawClusters.filter(cl =>
        cl.count >= minClusterPts &&
        cl.maxX >= rowLeftBound &&
        cl.minX <= rowRightBound &&
        (cl.maxX - cl.minX) >= 2000
      );

      // If major clusters match the row's floor titles (or we can monotonically assign each title to its
      // consistent-offset cluster), split strictly inside the empty whitespace valleys between clusters!
      if (majorClusters.length >= row.items.length) {
        // Pick the best monotonic 1-to-1 match of K anchors to K major clusters with consistent title-to-cluster offset.
        let matchedClusters = null;
        if (majorClusters.length === row.items.length) {
          matchedClusters = majorClusters;
        } else {
          // Estimate dominant (title.x - cluster.midX) offset across adjacent pairs, then match nearest cluster.
          const offsetVotes = [];
          for (const a of row.items) {
            for (const cl of majorClusters) {
              const off = a.x - cl.midX;
              if (Math.abs(off) <= typicalXSpan * 0.75) offsetVotes.push(off);
            }
          }
          // Cluster offset votes within 15,000 units to find the modal title-block offset!
          let bestOffset = 0, bestVotes = 0;
          for (const v of offsetVotes) {
            const group = offsetVotes.filter(u => Math.abs(u - v) <= 15000);
            if (group.length > bestVotes) {
              bestVotes = group.length;
              bestOffset = median(group);
            }
          }
          const picked = [];
          const usedIdx = new Set();
          let ok = true;
          for (const a of row.items) {
            const targetMid = a.x - bestOffset;
            let bestI = -1, bestD = typicalXSpan * 0.45;
            for (let ci = 0; ci < majorClusters.length; ci++) {
              if (usedIdx.has(ci)) continue;
              const d = Math.abs(majorClusters[ci].midX - targetMid);
              if (d < bestD) { bestD = d; bestI = ci; }
            }
            if (bestI < 0) { ok = false; break; }
            usedIdx.add(bestI);
            picked.push(majorClusters[bestI]);
          }
          if (ok && picked.length === row.items.length) {
            // Verify strictly monotonic X order
            let mono = true;
            for (let k = 1; k < picked.length; k++) {
              if (picked[k].minX <= picked[k - 1].minX) { mono = false; break; }
            }
            if (mono) matchedClusters = picked;
          }
        }

        if (matchedClusters) {
          clusterSplits = matchedClusters.map((cl, idx) => {
            const leftX = idx > 0
              ? (matchedClusters[idx - 1].maxX + cl.minX) * 0.5
              : Math.min(cl.minX - typicalXSpan * 0.15, row.items[idx].x - typicalXSpan * 0.8);
            const rightX = idx < matchedClusters.length - 1
              ? (cl.maxX + matchedClusters[idx + 1].minX) * 0.5
              : Math.max(cl.maxX + typicalXSpan * 0.15, row.items[idx].x + typicalXSpan * 0.2);
            return { leftX, rightX };
          });
        }
      }
    }

    for (let c = 0; c < row.items.length; c++) {
      const a = row.items[c];
      const leftX = clusterSplits
        ? clusterSplits[c].leftX
        : (c > 0 ? (row.items[c - 1].x + a.x) * 0.5 : a.x - typicalXSpan * 0.55);
      const rightX = clusterSplits
        ? clusterSplits[c].rightX
        : (c < row.items.length - 1 ? (a.x + row.items[c + 1].x) * 0.5 : a.x + typicalXSpan * 0.55);

      frameDefs.push({
        anchor: a,
        partitionBounds: {
          minX: round2(leftX),
          maxX: round2(rightX),
          minY: round2(rowMinY),
          maxY: round2(rowMaxY)
        },
        records: []
      });
    }
  }

  const borders = plotBorders(records, anchors);
  if (borders) for (const fd of frameDefs) fd.partitionBounds = borders.get(fd.anchor).bounds;

  // Assign every positioned record to its containing partition box.
  for (const rec of records) {
    const pos = recordPosition(rec);
    if (!pos) continue;
    for (const fd of frameDefs) {
      const b = fd.partitionBounds;
      if (pos.x >= b.minX && pos.x <= b.maxX && pos.y >= b.minY && pos.y <= b.maxY) {
        fd.records.push(rec);
        break;
      }
    }
  }

  // Filter out empty stray frames (e.g. an orphan legend title with almost no geometry)
  // and tighten cadBounds to actual structural/arch/axis entities inside each frame.
  const frames = [];
  for (const fd of frameDefs) {
    if (fd.records.length < minRecordsPerFrame && frameDefs.length > 1) continue;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const rec of fd.records) {
      const l = String(rec.l || rec.layer || '0');
      if (/图框|FRAME|BORDER|Defpoints/i.test(l)) continue;
      const ext = recordExtent(rec);
      if (!ext) continue;
      // Clip huge stray entities to partition bounds
      const x0 = Math.max(fd.partitionBounds.minX, ext.minX);
      const x1 = Math.min(fd.partitionBounds.maxX, ext.maxX);
      const y0 = Math.max(fd.partitionBounds.minY, ext.minY);
      const y1 = Math.min(fd.partitionBounds.maxY, ext.maxY);
      if (x0 < minX) minX = x0;
      if (x1 > maxX) maxX = x1;
      if (y0 < minY) minY = y0;
      if (y1 > maxY) maxY = y1;
    }
    if (minX > maxX) {
      minX = fd.partitionBounds.minX;
      maxX = fd.partitionBounds.maxX;
      minY = fd.partitionBounds.minY;
      maxY = fd.partitionBounds.maxY;
    }
    frames.push({
      frameId: `frame_${fd.anchor.floorKey}`,
      floorKey: fd.anchor.floorKey,
      floors: fd.anchor.floors,
      sortOrder: fd.anchor.sortOrder,
      rawTitle: fd.anchor.rawTitle,
      discipline: fd.anchor.discipline,
      planKind: fd.anchor.planKind,
      titleAnchor: { x: round2(fd.anchor.x), y: round2(fd.anchor.y), layer: fd.anchor.layer },
      partitionBounds: fd.partitionBounds,
      ...(borders ? { plotBorderHandle:borders.get(fd.anchor).handle } : {}),
      cadBounds: { minX: round2(minX), maxX: round2(maxX), minY: round2(minY), maxY: round2(maxY) },
      records: fd.records
    });
  }

  frames.sort((a, b) => a.sortOrder - b.sortOrder || a.floorKey.localeCompare(b.floorKey));
  // Ensure unique frameIds if same floorKey appears twice (e.g. arch + struct)
  const seenIds = new Map();
  for (const f of frames) {
    const count = (seenIds.get(f.frameId) || 0) + 1;
    seenIds.set(f.frameId, count);
    if (count > 1) f.frameId = `${f.frameId}_${count}`;
  }
  return frames;
}

const AXIS_LAYER_REGEX = /轴|axis|grid|dote/i;
const AXIS_BLOCK_REGEX = /axis|grid|bubb|轴号/i;

// Expanded blocks share the outer INSERT handle, but fb names the immediate
// block (e.g. the symbol for a circle and its parent for the attribute).
function gridContext(rec) {
  if (rec.fb && !rec.h) return null;
  return JSON.stringify([rec.cadSourceIndex ?? rec.__src ?? 0, rec.fb ? rec.h : null]);
}

// A jogged axis label is displaced from the grid. Follow a radial 45° stub
// from the symbol rim to an exact, unique orthogonal axis endpoint.
function resolveGridJog(b, stubs, lines) {
  if (!b.rim || !b.context) return;
  let match;
  const dist = p => Math.hypot(p[0] - b.x, p[1] - b.y);
  for (const stub of stubs) {
    if (b.context !== stub.context) continue;
    const [near, far] = dist(stub.p1) < dist(stub.p2) ? [stub.p1, stub.p2] : [stub.p2, stub.p1];
    if (Math.abs(dist(near) - b.rim) > 1 ||
        Math.abs((far[0]-near[0])*b.rim/stub.len - (near[0]-b.x)) > 1 ||
        Math.abs((far[1]-near[1])*b.rim/stub.len - (near[1]-b.y)) > 1) continue;
    // null means a jog exists but has no unique continuation. Do not use
    // the displaced centre as a fallback in this case.
    if (match !== undefined) return null;
    match = null;
    for (const ln of lines) {
      if (ln.context !== b.context || ln.len < 2 * b.rim) continue;
      if (Math.min(Math.hypot(ln.x1-far[0], ln.y1-far[1]), Math.hypot(ln.x2-far[0], ln.y2-far[1])) > 1) continue;
      if (match && (match.orientation !== ln.orientation || match.coord !== ln.coord)) return null;
      match = ln;
    }
  }
  return match;
}

export function extractFrameGridSystem(frameRecords, options = {}) {
  const bubbles = [];
  const axisLines = [];
  const stubs = [];
  const circles = [];
  const shortTexts = [];
  const nestedLabels = new Map();
  const tierCounts = { insertAttr: 0, circleText: 0, axisLineText: 0 };

  for (const rec of frameRecords) {
    const t = rec.t || rec.type;
    const layer = String(rec.l || rec.layer || '0');
    const isAxisLayer = AXIS_LAYER_REGEX.test(layer);

    if (t === 'LINE' && Array.isArray(rec.p1) && Array.isArray(rec.p2)) {
      const dx = rec.p2[0] - rec.p1[0];
      const dy = rec.p2[1] - rec.p1[1];
      const len = Math.hypot(dx, dy);
      if (isAxisLayer && len >= 20 && len <= 1500 && Math.abs(Math.abs(dx)-Math.abs(dy)) <= 1)
        stubs.push({p1:rec.p1, p2:rec.p2, len, context:gridContext(rec)});
      if (len >= 200 && (isAxisLayer || len >= 1500)) {
        const horiz = Math.abs(dy) <= Math.max(25, len * 0.01);
        const vert = Math.abs(dx) <= Math.max(25, len * 0.01);
        if (horiz || vert) {
          axisLines.push({
            layer,
            isAxisLayer,
            context: isAxisLayer ? gridContext(rec) : null,
            orientation: horiz ? 'horizontal' : 'vertical',
            x1: rec.p1[0],
            y1: rec.p1[1],
            x2: rec.p2[0],
            y2: rec.p2[1],
            coord: horiz ? (rec.p1[1] + rec.p2[1]) * 0.5 : (rec.p1[0] + rec.p2[0]) * 0.5,
            len
          });
        }
      }
    }

    // Tier 1: Attributed INSERT bubbles (e.g. TArch _AXISO)
    if (t === 'INSERT' && Array.isArray(rec.p) && Array.isArray(rec.a) && rec.a.length > 0) {
      const blockName = String(rec.b || '');
      if (isAxisLayer || AXIS_BLOCK_REGEX.test(blockName)) {
        for (const attr of rec.a) {
          const name = normalizeGridLabel(attr?.val ?? attr?.value ?? '', true);
          if (!name) continue;
          const radius = Math.max(250, Math.abs(rec.s?.[0] ?? 800) * 0.6);
          bubbles.push({
            name,
            x: rec.p[0],
            y: rec.p[1],
            radius,
            rim: /^_AXISO$/i.test(blockName) ? Math.abs(rec.s?.[0]) / 2 : null,
            context: gridContext(rec),
            source: 'insert_attr',
            layer,
            orientation: null
          });
          tierCounts.insertAttr++;
          break;
        }
      }
    }

    // Collect CIRCLEs and short grid TEXTs for Tier 2 & Tier 3
    if (t === 'CIRCLE' && Array.isArray(rec.p) && Number.isFinite(rec.r) && rec.r >= 100 && rec.r <= 1500) {
      if (isAxisLayer || /dim|标注|符号|0/i.test(layer)) {
        const insertKey = isAxisLayer && rec.fb && AXIS_BLOCK_REGEX.test(rec.fb) ? gridContext(rec) : null;
        circles.push({ x: rec.p[0], y: rec.p[1], r: rec.r, layer, isAxisLayer, insertKey });
      }
    }
    // Never let a detached ATTRIB participate in the loose text-only fallback.
    if (t === 'ATTRIB' && isAxisLayer && rec.visible !== false && Array.isArray(rec.p)) {
      const key = rec.fb && gridContext(rec);
      const name = normalizeGridLabel(rec.v, true);
      if (key && name) {
        if (!nestedLabels.has(key)) nestedLabels.set(key, []);
        nestedLabels.get(key).push({ name, x: rec.p[0], y: rec.p[1] });
      }
    }
    if ((t === 'TEXT' || t === 'MTEXT') && Array.isArray(rec.p) && Number.isFinite(rec.p[0]) && Number.isFinite(rec.p[1])) {
      const name = normalizeGridLabel(rec.v ?? rec.text ?? '', isAxisLayer);
      if (name) {
        shortTexts.push({ name, x: rec.p[0], y: rec.p[1], layer, isAxisLayer });
      }
    }
  }

  // Tier 2: CIRCLE + enclosed grid TEXT (PKPM/YJK/AutoCAD convention).
  // Mixed drawings can use attributed blocks on one axis and exploded
  // circle/text on the other. In that case require dedicated axis layers.
  const usedTexts = new Set();
  const mixed = tierCounts.insertAttr >= 4;
  if (!mixed || circles.some(c=>c.isAxisLayer)) {
    const attributed = new Set(bubbles.map(b=>b.name));
    for (const c of circles) {
      if (mixed && !c.isAxisLayer) continue;
      // Skip if already captured by Tier 1 INSERT at same center
      if (bubbles.some(b => Math.hypot(b.x - c.x, b.y - c.y) <= Math.max(c.r, 300))) continue;
      const labels = nestedLabels.get(c.insertKey);
      if (labels) {
        const inside = labels.filter(a => Math.hypot(a.x - c.x, a.y - c.y) <= c.r);
        if (inside.length > 1) continue;
        if (inside.length === 1) {
          bubbles.push({ name: inside[0].name, x: c.x, y: c.y, radius: c.r, source: 'circle_text',
            layer: c.layer, context: c.insertKey, rim: c.r, nested: true, orientation: null });
          tierCounts.circleText++;
          continue;
        }
      }
      let bestIdx = -1;
      let bestDist = Math.max(c.r * 1.4, 350);
      for (let i = 0; i < shortTexts.length; i++) {
        if (usedTexts.has(i)) continue;
        const st = shortTexts[i];
        const d = Math.hypot(st.x - c.x, st.y - c.y);
        if (mixed && (!st.isAxisLayer || d > c.r || attributed.has(st.name))) continue;
        if (d <= bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        usedTexts.add(bestIdx);
        bubbles.push({
          name: shortTexts[bestIdx].name,
          x: c.x,
          y: c.y,
          radius: c.r,
          source: 'circle_text',
          layer: c.layer,
          orientation: null
        });
        tierCounts.circleText++;
      }
    }
  }

  // Tier 3: Axis LINE endpoint + nearby grid TEXT (only when Tier 1 & 2 found few bubbles)
  if (bubbles.length < 4 && axisLines.some(l => l.isAxisLayer)) {
    const strictAxisLines = axisLines.filter(l => l.isAxisLayer);
    for (let i = 0; i < shortTexts.length; i++) {
      if (usedTexts.has(i)) continue;
      const st = shortTexts[i];
      let bestLine = null;
      let bestDist = 2000;
      for (const ln of strictAxisLines) {
        const d1 = Math.hypot(st.x - ln.x1, st.y - ln.y1);
        const d2 = Math.hypot(st.x - ln.x2, st.y - ln.y2);
        const d = Math.min(d1, d2);
        const perp = ln.orientation === 'horizontal' ? Math.abs(st.y - ln.coord) : Math.abs(st.x - ln.coord);
        if (d < bestDist && perp <= 600) {
          bestDist = d;
          bestLine = ln;
        }
      }
      if (bestLine) {
        usedTexts.add(i);
        bubbles.push({
          name: st.name,
          x: bestLine.orientation === 'vertical' ? bestLine.coord : st.x,
          y: bestLine.orientation === 'horizontal' ? bestLine.coord : st.y,
          radius: 400,
          source: 'axis_line_text',
          layer: bestLine.layer,
          orientation: bestLine.orientation
        });
        tierCounts.axisLineText++;
      }
    }
  }

  // Resolve orientation for each bubble:
  // A. Attached axis/leader LINE touching the bubble along X (horizontal) or Y (vertical).
  const leaderCandidates = axisLines.filter(l => l.isAxisLayer || /dim|标注/i.test(l.layer));
  for (const b of bubbles) {
    if (b.orientation) continue;
    const jog = resolveGridJog(b, stubs, leaderCandidates);
    if (jog === null) {
      b.unresolvedJog = true;
      continue;
    }
    if (jog) {
      b.orientation = jog.orientation;
      b[jog.orientation === 'horizontal' ? 'y' : 'x'] = jog.coord;
      continue;
    }
    const reach = Math.max(1800, b.radius * 3.5);
    let bestLine = null;
    let bestDist = reach;
    for (const ln of leaderCandidates) {
      if (b.nested && b.context !== ln.context) continue;
      const d1 = Math.hypot(b.x - ln.x1, b.y - ln.y1);
      const d2 = Math.hypot(b.x - ln.x2, b.y - ln.y2);
      const dEnd = Math.min(d1, d2);
      if (dEnd > bestDist) continue;
      const perp = ln.orientation === 'horizontal' ? Math.abs(b.y - ln.coord) : Math.abs(b.x - ln.coord);
      if (perp <= 65) {
        bestDist = dEnd;
        bestLine = ln;
      }
    }
    if (bestLine && (!mixed || b.source!=='circle_text' || bestLine.isAxisLayer)) b.orientation = bestLine.orientation;
  }
  // Do not turn a detail reference into a grid merely by its label.
  for (let i=bubbles.length-1;i>=0;i--) {
    const b=bubbles[i];
    if (b.unresolvedJog || ((mixed || b.nested) && b.source==='circle_text' && !b.orientation)) {
      bubbles.splice(i,1);
      if (b.source === 'insert_attr') tierCounts.insertAttr--;
      else tierCounts.circleText--;
    }
  }

  // B. Opposite-side same-label pairing proof (same X -> vertical; same Y -> horizontal).
  const byName = new Map();
  for (const b of bubbles) {
    if (!byName.has(b.name)) byName.set(b.name, []);
    byName.get(b.name).push(b);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i], b = group[j];
        const dx = Math.abs(a.x - b.x);
        const dy = Math.abs(a.y - b.y);
        if (dx <= 80 && dy >= 2500) {
          if (!a.orientation) a.orientation = 'vertical';
          if (!b.orientation) b.orientation = 'vertical';
        } else if (dy <= 80 && dx >= 2500) {
          if (!a.orientation) a.orientation = 'horizontal';
          if (!b.orientation) b.orientation = 'horizontal';
        }
      }
    }
  }

  // C. Naming convention bias fallback for single-sided bubbles.
  for (const b of bubbles) {
    if (!b.orientation) {
      b.orientation = classifyGridAxis(b.name);
    }
  }

  // Consolidate coordinates per grid name (dominant cluster median within 150 CAD units).
  // Preserve alternate clusters (e.g., when a sheet contains both a main plan and a smaller rooftop/inset sub-plan)
  // and break equal-count ties toward the frame's main bubble-cloud median so main plan grids always win!
  const mainMedianX = median(bubbles.map(b => b.x)) ?? 0;
  const mainMedianY = median(bubbles.map(b => b.y)) ?? 0;
  const consolidate = (items, coordFn, refCoord) => {
    const grouped = new Map();
    for (const it of items) {
      if (!grouped.has(it.name)) grouped.set(it.name, []);
      grouped.get(it.name).push({ coord: coordFn(it), x: it.x, y: it.y });
    }
    const result = {};
    for (const [name, pts] of grouped.entries()) {
      pts.sort((a, b) => a.coord - b.coord);
      const clusters = [];
      let cur = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        if (pts[i].coord - cur[0].coord <= 150) {
          cur.push(pts[i]);
        } else {
          clusters.push(cur);
          cur = [pts[i]];
        }
      }
      clusters.push(cur);
      const scored = clusters.map(cl => {
        const med = median(cl.map(p => p.coord));
        const spread = cl[cl.length - 1].coord - cl[0].coord;
        // Distance of cluster bubbles from the main bubble cloud center
        const avgDist = cl.reduce((s, p) => s + Math.hypot(p.x - mainMedianX, p.y - mainMedianY), 0) / cl.length;
        return { coord: round2(med), count: cl.length, spreadMm: round2(spread), avgDist, coordDist: Math.abs(med - refCoord) };
      });
      // Prefer larger bubble count; on tie (e.g. main plan 2 bubbles vs inset sub-plan 2 bubbles), prefer main bubble cloud!
      scored.sort((a, b) => (b.count - a.count) || (a.avgDist - b.avgDist));
      const best = scored[0];
      result[name] = {
        coord: best.coord,
        count: best.count,
        spreadMm: best.spreadMm,
        ...(scored.length > 1 ? { alternateCoords: scored.slice(1).map(s => s.coord) } : {})
      };
    }
    return result;
  };

  const vertical = consolidate(bubbles.filter(b => b.orientation === 'vertical'), b => b.x, mainMedianX);
  const horizontal = consolidate(bubbles.filter(b => b.orientation === 'horizontal'), b => b.y, mainMedianY);

  return {
    vertical,
    horizontal,
    verticalCount: Object.keys(vertical).length,
    horizontalCount: Object.keys(horizontal).length,
    bubbleCount: bubbles.length,
    tierCounts
  };
}

function gridNamePreferenceScore(name, axis) {
  // Prefer canonical primary grid labels like "1" (vertical) or "A" (horizontal) over fraction/secondary grids.
  if (axis === 'vertical') {
    if (/^[1-9]\d?$/.test(name)) return 1000 - Number(name);
    return 100;
  }
  if (/^[A-Z]$/.test(name)) return 1000 - (name.charCodeAt(0) - 65);
  return 100;
}

export function registerMultiStoryOrigins(frames, options = {}) {
  const scale = Number.isFinite(options.scaleMmPerUnit) && options.scaleMmPerUnit > 0 ? options.scaleMmPerUnit : 1;
  const cropMarginMm = Number.isFinite(options.cropMarginMm) ? options.cropMarginMm : 3000;
  const referenceGrids = options.referenceGrids || null;

  // Ensure every frame has an extracted gridSystem.
  const working = frames.map(f => ({
    ...f,
    gridSystem: f.gridSystem || extractFrameGridSystem(f.records || [])
  }));

  const globalV = new Map(); // gridName -> relative coord in CAD units (or mm / scale)
  const globalH = new Map();
  let originGridX = options.originGridX ? String(options.originGridX).toUpperCase() : null;
  let originGridY = options.originGridY ? String(options.originGridY).toUpperCase() : null;

  if (referenceGrids && (referenceGrids.vertical || referenceGrids.horizontal)) {
    for (const [k, vMm] of Object.entries(referenceGrids.vertical || {})) {
      if (Number.isFinite(vMm)) globalV.set(k.toUpperCase(), vMm / scale);
    }
    for (const [k, vMm] of Object.entries(referenceGrids.horizontal || {})) {
      if (Number.isFinite(vMm)) globalH.set(k.toUpperCase(), vMm / scale);
    }
  } else {
    // Auto-select canonical originGridX and originGridY maximizing frame coverage.
    const vCounts = new Map();
    const hCounts = new Map();
    for (const f of working) {
      for (const k of Object.keys(f.gridSystem.vertical)) vCounts.set(k, (vCounts.get(k) || 0) + 1);
      for (const k of Object.keys(f.gridSystem.horizontal)) hCounts.set(k, (hCounts.get(k) || 0) + 1);
    }
    if (!originGridX && vCounts.size > 0) {
      const maxVC = Math.max(...vCounts.values());
      const minMajorityV = Math.max(1, Math.min(maxVC, Math.ceil(working.length * 0.6)));
      const topV = [...vCounts.entries()]
        .filter(([, c]) => c >= minMajorityV)
        .sort((a, b) => (gridNamePreferenceScore(b[0], 'vertical') - gridNamePreferenceScore(a[0], 'vertical')) || (b[1] - a[1]));
      originGridX = topV[0][0];
    }
    if (!originGridY && hCounts.size > 0) {
      const maxHC = Math.max(...hCounts.values());
      const minMajorityH = Math.max(1, Math.min(maxHC, Math.ceil(working.length * 0.6)));
      const topH = [...hCounts.entries()]
        .filter(([, c]) => c >= minMajorityH)
        .sort((a, b) => (gridNamePreferenceScore(b[0], 'horizontal') - gridNamePreferenceScore(a[0], 'horizontal')) || (b[1] - a[1]));
      originGridY = topH[0][0];
    }
    if (originGridX) globalV.set(originGridX, 0);
    if (originGridY) globalH.set(originGridY, 0);
  }

  const registered = new Map(); // frameId -> { ox, oy, method, matchedV, matchedH }

  // Pass 1: Direct registration against originGridX + originGridY (or explicit referenceGrids)
  const seedVOffsets = new Map(); // name -> [relCoord...]
  const seedHOffsets = new Map();

  for (const f of working) {
    const gv = f.gridSystem.vertical;
    const gh = f.gridSystem.horizontal;

    if (referenceGrids) {
      const oxCands = [];
      const oyCands = [];
      const matchedV = [];
      const matchedH = [];
      for (const [name, info] of Object.entries(gv)) {
        if (globalV.has(name)) {
          oxCands.push(info.coord - globalV.get(name));
          matchedV.push(name);
        }
      }
      for (const [name, info] of Object.entries(gh)) {
        if (globalH.has(name)) {
          oyCands.push(info.coord - globalH.get(name));
          matchedH.push(name);
        }
      }
      if (oxCands.length > 0 && oyCands.length > 0) {
        registered.set(f.frameId, {
          ox: median(oxCands),
          oy: median(oyCands),
          method: 'reference_grids',
          matchedV,
          matchedH
        });
      }
    } else if (originGridX && originGridY && gv[originGridX] && gh[originGridY]) {
      const ox = gv[originGridX].coord;
      const oy = gh[originGridY].coord;
      registered.set(f.frameId, {
        ox,
        oy,
        method: 'direct_origin_grids',
        matchedV: [originGridX],
        matchedH: [originGridY]
      });
      for (const [name, info] of Object.entries(gv)) {
        if (!seedVOffsets.has(name)) seedVOffsets.set(name, []);
        seedVOffsets.get(name).push(info.coord - ox);
      }
      for (const [name, info] of Object.entries(gh)) {
        if (!seedHOffsets.has(name)) seedHOffsets.set(name, []);
        seedHOffsets.get(name).push(info.coord - oy);
      }
    }
  }

  // Build global consensus grid dictionary from anchor frames
  for (const [name, vals] of seedVOffsets.entries()) {
    if (!globalV.has(name)) globalV.set(name, median(vals));
  }
  for (const [name, vals] of seedHOffsets.entries()) {
    if (!globalH.has(name)) globalH.set(name, median(vals));
  }

  // Pass 2: Iterative shared-grid chaining for partial frames (e.g. rooftop/terrace/basement missing Grid 1 or A)
  let progress = true;
  while (progress) {
    progress = false;
    for (const f of working) {
      if (registered.has(f.frameId)) continue;
      const gv = f.gridSystem.vertical;
      const gh = f.gridSystem.horizontal;
      const oxCands = [];
      const oyCands = [];
      const matchedV = [];
      const matchedH = [];
      for (const [name, info] of Object.entries(gv)) {
        if (globalV.has(name)) {
          oxCands.push(info.coord - globalV.get(name));
          matchedV.push(name);
        }
      }
      for (const [name, info] of Object.entries(gh)) {
        if (globalH.has(name)) {
          oyCands.push(info.coord - globalH.get(name));
          matchedH.push(name);
        }
      }
      if (oxCands.length > 0 && oyCands.length > 0) {
        const ox = median(oxCands);
        const oy = median(oyCands);
        registered.set(f.frameId, {
          ox,
          oy,
          method: 'shared_grid_chain',
          matchedV,
          matchedH
        });
        // Enrich global grid table with any additional grids from this frame
        if (oxCands.length >= 2) {
          for (const [name, info] of Object.entries(gv)) {
            if (!globalV.has(name)) globalV.set(name, info.coord - ox);
          }
        }
        if (oyCands.length >= 2) {
          for (const [name, info] of Object.entries(gh)) {
            if (!globalH.has(name)) globalH.set(name, info.coord - oy);
          }
        }
        progress = true;
      }
    }
  }

  // Pass 3: Compute residuals & refine anchor frames against full global consensus, plus assemble output.
  const calibratedFrames = working.map(f => {
    const reg = registered.get(f.frameId);
    if (!reg) {
      return {
        ...f,
        calibration: null,
        cropBounds: null,
        registration: {
          calibrated: false,
          method: 'uncalibrated',
          matchedVerticalGrids: [],
          matchedHorizontalGrids: [],
          residualMaxMm: null,
          confidence: 'low'
        }
      };
    }

    // Check residual error across ALL shared grids in this frame (checking alternateCoords when a sheet also holds an inset sub-plan)
    const vResiduals = [];
    const hResiduals = [];
    const allMatchedV = [];
    const allMatchedH = [];
    const bestGridErr = (info, originCoord, expectedRel) => {
      const cands = [info.coord, ...(info.alternateCoords || [])];
      return Math.min(...cands.map(c => Math.abs((c - originCoord) - expectedRel) * scale));
    };
    for (const [name, info] of Object.entries(f.gridSystem.vertical)) {
      if (globalV.has(name)) {
        vResiduals.push(bestGridErr(info, reg.ox, globalV.get(name)));
        allMatchedV.push(name);
      }
    }
    for (const [name, info] of Object.entries(f.gridSystem.horizontal)) {
      if (globalH.has(name)) {
        hResiduals.push(bestGridErr(info, reg.oy, globalH.get(name)));
        allMatchedH.push(name);
      }
    }
    const allRes = [...vResiduals, ...hResiduals];
    const residualMaxMm = allRes.length > 0 ? round2(Math.max(...allRes)) : 0;
    const confidence = allMatchedV.length >= 2 && allMatchedH.length >= 2 && residualMaxMm <= 10
      ? 'high'
      : (allMatchedV.length >= 1 && allMatchedH.length >= 1 && residualMaxMm <= 50 ? 'medium' : 'low');

    const ox = round2(reg.ox);
    const oy = round2(reg.oy);
    const calibration = {
      origin: { x: ox, y: oy },
      scaleMmPerUnit: scale,
      rotationDegrees: 0,
      offsetMm: { x: 0, y: 0 }
    };
    const b = f.cadBounds;
    const cropBounds = {
      min: {
        xMm: round2((b.minX - ox) * scale - cropMarginMm),
        yMm: round2((b.minY - oy) * scale - cropMarginMm)
      },
      max: {
        xMm: round2((b.maxX - ox) * scale + cropMarginMm),
        yMm: round2((b.maxY - oy) * scale + cropMarginMm)
      }
    };

    return {
      ...f,
      calibration,
      cropBounds,
      registration: {
        calibrated: true,
        method: reg.method,
        matchedVerticalGrids: allMatchedV.sort(),
        matchedHorizontalGrids: allMatchedH.sort(),
        residualMaxMm,
        confidence
      }
    };
  });

  const globalGridTable = {
    originGridX,
    originGridY,
    verticalMm: Object.fromEntries([...globalV.entries()].sort((a, b) => a[1] - b[1]).map(([k, v]) => [k, round2(v * scale)])),
    horizontalMm: Object.fromEntries([...globalH.entries()].sort((a, b) => a[1] - b[1]).map(([k, v]) => [k, round2(v * scale)]))
  };

  return {
    globalGridTable,
    calibratedCount: calibratedFrames.filter(f => f.registration.calibrated).length,
    uncalibratedCount: calibratedFrames.filter(f => !f.registration.calibrated).length,
    frames: calibratedFrames
  };
}

function normalizeFloorScheduleAliases(floorKey) {
  const upper = String(floorKey || '').toUpperCase().trim();
  const aliases = new Set([upper]);
  let m = /^B(\d+)$/.exec(upper);
  if (m) {
    aliases.add(`-${m[1]}`);
    aliases.add(`负${m[1]}`);
    aliases.add(`地下${m[1]}层`);
    aliases.add(`B${m[1]}F`);
  }
  m = /^(\d+)F$/.exec(upper);
  if (m) {
    aliases.add(m[1]);
    aliases.add(`${m[1]}层`);
    if (m[1] === '1') {
      aliases.add('首层');
      aliases.add('一层');
    }
  }
  if (upper === 'RF' || upper === 'ROOF_MR') {
    aliases.add('RF');
    aliases.add('ROOF');
    aliases.add('屋面');
    aliases.add('屋顶');
    aliases.add('屋顶层');
    aliases.add('屋面层');
  }
  return aliases;
}

export function reconcileFloorBom(floorTopology, semanticReport, floorKey, options = {}) {
  const aliases = normalizeFloorScheduleAliases(floorKey);
  const expectedByCode = new Map();
  let hasPerFloorSchedule = false;

  const inventory = semanticReport?.openings?.inventory || [];
  for (const item of inventory) {
    if (!item?.code || !item.perFloorQty || typeof item.perFloorQty !== 'object') continue;
    for (const [k, qty] of Object.entries(item.perFloorQty)) {
      if (!Number.isFinite(qty) || qty <= 0) continue;
      const normK = String(k).toUpperCase().trim();
      if (aliases.has(normK)) {
        hasPerFloorSchedule = true;
        expectedByCode.set(item.code.toUpperCase(), (expectedByCode.get(item.code.toUpperCase()) || 0) + qty);
      }
    }
  }

  // Tally solved openings from exact solver summary (never affected by componentTableRows truncation),
  // falling back to componentTableRows or emitted operations for partial mock objects.
  const actualByCode = new Map();
  let untaggedPlanOpenings = 0;
  let planSolvedTotal = 0;

  if (floorTopology?.summary?.boundOpeningCountsByCode && typeof floorTopology.summary.boundOpeningCountsByCode === 'object') {
    for (const [code, cnt] of Object.entries(floorTopology.summary.boundOpeningCountsByCode)) {
      if (Number.isFinite(cnt) && cnt > 0) {
        actualByCode.set(code.toUpperCase().trim(), cnt);
        planSolvedTotal += cnt;
      }
    }
    untaggedPlanOpenings = floorTopology.summary.untaggedBoundOpeningCount || 0;
    planSolvedTotal += untaggedPlanOpenings;
  } else {
    const rows = floorTopology?.componentTableRows || [];
    const openingRows = rows.filter(r => r.category === 'OST_Doors' || r.category === 'OST_Windows' || r.category === 'Door' || r.category === 'Window');
    if (openingRows.length > 0) {
      for (const r of openingRows) {
        planSolvedTotal++;
        const code = r.tagCode ? String(r.tagCode).toUpperCase().trim() : null;
        if (code) actualByCode.set(code, (actualByCode.get(code) || 0) + 1);
        else untaggedPlanOpenings++;
      }
    } else {
      for (const op of (floorTopology?.operations || [])) {
        if (op.operationType === 'create_family_instance' && op.hostElementId) {
          planSolvedTotal++;
          const rawMark = op.mark ? String(op.mark).toUpperCase().replace(/-[DW]$/, '') : null;
          if (rawMark) actualByCode.set(rawMark, (actualByCode.get(rawMark) || 0) + 1);
          else untaggedPlanOpenings++;
        }
      }
    }
  }

  const allCodes = new Set([...expectedByCode.keys(), ...actualByCode.keys()]);
  const matched = [];
  const missingInPlan = [];
  const extraInPlan = [];
  let scheduleExpectedTotal = 0;
  let matchedQtyTotal = 0;
  let placedMatchedQtyTotal = 0;
  const placedByCode = floorTopology?.summary?.placedOpeningCountsByCode;

  for (const code of [...allCodes].sort()) {
    const exp = expectedByCode.get(code) || 0;
    const act = actualByCode.get(code) || 0;
    scheduleExpectedTotal += exp;
    matchedQtyTotal += Math.min(exp, act);
    if (placedByCode) placedMatchedQtyTotal += Math.min(exp, placedByCode[code] ?? 0);
    if (exp === act && exp > 0) {
      matched.push({ code, category: classifyOpeningCode(code).category, expected: exp, actual: act });
    } else if (act < exp) {
      missingInPlan.push({ code, category: classifyOpeningCode(code).category, expected: exp, actual: act, delta: exp - act });
    } else if (act > exp) {
      extraInPlan.push({ code, category: classifyOpeningCode(code).category, expected: exp, actual: act, delta: act - exp });
    }
  }

  const emittedRoomCount = (floorTopology?.operations || []).filter(op => op.operationType === 'create_room').length;
  const expectedRoomLabelCount = Number.isFinite(options.expectedRoomLabelCount) ? options.expectedRoomLabelCount : emittedRoomCount;

  return {
    floorKey,
    hasPerFloorSchedule,
    scheduleExpectedTotal,
    planSolvedTotal,
    untaggedPlanOpenings,
    coverageRatio: scheduleExpectedTotal > 0 ? round2(matchedQtyTotal / scheduleExpectedTotal) : null,
    ...(placedByCode && { placedMatchedQtyTotal }),
    matched,
    missingInPlan,
    extraInPlan,
    rooms: {
      cadRoomLabelCount: expectedRoomLabelCount,
      emittedRoomCount,
      roomPlacementIssueCount: floorTopology?.summary?.roomPlacementIssueCount ?? 0
    }
  };
}

function collectAliasRefs(op) {
  const refs = new Set(op.dependencies ?? []);
  const scan = val => {
    if (typeof val === 'string' && val.startsWith('@') && val.length > 1) {
      refs.add(val.slice(1));
    } else if (Array.isArray(val)) {
      for (const item of val) scan(item);
    } else if (val && typeof val === 'object') {
      for (const v of Object.values(val)) scan(v);
    }
  };
  for (const [k, v] of Object.entries(op)) {
    if (k === 'id' || k === 'operationType' || k === 'dependencies') continue;
    scan(v);
  }
  return [...refs];
}

export function splitFloorOperationsIntoBatches(operations, floorKey, maxOpsPerBatch = 900) {
  if (!Array.isArray(operations) || operations.length === 0) return [];
  // Build connected components via @id references so dependent ops stay in the same plan batch
  // whenever the component fits within revit.plan.create's per-plan limit (<= 1000 ops).
  const idToIndex = new Map();
  operations.forEach((op, idx) => {
    if (typeof op.id === 'string' && op.id) idToIndex.set(op.id, idx);
  });
  const parent = operations.map((_, i) => i);
  const find = i => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  operations.forEach((op, idx) => {
    for (const ref of collectAliasRefs(op)) {
      const targetIdx = idToIndex.get(ref);
      if (targetIdx !== undefined) union(idx, targetIdx);
    }
  });

  const compMap = new Map();
  operations.forEach((op, idx) => {
    const root = find(idx);
    if (!compMap.has(root)) compMap.set(root, []);
    compMap.get(root).push(idx);
  });
  // Preserve original topological order of components by their earliest operation index
  const components = [...compMap.values()].sort((a, b) => a[0] - b[0]);

  const rawBatches = [];
  let currentIndices = [];
  const flush = () => {
    if (currentIndices.length === 0) return;
    currentIndices.sort((a, b) => a - b);
    rawBatches.push(currentIndices.map(i => operations[i]));
    currentIndices = [];
  };

  for (const comp of components) {
    if (comp.length > maxOpsPerBatch) {
      flush();
      // Oversized single connected component: chunk cleanly in topological order and flag cross-batch refs
      for (let start = 0; start < comp.length; start += maxOpsPerBatch) {
        const slice = comp.slice(start, start + maxOpsPerBatch).sort((a, b) => a - b);
        rawBatches.push(slice.map(i => operations[i]));
      }
      continue;
    }
    if (currentIndices.length + comp.length > maxOpsPerBatch) {
      flush();
    }
    currentIndices.push(...comp);
  }
  flush();

  return rawBatches.map((batchOps, idx) => {
    const defined = new Set();
    const externalRefs = new Set();
    for (const op of batchOps) {
      for (const ref of collectAliasRefs(op)) {
        if (!defined.has(ref)) externalRefs.add(ref);
      }
      if (typeof op.id === 'string' && op.id) defined.add(op.id);
    }
    const opTypeCounts = {};
    for (const op of batchOps) opTypeCounts[op.operationType] = (opTypeCounts[op.operationType] || 0) + 1;
    return {
      stage: `batch_${idx + 1}`,
      summary: `${floorKey} Plan Batch ${idx + 1}/${rawBatches.length} (${batchOps.length} ops)`,
      operationCount: batchOps.length,
      selfContained: externalRefs.size === 0,
      ...(externalRefs.size > 0 ? { unresolvedCrossBatchRefs: [...externalRefs].slice(0, 50), unresolvedCrossBatchRefCount: externalRefs.size } : {}),
      operationTypes: opTypeCounts,
      operations: batchOps
    };
  });
}

async function loadAllPrimitives(input) {
  if (Array.isArray(input.primitives)) {
    return { records: input.primitives, sources: [{ label: 'inline', count: input.primitives.length }] };
  }
  const paths = [];
  if (typeof input.geometryJsonlPath === 'string' && input.geometryJsonlPath.trim()) {
    paths.push({ label: 'primary', path: input.geometryJsonlPath.trim() });
  }
  if (Array.isArray(input.geometryJsonlPaths)) {
    for (let i = 0; i < input.geometryJsonlPaths.length; i++) {
      const entry = input.geometryJsonlPaths[i];
      if (typeof entry === 'string' && entry.trim()) paths.push({ label: `src_${i + 1}`, path: entry.trim() });
      else if (entry && typeof entry.path === 'string' && entry.path.trim()) paths.push({ label: entry.label || `src_${i + 1}`, path: entry.path.trim() });
    }
  }
  if (paths.length === 0) {
    throw new Error('orchestrateMultiStoryCad requires geometryJsonlPath, geometryJsonlPaths, or inline primitives.');
  }
  const records = [];
  const sources = [];
  for (const src of paths) {
    const raw = await readCadText(src.path, '.jsonl');
    let count = 0;
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const rec = JSON.parse(t);
        if (rec && typeof rec === 'object') {
          records.push(rec);
          count++;
        }
      } catch { /* skip malformed line */ }
    }
    sources.push({ label: src.label, path: src.path, count });
  }
  return { records, sources };
}

export async function orchestrateMultiStoryCad(input = {}) {
  const { records, sources } = await loadAllPrimitives(input);

  // 1. Semantic extraction across plan files + optional schedule/notes/elevation files
  const semanticPaths = [];
  for (const s of sources) {
    if (s.path) semanticPaths.push({ label: s.label, path: s.path });
  }
  if (Array.isArray(input.scheduleJsonlPaths)) {
    for (let i = 0; i < input.scheduleJsonlPaths.length; i++) {
      const entry = input.scheduleJsonlPaths[i];
      if (typeof entry === 'string' && entry.trim()) semanticPaths.push({ label: `schedule_${i + 1}`, path: entry.trim() });
      else if (entry && typeof entry.path === 'string' && entry.path.trim()) semanticPaths.push({ label: entry.label || `schedule_${i + 1}`, path: entry.path.trim() });
    }
  }
  const semanticReport = (input.semanticReport && typeof input.semanticReport === 'object')
    ? input.semanticReport
    : (semanticPaths.length > 0
        ? await extractCadSemantics({ geometryJsonlPaths: semanticPaths })
        : await extractCadSemantics({ primitives: records }));

  // Build default openingSillMap from extracted opening schedule
  const autoSillMap = {};
  for (const item of (semanticReport.openings?.inventory || [])) {
    if (item.code && Number.isFinite(item.sillHeightMm)) {
      autoSillMap[item.code] = item.sillHeightMm;
    }
  }

  // 2. Detect multi-story drawing frames & auto-register shared grid origins
  const detectedFrames = detectDrawingFrames(records, {
    discipline: input.discipline || 'arch',
    includeDetails: input.includeDetails === true,
    defaultFloorKey: input.defaultFloorKey,
    minRecordsPerFrame: input.minRecordsPerFrame
  });
  const registrationResult = registerMultiStoryOrigins(detectedFrames, {
    scaleMmPerUnit: input.scaleMmPerUnit ?? 1,
    originGridX: input.originGridX,
    originGridY: input.originGridY,
    referenceGrids: input.referenceGrids,
    cropMarginMm: input.cropMarginMm ?? 3000
  });

  const floorsFilter = Array.isArray(input.floorsFilter) && input.floorsFilter.length > 0
    ? new Set(input.floorsFilter.map(k => String(k).toUpperCase().trim()))
    : null;
  const selectedFrames = floorsFilter
    ? registrationResult.frames.filter(f => floorsFilter.has(f.floorKey.toUpperCase()))
    : registrationResult.frames;

  const solverDefaults = (input.solverDefaults && typeof input.solverDefaults === 'object') ? input.solverDefaults : {};
  const floorConfigs = (input.floorConfigs && typeof input.floorConfigs === 'object') ? input.floorConfigs : {};

  // Build unified archLevels table from explicit input.archLevels or floorConfigs metadata
  const derivedArchLevels = [];
  const seenLevelKeys = new Set();
  if (Array.isArray(input.archLevels)) {
    for (const lv of input.archLevels) {
      if (!lv || !lv.floorKey) continue;
      const fk = String(lv.floorKey).toUpperCase().trim();
      seenLevelKeys.add(fk);
      derivedArchLevels.push({ ...lv, floorKey: fk });
    }
  }
  for (const [rawKey, cfg] of Object.entries(floorConfigs)) {
    const fk = String(rawKey).toUpperCase().trim();
    if (seenLevelKeys.has(fk) || !cfg || typeof cfg !== 'object') continue;
    if (Number.isFinite(cfg.levelElevationMm)) {
      seenLevelKeys.add(fk);
      derivedArchLevels.push({
        floorKey: fk,
        levelId: cfg.levelId ?? null,
        topLevelId: cfg.topLevelId ?? null,
        elevationMm: cfg.levelElevationMm
      });
    }
  }
  derivedArchLevels.sort((a, b) => (a.elevationMm ?? 0) - (b.elevationMm ?? 0));

  // 2b. Optional Cross-Discipline Structural CAD Alignment & Beam/Column/Slab Fusion
  const hasStructInput = Boolean(
    (typeof input.structJsonlPath === 'string' && input.structJsonlPath.trim()) ||
    (Array.isArray(input.structJsonlPaths) && input.structJsonlPaths.length > 0) ||
    (Array.isArray(input.structPrimitives) && input.structPrimitives.length > 0)
  );
  let structuralReport = null;
  if (hasStructInput) {
    structuralReport = await alignAndSolveStructuralCad({
      structJsonlPath: input.structJsonlPath,
      structJsonlPaths: input.structJsonlPaths,
      primitives: input.structPrimitives,
      referenceGrids: registrationResult.globalGridTable,
      archLevels: derivedArchLevels,
      extractFrameGridSystem,
      beamSymbolMap: input.beamSymbolMap ?? solverDefaults.beamSymbolMap,
      defaultBeamSymbolId: input.defaultBeamSymbolId ?? solverDefaults.beamSymbolId ?? null,
      columnSymbolMap: input.columnSymbolMap ?? solverDefaults.columnSymbolMap,
      defaultColumnSymbolId: input.defaultColumnSymbolId ?? solverDefaults.columnSymbolId ?? null,
      beamTopOffsetMm: input.beamTopOffsetMm,
      emitStructuralColumns: input.emitStructuralColumns === true,
      includeStairStruct: input.includeStairStruct === true,
      includeFoundation: input.includeFoundation === true
    });
  }

  // 2c. Optional Stair Detail CAD Extraction & Alignment
  const hasStairInput = Boolean(
    (typeof input.stairJsonlPath === 'string' && input.stairJsonlPath.trim()) ||
    (Array.isArray(input.stairJsonlPaths) && input.stairJsonlPaths.length > 0) ||
    (Array.isArray(input.stairPrimitives) && input.stairPrimitives.length > 0)
  );
  let stairReport = null;
  let stairBatches = [];
  if (hasStairInput) {
    stairReport = await solveStairDetails({
      stairJsonlPath: input.stairJsonlPath,
      stairJsonlPaths: input.stairJsonlPaths,
      primitives: input.stairPrimitives,
      referenceGrids: registrationResult.globalGridTable,
      archLevels: derivedArchLevels,
      extractFrameGridSystem,
      stairTypeId: input.stairTypeId ?? solverDefaults.stairTypeId ?? null,
      landingMode: input.stairLandingMode || 'sketched',
      geometryToleranceMm: input.stairGeometryToleranceMm ?? 20,
      hostToleranceMm: input.stairHostToleranceMm ?? 20,
      emitShaftOpenings: input.emitStairShaftOpenings !== false
    });
    if ((stairReport.operations || []).length > 0) {
      stairBatches = splitFloorOperationsIntoBatches(stairReport.operations, 'STAIRS', input.maxOpsPerBatch ?? 900);
    }
  }

  const hasSolverSpec = (Array.isArray(solverDefaults.wallThicknessRules) && solverDefaults.wallThicknessRules.length > 0) ||
    (Array.isArray(solverDefaults.columnLayers) && solverDefaults.columnLayers.length > 0) ||
    (Array.isArray(solverDefaults.beamLayers) && solverDefaults.beamLayers.length > 0) ||
    (Array.isArray(solverDefaults.railingLayers) && solverDefaults.railingLayers.length > 0) ||
    (Array.isArray(solverDefaults.floorLayers) && solverDefaults.floorLayers.length > 0) ||
    (Array.isArray(solverDefaults.roofLayers) && solverDefaults.roofLayers.length > 0) ||
    (Array.isArray(solverDefaults.curtainWallLayers) && solverDefaults.curtainWallLayers.length > 0) ||
    Object.keys(floorConfigs).length > 0;
  const shouldSolve = input.solveFloors !== false && hasSolverSpec;

  const floorResults = [];
  let totalEmittedOperations = 0;
  let totalScheduleExpectedOpenings = 0;
  let totalPlanSolvedOpenings = 0;

  for (const frame of selectedFrames) {
    const fkUpper = frame.floorKey.toUpperCase();
    const perFloorCfg = floorConfigs[frame.floorKey] || floorConfigs[fkUpper] || {};
    const effectiveCalibration = perFloorCfg.calibration || frame.calibration;
    const structFloorFusion = structuralReport?.floorFusions?.[fkUpper] || null;

    // Extract located room labels belonging to this floor frame via extractCadSemantics on frame records
    let frameRoomLabels = [];
    if (effectiveCalibration) {
      const frameSem = await extractCadSemantics({ primitives: frame.records });
      const ox = effectiveCalibration.origin?.x ?? 0;
      const oy = effectiveCalibration.origin?.y ?? 0;
      const sc = effectiveCalibration.scaleMmPerUnit ?? 1;
      const offX = effectiveCalibration.offsetMm?.x ?? 0;
      const offY = effectiveCalibration.offsetMm?.y ?? 0;
      // Extract located room labels directly from frame's semantic sampleLocations
      frameRoomLabels = (frameSem.rooms?.sampleLocations || [])
        .filter(r => Number.isFinite(r.x) && Number.isFinite(r.y))
        .map(r => ({
          name: r.name,
          xMm: round2((r.x - ox) * sc + offX),
          yMm: round2((r.y - oy) * sc + offY)
        }));
    }

    let solved = null;
    let bom = null;
    let combinedOps = [];
    let stagedBatches = [];
    let solveError = null;

    if (shouldSolve && effectiveCalibration) {
      const mergedInput = {
        ...solverDefaults,
        ...perFloorCfg,
        primitives: frame.records,
        calibration: effectiveCalibration,
        cropBounds: perFloorCfg.cropBounds || frame.cropBounds,
        openingSillMap: { ...autoSillMap, ...(solverDefaults.openingSillMap || {}), ...(perFloorCfg.openingSillMap || {}) },
        roomLabels: perFloorCfg.roomLabels ?? (input.autoPlaceRooms !== false ? frameRoomLabels : undefined),
        roomNumberPrefix: perFloorCfg.roomNumberPrefix || `${frame.floorKey}-`
      };
      try {
        solved = await solveCadTopology(mergedInput);
        bom = reconcileFloorBom(solved, semanticReport, frame.floorKey, {
          expectedRoomLabelCount: frameRoomLabels.length
        });
        combinedOps.push(...(solved.operations || []));
        totalScheduleExpectedOpenings += bom.scheduleExpectedTotal;
        totalPlanSolvedOpenings += bom.planSolvedTotal;
      } catch (err) {
        solveError = err.message;
      }
    }

    // Fuse aligned cross-discipline structural operations for this floor
    if (structFloorFusion && Array.isArray(structFloorFusion.operations) && structFloorFusion.operations.length > 0) {
      combinedOps.push(...structFloorFusion.operations);
    }

    if (combinedOps.length > 0) {
      stagedBatches = splitFloorOperationsIntoBatches(combinedOps, frame.floorKey, input.maxOpsPerBatch ?? 900);
      totalEmittedOperations += combinedOps.length;
    }

    floorResults.push({
      frameId: frame.frameId,
      floorKey: frame.floorKey,
      floors: frame.floors,
      sortOrder: frame.sortOrder,
      rawTitle: frame.rawTitle,
      discipline: frame.discipline,
      planKind: frame.planKind,
      recordCount: frame.records.length,
      cadBounds: frame.cadBounds,
      calibration: effectiveCalibration,
      cropBounds: frame.cropBounds,
      registration: frame.registration,
      gridSummary: {
        verticalCount: frame.gridSystem.verticalCount,
        horizontalCount: frame.gridSystem.horizontalCount,
        bubbleCount: frame.gridSystem.bubbleCount,
        tierCounts: frame.gridSystem.tierCounts
      },
      detectedRoomLabelCount: frameRoomLabels.length,
      topologySummary: solved ? solved.summary : null,
      ...(solved?.floorOpeningCandidates && { floorOpeningCandidates: solved.floorOpeningCandidates }),
      ...(solved?.floorBoundaryWalls && { floorBoundaryWalls: solved.floorBoundaryWalls }),
      structuralFusion: structFloorFusion ? {
        sourceFrames: structFloorFusion.sourceFrames,
        beamCount: structFloorFusion.beamCount,
        columnCount: structFloorFusion.columnCount,
        slabInfo: structFloorFusion.slabInfo,
        emittedOperationCount: structFloorFusion.emittedOperationCount,
        unresolvedBeamElevations: structFloorFusion.unresolvedBeamElevations,
        unmappedBeamSizes: structFloorFusion.unmappedBeamSizes,
        unmappedColumnSizes: structFloorFusion.unmappedColumnSizes
      } : null,
      bomReconciliation: bom,
      stagedBatches: input.includeOperations === false
        ? stagedBatches.map(({ operations: _ops, ...meta }) => meta)
        : stagedBatches,
      solveError
    });
  }

  if (stairReport && Array.isArray(stairReport.operations)) {
    totalEmittedOperations += stairReport.operations.length;
  }

  const report = {
    status: 'cad_multistory_orchestrated',
    candidateOnly: true,
    readOnly: !input.outputPlanPath,
    sources,
    summary: {
      detectedFrameCount: detectedFrames.length,
      selectedFrameCount: selectedFrames.length,
      calibratedFrameCount: registrationResult.calibratedCount,
      uncalibratedFrameCount: registrationResult.uncalibratedCount,
      solvedFloorCount: floorResults.filter(f => f.topologySummary !== null).length,
      structuralAlignedFrameCount: structuralReport?.summary?.alignedFrameCount ?? 0,
      structuralFusedFloorCount: structuralReport?.summary?.fusedFloorCount ?? 0,
      structuralBeamsExtracted: structuralReport?.summary?.totalBeamsExtracted ?? 0,
      structuralBeamsEmitted: structuralReport?.summary?.totalBeamsEmitted ?? 0,
      unresolvedBeamElevationCount: structuralReport?.summary?.unresolvedBeamElevationCount ?? 0,
      stairFramesDetected: stairReport?.summary?.detectedStairFrameCount ?? 0,
      stairFramesAligned: stairReport?.summary?.alignedStairFrameCount ?? 0,
      stairsEmitted: stairReport?.summary?.emittedStairCount ?? 0,
      stairOpeningsEmitted: stairReport?.summary?.emittedOpeningCount ?? 0,
      totalEmittedOperations,
      totalScheduleExpectedOpenings,
      totalPlanSolvedOpenings,
      autoSillCodeCount: Object.keys(autoSillMap).length
    },
    globalGridTable: registrationResult.globalGridTable,
    semanticHighlights: {
      distinctOpeningCodes: semanticReport.openings?.distinctCodeCount ?? 0,
      openingCategoryTotals: semanticReport.openings?.categoryTotals ?? {},
      elevationDistinctValuesM: semanticReport.elevations?.distinctValuesM ?? [],
      guardrailHeightCalloutCount: semanticReport.guardrailsAndParapets?.heightCalloutCount ?? 0,
      facadeMaterialCount: semanticReport.facadeMaterials?.detectedMaterialCount ?? 0,
      commercialRequirements: semanticReport.commercialRequirements ?? []
    },
    ...(structuralReport ? {
      structuralAlignment: {
        sources: structuralReport.sources,
        structuralStoreyTables: structuralReport.structuralStoreyTables,
        summary: structuralReport.summary,
        frames: structuralReport.frames,
        foundationInventory: structuralReport.foundationInventory || null
      }
    } : {}),
    ...(stairReport ? {
      stairReport: {
        sources: stairReport.sources,
        summary: stairReport.summary,
        stairs: stairReport.stairs,
        stagedBatches: input.includeOperations === false
          ? stairBatches.map(({ operations: _ops, ...meta }) => meta)
          : stairBatches
      }
    } : {}),
    floors: floorResults
  };

  let outputPlanPath = null;
  if (typeof input.outputPlanPath === 'string' && input.outputPlanPath.trim()) {
    outputPlanPath = await writeNewArtifact(input.outputPlanPath.trim(), JSON.stringify(report, null, 2), '.json');
  }
  return { ...report, outputPlanPath };
}
