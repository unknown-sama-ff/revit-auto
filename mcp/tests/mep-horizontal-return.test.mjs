import test from 'node:test';
import assert from 'node:assert/strict';
import {findHorizontalReturns,alignHorizontalReturnPreview} from '../mep-horizontal-return.mjs';
const pts=(p)=>p.map(([xMm,yMm,zMm=0])=>({xMm,yMm,zMm}));
test('does not confuse a pure vertical two-45 rise and return with a lateral dogleg',()=>{
  assert.deepEqual(findHorizontalReturns(pts([[0,0],[500,0],[855,0,355],[1300,0,355],[1655,0],[2200,0]])),[]);
});
test('finds the signed lateral travel on a parallel monotonic return',()=>{
  const p=pts([[0,0],[500,0],[800,225,355],[1300,225,355],[1600,0],[2200,0]]);
  assert.deepEqual(findHorizontalReturns(p),[{fromIndex:1,toIndex:4,peakIndex:2,lateralMm:225,longitudinalMm:1100,needsCadAndNativeClearanceValidation:true}]);
});
test('rejects a genuine direction change, backwards legs, and a non-returning alignment',()=>{
  assert.deepEqual(findHorizontalReturns(pts([[0,0],[500,0],[800,225],[1300,225],[1300,900]])),[]);
  assert.deepEqual(findHorizontalReturns(pts([[0,0],[500,0],[450,225],[1300,225],[1600,0],[2200,0]])),[]);
  assert.deepEqual(findHorizontalReturns(pts([[0,0],[500,0],[800,225],[1300,225],[1600,225]])),[]);
});

test('aligns the plan while retaining anchor points and measured 45-degree rise',()=>{
  const p=pts([[0,0],[500,0],[855,225,355],[1300,225,355],[1655,0],[2200,0]]);
  const x=alignHorizontalReturnPreview(p);
  assert.equal(x.status,'candidate_for_native_preflight');
  assert.equal(x.reviewOnly,true);
  assert.deepEqual(x.pointsMm,p.map(q=>({...q,yMm:0})));
  assert.equal(x.operations,undefined);
});
test('does not offer unmeasured native angles after removing the side excursion',()=>{
  const p=pts([[0,0],[500,0],[800,225,355],[1300,225,355],[1600,0],[2200,0]]);
  assert.equal(alignHorizontalReturnPreview(p).status,'requires_vertical_stock_reprofile');
});
