import {z} from 'zod';

const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const point=z.object({xMm:z.number().finite(),yMm:z.number().finite(),zMm:z.number().finite()}).strict();
const rays=z.array(z.object({start:point,end:point}).strict()).min(2).max(8);
export const steelBearingSchema=z.object({
  seatId:id, columnId:id, columnRays:rays,
  splice:z.object({rays,clearanceEachSideMm:z.number().finite().nonnegative()}).strict().optional(),
  sides:z.tuple([z.object({memberId:id,rays}).strict(),z.object({memberId:id,rays}).strict()])
}).strict();

// Each directed line must exit the plate and enter its intended neighbor.
// Never use the closest of multiple intervals to silently skip a nearer clash.
export function bearingGap(seat,target){
  const valid=x=>x?.status==='hit' && x.intersections?.length>0 &&
    x.intersections.every(i=>i.entryClipped===false && i.exitClipped===false &&
      Number.isFinite(i.entryDistanceMm)&&Number.isFinite(i.exitDistanceMm)&&
      i.entryDistanceMm>=0&&i.exitDistanceMm>i.entryDistanceMm);
  if(!valid(seat)||!valid(target)||seat.intersections.length!==1)return null;
  return Math.min(...target.intersections.map(i=>i.entryDistanceMm))-seat.intersections[0].exitDistanceMm;
}

// Live pilot evidence (572635, 10.339 mm / 7600 mm = 0.078 deg) showed Revit raises
// "beam slightly off axis" below ~0.25 deg and rigid attachments clash when endpoints drop.
export function assessRoofTransitionRisk({
  spanMm,
  elevationStepMm,
  attachedElementCount = 0,
  nativeOffAxisWarnDeg = 0.25,
} = {}) {
  if (!Number.isFinite(spanMm) || spanMm <= 0 || !Number.isFinite(elevationStepMm)) {
    throw Error('spanMm must be positive finite and elevationStepMm must be finite.');
  }
  const slopeDeg = Math.abs(Math.atan2(elevationStepMm, spanMm) * (180 / Math.PI));
  const offAxisWarningRisk = slopeDeg > 0 && slopeDeg < nativeOffAxisWarnDeg;
  const attachmentReworkRisk = attachedElementCount > 0 && Math.abs(elevationStepMm) > 0.1;
  const recommendedStrategy = offAxisWarningRisk || attachmentReworkRisk
    ? 'align_primary_frame_datum_or_uniform_horizontal_packers'
    : 'slope_transition_candidate';
  return { slopeDeg, offAxisWarningRisk, attachmentReworkRisk, recommendedStrategy };
}

export async function inspectSteelBearing(args,call,signal){
  const {documentIdentity,expectedRevision,elementIds,steelBearing:b}=args;
  const pin={documentIdentity,expectedRevision};
  const ids=[b.seatId,b.columnId,...b.sides.map(s=>s.memberId)];
  const groups=[...b.sides,{memberId:b.columnId,rays:b.columnRays}];
  if(!documentIdentity||expectedRevision===undefined||args.includeBounds||args.boundsViewId!==undefined||
     new Set(ids).size<3||b.seatId===b.columnId||b.sides.some(s=>[b.seatId,b.columnId].includes(s.memberId))||
     !ids.every(i=>elementIds.includes(i))||elementIds.some(i=>!ids.includes(i)))
    throw Error('Steel bearing inspection requires explicit pins and exactly the involved IDs, without bounds.');
  const seen=new Set(), probes=[];
  for(const {memberId,rays} of groups)for(const {start,end} of rays){
    const key=p=>[p.xMm,p.yMm,p.zMm].join(',');
    const line=[key(start),key(end)].sort().join('/');
    if(seen.has(line)||key(start)===key(end))throw Error('Provide distinct, nonzero witness lines for both sides and the column.');
    seen.add(line);
    for(const elementId of [b.seatId,memberId])probes.push({elementId,start,end});
  }
  // Splice witness lines run from member 1 to 2 with their midpoint on the drawing axis.
  if(b.splice){
    if(b.sides[0].memberId===b.sides[1].memberId)throw Error('A splice requires two distinct members.');
    for(const {start,end} of b.splice.rays){
      const len=Math.hypot(...Object.keys(start).map(k=>end[k]-start[k]));
      if(!(len>2*b.splice.clearanceEachSideMm))throw Error('Splice ray too short.');
      for(const {memberId:elementId} of b.sides)probes.push({elementId,start,end});
    }
  }
  const gaps=[],spliceOffsetsMm=[];
  const bearingCount=groups.reduce((sum,g)=>sum+2*g.rays.length,0);
  for(let i=0;i<probes.length;i+=8){
    const solidLineProbes=probes.slice(i,i+8);
    const {items}=await call('revit.inspect',{...pin,elementIds:[...new Set(ids)],solidLineProbes},signal);
    if(items?.length!==solidLineProbes.length||items.some((r,j)=>r.index!==j||r.elementId!==solidLineProbes[j].elementId))
      throw Error('Incomplete or reordered steel bearing evidence.');
    for(let j=0;j<items.length;j+=2){
      const a=items[j],c=items[j+1];
      if(i+j<bearingCount){gaps.push(bearingGap(a,c));continue;}
      const {start,end}=solidLineProbes[j];
      const half=Math.hypot(...Object.keys(start).map(k=>end[k]-start[k]))/2;
      const face=(r,key)=>r.status==='hit'&&r.intersections?.length===1&&
        r.intersections[0][key+'Clipped']===false&&Number.isFinite(r.intersections[0][key+'DistanceMm'])
        ?r.intersections[0][key+'DistanceMm']:null;
      const left=face(a,'exit'),right=face(c,'entry');
      spliceOffsetsMm.push([left===null?null:half-left,right===null?null:right-half]);
    }
  }
  // Group queries exclude mutual pairs. Scan the seat alone so its own hosts remain candidates.
  const scan=await call('revit.collision.check',{...pin,targetElementIds:[b.seatId],
    candidateCategories:['OST_GenericModel','OST_StructConnections','OST_StructuralFraming','OST_StructuralColumns'],
    toleranceMm:0.1,clearanceMm:0,maxCandidates:1000},signal);
  const checks=groups.map(({memberId,rays})=>({memberId,signedGapsMm:gaps.splice(0,rays.length)}));
  const values=checks.flatMap(x=>x.signedGapsMm);
  for(const x of spliceOffsetsMm.flat())values.push(x===null?null:x-b.splice.clearanceEachSideMm);
  const status=scan.collisions?.length||values.some(v=>v!==null&&Math.abs(v)>0.1)?'review':
    values.includes(null)||scan.diagnostics?.complete!==true||scan.unknown?.length!==0||
    scan.scope?.truncated!==false||scan.collisions?.length!==0?'unknown':'sampled_contact';
  return {...pin,status,seatId:b.seatId,checks,spliceOffsetsMm,collision:scan,
    scope:'Directed samples supplied by caller, two member sides then column. Seat-only collision targets. No structural certification.'};
}
