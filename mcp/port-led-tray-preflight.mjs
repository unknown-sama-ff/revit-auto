// Portable preflight for a tray run drawn from a measured native fitting port.
// Coordinates and distances in mm; no Revit action, clearance evidence is separate.
const EPS=.1, AXIS_EPS=1e-6;
const vec=(x)=>Array.isArray(x)&&x.length===3&&x.every(Number.isFinite);
const sub=(a,b)=>a.map((v,i)=>v-b[i]);
const dot=(a,b)=>a.reduce((r,v,i)=>r+v*b[i],0);
const norm=a=>Math.hypot(...a);
const unit=a=>{const n=norm(a);if(n<=EPS)throw Error('degenerate_stock');return a.map(v=>v/n);};
const same=(a,b)=>norm(sub(a,b))<=EPS;
const isAxis=(a)=>vec(a)&&Math.abs(norm(a)-1)<=AXIS_EPS;
const validId=(a)=>Number.isSafeInteger(a)&&a>0;
const validPort=(p)=>p&&validId(p.ownerId)&&Number.isSafeInteger(p.connectorId)&&p.connectorId>=0&&vec(p.xyz)&&isAxis(p.outward)&&Number.isFinite(p.width)&&p.width>0&&Number.isFinite(p.height)&&p.height>0;
const sameProfile=(a,b)=>Math.abs(a.width-b.width)<=EPS&&Math.abs(a.height-b.height)<=EPS;
const pathLengthLimit=200000;
export function reviewPortLedTray({fitting,legs,revision}){
 if(!fitting||!validId(fitting.ownerId)||!vec(fitting.center)||typeof fitting.service!=='string'||!fitting.service.trim()||
    !Array.isArray(legs)||legs.length!==3||typeof revision?.documentIdentity!=='string'||
    !revision.documentIdentity||!Number.isSafeInteger(revision.expectedRevision)||revision.expectedRevision<0)throw Error('invalid_bounded_tee_scope');
 if(new Set(legs.map(x=>x.near?.connectorId)).size!==3||new Set(legs.map(x=>x.far?.ownerId)).size!==3)
    throw Error('duplicate_tee_ports_or_anchors');
 const axes=legs.map(x=>x.near?.outward);
 if(!axes.every(isAxis))throw Error('missing_native_port_axis');
 const main=axes.flatMap((a,i)=>axes.slice(i+1).map((b,j)=>({i,j:j+i+1,d:dot(a,b)}))).filter(x=>x.d< -1+AXIS_EPS);
 if(main.length!==1)throw Error('native_tee_main_directions_unproven');
 const branch=[0,1,2].find(i=>i!==main[0].i&&i!==main[0].j);
 if(Math.abs(dot(axes[branch],axes[main[0].i]))>AXIS_EPS)throw Error('native_tee_branch_requires_perpendicular');
 return legs.map(({near,far,waypoints,takeouts,minimumStockMm=30})=>{
  if(!validPort(near)||!validPort(far)||near.ownerId!==fitting.ownerId||far.ownerId===fitting.ownerId||
     near.connected!==false||far.connected!==false||near.service!==fitting.service||far.service!==fitting.service||
     near.domain!=='DomainCableTrayConduit'||far.domain!==near.domain||!sameProfile(near,far)||
     !Array.isArray(waypoints)||waypoints.length>12||!waypoints.every(vec)||
     !Array.isArray(takeouts)||takeouts.length!==waypoints.length||
     !Number.isFinite(minimumStockMm)||minimumStockMm<1||minimumStockMm>1000)throw Error('invalid_port_led_leg');
  if(dot(unit(sub(near.xyz,fitting.center)),near.outward)<1-AXIS_EPS)throw Error('tee_port_center_or_rotation_mismatch');
  const points=[near.xyz,...waypoints,far.xyz];
  const raw=points.slice(0,-1).map((a,i)=>({a,b:points[i+1],length:norm(sub(points[i+1],a)),axis:unit(sub(points[i+1],a))}));
  if(dot(raw[0].axis,near.outward)<1-AXIS_EPS||dot(raw.at(-1).axis,far.outward)>-1+AXIS_EPS)
     throw Error('run_reverses_native_port_direction');
  if(raw.reduce((a,x)=>a+x.length,0)>pathLengthLimit)throw Error('leg_exceeds_bounded_scope');
  const el=takeouts.map((x,i)=>{
    const angle=Math.acos(Math.max(-1,Math.min(1,dot(raw[i].axis,raw[i+1].axis))))*180/Math.PI;
    if(angle<.1||angle>90.1||!x||!validId(x.symbolId)||!Number.isFinite(x.angleDegrees)||
       Math.abs(x.angleDegrees-angle)>.1||!Number.isFinite(x.inMm)||x.inMm<0||
       !Number.isFinite(x.outMm)||x.outMm<0||x.nativeWitness!==true||
       !sameProfile(x,near))throw Error('elbow_takeout_or_angle_not_witnessed');
    return x;
  });
  return {anchorOwnerId:far.ownerId,anchorConnectorId:far.connectorId,teeConnectorId:near.connectorId,segments:raw.map((v,i)=>{
    const trimmed=v.length-(el[i-1]?.outMm??0)-(el[i]?.inMm??0);
    if(!Number.isFinite(trimmed)||trimmed+EPS<minimumStockMm)throw Error('stock_below_measured_takeout');
    return {start:v.a,end:v.b,stockLengthMm:v.length,netAfterTakeoutsMm:trimmed};
  }),widthMm:near.width,heightMm:near.height,elbowSymbolIds:el.map(x=>x.symbolId),nativeCollisionCheckRequired:true};
 });
}


