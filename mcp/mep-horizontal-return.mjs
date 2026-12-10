/**
 * Locate reviewable side excursions on a proven ordered MEP chain.
 * Coordinates are model-space millimetres and include the adjacent anchor straights.
 * This is a geometric candidate only: CAD, obstacle and native fitting gates still apply.
 */
export function findHorizontalReturns(points, { toleranceMm = 0.1 } = {}) {
  if (!Array.isArray(points) || points.length < 4 || points.length > 512 ||
      !Number.isFinite(toleranceMm) || toleranceMm <= 0 || toleranceMm > 5 ||
      points.some(p => !p || ![p.xMm,p.yMm,p.zMm].every(Number.isFinite))) return [];
  const d=(p,q)=>[p.xMm-q.xMm,p.yMm-q.yMm];
  const dot=([x,y],[a,b])=>x*a+y*b;
  const cross=([x,y],[a,b])=>x*b-y*a;
  const axis=d(points[1],points[0]), len=Math.hypot(...axis);
  if (len <= toleranceMm) return [];
  const u=axis.map(x=>x/len);
  const last=d(points.at(-1),points.at(-2));
  if (dot(u,last) <= toleranceMm || Math.abs(cross(u,last)) > toleranceMm) return [];
  const offsets=points.map(p=>cross(u,d(p,points[0]))), stations=points.map(p=>dot(u,d(p,points[0])));
  if (Math.abs(offsets.at(-1)) > toleranceMm || stations.some((x,i)=>i>0&&x<stations[i-1]-toleranceMm)) return [];
  const candidates=[];
  for(let i=2;i<points.length-1;i++){
    if(Math.abs(offsets[i])<=toleranceMm)continue;
    const start=i-1, sign=Math.sign(offsets[i]);let peak=i, mixed=false;
    while(i<points.length && Math.abs(offsets[i])>toleranceMm){
      if(Math.abs(offsets[i])>Math.abs(offsets[peak]))peak=i;
      if(Math.sign(offsets[i])!==sign)mixed=true;
      i++;
    }
    if(i>=points.length-1||mixed||stations[i]-stations[start]<=toleranceMm)continue;
    candidates.push({fromIndex:start,toIndex:i,peakIndex:peak,lateralMm:offsets[peak],
      longitudinalMm:stations[i]-stations[start],needsCadAndNativeClearanceValidation:true});
  }
  return candidates;
}

/** Drop only repeatable plan excursions; return editable centerline evidence, not native operations. */
export function alignHorizontalReturnPreview(points, options={}){
  const tol=options.toleranceMm??0.1, returns=findHorizontalReturns(points,options);
  if(!returns.length)return {status:'no_horizontal_return',reviewOnly:true,returns};
  const a=points[0],b=points[1],len=Math.hypot(b.xMm-a.xMm,b.yMm-a.yMm);
  const ux=(b.xMm-a.xMm)/len,uy=(b.yMm-a.yMm)/len;
  const selected=new Set(returns.flatMap(({fromIndex,toIndex})=>Array.from({length:toIndex-fromIndex-1},(_,i)=>fromIndex+i+1)));
  const proposed=points.map((p,i)=>{
    if(!selected.has(i))return {...p};
    const t=(p.xMm-a.xMm)*ux+(p.yMm-a.yMm)*uy;
    return {xMm:a.xMm+t*ux,yMm:a.yMm+t*uy,zMm:p.zMm};
  });
  const pointsMm=proposed.filter((p,i)=>i===0||i===proposed.length-1||
    Math.hypot(p.xMm-proposed[i-1].xMm,p.yMm-proposed[i-1].yMm,p.zMm-proposed[i-1].zMm)>tol);
  const profiles=pointsMm.slice(1).map((p,i)=>Math.atan2(Math.abs(p.zMm-pointsMm[i].zMm),Math.hypot(p.xMm-pointsMm[i].xMm,p.yMm-pointsMm[i].yMm))*180/Math.PI);
  // Preserve heights and all anchors; never wake the native executor if projection creates unsupported slope.
  if(profiles.some(angle=>![0,45,90].some(n=>Math.abs(angle-n)<0.15)))
    return {status:'requires_vertical_stock_reprofile',reviewOnly:true,returns};
  return {status:'candidate_for_native_preflight',reviewOnly:true,returns,pointsMm,
    nativeChecks:['original_cad','exact_reciprocal_source_chain','fitting_takeout','solid_clearance','floor_headroom','protected_anchors','reciprocal_readback']};
}
