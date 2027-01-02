import test from 'node:test';
import assert from 'node:assert/strict';
import {crossingAlternatives,crossingGapFeature,crossingTopologyReview,readCrossingTopologyReview} from '../mep-crossing-gap.mjs';
import {validateOperations} from '../workflows.mjs';
import {native036Features} from '../native-036-input.mjs';
const duct={x:0,y:0,z:2700,w:1000,h:400,domain:'DomainHvac',shape:'Rectangular'};
const pair=(a=duct,blockers=[])=>({a,b:{...a,x:5000},gapMm:5000,reason:'unique_exact',blockers,unknown:[]});
const obstacle={elementId:10,category:'OST_StructuralFraming',linkInstanceId:19,minMm:[2300,-500,2825],maxMm:[2600,500,3000]};
test('direct corridor only gives a route proposal; native unknown suppresses it',()=>{
 assert.deepEqual(crossingAlternatives(pair()).candidates,[{strategy:'straight'}]);
 assert.equal(crossingAlternatives({...pair(),unknown:['opaque structure']}).candidates.length,0);
});
test('duct reduction preserves bottom and gross area and leaves independent transition stock',()=>{
 const r=crossingAlternatives(pair(duct,[obstacle])).candidates[0];
 assert.equal(r.strategy,'reduce');assert.equal(r.heightMm,300);assert.ok(r.widthMm*r.heightMm>=400000);
});
test('pressure pipe crosses up if bounded and only offers down with measured headroom',()=>{
 const p=pair({...duct,h:100,w:100,shape:'Round',domain:'DomainPiping'},[{...obstacle,minMm:[2300,-500,2650],maxMm:[2600,500,2730]}]);
 assert.ok(crossingAlternatives(p).candidates.every(x=>x.offsetZMm>0));
 assert.ok(crossingAlternatives(p,{clearanceBelowMm:2500}).candidates.some(x=>x.offsetZMm<0));
});
test('a main duct first offers the single smaller yielding line and separate verification',()=>{
 const p=pair(duct,[{...obstacle,elementId:10,linkInstanceId:null,category:'OST_CableTray',minMm:[2400,-1000,2860],maxMm:[2500,1000,2940]}]);
 const yieldStock={elementId:10,heightMm:80,startMm:[2450,-2600,2900],endMm:[2450,2700,2900],domain:'DomainCableTrayConduit'};
 const c=crossingAlternatives(p,{yieldStock}).candidates[0];
 assert.equal(c.strategy,'yield');assert.equal(c.yieldRun.elementId,10);
});
test('registered operation is feature-gated and rejects unsafe offsets, unknown fields and missing topology refs',()=>{
 const op={operationType:'bridge_mep_crossing_gap',strategy:'straight',firstElementId:1,firstConnectorId:0,secondElementId:2,secondConnectorId:1,minClearanceMm:2200,reviewedRouteRef:'Synthetic linked run reference'};
 assert.doesNotThrow(()=>validateOperations([op]));assert.deepEqual(native036Features([op]),[crossingGapFeature]);
 for(const bad of [{...op,secondElementId:1},{...op,reviewedRouteRef:''},{...op,extra:1},{...op,minClearanceMm:2199},{...op,strategy:'offset',offsetZMm:301,startDistMm:1,endDistMm:2000,angleDegrees:45}])
   assert.throws(()=>validateOperations([bad]),/bridge_mep_crossing_gap/);
});


test('orthogonal L, interior T and parallel eccentric are review-only hypotheses',()=>{
  const p={...duct,owner:1,id:0,system:'duct:A',dx:1,dy:0,dz:0};
  const l={...p,owner:2,x:1500,y:-700,dx:0,dy:1};
  const e={...p,owner:3,x:2000,y:275,dx:-1};
  const r={...p,owner:4,startMm:[3000,-1000,p.z],endMm:[3000,1000,p.z]};
  const found=crossingTopologyReview([p,l,e],[r]).filter(x=>x.portKey==='1:0');
  assert.deepEqual(found.map(x=>x.type),['L','eccentric','T']);
  assert(found.every(x=>x.action==='review_only'&&x.ambiguous&&x.requiredEvidence.includes('native_full_envelope_scan')));
  assert.equal(found[2].targetStationMm,1000);
});
test('topology rejects cross system, backwards rays, skew and branch at run end',()=>{
  const p={...duct,owner:1,id:0,system:'duct:A',dx:1,dy:0,dz:0};
  const l={...p,owner:2,x:1500,y:-700,dx:0,dy:1};
  const r={...p,owner:4,startMm:[3000,0,p.z],endMm:[3000,1000,p.z]};
  assert.deepEqual(crossingTopologyReview([p,{...l,system:'duct:B'},{...l,owner:3,dy:-1},{...l,owner:5,z:l.z+2}],[r]),[]);
});

