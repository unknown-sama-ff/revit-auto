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
  extractLevelTableFromElevations
} from './cad-build-pipeline.mjs';
import { estimateStructuralConcreteFromCad } from './cad-concrete-takeoff.mjs';
import { matchCadElementsToModel } from './cad-element-matcher.mjs';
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
const CONCRETE_GRADE_RE = /\b(C(?:15|20|25|30|35|40|45|50|55|60|65|70|75|80))\b/i;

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
  if (/机房顶|机房层|电梯机房|\bMRF\b|\bJFC\b/i.test(s)) return 'MRF';
  if (/^(?:RF|ROOF)\b|屋面层?|屋顶层?|大屋面|主屋面/i.test(s)) return 'RF';
  let m = /\bB(\d{1,2})F?\b/i.exec(s) || /(?:地下|负)(\d{1,2})层?/.exec(s);
  if (m) return `B${Number(m[1])}`;
  m = /^-(?:(\d{1,2})F?)$/.exec(s);
  if (m) return `B${Number(m[1])}`;
  m = /\b(\d{1,2})F\b/i.exec(s) || /\bL(\d{1,2})\b/i.exec(s) || /^(\d{1,2})层/.exec(s);
  if (m) return `${Number(m[1])}F`;
  if (/首层|底层|一层|标高\s*1\b|ground|^GF$/i.test(s)) return '1F';
  if (/二层/i.test(s)) return '2F';
  if (/三层/i.test(s)) return '3F';
  if (/四层/i.test(s)) return '4F';
  if (/五层/i.test(s)) return '5F';
  if (/六层/i.test(s)) return '6F';
  if (/七层/i.test(s)) return '7F';
  if (/八层/i.test(s)) return '8F';
  if (/九层/i.test(s)) return '9F';
  if (/十层/i.test(s)) return '10F';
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
  const hasNativeTakeoff = row?.materialBreakdownSource === 'native_material_takeoff' && Number.isFinite(Number(row?.concreteVolumeM3));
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
  const truncated = boqData?.detailsTruncated === true;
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
      const secMatch = String(row.typeName ?? '').match(/(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)/i);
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

    const gradeKey = row.concreteGrade || (row.caveat ? 'masked_by_finish_or_insulation' : 'unspecified');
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
    if (bt && bt.grossVolumeM3 > 0) {
      categories.beam.volumeM3 = bt.grossVolumeM3;
      categories.beam.netRefVolumeM3 = bt.netDeductedReferenceM3;
      categories.beam.count = bt.count;
      categories.beam.basis = 'standalone_structural_cad';
      categories.beam.levelVolumes = { ...(bt.byFloor ?? {}) };
      categories.beam.notes.push(`明确标注 ${bt.explicitCount} 根(${bt.explicitGrossVolumeM3} m³) + 未注次梁补算 ${bt.fallbackCount} 根(${bt.fallbackGrossVolumeM3} m³)`);
      if (bt.deductionNote && bt.deductionFactor && bt.deductionFactor !== 0.92) {
        categories.beam.notes.push(bt.deductionNote);
      }
      if (bt.artifactFilter?.skippedCount > 0) {
        categories.beam.notes.push(`已过滤未注 CAD 伪影 ${bt.artifactFilter.skippedCount} 条(${bt.artifactFilter.skippedVolumeM3} m³：宽>${bt.artifactFilter.maxWidthMm}mm ${bt.artifactFilter.skippedWideCount} 条，跨度异常 ${bt.artifactFilter.skippedSpanCount} 条)`);
      }
      if (bt.oversizedSpans?.length) categories.beam.notes.push(`发现 ${bt.oversizedSpans.length} 条 >24m 疑似合并超长梁线，建议复核`);
    }

    const ct = structuralTakeoff.columnTakeoff;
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
  const cadMap = new Map(cadLevels.map(x => [x.floorKey, x]));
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
    if (cad && !primary) {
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
      cadElevationMm: cad?.elevationMm ?? null,
      modelLevelName: mList.map(x => x.name).join(' / ') || null,
      modelElevationMm: primary?.elevationMm ?? null,
      deltaMm,
      status,
      elementCount: volInfo?.elementCount ?? 0,
      concreteVolumeM3: volInfo?.concreteVolumeM3 ?? 0
    });
  }

  return { rows, issues };
}

