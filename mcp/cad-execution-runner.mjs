import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { callRevit } from './bridge.mjs';
import { validateOperations } from './workflows.mjs';
import { verifyCadStructuralTypeCopy } from './cad-structural-solver.mjs';
import { normalizeOpeningCategory, normalizeOpeningCode } from './cad-opening-types.mjs';
import { facadeMaterialsBatchId } from './cad-facade-material-stage.mjs';

const levelFields = new Set([
  'levelId', 'baseLevelId', 'topLevelId', 'bottomLevelId', 'hostLevelId', 'roofLevelId', 'beamLevelId'
]);
const auditFields = [
  'warningCount', 'exposedFacadeColumnTotalCount', 'unjoinedWallRoofOverlapTotalCount',
  'railingCurbMismatchTotalCount', 'curtainWallsMissingMullionsTotalCount',
  'nonStructuralMainFloorTotalCount', 'openingCollisionTotalCount',
  'materialAppearanceIssueTotalCount', 'scannedRoomCount'
];
const nativeId = value => Number.isSafeInteger(value) && value > 0;
const closeElevation = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 50;

function readOpeningBindings(manifest, batches) {
  const bindings = new Map();
  const copies = new Map();
  for (const batch of batches) {
    if (batch.stageKey !== '03_architecture') continue;
    for (const op of batch.operations ?? []) {
      if (op.operationType !== 'duplicate_architecture_type') continue;
      if (!copies.has(op.id)) copies.set(op.id, []);
      copies.get(op.id).push({ op, batchId: batch.batchId });
    }
  }
  const placements = new Map();
  for (const binding of manifest.openingTypeBindings ?? []) {
    const code = normalizeOpeningCode(binding?.code);
    const sameCode = placements.get(code) ?? [];
    if (!code || !['OST_Doors', 'OST_Windows'].includes(binding.category) ||
        sameCode.some(row => row.category === binding.category || row.sourceTypeId === binding.sourceTypeId)) {
      throw new Error('Opening type binding does not match a unique opening schedule code.');
    }
    if (binding.symbolId !== undefined) {
      if (!nativeId(binding.symbolId) || binding.sourceTypeId !== binding.symbolId || binding.opId !== undefined) {
        throw new Error('Existing opening type binding must identify one native symbol.');
      }
      placements.set(code, [...sameCode, binding]);
      continue;
    }
    const matches = copies.get(binding?.opId);
    const { op, batchId } = matches?.[0] ?? {};
    if (matches?.length !== 1 || bindings.has(op.id) || op.sourceTypeId !== binding.sourceTypeId ||
        op.name !== binding.typeName || op.category !== binding.category) {
      throw new Error('Opening type binding does not match a unique architecture type copy.');
    }
    const row = { ...binding, batchId };
    bindings.set(op.id, row);
    placements.set(code, [...sameCode, row]);
  }
  return { bindings, placements };
}

function createdOpeningIds(operations, receipt, bindings) {
  const created = new Map();
  for (const op of operations) {
    if (op.operationType !== 'duplicate_architecture_type' || !bindings.has(op.id)) continue;
    const reference = Object.hasOwn(receipt.references ?? {}, op.id) ? receipt.references[op.id] : undefined;
    const row = receipt.createdElements?.find(element => element.operationId === op.id);
    const id = reference ?? row?.createdElementId ?? row?.elementId ?? row?.id;
    if (!nativeId(id) || id === op.sourceTypeId || [...created.values()].includes(id) ||
        (Array.isArray(receipt.createdElementIds) && !receipt.createdElementIds.includes(id))) {
      throw new Error('Commit receipt did not identify the created opening type for ' + op.id + '. Inspect the original plan.');
    }
    created.set(op.id, id);
  }
  return created;
}

function readFacadeMaterials(manifest, batches) {
  const binding = manifest.executionPlan.facadeMaterials;
  const architecture = batches.filter(batch => batch.stageKey === '03_architecture');
  const batch = batches.find(row => row.batchId === facadeMaterialsBatchId);
  if (binding === undefined && !batch) return null;
  if (!binding || typeof binding.documentIdentity !== 'string' || !binding.documentIdentity ||
      !Number.isSafeInteger(binding.expectedRevision) || binding.expectedRevision < 0 ||
      !Array.isArray(binding.finishBindings) ||
      binding.batchId !== (batch?.batchId ?? null) || (batch && architecture[0] !== batch))
    throw new Error('Invalid or out-of-order facade material prelude.');

  const operations = batch?.operations ?? [];
  const aliases = new Map();
  const typeRefs = new Set();
  for (const op of operations) {
    if (['create_material','duplicate_type'].includes(op.operationType)) {
      if (typeof op.id !== 'string' || aliases.has(op.id))
        throw new Error('Missing or duplicate facade result alias.');
      aliases.set(op.id, op);
    } else if (op.operationType !== 'set_compound_layers' || op.id !== undefined ||
        typeof op.typeId !== 'string' || !op.typeId.startsWith('@') ||
        aliases.get(op.typeId.slice(1))?.operationType !== 'duplicate_type') {
      throw new Error('Facade compound layers may target only a type copied within this prelude.');
    }
  }
  const requireRef = (ref, type) => ref === null || nativeId(ref) ||
    (typeof ref === 'string' && ref.startsWith('@') && aliases.get(ref.slice(1))?.operationType === type);
  for (const row of binding.finishBindings) {
    if (!requireRef(row.materialRef, 'create_material') || row.materialRef === null ||
        (row.fillPatternRef !== null && !nativeId(row.fillPatternRef)) || !requireRef(row.exteriorWallTypeRef, 'duplicate_type'))
      throw new Error('Facade binding does not match a reviewed catalog ID or prelude operation.');
    if (typeof row.exteriorWallTypeRef === 'string') {
      if (operations.filter(op => op.operationType === 'set_compound_layers' && op.typeId === row.exteriorWallTypeRef).length !== 1)
        throw new Error('A new facade wall type requires one compound-layer assignment.');
      typeRefs.add(row.exteriorWallTypeRef);
    }
  }
  if (binding.louverMaterialRef !== null && (!nativeId(binding.louverMaterialRef) ||
      !binding.finishBindings.some(row => row.materialRef === binding.louverMaterialRef && nativeId(row.fillPatternRef))))
    throw new Error('Louver binding does not match a reviewed facade material.');
  if (batch) validateOperations(operations);
  return {binding, batch, aliases, typeRefs};
}

