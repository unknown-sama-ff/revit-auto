import {validateWave2HeatmapView, wave2Feature} from './wave2-compliance.mjs';
import net from 'node:net';
import {validateDrawingProjection} from './drawing-040-input.mjs';
import { createTargetRouter, parseTransportMode } from './bridge-targets.mjs';
import { inspectPlanStepReferences, stepRefFeature } from './plan-step-ref.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {isSpecialtyDoor,isFlushTerminal,isMixedTrayTee,isCoordinationExecution,isCoordinationDevice,validateNative036Operation} from './native-036-input.mjs';
import { bimOperationNames } from './bim-governance.mjs';
import { isAutonomousCoordinationFamily,validateAutonomousCoordinationFamily,isSleeveGeneration,validateSleeveGeneration,isInlineAccessoryGeneration, mepAuthoringFeatures, validateInlineAccessoryGeneration } from './mep-authoring-input.mjs';
import { buildStallReceipt, classifyRevitBridgeStall, inspectRevitHostState } from './stall-recovery.mjs';
const runtime = path.resolve(import.meta.dirname,'..','runtime');
// Adapted from rvt-mcp ToolGateway.TransportGrace (e49c796, Apache-2.0).
// The native deadline stays authoritative; let its structured receipt arrive before the transport gives up.
const TRANSPORT_GRACE_MS = 5000;
const READONLY_RETRY_DELAYS_MS = [150, 450];
const DISCONNECT_CODES = new Set(['bridge_connection_closed', 'bridge_connection_unavailable']);
const TRANSPORT_FAILURE = Symbol('bridge transport failure');
const disconnect = error => error?.[TRANSPORT_FAILURE] === true && DISCONNECT_CODES.has(error.code);
const requestPlanId = params => typeof params?.planId === 'string' && params.planId.trim() && params.planId.length <= 200 ? params.planId : undefined;
const hasDocumentPin = params => typeof params.documentIdentity === 'string' && params.documentIdentity.trim() &&
  Number.isSafeInteger(params.expectedRevision) && params.expectedRevision >= 0;
