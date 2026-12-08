import test from 'node:test';
import assert from 'node:assert/strict';
import {auditScopedMepConnections,readScopedMepConnections} from '../mep-scope-connectivity.mjs';

const p=(elementId,connectorId,connected,peers=[],extra={})=>({elementId,connectorId,connectorType:'End',domain:'DomainPiping',connected,connectionStatusSupported:true,peerReferencesSupported:true,xMm:0,yMm:1,zMm:2,peers,...extra});
const item=(id,...connectors)=>({summary:{id},connectors});
const end=(elementId,connectorId)=>({elementId,connectorId});
const decl=(elementId,connectorId,point={xMm:0,yMm:1,zMm:2})=>({...end(elementId,connectorId),point});
test('reciprocal connected graph with exactly declared open boundary',()=>{
  const a=end(1,0),b=end(2,0);
  const r=auditScopedMepConnections([item(1,p(1,0,true,[b])),item(2,p(2,0,true,[a]),p(2,1,false))],
    {expectedElementIds:[1,2],declaredBoundary:[decl(2,1)],expectedPairs:[{a,b}]});
  assert.equal(r.passed,true);assert.deepEqual(r.counts,{connected:2,boundary:1});assert.deepEqual(r.components,[[1,2]]);
});
test('ordinary internal openings fail even near expected boundary',()=>{
  const r=auditScopedMepConnections([item(1,p(1,0,false),p(1,1,false))],{expectedElementIds:[1],declaredBoundary:[decl(1,0)]});
  assert.equal(r.passed,false);assert.deepEqual(r.counts,{boundary:1,'internal-open':1});
});
test('unwired is explicit and electrical only',()=>{
  const r=auditScopedMepConnections([item(1,p(1,0,false,[],{domain:'DomainElectrical'}),p(1,1,false))],
   {expectedElementIds:[1],declaredUnwired:[decl(1,0),decl(1,1)]});
  assert.equal(r.passed,false);assert.deepEqual(r.counts,{unwired:1,unknown:1});
});
test('no reciprocal peer, missing inventory, or shifted boundary cannot earn a pass',()=>{
  const r=auditScopedMepConnections([item(1,p(1,0,true,[end(2,0)]),p(1,1,false)),item(2,p(2,0,false))],
   {expectedElementIds:[1,2,3],declaredBoundary:[decl(1,1,{xMm:5,yMm:1,zMm:2})]});
  assert.equal(r.passed,false);assert.equal(r.counts.unknown,2);assert.equal(r.unknown[0].elementId,3);
});
test('declared ports cannot overlap classes or disappear unnoticed',()=>{
 const items=[item(1,p(1,0,false))];
 assert.throws(()=>auditScopedMepConnections(items,{expectedElementIds:[1],declaredBoundary:[decl(1,0)],declaredUnwired:[decl(1,0)]}));
 assert.equal(auditScopedMepConnections(items,{expectedElementIds:[1],declaredBoundary:[decl(1,3)]}).passed,false);
});

test('live reader uses pinned read-only inspect in bounded chunks with no write calls',async()=>{
 const ids=Array.from({length:21},(_,i)=>i+1),req={documentIdentity:'sample',expectedRevision:4,expectedElementIds:ids},calls=[];
 const r=await readScopedMepConnections(req,async(method,args)=>{
   calls.push([method,args]);return {items:args.elementIds.map(i=>item(i,p(i,0,false)))};
 });
 assert.deepEqual(calls.map(([m,q])=>[m,q.documentIdentity,q.expectedRevision,q.elementIds.length]),
  [['revit.inspect','sample',4,20],['revit.inspect','sample',4,1]]);
 assert.equal(r.counts['internal-open'],21);
 assert.equal(r.passed,false);
 await assert.rejects(()=>readScopedMepConnections(req,async()=>({items:[item(99,p(99,0,false))]})),/Unexpected response/);
});


test('acceptance fails for disconnected expected paths even if all openings are declared',()=>{
 const r=auditScopedMepConnections([item(1,p(1,0,false)),item(2,p(2,0,false))],{
  expectedElementIds:[1,2],declaredBoundary:[decl(1,0),decl(2,0)],requiredReachability:[{fromElementId:1,toElementId:2}]});
 assert.deepEqual(r.counts,{boundary:2});assert.equal(r.reachability[0].verified,false);assert.equal(r.passed,false);
});

test('required reachability does not assume pass-through via arbitrary equipment',()=>{
 const r=auditScopedMepConnections([
  item(1,p(1,0,true,[end(2,0)])),
  item(2,p(2,0,true,[end(1,0)]),p(2,1,true,[end(3,0)])),
  item(3,p(3,0,true,[end(2,1)]))
 ],{expectedElementIds:[1,2,3],requiredReachability:[{fromElementId:1,toElementId:3}]});
 assert.equal(r.counts.connected,4);assert.equal(r.reachability[0].verified,false);assert.equal(r.passed,false);
});
