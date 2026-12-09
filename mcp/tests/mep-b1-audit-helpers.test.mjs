import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitWallPenetrationCollisions,
  evaluateFloorClearance,
  auditSprinklerCompliance,
  auditSmokeDetectorCompliance,
  validateValveCompliance
} from '../mep-b1-audit-helpers.mjs';
import { validateOperations } from '../workflows.mjs';
import { auditScopedMepConnections } from '../mep-scope-connectivity.mjs';

test('splitWallPenetrationCollisions separates registered non-load-bearing wall crossings from hard clashes', () => {
  const result = splitWallPenetrationCollisions(
    [
      { hostElementId: 956800, linkInstanceId: 2001, candidateElementId: 2639651, candidateCategory: 'OST_Walls', volumeMm3: 42000 },
      { hostElementId: 956801, linkInstanceId: 2001, candidateElementId: 3000001, candidateCategory: 'OST_StructuralFraming', volumeMm3: 1500 }
    ],
    [
      {
        penetrationId: 'B1-Z1-PEN-003',
        hostElementId: 956800,
        linkInstanceId: 2001,
        linkedWallId: 2639651,
        wallCategory: 'OST_Walls',
        nonLoadBearingConfirmed: true,
        holeCut: false,
        linkedModelModified: false
      }
    ]
  );
  assert.equal(result.passed, false);
  assert.equal(result.registeredPenetrationCount, 1);
  assert.equal(result.unregisteredHardCollisionCount, 1);
  assert.equal(result.unregisteredHardCollisions[0].candidateCategory, 'OST_StructuralFraming');
});

test('evaluateFloorClearance supports OST_StructuralFoundation basement slabs', () => {
  const clearance = evaluateFloorClearance(-2898, [
    { linkedElementId: 2637302, builtInCategory: 'OST_StructuralFoundation', status: 'known', zSpansMm: [[-5650, -5150]] }
  ], 2200);
  assert.equal(clearance.passed, true);
  assert.equal(clearance.netClearanceMm, 2252);
  assert.equal(clearance.floorSourceCategory, 'OST_StructuralFoundation');
});

test('device compliance guards catch inverted sprinklers, wide-duct omissions, and PN10 valve substitutions', () => {
  assert.equal(auditSprinklerCompliance({
    elementId: 1, orientationKind: 'upright', deflectorZMm: -1350, branchPipeZMm: -1600, axisZ: 1, soffitZMm: -1250
  }).passed, true);

  const wideDuctUpright = auditSprinklerCompliance({
    elementId: 2, orientationKind: 'upright', deflectorZMm: -1350, branchPipeZMm: -1600, axisZ: 1, soffitZMm: -1250, obstructingDuctWidthMm: 1250
  });
  assert.equal(wideDuctUpright.passed, false);
  assert.ok(wideDuctUpright.issues.some(i => i.code === 'wide_duct_requires_pendent'));

  assert.equal(auditSmokeDetectorCompliance({
    elementId: 3, mountBaseZMm: -1250, soffitZMm: -1250, bodyAxisZ: -1
  }).passed, true);

  assert.throws(() => validateValveCompliance({
    valveTag: '94AE', requiredPnBar: 16, actualPnBar: 10, requiredFaceToFaceMm: 190, actualFaceToFaceMm: 195
  }), /PN10/);
});

test('validateOperations allows elbowTakeoutPreflight on rectangular create_duct and rejects on round create_duct', () => {
  const elbow = { fittingId: 12, segmentSideConnectorId: 0, outsideDirection: { x: 1, y: 0, z: 0 } };
  const proof = { start: elbow, end: { ...elbow, fittingId: 13 } };
  validateOperations([{
    id: 'rect_duct_offset',
    operationType: 'create_duct',
    ductTypeId: 10,
    systemTypeId: 11,
    levelId: 12,
    widthMm: 1250,
    heightMm: 250,
    start: { xMm: 0, yMm: 0, zMm: -2500 },
    end: { xMm: 1000, yMm: 0, zMm: -2500 },
    elbowTakeoutPreflight: proof
  }]);
  assert.throws(() => validateOperations([{
    id: 'round_duct_offset',
    operationType: 'create_duct',
    ductTypeId: 10,
    systemTypeId: 11,
    levelId: 12,
    diameterMm: 300,
    start: { xMm: 0, yMm: 0, zMm: -2500 },
    end: { xMm: 1000, yMm: 0, zMm: -2500 },
    elbowTakeoutPreflight: proof
  }]), /elbowTakeoutPreflight/);
});

test('auditScopedMepConnections traverses OST_DuctFitting (-2008010) for HVAC reachability', () => {
  const port = (elementId, connectorId, peerId, peerPort) => ({
    elementId,
    connectorId,
    connectorType: 'End',
    domain: 'DomainHvac',
    connectionStatusSupported: true,
    peerReferencesSupported: true,
    connected: true,
    peers: [{ elementId: peerId, connectorId: peerPort }],
    xMm: 0, yMm: 0, zMm: 0
  });
  const items = [
    { summary: { id: 10, className: 'Duct', categoryId: -2008000 }, connectors: [port(10, 0, 20, 0)] },
    { summary: { id: 20, className: 'FamilyInstance', categoryId: -2008010 }, connectors: [port(20, 0, 10, 0), port(20, 1, 30, 0)] },
    { summary: { id: 30, className: 'Duct', categoryId: -2008000 }, connectors: [port(30, 0, 20, 1)] }
  ];
  const res = auditScopedMepConnections(items, {
    expectedElementIds: [10, 20, 30],
    requiredReachability: [{ fromElementId: 10, toElementId: 30 }]
  });
  assert.equal(res.passed, true);
  assert.equal(res.reachability[0].verified, true);
});
