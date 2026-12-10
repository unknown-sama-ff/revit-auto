import {validateOperations} from './workflows.mjs';
const comments='ALL_MODEL_INSTANCE_COMMENTS',system='RBS_SYSTEM_NAME_PARAM';
export const servicePalette=Object.freeze({
 hydrant:[207,34,45],sprinkler:[227,111,28],domestic:[40,111,199],smoke:[0,140,79],
 ventilation:[22,139,144],fireTray:[140,29,42],powerTray:[181,134,12],weakTray:[118,64,177]
});
const pipes=['OST_PipeCurves','OST_PipeFitting','OST_PipeAccessory'];
const ducts=['OST_DuctCurves','OST_DuctFitting','OST_DuctAccessory'];
const trays=['OST_CableTray','OST_CableTrayFitting'];
const discipline={hydrant:pipes,sprinkler:pipes,domestic:pipes,smoke:ducts,ventilation:ducts,fireTray:trays,powerTray:trays,weakTray:trays};
export function palettePlan({viewIds,classes,hiddenCategories=[],grayCategories=[]}){
 if(!Array.isArray(viewIds)||!viewIds.length||viewIds.length>20||new Set(viewIds).size!==viewIds.length||viewIds.some(v=>!Number.isSafeInteger(v)||v<=0))throw Error('Invalid reviewed palette views.');
 const operations=[],missing=Object.keys(servicePalette).filter(key=>!classes[key]?.length);
 for(const [key,entries] of Object.entries(classes)){
 if(!servicePalette[key]||!entries.length)throw Error('Unknown or empty service evidence.');
 for(const [index,e] of entries.entries()){
 if(!Array.isArray(e.rules)||!e.rules.length||e.rules.some(r=>![comments,system].includes(r.parameterName)||typeof r.value!=='string'||!r.value.trim()))throw Error('Missing native service evidence.');
 const [r,g,b]=servicePalette[key],color={red:r,green:g,blue:b};
 const expected=discipline[key];
 if(!Array.isArray(e.categories)||!e.categories.length||e.categories.some(c=>!expected.includes(c)))throw Error("Service categories cross MEP disciplines.");
 for(const viewId of viewIds)operations.push({operationType:'set_view_filter_override',viewId,filterName:'RA MEP Palette - '+key+' '+(index+1),categories:[...expected],rules:e.rules,logicalOp:e.logicalOp??'or',projectionLineColor:color,cutLineColor:color,surfaceColor:color,cutColor:color,visible:true});
 }}
 for(const [name,groups] of [['Clutter',hiddenCategories],['Underlay',grayCategories]])for(const category of groups)for(const viewId of viewIds){
 const color={red:145,green:145,blue:145};
 operations.push({operationType:'set_view_filter_override',viewId,filterName:'RA MEP Palette - '+name+' '+category,categories:[category],...(name==='Clutter'?{visible:false}:{visible:true,halftone:true,projectionLineColor:color,cutLineColor:color})});
 }
 return {operations:validateOperations(operations),missing};
}
export function serviceMatches(operations,row){
 const claims=new Set();
 for(const op of operations){
 if(!op.rules||!op.categories.includes(row.category))continue;
 const matches=op.rules.map(r=>{let v=String(row.values[r.parameterName]??'').toLowerCase(),q=r.value.toLowerCase();return r.evaluator==='contains'?v.includes(q):r.evaluator==='equals'?v===q:r.evaluator==='beginsWith'?v.startsWith(q):r.evaluator==='notContains'?!v.includes(q):r.evaluator==='notEquals'?v!==q:false;});
 if(op.logicalOp==='and'?matches.every(Boolean):matches.some(Boolean))claims.add(op.filterName.split(' - ')[1].split(' ')[0]);
 }
 return [...claims];
}
