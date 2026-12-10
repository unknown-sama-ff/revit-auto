import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = name => fs.readFileSync(new URL('../../v27/'+name, import.meta.url), 'utf8');
const model = source('ModelExecutor.cs');
const service = source('DuctFacePlacementService.cs');

test('native duct-face preview and placement use the same unique bounded face resolver', () => {
  assert.match(model, /DuctFacePlacementService\.Resolve\(Doc, host, symbol, op, Point\(op\)\)/);
  assert.match(model, /faceSeat = DuctFacePlacementService\.Resolve\(Doc, ductHost, symbol, op, point\)/);
  assert.match(model, /DuctFacePlacementService\.Place\(Doc, ductHost, symbol, faceSeat\)/);
  assert.match(model, /!JsonDefaults\.Has\(op, "hostFace"\) && !\(JsonDefaults\.Has\(op,"coordinationHost"\) && placement==FamilyPlacementType\.WorkPlaneBased\) && JsonDefaults\.Double\(op, "rotationDegrees"\)/);
  assert.match(service, /ComputeReferences = true/);
  assert.match(service, /FaceNormal\.Normalize\(\)\.DotProduct\(normal\)/);
  assert.match(service, /Face.*?IsInside|face\.IsInside/s);
  assert.match(service, /seats\.Count != 1/);
});

test('hostFace verifies native identity, point and orientation before finishing', () => {
  assert.match(service, /hostFace\.ConvertToStableRepresentation\(doc\) != seat\.Stable/);
  assert.match(service, /result\.Host\?\.Id != ductId/);
  assert.match(service, /DistanceTo\(seat\.Point\) > Mm\(\.1\)/);
  assert.match(service, /BasisZ\.Normalize\(\)\.DotProduct\(seat\.Normal\)/);
  assert.match(service, /BasisX\.Normalize\(\)\.DotProduct\(seat\.Direction\)/);
});
