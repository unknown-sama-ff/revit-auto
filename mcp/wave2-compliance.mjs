import {z} from 'zod';

export const wave2Feature='coordination-compliance-wave2-v1';
const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const revision=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const coord=z.number().finite().min(-1e7).max(1e7);
const unique=(list)=>new Set(list).size===list.length;
const ids=(max)=>z.array(id).min(1).max(max).refine(unique);
const pin={documentIdentity:z.string().trim().min(1).max(200),expectedRevision:revision};
const point=z.object({xMm:coord,yMm:coord,obstructionId:id.optional()}).strict();
const shape={
  ...pin,
  kind:z.enum(['space','heatmap','sprinkler','flow']),
  elementIds:ids(6000).optional(),
  check:z.enum(['panel','hydrant','valve','flange','wall','light']).optional(),
  sprinklerAssumptionSystemTypeIds:ids(32).optional(),
  finishedFloorZMm:coord.optional(),
  hinge:z.enum(['left','right']).optional(),
  hingeEvidence:z.string().trim().min(1).max(300).optional(),
  valveSpace:z.object({localFace:z.enum(['x+','x-','y+','y-','z+','z-']),depthMm:z.number().positive().max(5000),widthMm:z.number().positive().max(5000),heightMm:z.number().positive().max(5000),evidence:z.string().trim().min(1).max(300)}).strict().optional(),
  points:z.array(point).min(1).max(512).optional(),
  minZMm:coord.optional(),floorSearchTopZMm:coord.optional(),maxZMm:coord.optional(),
  sampleKind:z.enum(['grid','reference']).optional(),
  supportIds:ids(1024).optional(),
  finishedFloorSources:z.array(z.object({linkInstanceId:revision,elementId:id}).strict()).max(256).optional(),
  flowScenarios:z.array(z.object({elementId:id,caseId:z.string().trim().min(1).max(80),m3s:z.number().positive().finite(),source:z.string().trim().min(1).max(512)}).strict()).max(10000).optional(),designFlows:z.array(z.object({elementId:id,m3s:z.number().positive().finite(),source:z.string().trim().min(1).max(300)}).strict()).max(6000).optional(),
  velocityLimits:z.array(z.object({systemTypeId:id,maxMps:z.number().positive().finite(),source:z.string().trim().min(1).max(300)}).strict()).max(100).optional()
};
export const wave2InputShape=shape;
const byKind={
  space:['elementIds','check','finishedFloorZMm','hinge','hingeEvidence','valveSpace','sprinklerAssumptionSystemTypeIds'],
  heatmap:['points','minZMm','floorSearchTopZMm','maxZMm','sampleKind','supportIds','finishedFloorSources'],
  sprinkler:['elementIds'],
  flow:['elementIds','velocityLimits','designFlows','flowScenarios']
};
function invalid(message){throw Object.assign(new Error(message),{code:'invalid_wave2_compliance'});}
export function validateWave2(input){
 const parsed=z.object(shape).strict().safeParse(input);
 if(!parsed.success) invalid(parsed.error.issues.map(x=>x.path.join('.')+': '+x.message).join('; '));
 const r=parsed.data;
 if(Object.keys(r).some(k=>!Object.hasOwn(pin,k)&&k!=='kind'&&!byKind[r.kind].includes(k))) invalid('Field does not belong to selected check.');
 if(r.kind==='heatmap'){
   if(!r.points || !(r.minZMm<r.floorSearchTopZMm&&r.floorSearchTopZMm<r.maxZMm&&r.maxZMm-r.minZMm<=30000)) invalid('Invalid points or vertical window.');
   if(r.sampleKind!=='reference'&&r.points.some(p=>p.obstructionId||[p.xMm,p.yMm].some(x=>Math.abs((x-500)/1000-Math.round((x-500)/1000))>1e-8))) invalid('Grid points must be 1 m cell centers.');
   if(!unique(r.points.map(p=>[p.xMm,p.yMm,p.obstructionId??0].join(':'))))invalid('Duplicate sample points.');
   if(!unique((r.finishedFloorSources??[]).map(p=>p.linkInstanceId+':'+p.elementId)))invalid('Duplicate finished-floor sources.');
 }else if(!r.elementIds || (r.kind==='space'&&(r.elementIds.length>50||!r.check))) invalid('Missing bounded element IDs or check.');
 if(r.kind==='space' && ((r.hinge||r.hingeEvidence)&&(r.check!=='hydrant'||!r.hinge||!r.hingeEvidence)||r.valveSpace&&r.check!=='valve'||r.finishedFloorZMm!==undefined&&r.check!=='light')) invalid('Evidence does not match check.');
 if(r.sprinklerAssumptionSystemTypeIds&&r.check!=='flange')invalid('Sprinkler joint assumptions apply only to flange checks.');
 if(r.kind==='flow'&&!unique((r.velocityLimits??[]).map(q=>q.systemTypeId))) invalid('Duplicate system velocity limits.');
 return r;
}
export async function auditWave2(input,bridge,signal){
 return bridge('revit.coordination.wave2_audit',validateWave2(input),signal,{requiredFeatures:[wave2Feature]});
}

export function validateWave2HeatmapView(op){
 const validate=z.object({operationType:z.literal('create_coordination_heatmap_view'),name:z.string().min(1).max(110).refine(x=>x.trim()===x),
  sourceRevision:revision,rows:z.array(z.object({xMm:coord,yMm:coord,cells:z.number().int().min(1).max(250),band:z.enum(['red','yellow','green','unknown','structural_reference','no_mep','geometry_review'])}).strict()).min(1).max(2500)}).strict().safeParse(op);
 if(!validate.success)invalid('Invalid heatmap-view operation.');
 const occupied=new Set();
 for(const {xMm,yMm,cells} of validate.data.rows){
  if((xMm-500)%1000||(yMm-500)%1000||xMm+(cells-1)*1000>1e7)invalid('Misaligned heatmap row.');
  for(let i=0;i<cells;i++){
   const k=(xMm+i*1000)+':'+yMm;if(occupied.has(k)||occupied.size>=12000)invalid('Duplicate or excessive heatmap cells.');
   occupied.add(k);
  }
 }
 return validate.data;
}
