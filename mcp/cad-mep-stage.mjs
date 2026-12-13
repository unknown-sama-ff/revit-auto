import { resolveCadEvidence } from './cad-gb-mep.mjs';
import path from 'node:path';
import { parseFloorTitle, extractFrameGridSystem, splitFloorOperationsIntoBatches } from './cad-multistory-orchestrator.mjs';
import { alignStructuralFrameToGridTable } from './cad-structural-solver.mjs';
import { extractMepRunsFromCad, planMepAutoConnect } from './mep-autoconnect-planner.mjs';

const domains = {
  conduit: { keywords: /配管|导管|穿线管|\b(?:CONDUITS?|COND)\b/i, types: ['conduitTypeId'], dimensions: { diameterMm: 25 } },
  duct: { keywords: /暖通|空调|排烟|新风|风管|\b(?:HVAC|DUCTS?|DUCTWORK)\b/i, types: ['ductTypeId', 'ductSystemTypeId'], dimensions: { widthMm: 400, heightMm: 250 } },
  pipe: { keywords: /给水|排水|消防|喷淋|采暖|水管|\b(?:PIPES?|PIPING|PLUMB(?:ING)?|SPRINKLERS?)\b/i, types: ['pipeTypeId', 'pipeSystemTypeId'], dimensions: { diameterMm: 100 } },
  cable_tray: { keywords: /桥架|强电|弱电|电缆|电气|\b(?:TRAYS?|ELEC(?:TRIC(?:AL)?)?)\b/i, types: ['cableTrayTypeId'], dimensions: { widthMm: 300, heightMm: 100 } }
};
const domainNames = Object.keys(domains);
const genericMep = /机电|\bMEP\b/i;
const drawingPlan = /平面|\bPLAN\b/i;
const excludedLayer = /轴网|轴线|标注|文字|图框|图例|填充|墙体|门窗|\b(?:AXIS|GRID|DIM(?:ENSION)?|TEXT|ANNO(?:TATION)?|HATCH|LEGEND|TITLE|WALL|DOOR|COLUMN|BEAM)\b/i;
const normalized = value => String(value ?? '').normalize('NFKC').replaceAll('_', ' ');
function domainOf(value) {
  const text = normalized(value);
  const {discipline,system}=resolveCadEvidence(text);
  if(discipline==='ambiguous') return undefined;
  if(system?.endsWith('-tray')) return 'cable_tray';
  if(discipline==='hvac') return 'duct';
  if(discipline==='plumbing') return 'pipe';
  if(discipline==='electrical' && /桥架|TRAY/i.test(text)) return 'cable_tray';
  return domainNames.find(domain => domains[domain].keywords.test(text));
}
const layerOf = (record) => normalized(record.l || record.layer || '0').trim();
const typeOf = (record) => record.t || record.type;
const curveTypes = new Set(['LINE', 'LWPOLYLINE', 'POLYLINE']);
const isCurve = (record) => curveTypes.has(typeOf(record));
const sourceNames = (meta) => [meta.label, meta.path && path.basename(meta.path)].filter(Boolean).map(name =>
  normalized(name).replace(/\.(?:jsonl|dwg|dxf)$/i, ''));
const validId = (id) => Number.isSafeInteger(id) && id > 0;
const MAX_EXTRACTED_RUNS = 500;

function recordTexts(record) {
  if (['TEXT', 'MTEXT'].includes(typeOf(record))) return [normalized(record.v ?? record.s ?? record.text)];
  if (typeOf(record) === 'INSERT' && Array.isArray(record.a)) {
    return record.a.map(attribute => normalized(attribute?.val ?? attribute?.value));
  }
  return [];
}

export function isMepLayer(layer) {
  return !excludedLayer.test(normalized(layer)) && (domainOf(layer) !== undefined || genericMep.test(normalized(layer)));
}

export function hasMepPlanLabel(sourceMeta) {
  return sourceNames(sourceMeta).some(name => genericMep.test(name) || domainOf(name) !== undefined);
}

