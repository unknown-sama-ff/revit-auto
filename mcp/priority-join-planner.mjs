import { z } from 'zod';
import { validateOperations } from './workflows.mjs';

const category = z.string().trim().min(1).max(120);
const member = z.object({
  elementId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  category, materialClass: z.string().trim().min(1).max(120).optional()
}).strict();
const pair = z.object({
  first: member, second: member, alreadyJoined: z.boolean().optional(), firstIsCutting: z.boolean().optional()
}).strict();
const defaults = ['OST_StructuralColumns', 'OST_StructuralFraming', 'OST_Floors', 'OST_Walls'];

export const priorityJoinPlanSchema = z.object({
  pairs: z.array(pair).min(1).max(1000),
  priorityOrder: z.array(category).min(1).max(256).optional()
}).strict();

export function buildPriorityJoinPlan(input) {
  const { pairs, priorityOrder = defaults.slice() } = priorityJoinPlanSchema.parse(input);
  const ranks = new Map(priorityOrder.map((name, index) => [name, index]));
  if (ranks.size !== priorityOrder.length) throw new Error('Duplicate category in priorityOrder.');
  const operations = [], ambiguousPairs = [], seen = new Set(), categories = new Map();
  let alreadySatisfiedCount = 0;
  for (const row of pairs) {
    const { first, second, alreadyJoined, firstIsCutting } = row;
    const a = first.elementId, b = second.elementId;
    if (a === b) throw new Error('Join pair must specify distinct elements.');
    const key = Math.min(a, b) + ':' + Math.max(a, b);
    if (seen.has(key)) throw new Error('Duplicate join pair: ' + key);
    seen.add(key);
    for (const element of [first, second]) {
      if (categories.has(element.elementId) && categories.get(element.elementId) !== element.category)
        throw new Error('Conflicting category for element ' + element.elementId);
      categories.set(element.elementId, element.category);
    }
    const left = ranks.get(first.category), right = ranks.get(second.category);
    if (left === undefined || right === undefined || left === right) {
      ambiguousPairs.push({ ...row, reason: left === undefined || right === undefined ? 'unranked_category' : 'equal_priority' });
      continue;
    }
    const firstWins = left < right;
    if (alreadyJoined === true && firstIsCutting === firstWins) {
      alreadySatisfiedCount++;
      continue;
    }
    operations.push({
      operationType: 'join_geometry', id: 'priorityJoin' + (operations.length + 1),
      firstElementId: firstWins ? a : b, secondElementId: firstWins ? b : a,
      action: 'ensure_first_cuts', ignoreAlreadyJoined: true, skipIfUnjoinable: true
    });
  }
  if (operations.length) validateOperations(operations);
  return { priorityOrder, pairCount: pairs.length, alreadySatisfiedCount, ambiguousPairs, operations };
}
