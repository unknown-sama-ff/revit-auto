
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { validateOperations } from './workflows.mjs';

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const key = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u).refine(s => s.trim() === s);
const name = z.string().min(1).max(120)
  .refine(s => s.trim() === s && !/[{}\[\]|;<>?\u0060~\u0000-\u001f\u007f-\u009f]/u.test(s));
const channel = z.number().int().min(0).max(255);
const color = z.strictObject({ red: channel, green: channel, blue: channel });
const transparency = z.number().int().min(0).max(100);
const widthMm = z.number().positive().max(5000);
const layerMaterial = z.strictObject({ materialId: id, widthMm });
const materialSpec = z.strictObject({ name, materialClass: name, color, transparency });
const target = z.enum(['Model', 'Drafting']);
const patternSpec = z.strictObject({
  name, target, gridSpacingMm: z.number().min(0.5).max(5000), angleDegrees: z.number().min(-360).max(360)
});
const recipe = z.strictObject({
  key,
  material: materialSpec,
  pattern: z.union([z.strictObject({ id, target }), patternSpec]).optional(),
  exterior: z.strictObject({ typeName: name, baseTypeId: id, finishWidthMm: widthMm,
    insulation: layerMaterial, structure: layerMaterial }).optional()
});
const layer = layerMaterial.extend({ function: z.enum(['Finish1','ThermalAir','Structure']), isCore: z.boolean() });
const catalogSchema = z.strictObject({
  documentIdentity: z.string().min(1).max(200).refine(s => s.trim() === s),
  documentRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  complete: z.literal(true),
  materials: z.array(z.object({ id, name: z.string().min(1), materialClass: z.string().optional(),
    color: color.optional(), transparency: transparency.optional(), surfaceForegroundPatternId: id.nullable().optional(), surfacePatternColor: color.nullish(),
    appearance: z.strictObject({ color, transparency }).nullish() })),
  fillPatterns: z.array(z.object({ id, name: z.string().min(1), target,
    singleGrid: z.boolean().optional(), gridSpacingMm: z.number().finite().nullish(), angleDegrees: z.number().finite().nullish() })),
  wallTypes: z.array(z.object({ id, name: z.string().min(1), kind: z.string(), simpleCompound: z.boolean().optional(),
    layers: z.array(layer).max(20).nullish(), structuralMaterialIndex: z.number().int().optional() }))
});
const wallRouteFields = { floorKey: z.string().min(1).max(40), operationId: z.string().min(1).max(80), sourceWallTypeId: id };
export const facadeMaterialStageOptions = z.strictObject({
  finishes: z.array(recipe).min(1).max(64),
  catalog: catalogSchema.optional(),
  interiorWallTypeId: id.optional(),
  louverFinishKey: key.optional(),
  wallRoutes: z.array(z.discriminatedUnion('role', [
    z.strictObject({...wallRouteFields, role: z.literal('exterior'), finishKey: key, flip: z.boolean()}),
    z.strictObject({...wallRouteFields, role: z.literal('interior')})
  ])).max(1000).optional()
});

export const facadeMaterialsBatchId = '03_architecture_batch_00_materials';

const inputSchema = z.strictObject({
  semanticReport: z.object({
    facadeMaterials: z.object({ materials: z.array(z.object({ key })).max(128) }).optional(),
    openings: z.object({ louverTypeCount: z.number().int().nonnegative() }).optional()
  }),
  finishes: z.array(recipe).max(64),
  catalog: catalogSchema,
  interiorWallTypeId: id.optional(),
  louverFinishKey: key.optional()
});

function reject(message) {
  throw Object.assign(new Error(message), { code: 'invalid_facade_material_stage' });
}

export async function readLiveFacadeCatalog(options, {identity, revision}, callRevitImpl) {
  const {finishes, interiorWallTypeId, wallRoutes = []} = facadeMaterialStageOptions.parse(options);
  const select = rows => [...new Set(rows.filter(value => value !== undefined))].sort();
  const exteriors = finishes.flatMap(row => row.exterior ? [row.exterior] : []);
  const patterns = finishes.flatMap(row => row.pattern ? [row.pattern] : []);
  const selectors = {
    materialNames: select(finishes.map(row => row.material.name)),
    materialIds: select(exteriors.flatMap(row => [row.insulation.materialId, row.structure.materialId])),
    wallTypeNames: select(exteriors.map(row => row.typeName)),
    wallTypeIds: select([interiorWallTypeId, ...exteriors.map(row => row.baseTypeId), ...wallRoutes.map(row => row.sourceWallTypeId)]),
    patternNames: select(patterns.map(row => row.name)),
    patternIds: select(patterns.map(row => row.id))
  };
  if (Object.values(selectors).some(rows => rows.length > 256))
    reject('The facade catalog selectors exceed the native limit of 256 per field.');

  const raw = await callRevitImpl('revit.cad.facade_catalog', {documentIdentity:identity, expectedRevision:revision, ...selectors});
  const catalog = catalogSchema.parse(raw);
  if (catalog.documentIdentity !== identity || catalog.documentRevision !== revision)
    reject('The native facade evidence differs from the requested document session or revision.');
  if ([catalog.materials, catalog.fillPatterns, catalog.wallTypes].some(rows => rows.length > 256))
    reject('The native facade catalog exceeded its row limits.');
  return catalog;
}

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const nameKey = value => value.normalize('NFC').toUpperCase();
const patternKey = value => JSON.stringify([value.target, nameKey(value.name)]);
const sortFinish = (a, b) => compare(a.key, b.key);
const sameColor = (a, b) => a?.red === b.red && a?.green === b.green && a?.blue === b.blue;
const sameWidth = (a, b) => Math.abs(a - b) <= 0.000003;
const sameAngle = (a, b) => Math.abs(((a - b + 540) % 360 + 360) % 360 - 180) <= 0.000001;
const alias = (kind, value) => 'facade_' + kind + '_' + createHash('sha256').update(value).digest('hex').slice(0, 24);

