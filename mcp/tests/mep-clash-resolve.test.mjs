import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveMepClashes,clashResolveSchema} from '../mep-clash-resolve.mjs';

const scan={documentIdentity:'demo',expectedRevision:7,targetElementIds:[101],candidateCategories:['OST_Walls']};
const args={scans:[scan],registry:[],runs:[],candidates:[]};
const mm=(xMm,yMm,zMm)=>({xMm,yMm,zMm});
const pair={targetElementId:101,candidateElementId:102,linkInstanceId:103,evidence:'exact-solid-intersection',intersectionVolumeMm3:20,
  elements:{target:{hostAxisMm:{start:mm(0,0,0),end:mm(4000,0,0)}},candidate:{categoryId:-2000011,hostBoundsMm:{min:mm(1500,-100,-100),max:mm(2200,100,100)}}}};
const receipt={documentIdentity:'demo',documentRevision:7,scope:{truncated:false},diagnostics:{complete:true},unknown:[],collisions:[pair]};
test('validates bounded scanner contract, refuses unknown and stale native evidence',async()=>{
  assert.ok(clashResolveSchema.scans.safeParse([scan]).success);
  for(const bad of [{scope:{truncated:true}},{documentRevision:6},{unknown:[{}]}]){
    const result=await resolveMepClashes(args,async(method,params)=>{
      assert.equal(method,'revit.collision.check');assert.deepEqual(params,scan);
      return {...receipt,...bad};
    });
    assert.equal(result.status,'hold');assert.deepEqual(result.operations,[]);
  }
});
test('only a matching linked non-load-bearing wall receipt is exempt',async()=>{
  const registry=[{penetrationId:'demo-1',linkedWallId:102,linkInstanceId:103,hostElementId:101,wallCategory:'OST_Walls',
    nonLoadBearingConfirmed:true,holeCut:false,linkedModelModified:false}];
  const report=await resolveMepClashes({...args,registry},async()=>receipt);
  assert.equal(report.registeredPenetrations.length,1);
  const blocked=await resolveMepClashes({...args,registry},async()=>({...receipt,collisions:[{...pair,elements:{candidate:{categoryId:-2001320}}}]}));
  assert.equal(blocked.registeredPenetrations.length,0);
  assert.equal(blocked.resolutions[0].action,'unresolvable_rfi');
});
test('smaller located branch yields, insufficient floor evidence never proposes a write',async()=>{
 const runs=[{elementId:101,system:'duct',movable:true,topologyComplete:true,isMain:false,areaMm2:1000},
 {elementId:102,system:'duct',movable:true,topologyComplete:true,isMain:true,areaMm2:2000}];
 const op={operationType:'split_and_reduce_duct_run',elementId:101,startDistMm:1000,endDistMm:3000,transitionLengthMm:200,
   minClearanceMm:2200,widthMm:500,heightMm:100};
 const localBend={system:'duct',profile:'rectangular',retainedBottomMm:2199,
   floorEvidence:{documentIdentity:'demo',documentRevision:7,complete:true,maxBareFloorTopMm:0}};
 const assemble=async localBend=>resolveMepClashes({...args,runs,
   candidates:[{operation:op,oldWidthMm:500,oldHeightMm:200,designReviewApproved:true,localBend}]},
   async()=>({...receipt,collisions:[{...pair,linkInstanceId:null}]}));
 const report=await assemble(localBend);
 assert.equal(report.resolutions[0].yieldElementId,101);
 assert.equal(report.resolutions[0].action,'unresolvable_rfi');
 const passed=await assemble({...localBend,retainedBottomMm:2500});
 assert.equal(passed.resolutions[0].action,'bottom_aligned_reduction');
 assert.equal(passed.resolutions[0].reviewPlan.executionMode,'atomic');
 assert.deepEqual(passed.operations,[]);
});

test('added MEP collision categories are opt-in and gated',async()=>{
  const {collisionInputSchema,collisionRequiredFeatures}=await import('../collision-request.mjs');
  const extended={...scan,candidateCategories:['OST_CableTray','OST_DuctTerminal','OST_Sprinklers']};
  assert.equal(collisionInputSchema.safeParse(extended).success,true);
  assert.deepEqual(collisionRequiredFeatures(extended),['collision-explicit-mep-categories-v1']);
  assert.deepEqual(collisionRequiredFeatures(scan),[]);
  assert.equal(collisionInputSchema.safeParse({...scan,candidateCategories:['OST_CableTray','OST_CableTray']}).success,false);
});

test('short bridge-tray takeout yields RFI, not an executable plan',async()=>{
 const runs=[{elementId:101,system:'tray',movable:true,topologyComplete:true,isMain:false,areaMm2:1000}];
 const operation={operationType:'split_and_offset_mep_run',elementId:101,minClearanceMm:2200,startDistMm:1000,endDistMm:3000,angleDegrees:90,offsetZMm:200};
 const xyz=zMm=>({xMm:0,yMm:0,zMm});
 const localBend={system:'tray',startMm:xyz(3000),endMm:xyz(3200),angleDegrees:90,envelopeBelowAxisMm:100,
  availableSetbackBeforeMm:599,availableSetbackAfterMm:800,measuredBendTakeoutMm:200,
  floorEvidence:{documentIdentity:'demo',documentRevision:7,complete:true,maxBareFloorTopMm:500}};
 const r=await resolveMepClashes({...args,runs,candidates:[{operation,localBend}]},async()=>receipt);
 assert.equal(r.resolutions[0].reason,'insufficient_vertical_setback');
 assert.equal(r.resolutions[0].reviewPlan,undefined);
});

test('native obstacle stations disqualify unrelated edits and provide review geometry without hand-built candidates',async()=>{
  const runs=[{elementId:101,system:'duct',movable:true,topologyComplete:true,isMain:false,areaMm2:1000}];
  const callback=async()=>receipt;
  const r=await resolveMepClashes({...args,runs},callback);
  assert.deepEqual(r.resolutions[0].nextAction.minimumAlteredIntervalMm,[1500,2200]);
  assert.equal(r.resolutions[0].reviewPlan,undefined);
  const bad={operation:{operationType:'split_and_offset_mep_run',elementId:101,startDistMm:20,endDistMm:600,offsetZMm:100,angleDegrees:90,minClearanceMm:2200}};
  const hold=await resolveMepClashes({...args,runs,candidates:[bad]},callback);
  assert.equal(hold.resolutions[0].reason,'proposed_interval_does_not_cover_conflict');
  const old=await resolveMepClashes({...args,runs},async()=>({...receipt,collisions:[{...pair,elements:{candidate:{categoryId:-2000011}}}]}));
  assert.equal(old.resolutions[0].reason,'native_axis_or_obstacle_envelope_unavailable');
});
