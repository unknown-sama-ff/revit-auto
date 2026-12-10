// A read-only proposal generator. Revit still owns preview, approval, execution and exact retest.
const axes = ['xMm', 'yMm', 'zMm'];
const systems = ['gravity', 'pressure', 'duct', 'tray', 'conduit'];
const id = n => Number.isSafeInteger(n) && n > 0;
const fail = message => { throw new TypeError(message); };
const bound = b => b && axes.every(k => Number.isFinite(b.min?.[k]) && Number.isFinite(b.max?.[k]) && b.max[k] > b.min[k]);
const integer = (value, lower, upper) => Number.isSafeInteger(value) && value >= lower && value <= upper;
const key = (link, element) => `${link ?? 0}:${element}`;

function boxDistance(a, b, dz) {
  return Math.hypot(...axes.map(k => {
    const d = k === 'zMm' ? dz : 0;
    return Math.max(b.min[k] - (a.max[k] + d), a.min[k] + d - b.max[k], 0);
  }));
}

function runsIndex(runs) {
  if (!Array.isArray(runs) || runs.length < 2 || runs.length > 400) fail('runs requires 2..400 snapshots');
  const map = new Map();
  for (const r of runs) {
    if (!r || !id(r.elementId) || (r.linkInstanceId != null && !id(r.linkInstanceId)) || !bound(r.boundsMm))
      fail('Each run requires positive identity and host-frame conservative bounds');
    const k = key(r.linkInstanceId, r.elementId);
    if (map.has(k)) fail('Duplicate run identity');
    if (r.system != null && !systems.includes(r.system)) fail('Unsupported system classification');
    if (r.areaMm2 != null && !(Number.isFinite(r.areaMm2) && r.areaMm2 > 0)) fail('Invalid section area');
    map.set(k, r);
  }
  return map;
}

function closedComponent(root, map) {
  const queue = [root], found = new Map();
  while (queue.length) {
    const r = queue.shift();
    if (found.has(r.elementId)) continue;
    if (found.size >= 200 || r.linkInstanceId != null || r.movable !== true || r.topologyComplete !== true ||
        !Array.isArray(r.ports) || r.ports.length < 1 || r.ports.length > 32) return null;
    found.set(r.elementId, r);
    const ports = new Set();
    for (const p of r.ports) {
      if (!integer(p?.portId, 0, 2147483647) || ports.has(p.portId) ||
          !id(p.peerElementId) || p.peerElementId === r.elementId || !integer(p.peerPortId, 0, 2147483647)) return null;
      ports.add(p.portId);
      const peer = map.get(key(null, p.peerElementId));
      if (!Array.isArray(peer?.ports) || !peer.ports.some(q => q?.portId === p.peerPortId &&
          q.peerElementId === r.elementId && q.peerPortId === p.portId)) return null;
      queue.push(peer);
    }
  }
  return [...found.values()];
}

function protect(a,b) {
  if (a.system === 'gravity' && b.system !== 'gravity') return 1;
  if (b.system === 'gravity' && a.system !== 'gravity') return -1;
  if (a.system === 'pressure' && b.system !== 'pressure') return 1;
  if (b.system === 'pressure' && a.system !== 'pressure') return -1;
  if (typeof a.isMain==='boolean'&&typeof b.isMain==='boolean'&&a.isMain!==b.isMain)return a.isMain?1:-1;
  if ((a.areaMm2 ?? 0) !== (b.areaMm2 ?? 0)) return (a.areaMm2 ?? 0) - (b.areaMm2 ?? 0);
  const priority = { gravity: 5, pressure: 4, duct: 3, tray: 2, conduit: 1 };
  return (priority[a.system] ?? 0) - (priority[b.system] ?? 0);
}

