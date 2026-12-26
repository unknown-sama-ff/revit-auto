import {
  alignStructuralFrameToGridTable, cleanStructCadText, detectStructuralFrames, extractStructuralFoundations
} from './cad-structural-solver.mjs';
import { extractFrameGridSystem } from './cad-multistory-orchestrator.mjs';

const validId = id => Number.isSafeInteger(id) && id > 0;
const boundedMm = value => Number.isFinite(value) && Math.abs(value) <= 1e8;

// A drawing can contain several pile tables. Only a single consistent value
// is a global default. Explicit units take precedence over magnitude heuristics.
const foundationFields = [
  ['pileDiameterMm', /(?:桩径|pile\s*dia(?:meter)?)\s*[:=为]?\s*[ΦφФD∅]?\s*/gi],
  ['pileLengthMm', /(?:有效)?桩长\s*[:=为]?\s*/gi],
  ['pileTopElevationMm', /(?:桩顶标高|pile\s*top\s*elev(?:ation)?)\s*[:=为]?\s*/gi],
  ['pileBottomElevationMm', /(?:桩底标高|pile\s*bottom\s*elev(?:ation)?)\s*[:=为]?\s*/gi],
  ['capThicknessMm', /(?:承台[高厚]度?|基础厚度?|cap\s*thickness)\s*[:=为]?\s*/gi],
  ['capBottomElevationMm', /(?:承台底标高|基础底标高|foundation\s*bottom\s*elev(?:ation)?)\s*[:=为]?\s*/gi]
];

export function extractFoundationSpecFromNotes(records = []) {
  const values = new Map(foundationFields.map(([k])=>[k,new Set()]));
  const conflicts = new Set();
  for (const r of records) {
    if (r?.t !== 'TEXT' && r?.t !== 'MTEXT') continue;
    const text = cleanStructCadText(String(r.v ?? '')).normalize('NFKC').replace(/−/g,'-');
    for (const [key,re] of foundationFields) {
      for (const match of text.matchAll(re)) {
        const input = text.slice(match.index+match[0].length);
        const number = /^([+-]?\d+(?:\.\d+)?)\s*(mm|毫米|m|米)?(?![\d.A-Za-z])/i.exec(input);
        if (!number) {
          if (/^[约≥≤><]/.test(input)) conflicts.add(key);
          continue;
        }
        if (/^\s*(?:[~至到～/、]|[-+]\s*\d|[,，]\s*[Φφ]?\d)/u.test(input.slice(number[0].length))) {
          conflicts.add(key);
          continue;
        }
        const raw = Number(number[1]), unit = number[2]?.toLowerCase();
        const elevation = key.endsWith('ElevationMm');
        if (key === 'pileLengthMm' && !unit) { conflicts.add(key); continue; }
        const meters = unit ? unit === 'm' || unit === '米' :
          elevation && (Math.abs(raw)<=100 || number[1].includes('.'));
        const mm = Math.round(raw*(meters ? 1000 : 1)*100)/100;
        if (!boundedMm(mm) || (!elevation && mm<=0) ||
            (key === 'pileDiameterMm' && (mm<200 || mm>3000)) ||
            (key === 'capThicknessMm' && (mm<100 || mm>10000))) { conflicts.add(key); continue; }
        values.get(key).add(mm);
        if (values.get(key).size > 1) conflicts.add(key);
      }
    }
  }
  const result = { conflicts:[...conflicts] };
  for (const [key,set] of values) result[key] = set.size === 1 && !conflicts.has(key) ? [...set][0] : null;
  return result;
}