function index(rows, getKey, label) {
  const result = new Map();
  for (const row of rows) {
    const k = getKey(row);
    if (result.has(k)) reject('Ambiguous ' + label + ': ' + k);
    result.set(k, row);
  }
  return result;
}

function matchesLayers(actual, expected) {
  return actual?.length === expected.length && actual.every((layer, i) => {
    const other = expected[i];
    return layer.function === other.function && layer.isCore === other.isCore &&
      layer.materialId === other.materialId && sameWidth(layer.widthMm, other.widthMm);
  });
}

/**
 * Compile one self-contained materials batch. The caller supplies an authoritative, pinned
 * catalog complete for the requested names and IDs. Reuse needs direct native evidence
 * for every managed setting. A simple compound type has no vertical regions or structural deck.
 */
export function buildFacadeMaterialStage(input) {
  const {semanticReport, finishes, catalog, interiorWallTypeId, louverFinishKey} = inputSchema.parse(input);
  const calloutKeys = new Set((semanticReport.facadeMaterials?.materials ?? []).map(row => row.key));
  const louverDetected = (semanticReport.openings?.louverTypeCount ?? 0) > 0;
  const recipes = index(finishes, row => row.key, 'finish key');
  index(finishes, row => nameKey(row.material.name), 'finish material name');
  index(finishes.filter(row=>row.exterior), row => nameKey(row.exterior.typeName), 'exterior type name');

  const materialIds = index(catalog.materials, row => row.id, 'material ID');
  const materials = index(catalog.materials, row => nameKey(row.name), 'material name');
  const patternIds = index(catalog.fillPatterns, row => row.id, 'fill pattern ID');
  const patterns = index(catalog.fillPatterns, patternKey, 'fill pattern name and target');
  const typeIds = index(catalog.wallTypes, row => row.id, 'wall type ID');
  const types = index(catalog.wallTypes, row => nameKey(row.name), 'wall type name');
  const operations = [];
  const finishBindings = [];

  if (interiorWallTypeId !== undefined && typeIds.get(interiorWallTypeId)?.kind !== 'Basic')
    reject('Interior wall reference must identify a reviewed basic wall type.');
  if (louverFinishKey !== undefined && (!louverDetected || recipes.get(louverFinishKey)?.pattern?.target !== 'Model'))
    reject('Louver binding requires CAD louver evidence and an explicit model fill pattern recipe.');

  function patternRef(spec) {
    if (!spec) return null;
    if ('id' in spec) {
      if (patternIds.get(spec.id)?.target !== spec.target)
        reject('Explicit fill pattern ID must match the reviewed pattern target.');
      return spec.id;
    }

    const existing = patterns.get(patternKey(spec));
    if (existing?.singleGrid !== true || !Number.isFinite(existing.gridSpacingMm) ||
        Math.abs(existing.gridSpacingMm - spec.gridSpacingMm) > 0.01 ||
        !sameAngle(existing.angleDegrees, spec.angleDegrees))
      reject('A patterned finish requires an existing fill pattern with matching grid evidence: ' + spec.name);
    return existing.id;
  }

  for (const finish of [...finishes].sort(sortFinish)) {
    if (!calloutKeys.has(finish.key) && finish.key !== louverFinishKey)
      reject('No matching CAD evidence for finish: ' + finish.key);

    const spec = finish.material;
    const fillPatternRef = patternRef(finish.pattern);
    const material = materials.get(nameKey(spec.name));
    let materialRef;
    if (material) {
      if (material.materialClass !== spec.materialClass || !sameColor(material.color, spec.color) ||
          material.transparency !== spec.transparency || !sameColor(material.appearance?.color, spec.color) ||
          material.appearance?.transparency !== spec.transparency ||
          (fillPatternRef !== null && (material.surfaceForegroundPatternId !== fillPatternRef || !sameColor(material.surfacePatternColor, spec.color))))
        reject('Existing material lacks matching graphics, appearance or pattern evidence: ' + spec.name);
      materialRef = material.id;
    } else {
      // Native create_material re-verifies its original material snapshot at commit,
      // including the foreground pattern and color, so a follow-up edit would roll back.
      if (fillPatternRef !== null)
        reject('A patterned finish requires an existing material with a verified pattern binding: ' + spec.name);
      const opId = alias('material', finish.key);
      materialRef = '@' + opId;
      operations.push({operationType:'create_material', id:opId, ...spec, syncAppearanceAsset:true});
    }

    let exteriorWallTypeRef = null;
    const wall = finish.exterior;
    if (wall) {
      const base = typeIds.get(wall.baseTypeId);
      const existing = types.get(nameKey(wall.typeName));
      if (base?.kind !== 'Basic' || base.simpleCompound !== true || nameKey(base.name) === nameKey(wall.typeName))
        reject('Exterior wall requires a separate reviewed basic type with a simple compound structure.');
      if (!materialIds.has(wall.insulation.materialId) || !materialIds.has(wall.structure.materialId))
        reject('Both insulation and structure must identify reviewed existing materials.');
      const layers = [
        {function:'Finish1', widthMm:wall.finishWidthMm, materialId:materialRef, isCore:false},
        {function:'ThermalAir', ...wall.insulation, isCore:false},
        {function:'Structure', ...wall.structure, isCore:true}
      ];
      if (existing) {
        if (existing.kind !== 'Basic' || existing.simpleCompound !== true || existing.id === interiorWallTypeId ||
            existing.structuralMaterialIndex !== 2 || !matchesLayers(existing.layers, layers))
          reject('Existing exterior wall type lacks matching layers or conflicts with the interior type: ' + wall.typeName);
        exteriorWallTypeRef = existing.id;
      } else {
        const opId = alias('wall', finish.key);
        exteriorWallTypeRef = '@' + opId;
        operations.push({operationType:'duplicate_type', id:opId, sourceTypeId:base.id, name:wall.typeName});
        operations.push({operationType:'set_compound_layers', typeId:exteriorWallTypeRef, layers});
      }
    }
    finishBindings.push({ key:finish.key, materialRef, fillPatternRef, exteriorWallTypeRef });
  }

  if (operations.length) validateOperations(operations);
  return {
    batchId: facadeMaterialsBatchId,
    documentIdentity: catalog.documentIdentity,
    expectedRevision: catalog.documentRevision,
    operations,
    finishBindings,
    interiorWallTypeId: interiorWallTypeId ?? null,
    louverDetected,
    louverMaterialRef: finishBindings.find(row => row.key === louverFinishKey)?.materialRef ?? null,
    unmappedFinishKeys: [...calloutKeys].filter(value => !recipes.has(value)).sort(compare)
  };
}

