import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planMepElevationZoning} from '../mep-elevation-zoning.mjs';

const zone = {key:'synthetic', floorTopMm: -5000, structuralUndersidesMm: [-1950, -2050],
  runs:[{discipline:'water', outsideHeightMm:80, allowanceBelowMm:20}, {discipline:'duct', outsideHeightMm:300},
    {discipline:'electrical', outsideHeightMm:100}, {discipline:'duct', outsideHeightMm:250, allowanceAboveMm:15}]};
test('uses lowest structure high point and creates deterministic service bands above clearance',()=>{
  const result=planMepElevationZoning({zones:[zone]});
  assert.equal(result.readOnly,true);
  const [z]=result.zones;
  assert.equal(z.ceilingMm,-2050);
  assert.equal(z.status,'review_candidate');
  assert.deepEqual(z.layers.map(x=>[x.discipline,x.topMm,x.bottomMm]), [
    ['electrical',-2075,-2175],['duct',-2200,-2500],['water',-2525,-2625]
  ]);
  assert.equal(z.headroomMm,2375);
  assert.equal(z.layers[2].suggestedRuns[0].outsideBottomMm,-2605);
});
test('insufficient space returns a deficit but does not recommend impossible elevations',()=>{
  const [z]=planMepElevationZoning({zones:[{...zone,structuralUndersidesMm:[-2330]}]}).zones;
  assert.equal(z.status,'insufficient_vertical_space');
  assert.equal(z.shortfallMm,105);
  assert.deepEqual(z.layers,[]);
});
test('rejects missing, mixed datum, duplicated and non-finite inputs',()=>{
  for(const bad of [
    {zones:[]}, {zones:[zone,zone]}, {zones:[{...zone,structuralUndersidesMm:[]}]},
    {zones:[{...zone,structuralUndersidesMm:[-5100]}]}, {zones:[{...zone,floorTopMm:NaN}]},
    {zones:[zone],minClearanceMm:2199}, {zones:[{...zone,runs:[{discipline:'other',outsideHeightMm:100}]}]},
  ]) assert.throws(()=>planMepElevationZoning(bad));
});
