export const isLightingRetrofit = op => op?.operationType === "generate_parametric_family" && op.geometryKind === "coordination_lighting_connector_retrofit";
export function validateLightingRetrofit(op){
 const f=op.saveRfaPath;
 const permitted=["operationType","geometryKind","id","dependencies","familyName","sourceFamilyId","saveRfaPath","loadIntoProject"];
 if(!Number.isSafeInteger(op.sourceFamilyId)||op.sourceFamilyId<=0||op.loadIntoProject!==false||typeof f!=="string"||!/^\w:[\\/]/.test(f)||f.split(/[\\/]/).includes("..")||
    !/^(?:RA_Gen_[A-Za-z0-9_-]{1,56}|RA_自建_[一-龥A-Za-z0-9_-]{1,56})$/u.test(op.familyName??"")||f.split(/[\\/]/).at(-1)!==op.familyName+".rfa"||Object.keys(op).some(x=>!permitted.includes(x)))throw Error("Invalid isolated lighting retrofit source, name or output path.");
}
export const isSupportFrame = op => op?.operationType === 'generate_parametric_family' && op.geometryKind === 'mep_support_frame';
export function validateSupportFrame(op) {
  const dims = {widthMm:[200,6000],depthMm:[20,200],heightMm:[100,5000],frameWidthMm:[8,80]};
  const file = (v,ext) => typeof v === 'string' && /^[A-Za-z]:[\\/]/.test(v) &&
    !v.split(/[\\/]/).includes('..') && v.toLowerCase().endsWith(ext);
  const permitted = new Set(['operationType','geometryKind','id','dependencies','familyName','templatePath','saveRfaPath','loadIntoProject','seismicBrace',...Object.keys(dims)]);
  if (op.loadIntoProject !== false || !file(op.templatePath,'.rft') || !file(op.saveRfaPath,'.rfa') ||
      ('seismicBrace' in op && (!['left','right'].includes(op.seismicBrace) ||
         !/^RA_自建_抗震支吊架[一-龥A-Za-z0-9_-]*$/u.test(op.familyName) || op.familyName.length>64 ||
         op.saveRfaPath.split(/[\\/]/).at(-1)!==op.familyName+'.rfa' ||
         op.heightMm-op.depthMm<200 || op.frameWidthMm>op.depthMm)) ||
      op.heightMm <= op.depthMm || Object.keys(op).some(k=>!permitted.has(k)) ||
      Object.entries(dims).some(([k,[a,b]])=>!Number.isFinite(op[k])||op[k]<a||op[k]>b))
    throw Error('Invalid isolated support frame geometry or artifact path.');
}
import {native036Features} from './native-036-input.mjs';
export const isInlineAccessoryGeneration = op => op?.operationType === 'generate_parametric_family' &&
  ['mep_inline_pipe_accessory','mep_inline_duct_accessory'].includes(op.geometryKind);