// Local geometry is a candidate only: supplied floor observations and nominal stock
// never substitute for as-built Revit fitting envelopes or native collision/port checks.
export function preflightMepLocalBend(request) {
  const hold = (errorCode, details = {}) => ({status:'hold', errorCode, operations:[],
    ...details});
  const {system, profile, startMm, endMm, incomingXY, outgoingXY, angleDegrees,
    availableSetbackBeforeMm, availableSetbackAfterMm, floorEvidence, envelopeBelowAxisMm} = request ?? {};
  if (!systems.includes(system) || ![startMm,endMm].every(p => axes.every(k => Number.isFinite(p?.[k]))) ||
      !Number.isFinite(envelopeBelowAxisMm) || envelopeBelowAxisMm <= 0)
    return hold('invalid_bend_geometry');
  const dz = endMm.zMm - startMm.zMm;
  if (Math.abs(dz) <= 0.1) return hold('no_vertical_offset');
  let geometry;
  if (system === 'tray') {
    const requiredSetbackMm = ({90:600,45:800})[angleDegrees];
    if (![45,90].includes(angleDegrees)) return hold('unsupported_vertical_bend_angle');
    if (![availableSetbackBeforeMm, availableSetbackAfterMm].every(n =>
        Number.isFinite(n) && n >= requiredSetbackMm)) {
      return hold('insufficient_vertical_setback', {requiredSetbackMm,
        recommendation:'adjust_whole_branch_elevation_or_skip'});
    }
    geometry = {strategy:'tray_vertical_setback_verified', angleDegrees, requiredSetbackMm};
  } else if (system === 'duct' && profile === 'rectangular' && (incomingXY != null || outgoingXY != null)) {
    const unit = v => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite) &&
      Math.abs(Math.hypot(...v)-1) <= 1e-6;
    if (![incomingXY,outgoingXY].every(unit) ||
        Math.abs(incomingXY[0]*outgoingXY[0]+incomingXY[1]*outgoingXY[1]) > 1e-6)
      return hold('unsupported_horizontal_turn');
    const [ix,iy] = incomingXY, [ox,oy] = outgoingXY;
    const dx = endMm.xMm-startMm.xMm, dy = endMm.yMm-startMm.yMm;
    const approach = dx*ix+dy*iy, departure = dx*ox+dy*oy;
    const stock = request.minimumStraightMm;
    if (!Number.isFinite(stock) || stock <= 0 || approach < stock ||
        departure < 2*stock+Math.abs(dz))
      return hold('insufficient_independent_offset_stock');
    const corner = {xMm:startMm.xMm+ix*approach,yMm:startMm.yMm+iy*approach,zMm:startMm.zMm};
    function point(distance,zMm) {
      return {xMm:corner.xMm+ox*distance,yMm:corner.yMm+oy*distance,zMm};
    }
    geometry = {strategy:'horizontal_90_then_independent_vertical_offset',
      verticesMm:[startMm,corner,point(stock,startMm.zMm),
        point(stock+Math.abs(dz),endMm.zMm),endMm],
      fittingAnglesDegrees:[90,45,45]};
  } else {
    geometry = {strategy:'vertical_clearance_preflight'};
  }
  // A conservative upper bound over the entire route footprint is necessary.
  // Sparse ray samples or an unspecified/partial floor surface are not proof.
  if (floorEvidence?.complete !== true || !Number.isFinite(floorEvidence.maxBareFloorTopMm))
    return hold('unverified_bare_headroom', {geometry});
  const minimumBareHeadroomMm = Math.min(startMm.zMm,endMm.zMm) -
    envelopeBelowAxisMm - floorEvidence.maxBareFloorTopMm;
  if (minimumBareHeadroomMm < 2200)
    return hold('insufficient_bare_headroom', {minimumBareHeadroomMm, requiredBareHeadroomMm:2200,geometry});
  return {status:'preflight_pass', geometry, minimumBareHeadroomMm, requiredBareHeadroomMm:2200,
    operations:[], requiresNativeFittingPreflight:true, requiresExactCollisionRetest:true,
    requiresPhysicalPortAndWarningRetest:true, requiresApproval:true};
}

