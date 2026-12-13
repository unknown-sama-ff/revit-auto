// Pure endpoint trace; XY is evidence only. Coordinates in millimeters; no I/O or model writes.
const scalar = v => typeof v === 'number' && Number.isFinite(v);
const point = p => Array.isArray(p) && p.length === 2 && p.every(v => scalar(v) && Math.abs(v) <= 1e9);
const key = v => typeof v === 'string' && /^[a-z0-9_-]{1,64}$/i.test(v.trim()) &&
  !/^(?:unknown|unverified|undefined|unspecified|unqualified|na|n_a|none|null)$/i.test(v.trim());
const sizeKey = s => s?.kind==='round'&&scalar(s.diameterMm)&&s.diameterMm>0&&s.diameterMm<=4000
  ? 'round/'+s.diameterMm : s?.kind==='rectangle'&&scalar(s.widthMm)&&scalar(s.heightMm)&&
    s.widthMm>0&&s.heightMm>0&&s.widthMm<=4000&&s.heightMm<=4000 ? 'rectangle/'+s.widthMm+'/'+s.heightMm : null;
const dist = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]);
const statuses = Object.freeze({
  exact:'确证图纸受端', hypothesis:'假设连接', fork:'分叉歧义', unknown:'证据不足'
});
const pairKey = (service, pressureZone) => key(service) && key(pressureZone)
  ? service.trim().toLowerCase() + '/' + pressureZone.trim().toLowerCase()
  : null;

