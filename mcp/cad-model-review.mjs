import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { buildBoqScopeComparison } from './boq-export.mjs';
import { writeNewArtifact, readCadText, verifyCadPreflightGeometry } from './local-files.mjs';
import { buildXlsxWorkbookBuffer } from './xlsx-writer.mjs';
import {
  classifyCadSourceRecords,
  normalizeFloorLabelToken,
  extractLevelTableFromElevations
} from './cad-build-pipeline.mjs';
import { estimateStructuralConcreteFromCad } from './cad-concrete-takeoff.mjs';
import { compactElementMatching, matchCadElementsToModel, reviewMemberEndpoints } from './cad-element-matcher.mjs';
import { runCadPreflight } from './cad-preflight.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CONCRETE_CATEGORIES = Object.freeze([
  'OST_StructuralFoundation',
  'OST_StructuralColumns',
  'OST_StructuralFraming',
  'OST_Floors',
  'OST_Roofs',
  'OST_Walls',
  'OST_Stairs'
]);

const CATEGORY_ORDER = Object.freeze([
  'foundation',
  'column',
  'beam',
  'slab',
  'roof',
  'rc_wall',
  'stair'
]);

const CATEGORY_LABELS = Object.freeze({
  foundation: '结构基础（桩/承台/筏板）',
  column: '结构柱',
  beam: '结构梁',
  slab: '楼板',
  roof: '屋面',
  rc_wall: '现浇钢筋混凝土墙',
  stair: '楼梯'
});

const SUB_CATEGORY_LABELS = Object.freeze({
  pile: '灌注桩/预制桩',
  cap: '承台/独立基础',
  raft: '筏板基础',
  strip: '条形基础',
  other: '其他基础',
  masonry_wall: '砌块/砖墙（非现浇混凝土）',
  cladding_or_other_wall: '幕墙/饰面/其他墙'
});

const STEEL_RE = /(?:^|[\s_-])(?:H\d|HW\d|HM\d|HN\d|UC[-_\s]|UB[-_\s]|IPE\d|HEA\d|HEB\d|Q235|Q345|Q355|Q390|Q420)|热轧\s*H?\s*型钢|Wide\s*Flange|钢柱|钢梁|型钢/i;
const MASONRY_RE = /砌块|蒸压加气|加气混凝土|\bAAC\b|多孔砖|空心砖|实心砖|砌体|轻质隔墙|石膏板/i;
const CLADDING_RE = /幕墙|陶板|铝单板|铝板|氟碳|质感涂料|涂料|百叶|玻璃|石材饰面|外保温/i;
const FINISH_MASK_RE = /防潮|防水|隔热|保温|找平|垫层|饰面|花岗岩|大理石|地砖|瓷砖|涂料|铝单板|陶板|木地板|石材/i;
const CAST_IN_PLACE_CONC_RE = /现浇.*混凝土|钢筋混凝土|剪力墙|挡土墙|核心筒|地下室外墙|\bRC\b/i;
const CONCRETE_WORD_RE = /混凝土|concrete/i;
const CONCRETE_GRADE_RE = /(?:^|[^A-Z0-9])(C(?:15|20|25|30|35|40|45|50|55|60|65|70|75|80))(?![A-Z0-9])/i;

const round2 = n => Math.round(n * 100) / 100;
const round4 = n => Math.round(n * 10000) / 10000;
const finitePos = v => Number.isFinite(v) && v > 0;

export function extractConcreteGrade(...texts) {
  for (const raw of texts) {
    if (typeof raw !== 'string') continue;
    const m = CONCRETE_GRADE_RE.exec(raw.toUpperCase());
    if (m) return m[1];
  }
  return null;
}

export function normalizeReviewFloorKey(rawLabel) {
  const s = String(rawLabel ?? '').normalize('NFKC').trim();
  if (!s) return null;
  if (/室外地坪|场地|site/i.test(s)) return 'SITE';
  if (/机房顶|机房层|电梯机房|屋面机房|\bMRF\b|\bJFC\b|\bROOF_MR\b/i.test(s)) return 'MRF';
  if (/^(?:RF|ROOF)\b|屋面层?|屋顶层?|大屋面|主屋面/i.test(s)) return 'RF';
  // Match the whole floor token before testing aliases. Otherwise 十一层
  // falls through to 一层 and a basement can register as an upper storey.
  const basement = /(?:地下|负)\s*([一二三四五六七八九十\d]{1,3})\s*层?/.exec(s);
  if (basement) {
    const key = normalizeFloorLabelToken(basement[0])?.floorKey;
    if (key) return key;
    if (!/^\d+$/.test(basement[1])) return 'UNMAPPED:' + s;
  }
  const negative = /^-(\d{1,2})F\b/i.exec(s);
  if (negative) return 'B' + Number(negative[1]);
  const chinese = /([一二三四五六七八九十\d]+)\s*层/.exec(s);
  if (chinese) return normalizeFloorLabelToken(chinese[0])?.floorKey ?? 'UNMAPPED:' + s;
  const token = s.replace(/\s*\([+-]?\d+(?:\.\d+)?\s*m?\)\s*$/i, '');
  const canonical = normalizeFloorLabelToken(token);
  if (canonical) return canonical.floorKey;
  if (/^M\d$/i.test(token)) return token.toUpperCase();
  let m = /\bB(\d{1,2})F?\b/i.exec(s) || /(?:地下|负)(\d{1,2})层?/.exec(s);
  if (m) return `B${Number(m[1])}`;
  m = /^-(?:(\d{1,2})F?)$/.exec(s);
  if (m) return `B${Number(m[1])}`;
  m = /\b(\d{1,2})F\b/i.exec(s) || /\bL(\d{1,2})\b/i.exec(s) || /^(\d{1,2})层/.exec(s);
  if (m) return `${Number(m[1])}F`;
  if (/首层|底层|标高\s*1\b|ground|^GF$/i.test(s)) return '1F';
  return `UNMAPPED:${s}`;
}

function classifyFoundationSubKind(familyName, typeName) {
  const txt = `${familyName} ${typeName}`;
  if (/pile|桩|PHC|灌注/i.test(txt)) return 'pile';
  if (/cap|承台|独基|独立基础|pad|isolated|\bCT\d/i.test(txt)) return 'cap';
  if (/raft|筏板|底板|mat/i.test(txt)) return 'raft';
  if (/strip|条形|条基|wall\s*foundation/i.test(txt)) return 'strip';
  return 'other';
}

export function classifyModelElement(row) {
  const cat = String(row?.category ?? '');
  const familyName = String(row?.familyName ?? row?.family ?? '');
  const typeName = String(row?.typeName ?? row?.type ?? '');
  const material = String(row?.material ?? row?.materialName ?? '');
  const levelRaw = String(row?.level ?? '');
  const floorKey = normalizeReviewFloorKey(levelRaw);
  const rawVolumeM3 = Number.isFinite(Number(row?.volumeM3)) ? Number(row.volumeM3) : 0;
  const hasNativeTakeoff = row?.materialBreakdownSource === 'native_material_takeoff' &&
    row.concreteVolumeM3 != null && String(row.concreteVolumeM3).trim() !== '' && Number.isFinite(Number(row.concreteVolumeM3));
  const volumeM3 = hasNativeTakeoff ? Number(row.concreteVolumeM3) : rawVolumeM3;
  const areaM2 = Number.isFinite(Number(row?.areaM2)) ? Number(row.areaM2) : 0;
  const lengthM = Number.isFinite(Number(row?.lengthM)) ? Number(row.lengthM) : 0;
  const takeoffConcreteNames = Array.isArray(row?.materialVolumes)
    ? row.materialVolumes.filter(m => m?.isConcrete).map(m => m.name).join(' ')
    : '';
  const grade = extractConcreteGrade(takeoffConcreteNames, material, typeName, familyName);
  const isSteelMaterial = !CONCRETE_WORD_RE.test(material) && /型钢|钢材|结构钢|碳钢|合金钢|不锈钢|Q(?:235|345|355|390|420)|\bsteel\b/i.test(material);
  const isSteelFamily = STEEL_RE.test(familyName) || STEEL_RE.test(typeName) || isSteelMaterial;
  const hasFinishMask = !hasNativeTakeoff && FINISH_MASK_RE.test(material);

  const base = {
    elementId: row?.elementId ?? row?.id ?? null,
    category: cat,
    levelRaw,
    floorKey,
    familyName,
    typeName,
    material,
    concreteGrade: grade,
    volumeM3,
    rawVolumeM3,
    volumeSource: row?.volumeSource ?? null,
    hasNativeTakeoff,
    boundsMm: row?.boundsMm ?? null,
    areaM2,
    lengthM,
    isSteelFamily,
    hasFinishMask,
    inConcreteScope: false,
    bucket: null,
    subKind: null,
    caveat: null
  };

  if (cat === 'OST_StructuralFoundation') {
    const subKind = classifyFoundationSubKind(familyName, typeName);
    return { ...base, inConcreteScope: true, bucket: 'foundation', subKind };
  }
  if (cat === 'OST_StructuralColumns') {
    return {
      ...base,
      inConcreteScope: !isSteelFamily,
      bucket: 'column',
      caveat: isSteelFamily ? 'steel_family_in_column' : (!grade ? 'missing_concrete_grade' : null)
    };
  }
  if (cat === 'OST_StructuralFraming') {
    return {
      ...base,
      inConcreteScope: !isSteelFamily,
      bucket: 'beam',
      caveat: isSteelFamily ? 'steel_family_in_beam' : (!grade ? 'missing_concrete_grade' : null)
    };
  }
  if (cat === 'OST_Floors') {
    const isConcreteHint = hasNativeTakeoff ? volumeM3 > 0 : (CONCRETE_WORD_RE.test(material) || CONCRETE_WORD_RE.test(typeName) || CONCRETE_WORD_RE.test(familyName) || !CLADDING_RE.test(typeName));
    const caveat = (isConcreteHint && !hasNativeTakeoff && !CONCRETE_WORD_RE.test(material) && hasFinishMask)
      ? 'finish_layer_masks_concrete'
      : null;
    return { ...base, inConcreteScope: isConcreteHint, bucket: 'slab', caveat };
  }
  if (cat === 'OST_Roofs') {
    const isConcreteRoof = hasNativeTakeoff ? volumeM3 > 0 : (CONCRETE_WORD_RE.test(material) || CONCRETE_WORD_RE.test(typeName) || CONCRETE_WORD_RE.test(familyName));
    const caveat = (isConcreteRoof && !hasNativeTakeoff && !CONCRETE_WORD_RE.test(material) && hasFinishMask)
      ? 'insulation_layer_masks_concrete'
      : null;
    return { ...base, inConcreteScope: isConcreteRoof, bucket: 'roof', caveat };
  }
  if (cat === 'OST_Walls') {
    if (MASONRY_RE.test(material) || MASONRY_RE.test(typeName)) {
      return { ...base, inConcreteScope: false, bucket: 'masonry_wall', subKind: 'masonry_wall' };
    }
    if ((hasNativeTakeoff && volumeM3 > 0) || CAST_IN_PLACE_CONC_RE.test(material) || (CAST_IN_PLACE_CONC_RE.test(typeName) && !CLADDING_RE.test(material))) {
      return { ...base, inConcreteScope: true, bucket: 'rc_wall' };
    }
    return { ...base, inConcreteScope: false, bucket: 'cladding_or_other_wall', subKind: 'cladding_or_other_wall' };
  }
  if (cat === 'OST_Stairs') {
    const isConcreteStair = (hasNativeTakeoff && volumeM3 > 0) || CONCRETE_WORD_RE.test(material) || /现场浇注|整体浇筑|混凝土|cast-in-place/i.test(`${familyName} ${typeName}`);
    return {
      ...base,
      inConcreteScope: isConcreteStair,
      bucket: 'stair',
      caveat: (isConcreteStair && volumeM3 <= 0) ? 'zero_volume_in_revit' : null
    };
  }
  return base;
}

export function summarizeModelConcrete(boqData) {
  const details = Array.isArray(boqData?.details) ? boqData.details : [];
  const truncated = boqData?.detailsTruncated === true || boqData?.totals?.elementCount > details.length ||
    (Number.isInteger(boqData?.detailsReturnedCount) && boqData.detailsReturnedCount !== details.length);
  const byCategory = {};
  for (const key of CATEGORY_ORDER) {
    byCategory[key] = {
      key,
      label: CATEGORY_LABELS[key],
      count: 0,
      volumeM3: 0,
      grossVolumeM3: 0,
      areaM2: 0,
      lengthM: 0,
      zeroVolumeCount: 0,
      finishMaskedCount: 0,
      finishMaskedVolumeM3: 0,
      nativeTakeoffCount: 0,
      solidFallbackCount: 0,
      steelFamilyCount: 0,
      missingGradeCount: 0,
      grades: {},
      subKinds: {},
      levelVolumes: {}
    };
  }
  const excludedWalls = {
    masonry_wall: { count: 0, volumeM3: 0, areaM2: 0 },
    cladding_or_other_wall: { count: 0, volumeM3: 0, areaM2: 0 }
  };
  const steelMembersInConcreteCats = [];
  const maskedElementSamples = [];
  const zeroStairSamples = [];
  const byLevel = {};
  const byGrade = {};
  let totalVolumeM3 = 0;
  let totalDirectConcreteMaterialVolumeM3 = 0;
  let totalFinishMaskedVolumeM3 = 0;
  let totalElementCount = 0;
  let totalZeroVolumeStairs = 0;
  let nativeTakeoffElementCount = 0;
  let solidFallbackElementCount = 0;

  for (const raw of details) {
    const row = classifyModelElement(raw);
    const fk = row.floorKey || 'UNSPECIFIED';
    if (!byLevel[fk]) {
      byLevel[fk] = {
        floorKey: fk,
        rawLabels: new Set(),
        elementCount: 0,
        concreteVolumeM3: 0,
        grossCategories: {},
        categories: {}
      };
    }
    if (row.levelRaw) byLevel[fk].rawLabels.add(row.levelRaw);
    byLevel[fk].elementCount++;

    if (row.bucket === 'masonry_wall' || row.bucket === 'cladding_or_other_wall') {
      excludedWalls[row.bucket].count++;
      excludedWalls[row.bucket].volumeM3 += row.rawVolumeM3;
      excludedWalls[row.bucket].areaM2 += row.areaM2;
      continue;
    }

    if (row.isSteelFamily && (row.bucket === 'column' || row.bucket === 'beam')) {
      byCategory[row.bucket].steelFamilyCount++;
      steelMembersInConcreteCats.push({
        elementId: row.elementId,
        category: row.bucket,
        familyName: row.familyName,
        typeName: row.typeName,
        level: row.levelRaw,
        boundsMm: row.boundsMm,
        volumeM3: round4(row.rawVolumeM3)
      });
      continue;
    }

    if (!row.inConcreteScope || !row.bucket || !byCategory[row.bucket]) continue;

    const bucket = byCategory[row.bucket];
    bucket.count++;
    bucket.volumeM3 += row.volumeM3;
    let elemGrossVol = row.volumeM3;
    if (row.bucket === 'beam' && row.lengthM > 0) {
      const secMatch = String(row.typeName ?? '').normalize('NFKC').match(/(\d+(?:\.\d+)?)\s*[xX×*]\s*(\d+(?:\.\d+)?)/);
      if (secMatch) {
        const bw = Number(secMatch[1]);
        const bh = Number(secMatch[2]);
        if (Number.isFinite(bw) && bw >= 100 && bw <= 2000 && Number.isFinite(bh) && bh >= 100 && bh <= 3000) {
          elemGrossVol = (bw * bh * row.lengthM) / 1e6;
        }
      }
    }
    bucket.grossVolumeM3 += elemGrossVol;
    bucket.areaM2 += row.areaM2;
    bucket.lengthM += row.lengthM;
    bucket.levelVolumes[fk] = (bucket.levelVolumes[fk] || 0) + row.volumeM3;
    if (row.hasNativeTakeoff) { bucket.nativeTakeoffCount++; nativeTakeoffElementCount++; }
    if (row.volumeSource === 'solid_geometry_fallback') { bucket.solidFallbackCount++; solidFallbackElementCount++; }

    if (row.volumeM3 <= 0) {
      bucket.zeroVolumeCount++;
      if (row.bucket === 'stair') {
        totalZeroVolumeStairs++;
        if (zeroStairSamples.length < 20) {
          zeroStairSamples.push({ elementId: row.elementId, level: row.levelRaw, familyName: row.familyName, typeName: row.typeName, boundsMm: row.boundsMm });
        }
      }
    }
    if (row.caveat === 'finish_layer_masks_concrete' || row.caveat === 'insulation_layer_masks_concrete') {
      bucket.finishMaskedCount++;
      bucket.finishMaskedVolumeM3 += row.volumeM3;
      totalFinishMaskedVolumeM3 += row.volumeM3;
      if (maskedElementSamples.length < 20) {
        maskedElementSamples.push({ elementId: row.elementId, category: row.bucket, level: row.levelRaw, typeName: row.typeName, material: row.material, volumeM3: round2(row.volumeM3), boundsMm: row.boundsMm });
      }
    } else if (row.hasNativeTakeoff || CONCRETE_WORD_RE.test(row.material) || row.concreteGrade) {
      totalDirectConcreteMaterialVolumeM3 += row.volumeM3;
    }
    if (row.caveat === 'missing_concrete_grade') bucket.missingGradeCount++;

    const gradeKey = row.concreteGrade || (row.hasFinishMask ? 'masked_by_finish_or_insulation' : 'unspecified');
    bucket.grades[gradeKey] = (bucket.grades[gradeKey] || 0) + row.volumeM3;
    byGrade[gradeKey] = (byGrade[gradeKey] || 0) + row.volumeM3;

    if (row.subKind) {
      if (!bucket.subKinds[row.subKind]) bucket.subKinds[row.subKind] = { count: 0, volumeM3: 0 };
      bucket.subKinds[row.subKind].count++;
      bucket.subKinds[row.subKind].volumeM3 += row.volumeM3;
    }

    totalVolumeM3 += row.volumeM3;
    totalElementCount++;
    byLevel[fk].concreteVolumeM3 += row.volumeM3;
    byLevel[fk].grossCategories[row.bucket] = (byLevel[fk].grossCategories[row.bucket] ?? 0) + elemGrossVol;
    byLevel[fk].categories[row.bucket] = (byLevel[fk].categories[row.bucket] || 0) + row.volumeM3;
  }

  for (const bucket of Object.values(byCategory)) {
    bucket.volumeM3 = round2(bucket.volumeM3);
    bucket.grossVolumeM3 = round2(bucket.grossVolumeM3);
    bucket.areaM2 = round2(bucket.areaM2);
    bucket.lengthM = round2(bucket.lengthM);
    bucket.finishMaskedVolumeM3 = round2(bucket.finishMaskedVolumeM3);
    for (const [g, v] of Object.entries(bucket.grades)) bucket.grades[g] = round2(v);
    for (const [l, v] of Object.entries(bucket.levelVolumes)) bucket.levelVolumes[l] = round2(v);
    for (const sk of Object.values(bucket.subKinds)) sk.volumeM3 = round2(sk.volumeM3);
  }
  for (const ew of Object.values(excludedWalls)) {
    ew.volumeM3 = round2(ew.volumeM3);
    ew.areaM2 = round2(ew.areaM2);
  }
  for (const [g, v] of Object.entries(byGrade)) byGrade[g] = round2(v);

  const levelsList = Object.values(byLevel).map(l => ({
    floorKey: l.floorKey,
    rawLabels: [...l.rawLabels],
    elementCount: l.elementCount,
    concreteVolumeM3: round2(l.concreteVolumeM3),
    grossCategories: Object.fromEntries(Object.entries(l.grossCategories).map(([k,v]) => [k, round2(v)])),
    categories: Object.fromEntries(Object.entries(l.categories).map(([k, v]) => [k, round2(v)]))
  }));

  return {
    truncated,
    scannedElementCount: details.length,
    totalConcreteElementCount: totalElementCount,
    totalConcreteVolumeM3: round2(totalVolumeM3),
    directConcreteMaterialVolumeM3: round2(totalDirectConcreteMaterialVolumeM3),
    finishMaskedVolumeM3: round2(totalFinishMaskedVolumeM3),
    nativeTakeoffElementCount,
    solidFallbackElementCount,
    zeroVolumeStairCount: totalZeroVolumeStairs,
    steelMembersInConcreteCats,
    maskedElementSamples,
    zeroStairSamples,
    byCategory,
    byGrade,
    byLevel: levelsList,
    excludedWalls
  };
}

