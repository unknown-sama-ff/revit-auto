export const crossingGapFeature='mep-crossing-gap-v1';

const categories={
  OST_PipeCurves:'pipe',OST_DuctCurves:'duct',OST_CableTray:'tray'
};
const precision=0.1;
const minStock=(domain,angle)=>domain==='DomainCableTrayConduit'?(angle===45?800:600):150;
const xyz=p=>[p.x,p.y,p.z];
const sub=(x,y)=>x.map((v,i)=>v-y[i]);
const scale=(x,a)=>x.map(v=>v*a);
const dot=(x,y)=>x.reduce((s,v,i)=>s+v*y[i],0);
const bounds=b=>[b?.minMm,b?.maxMm].every(p=>Array.isArray(p)&&p.length===3&&p.every(Number.isFinite))&&
  b.minMm.every((v,i)=>v<=b.maxMm[i]);

// Produces bounded candidates for native validation, not collision, connection or headroom approval.
export function crossingAlternatives(pair,{clearanceMm=2200, clearanceBelowMm, paddingMm=25, yieldStock}={}){
  if(pair?.reason!=='unique_exact'||!Array.isArray(pair.blockers)||!Array.isArray(pair.unknown)||pair.unknown.length||
     !Number.isFinite(clearanceMm)||clearanceMm<2200||!Number.isFinite(paddingMm)||paddingMm<0||paddingMm>100)
    return {candidates:[],hold:'unverified_corridor_or_pair'};
  const {a,b,blockers}=pair;
  if(!a||!b||![...xyz(a),...xyz(b),a.w,a.h,b.w,b.h].every(Number.isFinite)||
     Math.min(a.w,a.h,b.w,b.h)<=0||!Number.isFinite(pair.gapMm)||pair.gapMm<=1||
     Math.abs(a.z-b.z)>precision||!blockers.every(bounds))
    return {candidates:[],hold:'geometry_not_executable'};
  const axis=scale(sub(xyz(b),xyz(a)),1/pair.gapMm);
  const stations=(blockers,start,dir)=>{
    const v=blockers.flatMap(bl=>[bl.minMm[0],bl.maxMm[0]].flatMap(x=>[bl.minMm[1],bl.maxMm[1]].map(y=>dot(sub([x,y,start[2]],start),dir))));
    return [Math.min(...v),Math.max(...v)];
  };
  if(!blockers.length)return {candidates:[{strategy:'straight'}]};
  const zmin=Math.min(...blockers.map(o=>o.minMm[2])),zmax=Math.max(...blockers.map(o=>o.maxMm[2]));
  const [s,t]=stations(blockers,xyz(a),axis);
  const candidates=[];
  const downOK=dz=>typeof clearanceBelowMm==='number'&&Number.isFinite(clearanceBelowMm)&&clearanceBelowMm+dz>=clearanceMm;
  const offsets=(start,end,shifts,domain,stockLength,acceptDown)=>{
    for(const offsetZMm of shifts){
      if(!Number.isFinite(offsetZMm)||Math.abs(offsetZMm)<1||Math.abs(offsetZMm)>300||offsetZMm<0&&!acceptDown(offsetZMm))continue;
      for(const angleDegrees of [45,90]){
        const spare=minStock(domain,angleDegrees),advance=angleDegrees===45?Math.abs(offsetZMm):0;
        const startDistMm=Math.floor(start-paddingMm-advance),endDistMm=Math.ceil(end+paddingMm+advance);
        if(startDistMm>=spare&&endDistMm<=stockLength-spare&&endDistMm-startDistMm-2*advance>=spare)
          candidates.push({strategy:'offset',startDistMm,endDistMm,offsetZMm,angleDegrees});
      }
    }
  };
  if(a.domain==='DomainHvac'&&a.shape==='Rectangular'){
    if(blockers.length===1&&!blockers[0].linkInstanceId&&['pipe','tray'].includes(categories[blockers[0].category])&&yieldStock?.elementId===blockers[0].elementId){
      const y=yieldStock;
      if([y.startMm,y.endMm].every(p=>Array.isArray(p)&&p.length===3&&p.every(Number.isFinite))&&
         Number.isFinite(y.heightMm)&&y.heightMm>0&&Math.abs(y.startMm[2]-y.endMm[2])<=precision){
        const len=Math.hypot(...sub(y.endMm,y.startMm)); const dir=scale(sub(y.endMm,y.startMm),1/len);
        const halfW=a.w/2;
        const envelope={minMm:[Math.min(a.x,b.x)-Math.abs(axis[1])*halfW,Math.min(a.y,b.y)-Math.abs(axis[0])*halfW,a.z-a.h/2],
          maxMm:[Math.max(a.x,b.x)+Math.abs(axis[1])*halfW,Math.max(a.y,b.y)+Math.abs(axis[0])*halfW,a.z+a.h/2]};
        const [on,off]=stations([envelope],y.startMm,dir);
        offsets(on,off,[Math.ceil(a.z+a.h/2+paddingMm-(y.startMm[2]-y.heightMm/2)),
          Math.floor(a.z-a.h/2-paddingMm-(y.startMm[2]+y.heightMm/2))],y.domain,len,
          dz=>Number.isFinite(y.clearanceBelowMm)&&y.clearanceBelowMm+dz>=clearanceMm);
        for(const o of candidates){const {strategy,...rest}=o;Object.assign(o,{strategy:'yield',yieldRun:{operationType:'split_and_offset_mep_run',
          elementId:y.elementId,minClearanceMm:clearanceMm,...rest}});for(const k of Object.keys(rest))delete o[k];}
      }
    }
    const heightMm=Math.floor(zmin-paddingMm-(a.z-a.h/2));
    if(heightMm>=20&&heightMm<a.h-precision){
      const widthMm=Math.ceil(a.w*a.h/heightMm),transitionLengthMm=Math.ceil(Math.max(100,(widthMm-a.w)*1.5));
      if(widthMm<=5000&&transitionLengthMm<=5000&&s>=transitionLengthMm+paddingMm&&pair.gapMm-t>=transitionLengthMm+paddingMm)
        candidates.push({strategy:'reduce',widthMm,heightMm,transitionLengthMm});
    }
  }else if(['DomainPiping','DomainCableTrayConduit'].includes(a.domain))
    offsets(s,t,[Math.ceil(zmax+paddingMm-(a.z-a.h/2)),Math.floor(zmin-paddingMm-(a.z+a.h/2))],a.domain,pair.gapMm,downOK);

  return {candidates,...(candidates.length?{}:{hold:'stock_or_clearance_not_proven'}),evidence:{directBottomMm:a.z-a.h/2,directTopMm:a.z+a.h/2,obstacleBottomMm:zmin,obstacleTopMm:zmax,obstacleStartMm:s,obstacleEndMm:t}};
}

