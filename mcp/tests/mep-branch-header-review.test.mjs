import test from 'node:test';
import assert from 'node:assert/strict';
import {sprinklerHeaderReview} from '../mep-branch-header-review.mjs';
const p=(owner,y,extra={})=>({owner,id:0,x:400,y,z:2600,dx:1,dy:0,dz:0,w:32,h:32,open:true,domain:'DomainPiping',shape:'Round',system:'wet:1',classification:'FireProtectWet',service:'sprinkler',...extra});
const row=[p(1,0),p(2,500),p(3,900)];
const line={ref:'CAD-1',system:'wet:1',continuous:true,startMm:[400,-100,2600],endMm:[400,1000,2600]};
const feed={ref:'FEED-1',system:'wet:1',cadRef:line.ref,pointMm:[400,-100,2600],elementId:20,documented:true};
test('row of three sprinkler branch tips is ordered and review only absent topology evidence',()=>{
 const [r]=sprinklerHeaderReview(row.toReversed?.()??[...row].reverse());
 assert.deepEqual(r.portKeys,['1:0','2:0','3:0']);assert.deepEqual(r.stationsMm,[0,500,900]);assert.equal(r.status,'review_only');
});
test('proven continuous transversal and exact documented feed make topology ready, not executable',()=>{
 const [r]=sprinklerHeaderReview(row,{cad:[line],feeds:[feed]});
 assert.equal(r.status,'topology_evidence_ready');assert.equal(r.evidence[0].feedElementId,20);assert(!r.operations);
 for(const opts of [{cad:[{...line,continuous:false}],feeds:[feed]},{cad:[line],feeds:[{...feed,pointMm:[401,1500,2600]}]},{cad:[line],feeds:[{...feed,elementId:1}]},{cad:[line],feeds:[feed,{...feed,ref:'FEED-2'}]}])
  assert.equal(sprinklerHeaderReview(row,opts)[0].status,'review_only');
});
test('near overlap, skew, other system, hydrant and size mismatch do not establish a row',()=>{
 for(const bad of [p(3,501),p(3,900,{z:2611}),p(3,900,{x:411}),p(3,900,{system:'wet:2'}),p(3,900,{service:'hydrant'}),p(3,900,{w:40,h:40}),p(3,900,{dx:-1})])
  assert.deepEqual(sprinklerHeaderReview([row[0],row[1],bad]),[]);
});
