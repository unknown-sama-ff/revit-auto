import {archFinishSiteOperations,validateArchitectureFinishSiteOperation,validateLegendGenerationOperation} from './architecture-finish-site-input.mjs';
import {validateWave2HeatmapView} from './wave2-compliance.mjs';
import {validateDrawingProjection,validateDrawingDimension} from './drawing-040-input.mjs';
import {isSpecialtyDoor,isFlushTerminal,isMixedTrayTee,isCoordinationExecution,validateNative036Operation} from './native-036-input.mjs';
import {bimOperationNames,validateBimOperation} from './bim-governance.mjs';
import {isLightingRetrofit,validateLightingRetrofit,isSupportFrame,validateSupportFrame,isAutonomousCoordinationFamily,validateAutonomousCoordinationFamily,isSleeveGeneration,validateSleeveGeneration,isInlineAccessoryGeneration,validateInlineAccessoryGeneration,validateDuctFacePlacement,validatePipeTypeConfiguration} from './mep-authoring-input.mjs';
import {validateLightingMove} from './lighting-move.mjs';
import {validateStair} from './stair-rules.mjs';
import {validateOpening,validateClosedProfile} from './opening-rules.mjs';
import {loadFamilyOperationSchema} from './family-load.mjs';
import {electricalWireOperations} from './electrical-wire.mjs';
import {electricalCircuitOperations} from './electrical-circuit.mjs';
import {electricalSheetOperations} from './electrical-sheet.mjs';
import {validateDatumBubblePlan} from './datum-bubble-lanes.mjs';
import {drawingPlacementMoveSchema,viewportLabelMoveSchema,drawingPlacementOperations,parseDrawingPlacementInput} from './drawing-placement.mjs';
import {validateStructuralColumn,validateGrid} from './architecture-rules.mjs';
import {validateTitleBlockChange,validateTitleBlockChangePlan,titleBlockChangeOperations} from './titleblock-change.mjs';
import {architectureTypeCopyOperations,validateArchitectureTypeCopy,validateArchitectureTypeCopyPlan} from './architecture-type-copy.mjs';
import {validateAnnotationInput} from './annotation-input.mjs';
import {validateStructuralElement} from './structural-elements.mjs';
import {validateWallFoundation,validateWallFoundationPlan} from './wall-foundation.mjs';
import {validateRebarCreation,validateRebarPlan} from './rebar-creation.mjs';
import {validateCeilingCreation,validateCeilingPlan} from './ceiling-creation.mjs';
import {validateMaterialCreation,validateMaterialAssignment,validateCompoundLayerMaterial,validateMaterialPlan,validateFillPatternCreation,materialPatternIdFields} from './material-creation.mjs';
import {validateRoofCreation,validateRoofPlan} from './roof-creation.mjs';
import {validateAnnotationCreation,validateAnnotationCreationPlan} from './annotation-creation.mjs';
import {validateElectricalRun,validateElectricalRunPlan} from './electrical-runs.mjs';
import {connectionPrefixes,validateConnectionTopology} from './mep-connection-contracts.mjs';

export const OPERATIONS = new Set([
  ...archFinishSiteOperations, 'create_family_legend',
  ...bimOperationNames,
  'move_lighting_fixtures','adjust_structural_endpoints','create_family_instance','duplicate_type','duplicate_architecture_type','set_parameter','delete_element','rollback_ai_batch','refresh_qa_coordination_view','place_qa_issue_markers','clear_qa_issue_markers','load_family',
  'create_level','create_grid','create_structural_column','create_structural_beam','create_isolated_foundation','create_wall_foundation','create_rebar_set','create_rebar_stirrup','create_ceiling','create_wall','create_floor','repair_floor_profile_join','replace_floor_profile_join','create_opening','create_room','create_stair','create_railing','configure_curtain_wall_type','configure_railing_type','create_material','duplicate_material','create_footprint_roof','assign_material','set_compound_layer_material','set_compound_layer_width','set_compound_layers','create_fill_pattern','set_material_appearance','paint_face','create_direct_shape','edit_slab_shape','create_toposolid','create_room_separation','create_model_line','create_filled_region','move_elements','rotate_elements','copy_elements','mirror_elements','join_geometry',
  'create_circuit','create_wire','reshape_tray_route_stock','connect_mixed_tray_tee_outward','connect_wall_hydrant_branch','place_cold_water_riser_terminal','connect_adaptive_duct_junction','bridge_mep_crossing_gap','split_and_offset_mep_run','split_and_reduce_duct_run','connect_duct_terminal_branch','create_cable_tray','create_conduit','create_view_plan','create_view_3d','create_coordination_heatmap_view','create_drawing_projection','create_drawing_dimension','create_view_section','set_view_display',
  'create_elevation_views','create_callout_view','apply_view_template','set_view_filter_override',
  'edit_curtain_grid','create_wall_sweep','switch_join_order','unjoin_geometry','cut_geometry_void',
  'create_toposolid_subdivision','set_toposolid_stability','bind_shared_parameter','write_element_storage_metadata',
  'place_duct_end_cap','break_mep_curve','insert_inline_accessory','duplicate_mep_insulation_type','add_mep_insulation','create_flex_mep',
  'create_extrusion_roof','create_roof_edge_element','create_shaft_opening','create_ramp',
  'create_spot_annotation','configure_color_fill_scheme','create_revision_cloud','configure_schedule_formatting',
  'configure_project_coordinates','create_model_group','place_model_group','purge_unused_elements',
  'create_area_reinforcement','create_path_reinforcement','create_beam_system','create_structural_truss','create_structural_brace','generate_parametric_family','configure_pipe_type','configure_mep_system_type','adjust_mep_curve_endpoint','configure_duct_type','configure_cable_tray_type','resize_mep_run','place_penetration_sleeves','activate_coordination_sleeve_symbol',
  'configure_wall_cross_section','set_coreless_compound_layers','create_analytical_member','create_analytical_panel',
  'create_mep_space','create_hvac_zone','create_mep_system','set_element_phase','manage_design_option',
  'create_sheet','create_schedule',
  'create_panel_schedule','configure_view','place_viewport','move_drawing_placement','move_viewport_label','change_titleblock_type','move_datum_bubble','change_hosted_opening_type','create_pipe','create_duct','connect_elements','create_fitting','create_tag','create_dimension','create_text_note','create_detail_line',
  'set_wall_curve','repair_sheet_viewports_outside','copy_view_graphics','rectangularize_walls','split_by_level','split_floor_loops','embed_floors_in_toposolid',
  'edit_family_and_reload','copy_elements_from_link','grade_toposolid_around_floors','copy_slab_elevations','ungroup_and_mark','regroup_by_param',
  'attach_wall_top_base','fix_wall_corners','set_polygonal_view_crop','resolve_annotation_overlaps','create_wall_stud_framing','create_ceiling_grid_framing'
]);

function requireField(value, field) {
  if (value[field] === undefined || value[field] === null || value[field] === '') throw new Error(`${value.operationType}: ${field} is required.`);
}
function commercialId(value, field) {
  const id = value[field];
  if (!(Number.isSafeInteger(id) && id > 0) && !(typeof id === 'string' && id.startsWith('@') && id.length > 1))
    throw new Error(`${field} must be a positive element ID or @reference.`);
}
const DOTNET_WHITESPACE = /[\u0009-\u000D\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/u;
function isDotnetWhitespace(character) { return DOTNET_WHITESPACE.test(character); }
function validateRoomIdentity(op) {
  const a=Object.hasOwn(op,'expectedAreaM2'), t=Object.hasOwn(op,'areaToleranceM2');
  if ((a||t) && (!a||!t||!Number.isFinite(op.expectedAreaM2)||!Number.isFinite(op.areaToleranceM2)||
      op.expectedAreaM2<=0||op.expectedAreaM2>1e8||op.areaToleranceM2<=0||op.areaToleranceM2>Math.min(1,op.expectedAreaM2*0.05)))
    throw new Error('create_room: expectedAreaM2 and areaToleranceM2 must be supplied together; area must be finite and in (0,1e8], tolerance in (0,min(1 m2,5% of area)].');
  for (const field of ['name','number']) {
    const value=op[field];
    if (typeof value!=='string' || value.length===0 || isDotnetWhitespace(value[0]) || isDotnetWhitespace(value[value.length-1]) || [...value].every(isDotnetWhitespace))
      throw new Error(`create_room: ${field} must be a nonblank string without leading or trailing whitespace.`);
  }
}
function number(value, field, positive = false) {
  if (typeof value[field] !== 'number' || !Number.isFinite(value[field]) || Math.abs(value[field]) > 1e8 || positive && value[field] <= 0)
    throw new Error(`${field} must be a ${positive ? 'positive ' : ''}finite number. Geometry is in millimeters.`);
}
function validateDuctDimensions(op) {
  const diameter=Object.hasOwn(op,'diameterMm'),width=Object.hasOwn(op,'widthMm'),height=Object.hasOwn(op,'heightMm');
  for(const field of ['diameterMm','widthMm','heightMm'])if(Object.hasOwn(op,field))number(op,field,true);
  if(diameter ? width||height : !width||!height)
    throw new Error('create_duct requires either diameterMm or paired widthMm and heightMm, without mixing specifications.');
}
function point(p) { if (!p) throw new Error('Point coordinates are required.'); number(p, 'xMm'); number(p, 'yMm'); if (p.zMm !== undefined) number(p, 'zMm'); }
function validateCropBounds(op) {
  if (!Object.hasOwn(op,'cropBounds')) return;
  if (!op.settings.includes('crop')) throw new Error('cropBounds requires the explicit crop setting.');
  const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
  const b=op.cropBounds;
  if (!exact(b,['min','max']) || !exact(b.min,['xMm','yMm']) || !exact(b.max,['xMm','yMm'])) throw new Error('cropBounds accepts only min/max project XY points, no Z, rotation or implicit fields.');
  point(b.min); point(b.max);
  if (b.max.xMm-b.min.xMm<1 || b.max.yMm-b.min.yMm<1) throw new Error('cropBounds must be ordered and at least 1 mm wide and high.');
}
export function validateConnectorSelection(op,prefix){
 const id=prefix+'ConnectorId',selection=prefix+'Connector';
 if(Object.hasOwn(op,id)===Object.hasOwn(op,selection))throw new Error(prefix+' requires exactly one connector ID or criteria.');
 if(Object.hasOwn(op,id)){if(!Number.isSafeInteger(op[id])||op[id]<0||op[id]>2147483647)throw new Error('Connector IDs must be nonnegative 32-bit integers.');return;}
 const c=op[selection];
 if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).length!==4||Object.keys(c).some(k=>!['domain','shape','point','toleranceMm'].includes(k)))throw new Error('Connector criteria require exactly domain, shape, point and toleranceMm.');
 if(!['DomainPiping','DomainHvac','DomainElectrical','DomainCableTrayConduit'].includes(c.domain)||!['Round','Rectangular','Oval','Invalid'].includes(c.shape))throw new Error('Unknown connector domain or shape.');
 if(!c.point||typeof c.point!=='object'||Array.isArray(c.point)||Object.keys(c.point).length!==3||Object.keys(c.point).some(k=>!['xMm','yMm','zMm'].includes(k)))throw new Error('Connector point requires full XYZ in millimeters.');
 point(c.point);number(c.point,'zMm');
 if(typeof c.toleranceMm!=='number'||!Number.isFinite(c.toleranceMm)||c.toleranceMm<=0||c.toleranceMm>10000)throw new Error('Connector tolerance must be finite in (0,10000] mm.');
}
function validatePortReservations(operations){
 const created=new Map(),claimed=new Map();
 for(const [i,op] of operations.entries()){
  if(['connect_elements','create_fitting'].includes(op.operationType))for(const prefix of connectionPrefixes(op)){
   const owner=op[prefix+'ElementId'],selector=op[prefix+'Connector'];let key;
   const curve=typeof owner==='string'&&owner.startsWith('@')?created.get(owner.slice(1)):null;
   if(curve&&['create_pipe','create_duct','create_cable_tray','create_conduit'].includes(curve.operationType)){
    if(!selector)throw new Error(curve.operationType==='create_pipe'||curve.operationType==='create_duct'?'New pipe/duct endpoint requires criteria; never predict port IDs.':'New cable-tray/conduit endpoint requires criteria; never predict port IDs.');
    const domain=curve.operationType==='create_pipe'?'DomainPiping':curve.operationType==='create_duct'?'DomainHvac':'DomainCableTrayConduit';
    const shape=curve.operationType==='create_cable_tray'?'Rectangular':curve.operationType==='create_conduit'?'Round':(Object.hasOwn(curve,'diameterMm')?'Round':'Rectangular');
    const endpoints=['start','end'].filter(end=>{
     const p=curve[end],q=selector.point;const distance=(p.xMm-q.xMm)**2+(p.yMm-q.yMm)**2+((p.zMm??0)-q.zMm)**2;
     return selector.domain===domain&&selector.shape===shape&&distance<=selector.toleranceMm**2;
    });
    if(endpoints.length!==1)throw new Error('New curve endpoint selector is missing or ambiguous; '+endpoints.length+' endpoints match.');
    key=owner+':endpoint:'+endpoints[0];
   }else if(Object.hasOwn(op,prefix+'ConnectorId'))key=owner+':port:'+op[prefix+'ConnectorId'];
   else key=owner+':point:'+JSON.stringify([selector.domain,selector.shape,selector.point.xMm,selector.point.yMm,selector.point.zMm]);
   if(claimed.has(key))throw new Error('Endpoint '+key+' is occupied by operation '+claimed.get(key)+'; operation '+(i+1)+' cannot consume the same port again.');
   claimed.set(key,i+1);
  }
  if(op.id!==undefined)created.set(op.id,op);
 }
}