export function buildFoundationStageOperations({
  structRecords = [], structRecordGroups = [structRecords], globalGridTable, boundLevels = [],
  revitCatalog = null, isLiveCatalog = false, options = {}
} = {}) {
  const operations = [], batches = [], catalogGaps = [], warnings = [], blockers = [];
  const parsedSpec = extractFoundationSpecFromNotes(structRecordGroups.flat());
  const result = {
    operations, batches, alignedCapCount: 0, skippedCapCount: 0, pileCount: 0,
    catalogGaps, warnings, blockers, resolvedCapSpec: false, resolvedPileSpec: false,
    parsedSpec, capSizeGroups: []
  };
  if (options.includeFoundations === false) return result;

  const specBlocker = message => blockers.push({ severity: 'P1', category: 'structural_foundation_spec', message });
  const caps = [];
  const scale = Number.isFinite(options.scaleMmPerUnit) && options.scaleMmPerUnit > 0
    ? options.scaleMmPerUnit : undefined;
  const pileIds = new Set(revitCatalog?.pileFoundationSymbolIds ?? []);
  const hasCompletePileSpec = Number.isFinite(parsedSpec.pileDiameterMm) &&
    Number.isFinite(parsedSpec.pileTopElevationMm) && Number.isFinite(parsedSpec.pileBottomElevationMm) &&
    parsedSpec.pileTopElevationMm > parsedSpec.pileBottomElevationMm && pileIds.size > 0;
  let pileSpecConflict = false;
  function collect(records, calibration) {
    const inventory = extractStructuralFoundations(records, {
      placementCandidates: true, scaleMmPerUnit: calibration?.scaleMmPerUnit ?? scale
    });
    result.pileCount += inventory.pileCount;
    if (inventory.unresolvedCapBlocks.length) {
      pileSpecConflict = true;
      specBlocker(`${inventory.unresolvedCapBlocks.length} 个承台块未展开出圆形桩位，不能按每块一桩处理。`);
    }
    if (inventory.pileCount) {
      const mismatch = inventory.measuredPileDiametersMm.some(d=>d!==parsedSpec.pileDiameterMm);
      if (!hasCompletePileSpec || mismatch) {
        pileSpecConflict = true;
        specBlocker(hasCompletePileSpec ? '桩径说明与图示直径不符，请按桩表分组复核。' : inventory.blockers[0]);
      }
    }
    if (!calibration) {
      result.skippedCapCount += inventory.capCount;
      return;
    }
    const { origin, scaleMmPerUnit } = calibration;
    for (const cap of inventory.caps) {
      if (!cap.rectangle || cap.ambiguousCode) {
        result.skippedCapCount++;
        continue;
      }
      caps.push({
        ...cap.rectangle, code: cap.code,
        xMm: Math.round((cap.cx - origin.x) * scaleMmPerUnit * 100) / 100,
        yMm: Math.round((cap.cy - origin.y) * scaleMmPerUnit * 100) / 100
      });
    }
  }

  for (const records of structRecordGroups) {
    const frames = detectStructuralFrames(records, { includeFoundation: true })
      .filter(frame => frame.planKind === 'foundation_plan' &&
        !/详图|剖面|明细表|schedule|section|detail/i.test(frame.rawTitle));
    const covered = new Set();
    const aligned = [];
    for (const frame of frames) {
      const alignment = alignStructuralFrameToGridTable(frame, globalGridTable, {
        scaleMmPerUnit: scale, extractFrameGridSystem
      });
      if (alignment.aligned && alignment.registration.confidence !== 'low' &&
          alignment.calibration.scaleMmPerUnit > 0) aligned.push({ frame, calibration: alignment.calibration });
    }
    if (!aligned.length && options.allowUnalignedFoundations === true) {
      collect(records, { origin: { x: 0, y: 0 }, scaleMmPerUnit: scale ?? 1 });
      continue;
    }
    for (const { frame, calibration } of aligned) {
      const unique = frame.records.filter(record => !covered.has(record));
      collect(unique, calibration);
      for (const record of unique) covered.add(record);
    }
    const skipped = result.skippedCapCount;
    const piles = result.pileCount;
    collect(records.filter(record => !covered.has(record)), null);
    if (aligned.length < frames.length || result.skippedCapCount > skipped || result.pileCount > piles) {
      warnings.push('部分基础图元缺少可验证的图框轴网配准，已跳过未配准坐标。');
    }
  }

  result.resolvedPileSpec = result.pileCount>0 && hasCompletePileSpec && !pileSpecConflict;
  result.alignedCapCount = caps.length;
  const lowest = boundLevels[0];
  const levelId = options.foundationLevelId ?? lowest?.levelId;
  const resolvedFoundationElevationMm = Number.isFinite(options.foundationElevationMm)
    ? options.foundationElevationMm
    : parsedSpec.capBottomElevationMm;
  const hasExplicitElevation = Number.isFinite(resolvedFoundationElevationMm);
  const capDatumConflict = !hasExplicitElevation && parsedSpec.conflicts.includes('capBottomElevationMm');
  const zMm = hasExplicitElevation ? resolvedFoundationElevationMm : capDatumConflict ? null : lowest?.elevationMm;
  if (capDatumConflict && caps.length) specBlocker('承台底标高存在多值或范围，未按最低楼层替代。');
  const usableLevel = validId(levelId) &&
    !(isLiveCatalog && boundLevels.some(level => level.levelId === levelId && level.isSyntheticLevelId === true));
  const capSymbol = id => validId(id) && !pileIds.has(id) && id !== revitCatalog?.wallFoundationTypeId;
  const sizeGroupMap = new Map();
  for (const cap of caps) {
    const key = `${cap.widthMm}X${cap.depthMm}`;
    const existing = sizeGroupMap.get(key) ?? { sizeKey: key, widthMm: cap.widthMm, depthMm: cap.depthMm, count: 0 };
    existing.count += 1;
    sizeGroupMap.set(key, existing);
  }
  result.capSizeGroups = [...sizeGroupMap.values()].sort((a, b) => a.sizeKey.localeCompare(b.sizeKey));
  const symbolMap = new Map(Object.entries(revitCatalog?.foundationSymbolMap ?? {})
    .filter(([, id]) => capSymbol(id)).map(([key, id]) =>
      [key.normalize('NFKC').replace(/[ _-]/g, '').replace(/[×*]/g, 'x').toUpperCase(), id]));
  const fallback = (isLiveCatalog
    ? [revitCatalog?.defaultFoundationSymbolId]
    : [options.syntheticFoundationSymbolId, revitCatalog?.defaultFoundationSymbolId, 900000]).find(capSymbol);
  const byCenter = new Map();
  for (const cap of caps) {
    const key = `${cap.xMm},${cap.yMm}`;
    if (!byCenter.has(key)) byCenter.set(key, []);
    byCenter.get(key).push(cap);
  }
  for (const [index, cap] of caps.entries()) {
    const { xMm, yMm, widthMm, depthMm, rotationDegrees } = cap;
    if (byCenter.get(`${xMm},${yMm}`).length > 1 ||
        ![xMm, yMm].every(boundedMm)) continue;
    const symbolId = symbolMap.get(cap.code) ?? symbolMap.get(`${widthMm}X${depthMm}`) ?? fallback;
    if (!validId(symbolId)) {
      const message = 'Revit 目录缺少可用于已配准承台或独立基础的 OST_StructuralFoundation 族类型。';
      if (!catalogGaps.length) catalogGaps.push(message);
      continue;
    }
    if (!usableLevel || !boundedMm(zMm)) continue;
    operations.push({
      operationType: 'create_isolated_foundation', id: `fnd_${index + 1}`, symbolId, levelId,
      point: { xMm, yMm, zMm }, expectedPlanSize: { widthMm, depthMm },
      ...(Number.isFinite(rotationDegrees) && rotationDegrees !== 0 && { rotationDegrees })
    });
  }
  result.skippedCapCount += caps.length - operations.length;
  result.resolvedCapSpec = operations.length > 0 && result.skippedCapCount === 0 && hasExplicitElevation;
  if (caps.length && (!usableLevel || !boundedMm(zMm))) {
    warnings.push('基础候选缺少有效标高 ID 或高程，已跳过。');
  }
  if (result.skippedCapCount > 0) warnings.push(`跳过 ${result.skippedCapCount} 个无法安全生成的基础候选。`);
  if ((caps.length || result.skippedCapCount) && !result.resolvedCapSpec) {
    specBlocker('基础或承台尚未完整绑定。请核对基础轮廓、族类型及其厚度，并显式提供基础放置标高。');
  }
  for (const message of catalogGaps) blockers.push({ severity: 'P1', category: 'revit_catalog_gap', message });

  const limit = Math.max(1, Math.min(1000, Math.trunc(options.maxOpsPerBatch) || 900));
  for (let offset = 0; offset < operations.length; offset += limit) {
    const chunk = operations.slice(offset, offset + limit);
    const suffix = operations.length > limit ? `_${batches.length + 1}` : '';
    batches.push({
      batchId: `02_structure_batch_00_foundations${suffix}`, stage: '02_structure', floorKey: 'FOUNDATIONS',
      summary: 'Isolated foundation candidates', operations: chunk,
      operationTypes: { create_isolated_foundation: chunk.length }
    });
  }
  return result;
}
