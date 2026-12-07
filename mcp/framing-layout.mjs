// Pure planning; coordinates and offsets are millimetres in the caller's coordinate system.
const EPS_MM = 0.1;
const MAX = 256;
const LIMIT_MM = 10_000_000;
function object(v, names, label) {
  if (!v || typeof v !== 'object' || Array.isArray(v) ||
      Object.keys(v).some(k => !names.split(' ').includes(k))) throw new TypeError(`Invalid ${label} fields`);
  return v;
}
function num(v, label, min = -LIMIT_MM, max = LIMIT_MM) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new RangeError(`Invalid ${label}`);
  return v;
}
function list(v, label, min = 0, max = MAX) {
  if (!Array.isArray(v) || v.length < min || v.length > max) throw new RangeError(`Invalid ${label} list length`);
  return v;
}
function point(p) {
  object(p, 'xMm yMm zMm', 'point');
  return {xMm:num(p.xMm,'xMm'), yMm:num(p.yMm,'yMm'), zMm:num(p.zMm,'zMm')};
}
function basis(degrees) {
  const rad = num(degrees, 'azimuthDeg', -360, 360) * Math.PI / 180;
  return {c:Math.cos(rad),s:Math.sin(rad)};
}
function world(o,b,s,d,h) {
  return {xMm:o.xMm+s*b.c-d*b.s, yMm:o.yMm+s*b.s+d*b.c, zMm:o.zMm+h};
}
function interval(a,b,label) {
  num(a,label); num(b,label);
  if (b-a < 1) throw new RangeError(`${label} must be at least 1 mm`);
  return [a,b];
}
function vector(p,q) {
  const dx=q.xMm-p.xMm,dy=q.yMm-p.yMm,dz=q.zMm-p.zMm;
  const span = Math.hypot(dx,dy,dz);
  if(span < 1) throw new RangeError('Member length must be at least 1 mm');
  return {x:dx/span,y:dy/span,z:dz/span};
}

// roof origin is the high edge/ridge; positive cross-axis is left of azimuth.
// Cross-distance is signed in endpoints. Each independent plane drops away from the high edge.
// Every proposed bearing includes a measured point so an inferred plane cannot certify actual bearing.
export function planRoofFraming(request) {
  const req=object(request,'origin azimuthDeg startStationMm endStationMm planes members','roof request');
  const origin=point(req.origin), b=basis(req.azimuthDeg);
  const [lo,hi]=interval(req.startStationMm,req.endStationMm,'roof stations');
  const planes=new Map();
  for(const p of list(req.planes,'roof planes',1,2)){
    object(p,'side runMm risePerRun ridgeClearanceMm','roof plane');
    if(!['positive','negative'].includes(p.side)||planes.has(p.side)) throw new TypeError('Roof planes need unique positive/negative sides');
    planes.set(p.side,{sign:p.side==='positive'?1:-1,run:num(p.runMm,'runMm',1),slope:num(p.risePerRun,'risePerRun',0,10),ridge:num(p.ridgeClearanceMm,'ridgeClearanceMm',0)});
  }
  const accepted=[],rejected=[];
  const members=list(req.members,'roof members',1);
  const keys=new Set();
  for(const m of members){
    object(m,'key kind side start end crossHalfEnvelopeMm','roof member');
    if(typeof m.key!=='string'||!m.key.trim()||m.key.length>96||keys.has(m.key)) throw new TypeError('Roof members need unique nonblank keys');
    keys.add(m.key);
    if(!['purlin','tie','strut','brace'].includes(m.kind)||!planes.has(m.side)) throw new TypeError('Unknown roof member kind or plane');
    const p=planes.get(m.side);
    const e=num(m.crossHalfEnvelopeMm,'crossHalfEnvelopeMm',0);
    function endpoint(v){
      object(v,'stationMm fromRidgeMm seat','roof endpoint');
      const s=num(v.stationMm,'stationMm'), d=num(v.fromRidgeMm,'fromRidgeMm',0);
      const q=world(origin,b,s,d*p.sign,-d*p.slope);
      const w=v.seat===undefined?null:point(v.seat);
      return {s,d,q,gap:w?Math.hypot(w.xMm-q.xMm,w.yMm-q.yMm,w.zMm-q.zMm):null};
    }
    const a=endpoint(m.start),z=endpoint(m.end);
    const reasons=[];
    if(a.s<lo||a.s>hi||z.s<lo||z.s>hi) reasons.push('station_outside_roof');
    if(Math.max(a.d,z.d)+e>p.run+1e-8) reasons.push('eave_envelope_outside_roof');
    if(Math.min(a.d,z.d)-e<p.ridge-1e-8) reasons.push('ridge_clearance_violation');
    if(a.gap===null||z.gap===null) reasons.push('bearing_evidence_missing');
    else if(a.gap>EPS_MM||z.gap>EPS_MM) reasons.push('bearing_contact_exceeds_0_1_mm');
    if(m.kind==='purlin'&&Math.abs(a.d-z.d)>EPS_MM) reasons.push('purlin_not_parallel_to_ridge');
    if(Math.hypot(a.q.xMm-z.q.xMm,a.q.yMm-z.q.yMm,a.q.zMm-z.q.zMm)<1) reasons.push('member_too_short');
    if(reasons.length){rejected.push({key:m.key,reasons,bearingGapsMm:[a.gap,z.gap]});continue;}
    const normalLength=Math.hypot(1,p.slope);
    const normal={x:-b.s*p.sign*p.slope/normalLength,y:b.c*p.sign*p.slope/normalLength,z:1/normalLength};
    const axis=vector(a.q,z.q), horiz=Math.hypot(axis.x,axis.y);
    // Angle from the projected global up to roof normal, about the member direction, right-handed.
    const side={x:axis.y/horiz,y:-axis.x/horiz,z:0};
    const normalRollDeg=Math.atan2(side.x*normal.x+side.y*normal.y,normal.z/horiz)*180/Math.PI;
    accepted.push({key:m.key,kind:m.kind,side:m.side,bearingStart:a.q,bearingEnd:z.q,
      bearingGapsMm:[a.gap,z.gap],axis,roofNormal:normal,normalRollDeg,
      ridgeClearanceMm:Math.min(a.d,z.d)-e,bearingToleranceMm:EPS_MM});
  }
  return {readOnly:true,geometryKind:'bearing-reference-not-native-solid',requested:members.length,accepted,rejected};
}

