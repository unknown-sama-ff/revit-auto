import test from 'node:test';import assert from 'node:assert/strict';
import {verticalCrossingBands,offsetStockFit} from '../mep-crossing-stock.mjs';
test('borrowing stays explicit and does not grant native write permission',()=>{
 const v={gapMm:400,borrowAfterMm:770,shiftMm:350,angle:90,straightReserveMm:600};
 assert.deepEqual(offsetStockFit(v),{fits:false,minimumMm:1200,availableMm:1170,deficitMm:30,reviewOnly:true});
 assert.equal(offsetStockFit({...v,borrowBeforeMm:30}).fits,true);
 assert.equal(offsetStockFit({...v,angle:45,straightReserveMm:800}).deficitMm,780);
});
test('measured bands guard minimum floor, maximum displacement and full envelope',()=>{
 const v={centerMm:-2500,heightMm:200,obstacleBottomMm:-2600,obstacleTopMm:-2500,floorTopMm:-5000,ceilingBottomMm:-2000};
 assert.deepEqual(verticalCrossingBands(v).upper,[-2375,-2200]);
 assert.equal(verticalCrossingBands(v).lower,null);
 assert.equal(verticalCrossingBands({...v,ceilingBottomMm:-2300}).upper,null);
 assert.throws(()=>verticalCrossingBands({...v,maxShiftMm:301}),/invalid/);
});