function parseSectionMmFromText(...texts) {
  for (const raw of texts) {
    if (typeof raw !== 'string') continue;
    const s = raw.normalize('NFKC');
    const m = /(?:^|[^\d])(\d{2,4})\s*[xX×*]\s*(\d{2,4})(?:\s*mm)?(?:[^\d]|$)/.exec(s);
    if (m) {
      const w = Number(m[1]);
      const h = Number(m[2]);
      if (w >= 100 && w <= 3000 && h >= 100 && h <= 4000) return { widthMm: w, depthMm: h };
    }
  }
  return null;
}

function polygonAreaMm2(loop) {
  if (!Array.isArray(loop) || loop.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    const ax = Number(a?.xMm ?? a?.[0]), ay = Number(a?.yMm ?? a?.[1]);
    const bx = Number(b?.xMm ?? b?.[0]), by = Number(b?.yMm ?? b?.[1]);
    if (![ax, ay, bx, by].every(Number.isFinite)) return 0;
    sum += ax * by - bx * ay;
  }
  return Math.abs(sum) / 2;
}

function distance3dMm(a, b) {
  if (!a || !b) return 0;
  const dx = Number(b.xMm ?? 0) - Number(a.xMm ?? 0);
  const dy = Number(b.yMm ?? 0) - Number(a.yMm ?? 0);
  const dz = Number(b.zMm ?? 0) - Number(a.zMm ?? 0);
  return Math.hypot(dx, dy, dz);
}

export function extractCadConcreteExpectations({
  cadPipelineResult = null,
  structuralTakeoff = null,
  cadLevelTable = null,
  cadExpectations = null
} = {}) {
  const categories = {};
  for (const key of CATEGORY_ORDER) {
    categories[key] = {
      key,
      label: CATEGORY_LABELS[key],
      volumeM3: null,
      netRefVolumeM3: null,
      count: null,
      basis: null,
      status: 'unknown',
      missingBasis: [],
      levelVolumes: {},
      notes: []
    };
  }
  const addVolume = (key, floorKey, volM3, countInc = 1, basis = 'gross_cad_geometry') => {
    const c = categories[key];
    if (!c) return;
    c.volumeM3 = (c.volumeM3 ?? 0) + volM3;
    c.count = (c.count ?? 0) + countInc;
    c.basis = c.basis ?? basis;
    if (floorKey) c.levelVolumes[floorKey] = (c.levelVolumes[floorKey] ?? 0) + volM3;
  };

  const levels = [];
  const unverifiedNotes = [];
  const sources = [];
  let structuralNotes = null;
  let axisGrid = null;
  let oversizedBeamSpans = [];

  const levelSrc = cadLevelTable?.levels ?? cadPipelineResult?.levelTable?.levels ?? [];
  for (const lv of levelSrc) {
    const fk = normalizeReviewFloorKey(lv.floorKey ?? lv.displayName ?? lv.name);
    if (fk && Number.isFinite(lv.elevationMm)) {
      levels.push({ floorKey: fk, elevationMm: lv.elevationMm, source: 'cad_level_table' });
    }
  }

  // 1) Standalone structural CAD concrete takeoff (highest coverage for pure structural DWGs!)
  if (structuralTakeoff && typeof structuralTakeoff === 'object') {
    sources.push('structural_cad_takeoff');
    structuralNotes = structuralTakeoff.notes ?? null;
    axisGrid = structuralTakeoff.axisGrid ?? null;
    oversizedBeamSpans = structuralTakeoff.beamTakeoff?.oversizedSpans ?? [];

    const bt = structuralTakeoff.beamTakeoff;
    if (bt?.steelSkippedCount) categories.beam.notes.push(`另有 ${bt.steelSkippedCount} 根型钢梁未计入混凝土量`);
    if (bt && bt.grossVolumeM3 > 0) {
      categories.beam.volumeM3 = bt.grossVolumeM3;
      categories.beam.netRefVolumeM3 = bt.netDeductedReferenceM3;
      categories.beam.count = bt.count;
      categories.beam.basis = 'standalone_structural_cad';
      categories.beam.levelVolumes = { ...(bt.byFloor ?? {}) };
      categories.beam.notes.push(`直接标注 ${bt.explicitCount} 根（${bt.explicitGrossVolumeM3} m³），默认截面补算 ${bt.fallbackCount} 根（${bt.fallbackGrossVolumeM3} m³）`);
      if (bt.inferredCount) categories.beam.notes.push(`跨间推断 ${bt.propagatedCount} 根，共用标注 ${bt.sharedCalloutCount} 根，合计估算 ${bt.inferredGrossVolumeM3} m³`);
      if (bt.conflictCount) categories.beam.missingBasis.push(`${bt.conflictCount} 根相邻截面标注冲突，仅计根数，体积未计入`);
      if (bt.deductionNote) {
        categories.beam.notes.push(bt.deductionNote);
      }
      if (bt.artifactFilter?.skippedCount > 0) {
        categories.beam.notes.push(`已过滤未注 CAD 伪影 ${bt.artifactFilter.skippedCount} 条(${bt.artifactFilter.skippedVolumeM3} m³：宽>${bt.artifactFilter.maxWidthMm}mm ${bt.artifactFilter.skippedWideCount} 条，跨度异常 ${bt.artifactFilter.skippedSpanCount} 条)`);
      }
      if (bt.oversizedSpans?.length) categories.beam.notes.push(`发现 ${bt.oversizedSpans.length} 条 >24m 疑似合并超长梁线，建议复核`);
    }

    const ct = structuralTakeoff.columnTakeoff;
    if (ct?.steelSkippedCount) categories.column.notes.push(`图中另有 ${ct.steelSkippedCount} 处型钢柱轮廓未计入混凝土量`);
    if (ct && ct.grossVolumeM3 > 0) {
      categories.column.volumeM3 = ct.grossVolumeM3;
      categories.column.netRefVolumeM3 = ct.netDeductedReferenceM3;
      categories.column.count = ct.instanceCount;
      categories.column.basis = 'standalone_structural_cad';
      categories.column.levelVolumes = { ...(ct.byFloor ?? {}) };
      if (ct.unboundFrameCount > 0) categories.column.missingBasis.push(`${ct.unboundFrameCount} 幅柱平面未能绑定楼层层高`);
    }

    const st = structuralTakeoff.slabTakeoff;
    if (st && st.grossEnvelopeVolumeM3 > 0) {
      categories.slab.volumeM3 = st.grossEnvelopeVolumeM3;
      categories.slab.netRefVolumeM3 = st.netDeductedReferenceM3;
      categories.slab.basis = 'slab_envelope_estimate';
      categories.slab.levelVolumes = { ...(st.byFloor ?? {}) };
      categories.slab.missingBasis.push('按主体楼层外包矩形面积×未注板厚估算（已分离屋面层与室外地坪；未精确扣中庭/楼梯洞口）');
    }

    const rt = structuralTakeoff.roofTakeoff;
    if (rt && rt.grossEnvelopeVolumeM3 > 0) {
      categories.roof.volumeM3 = rt.grossEnvelopeVolumeM3;
      categories.roof.netRefVolumeM3 = rt.netDeductedReferenceM3;
      categories.roof.basis = 'roof_envelope_estimate';
      categories.roof.levelVolumes = { ...(rt.byFloor ?? {}) };
      categories.roof.missingBasis.push('按屋面结构平面外包面积×未注板厚估算（不含女儿墙/保温层）');
    }

    const wt = structuralTakeoff.rcWallTakeoff;
    if (wt && wt.grossVolumeM3 > 0) {
      categories.rc_wall.volumeM3 = wt.grossVolumeM3;
      categories.rc_wall.netRefVolumeM3 = wt.netDeductedReferenceM3;
      categories.rc_wall.count = wt.count;
      categories.rc_wall.basis = 'standalone_wall_layer_pair';
      categories.rc_wall.levelVolumes = { ...(wt.byFloor ?? {}) };
      categories.rc_wall.notes.push(`WALL层平行线成对提取总长 ${wt.totalLengthM} m`);
    }

    const ft = structuralTakeoff.foundationTakeoff;
    if (ft && ((ft.pileCount ?? 0) > 0 || (ft.capCount ?? 0) > 0)) {
      categories.foundation.count = (ft.pileCount ?? 0) + (ft.capCount ?? 0);
      if (Number.isFinite(ft.volumeM3) && ft.volumeM3 > 0) {
        categories.foundation.volumeM3 = ft.volumeM3;
        categories.foundation.netRefVolumeM3 = ft.volumeM3;
        categories.foundation.basis = 'standalone_foundation_spec';
      } else if (Array.isArray(ft.missingBasis)) {
        categories.foundation.missingBasis.push(...ft.missingBasis);
      }
    }
  }

  // 2) Extract from cad-build-pipeline result when supplied (fills any missing category)
  if (cadPipelineResult && typeof cadPipelineResult === 'object') {
    sources.push('cad_build_pipeline');
    const levelElevById = new Map();
    const levelKeyById = new Map();
    for (const bl of cadPipelineResult.catalogBinding?.boundLevels ?? []) {
      if (bl?.levelId != null && Number.isFinite(bl.elevationMm)) {
        levelElevById.set(bl.levelId, bl.elevationMm);
        levelKeyById.set(bl.levelId, normalizeReviewFloorKey(bl.floorKey ?? bl.levelName ?? bl.name));
      }
    }

    const skipBeam = categories.beam.volumeM3 !== null;
    const skipCol = categories.column.volumeM3 !== null;
    const skipSlab = categories.slab.volumeM3 !== null;
    let beamMissingSec = 0, colMissingSec = 0, slabMissingThk = 0, roofMissingThk = 0, wallMissingDim = 0;

    for (const st of cadPipelineResult.executionPlan?.stages ?? []) {
      for (const batch of st.batches ?? []) {
        const batchFloor = normalizeReviewFloorKey(batch.floorKey);
        for (const op of batch.operations ?? []) {
          const fk = levelKeyById.get(op.levelId) ?? batchFloor ?? 'UNSPECIFIED';
          if (op.operationType === 'create_structural_beam' && !skipBeam) {
            if (STEEL_RE.test(`${op.typeName ?? ''} ${op.name ?? ''} ${op.familyName ?? ''}`)) continue;
            const lenMm = distance3dMm(op.start, op.end);
            const sec = (finitePos(op.expectedSection?.widthMm) && finitePos(op.expectedSection?.depthMm))
              ? { widthMm: op.expectedSection.widthMm, depthMm: op.expectedSection.depthMm }
              : parseSectionMmFromText(op.expectedSectionName, op.typeName, op.name, op.section);
            if (lenMm > 0 && sec) addVolume('beam', fk, (lenMm * sec.widthMm * sec.depthMm) / 1e9, 1);
            else { beamMissingSec++; categories.beam.count = (categories.beam.count ?? 0) + 1; }
          } else if (op.operationType === 'create_structural_column' && !skipCol) {
            if (STEEL_RE.test(`${op.typeName ?? ''} ${op.name ?? ''} ${op.familyName ?? ''}`)) continue;
            const sec = (finitePos(op.expectedSection?.widthMm) && finitePos(op.expectedSection?.depthMm))
              ? { widthMm: op.expectedSection.widthMm, depthMm: op.expectedSection.depthMm }
              : parseSectionMmFromText(op.expectedSectionName, op.typeName, op.name, op.section);
            const baseZ = Number.isFinite(op.baseElevationMm) ? op.baseElevationMm : levelElevById.get(op.levelId);
            const topZ = Number.isFinite(op.topElevationMm) ? op.topElevationMm : levelElevById.get(op.topLevelId);
            const hMm = finitePos(op.heightMm) ? op.heightMm : (Number.isFinite(baseZ) && Number.isFinite(topZ) && topZ > baseZ ? topZ - baseZ : 0);
            if (hMm > 0 && sec) addVolume('column', fk, (hMm * sec.widthMm * sec.depthMm) / 1e9, 1);
            else { colMissingSec++; categories.column.count = (categories.column.count ?? 0) + 1; }
          } else if (op.operationType === 'create_floor' && !skipSlab) {
            if (op.structural === false) continue;
            const outerMm2 = polygonAreaMm2(op.boundary);
            const holesMm2 = (op.innerLoops ?? []).reduce((s, loop) => s + polygonAreaMm2(loop), 0);
            const netAreaMm2 = Math.max(0, outerMm2 - holesMm2);
            const thkMm = finitePos(op.thicknessMm) ? op.thicknessMm : (finitePos(op.expectedThicknessMm) ? op.expectedThicknessMm : 0);
            if (netAreaMm2 > 0 && thkMm > 0) addVolume('slab', fk, (netAreaMm2 * thkMm) / 1e9, 1);
            else { slabMissingThk++; categories.slab.count = (categories.slab.count ?? 0) + 1; }
          } else if (op.operationType === 'create_footprint_roof') {
            const areaMm2 = polygonAreaMm2(op.boundary);
            const thkMm = finitePos(op.thicknessMm) ? op.thicknessMm : 0;
            if (areaMm2 > 0 && thkMm > 0) addVolume('roof', fk, (areaMm2 * thkMm) / 1e9, 1);
            else { roofMissingThk++; categories.roof.count = (categories.roof.count ?? 0) + 1; }
          } else if (op.operationType === 'create_wall') {
            if (!CAST_IN_PLACE_CONC_RE.test(`${op.typeName ?? ''} ${op.wallTypeName ?? ''} ${op.material ?? ''}`)) continue;
            if (MASONRY_RE.test(`${op.typeName ?? ''} ${op.wallTypeName ?? ''}`)) continue;
            const lenMm = distance3dMm(op.start, op.end);
            const thkMm = finitePos(op.thicknessMm) ? op.thicknessMm : 0;
            const baseZ = levelElevById.get(op.levelId);
            const topZ = levelElevById.get(op.topLevelId);
            const hMm = finitePos(op.heightMm) ? op.heightMm : (Number.isFinite(baseZ) && Number.isFinite(topZ) && topZ > baseZ ? topZ - baseZ + (op.topOffsetMm ?? 0) - (op.offsetMm ?? 0) : 0);
            if (lenMm > 0 && thkMm > 0 && hMm > 0) addVolume('rc_wall', fk, (lenMm * thkMm * hMm) / 1e9, 1);
            else { wallMissingDim++; categories.rc_wall.count = (categories.rc_wall.count ?? 0) + 1; }
          }
        }
      }
    }
    if (beamMissingSec > 0) categories.beam.missingBasis.push(`${beamMissingSec} 根梁缺截面尺寸`);
    if (colMissingSec > 0) categories.column.missingBasis.push(`${colMissingSec} 根柱缺截面或层高`);
    if (slabMissingThk > 0) categories.slab.missingBasis.push(`${slabMissingThk} 块板缺板厚参数`);
    if (roofMissingThk > 0) categories.roof.missingBasis.push(`${roofMissingThk} 处屋面缺结构层厚度`);
    if (wallMissingDim > 0) categories.rc_wall.missingBasis.push(`${wallMissingDim} 段现浇墙缺厚度或高度`);

    const fInv = cadPipelineResult.foundationInventory;
    if (categories.foundation.count === null && fInv && ((fInv.pileCount ?? 0) > 0 || (fInv.capCount ?? 0) > 0)) {
      categories.foundation.count = (fInv.pileCount ?? 0) + (fInv.capCount ?? 0);
      categories.foundation.missingBasis.push(
        `图纸识别桩 ${fInv.pileCount ?? 0} 根 / 承台 ${fInv.capCount ?? 0} 个，但缺少闭合桩长或承台高度参数`
      );
    }
  }

  // 3) Apply explicit reviewed CAD expectations / ground-truth overrides
  if (cadExpectations && typeof cadExpectations === 'object') {
    sources.push('explicit_expectations');
    if (Array.isArray(cadExpectations.levels)) {
      for (const lv of cadExpectations.levels) {
        const fk = normalizeReviewFloorKey(lv.floorKey ?? lv.name);
        if (fk && Number.isFinite(lv.elevationMm)) {
          const existing = levels.findIndex(x => x.floorKey === fk);
          const item = { floorKey: fk, elevationMm: lv.elevationMm, source: lv.source ?? 'explicit_cad' };
          if (existing >= 0) levels[existing] = item; else levels.push(item);
        }
      }
    }
    if (cadExpectations.foundations) {
      const f = cadExpectations.foundations;
      let fVol = 0, fCnt = 0;
      for (const p of f.piles ?? []) {
        if (finitePos(p.diameterMm) && finitePos(p.lengthMm) && finitePos(p.count)) {
          fVol += (Math.PI * (p.diameterMm / 2) ** 2 * p.lengthMm * p.count) / 1e9;
          fCnt += p.count;
        }
      }
      for (const cap of f.caps ?? []) {
        if (finitePos(cap.widthMm) && finitePos(cap.depthMm) && finitePos(cap.heightMm) && finitePos(cap.count)) {
          fVol += (cap.widthMm * cap.depthMm * cap.heightMm * cap.count) / 1e9;
          fCnt += cap.count;
        }
      }
      if (f.raft && finitePos(f.raft.areaM2) && finitePos(f.raft.thicknessMm)) {
        fVol += f.raft.areaM2 * (f.raft.thicknessMm / 1000);
        fCnt += f.raft.count ?? 1;
      }
      if (fCnt > 0) {
        categories.foundation.volumeM3 = fVol;
        categories.foundation.netRefVolumeM3 = fVol;
        categories.foundation.count = fCnt;
        categories.foundation.basis = 'gross_cad_foundation_spec';
        categories.foundation.missingBasis = [];
        categories.foundation.levelVolumes.B1 = fVol;
      }
    }
    for (const c of cadExpectations.columns ?? []) {
      const fk = normalizeReviewFloorKey(c.floorKey) ?? 'UNSPECIFIED';
      const cnt = finitePos(c.count) ? c.count : 1;
      if (finitePos(c.widthMm) && finitePos(c.depthMm) && finitePos(c.heightMm)) {
        addVolume('column', fk, (c.widthMm * c.depthMm * c.heightMm * cnt) / 1e9, cnt, 'gross_cad_explicit');
      }
    }
    for (const b of cadExpectations.beams ?? []) {
      const fk = normalizeReviewFloorKey(b.floorKey) ?? 'UNSPECIFIED';
      const cnt = finitePos(b.count) ? b.count : 1;
      if (finitePos(b.widthMm) && finitePos(b.depthMm) && finitePos(b.lengthMm)) {
        addVolume('beam', fk, (b.widthMm * b.depthMm * b.lengthMm * cnt) / 1e9, cnt, 'gross_cad_explicit');
      }
    }
    for (const s of cadExpectations.slabs ?? []) {
      const fk = normalizeReviewFloorKey(s.floorKey) ?? 'UNSPECIFIED';
      if (finitePos(s.areaM2) && finitePos(s.thicknessMm)) {
        const netArea = Math.max(0, s.areaM2 - (Number.isFinite(s.openingAreaM2) ? s.openingAreaM2 : 0));
        addVolume('slab', fk, netArea * (s.thicknessMm / 1000), s.count ?? 1, 'gross_cad_explicit');
      }
    }
    for (const w of cadExpectations.rcWalls ?? []) {
      const fk = normalizeReviewFloorKey(w.floorKey) ?? 'UNSPECIFIED';
      if (finitePos(w.lengthMm) && finitePos(w.heightMm) && finitePos(w.thicknessMm)) {
        const grossAreaM2 = (w.lengthMm * w.heightMm) / 1e6;
        const netAreaM2 = Math.max(0, grossAreaM2 - (Number.isFinite(w.openingAreaM2) ? w.openingAreaM2 : 0));
        addVolume('rc_wall', fk, netAreaM2 * (w.thicknessMm / 1000), w.count ?? 1, 'gross_cad_explicit');
      }
    }
    if (cadExpectations.concreteByCategory && typeof cadExpectations.concreteByCategory === 'object') {
      for (const [key, spec] of Object.entries(cadExpectations.concreteByCategory)) {
        if (!categories[key] || !spec || typeof spec !== 'object') continue;
        if (Number.isFinite(spec.volumeM3) && spec.volumeM3 >= 0) {
          categories[key].volumeM3 = spec.volumeM3;
          categories[key].netRefVolumeM3 = Number.isFinite(spec.netRefVolumeM3) ? spec.netRefVolumeM3 : spec.volumeM3;
          categories[key].basis = spec.basis ?? 'cad_stated_quantity';
          categories[key].missingBasis = [];
        }
        if (Number.isFinite(spec.count) && spec.count >= 0) categories[key].count = spec.count;
        if (Array.isArray(spec.missingBasis)) categories[key].missingBasis.push(...spec.missingBasis);
        if (typeof spec.note === 'string' && spec.note.trim()) categories[key].notes.push(spec.note.trim());
      }
    }
    if (Array.isArray(cadExpectations.concreteByLevel)) {
      for (const row of cadExpectations.concreteByLevel) {
        const fk = normalizeReviewFloorKey(row.floorKey);
        const cat = categories[row.category];
        if (!fk || !cat) continue;
        if (Number.isFinite(row.volumeM3) && row.volumeM3 >= 0) {
          cat.levelVolumes[fk] = (cat.levelVolumes[fk] ?? 0) + row.volumeM3;
          cat.basis = cat.basis ?? row.basis ?? 'cad_level_quantity';
        }
      }
    }
    if (Array.isArray(cadExpectations.unverifiedNotes)) {
      for (const note of cadExpectations.unverifiedNotes) {
        if (typeof note === 'string' && note.trim()) unverifiedNotes.push(note.trim());
      }
    }
  }

  let totalCadVolumeM3 = 0;
  let totalCadNetRefVolumeM3 = 0;
  let knownCategoryCount = 0;
  for (const c of Object.values(categories)) {
    if (c.volumeM3 !== null && Number.isFinite(c.volumeM3)) {
      c.volumeM3 = round2(c.volumeM3);
      c.netRefVolumeM3 = c.netRefVolumeM3 !== null ? round2(c.netRefVolumeM3) : c.volumeM3;
      for (const [k, v] of Object.entries(c.levelVolumes)) c.levelVolumes[k] = round2(v);
      c.status = (c.basis === 'slab_envelope_estimate' || c.basis === 'roof_envelope_estimate')
        ? 'partial'
        : (c.missingBasis.length > 0 ? 'partial' : (c.basis?.includes('explicit') || c.basis?.includes('stated') ? 'verified' : 'estimated'));
      totalCadVolumeM3 += c.volumeM3;
      totalCadNetRefVolumeM3 += c.netRefVolumeM3;
      knownCategoryCount++;
    } else {
      c.status = 'unknown';
    }
  }

  return {
    sourceType: sources.length ? sources.join('+') : 'model_only_no_cad_quantities',
    knownCategoryCount,
    totalCadVolumeM3: knownCategoryCount > 0 ? round2(totalCadVolumeM3) : null,
    totalCadNetRefVolumeM3: knownCategoryCount > 0 ? round2(totalCadNetRefVolumeM3) : null,
    levels,
    categories,
    structuralNotes,
    axisGrid,
    oversizedBeamSpans,
    unverifiedNotes
  };
}