export function isMepPlanTitle(text) {
  return drawingPlan.test(normalized(text)) && (domainOf(text) !== undefined || genericMep.test(normalized(text)));
}

export function inferMepDomainFromSource(sourceMeta, records) {
  const fileDomain = sourceNames(sourceMeta).map(domainOf).find(Boolean);
  if (fileDomain) return fileDomain;

  const layerVotes = {};
  const textVotes = {};
  for (const record of records) {
    const layer = layerOf(record);
    const layerDomain = !excludedLayer.test(layer) && domainOf(layer);
    if (layerDomain) layerVotes[layerDomain] = (layerVotes[layerDomain] ?? 0) + (isCurve(record) ? 2 : 1);
    for (const value of recordTexts(record)) {
      const domain = domainOf(value);
      if (domain) textVotes[domain] = (textVotes[domain] ?? 0) + (isMepPlanTitle(value) ? 3 : 1);
    }
  }
  for (const votes of [layerVotes, textVotes]) {
    const [domain] = Object.entries(votes).sort((a, b) => b[1] - a[1])[0] ?? [];
    if (domain) return domain;
  }
  return 'pipe';
}

export function bindMepCatalog(revitCatalog, allocateSyntheticId) {
  return Object.fromEntries(Object.values(domains).flatMap(({ types }) => types.flatMap(field => {
    const id = revitCatalog ? revitCatalog.mep?.[field] : allocateSyntheticId();
    return validId(id) ? [[field, id]] : [];
  })));
}

function sourceFloorKeys(source) {
  const parse = text => {
    const title = parseFloorTitle(text.replace(/\b(B\d{1,2})\b/i, '$1F'));
    return (title?.floors ?? []).map(key => key === 'ROOF_MR' ? 'MRF' : key);
  };
  const titleFloors = source.records.flatMap(recordTexts).filter(isMepPlanTitle).flatMap(parse);
  return [...new Set(titleFloors.length ? titleFloors : sourceNames(source).flatMap(name => parse(name + ' PLAN')))];
}

function groupCurveRecords(source, defaultDomain, reviews) {
  const { records } = source;
  // Keep the legacy filename heuristic for summaries only. Unlabelled curves
  // need affirmative, non-conflicting drawing evidence before creating runs.
  const hints = [...sourceNames(source), ...records.flatMap(recordTexts).filter(isMepPlanTitle)];
  const hintedDomains = new Set(hints.map(domainOf).filter(Boolean));
  const allowDefault = hintedDomains.size === 1 && hintedDomains.has(defaultDomain) &&
    !hints.some(name => resolveCadEvidence(name).reviewReason);
  const groups = new Map();
  const defaultCurves = [];
  for (const record of records) {
    if (!isCurve(record)) continue;
    const layer = layerOf(record);
    if (excludedLayer.test(layer)) continue;
    const evidence=resolveCadEvidence(record.l??record.layer);
    if(evidence.reviewReason){
      reviews.push({handle:record.h??record.handle,reason:evidence.reviewReason});
      continue;
    }
    const domain = domainOf(layer) ?? (genericMep.test(layer) && allowDefault ? defaultDomain : null);
    if (domain) {
      if (!groups.has(domain)) groups.set(domain, []);
      groups.get(domain).push(record);
    } else if (!/^defpoints$/i.test(layer)) {
      defaultCurves.push(record);
    }
  }
  if (groups.size === 0) {
    if (defaultCurves.length && !allowDefault) {
      reviews.push({ reason: 'unresolved-source-domain', count: defaultCurves.length });
    } else groups.set(defaultDomain, defaultCurves);
  }
  // A single domain-level catalog binding cannot safely represent mixed services.
  for (const [domain,curves] of groups) {
    const services=new Set(curves.map(c=>resolveCadEvidence(layerOf(c)).system));
    if(services.size>1){
      reviews.push({domain,reason:'mixed-or-unassigned-services',services:[...services],count:curves.length});
      groups.delete(domain);
    }
  }
  return groups;
}

