import {z} from 'zod';
const tuple = z.tuple([z.number().finite().min(-1e8).max(1e8),z.number().finite().min(-1e8).max(1e8),z.number().finite().min(-1e8).max(1e8)]);
const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ids=z.array(id).min(1).max(500).refine(a=>new Set(a).size===a.length);
const idRef=z.union([id,z.string().regex(/^@[A-Za-z0-9_-]+$/)]);
const pt=z.object({xMm:z.number().min(-1e8).max(1e8),yMm:z.number().min(-1e8).max(1e8),zMm:z.number().min(-1e8).max(1e8)}).strict();
export function validateDrawingDimension(op){
 return z.object({operationType:z.literal('create_drawing_dimension'),id:z.string().optional(),dependencies:z.array(z.string()).optional(),viewId:idRef,sourceElementIds:ids,axis:z.enum(['right','up']),geometryReferenceKind:z.enum(['face','edge']).optional(),start:pt,end:pt,dimensionTypeId:id.optional()}).strict().parse(op);
}
export const projectionSchema=z.object({operationType:z.literal('create_drawing_projection'),id:z.string().min(1).max(100).optional(),dependencies:z.array(z.string().min(1)).max(1000).optional(),isolateElementIds:ids.optional(),planLevelId:id.optional(),name:z.string().trim().min(1).max(150),viewFamilyTypeId:id,scale:z.number().int().min(1).max(24000),originMm:tuple,right:tuple,up:tuple,spanMm:tuple}).strict().superRefine((op,c)=>{
 const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
 if(op.planLevelId && (op.right[0]<1-1e-9 || op.up[1]<1-1e-9))c.addIssue({code:"custom",message:"Floor plans require project XY axes."});
 if(Math.abs(dot(op.right,op.right)-1)>1e-9||Math.abs(dot(op.up,op.up)-1)>1e-9||Math.abs(dot(op.right,op.up))>1e-9||op.spanMm.some(a=>a<10||a>1e6))c.addIssue({code:'custom',message:'Invalid projection axes or spans.'});
});
export function validateDrawingProjection(op){return projectionSchema.parse(op);}