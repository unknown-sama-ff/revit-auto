import test from 'node:test';
import assert from 'node:assert/strict';
import { validateOperations } from '../workflows.mjs';
import { validateStructuralElement } from '../structural-elements.mjs';

test('create_wall accepts topLevelId + topOffsetMm without heightMm, and validates disallowJoin boolean', () => {
  validateOperations([
    {
      operationType: 'create_wall',
      wallTypeId: 398,
      levelId: 311,
      topLevelId: 312,
      topOffsetMm: 0,
      disallowJoin: true,
      start: { xMm: 0, yMm: 0 },
      end: { xMm: 6000, yMm: 0 }
    }
  ]);

  assert.throws(
    () => validateOperations([
      {
        operationType: 'create_wall',
        wallTypeId: 398,
        levelId: 311,
        heightMm: 4050,
        disallowJoin: 'yes',
        start: { xMm: 0, yMm: 0 },
        end: { xMm: 6000, yMm: 0 }
      }
    ]),
    /disallowJoin/i
  );

  assert.throws(
    () => validateOperations([
      {
        operationType: 'create_wall',
        wallTypeId: 398,
        levelId: 311,
        start: { xMm: 0, yMm: 0 },
        end: { xMm: 6000, yMm: 0 }
      }
    ]),
    /heightMm/i
  );
});

test('create_structural_beam accepts optional boolean disallowJoin and rejects non-boolean or foundation usage', () => {
  validateStructuralElement({
    operationType: 'create_structural_beam',
    symbolId: 10,
    levelId: 20,
    start: { xMm: 0, yMm: 0, zMm: 4000 },
    end: { xMm: 6000, yMm: 0, zMm: 4000 },
    disallowJoin: true
  });

  assert.throws(
    () => validateStructuralElement({
      operationType: 'create_structural_beam',
      symbolId: 10,
      levelId: 20,
      start: { xMm: 0, yMm: 0, zMm: 4000 },
      end: { xMm: 6000, yMm: 0, zMm: 4000 },
      disallowJoin: 'true'
    }),
    /disallowJoin/i
  );

  assert.throws(
    () => validateStructuralElement({
      operationType: 'create_isolated_foundation',
      symbolId: 11,
      levelId: 20,
      point: { xMm: 0, yMm: 0, zMm: -500 },
      disallowJoin: true
    }),
    /unknown fields/i
  );
});

test('create_wall profile mode and create_railing validate geometry contracts', () => {
  validateOperations([
    {
      operationType: 'create_wall',
      wallTypeId: 398,
      levelId: 311,
      disallowJoin: true,
      profile: [
        { xMm: 0, yMm: -275, zMm: 0 },
        { xMm: 6000, yMm: -275, zMm: 0 },
        { xMm: 6000, yMm: -275, zMm: 1500 },
        { xMm: 0, yMm: -275, zMm: 4500 }
      ]
    },
    {
      operationType: 'create_railing',
      railingTypeId: 25223,
      levelId: 311,
      offsetMm: 400,
      path: [{ xMm: 0, yMm: 0 }, { xMm: 6000, yMm: 0 }]
    }
  ]);

  assert.throws(
    () => validateOperations([{
      operationType: 'create_wall',
      wallTypeId: 398,
      levelId: 311,
      heightMm: 3000,
      profile: [
        { xMm: 0, yMm: 0, zMm: 0 },
        { xMm: 3000, yMm: 0, zMm: 0 },
        { xMm: 3000, yMm: 0, zMm: 2000 }
      ]
    }]),
    /cannot be combined/i
  );

  assert.throws(
    () => validateOperations([{
      operationType: 'create_railing',
      railingTypeId: 25223,
      levelId: 311,
      path: [{ xMm: 0, yMm: 0 }]
    }]),
    /2\.\.128/i
  );
});

test('16 new native Revit operations validate cleanly in workflows.mjs', () => {
  validateOperations([
    { operationType: 'move_elements', elementIds: [10], translation: { xMm: 100, yMm: 0, zMm: 0 } },
    { operationType: 'copy_elements', elementIds: [10], translation: { xMm: 0, yMm: 500, zMm: 0 } },
    { operationType: 'rotate_elements', elementIds: [10], origin: { xMm: 0, yMm: 0 }, angleDegrees: 90 },
    { operationType: 'mirror_elements', elementIds: [10], planeOrigin: { xMm: 0, yMm: 0 }, planeNormal: { x: 1, y: 0, z: 0 }, copy: true },
    { operationType: 'paint_face', elementId: 10, action: 'paint', faceFilter: 'exterior', materialId: 20 },
    { operationType: 'set_material_appearance', materialId: 20, color: { red: 180, green: 90, blue: 50 }, syncAppearanceAsset: true },
    { operationType: 'set_compound_layer_width', typeId: 30, layerIndex: 0, widthMm: 250 },
    { operationType: 'create_direct_shape', category: 'OST_GenericModel', boundary: [{ xMm: 0, yMm: 0, zMm: 0 }, { xMm: 1000, yMm: 0, zMm: 0 }, { xMm: 1000, yMm: 1000, zMm: 0 }], extrusionDepthMm: 200 },
    { operationType: 'edit_slab_shape', elementId: 40, points: [{ xMm: 0, yMm: 0, zMm: 0 }] },
    { operationType: 'create_toposolid', toposolidTypeId: 50, levelId: 311, boundary: [{ xMm: 0, yMm: 0 }, { xMm: 5000, yMm: 0 }, { xMm: 5000, yMm: 5000 }] },
    { operationType: 'create_room_separation', viewId: 60, path: [{ xMm: 0, yMm: 0 }, { xMm: 3000, yMm: 0 }] },
    { operationType: 'create_model_line', start: { xMm: 0, yMm: 0, zMm: 0 }, end: { xMm: 1000, yMm: 0, zMm: 500 } },
    { operationType: 'create_filled_region', viewId: 60, filledRegionTypeId: 70, boundary: [{ xMm: 0, yMm: 0 }, { xMm: 1000, yMm: 0 }, { xMm: 1000, yMm: 1000 }] },
    { operationType: 'create_view_3d', name: 'V3D' },
    { operationType: 'create_view_section', name: 'VSec', start: { xMm: 0, yMm: 0 }, end: { xMm: 5000, yMm: 0 }, minZMm: -500, maxZMm: 5000, depthMm: 3000 },
    { operationType: 'set_view_display', viewId: 60, displayStyle: 'ShadingWithEdges' }
  ]);
  assert.throws(() => validateOperations([{ operationType: 'set_view_display', viewId: 60 }]), /at least one setting/i);
  assert.throws(() => validateOperations([{ operationType: 'move_elements', elementIds: [10], translation: { xMm: 0, yMm: 0, zMm: 0 } }]), /magnitude/i);
});

test('create_floor validates optional offsetMm alongside structural boolean', () => {
  validateOperations([
    {
      operationType: 'create_floor',
      floorTypeId: 131,
      levelId: 311,
      structural: true,
      offsetMm: 200,
      boundary: [{ xMm: 0, yMm: 0 }, { xMm: 3000, yMm: 0 }, { xMm: 3000, yMm: 2000 }, { xMm: 0, yMm: 2000 }]
    }
  ]);
  assert.throws(
    () => validateOperations([
      {
        operationType: 'create_floor',
        floorTypeId: 131,
        levelId: 311,
        offsetMm: '200',
        boundary: [{ xMm: 0, yMm: 0 }, { xMm: 3000, yMm: 0 }, { xMm: 3000, yMm: 2000 }]
      }
    ]),
    /offsetMm/i
  );
});
