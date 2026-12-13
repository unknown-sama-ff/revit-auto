// Read-only routing sketch; native fitting, collision and rollback validation still required.
const v=p=>Array.isArray(p)&&p.length===3&&p.every(x=>Number.isFinite(x)&&Math.abs(x)<=1e7);
const distance=(a,b)=>Math.hypot(...a.map((x,i)=>x-b[i]));
const same=(a,b)=>distance(a,b)<=.01;
const fmt=(a)=>Array.from({length:3},(_,i)=>a[i]);
const profile=p=>p&&Number.isFinite(p.widthMm)&&Number.isFinite(p.heightMm)&&p.widthMm>0&&p.heightMm>0&&p.widthMm<=4000&&p.heightMm<=4000;
const minmax=(at,bt)=>at.map((x,i)=>[Math.min(x,bt[i]),Math.max(x,bt[i])]);
function overlap(a,b,box,r){
 return minmax(a,b).every(([lo,hi],i)=>hi+r[i]>box.min[i]&&lo-r[i]<box.max[i]);
}
export function planContinuityByStages(input){
 const {from,to,obstacles=[],overhead={},floor={},limits={},distances={}}=input??{};
 const hold=(reason,more={})=>({status:'hold',reason,candidates:[],writeAuthorized:false,...more});
 if(!from||!to||!v(from.point)||!v(to.point)||!profile(from.section)||!profile(to.section)||
    !from.service||!to.service||from.service!==to.service||from.zone!==to.zone||!from.zone||
    from.section.widthMm!==to.section.widthMm||from.section.heightMm!==to.section.heightMm||!from.open||
    !['end','branch'].includes(to.kind)||to.kind==='end'&&!to.open||
    to.kind==='branch'&&!to.cadJunctionRef||same(from.point,to.point))return hold('compatibility_unproven');
 if(!['tray','pressure'].includes(from.domain)||from.domain!==to.domain)return hold('different_domain');
 if(!Array.isArray(obstacles)||obstacles.length>10000||obstacles.some(b=>!v(b.min)||!v(b.max)||b.min.some((x,i)=>x>=b.max[i])||!b.elementId))
    return hold('invalid_obstacle_inventory');
 if(floor.complete!==true||overhead.complete!==true||!Number.isFinite(floor.maxZMm)||!Number.isFinite(overhead.minZMm))
    return hold('signed_route_floor_or_overhead_window_missing');
 const minimum=limits.minClearanceMm??2200,sprinklerGap=limits.sprinklerGapMm;
 if(!Number.isFinite(minimum)||minimum<2200||minimum>6000||
    from.domain==='tray'&&(!Number.isFinite(sprinklerGap)||sprinklerGap<0||sprinklerGap>1000))return hold('minimum_gate_or_sprinkler_spacing_missing');
 const takeout=distances.fittingSetbackMm;
 if(!Number.isFinite(takeout)||takeout<1||takeout>3000)return hold('native_fitting_setback_missing');
 const dimensions=[from.section.widthMm/2,from.section.widthMm/2,from.section.heightMm/2];
 const p=fmt(from.point),q=fmt(to.point),dx=q[0]-p[0],dy=q[1]-p[1],len=Math.hypot(dx,dy);
 if(len<1)return hold('vertical_only_requires_separate_review');
 const axis=[dx/len,dy/len], lateral=[-axis[1],axis[0]];
 const station=(m,side,z)=>([p[0]+m*axis[0]+side*lateral[0],p[1]+m*axis[1]+side*lateral[1],z]);
 const attempts=[],candidates=[];
 function check(strategy,points){
  if(points.some(y=>!v(y)))return;
  const chain=points.filter((a,i)=>!i||!same(a,points[i-1]));
  if(chain.slice(1).some((x,i)=>distance(x,chain[i])<takeout))return;
  const min=Math.min(...chain.map(x=>x[2]))-dimensions[2]-floor.maxZMm;
  const top=Math.max(...chain.map(x=>x[2]))+dimensions[2];
  if(min<minimum||top>overhead.minZMm){attempts.push({strategy,outcome:'vertical_clearance',minMm:min,topZMm:top});return;}
  if(chain.slice(1).some((b,i)=>Math.abs(b[2]-chain[i][2])>Math.hypot(b[0]-chain[i][0],b[1]-chain[i][1])+.01)) {
    attempts.push({strategy,outcome:'bend_angle_over_45'});return;
  }
  const blockers=new Set();
  for(let i=1;i<chain.length;i++)for(const o of obstacles){
   const gap=o.category==='sprinkler'&&from.domain==='tray'?sprinklerGap:0;
   if(overlap(chain[i-1],chain[i],o,dimensions.map(x=>x+gap)))blockers.add(o.elementId);
  }
  if(blockers.size){attempts.push({strategy,outcome:'conservative_box_collision',blockers:[...blockers]});return;}
  candidates.push({strategy,chain,minClearanceMm:min,requiresNativeElbows:chain.length>2,requiresNativeTee:to.kind==='branch',
   requiresExactPhysicalValidation:true,requiresIsolatedRollback:true});
 }
 if(Math.abs(q[2]-p[2])<=.01)check('original_straight',[p,q]);
 const maxV=limits.maxVerticalMm??300,maxH=limits.maxHorizontalMm??500;
 if(!Number.isFinite(maxV)||!Number.isFinite(maxH)||maxV<0||maxV>500||maxH<0||maxH>1000)return hold('offset_bounds_invalid');
 for(const mm of [50,100,150,200,250,300,400,500].filter(n=>n<=maxV)){
  for(const sign of [1,-1]){
   const z=(p[2]+q[2])/2+mm*sign, start=takeout+Math.abs(p[2]-z), end=takeout+Math.abs(q[2]-z);
   if(len>=start+end+takeout)check(sign>0?'raise':'lower',[p,station(takeout,0,p[2]),station(start,0,z),station(len-end,0,z),station(len-takeout,0,q[2]),q]);
  }
 }
 for(const offset of [100,150,200,250,300,400,500,750,1000].filter(n=>n<=maxH&&len>=3*takeout+2*n)){
  if(Math.abs(p[2]-q[2])>0.01)break;
  for(const side of [offset,-offset])check('side_offset',[p,station(takeout,0,p[2]),station(takeout+offset,side,p[2]),
    station(len-takeout-offset,side,q[2]),station(len-takeout,0,q[2]),q]);
 }
 const waypoints=input.detourWaypoints??[];
 const corridor=input.detourEvidence;
 if(corridor&&Array.isArray(waypoints)&&waypoints.length<=8&&waypoints.every(v)) check('reviewed_detour',[p,...waypoints,q]);
 return {status:candidates.length?'candidate_only':'hold',candidates,attempts,writeAuthorized:false,
  policy:'Direct; up/down; horizontal offset; explicit evidence-backed detour. All proposals require native connectors, Revit warning/collision/headroom readback, exact scoped rollback and service inheritance.'};
}