export function compareLevels(modelLevels = [], cadLevels = [], modelByLevel = [], toleranceMm = 20) {
  const issues = [];
  const rows = [];
  const modelVolMap = new Map(modelByLevel.map(x => [x.floorKey, x]));
  const cadMap = new Map();
  const ambiguousLevels = new Set();
  for (const level of cadLevels) {
    const previous = cadMap.get(level.floorKey);
    if (previous && previous.elevationMm !== level.elevationMm) {
      if (!ambiguousLevels.has(level.floorKey)) issues.push({
        severity: 'P1', code: 'duplicate_cad_elevation', floorKey: level.floorKey,
        message: `CAD 楼层 ${level.floorKey} 有多个标高（${previous.elevationMm}、${level.elevationMm} mm），暂停跨图配准`
      });
      ambiguousLevels.add(level.floorKey);
    }
    cadMap.set(level.floorKey, level);
  }
  const modelByKey = new Map();

  for (const ml of modelLevels) {
    const rawName = String(ml?.name ?? ml?.level ?? '');
    const fk = normalizeReviewFloorKey(rawName) ?? `UNMAPPED:${rawName}`;
    const elevMm = Number(ml?.elevationMm ?? ml?.elevation);
    if (!modelByKey.has(fk)) modelByKey.set(fk, []);
    modelByKey.get(fk).push({ id: ml?.id ?? null, name: rawName, elevationMm: Number.isFinite(elevMm) ? round2(elevMm) : null });
  }

  for (const [fk, list] of modelByKey.entries()) {
    const volInfo = modelVolMap.get(fk);
    if (list.length > 1) {
      ambiguousLevels.add(fk);
      issues.push({
        severity: 'P1',
        code: 'duplicate_floor_level',
        floorKey: fk,
        message: `模型中存在 ${list.length} 个映射到 ${fk} 的标高：${list.map(x => `${x.name}(${x.elevationMm ?? '?'}mm)`).join('、')}`
      });
    }
    if (fk.startsWith('UNMAPPED:')) {
      const hasElements = (volInfo?.elementCount ?? 0) > 0;
      issues.push({
        severity: hasElements ? 'P1' : 'P2',
        code: 'unmapped_model_level',
        floorKey: fk,
        elementCount: volInfo?.elementCount ?? 0,
        concreteVolumeM3: volInfo?.concreteVolumeM3 ?? 0,
        message: `发现疑似多余/非标标高「${list[0].name}」（${list[0].elevationMm ?? '?'} mm），宿主构件 ${volInfo?.elementCount ?? 0} 个 / 混凝土相关体积 ${volInfo?.concreteVolumeM3 ?? 0} m³`
      });
    }
  }

  const allKeys = [...new Set([...cadMap.keys(), ...modelByKey.keys()])];
  const sortElev = k => cadMap.get(k)?.elevationMm ?? modelByKey.get(k)?.[0]?.elevationMm ?? 999999;
  allKeys.sort((a, b) => sortElev(a) - sortElev(b));

  for (const fk of allKeys) {
    const cad = cadMap.get(fk) ?? null;
    const mList = modelByKey.get(fk) ?? [];
    const primary = mList[0] ?? null;
    const volInfo = modelVolMap.get(fk);
    let deltaMm = null;
    let status = 'model_only';
    if (ambiguousLevels.has(fk)) {
      status = 'ambiguous_level';
    } else if (cad && !primary) {
      status = 'missing_in_model';
      issues.push({
        severity: 'P0',
        code: 'missing_level_in_model',
        floorKey: fk,
        message: `CAD 楼层 ${fk}（${cad.elevationMm} mm）在模型中未找到对应标高`
      });
    } else if (cad && primary && Number.isFinite(cad.elevationMm) && Number.isFinite(primary.elevationMm)) {
      deltaMm = round2(primary.elevationMm - cad.elevationMm);
      status = Math.abs(deltaMm) <= toleranceMm ? 'match' : 'mismatch';
      if (status === 'mismatch') {
        issues.push({
          severity: 'P0',
          code: 'level_elevation_mismatch',
          floorKey: fk,
          deltaMm,
          message: `楼层 ${fk} 标高偏差 ${deltaMm > 0 ? '+' : ''}${deltaMm} mm（CAD ${cad.elevationMm} mm vs 模型「${primary.name}」${primary.elevationMm} mm）`
        });
      }
    } else if (fk.startsWith('UNMAPPED:')) {
      status = 'suspicious_extra';
    }
    rows.push({
      floorKey: fk,
      cadElevationMm: status === 'ambiguous_level' && issues.some(i => i.code === 'duplicate_cad_elevation' && i.floorKey === fk) ? null : (cad?.elevationMm ?? null),
      modelLevelName: mList.map(x => x.name).join(' / ') || null,
      modelElevationMm: mList.length > 1 ? null : (primary?.elevationMm ?? null),
      deltaMm,
      status,
      elementCount: volInfo?.elementCount ?? 0,
      concreteVolumeM3: volInfo?.concreteVolumeM3 ?? 0
    });
  }

  return { rows, issues };
}

const nativeChecks = [
  ['structuralFamilyMismatch', 'structuralFamilyMismatches', '结构族或材质错用', 'P0'],
  ['floatingHostedWall', 'floatingHostedWalls', '悬空宿主墙', 'P0'],
  ['openingCollision', 'openingCollisions', '门窗洞口碰撞重叠', 'P0'],
  ['beamEndpointGap', 'beamEndpointGaps', '梁柱端面间隙候选', 'P0'],
  ['wallColumnEndpointGap', 'wallColumnEndpointGaps', '墙柱端缝隙', 'P1'],
  ['wallToWallEndpointGap', 'wallToWallEndpointGaps', '墙端未接缝隙', 'P1'],
  ['closeParallelOverlappingWall', 'closeParallelOverlappingWalls', '近距离平行重叠墙', 'P1'],
  ['isolatedShortWallStub', 'isolatedShortWallStubs', '孤立短墙头', 'P1'],
  ['exposedFacadeColumn', 'exposedFacadeColumns', '外立面凸出柱', 'P2'],
  ['undersizedStair', 'undersizedStairs', '净宽不足楼梯', 'P1'],
  ['nonStructuralMainFloor', 'nonStructuralMainFloors', '主楼层误设非结构板', 'P1'],
  ['wallVerticalGap', 'wallVerticalGaps', '墙体竖向间隙', 'P1'],
  ['materialAppearanceIssue', 'materialAppearanceIssues', '材质外观异常', 'P2'],
  ['uncoveredStructuralBeam', 'uncoveredStructuralBeams', '梁上方缺板或屋面候选', 'P1'],
  ['stairsOrRailingsExceedingRoof', 'stairsOrRailingsExceedingRoof', '楼梯或栏杆超出屋顶', 'P1'],
  ['roofsMissingParapets', 'roofsMissingParapets', '屋面女儿墙待核', 'P1'],
  ['uncappedRooftopEnclosure', 'uncappedRooftopEnclosures', '屋顶围护未封顶', 'P1'],
  ['exteriorInteriorPartitionWall', 'exteriorInteriorPartitionWalls', '外墙位置使用内隔墙', 'P1'],
  ['curtainWallsMissingMullions', 'curtainWallsMissingMullions', '幕墙缺竖梃', 'P1'],
  ['undersizedStandaloneGuardrail', 'undersizedStandaloneGuardrails', '栏杆高度待核', 'P1'],
  ['wideSingleLeafDoor', 'wideSingleLeafDoors', '宽门使用单扇族', 'P2'],
  ['railingCurbMismatch', 'railingCurbMismatches', '栏杆与反坎错位', 'P1'],
  ['unjoinedWallRoofOverlap', 'unjoinedWallRoofOverlaps', '屋面与墙重叠未连接', 'P1']
];

const geometryReasonLabels = {
  FineSolid: '没有可用精细实体', MemberAxis: '轴线资料不足', PairSolid: '实体求交未判定',
  EnvelopePairSolid: '包围范围内求交未判定', OrphanCandidate: '两端缺少支承线索',
  Endpoint: '端点资料不足', no_target: '附近未找到候选支承', no_projection: '附近实体未取得投影',
  floor_or_roof_only: '仅有楼板或屋面等邻近面线索', non_bearing_wall: '仅有非承重墙等邻近面线索',
  partial_projection: '仅部分采样点取得投影', projection_out_of_range: '投影超出检查范围',
  projection_failed: '端面投影失败', intersection_failed: '端部实体求交未判定'
};
const endpointLabels = { start: '起点', end: '终点', bottom: '柱底', top: '柱顶' };
const targetLabels = { Framing: '结构梁', Column: '柱', Foundation: '基础', Connection: '连接件',
  GenericModel: '常规模型', Wall: '墙', Floor: '楼板', Roof: '屋面', Panel: '幕墙嵌板' };
const stopLabels = {
  member_limit: '构件数量上限', collection_time_limit: '几何收集时间上限', time_limit: '检查时间上限',
  pair_limit: '构件对上限', boolean_limit: '求交上限', projection_limit: '面投影上限',
  splice_result_limit: '接头记录上限', datum_step_result_limit: '框架标高记录上限'
};

