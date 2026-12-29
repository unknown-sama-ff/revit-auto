import path from 'node:path';
import {crossingGapFeature} from './mep-crossing-gap.mjs';
const has=(o,k)=>Object.hasOwn(o,k);
const positiveId=x=>Number.isSafeInteger(x)&&x>0;
const idOrAlias=x=>positiveId(x)||typeof x==='string'&&/^@.{1,80}$/u.test(x);
const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const allowed=(o,ks)=>plain(o)&&Object.keys(o).every(k=>ks.includes(k));
const clean=(x,n)=>typeof x==='string'&&x.length>0&&x.length<=n&&x.trim()===x&&!/[\x00-\x1f\x7f-\x9f]/.test(x);
const point=(p)=>allowed(p,['xMm','yMm','zMm'])&&Object.keys(p).length===3&&Object.values(p).every(x=>Number.isFinite(x)&&Math.abs(x)<=1e8);
const rgb=p=>allowed(p,['r','g','b'])&&Object.keys(p).length===3&&Object.values(p).every(v=>Number.isInteger(v)&&v>=0&&v<=255);
const filterRgb=p=>allowed(p,['red','green','blue'])&&Object.keys(p).length===3&&Object.values(p).every(v=>Number.isInteger(v)&&v>=0&&v<=255);
const opt=(o,k,fn)=>!has(o,k)||fn(o[k]);const base=['operationType','id','dependencies'];
const fail=id=>{throw new Error('Invalid '+id+' operation fields.');};
const filterExtended=o=>['rules','logicalOp','projectionLineColor','cutLineColor','removeFromView'].some(k=>has(o,k))||['notEquals','notContains'].includes(o?.rule?.evaluator);
export const isSpecialtyDoor=o=>o?.operationType==='generate_parametric_family'&&o.geometryKind==='hosted_specialty_door';
function validateSpecialtyDoor(o){
  const fields=['geometryKind','familyName','templatePath','saveRfaPath','loadIntoProject','doorIntent','leafCount',
    'widthMm','heightMm','depthMm','frameWidthMm','leafThicknessMm','fireClass','hingeSide','swingDirection','frameNormalOffsetMm',
    'trackCount','trackSpacingMm','leafTrackIndices','slideDirections','leafOverlapMm','trackHeightMm','glassThicknessMm'];
  const local=s=>typeof s==='string'&&/^[a-z]:[\\/]/i.test(s)&&s.slice(3).split(/[\\/]/).every(p=>
    p.length>0&&!/[. ]$|[\x00-\x1f\x7f-\x9f<>:"|?*]/.test(p));
  const n=o.leafCount, sliding=o.doorIntent==="sliding",w=(o.widthMm-2*o.frameWidthMm-(n-1)*4)/n;
  if(!allowed(o,[...base,...fields])||o.loadIntoProject!==false||
     !clean(o.familyName,64)||!(/^(?:RA_Gen_[a-zA-Z0-9_-]+|RA_自建_[a-zA-Z0-9一-鿿_-]+)$/u).test(o.familyName)||
     !local(o.templatePath)||!o.templatePath.toLowerCase().endsWith('.rft')||
     !local(o.saveRfaPath)||path.win32.basename(o.saveRfaPath)!==o.familyName+'.rfa'||
     !['steel_fire_coordination','steel_exterior','frosted_shower','accessible_swing','sliding'].includes(o.doorIntent)||
     (o.doorIntent==='steel_fire_coordination'?!['甲','乙','丙'].includes(o.fireClass):has(o,'fireClass'))||
     !(sliding?[2,3,4]:[1,2]).includes(n)||n===2&&(['frosted_shower','accessible_swing'].includes(o.doorIntent)||has(o,'hingeSide'))||
     !opt(o,'hingeSide',v=>['left','right'].includes(v))||!opt(o,'swingDirection',v=>['positive','negative'].includes(v))||
     !bounded(o.widthMm,500,3000)||!bounded(o.heightMm,1600,3600)||!bounded(o.depthMm,40,350)||
     !bounded(o.frameWidthMm,15,100)||!bounded(o.leafThicknessMm,6,110)||!opt(o,'frameNormalOffsetMm',v=>bounded(v,-200,200))||
     (!sliding&&!bounded(w,350,1500))||o.leafThicknessMm>o.depthMm)fail(o.operationType);
  const extra=['trackCount','trackSpacingMm','leafTrackIndices','slideDirections','leafOverlapMm','trackHeightMm','glassThicknessMm'];
  if(!sliding){if(extra.some(k=>has(o,k)))fail(o.operationType);return;}
  const {trackCount:t,trackSpacingMm:s,leafOverlapMm:overlap,trackHeightMm:rail,glassThicknessMm:g,leafTrackIndices:tracks,slideDirections:motion}=o;
  const panelWidth=(o.widthMm-2*o.frameWidthMm+(n-1)*overlap)/n;
  if(has(o,'hingeSide')||has(o,'swingDirection')||!opt(o,'frameNormalOffsetMm',v=>bounded(v,-100,100))||![2,3,4].includes(t)||
     !bounded(s,10,150)||!bounded(overlap,5,100)||!bounded(rail,5,80)||!bounded(g,3,40)||
     !bounded(panelWidth,350,1500)||overlap>=panelWidth-2*o.frameWidthMm||g>o.leafThicknessMm||
     s<o.leafThicknessMm+2||(t-1)*s+o.leafThicknessMm>o.depthMm||
     !Array.isArray(tracks)||tracks.length!==n||tracks.some(k=>!Number.isInteger(k)||k<0||k>=t)||new Set(tracks).size!==t||
     !Array.isArray(motion)||motion.length!==n||motion.every(k=>k==='fixed')||motion.some(k=>!['left','right','fixed'].includes(k)))fail(o.operationType);
  for(let i=0;i<n;i++){const next=i+(motion[i]==='left'?-1:1);
    if(i>0&&tracks[i]===tracks[i-1]||motion[i]!=='fixed'&&(next<0||next>=n||tracks[next]===tracks[i]))fail(o.operationType);
  }
}

export const isHostedWindow=o=>o?.operationType==='generate_parametric_family'&&
  ['hosted_window','hosted_smoke_awning'].includes(o.geometryKind);
function validateHostedWindow(o){
  const fields=['geometryKind','familyName','templatePath','saveRfaPath','loadIntoProject',
    'widthMm','heightMm','depthMm','count','frameNormalOffsetMm'];
  const n=o.count, bay=o.widthMm/n;
  if(!allowed(o,[...base,...fields])||o.loadIntoProject!==false||!clean(o.familyName,64)||
     typeof o.templatePath!=='string'||!o.templatePath.toLowerCase().endsWith('.rft')||
     typeof o.saveRfaPath!=='string'||path.win32.basename(o.saveRfaPath)!==o.familyName+'.rfa'||
     !Number.isInteger(n)||!bounded(n,1,12)||!bounded(bay,300,2400)||
     !bounded(o.heightMm,300,3600)||!bounded(o.depthMm,60,200)||
     !opt(o,'frameNormalOffsetMm',v=>bounded(v,-100,100)))fail(o.operationType);
}
export const isMixedTrayTee=o=>o?.operationType==="generate_parametric_family"&&o.geometryKind==="mep_mixed_tray_tee";
export const isFlushTerminal=o=>o?.operationType==='generate_parametric_family'&&o.geometryKind==='mep_duct_terminal_flush';
export const hasSlopedPipeInput=o=>o?.operationType==='create_pipe'&&['slopePercent','invertElevationMm','verifySlope'].some(k=>has(o,k));
export const isCoordinationDevice=o=>o?.operationType==='create_family_instance'&&has(o,'coordinationDeviceKind');
export const isCoordinationExecution=o=>['connect_wall_hydrant_branch','place_cold_water_riser_terminal','connect_adaptive_duct_junction','bridge_mep_crossing_gap','split_and_offset_mep_run','connect_duct_terminal_branch','split_and_reduce_duct_run'].includes(o?.operationType);
const bounded=(n,min,max)=>Number.isFinite(n)&&n>=min&&n<=max;
function validateCrossing(o){
 const common=['operationType','minClearanceMm','firstElementId','firstConnectorId','secondElementId','secondConnectorId','strategy','reviewedRouteRef'];
 const extra=new Map([['straight',[]],['corner',[]],['vertical_corner',['elbowWitnessId']],['offset',['startDistMm','endDistMm','offsetZMm','angleDegrees']],['reduce',['widthMm','heightMm','transitionLengthMm']],['yield',['yieldRun']]]).get(o.strategy);
 if(!extra||Object.keys(o).length!==common.length+extra.length||!allowed(o,[...common,...extra])||
    ![o.firstElementId,o.secondElementId].every(positiveId)||o.firstElementId===o.secondElementId||
    ![o.firstConnectorId,o.secondConnectorId].every(n=>Number.isInteger(n)&&bounded(n,0,2147483647))||
    !clean(o.reviewedRouteRef,120)||!bounded(o.minClearanceMm,2200,10000))fail(o.operationType);
 if(o.strategy==='offset'&&(!bounded(o.startDistMm,1,30000)||!bounded(o.endDistMm,1,30000)||o.endDistMm<=o.startDistMm||
    !bounded(o.offsetZMm,-300,300)||Math.abs(o.offsetZMm)<1||![45,90].includes(o.angleDegrees)))fail(o.operationType);
 if(o.strategy==='vertical_corner'&&(!positiveId(o.elbowWitnessId)||[o.firstElementId,o.secondElementId].includes(o.elbowWitnessId)))fail(o.operationType);
 if(o.strategy==='reduce'&&(![o.widthMm,o.heightMm].every(n=>bounded(n,20,5000))||!bounded(o.transitionLengthMm,100,5000)))fail(o.operationType);
 if(o.strategy==='yield'){
   const y=o.yieldRun;
   if(y?.operationType!=='split_and_offset_mep_run'||!positiveId(y.elementId)||[o.firstElementId,o.secondElementId].includes(y.elementId)||
      y.minClearanceMm!==o.minClearanceMm||['wallRegistration','wallElementId','wallLinkId','offsetLateralMm'].some(k=>has(y,k)))fail(o.operationType);
   validateCoordinationExecution(y);
 }
}
function validateCoordinationExecution(o){
 if(o.operationType==='place_cold_water_riser_terminal'){
  const fields=['operationType','sourceElementId','sourceEnd','xMm','yMm','slabLinkId','slabId','cadHandle','riserLabel','interfaceEvidence','minClearanceMm'];
  if(Object.keys(o).length!==fields.length||!allowed(o,fields)||![o.sourceElementId,o.slabLinkId,o.slabId].every(positiveId)||
    ![0,1].includes(o.sourceEnd)||![o.xMm,o.yMm].every(v=>bounded(v,-1e7,1e7))||
    !/^[0-9a-f]{1,16}$/i.test(o.cadHandle??'')||!/^(JL|ZL)[-－]?[\p{L}0-9]{1,16}$/iu.test(o.riserLabel??'')||
    !clean(o.interfaceEvidence,500)||o.interfaceEvidence.length<8||!bounded(o.minClearanceMm,2200,10000))fail(o.operationType);
  return o;
 }
 if(o.operationType==='connect_wall_hydrant_branch'){
   if(!allowed(o,['operationType','hydrantId','hydrantConnectorId','pipeId','pipeConnectorId','minClearanceMm','trimMm'])||
      ![o.hydrantId,o.pipeId].every(positiveId)||o.hydrantId===o.pipeId||
      ![o.hydrantConnectorId,o.pipeConnectorId].every(n=>Number.isInteger(n)&&bounded(n,0,2147483647))||
      !bounded(o.minClearanceMm,2200,10000)||!opt(o,'trimMm',n=>bounded(n,0,300)))fail(o.operationType);
   return;
 }
 if(o.operationType==='bridge_mep_crossing_gap')return validateCrossing(o);
 if(o.operationType==='connect_adaptive_duct_junction'){
   const ids=['mainInId','mainOutId','branchId'], ports=['mainInPort','mainOutPort','branchPort'];
   if(!allowed(o,['operationType',...ids,...ports,'maxSetbackMm','minClearanceMm'])||
      !ids.every(k=>positiveId(o[k]))||new Set(ids.map(k=>o[k])).size!==3||
      !ports.every(k=>Number.isInteger(o[k])&&bounded(o[k],0,2147483647))||
      !bounded(o.maxSetbackMm,Number.MIN_VALUE,2000)||!bounded(o.minClearanceMm,2200,10000))fail(o.operationType);
   return;
 }
 if(o.operationType==='connect_duct_terminal_branch'&&o.connectionMode==='flush_native'){
  if(!allowed(o,['operationType','hostDuctId','terminalId','terminalConnectorId','minClearanceMm','connectionMode'])||
     !positiveId(o.hostDuctId)||!positiveId(o.terminalId)||o.hostDuctId===o.terminalId||
     !Number.isInteger(o.terminalConnectorId)||!bounded(o.terminalConnectorId,0,2147483647)||!bounded(o.minClearanceMm,2200,10000))fail(o.operationType);
  return;
 }
 const fields=o.operationType==='split_and_offset_mep_run'
   ? ['elementId','startDistMm','endDistMm','offsetZMm','offsetLateralMm','angleDegrees','protectHydrantId','wallRegistration','wallLinkId','wallElementId']
   : o.operationType==='split_and_reduce_duct_run' ? ['elementId','startDistMm','endDistMm','transitionLengthMm','widthMm','heightMm','wallRegistration','wallLinkId','wallElementId'] : ['hostDuctId','terminalId','terminalConnectorId','branchWidthMm','branchHeightMm','transitionLengthMm'];
 if(!allowed(o,['operationType','minClearanceMm',...fields])||!bounded(o.minClearanceMm,2200,10000))fail(o.operationType);
 if(o.operationType==='split_and_offset_mep_run'){
   const z=has(o,'offsetZMm')?o.offsetZMm:0, y=has(o,'offsetLateralMm')?o.offsetLateralMm:0, angle=has(o,'angleDegrees')?o.angleDegrees:45, shift=Math.hypot(z,y);
   const wall=['wallRegistration','wallLinkId','wallElementId'].some(k=>has(o,k));
   if(has(o,'protectHydrantId')&&(!positiveId(o.protectHydrantId)||o.protectHydrantId===o.elementId||angle!==22.5||z!==0||y===0))fail(o.operationType);
   if(wall&&(y!==0||typeof o.wallRegistration!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(o.wallRegistration)||!positiveId(o.wallLinkId)||!positiveId(o.wallElementId))) fail(o.operationType);
   if(!positiveId(o.elementId)||!bounded(o.startDistMm,.01,1e6)||!bounded(o.endDistMm,.01,1e6)||
      !bounded(z,-300,300)||!bounded(y,-500,500)||![22.5,45,90].includes(angle)||angle===22.5&&((y!==0&&z!==0)||wall)||shift<1||o.endDistMm-o.startDistMm<=(angle===90?0:angle===45?2*shift:2*shift/Math.tan(Math.PI/8)))
     fail(o.operationType);
 }else if(o.operationType==='split_and_reduce_duct_run'){
   if(!positiveId(o.elementId)||!bounded(o.startDistMm,.01,1e6)||!bounded(o.endDistMm,.01,1e6)||
      !bounded(o.transitionLengthMm,100,5000)||o.endDistMm-o.startDistMm<=2*o.transitionLengthMm+100||
      !bounded(o.widthMm,20,5000)||!bounded(o.heightMm,20,5000)) fail(o.operationType);
   if(['wallRegistration','wallLinkId','wallElementId'].some(k=>has(o,k))&&
      (typeof o.wallRegistration!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(o.wallRegistration)||!positiveId(o.wallLinkId)||!positiveId(o.wallElementId)))fail(o.operationType);
 }else if(!positiveId(o.hostDuctId)||!positiveId(o.terminalId)||o.hostDuctId===o.terminalId||
    !Number.isInteger(o.terminalConnectorId)||!bounded(o.terminalConnectorId,0,2147483647)||
    !bounded(o.branchWidthMm,20,5000)||!bounded(o.branchHeightMm,20,5000)||!bounded(o.transitionLengthMm,1,5000))fail(o.operationType);
}
const features={
  connect_wall_hydrant_branch:'wall-hydrant-branch-v1',
  reshape_tray_route_stock:'mep-preserve-tray-stock-v1',
  connect_adaptive_duct_junction:'refined-coordination-rfi-v1',
  bridge_mep_crossing_gap:crossingGapFeature,
  activate_coordination_sleeve_symbol:'sleeve-native-symbol-activation-v1',
  split_and_reduce_duct_run:'mep-bottom-aligned-duct-reduction-v1',
  split_and_offset_mep_run:'mep-coordination-executors-v1',connect_duct_terminal_branch:'mep-coordination-executors-v1',
  configure_mep_system_type:'mep-system-type-config-v1',adjust_mep_curve_endpoint:'mep-curve-endpoint-nudge-v1',configure_duct_type:'mep-routing-preferences-v1',
  configure_cable_tray_type:'mep-routing-preferences-v1',resize_mep_run:'mep-curve-resize-v1',place_penetration_sleeves:'mep-penetration-sleeves-v1'
};
export function native036Features(operations){
  return [...new Set(operations.flatMap(o=>features[o?.operationType]?[features[o.operationType]]:
    isSpecialtyDoor(o)?['hosted-specialty-door-v1',...(o.doorIntent==='sliding'?['hosted-sliding-door-v1']:[])]:(isHostedWindow(o)||o?.operationType==='change_hosted_opening_type'&&has(o,'expectedWindowFrameNormalOffsetMm'))?['hosted-window-center-v1']:
    o?.operationType==='set_view_display'&&has(o,'hideClutterCategories')?['mep-review-clutter-visibility-v1']:
    o?.operationType==='set_view_filter_override'&&filterExtended(o)?['view-parameter-filter-v1']:
    isCoordinationDevice(o)?['coordination-device-guard-v1',...(has(o,'createCoordinationPanelDistribution')?['coordination-panel-distribution-v1']:[]),...(has(o,'hydrantBranch')?['wall-hydrant-branch-v1',...(has(o.hydrantBranch,'waypoints')?['reviewed-wall-hydrant-route-v1']:[])]:[])]:isMixedTrayTee(o)?["mep-mixed-tray-tee-family-v1"]:isFlushTerminal(o)?['mep-flush-terminal-family-v1']:hasSlopedPipeInput(o)?['mep-sloped-pipe-v1']:[]))];
}
function validHydrantRoute(b){
  if(!has(b,'waypoints'))return !['wallSleeves','tapPoint','replaceUnionId','serviceValve'].some(k=>has(b,k));
  const w=b.waypoints, exactPoint=v=>allowed(v,['xMm','yMm','zMm'])&&point(v)&&[v.xMm,v.yMm,v.zMm].every(n=>bounded(n,-1e8,1e8));
  if(has(b,'trimMm')||!Array.isArray(w)||w.length<1||w.length>12||!w.every(exactPoint))return false;
  if(has(b,'tapPoint')&&!exactPoint(b.tapPoint))return false;
  if(has(b,'replaceUnionId')&&(!positiveId(b.replaceUnionId)||b.replaceUnionId===b.pipeId||has(b,'tapPoint')))return false;
  if(has(b,'serviceValve')){
    const v=b.serviceValve;
    if(!allowed(v,['legIndex','symbolId','center','faceToFaceMm'])||!Number.isInteger(v.legIndex)||!bounded(v.legIndex,0,w.length)||
      !positiveId(v.symbolId)||!exactPoint(v.center)||!bounded(v.faceToFaceMm,Number.MIN_VALUE,1000)||
      Array.isArray(b.wallSleeves)&&b.wallSleeves.some(r=>r?.legIndex===v.legIndex))return false;
  }
  if(!has(b,'wallSleeves'))return true;
  const s=b.wallSleeves;
  return Array.isArray(s)&&s.length>=1&&s.length<=4&&new Set(s.map(v=>v?.registrationId)).size===s.length&&
    new Set(s.map(v=>[v?.legIndex,v?.linkInstanceId,v?.linkedHostId].join(':'))).size===s.length&&s.every(v=>
      allowed(v,['legIndex','symbolId','linkInstanceId','linkedHostId','center','thicknessMm','registrationId'])&&
      Number.isInteger(v.legIndex)&&bounded(v.legIndex,0,w.length)&&['symbolId','linkInstanceId','linkedHostId'].every(k=>positiveId(v[k]))&&
      exactPoint(v.center)&&bounded(v.thicknessMm,Number.MIN_VALUE,1000)&&typeof v.registrationId==='string'&&
      v.registrationId.length>0&&v.registrationId.length<=100&&v.registrationId.trim()===v.registrationId&&!/[\x00-\x1f\x7f]/.test(v.registrationId));
}
export function validateNative036Operation(o){
  if(o.operationType==="reshape_tray_route_stock"){
    if(!allowed(o,["operationType","elementId","start","end","tagIds","openStockMode"])||!positiveId(o.elementId)||!point(o.start)||!point(o.end)||
      !opt(o,"openStockMode",x=>["axial_borrow","axial_borrow_90","elevation_lift","elevation_lift_trim"].includes(x))||
      !opt(o,"tagIds",x=>Array.isArray(x)&&x.length<=16&&new Set(x).size===x.length&&x.every(positiveId))||
      Math.hypot(o.start.xMm-o.end.xMm,o.start.yMm-o.end.yMm,o.start.zMm-o.end.zMm)<100)fail(o.operationType);
    return;
  }
  if(o.operationType==='activate_coordination_sleeve_symbol'&&(!allowed(o,['operationType','symbolId'])||!positiveId(o.symbolId)))fail(o.operationType);
  if(has(o,'createCoordinationPanelDistribution') && (o.createCoordinationPanelDistribution!==true||!isCoordinationDevice(o)||
      o.coordinationDeviceKind!=='wall'||!positiveId(o.symbolId)||!positiveId(o.replaceElementId)||!o.coordinationHost||
      o.parameters?.['BIP:ALL_MODEL_INSTANCE_COMMENTS']!=='RevitAuto_Coord_QuickDefault: wall_panel'||
      ['rotationDegrees','placementMode','supportAnchor','hydrantBranch'].some(k=>has(o,k))))fail('invalid_coordination_panel_distribution');
  if(isCoordinationExecution(o)) return validateCoordinationExecution(o);
  if(o.operationType==='create_family_instance'&&(has(o,'replaceElementId')||has(o,'hydrantBranch'))&&!isCoordinationDevice(o)) fail(o.operationType);
  if(isCoordinationDevice(o)){
    if(has(o,'hydrantBranch')){
      const b=o.hydrantBranch;
      if(o.parameters?.['BIP:ALL_MODEL_INSTANCE_COMMENTS']!=='RevitAuto_Coord_QuickDefault: wall_hydrant'||!positiveId(o.replaceElementId)||!allowed(b,['pipeId','pipeConnectorId','minClearanceMm','trimMm','waypoints','wallSleeves','tapPoint','replaceUnionId','serviceValve'])||
         !validHydrantRoute(b)||
         !positiveId(b.pipeId)||!Number.isInteger(b.pipeConnectorId)||!bounded(b.pipeConnectorId,0,2147483647)||
         !bounded(b.minClearanceMm,2200,10000)||!opt(b,'trimMm',n=>bounded(n,0,300)))fail(o.operationType);
    }
    const h=o.coordinationHost, role=o.coordinationDeviceKind, label=o.parameters?.['BIP:ALL_MODEL_INSTANCE_COMMENTS'];
    if(!['wall','overhead'].includes(role)||!positiveId(o.symbolId)||!positiveId(o.levelId)||!point(o.point)||
       typeof label!=='string'||!(label==='RevitAuto_Coord_QuickDefault'||label.startsWith('RevitAuto_Coord_QuickDefault: '))||
       ['hostElementId','linkedFloorUnderside','hostFace','fixedStructuralRole','steelSeatNormal','clearanceMm'].some(k=>has(o,k))||
       (role==='wall'&&(!allowed(h,['linkInstanceId','linkedWallId','searchAlongFace'])||!positiveId(h.linkInstanceId)||!positiveId(h.linkedWallId)||has(h,'searchAlongFace')&&(h.searchAlongFace!==true||!/^RevitAuto_Coord_QuickDefault: wall_(hydrant|panel|evacuation_sign)$/.test(label))))||
       (role==='overhead'&&has(o,'coordinationHost'))||
       (has(o,'replaceElementId')&&(!positiveId(o.replaceElementId)||!(role==='wall'&&['RevitAuto_Coord_QuickDefault: wall_hydrant','RevitAuto_Coord_QuickDefault: wall_panel'].includes(label)||role==='overhead'&&label==='RevitAuto_Coord_QuickDefault: parking_light_power')||(role==='wall'&&has(h,'searchAlongFace')))))fail(o.operationType);
  }
  if(o.operationType==='create_duct'&&['slopePercent','invertElevationMm','verifySlope'].some(k=>has(o,k)))fail(o.operationType);
  let fields;
  switch(o.operationType){
    case 'generate_parametric_family':
      if (isSpecialtyDoor(o)) {validateSpecialtyDoor(o);break;}
      if (isHostedWindow(o)) {validateHostedWindow(o);break;}
      if (has(o,'frameNormalOffsetMm')) fail(o.operationType);
      if (isMixedTrayTee(o)) {
        const d=['westWidthMm','eastWidthMm','branchWidthMm','westHeightMm','eastHeightMm','branchHeightMm','armExtensionMm'];
        if(!allowed(o,[...base,'geometryKind','familyName','templatePath','saveRfaPath','loadIntoProject',...d])||
           o.loadIntoProject!==false||!(/^(RA_自建_|RA_Gen_)[\p{L}\p{N}_-]{1,57}$/u).test(o.familyName??'')||
           ![['templatePath','.rft'],['saveRfaPath','.rfa']].every(([k,ext])=>typeof o[k]==='string'&&/^[A-Za-z]:[\\/]/.test(o[k])&&!o[k].split(/[\\/]/).some(s=>['.','..'].includes(s))&&o[k].toLowerCase().endsWith(ext))||
           !d.every(k=>bounded(o[k],30,k==='armExtensionMm'?300:k.includes('Height')?600:2400)))fail(o.operationType);
        break;
      }
      if(!isFlushTerminal(o))break;
      fields=['geometryKind','familyName','templatePath','saveRfaPath','loadIntoProject','widthMm','heightMm','depthMm','systemType'];
      if(!allowed(o,[...base,...fields])||!fields.every(k=>has(o,k))||o.loadIntoProject!==false||
        typeof o.familyName!=='string'||!(/^[\p{L}\p{N}_-]{1,64}$/u).test(o.familyName)||
        !['ExhaustAir','SupplyAir','ReturnAir'].includes(o.systemType)||
        ![['templatePath','.rft'],['saveRfaPath','.rfa']].every(([k,ext])=>typeof o[k]==='string'&&path.win32.parse(o[k]).root.length>=3&&path.win32.isAbsolute(o[k])&&o[k].toLowerCase().endsWith(ext))||
        !['widthMm','heightMm'].every(k=>Number.isFinite(o[k])&&o[k]>=20&&o[k]<=50000)||
        !Number.isFinite(o.depthMm)||o.depthMm<1||o.depthMm>500)fail(o.operationType);
      break;
    case 'configure_mep_system_type':
      fields=['abbreviation','calculationLevel','lineColor','lineWeight','linePatternId','materialId'];
      if(!allowed(o,[...base,'systemTypeId',...fields])||!idOrAlias(o.systemTypeId)||!fields.some(k=>has(o,k))||
        !opt(o,'abbreviation',v=>clean(v,255))||!opt(o,'calculationLevel',v=>['None','Flow','Performance','All'].includes(v))||
        !opt(o,'lineColor',rgb)||!opt(o,'lineWeight',v=>Number.isInteger(v)&&v>=1&&v<=16)||
        !opt(o,'linePatternId',positiveId)||!opt(o,'materialId',positiveId))fail(o.operationType);break;
    case 'adjust_mep_curve_endpoint':
      if(!allowed(o,[...base,'elementId','endpoint','target','offset','maxDisplacementMm'])||!positiveId(o.elementId)||!['start','end'].includes(o.endpoint)||
        Number(has(o,'target'))+Number(has(o,'offset'))!==1||!point(o.target??o.offset)||
        !opt(o,'maxDisplacementMm',v=>Number.isFinite(v)&&v>0&&v<=50)||
        (has(o,'offset')&&Math.hypot(o.offset.xMm,o.offset.yMm,o.offset.zMm)>(o.maxDisplacementMm??10)+1e-9))fail(o.operationType);
      break;
    case 'set_view_filter_override':
      if(!filterExtended(o))break;
      fields=['categories','rule','rules','logicalOp','visible','surfaceColor','cutColor','projectionLineColor','cutLineColor','transparency','halftone'];
      if(!allowed(o,[...base,'viewId','filterName','removeFromView',...fields])||!idOrAlias(o.viewId)||!clean(o.filterName,100)||!opt(o,'removeFromView',v=>typeof v==='boolean'))fail(o.operationType);
      if(o.removeFromView===true){if(fields.some(k=>has(o,k)))fail(o.operationType);break;}
      if(!Array.isArray(o.categories)||o.categories.length<1||o.categories.length>20||new Set(o.categories).size!==o.categories.length||
         o.categories.some(c=>typeof c!=='string'||!/^OST_\w{1,76}$/.test(c))||has(o,'rule')&&has(o,'rules')||
         !opt(o,'rules',v=>Array.isArray(v)&&v.length>=1&&v.length<=64)||
         !opt(o,'logicalOp',v=>has(o,'rules')&&['and','or'].includes(v)))fail(o.operationType);
      for(const r of o.rules??(has(o,'rule')?[o.rule]:[])){
        if(!allowed(r,['parameterName','evaluator','value'])||!clean(r.parameterName,100)||
          !['equals','contains','beginsWith','greater','less','notEquals','notContains'].includes(r.evaluator)||
          !(typeof r.value==='string'||Number.isFinite(r.value))||
          ['contains','beginsWith','notContains'].includes(r.evaluator)&&typeof r.value!=='string')fail(o.operationType);
      }
      if(!['surfaceColor','cutColor','projectionLineColor','cutLineColor'].every(k=>opt(o,k,filterRgb))||
        !['visible','halftone'].every(k=>opt(o,k,v=>typeof v==='boolean'))||
        !opt(o,'transparency',v=>Number.isInteger(v)&&v>=0&&v<=100))fail(o.operationType);
      break;
    case 'create_pipe':
      if(!hasSlopedPipeInput(o))break;
      if(o.verifySlope===false&&!has(o,'slopePercent')&&!has(o,'invertElevationMm'))break;
      if(!opt(o,'verifySlope',v=>typeof v==='boolean')||!opt(o,'slopePercent',v=>Number.isFinite(v)&&v!==0)||
        !opt(o,'invertElevationMm',v=>Number.isFinite(v)&&Math.abs(v)<=1e8)||
        !point(o.start)||!point(o.end))fail(o.operationType);
      { const run=Math.hypot(o.end.xMm-o.start.xMm,o.end.yMm-o.start.yMm), rise=o.end.zMm-o.start.zMm;
        if(run<=0.001||rise===0||has(o,'slopePercent')&&(Math.sign(o.slopePercent)!==Math.sign(rise)||Math.abs(rise/run*100-o.slopePercent)>0.05+1e-9))fail(o.operationType); }
      break;
    case 'configure_duct_type':case 'configure_cable_tray_type':
      if(!allowed(o,[...base,'typeId','fittings'])||!positiveId(o.typeId)||
         !allowed(o.fittings,['elbow','tee','cross','transition'])||Object.keys(o.fittings).length===0||
         !Object.values(o.fittings).every(positiveId)||new Set(Object.values(o.fittings)).size!==Object.keys(o.fittings).length)fail(o.operationType);
      break;
    case 'resize_mep_run':
      if(!allowed(o,[...base,'elementId','elementIds','diameterMm','widthMm','heightMm','anchor'])||
         Number(has(o,'elementId'))+Number(has(o,'elementIds'))!==1||!opt(o,'elementId',positiveId)||
         !opt(o,'elementIds',v=>Array.isArray(v)&&v.length>0&&v.length<=128&&v.every(positiveId)&&new Set(v).size===v.length)||
         !(has(o,'diameterMm')?!has(o,'widthMm')&&!has(o,'heightMm'):has(o,'widthMm')&&has(o,'heightMm'))||
         !['diameterMm','widthMm','heightMm'].every(k=>opt(o,k,v=>Number.isFinite(v)&&v>0&&v<=50000))||
         !opt(o,'anchor',v=>['top','center','bottom'].includes(v)))fail(o.operationType);
      break;
    case 'place_penetration_sleeves': {
      const dimension=v=>Number.isFinite(v)&&v>0&&v<=10000;
      const row=v=>{
        if(!allowed(v,['registrationId','pipeId','ductId','cableTrayId','linkInstanceId','linkedHostId','center','thicknessMm',
          'diameterMm','widthMm','heightMm','symbolId'])||!clean(v.registrationId,100)||
          !positiveId(v.linkInstanceId)||!positiveId(v.linkedHostId)||!point(v.center)||!dimension(v.thicknessMm)||
          !opt(v,'symbolId',positiveId))return false;
        if(has(v,'pipeId'))return positiveId(v.pipeId)&&dimension(v.diameterMm)&&
          !['ductId','cableTrayId','widthMm','heightMm'].some(k=>has(v,k));
        return has(v,'ductId')!==has(v,'cableTrayId')&&positiveId(v.ductId??v.cableTrayId)&&dimension(v.widthMm)&&dimension(v.heightMm)&&!has(v,'diameterMm');
      };
      if(!allowed(o,[...base,'symbolId','levelId','penetrations'])||!positiveId(o.symbolId)||!positiveId(o.levelId)||
         !Array.isArray(o.penetrations)||o.penetrations.length<1||o.penetrations.length>100||
         !o.penetrations.every(row)||
         new Set(o.penetrations.map(v=>v.registrationId.toLowerCase())).size!==o.penetrations.length||
         new Set(o.penetrations.map(v=>[v.pipeId??v.ductId??v.cableTrayId,v.linkInstanceId,v.linkedHostId].join(':'))).size!==o.penetrations.length)
        fail(o.operationType);
      break;
    }
  }
}