function auditFacadeReceipt(facade, receipt, identity, planId, startRevision, endRevision) {
  const ops = facade.batch.operations;
  const change = receipt?.nativeChanges;
  if (receipt?.status !== 'committed' || receipt.planId !== planId || receipt.saved !== false ||
      receipt.completedOperationCount !== ops.length || !Array.isArray(receipt.createdElementIds) ||
      !Array.isArray(receipt.operationEvidence) || change?.documentIdentity !== identity ||
      change.startRevision !== startRevision || change.endRevision !== endRevision || endRevision <= startRevision ||
      change.executionOutcome !== 'committed' || change.revisionCoverageComplete !== true ||
      !Array.isArray(change.observedAddedElementIds) || !Array.isArray(change.observedDeletedElementIds))
    throw new Error('Facade receipt does not match the committed plan and pinned native revision.');

  const refs = new Map();
  const evidence = new Map();
  for (const item of receipt.operationEvidence) {
    if (!Number.isInteger(item.operationIndex) || evidence.has(item.operationIndex) ||
        item.operationType !== ops[item.operationIndex - 1]?.operationType)
      throw new Error('Facade operation evidence has an invalid index or type.');
    evidence.set(item.operationIndex, item.evidence);
  }
  const existingIds = new Set();
  for (const op of ops) {
    for (const id of [op.sourceTypeId, ...(op.layers ?? []).map(layer => layer.materialId)])
      if (nativeId(id)) existingIds.add(id);
  }
  if (Object.keys(receipt.references ?? {}).length !== facade.aliases.size)
    throw new Error('Facade receipt aliases do not match the reviewed plan.');
  const resolvedIds = new Set();
  for (const key of facade.aliases.keys()) {
    const id = receipt.references?.[key];
    if (!nativeId(id) || !receipt.createdElementIds.includes(id) || !change.observedAddedElementIds.includes(id) ||
        change.observedDeletedElementIds.includes(id) || resolvedIds.has(id) || existingIds.has(id))
      throw new Error('The facade receipt lacks a distinct created ID for ' + key + '.');
    refs.set(key, id);
    resolvedIds.add(id);
  }

  const resolve = value => refs.get(value.slice(1));
  const materialVerification = receipt.materialCreationVerification;
  for (const [index, op] of ops.entries()) {
    const item = evidence.get(index + 1);
    if (op.operationType === 'create_material') {
      const id = refs.get(op.id);
      const verified = Array.isArray(materialVerification?.elements) &&
        materialVerification.elements.find(element => element.elementId === id);
      if (item?.elementId !== id || materialVerification?.phase !== 'after-transaction-commit' ||
          verified?.nativeGraphicsReadbackVerified !== true || verified?.appearanceAssetContentsVerified !== true)
        throw new Error('Final native creation and appearance evidence is missing for ' + op.id + '.');
    }
    if (op.operationType === 'set_compound_layers' && (item?.typeId !== resolve(op.typeId) ||
        item.nativeCompoundStructureVerified !== true || item.layerCount !== 3 ||
        item.exteriorShellLayers !== 2 || item.interiorShellLayers !== 0 || item.structuralMaterialIndex !== 2))
      throw new Error('Native exterior compound-layer evidence does not match the reviewed plan.');
  }
  return refs;
}

export function collectSyntheticIdsFromManifest(manifest) {
  const binding = manifest.catalogBinding;
  const syntheticLevelMap = new Map();
  for (const level of binding?.boundLevels ?? []) {
    if (level.isSyntheticLevelId !== true) continue;
    const { levelId, floorKey, elevationMm, name } = level;
    if (!nativeId(levelId) || !Number.isFinite(elevationMm) || syntheticLevelMap.has(levelId)) {
      throw new Error('Invalid or duplicate synthetic level binding.');
    }
    syntheticLevelMap.set(levelId, { floorKey, elevationMm, name });
  }
  return { syntheticLevelMap, isDryRunSyntheticCatalog: binding?.catalogMode === 'dry_run_synthetic' };
}

export function remapBatchOperations(operations, levelIdMap, {
  syntheticLevelIds = new Set(), isDryRunSyntheticCatalog = false, liveCatalogIds = new Set()
} = {}) {
  const cloned = structuredClone(operations);
  const unmapped = new Set();
  let remappedCount = 0;

  function visit(node) {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (nativeId(value) && levelFields.has(key)) {
        if (levelIdMap.has(value)) {
          node[key] = levelIdMap.get(value);
          remappedCount++;
        } else if (syntheticLevelIds.has(value)) {
          unmapped.add(value);
        }
      } else if (isDryRunSyntheticCatalog && /(?:type|symbol)Ids?$/i.test(key)) {
        for (const id of Array.isArray(value) ? value : [value]) {
          if (nativeId(id) && id >= 900000 && !liveCatalogIds.has(id)) unmapped.add(id);
        }
      }
      visit(value);
    }
  }

  visit(cloned);
  return { operations: cloned, remappedCount, unmappedSyntheticIds: [...unmapped] };
}