export const isAutonomousCoordinationFamily = op => op?.operationType==='generate_parametric_family' && op.geometryKind==='autonomous_coordination_device';
export function validateAutonomousCoordinationFamily(op) {
  const file=(v,ext)=>typeof v==='string'&&/^[a-z]:[\\/]/i.test(v)&&!v.split(/[\\/]/).includes('..')&&v.toLowerCase().endsWith(ext);
  if(op.autonomous!==true||op.loadIntoProject!==false||!/^(?:RA_Gen_[A-Za-z0-9_-]{1,48}|RA_自建_[一-鿿A-Za-z0-9_-]{1,48})$/.test(op.familyName??'')||
    !file(op.saveRfaPath,'.rfa')||op.saveRfaPath.split(/[\\/]/).at(-1)!==op.familyName+'.rfa'||
    (op.templatePath!==undefined&&!file(op.templatePath,'.rft')))throw new Error('Invalid autonomous coordination family name, trust attestation, or local artifact path.');
  if(Object.hasOwn(op,'inletFace')&&(op.connectorKind!=='wall_hydrant_dn65'||!['bottom','top','left','right'].includes(op.inletFace)))throw new Error('Invalid wall hydrant inlet face.');
 if(Object.hasOwn(op,'inletHeightMm')&&(op.connectorKind!=='wall_hydrant_dn65'||!['left','right'].includes(op.inletFace)||
    !Number.isFinite(op.inletHeightMm)||op.inletHeightMm<35||op.inletHeightMm>op.heightMm-35))throw new Error('Invalid side inlet height.');
 if(['none','wall_hydrant_dn65','lighting_power','panel_power'].includes(op.connectorKind)){
  if(op.connectorKind==='wall_hydrant_dn65'&&(op.mountDatum!=='wall_back_bottom'||op.widthMm<70||op.depthMm<70||(['left','right'].includes(op.inletFace)&&op.heightMm<70)))throw new Error('Wall hydrant requires flush wall datum and sufficient DN65 inlet face.');
    const allowed=['operationType','geometryKind','id','dependencies','familyName','templatePath','saveRfaPath','loadIntoProject','autonomous','connectorKind','widthMm','depthMm','heightMm','mountDatum','inletFace','inletHeightMm'];
    const electric=['lighting_power','panel_power'].includes(op.connectorKind);
    if(electric){
      if(!Number.isFinite(op.voltageV)||op.voltageV<12||op.voltageV>1000||![1,2,3].includes(op.poles)||
         !Number.isFinite(op.apparentLoadVa)||(op.connectorKind==='panel_power' ? op.apparentLoadVa!==0 : op.apparentLoadVa<=0||op.apparentLoadVa>10000)||
         (op.connectorKind==='panel_power')!==Object.hasOwn(op,'mountDatum')) throw Error('Invalid explicit electrical coordination specification.');
      if(Object.hasOwn(op,'powerFactor')&&(op.connectorKind!=='lighting_power'||!Number.isFinite(op.powerFactor)||op.powerFactor<=0||op.powerFactor>1)) throw new Error('Invalid lighting power factor.');
      allowed.push('voltageV','poles','apparentLoadVa','powerFactor');
    }
    if((Object.hasOwn(op,'mountDatum') && op.mountDatum!=='wall_back_bottom') || Object.keys(op).some(k=>!allowed.includes(k))||['widthMm','depthMm','heightMm'].some(k=>!Number.isFinite(op[k])||op[k]<20||op[k]>50000))
      throw new Error('Invalid bounded coordination envelope.');
  }else if(['round_pipe','rectangular_duct'].includes(op.connectorKind)) {
    const {autonomous,connectorKind,...args}=op;
    validateInlineAccessoryGeneration({...args,geometryKind:connectorKind==='round_pipe'?'mep_inline_pipe_accessory':'mep_inline_duct_accessory'});
  }else throw new Error('Unsupported autonomous connector kind.');
}
export const isSleeveGeneration = op => op?.operationType==='generate_parametric_family' && ['mep_penetration_sleeve_round','mep_penetration_sleeve_rectangular'].includes(op.geometryKind);
export function validateSleeveGeneration(op){
  const aperture=op.geometryKind.endsWith('_round')?['innerDiameterMm']:['innerWidthMm','innerHeightMm'];
  const allowed=['operationType','geometryKind','id','dependencies','familyName','templatePath','saveRfaPath','loadIntoProject','wallThicknessMm','lengthMm',...aperture];
  const wall=Object.hasOwn(op,'wallThicknessMm')?op.wallThicknessMm:3;
  const file=(v,ext)=>typeof v==='string'&&(/^[a-z]:[\\/]/i.test(v)||/^\\\\[^\\]+\\[^\\]+\\/.test(v))&&v.toLowerCase().endsWith(ext)&&!v.split(/[\\/]/).includes('..');
  if(Object.keys(op).some(k=>!allowed.includes(k))||typeof op.familyName!=='string'||!(/^[\p{L}\p{N}_-]{1,64}$/u).test(op.familyName)||
    op.loadIntoProject!==false||!file(op.saveRfaPath,'.rfa')||(Object.hasOwn(op,'templatePath')&&!file(op.templatePath,'.rft'))||
    !Number.isFinite(wall)||wall<0.5||wall>100||[...aperture,'lengthMm'].some(k=>!Number.isFinite(op[k])||op[k]<1||op[k]>10000)||aperture.some(k=>op[k]+2*wall>10000))
    throw new Error('Invalid penetration sleeve family dimensions, fields or paths.');
}
const own = (op, key) => Object.hasOwn(op, key);
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const number = value => Number.isFinite(value) && Math.abs(value) <= 100_000_000;
const some = (op, keys) => keys.some(key => own(op,key));
export function mepAuthoringFeatures(operations) {
  return [...new Set([...native036Features(operations),...operations.flatMap(op =>
    isLightingRetrofit(op)?["coordination-lighting-retrofit-v1"]:isSupportFrame(op)?['mep-support-frame-v1',...(op.seismicBrace?['mep-seismic-brace-v1']:[])]:isAutonomousCoordinationFamily(op)?['autonomous-coordination-family-v1']:
    op?.operationType==='rollback_ai_batch'?['ai-batch-ledger-v1']:
    ['refresh_qa_coordination_view','place_qa_issue_markers','clear_qa_issue_markers'].includes(op?.operationType)?['qa-coordination-view-v1']:
    isSleeveGeneration(op)?['parametric-penetration-sleeve-family-v1']:
    isInlineAccessoryGeneration(op) ? ['mep-inline-accessory-family-v1'] :
    op?.operationType === 'create_family_instance' && own(op,'hostFace') ? ['duct-face-hosting-v1'] :
    op?.operationType === 'configure_pipe_type' ? ['pipe-type-segments-v1'] : [])])];
}
export function validateInlineAccessoryGeneration(op) {
  const pipe = op.geometryKind === 'mep_inline_pipe_accessory';
  const dims = pipe ? ['lengthMm','diameterMm'] : ['lengthMm','widthMm','heightMm'];
  const allowed = new Set(['operationType','id','dependencies','geometryKind','familyName',
    'templatePath','saveRfaPath','loadIntoProject','systemType',...dims,...(pipe ? ['pressureClass'] : [])]);
  if (Object.keys(op).some(key => !allowed.has(key))) throw new Error('Unsupported inline accessory generation field.');
  if (typeof op.familyName !== 'string' || !/^[\p{L}\p{N}_-]{1,64}$/u.test(op.familyName))
    throw new Error('Invalid inline accessory family name.');
  const asset = (value, ext) => typeof value === 'string' &&
    (/^[a-z]:[\\/]/i.test(value) || /^\\\\[^\\]+\\[^\\]+\\/.test(value)) && value.toLowerCase().endsWith(ext);
  if (op.loadIntoProject !== false || !asset(op.templatePath,'.rft') || !asset(op.saveRfaPath,'.rfa'))
    throw new Error('Inline accessory generation requires an absolute .rft, new .rfa, and loadIntoProject:false.');
  if (dims.some(key => !Number.isFinite(op[key]) || op[key] < 20 || op[key] > 50000))
    throw new Error('Inline accessory dimensions must be in [20,50000] mm.');
  if (!(pipe ? ['FireProtectWet','DomesticColdWater','Sanitary'] : ['ExhaustAir','SupplyAir']).includes(op.systemType))
    throw new Error('Inline accessory systemType is incompatible with the connector domain.');
  if (own(op,'pressureClass') && !['PN10','PN16','PN25','PN40'].includes(op.pressureClass))
    throw new Error('Invalid pressureClass coordination label.');
}

