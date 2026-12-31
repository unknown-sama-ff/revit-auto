// Adapted from bimwright/rvt-mcp b44ee0b (Apache-2.0); see THIRD_PARTY_NOTICES.md.
// The native host owns symbol/category/placement validation and all transactions.
const metadata=['operationType','id','dependencies'];
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const finite=(value,field)=>{if(typeof value!=='number'||!Number.isFinite(value)||Math.abs(value)>1e8)throw new Error(`${field} must be a bounded finite number in millimeters.`);};
function point(value,field){
 if(!object(value)||Object.keys(value).length!==3||!['xMm','yMm','zMm'].every(key=>Object.hasOwn(value,key)))throw new Error(`${field} requires explicit xMm/yMm/zMm; source elevation is never inferred.`);
 for(const key of ['xMm','yMm','zMm'])finite(value[key],field+'.'+key);
}
export function validateStructuralElement(op){
 const beam=op?.operationType==='create_structural_beam';
 if(!beam&&op?.operationType!=='create_isolated_foundation')throw new Error('Unsupported structural element operation.');
 const required=['symbolId','levelId',...(beam?['start','end']:['point'])];
 const allowed=[...metadata,...required,'rotationDegrees',...(beam?['structuralMaterialId','disallowJoin','disallowJoinStart','disallowJoinEnd','topologyPriority','allowOverlap','startJoinCutbackMm','endJoinCutbackMm','startExtensionMm','endExtensionMm','yJustification','zJustification']:['expectedPlanSize','expectedVerticalExtent'])];
 if(!object(op)||Object.keys(op).some(key=>!allowed.includes(key))||required.some(key=>!Object.hasOwn(op,key)))throw new Error('Structural creation requires existing symbolId/levelId and complete geometry; unknown fields are refused.');
 for(const field of ['symbolId','levelId'])if(!Number.isSafeInteger(op[field])||op[field]<=0)throw new Error(`${field} must identify an existing native element; deferred types and levels require a separate preview.`);
 if(beam){
  if(Object.hasOwn(op,'structuralMaterialId')&&(!Number.isSafeInteger(op.structuralMaterialId)||op.structuralMaterialId<=0))throw new Error('structuralMaterialId must identify an existing native material.');
  point(op.start,'start');point(op.end,'end');
  if(Math.hypot(op.end.xMm-op.start.xMm,op.end.yMm-op.start.yMm)<1)throw new Error('A beam requires at least 1 mm horizontal span; vertical members use the column adapter.');
  for(const jf of ['disallowJoin','disallowJoinStart','disallowJoinEnd','allowOverlap'])if(Object.hasOwn(op,jf)&&typeof op[jf]!=='boolean')throw new Error(`${jf} must be a boolean.`);
  for(const key of ['startJoinCutbackMm','endJoinCutbackMm','startExtensionMm','endExtensionMm']){
   if(!Object.hasOwn(op,key))continue;
   finite(op[key],key);
   if(key.endsWith('JoinCutbackMm')&&op[key]<0)throw new Error(key+' must be non-negative.');
  }
  for(const [key,values] of [['yJustification',['left','center','origin','right']],['zJustification',['top','center','origin','bottom']]]){
   if(Object.hasOwn(op,key)&&!values.includes(op[key]))throw new Error(key+' must be one of '+values.join(', ')+'.');
  }
  if(Object.hasOwn(op,'topologyPriority'))finite(op.topologyPriority,'topologyPriority');
 }else{
  point(op.point,'point');
  if(Object.hasOwn(op,'expectedVerticalExtent')){
   const extent=op.expectedVerticalExtent;
   const fields=['topMm','bottomMm','depthMm'];
   if(!object(extent)||Object.keys(extent).length!==fields.length||!fields.every(key=>Object.hasOwn(extent,key)))
    throw new Error('expectedVerticalExtent requires topMm, bottomMm and depthMm.');
   for(const key of fields)finite(extent[key],'expectedVerticalExtent.'+key);
   if(extent.topMm<=extent.bottomMm||extent.depthMm<=0||Math.abs(extent.topMm-extent.bottomMm-extent.depthMm)>0.01)
    throw new Error('expectedVerticalExtent requires positive depth consistent with top minus bottom within 0.01 mm.');
  }
  if(Object.hasOwn(op,'expectedPlanSize')){
   const size=op.expectedPlanSize;
   if(!object(size)||Object.keys(size).length!==2||!['widthMm','depthMm'].every(key=>Object.hasOwn(size,key)))
    throw new Error('expectedPlanSize requires widthMm and depthMm.');
   for(const key of ['widthMm','depthMm']){
    finite(size[key],'expectedPlanSize.'+key);
    if(size[key]<=0)throw new Error('expectedPlanSize dimensions must be positive.');
   }
  }
 }
 if(Object.hasOwn(op,'rotationDegrees')){finite(op.rotationDegrees,'rotationDegrees');if(Math.abs(op.rotationDegrees)>360)throw new Error('rotationDegrees must be in [-360,360].');}
 return op;
}

export async function requireStructuralHostFeature(call,signal,additionalFeatures=[]){
 const host=await call('revit.bridge.info',{},signal);
 const requiredFeatures=['controlled-structural-elements',...additionalFeatures];
 if(!Array.isArray(host?.features)||requiredFeatures.some(feature=>!host.features.includes(feature))){
  const error=new Error('The loaded Revit add-in does not provide '+requiredFeatures.join(', ')+'. This source is staged; no structural plan was requested. Load the combined candidate when needed.');
  error.code='structural_native_feature_unavailable';throw error;
 }
 return{requiredFeature:'controlled-structural-elements',requiredFeatures,moduleVersionId:host.moduleVersionId,nativeAcceptance:false};
}
