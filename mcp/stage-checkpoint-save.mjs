import { z } from 'zod';

const feature='stage-checkpoint-save-v1';
const hex64=z.string().regex(/^[a-f0-9]{64}$/);
const operationId=z.string().regex(/^[a-f0-9]{32}$/);
const stageId=z.string().min(1).max(48).regex(/^[\p{L}\p{Nd}_-]+$/u);
const auth='CONFIRM_STAGE_CHECKPOINT_SAVE';
const rev=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const pin={documentIdentity:z.string().min(1).max(200),expectedRevision:rev,stageId};
const request={operationId,requestSha256:hex64};
export const checkpointPrepareSchema=z.object(pin).strict();
export const checkpointGetSchema=z.object(request).strict();
export const checkpointSaveSchema=z.object({...request,authorization:z.literal(auth).nullable()}).strict();
export const checkpointPreferenceSchema=z.object({enabled:z.boolean(),maxBackups:z.number().int().min(1).max(50),modeScope:z.enum(["fast_only","fast_and_precision"]).optional()}).strict();
const receipts=z.object({operationId,requestSha256:hex64,status:z.enum(['preview','saved','noop_already_saved','save_outcome_unknown','blocked_before_save']),
  documentIdentity:z.string().min(1), documentRevision:rev,stageId, saved:z.boolean().nullable()
}).passthrough();
const goodHealth=z.object({warnings:z.literal(0),unregisteredHardCollisions:z.literal(0),unexplainedDeletions:z.literal(0),
  collisionCoverageComplete:z.literal(true),deletionHistoryComplete:z.literal(true),checkedTargets:rev,scannedPairs:rev,checkedLinks:rev});
const verifiedBackup=z.object({backupPath:z.string().min(1).max(4096), backupSha256:hex64, backupBytes:rev.refine(x=>x>0),
  savedSha256:hex64,savedUtc:z.string().refine(x=>Number.isFinite(Date.parse(x))),health:goodHealth,elapsedMs:rev}).passthrough();
const methods=new Map([
  ['checkpoint_prepare',checkpointPrepareSchema], ['checkpoint_get',checkpointGetSchema],
  ['checkpoint_save_once',checkpointSaveSchema], ['checkpoint_preference_set',checkpointPreferenceSchema]
]);

export async function callStageCheckpoint(action,input,call,signal){
  const schema=methods.get(action);
  if(!schema)throw new Error('Unknown stage checkpoint action.');
  const req=schema.parse(input);
  signal?.throwIfAborted();
  const value=await call('revit.lifecycle.'+action,req,signal,{requiredFeatures:[feature]});
  if(action==='checkpoint_preference_set'){
    const state=checkpointPreferenceSchema.passthrough().parse(value);
    if(state.enabled!==req.enabled||state.maxBackups!==req.maxBackups||(req.modeScope!==undefined&&state.modeScope!==req.modeScope))throw new Error('Checkpoint preference readback did not match the request.');
    return state;
  }
  const out=receipts.parse(value);
  if(action==='checkpoint_prepare'){
    if(out.status!=='preview'||out.saved!==false||out.documentIdentity!==req.documentIdentity||
       out.documentRevision!==req.expectedRevision||out.stageId!==req.stageId||out.healthVerified!==false)
      throw new Error('Checkpoint preview did not match the pinned request.');
  } else if(out.operationId!==req.operationId||out.requestSha256!==req.requestSha256){
    throw new Error('Checkpoint receipt did not match the exact preview identity and digest.');
  }
  if(out.status==='saved'){
    if(out.saved!==true)throw new Error('Checkpoint save did not have a positive native readback.');
    verifiedBackup.parse(out);
  }else if(out.status==='save_outcome_unknown'){
    if(out.saved!==null)throw new Error('An unknown checkpoint is not a verified save or a confirmed no-op.');
  }else{
    if(out.saved!==false)throw new Error('A non-saving checkpoint result cannot be marked saved.');
    if(out.status==='noop_already_saved')goodHealth.parse(out.health);
  }
  return out;
}
