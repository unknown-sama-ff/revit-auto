import { z } from 'zod';

const pt3 = z.object({
  xMm: z.number().finite(),
  yMm: z.number().finite(),
  zMm: z.number().finite()
}).strict();

const fixtureSchema = z.object({
  fixtureElementId: z.number().int().positive(),
  fixtureKind: z.enum(['wc', 'lavatory', 'sink', 'floor_drain', 'urinal', 'shower', 'generic']),
  service: z.enum(['sanitary_drain', 'cold_water', 'hot_water', 'vent']),
  outletPointMm: pt3,
  diameterMm: z.number().finite().positive().max(300).optional(),
  includeTrap: z.boolean().optional(),
  trapDropMm: z.number().finite().min(50).max(500).optional()
}).strict();

const mainPipeSchema = z.object({
  elementId: z.number().int().positive(),
  startMm: pt3,
  endMm: pt3,
  diameterMm: z.number().finite().positive().max(1000)
}).strict();

export const mepFixtureConnectInputShape = {
  levelId: z.number().int().positive(),
  pipeTypeId: z.number().int().positive(),
  systemTypeId: z.number().int().positive(),
  fixtures: z.array(fixtureSchema).min(1).max(100),
  targetMain: mainPipeSchema,
  slopeRatio: z.number().finite().min(0).max(0.1).optional(),
  minClearHeadroomMm: z.number().finite().min(1800).max(6000).optional(),
  floorElevationMm: z.number().finite().optional()
};

function projectOntoSegmentXY(pt, a, b) {
  const dx = b.xMm - a.xMm;
  const dy = b.yMm - a.yMm;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return { xMm: a.xMm, yMm: a.yMm, zMm: a.zMm, t: 0 };
  const t = Math.max(0, Math.min(1, ((pt.xMm - a.xMm) * dx + (pt.yMm - a.yMm) * dy) / lenSq));
  return {
    xMm: a.xMm + dx * t,
    yMm: a.yMm + dy * t,
    zMm: a.zMm + (b.zMm - a.zMm) * t,
    t
  };
}

export function planMepFixtureConnections(args) {
  const parsed = z.strictObject(mepFixtureConnectInputShape).parse(args);
  const defaultSlope = parsed.slopeRatio ?? 0.02;
  const minHeadroom = parsed.minClearHeadroomMm ?? 2200;
  const floorZ = parsed.floorElevationMm ?? 0;

  const operations = [];
  const summaryRows = [];
  const warnings = [];

  for (let i = 0; i < parsed.fixtures.length; i++) {
    const fx = parsed.fixtures[i];
    const isGravity = fx.service === 'sanitary_drain';
    const dia = fx.diameterMm ?? (fx.fixtureKind === 'wc' ? 110 : isGravity ? 50 : 25);
    const useTrap = fx.includeTrap ?? (isGravity && fx.fixtureKind !== 'wc');
    const trapDrop = fx.trapDropMm ?? 150;
    const slope = isGravity ? defaultSlope : 0;

    const proj = projectOntoSegmentXY(fx.outletPointMm, parsed.targetMain.startMm, parsed.targetMain.endMm);
    const horizDistMm = Math.hypot(proj.xMm - fx.outletPointMm.xMm, proj.yMm - fx.outletPointMm.yMm);

    const dropStart = fx.outletPointMm;
    const branchStartZ = isGravity
      ? dropStart.zMm - (useTrap ? trapDrop : 0)
      : dropStart.zMm;
    const branchStart = { xMm: dropStart.xMm, yMm: dropStart.yMm, zMm: Math.round(branchStartZ * 100) / 100 };
    const requiredDropMm = horizDistMm * slope;
    const branchEndZ = isGravity
      ? Math.min(branchStart.zMm - requiredDropMm, proj.zMm)
      : proj.zMm;
    const branchEnd = {
      xMm: Math.round(proj.xMm * 100) / 100,
      yMm: Math.round(proj.yMm * 100) / 100,
      zMm: Math.round(branchEndZ * 100) / 100
    };

    if (isGravity && branchStart.zMm < proj.zMm) {
      warnings.push({
        fixtureElementId: fx.fixtureElementId,
        code: 'gravity_invert_below_main',
        message: `Fixture ${fx.fixtureElementId} branch invert (${branchStart.zMm} mm) is below target main (${proj.zMm} mm); gravity drainage requires lowering the main or using a pump.`
      });
    }

    const lowestZ = Math.min(branchStart.zMm, branchEnd.zMm) - dia / 2;
    const headroomBelow = lowestZ - floorZ;
    if (lowestZ > floorZ && headroomBelow < minHeadroom && lowestZ > floorZ + 1200) {
      warnings.push({
        fixtureElementId: fx.fixtureElementId,
        code: 'headroom_below_minimum',
        measuredHeadroomMm: Math.round(headroomBelow),
        requiredMinMm: minHeadroom
      });
    }

    const tag = `fx${i + 1}`;
    if (useTrap && Math.abs(dropStart.zMm - branchStart.zMm) >= 10) {
      operations.push({
        operationType: 'create_pipe',
        id: `${tag}_drop`,
        pipeTypeId: parsed.pipeTypeId,
        systemTypeId: parsed.systemTypeId,
        levelId: parsed.levelId,
        diameterMm: dia,
        start: dropStart,
        end: branchStart
      });
    }

    if (horizDistMm >= 10) {
      operations.push({
        operationType: 'create_pipe',
        id: `${tag}_branch`,
        pipeTypeId: parsed.pipeTypeId,
        systemTypeId: parsed.systemTypeId,
        levelId: parsed.levelId,
        diameterMm: dia,
        start: branchStart,
        end: branchEnd
      });
    }

    if (Math.abs(branchEnd.zMm - proj.zMm) >= 10) {
      operations.push({
        operationType: 'create_pipe',
        id: `${tag}_tie_riser`,
        pipeTypeId: parsed.pipeTypeId,
        systemTypeId: parsed.systemTypeId,
        levelId: parsed.levelId,
        diameterMm: dia,
        start: branchEnd,
        end: { xMm: branchEnd.xMm, yMm: branchEnd.yMm, zMm: Math.round(proj.zMm * 100) / 100 }
      });
    }

    summaryRows.push({
      fixtureElementId: fx.fixtureElementId,
      fixtureKind: fx.fixtureKind,
      service: fx.service,
      diameterMm: dia,
      includeTrap: useTrap,
      slopeRatio: slope,
      horizontalRunMm: Math.round(horizDistMm * 10) / 10,
      tieInPointMm: { xMm: branchEnd.xMm, yMm: branchEnd.yMm, zMm: Math.round(proj.zMm * 100) / 100 }
    });
  }

  return {
    schema: 'revit-auto.mep-fixture-connect-plan/1',
    readOnly: true,
    fixtureCount: parsed.fixtures.length,
    targetMainElementId: parsed.targetMain.elementId,
    operationCount: operations.length,
    warningCount: warnings.length,
    warnings,
    fixtures: summaryRows,
    operations,
    note: 'Candidate plumbing/MEP fixture branch plan. Preview via revit_plan_create and verify slope/clashes natively.'
  };
}
