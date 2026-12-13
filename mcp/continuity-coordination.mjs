import {z} from 'zod';
import {walkCadEndpoint} from './cad-endpoint-walk.mjs';
import {planContinuityByStages} from './continuity-route-ladder.mjs';

const pin={documentIdentity:z.string().trim().min(1).max(200),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)};
const object=z.record(z.string(),z.unknown());
export const continuityInputShape={...pin,trace:object.optional(),routing:object.optional()};
export async function runContinuityReview(input,call,signal) {
 const parsed=z.object(continuityInputShape).strict().parse(input);
 const {documentIdentity,expectedRevision,trace,routing}=parsed;
 const reject=(code,message)=>{throw Object.assign(new Error(message),{code});};
 if((trace===undefined)===(routing===undefined))reject('invalid_continuity_request','Supply exactly one CAD trace or coordinated route review.');
 const current=await call('revit.context.get',{},signal);
 const doc=current?.document;
 if(doc?.identity!==documentIdentity||doc.revision!==expectedRevision||current?.active!==true||doc.isFamilyDocument)
   reject('invalid_document_read_pin','Use the current active project and exact revision.');
 if(current?.coordinationMode?.mode!=='coordination')
   reject('coordination_required','Enable Detailed Coordination before proposing CAD gap routes.');
 const res=trace?walkCadEndpoint(trace):planContinuityByStages(routing);
 return {documentIdentity,expectedRevision,readOnly:true,...res,writeAuthorized:false};
}
