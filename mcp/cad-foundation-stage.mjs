import {
  alignStructuralFrameToGridTable, detectStructuralFrames, extractStructuralFoundations
} from './cad-structural-solver.mjs';
import { extractFrameGridSystem } from './cad-multistory-orchestrator.mjs';

const validId = id => Number.isSafeInteger(id) && id > 0;
const boundedMm = value => Number.isFinite(value) && Math.abs(value) <= 1e8;

export function buildFoundationStageOperations({
  structRecords = [], structRecordGroups = [structRecords], globalGridTable, boundLevels = [],
  revitCatalog = null, isLiveCatalog = false, options = {}
} = {}) {
  const operations = [], batches = [], catalogGaps = [], warnings = [], blockers = [];
  const result = {
    operations, batches, alignedCapCount: 0, skippedCapCount: 0, pileCount: 0,
    catalogGaps, warnings, blockers, resolvedCapSpec: false
  };
  if (options.includeFoundations === false) return result;

  const specBlocker = message => blockers.push({ severity: 'P1', category: 'structural_foundation_spec', message });
  const caps = [];
  const scale = Number.isFinite(options.scaleMmPerUnit) && options.scaleMmPerUnit > 0
    ? options.scaleMmPerUnit : undefined;
  function collect(records, calibration) {
    const inventory = extractStructuralFoundations(records, {
      placementCandidates: true, scaleMmPerUnit: calibration?.scaleMmPerUnit ?? scale
    });
    result.pileCount += inventory.pileCount;
    if (inventory.pileCount) specBlocker(inventory.blockers[0]);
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

  result.alignedCapCount = caps.length;
  const lowest = boundLevels[0];
  const levelId = options.foundationLevelId ?? lowest?.levelId;
  const hasExplicitElevation = Number.isFinite(options.foundationElevationMm);
  const zMm = hasExplicitElevation ? options.foundationElevationMm : lowest?.elevationMm;
  const usableLevel = validId(levelId) &&
    !(isLiveCatalog && boundLevels.some(level => level.levelId === levelId && level.isSyntheticLevelId === true));
  const pileIds = new Set(revitCatalog?.pileFoundationSymbolIds ?? []);
  const capSymbol = id => validId(id) && !pileIds.has(id) && id !== revitCatalog?.wallFoundationTypeId;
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