function summarizeNativeAudit(audit) {
  if (!audit || typeof audit !== 'object') return null;
  const aga = audit.architectureGeometryAudit ?? {};
  const geo = aga.steelGeometry;
  const available = audit.auditCoverage?.architectureGeometry !== false && !!audit.architectureGeometryAudit;
  const defects = [], samples = {};
  const add = (key, label, severity, count, returned) => {
    if (count > 0) defects.push({ key, label, severity, count, ...(returned !== undefined ? { returned } : {}) });
  };
  const rawGaps = geo?.structuralBeamEndpointGaps ?? aga.beamEndpointGaps ?? [];
  // Older hosts included touching tips in the open-gap list.
  const previousUneven = rawGaps.filter(g => g.evidence === 'UnevenFaceContactCandidate');
  for (const [prefix, field, label, severity] of nativeChecks) {
    const key = prefix + 'TotalCount';
    let rows = Array.isArray(aga[field]) ? aga[field] : [];
    let count = aga[key] ?? rows.length;
    if (field === 'beamEndpointGaps') {
      rows = rawGaps.filter(g => g.evidence !== 'UnevenFaceContactCandidate');
      count = Math.max(rows.length, count - previousUneven.length);
    }
    samples[field] = rows;
    add(key, label, severity, count, rows.length);
  }
  const uneven = geo?.unevenFaceContacts ?? previousUneven;
  samples.unevenFaceContacts = uneven;
  add('unevenFaceContacts', '梁柱端面局部接触待核', 'P1', uneven.length, uneven.length);
  for (const [key, label] of [
    ['duplicateOrOverlappingBeams', '重叠梁候选'], ['duplicateOrOverlappingColumns', '重叠柱候选'],
    ['orphanOrFragmentStructuralMembers', '孤立或过短构件候选'], ['duplicateEnvelopeCandidates', '实体包围范围重复候选'],
    ['spliceAlignmentCandidates', '相邻钢构件错台候选'], ['frameDatumStepCandidates', '平行刚架标高差候选']
  ]) {
    const rows = geo?.[key] ?? [];
    if (rows.length) samples[key] = rows;
    add(key, label, 'P1', rows.length, rows.length);
  }
  add('warningCount', 'Revit 原生警告', 'P2', audit.warningCount);
  add('duplicateMarks', '重复标记', 'P2', audit.duplicateMarks?.length);
  const unknown = geo?.unknown ?? [];
  const unknownByReason = {};
  for (const row of unknown) {
    const code = row.reasonCode ?? row.check ?? 'Endpoint';
    unknownByReason[code] = (unknownByReason[code] ?? 0) + 1;
  }
  const geometry = geo ? {
    deep: audit.auditCoverage?.deepSteelGeometry === true,
    coverage: geo.coverage ?? null, truncated: geo.truncated !== false,
    unknownCount: unknown.length, unknownByReason, unknown
  } : null;
  return {
    available, geometry, warningCount: audit.warningCount ?? null,
    scannedCounts: {
      walls: aga.scannedWallCount ?? 0, floors: aga.scannedFloorCount ?? 0, roofs: aga.scannedRoofCount ?? 0,
      columns: aga.scannedColumnCount ?? 0, beams: aga.scannedBeamCount ?? 0, foundations: aga.scannedFoundationCount ?? 0,
      stairs: aga.scannedStairCount ?? 0, doors: aga.doorCount ?? 0, windows: aga.windowCount ?? 0, rooms: aga.scannedRoomCount ?? 0
    },
    hasIssues: !available || aga.hasIssues === true || defects.length > 0 || !!geometry?.truncated || unknown.length > 0,
    defects, samples
  };
}

function buildElementAnomalies({ modelConcrete, auditSummary, cadExpected, modelBoq }) {
  const rows = [];
  const materialIssues = new Set((auditSummary?.samples?.structuralFamilyMismatches ?? []).map(s => s.elementId));
  for (const s of modelConcrete.steelMembersInConcreteCats ?? []) {
    const mismatch = materialIssues.has(s.elementId);
    rows.push({
      severity: mismatch ? 'P0' : 'P1', type: mismatch ? '结构族或材质错用' : '型钢构件范围待核', category: s.category,
      elementId: s.elementId, level: s.level,
      coords: s.boundsMm ? [s.boundsMm.centerXMm,s.boundsMm.centerYMm,s.boundsMm.centerZMm].filter(Number.isFinite).join(', ') || '—' : '—',
      summary: `${s.familyName} / ${s.typeName}（${s.volumeM3} m³）`,
      action: mismatch ? '核对原生审计记录及图纸要求后更正族和材质' : '核对钢结构分区及构件材质，已从混凝土对账中单列'
    });
  }
  for (const m of (modelConcrete.maskedElementSamples ?? []).slice(0, 15)) {
    rows.push({
      severity: 'P1', type: '面层/保温遮蔽主材质', category: m.category,
      elementId: m.elementId, level: m.level,
      coords: m.boundsMm ? `${m.boundsMm.centerXMm}, ${m.boundsMm.centerYMm}` : '—',
      summary: `${m.typeName}（BOQ 主材质：${m.material}，总 ${m.volumeM3} m³）`,
      action: '重载新版插件启用 GetMaterialVolume 拆解结构混凝土层厚度'
    });
  }
  for (const st of (modelConcrete.zeroStairSamples ?? []).slice(0, 15)) {
    rows.push({
      severity: 'P1', type: '现浇楼梯零体积', category: 'stair',
      elementId: st.elementId, level: st.level,
      coords: st.boundsMm ? `${st.boundsMm.centerXMm}, ${st.boundsMm.centerYMm}` : '—',
      summary: `${st.familyName} / ${st.typeName}（BuiltIn 体积 0 m³）`,
      action: '重载新版插件启用 Solid.Volume 兜底求和或按详图补算'
    });
  }
  for (const sp of cadExpected.oversizedBeamSpans ?? []) {
    rows.push({
      severity: 'P2', type: 'CAD超长合并梁线', category: 'beam',
      elementId: null, level: sp.floorKey ?? sp.title ?? '—',
      coords: `${sp.xMm}, ${sp.yMm}`,
      summary: `跨度 ${sp.spanMm} mm，宽 ${sp.widthMm ?? '?'} / 高 ${sp.depthMm ?? '?'} mm`,
      action: '人工核对 CAD 原图是否存在连续通长未打断梁线'
    });
  }
  const s = auditSummary?.samples ?? {};
  const modelRows = new Map((modelBoq?.details ?? []).map(d => [d.elementId, d]));
  function position(id) {
    const r = modelRows.get(id);
    const bb = r?.boundsMm;
    return {
      level: normalizeReviewFloorKey(r?.level) ?? '—',
      coords: Number.isFinite(bb?.centerXMm) && Number.isFinite(bb?.centerYMm)
        ? `${round2(bb.centerXMm)}, ${round2(bb.centerYMm)}` : '—'
    };
  }
  for (const [list, uneven] of [[s.beamEndpointGaps, false], [s.unevenFaceContacts, true]]) {
    for (const g of list ?? []) {
      const column = g.endpoint === 'top' || g.endpoint === 'bottom';
      const target = targetLabels[g.nearestTargetKind] ?? g.nearestTargetKind;
      rows.push({
        severity: uneven ? 'P1' : 'P0', type: uneven ? '端面局部接触待核' : '端面间隙候选',
        category: column ? 'column' : 'beam', elementId: g.beamId, ...position(g.beamId),
        summary: `${endpointLabels[g.endpoint] ?? g.endpoint}至${target} ${g.nearestTargetId}，最小距离 ${fmtNum(g.clearGapMm)} mm` +
          (g.sampledMaximumMm == null ? '' : `，最大距离 ${fmtNum(g.sampledMaximumMm)} mm`),
        action: uneven ? '已有局部接触，复核端面、承托和连接件' : '复核连接详图、实际支承与端部切割'
      });
    }
  }
  for (const g of s.wallColumnEndpointGaps ?? []) {
    rows.push({ severity: 'P1', type: '墙柱端缝隙', category: 'wall', elementId: g.wallId, ...position(g.wallId),
      summary: `${endpointLabels[g.endpoint] ?? g.endpoint}至柱 ${g.columnId}，间距 ${g.gapMm} mm`, action: '核查柱面与墙端连接' });
  }
  for (const g of s.spliceAlignmentCandidates ?? []) {
    rows.push({ severity: 'P1', type: '相邻钢构件错台候选', category: 'beam', elementId: g.firstId, ...position(g.firstId),
      summary: `相邻构件 ${g.secondId}，底面差 ${fmtNum(g.undersideStepMm)} mm，顶面差 ${fmtNum(g.topStepMm)} mm，横向偏差 ${fmtNum(g.axisLateralOffsetMm)} mm`,
      action: '核对两侧实际承托面与坡度，区分轴线和实体标高' });
  }
  for (const g of s.frameDatumStepCandidates ?? []) {
    rows.push({ severity: 'P1', type: '平行刚架标高差候选', category: 'beam', elementId: g.firstId, ...position(g.firstId),
      summary: `相邻构件 ${g.secondId}，顶面包围范围高差 ${fmtNum(g.topElevationStepMm)} mm`,
      action: '在相同横向位置复测翼缘、檩托，避开加劲板' });
  }
  for (const w of s.isolatedShortWallStubs ?? []) {
    rows.push({
      severity: 'P1', type: '孤立短墙头', category: 'wall',
      elementId: w.wallId, ...position(w.wallId),
      summary: `长 ${w.lengthMm} mm（起点${w.startConnected ? '已连接' : '未连接'}，终点${w.endConnected ? '已连接' : '未连接'}）`,
      action: '核查是否为建模残留碎片墙或漏接柱边'
    });
  }
  for (const w of s.closeParallelOverlappingWalls ?? []) {
    rows.push({
      severity: 'P1', type: '近距离平行重叠墙', category: 'wall',
      elementId: `${w.wallIdA}/${w.wallIdB}`, ...position(w.wallIdA),
      summary: `间距 ${w.spacingMm} mm，重叠 ${w.overlapMm} mm`,
      action: '复核是否重复建模或双墙未合并'
    });
  }
  for (const g of s.wallToWallEndpointGaps ?? []) {
    rows.push({
      severity: 'P1', type: '墙端未接缝隙', category: 'wall',
      elementId: `${g.wallId}→${g.nearestWallId}`, ...position(g.wallId),
      summary: `${endpointLabels[g.endpoint] ?? g.endpoint}缝隙 ${g.clearGapMm} mm`,
      action: '对照平面图检查是否漏建转角/门垛'
    });
  }
  for (const c of s.exposedFacadeColumns ?? []) {
    rows.push({
      severity: 'P2', type: '外立面凸出柱', category: 'column',
      elementId: c.columnId, ...position(c.columnId),
      summary: `与 ${c.wallId}（${c.wallTypeName}）凸出 ${c.protrusionMm} mm`,
      action: '核对外墙定位线与建筑大样是否要求包柱'
    });
  }
  return rows;
}

function inferVarianceCause({ catKey, cad, model, diffPct }) {
  if (catKey === 'stair' && model.count > 0 && model.volumeM3 === 0) return 'zero_volume_in_revit';
  if (model.finishMaskedCount > 0) return 'finish_layer_masks_concrete';
  if (cad.volumeM3 === null) return 'cad_spec_incomplete';
  if (cad.status === 'partial') return 'cad_spec_partial';
  if (cad.count !== null && model.count !== cad.count) {
    return model.count < cad.count ? 'missing_elements' : 'extra_elements';
  }
  if (diffPct !== null && diffPct < -5 && diffPct >= -15) return 'overlap_deduction_difference';
  if (diffPct !== null && Math.abs(diffPct) > 5) return 'possible_section_or_height_mismatch';
  return 'within_tolerance';
}

const CAUSE_LABELS = Object.freeze({
  zero_volume_in_revit: 'Revit 楼梯内置体积为 0（需按实体/详图另算）',
  finish_layer_masks_concrete: '复合层主材质被防潮/保温层遮蔽，需核对结构层厚度',
  cad_spec_incomplete: 'CAD 缺闭合尺寸/高度依据，暂无法对比',
  cad_spec_partial: 'CAD 按外包/默认规则估算，对比仅供参考',
  missing_elements: '模型构件数量少于 CAD（疑似漏建或截短）',
  extra_elements: '模型构件数量多于 CAD（疑似多建或拆分重复）',
  overlap_deduction_difference: '模型略少，符合梁柱板节点重叠扣减区间',
  possible_section_or_height_mismatch: '数量相近但体积超差，疑似截面/板厚/标高建错',
  within_tolerance: '在允许偏差范围内'
});