test('native adapter pins read scope and reports connected-run metadata without writes',async()=>{
  const a={...duct,owner:1,id:0,system:'duct:A',dx:1,dy:0,dz:0};
  const pin={documentIdentity:'doc',expectedRevision:5};
  const loc=(start,end)=>({curveType:'Line',start:{xMm:start[0],yMm:start[1],zMm:start[2]},end:{xMm:end[0],yMm:end[1],zMm:end[2]}});
  const call=async (method,args)=>{
    if(method==='revit.context.get')return {document:{identity:'doc',revision:5}};
    assert.equal(method,'revit.inspect');
    assert.equal(args.expectedRevision,5);
    const base={documentIdentity:'doc',revision:5,readOnly:true};
    if(args.mepCrossingScan?.runIds)return {...base,runs:[{...a,owner:2}]};
    if(args.mepCrossingScan)return {...base,ports:[a]};
    return {items:[{summary:{id:1,location:loc([-1000,0,a.z],[0,0,a.z])}},{summary:{id:2,location:loc([3000,-1000,a.z],[3000,1000,a.z])}}]};
  };
  const result=await readCrossingTopologyReview(call,pin,{portKeys:['1:0'],runIds:[2]});
  assert(result.topology.some(t=>t.type==='T'&&t.targetRunId===2));
  await assert.rejects(readCrossingTopologyReview(async()=>({revision:4}),pin,{portKeys:['1:0']}),/revision_mismatch/);
});

test('readCrossingTopologyReview batches compactMepRead at 85 and unresolved Line scans at 80 preserving order',async()=>{
  const pin={documentIdentity:'doc',expectedRevision:9};
  const loc=(y,curveType='Line')=>({curveType,start:{xMm:0,yMm:y,zMm:duct.z},end:{xMm:4000,yMm:y,zMm:duct.z}});
  const portOwners=Array.from({length:75},(_,i)=>1001+i);
  const unresolvedIds=Array.from({length:95},(_,i)=>2001+i);
  // Interleave unresolved runIds and portOwners in runIds so candidateIds order mixes both
  const runIds=[];
  for(let i=0;i<95;i++){
    runIds.push(unresolvedIds[i]);
    if(i<portOwners.length)runIds.push(portOwners[i]);
  }
  const ports=portOwners.map((owner,i)=>({...duct,owner,id:0,system:'duct:A',x:0,y:i*1000,dx:1,dy:0,dz:0}));
  const portKeys=portOwners.map(owner=>`${owner}:0`);
  const calls=[];
  const call=async (method,args)=>{
    calls.push({method,args});
    if(method==='revit.context.get')return {document:{identity:'doc',revision:9}};
    assert.equal(method,'revit.inspect');
    const base={documentIdentity:'doc',revision:9,readOnly:true};
    if(args.mepCrossingScan?.runIds){
      assert.deepEqual(args.mepCrossingScan.portKeys,[]);
      return {...base,runs:args.mepCrossingScan.runIds.map(owner=>({...duct,owner,id:0,system:'duct:A',dx:1,dy:0,dz:0}))};
    }
    if(args.mepCrossingScan){
      assert.equal(args.mepCrossingScan.runIds,undefined);
      return {...base,ports};
    }
    assert.equal(args.compactMepRead,true);
    return {items:args.elementIds.map(id=>({summary:{id,location:loc(id*10)}}))};
  };
  const result=await readCrossingTopologyReview(call,pin,{portKeys,runIds});
  const pass1Calls=calls.filter(c=>c.method==='revit.inspect'&&Array.isArray(c.args.elementIds));
  const pass2Calls=calls.filter(c=>c.method==='revit.inspect'&&Array.isArray(c.args.mepCrossingScan?.runIds));
  assert.deepEqual(pass1Calls.map(c=>c.args.elementIds.length),[85,85]);
  assert.ok(pass1Calls.every(c=>c.args.compactMepRead===true));
  assert.deepEqual(pass2Calls.map(c=>c.args.mepCrossingScan.runIds.length),[80,15]);
  assert.deepEqual(pass2Calls.flatMap(c=>c.args.mepCrossingScan.runIds),unresolvedIds);
  assert.deepEqual(result.runs.map(r=>r.owner),runIds);
  assert.deepEqual(result.missingRunIds,[]);
  assert.equal(calls.at(-1).method,'revit.context.get');
});

