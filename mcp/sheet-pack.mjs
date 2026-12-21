import { z } from 'zod';
import { validateOperations } from './workflows.mjs';

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const coordinate = z.number().finite().min(-1e8).max(1e8);
const length = z.number().finite().positive().max(2e8);
const padding = z.number().finite().nonnegative().max(2e8);
const bounds = z.object({ minX: coordinate, minY: coordinate, maxX: coordinate, maxY: coordinate })
  .strict().refine(b => b.maxX > b.minX && b.maxY > b.minY, 'Empty or reversed rectangle.');
const item = z.object({
  viewId: id, viewportId: id.optional(), widthMm: length, heightMm: length,
  titleHeightMm: padding.default(12), priority: z.number().finite().default(0)
}).strict();
export const sheetPackSchema = z.object({
  sheetId: id, usableBoundsMm: bounds, blockedRegionsMm: z.array(bounds).max(16).default([]),
  marginMm: padding.default(15), gapMm: padding.default(12), items: z.array(item).min(1).max(64)
}).strict();

const area = row => row.widthMm * (row.heightMm + row.titleHeightMm);
const compare = (a, b) => b.priority - a.priority || area(b) - area(a) ||
  b.heightMm - a.heightMm || a.viewId - b.viewId;
const intersects = (a, b) => a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY;
const ascending = (a, b) => a - b;

// Bottom-left shelf search. Only the margin or an obstacle edge can start
// a left/down-tight shelf, including shelves inside holes between blockers.
function fit(row, frame, exclusions) {
  const xs = new Set([frame.minX]), ys = new Set([frame.minY]);
  for (const box of exclusions) {
    if (box.maxX > frame.minX) xs.add(box.maxX);
    if (box.maxY > frame.minY) ys.add(box.maxY);
  }
  const starts = [...xs].sort(ascending);
  for (const minY of [...ys].sort(ascending)) {
    const maxY = minY + row.titleHeightMm + row.heightMm;
    if (maxY > frame.maxY) break;
    for (const minX of starts) {
      const maxX = minX + row.widthMm;
      if (maxX > frame.maxX) break;
      const box = { minX, minY, maxX, maxY };
      if (maxX > minX && maxY > minY && !exclusions.some(other => intersects(box, other))) return box;
    }
  }
  return null;
}

export function buildSheetPackPlan(input) {
  const { sheetId, usableBoundsMm: b, blockedRegionsMm, marginMm: margin, gapMm: gap, items } = sheetPackSchema.parse(input);
  const frame = { minX: b.minX + margin, minY: b.minY + margin, maxX: b.maxX - margin, maxY: b.maxY - margin };
  const ids = [sheetId, ...items.map(row => row.viewId), ...items.flatMap(row => row.viewportId ? [row.viewportId] : [])];
  if (ids.length !== new Set(ids).size) throw new Error('Sheet, view and viewport IDs must be distinct.');
  const placements = [], overflowItems = [], operations = [], exclusions = [...blockedRegionsMm];
  let used = 0;
  for (const row of items.sort(compare)) {
    const boxMm = fit(row, frame, exclusions);
    if (!boxMm) {
      overflowItems.push({ ...row, reason: 'insufficient_free_space' });
      continue;
    }
    // Revit places the viewport body, not the title-inclusive envelope.
    const { minX, minY, maxX, maxY } = boxMm;
    const centerMm = { xMm: minX + row.widthMm / 2, yMm: minY + row.titleHeightMm + row.heightMm / 2 };
    placements.push({ ...row, centerMm, boxMm });
    used += area(row);
    exclusions.push({ minX: minX - gap, minY: minY - gap, maxX: maxX + gap, maxY: maxY + gap });
    operations.push({
      id: 'sheetPack' + placements.length, sheetId, viewId: row.viewId, ...centerMm, zMm: 0,
      ...(row.viewportId ? { operationType: 'move_drawing_placement', placementId: row.viewportId } :
        { operationType: 'place_viewport' })
    });
  }
  if (operations.length) validateOperations(operations);
  const sheetArea = (b.maxX - b.minX) * (b.maxY - b.minY);
  return { sheetId, placements, overflowItems, utilizationRatio: sheetArea > 0 ? Math.min(1, used / sheetArea) : 0, operations };
}