export function analyzeCadModelReview({
  documentInfo = {},
  modelLevels = [],
  modelBoq = null,
  modelAudit = null,
  cadPipelineResult = null,
  structuralTakeoff = null,
  cadLevelTable = null,
  cadExpectations = null,
  expectedScopeLedger = null,
  warningTolerancePct = 5,
  mismatchTolerancePct = 12,
  levelToleranceMm = 20
} = {}) {
  const modelConcrete = summarizeModelConcrete(modelBoq);
  const cadExpected = extractCadConcreteExpectations({ cadPipelineResult, structuralTakeoff, cadLevelTable, cadExpectations });
  const levelReview = compareLevels(modelLevels, cadExpected.levels, modelConcrete.byLevel, levelToleranceMm);
  const auditSummary = summarizeNativeAudit(modelAudit);
  if (auditSummary?.geometry) {
    const byId = new Map((modelBoq?.details ?? []).map(row => [row.elementId, row]));
    auditSummary.geometry.unknown = auditSummary.geometry.unknown.map(item => {
      const row = byId.get(item.elementId);
      return { ...item, level: row?.level, typeName: row?.typeName, category: row?.category };
    });
  }
  const openingComparison = expectedScopeLedger && modelBoq
    ? buildBoqScopeComparison(modelBoq, expectedScopeLedger)
    : null;
  const nativeMembers = modelAudit?.architectureGeometryAudit?.steelGeometry?.members ?? [];
  const steelIds = new Set(modelConcrete.steelMembersInConcreteCats.map(x => x.elementId).filter(id => id != null));
  const elementMatching = matchCadElementsToModel({
    structuralTakeoff,
    nativeMembers,
    modelBoqDetails: (modelBoq?.details ?? []).filter(r => !steelIds.has(r.elementId)),
    normalizeFloor: normalizeReviewFloorKey,
    blockedFloors: new Set(levelReview.rows.filter(r => r.status === 'ambiguous_level').map(r => r.floorKey)),
    fullDetails: true
  });
  const memberEndpoints = reviewMemberEndpoints({
    matching: elementMatching, nativeMembers, geometry: auditSummary?.geometry, samples: auditSummary?.samples, steelIds,
    modelBoqDetails: modelBoq?.details ?? [], cadLevels: cadExpected.levels, normalizeFloor: normalizeReviewFloorKey
  });
  const elementAnomalies = buildElementAnomalies({ modelConcrete, auditSummary, cadExpected, modelBoq });
  const findings = [];
  const conflictCount = structuralTakeoff?.beamTakeoff?.conflictCount ?? 0;
  if (conflictCount) findings.push({
    severity: 'P1', code: 'cad_beam_section_conflict', category: 'beam', count: conflictCount,
    message: `${conflictCount} 根梁相邻截面标注冲突，未按默认梁截面补算，梁体积为部分量。请对照原图复核两侧候选。`
  });
  if (elementMatching) {
    for (const grp of [elementMatching.columns, elementMatching.beams]) {
      const category = grp.kind;
      const label = category === 'column' ? '柱' : '梁';
      const addIssue = (severity, code, count, message) => {
        if (count) findings.push({ severity, code, category, count, message });
      };
      const coverage = grp.inputCoverage;
      if (coverage.truncated || coverage.invalidCad || coverage.invalidModel) {
        findings.push({
          severity: 'P1', code: 'matching_input_incomplete', category,
          message: `${label}配对输入不全，CAD 返回 ${coverage.returnedCad}/${coverage.expectedCad}，楼层或坐标无效的 CAD 构件 ${coverage.invalidCad} 件、模型构件 ${coverage.invalidModel} 件。配对统计限于可用记录。`
        });
      }
      const incomplete = modelConcrete.truncated || coverage.truncated || !!coverage.invalidCad || !!coverage.invalidModel;
      const weakFloors = grp.registrations.filter(r => r.registrationStatus === 'warning').map(r => r.floorKey);
      addIssue('P1', 'weak_floor_registration', weakFloors.length,
        `${label}在 ${weakFloors.join('、')} 的配准依据不足或偏差较大，请先复核坐标变换。`);
      addIssue('P0', 'section_mismatch', grp.sectionMismatchCount, `${label}截面不符 ${grp.sectionMismatchCount} 处，请按坐标复核对应关系和尺寸。`);
      addIssue('P1', 'inferred_section_difference', grp.inferredMismatchCount, `${label}推断截面与模型不同 ${grp.inferredMismatchCount} 处，须先核对标注所属跨。`);
      addIssue('P1', 'ambiguous_spatial_match', grp.ambiguousSkippedCount, `${label}空间配对待核 ${grp.ambiguousSkippedCount} 对，未纳入成功配对。`);
      const oneSided = grp.unregisteredFloors.filter(f => !f.reason).length;
      addIssue('P1', 'one_sided_floor', oneSided, `${label}有 ${oneSided} 个楼层仅单侧有数据，未进行配准。`);
      addIssue('P1', 'unpaired_elements', grp.missingCount + grp.extraCount, `${label}未一对一配对，CAD ${grp.missingCount} 件，模型 ${grp.extraCount} 件。需排查分段、合跨及输入完整性。`);
      addIssue('P1', 'unreadable_section', grp.sectionCounts.unknown, `${label}已配对但截面资料不足 ${grp.sectionCounts.unknown} 件。`);
      for (const sm of [...grp.sectionMismatches, ...grp.inferredMismatches]) {
        const inferred = sm.sectionStatus === 'inferred_mismatch';
        elementAnomalies.push({
          severity: inferred ? 'P1' : 'P0',
          type: inferred ? '梁推断截面待核' : `${label}截面不符`,
          category: sm.kind,
          elementId: sm.elementId,
          level: sm.floorKey,
          coords: sm.coordsMm,
          summary: `${inferred ? '推断' : '图纸'} ${sm.cadSection}，模型 ${sm.revitSection}（${sm.revitType}，距 ${sm.distMm} mm）${sm.calloutHandle ? `，标注句柄 ${sm.calloutHandle}` : ''}`,
          action: inferred ? '核查标注归属与相邻跨截面，勿直接改模' : '核查对应轴网位置截面是否建错'
        });
      }
      for (const ms of grp.missingInModel) {
        const overlap = ms.projection?.elementIds?.length;
        const unresolved = incomplete || overlap || !ms.explicitSection || weakFloors.includes(ms.floorKey);
        elementAnomalies.push({
          severity: 'P1',
          type: unresolved ? `${label}未配对` : `疑似漏建${label}`,
          category: ms.kind,
          elementId: null,
          level: ms.floorKey,
          coords: ms.coordsMm,
          summary: `${evidenceLabel(ms)} ${ms.cadSection}${ms.spanMm ? `，跨长 ${ms.spanMm} mm` : ''}${overlap ? `，投影覆盖 ${ms.projection.coveragePct}%` : ''}`,
          action: overlap ? `核查分段或合跨，关联 ID ${ms.projection.elementIds.join('、')}` :
            (incomplete ? '补齐输入后重新配对' : '对照配准后坐标复核模型是否漏建或截短')
        });
      }
    }
  }
  const siteSlabVolumeM3 = round2(modelConcrete.byCategory.slab?.levelVolumes?.SITE ?? 0);

  const quantityRows = [];

  for (const key of CATEGORY_ORDER) {
    const m = modelConcrete.byCategory[key];
    const c = cadExpected.categories[key];
    // Compare superstructure building slabs against CAD floor slabs (exclude outdoor SITE pavement when CAD slabs are superstructure-only)
    const compareModelVol = (key === 'slab' && siteSlabVolumeM3 > 0 && c.basis === 'slab_envelope_estimate')
      ? round2(m.volumeM3 - siteSlabVolumeM3)
      : m.volumeM3;
    const diffM3 = c.volumeM3 !== null ? round2(compareModelVol - c.volumeM3) : null;
    const diffPct = (c.volumeM3 !== null && c.volumeM3 > 0)
      ? round2(((compareModelVol - c.volumeM3) / c.volumeM3) * 100)
      : null;
    const refBasisVol = c.netRefVolumeM3 ?? c.volumeM3;
    const netRefDiffM3 = refBasisVol !== null ? round2(compareModelVol - refBasisVol) : null;
    const netRefDiffPct = (refBasisVol !== null && refBasisVol > 0)
      ? round2(((compareModelVol - refBasisVol) / refBasisVol) * 100)
      : null;
    const compareModelGrossVol = (key === 'slab' && siteSlabVolumeM3 > 0 && c.basis === 'slab_envelope_estimate')
      ? round2(m.grossVolumeM3 - siteSlabVolumeM3)
      : m.grossVolumeM3;
    const grossDiffM3 = c.volumeM3 !== null ? round2(compareModelGrossVol - c.volumeM3) : null;
    const grossDiffPct = (c.volumeM3 !== null && c.volumeM3 > 0)
      ? round2(((compareModelGrossVol - c.volumeM3) / c.volumeM3) * 100)
      : null;
    const extraSiteNote = (key === 'slab' && siteSlabVolumeM3 > 0 && c.basis === 'slab_envelope_estimate')
      ? [`主体板 ${compareModelVol} m³ 参与对比（另含室外地坪 ${siteSlabVolumeM3} m³）`]
      : [];

    let status = 'unknown';
    if (c.volumeM3 !== null) {
      if (c.status === 'partial') {
        status = 'partial';
      } else if (netRefDiffPct !== null) {
        const abs = Math.abs(netRefDiffPct);
        status = abs <= warningTolerancePct ? 'match' : (abs <= mismatchTolerancePct ? 'warning' : 'mismatch');
      } else {
        status = m.volumeM3 === 0 ? 'match' : 'mismatch';
      }
    }

    const cause = inferVarianceCause({ catKey: key, cad: c, model: m, diffPct: netRefDiffPct ?? diffPct });
    quantityRows.push({
      category: key,
      label: CATEGORY_LABELS[key],
      cadCount: c.count,
      modelCount: m.count,
      countDiff: c.count !== null ? m.count - c.count : null,
      cadVolumeM3: c.volumeM3,
      cadNetRefVolumeM3: c.netRefVolumeM3,
      modelGrossVolumeM3: m.grossVolumeM3,
      compareModelGrossVolumeM3: compareModelGrossVol,
      grossDiffM3,
      grossDiffPct,
      modelVolumeM3: m.volumeM3,
      compareModelVolumeM3: compareModelVol,
      diffM3,
      diffPct,
      netRefDiffM3,
      netRefDiffPct,
      status,
      cadBasis: c.basis,
      cause,
      causeLabel: CAUSE_LABELS[cause] ?? cause,
      missingBasis: c.missingBasis,
      notes: [...c.notes, ...extraSiteNote],
      finishMaskedVolumeM3: m.finishMaskedVolumeM3,
      grades: m.grades,
      subKinds: m.subKinds
    });

    if (status === 'mismatch') {
      findings.push({
        severity: 'P0',
        code: 'concrete_volume_mismatch',
        category: key,
        message: `${CATEGORY_LABELS[key]}混凝土体积按净参口径偏差 ${netRefDiffPct > 0 ? '+' : ''}${netRefDiffPct}%（CAD 毛 ${c.volumeM3} / 净参 ${refBasisVol} m³ vs 模型 ${m.volumeM3} m³）：${CAUSE_LABELS[cause]}`
      });
    } else if (status === 'warning') {
      findings.push({
        severity: 'P1',
        code: 'concrete_volume_warning',
        category: key,
        message: `${CATEGORY_LABELS[key]}混凝土体积按净参口径偏差 ${netRefDiffPct > 0 ? '+' : ''}${netRefDiffPct}%（CAD 毛 ${c.volumeM3} / 净参 ${refBasisVol} m³ vs 模型 ${m.volumeM3} m³）：${CAUSE_LABELS[cause]}`
      });
    }
    if (m.finishMaskedCount > 0) {
      findings.push({
        severity: 'P1',
        code: 'finish_layer_masks_concrete',
        category: key,
        message: `${CATEGORY_LABELS[key]}中有 ${m.finishMaskedCount} 个构件（${m.finishMaskedVolumeM3} m³）在 Revit BOQ 中以防潮/保温等面层作为主材质返回，统计体积可能包含非混凝土构造层`
      });
    }
    if (key === 'stair' && m.zeroVolumeCount > 0) {
      findings.push({
        severity: 'P1',
        code: 'stair_zero_volume',
        category: key,
        message: `模型中有 ${m.zeroVolumeCount} 部现浇混凝土楼梯在 Revit 内置工程量中体积为 0 m³，需另按梯段/平台几何或重载新版插件 Solid.Volume 兜底核算`
      });
    }
    if (m.steelFamilyCount > 0) {
      findings.push({
        severity: 'P1',
        code: 'steel_family_in_concrete_category',
        category: key,
        message: `${CATEGORY_LABELS[key]}中有 ${m.steelFamilyCount} 个型钢构件，已从混凝土取量和配对中单列，请核对是否属于钢结构分区。`
      });
    }
    if (m.missingGradeCount > 0) {
      findings.push({
        severity: 'P2',
        code: 'missing_concrete_grade',
        category: key,
        message: `${CATEGORY_LABELS[key]}中有 ${m.missingGradeCount} 个构件未标明混凝土强度等级（如 C30/C35/C40/C50）`
      });
    }
  }

  for (const li of levelReview.issues) findings.push(li);
  if (auditSummary) {
    const geo = auditSummary.geometry;
    if (!auditSummary.available || !geo) findings.push({
      severity: 'P1', code: 'geometry_audit_unavailable', message: '缺少原生构件端面几何检查数据，不能确认端部接触。'
    });
    if (geo?.truncated) {
      const reasons = (geo.coverage?.stopReasons ?? []).map(k => stopLabels[k] ?? k).join('、');
      findings.push({ severity: 'P1', code: 'geometry_audit_truncated',
        message: `精细几何检查未覆盖全部对象${reasons ? `（${reasons}）` : ''}。${geo.deep ? '保留未查范围。' : '可启用深度检查复核。'}` });
    }
    if (geo?.unknownCount) findings.push({
      severity: 'P1', code: 'geometry_evidence_unknown', count: geo.unknownCount,
      message: `有 ${geo.unknownCount} 条几何证据未判定，按原因分组复核，不能直接判为构件脱开。`
    });
    if (auditSummary.hasIssues && !auditSummary.defects.length && geo && !geo.truncated && !geo.unknownCount) {
      findings.push({ severity: 'P1', code: 'additional_native_warnings', message: '原生审计含其他待核事项，请查阅完整原生结果。' });
    }
    for (const d of auditSummary.defects) {
      findings.push({
        severity: d.severity,
        code: d.key,
        count: d.count,
        message: `原生审计记录「${d.label}」${d.count} 处${d.returned < d.count ? `（原生明细仅返回 ${d.returned} 处）` : ''}`
      });
    }
  }
  if (modelConcrete.truncated) {
    const returned = modelBoq?.detailsReturnedCount ?? modelBoq?.details?.length ?? null;
    const total = modelBoq?.totals?.elementCount ?? null;
    const countNote = (Number.isFinite(returned) && Number.isFinite(total)) ? `（已返回 ${returned} / ${total} 项）` : '';
    findings.push({
      severity: 'P0',
      code: 'model_boq_truncated',
      message: `Revit BOQ 明细发生截断${countNote}，工程量汇总可能不完整，请按类别或楼层拆分读取`
    });
  }
  if (openingComparison && openingComparison.mismatchCount > 0) {
    findings.push({
      severity: 'P0',
      code: 'opening_schedule_mismatch',
      message: `门窗表应建实建对账发现 ${openingComparison.mismatchCount} 个型号数量不符`
    });
  }

  const allFloorKeys = [...new Set([
    ...modelConcrete.byLevel.map(l => l.floorKey),
    ...levelReview.rows.map(r => r.floorKey),
    ...CATEGORY_ORDER.flatMap(key => Object.keys(cadExpected.categories[key].levelVolumes ?? {}))
  ])];
  const levelQuantityRows = allFloorKeys.map(fk => {
    const ml = modelConcrete.byLevel.find(l => l.floorKey === fk);
    let cadTotal = 0, hasCad = false, comparableGross = 0, comparableNet = 0;
    const excludedCategories = [], partialCategories = [];
    const catBreakdown = {};
    for (const key of CATEGORY_ORDER) {
      const mv = ml?.categories?.[key] ?? 0;
      const gross = ml?.grossCategories?.[key] ?? mv;
      const cv = cadExpected.categories[key].levelVolumes?.[fk];
      const present = Number.isFinite(cv);
      if (present) {
        hasCad = true;
        cadTotal += cv;
        comparableGross += gross;
        comparableNet += mv;
        if (cadExpected.categories[key].status === 'partial') partialCategories.push(key);
      } else if (mv > 0 || gross > 0) {
        excludedCategories.push(key);
      }
      if (mv > 0 || gross > 0 || present) {
        catBreakdown[key] = { modelM3: round2(mv), modelGrossM3: round2(gross), cadM3: present ? round2(cv) : null };
      }
    }
    const modelTotal = ml?.concreteVolumeM3 ?? 0;
    const blocked = modelConcrete.truncated || levelReview.rows.some(r => r.floorKey === fk && r.status === 'ambiguous_level');
    // Compare like categories on the gross basis. Never spread an aggregate
    // net deduction across floors or count an absent CAD quantity as zero.
    const compareModelGrossM3 = hasCad && !blocked ? round2(comparableGross) : null;
    const diffM3 = compareModelGrossM3 === null ? null : round2(compareModelGrossM3 - round2(cadTotal));
    const diffPct = diffM3 !== null && round2(cadTotal) > 0 ? round2(diffM3 / round2(cadTotal) * 100) : null;
    return {
      floorKey: fk,
      rawLabels: ml?.rawLabels ?? [],
      modelConcreteM3: round2(modelTotal),
      cadConcreteM3: hasCad ? round2(cadTotal) : null,
      comparisonBasis: 'same_category_gross',
      comparisonStatus: blocked ? 'blocked' : !hasCad ? 'no_cad' : (excludedCategories.length || partialCategories.length) ? 'partial' : 'available',
      compareModelGrossM3,
      excludedModelM3: round2(Math.max(0, modelTotal - comparableNet)),
      excludedCategories,
      partialCategories,
      diffM3,
      diffPct,
      categories: catBreakdown
    };
  });

  // Keep high-priority evidence ahead of long unpaired lists in every format.
  elementAnomalies.sort((a, b) => a.severity.localeCompare(b.severity));
  const p0Count = findings.filter(f => f.severity === 'P0').length;
  const p1Count = findings.filter(f => f.severity === 'P1').length;
  const p2Count = findings.filter(f => f.severity === 'P2').length;
  const overallStatus = p0Count > 0 ? 'fail_review_required'
    : (p1Count > 0 || cadExpected.knownCategoryCount === 0 ? 'warning_review_required' : 'pass');

  const review = {
    schemaVersion: 2,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    document: {
      title: documentInfo.title ?? modelBoq?.documentTitle ?? null,
      path: documentInfo.path ?? null,
      identity: documentInfo.identity ?? modelBoq?.documentIdentity ?? modelAudit?.documentIdentity ?? null,
      revision: documentInfo.revision ?? modelBoq?.documentRevision ?? modelAudit?.documentRevision ?? null
    },
    cadSource: cadExpected.sourceType,
    cadAxisGrid: cadExpected.axisGrid ? {
      verticalCount: cadExpected.axisGrid.verticalCount,
      horizontalCount: cadExpected.axisGrid.horizontalCount,
      hasGrid: cadExpected.axisGrid.hasGrid
    } : null,
    cadStructuralNotes: cadExpected.structuralNotes,
    tolerances: { warningTolerancePct, mismatchTolerancePct, levelToleranceMm },
    overallStatus,
    summary: {
      modelConcreteVolumeM3: modelConcrete.totalConcreteVolumeM3,
      modelDirectConcreteMaterialVolumeM3: modelConcrete.directConcreteMaterialVolumeM3,
      modelFinishMaskedVolumeM3: modelConcrete.finishMaskedVolumeM3,
      nativeTakeoffElementCount: modelConcrete.nativeTakeoffElementCount,
      solidFallbackElementCount: modelConcrete.solidFallbackElementCount,
      cadConcreteVolumeM3: cadExpected.totalCadVolumeM3,
      cadNetRefVolumeM3: cadExpected.totalCadNetRefVolumeM3,
      cadKnownCategoryCount: cadExpected.knownCategoryCount,
      modelConcreteElementCount: modelConcrete.totalConcreteElementCount,
      elementAnomalyCount: elementAnomalies.length,
      boqTruncated: modelConcrete.truncated,
      geometryTruncated: auditSummary?.geometry?.truncated ?? null,
      geometryUnknownCount: auditSummary?.geometry?.unknownCount ?? null,
      p0Count,
      p1Count,
      p2Count
    },
    quantityRows,
    levelQuantityRows,
    modelByGrade: modelConcrete.byGrade,
    excludedWalls: modelConcrete.excludedWalls,
    steelMembersInConcreteCats: modelConcrete.steelMembersInConcreteCats,
    levelReview,
    auditSummary,
    boqCategoryCounts: modelBoq?.categoryCounts ?? [],
    elementMatching,
    memberEndpoints,
    siteSlabVolumeM3,
    elementAnomalies,
    openingComparison,
    unverifiedNotes: cadExpected.unverifiedNotes,
    findings
  };

  return { ...review, markdown: renderCadModelReviewMarkdown(review) };
}

const fmtNum = v => (v === null || v === undefined || !Number.isFinite(v)) ? '—' : v.toFixed(2);
const fmtPct = v => (v === null || v === undefined || !Number.isFinite(v)) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
const mdCell = v => String(v ?? '').replace(/\r?\n/g, ' ').replaceAll('|', '｜');
const evidenceLabels = {
  default_section: '默认截面', direct_callout: '直接标注', shared_callout: '共用标注',
  collinear_span_propagation: '跨间推断', conflicting_span_callouts: '相邻标注冲突'
};
function evidenceLabel(item) {
  return evidenceLabels[item.sectionEvidenceSource] ?? 'CAD 截面';
}

function levelParts(row) {
  const label = k => CATEGORY_LABELS[k]?.replace(/（.*）/, '') ?? k;
  const comparable = Object.entries(row.categories ?? {})
    .filter(([,v]) => v.cadM3 !== null)
    .map(([k,v]) => `${label(k)} ${fmtNum(v.modelGrossM3 ?? v.modelM3)}（图 ${fmtNum(v.cadM3)}）`);
  if (row.excludedCategories?.length) comparable.push(`未比 ${row.excludedCategories.map(label).join('、')}`);
  if (row.partialCategories?.length) comparable.push(`部分量或估算 ${row.partialCategories.map(label).join('、')}`);
  if (row.comparisonStatus === 'blocked') comparable.push('输入截断或楼层归属冲突，暂停比较');
  return comparable.join('，') || '—';
}