/**
 * Compile curtain wall unequal gridlines and panel replacements (doors/operable windows/louvers)
 * into validated R19 `edit_curtain_grid` operations.
 */
export function buildCurtainGridEditOperations(curtainEdits = []) {
  if (!Array.isArray(curtainEdits) || curtainEdits.length === 0) return [];
  const operations = curtainEdits.map((spec, idx) => ({
    operationType: 'edit_curtain_grid',
    id: spec.id ?? `curtain_grid_edit_${idx + 1}`,
    wallId: spec.wallId,
    ...(Array.isArray(spec.addGridLines) && spec.addGridLines.length ? { addGridLines: spec.addGridLines } : {}),
    ...(Array.isArray(spec.replacePanels) && spec.replacePanels.length ? { replacePanels: spec.replacePanels } : {})
  }));
  validateOperations(operations);
  return operations;
}

/**
 * Compile parapet copings, facade cornices, baseboards, and exterior reveals
 * into validated R19 `create_wall_sweep` operations.
 */
export function buildWallSweepOperations(sweepSpecs = []) {
  if (!Array.isArray(sweepSpecs) || sweepSpecs.length === 0) return [];
  const operations = sweepSpecs.map((spec, idx) => ({
    operationType: 'create_wall_sweep',
    id: spec.id ?? `wall_sweep_${idx + 1}`,
    ...(spec.wallId !== undefined ? { wallId: spec.wallId } : { wallIds: spec.wallIds }),
    sweepType: spec.sweepType ?? 'Sweep',
    orientation: spec.orientation ?? 'Horizontal',
    wallSide: spec.wallSide ?? 'Exterior',
    distanceMm: spec.distanceMm,
    ...(spec.fromTop !== undefined ? { fromTop: spec.fromTop } : {}),
    ...(spec.profileId !== undefined ? { profileId: spec.profileId } : {}),
    ...(spec.materialId !== undefined ? { materialId: spec.materialId } : {}),
    ...(spec.cutsWall !== undefined ? { cutsWall: spec.cutsWall } : {})
  }));
  validateOperations(operations);
  return operations;
}