export function planMepReroute({documentIdentity, documentRevision, collisionResult, runs,
  translationStepMm = 10, maxTranslationMm = 2000, moveElementId, preferredDirection, localBend} = {}) {
  if (typeof documentIdentity !== 'string' || !documentIdentity.trim() || !integer(documentRevision, 0, Number.MAX_SAFE_INTEGER) ||
      collisionResult?.documentIdentity !== documentIdentity || collisionResult.documentRevision !== documentRevision)
    fail('Collision receipt must match the active document and revision');
  const scope = collisionResult.scope;
  if (collisionResult.diagnostics?.complete !== true || scope?.truncated !== false ||
      !Array.isArray(collisionResult.unknown) || collisionResult.unknown.length !== 0)
    fail('Incomplete, truncated, or unknown collision evidence cannot be planned');
  const clearance = scope.clearanceMm;
  if (!Number.isFinite(clearance) || clearance < 0 || clearance > 10000 ||
      !integer(translationStepMm, 1, 1000) || !integer(maxTranslationMm, translationStepMm, 10000) ||
      Math.floor(maxTranslationMm / translationStepMm) > 500) fail('Invalid or unbounded translation search');
  if (moveElementId != null && !id(moveElementId)) fail('Invalid override element ID');
  if (preferredDirection != null && !['up','down'].includes(preferredDirection)) fail('Invalid preferred direction');
  const confirmed = [
    ...(collisionResult.collisions ?? []).filter(p => p.evidence === 'exact-solid-intersection' &&
      Number.isFinite(p.intersectionVolumeMm3) && p.intersectionVolumeMm3 > 0),
    ...(collisionResult.clearanceViolations ?? []).filter(p =>
      p.evidence === 'exact-native-solid-feature-distance' && p.classification === 'clearance_violation' &&
      Number.isFinite(p.minimumDistanceMm) && p.minimumDistanceMm >= 0 && p.minimumDistanceMm < clearance &&
      axes.every(k => Number.isFinite(p.nearestTargetPoint?.[k]) && Number.isFinite(p.nearestCandidatePoint?.[k])) &&
      Math.abs(Math.hypot(...axes.map(k => p.nearestTargetPoint[k]-p.nearestCandidatePoint[k]))-p.minimumDistanceMm) <= 0.1)
  ];
  if (!confirmed.length || confirmed.length > 16) fail('Requires 1..16 measured conflicts, not broad-phase candidates');
  const map = runsIndex(runs);
  const pairs = confirmed.map(p => [map.get(key(null,p.targetElementId)), map.get(key(p.linkInstanceId,p.candidateElementId))]);
  if (pairs.some(pair => pair.some(r => !r))) fail('Every measured conflict needs bounds for both elements');
  if (localBend != null) {
    if (!id(localBend.elementId) || !pairs.every(pair => pair.some(r =>
      r.linkInstanceId == null && r.elementId === localBend.elementId && r.system === localBend.system && r.movable === true)))
      fail('Local bend requires a movable host run present in every confirmed conflict');
    const floorEvidence = localBend.floorEvidence;
    const pinnedFloorEvidence = floorEvidence?.documentIdentity === documentIdentity &&
      floorEvidence?.documentRevision === documentRevision ? floorEvidence : undefined;
    return {documentIdentity,expectedRevision:documentRevision,
      ...preflightMepLocalBend({...localBend,floorEvidence:pinnedFloorEvidence})};
  }
  const [a,b] = pairs[0];
  const candidates = [a,b].filter(r => r.linkInstanceId == null && r.system && (moveElementId == null || r.elementId === moveElementId));
  candidates.sort((x,y) => protect(x,y) || x.elementId-y.elementId);
  for (const candidate of candidates) {
    const component = closedComponent(candidate,map);
    if (!component) continue;
    const selected = new Set(component.map(r => r.elementId));
    if (!pairs.every(pair => pair.filter(r => r.linkInstanceId == null && selected.has(r.elementId)).length === 1)) continue;
    // Do not move a connected component containing a more protected known system implicitly.
    const protectedRun = candidate === a ? b : a;
    if (moveElementId == null && component.some(r => r.system && protect(r, protectedRun) > 0)) continue;
    const obstacles = [...map.values()].filter(r => r.linkInstanceId != null || !selected.has(r.elementId));
    const preferred = preferredDirection ?? (['tray','conduit'].includes(candidate.system) ? 'up' :
      ['pressure','gravity'].includes(candidate.system) ? 'down' : 'up');
    const direction = preferred === 'up' ? 1 : -1;
    for (let distance = translationStepMm; distance <= maxTranslationMm; distance += translationStepMm) {
      for (const dz of [direction * distance, -direction * distance]) {
        if (!component.every(r => obstacles.every(o => boxDistance(r.boundsMm, o.boundsMm, dz) >= clearance + 0.1))) continue;
        const elementIds = [...selected].sort((x,y) => x-y);
        return {status:'proposal', strategy:'translate_closed_component', documentIdentity,
          expectedRevision:documentRevision, movedRootId:candidate.elementId, translationMm:dz,
          operations:[{operationType:'move_elements',id:'mep_reroute',elementIds,translation:{xMm:0,yMm:0,zMm:dz}}],
          verification:{evidence:'conservative-host-box-separation-for-supplied-obstacles-only', exactClearanceVerified:false,
            requiresNativePreview:true, requiresApproval:true, requiresExactCollisionRetest:true,
            requiresPhysicalPortAndWarningRetest:true, requiredClearanceMm:clearance}};
      }
    }
  }
  return {status:'no_safe_proposal', documentIdentity, expectedRevision:documentRevision, operations:[],
    reason:'No bounded translation of a complete, verified, closed movable component; local dogleg not attempted'};
}