function pairReason(item) {
  switch (item.reason) {
    case 'direction_conflict': return `平面方向不符，折算角差 ${item.angleDiffDeg}°`;
    case 'transverse_separation': return `横向投影无重叠，偏移 ${item.transverseMm} mm`;
    case 'disjoint_spans': return '沿梁方向无重叠';
    case 'span_conflict': return `跨度不符，图示 ${item.spanMm} mm，模型投影 ${item.modelSpanMm} mm，请查分段或合跨`;
    default: return '中心距与截面宽度差均偏大';
  }
}

function candidateSizes(item) {
  return (item.sectionCandidates ?? []).map(s => `${s.widthMm}×${s.depthMm}（邻跨净距 ${s.gapMm} mm，标注 ${s.x}, ${s.y}${s.handle ? `，句柄 ${s.handle}` : ''}）`).join('、');
}

const sectionStatusLabels = {
  match: '截面一致', mismatch: '截面不符', inferred_match: '推断相符',
  inferred_mismatch: '推断差异待核', conflict: '相邻标注冲突', fallback: '默认截面未核', unknown: '资料不足',
  ambiguous: '配对待核对', unpaired: '未配对', steel_separate: '型钢单列'
};
function endpointResult(e) {
  if (e.status === 'gap') return '间隙候选';
  if (e.status === 'uneven') return '局部接触待核';
  if (e.status === 'unknown') return geometryReasonLabels[e.reasonCode] ?? '未判定';
  if (e.status === 'no_finding') return '采样未报异常';
  return '缺检查证据';
}

const STATUS_ZH = {
  match: '一致',
  warning: '偏差预警',
  mismatch: '超差',
  partial: 'CAD估算(参考)',
  ambiguous_level: '多标高待核对',
  unknown: 'CAD缺依据',
  missing_in_model: '模型缺层',
  model_only: '仅模型',
  suspicious_extra: '疑似多余标高'
};
const OVERALL_ZH = {
  pass: '通过（无阻断偏差）',
  warning_review_required: '待人工复核（存在预警或 CAD 依据待补）',
  fail_review_required: '未通过（存在 P0 阻断偏差或建模缺陷）'
};

export function renderCadModelReviewMarkdown(review) {
  const doc = review.document ?? {};
  const s = review.summary ?? {};
  const lines = [
    `# CAD 图纸与既有 Revit 模型只读审查报告`,
    ``,
    `> **只读声明**：本报告严格只读生成，未创建写入计划，未修改或保存 Revit 模型。`,
    ``,
    `- **模型名称**：${doc.title ?? '—'}${doc.revision != null ? `（修订 ${doc.revision}）` : ''}`,
    `- **文档标识**：${doc.identity ?? '—'}`,
    `- **CAD 依据来源**：${review.cadSource}${review.cadAxisGrid ? `（独立轴网 ${review.cadAxisGrid.verticalCount}V×${review.cadAxisGrid.horizontalCount}H）` : ''}`,
    `- **审查结论**：**${OVERALL_ZH[review.overallStatus] ?? review.overallStatus}**（P0: ${s.p0Count} 条，P1: ${s.p1Count} 条，P2: ${s.p2Count} 条）`,
    `- **模型混凝土相关总体积**：**${fmtNum(s.modelConcreteVolumeM3)} m³**（明确混凝土主材质 ${fmtNum(s.modelDirectConcreteMaterialVolumeM3)} m³，面层遮蔽待核 ${fmtNum(s.modelFinishMaskedVolumeM3)} m³；原生材质明细 ${s.nativeTakeoffElementCount ?? 0} 件，实体兜底 ${s.solidFallbackElementCount ?? 0} 件）`,
    `- **CAD 已计混凝土体积**：${s.cadConcreteVolumeM3 !== null ? `毛体积 **${fmtNum(s.cadConcreteVolumeM3)} m³** / 估算净量 **${fmtNum(s.cadNetRefVolumeM3)} m³**（覆盖 ${s.cadKnownCategoryCount}/${CATEGORY_ORDER.length} 类，未定截面不计量）` : '暂缺完整闭合尺寸'}`,
    `- **对比容差**：按净参口径预警 ±${review.tolerances.warningTolerancePct}%，超差 ±${review.tolerances.mismatchTolerancePct}%，标高 ±${review.tolerances.levelToleranceMm} mm`,
    ``,
    `## 一、混凝土工程量总对比`,
    ``,
    `| 构件类别 | CAD 数量 | 模型数量 | CAD 毛量 (m³) | 模型毛量 (m³) | 毛差% | CAD 净参 (m³) | 模型实建 (m³) | 净参差值 | 净参偏差率 | 状态 | 原因/说明 |`,
    `|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|`
  ];

  for (const r of review.quantityRows ?? []) {
    const extras = [...(r.notes ?? []), ...(r.missingBasis?.length ? [`缺：${r.missingBasis.join('、')}`] : [])];
    const suffix = extras.length ? `；${extras.join('；')}` : '';
    lines.push(`| ${mdCell(r.label)} | ${r.cadCount ?? '—'} | ${r.modelCount} | ${fmtNum(r.cadVolumeM3)} | ${fmtNum(r.compareModelGrossVolumeM3 ?? r.modelGrossVolumeM3)} | ${fmtPct(r.grossDiffPct)} | ${fmtNum(r.cadNetRefVolumeM3)} | ${fmtNum(r.compareModelVolumeM3 ?? r.modelVolumeM3)} | ${fmtNum(r.netRefDiffM3)} | ${fmtPct(r.netRefDiffPct)} | ${STATUS_ZH[r.status] ?? r.status} | ${mdCell(`${r.causeLabel}${suffix}`)} |`);
  }

  if (review.cadStructuralNotes?.rawHits?.length) {
    lines.push(``, `### CAD 设计说明自动识别规则`, ``, review.cadStructuralNotes.rawHits.map(h => `- ${h}`).join('\n'));
  }

  const foundationRow = review.quantityRows?.find(r => r.category === 'foundation');
  if (foundationRow?.subKinds && Object.keys(foundationRow.subKinds).length > 0) {
    lines.push(``, `### 基础细项（模型）`, ``, `| 子类 | 数量 | 体积 (m³) |`, `|---|---:|---:|`);
    for (const [sk, data] of Object.entries(foundationRow.subKinds)) {
      lines.push(`| ${SUB_CATEGORY_LABELS[sk] ?? sk} | ${data.count} | ${fmtNum(data.volumeM3)} |`);
    }
  }

  lines.push(``, `### 混凝土强度等级分布（模型）`, ``, `| 强度等级 / 状态 | 体积 (m³) |`, `|---|---:|`);
  for (const [g, v] of Object.entries(review.modelByGrade ?? {}).sort((a, b) => b[1] - a[1])) {
    const label = g === 'masked_by_finish_or_insulation' ? '复合层被防潮/保温层遮蔽（待核实混凝土层）'
      : (g === 'unspecified' ? '未标明强度等级' : g);
    lines.push(`| ${label} | ${fmtNum(v)} |`);
  }

  const ew = review.excludedWalls ?? {};
  lines.push(
    ``,
    `### 已剔除的非现浇混凝土墙体（避免虚增混凝土方量）`,
    ``,
    `- 砌块/加气混凝土砌块/砖墙：${ew.masonry_wall?.count ?? 0} 段，${fmtNum(ew.masonry_wall?.volumeM3 ?? 0)} m³（面积 ${fmtNum(ew.masonry_wall?.areaM2 ?? 0)} m²）`,
    `- 幕墙/陶板/铝板等饰面墙：${ew.cladding_or_other_wall?.count ?? 0} 段，${fmtNum(ew.cladding_or_other_wall?.volumeM3 ?? 0)} m³`
  );

  lines.push('', '## 二、按楼层混凝土工程量明细', '',
    '同类差值只计入该层 CAD 有数量依据的类别。梁优先按截面乘长度算毛量，其余沿用模型实测量。模型全量和未比量保留实测口径，单位均为 m³。', '',
    '| 楼层 | 模型标高名 | CAD 已计量 | 模型同类毛量 | 同类差值 | 模型全量 | 未比量 | 范围说明 |',
    '|---|---|---:|---:|---:|---:|---:|---|');
  for (const row of review.levelQuantityRows ?? []) {
    lines.push(`| ${mdCell(row.floorKey)} | ${mdCell(row.rawLabels.join(' / ') || '—')} | ${fmtNum(row.cadConcreteM3)} | ${fmtNum(row.compareModelGrossM3)} | ${fmtNum(row.diffM3)} | ${fmtNum(row.modelConcreteM3)} | ${fmtNum(row.excludedModelM3)} | ${mdCell(levelParts(row))} |`);
  }

  lines.push(``, `## 三、楼层与标高核对`, ``, `| 楼层键 | CAD 标高 (mm) | 模型标高名 | 模型标高 (mm) | 偏差 (mm) | 宿主构件数 | 状态 |`, `|---|---:|---|---:|---:|---:|---|`);
  for (const row of review.levelReview?.rows ?? []) {
    lines.push(`| ${mdCell(row.floorKey)} | ${fmtNum(row.cadElevationMm)} | ${mdCell(row.modelLevelName ?? '—')} | ${fmtNum(row.modelElevationMm)} | ${fmtNum(row.deltaMm)} | ${row.elementCount} | ${STATUS_ZH[row.status] ?? row.status} |`);
  }

  if (review.auditSummary) {
    lines.push(``, `## 四、原生模型质量审计`, ``);
    const geo = review.auditSummary.geometry;
    if (geo) {
      const c = geo.coverage;
      const coverage = c ? `收集 ${c.collectedMemberCount}/${c.candidateMemberCount} 件，检查 ${c.examinedEndpointCount}/${c.structuralMemberCount * 2} 个梁柱端点。` : '当前原生版本未提供逐项覆盖数。';
      lines.push(`**${geo.deep ? '深度' : '常规'}几何检查${geo.truncated ? '有截断' : '无截断'}**　${coverage}未判定 ${geo.unknownCount} 条。`, '');
      const members = review.memberEndpoints;
      if (members?.count) lines.push(`清单中的 ${members.count} 根梁柱按构件汇总，两端未判定 ${members.bothUnknownCount} 根，单端未判定 ${members.oneUnknownCount} 根，缺端点检查记录 ${members.unverifiedCount} 根。端面内退量含设计留缝及连接切削，需对照支承详图。`, '');
      if (geo.unknownCount) lines.push('未判定原因按证据记录统计，' +
        Object.entries(geo.unknownByReason).map(([k, n]) => `${geometryReasonLabels[k] ?? '其他几何证据'} ${n} 条`).join('、') + '。', '');
    }
    if (!review.auditSummary.available || !geo) lines.push('原生几何证据不完整，端面支承未核实。', '');
    if (review.auditSummary.defects.length === 0) {
      if (!review.auditSummary.hasIssues && geo) lines.push('在本次检查范围内未报告原生几何异常。');
    } else {
      lines.push(`| 优先级 | 待核项 | 数量 | 原生返回明细 |`, `|---|---|---:|---:|`);
      for (const d of review.auditSummary.defects) {
        lines.push(`| ${d.severity} | ${d.label} | ${d.count} | ${d.returned ?? '—'} |`);
      }
    }
  }

  if (review.elementMatching) {
    const { columns: cm, beams: bm } = review.elementMatching;
    lines.push(
      ``,
      `## 四B、逐构件一对一空间配对汇总`,
      ``,
      `| 类别 | CAD 有效输入 | 模型有效输入 | 空间配对 | 配对率 | CAD 未配对 | 模型未配对 | 截面不符(仅明标) | 默认截面跳过 |`,
      `|---|---:|---:|---:|---:|---:|---:|---:|---:|`,
      `| 结构柱 | ${cm.totalCad} | ${cm.totalRevit} | ${cm.matchedCount} | ${cm.matchRatePct ?? '—'}% | ${cm.missingCount} | ${cm.extraCount} | ${cm.sectionMismatchCount} | ${cm.fallbackSkippedCount ?? 0} |`,
      `| 结构梁 | ${bm.totalCad} | ${bm.totalRevit} | ${bm.matchedCount} | ${bm.matchRatePct ?? '—'}% | ${bm.missingCount} | ${bm.extraCount} | ${bm.sectionMismatchCount} | ${bm.fallbackSkippedCount ?? 0} |`
    );
    for (const group of [cm, bm]) {
      const label = group.kind === 'beam' ? '梁' : '柱';
      if (group.unregisteredFloors?.length) {
        lines.push('', `**${label}未配准**（CAD/模型，未判漏建或多出） ` +
          group.unregisteredFloors.map(r => `${r.floorKey} ${r.cadCount}/${r.revitCount}（${r.reason ? '多标高' : '单侧有数据'}）`).join('、'));
      }
    }
    if (bm.sectionCounts) {
      const sc = bm.sectionCounts;
      lines.push('', `**已配对梁的截面依据**（共 ${bm.matchedCount} 根）`,
        '', `直接标注一致 ${sc.match} 根，不符 ${sc.mismatch} 根。推断截面一致 ${sc.inferred_match} 根，差异待核 ${sc.inferred_mismatch} 根。相邻标注冲突 ${sc.conflict} 根，默认截面 ${sc.fallback} 根，资料不足 ${sc.unknown} 根。`);
    }
    if (bm.missingCount && !bm.sampled) {
      const overlap = bm.missingInModel.filter(m => m.projection?.elementIds.length);
      const direct = bm.missingInModel.filter(m => m.explicitSection).length;
      lines.push('', `CAD 未配对梁中，直接标注 ${direct} 根，有同层模型梁投影覆盖线索 ${overlap.length} 根。两项可能交叉，需核对分段和合跨。投影仅取轴向包围盒，不能证明已建或重复。`);
    }
    if (bm.ambiguousPairs?.length) {
      lines.push('', `**梁待核对 ${bm.ambiguousSkippedCount} 对**（单列，未计入空间配对和两侧未配对数，最多列出 10 对）`,
        '', '| 楼层 | CAD 配准坐标 (mm) | CAD 截面 | 模型 ID | 模型类型 | 中心距 (mm) | 待核原因 |', '|---|---|---|---|---|---:|---|');
      for (const p of bm.ambiguousPairs.slice(0, 10)) {
        lines.push(`| ${p.floorKey} | ${p.coordsMm} | ${p.cadSection}（${evidenceLabel(p)}） | ${p.elementId} | ${String(p.revitType).replaceAll('|', '｜')} | ${p.distMm} | ${pairReason(p)} |`);
      }
    }
    if (bm.registrations?.length) {
      lines.push(``, `**各层梁配准精度**：` + bm.registrations.map(r => `${r.floorKey} ${r.matchedCount}/${r.cadCount}(${r.medianResidualMm == null ? '无有效残差' : `残差${r.medianResidualMm}mm`}${r.registrationStatus === 'warning' ? '⚠️' : ''})`).join('、'));
    }
    if (bm.topSectionMismatchPatterns?.length) {
      lines.push(``, `**高频梁截面不符模式（均来自 CAD 明标截面，已剔除未注次梁默认规则）**：` + bm.topSectionMismatchPatterns.slice(0, 10).map(p => `${p.pattern} (${p.count}处)`).join('、'));
    }
  }

  if (review.elementAnomalies?.length > 0) {
    lines.push(``, `## 五、逐构件异常定位清单（摘录 ${Math.min(review.elementAnomalies.length, 30)} 条，共 ${s.elementAnomalyCount ?? review.elementAnomalies.length} 条定位记录）`, ``, `| 优先级 | 异常类型 | 构件ID | 楼层 | 坐标(mm) | 详情 | 建议处置 |`, `|---|---|---|---|---|---|---|`);
    for (const a of review.elementAnomalies.slice(0, 30)) {
      lines.push(`| ${a.severity} | ${mdCell(a.type)} | ${mdCell(a.elementId ?? '—')} | ${mdCell(a.level)} | ${mdCell(a.coords)} | ${mdCell(a.summary)} | ${mdCell(a.action)} |`);
    }
  }

  if (review.findings?.length > 0) {
    lines.push(``, `## 六、审查问题汇总（按优先级）`, ``, `| 优先级 | 问题说明 |`, `|---|---|`);
    const rank = { P0: 0, P1: 1, P2: 2 };
    const sorted = [...review.findings].sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
    for (const f of sorted) lines.push(`| ${f.severity} | ${mdCell(f.message)} |`);
  }

  if (review.unverifiedNotes?.length > 0) {
    lines.push(``, `## 七、图纸缺失与待确认口径说明`, ``);
    for (const n of review.unverifiedNotes) lines.push(`- ${n}`);
  }

  lines.push(
    ``,
    `## 八、算量口径提示`,
    ``,
    `- 梁的净量按本次取量说明中的系数估算。板厚或梁高依据不足时采用 0.92 作为参考，实际扣减需核对三维实体。`,
    `- 随附 \`.xlsx\` 对账工作簿内含实时 Excel 求和/差值/偏差率公式，可直接发给建模人员核对整改。`,
    `- 楼板/屋面若以防潮层、保温隔热层作为复合构件主材质返回，加载本轮编译的新版 C# 插件后将自动切换为 \`GetMaterialVolume\` 精确混凝土层体积。`,
    `- 现浇楼梯加载新版 C# 插件后将自动启用 \`Solid.Volume\` 兜底求和。`,
    ``
  );

  return lines.join('\n');
}