const READONLY_NATIVE_METHODS = new Set([
  'revit.api.help',
  'revit.view.selection_filter', 'revit.parameter_table.resolve', 'revit.coordination.route_preflight',
  'revit.audit.run', 'revit.changes.get', 'revit.collision.check', 'revit.connector.resolve',
  'revit.coordination.continuity_corridor', 'revit.coordination.wave2_audit', 'revit.ai.batch.list', 'revit.context.get', 'revit.electrical.audit', 'revit.element.dependencies', 'revit.element.storage_schemas', 'revit.document.version_diff',
  'revit.family.library.get', 'revit.family.text_notes', 'revit.flow.diagnose', 'revit.inspect', 'revit.geometry.inspect', 'revit.geometry.support_top_faces', 'revit.room.get', 'revit.room.topology', 'revit.material.quantities', 'revit.cad.facade_catalog',
  'revit.links.list', 'revit.links.elements', 'revit.links.vertical_probe', 'revit.links.cad_geometry', 'revit.schedule.data', 'revit.mep.disconnects',
  'revit.structural.analytical_audit', 'revit.mep.system_balance', 'revit.cad.trace_index', 'revit.boq.extract',
  'revit.saved.verify', 'revit.search', 'revit.sheet.layout', 'revit.drawing.source', 'revit.stairs.connections', 'revit.type.resolve', 'revit.view.get'
]);
const SAFE_READONLY_RETRY_METHODS = new Set([...READONLY_NATIVE_METHODS, 'revit.plan.get', 'revit.bridge.info']);
const NATIVE_FEATURE_BY_METHOD = Object.freeze({'revit.view.inspect_region':'view-region-inspect-v1','revit.api.help':'readonly-api-help-v1','revit.coordination.route_preflight':'coordination-route-preflight-v1','revit.coordination.continuity_corridor':'mep-continuity-corridor-preview-v1','revit.coordination.wave2_audit':'coordination-compliance-wave2-v1','revit.links.vertical_probe':'linked-vertical-solid-probe-v1','revit.changes.get':'document-change-history','revit.room.get':'room-boundaries','revit.room.topology':'native-room-topology-read-v1','revit.diagnostic.wall_end_topology':'isolated-wall-end-probe-v1','revit.type.resolve':'native-type-resolver','revit.view.export_image':'view-image-export','revit.view.export_images':'batch-view-image-export','revit.view.get':'view-settings','revit.connector.resolve':'connector-resolution','revit.audit.run':'mechanical-port-audit-tristate','revit.electrical.audit':'electrical-circuit-audit','revit.collision.check':'collision-check','revit.flow.diagnose':'flow-direction-diagnostic','revit.external_asset.metadata':'external-family-metadata-audit','revit.family.library.get':'controlled-family-loading','revit.family.text_notes':'family-text-notes','revit.element.dependencies':'bounded-element-dependencies','revit.stairs.connections':'native-stair-connections','revit.element.storage_schemas':'element-storage-schema-audit','revit.document.version_diff':'document-version-diff','revit.sheet.layout':'sheet-layout-diagnostics',...Object.fromEntries(['prepare','get','verify_scope','save_once','post_exit_once','open_saved_copy_once','stop'].map(action=>['revit.lifecycle.'+action,'local-test-copy-lifecycle']))});
const METHOD_EXTRA_FEATURES = Object.freeze({
  'revit.geometry.support_top_faces': ['native-support-top-faces-v1'],
  'revit.cad.facade_catalog': ['readonly-facade-catalog'],
  'revit.material.quantities': ['readonly-material-quantities'],
  'revit.links.list': ['readonly-links-audit'],
  'revit.links.elements': ['readonly-links-audit'],
  'revit.links.cad_geometry': ['readonly-cad-link-geometry'],
  'revit.structural.analytical_audit': ['readonly-analytical-audit'],
  'revit.mep.system_balance': ['readonly-mep-system-balance'],
  'revit.cad.trace_index': ['readonly-cad-trace-index'],
  'revit.boq.extract': ['readonly-boq-extract'],
  'revit.export.ifc': ['controlled-ifc-export', 'confined-ifc-export'],
  'revit.export.pdf': ['controlled-pdf-export'],
  'revit.export.dwg': ['controlled-dwg-export'],
  'revit.export.nwc': ['controlled-nwc-export'],
  'revit.schedule.data': ['readonly-schedule-data'],
  'revit.mep.disconnects': ['readonly-mep-disconnects'],
});
const SIMPLE_OP_FEATURES = Object.freeze({
  duplicate_architecture_type: ['architecture-type-copy'],
  create_structural_column: ['controlled-structural-columns'],
  create_structural_beam: ['controlled-structural-elements'],
  create_isolated_foundation: ['controlled-structural-elements'],
  create_wall_foundation: ['controlled-wall-foundation'],
  create_rebar_set: ['controlled-rebar-creation'],
  create_rebar_stirrup: ['controlled-rebar-creation'],
  create_ceiling: ['controlled-ceiling-creation'],
  create_material: ['controlled-material-creation'],
  duplicate_material: ['controlled-material-creation'],
  adjust_structural_endpoints: ['structural-end-contact-v1'],
  assign_material: ['controlled-material-assignment'],
  set_compound_layer_material: ['controlled-compound-material-assignment'],
  set_compound_layer_width: ['controlled-compound-material-assignment'],
  set_compound_layers: ['controlled-compound-layers'],
  create_railing: ['controlled-railing-creation'],
  configure_curtain_wall_type: ['controlled-curtain-wall-config'],
  configure_railing_type: ['controlled-railing-type-config'],
  move_elements: ['controlled-element-transforms'],
  rotate_elements: ['controlled-element-transforms'],
  copy_elements: ['controlled-element-transforms'],
  mirror_elements: ['controlled-element-transforms'],
  paint_face: ['controlled-face-painting'],
  set_material_appearance: ['controlled-material-appearance'],
  create_fill_pattern: ['controlled-fill-pattern-creation'],
  create_direct_shape: ['controlled-direct-shape'],
  edit_slab_shape: ['controlled-slab-shape'],
  create_toposolid: ['controlled-toposolid'],
  create_room_separation: ['controlled-room-separation'],
  create_model_line: ['controlled-model-lines'],
  create_view_3d: ['controlled-view-creation'],
  create_view_section: ['controlled-view-creation'],
  set_view_display: ['controlled-view-display'],
  connect_mixed_tray_tee_outward: ['mep-port-led-tray-route-v1'],
  create_filled_region: ['controlled-2d-annotations'],
  create_text_note: ['controlled-2d-annotations'],
  create_detail_line: ['controlled-2d-annotations'],
  create_room_finishes: ['architecture-finish-site-v1'],
  split_multilayer_wall: ['architecture-finish-site-v1'],
  split_multilayer_floor: ['architecture-finish-site-v1'],
  excavate_toposolid: ['architecture-finish-site-v1'],
  create_family_legend: ['legend-from-families-v1'],
  join_geometry: ['controlled-geometry-join'],
  create_footprint_roof: ['controlled-roof-creation'],
  create_cable_tray: ['controlled-electrical-runs'],
  create_conduit: ['controlled-electrical-runs'],
  create_grid: ['explicit-grid-geometry'],
  create_room: ['room-creation-readback'],
  change_titleblock_type: ['controlled-titleblock-change'],
  change_hosted_opening_type: ['controlled-hosted-opening-type-change'],
  load_family: ['controlled-family-loading', 'family-catalog-snapshot'],
  create_stair: ['controlled-stairs-edit-scope', 'explicit-stair-geometry'],
  configure_view: ['view-configuration'],
  move_drawing_placement: ['drawing-placement-move'],
  move_lighting_fixtures: ['controlled-lighting-move'],
  move_viewport_label: ['viewport-label-offset'],
  move_datum_bubble: ['view-datum-bubble'],
  create_opening: ['native-opening'],
  create_tag: ['tag-target-readback', 'annotation-input-contracts'],
  create_dimension: ['dimension-creation-readback', 'annotation-input-contracts'],
});
function collectPlanOperationFeatures(params) {
  const ops = Array.isArray(params.operations) ? params.operations : [];
  const required = [];
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const direct = Object.hasOwn(SIMPLE_OP_FEATURES, op.operationType) ? SIMPLE_OP_FEATURES[op.operationType] : null;
    if (direct) required.push(...direct);
    if (op.operationType==='create_room' && (Object.hasOwn(op,'expectedAreaM2') || Object.hasOwn(op,'areaToleranceM2'))) required.push('room-expected-area-gate-v1','room-existing-boundary-seal-v1');
    if (Object.hasOwn(op,'roomTopologyProbeOnly') || (op.operationType==='create_room'&&['reviewedViewId','reviewedPhaseId'].some(k=>Object.hasOwn(op,k)))) required.push('native-room-topology-probe-v1');
    if ((op.operationType === 'create_structural_beam' && ['startJoinCutbackMm','endJoinCutbackMm','startExtensionMm','endExtensionMm','yJustification','zJustification','allowOverlap'].some(k => Object.hasOwn(op, k)))
      || (op.operationType === 'create_structural_column' && Object.hasOwn(op, 'allowOverlap'))) required.push('steel-creation-end-controls-v1');
    if (op.operationType === 'create_structural_beam' && Object.hasOwn(op, 'structuralMaterialId')) required.push('structural-beam-material-v1');
    if (op.operationType === 'create_isolated_foundation' && Object.hasOwn(op, 'expectedPlanSize')) required.push('foundation-plan-size-readback');
    if (op.operationType === 'create_isolated_foundation' && Object.hasOwn(op, 'expectedVerticalExtent')) required.push('foundation-vertical-extent-readback');
    if (op.operationType === 'generate_parametric_family' && ['round_pile','hollow_square_pile','rectangular_cap','polygon_cap'].includes(op.geometryKind)) required.push('controlled-structural-foundation-family-generation');
    if (op.operationType === 'generate_parametric_family' && op.geometryKind === 'hollow_square_pile') required.push('hollow-square-pile-v1');
    if (op.operationType === 'load_family' && op.allowTypeCatalogFallback === true) required.push('catalog-type-fallback-v1');
    if (op.operationType === 'duplicate_material' && op.resolveExisting === true) required.push('material-resolve-or-clone');
    if (op.operationType === 'create_wall' && Object.hasOwn(op, 'profile')) required.push('wall-profile-creation');
    if ((op.operationType === 'create_wall' && Object.hasOwn(op, 'locationLine')) || (op.operationType === 'create_floor' && Object.hasOwn(op, 'innerLoops')) || ((op.operationType === 'create_material' || op.operationType === 'duplicate_material') && Object.hasOwn(op, 'syncAppearanceAsset'))) required.push('commercial-cad-to-bim-v1');
    if (op.operationType === 'join_geometry' && (op.action === 'ensure_first_cuts' || Object.hasOwn(op, 'ensureFirstCutting'))) required.push('deterministic-join-cut-order');
    if (op.operationType === 'set_material_appearance' && ['surfaceForegroundPatternId','surfaceBackgroundPatternId','cutForegroundPatternId','surfacePatternSpec'].some(k => Object.hasOwn(op, k))) required.push('material-fill-patterns');
    if (['create_wall','create_structural_beam'].includes(op.operationType) && ['disallowJoinStart','disallowJoinEnd','joinTypeStart','joinTypeEnd','topologyPriority'].some(k => Object.hasOwn(op, k))) required.push('wall-per-end-join-control');
    if ((op.operationType === 'join_geometry' && Object.hasOwn(op, 'skipIfUnjoinable')) || (['connect_elements','create_fitting'].includes(op.operationType) && ['first','second','third','fourth'].some(s => op[s + 'Connector']?.domain === 'DomainCableTrayConduit'))) required.push('multi-discipline-topology-and-mep-fittings');
    if (op.operationType === 'change_hosted_opening_type' && op.allowSizeChange === true) required.push('controlled-hosted-opening-resize');
    if (['connect_elements','create_fitting'].includes(op.operationType) && ['first','second','third','fourth'].some(s => Object.hasOwn(op, s + 'Connector'))) required.push('connector-criteria-connections');
    if (op.operationType === 'create_fitting' && !['tee','cross'].includes(op.fittingType)) required.push('fitting-connection-readback');
    if (op.operationType === 'create_fitting' && ['tee','cross'].includes(op.fittingType)) required.push('multiport-fitting-readback');
    if (op.operationType === 'connect_elements' && op.allowUnassignedEquipmentPort === true) required.push('known-unassigned-equipment-connection');
    if (op.operationType === 'configure_view' && Object.hasOwn(op, 'cropBounds')) required.push('explicit-crop-bounds');
    if (op.placementMode === 'legacyPoint') required.push('legacy-point-placement');
    if (op.operationType === 'create_panel_schedule' && op.name !== undefined) required.push('panel-schedule-naming');
    if (op.operationType === 'create_tag' && Object.hasOwn(op, 'leader')) required.push('tag-leader-readback');
  }
  if (params.topologicalWallOrder === true) required.push('wall-per-end-join-control');
  if (params.topologicalBuildOrder === true) required.push('multi-discipline-topology-and-mep-fittings');
  return required;
}
const WRITE_COMMIT_METHODS = new Set(['revit.plan.confirm', 'revit.import.commit']);
// Test-copy lifecycle actions have a separate durable receipt and stop contract;
// the currently active document may be a different copy, or there may be none.
const usesLifecycleReceipt = method => method.startsWith('revit.lifecycle.');
// Bind a route once per command, including retries and read-only receipt recovery.
// All tools in an outer MCP operation share one switch lock, not just each individual frame.
export function createBridgeSession(runtimeDirectory=runtime) {
  const targets=createTargetRouter(runtimeDirectory,(route,signal)=>
    exchange(route,'revit.bridge.info',{},signal,{timeoutOverrideMs:2500,skipGrace:true}));
  const session={targets};
  return {
    listRevitTargets:targets.list,
    pinnedRevitIdentity:targets.pinnedIdentity,
    async switchRevitTarget(input,signal) {
      const result=await targets.change(input,signal);
      session.cachedReadOnlyBridgeInfo=undefined;
      session.lastKnownRevitPid=null;
      return result;
    },
    withRevitTargetScope:targets.scope,
    callRevit:(...args)=>targets.scope(()=>dispatch(session,...args))
  };
}

