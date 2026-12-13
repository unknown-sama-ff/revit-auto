import {z} from 'zod';

const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const islandInputShape={documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0),
  elementIds:z.array(id).min(1).max(12000),
  roots:z.array(z.object({elementId:id,service:z.string().trim().min(1).max(120),
    kind:z.enum(['riser','equipment','panel','main','registered_external']),evidence:z.string().trim().min(1).max(500)}).strict()).max(500).default([])};
const schema=z.object(islandInputShape).strict();
const domains=new Set(['DomainHvac','DomainPiping','DomainCableTrayConduit']);
const eligible=new Set([-2008000,-2008010,-2008016,-2008013,-2008044,-2008049,-2008055,-2008099,-2008130,-2008126,-2001140,-2001160,-2001040]);
const defaultDomain=new Map([[-2008000,'DomainHvac'],[-2008010,'DomainHvac'],[-2008016,'DomainHvac'],[-2008013,'DomainHvac'],[-2008044,'DomainPiping'],[-2008049,'DomainPiping'],[-2008055,'DomainPiping'],[-2008099,'DomainPiping'],[-2008130,'DomainCableTrayConduit'],[-2008126,'DomainCableTrayConduit']]);
const primary={CableTray:'DomainCableTrayConduit',Duct:'DomainHvac',Pipe:'DomainPiping'};
const point=(p)=>p&&[p.xMm,p.yMm,p.zMm].every(Number.isFinite)?[p.xMm,p.yMm,p.zMm]:null;
const delta=(a,b)=>Math.hypot(...a.map((x,i)=>x-b[i]));
const add=(m,k,v)=>{if(!m.has(k))m.set(k,[]);m.get(k).push(v);};
const policy=(x,domain)=>{
 const i=x.serviceIdentity??{};
 const memo=[x.electricalService,i.serviceType,i.comments,x.summary?.name].filter(Boolean).join(' ');
 if(domain==='DomainCableTrayConduit'){
   const names=[['tray-power',/\b(?:power tray|power distribution|residential power|feeder)\b|CABLETRAY_DLZZ|强电|动力/i],
     ['tray-fire',/\b(?:fire|fire alarm|fire power|fire service) tray\b|\bfire alarm CE\b|CABLETRAY_BAOJING|消防桥架|消防电/i],
     ['tray-low-voltage',/\b(?:low[- ]voltage|weak[- ]current|data|telecom|communications)\b|弱电|通信/i]];
   const matches=names.filter(([,rx])=>rx.test(memo));
   return matches.length===1?matches[0][0]:null;
 }
 if(domain==='DomainPiping'){
   if(/生活冷水|生活给水|domestic cold water/i.test([i.systemName,memo].filter(Boolean).join(' '))){
     const zone=[['cold-high',/\b9979\b|高区/],['cold-mid',/\b9704\b|中区/],['cold-low',/低区/]].filter(([,rx])=>rx.test(memo));
     return zone.length===1?zone[0][0]:'cold-zone-unproven';
   }
   if(/消火栓|hydrant/i.test(memo))return 'hydrant';
   if(x.summary?.categoryId===-2008099||/喷淋|sprinkler/i.test(memo))return 'sprinkler';
 }
 if(typeof i.systemName==='string'&&i.systemName.trim())
   return (domain==='DomainHvac'?'hvac:':'piping:')+i.systemName.trim();
 return null;
};
const key=(eid,port)=>eid+':'+port;
function pieces(rows,roots){
 const nodes=new Map(), ports=new Map(), boundaries=[];
 for(const x of rows){
   const s=x.summary??{}, ds=new Set((x.connectors??[]).map(y=>y.domain).filter(y=>domains.has(y)));
   if(primary[s.className])ds.add(primary[s.className]);
   else if(defaultDomain.has(s.categoryId))ds.add(defaultDomain.get(s.categoryId));
   if(!eligible.has(s.categoryId)&&!primary[s.className])continue;
   for(const domain of ds){
     const nk=domain+':'+s.id;
     if(nodes.has(nk)||!Number.isSafeInteger(s.id)||s.id<1)throw Error('invalid_island_native_elements');
     const supported=(x.connectors??[]).filter(y=>y.domain===domain&&['End','Curve'].includes(y.connectorType));
     const a=point(s.location?.start),b=point(s.location?.end);
     nodes.set(nk,{nk,elementId:s.id,domain,service:policy(x,domain),nativeSystemName:x.serviceIdentity?.systemName??null,lengthMm:a&&b&&s.location.curveType==='Line'?delta(a,b):null,
       stock:!!primary[s.className],xyz:point(s.location)??point(x.bounds?.center)??(a&&b?a.map((v,i)=>(v+b[i])/2):null), a,b,links:new Set(),ends:supported});
     for(const p of supported){
       const k=key(s.id,p.connectorId);if(ports.has(k))throw Error('duplicate_island_port');
       ports.set(k,{p,nk});
     }
   }
 }
 const rootById=new Map(); for(const r of roots)add(rootById,r.elementId,r);
 for(const [k,{p,nk}] of ports){
   if(p.connected!==true||p.connectionStatusSupported!==true||p.peerReferencesSupported!==true)continue;
   for(const f of p.peers??[]){
     const other=ports.get(key(f.elementId,f.connectorId));
     if(!other){boundaries.push({elementId:p.elementId,connectorId:p.connectorId,peerElementId:f.elementId});continue;}
     if(other.p.connected!==true||other.p.connectionStatusSupported!==true||other.p.peerReferencesSupported!==true||
        other.p.domain!==p.domain||!(other.p.peers??[]).some(q=>key(q.elementId,q.connectorId)===k))continue;
     nodes.get(nk).links.add(other.nk);nodes.get(other.nk).links.add(nk);
   }
 }
 const seen=new Set(), components=[];
 for(const seed of nodes.values()){
   if(seen.has(seed.nk))continue;
   const stack=[seed], members=[];seen.add(seed.nk);
   for(let n=0;n<stack.length;n++){
     const v=stack[n];members.push(v);
     for(const next of v.links)if(!seen.has(next)){seen.add(next);stack.push(nodes.get(next));}
   }
   const memberIds=members.map(v=>v.elementId).sort((a,b)=>a-b);
   const qualifiedRoots=members.flatMap(v=>rootById.get(v.elementId)??[]);
   const roles=[...new Set(members.map(v=>v.service).filter(x=>x&&!x.startsWith('piping:')&&x!=='cold-zone-unproven').map(x=>x.startsWith('hvac:')?x.split(',')[0].trim().replace(/\s+[0-9]+$/u,''):x))];
   const names=[...new Set(members.map(v=>v.service).filter(Boolean))];
   const nativeSystemNames=[...new Set(members.flatMap(v=>v.nativeSystemName?.split(',').map(n=>n.trim()).filter(Boolean)??[]))].sort();
   const authorities=[...new Set(qualifiedRoots.map(r=>r.service))];
   const service=roles.length?roles.join(' / '):authorities.length===1?authorities[0]:names.join(' / ')||'unclassified';
   const serviceConflict=roles.length>1||authorities.length>1||(roles.length===1&&authorities.length===1&&roles[0]!==authorities[0]);
   const status=serviceConflict?'service_conflict':qualifiedRoots.length?'source_verified':'source_unverified_island';
   const open=members.flatMap(v=>v.ends.filter(p=>p.connectorType==='End'&&p.connected===false&&p.connectionStatusSupported===true)
     .map(p=>({elementId:p.elementId,connectorId:p.connectorId,xyz:point(p)})));
   const unknown=members.flatMap(v=>v.ends.filter(p=>p.connectionStatusSupported!==true||p.peerReferencesSupported!==true)
     .map(p=>({elementId:p.elementId,connectorId:p.connectorId})));
   components.push({id:seed.domain+':'+memberIds[0],domain:seed.domain,service,status,memberIds,
      memberCount:members.length,lengthMm:members.reduce((n,v)=>n+(v.lengthMm??0),0),lengthMissingCount:members.filter(v=>v.stock&&v.lengthMm==null).length,
      roots:qualifiedRoots,nativeSystemNames,open,unknown,members:members.map(({elementId,xyz,a,b})=>({elementId,xyz,a,b}))});
 }
 const buckets=new Map();
 for(const x of components)add(buckets,x.service,x);
 const byService=[...buckets].sort(([a],[b])=>a.localeCompare(b)).map(([service,cs])=>({service,components:cs.length,
   islands:cs.filter(x=>x.status==='source_unverified_island').length,verifiedComponents:cs.filter(x=>x.status==='source_verified').length,
   conflicts:cs.filter(x=>x.status==='service_conflict').length,totalLengthMm:cs.reduce((n,x)=>n+x.lengthMm,0)}));
 const radius=6000, cell=p=>p.map(x=>Math.floor(x/radius));
 const index=new Map();
 const slot=(service,domain,g)=>JSON.stringify([service,domain,...g]);
 for(const q of components.filter(x=>x.status==='source_verified'))for(const end of q.open)
   if(end.xyz)add(index,slot(q.service,q.domain,cell(end.xyz)),{q,end});
 const repairCandidates=components.filter(x=>x.status==='source_unverified_island'&&x.service!=='unclassified'&&!x.service.includes('unproven')).flatMap(x=>{
   const matches=[];
   for(const a of x.open){
     if(!a.xyz)continue;
     const [i,j,k]=cell(a.xyz);
     for(let di=-1;di<=1;di++)for(let dj=-1;dj<=1;dj++)for(let dk=-1;dk<=1;dk++){
       for(const {q,end:b} of index.get(slot(x.service,x.domain,[i+di,j+dj,k+dk]))??[]){
         if(q.domain==='DomainHvac'&&(x.nativeSystemNames.length!==1||!q.nativeSystemNames.includes(x.nativeSystemNames[0])))continue;
         const distanceMm=delta(a.xyz,b.xyz);
         if(distanceMm>radius)continue;
         matches.push({islandId:x.id,sourceComponentId:q.id,service:x.service,from:a,to:b,distanceMm});
         matches.sort((a,b)=>a.distanceMm-b.distanceMm||a.to.elementId-b.to.elementId||a.to.connectorId-b.to.connectorId);
         if(matches.length>3)matches.pop();
       }
     }
   }
   return matches;
 });
 return {components,byService,boundaries,repairCandidates,
   notes:['Only mutually connected physical ports are joined; logical system/insulation references never certify a path.',
          'A root is qualified only by supplied engineering evidence, not by inferred nearness. Unverified roots remain islands for review.',
          'Repair candidates use validated service equality only. Require pressure, size, route/spray clearance, preview and rollback gates before any write.',
          'Length totals use verified native straight-run centerlines; fittings are excluded from length, and unmeasured runs are reported.']};
}

