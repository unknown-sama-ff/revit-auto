import { validateOperations } from './workflows.mjs';

/**
 * Compile multi-story elevator/stair/MEP shafts into native R19 `create_shaft_opening` operations.
 */
export function buildShaftOpeningOperations(shaftSpecs = []) {
  if (!Array.isArray(shaftSpecs) || shaftSpecs.length === 0) return [];
  const operations = shaftSpecs.map((spec, idx) => ({
    operationType: 'create_shaft_opening',
    id: spec.id ?? `shaft_opening_${idx + 1}`,
    baseLevelId: spec.baseLevelId,
    topLevelId: spec.topLevelId,
    boundary: spec.boundary,
    ...(spec.baseOffsetMm !== undefined ? { baseOffsetMm: spec.baseOffsetMm } : {}),
    ...(spec.topOffsetMm !== undefined ? { topOffsetMm: spec.topOffsetMm } : {})
  }));
  validateOperations(operations);
  return operations;
}

/**
 * Compile outdoor roads, plazas, and landscape zones into R19 `create_toposolid_subdivision`
 * and optional `set_toposolid_stability` operations.
 */
export function buildToposolidSubdivisionOperations({
  toposolidId,
  subdivisions = [],
  stabilizeCutVoids = false
} = {}) {
  const operations = [];
  if (stabilizeCutVoids && toposolidId !== undefined) {
    operations.push({
      operationType: 'set_toposolid_stability',
      id: 'toposolid_stability_1',
      toposolidId,
      stable: true
    });
  }
  for (const [idx, sub] of (subdivisions ?? []).entries()) {
    operations.push({
      operationType: 'create_toposolid_subdivision',
      id: sub.id ?? `toposolid_sub_${idx + 1}`,
      toposolidId: sub.toposolidId ?? toposolidId,
      loops: sub.loops,
      ...(sub.subdivideOffsetMm !== undefined ? { subdivideOffsetMm: sub.subdivideOffsetMm } : {}),
      ...(sub.materialId !== undefined ? { materialId: sub.materialId } : {})
    });
  }
  if (operations.length) validateOperations(operations);
  return operations;
}

/**
 * Compile CAD incremental-diff provenance metadata operations (`bind_shared_parameter` +
 * `write_element_storage_metadata`) so built Revit elements carry `cad_source_uid` and `cad_hash`.
 */
export function buildCadTraceMetadataOperations({
  bindSharedParameters = false,
  categories = ['OST_Walls', 'OST_Floors', 'OST_Doors', 'OST_Windows', 'OST_StructuralColumns', 'OST_StructuralFraming'],
  elements = []
} = {}) {
  const operations = [];
  if (bindSharedParameters) {
    operations.push({
      operationType: 'bind_shared_parameter',
      id: 'bind_cad_source_uid',
      parameterName: 'CAD_Source_UID',
      groupName: 'RevitAutoCadTrace',
      parameterType: 'Text',
      categories,
      bindingType: 'Instance',
      parameterGroup: 'IdentityData'
    });
  }
  for (const [idx, item] of (elements ?? []).entries()) {
    operations.push({
      operationType: 'write_element_storage_metadata',
      id: item.id ?? `cad_trace_meta_${idx + 1}`,
      elementId: item.elementId,
      fields: {
        cad_source_uid: String(item.cadSourceUid),
        cad_hash: String(item.cadHash),
        ...(item.layer ? { cad_layer: String(item.layer) } : {})
      }
    });
  }
  if (operations.length) validateOperations(operations);
  return operations;
}

/**
 * Controlled parametric `.rfa` fallback generator when the local family library lacks
 * a required custom canopy, louver array, or generic box fixture.
 */
export function buildParametricFamilyFallbackOperation(spec) {
  const op = {
    operationType: 'generate_parametric_family',
    id: spec.id ?? `gen_family_${spec.familyName}`,
    familyName: spec.familyName,
    geometryKind: spec.geometryKind ?? 'box_extrusion',
    widthMm: spec.widthMm,
    depthMm: spec.depthMm,
    heightMm: spec.heightMm,
    ...(spec.count !== undefined ? { count: spec.count } : {}),
    ...(spec.spacingMm !== undefined ? { spacingMm: spec.spacingMm } : {}),
    ...(spec.templatePath !== undefined ? { templatePath: spec.templatePath } : {}),
    ...(spec.saveRfaPath !== undefined ? { saveRfaPath: spec.saveRfaPath } : {}),
    ...(spec.profileMm !== undefined ? { profileMm: spec.profileMm } : {}),
    ...(spec.materialName !== undefined ? { materialName: spec.materialName } : {}),
    ...(spec.holeDiameterMm !== undefined ? { holeDiameterMm: spec.holeDiameterMm } : {}),
    ...(spec.holeProfileMm !== undefined ? { holeProfileMm: spec.holeProfileMm } : {}),
    ...(spec.pilePrestressed !== undefined ? { pilePrestressed: spec.pilePrestressed } : {}),
    loadIntoProject: spec.loadIntoProject !== false
  };
  validateOperations([op]);
  return op;
}