// Suggest additional topology for review, never infer a connection from an occlusion, nor emit write operations.
export function crossingTopologyReview(ports,runs=[],{maxReachMm=6000,maxLateralMm=500,minStockMm=150}={}){
  if(!Array.isArray(ports)||ports.length>512||!Array.isArray(runs)||runs.length>512||
     !Number.isFinite(maxReachMm)||maxReachMm<150||maxReachMm>30000||
     !Number.isFinite(maxLateralMm)||maxLateralMm<0||maxLateralMm>500||
     !Number.isFinite(minStockMm)||minStockMm<50||minStockMm>800)throw new Error('invalid_topology_review_scope');
  const pos=p=>[p.x,p.y,p.z],dir=p=>[p.dx,p.dy,p.dz],norm=a=>Math.hypot(...a);
  const add=(a,b)=>a.map((v,i)=>v+b[i]);
  const valid=p=>p?.open!==false&&Number.isSafeInteger(p?.owner)&&p.owner>0&&Number.isSafeInteger(p.id)&&p.id>=0&&
    typeof p.system==='string'&&p.system.trim()&&typeof p.domain==='string'&&['Round','Rectangular'].includes(p.shape)&&
    [...pos(p),...dir(p),p.w,p.h].every(Number.isFinite)&&Math.min(p.w,p.h)>0&&Math.abs(norm(dir(p))-1)<1e-6;
  const scope=ports.filter(valid),key=p=>p.owner+':'+p.id;
  if(new Set(scope.map(key)).size!==scope.length)throw new Error('duplicate_port');
  const compatible=(a,b)=>a.system===b.system&&a.domain===b.domain;
  const profile=(a,b)=>a.shape===b.shape&&Math.max(Math.abs(a.w-b.w),Math.abs(a.h-b.h))<=0.1;
  const out=[];
  const hold=(type,a,other,waypoints,details={})=>out.push({type,portKey:key(a),...other,waypoints,action:'review_only',
    requiredEvidence:['original_drawing_topology','native_full_envelope_scan','native_fitting_takeout','native_headroom'],...details});
  for(let i=0;i<scope.length;i++){
    const a=scope[i],v=dir(a),p=pos(a),stock=Math.max(minStockMm,a.domain==='DomainCableTrayConduit'?600:0);
    for(const b of scope.slice(i+1)){
      if(!compatible(a,b)||a.owner===b.owner)continue;
      const q=pos(b),w=dir(b),pq=sub(q,p),d=dot(v,w),s=dot(pq,v),t=dot(pq,w);
      if(norm(pq)>maxReachMm)continue;
      if(Math.abs(d)<0.01746){
        const pa=(s-d*t)/(1-d*d),pb=(d*s-t)/(1-d*d);
        const c=add(p,scale(v,pa)),e=add(q,scale(w,pb));
        if(pa>=stock&&pb>=stock&&norm(sub(c,e))<=0.1)
          hold('L',a,{otherPortKey:key(b)},[p,c,q],{requiresTransition:!profile(a,b)});
      }
      if(d< -0.99999&&s>=2*stock){
        const side=sub(pq,scale(v,s)),offset=norm(side);
        if(offset>0.1&&offset<=maxLateralMm)
          hold('eccentric',a,{otherPortKey:key(b)},[p,q],{offsetMm:offset,requiresTransition:!profile(a,b),centerlineOnly:true});
      }
    }
    for(const r of runs){
      if(!r||!Number.isSafeInteger(r.owner)||r.owner<=0||r.owner===a.owner||!compatible(a,r)||
         ![r.startMm,r.endMm].every(x=>Array.isArray(x)&&x.length===3&&x.every(Number.isFinite)))continue;
      const delta=sub(r.endMm,r.startMm),len=norm(delta);
      if(len<2*stock)continue;
      const u=scale(delta,1/len),d=dot(v,u);
      if(Math.abs(d)>=0.01746)continue;
      const rel=sub(r.startMm,p),s=dot(rel,v),t=dot(rel,u),pa=(s-d*t)/(1-d*d),pr=(d*s-t)/(1-d*d);
      const c=add(p,scale(v,pa)),k=add(r.startMm,scale(u,pr));
      if(pa>=stock&&pa<=maxReachMm&&pr>=stock&&pr<=len-stock&&norm(sub(c,k))<=0.1)
        hold('T',a,{targetRunId:r.owner},[p,k],{targetStationMm:pr,requiresTransition:!profile(a,r)});
    }
  }
  const counts=new Map();
  for(const row of out)for(const k of [row.portKey,row.otherPortKey].filter(Boolean))counts.set(k,1+(counts.get(k)??0));
  return out.map(row=>({...row,ambiguous:[row.portKey,row.otherPortKey].filter(Boolean).some(k=>counts.get(k)>1)}));
}
// Adapter for the native revision-pinned revit.inspect survey. The optional run
// IDs must come from an independently reviewed live scope, not from a guessed network.
export async function readCrossingTopologyReview(call,pin,{portKeys,runIds=[]}){
  if(typeof call!=='function'||!pin?.documentIdentity||!Number.isSafeInteger(pin.expectedRevision)||
     !Array.isArray(portKeys)||portKeys.length>512||!Array.isArray(runIds)||runIds.length>512||
     !runIds.every(x=>Number.isSafeInteger(x)&&x>0))throw new Error('invalid_native_review_scope');
  const survey=await call('revit.inspect',{...pin,mepCrossingScan:{portKeys}});
  if(survey.documentIdentity!==pin.documentIdentity||survey.revision!==pin.expectedRevision||survey.readOnly!==true)
    throw new Error('native_survey_revision_mismatch');
  const candidateIds=[...new Set([...runIds,...survey.ports.map(p=>p.owner)])];
  const runs=[],missingRunIds=[];const p3=x=>[x?.xMm,x?.yMm,x?.zMm];
  const provenance=new Map(survey.ports.filter(p=>p.system).map(p=>[p.owner,p]));

  const byId=new Map();
  let inspectBatchSize=85;
  for(let i=0;i<candidateIds.length;){
    const ids=candidateIds.slice(i,i+inspectBatchSize);
    let rr;
    try{
      rr=await call('revit.inspect',{...pin,elementIds:ids,compactMepRead:true});
    }catch(err){
      if(inspectBatchSize>40&&ids.length>40&&(err?.code==='response_too_large'||err?.code==='bridge_response_too_large')){
        inspectBatchSize=40;
        continue;
      }
      throw err;
    }
    if((rr?.documentIdentity!==undefined&&rr.documentIdentity!==pin.documentIdentity)||
       (rr?.documentRevision!==undefined&&rr.documentRevision!==pin.expectedRevision)||
       (rr?.revision!==undefined&&rr.revision!==pin.expectedRevision)||
       (rr?.readOnly!==undefined&&rr.readOnly!==true))
      throw new Error('native_survey_revision_mismatch');
    if(!Array.isArray(rr?.items))throw new Error('invalid_native_inspect_response');
    for(const x of rr.items)if(x?.summary?.id!==undefined)byId.set(x.summary.id,x.summary.location);
    i+=ids.length;
  }
  const unresolved=candidateIds.filter(id=>byId.get(id)?.curveType==='Line'&&!provenance.has(id));
  for(let i=0;i<unresolved.length;i+=80){
    const v=await call('revit.inspect',{...pin,mepCrossingScan:{runIds:unresolved.slice(i,i+80),portKeys:[]}});
    if(v?.documentIdentity!==pin.documentIdentity||v?.revision!==pin.expectedRevision||v?.readOnly!==true)
      throw new Error('native_survey_revision_mismatch');
    for(const row of v.runs??[])provenance.set(row.owner,row);
  }
  for(const id of candidateIds){
    const location=byId.get(id);
    if(location?.curveType!=='Line'){missingRunIds.push(id);continue;}
    const target=provenance.get(id);
    if(!target?.system){missingRunIds.push(id);continue;}
    runs.push({...target,owner:id,startMm:p3(location.start),endMm:p3(location.end)});
  }
  const after=(await call('revit.context.get')).document;
  if(after?.identity!==pin.documentIdentity||after.revision!==pin.expectedRevision)throw new Error('native_survey_revision_mismatch');
  return {survey,runs,missingRunIds,topology:crossingTopologyReview(survey.ports,runs)};
}

