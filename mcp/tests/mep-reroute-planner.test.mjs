import test from 'node:test';
import assert from 'node:assert/strict';
import { planMepReroute, preflightMepLocalBend } from '../mep-reroute-planner.mjs';
import { validateOperations } from '../workflows.mjs';

const box = (x, z = 0) => ({min:{xMm:x,yMm:0,zMm:z},max:{xMm:x+20,yMm:20,zMm:z+20}});
const ports = peerElementId => [0,1].map(portId=>({portId,peerElementId,peerPortId:portId}));
const run = (elementId, peer, system, x=0) => ({elementId,system,movable:true,topologyComplete:true,boundsMm:box(x),ports:ports(peer)});
function sample() {
  const p = { targetElementId:1, candidateElementId:10, linkInstanceId:5, evidence:'exact-solid-intersection', intersectionVolumeMm3:1 };
  return {documentIdentity:'sample',documentRevision:7,collisionResult:{documentIdentity:'sample',
    documentRevision:7,collisions:[p],clearanceViolations:[],unknown:[],scope:{clearanceMm:30,truncated:false},
    diagnostics:{complete:true}},runs:[run(1,2,'duct'),run(2,1,'duct',60),{elementId:10,linkInstanceId:5,boundsMm:box(0),system:'gravity'}]};
}

test('moves every member in the closed component by the smallest bounded grid offset',()=>{
  const plan=planMepReroute(sample());
  assert.equal(plan.status,'proposal');
  assert.deepEqual(plan.operations,[{operationType:'move_elements',id:'mep_reroute',elementIds:[1,2],translation:{xMm:0,yMm:0,zMm:60}}]);
  assert.equal(plan.expectedRevision,7);
  assert.equal(plan.verification.exactClearanceVerified,false);
  assert.equal(plan.verification.requiresExactCollisionRetest,true);
  assert.doesNotThrow(()=>validateOperations(plan.operations));
});

test('refuses unpaired ports, missing geometry and stale or incomplete evidence',()=>{
  const broken=sample(); broken.runs[1].ports=[];
  assert.equal(planMepReroute(broken).status,'no_safe_proposal');
  const absent=sample(); absent.runs.pop();
  assert.throws(()=>planMepReroute(absent),/both elements/);
  assert.throws(()=>planMepReroute({...sample(),documentRevision:8}),/receipt/);
  const limited=sample(); limited.collisionResult.diagnostics.complete=false;
  assert.throws(()=>planMepReroute(limited),/Incomplete/);
});

test('uses measured net clearance, not legacy expanded bounding-box candidates',()=>{
  const i=sample();
  i.collisionResult.clearanceCandidates=i.collisionResult.collisions.splice(0);
  assert.throws(()=>planMepReroute(i),/measured conflicts/);
  i.collisionResult.clearanceViolations=[{...i.collisionResult.clearanceCandidates[0],minimumDistanceMm:15}];
  assert.throws(()=>planMepReroute(i),/measured conflicts/);
  Object.assign(i.collisionResult.clearanceViolations[0],{
    evidence:'exact-native-solid-feature-distance',classification:'clearance_violation',
    nearestTargetPoint:{xMm:10,yMm:10,zMm:20},nearestCandidatePoint:{xMm:10,yMm:10,zMm:35}
  });
  i.runs[2].boundsMm=box(0,35);
  const p=planMepReroute(i);
  assert.equal(p.status,'proposal');
  assert.equal(p.translationMm,-20);
});

test('keeps gravity drainage over a larger pressure system unless explicitly overridden',()=>{
  const i=sample();
  i.collisionResult.collisions[0].linkInstanceId=null;
  i.runs=[{...run(1,2,'gravity'),areaMm2:100},run(2,1,'gravity',60),
    {...run(10,11,'pressure'),areaMm2:10000},run(11,10,'pressure',-60)];
  assert.equal(planMepReroute(i).movedRootId,10);
  assert.equal(planMepReroute({...i,moveElementId:1}).movedRootId,1);
});

test('checks obstacles for all members and does not weaken the requested clearance',()=>{
  const i=sample();
  i.runs.push({elementId:20,linkInstanceId:5,boundsMm:box(60,55)});
  assert.equal(planMepReroute(i).translationMm,-60);
  assert.equal(planMepReroute({...i,maxTranslationMm:50}).status,'no_safe_proposal');
});

