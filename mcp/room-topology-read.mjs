// Original implementation for revit-auto (Apache-2.0).
import {z} from 'zod';
import {isDeepStrictEqual} from 'node:util';
const int=z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonnegativeInt=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const identity=z.string().min(1).max(200).refine(s=>s.trim().length>0);
const number=z.number().finite();
const nonnegative=z.number().finite().min(0);
const opt=s=>s.nullable().optional();
const unique=v=>new Set(v).size===v.length;
const pair=z.object({firstId:id,secondId:id}).strict();
export const roomTopologyFeature='native-room-topology-read-v1';
export const roomTopologyRequestSchema=z.object({
  documentIdentity:identity,expectedRevision:nonnegativeInt,levelId:id,viewId:id,phaseId:nonnegativeInt,
  expectedActiveOptionId:id.nullable(),targetXMm:number,targetYMm:number,targetZAboveLevelMm:nonnegative.max(10000),
  expectedAreaM2:number.positive(),areaToleranceM2:nonnegative,
  wallIds:z.array(id).max(64),wallPairs:z.array(pair).max(128),roomIds:z.array(id).max(64),
}).strict().superRefine((r,c)=>{
  const issue=message=>c.addIssue({code:'custom',message});
  if(r.areaToleranceM2>r.expectedAreaM2)issue('Area tolerance must not exceed expected area.');
  if(!unique(r.wallIds)||!unique(r.roomIds))issue('Native ID lists must be unique.');
  const w=new Set(r.wallIds);
  if(r.wallPairs.some(p=>p.firstId===p.secondId||!w.has(p.firstId)||!w.has(p.secondId))||
     !unique(r.wallPairs.map(p=>[p.firstId,p.secondId].sort((a,b)=>a-b).join(':'))))issue('Pairs must be unique reviewed wall IDs.');
});
const point=z.object({xMm:number,yMm:number,zMm:number}).strict();
const representative=z.object({x:number,y:number}).strict();
const wall=z.object({id,levelId:int,optionId:opt(id),createdPhaseId:int,demolishedPhaseId:int,phaseStatus:z.string().min(1).max(80),
  roomBounding:opt(int),locationLine:opt(int),joinAllowedStart:opt(z.boolean()),joinAllowedEnd:opt(z.boolean()),widthMm:number.positive(),
  flipped:z.boolean(),curveType:z.string().min(1).max(80),start:opt(point),end:opt(point),min:opt(point),max:opt(point),
  boxCrossesComputationPlane:opt(z.boolean()),sameLevel:z.boolean(),sameOptionContext:z.boolean()}).strict();
const evidencePair=z.object({firstId:id,secondId:id,axisDistanceMm:opt(nonnegative),physicalFaceContactProven:z.literal(false)}).strict();
const circuit=z.object({observation:z.object({index:nonnegativeInt,areaM2:nonnegative,sideNum:nonnegativeInt,located:z.boolean(),representative:opt(representative)}).strict(),
  areaWithinTolerance:z.boolean(),representativeDistanceMm:opt(nonnegative)}).strict();
const segment=z.object({elementId:int,linkElementId:int,curveType:z.string().min(1).max(80),start:opt(point),end:opt(point),lengthMm:opt(nonnegative)}).strict();
const loop=z.object({segments:z.array(segment).max(4096),complete:z.boolean()}).strict();
const room=z.object({id,levelId:int,phaseId:opt(int),optionId:opt(id),areaM2:opt(nonnegative),volumeM3:opt(nonnegative),
  targetInNativeRoomAtSampleZ:opt(z.boolean()),finish:z.array(loop).max(4096),center:z.array(loop).max(4096),complete:z.boolean(),problem:opt(z.string().min(1).max(1200))}).strict();
