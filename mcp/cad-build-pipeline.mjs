import { planCadFamilyAutoload } from './cad-family-autoload.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCadText, prepareArtifactPath, writeNewArtifact, within, readCadGeometrySource } from './local-files.mjs';
import { runCadPreflight } from './cad-preflight.mjs';
import { draftCadMappingSpec } from './cad-mapping-spec.mjs';
import { extractCadSemantics } from './cad-semantic-extractor.mjs';
import {
  orchestrateMultiStoryCad,
  parseFloorTitle,
  extractFrameGridSystem,
  splitFloorOperationsIntoBatches
} from './cad-multistory-orchestrator.mjs';
import { alignAndSolveStructuralCad, createCadStructuralTypeCopy, extractStructuralFoundations, structuralSectionRequestsKey } from './cad-structural-solver.mjs';
import { mergeBaselineTextTokens, solveStairDetails } from './cad-stair-solver.mjs';
import { validateOperations } from './workflows.mjs';
import { synthesizeBuildingSlabsAndRoofs } from './cad-slab-roof-closure.mjs';
import { applyInferredRoofParapetHeights, summarizeRailingCurbs, unsupportedRailingPaths } from './cad-topology-solver.mjs';
import { bindMepCatalog, buildMepStageOperations, hasMepPlanLabel, isMepLayer, isMepPlanTitle } from './cad-mep-stage.mjs';
import { buildFoundationStageOperations } from './cad-foundation-stage.mjs';
import { buildRoomCeilingOperations, dedupeAndNudgeRooms } from './cad-room-ceiling-stage.mjs';
import { buildOpeningTypeCopyPlan, specialtyOpeningSourceKey } from './cad-opening-types.mjs';
import { buildDeliveryStageOperations } from './cad-delivery-stage.mjs';
import { buildFacadeMaterialStage, facadeMaterialStageOptions } from './cad-facade-material-stage.mjs';
export { buildShaftOpeningOperations, buildToposolidSubdivisionOperations, buildCadTraceMetadataOperations, buildParametricFamilyFallbackOperation } from './cad-r19-extensions.mjs';

const round2 = (n) => Math.round(n * 100) / 100;

function cleanCadText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\\P/g, ' ')
    .replace(/\\~/g, ' ')
    .replace(/\\[A-Za-z][^;]*;/g, '')
    .replace(/%%[pP]/g, '±')
    .replace(/%%[cC]/g, 'Φ')
    .replace(/%%[uUdDoO]/g, '')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const CN_NUM = {
  '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5,
  '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '首': 1, '底': 1
};

function parseSmallCnInt(token) {
  if (!token) return null;
  if (/^\d+$/.test(token)) return Number(token);
  if (token === '十') return 10;
  if (token.length === 1 && CN_NUM[token] !== undefined) return CN_NUM[token];
  if (token.startsWith('十') && token.length === 2 && CN_NUM[token[1]] !== undefined) return 10 + CN_NUM[token[1]];
  if (token.endsWith('十') && token.length === 2 && CN_NUM[token[0]] !== undefined) return CN_NUM[token[0]] * 10;
  if (token.length === 3 && token[1] === '十' && CN_NUM[token[0]] !== undefined && CN_NUM[token[2]] !== undefined) {
    return CN_NUM[token[0]] * 10 + CN_NUM[token[2]];
  }
  return null;
}

/**
 * Normalize a standalone floor label token (from an elevation/section or datum callout)
 * into a canonical floor key (B2, B1, 1F, 2F, ..., RF, M1).
 */
export function normalizeFloorLabelToken(rawToken) {
  const s = cleanCadText(rawToken).replace(/\s+/g, '');
  if (!s || s.length > 24) return null;

  // Reject clear non-level tags (e.g., dimensions, doors, windows, room names)
  if (/^[MCTDLZ][A-Z]*\d{3,}/i.test(s)) return null;

  // Roof / Penthouse / Machine room
  if (/^(?:RF|ROOF|屋面层?|大屋面|主屋面|屋顶层?)$/i.test(s)) {
    return { floorKey: 'RF', sortOrder: 900, displayName: 'RF' };
  }
  if (/^(?:MRF|JFC|机房层|电梯机房层?|出屋面机房)$/i.test(s)) {
    return { floorKey: 'MRF', sortOrder: 920, displayName: 'MRF' };
  }
  if (/^(?:GF|GROUND|首层|底层)$/i.test(s)) {
    return { floorKey: '1F', sortOrder: 1, displayName: '1F' };
  }

  // Negative floor "-1F", "-2F" or basement "B1", "B2", "地下一层", "负一层"
  let m = /^-(\d{1,2})F$/i.exec(s) || /^B(\d{1,2})F?$/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 10) return { floorKey: `B${n}`, sortOrder: -n, displayName: `B${n}` };
  }
  m = /^(?:地下|负)([一二三四五六七八九十\d]{1,3})层?$/.exec(s);
  if (m) {
    const n = parseSmallCnInt(m[1]);
    if (n >= 1 && n <= 10) return { floorKey: `B${n}`, sortOrder: -n, displayName: `B${n}` };
  }

  // Above-ground "1F", "2F", "L1", "F1", "一层", "二层"
  m = /^(\d{1,2})F$/i.exec(s) || /^[LF](\d{1,2})$/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 120) return { floorKey: `${n}F`, sortOrder: n, displayName: `${n}F` };
  }
  m = /^([一二三四五六七八九十\d]{1,3})层$/.exec(s);
  if (m) {
    const n = parseSmallCnInt(m[1]);
    if (n >= 1 && n <= 120) return { floorKey: `${n}F`, sortOrder: n, displayName: `${n}F` };
  }

  // Mezzanine
  m = /^(?:MEZZ|夹层)(\d?)$/i.exec(s);
  if (m) {
    const n = m[1] ? Number(m[1]) : 1;
    return { floorKey: `M${n}`, sortOrder: 0.5 + n * 0.1, displayName: `M${n}` };
  }

  return null;
}