export function buildCadModelReviewXlsxBuffer(review) {
  const qRows = [['构件类别', 'CAD数量', '模型数量', 'CAD毛量(m3)', '模型毛量(m3)', '毛差(%)', 'CAD净参(m3)', '模型实建(m3)', '净参差值(m3)', '净参偏差率(%)', '状态', '原因/说明']];
  let sumCadGross = 0, sumModelGross = 0, sumCadNet = 0, sumModel = 0;
  for (let i = 0; i < (review.quantityRows ?? []).length; i++) {
    const r = review.quantityRows[i];
    const excelRow = i + 2;
    const hasNet = Number.isFinite(r.cadNetRefVolumeM3);
    const gross = r.compareModelGrossVolumeM3 ?? r.modelGrossVolumeM3;
    const model = r.compareModelVolumeM3 ?? r.modelVolumeM3;
    const hasGross = Number.isFinite(r.cadVolumeM3) && Number.isFinite(gross);
    if (Number.isFinite(r.cadVolumeM3)) sumCadGross += r.cadVolumeM3;
    if (Number.isFinite(gross)) sumModelGross += gross;
    if (hasNet) sumCadNet += r.cadNetRefVolumeM3;
    if (Number.isFinite(model)) sumModel += model;
    qRows.push([
      r.label,
      r.cadCount ?? '',
      r.modelCount,
      r.cadVolumeM3 ?? '',
      gross ?? '',
      (hasGross && r.cadVolumeM3 > 0)
        ? { formula: `ROUND((E${excelRow}-D${excelRow})/D${excelRow}*100,2)`, cached: r.grossDiffPct }
        : '',
      r.cadNetRefVolumeM3 ?? '',
      model,
      hasNet ? { formula: `ROUND(H${excelRow}-G${excelRow},2)`, cached: round2(model - r.cadNetRefVolumeM3) } : '',
      (hasNet && r.cadNetRefVolumeM3 > 0)
        ? { formula: `ROUND((H${excelRow}-G${excelRow})/G${excelRow}*100,2)`, cached: r.netRefDiffPct }
        : '',
      STATUS_ZH[r.status] ?? r.status,
      [r.causeLabel, ...(r.notes ?? []), ...(r.missingBasis ?? [])].join('；')
    ]);
  }
  const qEnd = qRows.length;
  qRows.push([
    '合计',
    { formula: `SUM(B2:B${qEnd})`, cached: (review.quantityRows ?? []).reduce((s, r) => s + (r.cadCount ?? 0), 0) },
    { formula: `SUM(C2:C${qEnd})`, cached: (review.quantityRows ?? []).reduce((s, r) => s + (r.modelCount ?? 0), 0) },
    { formula: `SUM(D2:D${qEnd})`, cached: round2(sumCadGross) },
    { formula: `SUM(E2:E${qEnd})`, cached: round2(sumModelGross) },
    '',
    { formula: `SUM(G2:G${qEnd})`, cached: round2(sumCadNet) },
    { formula: `SUM(H2:H${qEnd})`, cached: round2(sumModel) },
    '', '', '', '含未闭合依据类别时合计仅供参考'
  ]);

  const lRows = [['楼层', '模型标高名', 'CAD已计量(m³)', '模型同类毛量(m³)', '同类差值(m³)', '模型全量(m³)', '未比实测量(m³)', '范围说明']];
  for (let i = 0; i < (review.levelQuantityRows ?? []).length; i++) {
    const r = review.levelQuantityRows[i];
    const er = i + 2;
    lRows.push([
      r.floorKey,
      r.rawLabels.join(' / '),
      r.cadConcreteM3 ?? '',
      r.compareModelGrossM3 ?? '',
      Number.isFinite(r.diffM3) ? { formula: `ROUND(D${er}-C${er},2)`, cached: r.diffM3 } : '',
      r.modelConcreteM3,
      r.excludedModelM3 ?? '',
      levelParts(r)
    ]);
  }
  const lEnd = lRows.length;
  if (lEnd > 1) lRows.push([
    '合计', '',
    { formula: `SUM(C2:C${lEnd})`, cached: round2((review.levelQuantityRows ?? []).reduce((s, r) => s + (r.cadConcreteM3 ?? 0), 0)) },
    ...[['D','compareModelGrossM3'],['E','diffM3'],['F','modelConcreteM3'],['G','excludedModelM3']].map(([col,key]) =>
      review.levelQuantityRows.some(r => Number.isFinite(r[key]))
        ? { formula: `SUM(${col}2:${col}${lEnd})`, cached: round2(review.levelQuantityRows.reduce((s,r) => s + (r[key] ?? 0),0)) } : ''),
    '同类差值仅合计可比行，模型全量含未比类别'
  ]);

  const eRows = [['楼层键', 'CAD标高(mm)', '模型标高名', '模型标高(mm)', '偏差(mm)', '宿主构件数', '状态']];
  for (let i = 0; i < (review.levelReview?.rows ?? []).length; i++) {
    const r = review.levelReview.rows[i];
    const er = i + 2;
    eRows.push([
      r.floorKey,
      r.cadElevationMm ?? '',
      r.modelLevelName ?? '',
      r.modelElevationMm ?? '',
      (Number.isFinite(r.cadElevationMm) && Number.isFinite(r.modelElevationMm))
        ? { formula: `D${er}-B${er}`, cached: r.deltaMm }
        : '',
      r.elementCount,
      STATUS_ZH[r.status] ?? r.status
    ]);
  }

  const aRows = [['优先级', '异常类型', '类别', '构件ID', '楼层', '坐标(mm)', '详情', '建议处置']];
  for (const a of review.elementAnomalies ?? []) {
    aRows.push([a.severity, a.type, a.category, a.elementId ?? '', a.level, a.coords, a.summary, a.action]);
  }

  const nRows = [['项目', '内容']];
  nRows.push(['模型名称', review.document?.title ?? '']);
  nRows.push(['文档标识', review.document?.identity ?? '']);
  nRows.push(['文档修订', review.document?.revision ?? '']);
  nRows.push(['原生清单', review.summary?.boqTruncated ? '有截断' : '未报告截断']);
  for (const c of review.boqCategoryCounts ?? []) {
    nRows.push([c.category, `返回 ${c.returned}/${c.total ?? '未知'} 件${c.truncated ? '（截断）' : ''}${c.levelBatches ? `，分 ${c.levelBatches} 组读取` : ''}`]);
  }
  const geo = review.auditSummary?.geometry;
  if (geo) {
    const c = geo.coverage;
    nRows.push(['精细几何', `${geo.deep ? '深度' : '常规'}检查，${geo.truncated ? '有' : '无'}截断，未判定 ${geo.unknownCount} 条`]);
    if (c) nRows.push(['检查范围', `构件 ${c.collectedMemberCount}/${c.candidateMemberCount}，梁柱端点 ${c.examinedEndpointCount}/${c.structuralMemberCount * 2}`]);
    for (const [code,n] of Object.entries(geo.unknownByReason)) nRows.push([geometryReasonLabels[code] ?? '其他几何待核',n]);
  }
  nRows.push(['CAD来源', review.cadSource ?? '']);
  if (review.cadStructuralNotes?.rawHits?.length) {
    nRows.push(['CAD设计说明规则', review.cadStructuralNotes.rawHits.join('；')]);
  }
  const ew = review.excludedWalls ?? {};
  nRows.push(['剔除砌块/砖墙', `${ew.masonry_wall?.count ?? 0} 段 / ${fmtNum(ew.masonry_wall?.volumeM3 ?? 0)} m³`]);
  nRows.push(['剔除幕墙/饰面墙', `${ew.cladding_or_other_wall?.count ?? 0} 段 / ${fmtNum(ew.cladding_or_other_wall?.volumeM3 ?? 0)} m³`]);
  for (const n of review.unverifiedNotes ?? []) nRows.push(['缺图/待核', n]);
  for (const f of review.findings ?? []) nRows.push([`问题(${f.severity})`, f.message]);

  const sheets = [
    { name: '混凝土工程量总对比', rows: qRows, totalRowIndex: qRows.length - 1 },
    { name: '按楼层工程量对比', rows: lRows, totalRowIndex: lRows.length - 1 },
    { name: '楼层标高核对', rows: eRows },
    { name: '逐构件异常定位', rows: aRows },
    { name: '设计说明与口径', rows: nRows }
  ];
  if (review.elementMatching) {
    const mRows = [['类别', '楼层', '状态', '构件ID', '模型坐标(mm)', 'CAD截面', '模型截面/类型', '备注',
      '截面依据', 'CAD原坐标(mm)', '配准坐标(mm)', '标注坐标(mm)', '跨长(mm)', '候选截面及标注位置(mm)',
      'CAD 梁边线句柄', '截面标注句柄', '标注方向(°)']];
    const conflicts = [['楼层', '模型ID', '模型类型', 'CAD原坐标(mm)', '配准坐标(mm)', '跨长(mm)', '相邻候选截面及标注位置(mm)', '配对状态']];
    for (const grp of [review.elementMatching.columns, review.elementMatching.beams]) {
      const lbl = grp.kind === 'column' ? '结构柱' : '结构梁';
      const appendCad = (p, status, modelCoords, note) => {
        const sizes = candidateSizes(p);
        mRows.push([lbl, p.floorKey, status, p.elementId ?? '', modelCoords, p.cadSection, p.revitType ?? '', note,
          evidenceLabel(p), p.cadCoordsMm ?? '', p.registeredCoordsMm ?? '', p.calloutPointMm?.join(', ') ?? '', p.spanMm ?? '', sizes,
          p.edgeHandles?.join('、') ?? '', p.calloutHandle ?? '', p.calloutRotationDeg ?? '']);
        if (sizes) conflicts.push([p.floorKey, p.elementId ?? '', p.revitType ?? '', p.cadCoordsMm, p.registeredCoordsMm, p.spanMm, sizes, status]);
      };
      if (grp.sampled) mRows.push([lbl, '', '仅含样本', '', '', '', '', '交互响应已抽样，请使用工具直接导出的工作簿']);
      for (const f of grp.unregisteredFloors ?? []) {
        mRows.push([lbl, f.floorKey, '未配准', '', '', '', '', `${f.reason ? '多标高' : '单侧有数据'}，CAD ${f.cadCount}，模型 ${f.revitCount}`]);
      }
      for (const p of grp.ambiguousPairs ?? []) {
        appendCad(p, '配对待核对', p.modelCoordsMm ?? '', `${pairReason(p)}，中心距 ${p.distMm} mm`);
      }
      for (const sm of grp.matchedPairs ?? [...(grp.sectionMismatches ?? []), ...(grp.inferredMismatches ?? [])]) {
        const gap = sm.propagationGapMm == null ? '' : `，邻跨净距 ${sm.propagationGapMm} mm`;
        appendCad(sm, sectionStatusLabels[sm.sectionStatus] ?? '截面不符', sm.coordsMm, `中心距 ${sm.distMm} mm${gap}`);
      }
      for (const ms of grp.missingInModel ?? []) {
        const ids = ms.projection?.elementIds;
        const note = ids?.length ? `包围盒投影覆盖 ${ms.projection.coveragePct}%，核对分段或合跨 ID ${ids.join('、')}`
          : ms.projection ? '未发现同层轴向投影覆盖' : '需核对原图和模型';
        appendCad(ms, 'CAD 未配对', '', note);
      }
      for (const ex of grp.extraInModel ?? []) {
        mRows.push([lbl, ex.floorKey, '模型未配对', ex.elementId, ex.coordsMm, '', ex.revitType, `${ex.volumeM3} m³`]);
      }
    }
    sheets.splice(4, 0, { name: '构件一对一配对', rows: mRows });
    if (conflicts.length > 1) sheets.splice(5, 0, { name: '梁截面冲突复核', rows: conflicts });
  }
  if (review.memberEndpoints?.rows.length) {
    nRows.push(['梁柱端面内退', '只比较沿坐标轴布置的已配对梁。正数表示模型实体端面在图示边界以内，负数表示向外伸出，不能直接当作支承间隙。']);
    nRows.push(['梁柱标高', '梁按起点、终点，柱按底端、顶端读取。实体顶底可能受连接切削影响。图示顶标高只取本跨明标，空白表示无依据。']);
    const rows = [['构件ID','楼层','类别','模型类型','截面检查','图示截面','中心坐标(mm)','未判定端数',
      '起点或柱底','关联ID①','内退①(mm)','终点或柱顶','关联ID②','内退②(mm)',
      '轴线起点Z(mm)','轴线终点Z(mm)','实体底Z(mm)','实体顶Z(mm)','图示梁顶Z(mm)','标注句柄']];
    const mm = n => Number.isFinite(n) ? round2(n) : '';
    for (const r of review.memberEndpoints.rows) {
      rows.push([r.elementId,r.floorKey,r.kind === 'beam' ? '梁' : '柱',r.typeName,sectionStatusLabels[r.sectionStatus],
        r.cadSection ?? '',r.coordsMm,r.unknownEnds,...r.ends.flatMap(e=>[endpointResult(e),e.targetId ?? '',e.insetMm ?? '']),
        ...[r.axisStartZMm,r.axisEndZMm,r.bottomZMm,r.topZMm,r.cadTopMm].map(mm),r.calloutHandle ?? '']);
    }
    sheets.push({ name: '梁柱两端与标高', rows });
  }
  if (geo?.unknown?.length) {
    const unknownRows = [['楼层', '构件ID', '构件类型', '检查位置', '未判定原因', '相邻构件ID', '相邻类别',
      '最近距离(mm)', '最远距离(mm)', '取得投影点数', '端面采样点数']];
    for (const u of geo.unknown) {
      unknownRows.push([u.level ?? '',u.elementId,u.typeName ?? '',endpointLabels[u.endpoint] ?? '',
        geometryReasonLabels[u.reasonCode ?? u.check] ?? '其他几何待核',u.targetId ?? '',targetLabels[u.targetKind] ?? '',
        Number.isFinite(u.sampledMinimumMm) ? round2(u.sampledMinimumMm) : '',
        Number.isFinite(u.sampledMaximumMm) ? round2(u.sampledMaximumMm) : '',
        u.projectedPointCount ?? '',u.tipPointCount ?? '']);
    }
    sheets.push({ name: '几何未判定明细', rows: unknownRows });
  }
  return buildXlsxWorkbookBuffer(sheets.map(sheet => ({
    ...sheet, autoFilter: !['设计说明与口径','混凝土工程量总对比','按楼层工程量对比'].includes(sheet.name)
  })));
}

async function readJsonlRecordsSafe(filePath, { allowLocalFs = false } = {}) {
  const resolved = path.resolve(filePath);
  let raw;
  if (allowLocalFs) {
    const bytes = await fs.readFile(resolved);
    await verifyCadPreflightGeometry(resolved, bytes);
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } else {
    // readCadText has already verified the exact bytes, before UTF-8 decoding.
    raw = await readCadText(filePath, '.jsonl');
  }
  const records = [];
  for (const line of raw.split(/\r?\n/u)) {
    const t = line.trim();
    if (!t) continue;
    records.push(JSON.parse(t));
  }
  return { records, geometryDigest: crypto.createHash('sha256').update(raw, 'utf8').digest('hex') };
}

async function sha256FileHex(filePath) {
  const hash = crypto.createHash('sha256');
  const file = await fs.open(filePath,'r');
  try {
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await file.close();
  }
}

async function scanManifestsForSha(dir, targetSha, maxDepth, found = []) {
  if (maxDepth < 0) return found;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name.toLowerCase() === 'manifest.json') {
      try {
        const raw = await fs.readFile(full, 'utf8');
        const m = JSON.parse(raw.replace(/^\uFEFF/, ''));
        const mSha = String(m?.sourceSha256After ?? m?.sourceSha256Before ?? '').trim().toLowerCase();
        if (mSha !== targetSha || m?.skipGeometryJsonl === true || m?.timedOut || m?.stallDetected || m?.modelWindow ||
            (m.status && m.status !== 'cad-preflight-complete-review-logs') ||
            (m.consoleExitCode != null && m.consoleExitCode !== 0) ||
            (m.sourceSha256Before && m.sourceSha256Before.toLowerCase() !== targetSha)) continue;
        const native = /^cad-preflight-[a-f0-9]{32}$/i.test(path.basename(dir));
        const meta = m.artifacts?.['geometry.jsonl'];
        if (native && (!meta || m.status !== 'cad-preflight-complete-review-logs' || m.consoleExitCode !== 0)) continue;
        const candidates = new Set([path.join(dir,'geometry.jsonl'),m?.geometryPath].filter(Boolean));
        for (const candidate of candidates) {
          try {
            const c = path.resolve(dir,candidate);
            if (path.relative(dir,path.dirname(c)) !== '' || path.extname(c).toLowerCase() !== '.jsonl') continue;
            const st = await fs.lstat(c);
            if (st.isFile() && st.size > 0 && (!meta || (st.size === meta.bytes && typeof meta.sha256 === 'string' &&
                await sha256FileHex(c) === meta.sha256.toLowerCase()))) {
              found.push({ geometryJsonlPath: path.resolve(c), manifestPath: path.resolve(full), sourceSha256: targetSha });
              return found;
            }
          } catch {}
        }
      } catch {}
    } else if (e.isDirectory() && maxDepth > 0) {
      await scanManifestsForSha(full, targetSha, maxDepth - 1, found);
      if (found.length > 0) return found;
    }
  }
  return found;
}

export async function findCachedCadGeometryBySha256({ dwgPath, cacheRoots = null } = {}) {
  const resolved = path.resolve(dwgPath);
  let targetSha;
  try {
    targetSha = await sha256FileHex(resolved);
  } catch {
    return null;
  }
  const roots = Array.isArray(cacheRoots) && cacheRoots.length > 0
    ? cacheRoots.map(r => path.resolve(r))
    : [path.dirname(resolved), path.join(REPO_ROOT, 'imports', 'cad-preflight')];
  const seen = new Set();
  for (const root of roots) {
    const key = root.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const matches = await scanManifestsForSha(root, targetSha, 3);
    if (matches.length > 0) return matches[0];
  }
  return null;
}

