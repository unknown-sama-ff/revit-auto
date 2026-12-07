import test from 'node:test';
import assert from 'node:assert/strict';
import { validateOperations, workflowOperations } from '../workflows.mjs';

test('only an earlier fill pattern can supply a material pattern alias', () => {
  const pattern = { operationType: 'create_fill_pattern', id: 'stripe', name: 'Horizontal stripes',
    target: 'Model', gridSpacingMm: 150 };
  const bind = { operationType: 'set_material_appearance', materialId: 42, surfaceForegroundPatternId: '@stripe' };
  validateOperations([pattern, bind]);
  validateOperations([{ ...bind, surfaceForegroundPatternId: -1 }]);
  for (const invalid of [[bind], [bind, pattern], [pattern, { ...bind, surfacePatternSpec: { name: 'Test', spacingMm: 150 } }],
    [{ operationType: 'create_material', id: 'stripe', name: 'Sample' }, bind],
    [{ ...pattern, target: 'Unknown' }, bind], [{ ...pattern, gridSpacingMm: 0 }, bind]]) {
    assert.throws(() => validateOperations(invalid));
  }
});

test('material workflow sends explicit graphics and existing duplicate source', () => {
  const operations = workflowOperations('materials.create', {
    materials: [{ name: 'Concrete shade', color: { red: 9, green: 10, blue: 11 }, transparency: 25 }],
    copies: [{ name: 'Concrete copy', sourceMaterialId: 45 }],
  });
  assert.deepEqual(operations.map(op => op.operationType), ['create_material', 'duplicate_material']);
  assert.equal(operations[1].sourceMaterialId, 45);
  assert.equal(operations[0].color.blue, 11);
});

test('material plans reject partial color, duplicate names and in-plan changes to the source', () => {
  const make = { operationType: 'create_material', name: 'Sample' };
  const copy = { operationType: 'duplicate_material', name: 'New shade', sourceMaterialId: 43 };
  for (const ops of [
    [{ ...make, color: { red: 1, green: 2 } }],
    [{ ...make, transparency: null }],
    [make, { ...copy, name: 'sample' }],
    [copy, { operationType: 'delete_element', elementId: 43 }],
  ]) assert.throws(() => validateOperations(ops), { code: 'invalid_material_creation' });
});

test('assignment may reference an earlier material but rejects a structural reference or duplicate target', () => {
  const assignment = { elementId: 42, parameter: 'BIP:STRUCTURAL_MATERIAL_PARAM', materialId: '@createdMaterial' };
  const operations = workflowOperations('materials.create', {
    materials: [{ name: 'New material', id: 'createdMaterial' }], assignments: [assignment],
  });
  assert.equal(operations[1].operationType, 'assign_material');
  assert.equal(operations[1].materialId, '@createdMaterial');
  assert.throws(() => validateOperations([
    { operationType: 'create_level', id: 'createdMaterial', name: 'Example level', elevationMm: 2000 }, operations[1],
  ]), { code: 'invalid_material_creation' });
  assert.throws(() => validateOperations([...operations, { ...operations[1], id: 'secondAssignment' }]),
    { code: 'invalid_material_creation' });
});

test('compound layer material assignment supports duplicate_type and material refs, multiple layers, and rejects invalid inputs', () => {
  const ops = workflowOperations('materials.create', {
    materials: [{ name: 'Facade Terracotta', id: 'tcMat' }],
    compoundAssignments: [
      { typeId: 398, layerIndex: 0, materialId: '@tcMat' },
      { typeId: 398, layerIndex: 1, materialId: 24 },
    ],
  });
  assert.deepEqual(ops.map(op => op.operationType), ['create_material', 'set_compound_layer_material', 'set_compound_layer_material']);
  validateOperations([
    { operationType: 'duplicate_type', id: 'wtCopy', sourceTypeId: 398, name: 'Wall Copy 200mm' },
    { operationType: 'create_material', id: 'm1', name: 'Finish Mat' },
    { operationType: 'set_compound_layer_material', typeId: '@wtCopy', layerIndex: 0, materialId: '@m1' },
    { operationType: 'set_compound_layer_material', typeId: '@wtCopy', layerIndex: 1, materialId: 24 },
  ]);
  for (const bad of [
    [{ operationType: 'set_compound_layer_material', typeId: 398, layerIndex: -1, materialId: 24 }],
    [{ operationType: 'set_compound_layer_material', typeId: 398, layerIndex: 65, materialId: 24 }],
    [
      { operationType: 'set_compound_layer_material', typeId: 398, layerIndex: 0, materialId: 24 },
      { operationType: 'set_compound_layer_material', typeId: 398, layerIndex: 0, materialId: 25 },
    ],
    [
      { operationType: 'create_level', id: 'lvl1', name: 'L1', elevationMm: 0 },
      { operationType: 'set_compound_layer_material', typeId: '@lvl1', layerIndex: 0, materialId: 24 },
    ],
    [
      { operationType: 'create_level', id: 'lvl1', name: 'L1', elevationMm: 0 },
      { operationType: 'set_compound_layer_material', typeId: 398, layerIndex: 0, materialId: '@lvl1' },
    ],
    [
      { operationType: 'set_compound_layer_material', typeId: 398, layerIndex: 0, materialId: 24 },
      { operationType: 'delete_element', elementId: 398 },
    ],
  ]) assert.throws(() => validateOperations(bad), { code: 'invalid_material_creation' });
});

test('resolve or clone is explicit and category-bound without appearance edits', () => {
  const reviewed = { operationType: 'duplicate_material', sourceMaterialId: 43, name: 'Example',
    resolveExisting: true, requiredSourceCategory: 'Example category' };
  validateOperations([reviewed]);
  for (const change of [
    { resolveExisting: false }, { requiredSourceCategory: undefined },
    { requiredSourceCategory: '' }, { syncAppearanceAsset: true }, { transparency: 5 },
    { operationType: 'create_material' }
  ]) assert.throws(() => validateOperations([{ ...reviewed, ...change }]));
});