export function validateDuctFacePlacement(op) {
  if (!['bottom','top','left','right'].includes(op.hostFace) || !positiveId(op.hostElementId) ||
    some(op,['hostSide','linkedFloorUnderside','steelSeatNormal','placementMode','fixedStructuralRole','xMm','yMm','zMm']))
    throw new Error('hostFace requires an existing positive Duct id, explicit point and no alternative placement mode.');
  if (!op.point || typeof op.point !== 'object' || Array.isArray(op.point) || Object.keys(op.point).length !== 3 ||
    !['xMm','yMm','zMm'].every(key => number(op.point[key])))
    throw new Error('hostFace requires explicit xMm, yMm and zMm.');
  if (own(op,'rotationDegrees') && !number(op.rotationDegrees)) throw new Error('Invalid hostFace rotationDegrees.');
  if (own(op,'hostToleranceMm') && (!Number.isFinite(op.hostToleranceMm) || op.hostToleranceMm <= 0 || op.hostToleranceMm > 50))
    throw new Error('hostToleranceMm must be greater than zero and at most 50 mm.');
}

export function validatePipeTypeConfiguration(op) {
  const groups = [['segmentId'],['segmentName'],['sourceSegmentId','materialId','scheduleTypeId','newSegmentName']];
  const allowed = new Set(['operationType','id','dependencies','pipeTypeId',...groups.flat()]);
  if (Object.keys(op).some(key => !allowed.has(key))) throw new Error('Unsupported configure_pipe_type field.');
  if (!positiveId(op.pipeTypeId) && !(typeof op.pipeTypeId === 'string' && /^@.{1,80}$/u.test(op.pipeTypeId)))
    throw new Error('pipeTypeId requires a native ID or earlier duplicate_type alias.');
  const selected = groups.filter(group => some(op,group));
  if (selected.length !== 1 || !selected[0].every(key => own(op,key)))
    throw new Error('Choose exactly one segmentId, segmentName, or complete clone quartet.');
  for (const key of selected[0]) {
    const value = op[key];
    if (!(key.endsWith('Id') ? positiveId(value) : typeof value === 'string' && value.length > 0 &&
      value.length <= 255 && value.trim() === value && !/[\x00-\x1f\x7f-\x9f]/.test(value)))
      throw new Error('Invalid configure_pipe_type ' + key + '.');
  }
}