export async function loadCadTakeoffFromPaths({
  cadFiles = [],
  cadInputDir = null,
  extractDwg = false,
  cacheRoots = null,
  dwgTimeoutSeconds = 360,
  slabThicknessOverrideMm = null,
  pileLengthOverrideMm = null,
  capHeightOverrideMm = null,
  allowLocalFs = false
} = {}) {
  const discovered = [];
  const expandDir = async dirPath => {
    const resolvedDir = path.resolve(dirPath);
    const entries = await fs.readdir(resolvedDir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && /\.(?:jsonl|dwg|dxf)$/i.test(e.name)) discovered.push(path.join(resolvedDir, e.name));
    }
  };
  for (const item of cadFiles) {
    try {
      const st = await fs.lstat(path.resolve(item));
      if (st.isDirectory()) { await expandDir(item); continue; }
    } catch {}
    discovered.push(item);
  }
  if (cadInputDir) await expandDir(cadInputDir);
  const elevRecords = [];
  const structRecords = [];
  const skippedFiles = [];
  const ignoredFiles = [];
  const cacheHits = [];
  const geometryInputs = new Map();
  const duplicateFiles = [];

  const inputPaths = new Set();
  for (const file of discovered) {
    const canonical = path.resolve(file);
    const inputKey = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (inputPaths.has(inputKey)) {
      duplicateFiles.push({ file, reason: 'duplicate_input_path' });
      continue;
    }
    inputPaths.add(inputKey);
    const ext = path.extname(file).toLowerCase();
    let jsonlPath = file;
    if (ext === '.dwg' || ext === '.dxf') {
      const cached = await findCachedCadGeometryBySha256({ dwgPath: file, cacheRoots });
      if (cached) {
        jsonlPath = cached.geometryJsonlPath;
        cacheHits.push({ file, ...cached });
      } else {
        if (!extractDwg) {
          skippedFiles.push({ file, reason: 'raw_dwg_requires_extractDwg_true' });
          continue;
        }
        const preflight = await runCadPreflight({
          filePath: file,
          timeoutSeconds: dwgTimeoutSeconds,
          stallTimeoutSeconds: Math.min(90, Math.max(30, Math.floor(dwgTimeoutSeconds / 6)))
        });
        const geoPath = preflight?.sourceEvidence?.geometryJsonlPath ?? preflight?.geometryJsonlPath ?? null;
        if (!geoPath) {
          skippedFiles.push({ file, reason: preflight?.stallRecovery?.stallReason ?? preflight?.status ?? 'preflight_no_geometry' });
          continue;
        }
        jsonlPath = geoPath;
      }
    } else if (ext !== '.jsonl') {
      skippedFiles.push({ file, reason: 'unsupported_extension' });
      continue;
    }

    let records, geometryDigest;
    try {
      ({ records, geometryDigest } = await readJsonlRecordsSafe(jsonlPath, { allowLocalFs }));
    } catch (err) {
      skippedFiles.push({ file, reason: err?.code ?? err?.message ?? 'unreadable_jsonl' });
      continue;
    }
    if (geometryInputs.has(geometryDigest)) {
      duplicateFiles.push({ file, reason: 'duplicate_geometry', original: geometryInputs.get(geometryDigest) });
      continue;
    }
    geometryInputs.set(geometryDigest, file);
    const cls = classifyCadSourceRecords(records, { path: jsonlPath, label: path.basename(jsonlPath) });
    if (cls.role === 'arch_elev_sec') {
      for (const r of records) elevRecords.push(r);
    } else if (cls.role === 'struct_framing') {
      for (const r of records) structRecords.push(r);
    } else {
      ignoredFiles.push({ file, role: cls.role, recordCount: records.length });
    }
  }

  const cadLevelTable = elevRecords.length ? extractLevelTableFromElevations(elevRecords) : null;
  const structuralTakeoff = structRecords.length
    ? estimateStructuralConcreteFromCad(structRecords, {
        levelTable: cadLevelTable,
        slabThicknessOverrideMm,
        pileLengthOverrideMm,
        capHeightOverrideMm
      })
    : null;

  return { cadLevelTable, structuralTakeoff, skippedFiles, ignoredFiles, cacheHits, duplicateFiles };
}

// Native detail reads stop at 5000 rows. Split only the truncated category,
// using native level labels (including Unassigned), never normalized floor keys.
function levelBatches(byLevel, total, limit) {
  if (!Array.isArray(byLevel) || byLevel.length < 2) return [];
  const seen = new Set();
  const batches = [];
  let sum = 0;
  for (const { level, count } of byLevel) {
    if (typeof level !== 'string' || !level.trim() || !Number.isSafeInteger(count) || count <= 0 || seen.has(level.toUpperCase())) return [];
    seen.add(level.toUpperCase());
    let batch = batches.at(-1);
    if (!batch || batch.count + count > limit || batch.levels.length >= 200) {
      batch = { levels: [], count: 0 };
      batches.push(batch);
    }
    batch.levels.push(level);
    batch.count += count;
    sum += count;
  }
  return sum === total && batches.length > 1 ? batches : [];
}

export async function collectFullModelBoq(callRevit, documentPin = {}, signal, categories = CONCRETE_CATEGORIES) {
  const details = [];
  const categoryCounts = [];
  const limit = 5000;
  const pin = { ...documentPin };
  let baseMeta = null;
  const read = async (cat, levels) => {
    const res = await callRevit('revit.boq.extract', {
      ...pin, categories: [cat], includeDetails: true, maxDetailRows: limit,
      ...(levels ? { levels } : {})
    }, signal);
    if (!Array.isArray(res?.details)) throw new Error(`BOQ 未返回 ${cat} 明细，不能视为零工程量`);
    pin.documentIdentity ??= res.documentIdentity;
    pin.expectedRevision ??= res.documentRevision;
    if ((pin.documentIdentity != null && res.documentIdentity !== pin.documentIdentity) ||
        (pin.expectedRevision != null && res.documentRevision !== pin.expectedRevision)) {
      throw new Error('BOQ 文档身份或修订号发生变化，停止合并不同版本的构件清单');
    }
    return res;
  };
  for (const cat of new Set(categories)) {
    const res = await read(cat);
    baseMeta ??= res;
    const total = res.totals?.elementCount ?? (res.detailsTruncated ? null : res.details.length);
    let rows = res.details;
    let truncated = res.detailsTruncated === true || total !== rows.length;
    const batches = truncated ? levelBatches(res.byLevel, total, limit) : [];
    if (batches.length) {
      const ids = new Set();
      const recovered = [];
      let complete = true;
      for (const batch of batches) {
        const batchLevelSet = new Set(batch.levels);
        const part = await read(cat, batch.levels);
        if (part.detailsTruncated || part.details.length !== batch.count ||
            (part.totals?.elementCount != null && part.totals.elementCount !== batch.count)) complete = false;
        for (const row of part.details) {
          if (row.elementId == null || ids.has(row.elementId) || row.category !== cat || !batchLevelSet.has(row.level)) {
            complete = false;
            continue;
          }
          ids.add(row.elementId);
          recovered.push(row);
        }
      }
      if (recovered.length >= rows.length && recovered.length <= total && rows.every(row => ids.has(row.elementId))) {
        rows = recovered;
        truncated = !complete || recovered.length !== total;
      }
    }
    categoryCounts.push({ category: cat, total, returned: rows.length, truncated, levelBatches: batches.length });
    for (const row of rows) details.push(row);
  }
  return {
    documentTitle: baseMeta?.documentTitle ?? null,
    documentIdentity: baseMeta?.documentIdentity ?? documentPin.documentIdentity ?? null,
    documentRevision: baseMeta?.documentRevision ?? documentPin.expectedRevision ?? null,
    levels: baseMeta?.levels ?? [],
    categoryCounts,
    detailsTruncated: categoryCounts.some(c => c.truncated),
    detailsReturnedCount: details.length,
    totals: { elementCount: categoryCounts.every(c => Number.isInteger(c.total)) ? categoryCounts.reduce((n, c) => n + c.total, 0) : null },
    details
  };
}

export const cadModelReviewSchema = z.object({
  documentIdentity: z.string().min(1).optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  cadFiles: z.array(z.string().min(1).max(1024)).max(32).optional(),
  cadInputDir: z.string().min(1).max(1024).optional(),
  extractDwg: z.boolean().optional(),
  dwgTimeoutSeconds: z.number().int().min(30).max(900).optional(),
  slabThicknessOverrideMm: z.number().min(50).max(1000).optional(),
  pileLengthOverrideMm: z.number().min(1000).max(150000).optional(),
  capHeightOverrideMm: z.number().min(200).max(10000).optional(),
  cadPipelineResult: z.record(z.string(), z.unknown()).optional(),
  structuralTakeoff: z.record(z.string(), z.unknown()).optional(),
  cadLevelTable: z.record(z.string(), z.unknown()).optional(),
  cadExpectations: z.record(z.string(), z.unknown()).optional(),
  expectedScopeLedger: z.record(z.string(), z.unknown()).optional(),
  modelBoq: z.record(z.string(), z.unknown()).optional(),
  modelAudit: z.record(z.string(), z.unknown()).optional(),
  modelLevels: z.array(z.record(z.string(), z.unknown())).optional(),
  includeNativeAudit: z.boolean().optional(),
  deepSteelGeometry: z.boolean().optional(),
  warningTolerancePct: z.number().min(0).max(50).optional(),
  mismatchTolerancePct: z.number().min(0).max(100).optional(),
  levelToleranceMm: z.number().min(0).max(500).optional(),
  exportXlsx: z.boolean().optional(),
  outputDir: z.string().min(1).max(512).optional()
});

export async function runCadModelReview(args, callRevit = null, signal = undefined, { allowArbitraryOutputDir = false } = {}) {
  let documentInfo = {};
  let modelLevels = args.modelLevels ?? [];
  let modelBoq = args.modelBoq ?? null;
  let modelAudit = args.modelAudit ?? null;
  let cadLevelTable = args.cadLevelTable ?? null;
  let structuralTakeoff = args.structuralTakeoff ?? null;
  let cadExpectations = args.cadExpectations ?? null;
  if (args.deepSteelGeometry && (args.includeNativeAudit === false || (modelBoq && !modelAudit))) {
    throw new Error('深度检查需要原生审计，离线复核请同时提供同版深度审计数据。');
  }

  // One-click load from CAD file paths or directory when provided
  if ((!structuralTakeoff || !cadLevelTable) && ((args.cadFiles?.length ?? 0) > 0 || args.cadInputDir)) {
    const loaded = await loadCadTakeoffFromPaths({
      cadFiles: args.cadFiles ?? [],
      cadInputDir: args.cadInputDir ?? null,
      extractDwg: args.extractDwg === true,
      dwgTimeoutSeconds: args.dwgTimeoutSeconds ?? 360,
      slabThicknessOverrideMm: args.slabThicknessOverrideMm ?? null,
      pileLengthOverrideMm: args.pileLengthOverrideMm ?? null,
      capHeightOverrideMm: args.capHeightOverrideMm ?? null,
      allowLocalFs: allowArbitraryOutputDir
    });
    if (!cadLevelTable) cadLevelTable = loaded.cadLevelTable;
    if (!structuralTakeoff) structuralTakeoff = loaded.structuralTakeoff;
    if (loaded.cacheHits?.length > 0) {
      const notes = loaded.cacheHits.map(ch => `命中 SHA-256 缓存复用「${path.basename(ch.file)}」→ ${path.basename(ch.geometryJsonlPath)}`);
      cadExpectations = {
        ...(cadExpectations ?? {}),
        unverifiedNotes: [...(cadExpectations?.unverifiedNotes ?? []), ...notes]
      };
    }
    if (loaded.skippedFiles.length > 0 || loaded.duplicateFiles.length > 0 || (loaded.ignoredFiles?.length ?? 0) > 0) {
      const notes = [
        ...loaded.skippedFiles.map(sf => `跳过 CAD 文件「${path.basename(sf.file)}」：${sf.reason}`),
        ...(loaded.ignoredFiles ?? []).map(ig => `未参与混凝土对账的 CAD 文件「${path.basename(ig.file)}」：识别类型为 ${ig.role}（仅提取结构平面与建筑立剖面）`),
        ...loaded.duplicateFiles.map(sf => `重复 CAD 输入「${path.basename(sf.file)}」仅计一次${sf.original ? `（与「${path.basename(sf.original)}」几何文件内容相同）` : ''}`)
      ];
      cadExpectations = {
        ...(cadExpectations ?? {}),
        unverifiedNotes: [...(cadExpectations?.unverifiedNotes ?? []), ...notes]
      };
    }
  }

  if (!modelBoq) {
    if (!callRevit) throw new Error('Either modelBoq or a live Revit bridge is required.');
    const ctx = await callRevit('revit.context.get', {}, signal);
    documentInfo = ctx?.document ?? {};
    if (!modelLevels.length && Array.isArray(ctx?.levels)) modelLevels = ctx.levels;
    const pin = {};
    const docId = args.documentIdentity ?? documentInfo.identity;
    const expRev = args.expectedRevision ?? documentInfo.revision;
    if (docId) pin.documentIdentity = docId;
    if (expRev !== undefined) pin.expectedRevision = expRev;
    modelBoq = await collectFullModelBoq(callRevit, pin, signal);
    if (!modelAudit && args.includeNativeAudit !== false) {
      modelAudit = await callRevit('revit.audit.run', {
        ...pin,
        auditScope: 'architecture',
        ...(args.deepSteelGeometry ? { deepSteelGeometry: true } : {})
      }, signal);
    }
  } else {
    documentInfo = {
      title: modelBoq.documentTitle ?? null,
      identity: args.documentIdentity ?? modelBoq.documentIdentity ?? modelAudit?.documentIdentity ?? null,
      revision: args.expectedRevision ?? modelBoq.documentRevision ?? modelAudit?.documentRevision ?? null
    };
    if (!modelLevels.length && Array.isArray(modelBoq.levels)) modelLevels = modelBoq.levels;
  }

  const identities = [documentInfo.identity, modelBoq?.documentIdentity, modelAudit?.documentIdentity].filter(x => x != null);
  const revisions = [documentInfo.revision, modelBoq?.documentRevision, modelAudit?.documentRevision].filter(x => x != null);
  if (new Set(identities).size > 1 || new Set(revisions).size > 1) throw new Error('文档身份或修订号不一致，不能合并清单和审计数据。');
  if (args.deepSteelGeometry && modelAudit?.auditCoverage?.deepSteelGeometry !== true) {
    throw new Error('未取得本次深度检查的原生覆盖证据。');
  }
  const review = analyzeCadModelReview({
    documentInfo,
    modelLevels,
    modelBoq,
    modelAudit,
    cadPipelineResult: args.cadPipelineResult ?? null,
    structuralTakeoff,
    cadLevelTable,
    cadExpectations,
    expectedScopeLedger: args.expectedScopeLedger ?? null,
    warningTolerancePct: args.warningTolerancePct ?? 5,
    mismatchTolerancePct: args.mismatchTolerancePct ?? 12,
    levelToleranceMm: args.levelToleranceMm ?? 20
  });

  let writtenArtifacts = null;
  if (typeof args.outputDir === 'string' && args.outputDir.trim()) {
    const { markdown, ...structured } = review;
    const wantXlsx = args.exportXlsx !== false;
    const xlsxBuf = wantXlsx ? buildCadModelReviewXlsxBuffer(review) : null;
    if (allowArbitraryOutputDir) {
      const outDir = path.resolve(args.outputDir.trim());
      await fs.mkdir(outDir, { recursive: true });
      const reportPath = path.join(outDir, 'review-report.md');
      const jsonPath = path.join(outDir, 'review-data.json');
      const xlsxPath = wantXlsx ? path.join(outDir, 'review-reconciliation.xlsx') : null;
      await fs.writeFile(reportPath, markdown, 'utf8');
      await fs.writeFile(jsonPath, JSON.stringify(structured, null, 2), 'utf8');
      if (xlsxPath && xlsxBuf) await fs.writeFile(xlsxPath, xlsxBuf);
      writtenArtifacts = { outputDir: outDir, reportPath, jsonPath, ...(xlsxPath ? { xlsxPath } : {}) };
    } else {
      const base = args.outputDir.trim();
      const reportPath = await writeNewArtifact(path.join(base, 'review-report.md'), markdown, '.md');
      const jsonPath = await writeNewArtifact(path.join(base, 'review-data.json'), JSON.stringify(structured, null, 2), '.json');
      let xlsxPath = null;
      if (wantXlsx && xlsxBuf) {
        xlsxPath = await writeNewArtifact(path.join(base, 'review-reconciliation.xlsx'), xlsxBuf, '.xlsx');
      }
      writtenArtifacts = { outputDir: path.dirname(reportPath), reportPath, jsonPath, ...(xlsxPath ? { xlsxPath } : {}) };
    }
  }

  const audit = review.auditSummary;
  return {
    ...review,
    auditSummary: audit ? {
      ...audit,
      samples: Object.fromEntries(Object.entries(audit.samples).map(([k, rows]) => [k, rows.slice(0,10)])),
      geometry: audit.geometry ? { ...audit.geometry, unknown: audit.geometry.unknown.slice(0,10),
        unknownSampled: audit.geometry.unknownCount > 10 } : null
    } : null,
    elementMatching: compactElementMatching(review.elementMatching),
    memberEndpoints: review.memberEndpoints ? { ...review.memberEndpoints, rows: review.memberEndpoints.rows.slice(0,10),
      sampled: review.memberEndpoints.count > 10 } : null,
    elementAnomalies: review.elementAnomalies.slice(0, 120),
    elementAnomaliesSampled: review.elementAnomalies.length > 120,
    writtenArtifacts
  };
}