test('local tray bend fails closed at the two independent setbacks and 2200 mm', () => {
  const i=sample();
  const run=i.runs[0];
  run.system='tray';
  assert.ok(run);
  const floorEvidence={complete:true,maxBareFloorTopMm:0,documentIdentity:i.documentIdentity,documentRevision:i.documentRevision};
  const localBend={elementId:run.elementId,system:'tray',angleDegrees:90,startMm:{xMm:0,yMm:0,zMm:2250},
    endMm:{xMm:900,yMm:0,zMm:2350},envelopeBelowAxisMm:50,floorEvidence,
    availableSetbackBeforeMm:600,availableSetbackAfterMm:599};
  assert.equal(planMepReroute({...i,localBend}).errorCode,'insufficient_vertical_setback');
  localBend.availableSetbackAfterMm=600;
  assert.equal(planMepReroute({...i,localBend}).minimumBareHeadroomMm,2200);
  localBend.angleDegrees=45;
  assert.equal(planMepReroute({...i,localBend}).requiredSetbackMm,800);
  localBend.availableSetbackBeforeMm=localBend.availableSetbackAfterMm=800;
  floorEvidence.maxBareFloorTopMm=0.1;
  assert.equal(planMepReroute({...i,localBend}).errorCode,'insufficient_bare_headroom');
  floorEvidence.documentRevision++;
  assert.equal(planMepReroute({...i,localBend}).errorCode,'unverified_bare_headroom');
});

test('rectangular duct separates the planar turn from vertical pitch', () => {
  const p=preflightMepLocalBend({system:'duct',profile:'rectangular',
    startMm:{xMm:0,yMm:0,zMm:2500},endMm:{xMm:1000,yMm:1200,zMm:2600},
    incomingXY:[1,0],outgoingXY:[0,1],minimumStraightMm:300,envelopeBelowAxisMm:150,
    floorEvidence:{complete:true,maxBareFloorTopMm:100}});
  assert.equal(p.status,'preflight_pass');
  assert.deepEqual(p.geometry.verticesMm.map(v=>[v.xMm,v.yMm,v.zMm]),
    [[0,0,2500],[1000,0,2500],[1000,300,2500],[1000,400,2600],[1000,1200,2600]]);
  assert.deepEqual(p.operations,[]);
});
test('local offsets require pinned full bend envelope and floor, preserve endpoint contracts', async () => {
  const {certifyMepLocalOffset}=await import('../mep-reroute-planner.mjs');
  const p=(xMm,yMm,zMm)=>({xMm,yMm,zMm}), pin={documentIdentity:'test',expectedRevision:1};
  const request={system:'tray',pin,sectionRadiusMm:20,bendEnvelopeRadiusMm:45,minimumStockMm:50,bendTakeoutMm:40,
    verticesMm:[p(0,0,2500),p(200,0,2500),p(400,200,2500),p(600,200,2500),p(800,0,2500),p(1000,0,2500)],
    endpoints:[{elementId:1,connectorId:0,pointMm:p(0,0,2500),direction:p(1,0,0),open:true},
      {elementId:2,connectorId:1,pointMm:p(1000,0,2500),direction:p(-1,0,0),open:true}],
    evidence:{...pin,nativeBoundsComplete:true,coverageMm:{min:p(-100,-100,2000),max:p(1100,300,3000)},obstacles:[],
      floorPatches:[{native:true,linkInstanceId:1,elementId:2,category:'OST_StructuralFoundation',
        min:p(-100,-100,0),max:p(1100,300,0),upperTopMm:0}]}};
  assert.equal(certifyMepLocalOffset(request).status,'candidate');
  assert.equal(certifyMepLocalOffset(request).minHeadroomMm,2455);
  const evidence={...request.evidence,obstacles:[{boundsMm:{min:p(175,-44,2460),max:p(190,-35,2470)}}]};
  assert.equal(certifyMepLocalOffset({...request,evidence}).errorCode,'obstacle_envelope_overlap');
  assert.equal(certifyMepLocalOffset({...request,evidence:{...evidence,expectedRevision:2}}).errorCode,'evidence_revision_mismatch');
  assert.equal(certifyMepLocalOffset({...request,evidence:{...request.evidence,floorPatches:[]}}).errorCode,'floor_coverage_missing');
});