function validRun({ start, end }) {
  return [start, end].every(point => Object.values(point).every(value =>
    Number.isFinite(value) && Math.abs(value) <= 1e8));
}

export function adjustMepElevationForBeamClearance({
  levelElevationMm, requestedOffsetMm, beamBottomEnvelopeMm, runHeightMm = 200,
  minClearanceMm = 100, minHeadroomMm = 2100
} = {}) {
  const requestedElevationMm = levelElevationMm + requestedOffsetMm;
  if (!Number.isFinite(beamBottomEnvelopeMm)) {
    return { adjustedElevationMm: requestedElevationMm, loweredMm: 0, headroomConflict: false, beamBottomEnvelopeMm: null };
  }
  const maxAllowedCenterZ = beamBottomEnvelopeMm - minClearanceMm - runHeightMm / 2;
  if (requestedElevationMm <= maxAllowedCenterZ) {
    return { adjustedElevationMm: requestedElevationMm, loweredMm: 0, headroomConflict: false, beamBottomEnvelopeMm };
  }
  const adjustedElevationMm = Math.round(maxAllowedCenterZ * 100) / 100;
  const loweredMm = Math.round((requestedElevationMm - adjustedElevationMm) * 100) / 100;
  const clearHeadroomMm = adjustedElevationMm - runHeightMm / 2 - levelElevationMm;
  return {
    adjustedElevationMm,
    loweredMm,
    headroomConflict: clearHeadroomMm < minHeadroomMm,
    clearHeadroomMm: Math.round(clearHeadroomMm * 100) / 100,
    beamBottomEnvelopeMm
  };
}