export const {callRevit,listRevitTargets,switchRevitTarget,withRevitTargetScope,pinnedRevitIdentity}=createBridgeSession();

function requireFeatures(info, required, describe = missing =>
  'The loaded plugin lacks required capabilities: '+missing.join(', ')+'. No target query was sent.') {
  const missing = [...new Set(required)].filter(feature => !Array.isArray(info?.features) || !info.features.includes(feature));
  if (missing.length) throw Object.assign(new Error(describe(missing)), {
    code: 'feature_not_loaded', details: { requiredFeatures: missing, loadedVersion: info?.version }
  });
}

// Internal dispatch requirements never become native request parameters.
async function dispatch(session,method,params = {},signal,{requiredFeatures=[],preferredAuditScope,inspectHostState=inspectRevitHostState,probeTimeoutMs=2000}={}) {
  if(!Array.isArray(requiredFeatures)||requiredFeatures.length>64||requiredFeatures.some(f=>typeof f!=='string'||!f.trim()||f.length>200))
    throw Object.assign(new Error('Invalid internal requiredFeatures.'),{code:'invalid_required_features'});
  if(method==='revit.view.inspect_region' && (params.cropBoundsMm!==undefined || params.temporaryScale!==undefined))
    requiredFeatures=[...requiredFeatures,'view-region-inspect-v2'];
  if (method==='revit.audit.run') {
    const scope=params.auditScope??preferredAuditScope??'full';
    if (!['full','overview','architecture','completeness'].includes(scope) ||
        (scope!=='full' && (params.includeBimHealth===true || params.bimHealthTopN!==undefined)) ||
        (scope!=='full' && scope!=='architecture' && params.deepSteelGeometry===true) ||
        (scope!=='full' && scope!=='completeness' && params.completenessOptions!==undefined))
      throw Object.assign(new Error('检查范围与参数冲突。请选用完整审计，或移除本次不检查的选项。'),{code:'invalid_audit_scope'});
    if (params.auditScope!==undefined) requiredFeatures=[...requiredFeatures,'scoped-model-audit-v1'];
  }
  if(['revit.plan.create','revit.workflow.run','revit.import.preview'].includes(method) && Array.isArray(params.operations) && params.operations.some(op=>op&&Object.hasOwn(op,'allowedDeletionIds'))) requiredFeatures=[...new Set([...requiredFeatures,'strict-cascade-deletion-v1'])];
  if(method==='revit.plan.create' && params.mepRouteGate?.domesticColdRoute) requiredFeatures=[...new Set([...requiredFeatures,'mep-domestic-cold-route-v1'])];
  if(method==='revit.plan.create') {
    const invalid=(code,message)=>{throw Object.assign(new Error(message),{code});};
    const mode=params.executionMode;
    if(mode!==undefined && mode!=='atomic' && mode!=='group_isolated')
      invalid('invalid_execution_mode','executionMode must be atomic or group_isolated.');
    const operations=Array.isArray(params.operations)?params.operations:[];
    if(inspectPlanStepReferences(operations,{executionMode:mode}).hasReferences)
      requiredFeatures=[...new Set([...requiredFeatures,stepRefFeature])];
    if(params.coordinationFirstArticleProbe!==undefined && typeof params.coordinationFirstArticleProbe!=='boolean')
      invalid('coordination_probe_invalid','coordinationFirstArticleProbe must be a boolean.');
    if(params.coordinationFirstArticleProbe===true){
      if(operations.length!==1 || mode==='group_isolated' ||
         !['create_family_instance','connect_mixed_tray_tee_outward'].includes(operations[0]?.operationType) ||
         !hasDocumentPin(params))
        invalid('coordination_probe_invalid','Rollback first article requires a pinned standalone supported operation.');
      requiredFeatures=[...requiredFeatures,'coordination-first-article-rollback-v1'];
    }
    if(operations.some(op=>op?.geometryKind==='mep_support_frame'&&Object.hasOwn(op,'seismicBrace')))
      requiredFeatures=[...requiredFeatures,'mep-seismic-brace-v1'];
    if(operations.some(o=>o?.operationType==='bind_shared_parameter'&&(Object.hasOwn(o,'inventoryIncrementIds')||Object.hasOwn(o,'inventoryProtectedDigest'))))
      requiredFeatures=[...new Set([...requiredFeatures,'ifc-protected-increment-v1'])];
    if(operations.some(o=>o?.operationType==='place_cold_water_riser_terminal'))
      requiredFeatures=[...new Set([...requiredFeatures,'cold-water-verified-terminal-v1'])];
    if(params.mepRouteGate?.registeredTrayPartitions)
      requiredFeatures=[...new Set([...requiredFeatures,'tray-registered-partition-v1'])];
    if(operations.some(op=>op&&Object.hasOwn(op,"createCoordinationPanelDistribution"))){
      if(operations.length!==1||mode!=="group_isolated")invalid("invalid_coordination_panel_distribution","Coordination panel distribution requires a standalone isolated panel replacement.");
      requiredFeatures=[...requiredFeatures,"coordination-panel-distribution-v1"];
    }
    const guardedAdaptive=Boolean(params.mepRouteGate)&&operations.filter(isCoordinationExecution).length===1&&
      operations.some(op=>['connect_adaptive_duct_junction','split_and_offset_mep_run'].includes(op?.operationType));
    if(params.mepRouteGate||params.rfiChanges)requiredFeatures=[...requiredFeatures,'refined-coordination-rfi-v1'];
    if(operations.some(isCoordinationExecution)&&(mode==='group_isolated'||operations.length!==1&&!guardedAdaptive||
      !hasDocumentPin(params)))
      invalid('unsafe_coordination_execution','Coordination execution requires one atomic operation and an exact document pin.');
    if(operations.some(op=>op?.operationType==='activate_coordination_sleeve_symbol')&&(mode==='group_isolated'||operations.length!==1||!hasDocumentPin(params)))
      invalid('sleeve_activation_requires_pin','Sleeve symbol preparation requires an exact pin and standalone atomic plan.');
    if(operations.some(isCoordinationDevice)&&(mode!=='group_isolated'||!hasDocumentPin(params)||operations.some((op,i)=>isCoordinationDevice(op)&&
      op.groupKey!==undefined&&operations.some((peer,j)=>i!==j&&peer?.groupKey===op.groupKey))))
      invalid('device_requires_isolation','Each coordination device requires a singleton isolated group and an exact document pin.');
    if(operations.some(op=>op?.geometryKind==="coordination_lighting_connector_retrofit")) {
      if(operations.length!==1||mode==="group_isolated")invalid("lighting_retrofit_requires_isolation","Lighting artifact retrofit requires an isolated atomic plan.");
      requiredFeatures=[...requiredFeatures,"coordination-lighting-retrofit-v1"];
    }
    const inlineAccessory = operations.find(isInlineAccessoryGeneration);
    const autonomous=operations.find(isAutonomousCoordinationFamily);
    if(autonomous){if(mode==='group_isolated'||operations.length!==1)invalid('operation_requires_atomic','Autonomous coordination RFA generation requires a standalone atomic plan.'); const {groupKey,...op}=autonomous;validateAutonomousCoordinationFamily(op);}
    if(operations.some(op=>op?.operationType==='rollback_ai_batch')&&(mode==='group_isolated'||operations.length!==1))
      invalid('operation_requires_atomic','Batch rollback requires a standalone atomic plan.');
    const sleeve=operations.find(isSleeveGeneration);
    if(sleeve){if(mode==='group_isolated'||operations.length!==1)invalid('operation_requires_atomic','Sleeve generation requires standalone atomic.');const {groupKey,...op}=sleeve;validateSleeveGeneration(op);}
    if(operations.some(isSpecialtyDoor)&&(mode==='group_isolated'||operations.length!==1))
      invalid('operation_requires_atomic','Hosted specialty door generation requires a standalone atomic plan.');
    const flush = operations.find(o=>isFlushTerminal(o)||isMixedTrayTee(o));
    if(flush&&(mode==='group_isolated'||operations.length!==1))invalid('operation_requires_atomic','Flush terminal RFA generation must be a standalone atomic plan.');
    for(const op of operations){if(op&&typeof op==='object'){const {groupKey,...operation}=op;validateNative036Operation(operation);}}
    if (inlineAccessory) {
      if (mode === 'group_isolated' || operations.length !== 1)
        invalid('operation_requires_atomic','Inline MEP RFA generation must be a standalone atomic plan.');
      validateInlineAccessoryGeneration(Object.fromEntries(Object.entries(inlineAccessory).filter(([key]) => key !== 'groupKey')));
    }
    requiredFeatures=[...new Set([...requiredFeatures,...mepAuthoringFeatures(operations)])];
    const grouped=operations.filter(op=>op && Object.hasOwn(op,'groupKey'));
    if(grouped.some(({groupKey:key})=>typeof key!=='string'||key.length<1||key.length>80||key!==key.trim()||/^[\$@]|[\x00-\x1f\x7f-\x9f]/.test(key)))
      invalid('invalid_group_key','groupKey must be a trimmed string of 1..80 characters, without control characters or a reserved $/@ prefix.');
    if(mode==='group_isolated') {
      if(operations.some(op=>bimOperationNames.includes(op?.operationType)))
        invalid('bim_requires_atomic','BIM governance requires an atomic plan and exact chat approval.');
      if(params.topologicalWallOrder===true || params.topologicalBuildOrder===true)
        invalid('group_order_conflict','group_isolated preserves first-seen group order and cannot use topological reordering.');
    }
    if(operations.some(op=>op?.operationType==='create_coordination_heatmap_view')){
      if(operations.length!==1||mode==='group_isolated'||!params.documentIdentity||!Number.isSafeInteger(params.expectedRevision)||params.expectedRevision<0||operations[0].sourceRevision!==params.expectedRevision) invalid('wave2_report_requires_atomic','Use one reviewed heatmap view operation with exact document pin.');
      validateWave2HeatmapView(operations[0]); requiredFeatures=[...new Set([...requiredFeatures,wave2Feature])];
    }
    if(mode==='group_isolated' || grouped.length)
      requiredFeatures=[...new Set([...requiredFeatures,'plan-group-isolated-v1'])];
  }
  if(method==='revit.drawing.source'||(method==='revit.plan.create'&&params.operations?.some(op=>op?.operationType==='create_drawing_projection'))){
    if(!hasDocumentPin(params))
      throw Object.assign(new Error('Drawing geometry requires an exact document and revision pin.'),{code:'invalid_document_read_pin'});
    if(method==='revit.plan.create')for(const {groupKey,...op} of params.operations.filter(op=>op?.operationType==='create_drawing_projection'))validateDrawingProjection(op);
    requiredFeatures=[...new Set([...requiredFeatures,'drawing-source-geometry-v1'])];
  }
  if(method==='revit.inspect'&&params.includeBounds===true)
    requiredFeatures=[...new Set([...requiredFeatures,'element-bounds-snapshot'])];
  if(method==='revit.plan.create' && params.operations?.some(op => op.operationType === 'create_family_instance' && op.linkedFloorUnderside !== undefined))
    requiredFeatures=[...new Set([...requiredFeatures,'linked-floor-underside-fire-alarm-v1'])];
  if(method==='revit.plan.create' && params.operations?.some(op => ['break_mep_curve','insert_inline_accessory'].includes(op?.operationType)))
    requiredFeatures=[...new Set([...requiredFeatures,'mep-split-verified-v1'])];
  if(method==='revit.plan.create' && params.operations?.some(op => op?.elbowTakeoutPreflight !== undefined))
    requiredFeatures=[...new Set([...requiredFeatures,'elbow-takeout-preflight-v1'])];
  if(method==='revit.plan.create' && params.operations?.some(op => op?.reducerSetbackMm !== undefined))
    requiredFeatures=[...new Set([...requiredFeatures,'mixed-pipe-junction-v1'])];
  if(Object.hasOwn(METHOD_EXTRA_FEATURES, method))
    requiredFeatures=[...new Set([...requiredFeatures, ...METHOD_EXTRA_FEATURES[method]])];
  if(method==='revit.links.cad_geometry' && params.outputJsonlPath !== undefined)
    requiredFeatures=[...new Set([...requiredFeatures,'confined-cad-jsonl-export'])];
  if(method==='revit.export.ifc')
    requiredFeatures=[...new Set([...requiredFeatures,...(params.inventoryPset===true?['ifc-native-inventory-pset-v1']:[]),
      ...(params.inventoryIncrementIds!==undefined||params.inventoryProtectedDigest!==undefined?['ifc-protected-increment-v1']:[])])];
  const selected=await session.targets.resolve(signal);
  const {route}=selected;
  if (method === 'revit.bridge.info') {
    const info=selected.info??await exchangeReadOnly(route,method,params,signal);
    session.targets.confirm(selected,info);
    if(Number.isInteger(info?.pid)&&info.pid>0) session.lastKnownRevitPid=info.pid;
    requireFeatures(info,requiredFeatures);
    return info;
  }
  // Explicit safety requirements use fresh host evidence, including when a caller enabled the optional cache.
  const cacheMs = READONLY_NATIVE_METHODS.has(method)&&requiredFeatures.length===0
    ? Math.max(0, Math.min(600000, Number(process.env.REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS) || 0))
    : 0;
  const cached=session.cachedReadOnlyBridgeInfo;
  const reuse=cacheMs && !route.targetIdentity && cached && cached.port===route.port &&
    cached.token===route.token && Date.now()<cached.expiresAt;
  if (!cacheMs) session.cachedReadOnlyBridgeInfo=undefined;
  const info=selected.info??(reuse ? cached.info : await exchangeReadOnly(route,'revit.bridge.info',{},signal));
  session.targets.confirm(selected,info,requestPlanId(params));
  if (Number.isInteger(info?.pid) && info.pid > 0) session.lastKnownRevitPid = info.pid;
  if (cacheMs && !reuse && !route.targetIdentity) {
    session.cachedReadOnlyBridgeInfo={info,port:route.port,token:route.token,expiresAt:Date.now()+cacheMs};
  }
  if (info.protocol !== 'revit-auto-2027-v2') throw new Error('An old or incompatible Revit add-in is still running. Save your project and restart Revit. Writes are blocked before sending any model operation.');
  requireFeatures(info,requiredFeatures);
  const requiredFeature = Object.hasOwn(NATIVE_FEATURE_BY_METHOD, method) ? NATIVE_FEATURE_BY_METHOD[method] : undefined;
  if (requiredFeature) requireFeatures(info,[requiredFeature],() => method==='revit.stairs.connections'
    ? 'The loaded Revit plugin lacks native-stair-connections. Load the separately approved stair-query build before using this read-only tool. No model write was requested.'
    : 'The running Revit plugin does not yet expose '+method+'. Save your work and restart Revit to load v0.4.0. No model write was requested.');
  if(method==='revit.connector.resolve'&&params.domain==='DomainCableTrayConduit')
    requireFeatures(info,['multi-discipline-topology-and-mep-fittings']);
  if(method==='revit.family.text_notes'&&(Object.hasOwn(params,'afterNoteId')||Object.hasOwn(params,'boundsViewId')))
    requireFeatures(info,['family-text-pagination-view-bounds']);
  if(method==='revit.family.text_notes'&&params.familyName==='')
    requireFeatures(info,['family-text-known-empty-owner'],() => 'The loaded plugin lacks title-bound known-empty family owner support. Load the separately approved build; no family query was sent.');
  if (WRITE_COMMIT_METHODS.has(method) && info.confirmationMode !== 'chat') {
    const error = new Error('Revit is still running a version that requires a second confirmation dialog. Save your work and restart Revit to load chat-only confirmation. No write was sent.');
    error.code = 'confirmation_mode_mismatch';
    throw error;
  }
  if (method==='revit.plan.create') {
    const required = collectPlanOperationFeatures(params);
    requireFeatures(info,required,missing => 'The running plugin lacks '+missing.join(', ')+'. Save your work and restart Revit to load the staged plugin. No model plan was created or submitted.');
  }
  // A workflow may prefer a smaller response when it only consumes one section.
  // On older bridges keep the original full query; never retry or downgrade an explicit request.
  if (method==='revit.audit.run' && params.auditScope===undefined && preferredAuditScope &&
      Array.isArray(info.features) && info.features.includes('scoped-model-audit-v1'))
    params={...params,auditScope:preferredAuditScope};
  const result=await executeWithStallRecovery(route,method, params, signal, { observedPid: info?.pid ?? session.lastKnownRevitPid, inspectHostState, probeTimeoutMs });
  if (method==='revit.audit.run' && params.auditScope!==undefined) {
    const scope=params.auditScope, coverage=result?.auditCoverage;
    const overview=scope!=='completeness', architecture=scope==='architecture'||scope==='full',
      completeness=scope==='completeness'||scope==='full';
    if (result?.auditScope!==scope || coverage?.countsAndWarnings!==overview ||
        coverage.architectureGeometry!==architecture || coverage.completeness!==completeness ||
        coverage.equipmentPorts!==(scope==='full') || coverage.electricalMarks!==(scope==='full') ||
        coverage.bimHealth!==(params.includeBimHealth===true) || coverage.deepSteelGeometry!==(params.deepSteelGeometry===true) ||
        (overview && !Number.isSafeInteger(result.warningCount)) || (architecture && !result.architectureGeometryAudit) ||
        (completeness && !result.completenessAudit) ||
        (params.documentIdentity!==undefined && params.documentIdentity!==result.documentIdentity) ||
        (params.expectedRevision!==undefined && params.expectedRevision!==result.documentRevision))
      throw Object.assign(new Error('原生审计返回的检查范围、文档或修订与请求不一致，请重新核对当前项目。'),
        {code:'audit_scope_mismatch'});
  }
  session.targets.remember(route,requestPlanId(result));
  return result;
}