function summarizeNativeAudit(audit) {
  if (!audit || typeof audit !== 'object') return null;
  const aga = audit.architectureGeometryAudit ?? {};
  const defects = [
    { key: 'structuralFamilyMismatchTotalCount', label: '结构族/材质错用（如型钢冒充混凝土）', severity: 'P0', count: aga.structuralFamilyMismatchTotalCount ?? 0 },
    { key: 'floatingHostedWallTotalCount', label: '悬空宿主墙', severity: 'P0', count: aga.floatingHostedWallTotalCount ?? 0 },
    { key: 'openingCollisionTotalCount', label: '门窗洞口碰撞重叠', severity: 'P0', count: aga.openingCollisionTotalCount ?? 0 },
    { key: 'beamEndpointGapTotalCount', label: '结构梁端脱开', severity: 'P0', count: aga.beamEndpointGapTotalCount ?? 0 },
    { key: 'wallColumnEndpointGapTotalCount', label: '墙柱端缝隙', severity: 'P1', count: aga.wallColumnEndpointGapTotalCount ?? 0 },
    { key: 'wallToWallEndpointGapTotalCount', label: '墙端未接缝隙', severity: 'P1', count: aga.wallToWallEndpointGapTotalCount ?? 0 },
    { key: 'closeParallelOverlappingWallTotalCount', label: '近距离平行重叠墙', severity: 'P1', count: aga.closeParallelOverlappingWallTotalCount ?? 0 },
    { key: 'isolatedShortWallStubTotalCount', label: '孤立短墙头', severity: 'P1', count: aga.isolatedShortWallStubTotalCount ?? 0 },
    { key: 'exposedFacadeColumnTotalCount', label: '外立面凸出柱', severity: 'P2', count: aga.exposedFacadeColumnTotalCount ?? 0 },
    { key: 'undersizedStairTotalCount', label: '净宽不足楼梯', severity: 'P1', count: aga.undersizedStairTotalCount ?? 0 },
    { key: 'nonStructuralMainFloorTotalCount', label: '主楼层误设非结构板', severity: 'P1', count: aga.nonStructuralMainFloorTotalCount ?? 0 },
    { key: 'wallVerticalGapTotalCount', label: '墙体竖向间隙', severity: 'P1', count: aga.wallVerticalGapTotalCount ?? 0 },
    { key: 'materialAppearanceIssueTotalCount', label: '材质外观异常', severity: 'P2', count: aga.materialAppearanceIssueTotalCount ?? 0 },
    { key: 'warningCount', label: 'Revit 原生警告', severity: 'P2', count: audit.warningCount ?? 0 },
    { key: 'duplicateMarks', label: '重复标记（Duplicate Marks）', severity: 'P2', count: Array.isArray(audit.duplicateMarks) ? audit.duplicateMarks.length : 0 }
  ];
  const nonZero = defects.filter(d => d.count > 0);
  return {
    scannedCounts: {
      walls: aga.scannedWallCount ?? 0,
      floors: aga.scannedFloorCount ?? 0,
      roofs: aga.scannedRoofCount ?? 0,
      columns: aga.scannedColumnCount ?? 0,
      beams: aga.scannedBeamCount ?? 0,
      foundations: aga.scannedFoundationCount ?? 0,
      stairs: aga.scannedStairCount ?? 0,
      doors: aga.doorCount ?? 0,
      windows: aga.windowCount ?? 0,
      rooms: aga.scannedRoomCount ?? 0
    },
    hasIssues: nonZero.length > 0,
    defects: nonZero,
    samples: {
      isolatedShortWallStubs: (aga.isolatedShortWallStubs ?? []).slice(0, 10),
      closeParallelOverlappingWalls: (aga.closeParallelOverlappingWalls ?? []).slice(0, 10),
      wallToWallEndpointGaps: (aga.wallToWallEndpointGaps ?? []).slice(0, 10),
      exposedFacadeColumns: (aga.exposedFacadeColumns ?? []).slice(0, 10)
    }
  };
}