test('readCrossingTopologyReview skips non-Line and missing runIds in Pass 2 and preserves missingRunIds order',async()=>{
  const pin={documentIdentity:'doc',expectedRevision:3};
  const loc=(y,curveType='Line')=>({curveType,start:{xMm:0,yMm:y,zMm:duct.z},end:{xMm:4000,yMm:y,zMm:duct.z}});
  const ports=[
    {...duct,owner:10,id:0,system:'duct:A',x:0,y:0,dx:1,dy:0,dz:0},
    {...duct,owner:11,id:0,system:'duct:A',x:0,y:1000,dx:1,dy:0,dz:0}
  ];
  const locMap=new Map([
    [1,loc(100,'Arc')],     // unresolved Arc -> skip Pass 2, missingRunIds
    [2,loc(200,'Line')],    // unresolved Line with system -> Pass 2 -> runs
    // 3 is missing ({id:3,exists:false}) -> skip Pass 2, missingRunIds
    [4,loc(400,'Line')],    // unresolved Line without system in Pass 2 -> Pass 2 -> missingRunIds
    [10,loc(1000,'Arc')],   // port-owned Arc -> skip Pass 2, missingRunIds
    [11,loc(1100,'Line')]   // port-owned Line -> skip Pass 2 -> runs
  ]);
  const pass2Seen=[];
  const call=async (method,args)=>{
    if(method==='revit.context.get')return {document:{identity:'doc',revision:3}};
    const base={documentIdentity:'doc',revision:3,readOnly:true};
    if(args.mepCrossingScan?.runIds){
      pass2Seen.push(...args.mepCrossingScan.runIds);
      return {...base,runs:[{...duct,owner:2,id:0,system:'duct:A',dx:1,dy:0,dz:0},{...duct,owner:4,id:0,system:'',dx:1,dy:0,dz:0}]};
    }
    if(args.mepCrossingScan)return {...base,ports};
    assert.equal(args.compactMepRead,true);
    return {items:args.elementIds.map(id=>locMap.has(id)?{summary:{id,location:locMap.get(id)}}:{id,exists:false})};
  };
  const result=await readCrossingTopologyReview(call,pin,{portKeys:['10:0','11:0'],runIds:[1,2,3,4,10]});
  assert.deepEqual(pass2Seen,[2,4]);
  assert.deepEqual(result.runs.map(r=>r.owner),[2,11]);
  assert.deepEqual(result.missingRunIds,[1,3,4,10]);

  // When all unresolved elements are non-Line or missing, Pass 2 is skipped completely
  let pass2Count=0;
  const callNoPass2=async (method,args)=>{
    if(method==='revit.context.get')return {document:{identity:'doc',revision:3}};
    const base={documentIdentity:'doc',revision:3,readOnly:true};
    if(args.mepCrossingScan?.runIds){pass2Count++;return {...base,runs:[]};}
    if(args.mepCrossingScan)return {...base,ports:[ports[1]]};
    return {items:args.elementIds.map(id=>id===11?{summary:{id,location:loc(1100,'Line')}}:id===1?{summary:{id,location:loc(100,'Arc')}}:{id,exists:false})};
  };
  const r2=await readCrossingTopologyReview(callNoPass2,pin,{portKeys:['11:0'],runIds:[1,3]});
  assert.equal(pass2Count,0);
  assert.deepEqual(r2.runs.map(r=>r.owner),[11]);
  assert.deepEqual(r2.missingRunIds,[1,3]);
});

