const sub=(a,b)=>a.map((v,i)=>v-b[i]);
const dot=(a,b)=>a.reduce((n,v,i)=>n+v*b[i],0);
const norm=a=>Math.hypot(...a);
const valid3=a=>Array.isArray(a)&&a.length===3&&a.every(Number.isFinite);
const text=x=>typeof x==='string'&&x.length<=160&&x.trim()===x&&x.length>0;
const id=x=>Number.isSafeInteger(x)&&x>0;
const key=p=>p.owner+':'+p.id;
const direction=p=>[p.dx,p.dy,p.dz];
const position=p=>[p.x,p.y,p.z];
const alignment=(a,b)=>dot(a,b)>=0.99999;

// A row of open tips is a diagnostic pattern, not proof of a missing header.
export function sprinklerHeaderReview(ports,{cad=[],feeds=[],toleranceMm=10,minSpacingMm=150}={}){
 if(!Array.isArray(ports)||ports.length>512||!Array.isArray(cad)||cad.length>512||!Array.isArray(feeds)||feeds.length>512||
   !Number.isFinite(toleranceMm)||toleranceMm<=0||toleranceMm>50||!Number.isFinite(minSpacingMm)||minSpacingMm<=2*toleranceMm||minSpacingMm>2000)
   throw new Error('invalid_sprinkler_header_scope');
 const wet=ports.filter(p=>p?.open===true&&p.domain==='DomainPiping'&&p.classification==='FireProtectWet'&&
   p.service==='sprinkler'&&p.shape==='Round'&&id(p.owner)&&Number.isSafeInteger(p.id)&&p.id>=0&&text(p.system)&&
   Number.isFinite(p.w)&&p.w>0&&Math.abs(p.h-p.w)<=.1&&valid3(position(p))&&valid3(direction(p))&&
   Math.abs(norm(direction(p))-1)<1e-6&&Math.abs(p.dz)<1e-6);
 if(new Set(wet.map(key)).size!==wet.length)throw new Error('duplicate_sprinkler_branch_tip');
 const same=(a,b)=>a.system===b.system&&Math.abs(a.w-b.w)<=.1&&alignment(direction(a),direction(b));
 const candidates=new Map();
 for(const a of wet){
   const p=position(a),v=direction(a),u=[-v[1],v[0],0];
   const members=wet.filter(b=>same(a,b)&&Math.abs(b.z-a.z)<=toleranceMm&&Math.abs(dot(sub(position(b),p),v))<=toleranceMm)
     .map(b=>({b,s:dot(sub(position(b),p),u)})).sort((x,y)=>x.s-y.s||key(x.b).localeCompare(key(y.b)));
   if(members.length<3||new Set(members.map(x=>x.b.owner)).size!==members.length||
     members.some((m,i)=>i>0&&m.s-members[i-1].s<minSpacingMm))continue;
   // Pairwise tolerance prevents local nearest-neighbor chaining across different branch rows.
   if(Math.max(...members.map(m=>m.b.z))-Math.min(...members.map(m=>m.b.z))>toleranceMm||
      Math.max(...members.map(m=>dot(position(m.b),v)))-Math.min(...members.map(m=>dot(position(m.b),v)))>toleranceMm||
      members.some((m,i)=>members.slice(i+1).some(n=>!same(m.b,n.b))))continue;
   const keys=members.map(x=>key(x.b)), hash=[...keys].sort().join(',');
   if(candidates.has(hash))continue;
   const evidence=[];
   for(const line of cad){
     if(!line||line.continuous!==true||line.system!==a.system||!text(line.ref)||!valid3(line.startMm)||!valid3(line.endMm))continue;
     const delta=sub(line.endMm,line.startMm),len=norm(delta);
     if(len<=minSpacingMm)continue;
     const t=delta.map(x=>x/len);
     if(Math.abs(t[2])>1e-6||Math.abs(dot(u,t))<.99999)continue;
     const toLine=q=>{const d=sub(q,line.startMm),s=dot(d,t);return {s,residual:norm(sub(d,t.map(x=>x*s)))};};
     if(members.some(m=>{const q=toLine(position(m.b));return q.residual>toleranceMm||q.s< -toleranceMm||q.s>len+toleranceMm;}))continue;
     for(const f of feeds){
       if(!f||f.system!==a.system||f.cadRef!==line.ref||!text(f.ref)||!id(f.elementId)||members.some(m=>m.b.owner===f.elementId)||
          !valid3(f.pointMm)||f.documented!==true)continue;
       const q=toLine(f.pointMm);
       if(q.residual<=toleranceMm&&q.s>=-toleranceMm&&q.s<=len+toleranceMm)
         evidence.push({cadRef:line.ref,feedRef:f.ref,feedElementId:f.elementId});
     }
   }
   candidates.set(hash,{system:a.system,diameterMm:a.w,portKeys:keys,stationsMm:members.map(m=>m.s-members[0].s),evidence});
 }
 const rows=[...candidates.values()];
 return rows.map(r=>{
   const ambiguous=rows.some(o=>o!==r&&o.portKeys.some(k=>r.portKeys.includes(k)));
   return {...r,ambiguous,status:!ambiguous&&r.evidence.length===1?'topology_evidence_ready':'review_only',
     requiredNativeChecks:['exact_scope','native_tee_takeout','full_envelope_collision','net_clearance','reciprocal_connections']};
 });
}