function waitBounded(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Object.assign(new Error('Cancelled during backoff.'), { code: 'bridge_cancelled' })); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('Cancelled during backoff.'), { code: 'bridge_cancelled' })); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function exchangeReadOnly(route,method, params, signal) {
  for (let retry = 0; ; retry++) {
    try {
      return await exchange(route,method, params, signal);
    } catch (error) {
      if (!disconnect(error) || signal?.aborted || retry === READONLY_RETRY_DELAYS_MS.length) {
        if (error?.[TRANSPORT_FAILURE] && retry > 0) error.details.readOnlyReconnectRetries = retry;
        throw error;
      }
      await waitBounded(READONLY_RETRY_DELAYS_MS[retry], signal);
    }
  }
}

async function verifyLostWrite(route,method, params, signal, probeTimeoutMs) {
  const planId = requestPlanId(params);
  const options = { timeoutOverrideMs: Math.min(2500, probeTimeoutMs), skipGrace: true };
  if (WRITE_COMMIT_METHODS.has(method) && planId) {
    try {
      const plan = await exchange(route,'revit.plan.get', { planId }, signal, options);
      if (typeof plan?.status === 'string' && plan.status !== 'unknown') {
        return { attempted: true, method: 'revit.plan.get', planId, verified: true,
          observedStatus: plan.status, committed: plan.status === 'committed' };
      }
    } catch {
      // A revision is useful evidence, but never proof of an individual commit.
    }
  }
  try {
    const context = await exchange(route,'revit.context.get', {}, signal, options);
    const revision = context?.document?.revision;
    return { attempted: true, method: 'revit.context.get', ...(planId ? { planId } : {}),
      verified: false, ...(Number.isSafeInteger(revision) ? { observedRevision: revision } : {}),
      ...(Number.isSafeInteger(params.expectedRevision) ? { expectedRevision: params.expectedRevision } : {}),
      documentMatches: typeof params.documentIdentity === 'string'
        ? context?.document?.identity === params.documentIdentity : null };
  } catch (error) {
    return { attempted: true, method: 'revit.context.get', ...(planId ? { planId } : {}),
      verified: false, errorCode: error?.code || 'verification_failed' };
  }
}

