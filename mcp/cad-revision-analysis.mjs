import { z } from 'zod';
import { resolveCadEvidence } from './cad-gb-mep.mjs';

// Correspondence is explicit: a registration frame and a durable drawing key,
// never the nearest neighbour or a transient Revit id.
const text = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}\p{Cf}\ufffd]+$/u);
const mm = z.number().finite().min(-1e10).max(1e10);
const xy = { xMm:mm, yMm:mm };
const item = z.object({
  key:text, kind:text, ...xy, end:z.object(xy).strict().optional(),
  system:text.optional(), spec:text.optional(), elevationMm:mm.optional(),
  verticalSpanMm:z.object({bottomMm:mm,topMm:mm}).strict().optional()
}).strict();
const snapshot = z.object({
  levelId:text, frameId:text, elevationMm:mm, floorIndex:z.number().int().min(-500).max(5000).optional(),
  items:z.array(item).max(5000)
}).strict();
const options = {
  toleranceMm:z.number().finite().min(0).max(1).optional(),
  minorOffsetMm:z.number().finite().positive().max(100).optional()
};
export const CAD_REVISION_ARGS = {before:snapshot,after:snapshot,...options};
export const CAD_ALIGNMENT_ARGS = {levels:z.array(snapshot).min(2).max(32),...options};

