import path from 'node:path';
import {z} from 'zod';

const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const rev=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text=z.string().trim().min(1).max(200);
const dimension=z.object({
  parameterId:z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).refine(n=>n!==0),
  name:text,valueMm:z.number().finite().positive().max(15_000)
}).strict();
const section=z.object({
  sourceTypeId:id,category:z.enum(['OST_StructuralFraming','OST_StructuralColumns']),
  name:text,dimensions:z.tuple([dimension,dimension])
}).strict().refine(({dimensions:[a,b]})=>a.parameterId!==b.parameterId&&a.name!==b.name,
  'Two distinct exact dimension parameters are required.');
const pair=z.object({firstWallId:id,secondWallId:id}).strict()
  .refine(x=>x.firstWallId!==x.secondWallId,'A wall cannot join itself.');
const pin={
  documentIdentity:text,expectedRevision:rev,
  expectedLocalRvt:z.string().min(8).max(1024).refine(s=>
    /^[A-Za-z]:[\\/]/.test(s)&&!/[\x00-\x1f<>*"|?]/.test(s)&&
    !s.slice(2).includes(':')&&!s.split(/[\\/]/).includes('..')&&
    path.win32.extname(s).toLowerCase()==='.rvt','An exact absolute local RVT path is required.')
};
export const cadSafeBatchPreviewSchema=z.object({
  ...pin,modelingKickoffId:z.string().regex(/^[a-f0-9]{32}$/).optional(),modelingScope:z.string().trim().min(1).max(120).optional(),mode:z.enum(['blank','sections','wallJoins']),
  sections:z.array(section).min(1).max(20).optional(),
  wallPairs:z.array(pair).min(1).max(20).optional()
}).strict().superRefine((v,ctx)=>{
  if((v.mode==='sections')!==(v.sections!==undefined)||(v.mode==='wallJoins')!==(v.wallPairs!==undefined)){
    ctx.addIssue({code:'custom',message:'Only the required inputs for the selected mode are permitted.'});
    return;
  }
  const values=v.mode==='sections'?v.sections.map(s=>s.name.normalize('NFKC').toLowerCase()):
    v.mode==='wallJoins'?v.wallPairs.map(p=>[p.firstWallId,p.secondWallId].sort((a,b)=>a-b).join(':')):[];
  if(new Set(values).size!==values.length)ctx.addIssue({code:'custom',message:'Duplicate batch targets are not allowed.'});
});
export const cadSafeBatchPreviewDescription='Verify an exact saved blank local project, or create a native, revision-pinned preview for an explicitly reviewed beam/column section batch or short wall overlap repair. In wallJoins the first wall is the reviewed cutter. No model write, placement, save or automatic confirmation. Review the plan and obtain the normal confirmation before committing.';

export async function previewCadSafeBatch(input,call,signal){
 const args=cadSafeBatchPreviewSchema.parse(input);
 signal?.throwIfAborted();
 return call('revit.cad.safe_batch.preview',args,signal,{requiredFeatures:args.mode==='blank'?['cad-safe-batch-preview']:['cad-safe-batch-preview','modeling-kickoff-v1']});
}
