import test from 'node:test';
import assert from 'node:assert/strict';
import {validateOperations} from '../workflows.mjs';

test('structural endpoint edit requires two complete points and an explicit obstacle scope', () => {
  const base={operationType:'adjust_structural_endpoints',elementId:11,startHostId:12,endHostId:13,
    start:{xMm:0,yMm:0,zMm:2},end:{xMm:1000,yMm:0,zMm:10},obstacleIds:[14,15]};
  assert.deepEqual(validateOperations([base]),[base]);
  for(const invalid of [
    {startHostId:11},{obstacleIds:[14,14]},{obstacleIds:[]},{obstacleIds:[11]},
    {end:{xMm:1000,yMm:0}},{end:{xMm:Infinity,yMm:0,zMm:10}},{unreviewed:true}
  ]) assert.throws(()=>validateOperations([{...base,...invalid}]));
});
