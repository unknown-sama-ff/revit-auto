import {z} from 'zod';
import {collisionInputSchema} from './collision-request.mjs';
import {mepPenetrationSplitSchema,splitWallPenetrationCollisions} from './mep-b1-audit-helpers.mjs';
import {certifyMepLocalOffset,preflightMepLocalBend} from './mep-reroute-planner.mjs';
import {validateNative036Operation} from './native-036-input.mjs';

const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const obj=z.record(z.string(),z.unknown());
export const clashResolveSchema={
  scans:z.array(collisionInputSchema).min(1).max(8),
  registry:mepPenetrationSplitSchema.registry,
  runs:z.array(z.object({elementId:id,linkInstanceId:id.optional(),system:z.enum(['gravity','pressure','duct','tray','conduit']),
    areaMm2:z.number().finite().positive(),isMain:z.boolean(),movable:z.boolean(),topologyComplete:z.boolean()}).strict()).max(400),
  candidates:z.array(z.object({operation:obj,localBend:obj.optional(),designReviewApproved:z.literal(true).optional(),oldWidthMm:z.number().positive().finite().optional(),oldHeightMm:z.number().positive().finite().optional()}).strict()).max(200),
};
const key=(l,e)=>String(l??0)+':'+String(e);
const protectedOrder={gravity:5,pressure:4,duct:3,tray:2,conduit:1};
function selectYield(a,b){
  const movable=r=>r?.movable===true&&r?.topologyComplete===true&&r.linkInstanceId==null&&['pressure','duct','tray'].includes(r.system);
  if(!b||!a)return movable(a??b)?a??b:null;
  const diff=Number(a.system==='gravity')-Number(b.system==='gravity')||
    Number(a.system==='pressure')-Number(b.system==='pressure')||Number(a.isMain)-Number(b.isMain)||
    a.areaMm2-b.areaMm2||protectedOrder[a.system]-protectedOrder[b.system];
  if(diff===0)return null;
  const selected=diff<0?a:b;
  return movable(selected)?selected:null;
}

const axes=['xMm','yMm','zMm'];
const point=p=>axes.every(k=>Number.isFinite(p?.[k]));
function nativeConflictInterval(pair,elementId){
  const isTarget=pair.targetElementId===elementId;
  const curve=(isTarget?pair.elements?.target:pair.elements?.candidate)?.hostAxisMm;
  const obstruction=(isTarget?pair.elements?.candidate:pair.elements?.target)?.hostBoundsMm;
  if(!point(curve?.start)||!point(curve?.end)||!point(obstruction?.min)||!point(obstruction?.max)||
    axes.some(k=>obstruction.min[k]>obstruction.max[k]))return null;
  const d=axes.map(k=>curve.end[k]-curve.start[k]), length=Math.hypot(...d);
  if(length<=0.1||Math.abs(d[2])>0.1)return null;
  const station=(corner)=>axes.reduce((sum,k,i)=>sum+(corner[k]-curve.start[k])*d[i]/length,0);
  const extrema=axes.map((_,i)=>i).reduce((all,i)=>all.flatMap(c=>[
    {...c,[axes[i]]:obstruction.min[axes[i]]},{...c,[axes[i]]:obstruction.max[axes[i]]}
  ]),[{}]).map(station);
  const startMm=Math.max(0,Math.min(...extrema)),endMm=Math.min(length,Math.max(...extrema));
  if(endMm<=startMm)return null;
  return {startMm,endMm,totalLengthMm:length};
}
function coversNativeConflict(o,w){
  const transition=o.operationType==='split_and_reduce_duct_run'?o.transitionLengthMm:
    o.angleDegrees===90?0:Math.hypot(o.offsetZMm??0,o.offsetLateralMm??0);
  return o.startDistMm+transition+0.1<=w.startMm&&o.endDistMm-transition-0.1>=w.endMm&&o.endDistMm<w.totalLengthMm;
}