const foundationGeometryKinds = new Set(['round_pile','hollow_square_pile','rectangular_cap','polygon_cap']);
const isFoundationGeneration = op => op?.operationType === 'generate_parametric_family' && foundationGeometryKinds.has(op.geometryKind);
function validateFoundationGeneration(op) {
  const allowed = new Set(['operationType','id','dependencies','geometryKind','familyName','widthMm','depthMm','heightMm','templatePath','saveRfaPath','loadIntoProject','profileMm','materialName','holeDiameterMm','holeProfileMm','pilePrestressed']);
  if (Object.keys(op).some(key => !allowed.has(key))) throw new Error('Unsupported structural foundation family generation field.');
  const qualifies = (s, ext) => typeof s === 'string' && (/^[a-z]:[\\/]/i.test(s) || /^\\\\[^\\]+\\[^\\]+\\/.test(s)) && s.toLowerCase().endsWith(ext);
  if (op.loadIntoProject !== false || !qualifies(op.templatePath,'.rft') || !qualifies(op.saveRfaPath,'.rfa'))
    throw new Error('Foundation generation requires an absolute structural .rft, new absolute .rfa output, and loadIntoProject:false.');
  if (typeof op.familyName !== 'string' || !/^[\p{L}\p{N}_-]{1,64}$/u.test(op.familyName))
    throw new Error('Invalid structural foundation family name.');
  for (const field of ['widthMm','depthMm','heightMm']) {
    const limit = field === 'heightMm' && ['round_pile','hollow_square_pile'].includes(op.geometryKind) ? 200000 : 50000;
    if (!Number.isFinite(op[field]) || op[field] < 20 || op[field] > limit) throw new Error('Invalid structural foundation dimension.');
  }
  if (op.materialName !== undefined && (typeof op.materialName !== 'string' || !op.materialName.trim() || op.materialName.length > 100))
    throw new Error('Invalid concrete material name.');
  if(op.geometryKind === 'round_pile' && Math.abs(op.widthMm - op.depthMm) > 1e-8) throw new Error('Round pile requires one matching diameter.');
  const hollow=op.geometryKind==='hollow_square_pile';
  const fields=['holeDiameterMm','holeProfileMm','pilePrestressed'];
  if(hollow){
    if(Math.abs(op.widthMm-op.depthMm)>1e-8 || typeof op.pilePrestressed!=='boolean' ||
      Object.hasOwn(op,'holeDiameterMm')===Object.hasOwn(op,'holeProfileMm') || Object.hasOwn(op,'profileMm'))
      throw new Error('Hollow square pile requires equal sides, explicit prestress and exactly one measured hole.');
    if(Object.hasOwn(op,'holeDiameterMm')){
      if(!Number.isFinite(op.holeDiameterMm)||op.holeDiameterMm<2||op.holeDiameterMm>op.widthMm-4)
        throw new Error('Hollow square pile hole must be strictly contained.');
      return;
    }
  }else{
    if(fields.some(k=>Object.hasOwn(op,k)))throw new Error('Hollow pile fields belong only to hollow_square_pile.');
    if(op.geometryKind !== 'polygon_cap'){
      if(op.profileMm!==undefined)throw new Error('Only polygon caps accept profileMm.');
      return;
    }
  }
  const vertices = hollow?op.holeProfileMm:op.profileMm;
  if(!Array.isArray(vertices) || vertices.length < 3 || vertices.length > 128 ||
     vertices.some(v=>!v || Object.keys(v).length !== 2 ||
     ![v.xMm,v.yMm].every(x=>Number.isFinite(x) && Math.abs(x)<=50000))) throw new Error('Polygon cap requires explicit bounded local XY profile vertices.');
  const n=vertices.length;
  const cross=(a,b,c)=>(b.xMm-a.xMm)*(c.yMm-a.yMm)-(b.yMm-a.yMm)*(c.xMm-a.xMm);
  const overlap=(a,b,c,d)=>Math.max(Math.min(a,b),Math.min(c,d))<=Math.min(Math.max(a,b),Math.max(c,d));
  let area=0;
  for(let i=0;i<n;i++){
    const a=vertices[i], b=vertices[(i+1)%n], prev=vertices[(i+n-1)%n];
    if(Math.hypot(b.xMm-a.xMm,b.yMm-a.yMm)<1)throw new Error('Profile edges must be at least 1 mm.');
    if(Math.abs(cross(prev,a,b))<1e-8 && (prev.xMm-a.xMm)*(b.xMm-a.xMm)+(prev.yMm-a.yMm)*(b.yMm-a.yMm)>0)
      throw new Error('Profile contains adjacent overlapping edges.');
    area+=a.xMm*b.yMm-a.yMm*b.xMm;
    for(let j=i+2;j<n;j++){
      if(i===0 && j===n-1)continue;
      const c=vertices[j],d=vertices[(j+1)%n];
      if(overlap(a.xMm,b.xMm,c.xMm,d.xMm) && overlap(a.yMm,b.yMm,c.yMm,d.yMm) &&
         cross(a,b,c)*cross(a,b,d)<=0 && cross(c,d,a)*cross(c,d,b)<=0) throw new Error('Profile self-intersects.');
    }
  }
  const xs=vertices.map(v=>v.xMm),ys=vertices.map(v=>v.yMm);
  if(Math.abs(area)<2 || (hollow ? vertices.some(v=>Math.abs(v.xMm)>op.widthMm/2-2||Math.abs(v.yMm)>op.depthMm/2-2) :
     Math.abs(Math.max(...xs)-Math.min(...xs)-op.widthMm)>0.01 || Math.abs(Math.max(...ys)-Math.min(...ys)-op.depthMm)>0.01))
    throw new Error('Profile area and bounds must match or be strictly contained within the foundation dimensions.');
}

function stripGroupKey(op) {
  if (!op || typeof op !== 'object' || Array.isArray(op) || !Object.hasOwn(op, 'groupKey')) return op;
  const { groupKey, ...rest } = op;
  if (typeof groupKey !== 'string' || groupKey.length < 1 || groupKey.length > 80 || groupKey !== groupKey.trim() || /^[\$@]|[\x00-\x1f\x7f-\x9f]/.test(groupKey))
    throw Object.assign(new Error('groupKey must be a trimmed string of 1..80 characters, without control characters or a reserved $/@ prefix.'), { code: 'invalid_group_key' });
  return rest;
}

export function validateSprinklerDeferral(ops, gate) {
  if(!gate || !Object.hasOwn(gate,'sprinklerProbeOnly'))return false;
  const split=ops[0], arm=ops[1], drop=ops[5], head=ops[6], tee=ops[7], join=ops[12];
  const at=(c,p)=>c?.domain==='DomainPiping' && c.shape==='Round' &&
    c.toleranceMm>0 && c.toleranceMm<=0.1 && ['xMm','yMm','zMm'].every(k=>Number.isFinite(p?.[k]) && c.point?.[k]===p[k]);
  if(gate.sprinklerProbeOnly!==true || ops.length!==13 || split?.operationType!=='break_mep_curve' ||
    !Number.isSafeInteger(gate.sourcePipeId) || gate.sourcePipeId<=0 || split.elementId!==gate.sourcePipeId ||
    !split.id || !arm?.id || !head?.id || !drop?.id || arm.operationType!=='create_pipe' || drop.operationType!=='create_pipe' ||
    tee?.operationType!=='create_fitting' || tee.fittingType!=='tee' || tee.firstElementId!==split.elementId ||
    tee.secondElementId!=='@'+split.id || tee.thirdElementId!=='@'+arm.id ||
    ![tee.firstConnector,tee.secondConnector,tee.thirdConnector].every(c=>at(c,split.breakPoint)) ||
    head.operationType!=='create_family_instance' || join?.operationType!=='connect_elements' ||
    join.firstElementId!=='@'+drop.id || join.secondElementId!=='@'+head.id ||
    !at(join.firstConnector,drop.end) || !at(join.secondConnector,drop.end))
    throw new Error('Sprinkler probe requires the exact reviewed split station and drop endpoint.');
  return true;
}

const IDENTITY_GUARD_KEYS = new Set(['identity', 'expectedUniqueId', 'expectedUniqueIds', 'expectedCategory', 'expectedType']);
const IDENTITY_GUARD_TYPOS = new Set(['unique_id', 'unique_ids', 'expected_unique_id', 'expected_unique_ids', 'expected_category', 'expected_type', 'elementidentities', 'element_identities']);

function stripIdentityGuard(op) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return op;
  for (const key of Object.keys(op)) {
    if (!IDENTITY_GUARD_KEYS.has(key) && IDENTITY_GUARD_TYPOS.has(key.toLowerCase())) {
      throw Object.assign(
        new Error(`Unknown identity guard field '${key}'. Use 'identity', 'expectedUniqueId', 'expectedUniqueIds', 'expectedCategory', or 'expectedType'.`),
        { code: 'invalid_identity_guard' }
      );
    }
  }
  if (![...IDENTITY_GUARD_KEYS].some(k => Object.hasOwn(op, k))) return op;
  if (Object.hasOwn(op, 'expectedUniqueId') && Object.hasOwn(op, 'expectedUniqueIds'))
    throw Object.assign(new Error("Supply either 'expectedUniqueId' or 'expectedUniqueIds', not both."), { code: 'invalid_identity_guard' });
  const rest = {};
  for (const [k, v] of Object.entries(op)) {
    if (!IDENTITY_GUARD_KEYS.has(k)) { rest[k] = v; continue; }
    if (k === 'identity') {
      if (!v || typeof v !== 'object' || Array.isArray(v))
        throw Object.assign(new Error("'identity' must be a plain object mapping id fields to uniqueId expectations."), { code: 'invalid_identity_guard' });
    } else if (k === 'expectedUniqueIds') {
      if (!Array.isArray(v) || v.some(s => typeof s !== 'string' || !s.trim()))
        throw Object.assign(new Error("'expectedUniqueIds' must be an array of non-empty strings."), { code: 'invalid_identity_guard' });
    } else if (typeof v !== 'string' || !v.trim()) {
      throw Object.assign(new Error(`'${k}' must be a non-empty string.`), { code: 'invalid_identity_guard' });
    }
  }
  return rest;
}

