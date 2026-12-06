import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRoomCeilingOperations, dedupeAndNudgeRooms, resolveCeilingHeightOffsetMm
} from '../cad-room-ceiling-stage.mjs';
import { validateOperations } from '../workflows.mjs';

test('resolveCeilingHeightOffsetMm differentiates room types and skips equipment/stair shafts', () => {
  assert.equal(resolveCeilingHeightOffsetMm('办公室', 3600), 2800);
  assert.equal(resolveCeilingHeightOffsetMm('卫生间', 3600), 2500);
  assert.equal(resolveCeilingHeightOffsetMm('走廊', 3600), 2500);
  assert.equal(resolveCeilingHeightOffsetMm('楼梯间', 3600), null);
  assert.equal(resolveCeilingHeightOffsetMm('配电室机房', 3600), null);
  assert.equal(resolveCeilingHeightOffsetMm('办公室', 2900), 2550);
});

test('dedupeAndNudgeRooms removes duplicate labels and nudges points out of walls and columns', () => {
  const walls = [{ start: { xMm: 0, yMm: 0 }, end: { xMm: 6000, yMm: 0 }, thicknessMm: 200 }];
  const columns = [{ cx: 3000, cy: 3000, halfX: 300, halfY: 300 }];
  const rooms = [
    { id: 'r1', operationType: 'create_room', levelId: 1, name: '办公室', number: '101', xMm: 2000, yMm: 50 },
    { id: 'r2', operationType: 'create_room', levelId: 1, name: '办公室', number: '101B', xMm: 2100, yMm: 80 },
    { id: 'r3', operationType: 'create_room', levelId: 1, name: '会议室', number: '102', xMm: 3000, yMm: 3000 }
  ];
  const res = dedupeAndNudgeRooms(rooms, walls, columns);
  assert.equal(res.dedupedCount, 1);
  assert.equal(res.nudgedCount, 2);
  assert.equal(res.operations.length, 2);
  assert.ok(Math.abs(res.operations[0].yMm) > 200);
  assert.ok(Math.hypot(res.operations[1].xMm - 3000, res.operations[1].yMm - 3000) > 400);
  validateOperations(res.operations);
});

test('buildRoomCeilingOperations emits validated create_ceiling operations and skips mechanical/stair enclosures', () => {
  const rect = (x0, y0, x1, y1) => [
    { xMm: x0, yMm: y0, zMm: 0 }, { xMm: x1, yMm: y0, zMm: 0 },
    { xMm: x1, yMm: y1, zMm: 0 }, { xMm: x0, yMm: y1, zMm: 0 }
  ];
  const res = buildRoomCeilingOperations({
    floorKey: '2F', levelId: 2, elevationMm: 4000, storyHeightMm: 3600, ceilingTypeId: 88,
    roomOps: [
      { id: 'r1', operationType: 'create_room', levelId: 2, name: '卫生间', number: '201', xMm: 2000, yMm: 2000 },
      { id: 'r2', operationType: 'create_room', levelId: 2, name: '楼梯间', number: '202', xMm: 12000, yMm: 2000 }
    ],
    floorBoundaries: [rect(0, 0, 5000, 4000), rect(10000, 0, 14000, 4000)]
  });
  assert.equal(res.operations.length, 1);
  assert.equal(res.skippedRoomCount, 1);
  assert.equal(res.operations[0].operationType, 'create_ceiling');
  assert.equal(res.operations[0].ceilingTypeId, 88);
  assert.ok(res.operations[0].boundary.every(p => p.zMm === 6500));
  validateOperations(res.operations);
});