export async function buildMepStageOperations({ sources, catalogBinding, globalGridTable, options = {} }) {
  const enabled = options.autoConnectMep !== false;
  const batches = [];
  const catalogGaps = new Map();
  const summary = {
    enabled, sourceCount: sources.length, runsEmitted: 0, fittingsEmitted: 0,
    semanticReviews: [], beamClearanceAdjustmentCount: 0, beamHeadroomConflictCount: 0, byDomain: {}, sources: []
  };
  if (!enabled) return { batches, summary, catalogGaps: [] };

  const { boundLevels, mep = {} } = catalogBinding;
  const floorFilter = options.floorsFilter?.length
    ? new Set(options.floorsFilter.map(key => key.trim().toUpperCase())) : null;
  const offsetMm = Number.isFinite(options.mepDefaultOffsetMm) ? options.mepDefaultOffsetMm : 2800;
  const maxOps = Math.min(1000, Math.max(1, options.maxOpsPerBatch ?? 900));

  for (const source of sources) {
    const groups = groupCurveRecords(source, inferMepDomainFromSource(source, source.records), summary.semanticReviews);
    const floorKeys = sourceFloorKeys(source);
    const level = floorKeys.length === 1 ? boundLevels.find(item => item.floorKey === floorKeys[0])
      : floorKeys.length === 0 && boundLevels.length === 1 ? boundLevels[0] : undefined;
    const registration = level && (!floorFilter || floorFilter.has(level.floorKey))
      ? alignStructuralFrameToGridTable(source, globalGridTable, { extractFrameGridSystem }) : null;
    const calibration = registration?.registration.confidence !== 'low' ? registration?.calibration : null;

    for (const [domain, primitives] of groups) {
      const totals = summary.byDomain[domain] ??= {
        sourceCount: 0, runsEmitted: 0, fittingsEmitted: 0, skippedJunctionCount: 0, skippedSourceCount: 0
      };
      totals.sourceCount++;
      const row = { label: source.label, domain, floorKey: level?.floorKey ?? null };
      summary.sources.push(row);
      const skip = (reason) => {
        row.skippedReason = reason;
        totals.skippedSourceCount++;
      };

      if (level && floorFilter && !floorFilter.has(level.floorKey)) {
        skip('floor_filtered');
        continue;
      }
      const { types, dimensions } = domains[domain];
      const missing = types.filter(key => !validId(mep[key]));
      if (primitives.length === 0) {
        skip('no_valid_runs');
        continue;
      }
      if (missing.length) {
        catalogGaps.set(domain, `机电域 ${domain} 缺少 Revit 类型绑定（revitCatalog.mep：${missing.join(', ')}），已跳过该域。`);
        row.missingCatalogFields = missing;
        skip('revit_catalog_gap');
        continue;
      }
      if (!validId(level?.levelId) || !Number.isFinite(level.elevationMm)) {
        row.candidateFloorKeys = floorKeys;
        skip(floorKeys.length > 1 ? 'ambiguous_floor' : 'unbound_floor');
        continue;
      }

      const beamEnvMap = options.beamBottomEnvelopeByFloor;
      const beamBottomEnvelopeMm = beamEnvMap instanceof Map
        ? beamEnvMap.get(level.floorKey)
        : beamEnvMap?.[level.floorKey];
      const runHeightMm = dimensions.heightMm ?? dimensions.diameterMm ?? 200;
      const clearance = adjustMepElevationForBeamClearance({
        levelElevationMm: level.elevationMm,
        requestedOffsetMm: offsetMm,
        beamBottomEnvelopeMm,
        runHeightMm,
        minClearanceMm: options.mepBeamMinClearanceMm ?? 100,
        minHeadroomMm: options.mepMinHeadroomMm ?? 2100
      });
      if (clearance.loweredMm > 0) summary.beamClearanceAdjustmentCount++;
      if (clearance.headroomConflict) summary.beamHeadroomConflictCount++;
      const elevationMm = clearance.adjustedElevationMm;
      const [type, systemType] = types;
      const extracted = (await extractMepRunsFromCad({
        primitives, calibration, elevationMm, levelId: level.levelId, ...dimensions,
        [type]: mep[type], ...(systemType ? { systemTypeId: mep[systemType] } : {})
      }, domain)).filter(validRun);
      row.extractedRunCount = extracted.length;
      if (!extracted.length) {
        skip('no_valid_runs');
        continue;
      }

      let inputRunCount = Math.min(extracted.length, MAX_EXTRACTED_RUNS);
      let plan, planBatches;
      while (true) {
        plan = await planMepAutoConnect({ domain, runs: extracted.slice(0, inputRunCount) });
        planBatches = splitFloorOperationsIntoBatches(plan.combinedOperations, `${level.floorKey}-${domain}`, maxOps);
        if (planBatches.every(batch => batch.selfContained)) break;
        // A connected component exceeds the transaction limit. Replan a smaller
        // prefix so no fitting is exported with a missing or cross-batch alias.
        inputRunCount = Math.max(1, Math.floor(inputRunCount / 2));
      }
      const { emittedStraightCount, emittedFittingCount, skippedJunctionCount } = plan.summary;
      Object.assign(row, {
        elevationMm,
        xyBinding: calibration ? 'matched_grids' : 'assumed_project_mm',
        dimensions,
        inputRunCount,
        omittedRunCount: extracted.length - inputRunCount,
        segmentLimitOmittedCount: Math.max(0, extracted.length - MAX_EXTRACTED_RUNS),
        batchLimitOmittedCount: Math.min(extracted.length, MAX_EXTRACTED_RUNS) - inputRunCount,
        runsEmitted: emittedStraightCount,
        fittingsEmitted: emittedFittingCount,
        fittingsByType: plan.summary.fittingsByType,
        skippedJunctionCount,
        skippedShortSegmentCount: plan.summary.skippedShortSegmentCount,
        skippedJunctionsByReason: plan.skippedJunctions.reduce((counts, node) => {
          counts[node.reason] = (counts[node.reason] ?? 0) + 1;
          return counts;
        }, {})
      });
      if (!planBatches.length) skip('no_valid_runs_after_snap');
      totals.runsEmitted += emittedStraightCount;
      totals.fittingsEmitted += emittedFittingCount;
      totals.skippedJunctionCount += skippedJunctionCount;
      summary.runsEmitted += emittedStraightCount;
      summary.fittingsEmitted += emittedFittingCount;
      batches.push(...planBatches.map(batch => ({ ...batch, floorKey: level.floorKey })));
    }
  }
  return { batches, summary, catalogGaps: [...catalogGaps.values()] };
}

