import {z} from 'zod';

const bound = z.number().finite().min(0).max(1);
const safeInt = z.number().int().max(Number.MAX_SAFE_INTEGER);
const region = z.object({minU:bound,minV:bound,maxU:bound,maxV:bound}).strict().refine(
  r => r.maxU-r.minU >= 0.05-1e-15 && r.maxV-r.minV >= 0.05-1e-15,
  'Each normalized region dimension must be at least 0.05.');
const coord = z.number().finite();
const cropBoundsMm = z.object({minX:coord,minY:coord,maxX:coord,maxY:coord}).strict().refine(
  b => b.maxX>b.minX && b.maxY>b.minY && Number.isFinite(b.maxX-b.minX) && Number.isFinite(b.maxY-b.minY),
  'Use increasing crop-local model millimetres, X right and Y up.');
export const viewRegionInspectSchema = z.object({
  documentIdentity:z.string().min(1).max(200).refine(s=>s.trim()===s && s.length>0,'Supply the exact document identity.'),
  expectedRevision:safeInt.nonnegative(), viewId:safeInt.positive(),
  region:region.optional(), cropBoundsMm:cropBoundsMm.optional(), temporaryScale:safeInt.min(1).max(24000).optional(),
  pixelSize:safeInt.min(600).max(4096).optional(),
  resolutionDpi:z.union([z.literal(72),z.literal(150),z.literal(300),z.literal(600)]).optional()
}).strict().refine(a=>(a.region!==undefined)!==(a.cropBoundsMm!==undefined),'Supply exactly one of region and cropBoundsMm.');

function verifiedRevision(receipt, args){
  const after=receipt.documentRevisionAfter;
  // v1 did not always emit a journal revision. Reject contradictory receipts.
  if(after===undefined) return !args.cropBoundsMm && !args.temporaryScale && receipt.modelRevisionUnchanged===true &&
    receipt.emptyRollbackVerified===undefined && receipt.modelStateUnchanged===undefined;
  if(!Number.isSafeInteger(after) || receipt.modelStateUnchanged===false) return false;
  if(after===args.expectedRevision) return receipt.modelRevisionUnchanged===true &&
    (receipt.emptyRollbackVerified===undefined || receipt.emptyRollbackVerified===false);
  return after===args.expectedRevision+1 && receipt.modelRevisionUnchanged===false &&
    receipt.modelStateUnchanged===true && receipt.emptyRollbackVerified===true;
}

// Reusable single-shot visual QA evidence. Never retry an unverified export.
export async function inspectVisualQaRegion(input,callRevit,signal){
  const args=viewRegionInspectSchema.parse(input);
  const receipt=await callRevit('revit.view.inspect_region',args,signal);
  const crop=receipt?.mappedCropBoundsMm;
  if(!cropBoundsMm.safeParse(crop).success ||
     (args.region && !Object.entries(args.region).every(([key,value])=>receipt.region?.[key]===value)) ||
     (args.cropBoundsMm && (receipt.region!=null || receipt.coordinateFrame!=='crop-local-lower-left' ||
       !Object.entries(args.cropBoundsMm).every(([key,value])=>Math.abs(crop[key]-value)<=1e-6))) ||
     (args.temporaryScale!==undefined && receipt.viewScale!==args.temporaryScale) ||
     receipt.documentIdentity!==args.documentIdentity || receipt.documentRevision!==args.expectedRevision ||
     receipt.viewId!==args.viewId || typeof receipt.file!=='string' || !receipt.file ||
     !(Number.isSafeInteger(receipt.widthPixels) && receipt.widthPixels>0) ||
     !(Number.isSafeInteger(receipt.heightPixels) && receipt.heightPixels>0) ||
     !(Number.isSafeInteger(receipt.fileBytes) && receipt.fileBytes>=33) ||
     receipt.stateVerified!==true || receipt.viewRestored!==true ||
     !verifiedRevision(receipt,args) || receipt.savedModel!==false){
    throw Object.assign(new Error('Native region snapshot did not verify the reviewed view and unchanged model state.'),
      {code:'view_region_state_unverified',details:{stateVerified:false,retryAutomatically:false}});
  }
  return receipt;
}
