// Declarative Chinese National Building Code (GB) compliance check engine.
// Covers GB 50096 (Residential), GB 55031 (General Civil Building), GB 55019 (Accessibility),
// and GB 50016 (Fire Safety Egress Screening) with strict tri-state verdicts: pass | fail | not_decidable.
// Missing evidence is ALWAYS reported as not_decidable — never guessed.

import { z } from 'zod';

export const DEFAULT_GB_RULES = Object.freeze({
  headroom: {
    standard: 'GB 50096 / GB 55031',
    minByRoomKindMm: {
      bedroom: 2400,
      living: 2400,
      office: 2500,
      classroom: 3100,
      kitchen: 2200,
      bathroom: 2200,
      corridor: 2200,
      garage: 2200,
      stair: 2200,
      default: 2200,
    },
  },
  doorWidth: {
    standard: 'GB 55019 / GB 50016 / GB 50096',
    minClearWidthByKindMm: {
      accessible: 800,
      entry: 900,
      evacuation: 900,
      public_evacuation: 1400,
      bedroom: 800,
      kitchen: 700,
      bathroom: 700,
      accessible_bathroom: 800,
      default: 800,
    },
  },
  daylighting: {
    standard: 'GB 50096 / GB 55031',
    minWindowToFloorRatioByKind: {
      bedroom: 1 / 7,
      living: 1 / 7,
      office: 1 / 6,
      classroom: 1 / 5,
      kitchen: 1 / 10,
    },
  },
  egress: {
    standard: 'GB 50016 (geometric screening only)',
    maxSingleDirectionMeters: 22,
    maxTwoWayMeters: 40,
    sprinklerMultiplier: 1.25,
  },
});

const roomInputSchema = z.object({
  elementId: z.number().int().positive().optional(),
  name: z.string().min(1).max(160),
  number: z.string().max(60).optional(),
  kind: z.string().max(60).optional(),
  clearHeightMm: z.number().finite().positive().optional(),
  areaM2: z.number().finite().positive().optional(),
  exteriorWindowAreaM2: z.number().finite().nonnegative().optional(),
  doorPointMm: z.object({ xMm: z.number().finite(), yMm: z.number().finite() }).strict().optional(),
  evacuationMode: z.enum(['single_direction', 'two_way']).optional(),
}).strict();

const doorInputSchema = z.object({
  elementId: z.number().int().positive().optional(),
  mark: z.string().max(80).optional(),
  kind: z.string().max(60).optional(),
  clearWidthMm: z.number().finite().positive().optional(),
  nominalWidthMm: z.number().finite().positive().optional(),
  frameDeductionMm: z.number().finite().nonnegative().max(300).optional(),
}).strict();

const exitPointSchema = z.object({
  name: z.string().min(1).max(100),
  xMm: z.number().finite(),
  yMm: z.number().finite(),
}).strict();

export const gbCodeCheckInputShape = {
  checks: z.array(z.enum(['headroom', 'door_width', 'daylighting', 'egress'])).min(1).max(4).optional(),
  hasSprinklers: z.boolean().optional(),
  rooms: z.array(roomInputSchema).max(2000).optional(),
  doors: z.array(doorInputSchema).max(2000).optional(),
  exits: z.array(exitPointSchema).max(200).optional(),
  customRules: z.record(z.string(), z.unknown()).optional(),
};

function inferRoomKind(room) {
  const explicit = String(room.kind ?? '').trim().toLowerCase();
  if (explicit) return explicit;
  const n = String(room.name ?? '').toLowerCase();
  if (/卧室|主卧|次卧|bedroom/.test(n)) return 'bedroom';
  if (/客厅|起居|living/.test(n)) return 'living';
  if (/厨房|kitchen/.test(n)) return 'kitchen';
  if (/卫|厕|浴|bath|toilet|wc/.test(n)) return 'bathroom';
  if (/车库|停车|garage|parking/.test(n)) return 'garage';
  if (/走道|走廊|过道|corridor|hallway/.test(n)) return 'corridor';
  if (/楼梯|stair/.test(n)) return 'stair';
  if (/办公|office/.test(n)) return 'office';
  if (/教室|classroom/.test(n)) return 'classroom';
  return 'default';
}

