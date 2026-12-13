import test from 'node:test';
import assert from 'node:assert/strict';
import {planContinuityByStages} from '../continuity-route-ladder.mjs';
const end=(point,extra={})=>({point,section:{widthMm:300,heightMm:100},service:'fire_tray',zone:'lane-fire',domain:'tray',kind:'end',open:true,...extra});
const base={from:end([0,0,2600]),to:end([4300,0,2600]),floor:{complete:true,maxZMm:0},overhead:{complete:true,minZMm:3200},
 limits:{sprinklerGapMm:100},distances:{fittingSetbackMm:200}};
test('direct route is a proposal only and preserves both exact endpoint positions',()=>{
 const a=planContinuityByStages(base);assert.equal(a.writeAuthorized,false);
 assert.equal(a.candidates[0].strategy,'original_straight');
 assert.deepEqual(a.candidates[0].chain,[base.from.point,base.to.point]);
});
test('rise/lower precedes horizontal escape and avoids a real obstacle envelope',()=>{
 const a=planContinuityByStages({...base,obstacles:[{elementId:15,category:'sprinkler',min:[1990,-70,2500],max:[2200,70,2700]}]});
 assert.equal(a.attempts[0].strategy,'original_straight');assert.deepEqual(a.attempts[0].blockers,[15]);
 assert.ok(a.candidates.some(c=>c.strategy==='raise'));
 assert.ok(a.candidates.every(c=>c.minClearanceMm>=2200));
 if(a.candidates.some(c=>c.strategy==='side_offset'))assert.ok(a.candidates.findIndex(c=>c.strategy==='raise')<a.candidates.findIndex(c=>c.strategy==='side_offset'));
});
test('no mixed service, pressure zones, section or unproven branch connection',()=>{
 for(const x of [{service:'weak_tray'},{zone:'other'},{section:{widthMm:200,heightMm:100}},{kind:'branch'}])
  assert.equal(planContinuityByStages({...base,to:{...base.to,...x}}).status,'hold');
 assert.ok(planContinuityByStages({...base,to:{...base.to,kind:'branch',cadJunctionRef:'A3'}}).candidates[0].requiresNativeTee);
});
test('fails closed on missing finished floor and nozzle setback, shallow clearance, or engineering witness',()=>{
 assert.equal(planContinuityByStages({...base,floor:{complete:false,maxZMm:0}}).status,'hold');
 assert.equal(planContinuityByStages({...base,limits:{}}).status,'hold');
 assert.equal(planContinuityByStages({...base,floor:{complete:true,maxZMm:600}}).status,'hold');
 assert.equal(planContinuityByStages({...base,distances:{}}).status,'hold');
});