function buildElementAnomalies({ modelConcrete, auditSummary, cadExpected }) {
  const rows = [];
  for (const s of modelConcrete.steelMembersInConcreteCats ?? []) {
    rows.push({
      severity: 'P0', type: '型钢族错用', category: s.category,
      elementId: s.elementId, level: s.level,
      coords: s.boundsMm ? `${s.boundsMm.centerXMm}, ${s.boundsMm.centerYMm}, ${s.boundsMm.centerZMm}` : '—',
      summary: `${s.familyName} / ${s.typeName}（${s.volumeM3} m³）`,
      action: '核查图纸是否为钢结构；若为 RC 则更换混凝土矩形柱/梁族'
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
  for (const w of s.isolatedShortWallStubs ?? []) {
    rows.push({
      severity: 'P1', type: '孤立短墙头', category: 'wall',
      elementId: w.wallId, level: '—', coords: '—',
      summary: `长 ${w.lengthMm} mm（起点连:${w.startConnected}，终点连:${w.endConnected}）`,
      action: '核查是否为建模残留碎片墙或漏接柱边'
    });
  }
  for (const w of s.closeParallelOverlappingWalls ?? []) {
    rows.push({
      severity: 'P1', type: '近距离平行重叠墙', category: 'wall',
      elementId: `${w.wallIdA}/${w.wallIdB}`, level: '—', coords: '—',
      summary: `间距 ${w.spacingMm} mm，重叠 ${w.overlapMm} mm`,
      action: '复核是否重复建模或双墙未合并'
    });
  }
  for (const g of s.wallToWallEndpointGaps ?? []) {
    rows.push({
      severity: 'P1', type: '墙端未接缝隙', category: 'wall',
      elementId: `${g.wallId}→${g.nearestWallId}`, level: '—', coords: '—',
      summary: `端点 ${g.endpoint} 缝隙 ${g.clearGapMm} mm`,
      action: '对照平面图检查是否漏建转角/门垛'
    });
  }
  for (const c of s.exposedFacadeColumns ?? []) {
    rows.push({
      severity: 'P2', type: '外立面凸出柱', category: 'column',
      elementId: c.columnId, level: '—', coords: '—',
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
  const openingComparison = expectedScopeLedger && modelBoq
    ? buildBoqScopeComparison(modelBoq, expectedScopeLedger)
    : null;
  const elementMatching = matchCadElementsToModel({
    structuralTakeoff,
    modelBoqDetails: modelBoq?.details ?? [],
    normalizeFloor: normalizeReviewFloorKey
  });
  const elementAnomalies = buildElementAnomalies({ modelConcrete, auditSummary, cadExpected });
  if (elementMatching) {
    for (const grp of [elementMatching.columns, elementMatching.beams]) {
      for (const sm of (grp?.sectionMismatches ?? []).slice(0, 15)) {
        elementAnomalies.push({
          severity: 'P0',
          type: sm.kind === 'column' ? '柱截面不符' : '梁截面不符',
          category: sm.kind,
          elementId: sm.elementId,
          level: sm.floorKey,
          coords: sm.coordsMm,
          summary: `图纸 ${sm.cadSection} vs 模型 ${sm.revitSection}（${sm.revitType}，距 ${sm.distMm} mm）`,
          action: '核查对应轴网位置截面是否建错'
        });
      }
      for (const ms of (grp?.missingInModel ?? []).slice(0, 15)) {
        elementAnomalies.push({
          severity: ms.explicitSection ? 'P0' : 'P1',
          type: ms.kind === 'column' ? '疑似漏建柱' : '疑似漏建梁',
          category: ms.kind,
          elementId: null,
          level: ms.floorKey,
          coords: ms.coordsMm,
          summary: `图纸截面 ${ms.cadSection}${ms.spanMm ? `，跨长 ${ms.spanMm} mm` : ''}`,
          action: '对照配准后坐标复核模型是否漏建或截短'
        });
      }
    }
  }
  const siteSlabVolumeM3 = round2(modelConcrete.byCategory.slab?.levelVolumes?.SITE ?? 0);

  const findings = [];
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
        severity: 'P0',
        code: 'steel_family_in_concrete_category',
        category: key,
        message: `${CATEGORY_LABELS[key]}中发现 ${m.steelFamilyCount} 个型钢族构件，若图纸为钢筋混凝土结构则属严重选族错误`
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
    for (const d of auditSummary.defects) {
      findings.push({
        severity: d.severity,
        code: d.key,
        count: d.count,
        message: `原生几何审计发现「${d.label}」${d.count} 处`
      });
    }
  }
  if (modelConcrete.truncated) {
    const returned = modelBoq?.detailsReturnedCount ?? null;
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
    ...levelReview.rows.map(r => r.floorKey)
  ])];
  const levelQuantityRows = allFloorKeys.map(fk => {
    const ml = modelConcrete.byLevel.find(l => l.floorKey === fk);
    let cadTotal = 0, hasCad = false;
    const catBreakdown = {};
    for (const key of CATEGORY_ORDER) {
      const mv = ml?.categories?.[key] ?? 0;
      const cv = cadExpected.categories[key].levelVolumes?.[fk];
      if (cv !== undefined) { cadTotal += cv; hasCad = true; }
      if (mv > 0 || cv !== undefined) {
        catBreakdown[key] = { modelM3: round2(mv), cadM3: cv !== undefined ? round2(cv) : null };
      }
    }
    const modelTotal = ml?.concreteVolumeM3 ?? 0;
    const diffM3 = hasCad ? round2(modelTotal - cadTotal) : null;
    const diffPct = (hasCad && cadTotal > 0) ? round2(((modelTotal - cadTotal) / cadTotal) * 100) : null;
    return {
      floorKey: fk,
      rawLabels: ml?.rawLabels ?? [],
      modelConcreteM3: round2(modelTotal),
      cadConcreteM3: hasCad ? round2(cadTotal) : null,
      diffM3,
      diffPct,
      categories: catBreakdown
    };
  });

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
    elementMatching,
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
const STATUS_ZH = {
  match: '一致',
  warning: '偏差预警',
  mismatch: '超差',
  partial: 'CAD估算(参考)',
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
    `- **CAD 理论混凝土总体积**：${s.cadConcreteVolumeM3 !== null ? `毛体积 **${fmtNum(s.cadConcreteVolumeM3)} m³** / 国标参考净量 **${fmtNum(s.cadNetRefVolumeM3)} m³**（覆盖 ${s.cadKnownCategoryCount}/${CATEGORY_ORDER.length} 类）` : '暂缺完整闭合尺寸'}`,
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
    lines.push(`| ${r.label} | ${r.cadCount ?? '—'} | ${r.modelCount} | ${fmtNum(r.cadVolumeM3)} | ${fmtNum(r.modelGrossVolumeM3)} | ${fmtPct(r.grossDiffPct)} | ${fmtNum(r.cadNetRefVolumeM3)} | ${fmtNum(r.modelVolumeM3)} | ${fmtNum(r.netRefDiffM3)} | ${fmtPct(r.netRefDiffPct)} | ${STATUS_ZH[r.status] ?? r.status} | ${r.causeLabel}${suffix} |`);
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

  lines.push(``, `## 二、按楼层混凝土工程量明细`, ``, `| 楼层键 | 模型原始标高名 | CAD 理论量 (m³) | 模型体积 (m³) | 差值 (m³) | 主要构成（模型 m³） |`, `|---|---|---:|---:|---:|---|`);
  for (const row of review.levelQuantityRows ?? []) {
    const parts = Object.entries(row.categories ?? {})
      .filter(([, v]) => v.modelM3 > 0 || v.cadM3 !== null)
      .map(([k, v]) => `${CATEGORY_LABELS[k]?.replace(/（.*）/, '') ?? k} ${fmtNum(v.modelM3)}${v.cadM3 !== null ? `(图${fmtNum(v.cadM3)})` : ''}`)
      .join('、') || '—';
    lines.push(`| ${row.floorKey} | ${row.rawLabels.join(' / ') || '—'} | ${fmtNum(row.cadConcreteM3)} | ${fmtNum(row.modelConcreteM3)} | ${fmtNum(row.diffM3)} | ${parts} |`);
  }

  lines.push(``, `## 三、楼层与标高核对`, ``, `| 楼层键 | CAD 标高 (mm) | 模型标高名 | 模型标高 (mm) | 偏差 (mm) | 宿主构件数 | 状态 |`, `|---|---:|---|---:|---:|---:|---|`);
  for (const row of review.levelReview?.rows ?? []) {
    lines.push(`| ${row.floorKey} | ${fmtNum(row.cadElevationMm)} | ${row.modelLevelName ?? '—'} | ${fmtNum(row.modelElevationMm)} | ${fmtNum(row.deltaMm)} | ${row.elementCount} | ${STATUS_ZH[row.status] ?? row.status} |`);
  }

  if (review.auditSummary) {
    lines.push(``, `## 四、原生模型质量审计`, ``);
    if (review.auditSummary.defects.length === 0) {
      lines.push(`未检出原生几何质量缺陷（Revit 警告 0 条）。`);
    } else {
      lines.push(`| 优先级 | 缺陷项 | 数量 |`, `|---|---|---:|`);
      for (const d of review.auditSummary.defects) {
        lines.push(`| ${d.severity} | ${d.label} | ${d.count} |`);
      }
    }
  }

  if (review.elementMatching) {
    const { columns: cm, beams: bm } = review.elementMatching;
    lines.push(
      ``,
      `## 四B、逐构件一对一空间配对汇总`,
      ``,
      `| 类别 | CAD 参与配对 | 模型参与配对 | 成功配对 | 配对率 | 疑似漏建 | 模型多出 | 截面不符(仅明标) | 跳过未注默认规则 |`,
      `|---|---:|---:|---:|---:|---:|---:|---:|---:|`,
      `| 结构柱 | ${cm.totalCad} | ${cm.totalRevit} | ${cm.matchedCount} | ${cm.matchRatePct ?? '—'}% | ${cm.missingCount} | ${cm.extraCount} | ${cm.sectionMismatchCount} | ${cm.fallbackSkippedCount ?? 0} |`,
      `| 结构梁 | ${bm.totalCad} | ${bm.totalRevit} | ${bm.matchedCount} | ${bm.matchRatePct ?? '—'}% | ${bm.missingCount} | ${bm.extraCount} | ${bm.sectionMismatchCount} | ${bm.fallbackSkippedCount ?? 0} |`
    );
    if (bm.registrations?.length) {
      lines.push(``, `**各层梁配准精度**：` + bm.registrations.map(r => `${r.floorKey} ${r.matchedCount}/${r.cadCount}(残差${r.medianResidualMm}mm${r.registrationStatus === 'warning' ? '⚠️' : ''})`).join('、'));
    }
    if (bm.topSectionMismatchPatterns?.length) {
      lines.push(``, `**高频梁截面不符模式（均来自 CAD 明标截面，已剔除未注次梁默认规则）**：` + bm.topSectionMismatchPatterns.slice(0, 10).map(p => `${p.pattern} (${p.count}处)`).join('、'));
    }
  }

  if (review.elementAnomalies?.length > 0) {
    lines.push(``, `## 五、逐构件异常定位清单（前 ${Math.min(review.elementAnomalies.length, 30)} 条，全量见 Excel）`, ``, `| 优先级 | 异常类型 | 构件ID | 楼层 | 坐标(mm) | 详情 | 建议处置 |`, `|---|---|---|---|---|---|---|`);
    for (const a of review.elementAnomalies.slice(0, 30)) {
      lines.push(`| ${a.severity} | ${a.type} | ${a.elementId ?? '—'} | ${a.level} | ${a.coords} | ${a.summary} | ${a.action} |`);
    }
  }

  if (review.findings?.length > 0) {
    lines.push(``, `## 六、审查问题汇总（按优先级）`, ``, `| 优先级 | 问题说明 |`, `|---|---|`);
    const rank = { P0: 0, P1: 1, P2: 2 };
    const sorted = [...review.findings].sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
    for (const f of sorted) lines.push(`| ${f.severity} | ${f.message} |`);
  }

  if (review.unverifiedNotes?.length > 0) {
    lines.push(``, `## 七、图纸缺失与待确认口径说明`, ``);
    for (const n of review.unverifiedNotes) lines.push(`- ${n}`);
  }

  lines.push(
    ``,
    `## 八、算量口径提示`,
    ``,
    `- CAD 毛体积 = Σ几何尺寸；CAD 国标参考净量对梁按 0.92、柱按 1.00、楼板按 0.90 折减估算节点扣减（实际精确净量以三维实体扣减为准）。`,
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
    const hasGross = Number.isFinite(r.cadVolumeM3) && Number.isFinite(r.modelGrossVolumeM3);
    if (Number.isFinite(r.cadVolumeM3)) sumCadGross += r.cadVolumeM3;
    if (Number.isFinite(r.modelGrossVolumeM3)) sumModelGross += r.modelGrossVolumeM3;
    if (hasNet) sumCadNet += r.cadNetRefVolumeM3;
    if (Number.isFinite(r.modelVolumeM3)) sumModel += r.modelVolumeM3;
    qRows.push([
      r.label,
      r.cadCount ?? '',
      r.modelCount,
      r.cadVolumeM3 ?? '',
      r.modelGrossVolumeM3 ?? '',
      (hasGross && r.cadVolumeM3 > 0)
        ? { formula: `ROUND((E${excelRow}-D${excelRow})/D${excelRow}*100,2)`, cached: r.grossDiffPct }
        : '',
      r.cadNetRefVolumeM3 ?? '',
      r.modelVolumeM3,
      hasNet ? { formula: `H${excelRow}-G${excelRow}`, cached: round2(r.modelVolumeM3 - r.cadNetRefVolumeM3) } : '',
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

  const lRows = [['楼层键', '模型标高名', 'CAD理论量(m3)', '模型体积(m3)', '差值(m3)', '构成明细']];
  for (let i = 0; i < (review.levelQuantityRows ?? []).length; i++) {
    const r = review.levelQuantityRows[i];
    const er = i + 2;
    const parts = Object.entries(r.categories ?? {})
      .filter(([, v]) => v.modelM3 > 0 || v.cadM3 !== null)
      .map(([k, v]) => `${CATEGORY_LABELS[k]?.replace(/（.*）/, '') ?? k}:${fmtNum(v.modelM3)}${v.cadM3 !== null ? `(图${fmtNum(v.cadM3)})` : ''}`)
      .join('、');
    lRows.push([
      r.floorKey,
      r.rawLabels.join(' / '),
      r.cadConcreteM3 ?? '',
      r.modelConcreteM3,
      Number.isFinite(r.cadConcreteM3) ? { formula: `D${er}-C${er}`, cached: r.diffM3 } : '',
      parts
    ]);
  }
  const lEnd = lRows.length;
  lRows.push([
    '合计', '',
    { formula: `SUM(C2:C${lEnd})`, cached: round2((review.levelQuantityRows ?? []).reduce((s, r) => s + (r.cadConcreteM3 ?? 0), 0)) },
    { formula: `SUM(D2:D${lEnd})`, cached: round2((review.levelQuantityRows ?? []).reduce((s, r) => s + (r.modelConcreteM3 ?? 0), 0)) },
    '', ''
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
    const mRows = [['类别', '楼层', '状态', '构件ID', '坐标(mm)', 'CAD截面', '模型截面/类型', '备注']];
    for (const grp of [review.elementMatching.columns, review.elementMatching.beams]) {
      const lbl = grp.kind === 'column' ? '结构柱' : '结构梁';
      for (const sm of grp.sectionMismatches ?? []) {
        mRows.push([lbl, sm.floorKey, '截面不符', sm.elementId, sm.coordsMm, sm.cadSection, `${sm.revitSection} (${sm.revitType})`, `偏差 ${sm.distMm}mm`]);
      }
      for (const ms of grp.missingInModel ?? []) {
        mRows.push([lbl, ms.floorKey, '疑似漏建', '', ms.coordsMm, ms.cadSection, '', ms.spanMm ? `跨长 ${ms.spanMm}mm` : '']);
      }
      for (const ex of grp.extraInModel ?? []) {
        mRows.push([lbl, ex.floorKey, '模型多出', ex.elementId, ex.coordsMm, '', ex.revitType, `${ex.volumeM3} m³`]);
      }
    }
    sheets.splice(4, 0, { name: '构件一对一配对', rows: mRows });
  }
  return buildXlsxWorkbookBuffer(sheets);
}

async function readJsonlRecordsSafe(filePath, { allowLocalFs = false } = {}) {
  const resolved = path.resolve(filePath);
  const raw = allowLocalFs ? await fs.readFile(resolved, 'utf8') : await readCadText(filePath, '.jsonl');
  await verifyCadPreflightGeometry(resolved, raw);
  const records = [];
  for (const line of raw.split(/\r?\n/u)) {
    const t = line.trim();
    if (!t) continue;
    records.push(JSON.parse(t));
  }
  return records;
}

async function sha256FileHex(filePath) {
  const bytes = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(bytes).digest('hex');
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
        if (mSha !== targetSha || m?.skipGeometryJsonl === true) continue;
        const candidates = [m?.geometryPath, path.join(dir, 'geometry.jsonl')].filter(Boolean);
        for (const c of candidates) {
          try {
            const st = await fs.stat(c);
            if (st.isFile() && st.size > 0) {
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
  const discovered = [...cadFiles];
  if (cadInputDir) {
    const entries = await fs.readdir(path.resolve(cadInputDir), { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && /\.(?:jsonl|dwg|dxf)$/i.test(e.name)) discovered.push(path.join(path.resolve(cadInputDir), e.name));
    }
  }
  if (!discovered.length) return { cadLevelTable: null, structuralTakeoff: null, skippedFiles: [], cacheHits: [] };

  const elevRecords = [];
  const structRecords = [];
  const skippedFiles = [];
  const cacheHits = [];

  for (const file of discovered) {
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

    let records;
    try {
      records = await readJsonlRecordsSafe(jsonlPath, { allowLocalFs });
    } catch (err) {
      skippedFiles.push({ file, reason: err?.code ?? err?.message ?? 'unreadable_jsonl' });
      continue;
    }
    const cls = classifyCadSourceRecords(records, { path: jsonlPath, label: path.basename(jsonlPath) });
    if (cls.role === 'arch_elev_sec') {
      for (const r of records) elevRecords.push(r);
    } else if (cls.role === 'struct_framing') {
      for (const r of records) structRecords.push(r);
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

  return { cadLevelTable, structuralTakeoff, skippedFiles, cacheHits };
}

export async function collectFullModelBoq(callRevit, documentPin = {}, signal, categories = CONCRETE_CATEGORIES) {
  const details = [];
  let baseMeta = null;
  let truncated = false;
  for (const cat of categories) {
    const res = await callRevit('revit.boq.extract', {
      ...documentPin,
      categories: [cat],
      includeDetails: true,
      maxDetailRows: 5000
    }, signal);
    if (!baseMeta) baseMeta = res;
    if (Array.isArray(res?.details)) details.push(...res.details);
    if (res?.detailsTruncated === true) truncated = true;
  }
  return {
    documentTitle: baseMeta?.documentTitle ?? null,
    documentIdentity: baseMeta?.documentIdentity ?? documentPin.documentIdentity ?? null,
    documentRevision: baseMeta?.documentRevision ?? documentPin.expectedRevision ?? null,
    levels: baseMeta?.levels ?? [],
    detailsTruncated: truncated,
    detailsReturnedCount: details.length,
    totals: { elementCount: details.length },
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
    if (loaded.skippedFiles.length > 0) {
      const notes = loaded.skippedFiles.map(sf => `跳过 CAD 文件「${path.basename(sf.file)}」：${sf.reason}`);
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
        auditScope: 'architecture'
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

  return { ...review, writtenArtifacts };
}