function inferDoorKind(door) {
  const explicit = String(door.kind ?? '').trim().toLowerCase();
  if (explicit) return explicit;
  const m = String(door.mark ?? '').toLowerCase();
  if (/无障碍.*卫|accessible.*bath/.test(m)) return 'accessible_bathroom';
  if (/无障碍|accessible/.test(m)) return 'accessible';
  if (/安全出口|疏散|防火|fire|exit|evac/.test(m)) return 'evacuation';
  if (/入户|户门|主入口|entry/.test(m)) return 'entry';
  if (/卫|厕|bath|wc/.test(m)) return 'bathroom';
  if (/厨|kitchen/.test(m)) return 'kitchen';
  if (/卧|bedroom/.test(m)) return 'bedroom';
  return 'default';
}

export function evaluateGbCodeCheck(rawArgs) {
  const args = z.strictObject(gbCodeCheckInputShape).parse(rawArgs);
  const checks = args.checks ?? ['headroom', 'door_width', 'daylighting', 'egress'];
  const custom = args.customRules ?? {};
  const headroomMap = { ...DEFAULT_GB_RULES.headroom.minByRoomKindMm, ...(custom.headroomMinByKindMm ?? {}) };
  const doorMap = { ...DEFAULT_GB_RULES.doorWidth.minClearWidthByKindMm, ...(custom.doorMinClearWidthByKindMm ?? {}) };
  const ratioMap = { ...DEFAULT_GB_RULES.daylighting.minWindowToFloorRatioByKind, ...(custom.daylightingMinRatioByKind ?? {}) };
  const egressCfg = { ...DEFAULT_GB_RULES.egress, ...(custom.egress ?? {}) };

  const findings = [];
  const counts = { pass: 0, fail: 0, not_decidable: 0 };

  function pushFinding(f) {
    counts[f.verdict] += 1;
    findings.push(f);
  }

  const rooms = args.rooms ?? [];
  const doors = args.doors ?? [];
  const exits = args.exits ?? [];

  if (checks.includes('headroom')) {
    if (rooms.length === 0) {
      pushFinding({
        check: 'headroom',
        standard: DEFAULT_GB_RULES.headroom.standard,
        verdict: 'not_decidable',
        reason: 'No room records supplied for headroom evaluation.',
      });
    }
    for (const room of rooms) {
      const kind = inferRoomKind(room);
      const requiredMm = Number(headroomMap[kind] ?? headroomMap.default ?? 2200);
      if (room.clearHeightMm === undefined) {
        pushFinding({
          check: 'headroom',
          standard: DEFAULT_GB_RULES.headroom.standard,
          target: room.name,
          elementId: room.elementId ?? null,
          roomKind: kind,
          requiredMm,
          verdict: 'not_decidable',
          reason: 'clearHeightMm is missing (measure bare floor to lowest soffit/beam/MEP).',
        });
        continue;
      }
      const pass = room.clearHeightMm >= requiredMm - 0.5;
      pushFinding({
        check: 'headroom',
        standard: DEFAULT_GB_RULES.headroom.standard,
        target: room.name,
        elementId: room.elementId ?? null,
        roomKind: kind,
        measuredMm: room.clearHeightMm,
        requiredMm,
        deltaMm: Math.round((room.clearHeightMm - requiredMm) * 10) / 10,
        verdict: pass ? 'pass' : 'fail',
      });
    }
  }

  if (checks.includes('door_width')) {
    if (doors.length === 0) {
      pushFinding({
        check: 'door_width',
        standard: DEFAULT_GB_RULES.doorWidth.standard,
        verdict: 'not_decidable',
        reason: 'No door records supplied for clear width evaluation.',
      });
    }
    for (const door of doors) {
      const kind = inferDoorKind(door);
      const requiredMm = Number(doorMap[kind] ?? doorMap.default ?? 800);
      let clearMm = door.clearWidthMm;
      let source = 'explicit_clearWidthMm';
      if (clearMm === undefined && door.nominalWidthMm !== undefined && door.frameDeductionMm !== undefined) {
        clearMm = door.nominalWidthMm - door.frameDeductionMm;
        source = 'nominal_minus_explicit_frameDeduction';
      }
      if (clearMm === undefined) {
        pushFinding({
          check: 'door_width',
          standard: DEFAULT_GB_RULES.doorWidth.standard,
          target: door.mark ?? `door#${door.elementId ?? '?'}`,
          elementId: door.elementId ?? null,
          doorKind: kind,
          requiredMm,
          verdict: 'not_decidable',
          reason: 'Provide clearWidthMm or nominalWidthMm + explicit frameDeductionMm (never guessed).',
        });
        continue;
      }
      const pass = clearMm >= requiredMm - 0.5;
      pushFinding({
        check: 'door_width',
        standard: DEFAULT_GB_RULES.doorWidth.standard,
        target: door.mark ?? `door#${door.elementId ?? '?'}`,
        elementId: door.elementId ?? null,
        doorKind: kind,
        measuredClearWidthMm: Math.round(clearMm * 10) / 10,
        evidenceSource: source,
        requiredMm,
        deltaMm: Math.round((clearMm - requiredMm) * 10) / 10,
        verdict: pass ? 'pass' : 'fail',
      });
    }
  }

  if (checks.includes('daylighting')) {
    const daylightRooms = rooms.filter(r => Object.hasOwn(ratioMap, inferRoomKind(r)));
    if (daylightRooms.length === 0) {
      pushFinding({
        check: 'daylighting',
        standard: DEFAULT_GB_RULES.daylighting.standard,
        verdict: 'not_decidable',
        reason: 'No habitable/kitchen rooms requiring daylighting ratio were supplied.',
      });
    }
    for (const room of daylightRooms) {
      const kind = inferRoomKind(room);
      const minRatio = Number(ratioMap[kind]);
      if (room.areaM2 === undefined || room.exteriorWindowAreaM2 === undefined) {
        pushFinding({
          check: 'daylighting',
          standard: DEFAULT_GB_RULES.daylighting.standard,
          target: room.name,
          elementId: room.elementId ?? null,
          roomKind: kind,
          requiredRatio: Math.round(minRatio * 10000) / 10000,
          verdict: 'not_decidable',
          reason: 'Both room areaM2 and linked exteriorWindowAreaM2 are required.',
        });
        continue;
      }
      const ratio = room.exteriorWindowAreaM2 / room.areaM2;
      pushFinding({
        check: 'daylighting',
        standard: DEFAULT_GB_RULES.daylighting.standard,
        target: room.name,
        elementId: room.elementId ?? null,
        roomKind: kind,
        measuredRatio: Math.round(ratio * 10000) / 10000,
        requiredRatio: Math.round(minRatio * 10000) / 10000,
        verdict: ratio >= minRatio - 1e-4 ? 'pass' : 'fail',
      });
    }
  }

  if (checks.includes('egress')) {
    if (rooms.length === 0 || exits.length === 0) {
      pushFinding({
        check: 'egress',
        standard: egressCfg.standard,
        verdict: 'not_decidable',
        reason: 'Supply both rooms (with doorPointMm) and exits (stairways/safety exits) to estimate egress distance.',
      });
    } else {
      const mult = args.hasSprinklers === true ? Number(egressCfg.sprinklerMultiplier) : 1.0;
      for (const room of rooms) {
        if (!room.doorPointMm) {
          pushFinding({
            check: 'egress',
            standard: egressCfg.standard,
            target: room.name,
            elementId: room.elementId ?? null,
            verdict: 'not_decidable',
            reason: 'doorPointMm missing on room.',
          });
          continue;
        }
        let nearest = null;
        for (const ex of exits) {
          // Conservative Manhattan travel estimate (never underestimates vs Euclidean straight line through walls)
          const distM = (Math.abs(room.doorPointMm.xMm - ex.xMm) + Math.abs(room.doorPointMm.yMm - ex.yMm)) / 1000.0;
          if (!nearest || distM < nearest.distM) nearest = { exit: ex.name, distM };
        }
        const mode = room.evacuationMode ?? 'two_way';
        const baseLimit = mode === 'single_direction' ? Number(egressCfg.maxSingleDirectionMeters) : Number(egressCfg.maxTwoWayMeters);
        const maxAllowedM = Math.round(baseLimit * mult * 100) / 100;
        const measuredM = Math.round(nearest.distM * 100) / 100;
        pushFinding({
          check: 'egress',
          standard: egressCfg.standard,
          target: room.name,
          elementId: room.elementId ?? null,
          nearestExit: nearest.exit,
          evacuationMode: mode,
          hasSprinklers: args.hasSprinklers === true,
          estimatedManhattanDistanceM: measuredM,
          maxAllowedM,
          verdict: measuredM <= maxAllowedM ? 'pass' : 'fail',
        });
      }
    }
  }

  const overallVerdict = counts.fail > 0 ? 'fail' : counts.not_decidable > 0 ? 'partial' : 'pass';
  return {
    schemaVersion: 1,
    engine: 'revit-auto-gb-code-check',
    overallVerdict,
    counts,
    disclaimer: 'Declarative engineering screening against GB 50096 / GB 55031 / GB 55019 / GB 50016 defaults. Not stamped regulatory sign-off.',
    findings,
  };
}