const clean = s => s?.normalize('NFKC').toUpperCase().trim().replace(/\s+/gu,' ');
function aliases(table) {
  const map = new Map();
  for (const [id,labels] of Object.entries(table))
    for (const label of [id,...labels]) map.set(clean(label).replace(/[-_ ]/g,''),id);
  return s => s && (map.get(clean(s).replace(/[-_ ]/g,'')) ?? clean(s));
}
const kind = aliases({
  riser:['立管','管道立管','pipe riser'], trayShaft:['竖井桥架','桥架竖井','tray riser','cable tray shaft'],
  column:['柱','结构柱','structural column'], shearWall:['剪力墙'], grid:['轴网','轴线','grid line'],
  pipe:['管道','水管'],duct:['风管'],tray:['桥架','cable tray'],equipment:['设备']
});
const system = aliases({
  DCW:['生活冷水','生活给水','domestic cold water'], DHW:['生活热水','domestic hot water'],
  FH:['消火栓','hydrant'], SPRK:['喷淋','自动喷水','sprinkler','SPKL'],
  SA:['送风','supply air'], RA:['回风','return air'], EA:['排风','exhaust air'],
  SEF:['排烟','smoke exhaust'], powerTray:['强电桥架','power cable tray'],
  fireTray:['消防桥架','fire cable tray'], elvTray:['弱电桥架','elv cable tray']
});
const spec = s => clean(s)?.replace(/(\d)\s*[×X*]\s*(?=\d)/g,'$1X').replace(/^DN\s+(?=\d)/,'DN');
const stages = new Set(['riser','trayShaft','column','shearWall','grid']);
const gap = (a,b) => Math.hypot(b.xMm-a.xMm,b.yMm-a.yMm);
function index(level) {
  const map = new Map();
  for (const raw of level.items) {
    const row = {...raw,kind:kind(raw.kind)};
    const key = raw.key.normalize('NFKC');
    if (!map.has(key)) map.set(key,[]);
    map.get(key).push(row);
  }
  return map;
}
function issue(rows, tolerance) {
  if (!rows) return;
  if (rows.length !== 1) return 'ambiguous_key';
  const [r] = rows;
  if ((r.kind === 'shearWall' || r.kind === 'grid') && !r.end) return 'missing_end';
  if (r.verticalSpanMm && r.verticalSpanMm.bottomMm>=r.verticalSpanMm.topMm) return 'invalid_vertical_span';
  if (r.end && gap(r,r.end) <= tolerance) return 'degenerate_line';
  if (r.system && resolveCadEvidence(r.system).reviewReason) return 'conflicting_system';
}
function delta(a,b,tol,vertical) {
  if (!!a.end !== !!b.end) return {reason:'incompatible_geometry'};
  let p=b;
  if (a.end) {
    // A reversed line has the same physical geometry.
    const reverse = gap(a,b.end)+gap(a.end,b) < gap(a,b)+gap(a.end,b.end);
    if (reverse) p=b.end;
    const q=reverse ? b : b.end;
    const dx=a.end.xMm-a.xMm, dy=a.end.yMm-a.yMm;
    if (vertical && a.kind==='grid') {
      // Grid extents can differ between sheets. Compare the supporting axes.
      const l=gap(a,a.end), nx=-dy/l, ny=dx/l;
      const d=nx*(p.xMm-a.xMm)+ny*(p.yMm-a.yMm);
      if (Math.abs(nx*(q.xMm-p.xMm)+ny*(q.yMm-p.yMm))>tol) return {reason:'axis_rotated'};
      return {dxMm:nx*d,dyMm:ny*d,distanceMm:Math.abs(d)};
    }
    if (Math.hypot(q.xMm-p.xMm-dx,q.yMm-p.yMm-dy)>tol) return {reason:'shape_changed'};
  }
  return {dxMm:p.xMm-a.xMm,dyMm:p.yMm-a.yMm,distanceMm:gap(a,p)};
}
function pairs(a,b,toleranceMm,vertical) {
  const result=[];
  for (const key of new Set([...a.keys(),...b.keys()])) {
    const left=a.get(key),right=b.get(key);
    const before=left?.[0],after=right?.[0];
    let reason=issue(left,toleranceMm) ?? issue(right,toleranceMm);
    if (!reason && before && after && before.kind!==after.kind) reason='kind_changed';
    if (!reason && vertical && !stages.has((before??after).kind)) reason='unsupported_vertical_kind';
    const offset=!reason && before && after ? delta(before,after,toleranceMm,vertical) : undefined;
    reason ??= offset?.reason;
    if (reason) result.push({key,reason,before:left??[],after:right??[]});
    else result.push({key,before,after,offset});
  }
  return result;
}
function validate(levels,tol,minor) {
  if (minor<tol) throw new Error('minorOffsetMm must be >= toleranceMm');
  if (levels.some(x=>x.frameId!==levels[0].frameId)) throw new Error('frame_mismatch');
  if (levels.reduce((n,x)=>n+x.items.length,0)>20000) throw new Error('snapshot_limit');
}
export function compareCadRevisions(input) {
  const {before,after,toleranceMm=0.5,minorOffsetMm=20}=z.object(CAD_REVISION_ARGS).strict().parse(input);
  validate([before,after],toleranceMm,minorOffsetMm);
  if (before.levelId!==after.levelId || before.floorIndex!==after.floorIndex ||
      Math.abs(before.elevationMm-after.elevationMm)>toleranceMm) throw new Error('level_mismatch');
  const changes=[],review=[];
  let unchanged=0;
  for (const row of pairs(index(before),index(after),toleranceMm,false)) {
    if (row.reason) {review.push(row);continue;}
    const {before:a,after:b,offset}=row;
    const fields=[];
    if (!a || !b) fields.push(a?'deleted':'added');
    else {
      if (offset.distanceMm>toleranceMm) fields.push('translation');
      if (spec(a.spec)!==spec(b.spec)) fields.push('specification');
      if (system(a.system)!==system(b.system)) fields.push('system');
      if ((a.elevationMm===undefined)!==(b.elevationMm===undefined) ||
          Math.abs(a.elevationMm-b.elevationMm)>toleranceMm) fields.push('elevation');
    }
    if (!fields.length) {unchanged++;continue;}
    const impact=fields.length===1 && fields[0]==='translation' && offset.distanceMm<=minorOffsetMm
      ? 'minor_adjustment' : 'review_or_reconnect';
    const impactReason=impact==='minor_adjustment'?'small_planar_shift_candidate':
      'native_geometry_system_and_connection_evidence_required';
    changes.push({...row,fields,impact,impactReason});
  }
  return {readOnly:true,levelId:before.levelId,frameId:before.frameId,toleranceMm,minorOffsetMm,
    unchanged,changes,review,complete:!review.length && !!(before.items.length+after.items.length)};
}
export function checkCadAlignment(input) {
  const {levels,toleranceMm=0.5,minorOffsetMm=20}=z.object(CAD_ALIGNMENT_ARGS).strict().parse(input);
  validate(levels,toleranceMm,minorOffsetMm);
  if (new Set(levels.map(l=>l.levelId)).size!==levels.length) throw new Error('duplicate_level');
  const checks=[];
  let previous=index(levels[0]);
  for (let i=1;i<levels.length;i++) {
    const lower=levels[i-1],upper=levels[i];
    if (upper.elevationMm<=lower.elevationMm) throw new Error('non_ascending_levels');
    const common={lower:lower.levelId,upper:upper.levelId};
    const current=index(upper);
    if ((lower.floorIndex===undefined)!==(upper.floorIndex===undefined) ||
        (lower.floorIndex!==undefined && upper.floorIndex!==lower.floorIndex+1))
      checks.push({...common,status:'review',reason:'floor_gap'});
    else if (!previous.size && !current.size) checks.push({...common,status:'review',reason:'empty_pair'});
    else for (const row of pairs(previous,current,toleranceMm,true)) {
      const {before:a,after:b,offset}=row;
      let {reason}=row;
      let status='review';
      let spanGapMm;
      const av=a?.verticalSpanMm,bv=b?.verticalSpanMm;
      if (!reason && a && b && a.kind!=='grid') {
        if (!!av!==!!bv) reason='unilateral_vertical_span';
        else if (av && bv) {
          if (av.topMm>bv.topMm+toleranceMm || av.bottomMm>bv.bottomMm+toleranceMm) reason='span_order_inconsistent';
          else spanGapMm=Math.max(0,bv.bottomMm-av.topMm);
        }
      }
      if (!reason && (!a || !b)) {
        status='break';reason=a?'missing_above':'missing_below';
      } else if (!reason && system(a.system)!==system(b.system)) reason='system_mismatch';
      else if (!reason) {
        status=offset.distanceMm<=toleranceMm?'continuous':offset.distanceMm<=minorOffsetMm?'offset':'break';
        if (status==='break') reason='excess_offset';
        else if (spanGapMm>toleranceMm) {status='break';reason='vertical_gap';}
      }
      checks.push({...common,...row,status,reason,spanGapMm,
        evidence:(a??b)?.kind==='grid'?'planar_grid':spanGapMm!==undefined?'reviewed_vertical_spans':'planar_only'});
    }
    previous=current;
  }
  const counts=Object.fromEntries(['continuous','offset','break','review'].map(s=>[s,checks.filter(c=>c.status===s).length]));
  return {readOnly:true,alignmentOnly:true,nativeConnectivityVerified:false,frameId:levels[0].frameId,toleranceMm,minorOffsetMm,checks,counts,
    allAligned:checks.length>0 && counts.continuous===checks.length};
}