/** Check an in-place tee reservation against two already connected far-end witnesses.
 * This does not open either connector or authorize a write. Native tee port positions
 * come from an independently measured symbol/instance witness, not family extents.
 */
export function reviewConnectedMainTee({main, fitting, branch, revision, minimumStockMm=150}) {
 if(!Number.isSafeInteger(revision?.expectedRevision)||revision.expectedRevision<0||
    typeof revision.documentIdentity!=='string'||!revision.documentIdentity||
    !validId(main?.ownerId)||!Array.isArray(main.ends)||main.ends.length!==2||
    !validId(fitting?.ownerId)||!vec(fitting.center)||!Array.isArray(fitting.ports)||fitting.ports.length!==3||
    !Number.isFinite(minimumStockMm)||minimumStockMm<1||
    typeof main.service!=='string'||!main.service.trim())throw Error('invalid_connected_main_scope');
 const ends=main.ends;
 if(new Set(ends.map(e=>e?.connectorId)).size!==2||
    new Set(fitting.ports.map(p=>p?.connectorId)).size!==3||
    new Set(ends.map(e=>e?.peer?.ownerId)).size!==2||fitting.ownerId===main.ownerId||
    ends.some(e=>!validPort(e)||e.ownerId!==main.ownerId||e.service!==main.service||
       e.connected!==true||!validPort(e.peer)||e.peer.connected!==true||
       e.peer.ownerId===main.ownerId||e.peer.ownerId===fitting.ownerId||
       e.peer.peerOwnerId!==main.ownerId||e.peer.peerConnectorId!==e.connectorId||
       e.peer.service!==main.service||!sameProfile(e,e.peer)||!same(e.xyz,e.peer.xyz)||
       dot(e.outward,e.peer.outward)>-1+AXIS_EPS))
    throw Error('main_far_end_reciprocity_unproven');
 const axis=unit(sub(ends[1].xyz,ends[0].xyz));
 const total=norm(sub(ends[1].xyz,ends[0].xyz));
 const delta=sub(fitting.center,ends[0].xyz), station=dot(delta,axis);
 if(dot(ends[0].outward,axis)>-1+AXIS_EPS||dot(ends[1].outward,axis)<1-AXIS_EPS||
    station<=0||station>=total||!same(delta,axis.map(v=>v*station)))throw Error('tee_not_on_straight_main');
 const slots=[axis.map(v=>-v),axis];
 const farSeats=slots.map((v,i)=>{
   const ports=fitting.ports.filter(p=>validPort(p)&&dot(p.outward,v)>1-AXIS_EPS);
   const p=ports[0], e=ends[i];
   if(ports.length!==1||p.ownerId!==fitting.ownerId||p.connected!==false||
      p.domain!=='DomainCableTrayConduit'||e.domain!==p.domain||e.peer.domain!==p.domain||
      p.service!==main.service||!sameProfile(p,e))throw Error('main_tee_port_invalid');
   const offset=sub(p.xyz,fitting.center), reach=dot(offset,v);
   if(reach<=EPS||!same(offset,v.map(x=>x*reach)))throw Error('main_tee_port_off_axis');
   const stock=dot(sub(e.xyz,p.xyz),v);
   if(stock+EPS<minimumStockMm)throw Error('main_stock_below_measured_takeout');
   return {teeConnectorId:p.connectorId,originalConnectorId:e.connectorId,
     peerOwnerId:e.peer.ownerId,peerConnectorId:e.peer.connectorId,peerCoordinates:e.xyz,teeSeat:p.xyz,stockMm:stock};
 });
 const branchPorts=fitting.ports.filter(p=>!farSeats.some(s=>s.teeConnectorId===p.connectorId));
 if(branchPorts.length!==1||!validPort(branchPorts[0])||Math.abs(dot(branchPorts[0].outward,axis))>AXIS_EPS||
    !validPort(branch?.far)||branch.far.ownerId===main.ownerId||
    ends.some(e=>e.peer.ownerId===branch.far.ownerId))throw Error('branch_tee_port_invalid');
 const virtualLegs=farSeats.map((seat,i)=>({near:fitting.ports.find(p=>p.connectorId===seat.teeConnectorId),
   far:{...ends[i].peer,connected:false},waypoints:[],takeouts:[],minimumStockMm}));
 const legs=reviewPortLedTray({fitting:{...fitting,service:main.service},
   legs:[...virtualLegs,{...branch,near:branchPorts[0],minimumStockMm}],revision});
 return {mainOwnerId:main.ownerId,farSeats,branch:legs[2],nativeWriteAuthorized:false,
   mustRecheckOriginalFarPeers:true,nativeCollisionCheckRequired:true};
}
// Plan a seam transfer from measured straight lengths; caller must prove the donor is
// reciprocal and unbranched and obtain native readback of every bend and support.
export function planPairedTrayStock({anchorMm,donorMm,retreatMm,points,bendRadiiMm}){
 if (![anchorMm,donorMm,retreatMm].every(x=>Number.isFinite(x)&&x>0)||retreatMm>2000||
     !Array.isArray(points)||points.length<4||points.length>8||!points.every(vec)||
     !Array.isArray(bendRadiiMm)||bendRadiiMm.length!==points.length-2||
     !bendRadiiMm.every(x=>Number.isFinite(x)&&x>0))throw Error('invalid_paired_stock');
 const lo=Math.max(1,150+retreatMm-anchorMm),hi=Math.min(1000,donorMm-150);
 if(lo>hi)throw Error('donor_stock_exhausted');
 const seamShiftMm=(lo+hi)/2;
 const lines=points.slice(1).map((p,i)=>sub(p,points[i]));
 const cuts=[0,...bendRadiiMm.map((r,i)=>{
   const a=unit(lines[i]),b=unit(lines[i+1]),c=dot(a,b);
   if(c< -AXIS_EPS||c>1-AXIS_EPS)throw Error('unsupported_elbow_angle');
   return r*Math.sqrt((1-c)/(1+c));
 }),0];
 const residualsMm=lines.map((v,i)=>norm(v)-cuts[i]-cuts[i+1]);
 return {seamShiftMm,donorRemainingMm:donorMm-seamShiftMm,anchorRemainingMm:anchorMm+seamShiftMm-retreatMm,
    residualsMm,estimatedFits:residualsMm.every(x=>x>=150),nativeWriteAuthorized:false};
}