export function validateOperations(operations, {mepRouteGate=false}={}) {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > 1000) throw new Error('A plan needs 1..1000 operations.');
  const normalized = operations.map(stripGroupKey).map(stripIdentityGuard);
  const probe=o=>o&&(Object.hasOwn(o,'roomTopologyProbeOnly')||(o.operationType==='create_room'&&['reviewedViewId','reviewedPhaseId'].some(k=>Object.hasOwn(o,k))));
  if(normalized.some(probe)){
    const [sep,room]=normalized;
    if(normalized.length!==2||probe(sep)||sep?.operationType!=='create_room_separation'||room?.operationType!=='create_room'||room.roomTopologyProbeOnly!==true||
       !Object.hasOwn(room,'expectedAreaM2')||!Object.hasOwn(room,'areaToleranceM2')||!Number.isSafeInteger(room.reviewedViewId)||room.reviewedViewId<=0||sep.viewId!==room.reviewedViewId||
       !Number.isSafeInteger(room.levelId)||room.levelId<=0||!Number.isSafeInteger(room.reviewedPhaseId)||room.reviewedPhaseId<0||sep.path?.length!==2||typeof sep.id!=='string'||!sep.id.trim()||(sep.dependencies!==undefined&&(!Array.isArray(sep.dependencies)||sep.dependencies.length!==0))||!Array.isArray(room.dependencies)||room.dependencies.length!==1||room.dependencies[0]!==sep.id)
      throw new Error('Room topology probe requires a pinned atomic single separator + area-gated Room in the same reviewed view and phase; it always rolls back.');
  }
  if(normalized.some(o=>o&&!(o.operationType==='generate_parametric_family'&&o.geometryKind==='hollow_square_pile')&&['holeDiameterMm','holeProfileMm','pilePrestressed'].some(k=>Object.hasOwn(o,k))))
    throw new Error('Explicit hollow pile fields belong only to hollow_square_pile.');
  for (const o of normalized) if(o && Object.hasOwn(o,"allowedDeletionIds")) {
    const ids=o.allowedDeletionIds;
    if(o.operationType!=="delete_element" || normalized.length!==1 || !Number.isSafeInteger(o.elementId) || o.elementId<=0 ||
       !Array.isArray(ids) || ids.length<1 || ids.length>512 || ids.some(id=>!Number.isSafeInteger(id)||id<=0) ||
       new Set(ids).size!==ids.length || !ids.includes(o.elementId)) throw new Error("Strict deletion requires a standalone root and distinct exact allowedDeletionIds including the root.");
  }
  validateDatumBubblePlan(normalized);
  validateSprinklerDeferral(normalized,mepRouteGate);
  if(normalized.length!==1&&normalized.some(o=>o&&Object.hasOwn(o,"createCoordinationPanelDistribution")))
    throw new Error("Coordination panel distribution requires one isolated panel replacement.");
  if(normalized.some(o=>o && Object.hasOwn(o,'reuseTrayElbowSymbolId') &&
      (!mepRouteGate||o.operationType!=='create_fitting'||o.fittingType!=='elbow'||
       !Number.isSafeInteger(o.reuseTrayElbowSymbolId)||o.reuseTrayElbowSymbolId<=0)))
    throw new Error('Explicit tray elbow reuse requires a positive existing type ID and pinned native route gate.');
  if(normalized.some(o=>o && Object.hasOwn(o,'reuseTrayTeeSymbolId') &&
      (!mepRouteGate||o.operationType!=='create_fitting'||o.fittingType!=='tee'||
       Object.hasOwn(o,'reducerSetbackMm')||!Number.isSafeInteger(o.reuseTrayTeeSymbolId)||o.reuseTrayTeeSymbolId<=0||
       ['first','second','third'].some(side=>typeof o[side+'ElementId']!=='string'||
          !o[side+'ElementId'].startsWith('@')||
          !normalized.some(q=>q?.operationType==='create_cable_tray'&&'@'+q.id===o[side+'ElementId'])))))
    throw new Error('Exact tray tee requires a pinned native route gate, existing symbol ID and three newly created tray end aliases.');
  if(!mepRouteGate&&normalized.some(o=>o?.operationType==="reshape_tray_route_stock"))
    throw new Error("In-place tray stock reshape needs a pinned native route gate.");
  if(normalized.some(isCoordinationExecution)&&normalized.length!==1&&!(mepRouteGate&&normalized.filter(isCoordinationExecution).length===1&&normalized.some(o=>['connect_adaptive_duct_junction','split_and_offset_mep_run'].includes(o.operationType))))
    throw new Error('Native coordination execution requires a standalone atomic plan.');
  if(normalized.some(op=>op?.operationType==='connect_mixed_tray_tee_outward')&&(normalized.length!==1||mepRouteGate))
    throw new Error('Port-led tray route must be the sole native operation and owns its bounded quality gate.');
  if(normalized.some(op=>op?.operationType==='move_viewport_label')&&normalized.length!==1)throw new Error('Viewport label changes must be the only operation in a reviewed plan.');
  if(normalized.some(op=>op?.operationType==='move_lighting_fixtures')&&normalized.length!==1)throw new Error('A lighting move must be the only operation in the reviewed plan.');
  if(normalized.some(isFoundationGeneration) && normalized.length!==1) throw new Error("Foundation RFA generation must be the only operation in a reviewed plan.");
  if (normalized.some(isSpecialtyDoor) && normalized.length !== 1)
    throw new Error('Hosted specialty door generation must be a standalone atomic plan.');
  if (normalized.some(op=>isSupportFrame(op)||isLightingRetrofit(op)||isInlineAccessoryGeneration(op)||isFlushTerminal(op)||isMixedTrayTee(op)||isSleeveGeneration(op)||isAutonomousCoordinationFamily(op)) && normalized.length !== 1)
    throw new Error('Inline MEP RFA generation must be a standalone atomic plan.');
  const known = new Set(), duplicateTypeAliases = new Set(),movedPlacements=new Set(),gridNames=new Set(),newSheetNumbers=new Set();
  for (const op of normalized) {
    if(Object.hasOwn(op,'allowUnassignedEquipmentPort')&&op.operationType!=='connect_elements')throw new Error('allowUnassignedEquipmentPort belongs only to connect_elements.');
    if (!op || typeof op !== 'object' || !OPERATIONS.has(op.operationType)) throw new Error(`Unsupported operation '${op?.operationType}'.`);
    for (const [field, value] of Object.entries(op)) {
      if(field==='batchId'&&['rollback_ai_batch','place_qa_issue_markers','clear_qa_issue_markers'].includes(op.operationType))continue;
      if(field==='reviewedPhaseId'&&op.operationType==='create_room'&&op.roomTopologyProbeOnly===true)continue;
      if(op.operationType==='load_family'&&field==='expectedCategoryId')continue;
      if (op.operationType === 'set_material_appearance' && value === -1 && materialPatternIdFields.includes(field)) continue;
      if (field.endsWith('ConnectorId') && !(Number.isSafeInteger(value) && value >= 0)) throw new Error('Connector ids must be nonnegative integers.');
      if (field === 'worksetId' && bimOperationNames.includes(op.operationType)) continue;
      const ids = field.endsWith('ConnectorId') ? [] : field.endsWith('Ids') && Array.isArray(value) ? value : field.endsWith('Id') ? [value] : [];
      for (const id of ids) {
        if (id === null || id === undefined) continue;
        if (!(Number.isSafeInteger(id) && id > 0) && !(typeof id === 'string' && id.startsWith('@') && known.has(id.slice(1)))) throw new Error(`Invalid ${field}: use a positive element id or @reference to an earlier operation.`);
      }
    }
    for (const dependency of op.dependencies || []) if (!known.has(dependency)) throw new Error(`Unresolved dependency '${dependency}'.`);
    if (op.id !== undefined) {
      if (typeof op.id !== 'string' || !op.id.trim() || op.id.length > 80 || known.has(op.id)) throw new Error(`Duplicate or invalid operation id '${op.id}'.`);
      known.add(op.id);
      if (op.operationType === 'duplicate_type') duplicateTypeAliases.add(op.id);
    }
    if (bimOperationNames.includes(op.operationType)) { validateBimOperation(op,operations.length); continue; }
    validateNative036Operation(op);
    if(op.operationType==='configure_mep_system_type'&&typeof op.systemTypeId==='string'&&!duplicateTypeAliases.has(op.systemTypeId.slice(1)))throw new Error('A deferred systemTypeId must name an earlier duplicate_type.');
    switch (op.operationType) {
      case 'move_lighting_fixtures': validateLightingMove(op); break;
      case 'set_wall_curve':
        commercialId(op, 'wallId'); point(op.start); point(op.end);
        if (op.releaseEndJoins !== undefined && typeof op.releaseEndJoins !== 'boolean') throw new Error('set_wall_curve.releaseEndJoins must be boolean.');
        break;
      case 'repair_sheet_viewports_outside':
        commercialId(op, 'sheetId');
        if (op.marginMm !== undefined && (typeof op.marginMm !== 'number' || op.marginMm < 0 || op.marginMm > 200)) throw new Error('marginMm must be in [0, 200].');
        if (op.notesWidthMm !== undefined && (typeof op.notesWidthMm !== 'number' || op.notesWidthMm < 0 || op.notesWidthMm > 500)) throw new Error('notesWidthMm must be in [0, 500].');
        break;
      case 'copy_view_graphics':
        commercialId(op, 'sourceViewId');
        if (!Array.isArray(op.targetViewIds) || op.targetViewIds.length < 1 || op.targetViewIds.length > 50) throw new Error('copy_view_graphics requires 1..50 targetViewIds.');
        if (op.include !== undefined && (!Array.isArray(op.include) || op.include.length === 0 || op.include.some(x => !['filters','categories','elements'].includes(x)))) throw new Error('copy_view_graphics.include only allows filters, categories, elements.');
        break;
      case 'rectangularize_walls':
        if (!Array.isArray(op.wallIds) || op.wallIds.length < 1 || op.wallIds.length > 200) throw new Error('rectangularize_walls requires 1..200 wallIds.');
        if (op.maxAngleDeviationDeg !== undefined && (typeof op.maxAngleDeviationDeg !== 'number' || op.maxAngleDeviationDeg <= 0 || op.maxAngleDeviationDeg > 15)) throw new Error('maxAngleDeviationDeg must be in (0, 15].');
        break;
      case 'split_by_level':
        if (!Array.isArray(op.elementIds) || op.elementIds.length < 1 || op.elementIds.length > 100) throw new Error('split_by_level requires 1..100 elementIds.');
        if (!Array.isArray(op.levelIds) || op.levelIds.length < 2 || op.levelIds.length > 50) throw new Error('split_by_level requires 2..50 levelIds.');
        break;
      case 'split_floor_loops':
        commercialId(op, 'floorId'); break;
      case 'embed_floors_in_toposolid':
        commercialId(op, 'toposolidId');
        if (!Array.isArray(op.floorIds) || op.floorIds.length < 1 || op.floorIds.length > 50) throw new Error('embed_floors_in_toposolid requires 1..50 floorIds.');
        break;
      case 'edit_family_and_reload':
        commercialId(op, 'familyId');
        if ((!Array.isArray(op.newTypeNames) || op.newTypeNames.length === 0) && (!Array.isArray(op.parameterEdits) || op.parameterEdits.length === 0))
          throw new Error('edit_family_and_reload requires newTypeNames or parameterEdits.');
        break;
      case 'copy_elements_from_link':
        commercialId(op, 'linkInstanceId');
        if (!Array.isArray(op.sourceElementIds) || op.sourceElementIds.length < 1 || op.sourceElementIds.length > 200)
          throw new Error('copy_elements_from_link requires 1..200 sourceElementIds.');
        break;
      case 'grade_toposolid_around_floors':
        commercialId(op, 'toposolidId');
        if (!Array.isArray(op.floorIds) || op.floorIds.length < 1 || op.floorIds.length > 50)
          throw new Error('grade_toposolid_around_floors requires 1..50 floorIds.');
        break;
      case 'copy_slab_elevations':
        commercialId(op, 'sourceFloorId'); commercialId(op, 'targetFloorId'); break;
      case 'ungroup_and_mark':
        if (!Array.isArray(op.groupIds) || op.groupIds.length < 1 || op.groupIds.length > 100)
          throw new Error('ungroup_and_mark requires 1..100 groupIds.');
        break;
      case 'regroup_by_param':
        if (!Array.isArray(op.elementIds) || op.elementIds.length < 1 || op.elementIds.length > 500)
          throw new Error('regroup_by_param requires 1..500 elementIds.');
        requireField(op, 'parameter'); break;
      case 'attach_wall_top_base':
        commercialId(op, 'wallId'); commercialId(op, 'targetId');
        if (!['top','base'].includes(String(op.location ?? '').toLowerCase())) throw new Error('attach_wall_top_base requires location="top" or "base".');
        break;
      case 'fix_wall_corners':
        if ((!Array.isArray(op.wallIds) || op.wallIds.length < 2 || op.wallIds.length > 200) && !(Number.isSafeInteger(op.levelId) && op.levelId > 0))
          throw new Error('fix_wall_corners requires wallIds (2..200) or positive levelId.');
        break;
      case 'set_polygonal_view_crop':
        commercialId(op, 'viewId');
        if (op.reset !== true && (!Array.isArray(op.boundary) || op.boundary.length < 3 || op.boundary.length > 128))
          throw new Error('set_polygonal_view_crop requires boundary (3..128 points) or reset=true.');
        break;
      case 'resolve_annotation_overlaps':
        commercialId(op, 'viewId'); break;
      case 'create_wall_stud_framing':
        commercialId(op, 'wallId'); break;
      case 'create_ceiling_grid_framing':
        commercialId(op, 'ceilingId'); break;
      case 'generate_parametric_family':
        if(Object.hasOwn(op,'sourceFamilyId')&&!isLightingRetrofit(op))throw Error('sourceFamilyId belongs only to a lighting retrofit.');
        if(isLightingRetrofit(op)){validateLightingRetrofit(op);break;}
        if(isSupportFrame(op)){validateSupportFrame(op);break;}
        if(isAutonomousCoordinationFamily(op)){validateAutonomousCoordinationFamily(op);break;}
        if(isSleeveGeneration(op)){validateSleeveGeneration(op);break;}
        if (isFlushTerminal(op)||isMixedTrayTee(op)) break;
        if (isInlineAccessoryGeneration(op)) validateInlineAccessoryGeneration(op);
        else if (isFoundationGeneration(op)) validateFoundationGeneration(op);
        else if (['systemType','pressureClass','lengthMm','diameterMm'].some(key => Object.hasOwn(op,key)))
          throw new Error('Inline accessory fields require an inline MEP geometryKind.');
        break;
      case 'configure_pipe_type':
        validatePipeTypeConfiguration(op);
        if (typeof op.pipeTypeId === 'string' && !duplicateTypeAliases.has(op.pipeTypeId.slice(1)))
          throw new Error('A deferred pipeTypeId must name an earlier duplicate_type operation.');
        break;
      case 'load_family': loadFamilyOperationSchema.parse(op); break;
      case 'duplicate_architecture_type': validateArchitectureTypeCopy(op); break;
      case 'create_family_instance':
        if (Object.hasOwn(op,'hostFace')) validateDuctFacePlacement(op);
        if (op.symbolId === undefined) { requireField(op,'family'); requireField(op,'type'); }
        point(op.point || op);
        if(op.placementMode!==undefined&&(op.placementMode!=='legacyPoint'||op.hostElementId!==undefined))throw new Error('legacyPoint cannot be combined with a host and is the only supported explicit placementMode.');
        if(op.fixedStructuralRole!==undefined&&(!['column','beam'].includes(op.fixedStructuralRole)||op.placementMode!==undefined||op.hostElementId!==undefined))
          throw new Error('Fixed structural point placement requires an explicit role and no host or alternate placement mode.');
        if (op.supportAnchor !== undefined) {
          const a=op.supportAnchor, ids=['linkInstanceId','leftElementId','rightElementId'];
          if(!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).length!==3 ||
             ids.some(k=>!Number.isSafeInteger(a[k]) || a[k]<=0) ||
             ['hostElementId','hostFace','coordinationHost','linkedFloorUnderside','replaceElementId','steelSeatNormal','placementMode'].some(k=>Object.hasOwn(op,k)))
            throw Error('Support anchors require three explicit native IDs and independent placement.');
        }
        if (op.linkedFloorUnderside !== undefined) {
          const h = op.linkedFloorUnderside;
          const positiveId = id => Number.isSafeInteger(id) && id > 0;
          if (!h || typeof h !== 'object' || Array.isArray(h) || Object.keys(h).length !== 3 ||
              !positiveId(h.linkInstanceId) || !positiveId(h.floorElementId) ||
              !Number.isFinite(h.expectedBottomZMm) || Math.abs(h.expectedBottomZMm) > 10000000 ||
              !Number.isFinite(op.point?.zMm) || Math.abs(op.point.zMm - h.expectedBottomZMm) > 1 ||
              ['hostElementId','hostSide','hostToleranceMm','steelSeatNormal','placementMode','fixedStructuralRole','rotationDegrees','clearanceMm'].some(key => key in op))
            throw new Error('Specify one linked floor underside and its expected Z; exclude other hosting/rotation/clearance overrides.');
        }
        if(op.steelSeatNormal!==undefined){
          const v=op.steelSeatNormal;
          if(!v||typeof v!=='object'||Object.keys(v).length!==3||![v.x,v.y,v.z].every(Number.isFinite)||
             Math.abs(v.x*v.x+v.y*v.y+v.z*v.z-1)>1e-8||op.hostElementId===undefined||
             op.placementMode!==undefined||op.fixedStructuralRole!==undefined||op.rotationDegrees!==undefined)
            throw new Error('Steel seat mode requires an explicit structural host and a unit normal without other placement modes.');
        }
        break;
      case 'create_level': number(op,'elevationMm'); requireField(op,'name'); break;
      case 'create_grid':
        validateGrid(op);
        if(gridNames.has(op.name))throw new Error('Grid names must be unique within the reviewed plan.');
        gridNames.add(op.name);break;
      case 'create_structural_column': validateStructuralColumn(op); break;
      case 'adjust_structural_endpoints': {
        const allowed=['operationType','id','dependencies','elementId','startHostId','endHostId','start','end','obstacleIds'];
        const validId=id=>Number.isSafeInteger(id)&&id>0;
        if(Object.keys(op).some(key=>!allowed.includes(key)) || ![op.elementId,op.startHostId,op.endHostId].every(validId)
          || [op.startHostId,op.endHostId].includes(op.elementId)) throw new Error('Invalid structural endpoint member, hosts or fields.');
        for(const point of [op.start,op.end]){
          if(!point||Array.isArray(point)||Object.keys(point).length!==3||
            !['xMm','yMm','zMm'].every(k=>Number.isFinite(point[k])&&Math.abs(point[k])<=1e8))
            throw new Error('Expected complete finite XYZ in mm for structural endpoints.');
        }
        if(!Array.isArray(op.obstacleIds)||op.obstacleIds.length<1||op.obstacleIds.length>8||
          !op.obstacleIds.every(validId)||op.obstacleIds.includes(op.elementId)||new Set(op.obstacleIds).size!==op.obstacleIds.length)
          throw new Error('Supply 1..8 distinct reviewed obstacle IDs other than the member.');
        break;
      }
      case 'create_structural_beam': case 'create_isolated_foundation': validateStructuralElement(op); break;
      case 'create_wall_foundation': validateWallFoundation(op); break;
      case 'create_rebar_set': case 'create_rebar_stirrup': validateRebarCreation(op); break;
      case 'create_ceiling': validateCeilingCreation(op); break;
      case 'create_material': case 'duplicate_material': validateMaterialCreation(op); break;
      case 'assign_material': validateMaterialAssignment(op); break;
      case 'set_compound_layer_material': validateCompoundLayerMaterial(op); break;
      case 'join_geometry': {
        const allowedJoin = new Set(['operationType','id','dependencies','firstElementId','secondElementId','action','ignoreAlreadyJoined','skipIfUnjoinable','ensureFirstCutting']);
        if (Object.keys(op).some(k => !allowedJoin.has(k))) throw new Error('join_geometry contains unsupported fields.');
        requireField(op,'firstElementId'); requireField(op,'secondElementId');
        if (String(op.firstElementId) === String(op.secondElementId)) throw new Error('join_geometry requires two distinct elements.');
        if (op.action !== undefined && !['join','unjoin','switch_order','ensure_first_cuts'].includes(op.action)) throw new Error('join_geometry action must be join, unjoin, switch_order, or ensure_first_cuts.');
        if (op.ignoreAlreadyJoined !== undefined && typeof op.ignoreAlreadyJoined !== 'boolean') throw new Error('join_geometry ignoreAlreadyJoined must be a boolean.');
        if (op.skipIfUnjoinable !== undefined && typeof op.skipIfUnjoinable !== 'boolean') throw new Error('join_geometry skipIfUnjoinable must be a boolean.');
        if (op.ensureFirstCutting !== undefined) {
          if (typeof op.ensureFirstCutting !== 'boolean') throw new Error('join_geometry ensureFirstCutting must be a boolean.');
          if (op.ensureFirstCutting && (op.action === 'unjoin' || op.action === 'switch_order')) throw new Error(`join_geometry ensureFirstCutting cannot be true with action '${op.action}'.`);
          if (!op.ensureFirstCutting && op.action === 'ensure_first_cuts') throw new Error("join_geometry ensureFirstCutting cannot be false with action 'ensure_first_cuts'.");
        }
        break;
      }
      case 'create_footprint_roof': validateRoofCreation(op); break;
      case 'create_text_note': case 'create_detail_line': validateAnnotationCreation(op); break;
      case 'create_cable_tray': case 'create_conduit': validateElectricalRun(op); break;
      case 'change_titleblock_type': validateTitleBlockChange(op); break;
      case 'change_hosted_opening_type':
        if (!Number.isSafeInteger(op.elementId) || op.elementId <= 0 || !Number.isSafeInteger(op.typeId) || op.typeId <= 0 ||
            Object.keys(op).some(key => !['operationType', 'id', 'dependencies', 'elementId', 'typeId', 'allowSizeChange', 'requireFlushFrame', 'expectedWindowFrameNormalOffsetMm'].includes(key)) ||
            (Object.hasOwn(op,'allowSizeChange') && typeof op.allowSizeChange !== 'boolean') ||
            (Object.hasOwn(op,'requireFlushFrame') && typeof op.requireFlushFrame !== 'boolean') ||
            (Object.hasOwn(op,'expectedWindowFrameNormalOffsetMm') &&
              (!Number.isFinite(op.expectedWindowFrameNormalOffsetMm) || Math.abs(op.expectedWindowFrameNormalOffsetMm)>100 ||
               op.allowSizeChange===true || op.requireFlushFrame===true)))
          throw new Error('change_hosted_opening_type requires explicit existing elementId and typeId and optional boolean allowSizeChange; an expected window-frame offset requires the unchanged aperture and excludes flush-door verification.');
        break;
      case 'create_wall':
        requireField(op,'wallTypeId');
        if (op.profile !== undefined) {
          for (const forbidden of ['start','end','heightMm','offsetMm','topLevelId','topOffsetMm','locationLine']) {
            if (op[forbidden] !== undefined) throw new Error(`create_wall profile mode cannot be combined with '${forbidden}'.`);
          }
          if (!Array.isArray(op.profile) || op.profile.length < 3 || op.profile.length > 256)
            throw new Error('create_wall profile must be an array of 3..256 XYZ points.');
          for (const p of op.profile) {
            point(p);
            if (p.zMm === undefined) throw new Error('Every create_wall profile point requires explicit xMm, yMm, and zMm.');
          }
        } else {
          point(op.start); point(op.end);
          if (op.topLevelId !== undefined) {
            if (op.heightMm !== undefined) number(op,'heightMm',true);
            if (op.topOffsetMm !== undefined) number(op,'topOffsetMm');
          } else {
            number(op,'heightMm',true);
          }
        }
        for (const jf of ['disallowJoin','disallowJoinStart','disallowJoinEnd']) {
          if (op[jf] !== undefined && typeof op[jf] !== 'boolean') throw new Error(`create_wall: ${jf} must be a boolean.`);
        }
        for (const jt of ['joinTypeStart','joinTypeEnd']) {
          if (op[jt] !== undefined && !['abut','miter','square_off'].includes(op[jt])) throw new Error(`create_wall: ${jt} must be abut, miter, or square_off.`);
        }
        if (op.locationLine !== undefined && !['WallCenterline','CoreCenterline','FinishFaceExterior','FinishFaceInterior','CoreFaceExterior','CoreFaceInterior'].includes(op.locationLine)) {
          throw new Error('create_wall: invalid locationLine.');
        }
        if (op.topologyPriority !== undefined) number(op,'topologyPriority');
        break;
      case 'configure_curtain_wall_type': {
        commercialId(op, 'wallTypeId');
        const layouts = ['none','fixed_distance','fixed_number','maximum_spacing','minimum_spacing'];
        const joins = ['not_defined','vertical_continuous','horizontal_continuous','border_and_vertical_continuous','border_and_horizontal_continuous'];
        const typeIds = ['verticalInteriorMullionTypeId','verticalBorder1MullionTypeId','verticalBorder2MullionTypeId',
          'horizontalInteriorMullionTypeId','horizontalBorder1MullionTypeId','horizontalBorder2MullionTypeId','curtainPanelTypeId'];
        for (const field of typeIds) if (op[field] !== undefined && op[field] !== null) commercialId(op, field);
        const settings = [...typeIds, 'verticalGridLayout','horizontalGridLayout','verticalGridSpacingMm','horizontalGridSpacingMm','automaticallyEmbed','joinCondition'];
        if (!settings.some(field => Object.hasOwn(op, field)) ||
            Object.keys(op).some(field => !['operationType','id','dependencies','wallTypeId',...settings].includes(field)))
          throw new Error('configure_curtain_wall_type: requires supported settings and rejects unknown fields.');
        for (const lf of ['verticalGridLayout','horizontalGridLayout']) {
          if (op[lf] !== undefined && !layouts.includes(op[lf])) throw new Error(`configure_curtain_wall_type: invalid ${lf}.`);
        }
        for (const sf of ['verticalGridSpacingMm','horizontalGridSpacingMm']) {
          if (op[sf] !== undefined) { number(op, sf, true); if (op[sf] < 100 || op[sf] > 30000) throw new Error(`configure_curtain_wall_type: ${sf} must be in [100, 30000].`); }
        }
        if (op.automaticallyEmbed !== undefined && typeof op.automaticallyEmbed !== 'boolean') throw new Error('configure_curtain_wall_type: automaticallyEmbed must be boolean.');
        if (op.joinCondition !== undefined && !joins.includes(op.joinCondition)) throw new Error('configure_curtain_wall_type: invalid joinCondition.');
        break;
      }
      case 'configure_railing_type': {
        commercialId(op, 'railingTypeId');
        const typeIds = ['topRailMaterialId','handRailMaterialId','balusterMaterialId'];
        const settings = [...typeIds, 'topRailHeightMm','useTopRail','topRailTransitions'];
        for (const field of typeIds) if (op[field] !== undefined) commercialId(op, field);
        if (!settings.some(field => Object.hasOwn(op, field)) ||
            Object.keys(op).some(field => !['operationType','id','dependencies','railingTypeId','isolateSubTypes',...settings].includes(field)))
          throw new Error('configure_railing_type: requires supported settings and rejects unknown fields.');
        if (op.topRailHeightMm !== undefined) { number(op, 'topRailHeightMm', true); if (op.topRailHeightMm < 300 || op.topRailHeightMm > 3000) throw new Error('configure_railing_type: topRailHeightMm must be in [300, 3000].'); }
        if (op.useTopRail !== undefined && typeof op.useTopRail !== 'boolean') throw new Error('configure_railing_type: useTopRail must be boolean.');
        if (op.topRailTransitions !== undefined && !['none','gooseneck','simple'].includes(op.topRailTransitions)) throw new Error('configure_railing_type: topRailTransitions must be none, gooseneck, or simple.');
        if (op.isolateSubTypes !== undefined && typeof op.isolateSubTypes !== 'boolean') throw new Error('configure_railing_type: isolateSubTypes must be boolean.');
        break;
      }
      case 'create_railing': {
        const allowedRail = new Set(['operationType','id','dependencies','railingTypeId','levelId','path','offsetMm','flip']);
        if (Object.keys(op).some(k => !allowedRail.has(k))) throw new Error('create_railing contains unsupported fields.');
        requireField(op,'railingTypeId'); requireField(op,'levelId');
        if (!Array.isArray(op.path) || op.path.length < 2 || op.path.length > 128)
          throw new Error('create_railing path requires 2..128 points.');
        op.path.forEach(point);
        for (let i = 0; i < op.path.length - 1; i++) {
          const dx = op.path[i+1].xMm - op.path[i].xMm, dy = op.path[i+1].yMm - op.path[i].yMm;
          if (Math.hypot(dx, dy) < 1) throw new Error(`create_railing path segment ${i} is shorter than 1 mm.`);
        }
        if (op.offsetMm !== undefined) number(op,'offsetMm');
        if (op.flip !== undefined && typeof op.flip !== 'boolean') throw new Error('create_railing flip must be a boolean.');
        break;
      }
      case 'move_elements': case 'copy_elements': {
        if (!Array.isArray(op.elementIds) || op.elementIds.length < 1 || op.elementIds.length > 200)
          throw new Error(`${op.operationType}: elementIds requires 1..200 entries.`);
        point(op.translation);
        const t = op.translation;
        if (Math.hypot(t.xMm, t.yMm, t.zMm ?? 0) < 0.01) throw new Error(`${op.operationType}: translation magnitude must be >= 0.01 mm.`);
        break;
      }
      case 'rotate_elements': {
        if (!Array.isArray(op.elementIds) || op.elementIds.length < 1 || op.elementIds.length > 200)
          throw new Error('rotate_elements: elementIds requires 1..200 entries.');
        point(op.origin);
        number(op,'angleDegrees');
        if (Math.abs(op.angleDegrees) < 1e-6 || Math.abs(op.angleDegrees) > 360) throw new Error('rotate_elements: angleDegrees must be non-zero in [-360, 360].');
        break;
      }
      case 'mirror_elements': {
        if (!Array.isArray(op.elementIds) || op.elementIds.length < 1 || op.elementIds.length > 200)
          throw new Error('mirror_elements: elementIds requires 1..200 entries.');
        point(op.planeOrigin);
        if (!op.planeNormal || typeof op.planeNormal !== 'object') throw new Error('mirror_elements: planeNormal is required.');
        number(op.planeNormal,'x'); number(op.planeNormal,'y'); number(op.planeNormal,'z');
        if (Math.hypot(op.planeNormal.x, op.planeNormal.y, op.planeNormal.z) < 1e-6) throw new Error('mirror_elements: planeNormal must be non-zero.');
        if (op.copy !== undefined && typeof op.copy !== 'boolean') throw new Error('mirror_elements: copy must be a boolean.');
        break;
      }
      case 'paint_face': {
        requireField(op,'elementId');
        const act = op.action ?? 'paint';
        if (!['paint','remove'].includes(act)) throw new Error('paint_face: action must be paint or remove.');
        if (act === 'paint') requireField(op,'materialId');
        const filt = op.faceFilter ?? 'exterior';
        if (!['exterior','interior','top','bottom','all','normal'].includes(filt)) throw new Error('paint_face: invalid faceFilter.');
        if (filt === 'normal') {
          if (!op.normal || typeof op.normal !== 'object') throw new Error('paint_face: normal vector required when faceFilter=normal.');
          number(op.normal,'x'); number(op.normal,'y'); number(op.normal,'z');
        }
        if (op.skipUnpaintableFaces !== undefined && typeof op.skipUnpaintableFaces !== 'boolean')
          throw new Error('paint_face: skipUnpaintableFaces must be a boolean.');
        break;
      }
      case 'create_fill_pattern': validateFillPatternCreation(op); break;
      case 'set_material_appearance':
        requireField(op,'materialId');
        if (op.syncAppearanceAsset !== undefined && typeof op.syncAppearanceAsset !== 'boolean')
          throw new Error('set_material_appearance: syncAppearanceAsset must be a boolean.');
        if (op.surfacePatternSpec !== undefined) {
          if (op.surfaceForegroundPatternId !== undefined)
            throw new Error('set_material_appearance: cannot combine surfaceForegroundPatternId and surfacePatternSpec.');
          const sp = op.surfacePatternSpec;
          if (!sp || typeof sp !== 'object' || Array.isArray(sp) || typeof sp.name !== 'string' || !sp.name.trim())
            throw new Error('set_material_appearance: surfacePatternSpec.name must be a non-empty string.');
          if (sp.target !== undefined && !['model','drafting'].includes(sp.target))
            throw new Error('set_material_appearance: surfacePatternSpec.target must be model or drafting.');
          if (typeof sp.spacingMm !== 'number' || !Number.isFinite(sp.spacingMm) || sp.spacingMm < 0.5 || sp.spacingMm > 5000)
            throw new Error('set_material_appearance: surfacePatternSpec.spacingMm must be in [0.5, 5000].');
        }
        break;
      case 'set_compound_layer_width':
        requireField(op,'typeId');
        if (!Number.isInteger(op.layerIndex) || op.layerIndex < 0 || op.layerIndex > 64)
          throw new Error('set_compound_layer_width: layerIndex must be an integer in [0, 64].');
        number(op,'widthMm',true);
        if (op.widthMm > 5000) throw new Error('set_compound_layer_width: widthMm must be <= 5000.');
        break;
      case 'set_compound_layers':
        commercialId(op,'typeId');
        if (Object.keys(op).some(field => !['operationType','id','dependencies','typeId','layers'].includes(field)))
          throw new Error('set_compound_layers: unsupported field.');
        if (!Array.isArray(op.layers) || op.layers.length < 1 || op.layers.length > 20)
          throw new Error('set_compound_layers: layers requires 1..20 entries.');
        for (const l of op.layers) {
          if (!['Structure','Substrate','ThermalAir','Membrane','Finish1','Finish2'].includes(l?.function))
            throw new Error('set_compound_layers: invalid layer function.');
          if (Object.keys(l).some(field => !['function','widthMm','materialId','isCore'].includes(field)))
            throw new Error('set_compound_layers: unsupported layer field.');
          if (l.materialId !== undefined && l.materialId !== null) commercialId(l, 'materialId');
          number(l, 'widthMm');
          if (l.function === 'Membrane' && l.widthMm !== 0)
            throw new Error('set_compound_layers: membrane widthMm must be 0.');
          if (l.function !== 'Membrane' && (l.widthMm <= 0 || l.widthMm > 5000))
            throw new Error('set_compound_layers: non-membrane widthMm must be in (0, 5000].');
          if (l.isCore !== undefined && typeof l.isCore !== 'boolean')
            throw new Error('set_compound_layers: isCore must be boolean.');
        }
        if (op.layers.map((layer, index) => layer.isCore ? index : -1).filter(index => index >= 0)
            .some((index, i, core) => i > 0 && index !== core[i - 1] + 1))
          throw new Error('set_compound_layers: isCore layers must form a contiguous range.');
        break;
      case 'create_direct_shape':
        requireField(op,'category');
        if (!Array.isArray(op.boundary) || op.boundary.length < 3 || op.boundary.length > 256)
          throw new Error('create_direct_shape: boundary requires 3..256 XYZ points.');
        op.boundary.forEach(p => { point(p); if (p.zMm === undefined) throw new Error('create_direct_shape: every boundary point needs zMm.'); });
        number(op,'extrusionDepthMm',true);
        break;
      case 'edit_slab_shape':
        requireField(op,'elementId');
        if (op.reset === undefined && op.points === undefined) throw new Error('edit_slab_shape requires reset and/or points.');
        if (op.points !== undefined) {
          if (!Array.isArray(op.points) || op.points.length < 1 || op.points.length > 128)
            throw new Error('edit_slab_shape: points requires 1..128 XYZ points.');
          op.points.forEach(p => { point(p); if (p.zMm === undefined) throw new Error('edit_slab_shape: every point needs zMm.'); });
        }
        break;
      case 'create_toposolid':
        requireField(op,'toposolidTypeId'); requireField(op,'levelId');
        if (!Array.isArray(op.boundary) || op.boundary.length < 3 || op.boundary.length > 256)
          throw new Error('create_toposolid: boundary requires 3..256 points.');
        op.boundary.forEach(point);
        if (op.points !== undefined) {
          if (!Array.isArray(op.points) || op.points.length > 500) throw new Error('create_toposolid: points max 500.');
          op.points.forEach(p => { point(p); if (p.zMm === undefined) throw new Error('create_toposolid: every elevation point needs zMm.'); });
        }
        break;
      case 'create_room_separation':
        requireField(op,'viewId');
        if (!Array.isArray(op.path) || op.path.length < 2 || op.path.length > 128)
          throw new Error('create_room_separation: path requires 2..128 points.');
        op.path.forEach(point);
        break;
      case 'create_model_line':
        point(op.start); point(op.end);
        if (op.start.zMm === undefined || op.end.zMm === undefined) throw new Error('create_model_line: start and end require explicit zMm.');
        break;
      case 'create_filled_region':
        requireField(op,'viewId'); requireField(op,'filledRegionTypeId');
        if (!Array.isArray(op.boundary) || op.boundary.length < 3 || op.boundary.length > 256)
          throw new Error('create_filled_region: boundary requires 3..256 points.');
        op.boundary.forEach(point);
        break;
      case 'create_view_3d':
        requireField(op,'name');
        if (op.perspective !== undefined && typeof op.perspective !== 'boolean') throw new Error('create_view_3d: perspective must be boolean.');
        break;
      case 'create_coordination_heatmap_view': validateWave2HeatmapView(op); break;
      case 'create_drawing_projection': validateDrawingProjection(op); break;
      case 'create_drawing_dimension': validateDrawingDimension(op); break;
      case 'create_view_section':
        requireField(op,'name');
        point(op.start); point(op.end);
        number(op,'minZMm'); number(op,'maxZMm'); number(op,'depthMm',true);
        if (op.maxZMm - op.minZMm < 10) throw new Error('create_view_section: maxZMm must exceed minZMm by >= 10 mm.');
        break;
      case 'connect_mixed_tray_tee_outward': {
        const exact=(v,fields,optional=[])=>v&&typeof v==='object'&&!Array.isArray(v)&&fields.every(k=>Object.hasOwn(v,k))&&
          Object.keys(v).every(k=>fields.includes(k)||optional.includes(k));
        const xyz=x=>Array.isArray(x)&&x.length===3&&x.every(Number.isFinite);
        const id=x=>Number.isSafeInteger(x)&&x>0;
        const ix=x=>Number.isSafeInteger(x)&&x>=0;
        if(!exact(op,['operationType','symbolId','knot','legs','minClearanceMm'],['registeredPartition','expectedMetadataIds','connectedMain'])||
           !id(op.symbolId)||!xyz(op.knot)||!Number.isFinite(op.minClearanceMm)||op.minClearanceMm<2200||
           !Array.isArray(op.legs)||op.legs.length!==3||
           (!Object.hasOwn(op,"connectedMain")&&new Set(op.legs.map(l=>l?.anchorElementId)).size!==3)||
           op.legs.some(l=>!exact(l,['anchorElementId','anchorConnectorId','waypoints'])||!id(l.anchorElementId)||
             !ix(l.anchorConnectorId)||!Array.isArray(l.waypoints)||l.waypoints.length>12||!l.waypoints.every(xyz)))
          throw new Error('Port-led tray requires one symbol, exact 3 open anchors and bounded coordinate legs.');
        if(Object.hasOwn(op,'connectedMain')){
          const m=op.connectedMain,[a,b,c]=op.legs;
          if(!exact(m,['retainedPeerId','retainedPeerConnectorId','movedPeerId','movedPeerConnectorId'],['branchRetractionMm','pairedBorrow'])||
             (Object.hasOwn(m,"branchRetractionMm")&&(!Number.isFinite(m.branchRetractionMm)||m.branchRetractionMm<1||m.branchRetractionMm>(m.pairedBorrow?2000:300)))||
             (Object.hasOwn(m,'pairedBorrow')&&(()=>{
               const q=m.pairedBorrow;
               return !exact(q,['donorId','supportId','linkId','deckId','segment','seamShiftMm'])||
                 !Object.hasOwn(m,'branchRetractionMm')||![q.donorId,q.supportId,q.linkId,q.deckId,q.segment].every(id)||
                 q.segment<2||q.segment>c.waypoints.length||!Number.isFinite(q.seamShiftMm)||q.seamShiftMm<1||q.seamShiftMm>1000||
                 new Set([m.retainedPeerId,m.movedPeerId,a.anchorElementId,c.anchorElementId,q.donorId,q.supportId,q.linkId]).size!==7;
             })())||
             !id(m.retainedPeerId)||!id(m.movedPeerId)||!ix(m.retainedPeerConnectorId)||!ix(m.movedPeerConnectorId)||
             new Set([m.retainedPeerId,m.movedPeerId,a.anchorElementId,c.anchorElementId]).size!==4||
             a.anchorElementId!==b.anchorElementId||a.anchorConnectorId===b.anchorConnectorId||
             a.waypoints.length||b.waypoints.length||(op.registeredPartition&&op.registeredPartition.leg<2))
            throw new Error('Connected tray main requires exact two far peers and a distinct open branch.');
        }
        if(Object.hasOwn(op,'expectedMetadataIds')){
          const q=op.expectedMetadataIds;
          if(!Array.isArray(q)||q.length<1||q.length>6||!q.every(id)||new Set(q).size!==q.length||
            q.includes(op.symbolId)||op.legs.some(l=>q.includes(l.anchorElementId)))
            throw new Error('Port-led tray metadata proof accepts only 1–6 unique, distinct exact IDs.');
        }
        const r=op.registeredPartition;
        if(Object.hasOwn(op,'registeredPartition')&&(!exact(r,['leg','segment','linkInstanceId','linkedHostId','registrationId'])||
           !ix(r.leg)||r.leg>=3||!ix(r.segment)||r.segment>op.legs[r.leg].waypoints.length||
           !id(r.linkInstanceId)||!id(r.linkedHostId)||typeof r.registrationId!=='string'||r.registrationId.trim()!==r.registrationId||
           !r.registrationId||r.registrationId.length>100))throw new Error('Port-led tray wall registration must identify the exact leg and stock segment.');
        break;
      }
      case 'set_view_display':
        if(op.hideClutterCategories!==undefined&&(!Array.isArray(op.hideClutterCategories)||op.hideClutterCategories.length<1||
          op.hideClutterCategories.length>2||new Set(op.hideClutterCategories).size!==op.hideClutterCategories.length||
          op.hideClutterCategories.some(x=>!['OST_Sections','OST_CLines'].includes(x))))throw new Error('Invalid reviewed view clutter categories.');
        requireField(op,'viewId');
        if (op.displayStyle === undefined && op.detailLevel === undefined && op.sectionBox === undefined &&
            op.hideElementIds === undefined && op.unhideElementIds === undefined && op.elementOverrides === undefined && op.hideClutterCategories === undefined)
          throw new Error('set_view_display requires at least one setting.');
        break;
      case 'create_pipe': case 'create_duct':
        point(op.start); point(op.end);
        if (op.operationType === 'create_pipe') { requireField(op,'pipeTypeId'); requireField(op,'systemTypeId'); number(op,'diameterMm',true); }
        if (op.operationType === 'create_duct') { requireField(op,'ductTypeId'); requireField(op,'systemTypeId'); validateDuctDimensions(op); }
        if (op.elbowTakeoutPreflight !== undefined) {
          const proof = op.elbowTakeoutPreflight;
          const allowedTarget = op.operationType === 'create_pipe' ||
            (op.operationType === 'create_duct' && op.diameterMm === undefined);
          if (!allowedTarget || !proof || typeof proof !== 'object' ||
              Object.keys(proof).length !== 2 || !['start','end'].every(side => {
                const e = proof[side], d = e?.outsideDirection;
                return e && typeof e === 'object' && Object.keys(e).length === 3 &&
                    Number.isSafeInteger(e.fittingId) && e.fittingId > 0 &&
                    Number.isInteger(e.segmentSideConnectorId) && e.segmentSideConnectorId >= 0 &&
                    e.segmentSideConnectorId <= 2147483647 &&
                    d && typeof d === 'object' && Object.keys(d).length === 3 &&
                    [d.x,d.y,d.z].every(Number.isFinite) && Math.hypot(d.x,d.y,d.z) > 1e-9;
              }))
            throw new Error('elbowTakeoutPreflight requires two exact native elbow witnesses on create_pipe or rectangular create_duct.');
        }
        break;
      case 'create_floor':
        if (!Array.isArray(op.boundary) || op.boundary.length < 3) throw new Error('Floor needs at least three boundary points.');
        if (op.offsetMm !== undefined) number(op, 'offsetMm');
        if (op.structural !== undefined && typeof op.structural !== 'boolean') throw new Error('create_floor: structural must be a boolean.');
        if (op.innerLoops !== undefined) {
          if (!Array.isArray(op.innerLoops) || op.innerLoops.length > 32) throw new Error('create_floor: innerLoops must be an array of at most 32 loops.');
          for (const loop of op.innerLoops) {
            if (!Array.isArray(loop) || loop.length < 3) throw new Error('create_floor: each innerLoop needs 3+ points.');
            loop.forEach(point);
          }
        }
        requireField(op,'floorTypeId'); op.boundary.forEach(point); break;
      case 'create_opening': validateOpening(op); break;
      case 'create_room': validateRoomIdentity(op); point(op); break;
      case 'create_stair': validateStair(op); break;
      case 'replace_floor_profile_join': if(operations.length!==1)throw new Error('Floor identity replacement must be a standalone atomic operation.'); validateFloorProfileReplacement(op); break;
      case 'repair_floor_profile_join': if(operations.length!==1)throw new Error('Floor sketch repair must be a standalone atomic operation.'); validateFloorProfileRepair(op); break;
      case 'duplicate_mep_insulation_type': requireField(op,'sourceTypeId'); requireField(op,'materialId'); requireField(op,'name'); break;
      case 'duplicate_type': requireField(op,'sourceTypeId'); requireField(op,'name'); break;
      case 'refresh_qa_coordination_view': {
        const groups=['mainElementIds','sleeveElementIds','newElementIds','openElementIds'];
        const ids=groups.flatMap(k=>op[k]??[]);
        if(Object.keys(op).some(k=>!['operationType','id','dependencies',...groups].includes(k)) ||
           groups.some(k=>op[k]!==undefined&&(!Array.isArray(op[k])||op[k].length>2000)) ||
           new Set(ids).size!==ids.length||ids.some(n=>!Number.isSafeInteger(n)||n<=0))
          throw new Error('QA highlight groups must use distinct exact native ids.');
        break;
      }
      case 'place_qa_issue_markers': case 'clear_qa_issue_markers': {
        const placing=op.operationType==='place_qa_issue_markers';
        if(!Number.isSafeInteger(op.viewId)||op.viewId<=0||typeof op.batchId!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(op.batchId)||
           Object.keys(op).some(k=>!['operationType','id','dependencies','viewId','batchId',...(placing?['markers']:[])].includes(k)))
          throw new Error('Exact QA view and batch required.');
        if(placing){
          const list=op.markers;
          if(!Array.isArray(list)||list.length<1||list.length>200||list.some(m=>!m||Object.keys(m).length!==5||
            !Number.isSafeInteger(m.number)||m.number<=0||m.number>2147483647||typeof m.reason!=='string'||m.reason.length>256||!m.reason.trim()||
            /[\u0000-\u001f\u007f-\u009f]/.test(m.reason)||['xMm','yMm','zMm'].some(k=>!Number.isFinite(m[k])||Math.abs(m[k])>1e7))||
            new Set(list.map(m=>m.number)).size!==list.length)
            throw new Error('QA marker points/reasons must be bounded and have unique numbers.');
        }
        break;
      }
      case 'rollback_ai_batch':
        if (!/^[a-f0-9]{32}$/i.test(op.batchId??'')||Object.keys(op).some(k=>!['operationType','batchId'].includes(k)))
          throw new Error('Exact batchId required without additional fields.');
        break;
      case 'delete_element': requireField(op,'elementId'); break;
      case 'set_parameter': requireField(op,'elementId'); requireField(op,'parameter'); requireField(op,'value'); break;
      case 'create_circuit':
        if (!Array.isArray(op.elementIds) || !op.elementIds.length) throw new Error('A circuit needs elementIds.');
        requireField(op,'panelId'); break;
      case 'place_duct_end_cap':
        ['elementId','symbolId','portIndex','cadTerminalRef'].forEach(f=>requireField(op,f));
        if(!Number.isSafeInteger(op.portIndex)||op.portIndex<0||op.portIndex>2147483647||
            typeof op.cadTerminalRef!=='string'||!op.cadTerminalRef.trim()||op.cadTerminalRef.length>128||/[\x00-\x1f\x7f]/.test(op.cadTerminalRef))
          throw new Error('End cap requires an exact native connector and positive CAD terminal reference.');
        break;
      case 'create_room_finishes': case 'split_multilayer_wall': case 'split_multilayer_floor': case 'excavate_toposolid': validateArchitectureFinishSiteOperation(op); break;
      case 'create_family_legend': validateLegendGenerationOperation(op); break;
      case 'create_wire': ['firstElementId','secondElementId','viewId','wireTypeId'].forEach(f => requireField(op,f)); break;
      case 'create_view_plan': requireField(op,'viewFamilyTypeId'); break;
      case 'create_sheet':
        ['number','name'].forEach(f => requireField(op,f));
        if(typeof op.number!=='string'||!op.number.trim())throw new Error('A new sheet number must be explicit nonblank text.');
        if(newSheetNumbers.has(op.number))throw new Error('Duplicate new sheet number in one plan: '+op.number);
        newSheetNumbers.add(op.number);break;
      case 'create_schedule': ['category','fields'].forEach(f => requireField(op,f)); break;
      case 'create_panel_schedule': requireField(op,'panelId'); break;
      case 'configure_view': {
        ['viewId','referenceViewId'].forEach(f=>requireField(op,f));
        if(op.viewportId!==undefined){if(movedPlacements.has(op.viewportId))throw new Error('A drawing placement cannot be recentered and moved twice in one plan.');movedPlacements.add(op.viewportId);}
        const allowed=['viewRange','crop','discipline','lightingCategories','displayStyle','detailLevel','partsVisibility'];
        if(!Array.isArray(op.settings)||!op.settings.length||op.settings.some(s=>!allowed.includes(s))||new Set(op.settings).size!==op.settings.length)throw new Error('Provide explicit known unique view settings.');
        if(op.discipline!==undefined&&(!op.settings.includes('discipline')||!['Architectural','Structural','Mechanical','Electrical','Plumbing','Coordination'].includes(op.discipline)))throw new Error('Unknown or unrequested discipline.');
        if((op.viewportId!==undefined)!==(op.paperPoint!==undefined))throw new Error('Viewport recentering requires viewportId and paperPoint together.');
        if(op.paperPoint){point(op.paperPoint);if(op.paperPoint.zMm!==undefined&&op.paperPoint.zMm!==0)throw new Error('Paper points require zero Z.');}
        validateCropBounds(op);
        if(op.parameters!==undefined)throw new Error('Configure view does not accept ignored parameter maps.');
        break;
      }
      case 'create_tag': validateAnnotationInput(op); requireField(op,'elementId'); requireField(op,'viewId'); point(op);
        if(Object.hasOwn(op,'leader')&&typeof op.leader!=='boolean')throw new Error('create_tag: leader must be an explicit boolean.');
        break;
      case 'create_dimension': validateAnnotationInput(op); requireField(op,'viewId'); point(op.start); point(op.end); break;
      case 'place_viewport': ['sheetId','viewId'].forEach(f => requireField(op,f)); point(op); break;
      case 'move_drawing_placement': {
        const {operationType,id,dependencies,...row}=op;
        drawingPlacementMoveSchema.parse(row);parseDrawingPlacementInput({placementMoves:[row]});
        if(dependencies!==undefined&&(!Array.isArray(dependencies)||dependencies.length>1000||dependencies.some(value=>typeof value!=='string'||!value.trim()||value.length>80)))throw new Error('Movement dependencies require explicit operation IDs.');
        if(movedPlacements.has(row.placementId))throw new Error('An existing placement may move only once per plan.');
        movedPlacements.add(row.placementId);break;
      }
      case 'move_viewport_label': {
        const {operationType,id,dependencies,...row}=op;
        viewportLabelMoveSchema.parse(row);parseDrawingPlacementInput({viewportLabelMoves:[row]});
        if(dependencies!==undefined&&(!Array.isArray(dependencies)||dependencies.length>1000||dependencies.some(value=>typeof value!=='string'||!value.trim()||value.length>80)))throw new Error('Viewport label dependencies require explicit operation IDs.');
        if(movedPlacements.has(row.viewportId))throw new Error('A viewport cannot be moved and have its label moved twice in one plan.');
        movedPlacements.add(row.viewportId);break;
      }
      case 'create_fitting': case 'connect_elements': for(const prefix of validateConnectionTopology(op))validateConnectorSelection(op,prefix); break;
    }
  }
  validatePortReservations(normalized);
  validateTitleBlockChangePlan(normalized);
  validateArchitectureTypeCopyPlan(normalized);
  validateWallFoundationPlan(normalized);
  validateRebarPlan(normalized);
  validateCeilingPlan(normalized);
  validateMaterialPlan(normalized);
  validateRoofPlan(normalized);
  validateAnnotationCreationPlan(normalized);
  validateElectricalRunPlan(normalized);
  return operations;
}

