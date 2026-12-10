import {validateOperations} from './workflows.mjs';
const comments='ALL_MODEL_INSTANCE_COMMENTS',system='RBS_SYSTEM_NAME_PARAM';
export const servicePalette=Object.freeze({
 hydrant:[207,34,45],sprinkler:[227,111,28],domestic:[40,111,199],smoke:[0,140,79],
 ventilation:[22,139,144],fireTray:[140,29,42],powerTray:[181,134,12],weakTray:[118,64,177]
});
export const serviceLabels={hydrant:'消火栓',sprinkler:'自动喷淋',domestic:'生活给水',smoke:'防排烟',ventilation:'通风',fireTray:'消防桥架',powerTray:'强电桥架',weakTray:'弱电桥架'};
const pipes=['OST_PipeCurves','OST_PipeFitting','OST_PipeAccessory'];
const ducts=['OST_DuctCurves','OST_DuctFitting','OST_DuctAccessory'];
const trays=['OST_CableTray','OST_CableTrayFitting'];
const discipline={hydrant:pipes,sprinkler:pipes,domestic:pipes,smoke:ducts,ventilation:ducts,fireTray:trays,powerTray:trays,weakTray:trays};
export function palettePlan({viewIds,classes,hiddenCategories=[],grayCategories=[],existingFilterNames=[]}){
 if(!Array.isArray(viewIds)||!viewIds.length||viewIds.length>20||new Set(viewIds).size!==viewIds.length||viewIds.some(v=>!Number.isSafeInteger(v)||v<=0))throw Error('Invalid reviewed palette views.');
 const operations=[],missing=Object.keys(servicePalette).filter(key=>!classes[key]?.length);
 for(const [key,entries] of Object.entries(classes)){
 if(!servicePalette[key]||!entries.length)throw Error('Unknown or empty service evidence.');
 for(const [index,e] of entries.entries()){
 if(!Array.isArray(e.rules)||!e.rules.length||e.rules.some(r=>![comments,system].includes(r.parameterName)||typeof r.value!=='string'||!r.value.trim()))throw Error('Missing native service evidence.');
 const [r,g,b]=servicePalette[key],color={red:r,green:g,blue:b};
 const expected=discipline[key];
 if(!Array.isArray(e.categories)||!e.categories.length||e.categories.some(c=>!expected.includes(c)))throw Error("Service categories cross MEP disciplines.");
 for(const viewId of viewIds)operations.push({operationType:'set_view_filter_override',viewId,filterName:e.filterName??(existingFilterNames.includes('RA MEP Palette - '+key+' '+(index+1))?'RA MEP Palette - '+key:'机电分色 - '+serviceLabels[key])+' '+(index+1),categories:[...expected],rules:e.rules,logicalOp:e.logicalOp??'or',projectionLineColor:color,cutLineColor:color,surfaceColor:color,cutColor:color,visible:true});
 }}
 for(const [name,groups] of [['Clutter',hiddenCategories],['Underlay',grayCategories]])for(const category of groups)for(const viewId of viewIds){
 const color={red:145,green:145,blue:145};
 operations.push({operationType:'set_view_filter_override',viewId,filterName:existingFilterNames.includes('RA MEP Palette - '+name+' '+category)?'RA MEP Palette - '+name+' '+category:'机电分色 - '+(name==='Clutter'?'隐藏辅助类别':'底图灰显')+' '+category,categories:[category],...(name==='Clutter'?{visible:false}:{visible:true,halftone:true,projectionLineColor:color,cutLineColor:color})});
 }
 return {operations:validateOperations(operations),missing};
}
export function serviceMatches(operations,row){
 const claims=new Set();
 for(const op of operations){
 if(!op.rules||!op.categories.includes(row.category))continue;
 const matches=op.rules.map(r=>{let v=String(row.values[r.parameterName]??'').toLowerCase(),q=r.value.toLowerCase();return r.evaluator==='contains'?v.includes(q):r.evaluator==='equals'?v===q:r.evaluator==='beginsWith'?v.startsWith(q):r.evaluator==='notContains'?!v.includes(q):r.evaluator==='notEquals'?v!==q:false;});
 if(op.logicalOp==='and'?matches.every(Boolean):matches.some(Boolean)){const color=op.projectionLineColor;const k=Object.keys(servicePalette).find(k=>color&&servicePalette[k].every((v,i)=>v===[color.red,color.green,color.blue][i]));if(k)claims.add(k);}
 }
 return [...claims];
}