function matchLevel(levels, binding) {
  const nearby = levels.filter(level => nativeId(level.id) && closeElevation(level.elevationMm, binding.elevationMm));
  const sameName = nearby.filter(level => level.name === binding.name);
  if (sameName.length === 1) return sameName[0].id;
  if (nearby.length === 1) return nearby[0].id;
}

// Supply manifest bindings separately because native create_level operations carry no placeholder ID.
export function extractCreatedLevelIds(batchOperations, confirmResult, liveLevels = [], syntheticLevelMap = new Map()) {
  const mapped = new Map();
  for (const op of batchOperations) {
    if (op.operationType !== 'create_level') continue;
    const candidates = [...syntheticLevelMap].filter(([, level]) => closeElevation(level.elevationMm, op.elevationMm));
    const named = candidates.filter(([, level]) => level.name === op.name);
    const matches = named.length ? named : candidates;
    if (matches.length !== 1) continue;
    const [syntheticId] = matches[0];
    const reference = op.id && Object.hasOwn(confirmResult.references ?? {}, op.id) && confirmResult.references[op.id];
    const record = confirmResult.createdElements?.find(element =>
      (op.id && element.operationId === op.id) || (element.name === op.name && closeElevation(element.elevationMm, op.elevationMm))
    );
    const native = [reference, record?.levelId, record?.elementId, record?.id, matchLevel(liveLevels, op)].find(nativeId);
    if (nativeId(native)) mapped.set(syntheticId, native);
  }
  return mapped;
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  const windows = process.platform === 'win32' || [a, b].some(value => /^(?:[a-z]:[\\/]|[\\]{2})/i.test(value));
  const semantics = windows ? path.win32 : path.posix;
  if (![a, b].every(value => semantics.isAbsolute(value))) return false;
  const normalize = value => windows ? semantics.normalize(value).toLowerCase() : semantics.normalize(value);
  return normalize(a) === normalize(b);
}

async function readArtifacts(dir) {
  const hash = createHash('sha256');
  async function read(file) {
    const source = await fs.readFile(file, 'utf8');
    hash.update(JSON.stringify([path.relative(dir, file), source]));
    return JSON.parse(source);
  }
  const manifest = await read(path.join(dir, 'manifest.json'));
  const stages = manifest.executionPlan?.stages;
  if (!Array.isArray(stages) || !stages.length || manifest.executionPlan.summary?.allValid === false) {
    throw new Error('A validated execution plan is required.');
  }
  const binding = manifest.catalogBinding;
  if (!['dry_run_synthetic', 'live_revit_catalog'].includes(binding?.catalogMode) ||
      !Array.isArray(binding.boundLevels) ||
      (binding.boundLevelCount ?? binding.boundLevels.length) !== binding.boundLevels.length) {
    throw new Error('Regenerate the build artifacts to include all level bindings.');
  }
  const batches = [];
  const batchIds = new Set();
  const stageKeys = new Set();
  for (const stage of stages) {
    if (!stage.stageKey || stageKeys.has(stage.stageKey) || !Array.isArray(stage.batches) ||
        stage.allBatchesValid === false || (stage.batchCount ?? stage.batches.length) !== stage.batches.length) {
      throw new Error('Invalid stage metadata.');
    }
    stageKeys.add(stage.stageKey);
    const order = batch => batch.batchIndex ?? Number(batch.batchId?.match(/_batch_(\d+)(?:_|$)/)?.[1]);
    const ordered = [...stage.batches].sort((a, b) => order(a) - order(b) ||
      String(a.batchId).localeCompare(String(b.batchId), 'en', { numeric: true }));
    for (const meta of ordered) {
      const { batchId } = meta;
      if (typeof batchId !== 'string' || !/^[a-z0-9_-]+$/i.test(batchId) || batchIds.has(batchId)) {
        throw new Error('Invalid or duplicate batch ID.');
      }
      const batch = await read(path.join(dir, 'stages', batchId + '.json'));
      if (batch.batchId !== batchId || batch.stageKey !== stage.stageKey || batch.valid === false || meta.valid === false ||
          (batch.operationCount ?? meta.operationCount ?? batch.operations?.length) !== batch.operations?.length) {
        throw new Error('Batch does not match the validated manifest: ' + batchId);
      }
      batches.push(batch);
      batchIds.add(batchId);
    }
  }
  return { manifest, batches, stageKeys, digest: hash.digest('hex') };
}

