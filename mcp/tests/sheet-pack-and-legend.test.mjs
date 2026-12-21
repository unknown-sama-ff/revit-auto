import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSheetPackPlan } from '../sheet-pack.mjs';
import { validateOperations } from '../workflows.mjs';

const rect = (minX, minY, maxX, maxY) => ({ minX, minY, maxX, maxY });
const item = { viewId: 1, widthMm: 60, heightMm: 38 };
const base = { sheetId: 101, usableBoundsMm: rect(0, 0, 200, 80), items: [item] };
test('F12 shelf reserves titles below body centers, returns validated moves and creates', () => {
  const plan = buildSheetPackPlan({ ...base, items: [item, { ...item, viewId: 2, viewportId: 3, priority: 1 }] });
  assert.deepEqual(plan.placements.map(x => x.viewId), [2, 1]);
  assert.equal(plan.utilizationRatio, 6000 / 16000);
  assert.deepEqual(plan.placements[0].boxMm, rect(15, 15, 75, 65));
  assert.deepEqual(plan.placements[0].centerMm, { xMm: 45, yMm: 46 });
  assert.equal(plan.placements[1].boxMm.minX, 87);
  assert.equal(plan.operations[0].placementId, 3);
  assert.deepEqual(plan.operations.map(o => o.operationType), ['move_drawing_placement', 'place_viewport']);
  validateOperations(plan.operations);
});

test('F12 blocked areas and overflow never shrink or displace approved items', () => {
  const blockedRegionsMm = [rect(0, 0, 100, 80)];
  const plan = buildSheetPackPlan({ ...base, blockedRegionsMm, items: [{ ...item, viewId: 4 }, item] });
  assert.equal(plan.placements[0].boxMm.minX, 100);
  assert.equal(plan.overflowItems[0].viewId, 4);
  assert.equal(plan.operations.length, 1);
  assert.deepEqual(buildSheetPackPlan({ ...base, marginMm: 50 }).operations, []);
  assert.equal(buildSheetPackPlan({ ...base, items: [{ ...item, titleHeightMm: 13 }] }).overflowItems.length, 1);
});

test('F12 deterministic dense packing: title-inclusive boxes, gaps, margins and no blocker overlaps', () => {
  const items = Array.from({ length: 64 }, (_, i) => ({ viewId: i + 1, widthMm: 30 + i % 7 * 10,
    heightMm: 25 + i % 5 * 12, priority: i % 3 }));
  const blockedRegionsMm = [rect(100, 120, 260, 340), rect(280, 0, 500, 60)];
  const input = { ...base, usableBoundsMm: rect(-20, -10, 500, 450), items, blockedRegionsMm };
  const plan = buildSheetPackPlan(input);
  assert.deepEqual(plan, buildSheetPackPlan({ ...input, items: [...items].reverse() }));
  assert.equal(plan.placements.length + plan.overflowItems.length, 64);
  assert.ok(plan.placements.length > 10);
  const separate = (a,b,g) => a.maxX + g <= b.minX || b.maxX + g <= a.minX || a.maxY + g <= b.minY || b.maxY + g <= a.minY;
  plan.placements.forEach(({ boxMm: b }, i) => {
    assert.ok(b.minX >= -5 && b.minY >= 5 && b.maxX <= 485 && b.maxY <= 435);
    assert.ok(blockedRegionsMm.every(o => separate(b,o,0)));
    assert.ok(plan.placements.slice(0,i).every(o => separate(b,o.boxMm,12)));
  });
});

test('F12 rejects unknown fields, invalid bounds, negative gaps, repeated IDs or oversize arrays', () => {
  for (const changes of [{ save: true }, { items: [{ ...item, rotate: true }] }, { items: [item,item] },
    { items: [{ ...item, viewportId: base.sheetId }] }, { gapMm: -1 }, { usableBoundsMm: rect(2,3,1,4) },
    { blockedRegionsMm: Array(17).fill(base.usableBoundsMm) }, { items: Array(65).fill(item) }])
    assert.throws(() => buildSheetPackPlan({ ...base, ...changes }));
});

test('F12 family legends require explicit template, unique family types and valid grid', () => {
  const op = { operationType: 'create_family_legend', sourceLegendViewId: 10, templateComponentId: 20,
    newLegendName: 'Door types', familyTypeIds: [1,2] };
  validateOperations([op]);
  validateOperations([{ ...op, textTypeId: 5, columns: 10, columnSpacingMm: 1000, rowSpacingMm: 1200,
    originMm: { xMm: -100, yMm: 0 }, viewDirection: 'front' }]);
  for (const changes of [{ templateComponentId: 10 }, { familyTypeIds: [1,1] }, { familyTypeIds: [] },
    { familyTypeIds: Array.from({length:51},(_,i)=>i+1) }, { familyTypeIds: [0] }, { newLegendName: '  ' },
    { newLegendName: 'bad:name' }, { originMm: { xMm: 1, yMm: 2, zMm: 3 } }, { columns: 11 },
    { rowSpacingMm: 0 }, { viewDirection: 'perspective' }, { autoCreate: true }])
    assert.throws(() => validateOperations([{ ...op, ...changes }]));
});