/** Creation-only: the service must be proven by the caller; never infer a system from location or color. */
export function serviceIdentificationPlan({create,service,explicitLabel}){
 const expected=create?.operationType==='create_pipe'?pipes:create?.operationType==='create_cable_tray'?trays:undefined;
 if(!expected||discipline[service]!==expected||typeof create.id!=='string'||!create.id.length)throw Error('Verified service, matching discipline and creation alias required.');
 const label=explicitLabel??serviceLabels[service];
 if(typeof label!=='string'||!label.trim()||label.length>120)throw Error('Invalid explicit service label.');
 return validateOperations([create,{operationType:'set_parameter',elementId:'@'+create.id,parameter:'BIP:ALL_MODEL_INSTANCE_COMMENTS',value:label,...(create.groupKey?{groupKey:create.groupKey}:{})}]);
}

/** Stable instance evidence from the native authoring transaction. Keep legacy rules intact. */
export function continuityPalettePlan(viewIds,categories=Object.keys(servicePalette)) {
 const classes=Object.fromEntries(categories.map(key=>{
  if(!discipline[key])throw Error('Unknown native service.');
  return [key,[{categories:discipline[key],filterName:'机电连续着色 - '+serviceLabels[key],rules:[{parameterName:comments,evaluator:'contains',value:'RA-SERVICE:'+key+';'}]}]];
 }));
 const plan=palettePlan({viewIds,classes});
 const sleeves=[];
 for(const key of categories) {
  const [red,green,blue]=servicePalette[key],rgb={red,green,blue};
  for(const viewId of viewIds)sleeves.push({operationType:'set_view_filter_override',viewId,filterName:'套管连续着色 - '+serviceLabels[key],categories:['OST_GenericModel'],rules:[{parameterName:comments,evaluator:'beginsWith',value:'Sleeve registration: '},{parameterName:comments,evaluator:'contains',value:'RA-SERVICE:'+key+';'}],logicalOp:'and',projectionLineColor:rgb,cutLineColor:rgb,surfaceColor:rgb,cutColor:rgb,visible:true});
 }
 return validateOperations([...plan.operations,...sleeves]);
}

/** Only exact audited native system names may classify the connected exhaust terminals. */
export function connectedExhaustTerminalPalette(viewIds,systemNames){
 if(!Array.isArray(viewIds)||!viewIds.length||viewIds.length>20||viewIds.some(v=>!Number.isSafeInteger(v)||v<=0)||new Set(viewIds).size!==viewIds.length)
   throw Error('Exact exhaust palette views required.');
 if(!Array.isArray(systemNames)||!systemNames.length||systemNames.length>16||systemNames.some(n=>typeof n!=='string'||!n.trim()||n.length>120)||new Set(systemNames).size!==systemNames.length)
   throw Error('Exact native exhaust system names required.');
 const [red,green,blue]=servicePalette.smoke,color={red,green,blue};
 return validateOperations(viewIds.map(viewId=>({operationType:'set_view_filter_override',viewId,filterName:'原生已接排风末端',categories:['OST_DuctTerminal'],
  rules:systemNames.map(value=>({parameterName:system,evaluator:'equals',value})),logicalOp:'or',projectionLineColor:color,cutLineColor:color,surfaceColor:color,cutColor:color,visible:true})));
}
