import path from 'node:path';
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
export const isFlushTerminal=o=>o?.operationType==='generate_parametric_family'&&o.geometryKind==='mep_duct_terminal_flush';
export const hasSlopedPipeInput=o=>o?.operationType==='create_pipe'&&['slopePercent','invertElevationMm','verifySlope'].some(k=>has(o,k));
const features={
  configure_mep_system_type:'mep-system-type-config-v1',adjust_mep_curve_endpoint:'mep-curve-endpoint-nudge-v1',configure_duct_type:'mep-routing-preferences-v1',
  configure_cable_tray_type:'mep-routing-preferences-v1',resize_mep_run:'mep-curve-resize-v1',place_penetration_sleeves:'mep-penetration-sleeves-v1'
};
export function native036Features(operations){
  return [...new Set(operations.flatMap(o=>features[o?.operationType]?[features[o.operationType]]:
    o?.operationType==='set_view_filter_override'&&filterExtended(o)?['view-parameter-filter-v1']:
    isFlushTerminal(o)?['mep-flush-terminal-family-v1']:hasSlopedPipeInput(o)?['mep-sloped-pipe-v1']:[]))];
}
export function validateNative036Operation(o){
  if(o.operationType==='create_duct'&&['slopePercent','invertElevationMm','verifySlope'].some(k=>has(o,k)))fail(o.operationType);
  let fields;
  switch(o.operationType){
    case 'generate_parametric_family':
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
        if(!allowed(v,['registrationId','pipeId','ductId','linkInstanceId','linkedHostId','center','thicknessMm',
          'diameterMm','widthMm','heightMm','symbolId'])||!clean(v.registrationId,100)||
          !positiveId(v.linkInstanceId)||!positiveId(v.linkedHostId)||!point(v.center)||!dimension(v.thicknessMm)||
          !opt(v,'symbolId',positiveId))return false;
        if(has(v,'pipeId'))return positiveId(v.pipeId)&&dimension(v.diameterMm)&&
          !['ductId','widthMm','heightMm'].some(k=>has(v,k));
        return positiveId(v.ductId)&&dimension(v.widthMm)&&dimension(v.heightMm)&&!has(v,'diameterMm');
      };
      if(!allowed(o,[...base,'symbolId','levelId','penetrations'])||!positiveId(o.symbolId)||!positiveId(o.levelId)||
         !Array.isArray(o.penetrations)||o.penetrations.length<1||o.penetrations.length>100||
         !o.penetrations.every(row)||
         new Set(o.penetrations.map(v=>v.registrationId.toLowerCase())).size!==o.penetrations.length||
         new Set(o.penetrations.map(v=>[v.pipeId??v.ductId,v.linkInstanceId,v.linkedHostId].join(':'))).size!==o.penetrations.length)
        fail(o.operationType);
      break;
    }
  }
}