async function executeWithStallRecovery(route,method, params, signal, { observedPid = null, inspectHostState = inspectRevitHostState, probeTimeoutMs = 2000 } = {}) {
  // The CAD JSONL option writes a file, so it is never replayed.
  const readOnly = SAFE_READONLY_RETRY_METHODS.has(method) &&
    !(method === 'revit.links.cad_geometry' && params.outputJsonlPath !== undefined);
  const planId = requestPlanId(params);
  try {
    return await (readOnly ? exchangeReadOnly(route,method, params, signal) : exchange(route,method, params, signal));
  } catch (error) {
    const readOnlyRetried = (error?.details?.readOnlyReconnectRetries ?? 0) > 0;
    const mayHaveWritten = !readOnly && !usesLifecycleReceipt(method) && error?.[TRANSPORT_FAILURE] === true && error.details.requestMayHaveBeenSent === true;
    // Never issue an automatic follow-up for the fixed test-copy lifecycle.
    if (usesLifecycleReceipt(method) && error?.[TRANSPORT_FAILURE]) {
      if (error.details.requestMayHaveBeenSent && typeof params.operationId === 'string' &&
          /^[a-f0-9]{64}$/i.test(params.requestSha256 ?? '')) {
        error.details.recovery = { method: method.startsWith('revit.lifecycle.checkpoint_') ? 'revit.lifecycle.checkpoint_get' : 'revit.lifecycle.get',
          params: { operationId: params.operationId, requestSha256: params.requestSha256 } };
      }
      throw error;
    }

    // Layer 3b: On bridge_timeout (actual stall), run fast read-only liveness + host modal dialog probe
    // and, for write commits, read-only revit.plan.get state verification (never re-submitting writes).
    if (error?.[TRANSPORT_FAILURE] && error.code === 'bridge_timeout' && !signal?.aborted) {
      const recoveryActions = readOnlyRetried ? ['readonly_bridge_reconnect_retry'] : [];
      let bridgeAlive = false;
      let pid = Number.isInteger(observedPid) && observedPid > 0 ? observedPid : null;
      let nativeRuntimeHealth = null;

      recoveryActions.push('bridge_liveness_probe');
      try {
        const probeInfo = await exchange(route,'revit.bridge.info', {}, signal, { timeoutOverrideMs: Math.min(2000, probeTimeoutMs), skipGrace: true });
        bridgeAlive = probeInfo?.protocol === 'revit-auto-2027-v2';
        if (Number.isInteger(probeInfo?.pid) && probeInfo.pid > 0) {
          pid = probeInfo.pid;
        }
        if (probeInfo?.runtimeHealth && typeof probeInfo.runtimeHealth === 'object') {
          const rh = probeInfo.runtimeHealth;
          nativeRuntimeHealth = {
            uiThreadBusy: Boolean(rh.uiThreadBusy),
            activeCommandMethod: rh.activeCommandMethod ?? null,
            activeCommandElapsedMs: typeof rh.activeCommandElapsedMs === 'number' ? rh.activeCommandElapsedMs : null,
            queuedCommandCount: typeof rh.queuedCommandCount === 'number' ? rh.queuedCommandCount : 0,
            suspectedModalDialogBlock: Boolean(rh.suspectedModalDialogBlock),
            blockingModalDialogId: rh.blockingModalDialogId ?? null,
            blockingModalDialogRule: rh.blockingModalDialogRule ?? null
          };
          if (nativeRuntimeHealth.suspectedModalDialogBlock) {
            recoveryActions.push('native_modal_dialog_telemetry');
          }
        }
      } catch {
        bridgeAlive = false;
      }

      let hostState = null;
      if (!nativeRuntimeHealth?.suspectedModalDialogBlock && typeof inspectHostState === 'function') {
        try {
          hostState = await inspectHostState({ pid, timeoutMs: Math.min(2000, probeTimeoutMs) });
          if (hostState?.available) recoveryActions.push('revit_host_modal_dialog_probe');
        } catch {
          hostState = { available: false, reason: 'probe_threw' };
        }
      }

      let postTimeoutVerification = null;
      if (mayHaveWritten && bridgeAlive) {
        recoveryActions.push('post_timeout_readonly_plan_verification');
        postTimeoutVerification = await verifyLostWrite(route,method, params, signal, probeTimeoutMs);
      }

      const classified = classifyRevitBridgeStall({ code: error.code, bridgeAlive, hostState, nativeRuntimeHealth, method, planId });
      const stallReceipt = buildStallReceipt({
        stallDetected: true,
        stallReason: classified.stallReason,
        autoRecoveryAttempted: true,
        recoveryActions,
        recoveryOutcome: postTimeoutVerification?.verified ? 'verified_state_only' : 'failed',
        automaticRetryAllowed: false,
        nextSafeAction: classified.nextSafeAction,
        hostState: hostState?.available ? hostState : null,
        nativeRuntimeHealth,
        postTimeoutVerification
      });
      error.details = {
        ...(error.details || {}),
        bridgeAlive,
        stallReceipt
      };
      if (classified.stallReason === 'revit_modal_dialog') {
        error.message = `Revit bridge timed out: Revit UI thread appears blocked by a modal dialog. ${classified.nextSafeAction}`;
      } else if (classified.stallReason === 'revit_process_not_running') {
        error.message = `Revit bridge timed out: Revit process is not running. ${classified.nextSafeAction}`;
      } else if (postTimeoutVerification?.verified) {
        error.message = `Revit bridge timed out on ${method}; read-only verification observed plan "${planId}" status=${postTimeoutVerification.observedStatus}. Never automatically recreate a write.`;
      }
      throw error;
    }

    if (disconnect(error) || (mayHaveWritten && !signal?.aborted)) {
      const classified = classifyRevitBridgeStall({ code: error.code, method, planId });
      const verify = mayHaveWritten && !signal?.aborted
        ? await verifyLostWrite(route,method, params, signal, probeTimeoutMs) : null;
      error.details = {
        ...error.details,
        stallReceipt: buildStallReceipt({
          stallDetected: true,
          stallReason: classified.stallReason,
          autoRecoveryAttempted: readOnlyRetried || Boolean(verify),
          recoveryActions: [
            ...(readOnlyRetried ? ['readonly_bridge_reconnect_retry'] : []),
            ...(verify ? ['post_disconnect_readonly_write_verification'] : [])
          ],
          recoveryOutcome: verify?.verified ? 'verified_state_only' : 'failed',
          automaticRetryAllowed: false,
          nextSafeAction: classified.nextSafeAction,
          postTimeoutVerification: verify
        })
      };
    }

    throw error;
  }
}