test('readCrossingTopologyReview falls back from 85 to 40 with compactMepRead on wire-size errors without re-reading prior slices',async()=>{
  const pin={documentIdentity:'doc',expectedRevision:6};
  const loc=y=>({curveType:'Line',start:{xMm:0,yMm:y,zMm:duct.z},end:{xMm:4000,yMm:y,zMm:duct.z}});
  const allIds=Array.from({length:180},(_,i)=>5001+i);
  const ports=allIds.map((owner,i)=>({...duct,owner,id:0,system:'duct:A',x:0,y:i*1000,dx:1,dy:0,dz:0}));
  const portKeys=allIds.map(owner=>`${owner}:0`);

  for(const code of ['response_too_large','bridge_response_too_large']){
    const pass1Log=[];
    let failedSecondSlice=false;
    const call=async (method,args)=>{
      if(method==='revit.context.get')return {document:{identity:'doc',revision:6}};
      const base={documentIdentity:'doc',revision:6,readOnly:true};
      if(args.mepCrossingScan)return {...base,ports};
      pass1Log.push({ids:[...args.elementIds],compactMepRead:args.compactMepRead});
      if(!failedSecondSlice&&args.elementIds[0]===allIds[85]&&args.elementIds.length===85){
        failedSecondSlice=true;
        throw Object.assign(new Error('wire response exceeded budget'),{code});
      }
      return {items:args.elementIds.map(id=>({summary:{id,location:loc(id*10)}}))};
    };
    const result=await readCrossingTopologyReview(call,pin,{portKeys});
    assert.deepEqual(pass1Log.map(x=>x.ids.length),[85,85,40,40,15]);
    assert.ok(pass1Log.every(x=>x.compactMepRead===true),`compactMepRead must remain true on ${code} fallback`);
    // First 85 elements must never be re-read after succeeding
    const firstBatchSet=new Set(allIds.slice(0,85));
    for(const entry of pass1Log.slice(1)){
      assert.ok(entry.ids.every(id=>!firstBatchSet.has(id)),`prior slice re-read on ${code}`);
    }
    // Every element after offset 85 must appear exactly once across succeeded fallback calls
    assert.deepEqual(pass1Log.slice(2).flatMap(x=>x.ids),allIds.slice(85));
    assert.deepEqual(result.runs.map(r=>r.owner),allIds);
    assert.deepEqual(result.missingRunIds,[]);
  }

  // Non-size errors must be rethrown immediately without retry
  let nonSizeCalls=0;
  await assert.rejects(readCrossingTopologyReview(async (method,args)=>{
    if(method==='revit.inspect'&&args.mepCrossingScan)return {documentIdentity:'doc',revision:6,readOnly:true,ports};
    nonSizeCalls++;
    throw Object.assign(new Error('bridge timed out'),{code:'bridge_timeout'});
  },pin,{portKeys}),err=>err.code==='bridge_timeout');
  assert.equal(nonSizeCalls,1);

  // Persistent wire-size error at fallback batch size 40 must rethrow instead of looping
  let persistentCalls=0;
  await assert.rejects(readCrossingTopologyReview(async (method,args)=>{
    if(method==='revit.inspect'&&args.mepCrossingScan)return {documentIdentity:'doc',revision:6,readOnly:true,ports};
    persistentCalls++;
    throw Object.assign(new Error('still too large'),{code:'response_too_large'});
  },pin,{portKeys}),err=>err.code==='response_too_large');
  assert.equal(persistentCalls,2);
});