// Blockers are explicit projected, measured occupied ranges of the facade domain;
// include the actual vertical envelope (not just member center elevation).
export function planHorizontalFraming(request) {
  const req=object(request,'origin azimuthDeg startStationMm endStationMm members openings cornerPosts','facade request');
  const origin=point(req.origin),b=basis(req.azimuthDeg);
  const [lo,hi]=interval(req.startStationMm,req.endStationMm,'facade stations');
  function blockers(source,kind){
    return list(source,kind).map(v=>{
      object(v,'key fromMm toMm bottomMm topMm clearanceMm','blocker');
      if(typeof v.key!=='string'||!v.key.trim()||v.key.length>96) throw new TypeError('Missing blocker key');
      const [from,to]=interval(v.fromMm,v.toMm,'blocker stations');
      const [bottom,top]=interval(v.bottomMm,v.topMm,'blocker elevations');
      const c=num(v.clearanceMm??0,'clearanceMm',0,LIMIT_MM);
      return {key:v.key,kind,from:from-c,to:to+c,bottom,top,clearanceMm:c};
    });
  }
  const boxes=[...blockers(req.openings,'opening'),...blockers(req.cornerPosts,'corner_post')];
  if(new Set(boxes.map(x=>x.kind+':'+x.key)).size!==boxes.length) throw new TypeError('Duplicate blocker key');
  const keys=new Set();
  const results=list(req.members,'horizontal members',1,128).map(m=>{
    object(m,'key kind elevationMm halfHeightMm lateralOffsetMm minimumSegmentMm','horizontal member');
    if(typeof m.key!=='string'||!m.key.trim()||m.key.length>96||keys.has(m.key)) throw new TypeError('Horizontal members need unique nonblank keys');
    keys.add(m.key);
    if(!['girt','ring_beam'].includes(m.kind)) throw new TypeError('Unknown horizontal member kind');
    const z=num(m.elevationMm,'elevationMm'), h=num(m.halfHeightMm,'halfHeightMm',0.5), d=num(m.lateralOffsetMm??0,'lateralOffsetMm');
    const min=num(m.minimumSegmentMm??1,'minimumSegmentMm',1);
    const hits=boxes.filter(x=>z+h>x.bottom&&z-h<x.top&&x.from<hi&&x.to>lo)
      .map(x=>({...x,from:Math.max(lo,x.from),to:Math.min(hi,x.to)}))
      .sort((x,y)=>x.from-y.from||x.to-y.to);
    const occupied=[];
    for(const hit of hits){
      const last=occupied.at(-1);
      if(last&&hit.from<=last.to) last.to=Math.max(last.to,hit.to);
      else occupied.push({from:hit.from,to:hit.to});
    }
    const segments=[],shortSegments=[];
    function retain(a,c){
      if(c<=a) return;
      if(c-a<min){shortSegments.push({fromMm:a,toMm:c,lengthMm:c-a});return;}
      segments.push({fromMm:a,toMm:c,start:world(origin,b,a,d,z-origin.zMm),end:world(origin,b,c,d,z-origin.zMm)});
    }
    let s=lo;
    for(const x of occupied){retain(s,x.from);s=x.to;}
    retain(s,hi);
    return {key:m.key,kind:m.kind,segments,shortSegments,blockers:hits.map(x=>({key:x.key,kind:x.kind,fromMm:x.from,toMm:x.to})),
      fullyBlocked:segments.length===0&&shortSegments.length===0};
  });
  return {readOnly:true,geometryKind:'projected-occupied-ranges-not-native-solid',results};
}

