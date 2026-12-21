import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPriorityJoinPlan } from '../priority-join-planner.mjs';
import { validateOperations } from '../workflows.mjs';

const wall = { elementId: 10, category: 'OST_Walls' };
const column = { elementId: 20, category: 'OST_StructuralColumns', materialClass: 'Concrete' };
const pair = { first: wall, second: column };
test('F10 priority join: reverse wrong cuts, skip verified satisfied, expose ties and unknowns', () => {
  const result = buildPriorityJoinPlan({ pairs: [
    { ...pair, alreadyJoined: true, firstIsCutting: true },
    { first: column, second: { ...wall, elementId: 30 }, alreadyJoined: true, firstIsCutting: true },
    { first: wall, second: { ...wall, elementId: 40 } },
    { first: wall, second: { elementId: 50, category: 'OST_Doors' } }
  ] });
  assert.equal(result.alreadySatisfiedCount, 1);
  assert.deepEqual(result.ambiguousPairs.map(row => row.reason), ['equal_priority', 'unranked_category']);
  assert.deepEqual(result.operations, [{
    id: 'priorityJoin1', operationType: 'join_geometry', firstElementId: 20, secondElementId: 10,
    action: 'ensure_first_cuts', ignoreAlreadyJoined: true, skipIfUnjoinable: true
  }]);
  validateOperations(result.operations);
  assert.equal(buildPriorityJoinPlan({ pairs: [pair], priorityOrder: [wall.category, column.category] }).operations[0].firstElementId, 10);
  assert.deepEqual(buildPriorityJoinPlan({ pairs: [{ ...pair, alreadyJoined: true, firstIsCutting: false }] }).operations, []);
});

test('F10 priority join refuses conflicting, missing or duplicate evidence', () => {
  for (const input of [
    { pairs: [pair, { first: column, second: wall }] }, { pairs: [pair], priorityOrder: ['a', 'a'] },
    { pairs: [{ first: wall, second: wall }] }, { pairs: [{ first: wall, second: { elementId: 5 } }] },
    { pairs: [pair, { first: { ...column, elementId: 10 }, second: { ...wall, elementId: 11 } }] },
    { pairs: [pair], commit: true }
  ]) assert.throws(() => buildPriorityJoinPlan(input));
});

test('F10 finish specs: strict nested types, explicit room and at least one finish', () => {
  const basic = { operationType: 'create_room_finishes', roomId: 20 };
  const floorFinish = { floorTypeId: 31, heightOffsetMm: -15 };
  const wallFinish = { wallTypeId: 32, heightMm: 100, baseOffsetMm: 0, joinToHostWall: true };
  for (const fields of [{ floorFinish }, { wallFinish }, { floorFinish, wallFinish }])
    validateOperations([{ ...basic, ...fields }]);
  for (const fields of [{}, { floorFinish, roomId: 0 }, { floorFinish: { ...floorFinish, createType: true } },
    { wallFinish: { ...wallFinish, heightMm: 0 } }, { wallFinish, save: true }])
    assert.throws(() => validateOperations([{ ...basic, ...fields }]));
});

test('F10 split contracts distinguish wall/floor sides and bound precise layers', () => {
  for (const wall of [true, false]) {
    const layer = { typeId: 11, side: wall ? 'exterior' : 'bottom', offsetFromCoreMm: 0 };
    const op = { operationType: wall ? 'split_multilayer_wall' : 'split_multilayer_floor',
      elementId: 61, coreTypeId: 62, finishLayers: [layer], ...(wall ? { joinFinishToCore: true } : {}) };
    validateOperations([op]);
    for (const finishLayers of [[], Array(7).fill(layer), [{ ...layer, side: wall ? 'top' : 'interior' }],
      [{ ...layer, offsetFromCoreMm: -1 }], [{ ...layer, typeId: 0 }], [{ ...layer, autoType: true }]])
      assert.throws(() => validateOperations([{ ...op, finishLayers }]));
    if (!wall) assert.throws(() => validateOperations([{ ...op, joinFinishToCore: true }]));
  }
});

test('F10 excavation never cuts itself or accepts implicit operands', () => {
  const op = { operationType: 'excavate_toposolid', toposolidId: 2, cutterElementId: 3 };
  validateOperations([op]);
  for (const cutterElementId of [2, 0, -1, 4.5, '4', null])
    assert.throws(() => validateOperations([{ ...op, cutterElementId }]));
});
