import { z } from 'zod';

// Classify only inspected physical end ports inside a caller-declared inventory.
const id=(x,allowZero=false)=>Number.isSafeInteger(x) && (allowZero?x>=0:x>0);
const portKey=(elementId,connectorId)=>elementId+':'+connectorId;
const validPort=p=>p&&id(p.elementId)&&id(p.connectorId,true);
const physicalEnd=c=>c?.connectorType==='End';
const xyz=(p)=>[p?.xMm,p?.yMm,p?.zMm];
const near=(a,b)=>xyz(a).every(Number.isFinite)&&xyz(b).every(Number.isFinite)&&Math.hypot(...xyz(a).map((x,i)=>x-xyz(b)[i]))<=0.1;

export function auditScopedMepConnections(items,{expectedElementIds,declaredBoundary=[],declaredUnwired=[],expectedPairs=[],requiredReachability=[]}={}){
 if(!Array.isArray(expectedElementIds)||!expectedElementIds.length||expectedElementIds.length>400||!expectedElementIds.every(e=>id(e))||new Set(expectedElementIds).size!==expectedElementIds.length)throw Error('Declare 1 to 400 distinct inventory IDs.');
 if(!Array.isArray(items)||items.length>400)throw Error('Provide bounded native inspect results.');
 const scope=new Set(expectedElementIds), seen=new Map(), ports=new Map(), unknown=[], expectations=[];
 const boundary=new Map(), unwired=new Map();
 for(const [rows,out]of [[declaredBoundary,boundary],[declaredUnwired,unwired]]){
   if(!Array.isArray(rows)||rows.length>400)throw Error('Invalid declaration list.');
   for(const row of rows){
     if(!validPort(row)||!scope.has(row.elementId)||!xyz(row.point).every(Number.isFinite))throw Error('Declare an exact endpoint and its native millimetre coordinates.');
     const key=portKey(row.elementId,row.connectorId);
     if(boundary.has(key)||unwired.has(key))throw Error('Duplicate or ambiguous endpoint declaration.');
     out.set(key,row);
   }
 }
 for(const item of items){
   const elem=item?.summary?.id;
   if(!scope.has(elem)||seen.has(elem))throw Error('Out-of-scope or duplicate inspection item.');
   seen.set(elem,item.summary);
   if(!Array.isArray(item.connectors)||item.connectors.length>128){unknown.push({elementId:elem,reason:'ports-not-inspected'});continue}
   const ends=item.connectors.filter(physicalEnd);
   if(!ends.length)unknown.push({elementId:elem,reason:'no-physical-end-ports'});
   for(const p of ends){
     if(!validPort(p)||p.elementId!==elem)throw Error('Malformed native endpoint identity.');
     const key=portKey(elem,p.connectorId);
     if(ports.has(key))throw Error('Duplicate native endpoint identity.');
     ports.set(key,p);
   }
 }
 for(const elem of scope)if(!seen.has(elem))unknown.push({elementId:elem,reason:'element-not-inspected'});
 const classify=[], adjacency=new Map(expectedElementIds.map(e=>[e,new Set()]));
 const pathEdges=new Map(expectedElementIds.map(e=>[e,new Map()]));
 const transitCurves=new Set(["Pipe","FlexPipe","Duct","FlexDuct","CableTray","Conduit","Wire"]);
 const transitFittings=new Set([-2008049,-2008010,-2008126,-2008128]);
 for(const [key,p] of ports){
   const label=(classification,reason)=>classify.push({elementId:p.elementId,connectorId:p.connectorId,domain:p.domain,classification,reason});
   if(p.connectionStatusSupported!==true||p.peerReferencesSupported!==true||typeof p.connected!=='boolean'||!Array.isArray(p.peers)||p.peers.length>128||!p.peers.every(validPort)){
      label('unknown','native-connectivity-unavailable');continue;
   }
   if(!p.connected){
     if(p.peers.length){label('unknown','open-end-has-native-peers');continue;}
     if(boundary.has(key)){
       label(near(p,boundary.get(key).point)?'boundary':'unknown','explicit-boundary-coordinate-check');
     }else if(unwired.has(key)){
       label(p.domain==='DomainElectrical'&&near(p,unwired.get(key).point)?'unwired':'unknown','explicit-electrical-coordinate-check');
     }else label('internal-open','no-explicit-boundary-or-unwired-declaration');
     continue;
   }
   if(boundary.has(key)||unwired.has(key)){label('unknown','declared-opening-now-connected');continue;}
   if(!p.peers.length){label('unknown','connected-end-has-no-readable-peers');continue;}
   const external=p.peers.some(q=>!scope.has(q.elementId));
   const flunk=p.peers.filter(q=>scope.has(q.elementId)).some(q=>{
     const partners=ports.get(portKey(q.elementId,q.connectorId));
     if(!partners||partners.domain!==p.domain||partners.connected!==true||partners.peerReferencesSupported!==true||
        !Array.isArray(partners.peers)||!partners.peers.some(peer=>portKey(peer.elementId,peer.connectorId)===key))return true;
     adjacency.get(p.elementId).add(q.elementId);
     const paths=pathEdges.get(p.elementId), edgeDomains=paths.get(q.elementId)??new Set();
     edgeDomains.add(p.domain);paths.set(q.elementId,edgeDomains);
     return false;
   });
   label(flunk?'unknown':external?'external-connected':'connected',flunk?'peer-not-reciprocal':'native-readback');
 }
 for(const key of [...boundary.keys(),...unwired.keys()])if(!ports.has(key))unknown.push({port:key,reason:'declared-end-not-observed'});
 if(!Array.isArray(expectedPairs)||expectedPairs.length>400)throw Error('Invalid expected-pair list.');
 for(const pair of expectedPairs){
   if(!validPort(pair?.a)||!validPort(pair?.b)||!scope.has(pair.a.elementId)||!scope.has(pair.b.elementId))throw Error('Expected pairs must identify two physical ports in scope.');
   const a=ports.get(portKey(pair.a.elementId,pair.a.connectorId)),b=ports.get(portKey(pair.b.elementId,pair.b.connectorId));
   const has=(p,q)=>p?.connected===true&&p.peerReferencesSupported===true&&q&&Array.isArray(p.peers)&&p.peers.some(r=>r.elementId===q.elementId&&r.connectorId===q.connectorId);
   expectations.push({a:pair.a,b:pair.b,verified:!!(has(a,b)&&has(b,a)&&a.domain===b.domain)});
 }
 const components=[], remainder=new Set(scope);
 for(const start of scope){
  if(!remainder.delete(start))continue;
  const group=[start];
  for(let i=0;i<group.length;i++)for(const next of adjacency.get(group[i]))if(remainder.delete(next))group.push(next);
  components.push(group);
 }
 if(!Array.isArray(requiredReachability)||requiredReachability.length>400)throw Error('Invalid reachability list.');
 const reachability=requiredReachability.map(({fromElementId,toElementId})=>{
   if(fromElementId===toElementId||![fromElementId,toElementId].every(id=>scope.has(id)))throw Error('Reachability needs two distinct scoped element IDs.');
   const queue=[], visited=new Map();
   for(const [e,domains]of pathEdges.get(fromElementId))for(const domain of domains)queue.push([e,domain]);
   let verified=false;
   // Do not bridge domains or infer internal continuity through arbitrary equipment.
   for(let i=0;i<queue.length;i++){
     const [e,domain]=queue[i], domains=visited.get(e)??new Set();
     if(domains.has(domain))continue;
     domains.add(domain);visited.set(e,domains);
     if(e===toElementId){verified=true;break;}
     const meta=seen.get(e);
     if(!meta||!transitCurves.has(meta.className)&&!transitFittings.has(meta.categoryId))continue;
     for(const [n,types]of pathEdges.get(e))if(types.has(domain)&&!visited.get(n)?.has(domain))queue.push([n,domain]);
   }
   return {fromElementId,toElementId,verified};
 });
 const counts={};
 for(const p of classify)counts[p.classification]=(counts[p.classification]??0)+1;
 const passed=unknown.length===0&&!counts.unknown&&!counts['internal-open']&&expectations.every(x=>x.verified)&&reachability.every(x=>x.verified);
 return {passed,coverage:'explicit-inventory-only',reachabilityPolicy:'reciprocal-same-domain-edges-through-native-curves-and-fittings',counts,classify,unknown,expectedPairs:expectations,reachability,components};
}

