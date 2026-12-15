import {z} from 'zod';

const id = z.string().min(1).max(80).refine(v=>v===v.trim()&&!/[\u0000-\u001f\u007f-\u009f]/u.test(v));
const kind = z.enum(['gravity','duct','pressure','tray','branch']);
const scalar = z.number().finite().min(-1e8).max(1e8);
const point = z.tuple([scalar,scalar,scalar]);
const positive = scalar.positive();
const unique = values => new Set(values).size===values.length;
export const routingSchema = {
  moving:z.strictObject({id,kind,locked:z.boolean()}),
  startMm:point.refine(p=>p[0]===0),
  lengthMm:positive,widthMm:positive,heightMm:positive,
  floorMm:scalar,ceilingMm:scalar,lateralMinMm:scalar,lateralMaxMm:scalar,
  minStraightMm:positive,takeoutMm:positive,maxOffsetMm:positive,
  fittingAllowanceMm:scalar.nonnegative(),clearanceMm:scalar.nonnegative(),
  supports:z.array(z.strictObject({
    id,stationMm:scalar.nonnegative(),canRelocate:z.boolean(),bottomDropMm:scalar.nonnegative()
  })).max(256),
  obstacles:z.array(z.strictObject({
    id,kind:z.union([kind,z.literal('fixed')]),minMm:point,maxMm:point
  }).refine(o=>o.minMm.every((v,i)=>v<o.maxMm[i]))).min(1).max(256),
  angles:z.array(z.union([z.literal(30),z.literal(45),z.literal(90)])).min(1).max(3).refine(unique).optional(),
  priority:z.array(kind).length(5).refine(unique).optional()
};
const request = z.strictObject(routingSchema).refine(r=>
  r.lateralMinMm<r.lateralMaxMm && r.floorMm<r.ceilingMm &&
  r.supports.every(s=>s.stationMm<=r.lengthMm) &&
  unique([r.moving,...r.supports,...r.obstacles].map(x=>x.id.toUpperCase()))
);
const issue=z.object({code:z.string().min(1),id:z.string().min(1),atMm:point});
const response=z.object({
  readOnly:z.literal(true),writeAuthorized:z.literal(false),nativeRecheckRequired:z.literal(true),
  supportAnchorAndSolidRecheckRequired:z.boolean(),status:z.enum(['clear','candidate','review']),
  issues:z.array(issue),pathMm:z.array(point),angle:z.number().nullable().optional(),
  clearLengthsMm:z.array(positive),headroomMm:scalar.nullish(),
  supportMoves:z.array(z.object({id,fromMm:point,toMm:point}))
});

// The bridge owns the single coordination preference and enforces site minimums.
// This adapter cannot turn a proposal into a write, even for a fully clear route.
export async function preflightRouting(input,invoke) {
  const r=request.parse(input);
  const out=response.parse(await invoke(r));
  const {status,pathMm:p,clearLengthsMm:net,supportMoves:moves}=out;
  const bad=()=>{throw new Error('Invalid coordination preflight evidence');};
  if(status==='review') {
    if(!out.issues.length || p.length || net.length || moves.length) bad();
  } else {
    if(out.issues.length || p.length!==(status==='clear'?2:6) || net.length!==p.length-1 ||
      !(out.headroomMm>=2200) || net.some(n=>n<r.minStraightMm) ||
      r.startMm.some((v,i)=>v!==p[0][i] || (i===0?r.lengthMm:v)!==p.at(-1)[i]) ||
      (status==='candidate' ? !(r.angles??[30,45,90]).includes(out.angle) : out.angle!=null) ||
      moves.some(m=>!r.supports.some(s=>s.id===m.id&&s.canRelocate)) ||
      (moves.length>0)!==out.supportAnchorAndSolidRecheckRequired) bad();
  }
  return out;
}