const status=z.enum(['INCOMPLETE_NOT_PROOF','NO_AREA_MATCH_IN_CURRENT_NATIVE_TOPOLOGY','AREA_MATCH_OCCUPIED_ONLY','UNLOCATED_AREA_MATCH_REQUIRES_CONTAINMENT_PROOF']);
function classify(complete,circuits){
  if(!complete)return 'INCOMPLETE_NOT_PROOF';
  const matching=circuits.filter(c=>c.areaWithinTolerance);
  return !matching.length?'NO_AREA_MATCH_IN_CURRENT_NATIVE_TOPOLOGY':matching.every(c=>c.observation.located)?'AREA_MATCH_OCCUPIED_ONLY':'UNLOCATED_AREA_MATCH_REQUIRES_CONTAINMENT_PROOF';
}
export const roomTopologyResponseSchema=z.object({
  documentIdentity:identity,documentRevision:nonnegativeInt,readOnly:z.literal(true),modelTransactionEntered:z.literal(false),isModifiedUnchanged:z.literal(true),
  modelWritesRequested:z.literal(false),automaticSave:z.literal(false),planCreated:z.literal(false),targetContainmentForUnoccupiedCircuitProven:z.literal(false),engineeringComplianceVerified:z.literal(false),
  levelId:id,viewId:id,phaseId:nonnegativeInt,activeDesignOptionId:opt(id),viewDesignOptionId:opt(id),viewOptionVisibilityRaw:opt(z.string().max(400)),
  projectElevationMm:number,computationHeightMm:number,computationPlaneZmm:number,targetSample:point,
  expectedAreaM2:number.positive(),areaToleranceM2:nonnegative,walls:z.array(wall).max(64),pairs:z.array(evidencePair).max(128),
  circuitCount:nonnegativeInt,circuitsObserved:nonnegativeInt,circuitsComplete:z.boolean(),circuits:z.array(circuit).max(512),circuitStatus:status,
  targetExistingRoomId:opt(id),rooms:z.array(room).max(64),allRequestedRoomBoundariesComplete:z.boolean(),elapsedMs:nonnegative,limitations:z.array(z.string().min(1).max(1000)).min(1).max(20)
}).strict().superRefine((v,c)=>{
  const bad=message=>c.addIssue({code:'custom',message});
  if(v.circuitsObserved!==v.circuits.length||v.circuitsObserved>v.circuitCount||
    v.circuitsComplete!==(v.circuitsObserved===v.circuitCount)||!unique(v.circuits.map(x=>x.observation.index))||
    v.circuits.some(x=>x.observation.index>=v.circuitsObserved)||v.circuitStatus!==classify(v.circuitsComplete,v.circuits))bad('Malformed or contradictory native circuit evidence.');
  if(v.areaToleranceM2>v.expectedAreaM2||v.circuits.some(x=>x.areaWithinTolerance!==(Math.abs(x.observation.areaM2-v.expectedAreaM2)<=v.areaToleranceM2)))bad('Area match evidence disagrees with native area and tolerance.');
  if(v.circuits.some(x=>Boolean(x.observation.representative)!==(x.representativeDistanceMm!=null)))bad('Missing representative must not acquire invented distance.');
  for(const x of v.circuits){if(x.observation.representative&&Math.abs(Math.hypot(x.observation.representative.x-v.targetSample.xMm,x.observation.representative.y-v.targetSample.yMm)-x.representativeDistanceMm)>1e-5)bad('Representative distance is inconsistent.');}
  if(Math.abs(v.projectElevationMm+v.computationHeightMm-v.computationPlaneZmm)>1e-6)bad('Level computation plane is inconsistent.');
  if(!unique(v.walls.map(w=>w.id))||!unique(v.rooms.map(r=>r.id))||v.allRequestedRoomBoundariesComplete!==v.rooms.every(r=>r.complete))bad('Room/wall IDs or boundary coverage inconsistent.');
  let segmentCount=0;
  for(const r of v.rooms){
    const contextsMatch=r.levelId===v.levelId&&r.phaseId===v.phaseId&&(r.optionId==null||r.optionId===(v.activeDesignOptionId??null));
    if(!contextsMatch&&(r.complete||r.targetInNativeRoomAtSampleZ!=null||r.finish.length||r.center.length||r.areaM2!=null||r.volumeM3!=null))bad('Foreign-context room was treated as reviewed room evidence.');
    if(r.complete&&(!(r.areaM2>0)||!r.finish.length||!r.center.length||[...r.finish,...r.center].some(l=>!l.complete)))bad('Incomplete boundaries cannot be advertised as complete.');
    for(const l of [...r.finish,...r.center]){
      segmentCount+=l.segments.length;
      if(l.complete&&(!l.segments.length||l.segments.some(s=>!s.start||!s.end||s.lengthMm==null)))bad('Complete boundary loop has missing native segment evidence.');
    }
  }
  if(segmentCount>4096)bad('Native boundary segment budget exceeded.');
});
function fail(code,message){throw Object.assign(new Error(message),{code});}
function pinned(context,input){
  const d=context?.document;
  if(context?.active!==true||!d||typeof d.identity!=='string'||!Number.isSafeInteger(d.revision)||typeof d.path!=='string'||typeof d.isModified!=='boolean'||typeof d.isReadOnly!=='boolean')fail('room_topology_context_invalid','Read a complete active project context first.');
  if(d.identity!==input.documentIdentity)fail('document_changed','The reviewed room topology document changed.');
  if(d.revision!==input.expectedRevision)fail('document_revision_changed','The reviewed room topology revision changed.');
  return structuredClone({document:d,counts:context.counts});
}
export async function readRoomTopology(input,call,signal){
  const request=roomTopologyRequestSchema.parse(input);
  signal?.throwIfAborted();
  const initial=pinned(await call('revit.context.get',{},signal),request);
  signal?.throwIfAborted();
  const native=await call('revit.room.topology',request,signal,{requiredFeatures:[roomTopologyFeature]});
  if(Buffer.byteLength(JSON.stringify(native),'utf8')>2*1024*1024)fail('room_topology_response_too_large','Native topology evidence exceeds its response budget.');
  const parsed=roomTopologyResponseSchema.safeParse(native);
  if(!parsed.success)fail('room_topology_response_invalid','Native room topology evidence is malformed or contradictory.');
  const report=parsed.data;
  if(report.documentIdentity!==request.documentIdentity)fail('document_changed','Native room topology evidence belongs to another document.');
  if(report.documentRevision!==request.expectedRevision)fail('document_revision_changed','Native room topology evidence belongs to another revision.');
  if(report.levelId!==request.levelId||report.viewId!==request.viewId||report.phaseId!==request.phaseId||
     (report.activeDesignOptionId??null)!==request.expectedActiveOptionId||
     Math.abs(report.targetSample.xMm-request.targetXMm)>1e-5||Math.abs(report.targetSample.yMm-request.targetYMm)>1e-5||
     Math.abs(report.targetSample.zMm-report.projectElevationMm-request.targetZAboveLevelMm)>1e-5||
     report.expectedAreaM2!==request.expectedAreaM2||report.areaToleranceM2!==request.areaToleranceM2||
     !isDeepStrictEqual(report.walls.map(w=>w.id).sort((a,b)=>a-b),[...request.wallIds].sort((a,b)=>a-b))||
     !isDeepStrictEqual(report.pairs.map(p=>[p.firstId,p.secondId]),request.wallPairs.map(p=>[p.firstId,p.secondId]))||
     !isDeepStrictEqual(report.rooms.map(r=>r.id).sort((a,b)=>a-b),[...new Set([...request.roomIds,...(report.targetExistingRoomId==null?[]:[report.targetExistingRoomId])])].sort((a,b)=>a-b)))
      fail('room_topology_scope_mismatch','Native evidence scope differs from the reviewed room topology request.');
  signal?.throwIfAborted();
  const after=pinned(await call('revit.context.get',{},signal),request);
  if(!isDeepStrictEqual(initial,after))fail('room_topology_state_changed','Document state/counts changed during the native read.');
  return report;
}
