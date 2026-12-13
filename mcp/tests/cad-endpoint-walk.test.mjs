import assert from 'node:assert/strict';
import {test} from 'node:test';
import {walkCadEndpoint} from '../cad-endpoint-walk.mjs';
const system={service:'domestic_cold',pressureZone:'high',section:{kind:'round',diameterMm:20}};
const edge=(handle,start,end,override={})=>({handle,start,end,...system,...override});
const term=(handle,point,override={})=>({handle,point,kind:'riser',source:'DWG system diagram detail A',...system,...override});
const cap=(id,point,override={})=>({id,point,isOpen:true,source:'archived Revit connector readback',...system,...override});
const ask=(edges, opts={})=>walkCadEndpoint({edges,origin:{point:[0,0],...system},...opts});
test('walks endpoint-only CAD chain and reports verified terminal',()=>{
  const r=ask([edge('A',[0,0],[10,0]),edge('B',[10.4,0],[10,100])],{terminals:[term('RI',[10,100])]});
  assert.equal(r.status,'确证图纸受端'); assert.deepEqual(r.path.map(x=>x.handle),['A','B']); assert.equal(r.writeAuthorized,false);
});
test('does not join crossing or endpoint touching an edge interior',()=>{
  for(const b of [edge('B',[5,-5],[5,5]),edge('B',[10,-10],[10,5]),edge('B',[5,0],[5,5])]){
    const r=ask([edge('A',[0,0],[10,0]),b],{terminals:[term('RI',b.end)]});
    assert.equal(r.reason,'no_verified_terminal_or_compatible_candidate'); assert.deepEqual(r.path.map(x=>x.handle),['A']);
  }
});
test('fork at a triple CAD endpoint is not inferred',()=>{
  const r=ask([edge('A',[0,0],[10,0]),edge('B',[10,0],[10,10]),edge('C',[10,0],[20,0])]);
  assert.equal(r.status,'分叉歧义'); assert.deepEqual(r.competingHandles,['B','C']);
});
test('never chains fuzzy nodes outside tolerance',()=>{
  const r=ask([edge('A',[0,0],[10,0]),edge('B',[10.8,0],[20,0]),edge('C',[11.6,0],[15,10])]);
  assert.equal(r.reason,'overlapping_or_chained_endpoint_cluster');
});
test('ignores different known pressure zone and service even when endpoints coincide',()=>{
  const r=ask([edge('A',[0,0],[10,0]),edge('B',[10,0],[10,10],{pressureZone:'middle'}),edge('C',[10,0],[20,0],{service:'hydrant'})],
    {terminals:[term('RI',[10,0],{pressureZone:'middle'})]});
  assert.equal(r.reason,'no_verified_terminal_or_compatible_candidate');
});
test('refuses unknown requested scope and unknown CAD scope touching the path',()=>{
  const a=edge('A',[0,0],[10,0]);
  assert.equal(ask([a],{origin:{point:[0,0],...system,pressureZone:'unknown'}}).reason,'unknown_service_or_pressure_zone');
  assert.equal(ask([a,edge('B',[10,0],[30,0],{pressureZone:null})]).reason,'neighbor_scope_unverified');
});
test('nearest candidate is tagged hypothesis and requires open, source, and exact scope',()=>{
  const r=ask([edge('A',[0,0],[10,0])],{candidates:[cap('wrong-zone',[11,0],{pressureZone:'middle'}),cap('closed',[12,0],{isOpen:false}),
    cap('unknown-zone',[13,0],{pressureZone:'unknown'}),cap('no-source',[14,0],{source:''}),cap('p12',[22,0]),cap('p33',[43,0])]});
  assert.equal(r.status,'假设连接'); assert.equal(r.candidate.id,'p12'); assert.equal(r.writeAuthorized,false);
});
test('ties, competing terminal evidence and terminal lacking provenance are never selected',()=>{
  const a=edge('A',[0,0],[10,0]);
  assert.equal(ask([a],{candidates:[cap('c1',[11,11]),cap('c2',[11,-11])]}).reason,'ambiguous_nearest_candidate');
  assert.equal(ask([a],{terminals:[term('r1',[10,0]),term('r2',[10,0])]}).reason,'multiple_terminal_evidence');
  assert.equal(ask([a],{terminals:[term('r1',[10,0],{source:' '})]}).reason,'unverified_terminal_evidence');
  assert.equal(ask([a,edge('B',[10,0],[20,0])],{terminals:[term('r1',[10,0])]}).reason,'terminal_competes_with_route');
});
test('refuses duplicate handles, invalid bounds and traversal cap',()=>{
  const a=edge('A',[0,0],[10,0]);
  assert.equal(ask([a,edge('a',[10,0],[20,0])]).reason,'duplicate_scoped_handle');
  assert.equal(ask([a],{toleranceMm:11}).reason,'invalid_or_unbounded_input');
  assert.equal(ask([a,edge('B',[10,0],[20,0])],{maxWalkEdges:1}).reason,'walk_limit');
});

test('nearest is rejected when dimensions differ or are not proved',()=>{
 const a=edge('A',[0,0],[10,0]);
 const opts={candidates:[cap('wrong-dn',[12,0],{section:{kind:'round',diameterMm:25}}),cap('unknown-dn',[14,0],{section:null})]};
 assert.equal(ask([a],opts).reason,'no_verified_terminal_or_compatible_candidate');
 assert.equal(ask([a],{...opts,origin:{point:[0,0],...system,section:null}}).reason,'source_section_unverified');
});