function parseElevationNumberM(rawText) {
  const s = cleanCadText(rawText).replace(/\s+/g, '');
  const m = /^([+-]|±)?(\d{1,3}\.\d{2,3})(?:m|M|\(建\)|\(结\))?$/.exec(s);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const val = sign * Number(m[2]);
  if (!Number.isFinite(val) || val < -60 || val > 600) return null;
  return Math.round(val * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// 1. Content-Based Multi-Discipline CAD File Auto-Classifier
// ---------------------------------------------------------------------------

/**
 * Classify a single CAD geometry.jsonl record list purely from geometry, layer,
 * block attribute, and text statistics (zero reliance on filenames).
 */
export function classifyCadSourceRecords(records, meta = {}) {
  const total = Array.isArray(records) ? records.length : 0;
  const label = meta.label || (meta.path ? path.basename(meta.path) : 'inline');
  if (total === 0) {
    return {
      label,
      path: meta.path || null,
      role: hasMepPlanLabel(meta) ? 'mep_plan' : 'unknown',
      confidence: 'low',
      recordCount: 0,
      scores: {},
      metrics: {}
    };
  }

  let wallEnts = 0;
  let beamEnts = 0;
  let colEnts = 0;
  let elevLayerEnts = 0;
  let stairEnts = 0;
  let mepEnts = 0;
  let mepCurveCount = 0;
  let mepTitleHits = 0;
  let foundationEnts = 0;
  let foundationPlanTitle = false;
  let textCount = 0;
  let linePolyCount = 0;
  let insertCount = 0;

  let archFloorTitleHits = 0;
  let openingInserts = 0;
  let elevSecTitleHits = 0;
  let scheduleNoteHits = 0;
  let stairDetailTitleHits = 0;
  let structTitleHits = 0;
  let floorLevelLabelHits = 0;
  let elevValueHits = 0;

  const uniqueLayers = new Set();

  for (const r of records) {
    const t = r.t || r.type;
    const l = String(r.l || r.layer || '0');
    uniqueLayers.add(l);

    if (/wall|砌体|剪力墙|外墙|内墙|隔墙|墙(?!柱)/i.test(l) && !/立面|剖面|elev|sect/i.test(l)) wallEnts++;
    if (/^beam|s[-_]?beam|beam[-_]?steel|^截面$|^kl|^ll|梁/i.test(l)) beamEnts++;
    if (/^colu?$|^col_|s[-_]?col|结构柱|框柱|柱/i.test(l)) colEnts++;
    if (/立面|剖面|elev|sect/i.test(l)) elevLayerEnts++;
    if (/stair|楼梯/i.test(l)) stairEnts++;
    if (/pile|^base$|base[-_]?de|base[-_]?dash|footing|承台|桩|独基|基础/i.test(l)) foundationEnts++;
    const mepLayer = isMepLayer(l);
    if (mepLayer || /pipe|duct|hvac|tray|cond|sprinkler|给水|排水|消防|暖通|风管|桥架|电气|强电|弱电/i.test(l)) mepEnts++;

    if (t === 'LINE' || t === 'LWPOLYLINE' || t === 'POLYLINE') {
      linePolyCount++;
      if (mepLayer) mepCurveCount++;
    } else if (t === 'INSERT') {
      insertCount++;
      if (!r.fb && /WINDOW|DOOR|门窗|门洞|窗洞/i.test(l)) openingInserts++;
      if (Array.isArray(r.a)) {
        for (const a of r.a) {
          const val = cleanCadText(String(a?.val ?? a?.value ?? ''));
          if (!val) continue;
          if (isMepPlanTitle(val)) mepTitleHits++;
          if (/基础.*平面|桩位.*图|承台.*平面|(?:foundation|pile|footing)[ _-]+(?:layout|plan)/i.test(val)) foundationPlanTitle = true;
          if (/梁平法|框架柱平法|墙柱平法|板配筋|结构平面|桩基|基础平面|结构施工图|FRAMING PLAN|STRUCTURAL PLAN/i.test(val)) structTitleHits += 3;
          if (/立面图|剖面图|ELEVATION|SECTION/i.test(val) && !/楼梯/.test(val)) elevSecTitleHits += 2;
          if (/平面图|FLOOR PLAN/i.test(val) && /层|屋面|地下|FLOOR|LEVEL/i.test(val) && !/结构|梁|板|柱|楼梯|卫生间/.test(val)) archFloorTitleHits += 2;
          if (/门窗表|设计总说明|建筑设计说明|装修表|DOOR SCHEDULE|WINDOW SCHEDULE/i.test(val)) scheduleNoteHits += 2;
          if (/楼梯.*详图|楼梯.*平面|卫生间.*详图|STAIR DETAIL|STAIR PLAN/i.test(val)) stairDetailTitleHits += 2;
        }
      }
    } else if (t === 'TEXT' || t === 'MTEXT') {
      textCount++;
      const v = cleanCadText(String(r.v ?? r.s ?? r.text ?? ''));
      if (!v) continue;
      if (isMepPlanTitle(v)) mepTitleHits++;
      if (/基础.*平面|桩位.*图|承台.*平面|(?:foundation|pile|footing)[ _-]+(?:layout|plan)/i.test(v)) foundationPlanTitle = true;
      if (normalizeFloorLabelToken(v)) floorLevelLabelHits++;
      if (parseElevationNumberM(v) !== null) elevValueHits++;
      if (/梁平法|框架柱平法|墙柱平法|板配筋|结构平面|桩基设计|基础平面|KL\d|WKL\d|KZ-?\d/i.test(v)) structTitleHits++;
      if (/立面图|剖面图|ELEVATION|SECTION/i.test(v) && v.length <= 40 && !/楼梯/.test(v)) elevSecTitleHits++;
      if (/平面图|FLOOR PLAN/i.test(v) && /层|屋面|地下|FLOOR|LEVEL/i.test(v) && v.length <= 40 && !/结构|梁|板|柱|楼梯|卫生间/.test(v)) archFloorTitleHits++;
      if (/门窗表|设计总说明|建筑设计说明|建筑设计总说明|工程做法表|室内装修表|DOOR SCHEDULE|WINDOW SCHEDULE|GENERAL NOTES/i.test(v)) scheduleNoteHits++;
      if (/楼梯.*详图|楼梯.*平面|大样图|卫生间.*详图|STAIR DETAIL|STAIR PLAN/i.test(v) && !/结构/.test(v)) stairDetailTitleHits++;
    }
  }

  // Merge split single-baseline captions (e.g. TArch split stair titles) for accurate stair-detail detection
  if (stairEnts > 20 || stairDetailTitleHits > 0) {
    const merged = mergeBaselineTextTokens(records);
    for (const m of merged) {
      if (/楼梯.*(?:平面|详图|剖面|LT\d)|LT\d+.*(?:标高|平面|详图)|STAIR\s+(?:PLAN|DETAIL)/i.test(m.text)) {
        stairDetailTitleHits += 2;
      }
    }
  }

  const textRatio = textCount / total;
  const elevLayerRatio = elevLayerEnts / total;
  const beamRatio = beamEnts / total;
  const mepRatio = mepEnts / total;
  const stairToWallRatio = stairEnts / Math.max(1, wallEnts);

  const scores = {
    struct_framing: 0,
    arch_elev_sec: 0,
    arch_notes_schedule: 0,
    arch_stair_detail: 0,
    arch_plan: 0,
    mep_plan: 0
  };

  // Structural framing / column / slab / foundation
  if (beamEnts >= 20 || beamRatio >= 0.08) scores.struct_framing += 55 + Math.min(40, beamRatio * 200);
  if (structTitleHits >= 3) scores.struct_framing += Math.min(60, structTitleHits * 2);
  if (foundationEnts >= 10 && beamEnts >= 5) scores.struct_framing += 15;
  if (foundationEnts > 0 && foundationPlanTitle) scores.struct_framing = Math.max(90, scores.struct_framing);

  // Architectural elevations & sections
  if (elevLayerRatio >= 0.20) scores.arch_elev_sec += 55 + Math.min(30, elevLayerRatio * 60);
  if (elevSecTitleHits >= 2 && archFloorTitleHits === 0) scores.arch_elev_sec += 35;
  if (floorLevelLabelHits >= 12 && elevValueHits >= 20 && wallEnts < total * 0.25) scores.arch_elev_sec += 25;
  if (beamEnts >= 50) scores.arch_elev_sec -= 40;

  // Architectural notes & door/window schedules
  if (textRatio >= 0.30 && wallEnts < Math.max(50, total * 0.02)) scores.arch_notes_schedule += 65;
  if (scheduleNoteHits >= 3 && wallEnts < Math.max(100, total * 0.04)) scores.arch_notes_schedule += 40;
  if (insertCount < 100 && textCount >= 300 && wallEnts < 50) scores.arch_notes_schedule += 20;

  const wallRatio = wallEnts / total;
  const stairRatio = stairEnts / total;
  // Many architectural plans also show concrete beam backgrounds. A large
  // absolute beam count alone must not suppress strong plan evidence.
  const architectural = beamEnts < 200 || (archFloorTitleHits >= 3 &&
    structTitleHits === 0 && wallEnts >= 5*beamEnts && openingInserts >= 8);

  // Architectural stair & toilet detail sheets (supports both multi-stair sheets and single-stair detail DWGs)
  if ((stairDetailTitleHits >= 6 || (stairDetailTitleHits >= 2 && stairEnts >= 8 && archFloorTitleHits === 0)) && beamEnts < 200) {
    scores.arch_stair_detail += 55 + Math.min(35, stairDetailTitleHits * 2);
  }
  if ((stairToWallRatio >= 0.55 && (stairEnts >= 100 || (stairEnts >= 12 && stairRatio >= 0.20))) && beamEnts < 200) {
    scores.arch_stair_detail += 35;
  }
  if (archFloorTitleHits >= 6 && insertCount >= 500) scores.arch_stair_detail -= 35;

  // Architectural floor plans (supports both large multi-floor sheets and compact single-building plans)
  if ((wallEnts >= 50 || (wallEnts >= 8 && wallRatio >= 0.15)) && architectural && elevLayerRatio < 0.20) {
    scores.arch_plan += 45;
  }
  if (archFloorTitleHits >= 1 && wallEnts >= 8 && architectural) {
    scores.arch_plan += Math.min(45, archFloorTitleHits * 10);
  }
  if (insertCount >= 200 && wallEnts >= 200 && architectural) scores.arch_plan += 25;
  if (stairToWallRatio >= 0.55 && stairDetailTitleHits >= 2 && insertCount < wallEnts * 0.3 && archFloorTitleHits === 0) {
    scores.arch_plan -= 35;
  }

  // MEP plans
  if (mepRatio >= 0.15 && mepEnts >= 30) scores.mep_plan += 65 + Math.min(35, mepRatio * 100);
  if ((mepCurveCount >= 2 && mepRatio >= 0.5) ||
      ((mepTitleHits > 0 || hasMepPlanLabel(meta)) &&
       (mepCurveCount > 0 || (scores.arch_plan === 0 && scores.struct_framing === 0 && scores.arch_elev_sec === 0)))) {
    scores.mep_plan = Math.max(75, scores.mep_plan);
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [topRole, topScore] = ranked[0];
  const secondScore = ranked[1]?.[1] ?? 0;

  let role = topScore >= 30 ? topRole : 'unknown';
  let confidence = 'low';
  if (role !== 'unknown') {
    const margin = topScore - secondScore;
    if (topScore >= 65 && margin >= 20) confidence = 'high';
    else if (topScore >= 40 && margin >= 10) confidence = 'medium';
  }

  return {
    label,
    path: meta.path || null,
    role,
    confidence,
    recordCount: total,
    scores: Object.fromEntries(ranked.map(([k, v]) => [k, round2(v)])),
    metrics: {
      layerCount: uniqueLayers.size,
      wallEnts,
      beamEnts,
      colEnts,
      elevLayerEnts,
      stairEnts,
      foundationEnts,
      mepEnts,
      textCount,
      linePolyCount,
      insertCount,
      archFloorTitleHits,
      elevSecTitleHits,
      scheduleNoteHits,
      stairDetailTitleHits,
      structTitleHits,
      floorLevelLabelHits,
      elevValueHits
    }
  };
}

// ---------------------------------------------------------------------------
// 2. Universal Elevation / Section Level-Table Auto-Extractor
// ---------------------------------------------------------------------------

/**
 * Automatically extract the building level table (floorKey, elevationMm, storyHeightMm)
 * from architectural elevation/section CAD primitives by spatially pairing floor labels
 * with adjacent elevation markers and aggregating consensus votes across all views.
 */
export function extractLevelTableFromElevations(records, options = {}) {
  const maxDy = options.maxPairDyUnits ?? 1500;
  const maxDx = options.maxPairDxUnits ?? 6000;
  const floorLabels = [];
  const elevValues = [];
  const ambiguousPairs = [];
  const votesByFloor = new Map(); // floorKey -> { sortOrder, votes: Map<elevMm, count> }

  const addVote = (norm, elevMm, weight = 1) => {
    if (!votesByFloor.has(norm.floorKey)) {
      votesByFloor.set(norm.floorKey, {
        floorKey: norm.floorKey,
        sortOrder: norm.sortOrder,
        displayName: norm.displayName,
        votes: new Map()
      });
    }
    const bucket = votesByFloor.get(norm.floorKey);
    bucket.votes.set(elevMm, (bucket.votes.get(elevMm) || 0) + weight);
  };

  for (const r of (records || [])) {
    const t = r.t || r.type;
    if (t !== 'TEXT' && t !== 'MTEXT') continue;
    const raw = String(r.v ?? r.s ?? r.text ?? '');
    const cleaned = cleanCadText(raw);
    if (!cleaned || cleaned.length > 60) continue;
    const p = Array.isArray(r.p) && r.p.length >= 2 && Number.isFinite(r.p[0]) && Number.isFinite(r.p[1]) ? r.p : null;

    // Inline combined token, e.g., "2F 5.100", "二层 (5.100)", "3F: +9.900"
    const inlineMatch = /^(-?\d{1,2}F|B\d{1,2}|RF|ROOF|[一二三四五六七八九十\d]{1,2}层|地下[一二三四五六七八九十\d]层|屋面层?)\s*[:：((\s]\s*([+-]|±)?(\d{1,3}\.\d{2,3})\s*\)?$/i.exec(cleaned);
    if (inlineMatch) {
      const norm = normalizeFloorLabelToken(inlineMatch[1]);
      const sign = inlineMatch[2] === '-' ? -1 : 1;
      const valM = sign * Number(inlineMatch[3]);
      if (norm && Number.isFinite(valM) && valM >= -60 && valM <= 600) {
        addVote(norm, Math.round(valM * 1000), 2);
        continue;
      }
    }

    if (!p) continue;
    const norm = normalizeFloorLabelToken(cleaned);
    if (norm) {
      floorLabels.push({ ...norm, x: p[0], y: p[1], raw: cleaned, layer:r.l??r.layer, handle:r.h });
      continue;
    }
    const valM = parseElevationNumberM(cleaned);
    if (valM !== null) {
      elevValues.push({ valM, elevMm: Math.round(valM * 1000), x: p[0], y: p[1], raw: cleaned, layer:r.l??r.layer, handle:r.h });
    }
  }

  // Spatially pair each floor label with nearest horizontal-band elevation value
  for (const fl of floorLabels) {
    let best = null;
    let bestScore = Infinity;
    for (const ev of elevValues) {
      const dy = Math.abs(ev.y - fl.y);
      const dx = Math.abs(ev.x - fl.x);
      if (dy > maxDy || dx > maxDx) continue;
      const score = dy * 3 + dx;
      if (score < bestScore) {
        bestScore = score;
        best = ev;
      }
    }
    if (best) {
      // Bare B-codes are also material grades and detail references. An
      // unsigned positive number nearby is insufficient basement evidence.
      if (/^B\d{1,2}$/i.test(fl.raw) && best.elevMm >= 0 && !/^[+±]/.test(best.raw) &&
          !/标高|立面|剖面|ELEV|LEVEL|SECT/i.test([fl.layer,best.layer].join(' '))) {
        ambiguousPairs.push({floorKey:fl.floorKey,elevationMm:best.elevMm,
          labelHandle:fl.handle,valueHandle:best.handle,reason:'ambiguous_basement_code'});
        continue;
      }
      addVote(fl, best.elevMm, 1);
    }
  }

  const rawLevels = [];
  const conflicts = [];
  for (const bucket of votesByFloor.values()) {
    const ranked = [...bucket.votes.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length === 0) continue;
    const [topElevMm, topVotes] = ranked[0];
    const totalVotes = ranked.reduce((s, [, c]) => s + c, 0);
    const runnerUp = ranked[1];
    if (runnerUp && Math.abs(runnerUp[0] - topElevMm) > 50 && runnerUp[1] >= Math.max(2, topVotes * 0.25)) {
      conflicts.push({
        floorKey: bucket.floorKey,
        selectedElevationMm: topElevMm,
        selectedVotes: topVotes,
        competingElevationMm: runnerUp[0],
        competingVotes: runnerUp[1]
      });
    }
    rawLevels.push({
      floorKey: bucket.floorKey,
      name: bucket.displayName,
      sortOrder: bucket.sortOrder,
      elevationMm: topElevMm,
      elevationM: round2(topElevMm / 1000),
      voteCount: topVotes,
      totalVotes,
      consensusRatio: round2(topVotes / totalVotes),
      confidence: topVotes >= 3 && topVotes / totalVotes >= 0.75 ? 'high' : topVotes >= 2 ? 'medium' : 'low',
      source: 'elevation_section_cad'
    });
  }

  // Sort by elevation ascending and verify monotonicity against sortOrder
  rawLevels.sort((a, b) => a.elevationMm - b.elevationMm || a.sortOrder - b.sortOrder);

  // Deduplicate identical elevations (e.g., if both ROOF and RF existed) keeping higher voteCount
  const levels = [];
  for (const lv of rawLevels) {
    const existing = levels.find(e => Math.abs(e.elevationMm - lv.elevationMm) <= 20);
    if (existing) {
      if (lv.voteCount > existing.voteCount) {
        Object.assign(existing, lv);
      }
      continue;
    }
    levels.push(lv);
  }

  // Compute consecutive floor-to-floor heights
  for (let i = 0; i < levels.length; i++) {
    levels[i].heightToNextMm = i + 1 < levels.length
      ? round2(levels[i + 1].elevationMm - levels[i].elevationMm)
      : null;
  }

  const aboveGround = levels.filter(l => l.elevationMm >= -10 && l.floorKey !== 'RF' && l.floorKey !== 'MRF');
  const basements = levels.filter(l => l.elevationMm < -10);
  const roof = levels.find(l => l.floorKey === 'RF') || levels[levels.length - 1] || null;

  return {
    status: levels.length > 0 ? 'levels_extracted' : 'no_levels_found',
    levelCount: levels.length,
    basementCount: basements.length,
    aboveGroundFloorCount: aboveGround.length,
    roofElevationMm: roof ? roof.elevationMm : null,
    totalBuildingHeightMm: roof && levels.some(l => Math.abs(l.elevationMm) <= 50)
      ? round2(roof.elevationMm)
      : (levels.length >= 2 ? round2(levels[levels.length - 1].elevationMm - levels[0].elevationMm) : null),
    floorLabelHits: floorLabels.length,
    elevationValueHits: elevValues.length,
    ...(ambiguousPairs.length ? {ambiguousPairs} : {}),
    conflicts,
    levels
  };
}

/**
 * Fallback level synthesizer when no elevation/section CAD file is provided.
 * Uses architectural floor frame ordering + defaultFloorHeightMm and marks low confidence.
 */
function synthesizeFallbackLevels(floorKeys, defaultFloorHeightMm = 3600) {
  const parsed = floorKeys
    .map(k => normalizeFloorLabelToken(k) || { floorKey: String(k).toUpperCase(), sortOrder: 100, displayName: String(k).toUpperCase() })
    .sort((a, b) => a.sortOrder - b.sortOrder);

  const unique = [];
  const seen = new Set();
  for (const item of parsed) {
    if (seen.has(item.floorKey)) continue;
    seen.add(item.floorKey);
    unique.push(item);
  }

  const groundIdx = unique.findIndex(x => x.floorKey === '1F' || x.sortOrder === 1);
  const anchor = groundIdx >= 0 ? groundIdx : 0;

  const levels = unique.map((item, idx) => {
    const elevMm = (idx - anchor) * defaultFloorHeightMm;
    return {
      floorKey: item.floorKey,
      name: item.displayName,
      sortOrder: item.sortOrder,
      elevationMm: elevMm,
      elevationM: round2(elevMm / 1000),
      heightToNextMm: idx + 1 < unique.length ? defaultFloorHeightMm : null,
      voteCount: 0,
      totalVotes: 0,
      consensusRatio: 0,
      confidence: 'inferred_fallback',
      source: 'fallback_default_story_height'
    };
  });

  return {
    status: 'levels_synthesized_fallback',
    levelCount: levels.length,
    basementCount: levels.filter(l => l.elevationMm < -10).length,
    aboveGroundFloorCount: levels.filter(l => l.elevationMm >= -10 && l.floorKey !== 'RF').length,
    roofElevationMm: levels.length ? levels[levels.length - 1].elevationMm : null,
    totalBuildingHeightMm: levels.length >= 2 ? round2(levels[levels.length - 1].elevationMm - levels[0].elevationMm) : null,
    floorLabelHits: 0,
    elevationValueHits: 0,
    conflicts: [],
    levels
  };
}

// ---------------------------------------------------------------------------
// 3. Stage 1 Datum Generator (Levels & Grids)
// ---------------------------------------------------------------------------

/**
 * Generate validated `create_level` and `create_grid` operations from the derived
 * level table and multi-story globalGridTable, skipping any datums already present
 * in revitCatalog.
 */
export function buildDatumOperations(levels, globalGridTable, revitCatalog = null, options = {}) {
  const marginMm = Number.isFinite(options.gridMarginMm) ? options.gridMarginMm : 4000;
  const levelMatchTolMm = Number.isFinite(options.levelMatchToleranceMm) ? options.levelMatchToleranceMm : 50;
  const existingLevels = Array.isArray(revitCatalog?.levels) ? revitCatalog.levels : [];
  const gridNameKey = name => String(name).normalize('NFKC').trim().toUpperCase();
  const existingGrids = new Map();
  for (const entry of Array.isArray(revitCatalog?.grids) ? revitCatalog.grids : []) {
    const name = String((typeof entry === 'string' ? entry : entry?.name) ?? '').trim();
    const key = gridNameKey(name);
    if (key && !existingGrids.has(key)) existingGrids.set(key, name);
  }

  const operations = [];
  const matchedLevels = [];
  const createdLevels = [];

  for (const lv of (levels || [])) {
    const match = existingLevels.find(el =>
      Number.isFinite(el?.elevationMm) && Math.abs(el.elevationMm - lv.elevationMm) <= levelMatchTolMm
    );
    if (match && Number.isSafeInteger(match.id) && match.id > 0) {
      matchedLevels.push({ floorKey: lv.floorKey, levelId: match.id, existingName: match.name, elevationMm: match.elevationMm });
    } else {
      const opId = `lvl_${lv.floorKey.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;
      operations.push({
        id: opId,
        operationType: 'create_level',
        name: lv.name || lv.floorKey,
        elevationMm: round2(lv.elevationMm)
      });
      createdLevels.push({ floorKey: lv.floorKey, opId, name: lv.name || lv.floorKey, elevationMm: round2(lv.elevationMm) });
    }
  }

  const vMap = globalGridTable?.verticalMm || globalGridTable?.vertical || {};
  const hMap = globalGridTable?.horizontalMm || globalGridTable?.horizontal || {};
  const vEntries = Object.entries(vMap).filter(([, v]) => Number.isFinite(v)).sort((a, b) => a[1] - b[1]);
  const hEntries = Object.entries(hMap).filter(([, v]) => Number.isFinite(v)).sort((a, b) => a[1] - b[1]);

  const minX = vEntries.length > 0 ? vEntries[0][1] : 0;
  const maxX = vEntries.length > 0 ? vEntries[vEntries.length - 1][1] : 10000;
  const minY = hEntries.length > 0 ? hEntries[0][1] : 0;
  const maxY = hEntries.length > 0 ? hEntries[hEntries.length - 1][1] : 10000;

  const spanMinY = round2(minY - marginMm);
  const spanMaxY = round2(Math.max(maxY + marginMm, spanMinY + 2000));
  const spanMinX = round2(minX - marginMm);
  const spanMaxX = round2(Math.max(maxX + marginMm, spanMinX + 2000));

  const usedGridNames = new Set();
  const skippedExistingGridKeys = new Set();
  let gridIdx = 0;

  function shouldCreateGrid(key) {
    if (!key || usedGridNames.has(key)) return false;
    if (existingGrids.has(key)) {
      skippedExistingGridKeys.add(key);
      return false;
    }
    usedGridNames.add(key);
    return true;
  }

  for (const [rawName, xMm] of vEntries) {
    const name = String(rawName).trim();
    if (!shouldCreateGrid(gridNameKey(rawName))) continue;
    gridIdx++;
    operations.push({
      id: `grid_v_${gridIdx}`,
      operationType: 'create_grid',
      name,
      start: { xMm: round2(xMm), yMm: spanMinY, zMm: 0 },
      end: { xMm: round2(xMm), yMm: spanMaxY, zMm: 0 }
    });
  }

  for (const [rawName, yMm] of hEntries) {
    const name = String(rawName).trim();
    if (!shouldCreateGrid(gridNameKey(rawName))) continue;
    gridIdx++;
    operations.push({
      id: `grid_h_${gridIdx}`,
      operationType: 'create_grid',
      name,
      start: { xMm: spanMinX, yMm: round2(yMm), zMm: 0 },
      end: { xMm: spanMaxX, yMm: round2(yMm), zMm: 0 }
    });
  }

  const matchedLevelIds = new Set(matchedLevels.map(m => m.levelId));
  const redundantExistingLevels = existingLevels
    .filter(el => Number.isSafeInteger(el?.id) && el.id > 0 && !matchedLevelIds.has(el.id))
    .map(el => ({ id: el.id, name: el.name ?? `Level ${el.id}`, elevationMm: el.elevationMm ?? null }));

  return {
    operations,
    matchedLevelCount: matchedLevels.length,
    createdLevelCount: createdLevels.length,
    createdGridCount: gridIdx,
    skippedExistingGridCount: skippedExistingGridKeys.size,
    skippedExistingGridNames: [...skippedExistingGridKeys].sort().map(key => existingGrids.get(key)),
    matchedLevels,
    createdLevels,
    redundantExistingLevelCount: redundantExistingLevels.length,
    redundantExistingLevels
  };
}

// ---------------------------------------------------------------------------
// 4. Catalog Binding (Live Revit Context OR Dry-Run Synthetic IDs)
// ---------------------------------------------------------------------------

function normalizeSizeKey(w, d) {
  return `${Math.round(w)}x${Math.round(d)}`;
}

/**
 * Bind CAD-discovered wall widths, column/beam sizes, opening types, and levels
 * to either a real Revit catalog (from revit_context_get) or deterministic synthetic
 * dry-run IDs so the full pipeline can compile and validate offline.
 */
export function resolveCatalogBindings(mappingSpec, semanticReport, levels, revitCatalog = null, options = {}) {
  const isLiveCatalog = Boolean(revitCatalog && typeof revitCatalog === 'object');
  const spec = mappingSpec?.spec || mappingSpec || {};
  const catalogGaps = [];
  let nextSyntheticId = 900001;
  const allocSynthetic = () => nextSyntheticId++;

  // 1. Level bindings
  const existingLevels = Array.isArray(revitCatalog?.levels) ? revitCatalog.levels : [];
  const boundLevels = [];
  for (let i = 0; i < levels.length; i++) {
    const lv = levels[i];
    let levelId = null;
    if (isLiveCatalog) {
      const match = existingLevels.find(el => Number.isFinite(el?.elevationMm) && Math.abs(el.elevationMm - lv.elevationMm) <= 50);
      if (match && Number.isSafeInteger(match.id) && match.id > 0) levelId = match.id;
      else catalogGaps.push(`标高 ${lv.floorKey} (${lv.elevationM}m) 在当前 Revit 项目中不存在，需先执行 Stage 1 创建标高后再绑定原生 levelId。`);
    }
    if (!levelId) levelId = allocSynthetic();
    boundLevels.push({
      ...lv,
      ...((lv.isRoof ?? /^(?:RF|ROOF|屋面|屋顶|MRF)/i.test(lv.floorKey)) && { isRoof: true }),
      levelId,
      isSyntheticLevelId: !isLiveCatalog || !existingLevels.some(el => el?.id === levelId)
    });
  }
  // Wire topLevelId to next consecutive level (and top virtual roof cap for RF if needed)
  for (let i = 0; i < boundLevels.length; i++) {
    boundLevels[i].topLevelId = i + 1 < boundLevels.length ? boundLevels[i + 1].levelId : null;
  }

  // 2. Wall thickness rules
  const rawWallRules = spec.advancedSettings?.wallThicknessRules || spec.suggestedWallThicknessRules || [];
  const suggestedWidths = rawWallRules.map(r => r.cadWidthMm).filter(w => w >= 60 && w <= 650);
  const canonicalWidths = suggestedWidths.length > 0
    ? [...new Set(suggestedWidths)].sort((a, b) => a - b)
    : [100, 120, 150, 200, 240, 250, 300];
  const catalogWalls = Array.isArray(revitCatalog?.wallTypes) ? revitCatalog.wallTypes : [];
  const defaultWallTypeId = Number.isSafeInteger(revitCatalog?.defaultWallTypeId) ? revitCatalog.defaultWallTypeId : null;

  const wallThicknessRules = [];
  for (const w of canonicalWidths) {
    let wallTypeId = null;
    if (isLiveCatalog) {
      const match = catalogWalls.find(wt => Number.isFinite(wt?.widthMm) && Math.abs(wt.widthMm - w) <= 12);
      wallTypeId = match?.id ?? defaultWallTypeId ?? null;
      if (!wallTypeId) catalogGaps.push(`未在 Revit 目录中找到厚度约 ${w}mm 的墙类型 (wallTypeId)。`);
    } else {
      wallTypeId = allocSynthetic();
    }
    if (wallTypeId) {
      wallThicknessRules.push({
        cadWidthMm: w,
        toleranceMm: 15,
        wallTypeId,
        structural: w >= 240
      });
    }
  }

  // 3. Structural & architectural type bindings
  const pickId = (liveKey, label) => {
    const val = revitCatalog?.[liveKey];
    if (Number.isSafeInteger(val) && val > 0) return val;
    if (isLiveCatalog) {
      catalogGaps.push(`Revit 目录缺少 ${label} (${liveKey})。`);
      return null;
    }
    return allocSynthetic();
  };

  const columnSymbolId = pickId('defaultColumnSymbolId', '默认混凝土矩形柱族类型');
  const beamSymbolId = pickId('defaultBeamSymbolId', '默认混凝土矩形梁族类型');
  const doorSymbolId = pickId('defaultDoorSymbolId', '默认单扇门族类型');
  const doubleDoorSymbolId = pickId('doubleDoorSymbolId', '双扇门 (>=1400mm) 族类型');
  const windowSymbolId = pickId('defaultWindowSymbolId', '默认固定窗族类型');
  const curtainWallTypeId = pickId('curtainWallTypeId', '带竖梃幕墙类型');
  const railingTypeId = pickId('railingTypeId', '金属防护栏杆类型');
  const floorTypeId = pickId('floorTypeId', '结构楼板类型');
  const roofTypeId = pickId('roofTypeId', '屋顶类型');
  const stairTypeId = pickId('stairTypeId', '现浇楼梯类型');
  const fireDoorSymbolId = revitCatalog?.fireDoorSymbolId;
  const louverWindowSymbolId = revitCatalog?.louverWindowSymbolId;
  const hasSymbol = id => Number.isSafeInteger(id) && id > 0;
  const bindingId = id => hasSymbol(id) ? id : null;

  // Column & beam size maps from live catalog or synthetic map
  const columnSymbolMap = (revitCatalog?.columnSymbolMap && typeof revitCatalog.columnSymbolMap === 'object')
    ? { ...revitCatalog.columnSymbolMap }
    : {};
  const beamSymbolMap = (revitCatalog?.beamSymbolMap && typeof revitCatalog.beamSymbolMap === 'object')
    ? { ...revitCatalog.beamSymbolMap }
    : {};
  const doorSymbolMap = (revitCatalog?.doorSymbolMap && typeof revitCatalog.doorSymbolMap === 'object')
    ? { ...revitCatalog.doorSymbolMap }
    : {};
  const windowSymbolMap = (revitCatalog?.windowSymbolMap && typeof revitCatalog.windowSymbolMap === 'object')
    ? { ...revitCatalog.windowSymbolMap }
    : {};
  const specialtySources = {};
  for (const row of semanticReport?.openings?.inventory ?? []) {
    const key = specialtyOpeningSourceKey(row.category, row.expectedLeafMode === 'double');
    if (!key) continue;
    if (hasSymbol(revitCatalog?.[key])) specialtySources[key] = revitCatalog[key];
    if (isLiveCatalog || row.category === 'fire_shutter') continue;
    const map = /window|louver/.test(row.category) ? windowSymbolMap : doorSymbolMap;
    if (!hasSymbol(map[row.code])) map[row.code] = allocSynthetic();
  }

  // Flag commercial opening catalog requirements from semanticReport
  const hasOpeningMapping = (map, pattern) => Object.entries(map).some(([code, id]) => pattern.test(code) && hasSymbol(id));
  if (isLiveCatalog && semanticReport?.openings?.fireDoorTypeCount > 0 && !hasSymbol(fireDoorSymbolId) && !hasOpeningMapping(doorSymbolMap, /^(?:GFM|FM)/i)) {
    catalogGaps.push(`门窗表识别到 ${semanticReport.openings.fireDoorTypeCount} 种防火门（共 ${semanticReport.openings.categoryTotals?.fire_door?.effectiveQty || 0} 樘），实机落模前需映射经核验的防火门族类型。`);
  }
  if (semanticReport?.openings?.doubleLeafDoorTypeCount > 0 && isLiveCatalog && !doubleDoorSymbolId) {
    catalogGaps.push(`门窗表识别到 ${semanticReport.openings.doubleLeafDoorTypeCount} 种宽门 (>=1400mm)，实机落模前需映射经核验的双扇门 RFA 族类型。`);
  }
  if (isLiveCatalog && semanticReport?.openings?.louverTypeCount > 0 && !hasSymbol(louverWindowSymbolId) && !hasOpeningMapping(windowSymbolMap, /^LBY/i)) {
    catalogGaps.push(`门窗表识别到 ${semanticReport.openings.louverTypeCount} 种铝合金百叶（共 ${semanticReport.openings.categoryTotals?.louver?.effectiveQty || 0} 樘），实机落模前需映射经核验的百叶窗族类型。`);
  }

  const layers = spec.layerMapping || {};
  const stripDraftingSublayers = (arr = []) => arr.filter(l => !/(?:[-_\s](?:填充|编号|文字|标注)|hatch|text|tag|label)$/i.test(l));
  const rawDoorLayers = stripDraftingSublayers(layers.doorLayers || []);
  const rawWindowLayers = stripDraftingSublayers(layers.windowLayers || []);
  // Combined door+window CAD layers (e.g. TArch "_A05-门窗", "A-DOOR-WIN") feed BOTH doorLayers & windowLayers so solveCadTopology routes by opening code
  const combinedOpeningLayers = [...rawDoorLayers, ...rawWindowLayers].filter(l => /门窗|door.*win|win.*door/i.test(l));
  const effectiveDoorLayers = [...new Set([...rawDoorLayers, ...combinedOpeningLayers])];
  const effectiveWindowLayers = [...new Set([...rawWindowLayers, ...combinedOpeningLayers])];
  const effectiveColumnLayers = stripDraftingSublayers(layers.columnLayers || []);
  const effectiveRoofLayers = stripDraftingSublayers(layers.roofLayers || []).filter(l => !/天沟|gutter/i.test(l));

  const facadeOption = (key, solverKey = key) => {
    if (options[key] !== undefined) return options[key];
    if (revitCatalog?.[key] !== undefined) return revitCatalog[key];
    return options.solverDefaults?.[solverKey];
  };
  const solverDefaults = {
    wallLayers: stripDraftingSublayers(layers.wallLayers || []),
    curtainWallLayers: stripDraftingSublayers(layers.curtainWallLayers || []),
    columnLayers: effectiveColumnLayers,
    railingLayers: stripDraftingSublayers(layers.railingLayers || []),
    doorLayers: effectiveDoorLayers,
    windowLayers: effectiveWindowLayers,
    floorLayers: stripDraftingSublayers(layers.slabLayers || []),
    roofLayers: effectiveRoofLayers,
    wallThicknessRules,
    ...(columnSymbolId ? { columnSymbolId } : {}),
    ...(Object.keys(columnSymbolMap).length > 0 ? { columnSymbolMap } : {}),
    ...(beamSymbolId ? { beamSymbolId } : {}),
    ...(Object.keys(beamSymbolMap).length > 0 ? { beamSymbolMap } : {}),
    ...(doorSymbolId ? { doorSymbolId } : {}),
    ...(doubleDoorSymbolId ? { doubleDoorSymbolId } : {}),
    ...(revitCatalog?.singleLeafDoorSymbolIds?.length ? { singleLeafDoorSymbolIds: revitCatalog.singleLeafDoorSymbolIds } : {}),
    ...(hasSymbol(fireDoorSymbolId) ? { fireDoorSymbolId } : {}),
    ...(Object.keys(doorSymbolMap).length > 0 ? { doorSymbolMap } : {}),
    ...(windowSymbolId ? { windowSymbolId } : {}),
    ...(hasSymbol(louverWindowSymbolId) ? { louverWindowSymbolId } : {}),
    ...specialtySources,
    ...(hasSymbol(revitCatalog?.fireShutterWallTypeId) ? { fireShutterWallTypeId: revitCatalog.fireShutterWallTypeId }
      : !isLiveCatalog ? { fireShutterWallTypeId: allocSynthetic() } : {}),
    ...(hasSymbol(revitCatalog?.curtainEntranceHostWallTypeId) ? { curtainEntranceHostWallTypeId: revitCatalog.curtainEntranceHostWallTypeId }
      : !isLiveCatalog && wallThicknessRules.length ? { curtainEntranceHostWallTypeId: wallThicknessRules[0].wallTypeId } : {}),
    ...(Object.keys(windowSymbolMap).length > 0 ? { windowSymbolMap } : {}),
    ...(curtainWallTypeId ? { curtainWallTypeId } : {}),
    ...(railingTypeId ? { railingTypeId } : {}),
    ...(hasSymbol(revitCatalog?.railingCurbWallTypeId) && {
      railingCurbWallTypeId: revitCatalog.railingCurbWallTypeId,
      railingCurbHeightMm: revitCatalog.railingCurbHeightMm,
      railingCurbThicknessMm: revitCatalog.railingCurbThicknessMm
    }),
    ...(floorTypeId ? { floorTypeId, floorStructural: true } : {}),
    ...(roofTypeId ? { roofTypeId, ensureWallCutsRoof: true } : {}),
    ...(stairTypeId ? { stairTypeId } : {}),
    collapseDoubleLineRailings: true,
    chainRailingSegments: true,
    decomposeDoorWindowCombos: true,
    emitJoinGeometry: options.emitJoinGeometry !== false,
    wallDisallowJoin: options.wallDisallowJoin !== false,
    beamDisallowJoin: options.beamDisallowJoin !== false,
    ...(options.solverDefaults || {}),
    facadeFinishZones: facadeOption('facadeFinishZones'),
    exteriorColumnFinishMaterialId: facadeOption('facadeDefaultColumnMaterialId', 'exteriorColumnFinishMaterialId'),
    exteriorBeamFinishMaterialId: facadeOption('facadeDefaultBeamMaterialId', 'exteriorBeamFinishMaterialId'),
    paintBeamSoffits: facadeOption('paintFacadeBeamSoffits', 'paintBeamSoffits'),
    paintColumnRevealCheeks: facadeOption('paintFacadeColumnRevealCheeks', 'paintColumnRevealCheeks')
  };

  // Build per-floor configs from bound levels
  const parapetHeights = [...new Set((semanticReport?.guardrailsAndParapets?.heightCallouts ?? [])
    .filter(callout => callout.kind === 'parapet' && callout.heightMm >= 900 && callout.heightMm <= 1500)
    .map(callout => callout.heightMm))];
  const semanticParapetHeightMm = options.semanticParapetHeightMm ??
    options.solverDefaults?.semanticParapetHeightMm ?? (parapetHeights.length === 1 ? parapetHeights[0] : undefined);
  const floorConfigs = {};
  for (const lv of boundLevels) {
    floorConfigs[lv.floorKey] = {
      levelId: lv.levelId,
      ...(lv.isRoof !== undefined && { isRoof: lv.isRoof }),
      ...(lv.isRoof && Number.isFinite(semanticParapetHeightMm) && { semanticParapetHeightMm }),
      ...(lv.topLevelId ? { topLevelId: lv.topLevelId } : {}),
      levelElevationMm: lv.elevationMm,
      heightMm: lv.heightToNextMm && lv.heightToNextMm >= 1800 && lv.heightToNextMm <= 12000
        ? lv.heightToNextMm
        : (options.defaultFloorHeightMm ?? 3600),
      ...(options.floorConfigs?.[lv.floorKey] || {})
    };
  }

  return {
    catalogMode: isLiveCatalog ? 'live_revit_catalog' : 'dry_run_synthetic',
    readyForLiveRevitExecution: isLiveCatalog && catalogGaps.length === 0 && boundLevels.every(l => !l.isSyntheticLevelId),
    boundLevels,
    solverDefaults,
    floorConfigs,
    beamSymbolId,
    beamSymbolMap,
    columnSymbolId,
    columnSymbolMap,
    stairTypeId,
    ...(options.bindMepTypes || revitCatalog?.mep ? { mep: bindMepCatalog(isLiveCatalog ? revitCatalog : null, allocSynthetic) } : {}),
    defaultFoundationSymbolId: isLiveCatalog ? bindingId(revitCatalog?.defaultFoundationSymbolId) : allocSynthetic(),
    foundationSymbolMap: { ...revitCatalog?.foundationSymbolMap },
    wallFoundationTypeId: bindingId(revitCatalog?.wallFoundationTypeId),
    pileFoundationSymbolIds: revitCatalog?.pileFoundationSymbolIds ?? [],
    catalogGaps
  };
}

// ---------------------------------------------------------------------------
// 5. Staged Dependency-Ordered Plan Packager + 100% validateOperations() Gate
// ---------------------------------------------------------------------------

function collectOpAliasRefs(op) {
  const refs = new Set();
  const walk = (v) => {
    if (typeof v === 'string' && v.startsWith('@') && v.length > 1) refs.add(v.slice(1));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  for (const [k, v] of Object.entries(op)) {
    if (k === 'id' || k === 'operationType') continue;
    walk(v);
  }
  return refs;
}

function refineFloorRailings(floor, autoSlabs) {
  const operations = (floor.stagedBatches ?? []).flatMap(batch => batch.operations ?? []);
  const railings = operations.filter(op => op.operationType === 'create_railing');
  if (!railings.length) return;
  const { floorKey } = floor;
  const { levelId } = railings[0];
  // The roof map includes the profiles referenced by terraceParapetRequirements.
  const profiles = [...operations, ...(autoSlabs?.floorOpsByFloor.get(floorKey) ?? []),
    ...(autoSlabs?.roofOpsByFloor.get(floorKey) ?? [])].filter(op => op.levelId === levelId &&
      (op.operationType === 'create_floor' || op.operationType === 'create_footprint_roof'));
  profiles.push(...(autoSlabs?.inferredRoofDecksByFloor.get(floorKey) ?? []));
  const walls = (floor.floorBoundaryWalls ?? operations).filter(op => op.operationType === 'create_wall' &&
    op.start && op.end && !op.id?.startsWith('curb_'))
    .map(op => ({ x1: op.start.xMm, y1: op.start.yMm, x2: op.end.xMm, y2: op.end.yMm }));
  const rejectedPaths = unsupportedRailingPaths(railings.map(rail => rail.path), profiles, walls);
  const removedIds = new Set();
  for (const rail of railings) {
    if (!rejectedPaths.has(rail.path)) continue;
    removedIds.add(rail.id);
    for (const id of rail.dependencies ?? []) {
      if (id.startsWith('curb_')) removedIds.add(id);
    }
  }
  for (const batch of floor.stagedBatches) {
    batch.operations = batch.operations.filter(op => !removedIds.has(op.id) &&
      ![...collectOpAliasRefs(op)].some(id => removedIds.has(id)));
  }
  Object.assign(floor.topologySummary, {
    railingPathCount: floor.topologySummary.railingPathCount - rejectedPaths.size,
    filteredNonEdgeRailingPaths: rejectedPaths.size,
    ...summarizeRailingCurbs(floor.stagedBatches.flatMap(batch => batch.operations))
  });
}

/**
 * Split orchestrated operations into 5 clean BIM execution stages while preserving
 * strict intra-batch @id referential integrity, and validate 100% of batches via
 * `validateOperations()`.
 */
function planLouverPattern(semanticReport, revitCatalog, options) {
  if (options.autoConfigureLouverPattern === false || !(semanticReport?.openings?.louverTypeCount > 0)) {
    return { operations: [] };
  }
  const catalogId = revitCatalog?.louverMaterialId;
  const materialId = options.louverMaterialId ?? catalogId;
  if (!Number.isSafeInteger(materialId) || materialId <= 0) {
    return { operations: [], warning: '门窗表检测到百叶，但未配置明确的百叶材质 ID（louverMaterialId），已跳过水平填充图案绑定。' };
  }
  if (materialId === catalogId && revitCatalog?.louverMaterialHasModelPattern === true) return { operations: [] };
  const patternId = 'pat_louver_horizontal_150';
  return { operations: [
    {
      operationType: 'create_fill_pattern', id: patternId, target: 'Model',
      name: options.louverPatternName ?? '铝合金百叶水平条纹-150mm', gridSpacingMm: 150, angleDegrees: 0
    },
    {
      operationType: 'set_material_appearance', id: 'mat_louver_pattern_bind', materialId,
      surfaceForegroundPatternId: `@${patternId}`,
      ...(options.louverColor !== undefined && { color: options.louverColor }),
      ...(options.louverPatternColor !== undefined && { surfacePatternColor: options.louverPatternColor })
    }
  ] };
}

export function buildLouverPatternOperations(semanticReport, revitCatalog, options = {}) {
  return planLouverPattern(semanticReport, revitCatalog, options).operations;
}

function compileFacadeStage(semanticReport, revitCatalog, input) {
  if (input.facadeMaterialStage === undefined) return null;
  const {wallRoutes = [], ...options} = facadeMaterialStageOptions.parse(input.facadeMaterialStage);
  const {catalog} = options;
  const catalogPin = revitCatalog?.metadata;
  if (catalogPin?.documentIdentity !== catalog.documentIdentity ||
      (catalogPin.documentRevision !== undefined && catalogPin.documentRevision !== catalog.documentRevision))
    throw new Error('Facade materials require an explicit CAD catalog and reviewed evidence for the same document session and revision.');
  const basicTypes = new Set(catalog.wallTypes.filter(type => type.kind === 'Basic').map(type => type.id));
  if (wallRoutes.some(route => !basicTypes.has(route.sourceWallTypeId)))
    throw new Error('Every facade wall route requires a reviewed basic source wall type.');
  return {...buildFacadeMaterialStage({semanticReport, ...options}), wallRoutes};
}

function routeFacadeWalls(batches, facadeStage) {
  const producers = new Map(facadeStage.operations
    .filter(op => op.operationType === 'duplicate_type').map(op => ['@' + op.id, op.sourceTypeId]));
  const replacements = new Map();
  for (const route of facadeStage.wallRoutes ?? []) {
    const candidates = batches.filter(batch => batch.floorKey === route.floorKey)
      .flatMap(batch => batch.operations.filter(op => op.operationType === 'create_wall' && op.id === route.operationId));
    const op = candidates[0];
    if (candidates.length !== 1 || replacements.has(op) || op.wallTypeId !== route.sourceWallTypeId)
      throw new Error('Facade wall route must match one unchanged wall by floor, operation ID and source wall type.');
    const target = route.role === 'interior' ? facadeStage.interiorWallTypeId
      : facadeStage.finishBindings.find(binding => binding.key === route.finishKey)?.exteriorWallTypeRef;
    if (!(Number.isSafeInteger(target) && target > 0) && !producers.has(target))
      throw new Error('Facade wall route has no reviewed destination type.');
    replacements.set(op, {...op, wallTypeId: target, ...(route.role === 'exterior' && {flip: route.flip})});
  }
  for (const batch of batches) {
    batch.operations = batch.operations.map(op => replacements.get(op) ?? op);
    if (batch.operations.some(op => op.operationType === 'create_wall' && producers.has(op.wallTypeId)))
      batch.selfContained = false;
  }
  return producers;
}

export function buildStagedExecutionPlan({
  datumResult,
  orchestrationResult,
  autoSlabs,
  mepStageResult,
  deliveryStageResult,
  foundationStage,
  openingTypePlan,
  louverPatternOperations = [],
  familyOperations = [],
  structuralCopyOperations = [],
  deduplicateNestedShaftOpenings = false,
  curtainTypeSetup = null,
  facadeStage = null,
  maxOpsPerBatch = 900,
  includeOperations = true
}) {
  const stageBuckets = [
    { key: '01_datums', title: '标高与轴网基准 (Datums)', batches: [] },
    { key: '02_structure', title: '主体结构 (Foundations, Columns & Beams)', batches: [...(foundationStage?.batches ?? [])] },
    { key: '03_architecture', title: '建筑围护与门窗洞口 (Walls, Curtain Walls, Openings, Railings)', batches: [...(openingTypePlan?.batches ?? [])] },
    { key: '04_stairs_and_shafts', title: '楼梯与竖向井道 (Stairs & Shaft Openings)', batches: [] },
    { key: '05_rooms', title: '室内空间房间 (Architectural Rooms)', batches: [] },
    { key: '06_mep', title: '机电管综自动连接 (MEP Runs & Fittings)', batches: mepStageResult?.batches ?? [] },
    { key: '07_delivery', title: '交付视图与明细表 (Views, Schedules & Sheets)', batches: deliveryStageResult?.batches ?? [] }
  ];

  // Stage 1: Datums
  if ((datumResult?.operations || []).length > 0) {
    const batches = splitFloorOperationsIntoBatches(datumResult.operations, 'DATUMS', maxOpsPerBatch);
    for (const b of batches) stageBuckets[0].batches.push({ ...b, floorKey: 'DATUMS' });
  }

  if (facadeStage?.operations.length) {
    if (facadeStage.operations.length > Math.min(maxOpsPerBatch, 1000))
      throw new Error('Facade materials must fit in one self-contained batch.');
    stageBuckets[2].batches.unshift({batchId:facadeStage.batchId, floorKey:'FACADE_MATERIALS',
      operations:facadeStage.operations, selfContained:true});
  }

  if (louverPatternOperations.length) {
    const batches = splitFloorOperationsIntoBatches(louverPatternOperations, 'MATERIALS', Math.max(2, maxOpsPerBatch));
    for (const batch of batches) stageBuckets[2].batches.push({ ...batch, floorKey: 'MATERIALS' });
  }
  if (curtainTypeSetup) {
    stageBuckets[2].batches.push({
      batchId: '03_architecture_curtain_type', floorKey: 'CURTAIN_TYPE', selfContained: true,
      operations: [curtainTypeSetup], operationTypes: { configure_curtain_wall_type: 1 }
    });
  }

  // Stage 2, 3, 5: Partition each floor's operations cleanly without ever breaking @id references
  const floors = [...(orchestrationResult?.floors || [])];
  const represented = new Set(floors.map(floor => floor.floorKey));
  for (const key of [...(autoSlabs?.floorOpsByFloor.keys() ?? []), ...(autoSlabs?.roofOpsByFloor.keys() ?? [])]) {
    if (!represented.has(key)) floors.push({ floorKey: key });
  }
  const packaged = new Set();
  const omittedAutoRoofJoins = new Map();
  for (const floor of floors) {
    const allFloorOps = [];
    for (const b of (floor.stagedBatches || [])) {
      if (Array.isArray(b.operations)) allFloorOps.push(...b.operations.filter(op =>
        !curtainTypeSetup || op.operationType !== 'configure_curtain_wall_type' || op.wallTypeId !== curtainTypeSetup.wallTypeId));
    }
    const { floorKey } = floor;
    const addAuto = autoSlabs && !packaged.has(floorKey);
    if (addAuto) {
      packaged.add(floorKey);
      allFloorOps.push(...(autoSlabs.floorOpsByFloor.get(floorKey) ?? []),
        ...(autoSlabs.roofOpsByFloor.get(floorKey) ?? []));
    }
    if (allFloorOps.length === 0) continue;

    // Identify which operation IDs are referenced by non-structural ops (e.g. join_geometry @col <-> @wall)
    const archReferencedIds = new Set();
    for (const op of allFloorOps) {
      if (op.operationType !== 'create_structural_beam' && op.operationType !== 'create_structural_column' && op.operationType !== 'create_room') {
        for (const ref of collectOpAliasRefs(op)) archReferencedIds.add(ref);
      }
    }

    const structOps = [];
    const archOps = [];
    const roomOps = [];

    for (const op of allFloorOps) {
      if (op.operationType === 'create_room') {
        roomOps.push(op);
      } else if (
        (op.operationType === 'create_structural_beam' || op.operationType === 'create_structural_column') &&
        (!op.id || !archReferencedIds.has(op.id))
      ) {
        structOps.push(op);
      } else {
        archOps.push(op);
      }
    }

    if (structOps.length > 0) {
      for (const b of splitFloorOperationsIntoBatches(structOps, `${floor.floorKey}-STRUCT`, maxOpsPerBatch)) {
        stageBuckets[1].batches.push({ ...b, floorKey: floor.floorKey });
      }
    }
    if (archOps.length > 0) {
      const batchKey = `${floorKey}-ARCH`;
      const availableIds = new Set(archOps.map(op => op.id));
      for (const join of (addAuto ? autoSlabs.joinOpsByFloor.get(floorKey) ?? [] : [])) {
        // A join merges its wall and roof dependency groups. Keep the join
        // only when the merged group can still fit in a self-contained batch.
        if ([...collectOpAliasRefs(join)].every(ref => availableIds.has(ref)) &&
            (archOps.length < maxOpsPerBatch ||
             splitFloorOperationsIntoBatches([...archOps, join], batchKey, maxOpsPerBatch)
               .every(batch => batch.selfContained))) {
          archOps.push(join);
        } else {
          omittedAutoRoofJoins.set(floorKey, (omittedAutoRoofJoins.get(floorKey) ?? 0) + 1);
        }
      }
      for (const b of splitFloorOperationsIntoBatches(archOps, batchKey, maxOpsPerBatch)) {
        stageBuckets[2].batches.push({ ...b, floorKey: floor.floorKey });
      }
    }
    if (roomOps.length > 0) {
      const floorWalls = archOps.filter(op => op.operationType === 'create_wall');
      const floorCols = structOps.filter(op => op.operationType === 'create_structural_column');
      const healedRooms = dedupeAndNudgeRooms(roomOps, floorWalls, floorCols);
      for (const b of splitFloorOperationsIntoBatches(healedRooms.operations, `${floor.floorKey}-ROOMS`, maxOpsPerBatch)) {
        stageBuckets[4].batches.push({ ...b, floorKey: floor.floorKey });
      }
    }
  }

  // Stage 4: Stairs & Shaft Openings (each create_stair MUST be isolated in its own batch because native StairsEditScope is atomic)
  const stairBatches = orchestrationResult?.stairReport?.stagedBatches || [];
  const nonStairStage4Ops = [];
  const deduplicatedShaftOpeningIds = [];
  for (const b of stairBatches) {
    for (const op of (b.operations || [])) {
      if (op?.operationType === 'create_stair') {
        stageBuckets[3].batches.push({
          floorKey: 'STAIRS',
          summary: `Atomic stair scope (${op.id || 'stair'})`,
          operations: [op],
          operationTypes: { create_stair: 1 }
        });
      } else if (deduplicateNestedShaftOpenings && op?.operationType === 'create_opening' && autoSlabs?.nestedShaftOpeningIds?.has(op.id)) {
        deduplicatedShaftOpeningIds.push(op.id);
      } else if (op) {
        nonStairStage4Ops.push(op);
      }
    }
  }
  if (nonStairStage4Ops.length > 0) {
    const openingBatches = splitFloorOperationsIntoBatches(nonStairStage4Ops, 'SHAFTS', maxOpsPerBatch);
    for (const ob of openingBatches) stageBuckets[3].batches.push({ ...ob, floorKey: 'SHAFTS' });
  }

  if (familyOperations.length) {
    stageBuckets.unshift({
      key: '00_families',
      title: 'Registered family loads (rebuild catalog and plan afterward)',
      batches: [{ floorKey: 'FAMILIES', operations: familyOperations, operationTypes: { load_family: familyOperations.length } }]
    });
  }
  if (structuralCopyOperations.length) {
    stageBuckets.find(stage => stage.key === '02_structure').batches.unshift({
      batchId: '02_structure_batch_00_struct_types', floorKey: 'STRUCT_TYPES', operations: structuralCopyOperations,
      operationTypes: { duplicate_type: structuralCopyOperations.length }, selfContained: true
    });
  }
  // Ensure every create_family_instance mark is globally unique across all stages/floors
  // Keep the suffix non-numeric so Revit's Mark increment does not collide with it.
  const globalUsedMarks = new Set();
  for (const st of stageBuckets) {
    for (const b of st.batches) {
      for (const op of (b.operations || [])) {
        if (op?.operationType !== 'create_family_instance' || typeof op.mark !== 'string' || !op.mark.trim()) continue;
        const base = op.mark.trim();
        let candidate = base;
        if (globalUsedMarks.has(candidate.toUpperCase())) {
          for (let seq = 2; ; seq++) {
            candidate = `${base}#${seq}x`;
            if (!globalUsedMarks.has(candidate.toUpperCase())) break;
          }
          op.mark = candidate;
        }
        globalUsedMarks.add(candidate.toUpperCase());
      }
    }
  }

  const facadeTypeSources = facadeStage
    ? routeFacadeWalls(stageBuckets.find(stage => stage.key === '03_architecture').batches, facadeStage)
    : new Map();

  // Run mandatory validateOperations() gate across EVERY batch of EVERY stage
  let totalBatches = 0;
  let passedBatches = 0;
  let totalOperations = 0;
  let validatedOperations = 0;
  const validationErrors = [];

  const stages = stageBuckets.map((st) => {
    let stageOps = 0;
    let stageValidOps = 0;
    let standardBatchIndex = 0;
    const validatedBatches = st.batches.map((b, idx) => {
      totalBatches++;
      const ops = b.operations || [];
      totalOperations += ops.length;
      stageOps += ops.length;
      let valid = true;
      let errorMessage = null;
      try {
        // The runner substitutes the audited native type before it sends this batch.
        const previewOps = st.key === '03_architecture' && facadeTypeSources.size
          ? ops.map(op => op.operationType === 'create_wall' && facadeTypeSources.has(op.wallTypeId)
            ? {...op, wallTypeId: facadeTypeSources.get(op.wallTypeId)} : op)
          : ops;
        validateOperations(previewOps);
        passedBatches++;
        validatedOperations += ops.length;
        stageValidOps += ops.length;
      } catch (err) {
        valid = false;
        errorMessage = err.message;
        validationErrors.push({ stage: st.key, batchIndex: idx + 1, floorKey: b.floorKey, error: err.message });
      }
      const batchId = b.batchId ?? `${st.key}_batch_${String(++standardBatchIndex).padStart(2, '0')}`;
      const base = {
        batchId,
        floorKey: b.floorKey,
        summary: b.summary,
        operationCount: ops.length,
        selfContained: b.selfContained !== false,
        valid,
        ...(errorMessage ? { validationError: errorMessage } : {}),
        operationTypes: b.operationTypes || {}
      };
      return includeOperations ? { ...base, operations: ops } : base;
    });

    return {
      stageKey: st.key,
      title: st.title,
      batchCount: validatedBatches.length,
      operationCount: stageOps,
      validatedOperationCount: stageValidOps,
      allBatchesValid: validatedBatches.every(b => b.valid),
      batches: validatedBatches
    };
  });

  return {
    summary: {
      stageCount: stages.filter(s => s.batchCount > 0).length,
      totalBatches,
      passedBatches,
      failedBatches: totalBatches - passedBatches,
      totalOperations,
      validatedOperations,
      passRatePct: totalOperations > 0 ? round2((validatedOperations / totalOperations) * 100) : 100,
      allValid: validationErrors.length === 0
    },
    validationErrors,
    stages,
    ...(facadeStage && {facadeMaterials: {
      batchId: facadeStage.operations.length ? facadeStage.batchId : null,
      documentIdentity: facadeStage.documentIdentity, expectedRevision: facadeStage.expectedRevision,
      finishBindings: facadeStage.finishBindings, interiorWallTypeId: facadeStage.interiorWallTypeId,
      louverMaterialRef: facadeStage.louverMaterialRef, louverDetected: facadeStage.louverDetected,
      unmappedFinishKeys: facadeStage.unmappedFinishKeys, wallRouteCount: facadeStage.wallRoutes?.length ?? 0
    }}),
    ...(omittedAutoRoofJoins.size && { omittedAutoRoofJoins: Object.fromEntries(omittedAutoRoofJoins) })
  };
}

// ---------------------------------------------------------------------------
// 6. Markdown Engineering Handover Report Renderer
// ---------------------------------------------------------------------------

export function renderBuildPipelineMarkdownReport(result) {
  const s = result.summary;
  const lines = [];
  lines.push('# 商业级 CAD → RVT 端到端自动建模流水线报告');
  lines.push('');
  lines.push(`- **生成时间 (UTC)**：\`${result.generatedAtUtc}\``);
  lines.push(`- **执行耗时**：\`${result.elapsedMs} ms\``);
  lines.push(`- **目录绑定模式**：\`${result.catalogBinding.catalogMode}\`（实机直接落模就绪：\`${result.catalogBinding.readyForLiveRevitExecution ? '是' : '否 — 需先绑定真实 Revit 目录'}\`）`);
  lines.push(`- **综合完整度评分**：**${s.completenessScore} / 100**`);
  lines.push(`- **总扫描图元**：\`${s.totalRecordsScanned.toLocaleString('en-US')}\`（\`${s.sourceFileCount}\` 份图纸文件）`);
  lines.push(`- **校验总操作数**：\`${s.validatedOperations.toLocaleString('en-US')} / ${s.totalOperations.toLocaleString('en-US')}\`（通过率 **${s.validationPassRatePct}%**，分 \`${s.totalBatches}\` 个自包含批次）`);
  lines.push('');

  lines.push('## 1. 多专业图纸自动识别（内容驱动，零文件名假设）');
  lines.push('');
  lines.push('| 文件 | 自动识别专业角色 | 置信度 | 图元数 | 墙/梁/柱/立面/楼梯/文字 |');
  lines.push('| :--- | :--- | :--- | ---: | :--- |');
  for (const src of result.classification.files) {
    const m = src.metrics || {};
    lines.push(`| \`${src.label}\` | \`${src.role}\` | ${src.confidence} | ${src.recordCount} | 墙:${m.wallEnts ?? 0} / 梁:${m.beamEnts ?? 0} / 柱:${m.colEnts ?? 0} / 立面:${m.elevLayerEnts ?? 0} / 梯:${m.stairEnts ?? 0} / 字:${m.textCount ?? 0} |`);
  }
  lines.push('');

  lines.push('## 2. 自动提取建筑标高表');
  lines.push('');
  lines.push(`来源：\`${result.levelTable.status}\`（共 ${result.levelTable.levelCount} 层，建筑总高 ${result.levelTable.totalBuildingHeightMm ?? '未知'} mm）`);
  lines.push('');
  lines.push('| 楼层 | 标高 (m) | 标高 (mm) | 层高 (mm) | 票数 | 置信度 |');
  lines.push('| :--- | ---: | ---: | ---: | ---: | :--- |');
  for (const lv of result.levelTable.levels) {
    lines.push(`| **${lv.floorKey}** | ${lv.elevationM.toFixed(3)} | ${lv.elevationMm} | ${lv.heightToNextMm ?? '—'} | ${lv.voteCount} | ${lv.confidence} |`);
  }
  lines.push('');

  lines.push('## 3. 跨专业全局轴网与配准精度');
  lines.push('');
  const g = result.globalGridTable || {};
  const anchorX = g.originGridX ?? g.anchor?.xLabel ?? '?';
  const anchorY = g.originGridY ?? g.anchor?.yLabel ?? '?';
  lines.push(`- **统一锚点**：\`${anchorX} × ${anchorY}\`（纵轴 \`${Object.keys(g.verticalMm || {}).length}\` 道 × 横轴 \`${Object.keys(g.horizontalMm || {}).length}\` 道）`);
  lines.push(`- **建筑平面配准**：\`${s.archCalibratedFloorCount} / ${s.archDetectedFloorCount}\` 层（最大残差 \`${s.archMaxResidualMm ?? '—'} mm\`）`);
  lines.push(`- **结构施工图配准**：\`${s.structAlignedFrameCount} / ${s.structDetectedFrameCount}\` 帧（融合 \`${s.structFusedFloorCount}\` 层，提取梁 \`${s.structBeamsExtracted}\` 道 / 发射 \`${s.structBeamsEmitted}\` 道）`);
  if (result.autoSlabsSummary) {
    lines.push(`- **自动楼板与屋顶**：楼板 ${s.autoFloorsEmitted}，屋顶 ${s.autoRoofsEmitted}，楼板内洞 ${s.autoInnerOpeningsNested}，屋顶墙连接 ${result.autoSlabsSummary.totalRoofJoinsEmitted}。`);
    for (const { floorKey, reasons } of result.autoSlabsSummary.unclosedFloors) {
      lines.push(`  - ${floorKey}：外围未闭合（${reasons.join(', ')}）。`);
    }
  }
  lines.push(`- **楼梯详图配准**：\`${s.stairAlignedFrameCount} / ${s.stairDetectedFrameCount}\` 帧（发射楼梯 \`${s.stairsEmitted}\` 套 + 井道洞口 \`${s.stairOpeningsEmitted}\` 个）`);
  lines.push('');

  lines.push('## 4. 分阶段执行计划与 `validateOperations()` 校验结果');
  lines.push('');
  lines.push('| 阶段 | 名称 | 批次数 | 操作数 | 校验状态 |');
  lines.push('| :--- | :--- | ---: | ---: | :--- |');
  for (const st of result.executionPlan.stages) {
    lines.push(`| \`${st.stageKey}\` | ${st.title} | ${st.batchCount} | ${st.operationCount} | ${st.allBatchesValid ? 'PASS (100%)' : 'FAIL'} |`);
  }
  lines.push('');

  if (s.mepSourceCount) {
    lines.push(`- **机电管综**：图纸 ${s.mepSourceCount} 份，直线段 ${s.mepRunsEmitted} 段，管件 ${s.mepFittingsEmitted} 个。`);
    if (!result.mepSummary.enabled) lines.push('- 机电阶段已禁用。');
    for (const row of result.mepSummary.sources) {
      const diagnostics = [
        row.skippedReason,
        row.omittedRunCount && `省略 ${row.omittedRunCount} 段（500 段上限 ${row.segmentLimitOmittedCount}，批次上限 ${row.batchLimitOmittedCount}）`,
        row.skippedJunctionCount && `跳过 ${row.skippedJunctionCount} 个连接节点`,
        row.xyBinding === 'assumed_project_mm' && '未匹配轴网，按项目 XY 毫米坐标处理'
      ].filter(Boolean);
      if (diagnostics.length) lines.push(`  - ${row.label}（${row.domain}）：${diagnostics.join('，')}。`);
    }
    lines.push('');
  }

  if (result.executionPlan.stages.find(stage => stage.stageKey === '07_delivery')?.operationCount) {
    const { planViewCount, view3dCount, sectionCount, scheduleCount, sheetCount } = result.deliverySummary;
    lines.push(`- **交付 (Delivery)**：平面 ${planViewCount}，三维 ${view3dCount}，剖面 ${sectionCount}，明细表 ${scheduleCount}，图纸 ${sheetCount}。`);
    lines.push('');
  }

  if (Array.isArray(result.floors) && result.floors.length > 0) {
    lines.push('## 5. 逐层跨专业工程量与门窗 BOM 对账');
    lines.push('');
    lines.push('| 楼层 | 配准残差 (mm) | 墙体 | 幕墙 | 建筑柱 | 结构梁 | 门窗 (求解/表预期) | 栏杆 | 房间 |');
    lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const fl of result.floors) {
      const ts = fl.topologySummary || {};
      const sf = fl.structuralFusion || {};
      const bom = fl.bomReconciliation || {};
      const res = Number.isFinite(fl.registration?.residualMaxMm) ? fl.registration.residualMaxMm.toFixed(2) : '—';
      lines.push(`| **${fl.floorKey}** | ${res} | ${ts.solvedWallCount ?? 0} | ${ts.emittedCurtainWallCount ?? 0} | ${ts.columnCount ?? 0} | ${sf.beamCount ?? 0} | ${bom.planSolvedTotal ?? ts.boundOpeningCount ?? 0} / ${bom.scheduleExpectedTotal ?? 0} | ${ts.railingPathCount ?? 0} | ${fl.detectedRoomLabelCount ?? 0} |`);
    }
    lines.push('');
    const coverage = result.openingCoverage;
    if (coverage?.inventoryExpectedCount > 0) {
      lines.push(`离线放置 ${coverage.placedCount} 处。按编号匹配门窗表及平面块参照 ${coverage.inventoryMatchedCount}/${coverage.inventoryExpectedCount}（${coverage.inventoryCoveragePct}%），其中逐层表列匹配 ${coverage.floorScheduleMatchedCount}/${coverage.floorScheduleExpectedCount}。地面层外门 ${coverage.groundFloorExteriorDoorCount ?? '未识别地面层'} 处，与垂直墙碰撞 ${coverage.perpendicularWallCollisionCount} 处。`, '');
    }
  }

  const warnings = [...(result.warnings ?? []), ...(result.openingTypeWarnings ?? [])];
  if (warnings.length) {
    lines.push('## 流水线提示', '', ...warnings.map(message => `- ${message}`), '');
  }
  if (result.blockers.length > 0) {
    lines.push('## 6. 商业级阻塞项与待补全清单');
    lines.push('');
    for (const blk of result.blockers) {
      lines.push(`- **[${blk.severity}]** (\`${blk.category}\`) ${blk.message}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 7. End-to-End Commercial Pipeline Entrypoint (`revit.cad.build_pipeline`)
// ---------------------------------------------------------------------------

async function discoverInputFiles(input, allowLocalFs) {
  const discovered = [];
  const pushFile = (p, label, explicitRole, { allowManifest = false } = {}) => {
    const ext = path.extname(p).toLowerCase();
    const isShardedManifest = allowManifest && path.basename(p).toLowerCase() === 'manifest.json';
    if (!['.jsonl', '.dwg', '.dxf'].includes(ext) && !isShardedManifest) return;
    discovered.push({
      path: path.resolve(p),
      label: label || (isShardedManifest ? path.basename(path.dirname(path.resolve(p))) : path.basename(p)),
      ext: isShardedManifest ? '.manifest' : ext,
      explicitRole: explicitRole || null
    });
  };

  if (typeof input.inputDir === 'string' && input.inputDir.trim()) {
    const dir = await fs.realpath(path.resolve(input.inputDir.trim()));
    if (!allowLocalFs) {
      const pkgRoot = path.resolve(import.meta.dirname, '..');
      const roots = (process.env.REVIT_AI_IMPORT_ROOTS || pkgRoot).split(path.delimiter).filter(Boolean);
      if (!roots.includes(pkgRoot)) roots.push(pkgRoot);
      const allowed = await Promise.all(roots.map(r => fs.realpath(r)));
      if (!allowed.some(root => within(root, dir))) {
        throw new Error('inputDir is outside the configured import roots. Place it in the workspace or configure REVIT_AI_IMPORT_ROOTS.');
      }
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const sorted = entries.filter(e => e.isFile()).map(e => e.name).sort();
    for (const name of sorted) {
      pushFile(path.join(dir, name), name, null);
    }
  }

  if (Array.isArray(input.files)) {
    for (const item of input.files) {
      if (typeof item === 'string' && item.trim()) {
        pushFile(item.trim(), null, null, { allowManifest: true });
      } else if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) {
        pushFile(item.path.trim(), item.label || null, item.role || null, { allowManifest: true });
      }
    }
  }

  // Deduplicate by resolved lowercase path on Windows
  const seen = new Set();
  const unique = [];
  for (const f of discovered) {
    const key = process.platform === 'win32' ? f.path.toLowerCase() : f.path;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(f);
  }

  // If both .dwg and .jsonl exist for the same stem, prefer already-extracted .jsonl unless extractDwg === true
  const jsonlStems = new Set(unique.filter(f => f.ext === '.jsonl').map(f => path.basename(f.path, '.jsonl').toLowerCase()));
  return unique.filter(f => f.ext === '.jsonl' || !jsonlStems.has(path.basename(f.path, f.ext).toLowerCase()) || input.extractDwg === true);
}

async function readJsonlFileRecords(filePath, allowLocalFs) {
  return (await readCadGeometrySource(filePath, { allowLocalFs })).records;
}

/**
 * End-to-end commercial CAD-to-BIM build pipeline:
 *   Discover/Extract -> Content-Classify -> Auto-Extract Levels & Semantics & Mapping Spec ->
 *   Orchestrate Arch + Struct + Stairs onto unified globalGridTable ->
 *   Compile MEP runs and fittings -> Emit self-contained stage plans ->
 *   100% validateOperations() -> Write manifest & report.
 */
export async function runCadBuildPipeline(input = {}, internalOptions = {}) {
  const startedAt = Date.now();
  const allowLocalFs = internalOptions.allowLocalFs === true;
  const allowArbitraryOutputDir = internalOptions.allowArbitraryOutputDir === true;

  // Step 1: Load all sources (either inline sourceRecords or discovered disk files)
  const loadedSources = [];
  const blockers = [];

  if (Array.isArray(input.sourceRecords) && input.sourceRecords.length > 0) {
    for (let i = 0; i < input.sourceRecords.length; i++) {
      const sr = input.sourceRecords[i];
      if (!sr || !Array.isArray(sr.records)) continue;
      loadedSources.push({
        label: sr.label || `source_${i + 1}`,
        path: sr.path || null,
        explicitRole: sr.role || null,
        records: sr.records
      });
    }
  } else {
    const files = await discoverInputFiles(input, allowLocalFs);
    if (files.length === 0) {
      throw Object.assign(new Error('No .jsonl, .dwg, or .dxf CAD files found in inputDir / files.'), { code: 'no_cad_inputs' });
    }
    for (const f of files) {
      if (f.ext === '.jsonl' || f.ext === '.manifest') {
        const records = await readJsonlFileRecords(f.path, allowLocalFs);
        loadedSources.push({ label: f.label, path: f.path, explicitRole: f.explicitRole, records });
      } else if ((f.ext === '.dwg' || f.ext === '.dxf') && input.extractDwg === true) {
        const pf = await runCadPreflight({ filePath: f.path, modelingGoal: 'general' });
        if (pf.userConfirmationGate?.blockedBy === 'coordinateSafety') {
          throw Object.assign(new Error(pf.userConfirmationGate.prompt), {
            code: 'cad_coordinate_shift_required', details: pf.coordinateSafety
          });
        }
        const extractedPath = pf?.sourceEvidence?.sharded && pf?.sourceEvidence?.manifestPath
          ? pf.sourceEvidence.manifestPath
          : pf?.sourceEvidence?.geometryJsonlPath;
        if (extractedPath) {
          const records = await readJsonlFileRecords(extractedPath, true);
          loadedSources.push({ label: f.label, path: extractedPath, explicitRole: f.explicitRole, records });
        } else {
          blockers.push({ severity: 'P0', category: 'dwg_extraction', message: `CAD 文件 ${f.label} 预检未产出 geometry.jsonl，跳过几何求解。` });
        }
      } else {
        blockers.push({ severity: 'P1', category: 'unextracted_dwg', message: `发现未提取的原始 CAD 文件 ${f.label}；请先运行 revit_cad_preflight 提取 geometry.jsonl 或传入 extractDwg: true。` });
      }
    }
  }

  if (loadedSources.length === 0) {
    throw Object.assign(new Error('No readable CAD primitive records were loaded.'), { code: 'empty_cad_records' });
  }

  // Step 2: Content-based multi-discipline auto-classification
  const classifiedFiles = [];
  const buildingSources = [];
  const byRole = {
    arch_plan: [],
    arch_elev_sec: [],
    arch_notes_schedule: [],
    arch_stair_detail: [],
    struct_framing: [],
    mep_plan: [],
    unknown: []
  };

  for (const src of loadedSources) {
    const cls = classifyCadSourceRecords(src.records, { label: src.label, path: src.path });
    const finalRole = src.explicitRole || cls.role;
    const entry = {
      ...cls,
      role: finalRole,
      roleOverridden: Boolean(src.explicitRole)
    };
    classifiedFiles.push(entry);
    if (!byRole[finalRole]) byRole.unknown.push(src);
    else byRole[finalRole].push(src);
    if (finalRole !== 'mep_plan') buildingSources.push(src);
  }

  // Fallback if no explicit arch_plan was classified (e.g. single small test file)
  if (byRole.arch_plan.length === 0 && byRole.unknown.length > 0) {
    byRole.arch_plan.push(...byRole.unknown);
  }

  const totalRecordsScanned = loadedSources.reduce((s, x) => s + x.records.length, 0);

  // Step 3: Unified cross-file semantic extraction & architectural layer mapping draft
  const allRecordsFlat = [];
  for (const src of buildingSources) {
    for (const r of src.records) allRecordsFlat.push({ ...r, __src: src.label });
  }
  const semanticReport = await extractCadSemantics({ primitives: allRecordsFlat, scopeOptions:input.scopeOptions });

  const archPlanRecords = byRole.arch_plan.flatMap(s => s.records);
  const mappingSpec = archPlanRecords.length > 0
    ? await draftCadMappingSpec({ primitives: archPlanRecords })
    : { detectedDisciplines: [], layerMapping: {}, suggestedWallThicknessRules: [] };

  // Step 4: Auto-extract building level table from elevation/section CAD (or fallback)
  const elevSourceRecords = byRole.arch_elev_sec.length > 0
    ? byRole.arch_elev_sec.flatMap(s => s.records)
    : allRecordsFlat;
  let levelTable = extractLevelTableFromElevations(elevSourceRecords);
  if (levelTable.levelCount === 0) {
    // Try scanning all records if dedicated elevation sheet yielded none
    if (byRole.arch_elev_sec.length > 0) {
      levelTable = extractLevelTableFromElevations(allRecordsFlat);
    }
  }
  if (levelTable.conflicts.length > 0) {
    for (const c of levelTable.conflicts) {
      blockers.push({
        severity: 'P1',
        category: 'elevation_conflict',
        message: `楼层 ${c.floorKey} 在立面/剖面中存在竞争标高：${c.selectedElevationMm}mm (${c.selectedVotes}票) vs ${c.competingElevationMm}mm (${c.competingVotes}票)，请人工复核。`
      });
    }
  }

  // Load optional external Revit catalog JSON
  let revitCatalog = input.revitCatalog ?? input.liveCatalog ?? null;
  if (!revitCatalog && typeof input.revitCatalogPath === 'string' && input.revitCatalogPath.trim()) {
    const rawCat = allowLocalFs
      ? await fs.readFile(path.resolve(input.revitCatalogPath.trim()), 'utf8')
      : await readCadText(input.revitCatalogPath.trim(), '.json');
    revitCatalog = JSON.parse(rawCat);
  }

  // If no elevation/section file produced levels, run lightweight frame detection on arch plans to synthesize fallback levels
  if (levelTable.levelCount === 0 && archPlanRecords.length > 0) {
    const probe = await orchestrateMultiStoryCad({
      primitives: archPlanRecords,
      solveFloors: false,
      includeOperations: false
    });
    const probeFloors = (probe.floors || []).map(f => f.floorKey);
    const {ambiguousPairs} = levelTable;
    levelTable = synthesizeFallbackLevels(probeFloors.length > 0 ? probeFloors : ['1F'], input.defaultFloorHeightMm ?? 3600);
    if (ambiguousPairs) levelTable.ambiguousPairs = ambiguousPairs;
    blockers.push({
      severity: 'P0',
      category: 'missing_elevation_drawings',
      message: `未检测到建筑立面/剖面标高标注，已按默认层高 ${input.defaultFloorHeightMm ?? 3600}mm 合成 ${levelTable.levelCount} 层占位标高，实机落模前必须补充立面/剖面图纸复核。`
    });
  }

  // Step 5: Resolve catalog bindings (live Revit IDs or dry-run synthetic IDs)
  const catalogBinding = resolveCatalogBindings(mappingSpec, semanticReport, levelTable.levels, revitCatalog, {
    ...input, bindMepTypes: byRole.mep_plan.length > 0 && input.autoConnectMep !== false
  });
  const facadeStage = compileFacadeStage(semanticReport, revitCatalog, input);
  if (facadeStage && facadeStage.louverMaterialRef === null && facadeStage.louverDetected)
    throw new Error('CAD louver evidence requires an explicit louverFinishKey and model pattern in the facade stage.');
  const louverPattern = facadeStage ? {operations:[]} : planLouverPattern(semanticReport, revitCatalog, input);
  const warnings = louverPattern.warning ? [louverPattern.warning] : [];
  const isLiveCatalog = catalogBinding.catalogMode === 'live_revit_catalog';
  const openingTypePlan = buildOpeningTypeCopyPlan({ semanticReport, revitCatalog, isLiveCatalog, options: input });

  for (const gap of catalogBinding.catalogGaps) {
    blockers.push({ severity: 'P1', category: 'revit_catalog_gap', message: gap });
  }
  if (catalogBinding.catalogMode === 'dry_run_synthetic') {
    blockers.push({
      severity: 'INFO',
      category: 'dry_run_catalog',
      message: '当前为离线预编译模式（dry_run_synthetic），使用确定性占位 ID 完成全楼拓扑校验；向真实 Revit 落模前请通过 --catalog / revitCatalog 绑定当前项目的原生族与类型 ID。'
    });
  }

  const catalogDiagnostics = revitCatalog?.catalogDiagnostics;
  const structuralMaterial = input.structuralMaterial ?? input.solverDefaults?.structuralMaterial;
  const explicitSteel = /^(?:pure[-_ ]?)?steel$/i.test(String(structuralMaterial ?? '').trim());
  const steelOnlyMembers = [
    ...(catalogDiagnostics?.beamSteelOnlyFallback === true ? ['矩形混凝土梁 .rfa'] : []),
    ...(catalogDiagnostics?.columnSteelOnlyFallback === true ? ['矩形混凝土柱 .rfa'] : [])
  ];
  if (!explicitSteel && steelOnlyMembers.length) {
    const message = `当前 Revit 目录仅有型钢备选族。提交前请载入${steelOnlyMembers.join('、')}族，然后重新获取目录。`;
    blockers.push({ severity: 'P1', category: 'revit_catalog_material_mismatch', message });
    catalogBinding.readyForLiveRevitExecution = false;
  }
  if (catalogDiagnostics?.interiorWallOnlyFallback === true) {
    const message = '当前 Revit 目录仅有内墙类型，外墙已回退到内墙类型。请载入适用的外墙类型并重新绑定。';
    blockers.push({ severity: 'P1', category: 'revit_catalog_gap', message });
  }

  // Step 6: Run unified multi-story Arch + Struct + Stair orchestration (zero manual calibration!)
  const structRecords = byRole.struct_framing.flatMap((s, i) =>
    s.records.map(r => ({...r, cadSourceIndex:i + 1})));
  const stairRecords = byRole.arch_stair_detail.flatMap(s => s.records);
  const scheduleRecords = byRole.arch_notes_schedule.flatMap(s => s.records);

  const archLevelsForOrch = catalogBinding.boundLevels.map(lv => ({
    floorKey: lv.floorKey,
    levelId: lv.levelId,
    topLevelId: lv.topLevelId,
    elevationMm: lv.elevationMm
  }));

  // Pre-merge schedule opening sill heights into solverDefaults so orchestrator applies them even when primitives are passed inline
  const scheduleAutoSillMap = {};
  const openingDimensionsByCode = {};
  const openingCodeAliases = {};
  for (const item of (semanticReport.openings?.inventory || [])) {
    if (!item.code) continue;
    const code = item.code.toUpperCase();
    if (Number.isFinite(item.sillHeightMm)) scheduleAutoSillMap[code] = item.sillHeightMm;
    openingDimensionsByCode[code] = { widthMm: item.widthMm, heightMm: item.heightMm,
      category: item.category, expectedLeafMode: item.expectedLeafMode };
    for (const alias of item.aliases ?? []) openingCodeAliases[alias] = code;
  }
  const mergedSolverDefaults = {
    ...catalogBinding.solverDefaults,
    deferRailingEdgeValidation: true,
    ...(input.filterStairTreadsAndArrows !== undefined && { filterStairTreadsAndArrows: input.filterStairTreadsAndArrows }),
    ...(input.stairBBoxes !== undefined && { stairBBoxes: input.stairBBoxes }),
    openingSillMap: { ...scheduleAutoSillMap, ...(catalogBinding.solverDefaults.openingSillMap || {}) },
    openingDimensionsByCode: { ...openingDimensionsByCode, ...catalogBinding.solverDefaults.openingDimensionsByCode },
    openingCodeAliases,
    plannedOpeningTypes: Object.fromEntries(openingTypePlan.typeBindings.map(binding =>
      [`${binding.category}:${binding.code}`, binding.sourceTypeId]))
  };

  let orchestrationResult = null;
  if (archPlanRecords.length > 0) {
    orchestrationResult = await orchestrateMultiStoryCad({
      primitives: archPlanRecords,
      semanticReport,
      ...(structRecords.length > 0 ? { structPrimitives: structRecords } : {}),
      ...(stairRecords.length > 0 ? { stairPrimitives: stairRecords } : {}),
      archLevels: archLevelsForOrch,
      beamSymbolMap: catalogBinding.beamSymbolMap,
      defaultBeamSymbolId: catalogBinding.beamSymbolId,
      columnSymbolMap: catalogBinding.columnSymbolMap,
      defaultColumnSymbolId: catalogBinding.columnSymbolId,
      emitStructuralColumns: input.emitStructuralColumns === true,
      stairTypeId: catalogBinding.stairTypeId,
      floorsFilter: input.floorsFilter,
      solveFloors: input.solveFloors !== false,
      autoPlaceRooms: input.autoPlaceRooms !== false,
      includeOperations: true,
      maxOpsPerBatch: input.maxOpsPerBatch ?? 900,
      solverDefaults: { ...mergedSolverDefaults, includeFloorBoundaryEvidence: input.autoCloseSlabsAndRoofs !== false },
      floorConfigs: catalogBinding.floorConfigs
    });
  } else {
    // Structural-only or stair-only edge case
    orchestrationResult = {
      status: 'no_arch_plans',
      globalGridTable: { verticalMm: {}, horizontalMm: {}, anchor: null },
      summary: {},
      floors: []
    };
    blockers.push({ severity: 'P0', category: 'missing_arch_plans', message: '未识别到建筑平面图，无法建立建筑主体墙柱与全局定位轴网。' });
  }

  const unresolvedBeamElevationCount = orchestrationResult.summary?.unresolvedBeamElevationCount ?? 0;
  if (unresolvedBeamElevationCount) {
    blockers.push({ severity:'P1', category:'beam_elevation_unresolved',
      message: `${unresolvedBeamElevationCount} 处梁标高缺少唯一依据，未生成对应梁。请按层核对标注归属和斜梁两端标高。` });
  }
  const curtainTypeId = revitCatalog?.curtainWallTypeId;
  let curtainTypeSetup = null;
  const unmatchedSpecialtyCount = (orchestrationResult.floors ?? [])
    .reduce((sum, floor) => sum + (floor.topologySummary?.openingMappingIssueCount ?? 0), 0);
  if (isLiveCatalog && unmatchedSpecialtyCount > 0) {
    const message = `有 ${unmatchedSpecialtyCount} 处门窗存在类型映射缺项或编号歧义，需核对编号并绑定相应原生族类型。`;
    blockers.push({ severity: 'P1', category: 'revit_catalog_gap', message });
    catalogBinding.catalogGaps.push(message);
    catalogBinding.readyForLiveRevitExecution = false;
  }
  if (catalogDiagnostics?.curtainWallBareDefault === true && Number.isSafeInteger(curtainTypeId) &&
      orchestrationResult.floors.some(floor => floor.stagedBatches?.some(batch => batch.operations?.some(op =>
        op.operationType === 'create_wall' && op.wallTypeId === curtainTypeId)))) {
    const mullionId = revitCatalog.defaultCurtainMullionTypeId;
    const checkedMullion = id => Number.isSafeInteger(id) && id > 0;
    const settings = {
      verticalGridLayout: 'maximum_spacing', verticalGridSpacingMm: 1500,
      horizontalGridLayout: 'maximum_spacing', horizontalGridSpacingMm: 2400,
      ...(checkedMullion(mullionId) && {
        verticalInteriorMullionTypeId: mullionId, horizontalInteriorMullionTypeId: mullionId,
        // A single bay can have no interior grid line. Its border still needs mullions.
        verticalBorder1MullionTypeId: mullionId, verticalBorder2MullionTypeId: mullionId,
        horizontalBorder1MullionTypeId: mullionId, horizontalBorder2MullionTypeId: mullionId
      }),
      ...(revitCatalog.curtainWallGridConfig ?? {}),
      ...(mergedSolverDefaults.curtainWallGridConfig ?? {})
    };
    const hasGrid = settings.verticalGridLayout !== 'none' && settings.horizontalGridLayout !== 'none';
    const hasInteriorMullions = checkedMullion(settings.verticalInteriorMullionTypeId) &&
      checkedMullion(settings.horizontalInteriorMullionTypeId);
    const hasBorderMullion = ['verticalBorder1MullionTypeId', 'verticalBorder2MullionTypeId',
      'horizontalBorder1MullionTypeId', 'horizontalBorder2MullionTypeId'].some(key => checkedMullion(settings[key]));
    if (hasGrid && hasInteriorMullions && hasBorderMullion) {
      curtainTypeSetup = { ...settings, id: 'cfg_curtain_wall', operationType: 'configure_curtain_wall_type', wallTypeId: curtainTypeId };
    } else {
      const message = '当前模板的默认幕墙类型没有网格和竖梃。提交幕墙前请提供可用的原生竖梃类型及网格配置，或重新绑定已配置的幕墙类型。';
      blockers.push({ severity: 'P1', category: 'revit_catalog_gap', message });
      catalogBinding.catalogGaps.push(message);
      catalogBinding.readyForLiveRevitExecution = false;
    }
  }

  const foundationStage = buildFoundationStageOperations({
    structRecordGroups: byRole.struct_framing.map(source => source.records),
    globalGridTable: orchestrationResult.globalGridTable,
    boundLevels: catalogBinding.boundLevels, revitCatalog: catalogBinding, isLiveCatalog, options: input
  });
  warnings.push(...foundationStage.warnings);
  blockers.push(...foundationStage.blockers);
  catalogBinding.catalogGaps.push(...foundationStage.catalogGaps);
  if (foundationStage.catalogGaps.length) catalogBinding.readyForLiveRevitExecution = false;

  const foundationInv = orchestrationResult?.structuralAlignment?.foundationInventory || (structRecords.length > 0 ? extractStructuralFoundations(structRecords) : null);

  // Step 7: Stage 1 Datum operations (Levels + Grids)
  const datumResult = buildDatumOperations(
    levelTable.levels,
    orchestrationResult.globalGridTable,
    revitCatalog,
    { gridMarginMm: input.gridMarginMm }
  );
  if (datumResult.redundantExistingLevelCount > 0) {
    const names = datumResult.redundantExistingLevels.map(l => `${l.name}(${l.elevationMm ?? '?'}mm)`).join('、');
    warnings.push(`检测到 ${datumResult.redundantExistingLevelCount} 个未匹配 CAD 楼层的样板冗余标高（${names}），建议复核或复用以避免干扰视图与标高吸附。`);
  }

  let autoSlabs;
  if (input.autoCloseSlabsAndRoofs !== false && input.solveFloors !== false) {
    const archFloorOperations = new Map();
    const boundaryWallsByFloor = new Map();
    const structFloorOperations = new Map();
    const floorOpeningCandidatesByFloor = new Map();
    const floorByLevelId = new Map(catalogBinding.boundLevels.map(({ levelId, floorKey }) => [levelId, floorKey]));
    for (const floor of orchestrationResult.floors ?? []) {
      const operations = (floor.stagedBatches ?? []).flatMap(batch => batch.operations ?? []);
      const key = floor.floorKey;
      // Stage 3 packages the generated sketch with the first frame. Later
      // frames contribute geometry but cannot supply aliases to that batch.
      const preceding = archFloorOperations.get(key);
      // Curtain walls use the same create_wall contract as solid walls.
      const architecture = operations.filter(op => op.operationType !== 'create_structural_beam' && !op.id?.startsWith('curb_'));
      archFloorOperations.set(key, [...(preceding ?? []), ...architecture.map(op =>
        preceding && op.operationType === 'create_wall' ? { ...op, id: undefined } : op)]);
      const boundaryWalls = (floor.floorBoundaryWalls ?? architecture).filter(op =>
        op.operationType === 'create_wall' && !op.id?.startsWith('curb_'));
      boundaryWallsByFloor.set(key, [...(boundaryWallsByFloor.get(key) ?? []), ...boundaryWalls]);
      const beams = operations.filter(op => op.operationType === 'create_structural_beam');
      beams.push(...(floor.beams ?? []).map(beam => ({ ...beam, operationType: 'create_structural_beam' })));
      for (const beam of beams) {
        const beamFloor = floorByLevelId.get(beam.levelId) ?? key;
        if (!structFloorOperations.has(beamFloor)) structFloorOperations.set(beamFloor, []);
        structFloorOperations.get(beamFloor).push(beam);
      }
      floorOpeningCandidatesByFloor.set(key, [...(floorOpeningCandidatesByFloor.get(key) ?? []),
        ...(floor.floorOpeningCandidates ?? [])]);
    }
    const floorsFilter = input.floorsFilter?.length
      ? new Set(input.floorsFilter.map(key => key.trim().toUpperCase())) : null;
    autoSlabs = synthesizeBuildingSlabsAndRoofs({
      boundLevels: catalogBinding.boundLevels,
      archFloorOperations,
      boundaryWallsByFloor,
      structFloorOperations,
      floorOpeningCandidatesByFloor,
      stairOpeningOperations: (orchestrationResult.stairReport?.stagedBatches ?? [])
        .flatMap(batch => batch.operations ?? []),
      floorTypeId: mergedSolverDefaults.floorTypeId,
      roofTypeId: mergedSolverDefaults.roofTypeId,
      floorStructural: mergedSolverDefaults.floorStructural,
      emitJoinGeometry: input.emitJoinGeometry !== false && mergedSolverDefaults.emitJoinGeometry !== false,
      options: {
        floorsFilter,
        mergeAdjacentContours: input.mergeAdjacentContours,
        emitTerraceRoofs: input.emitTerraceRoofs !== false,
        emitPenthouseCapRoofs: input.emitPenthouseCapRoofs !== false,
        includeSiteGround: input.includeSiteGround === true,
        siteGroundMarginMm: input.siteGroundMarginMm,
        siteGroundOffsetMm: input.siteGroundOffsetMm
      }
    });
    for (const floor of orchestrationResult.floors ?? []) {
      const decks = autoSlabs.inferredRoofDecksByFloor.get(floor.floorKey);
      const roofOptions = catalogBinding.floorConfigs[floor.floorKey];
      if (!decks?.length || roofOptions?.isRoof !== true || !floor.stagedBatches?.length) continue;
      const operations = floor.stagedBatches.flatMap(batch => batch.operations ?? []);
      const updated = applyInferredRoofParapetHeights(operations, decks, { ...mergedSolverDefaults, ...roofOptions });
      let offset = 0;
      for (const batch of floor.stagedBatches) {
        if (!batch.operations) continue;
        const end = offset + batch.operations.length;
        batch.operations = updated.slice(offset, end);
        offset = end;
      }
      if (floor.topologySummary) {
        floor.topologySummary.parapetWallCount += updated.filter((op, i) => op !== operations[i]).length;
      }
    }
  }
  for (const floor of orchestrationResult.floors ?? []) refineFloorRailings(floor, autoSlabs);

  const mepStageResult = await buildMepStageOperations({
    sources: byRole.mep_plan, catalogBinding, globalGridTable: orchestrationResult.globalGridTable, options: input
  });
  catalogBinding.catalogGaps.push(...mepStageResult.catalogGaps);
  if (mepStageResult.catalogGaps.length) catalogBinding.readyForLiveRevitExecution = false;
  for (const message of mepStageResult.catalogGaps) {
    blockers.push({ severity: 'P1', category: 'revit_catalog_gap', message });
  }
  const deliveryStageResult = buildDeliveryStageOperations({
    boundLevels: catalogBinding.boundLevels, globalGridTable: orchestrationResult.globalGridTable,
    revitCatalog, isLiveCatalog, options: input
  });
  warnings.push(...deliveryStageResult.warnings);

  // Step 8: Package dependency-ordered stages & run 100% validateOperations() gate
  const familyPlan = planCadFamilyAutoload({
    enabled: input.autoLoadFamilies === true,
    catalog: revitCatalog?.familyLibrary,
    missing: [
      ...(!explicitSteel && (catalogDiagnostics?.hasRectangularConcreteBeamFamily === false ||
        catalogDiagnostics?.hasConcreteBeamFamily === false || catalogDiagnostics?.beamSteelOnlyFallback || !revitCatalog?.defaultBeamSymbolId) ? ['concreteBeam'] : []),
      ...(!explicitSteel && (catalogDiagnostics?.hasRectangularConcreteColumnFamily === false ||
        catalogDiagnostics?.hasConcreteColumnFamily === false || catalogDiagnostics?.columnSteelOnlyFallback || !revitCatalog?.defaultColumnSymbolId) ? ['concreteColumn'] : []),
      ...((semanticReport?.openings?.doubleLeafDoorTypeCount ?? 0) > 0 && !revitCatalog?.doubleDoorSymbolId ? ['doubleDoor'] : []),
      ...(input.includeFoundations !== false && ((foundationInv?.pileCount ?? 0) > 0 || (foundationInv?.capCount ?? 0) > 0) &&
        (catalogDiagnostics?.hasIsolatedFoundationFamily === false || !revitCatalog?.defaultFoundationSymbolId) ? ['isolatedFoundation'] : [])
    ]
  });
  if (input.autoLoadFamilies === true && familyPlan.unresolved.length) {
    catalogBinding.readyForLiveRevitExecution = false;
    const labels = { concreteBeam: '矩形混凝土梁', concreteColumn: '矩形混凝土柱', doubleDoor: '双扇门（≥1400 mm）', isolatedFoundation: '独立基础／承台' };
    const reasons = { missing_asset: '注册目录无匹配资产', ambiguous_asset: '注册目录有多个匹配资产',
      unverified_library: '缺少已核验的族库快照', invalid_library: '族库记录或哈希无效' };
    for (const { kind, reason } of familyPlan.unresolved) {
      blockers.push({ severity: 'P1', category: 'revit_catalog_gap', message: `${labels[kind]}：${reasons[reason]}。` });
    }
  }
  const structuralBindings = [];
  const structuralCopies = new Map();
  const unresolvedStructuralPlacements = [];
  if (input.autoLoadFamilies === true && !familyPlan.operations.length) {
    const requests = orchestrationResult.structuralAlignment?.summary?.[structuralSectionRequestsKey] ?? {};
    const packaged = new Set((orchestrationResult.floors ?? []).flatMap(floor =>
      (floor.stagedBatches ?? []).flatMap(batch => (batch.operations ?? []).map(op => op.id))));
    for (const [placementId, request] of Object.entries(requests)) {
      if (!packaged.has(placementId)) continue;
      const source = revitCatalog?.structuralCopySources?.[request.sourceTypeId];
      const copy = source && createCadStructuralTypeCopy({ ...request, ...source });
      if (!copy || (!structuralCopies.has(copy.operation.id) && structuralCopies.size >= (input.maxOpsPerBatch ?? 900)) ||
          (structuralCopies.has(copy.operation.id) && structuralCopies.get(copy.operation.id).sourceTypeId !== copy.operation.sourceTypeId)) {
        unresolvedStructuralPlacements.push(placementId);
        continue;
      }
      structuralCopies.set(copy.operation.id, copy.operation);
      structuralBindings.push({ placementId, section: copy.binding });
    }
  }
  const executionPlan = buildStagedExecutionPlan({
    datumResult,
    orchestrationResult,
    autoSlabs,
    mepStageResult,
    deliveryStageResult,
    foundationStage,
    openingTypePlan,
    louverPatternOperations: louverPattern.operations,
    familyOperations: familyPlan.operations,
    structuralCopyOperations: [...structuralCopies.values()],
    curtainTypeSetup,
    facadeStage,
    deduplicateNestedShaftOpenings: input.deduplicateNestedShaftOpenings === true,
    maxOpsPerBatch: input.maxOpsPerBatch ?? 900,
    includeOperations: input.includeOperations !== false
  });

  const autoSlabsSummary = autoSlabs?.summary ?? null;
  for (const floor of autoSlabsSummary?.perFloor ?? []) {
    const omitted = executionPlan.omittedAutoRoofJoins?.[floor.floorKey] ?? 0;
    if (omitted) {
      floor.roofJoinsOmittedForBatching = omitted;
      floor.roofJoinsEmitted -= omitted;
      autoSlabsSummary.totalRoofJoinsEmitted -= omitted;
    }
  }

  // Compute commercial completeness score (0..100)
  let score = 0;
  if (byRole.arch_plan.length > 0) score += 25;
  if (levelTable.levelCount > 0 && levelTable.status === 'levels_extracted') score += 20;
  else if (levelTable.levelCount > 0) score += 8;
  if ((orchestrationResult.summary?.calibratedFrameCount || 0) > 0) score += 15;
  if (byRole.arch_notes_schedule.length > 0 || (semanticReport.openings?.distinctCodeCount || 0) > 0) score += 10;
  if ((orchestrationResult.summary?.structuralAlignedFrameCount || 0) > 0) score += 15;
  if ((orchestrationResult.summary?.stairFramesAligned || 0) > 0) score += 5;
  if (executionPlan.summary.allValid && executionPlan.stages.some(stage => stage.stageKey !== '07_delivery' && stage.operationCount)) score += 10;

  const archResiduals = (orchestrationResult.floors || [])
    .map(f => f.registration?.residualMaxMm)
    .filter(Number.isFinite);
  const archMaxResidualMm = archResiduals.length > 0 ? round2(Math.max(...archResiduals)) : null;

  const placementsByCode = new Map();
  const openingCoverage = { placedCount: 0, inventoryExpectedCount: 0, inventoryMatchedCount: 0,
    floorScheduleExpectedCount: 0, floorScheduleMatchedCount: 0, groundFloorExteriorDoorCount: null,
    perpendicularWallCollisionCount: 0 };
  const groundFloor = levelTable.levels.find(level => level.sortOrder === 1);
  for (const floor of orchestrationResult.floors ?? []) {
    const summary = floor.topologySummary;
    if (!summary) continue;
    openingCoverage.placedCount += summary.placedOpeningCount ?? 0;
    openingCoverage.perpendicularWallCollisionCount += summary.openingPerpendicularWallCollisionCount ?? 0;
    openingCoverage.floorScheduleExpectedCount += floor.bomReconciliation?.scheduleExpectedTotal ?? 0;
    openingCoverage.floorScheduleMatchedCount += floor.bomReconciliation?.placedMatchedQtyTotal ?? 0;
    if (floor.floorKey === groundFloor?.floorKey) openingCoverage.groundFloorExteriorDoorCount = summary.placedExteriorDoorCount;
    for (const [code, count] of Object.entries(summary.placedOpeningCountsByCode ?? {})) {
      placementsByCode.set(code, (placementsByCode.get(code) ?? 0) + count);
    }
  }
  for (const row of semanticReport.openings?.inventory ?? []) {
    const qty = Math.max(row.scheduleQty, row.planInsertCount);
    openingCoverage.inventoryExpectedCount += qty;
    openingCoverage.inventoryMatchedCount += Math.min(qty, placementsByCode.get(row.code) ?? 0);
  }
  openingCoverage.inventoryCoveragePct = openingCoverage.inventoryExpectedCount
    ? round2(100 * openingCoverage.inventoryMatchedCount / openingCoverage.inventoryExpectedCount) : null;
  openingCoverage.floorScheduleCoveragePct = openingCoverage.floorScheduleExpectedCount
    ? round2(100 * openingCoverage.floorScheduleMatchedCount / openingCoverage.floorScheduleExpectedCount) : null;

  const elapsedMs = Date.now() - startedAt;
  const result = {
    status: executionPlan.summary.allValid ? 'cad_build_pipeline_ready' : 'cad_build_pipeline_validation_failed',
    candidateOnly: true,
    generatedAtUtc: new Date().toISOString(),
    elapsedMs,
    warnings,
    ...(openingTypePlan.warnings.length > 0 && { openingTypeWarnings: openingTypePlan.warnings }),
    ...(structuralBindings.length > 0 && { structuralBindings }),
    ...(unresolvedStructuralPlacements.length > 0 && { unresolvedStructuralPlacements }),
    ...(openingTypePlan.typeBindings.length > 0 && { openingTypeBindings: openingTypePlan.typeBindings }),
    autoSlabsSummary,
    openingCoverage,
    mepSummary: mepStageResult.summary,
    deliverySummary: deliveryStageResult.summary,
    summary: {
      mepSourceCount: mepStageResult.summary.sourceCount,
      mepRunsEmitted: mepStageResult.summary.runsEmitted,
      mepFittingsEmitted: mepStageResult.summary.fittingsEmitted,
      autoFloorsEmitted: autoSlabsSummary?.totalFloorSlabsEmitted ?? 0,
      autoRoofsEmitted: autoSlabsSummary?.totalRoofsEmitted ?? 0,
      autoInnerOpeningsNested: autoSlabsSummary?.totalInnerOpeningsNested ?? 0,
      sourceFileCount: loadedSources.length,
      totalRecordsScanned,
      completenessScore: Math.min(100, score),
      levelCount: levelTable.levelCount,
      gridVerticalCount: Object.keys(orchestrationResult.globalGridTable?.verticalMm || {}).length,
      gridHorizontalCount: Object.keys(orchestrationResult.globalGridTable?.horizontalMm || {}).length,
      archDetectedFloorCount: orchestrationResult.summary?.detectedFrameCount ?? 0,
      archCalibratedFloorCount: orchestrationResult.summary?.calibratedFrameCount ?? 0,
      archSolvedFloorCount: orchestrationResult.summary?.solvedFloorCount ?? 0,
      archMaxResidualMm,
      structDetectedFrameCount: orchestrationResult.structuralAlignment?.summary?.detectedFrameCount ?? 0,
      structAlignedFrameCount: orchestrationResult.structuralAlignment?.summary?.alignedFrameCount ?? 0,
      structFusedFloorCount: orchestrationResult.structuralAlignment?.summary?.fusedFloorCount ?? 0,
      structBeamsExtracted: orchestrationResult.summary?.structuralBeamsExtracted ?? 0,
      structBeamsEmitted: orchestrationResult.summary?.structuralBeamsEmitted ?? 0,
      unresolvedBeamElevationCount,
      structFoundationPileCount: foundationInv?.pileCount ?? 0,
      structFoundationCapCount: foundationInv?.capCount ?? 0,
      structFoundationCapsEmitted: foundationStage.operations.length,
      stairDetectedFrameCount: orchestrationResult.summary?.stairFramesDetected ?? 0,
      stairAlignedFrameCount: orchestrationResult.summary?.stairFramesAligned ?? 0,
      stairsEmitted: orchestrationResult.summary?.stairsEmitted ?? 0,
      stairOpeningsEmitted: orchestrationResult.summary?.stairOpeningsEmitted ?? 0,
      scheduleRecordsCount: scheduleRecords.length,
      distinctOpeningCodes: semanticReport.openings?.distinctCodeCount ?? 0,
      autoSillCodeCount: Object.keys(scheduleAutoSillMap).length,
      totalBatches: executionPlan.summary.totalBatches,
      totalOperations: executionPlan.summary.totalOperations,
      validatedOperations: executionPlan.summary.validatedOperations,
      validationPassRatePct: executionPlan.summary.passRatePct,
      allBatchesValid: executionPlan.summary.allValid,
      blockerCount: blockers.length
    },
    classification: {
      roleCounts: Object.fromEntries(Object.entries(byRole).map(([k, v]) => [k, v.length])),
      files: classifiedFiles
    },
    levelTable,
    globalGridTable: orchestrationResult.globalGridTable,
    catalogBinding: {
      catalogMode: catalogBinding.catalogMode,
      readyForLiveRevitExecution: catalogBinding.readyForLiveRevitExecution,
      documentIdentity: revitCatalog?.metadata?.documentIdentity ?? null,
      boundLevelCount: catalogBinding.boundLevels.length,
      boundLevels: catalogBinding.boundLevels,
      wallThicknessRulesCount: catalogBinding.solverDefaults.wallThicknessRules?.length ?? 0,
      catalogGapCount: catalogBinding.catalogGaps.length,
      catalogGaps: catalogBinding.catalogGaps
    },
    expectedScopeLedger: semanticReport.expectedScopeLedger,
    semanticHighlights: {
      distinctOpeningCodes: semanticReport.openings?.distinctCodeCount ?? 0,
      openingCategoryTotals: semanticReport.openings?.categoryTotals ?? {},
      facadeMaterialCount: semanticReport.facadeMaterials?.detectedMaterialCount ?? 0,
      guardrailCalloutCount: semanticReport.guardrailsAndParapets?.guardrailCalloutCount ?? 0,
      roomLabelCount: semanticReport.rooms?.detectedLabelCount ?? 0,
      commercialRequirements: semanticReport.commercialRequirements ?? []
    },
    foundationInventory: foundationInv ? {
      pileCount: foundationInv.pileCount,
      capCount: foundationInv.capCount,
      distinctCalloutCodes: foundationInv.distinctCalloutCodes,
      pileDiametersMm: foundationInv.pileDiametersMm,
      alignedCapCount: foundationStage.alignedCapCount,
      skippedCapCount: foundationStage.skippedCapCount,
      resolvedCapSpec: foundationStage.resolvedCapSpec,
      explicitElevationMm: Number.isFinite(input.foundationElevationMm) ? input.foundationElevationMm : null,
      blockers: foundationStage.blockers.filter(blocker => blocker.category === 'structural_foundation_spec').map(blocker => blocker.message)
    } : null,
    floors: (orchestrationResult.floors || []).map(f => ({
      floorKey: f.floorKey,
      rawTitle: f.rawTitle,
      recordCount: f.recordCount,
      registration: f.registration,
      detectedRoomLabelCount: f.detectedRoomLabelCount,
      topologySummary: f.topologySummary,
      structuralFusion: f.structuralFusion,
      bomReconciliation: f.bomReconciliation,
      solveError: f.solveError
    })),
    executionPlan,
    blockers
  };

  // Step 9: Optional disk artifact export (manifest.json + report.md + stages/*.json)
  let writtenArtifacts = null;
  if (typeof input.outputDir === 'string' && input.outputDir.trim()) {
    const markdown = renderBuildPipelineMarkdownReport(result);
    if (allowArbitraryOutputDir) {
      const outDir = path.resolve(input.outputDir.trim());
      const stagesDir = path.join(outDir, 'stages');
      await fs.mkdir(stagesDir, { recursive: true });
      const stageFiles = [];
      for (const st of executionPlan.stages) {
        for (const b of st.batches) {
          if (!Array.isArray(b.operations)) continue;
          const filePath = path.join(stagesDir, `${b.batchId}.json`);
          await fs.writeFile(filePath, JSON.stringify({
            batchId: b.batchId,
            stageKey: st.stageKey,
            floorKey: b.floorKey,
            summary: b.summary,
            catalogMode: catalogBinding.catalogMode,
            readyForLiveRevitExecution: catalogBinding.readyForLiveRevitExecution,
            operationCount: b.operationCount,
            valid: b.valid,
            operations: b.operations
          }, null, 2), 'utf8');
          stageFiles.push(filePath);
        }
      }
      // Write compact manifest (operations stripped to keep manifest lightweight & readable)
      const compactManifest = {
        ...result,
        executionPlan: {
          ...executionPlan,
          stages: executionPlan.stages.map(st => ({
            ...st,
            batches: st.batches.map(({ operations: _ops, ...meta }) => meta)
          }))
        }
      };
      const manifestPath = path.join(outDir, 'manifest.json');
      const reportPath = path.join(outDir, 'report.md');
      await fs.writeFile(manifestPath, JSON.stringify(compactManifest, null, 2), 'utf8');
      await fs.writeFile(reportPath, markdown, 'utf8');
      writtenArtifacts = { outputDir: outDir, manifestPath, reportPath, stageFileCount: stageFiles.length };
    } else {
      // MCP-sandboxed export strictly inside package exports/ directory
      const base = input.outputDir.trim();
      const manifestPath = await writeNewArtifact(path.join(base, 'manifest.json'), JSON.stringify({
        ...result,
        executionPlan: {
          ...executionPlan,
          stages: executionPlan.stages.map(st => ({
            ...st,
            batches: st.batches.map(({ operations: _ops, ...meta }) => meta)
          }))
        }
      }, null, 2), '.json');
      const reportPath = await writeNewArtifact(path.join(base, 'report.md'), markdown, '.md');
      const stageFiles = [];
      for (const st of executionPlan.stages) {
        for (const b of st.batches) {
          if (!Array.isArray(b.operations)) continue;
          const sp = await prepareArtifactPath(path.join(base, 'stages', `${b.batchId}.json`), '.json');
          await fs.writeFile(sp, JSON.stringify({
            batchId: b.batchId,
            stageKey: st.stageKey,
            floorKey: b.floorKey,
            summary: b.summary,
            operationCount: b.operationCount,
            valid: b.valid,
            operations: b.operations
          }, null, 2), { encoding: 'utf8', flag: 'wx' });
          stageFiles.push(sp);
        }
      }
      writtenArtifacts = { outputDir: path.dirname(manifestPath), manifestPath, reportPath, stageFileCount: stageFiles.length };
    }
  }

  return { ...result, writtenArtifacts };
}
