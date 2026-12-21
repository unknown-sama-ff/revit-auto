import { z } from 'zod';

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const step = z.string().min(1).max(80).refine(value => value.trim().length > 0);
const common = { id: step.optional(), dependencies: z.array(step).max(1000).optional() };
const mm = z.number().finite();
const finishes = z.object({
  ...common, operationType: z.literal('create_room_finishes'), roomId: id,
  floorFinish: z.object({ floorTypeId: id, heightOffsetMm: mm.optional() }).strict().optional(),
  wallFinish: z.object({
    wallTypeId: id, heightMm: mm.positive(), baseOffsetMm: mm.optional(), joinToHostWall: z.boolean().optional()
  }).strict().optional()
}).strict().refine(row => !!(row.floorFinish || row.wallFinish), 'At least one finish is required.');

function split(wall) {
  return z.object({
    ...common, operationType: z.literal(wall ? 'split_multilayer_wall' : 'split_multilayer_floor'),
    elementId: id, coreTypeId: id,
    finishLayers: z.array(z.object({
      side: wall ? z.enum(['exterior', 'interior']) : z.enum(['top', 'bottom']),
      typeId: id, offsetFromCoreMm: mm.nonnegative().optional()
    }).strict()).min(1).max(6),
    ...(wall ? { joinFinishToCore: z.boolean().optional() } : {})
  }).strict();
}

const excavation = z.object({
  ...common, operationType: z.literal('excavate_toposolid'), toposolidId: id, cutterElementId: id
}).strict().refine(row => row.toposolidId !== row.cutterElementId, 'Self-excavation is not permitted.');
const operations = new Map([
  ['create_room_finishes', finishes], ['split_multilayer_wall', split(true)],
  ['split_multilayer_floor', split(false)], ['excavate_toposolid', excavation]
]);
export const archFinishSiteOperations = new Set(operations.keys());
export function validateArchitectureFinishSiteOperation(op) {
  const schema = operations.get(op?.operationType);
  if (!schema) throw new Error('Unsupported architecture finish/site operation.');
  return schema.parse(op);
}

const coordinate = mm.min(-1e6).max(1e6);
const spacing = mm.positive().max(100000);
const legend = z.object({
  ...common, operationType: z.literal('create_family_legend'),
  sourceLegendViewId: id, templateComponentId: id,
  newLegendName: z.string().min(1).max(255).refine(value => value === value.trim() &&
    !/[\p{Cc}{}\[\]|;<>?`~:\\]/u.test(value), 'Invalid legend name.'),
  familyTypeIds: z.array(id).min(1).max(50).refine(ids => new Set(ids).size === ids.length, 'Duplicate type ID.'),
  textTypeId: id.optional(), columns: z.number().int().min(1).max(10).optional(),
  columnSpacingMm: spacing.optional(), rowSpacingMm: spacing.optional(),
  originMm: z.object({ xMm: coordinate, yMm: coordinate }).strict().optional(),
  viewDirection: z.enum(['plan', 'front', 'back']).optional()
}).strict().refine(row => row.sourceLegendViewId !== row.templateComponentId, 'Legend and example must be distinct.');
export function validateLegendGenerationOperation(op) { return legend.parse(op); }
