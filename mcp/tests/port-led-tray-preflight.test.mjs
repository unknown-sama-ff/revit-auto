import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewPortLedTray,reviewConnectedMainTee} from '../port-led-tray-preflight.mjs';

const xyz=(x,y,z)=>[x,y,z];
const svc='tray-power';
const port=(ownerId,connectorId,xyz,outward,width,height)=>({
  ownerId,connectorId,xyz,outward,width,height,service:svc,connected:false,domain:'DomainCableTrayConduit'
});
function valid() {
  return {
    fitting:{ownerId:11,center:xyz(0,0,0),service:svc},
    revision:{documentIdentity:'synthetic',expectedRevision:3},
    legs:[
      {near:port(11,1,xyz(-300,0,0),xyz(-1,0,0),400,150),far:port(22,0,xyz(-2600,0,0),xyz(1,0,0),400,150),waypoints:[],takeouts:[]},
      {near:port(11,2,xyz(300,0,0),xyz(1,0,0),600,200),far:port(23,0,xyz(2600,0,0),xyz(-1,0,0),600,200),waypoints:[],takeouts:[]},
      {near:port(11,3,xyz(0,-300,0),xyz(0,-1,0),800,200),far:port(24,0,xyz(850,-1150,0),xyz(-1,0,0),800,200),
       waypoints:[xyz(0,-1150,0)],takeouts:[{symbolId:32,angleDegrees:90,inMm:220,outMm:260,nativeWitness:true,width:800,height:200}]}
    ]
  };
}
test('mixed-stock tee validates 3 actual connector-derived legs; it does not stage intermediate aisle stock',()=>{
 const route=reviewPortLedTray(valid());
 assert.deepEqual(route.map(s=>[s.widthMm,s.heightMm]),[[400,150],[600,200],[800,200]]);
 assert.deepEqual(route[2].segments.map(s=>s.netAfterTakeoutsMm),[630,590]);
 assert.deepEqual(route[2].segments[0].start,xyz(0,-300,0));
 assert.deepEqual(route[2].segments.at(-1).end,xyz(850,-1150,0));
 assert.ok(route.every(s=>s.nativeCollisionCheckRequired));
});
test('a mirrored connector or sized reference-only elbow stops rather than forcing generic placement',()=>{
 let p=valid();p.legs[0].far.outward=xyz(-1,0,0);
 assert.throws(()=>reviewPortLedTray(p),/run_reverses_native_port_direction/);
 p=valid();p.legs[2].takeouts[0].nativeWitness=false;
 assert.throws(()=>reviewPortLedTray(p),/elbow_takeout_or_angle_not_witnessed/);
 p=valid();p.legs[2].takeouts[0].angleDegrees=45;
 assert.throws(()=>reviewPortLedTray(p),/elbow_takeout_or_angle_not_witnessed/);
});
test('full stock must survive measured deductions and meet same-service scope',()=>{
 let p=valid();p.legs[2].takeouts[0].outMm=846;
 assert.throws(()=>reviewPortLedTray(p),/stock_below_measured_takeout/);
 p=valid();p.legs[2].far.service='tray-fire';
 assert.throws(()=>reviewPortLedTray(p),/invalid_port_led_leg/);
 p=valid();p.legs[0].far.connected=true;
 assert.throws(()=>reviewPortLedTray(p),/invalid_port_led_leg/);
 p=valid();p.legs[0].far.height=200;
 assert.throws(()=>reviewPortLedTray(p),/invalid_port_led_leg/);
});

const connectedMain=()=>{
 const s=valid();
 const {near:p,far:b,...route}=s.legs[2];
 const ends=s.legs.slice(0,2).map((l,i)=>({...l.far,ownerId:51,connectorId:i,connected:true,
   outward:l.far.outward.map(x=>-x),peer:{...l.far,connected:true,peerOwnerId:51,peerConnectorId:i}}));
 // The connected main has the same end profile throughout.
 ends[1].width=ends[1].peer.width=400; ends[1].height=ends[1].peer.height=150;
 s.legs[1].near.width=400;s.legs[1].near.height=150;
 return {main:{ownerId:51,ends,service:svc},fitting:{...s.fitting,ports:s.legs.map(x=>x.near)},
   branch:{...route,far:b},revision:s.revision};
};
test('reserves stock using measured tee seats and protects both original far peers',()=>{
 const {farSeats,branch,nativeWriteAuthorized}=reviewConnectedMainTee(connectedMain());
 assert.deepEqual(farSeats.map(s=>[s.peerOwnerId,s.stockMm]),[[22,2300],[23,2300]]);
 assert.equal(branch.anchorOwnerId,24);
 assert.equal(nativeWriteAuthorized,false);
});
test('connected main rejects lost far reciprocity, insufficient takeout, and cross-service',()=>{
 let s=connectedMain();s.main.ends[1].peer.peerConnectorId=0;
 assert.throws(()=>reviewConnectedMainTee(s),/reciprocity/);
 s=connectedMain();s.fitting.ports[1].xyz=[2490,0,0];
 assert.throws(()=>reviewConnectedMainTee(s),/below_measured_takeout/);
 s=connectedMain();s.branch.far.service='fire';
 assert.throws(()=>reviewConnectedMainTee(s),/invalid_port_led_leg/);
});


