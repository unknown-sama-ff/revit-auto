import test from 'node:test';
import assert from 'node:assert/strict';
import {createPenetrationDelivery as deliver} from '../penetration-delivery.mjs';

const axis={source:'cad',name:'A&B',ordinateMm:30,evidence:'axis-reference'};
const center={xMm:10,yMm:20,zMm:-2400};
const r={registrationId:'P-001',linkInstanceId:1,linkedWallId:2,mepId:3,sleeveId:4,trade:'桥架',center,
 aperture:{widthMm:700,heightMm:300},horizontalAxis:axis,verticalAxis:axis};
const input={documentIdentity:'reviewed',expectedRevision:2,records:[r],registeredCollisionObjects:[3,4].map(hostElementId=>({hostElementId,linkInstanceId:1,linkedWallId:2}))};
function fake({mode='coordination',shift=0,revision=2}={}){
 return async (m,p)=>{
  if(m==='revit.context.get')return {document:{identity:'reviewed',revision},coordinationMode:{mode,minClearanceMm:2200}};
  assert.equal(m,'revit.inspect');assert.equal(p.compactMepRead,true);assert.deepEqual(p.elementIds,[3,4]);
  return {items:[{summary:{id:3,className:'CableTray'}},{summary:{id:4,className:'FamilyInstance',location:{...center,kind:'point',xMm:center.xMm+shift}}}]};
 };
}
test('reports one physical crossing and two registered objects; signs offsets and preserves CAD provenance',async()=>{
 const out=await deliver(input,fake());assert.equal(out.physicalPenetrationCount,1);assert.equal(out.registeredCollisionObjectCount,2);
 assert.match(out.csv,/"-20","CAD","axis-reference"/);assert.match(out.svg,/A&amp;B/);assert.equal(out.modelWrites,false);
});
test('requires a stable read-only pin in deep coordination',async()=>{
 await assert.rejects(deliver(input,fake({mode:'strict'})),/深化协调/);
 await assert.rejects(deliver(input,fake({revision:3})),/revision/);
});
test('rejects moved sleeve, missing registry row, duplicate or overflow',async()=>{
 await assert.rejects(deliver(input,fake({shift:.11})),/center/);
 await assert.rejects(deliver({...input,registeredCollisionObjects:input.registeredCollisionObjects.slice(0,1)},fake()));
 await assert.rejects(deliver({...input,records:[r,r]},fake()),/Duplicate/);
 await assert.rejects(deliver({...input,records:Array(31).fill(r)},fake()));
});
