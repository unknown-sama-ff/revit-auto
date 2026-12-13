import test from 'node:test';
import assert from 'node:assert/strict';
import {analyzeIslands, readIslands} from '../mep-system-islands.mjs';

const port=(id,no,peers,connected=true)=>({
 elementId:id,connectorId:no,connectorType:'End',domain:'DomainPiping',connected,
 connectionStatusSupported:true,peerReferencesSupported:true,xMm:id*100,yMm:0,zMm:0,
 peers:peers.map(([elementId,connectorId])=>({elementId,connectorId}))});
const row=(id,ports,comments='')=>({
 summary:{id,categoryId:-2008044,className:'Pipe',location:{curveType:'Line',start:{xMm:0,yMm:0,zMm:0},end:{xMm:100,yMm:0,zMm:0}}},
 serviceIdentity:{systemName:'Domestic Cold Water',comments},connectors:ports});

test('native mutual end links connect components while system-only links and unreciprocated references do not',()=>{
 const r=analyzeIslands([row(1,[port(1,0,[[2,0],[20,2]])],'9979'),row(2,[port(2,0,[[1,0]]),port(2,1,[],false)]),
 row(3,[port(3,0,[[1,0]]),port(3,1,[],false)],'9979')],[{elementId:1,service:'cold-high',kind:'main',evidence:'CAD'}]);
 assert.deepEqual(r.components.map(x=>[x.memberIds,x.status,x.lengthMm]),[[[1,2],'source_verified',200],[[3],'source_unverified_island',100]]);
 assert.equal(r.boundaries.length,1);
 assert.equal(r.repairCandidates[0]?.sourceComponentId,'DomainPiping:1');
});
test('do not propose hypothetical cross-pressure connections or certify a disputed root',()=>{
 const r=analyzeIslands([row(1,[port(1,0,[],false)],'9979'),row(2,[port(2,0,[],false)],'9704'),row(3,[port(3,0,[],false)])],
 [{elementId:1,service:'cold-high'},{elementId:2,service:'cold-high'}]);
 assert.equal(r.components[1].status,'service_conflict');
 assert.equal(r.components[2].service,'cold-zone-unproven');
 assert.deepEqual(r.repairCandidates,[]);
});
test('island workflow verifies the detailed coordination and revision before and after the native scope',async()=>{
 const ctx={coordinationMode:{mode:'coordination'},document:{identity:'abc',revision:9}};
 const args={documentIdentity:'abc',expectedRevision:9,elementIds:[1]};
 let count=0;
 const invoke=async(method)=>method==='revit.context.get'?ctx:{items:[row(1,[port(1,0,[],false)])]};
 const x=await readIslands(args,invoke);assert.equal(x.scopeElementCount,1);
 await assert.rejects(readIslands(args,async(m)=>m==='revit.context.get'&&++count===2?{...ctx,document:{identity:'abc',revision:10}}:invoke(m)),/island_scope_revision_changed/);
 await assert.rejects(readIslands(args,async()=>({...ctx,coordinationMode:{mode:'basic'}})),/requires_detailed_coordination/);
});
test('side terminals use a reciprocal native Curve port, not a fake air-terminal island',()=>{
 const c=(id,no,kind,other,oi)=>({elementId:id,connectorId:no,connectorType:kind,domain:'DomainHvac',
 connected:true,connectionStatusSupported:true,peerReferencesSupported:true,peers:[{elementId:other,connectorId:oi}]});
 const source={summary:{id:51,categoryId:-2008000,className:'Duct'},serviceIdentity:{systemName:'Test ventilation 8'},
   connectors:[c(51,2,'Curve',52,0)]};
 const terminal={summary:{id:52,categoryId:-2008013,className:'FamilyInstance'},serviceIdentity:{systemName:'Test ventilation 9'},connectors:[c(52,0,'End',51,2)]};
 const x=analyzeIslands([source,terminal],[]);
 assert.equal(x.components.length,1);
 assert.deepEqual(x.components[0].nativeSystemNames,['Test ventilation 8','Test ventilation 9']);
 assert.deepEqual(x.components[0].open,[]);
});
