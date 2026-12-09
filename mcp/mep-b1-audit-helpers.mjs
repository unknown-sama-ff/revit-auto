import { z } from 'zod';

const FLOOR_SUPPORT_CATEGORIES = new Set(['OST_Floors', 'OST_StructuralFoundation']);
const PROTECTED_CATEGORIES = new Set([
  'OST_StructuralColumns',
  'OST_StructuralFraming',
  'OST_StructuralFoundation',
  'OST_Floors',
  'OST_Roofs',
  'OST_Columns'
]);

const safeId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export function validatePenetrationEntry(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.penetrationId !== 'string' || !entry.penetrationId.trim()) {
    throw Object.assign(new Error('Penetration registration requires a non-empty penetrationId.'), { code: 'invalid_penetration_registration' });
  }
  if (!Number.isSafeInteger(entry.hostElementId) || entry.hostElementId <= 0 ||
      !Number.isSafeInteger(entry.linkInstanceId) || entry.linkInstanceId <= 0 ||
      !Number.isSafeInteger(entry.linkedWallId) || entry.linkedWallId <= 0) {
    throw Object.assign(new Error(`Penetration '${entry.penetrationId}' requires positive hostElementId, linkInstanceId, and linkedWallId.`), { code: 'invalid_penetration_registration' });
  }
  if (entry.wallCategory !== 'OST_Walls' || PROTECTED_CATEGORIES.has(entry.wallCategory)) {
    throw Object.assign(new Error(`Penetration '${entry.penetrationId}' may only register non-load-bearing OST_Walls crossings.`), { code: 'invalid_penetration_registration' });
  }
  if (entry.nonLoadBearingConfirmed !== true) {
    throw Object.assign(new Error(`Penetration '${entry.penetrationId}' requires explicit nonLoadBearingConfirmed=true.`), { code: 'invalid_penetration_registration' });
  }
  if (entry.holeCut === true || entry.linkedModelModified === true) {
    throw Object.assign(new Error(`Penetration '${entry.penetrationId}' must keep linked models untouched (holeCut=false, linkedModelModified=false).`), { code: 'invalid_penetration_registration' });
  }
  return entry;
}

export function splitWallPenetrationCollisions(collisions = [], registry = []) {
  if (!Array.isArray(collisions) || !Array.isArray(registry)) {
    throw Object.assign(new Error('collisions and registry must be arrays.'), { code: 'invalid_penetration_registration' });
  }
  const lookup = new Map();
  for (const raw of registry) {
    const entry = validatePenetrationEntry(raw);
    const key = `${entry.hostElementId}:${entry.linkInstanceId}:${entry.linkedWallId}`;
    if (lookup.has(key)) {
      throw Object.assign(new Error(`Duplicate penetration registration for ${key}.`), { code: 'duplicate_penetration_registration' });
    }
    lookup.set(key, entry);
  }
  const unregisteredHardCollisions = [];
  const registeredPenetrations = [];
  for (const collision of collisions) {
    const key = collision?.linkInstanceId != null
      ? `${collision.hostElementId}:${collision.linkInstanceId}:${collision.candidateElementId}`
      : null;
    if (key && collision.candidateCategory === 'OST_Walls' && lookup.has(key)) {
      registeredPenetrations.push({ collision, registration: lookup.get(key) });
    } else {
      unregisteredHardCollisions.push(collision);
    }
  }
  return {
    passed: unregisteredHardCollisions.length === 0,
    unregisteredHardCollisionCount: unregisteredHardCollisions.length,
    registeredPenetrationCount: registeredPenetrations.length,
    unregisteredHardCollisions,
    registeredPenetrations
  };
}

export function evaluateFloorClearance(elementBottomZMm, floorRecords = [], minClearanceMm = 2200) {
  if (!Number.isFinite(elementBottomZMm) || !Number.isFinite(minClearanceMm) || minClearanceMm <= 0) {
    throw Object.assign(new Error('elementBottomZMm and positive minClearanceMm must be finite.'), { code: 'invalid_clearance_probe' });
  }
  let bestTop = -Infinity;
  let floorSourceCategory = null;
  let floorElementId = null;
  for (const record of floorRecords) {
    if (record?.status !== 'known') continue;
    if (record.builtInCategory && !FLOOR_SUPPORT_CATEGORIES.has(record.builtInCategory)) continue;
    for (const span of record.zSpansMm ?? []) {
      if (!Array.isArray(span) || span.length !== 2 || !Number.isFinite(span[0]) || !Number.isFinite(span[1])) continue;
      if (span[1] <= elementBottomZMm + 1 && span[1] > bestTop) {
        bestTop = span[1];
        floorSourceCategory = record.builtInCategory ?? record.category ?? 'unknown';
        floorElementId = record.linkedElementId ?? null;
      }
    }
  }
  if (!Number.isFinite(bestTop) || !floorSourceCategory) {
    throw Object.assign(new Error('No verified OST_Floors or OST_StructuralFoundation surface hit below target element.'), { code: 'clearance_floor_not_found' });
  }
  const netClearanceMm = elementBottomZMm - bestTop;
  return {
    elementBottomZMm,
    floorTopZMm: bestTop,
    netClearanceMm,
    minClearanceMm,
    passed: netClearanceMm >= minClearanceMm,
    floorSourceCategory,
    floorElementId
  };
}