export const analyzeIslands=pieces;

export async function readIslands(raw,call,signal){
 const a=schema.parse(raw), pin={documentIdentity:a.documentIdentity,expectedRevision:a.expectedRevision};
 if(new Set(a.elementIds).size!==a.elementIds.length)throw Error('duplicate_island_element_scope');
 const check=async()=>{
   const ctx=await call('revit.context.get',{},signal);
   if(ctx.coordinationMode?.mode!=='coordination')throw Error('island_analysis_requires_detailed_coordination');
   const d=ctx.document;
   if(d?.identity!==pin.documentIdentity||d?.revision!==pin.expectedRevision)throw Error('island_scope_revision_changed');
 };
 await check();
 const rows=[];
 for(let i=0;i<a.elementIds.length;i+=85){
   const slice=a.elementIds.slice(i,i+85),r=await call('revit.inspect',{...pin,elementIds:slice,compactMepRead:true},signal);
   if(!Array.isArray(r.items)||r.items.length!==slice.length||new Set(r.items.map(x=>x.summary?.id)).size!==slice.length||
      r.items.some(x=>!slice.includes(x.summary?.id)))throw Error('incomplete_island_native_read');
   rows.push(...r.items);
 }
 await check();
 return {...pin,...pieces(rows,a.roots),scopeElementCount:rows.length,readOnly:true};
}
