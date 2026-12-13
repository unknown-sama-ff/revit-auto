import test from 'node:test';
import assert from 'node:assert/strict';
import {pieceCode,buildFabricationRegister,readFabricationRegister} from '../mep-fabrication-register.mjs';
const uid=n=>`01234567-abcd-abcd-abcd-0123456789ab-${String(n).padStart(8,'0')}`;
const q=(id,originMm,outward,extra={})=>({id,originMm,outward,shape:'Rectangular',widthMm:600,heightMm:400,...extra});
const g=(id,categoryId,connectors,extra={})=>({id,categoryId,uniqueId:uid(id),connectors,axis:[1,0,0],...extra});
const i=(entry,peers={},key=entry.uniqueId)=>({summary:{id:entry.id,uniqueId:key},connectors:entry.connectors.map(p=>({connectorId:p.id,connected:!!peers[p.id],connectionStatusSupported:true,peerReferencesSupported:true,peers:peers[p.id]??[]}))});
const straight=g(1,-2008000,[q(0,[0,0,0],[-1,0,0]),q(1,[150,0,0],[1,0,0])],{materialNames:['Sheet steel']});
const elbow=g(2,-2008010,[q(0,[150,0,0],[-1,0,0]),q(1,[175,20,0],[Math.cos(Math.PI/8),Math.sin(Math.PI/8),0],{widthMm:400,heightMm:600})],{nativeTypeName:'Flanged elbow'});

test('full stable scope code, straight fabrication reference, elbow angle, native link and honest material limits',()=>{
 const rows=buildFabricationRegister([straight,elbow],[i(straight,{1:[{elementId:2,connectorId:0}]}),i(elbow,{0:[{elementId:1,connectorId:1}]})]);
 assert.equal(rows[0].pieceCode,pieceCode(uid(1)));
 assert.equal(rows[0].pieceCode,`RA-${uid(1).toUpperCase()}`);
 assert.equal(rows[0].straightCutReferenceMm,150);
 assert.equal(rows[0].massKg,null);
 assert.equal(rows[0].placedLinks[0].reciprocal,true);
 assert.equal(rows[1].straightCutReferenceMm,null);
 assert.equal(rows[1].flange,'named_flange_confirm_vendor_pattern');
 assert.ok(Math.abs(rows[1].bendAngleDegrees-22.5)<1e-9);
 assert.deepEqual(rows[0].materialNames,['Sheet steel']);
 assert.equal(rows[1].ports[1].profile.widthMm,400);
});
test('unknown flange is not assumed, internal one-way detected, identity must match',()=>{
 assert.throws(()=>buildFabricationRegister([straight],[i(straight,{},uid(9))]),/identity/);
 const rows=buildFabricationRegister([straight,elbow],[i(straight,{1:[{elementId:2,connectorId:0}]}),i(elbow)]);
 assert.equal(rows[0].flange,'unverified');
 assert.equal(rows[0].placedLinks[0].reciprocal,false);
 assert.throws(()=>pieceCode('not-a-unique-id'),/unique_id/);
});
test('read facade requires deep coordination and unchanged pin',async()=>{
 const args={elementIds:[1],documentIdentity:'pinned',expectedRevision:2}; const requests=[];
 const callRevit=async(method,request)=>{
   requests.push([method,request]);
   if(method==='revit.context.get')return {document:{identity:'pinned',revision:2},coordinationMode:{mode:'coordination'}};
   if(method==='revit.drawing.source')return {elements:[straight],readOnly:true};
   return {items:[i(straight)]};
 };
 const result=await readFabricationRegister({...args,callRevit});
 assert.equal(result.saved,false);
 assert.equal(result.components.length,1);
 assert.equal(requests[1][1].expectedRevision,2);
 await assert.rejects(()=>readFabricationRegister({...args,callRevit:async()=>({document:{identity:'pinned',revision:2},coordinationMode:{mode:'strict'}})}),/deep_coordination/);
 await assert.rejects(()=>readFabricationRegister({...args,expectedRevision:1,callRevit}),/revision_changed/);
});