const safeId=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const endpoint=z.object({elementId:safeId,connectorId:z.number().int().min(0).max(2147483647)}).strict();
const coordinate=z.number().finite().min(-10000000).max(10000000);
const declared=endpoint.extend({point:z.object({xMm:coordinate,yMm:coordinate,zMm:coordinate}).strict()});
export const mepScopeConnectivitySchema={
 documentIdentity:z.string().min(1).max(200),
 expectedRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
 expectedElementIds:z.array(safeId).min(1).max(400),
 declaredBoundary:z.array(declared).max(400).optional(),
 declaredUnwired:z.array(declared).max(400).optional(),
 expectedPairs:z.array(z.object({a:endpoint,b:endpoint}).strict()).max(400).optional(),
 requiredReachability:z.array(z.object({fromElementId:safeId,toElementId:safeId}).strict()).max(400).optional()
};
export async function readScopedMepConnections(args,call,signal){
 const parsed=z.object(mepScopeConnectivitySchema).strict().parse(args);
 const {documentIdentity,expectedRevision,expectedElementIds}=parsed;
 if(new Set(expectedElementIds).size!==expectedElementIds.length)throw Error('Expected element IDs must be distinct.');
 const items=[];
 for(let offset=0;offset<expectedElementIds.length;offset+=20){
  signal?.throwIfAborted();
  const elementIds=expectedElementIds.slice(offset,offset+20);
  const result=await call('revit.inspect',{documentIdentity,expectedRevision,elementIds},signal);
  if(!Array.isArray(result?.items)||result.items.length>elementIds.length||
      result.items.some(i=>!elementIds.includes(i?.summary?.id)))throw Error('Unexpected response for pinned native MEP inventory.');
  items.push(...result.items);
 }
 return {documentIdentity,expectedRevision,...auditScopedMepConnections(items,parsed)};
}

