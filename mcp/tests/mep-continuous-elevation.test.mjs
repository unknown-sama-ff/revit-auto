import assert from 'node:assert/strict';
import test from 'node:test';
import {continuousElevationWindow as solve} from '../mep-continuous-elevation.mjs';
const s={nativeEnvelopeVerified:true,cadContinuityVerified:true,service:'power',floorTopMm:-5150,ceilingBottomMm:-1950,heightMm:100,obstacleTopMm:-2250};
const a={externalConnectionVerified:true,availableMm:1100};
const input={sections:[s,{...s,obstacleTopMm:-2230}],anchors:[a,a],takeoutMm:600,originalElevationMm:-2500};
test('continuous run chooses the shared safe bottom level and retains native gates',()=>{
 const r=solve(input);
 assert.equal(r.status,'candidate');assert.equal(r.elevationMm,-2205);assert.ok(r.requiresNative.includes('solid_clash'));
});
test('one span can eliminate the whole elevation window',()=>{
 assert.equal(solve({...input,sections:[s,{...s,ceilingBottomMm:-2150}]}).reason,'insufficient_vertical_window');
});
test('stock shortage and mixed services are not executable',()=>{
 assert.equal(solve({...input,anchors:[a,{...a,availableMm:800}]}).reason,'insufficient_anchor_stock');
 assert.equal(solve({...input,sections:[s,{...s,service:'fire'}]}).reason,'missing_verified_envelope_or_service');
 assert.equal(solve({...input,sections:[{...s,obstacleTopMm:undefined}]}).reason,'missing_verified_envelope_or_service');
});
import {computeTrayOffset45Budget as plan} from '../mep-continuous-elevation.mjs';
const side={borrowableMm:200,elbowTakeoutMm:150,retainedStraightMm:200};
const good={gapMm:1720,riseMm:300,left:side,right:side,sourceRouteVerified:true,sameServiceVerified:true,protectedEndpointsVerified:true};
test('split 180 mm between both available stocks',()=>{const t=plan(good); assert.equal(t.totalBorrowMm,180); assert.equal(t.borrowLeftMm,90);assert.equal(t.borrowRightMm,90)});
test('reroute borrow to the unconstrained side',()=>{const t=plan({...good,left:{...side,borrowableMm:10}});assert.equal(t.borrowRightMm,170)});
test('retain minimum remaining span after actual takeout',()=>{const t=plan({...good,left:{...side,elbowTakeoutMm:700}});assert.equal(t.startLeadMm,900);assert.equal(t.totalBorrowMm,280)});
test('do not write when actual fitting takeout is absent',()=>assert.equal(plan({...good,right:{borrowableMm:500}}).reason,'invalid_or_missing_measured_stock'));
test('wrong/unknown service fails closed',()=>assert.equal(plan({...good,sameServiceVerified:false}).reason,'missing_route_evidence'));
test('insufficient verified stock fails closed',()=>assert.equal(plan({...good,left:{...side,borrowableMm:0},right:{...side,borrowableMm:100}}).reason,'insufficient_contiguous_stock'));
test('absence of elevation transition is not a 45 degree candidate',()=>assert.equal(plan({...good,riseMm:0}).reason,'invalid_or_missing_measured_stock'));

import {computeTrayHorizontalDetour as detour} from '../mep-continuous-elevation.mjs';
const h={sameServiceVerified:true,sourceRouteVerified:true,protectedEndpointsVerified:true,
  spanMm:3200,offsetMm:225,crossStartMm:1100,crossEndMm:1800,trayWidthMm:150,
  measuredTakeoutMm:80,retainedStraightMm:25,transverseObstacleEdgeMm:100,
  elevationMm:-2530,trayHeightMm:75,floorTopMm:-5150,ceilingBottomMm:-1900};
test('horizontal detour yields symmetric 45-degree legs without claiming collision approval',()=>{
  const r=detour(h);
  assert.equal(r.status,'candidate');
  assert.equal(r.floorClearanceMm,2582.5);
  assert.equal(r.waypoints[2].stationMm-r.waypoints[1].stationMm,225);
  assert.equal(r.waypoints[3].lateralMm,225);
  assert.equal(r.waypoints[5].lateralMm,0);
  assert.ok(r.requiresNativeChecks.includes('full_solid_collision'));
  assert.equal(detour({...h,offsetMm:-225}).waypoints[3].lateralMm,-225);
});
test('horizontal detour holds for missing evidence, clearance or fitting stock',()=>{
  assert.equal(detour({...h,sourceRouteVerified:false}).reason,'missing_route_evidence');
  assert.equal(detour({...h,offsetMm:150}).reason,'insufficient_transverse_window');
  assert.equal(detour({...h,measuredTakeoutMm:200}).reason,'insufficient_diagonal_stock');
  assert.equal(detour({...h,crossStartMm:300}).reason,'insufficient_contiguous_stock');
  assert.equal(detour({...h,floorTopMm:-4700}).reason,'insufficient_vertical_window');
});