async function atomicWrite(file, content) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const handle = await fs.open(temporary, 'wx');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function readCheckpoint(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function reportFor(result, hasCommits) {
  return [
    '# CAD staged execution', '',
    '**' + result.status + '** (' + result.mode + ')', '',
    ...(hasCommits ? ['**Save manually in Revit with Ctrl + S after reviewing the model.**', ''] : []),
    'Document revision: ' + (result.initialRevision ?? 'unknown') + ' → ' + (result.finalRevision ?? 'unknown'),
    'Batches: ' + result.batchesSucceeded + ' succeeded, ' + result.batchesSkipped +
      ' skipped, ' + result.batchesFailed + ' failed, ' +
      (result.batchesTotal - result.batches.length) + ' unattempted.',
    ...(result.error ? ['', result.error] : []),
    '', '## Batches', '',
    ...result.batches.map(batch => '- ' + batch.batchId + ' — ' + batch.status +
      (batch.planId ? ' (' + batch.planId + ')' : '') + (batch.error ? ' — ' + batch.error : '')),
    '', '## Read-only audit', '',
    ...(result.auditSummary
      ? Object.entries(result.auditSummary).map(([key, count]) => '- ' + key + ': ' + (count ?? 'unavailable'))
      : [result.auditError ?? 'Not run.']), ''
  ].join('\n');
}

async function reconcileStructuralCopy({ invoke, doc, existing, original, sectionOps, sections, selected, sectionBindings }) {
  const reject = message => { throw new Error(message); };
  const matches = context => context?.active === true && context.document?.identity === doc.identity &&
    context.document.revision === doc.revision && samePath(doc.path, context.document.path) &&
    context.document.isModified === true && context.document.isReadOnly === false && context.document.isFamilyDocument === false;
  if (!matches({ active: true, document: doc }) || !original || original.status !== 'commit_unverified' ||
      original.stageKey !== '02_structure' || typeof original.planId !== 'string' || !original.planId ||
      existing.finalRevision !== original.expectedRevision || doc.revision !== original.expectedRevision + 1 ||
      sectionOps.size !== 2 || sections.size !== 2 || sectionBindings.size !== 2 ||
      selected.length !== 1 || selected[0].operations.length !== 2 ||
      Object.keys(existing.createdStructuralTypes ?? {}).length || Object.keys(existing.createdOpeningTypes ?? {}).length ||
      Object.keys(existing.remappedLevelIds ?? {}).length) reject('Recovery requires only the original unverified copy and exact two-placement batch.');
  const placements = selected[0].operations;
  const pair = placements.map(op => [op, sectionBindings.get(op.id)?.section]);
  if (new Set(placements.map(op => op.id)).size !== 2 ||
      pair.some(([op, section]) => !section || section.sourceTypeId !== op.symbolId ||
        (section.categoryId === -2001320 ? 'create_structural_beam' :
          section.categoryId === -2001330 ? 'create_structural_column' : null) !== op.operationType) ||
      new Set(pair.map(([, section]) => section.categoryId)).size !== 2) reject('Recovery must be exactly one bound beam and one bound column.');
  const plan = await invoke('revit.plan.get', { planId: original.planId });
  const receipt = plan?.receipt;
  if (plan?.planId !== original.planId || plan.documentIdentity !== doc.identity ||
      plan.documentRevision !== original.expectedRevision || plan.status !== 'committed' ||
      !isDeepStrictEqual(plan.operations, [...sectionOps.values()]) ||
      receipt?.planId !== original.planId || receipt.status !== 'committed' ||
      receipt.saved !== false || receipt.completedOperationCount !== 2 ||
      receipt.nativeChanges?.documentIdentity !== doc.identity ||
      receipt.nativeChanges.startRevision !== original.expectedRevision || receipt.nativeChanges.endRevision !== doc.revision ||
      !Array.isArray(receipt.changedElementIds) || receipt.changedElementIds.length ||
      !Array.isArray(receipt.createdElementIds) || receipt.createdElementIds.length !== 2 ||
      Object.keys(receipt.references ?? {}).length !== 2) reject('Original committed receipt does not exactly match the tracked copy.');
  const ids = new Map([...sections.keys()].map(key => [key, receipt.references[key]]));
  if (new Set(ids.values()).size !== 2 || [...ids].some(([key, id]) =>
      !nativeId(id) || !receipt.createdElementIds.includes(id) || [...sections.values()].some(s => s.sourceTypeId === id))) {
    reject('Receipt does not identify exactly two distinct new section symbols.');
  }
  const requestedIds = [...new Set([...ids.values(), ...[...sections.values()].map(s => s.sourceTypeId)])];
  const inspected = (await invoke('revit.inspect', { elementIds: requestedIds }))?.items;
  if (!Array.isArray(inspected) || inspected.length !== requestedIds.length) reject('Incomplete native source and copy read-back.');
  for (const [, section] of pair) {
    const id = ids.get(section.id);
    const copy = inspected.find(row => row.summary?.id === id);
    if (!verifyCadStructuralTypeCopy(section, id, copy)) reject('Copied type no longer passes exact read-back.');
    const source = inspected.find(row => row.summary?.id === section.sourceTypeId);
    const s = source?.summary;
    if (s?.className !== 'FamilySymbol' || s.categoryId !== section.categoryId || s.family !== section.family ||
        s.placement !== section.placement || section.dimensions.some(d =>
          (source.parameters ?? []).filter(p => p.id === d.id && p.name === d.name && p.storageType === 'Double' && p.readOnly === false).length !== 1)) {
      reject('Original section source no longer matches the reviewed type.');
    }
    const category = section.categoryId === -2001320 ? 'OST_StructuralFraming' : 'OST_StructuralColumns';
    const search = await invoke('revit.search', { category, family: section.family, type: section.name, types: false, limit: 1 });
    if (search?.documentIdentity !== doc.identity || !Array.isArray(search.items) || search.items.length || search.hasMore !== false) {
      reject('Could not prove the recovered type has no existing placement.');
    }
  }
  if (!matches(await invoke('revit.context.get', {}))) reject('Document changed during structural receipt reconciliation.');
  return ids;
}

export async function runStagedExecution({
  artifactDir, mode = 'dry-run-preview', allowDocumentPath, stagesFilter, resume = false,
  auditAfter = mode === 'execute', stopOnError = true, recoverStructuralCopy = false, modelingKickoffId, modelingScope, callRevitImpl
} = {}) {
  if (!artifactDir) throw new Error('artifactDir is required.');
  const modePin = modelingKickoffId !== undefined || modelingScope !== undefined;
  if (modePin && (typeof modelingKickoffId !== 'string' || !/^[a-f0-9]{32}$/.test(modelingKickoffId) ||
      typeof modelingScope !== 'string' || !modelingScope.trim() || modelingScope.length > 120))
    throw new Error('Supply the operator-approved modeling kickoff ID and matching scope together.');
  if (!['dry-run-preview', 'execute'].includes(mode)) throw new Error('Invalid execution mode.');
  const invoke = callRevitImpl ?? ((method, params) => callRevit(method, params, undefined, {
    ...(method==='revit.audit.run'?{preferredAuditScope:'architecture'}:{}),
    requiredFeatures: mode === 'execute' && ['revit.plan.create', 'revit.plan.confirm'].includes(method)
      ? ['plan-confirm-document-path-pin'] : []
  }));
  const dir = await fs.realpath(artifactDir);
  const checkpointPath = path.join(dir, 'execution-checkpoint.json');
  const reportPath = path.join(dir, 'execution-report.md');
  const result = {
    status: 'completed', mode, documentIdentity: null, initialRevision: null, finalRevision: null,
    batchesTotal: 0, batchesSucceeded: 0, batchesSkipped: 0, batchesFailed: 0,
    remappedLevelIds: {}, auditSummary: null, checkpointPath, reportPath, batches: []
  };
  const block = (status, error) => Object.assign(result, { status, error });
  const lockPath = checkpointPath + '.lock';
  let lock;
  try {
    lock = await fs.open(lockPath, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') return block('blocked_execution_lock', 'An execution lock already exists for these artifacts.');
    throw error;
  }

  try {
    const { manifest, batches, stageKeys, digest } = await readArtifacts(dir);
    if (stagesFilter?.some(stage => !stageKeys.has(stage))) throw new Error('Unknown stage in stages filter.');
    const selected = batches.filter(batch => !stagesFilter || stagesFilter.includes(batch.stageKey));
    if (stageKeys.has('00_families') && selected.some(batch => batch.stageKey !== '00_families')) {
      throw new Error('Run 00_families separately, then rebuild the live catalog and CAD plan before executing other stages.');
    }
    const { bindings: openingBindings, placements: openingPlacements } = readOpeningBindings(manifest, batches);
    const selectedIds = new Set(selected.flatMap(batch => batch.operations.map(op => op.id)));
    if (mode === 'execute' && (manifest.unresolvedStructuralPlacements ?? []).some(id => selectedIds.has(id))) {
      return block('blocked_structural_source', 'An exact concrete section source or dimensions were not verified; refusing default symbols.');
    }
    const sectionBatchId = '02_structure_batch_00_struct_types';
    const sectionOps = new Map((batches.find(batch => batch.batchId === sectionBatchId)?.operations ?? []).map(op => [op.id, op]));
    const sectionBindings = new Map();
    const sections = new Map();
    for (const row of manifest.structuralBindings ?? []) {
      const op = sectionOps.get(row.section?.id);
      if (!row.placementId || sectionBindings.has(row.placementId) || op?.operationType !== 'duplicate_type' ||
          op.sourceTypeId !== row.section.sourceTypeId || op.name !== row.section.name || row.section.dimensions?.length !== 2 ||
          row.section.dimensions.some(d => op.parameters?.[d.name]?.value !== d.mm || op.parameters?.[d.name]?.unit !== 'mm')) {
        return block('blocked_invalid_structural_binding', 'Structural section does not bind a unique reviewed copy and placement.');
      }
      sectionBindings.set(row.placementId, row);
      sections.set(row.section.id, row.section);
    }
    const facade = readFacadeMaterials(manifest, batches);
    result.batchesTotal = selected.length;
    const { syntheticLevelMap, isDryRunSyntheticCatalog } = collectSyntheticIdsFromManifest(manifest);
    const ctx = await invoke('revit.context.get', {});
    if (ctx?.modelingPolicy?.requiresKickoffConfirmation === true && !modePin)
      return block('blocked_modeling_kickoff', 'Read Revit context and obtain the operator’s kickoff before previewing batches.');
    const doc = ctx?.document;
    if (ctx?.active !== true || typeof doc?.identity !== 'string' || !doc.identity ||
        !Number.isSafeInteger(doc.revision) || doc.revision < 0) {
      return block('blocked_document_context', 'A live document identity and revision are required.');
    }
    const identity = doc.identity;
    let revision = doc.revision;
    Object.assign(result, { documentIdentity: identity, initialRevision: revision, finalRevision: revision });
    if ((mode === 'execute' || recoverStructuralCopy) && !samePath(allowDocumentPath, doc.path)) {
      return block('blocked_document_mismatch', 'The active document path must match --allow-document.');
    }
    if (manifest.catalogBinding?.documentIdentity && manifest.catalogBinding.documentIdentity !== identity) {
      return block('blocked_catalog_document_mismatch', 'The native catalog belongs to another Revit document session.');
    }
    const existing = await readCheckpoint(checkpointPath);
    if (resume && existing?.documentIdentity !== undefined && existing.documentIdentity !== identity) {
      return block('blocked_resume_identity_mismatch', 'The checkpoint belongs to another Revit document session.');
    }
    const sameMode = existing?.mode === mode;
    const recoverPreview = recoverStructuralCopy && mode === 'dry-run-preview';
    const preserve = resume && (sameMode || (recoverPreview && existing?.mode === 'execute'));
    if (existing?.mode === 'execute' && !preserve) {
      return block('blocked_existing_execution', 'Use --execute --resume with the existing execution checkpoint.');
    }
    if (preserve && (existing.version !== 1 || existing.artifactDigest !== digest || (!recoverStructuralCopy && existing.finalRevision !== revision))) {
      return block('blocked_resume_state_mismatch', 'The artifacts or document revision differ from the checkpoint.');
    }
    if (facade && (facade.binding.documentIdentity !== identity ||
        (!preserve && facade.binding.expectedRevision !== revision))) {
      return block('blocked_facade_catalog_pin', 'The reviewed facade catalog does not match this document session and revision.');
    }
    const records = new Map((preserve ? existing.batches : []).map(batch => [batch.batchId, batch]));
    let recoveredIds;
    if (recoverStructuralCopy) {
      if (!preserve || existing.mode !== 'execute' || records.size !== 1 || existing.batches.length !== 1 ||
          stagesFilter?.length !== 1 || manifest.catalogBinding?.documentIdentity !== identity) {
        return block('blocked_structural_recovery', 'Explicit recovery requires a pinned execution checkpoint and one placement stage.');
      }
      const original = records.get(sectionBatchId);
      try {
        recoveredIds = await reconcileStructuralCopy({ invoke, doc, existing, original, sectionOps, sections, selected, sectionBindings });
      } catch (error) {
        return block('blocked_structural_recovery', error.message);
      }
      records.set(sectionBatchId, { ...original, status: 'committed', recoveredFrom: 'commit_unverified', recoveredAtRevision: revision });
    }
    if ([...records.values()].some(batch => batch.status === 'confirm_pending' || batch.status === 'commit_unverified')) {
      return block('blocked_unresolved_confirm', 'Inspect the original plan ID in the checkpoint before resuming.');
    }
    const levelIdMap = new Map(Object.entries(preserve ? existing.remappedLevelIds ?? {} : {}).map(([id, native]) => [Number(id), native]));
    const structuralTypeIds = recoveredIds ?? new Map(Object.entries(preserve ? existing.createdStructuralTypes ?? {} : {}));
    for (const [opId, id] of structuralTypeIds) {
      if (!sections.has(opId) || !nativeId(id) || records.get(sectionBatchId)?.status !== 'committed') {
        return block('blocked_resume_state_mismatch', 'The checkpoint contains an unverified structural type binding.');
      }
    }
    let facadeRefs = new Map();
    const priorFacade = facade?.batch && records.get(facade.batch.batchId);
    if (priorFacade?.status === 'committed') {
      try {
        if (typeof priorFacade.planId !== 'string' || !priorFacade.planId ||
            !Number.isSafeInteger(priorFacade.committedRevision) || priorFacade.committedRevision > revision)
          throw new Error('The original facade plan cannot be verified.');
        const plan = await invoke('revit.plan.get', {planId:priorFacade.planId});
        if (plan?.planId !== priorFacade.planId || plan.status !== 'committed' || plan.documentIdentity !== identity ||
            plan.documentRevision !== priorFacade.expectedRevision || !isDeepStrictEqual(plan.operations, facade.batch.operations))
          throw new Error('The original facade plan cannot be verified.');
        facadeRefs = auditFacadeReceipt(facade, plan.receipt, identity, priorFacade.planId,
          priorFacade.expectedRevision, priorFacade.committedRevision);
        if (!isDeepStrictEqual(Object.fromEntries(facadeRefs), existing.facadeReferences))
          throw new Error('The checkpoint facade IDs differ from the original native receipt.');
      } catch (error) {
        return block('blocked_resume_facade_evidence', error.message);
      }
    } else if (preserve && Object.keys(existing.facadeReferences ?? {}).length) {
      return block('blocked_resume_facade_evidence', 'Facade IDs require an audited committed facade batch.');
    }
    const openingTypeIdMap = new Map(Object.entries(preserve ? existing.createdOpeningTypes ?? {} : {}));
    for (const [opId, id] of openingTypeIdMap) {
      const binding = openingBindings.get(opId);
      if (!binding || !nativeId(id) || id === binding.sourceTypeId || records.get(binding.batchId)?.status !== 'committed') {
        return block('blocked_resume_state_mismatch', 'The checkpoint contains an unverified opening type binding.');
      }
    }
    const symbolCategories = new Map((ctx.familyTypes ?? []).map(row => [row.id, normalizeOpeningCategory(row.category)]));
    for (const rows of openingPlacements.values()) {
      for (const binding of rows) {
        if (!symbolCategories.get(binding.sourceTypeId)) symbolCategories.set(binding.sourceTypeId, binding.category);
      }
    }
    for (const [id, binding] of syntheticLevelMap) {
      const liveId = matchLevel(ctx.levels ?? [], binding);
      if (!levelIdMap.has(id) && nativeId(liveId)) levelIdMap.set(id, liveId);
    }

    const persist = async () => {
      result.remappedLevelIds = Object.fromEntries(levelIdMap);
      result.createdOpeningTypes = Object.fromEntries(openingTypeIdMap);
      if (facade) {
        result.facadeReferences = Object.fromEntries(facadeRefs);
        result.louverMaterialId = facade.binding.louverMaterialRef;
      }
      if (recoverPreview) return;
      await atomicWrite(checkpointPath, JSON.stringify({
        version: 1, mode, documentIdentity: identity, artifactDigest: digest,
        finalRevision: revision, remappedLevelIds: result.remappedLevelIds,
        createdOpeningTypes: result.createdOpeningTypes, createdStructuralTypes: Object.fromEntries(structuralTypeIds), batches: [...records.values()],
        ...(facade && {facadeReferences: result.facadeReferences})
      }, null, 2) + '\n');
    };
    const pinned = context => context?.active === true && context.document?.identity === identity &&
      context.document.revision === revision && ((mode !== 'execute' && !recoverStructuralCopy) || samePath(allowDocumentPath, context.document.path));
    let fatal = false;

    for (const batch of selected) {
      const { batchId, stageKey } = batch;
      const prior = records.get(batchId);
      if (prior?.status === (mode === 'execute' ? 'committed' : 'preview_passed')) {
        result.batches.push({ ...prior, skipped: true });
        result.batchesSkipped++;
        continue;
      }

      const start = Date.now();
      const row = { batchId, stageKey, expectedRevision: revision };
      let needsCancel = false;
      let confirmationSent = false;
      try {
        if (mode === 'execute' && stageKey === '02_structure' && batchId.startsWith('02_structure_batch_00_foundations') &&
            !Number.isFinite(manifest.foundationInventory?.explicitElevationMm)) {
          row.status = 'blocked_unresolved_foundation_spec';
          throw new Error('Confirm an explicit foundation elevation and rebuild the foundation artifacts before execution.');
        }
        const { operations, remappedCount, unmappedSyntheticIds } = remapBatchOperations(batch.operations, levelIdMap, {
          syntheticLevelIds: new Set(syntheticLevelMap.keys()), isDryRunSyntheticCatalog
        });
        row.remappedCount = remappedCount;
        row.status = 'blocked_unmapped_synthetic_ids';
        if (unmappedSyntheticIds.length) {
          row.unmappedSyntheticIds = unmappedSyntheticIds;
          throw new Error('Unmapped synthetic IDs: ' + unmappedSyntheticIds.join(', '));
        }
        if (facade && stageKey === '03_architecture' && batch !== facade.batch) {
          row.status = 'blocked_unresolved_facade_type';
          for (const op of operations) {
            if (op.operationType !== 'create_wall' || typeof op.wallTypeId !== 'string' ||
                !op.wallTypeId.startsWith('@facade_wall_')) continue;
            const id = facade.typeRefs.has(op.wallTypeId) && facadeRefs.get(op.wallTypeId.slice(1));
            if (!nativeId(id))
              throw new Error('An exterior wall requires its audited, committed facade type ID before preview.');
            op.wallTypeId = id;
            row.remappedCount++;
          }
        }
        if (stageKey === '03_architecture' && openingPlacements.size) {
          row.status = 'blocked_unresolved_opening_type';
          for (const op of operations) {
            if (op.operationType !== 'create_family_instance') continue;
            const category = normalizeOpeningCategory(op.category) ?? symbolCategories.get(op.symbolId);
            const candidates = (openingPlacements.get(normalizeOpeningCode(op.symbolCode ?? op.mark)) ?? [])
              .filter(binding => !category || category === binding.category);
            const binding = candidates.find(row => row.sourceTypeId === op.symbolId) ??
              (candidates.length === 1 ? candidates[0] : null);
            if (!binding && op.symbolCode) throw new Error('Could not match the opening type code ' + op.symbolCode + '.');
            if (!binding) continue;
            const id = binding.symbolId ?? openingTypeIdMap.get(binding.opId);
            if (!nativeId(id)) throw new Error('Missing committed opening type ID for ' + binding.code + '.');
            if (id !== op.symbolId) row.remappedCount++;
            op.symbolId = id;
            delete op.symbolCode;
          }
        }
        const matchedStructural = [];
        if (sectionBindings.size) {
          for (let index = 0; index < operations.length; index++) {
            const binding = sectionBindings.get(operations[index].id);
            if (binding) matchedStructural.push({ index, operation: operations[index], binding });
          }
        }
        if (matchedStructural.length) {
          if (!pinned(await invoke('revit.context.get', {}))) throw new Error('Document changed before structural type read-back.');
          const seenIds = new Set();
          const uniqueIds = [];
          for (const entry of matchedStructural) {
            const committedId = structuralTypeIds.get(entry.binding.section.id);
            if (!nativeId(committedId)) throw new Error('Apply the standalone structural copy batch before previewing placement; no default fallback.');
            entry.committedId = committedId;
            if (!seenIds.has(committedId)) {
              seenIds.add(committedId);
              uniqueIds.push(committedId);
            }
          }
          const inspectedById = new Map();
          for (let start = 0; start < uniqueIds.length; start += 100) {
            const chunk = uniqueIds.slice(start, start + 100);
            const chunkIds = new Set(chunk);
            const inspected = await invoke('revit.inspect', { elementIds: chunk });
            if (!pinned(await invoke('revit.context.get', {}))) throw new Error('Document changed during structural type read-back.');
            if (Array.isArray(inspected?.items)) {
              for (const item of inspected.items) {
                const id = item?.summary?.id;
                if (id == null) continue;
                if (inspectedById.has(id)) {
                  throw new Error('Duplicate structural type read-back entry for element ID ' + id + '.');
                }
                inspectedById.set(id, chunkIds.has(id) && item.exists !== false ? item : undefined);
              }
            }
          }
          for (const { index, operation, binding, committedId } of matchedStructural) {
            operations[index] = rebindCadStructuralPlacement(operation, { ...binding, committedId, inspected: inspectedById.get(committedId) });
          }
        }
        row.status = 'failed_validation';
        validateOperations(operations);

        row.status = 'failed_preview';
        const preview = await invoke('revit.plan.create', {
          summary: batch.summary ?? batchId, documentIdentity: identity, expectedRevision: revision, operations,
          ...(modePin ? {modelingKickoffId, modelingScope} : {})
        });
        if (typeof preview?.planId === 'string' && preview.planId.trim()) {
          row.planId = preview.planId;
          needsCancel = true;
        }
        row.warnings = preview?.warnings ?? [];
        if (!needsCancel || preview.ok === false || preview.success === false || preview.valid === false ||
            preview.error || preview.errors?.length || preview.previewErrors?.length ||
            (preview.status !== undefined && preview.status !== 'pending') ||
            (preview.documentIdentity !== undefined && preview.documentIdentity !== identity) ||
            (preview.documentRevision !== undefined && preview.documentRevision !== revision)) {
          throw new Error('Revit did not return a clean, pinned preview.');
        }
        if (mode === 'dry-run-preview') {
          row.status = 'preview_passed';
        } else {
          row.status = 'blocked_document_changed';
          if (!pinned(await invoke('revit.context.get', {}))) {
            fatal = true;
            throw new Error('The document identity, revision or allowed path changed before confirmation.');
          }
          row.status = 'confirm_pending';
          records.set(batchId, row);
          await persist();
          confirmationSent = true;
          needsCancel = false;
          const receipt = await invoke('revit.plan.confirm', { planId: row.planId, allowDocumentPath });
          if (receipt?.status !== 'committed' || (receipt.planId !== undefined && receipt.planId !== row.planId)) {
            throw new Error('Confirmation did not return a committed receipt. Inspect the original plan.');
          }
          row.status = 'commit_unverified';
          await persist();
          const after = await invoke('revit.context.get', {});
          const next = after?.document;
          const evidence = receipt.nativeChanges;
          if (after?.active !== true || next?.identity !== identity || !samePath(allowDocumentPath, next.path) ||
              !Number.isSafeInteger(next.revision) || next.revision < revision ||
              (evidence && (evidence.documentIdentity !== identity || evidence.startRevision !== revision ||
                evidence.endRevision !== next.revision))) {
            throw new Error('Commit read-back could not verify the pinned document and revision.');
          }
          if (batch === facade?.batch) {
            facadeRefs = auditFacadeReceipt(facade, receipt, identity, row.planId, revision, next.revision);
            row.committedRevision = next.revision;
          }
          if (stageKey === '01_datums') {
            for (const [id, native] of extractCreatedLevelIds(operations, receipt, after.levels ?? [], syntheticLevelMap)) {
              levelIdMap.set(id, native);
            }
          }
          if (batchId === sectionBatchId) {
            const wanted = operations.map(op => [op.id, receipt.references?.[op.id] ?? receipt.createdElements?.find(row => row.operationId === op.id)?.createdElementId]);
            if (wanted.some(([id, idValue]) => !sections.has(id) || !nativeId(idValue)) ||
                new Set(wanted.map(([, idValue]) => idValue)).size !== wanted.length) {
              throw new Error('The structural copy receipt did not uniquely identify the created types.');
            }
            for (let start = 0; start < wanted.length; start += 100) {
              const chunk = wanted.slice(start, start + 100);
              const report = await invoke('revit.inspect', { elementIds: chunk.map(([, idValue]) => idValue) });
              const current = (await invoke('revit.context.get', {}))?.document;
              if (current?.identity !== identity || current.revision !== next.revision || !samePath(allowDocumentPath, current.path)) {
                throw new Error('Document changed during the structural copy receipt verification.');
              }
              for (const [opId, idValue] of chunk) {
                const inspected = report?.items?.find(item => item?.summary?.id === idValue);
                if (!verifyCadStructuralTypeCopy(sections.get(opId), idValue, inspected)) {
                  throw new Error('Structural copy failed exact native section read-back.');
                }
                structuralTypeIds.set(opId, idValue);
              }
            }
          }
          revision = next.revision;
          result.finalRevision = revision;
          for (const [opId, id] of createdOpeningIds(operations, receipt, openingBindings)) openingTypeIdMap.set(opId, id);
          row.status = 'committed';
        }
      } catch (error) {
        row.error = error.message;
        if (confirmationSent) fatal = true;
        if (row.status === 'confirm_pending' && !confirmationSent) fatal = true;
      } finally {
        if (needsCancel) {
          try {
            const cancelled = await invoke('revit.plan.cancel', { planId: row.planId });
            if (cancelled?.status !== 'cancelled' || cancelled.success === false || cancelled.ok === false || cancelled.error) {
              throw new Error('Revit did not cancel the preview.');
            }
          } catch (error) {
            row.status = 'failed_preview_cancel';
            row.error = error.message;
            fatal = true;
          }
        }
      }

      row.elapsedMs = Date.now() - start;
      records.set(batchId, row);
      result.batches.push(row);
      if (row.status === 'committed' || row.status === 'preview_passed') {
        result.batchesSucceeded++;
      } else {
        result.batchesFailed++;
        if (result.batchesFailed === 1 || fatal) result.status = row.status;
      }
      await persist();
      if (fatal || (row.error && stopOnError)) break;
    }

    if (auditAfter && !fatal && (result.batchesFailed === 0 || [...records.values()].some(row => row.status === 'committed'))) {
      try {
        const audit = await invoke('revit.audit.run', { documentIdentity: identity, expectedRevision: revision });
        if (!audit || audit.error || audit.ok === false || audit.success === false ||
            (audit.documentIdentity !== undefined && audit.documentIdentity !== identity) ||
            (audit.documentRevision !== undefined && audit.documentRevision !== revision)) {
          throw new Error('The audit did not return a valid snapshot for the pinned document revision.');
        }
        result.auditSummary = Object.fromEntries(auditFields.map(key =>
          [key, audit.architectureGeometryAudit?.[key] ?? audit[key] ?? null]));
      } catch (error) {
        result.auditError = error.message;
        if (result.status === 'completed') result.status = 'failed_audit';
      }
    }
    await persist();
    const hasCommits = [...records.values()].some(row => ['committed', 'commit_unverified'].includes(row.status));
    if (!recoverPreview) await atomicWrite(reportPath, reportFor(result, hasCommits));
    return result;
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

/** Rebind one placement only after the reviewed section has a verified native copy. */
export function rebindCadStructuralPlacement(operation, { placementId, section, committedId, inspected }) {
  const target = section?.categoryId === -2001320 ? 'create_structural_beam' :
    section?.categoryId === -2001330 ? 'create_structural_column' : null;
  if (!target || operation?.operationType !== target || !placementId || operation.id !== placementId ||
      operation.symbolId !== section.sourceTypeId) {
    throw new Error('Structural placement differs from the reviewed section binding.');
  }
  const symbolId = verifyCadStructuralTypeCopy(section, committedId, inspected);
  if (!symbolId) throw new Error('Missing verified structural section type; refusing source-type fallback.');
  return { ...operation, symbolId };
}
