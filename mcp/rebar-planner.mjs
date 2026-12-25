import { z } from 'zod';

const pt3 = z.object({
  xMm: z.number().finite(),
  yMm: z.number().finite(),
  zMm: z.number().finite()
}).strict();

export const rebarPlanInputShape = {
  memberKind: z.enum(['beam', 'column']),
  hostElementId: z.number().int().positive(),
  rebarBarTypeId: z.number().int().positive(),
  stirrupBarTypeId: z.number().int().positive().optional(),
  stirrupShapeId: z.number().int().positive().optional(),
  startMm: pt3,
  endMm: pt3,
  sectionWidthMm: z.number().finite().min(150).max(5000),
  sectionDepthMm: z.number().finite().min(150).max(5000),
  coverMm: z.number().finite().min(15).max(150).default(25),
  mainBarDiameterMm: z.number().finite().min(8).max(50).default(16),
  topBarCount: z.number().int().min(2).max(20).default(2),
  bottomBarCount: z.number().int().min(2).max(20).default(3),
  stirrupDiameterMm: z.number().finite().min(6).max(20).default(8),
  stirrupSpacingMm: z.number().finite().min(50).max(400).default(150),
  minReinforcementRatioPct: z.number().finite().min(0.1).max(6).default(0.2)
};

export function planStructuralRebar(args) {
  const p = z.strictObject(rebarPlanInputShape).parse(args);
  const dx = p.endMm.xMm - p.startMm.xMm;
  const dy = p.endMm.yMm - p.startMm.yMm;
  const dz = p.endMm.zMm - p.startMm.zMm;
  const spanMm = Math.hypot(dx, dy, dz);
  if (spanMm < 100)
    throw Object.assign(new Error('Member span must be at least 100 mm.'), { code: 'invalid_rebar_plan' });

  const innerWidthMm = p.sectionWidthMm - 2 * (p.coverMm + p.stirrupDiameterMm) - p.mainBarDiameterMm;
  const innerDepthMm = p.sectionDepthMm - 2 * (p.coverMm + p.stirrupDiameterMm) - p.mainBarDiameterMm;
  if (innerWidthMm < 40 || innerDepthMm < 40)
    throw Object.assign(new Error('Section dimensions are too small for the requested cover and bar diameters.'), { code: 'invalid_rebar_plan' });

  const minClearSpacing = Math.max(25, p.mainBarDiameterMm);
  const maxBarsPerRow = Math.max(2, Math.floor((innerWidthMm + p.mainBarDiameterMm) / (p.mainBarDiameterMm + minClearSpacing)) + 1);
  const bottomClearSpacing = p.bottomBarCount > 1
    ? (innerWidthMm - (p.bottomBarCount - 1) * p.mainBarDiameterMm) / (p.bottomBarCount - 1)
    : innerWidthMm;
  const topClearSpacing = p.topBarCount > 1
    ? (innerWidthMm - (p.topBarCount - 1) * p.mainBarDiameterMm) / (p.topBarCount - 1)
    : innerWidthMm;

  const singleBarAreaMm2 = Math.PI * (p.mainBarDiameterMm / 2) ** 2;
  const totalMainBars = p.memberKind === 'beam' ? (p.topBarCount + p.bottomBarCount) : (p.topBarCount + p.bottomBarCount);
  const steelAreaMm2 = totalMainBars * singleBarAreaMm2;
  const grossAreaMm2 = p.sectionWidthMm * p.sectionDepthMm;
  const rhoPct = Math.round((steelAreaMm2 / grossAreaMm2) * 10000) / 100;

  const warnings = [];
  if (bottomClearSpacing < minClearSpacing)
    warnings.push({ code: 'bottom_bar_clear_spacing_tight', measuredMm: Math.round(bottomClearSpacing * 10) / 10, requiredMinMm: minClearSpacing, maxBarsPerRow });
  if (topClearSpacing < minClearSpacing)
    warnings.push({ code: 'top_bar_clear_spacing_tight', measuredMm: Math.round(topClearSpacing * 10) / 10, requiredMinMm: minClearSpacing, maxBarsPerRow });
  if (rhoPct < p.minReinforcementRatioPct)
    warnings.push({ code: 'reinforcement_ratio_below_min', measuredPct: rhoPct, minPct: p.minReinforcementRatioPct });

  const ux = dx / spanMm, uy = dy / spanMm, uz = dz / spanMm;
  let nx, ny, nz;
  if (p.memberKind === 'beam') {
    const horizLen = Math.hypot(ux, uy);
    nx = horizLen > 1e-6 ? -uy / horizLen : 0;
    ny = horizLen > 1e-6 ? ux / horizLen : 1;
    nz = 0;
  } else {
    nx = 1; ny = 0; nz = 0;
  }

  const endInset = p.coverMm;
  const trimPt = (base, dirSign) => ({
    xMm: Math.round((base.xMm + dirSign * ux * endInset) * 100) / 100,
    yMm: Math.round((base.yMm + dirSign * uy * endInset) * 100) / 100,
    zMm: Math.round((base.zMm + dirSign * uz * endInset) * 100) / 100
  });
  const sTrim = trimPt(p.startMm, 1);
  const eTrim = trimPt(p.endMm, -1);

  const offsetPt = (pt, lateralMm, verticalMm) => ({
    xMm: Math.round((pt.xMm + nx * lateralMm) * 100) / 100,
    yMm: Math.round((pt.yMm + ny * lateralMm) * 100) / 100,
    zMm: Math.round((pt.zMm + verticalMm) * 100) / 100
  });

  const halfW = innerWidthMm / 2;
  const halfD = innerDepthMm / 2;
  const operations = [];

  operations.push({
    operationType: 'create_rebar_set',
    id: 'main_bottom',
    hostElementId: p.hostElementId,
    rebarBarTypeId: p.rebarBarTypeId,
    curves: [{ start: offsetPt(sTrim, -halfW, -halfD), end: offsetPt(eTrim, -halfW, -halfD) }],
    normal: { x: nx, y: ny, z: nz },
    layoutRule: 'fixed_number',
    quantity: p.bottomBarCount,
    arrayLengthMm: Math.round(innerWidthMm * 100) / 100
  });

  operations.push({
    operationType: 'create_rebar_set',
    id: 'main_top',
    hostElementId: p.hostElementId,
    rebarBarTypeId: p.rebarBarTypeId,
    curves: [{ start: offsetPt(sTrim, -halfW, halfD), end: offsetPt(eTrim, -halfW, halfD) }],
    normal: { x: nx, y: ny, z: nz },
    layoutRule: 'fixed_number',
    quantity: p.topBarCount,
    arrayLengthMm: Math.round(innerWidthMm * 100) / 100
  });

  const stirrupCount = Math.max(2, Math.floor((spanMm - 2 * p.coverMm) / p.stirrupSpacingMm) + 1);
  if (p.stirrupBarTypeId && p.stirrupShapeId) {
    operations.push({
      operationType: 'create_rebar_stirrup',
      id: 'stirrups',
      hostElementId: p.hostElementId,
      rebarBarTypeId: p.stirrupBarTypeId,
      rebarShapeId: p.stirrupShapeId,
      origin: offsetPt(sTrim, -halfW, -halfD),
      xVector: { x: nx, y: ny, z: nz },
      yVector: p.memberKind === 'beam' ? { x: 0, y: 0, z: 1 } : { x: 0, y: 1, z: 0 },
      layoutRule: 'maximum_spacing',
      spacingMm: p.stirrupSpacingMm,
      arrayLengthMm: Math.round((spanMm - 2 * p.coverMm) * 100) / 100
    });
  }

  const mainSteelKg = 0.006165 * p.mainBarDiameterMm ** 2 * ((spanMm - 2 * p.coverMm) / 1000) * totalMainBars;
  const stirrupPerimeterM = (2 * (innerWidthMm + innerDepthMm) + 20 * p.stirrupDiameterMm) / 1000;
  const stirrupSteelKg = 0.006165 * p.stirrupDiameterMm ** 2 * stirrupPerimeterM * stirrupCount;

  return {
    schema: 'revit-auto.rebar-plan/1',
    readOnly: true,
    memberKind: p.memberKind,
    hostElementId: p.hostElementId,
    spanMm: Math.round(spanMm * 10) / 10,
    reinforcementRatioPct: rhoPct,
    bottomClearSpacingMm: Math.round(bottomClearSpacing * 10) / 10,
    topClearSpacingMm: Math.round(topClearSpacing * 10) / 10,
    stirrupCount,
    estimatedSteelKg: Math.round((mainSteelKg + stirrupSteelKg) * 100) / 100,
    warningCount: warnings.length,
    warnings,
    operations,
    note: 'Read-only structural reinforcement layout candidate (not a licensed structural stamp). Preview via revit_plan_create and audit via revit_rebar_audit.'
  };
}