export function workflowOperations(name, input = {}) {
  const ops = [];
  const add = (rows, type, prefix) => (rows || []).forEach((row,index) => ops.push({ ...row, operationType: type, id: row.id || `${prefix}${index + 1}` }));
  const placements = (rows,prefix,category) => add((rows || []).map(r => ({...r})), 'create_family_instance',prefix);
  const architecturePlacements = (rows,prefix,category) => placements((rows||[]).map(row=>{
    if(row.category!==undefined&&row.category!==category)throw new Error('Architecture placement category differs from its explicit door/window list.');
    return {...row,category};
  }),prefix,category);
  if (name === 'lighting.full' || name === 'lighting.place') {
    add(input.typeCopies,'duplicate_type','type');
    placements(input.panels,'panel','OST_ElectricalEquipment');
    placements(input.lights,'light','OST_LightingFixtures');
    placements(input.switches,'switch','OST_LightingDevices');
    add(input.parameterChanges,'set_parameter','param');
    add(input.circuits,'create_circuit','circuit');
    add(input.views,'create_view_plan','view');
    add(input.viewConfigurations,'configure_view','viewConfiguration');
    add(input.wires,'create_wire','wire');
    add(input.schedules,'create_schedule','schedule');
    add(input.panelSchedules,'create_panel_schedule','panelSchedule');
    add(input.sheets,'create_sheet','sheet');
    add(input.viewports,'place_viewport','viewport');
  } else if (name === 'electrical.circuit') {
    ops.push(...electricalCircuitOperations(input));
  } else if (name === 'electrical.wire') {
    ops.push(...electricalWireOperations(input));
  } else if (name === 'electrical.sheet') {
    ops.push(...electricalSheetOperations(input));
  } else if (name === 'architecture.stairs') {
    if(Object.keys(input).some(key=>key!=='stairs'))throw new Error('architecture.stairs accepts only explicit stairs input.');
    add(input.stairs,'create_stair','stair');
  } else if (name === 'architecture.rooms') {
    add(input.rooms,'create_room','room');
    add(input.views,'create_view_plan','view');
    add(input.schedules,'create_schedule','schedule');
    add(input.sheets,'create_sheet','sheet');
    add(input.viewports,'place_viewport','viewport');
  } else if (name === 'openings.create') {
    if(Object.keys(input).some(key=>key!=='openings')||!Array.isArray(input.openings)||!input.openings.length)throw new Error('openings.create requires only an explicit nonempty openings array.');
    add(input.openings,'create_opening','opening');
  } else if (name === 'architecture.openings') {
    ops.push(...architectureTypeCopyOperations({typeCopies:input.typeCopies}));
    architecturePlacements(input.doors,'door','OST_Doors'); architecturePlacements(input.windows,'window','OST_Windows');
    add(input.schedules,'create_schedule','schedule'); add(input.sheets,'create_sheet','sheet'); add(input.viewports,'place_viewport','viewport');
  } else if (name === 'architecture.documentation') {
    ops.push(...drawingPlacementOperations({placementMoves:input.placementMoves,viewportLabelMoves:input.viewportLabelMoves}));
    ops.push(...titleBlockChangeOperations({titleBlockChanges:input.titleBlockChanges}));
    add(input.views,'create_view_plan','view');
    add(input.viewConfigurations,'configure_view','viewConfiguration');
    add(input.schedules,'create_schedule','schedule');
    add(input.panelSchedules,'create_panel_schedule','panelSchedule');
    add(input.sheets,'create_sheet','sheet');
    add(input.viewports,'place_viewport','viewport');
  } else if (name === 'structure.build') {
    if(Object.keys(input).some(key=>!['columns','beams','isolatedFoundations','wallFoundations','floors','joins','documentIdentity','expectedRevision'].includes(key)))throw new Error('structure.build accepts only columns, beams, isolatedFoundations, wallFoundations, floors and joins with optional matching document pins.');
    for(const key of ['columns','beams','isolatedFoundations','wallFoundations','floors','joins'])if(input[key]!==undefined&&(!Array.isArray(input[key])||input[key].length>1000))throw new Error(key+' requires a bounded array.');
    add(input.columns,'create_structural_column','column');
    add(input.beams,'create_structural_beam','beam');
    add(input.isolatedFoundations,'create_isolated_foundation','foundation');
    add(input.wallFoundations,'create_wall_foundation','wallFoundation');
    add(input.floors,'create_floor','slab');
    add(input.joins,'join_geometry','join');
  } else if (name === 'structure.reinforcement') {
    if(Object.keys(input).some(key=>!['rebarSets','stirrups','documentIdentity','expectedRevision'].includes(key)))throw new Error('structure.reinforcement accepts only rebarSets and stirrups with optional matching document pins.');
    for(const key of ['rebarSets','stirrups'])if(input[key]!==undefined&&(!Array.isArray(input[key])||input[key].length>1000))throw new Error(key+' requires a bounded array.');
    add(input.rebarSets,'create_rebar_set','rebarSet');add(input.stirrups,'create_rebar_stirrup','stirrup');
  } else if (name === 'architecture.ceilings') {
    if(Object.keys(input).some(key=>!['ceilings','documentIdentity','expectedRevision'].includes(key)))throw new Error('architecture.ceilings accepts only ceilings with optional matching document pins.');
    if(input.ceilings!==undefined&&(!Array.isArray(input.ceilings)||input.ceilings.length>1000))throw new Error('ceilings requires a bounded array.');
    add(input.ceilings,'create_ceiling','ceiling');
  } else if (name === 'materials.create') {
    if (Object.keys(input).some(key => !['materials', 'copies', 'assignments', 'compoundAssignments', 'documentIdentity', 'expectedRevision'].includes(key))) throw new Error('materials.create accepts materials, copies, assignments and compoundAssignments with optional matching document pins.');
    add(input.materials, 'create_material', 'material');
    add(input.copies, 'duplicate_material', 'materialCopy');
    add(input.assignments, 'assign_material', 'materialAssignment');
    add(input.compoundAssignments, 'set_compound_layer_material', 'compoundMaterialAssignment');
  } else if (name === 'architecture.roofs') {
    if (Object.keys(input).some(key => !['roofs', 'documentIdentity', 'expectedRevision'].includes(key))) throw new Error('architecture.roofs accepts roofs with optional matching document pins.');
    add(input.roofs, 'create_footprint_roof', 'roof');
  } else if (name === 'documentation.annotations') {
    if (Object.keys(input).some(key => !['textNotes', 'detailLines', 'documentIdentity', 'expectedRevision'].includes(key))) throw new Error('documentation.annotations accepts only textNotes and detailLines with optional matching document pins.');
    for (const key of ['textNotes', 'detailLines']) if (input[key] !== undefined && (!Array.isArray(input[key]) || input[key].length > 1000)) throw new Error(`${key} requires a bounded array.`);
    add(input.textNotes, 'create_text_note', 'textNote');
    add(input.detailLines, 'create_detail_line', 'detailLine');
  } else if (name === 'mep.electrical_runs') {
    if (Object.keys(input).some(key => !['cableTrays', 'conduits', 'fittings', 'connections', 'documentIdentity', 'expectedRevision'].includes(key))) throw new Error('mep.electrical_runs accepts only cableTrays, conduits, fittings and connections with optional matching document pins.');
    for (const key of ['cableTrays', 'conduits', 'fittings', 'connections']) if (input[key] !== undefined && (!Array.isArray(input[key]) || input[key].length > 1000)) throw new Error(`${key} requires a bounded array.`);
    add(input.cableTrays, 'create_cable_tray', 'cableTray');
    add(input.conduits, 'create_conduit', 'conduit');
    add(input.fittings, 'create_fitting', 'fitting');
    add(input.connections, 'connect_elements', 'connection');
  } else if (name === 'architecture.build') {
    ops.push(...architectureTypeCopyOperations({typeCopies:input.typeCopies}));
    add(input.levels,'create_level','level'); add(input.grids,'create_grid','grid');
    add(input.columns,'create_structural_column','column');
    add(input.walls,'create_wall','wall'); add(input.joins,'join_geometry','join'); add(input.floors,'create_floor','floor');
    architecturePlacements(input.doors,'door','OST_Doors'); architecturePlacements(input.windows,'window','OST_Windows');
    add(input.rooms,'create_room','room'); add(input.views,'create_view_plan','view');
    add(input.schedules,'create_schedule','schedule'); add(input.sheets,'create_sheet','sheet'); add(input.viewports,'place_viewport','viewport');
  } else if (name === 'pump_room.route') {
    (input.routes || []).forEach((route, routeIndex) => {
      if (!Array.isArray(route.points) || route.points.length < 2 || route.points.length > 50) throw new Error('Each pump route needs 2..50 explicit points.');
      if (!['supply','return','neutral'].includes(route.flowIntent)) throw new Error('pump_room.route requires explicit flowIntent supply|return|neutral for every route.');
      for (let index = 0; index < route.points.length - 1; index++) {
        ops.push({...route, start:route.points[index], end:route.points[index + 1], points:undefined, operationType:'create_pipe', id:route.id ? `${route.id}-${index + 1}` : `route${routeIndex + 1}-${index + 1}`});
      }
    });
    add(input.connections,'connect_elements','connection');  } else if (name === 'pump_room.connect') {
    (input.connections || []).forEach(connection => {
      if (!['supply','return','neutral'].includes(connection.flowIntent)) throw new Error('pump_room.connect requires explicit flowIntent supply|return|neutral for every connection.');
    });
    add(input.connections,'connect_elements','connection');
  } else if (name === 'pump_room.build') {
    placements(input.equipment,'pump','OST_MechanicalEquipment');
    add(input.pipes,'create_pipe','pipe'); add(input.ducts,'create_duct','duct');
    add(input.fittings,'create_fitting','fitting'); add(input.connections,'connect_elements','connection');
    add(input.schedules,'create_schedule','schedule'); add(input.views,'create_view_plan','view');
  } else throw new Error(`Unknown workflow '${name}'.`);
  add(input.tags,'create_tag','tag');
  add(input.dimensions,'create_dimension','dimension');
  ops.push(...(input.operations || []));
  return validateOperations(ops);
}
export {planCoordinationBatch} from './coordination-batch.mjs';

