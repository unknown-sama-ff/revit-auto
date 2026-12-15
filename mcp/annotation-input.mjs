import {describeArgumentKeys} from './argument-diagnostics.mjs';

const common=['operationType','id','dependencies','parameters','mark'];
const fields={
 create_tag:[...common,'elementId','viewId','tagTypeId','xMm','yMm','zMm','leader','reviewedMepLeader'],
 create_dimension:[...common,'viewId','dimensionTypeId','start','end','references']
};
const invalid=message=>Object.assign(new Error(message),{code:'invalid_annotation_input'});

export function validateAnnotationInput(op){
 const allowed=fields[op.operationType];if(!allowed)return;
 const diagnostics=describeArgumentKeys(Object.keys(op),allowed);
 if(diagnostics.counts.unknown)throw Object.assign(invalid(`${op.operationType}: unsupported annotation fields.`),{details:diagnostics});
 const typeField=op.operationType==='create_tag'?'tagTypeId':'dimensionTypeId';
 if(Object.hasOwn(op,typeField)){
  const value=op[typeField];
  if(!(Number.isSafeInteger(value)&&value>0)&&!(typeof value==='string'&&value.startsWith('@')&&value.length>1))
   throw invalid(`${op.operationType}: ${typeField} must be a positive id or a prior @reference when supplied.`);
 }
 if(op.operationType==='create_tag'&&Object.hasOwn(op,'reviewedMepLeader')){
   const req=op.reviewedMepLeader, size=req?.sizeText,z=req?.elevationText;
   const bent=req!=null&&Object.hasOwn(req,'elbowMm'),p=req?.elbowMm;
   if(bent&&(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).length!==3||
      !['xMm','yMm','zMm'].every(k=>Number.isFinite(p[k])&&Math.abs(p[k])<=1e7)))
     throw invalid('Invalid reviewed leader elbow.');
   if(!req||typeof req!=='object'||Array.isArray(req)||Object.keys(req).length!==(bent?3:2)||op.leader!==true||op.tagTypeId==null||
      [size,z].some(t=>typeof t!=='string'||!t.trim()||t.length<2||t.length>50||/[\u0000-\u001f\u007f]/u.test(t))||
      size.includes(z)||z.includes(size))throw invalid('Native MEP leader requires separate reviewed size/elevation tokens.');
 }
 if(op.operationType==='create_dimension'){
  const refs=op.references;
  if(!Array.isArray(refs)||refs.length<2||refs.length>128||refs.some(r=>typeof r!=='string'||!r.trim()||r.length>4096)||new Set(refs).size!==refs.length)
   throw invalid('create_dimension: references must contain 2..128 distinct nonblank stable-reference strings, each at most 4096 characters.');
 }
}