// Iterative zero-allocation credential scanner for parsed JSON bridge payloads.
// Replaces JSON.stringify(payload).includes(...) to avoid multi-MB transient string
// allocations on large element trees / base64 images while failing closed on invalid tokens.
export function payloadContainsCredential(payload, token) {
  if (typeof token !== 'string' || token.length === 0) return true;
  const tokenLen = token.length;
  const checkPrimitives = tokenLen <= 24;
  if (typeof payload === 'string') return payload.length >= tokenLen && payload.includes(token);
  if (payload === null || typeof payload !== 'object') {
    return checkPrimitives && payload !== undefined && String(payload).includes(token);
  }
  const cleanObjProto = Object.keys(Object.prototype).length === 0;
  const stack = [payload];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      for (let i = 0, len = current.length; i < len; i++) {
        const value = current[i];
        if (typeof value === 'string') {
          if (value.length >= tokenLen && value.includes(token)) return true;
        } else if (value !== null && typeof value === 'object') {
          stack.push(value);
        } else if (checkPrimitives && value !== undefined && String(value).includes(token)) {
          return true;
        }
      }
    } else {
      const proto = Object.getPrototypeOf(current);
      const allOwn = proto === null || (cleanObjProto && proto === Object.prototype);
      for (const key in current) {
        if (!allOwn && !Object.hasOwn(current, key)) continue;
        if (key.length >= tokenLen && key.includes(token)) return true;
        const value = current[key];
        if (typeof value === 'string') {
          if (value.length >= tokenLen && value.includes(token)) return true;
        } else if (value !== null && typeof value === 'object') {
          stack.push(value);
        } else if (checkPrimitives && value !== undefined && String(value).includes(token)) {
          return true;
        }
      }
    }
  }
  return false;
}

