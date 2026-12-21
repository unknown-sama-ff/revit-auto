import {z} from 'zod';

const bound = z.number().finite().min(0).max(1);
const safeInt = z.number().int().max(Number.MAX_SAFE_INTEGER);
const region = z.object({minU:bound,minV:bound,maxU:bound,maxV:bound}).strict().refine(
  r => r.maxU-r.minU >= 0.05-1e-15 && r.maxV-r.minV >= 0.05-1e-15,
  'Each normalized region dimension must be at least 0.05.');
export const viewRegionInspectSchema = z.object({
  documentIdentity:z.string().min(1).max(200).refine(s=>s.trim()===s && s.length>0,'Supply the exact document identity.'),
  expectedRevision:safeInt.nonnegative(), viewId:safeInt.positive(), region,
  pixelSize:safeInt.min(600).max(4096).optional(),
  resolutionDpi:z.union([z.literal(72),z.literal(150),z.literal(300),z.literal(600)]).optional()
}).strict();

// Reusable single-shot visual QA evidence; revoke acceptance on incomplete native readback.
export async function inspectVisualQaRegion(input,callRevit,signal){
  const args=viewRegionInspectSchema.parse(input);
  const receipt=await callRevit('revit.view.inspect_region',args,signal);
  const crop=receipt?.mappedCropBoundsMm;
  if(!crop || ![crop.minX,crop.minY,crop.maxX,crop.maxY].every(Number.isFinite) ||
     !(crop.maxX>crop.minX && crop.maxY>crop.minY) ||
     !Object.entries(args.region).every(([key,value])=>receipt?.region?.[key]===value) ||
     receipt?.documentIdentity!==args.documentIdentity || receipt.documentRevision!==args.expectedRevision ||
     receipt.viewId!==args.viewId || typeof receipt.file!=='string' || !receipt.file ||
     !(Number.isSafeInteger(receipt.widthPixels) && receipt.widthPixels>0) ||
     !(Number.isSafeInteger(receipt.heightPixels) && receipt.heightPixels>0) ||
     !(Number.isSafeInteger(receipt.fileBytes) && receipt.fileBytes>=33) ||
     receipt.stateVerified!==true || receipt.viewRestored!==true ||
     receipt.modelRevisionUnchanged!==true || receipt.savedModel!==false){
    throw Object.assign(new Error('Native region snapshot did not verify the reviewed view and unchanged model state.'),
      {code:'view_region_state_unverified',details:{stateVerified:false}});
  }
  return receipt;
}