// Bounded, nominal local detour. The evidence must cover each swept envelope,
// including each bend; native post-execution solid and reciprocal-port checks remain mandatory.
export function certifyMepLocalOffset(request) {
  const hold = errorCode => ({status:'hold',errorCode,operations:[]});
  const {system, verticesMm:v, endpoints:e, pin, evidence:p, sectionRadiusMm:r,
    bendEnvelopeRadiusMm:b, minimumStockMm:s, bendTakeoutMm:t}=request??{};
  const point=q=>axes.every(k=>Number.isFinite(q?.[k]));
  if (!['pressure','duct','tray'].includes(system)||!Array.isArray(v)||v.length<4||v.length>8||
      !v.every(point)||![r,b,s,t].every(n=>Number.isFinite(n)&&n>0)||b<r||b<t)
    return hold('invalid_geometry');
  if (!pin?.documentIdentity||!integer(pin.expectedRevision,0,Number.MAX_SAFE_INTEGER)||
      p?.documentIdentity!==pin.documentIdentity||p.expectedRevision!==pin.expectedRevision)
    return hold('evidence_revision_mismatch');
  const vector=(a,b)=>axes.map(k=>b[k]-a[k]), dot=(a,b)=>a.reduce((z,n,i)=>z+n*b[i],0);
  const segments=v.slice(1).map((q,i)=>vector(v[i],q));
  const lengths=segments.map(a=>Math.hypot(...a));
  if (lengths.reduce((sum,n)=>sum+n,0)>30000) return hold('outside_local_route_budget');
  if (lengths.some((n,i)=>n<s+t*(i===0||i===lengths.length-1?1:2))) return hold('insufficient_fitting_stock');
  const unit=segments.map((a,i)=>a.map(n=>n/lengths[i]));
  if (!Array.isArray(e)||e.length!==2||e[0]?.elementId===e[1]?.elementId||
      !e.every((a,i)=>id(a?.elementId)&&integer(a.connectorId,0,2147483647)&&a.open===true&&
        point(a.pointMm)&&Math.hypot(...vector(a.pointMm,v[i?v.length-1:0]))<=0.1&&
        point(a.direction)&&Math.abs(Math.hypot(...axes.map(k=>a.direction[k]))-1)<1e-6&&
        Math.abs(dot(axes.map(k=>a.direction[k]),unit[i?unit.length-1:0])-(i?-1:1))<1e-6))
    return hold('endpoint_topology_or_direction_unverified');
  const angles=unit.slice(1).map((a,i)=>Math.acos(Math.max(-1,Math.min(1,dot(a,unit[i]))))*180/Math.PI);
  if (!angles.every(a=>[45,90].some(n=>Math.abs(a-n)<1e-5))) return hold('unsupported_fitting_angle');
  if (p.nativeBoundsComplete!==true||!bound(p.coverageMm)||!Array.isArray(p.obstacles)||
      p.obstacles.length>5000||!p.obstacles.every(o=>bound(o?.boundsMm))||
      !Array.isArray(p.floorPatches)||p.floorPatches.length>5000)
    return hold('incomplete_native_envelope_evidence');
  const envelope=(a,c,radius)=>Object.fromEntries(axes.map(k=>[k,[Math.min(a[k],c[k])-radius,Math.max(a[k],c[k])+radius]]));
  const swept=v.slice(1).map((q,i)=>envelope(v[i],q,r));
  for(const bend of v.slice(1,-1)) swept.push(envelope(bend,bend,b));
  let minHeadroomMm=Infinity;
  for(const a of swept){
    if(!axes.every(k=>a[k][0]>=p.coverageMm.min[k]&&a[k][1]<=p.coverageMm.max[k])) return hold('outside_native_coverage');
    if(p.obstacles.some(({boundsMm:q})=>axes.every(k=>a[k][0]<=q.max[k]&&a[k][1]>=q.min[k]))) return hold('obstacle_envelope_overlap');
    const floors=p.floorPatches.filter(f=>f?.native===true&&id(f.linkInstanceId)&&id(f.elementId)&&
      ['OST_Floors','OST_StructuralFoundation'].includes(f.category)&&Number.isFinite(f.upperTopMm)&&
      ['xMm','yMm'].every(k=>Number.isFinite(f.min?.[k])&&Number.isFinite(f.max?.[k])&&f.min[k]<=a[k][0]&&f.max[k]>=a[k][1]));
    if(!floors.length) return hold('floor_coverage_missing');
    minHeadroomMm=Math.min(minHeadroomMm,a.zMm[0]-Math.max(...floors.map(f=>f.upperTopMm)));
    if(minHeadroomMm<2200) return hold('insufficient_headroom');
  }
  return {status:'candidate',operations:[],pin,verticesMm:v,endpointConstraints:e,
    bendAnglesDegrees:angles.map(Math.round),minHeadroomMm,
    requiredNativeChecks:['preview_exact_family','readback_reciprocal_endpoints','full_solids_and_headroom','native_warnings']};
}