async function exchange({port,pipeName,token,targetIdentity},method,params = {},signal,{timeoutOverrideMs=null,skipGrace=false}={}) {
  const transportMode = parseTransportMode();
  const useNamedPipe = Boolean(pipeName) && process.platform === 'win32' && transportMode !== 'tcp_only';
  if (transportMode === 'pipe_only' && !useNamedPipe) {
    throw Object.assign(new Error('REVIT_AUTO_TRANSPORT=pipe_only requires a verified Windows Named Pipe descriptor (pipe-<year>-<pid>.json) from the running Revit add-in.'), {
      code: 'named_pipe_required',
    });
  }
  const requestedTimeout=timeoutOverrideMs !== null ? Number(timeoutOverrideMs) : Number(process.env.REVIT_AI_TIMEOUT_MS || 180000);
  if (!Number.isFinite(requestedTimeout)) throw new Error('REVIT_AI_TIMEOUT_MS must be a finite number.');
  const minTimeout = timeoutOverrideMs !== null ? 100 : 1000;
  const timeout = Math.max(minTimeout,Math.min(180000,requestedTimeout));
  const transportBudget = timeout + (skipGrace ? 0 : TRANSPORT_GRACE_MS);
  return new Promise((resolve,reject) => {
    const requestId = randomUUID();
    let requestMayHaveBeenSent = false;
    const transportError = (code,message) => {
      const planId = requestPlanId(params);
      return Object.assign(new Error(message),{code,[TRANSPORT_FAILURE]:true,details:{
        method,requestId,requestMayHaveBeenSent,
        executionOutcome:requestMayHaveBeenSent?'unknown':'not_sent',
        automaticRetryAllowed:false,
        ...(planId?{planId}:{}),
        recovery:requestMayHaveBeenSent&&planId
          ? {method:'revit.plan.get',params:{planId}}
          : {action:'check_existing_bridge_connection_without_model_retry'}
      }});
    };
    if (signal?.aborted) {reject(transportError('bridge_cancelled','MCP request was cancelled before sending.')); return;}
    const socket = useNamedPipe
      ? net.createConnection(`\\\\.\\pipe\\${pipeName}`)
      : net.createConnection({host:'127.0.0.1',port});
    const decoder = new StringDecoder('utf8'); let buffer = ''; let settled = false;
    const cancelled = () => finish(reject,transportError('bridge_cancelled','MCP request cancelled. Query the existing plan to establish its outcome; cancellation is not proof of rollback.'));
    const timer = setTimeout(() => finish(reject,transportError('bridge_timeout',`Revit bridge timed out. Check whether Revit is busy. Do not recreate/retry a write automatically; query revit.plan.get for its status.`)),transportBudget);
    const finish = (callback,value) => {if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort',cancelled); socket.destroy(); callback(value);};
    signal?.addEventListener('abort',cancelled,{once:true});
    socket.on('connect',() => {
      requestMayHaveBeenSent = true;
      socket.write(JSON.stringify({requestId,method,params,token,targetIdentity,deadlineUnixMs:Date.now()+timeout})+'\n');
    });
    socket.on('data',chunk => {
      buffer += decoder.write(chunk);
      if (buffer.length > 16*1024*1024) return finish(reject,transportError('bridge_response_too_large','Bridge response exceeds 16 MB. Narrow the search; a lost response does not authorize repeating a write.'));
      const i = buffer.indexOf('\n'); if (i < 0) return;
      try {
        const payload = JSON.parse(buffer.slice(0,i));
        // The bridge must never echo transport credentials, even in a native rejection.
        if (payloadContainsCredential(payload, token))
          return finish(reject,transportError('invalid_bridge_response','Credential-bearing bridge response refused.'));
        if (payload.protocol !== 'revit-auto-2027-v2') return finish(reject,transportError('bridge_protocol_mismatch','An old/incompatible Revit add-in answered. Verify the original plan status before changing the connection or retrying a write.'));
        if (payload.ok) finish(resolve,payload.result || {});
        else {const error = new Error(payload.error?.message || 'Revit rejected the operation.'); error.code=payload.error?.code; error.details=payload.error?.details; finish(reject,error);}
      } catch(error) {finish(reject,transportError('invalid_bridge_response','Revit returned an unreadable bridge response. Preserve the original plan and query its status.'));}
    });
    socket.on('error',error => finish(reject,transportError('bridge_connection_unavailable',`Revit connection unavailable (${error.code || error.message}). Check the existing Revit bridge connection and preserve the original plan.`)));
    const onClosed = () => {
      if (!settled) finish(reject,transportError('bridge_connection_closed','Revit closed the connection before returning a result. Query the existing plan status; never duplicate a possibly committed write.'));
    };
    socket.on('end',onClosed);
    socket.on('close',onClosed);
  });
}