test('native connected-main payload validates exact protected peers and forbids changing main centrelines in schema',async()=>{
 const {validateOperations}=await import('../workflows.mjs');
 const op={operationType:'connect_mixed_tray_tee_outward',symbolId:42,knot:[0,0,0],minClearanceMm:2200,
   connectedMain:{retainedPeerId:50,retainedPeerConnectorId:0,movedPeerId:51,movedPeerConnectorId:1},
   legs:[{anchorElementId:20,anchorConnectorId:0,waypoints:[]},
     {anchorElementId:20,anchorConnectorId:1,waypoints:[]},
     {anchorElementId:30,anchorConnectorId:0,waypoints:[[0,600,0]]}]};
 assert.doesNotThrow(()=>validateOperations([op]));
 let swap=structuredClone(op);swap.connectedMain.movedPeerId=30;
 assert.throws(()=>validateOperations([swap]),/Connected tray main requires/);
 swap=structuredClone(op);swap.legs[1].waypoints=[[0,0,1]];
 assert.throws(()=>validateOperations([swap]),/Connected tray main requires/);
 swap=structuredClone(op);swap.registeredPartition={leg:1,segment:0,linkInstanceId:9,linkedHostId:10,registrationId:'test'};
 assert.throws(()=>validateOperations([swap]),/Connected tray main requires/);
});

test('connected-main source retraction is bounded to 1–300 mm; never coerced',async()=>{
 const {validateOperations}=await import('../workflows.mjs');
 const op={operationType:'connect_mixed_tray_tee_outward',symbolId:42,knot:[0,0,0],minClearanceMm:2200,
   connectedMain:{retainedPeerId:50,retainedPeerConnectorId:0,movedPeerId:51,movedPeerConnectorId:1,branchRetractionMm:300},
   legs:[{anchorElementId:20,anchorConnectorId:0,waypoints:[]},
     {anchorElementId:20,anchorConnectorId:1,waypoints:[]},
     {anchorElementId:30,anchorConnectorId:0,waypoints:[[0,600,0]]}]};
 assert.doesNotThrow(()=>validateOperations([op]));
 for(const x of [0,-1,300.01,'300',null,Infinity,NaN]){
   op.connectedMain.branchRetractionMm=x;
   assert.throws(()=>validateOperations([op]),/Connected tray main requires/);
 }
});
test('paired donor must be explicit, distinct, capped and bound to one interior support span',async()=>{
 const {validateOperations}=await import('../workflows.mjs');
 const op={operationType:'connect_mixed_tray_tee_outward',symbolId:42,knot:[0,0,0],minClearanceMm:2200,
   connectedMain:{retainedPeerId:50,retainedPeerConnectorId:0,movedPeerId:51,movedPeerConnectorId:1,branchRetractionMm:1200,
    pairedBorrow:{donorId:31,supportId:32,linkId:33,deckId:36,segment:2,seamShiftMm:600}},
   legs:[{anchorElementId:20,anchorConnectorId:0,waypoints:[]},
     {anchorElementId:20,anchorConnectorId:1,waypoints:[]},
     {anchorElementId:30,anchorConnectorId:0,waypoints:[[0,600,0],[0,1100,0]]}]};
 assert.doesNotThrow(()=>validateOperations([op]));
 for(const override of [{donorId:30},{supportId:31},{linkId:0},{deckId:null},{segment:1},{segment:3},{seamShiftMm:0},{seamShiftMm:1001},{seamShiftMm:'100'},{fake:true}]){
   const clone=structuredClone(op);Object.assign(clone.connectedMain.pairedBorrow,override);
   assert.throws(()=>validateOperations([clone]),/Connected tray main requires/);
 }
 delete op.connectedMain.branchRetractionMm;
 assert.throws(()=>validateOperations([op]),/Connected tray main requires/);
});
test('paired elbow preflight reserves both measured ends and both sides of a diagonal',async()=>{
 const {planPairedTrayStock:run}=await import('../port-led-tray-preflight.mjs');
 const spec={anchorMm:900,donorMm:900,retreatMm:1400,points:[[0,0,0],[400,0,0],[700,300,0],[1100,300,0]],bendRadiiMm:[500,500]};
 const q=run(spec);
 assert.equal(q.estimatedFits,false);
 assert.equal(q.donorRemainingMm,200);
 assert.equal(q.anchorRemainingMm,200);
 assert.ok(q.residualsMm[1]>10&&q.residualsMm[1]<11);
 assert.equal(q.nativeWriteAuthorized,false);
 assert.equal(run({...spec,bendRadiiMm:[250,250]}).estimatedFits,true);
 assert.throws(()=>run({...spec,retreatMm:1501}),/exhausted/);
 assert.throws(()=>run({...spec,bendRadiiMm:[500,NaN]}),/invalid/);
});