export async function resolveMepClashes(args,call){
  const {scans,runs,candidates,registry=[]}=args;
  const {documentIdentity,expectedRevision}=scans[0];
  const out={documentIdentity,expectedRevision,scope:'explicit inventory (targets within the same scan are not compared)',status:'review_only',
    operations:[],registeredPenetrations:[],resolutions:[]};
  if(!Number.isSafeInteger(expectedRevision)||scans.some(r=>r.documentIdentity!==documentIdentity||r.expectedRevision!==expectedRevision||
    r.excludeElementIds?.length||r.clearanceMm>0||!r.candidateCategories?.length))return {...out,status:'hold',reason:'unbound_or_excluded_scan'};
  const inventory=new Map(runs.map(r=>[key(r.linkInstanceId,r.elementId),r]));
  if(inventory.size!==runs.length) return {...out,status:'hold',reason:'duplicate_inventory'};
  const clashes=new Map();
  for(const scan of scans){
    const result=await call('revit.collision.check',scan);
    if(result?.documentIdentity!==documentIdentity||result.documentRevision!==expectedRevision||
      result.diagnostics?.complete!==true||result.scope?.truncated!==false||result.unknown?.length!==0||
      !Array.isArray(result.collisions)||result.collisions.some(p=>p.evidence!=='exact-solid-intersection'||!(p.intersectionVolumeMm3>0)||!Number.isFinite(p.intersectionVolumeMm3)))
      return {...out,status:'hold',reason:'incomplete_or_stale_native_collision_evidence'};
    for(const p of result.collisions){
      const ids=[key(null,p.targetElementId),key(p.linkInstanceId,p.candidateElementId)].sort();
      clashes.set(ids.join('/'),{...p,hostElementId:p.targetElementId,
        candidateCategory:p.elements?.candidate?.builtInCategory??(p.elements?.candidate?.categoryId===-2000011?'OST_Walls':undefined)});
    }
  }
  const split=splitWallPenetrationCollisions([...clashes.values()],registry);
  out.registeredPenetrations=split.registeredPenetrations;
  for(const p of split.unregisteredHardCollisions){
    const a=inventory.get(key(null,p.targetElementId)), b=inventory.get(key(p.linkInstanceId,p.candidateElementId));
    // Unknown MEP priorities cannot be treated as an immovable structural obstacle.
    const structural=new Set(['OST_Walls','OST_Floors','OST_StructuralFraming','OST_StructuralColumns','OST_StructuralFoundation']);
    const yieldRun=a&&b?selectYield(a,b):
      a&&structural.has(p.candidateCategory)?selectYield(a):null;
    const row={pair:p,yieldElementId:yieldRun?.elementId??null,action:'unresolvable_rfi',reason:'priority_or_feasible_route_unverified'};
    out.resolutions.push(row);
    if(!yieldRun)continue;
    const witness=nativeConflictInterval(p,yieldRun.elementId);
    if(!witness){row.reason='native_axis_or_obstacle_envelope_unavailable';continue;}
    row.conflictStationsMm=witness;
    row.nextAction={strategy:'investigate_local_offset_or_endpoint_alignment',
      reason:'Verify a complete route or a true connector misalignment first; an existing solid clash is not proof that a nudge can resolve it.',
      minimumAlteredIntervalMm:[witness.startMm,witness.endMm],requiresSeparateEvidence:true};
    row.reason='no_verified_reroute_candidate';
    for(const candidate of candidates.filter(c=>c.operation.elementId===yieldRun.elementId)
      .sort((a,b)=>Number(a.operation.operationType!=='split_and_offset_mep_run')-Number(b.operation.operationType!=='split_and_offset_mep_run'))){
      const o=candidate.operation;
      if(!['split_and_offset_mep_run','split_and_reduce_duct_run'].includes(o.operationType)||
        ['wallRegistration','wallLinkId','wallElementId'].some(k=>Object.hasOwn(o,k)))continue;
      try{validateNative036Operation(o);}catch{continue;}
      if(!coversNativeConflict(o,witness)){row.reason='proposed_interval_does_not_cover_conflict';continue;}
      const l=candidate.localBend;
      if(!l||l.system!==yieldRun.system||l.floorEvidence?.documentIdentity!==documentIdentity||
        l.floorEvidence?.documentRevision!==expectedRevision) continue;
      const isOffset=o.operationType==='split_and_offset_mep_run';
      if(isOffset && (o.offsetLateralMm??0)!==0){row.reason='lateral_offset_requires_separate_native_review';continue;}
      const geometric=isOffset?preflightMepLocalBend(l):null;
      if(isOffset && (geometric.status!=='preflight_pass'||geometric.minimumBareHeadroomMm<o.minClearanceMm||
        Math.abs(l.endMm.zMm-l.startMm.zMm-(o.offsetZMm??0))>0.1||l.angleDegrees!==(o.angleDegrees??45)||
        l.availableSetbackBeforeMm<l.measuredBendTakeoutMm||l.availableSetbackAfterMm<l.measuredBendTakeoutMm||
        ![l.availableSetbackBeforeMm,l.availableSetbackAfterMm,l.measuredBendTakeoutMm].every(x=>Number.isFinite(x)&&x>0))) {
        row.reason=geometric.errorCode??'operation_geometry_or_takeout_unverified'; continue;
      }
      if(isOffset){
        const certified=certifyMepLocalOffset(l.sweptRoute);
        if(certified.status!=='candidate'||certified.pin.documentIdentity!==documentIdentity||certified.pin.expectedRevision!==expectedRevision||
          certified.minHeadroomMm<o.minClearanceMm){row.reason=certified.errorCode??'swept_route_unverified';continue;}
      }else if(yieldRun.system!=='duct'||l.profile!=='rectangular'||candidate.designReviewApproved!==true||
        !(candidate.oldHeightMm>o.heightMm)||!(candidate.oldWidthMm>0)||l.floorEvidence.complete!==true||
        !Number.isFinite(l.retainedBottomMm)||!Number.isFinite(l.floorEvidence.maxBareFloorTopMm)||
        l.retainedBottomMm-l.floorEvidence.maxBareFloorTopMm<o.minClearanceMm)continue;
      row.action=isOffset?'bounded_local_offset':'bottom_aligned_reduction';
      row.reason='native_validation_required';
      row.risk=isOffset?'Bend takeout, native ports and swept-path exact solid test':
        'Reduced height; recheck hydraulic/aerodynamic performance and fitting lengths';
      if(!isOffset)row.areaDeltaPercent=(o.widthMm*o.heightMm/(candidate.oldWidthMm*candidate.oldHeightMm)-1)*100;
      row.reviewPlan={documentIdentity,expectedRevision,executionMode:'atomic',operations:[o]};
      row.requires=['approved modeling scope','live native coordination preferences','exact plan confirmation',
        'native warning, reciprocal port, solid clash and dual floor headroom retest with rollback'];
      break;
    }
  }
  return out;
}