/**
 * Compile R19 advanced MEP routing operations: curve breaks for beam avoidance,
 * inline valves/dampers, thermal insulation/lining, and flex connections to terminals.
 */
export function buildMepR19RoutingOperations({
  breaks = [],
  inlineAccessories = [],
  insulations = [],
  flexConnections = []
} = {}) {
  const ops = [];
  for (const [idx, item] of breaks.entries()) {
    ops.push({
      operationType: 'break_mep_curve',
      id: item.id ?? `mep_break_${idx + 1}`,
      elementId: item.elementId,
      ...(item.breakPoint ? { breakPoint: item.breakPoint } : { fraction: item.fraction ?? 0.5 })
    });
  }
  for (const [idx, item] of inlineAccessories.entries()) {
    ops.push({
      operationType: 'insert_inline_accessory',
      id: item.id ?? `mep_inline_${idx + 1}`,
      mepCurveId: item.mepCurveId,
      ...(item.symbolId ? { symbolId: item.symbolId } : { family: item.family, type: item.type }),
      ...(item.position ? { position: item.position } : { fraction: item.fraction ?? 0.5 }),
      connectEnds: item.connectEnds !== false
    });
  }
  for (const [idx, item] of insulations.entries()) {
    ops.push({
      operationType: 'add_mep_insulation',
      id: item.id ?? `mep_insul_${idx + 1}`,
      elementId: item.elementId,
      insulationTypeId: item.insulationTypeId,
      thicknessMm: item.thicknessMm,
      mode: item.mode ?? 'insulation'
    });
  }
  for (const [idx, item] of flexConnections.entries()) {
    ops.push({
      operationType: 'create_flex_mep',
      id: item.id ?? `mep_flex_${idx + 1}`,
      kind: item.kind,
      typeId: item.typeId,
      systemTypeId: item.systemTypeId,
      levelId: item.levelId,
      points: item.points,
      ...(item.diameterMm !== undefined ? { diameterMm: item.diameterMm } : {}),
      ...(item.widthMm !== undefined ? { widthMm: item.widthMm } : {}),
      ...(item.heightMm !== undefined ? { heightMm: item.heightMm } : {})
    });
  }
  return ops;
}

// Plan only: the outer-layer bounds are conservative. Native solids must still be
// checked against surrounding services, other layers and linked structure.
export function planSystemInsulation(rows, policies) {
  if (!Array.isArray(rows) || !Array.isArray(policies)) throw new TypeError('Expected host rows and system policies');
  const seen = new Set(), operations = [], holds = [];
  for (const row of rows) {
    const id = row.elementId, candidates = policies.filter(p => p.systemTypeId === row.systemTypeId && p.category === row.category);
    const p = candidates[0];
    let cause = null;
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) throw new Error('Invalid or duplicate insulation host');
    seen.add(id);
    if (!['OST_PipeCurves','OST_DuctCurves'].includes(row.category) || !Number.isSafeInteger(row.systemTypeId) || row.systemTypeId <= 0 || candidates.length !== 1) cause = 'system_policy_unresolved';
    else if (!Number.isSafeInteger(p.insulationTypeId) || p.insulationTypeId <= 0 || !Number.isFinite(p.thicknessMm) || p.thicknessMm <= 0 || p.thicknessMm > 500) cause = 'invalid_layer_specification';
    else if (row.existingLayerCount !== 0) cause = 'existing_or_unknown_layer';
    else if (!Number.isFinite(row.measuredBareClearanceMm) || row.measuredBareClearanceMm - p.thicknessMm < 2200) cause = 'insulated_clearance_unproven';
    if (cause) holds.push({elementId:id,cause});
    else operations.push({operationType:'add_mep_insulation',elementId:id,insulationTypeId:p.insulationTypeId,thicknessMm:p.thicknessMm,mode:'insulation'});
  }
  return {operations,holds,requiresNativeSolidClashAndFloorVerification:true};
}