export function auditSprinklerCompliance(input) {
  if (!input || !Number.isSafeInteger(input.elementId) || input.elementId <= 0 ||
      !Number.isFinite(input.deflectorZMm) || !Number.isFinite(input.branchPipeZMm) || !Number.isFinite(input.axisZ)) {
    throw Object.assign(new Error('Sprinkler compliance requires positive elementId and finite Z coordinates.'), { code: 'invalid_device_compliance_input' });
  }
  const issues = [];
  const kind = String(input.orientationKind ?? '').toLowerCase();
  if (kind === 'upright') {
    if (input.deflectorZMm <= input.branchPipeZMm) issues.push({ code: 'upright_below_pipe', message: 'Upright deflector must sit above branch pipe.' });
    if (input.axisZ < 0.99) issues.push({ code: 'upright_inverted', message: 'Upright deflector axisZ must point upward (>= 0.99).' });
    if (Number.isFinite(input.soffitZMm)) {
      const drop = input.soffitZMm - input.deflectorZMm;
      if (drop < 75 || drop > 150) issues.push({ code: 'upright_soffit_clearance_out_of_range', message: `Soffit-to-deflector drop ${drop.toFixed(1)} mm outside GB 50084 [75, 150] mm.` });
    }
    if (Number.isFinite(input.obstructingDuctWidthMm) && input.obstructingDuctWidthMm > 1200) {
      issues.push({ code: 'wide_duct_requires_pendent', message: 'Obstructing duct width > 1200 mm requires supplemental pendent sprinkler below duct (GB 50084 7.2.3).' });
    }
  } else if (kind === 'pendent') {
    if (input.deflectorZMm >= input.branchPipeZMm) issues.push({ code: 'pendent_above_pipe', message: 'Pendent deflector must sit below branch pipe.' });
    if (input.axisZ > -0.99) issues.push({ code: 'pendent_inverted', message: 'Pendent deflector axisZ must point downward (<= -0.99).' });
    if (Number.isFinite(input.obstructingDuctBottomZMm) && input.deflectorZMm >= input.obstructingDuctBottomZMm) {
      issues.push({ code: 'pendent_not_below_duct', message: 'Supplemental pendent deflector must sit below obstructing duct bottom.' });
    }
  } else {
    throw Object.assign(new Error("orientationKind must be 'upright' or 'pendent'."), { code: 'invalid_device_compliance_input' });
  }
  return { elementId: input.elementId, passed: issues.length === 0, issues };
}

export function auditSmokeDetectorCompliance(input) {
  const toleranceMm = input?.toleranceMm ?? 5;
  if (!input || !Number.isSafeInteger(input.elementId) || input.elementId <= 0 ||
      !Number.isFinite(input.mountBaseZMm) || !Number.isFinite(input.soffitZMm) ||
      !Number.isFinite(input.bodyAxisZ) || !Number.isFinite(toleranceMm) || toleranceMm < 0) {
    throw Object.assign(new Error('Smoke detector compliance requires valid elementId and finite coordinates.'), { code: 'invalid_device_compliance_input' });
  }
  const issues = [];
  if (Math.abs(input.soffitZMm - input.mountBaseZMm) > toleranceMm) {
    issues.push({ code: 'detector_not_flush_with_soffit', message: 'Smoke detector base deviates from soffit beyond tolerance.' });
  }
  if (input.bodyAxisZ > -0.99) {
    issues.push({ code: 'detector_inverted', message: 'Smoke detector body axisZ must face downward (<= -0.99).' });
  }
  return { elementId: input.elementId, passed: issues.length === 0, issues };
}

export function validateValveCompliance(input) {
  const tol = input?.faceToFaceToleranceMm ?? 1;
  if (!input || typeof input.valveTag !== 'string' || !input.valveTag.trim() ||
      !Number.isFinite(input.requiredPnBar) || input.requiredPnBar <= 0 ||
      !Number.isFinite(input.actualPnBar) || input.actualPnBar <= 0 ||
      !Number.isFinite(input.requiredFaceToFaceMm) || input.requiredFaceToFaceMm <= 0 ||
      !Number.isFinite(input.actualFaceToFaceMm) || input.actualFaceToFaceMm <= 0 ||
      !Number.isFinite(tol) || tol < 0) {
    throw Object.assign(new Error('Valve compliance requires positive pressure ratings and face-to-face dimensions.'), { code: 'invalid_valve_compliance' });
  }
  if (input.actualPnBar < input.requiredPnBar) {
    throw Object.assign(new Error(`Valve '${input.valveTag}': PN${input.actualPnBar} cannot substitute for required PN${input.requiredPnBar}.`), { code: 'valve_pressure_rating_insufficient' });
  }
  if (Math.abs(input.actualFaceToFaceMm - input.requiredFaceToFaceMm) > tol) {
    throw Object.assign(new Error(`Valve '${input.valveTag}': face-to-face ${input.actualFaceToFaceMm} mm mismatches required ${input.requiredFaceToFaceMm} mm.`), { code: 'valve_face_to_face_mismatch' });
  }
  return { valveTag: input.valveTag, passed: true };
}

export const mepPenetrationSplitSchema = {
  collisions: z.array(z.object({
    hostElementId: safeId,
    linkInstanceId: safeId.nullable().optional(),
    candidateElementId: safeId,
    candidateCategory: z.string().min(1).max(80),
    volumeMm3: z.number().finite().nonnegative().optional()
  }).strict()).max(1000),
  registry: z.array(z.object({
    penetrationId: z.string().trim().min(1).max(80),
    hostElementId: safeId,
    linkInstanceId: safeId,
    linkedWallId: safeId,
    wallCategory: z.literal('OST_Walls'),
    nonLoadBearingConfirmed: z.literal(true),
    holeCut: z.literal(false),
    linkedModelModified: z.literal(false),
    note: z.string().max(400).optional()
  }).strict()).max(500)
};
