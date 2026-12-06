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
  if ((a.areaMm2 ?? 0) !== (b.areaMm2 ?? 0)) return (a.areaMm2 ?? 0) - (b.areaMm2 ?? 0);
  const priority = { gravity: 5, pressure: 4, duct: 3, tray: 2, conduit: 1 };
  return (priority[a.system] ?? 0) - (priority[b.system] ?? 0);
}

export function planMepReroute({documentIdentity, documentRevision, collisionResult, runs,
  translationStepMm = 10, maxTranslationMm = 2000, moveElementId, preferredDirection} = {}) {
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