const defaultRoles={panel:'明装配电箱',hydrant:'明装消火栓箱',roundSleeve:'圆形穿墙套管',rectangularSleeve:'矩形穿墙套管',parkingLight:'车位协调灯具',device:'协调设备',pipeAccessory:'管道附件',ductAccessory:'风管附件'};
export function coordinationFamilyName(role,specification,explicit){
 if(explicit!==undefined)return explicit;
 if(!Object.hasOwn(defaultRoles,role)||!/^([A-Za-z0-9_-]{1,32})$/.test(specification??''))throw Error('Missing or unsafe verified coordination specification.');
 return 'RA_自建_'+defaultRoles[role]+'_'+specification;
}
export function applyFamilyNameDefault(op){
 if(op?.operationType!=='generate_parametric_family'||op.familyName!==undefined)return op;
 const role=({mep_penetration_sleeve_round:'roundSleeve',mep_penetration_sleeve_rectangular:'rectangularSleeve',mep_inline_pipe_accessory:'pipeAccessory',mep_inline_duct_accessory:'ductAccessory',autonomous_coordination_device:op.connectorKind==='wall_hydrant_dn65'?'hydrant':op.connectorKind==='lighting_power'?'parkingLight':op.connectorKind==='panel_power'?'panel':op.connectorKind==='round_pipe'?'pipeAccessory':op.connectorKind==='rectangular_duct'?'ductAccessory':'device'})[op.geometryKind];
 if(!role)return op;
 const dims=role==='hydrant'?['DN65']:role==='roundSleeve'?[op.innerDiameterMm,op.lengthMm]:role==='rectangularSleeve'?[op.innerWidthMm,op.innerHeightMm,op.lengthMm]:role==='pipeAccessory'?[op.diameterMm,op.lengthMm]:role==='ductAccessory'?[op.widthMm,op.heightMm,op.lengthMm]:[op.widthMm,op.depthMm,op.heightMm];
 if(dims.some(v=>v!=='DN65'&&(!Number.isFinite(v)||v<=0)))throw Error('Cannot name a family without verified dimensions.');
 const spec=dims.map(v=>String(v).replace('.','p')).join('x');
 return {...op,familyName:coordinationFamilyName(role,spec)};
}

export const validWatchedTrayFittingTypeIds = ids => Array.isArray(ids) && ids.length >= 1 &&
  ids.length <= 8 && ids.every(id=>Number.isSafeInteger(id) && id>0) && new Set(ids).size===ids.length;
