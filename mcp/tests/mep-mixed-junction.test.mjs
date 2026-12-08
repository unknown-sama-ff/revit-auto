import test from 'node:test';
import assert from 'node:assert/strict';
import {validateOperations} from '../workflows.mjs';

const fixture=(fittingType,extra={})=>({operationType:'create_fitting',fittingType,
 firstElementId:1,firstConnectorId:11,secondElementId:2,secondConnectorId:22,
 ...(fittingType==='elbow'?{}:{thirdElementId:3,thirdConnectorId:33}),
 ...(fittingType==='cross'?{fourthElementId:4,fourthConnectorId:44}:{}),...extra});

test('mixed junction is explicit and preserves the ordered tee/cross selectors',()=>{
 for(const kind of ['tee','cross'])for(const extra of [{},{reducerSetbackMm:180}]){
  const op=fixture(kind,extra);
  assert.deepEqual(validateOperations([op]),[op]);
 }
});
test('mixed junction rejects invalid setback and unrelated operation topology',()=>{
 for(const v of [null,undefined,true,'180',0,-1,10001,Infinity,NaN])
  assert.throws(()=>validateOperations([fixture('cross',{reducerSetbackMm:v})]),/reducerSetbackMm/);
 for(const extra of [{},{operationType:'connect_elements'}])
  assert.throws(()=>validateOperations([fixture('elbow',{reducerSetbackMm:180,...extra})]),/reducerSetbackMm/);
});
test('mixed junction does not silently ignore incidental parameter writes',()=>assert.throws(()=>validateOperations([fixture('tee',{reducerSetbackMm:180,parameters:{}})]),/parameters/));