function validateFloorProfileRepair(op){
 const error=()=>{throw new Error('Invalid repair_floor_profile_join: require reviewed exact floor/unique IDs, old and new absolute closed boundaries, dependency IDs and explicit cutters.');};
 const exact=(o,allowed)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>allowed.includes(k));
 const id=n=>Number.isSafeInteger(n)&&n>0;
 const unique=s=>typeof s==='string'&&s.trim().length>0&&s.length<=128;
 const list=(a,min,max)=>Array.isArray(a)&&a.length>=min&&a.length<=max;
 if(!exact(op,['operationType','id','dependencies','targets'])||!list(op.targets,1,4))error();
 const floorIds=new Set();
 const area=p=>Math.abs(p.reduce((sum,a,i)=>{const b=p[(i+1)%p.length],o=p[0];return sum+(a.xMm-o.xMm)*(b.yMm-o.yMm)-(a.yMm-o.yMm)*(b.xMm-o.xMm);},0))/2;
 const boundary=p=>list(p,3,256)&&p.every(x=>exact(x,['xMm','yMm','zMm'])&&Object.keys(x).length===3&&Object.values(x).every(v=>Number.isFinite(v)&&Math.abs(v)<=1e8)&&Math.abs(x.zMm-p[0].zMm)<=.001);
 for(const t of op.targets){
   if(!exact(t,['floorId','uniqueId','beforeBoundary','afterBoundary','expectedDependencyIds','cutters'])||!id(t.floorId)||floorIds.has(t.floorId)||!unique(t.uniqueId)||!boundary(t.beforeBoundary)||!boundary(t.afterBoundary)||Math.abs(t.beforeBoundary[0].zMm-t.afterBoundary[0].zMm)>.001||area(t.afterBoundary)<=area(t.beforeBoundary)+1||!list(t.expectedDependencyIds,1,1024)||t.expectedDependencyIds.some(n=>!id(n))||new Set(t.expectedDependencyIds).size!==t.expectedDependencyIds.length||!list(t.cutters,1,8))error();
   validateClosedProfile(t.beforeBoundary,true);validateClosedProfile(t.afterBoundary,true);
   floorIds.add(t.floorId);
   const ids=new Set();
   for(const c of t.cutters){if(!exact(c,['elementId','uniqueId'])||!id(c.elementId)||ids.has(c.elementId)||!unique(c.uniqueId))error();ids.add(c.elementId);}
 }
 if(op.targets.some(t=>t.cutters.some(c=>floorIds.has(c.elementId))))error();
}