test('readCrossingTopologyReview fails closed on malformed Pass 1 items and Pass 1/Pass 2 pin mismatches',async()=>{
  const pin={documentIdentity:'doc',expectedRevision:5};
  const a={...duct,owner:1,id:0,system:'duct:A',dx:1,dy:0,dz:0};
  const loc={curveType:'Line',start:{xMm:0,yMm:0,zMm:a.z},end:{xMm:4000,yMm:0,zMm:a.z}};
  const base={documentIdentity:'doc',revision:5,readOnly:true};

  // Pass 1 malformed non-array items must fail closed
  for(const badResp of [null,{},{items:null},{items:'not-an-array'}]){
    await assert.rejects(readCrossingTopologyReview(async (method,args)=>{
      if(args?.mepCrossingScan)return {...base,ports:[a]};
      return badResp;
    },pin,{portKeys:['1:0']}),/invalid_native_inspect_response/);
  }

  // Pass 1 optional pin fields matching must succeed
  const okRes=await readCrossingTopologyReview(async (method,args)=>{
    if(method==='revit.context.get')return {document:{identity:'doc',revision:5}};
    if(args.mepCrossingScan)return {...base,ports:[a]};
    return {documentIdentity:'doc',documentRevision:5,revision:5,readOnly:true,items:[{summary:{id:1,location:loc}}]};
  },pin,{portKeys:['1:0']});
  assert.equal(okRes.runs.length,1);

  // Pass 1 optional pin field mismatches must throw native_survey_revision_mismatch
  for(const badPinFields of [
    {documentIdentity:'other-doc'},
    {documentRevision:4},
    {revision:4},
    {readOnly:false}
  ]){
    await assert.rejects(readCrossingTopologyReview(async (method,args)=>{
      if(args?.mepCrossingScan)return {...base,ports:[a]};
      return {...badPinFields,items:[{summary:{id:1,location:loc}}]};
    },pin,{portKeys:['1:0']}),/native_survey_revision_mismatch/);
  }

  // Pass 2 revision / documentIdentity / readOnly mismatches must throw native_survey_revision_mismatch (including on 2nd 80-item batch)
  const manyRunIds=Array.from({length:85},(_,i)=>100+i);
  for(const badPass2 of [
    {documentIdentity:'doc',revision:4,readOnly:true},
    {documentIdentity:'other-doc',revision:5,readOnly:true},
    {documentIdentity:'doc',revision:5,readOnly:false}
  ]){
    let pass2Batch=0;
    await assert.rejects(readCrossingTopologyReview(async (method,args)=>{
      if(method==='revit.context.get')return {document:{identity:'doc',revision:5}};
      if(args.mepCrossingScan?.runIds){
        pass2Batch++;
        if(pass2Batch===1)return {...base,runs:args.mepCrossingScan.runIds.map(owner=>({...a,owner}))};
        return {...badPass2,runs:[]};
      }
      if(args.mepCrossingScan)return {...base,ports:[a]};
      return {items:args.elementIds.map(id=>({summary:{id,location:loc}}))};
    },pin,{portKeys:['1:0'],runIds:manyRunIds}),/native_survey_revision_mismatch/);
    assert.equal(pass2Batch,2);
  }
});
test('wall hydrant branch is feature-gated and enforces exact ports and trim bound',()=>{
  const op={operationType:'connect_wall_hydrant_branch',hydrantId:1,hydrantConnectorId:0,pipeId:2,pipeConnectorId:1,minClearanceMm:2200,trimMm:300};
  assert.deepEqual(native036Features([op]),['wall-hydrant-branch-v1']);
  assert.doesNotThrow(()=>validateOperations([op]));
  for(const bad of [{...op,trimMm:301},{...op,minClearanceMm:2199},{...op,pipeId:1},{...op,openWall:true}])
    assert.throws(()=>validateOperations([bad]));
});
test('nested cabinet branch requires an exact wall replacement and both feature gates',()=>{
 const o={operationType:'create_family_instance',coordinationDeviceKind:'wall',symbolId:11,levelId:12,point:{xMm:1,yMm:2,zMm:3},
    coordinationHost:{linkInstanceId:21,linkedWallId:22},replaceElementId:23,parameters:{'BIP:ALL_MODEL_INSTANCE_COMMENTS':'RevitAuto_Coord_QuickDefault: wall_hydrant'},
    hydrantBranch:{pipeId:30,pipeConnectorId:0,minClearanceMm:2200,trimMm:150}};
 assert.deepEqual(native036Features([o]),['coordination-device-guard-v1','wall-hydrant-branch-v1']);
 assert.doesNotThrow(()=>validateOperations([o]));
 assert.throws(()=>validateOperations([{...o,replaceElementId:undefined}]));
 assert.throws(()=>validateOperations([{...o,hydrantBranch:{...o.hydrantBranch,minClearanceMm:2100}}]));
 assert.throws(()=>validateOperations([{...o,hydrantBranch:{...o.hydrantBranch,hydrantId:24}}]));
 const {trimMm,...plain}=o.hydrantBranch;
 const point={xMm:50,yMm:80,zMm:-2300};
 const sleeve={legIndex:1,symbolId:3,linkInstanceId:4,linkedHostId:5,center:point,thicknessMm:200,registrationId:'PEN-A'};
 const reviewed={...plain,waypoints:[point],wallSleeves:[sleeve]};
 assert.doesNotThrow(()=>validateOperations([{...o,hydrantBranch:reviewed}]));
 for(const b of [{...reviewed,wallSleeves:[sleeve,{...sleeve,registrationId:'PEN-B'}]},
   {...reviewed,wallSleeves:[{...sleeve,legIndex:2}]},{...reviewed,trimMm},{...plain,wallSleeves:[sleeve]}])
   assert.throws(()=>validateOperations([{...o,hydrantBranch:b}]));
});
