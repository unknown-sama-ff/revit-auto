/** Build a preview only. Route stations are native connector origins or measured
 * elbow intersections, never the visible grille centre. No host opening. */
export function planDuctTerminalAdapter(q = {}) {
  const hold = reason => ({status:'hold', reason, operations:[]});
  const id = n => Number.isSafeInteger(n) && n > 0;
  const pos = n => Number.isFinite(n) && n > 0;
  const xyz = p => [p?.xMm,p?.yMm,p?.zMm];
  const vec = (a,b) => a.map((v,i)=>v-b[i]);
  const dot = (a,b) => a.reduce((n,v,i)=>n+v*b[i],0);
  const unit = a => a.map(v=>v/Math.hypot(...a));
  const {source:s,terminal:t,points:p} = q;
  if (![q.levelId,q.systemTypeId,q.ductTypeId].every(id) || ![s,t].every(v =>
    v && id(v.elementId) && Number.isSafeInteger(v.connectorId) && v.connectorId>=0 &&
    v.domain==='DomainHvac' && v.shape==='Rectangular' && v.systemTypeId===q.systemTypeId &&
    v.classification==='ExhaustAir' && v.connected===false &&
    [v.widthMm,v.heightMm].every(pos) && xyz(v.point).every(Number.isFinite) &&
    Array.isArray(v.outward) && v.outward.length===3 && v.outward.every(Number.isFinite) &&
    Math.abs(Math.hypot(...v.outward)-1)<1e-5) || s.elementId===t.elementId)
    return hold('unverified_native_ports');
  const reducer=s.widthMm!==t.widthMm || s.heightMm!==t.heightMm;
  if(reducer && (!pos(q.transition?.measuredLengthMm) || q.transition.nativeTypeVerified!==true))
    return hold('measured_transition_required');
  const target=Object.fromEntries(['xMm','yMm','zMm'].map((k,i)=>[k,t.point[k]+(reducer?q.transition.measuredLengthMm:0)*t.outward[i]]));
  if (!Array.isArray(p) || p.length<2 || p.length>5 || !Array.from(p).every(v=>xyz(v).every(Number.isFinite)) ||
    [ [s,p[0]], [{point:target},p.at(-1)] ].some(([v,b])=>Math.hypot(...vec(xyz(v.point),xyz(b)))>0.1))
    return hold('route_endpoints_unverified');
  if (!Number.isFinite(q.minimumClearanceMm) || q.minimumClearanceMm<2200 ||
      q.hardClashCount!==0 || q.openingRequired!==false || q.cadVerified!==true ||
      q.wholeEnvelopeVerified!==true) return hold('route_envelope_unverified');
  const a=p.map(xyz), d=a.slice(1).map((v,i)=>vec(v,a[i])), u=d.map(unit);
  if (!Array.isArray(q.measuredTakeoutsMm) || q.measuredTakeoutsMm.length!==p.length ||
      !Array.from(q.measuredTakeoutsMm).every(n=>Number.isFinite(n)&&n>=0) ||
      q.measuredTakeoutsMm.slice(1,-1).some(n=>n===0) ||
      !pos(q.minimumStraightMm) || d.some((v,i)=>Math.hypot(...v)-q.measuredTakeoutsMm[i]-q.measuredTakeoutsMm[i+1]<q.minimumStraightMm))
    return hold('insufficient_measured_runway');
  if (dot(u[0],s.outward)<0.99999 || dot(u.at(-1),t.outward)>-0.99999 ||
      u.slice(1).some((v,i)=>Math.abs(dot(v,u[i]))>0.00001)) return hold('axes_not_supported');
  const operations=d.map((_,i)=>({operationType:'create_duct',id:'adapter'+i,levelId:q.levelId,
    ductTypeId:q.ductTypeId,systemTypeId:q.systemTypeId,widthMm:s.widthMm,heightMm:s.heightMm,start:p[i],end:p[i+1]}));
  const leg=(i,end)=>({element:'@adapter'+i,criteria:{domain:'DomainHvac',shape:'Rectangular',point:p[i+end],toleranceMm:0.1}});
  const ext=v=>({element:v.elementId,port:v.connectorId});
  const join=(a,b,elbow=false)=>({operationType:elbow?'create_fitting':'connect_elements',...(elbow?{fittingType:'elbow'}:{}),
    firstElementId:a.element,...(a.criteria?{firstConnector:a.criteria}:{firstConnectorId:a.port}),
    secondElementId:b.element,...(b.criteria?{secondConnector:b.criteria}:{secondConnectorId:b.port})});
  operations.push(join(ext(s),leg(0,0)));
  for(let i=1;i<d.length;i++)operations.push(join(leg(i-1,1),leg(i,0),true));
  const last=join(leg(d.length-1,1),ext(t));
  if(reducer){last.operationType='create_fitting';last.fittingType='transition';}
  operations.push(last);
  return {status:'preview',executionMode:'atomic',operations,
    acceptanceRequired:['reciprocal_physical_chain','clearance_floor_and_foundation','zero_unregistered_hard_clashes','zero_native_warnings']};
}

