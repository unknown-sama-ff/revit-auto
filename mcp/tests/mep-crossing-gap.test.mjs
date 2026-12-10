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