function validateFloorProfileReplacement(op){
 const exact=(o,allowed)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>allowed.includes(k));
 const bad=()=>{throw new Error('Floor identity replacement requires explicit allowIdentityReplacement:true and exact old deletion ID/UniqueId approvals.');};
 const id=n=>Number.isSafeInteger(n)&&n>0;
 const unique=s=>typeof s==='string'&&s.trim().length>0&&s.length<=128;
 if(!exact(op,['operationType','id','dependencies','allowIdentityReplacement','diagnosticOnly','targets'])||(Object.hasOwn(op,'diagnosticOnly')&&typeof op.diagnosticOnly!=='boolean')||op.allowIdentityReplacement!==true||!Array.isArray(op.targets)||op.targets.length<1||op.targets.length>4)bad();
 const approved=new Set();
 const targets=op.targets.map(t=>{
  if(!exact(t,['floorId','uniqueId','beforeBoundary','afterBoundary','approvedDeletionDependencies','cutters'])||!Array.isArray(t.approvedDeletionDependencies)||t.approvedDeletionDependencies.length<1||t.approvedDeletionDependencies.length>1024)bad();
  const identities=new Map();
  for(const d of t.approvedDeletionDependencies){if(!exact(d,['elementId','uniqueId'])||!id(d.elementId)||!unique(d.uniqueId)||approved.has(d.elementId))bad();approved.add(d.elementId);identities.set(d.elementId,d.uniqueId);}
  if(identities.get(t.floorId)!==t.uniqueId)bad();
  const {approvedDeletionDependencies,...rest}=t;
  return {...rest,expectedDependencyIds:[...identities.keys()]};
 });
 validateFloorProfileRepair({operationType:'repair_floor_profile_join',targets});
 if(targets.some(t=>t.cutters.some(c=>approved.has(c.elementId))))bad();
}