export function walkCadEndpoint(input) {
  const { edges, origin, terminals=[], candidates=[], toleranceMm=1, maxHypothesisMm=200, tieMm=1, maxWalkEdges=200 } = input ?? {};
  const fail = (reason, more={}) => ({
    status:statuses.unknown, reason, path:[], writeAuthorized:false, ...more
  });
  if (!Array.isArray(edges) || edges.length>4000 || !Array.isArray(terminals) || terminals.length>4000 ||
      !Array.isArray(candidates) || candidates.length>4000 || !origin || !point(origin.point) ||
      !scalar(toleranceMm) || toleranceMm<=0 || toleranceMm>10 ||
      !scalar(maxHypothesisMm) || maxHypothesisMm<0 || maxHypothesisMm>1000 ||
      !scalar(tieMm) || tieMm<0 || tieMm>50 ||
      !Number.isInteger(maxWalkEdges) || maxWalkEdges<1 || maxWalkEdges>1000)
    return fail('invalid_or_unbounded_input');

  const scope=pairKey(origin.service, origin.pressureZone);
  if (!scope) return fail('unknown_service_or_pressure_zone');
  if (origin.handle!=null && !key(origin.handle)) return fail('invalid_origin_handle');

  const points=new Map(), buckets=new Map(), normalizedHandles=new Set(), ignored=[];
  const bucket=(x,y)=>x+':'+y;
  const cell=p=>p.map(v=>Math.floor(v/toleranceMm));
  const near=p=>{
    const [x,y]=cell(p), found=[];
    for(let dx=-1;dx<=1;dx++) for(let dy=-1;dy<=1;dy++)
      for(const node of buckets.get(bucket(x+dx,y+dy))??[])
        if(dist(p,node.point)<=toleranceMm)found.push(node);
    return found;
  };
  for (const e of edges) {
    if (!e || pairKey(e.service,e.pressureZone)!==scope) continue;
    if (!key(e.handle) || !point(e.start) || !point(e.end) || dist(e.start,e.end)<=toleranceMm)
      return fail('invalid_scoped_edge');
    const h=e.handle.trim().toLowerCase();
    if(normalizedHandles.has(h)) return fail('duplicate_scoped_handle');
    normalizedHandles.add(h);
    for(const [side,co,other] of [['start',e.start,'end'],['end',e.end,'start']]){
      const node={id:h+'/'+side, other:h+'/'+other, handle:e.handle, point:[...co]};
      points.set(node.id,node);
      const [a,b]=cell(co), k=bucket(a,b);
      if(!buckets.has(k))buckets.set(k,[]);
      buckets.get(k).push(node);
    }
  }
  // A valid join is endpoint-to-endpoint only. Every cluster must be a clique:
  // A~B and B~C alone cannot silently join A and C.
  const cluster=(co)=>{
    const nodes=near(co);
    if(nodes.length>16)return null;
    for(let i=0;i<nodes.length;i++) {
      for(let j=i+1;j<nodes.length;j++) if(dist(nodes[i].point,nodes[j].point)>toleranceMm)return null;
      for(const n of near(nodes[i].point)) if(!nodes.includes(n))return null;
    }
    return nodes;
  };
  for(const e of edges)if(!e || !pairKey(e.service,e.pressureZone)) ignored.push(e?.handle??null);
  const unknownGeometry=edges.filter(e=>e && !pairKey(e.service,e.pressureZone) && point(e.start) && point(e.end));
  const path=[];
  const stop=(reason,more={})=>fail(reason,{path:[...path],ignoredUnknownScope:ignored, ...more});
  const fork=(reason,nodes)=>stop(reason,{status:statuses.fork,competingHandles:[...new Set(nodes.map(n=>n.handle))]});
  const at=(co)=>terminals.filter(t=>t && pairKey(t.service,t.pressureZone)===scope &&
    point(t.point)&&dist(co,t.point)<=toleranceMm);
  let here=origin.point, incoming=null, first=true;
  const visited=new Set();
  while(true){
    const members=cluster(here);
    if(!members)return fork('overlapping_or_chained_endpoint_cluster',near(here));
    if(first && origin.handle!=null && !members.some(n=>n.handle.trim().toLowerCase()===origin.handle.trim().toLowerCase()))
      return stop('origin_handle_not_at_endpoint');
    if(unknownGeometry.some(e=>dist(e.start,here)<=toleranceMm||dist(e.end,here)<=toleranceMm))return stop('neighbor_scope_unverified');
    const next=members.filter(n=>n.id!==incoming);
    const terminal=at(here);
    const badTerminal=terminal.some(t=>!key(t.handle)||typeof t.source!=='string'||!t.source.trim() ||
      !['equipment_inlet','riser','boundary','approved_end'].includes(t.kind));
    if(badTerminal)return stop('unverified_terminal_evidence');
    if(terminal.length>1)return fork('multiple_terminal_evidence',terminal);
    if(terminal.length===1){
      // No terminal can truncate an ongoing route or resolve an unproven fork.
      if(next.length>0)return fork('terminal_competes_with_route',[...next,...terminal]);
      if(!members.length)return stop('terminal_not_on_scoped_endpoint');
      return stop('verified_terminal',{status:statuses.exact,terminal:terminal[0]});
    }
    if(first && !members.length)return stop('origin_not_on_scoped_endpoint');
    if(next.length>1)return fork('multiple_endpoint_routes',next);
    if(next.length===0)break;
    if(path.length>=maxWalkEdges)return stop('walk_limit');
    const n=next[0], far=points.get(n.other);
    if(visited.has(n.id)||visited.has(far.id))return stop('cycle_without_unique_terminal');
    visited.add(n.id);visited.add(far.id);
    path.push({handle:n.handle,from:n.point,to:far.point});
    here=far.point; incoming=far.id; first=false;
  }
  // Only distinct fresh open candidates with identified service + pressure zone.
  const originSize=sizeKey(origin.section);
  if(candidates.length&&!originSize)return stop('source_section_unverified',{unresolvedAt:here});
  const available=candidates.filter(c=>c && key(c.id)&&c.isOpen===true && sizeKey(c.section)===originSize &&
    pairKey(c.service,c.pressureZone)===scope && point(c.point) &&
    typeof c.source==='string' && c.source.trim() &&
    dist(here,c.point)<=maxHypothesisMm &&
    (origin.candidateId==null || origin.candidateId!==c.id));
  const eligible=available.map(c=>({id:c.id,point:[...c.point],distanceMm:dist(here,c.point),source:c.source}))
    .sort((a,b)=>a.distanceMm-b.distanceMm||a.id.localeCompare(b.id));
  if(!eligible.length)return stop('no_verified_terminal_or_compatible_candidate',{unresolvedAt:here});
  if(new Set(eligible.map(x=>x.id.toLowerCase())).size!==eligible.length ||
     (eligible.length>1&&eligible[1].distanceMm-eligible[0].distanceMm<=tieMm))
    return fork('ambiguous_nearest_candidate',eligible.map(x=>({handle:x.id})));
  return stop('unverified_nearest_not_connected',{status:statuses.hypothesis, candidate:eligible[0], unresolvedAt:here});
}


