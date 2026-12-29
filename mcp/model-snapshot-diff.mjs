// Cross-delivery model snapshot storage, element-level diffing, quality trend ledger,
// and candidate Revit view color-override plan generator.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';

const elementSnapSchema = z.object({
  elementId: z.number().int().positive(),
  uniqueId: z.string().min(1).max(120).optional(),
  category: z.string().max(120).optional(),
  builtInCategory: z.string().max(120).optional(),
  type: z.string().max(200).optional(),
  level: z.string().max(120).optional(),
  mark: z.string().max(120).optional(),
  parameters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
}).strict();

const qualityMetricsSchema = z.object({
  warningCount: z.number().int().nonnegative().optional(),
  clashCount: z.number().int().nonnegative().optional(),
  missingCount: z.number().int().nonnegative().optional(),
  healthScore: z.number().finite().min(0).max(100).optional(),
}).strict();

export const modelSnapshotDiffInputShape = {
  operation: z.enum(['save', 'list', 'compare', 'color_plan']),
  snapshotDir: z.string().min(1).max(600).optional(),
  snapshotId: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/).optional(),
  baselineId: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/).optional(),
  currentId: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/).optional(),
  label: z.string().max(160).optional(),
  documentIdentity: z.string().max(200).optional(),
  documentRevision: z.number().int().nonnegative().optional(),
  elements: z.array(elementSnapSchema).max(50000).optional(),
  quality: qualityMetricsSchema.optional(),
  viewId: z.number().int().positive().optional(),
  maxDiffItems: z.number().int().min(1).max(1000).optional(),
};

function stableKey(el) {
  return el.uniqueId ? `uid:${el.uniqueId}` : `id:${el.elementId}`;
}

function diffElement(prev, next) {
  const changes = [];
  for (const field of ['category', 'builtInCategory', 'type', 'level', 'mark']) {
    if ((prev[field] ?? null) !== (next[field] ?? null)) {
      changes.push({ field, before: prev[field] ?? null, after: next[field] ?? null });
    }
  }
  const pPrev = prev.parameters ?? {};
  const pNext = next.parameters ?? {};
  const paramKeys = new Set([...Object.keys(pPrev), ...Object.keys(pNext)]);
  for (const k of [...paramKeys].sort()) {
    if ((pPrev[k] ?? null) !== (pNext[k] ?? null)) {
      changes.push({ field: `param:${k}`, before: pPrev[k] ?? null, after: pNext[k] ?? null });
    }
  }
  return changes;
}

function readSnapshot(dir, snapshotId) {
  const fp = path.join(dir, `${snapshotId}.snapshot.json`);
  if (!fs.existsSync(fp)) {
    throw Object.assign(new Error(`Snapshot "${snapshotId}" not found in ${dir}.`), { code: 'snapshot_not_found' });
  }
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}

export function handleModelSnapshotDiff(rawArgs, { defaultDir }) {
  const args = z.strictObject(modelSnapshotDiffInputShape).parse(rawArgs);
  const dir = path.resolve(args.snapshotDir ?? defaultDir);

  if (args.operation === 'save') {
    if (!args.snapshotId || !Array.isArray(args.elements)) {
      throw Object.assign(new Error('save requires snapshotId and elements array.'), { code: 'invalid_snapshot_input' });
    }
    fs.mkdirSync(dir, { recursive: true });
    const savedAtUtc = new Date().toISOString();
    const payload = {
      schemaVersion: 1,
      snapshotId: args.snapshotId,
      label: args.label ?? args.snapshotId,
      savedAtUtc,
      documentIdentity: args.documentIdentity ?? null,
      documentRevision: args.documentRevision ?? null,
      elementCount: args.elements.length,
      quality: args.quality ?? null,
      elements: args.elements,
    };
    const digest = createHash('sha256').update(JSON.stringify(args.elements)).digest('hex');
    payload.elementsSha256 = digest;
    const fp = path.join(dir, `${args.snapshotId}.snapshot.json`);
    fs.writeFileSync(fp, JSON.stringify(payload, null, 2), 'utf8');
    return {
      schemaVersion: 1,
      operation: 'save',
      snapshotId: args.snapshotId,
      filePath: fp,
      elementCount: args.elements.length,
      elementsSha256: digest,
      quality: payload.quality,
      savedAtUtc,
    };
  }

  if (args.operation === 'list') {
    if (!fs.existsSync(dir)) return { schemaVersion: 1, operation: 'list', snapshots: [], qualityTrend: [] };
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.snapshot.json')).sort();
    const snapshots = files.map(f => {
      const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      return {
        snapshotId: s.snapshotId,
        label: s.label,
        savedAtUtc: s.savedAtUtc,
        documentIdentity: s.documentIdentity,
        documentRevision: s.documentRevision,
        elementCount: s.elementCount,
        quality: s.quality ?? null,
      };
    }).sort((a, b) => String(a.savedAtUtc).localeCompare(String(b.savedAtUtc)));
    const qualityTrend = snapshots.filter(s => s.quality).map(s => ({
      snapshotId: s.snapshotId,
      savedAtUtc: s.savedAtUtc,
      ...s.quality,
    }));
    return { schemaVersion: 1, operation: 'list', totalCount: snapshots.length, snapshots, qualityTrend };
  }

  if (!args.baselineId || !args.currentId) {
    throw Object.assign(new Error(`${args.operation} requires baselineId and currentId.`), { code: 'invalid_snapshot_input' });
  }

  const base = readSnapshot(dir, args.baselineId);
  const curr = readSnapshot(dir, args.currentId);
  const baseMap = new Map(base.elements.map(e => [stableKey(e), e]));
  const currMap = new Map(curr.elements.map(e => [stableKey(e), e]));
  const cap = args.maxDiffItems ?? 200;

  const added = [];
  const deleted = [];
  const modified = [];
  const byCategoryDelta = {};
  const bump = (cat, bucket) => {
    const k = cat || 'Uncategorized';
    if (!byCategoryDelta[k]) byCategoryDelta[k] = { added: 0, deleted: 0, modified: 0 };
    byCategoryDelta[k][bucket] += 1;
  };

  for (const [key, el] of currMap.entries()) {
    const prev = baseMap.get(key);
    if (!prev) {
      bump(el.builtInCategory ?? el.category, 'added');
      added.push({ elementId: el.elementId, uniqueId: el.uniqueId ?? null, category: el.builtInCategory ?? el.category ?? null, type: el.type ?? null });
    } else {
      const changes = diffElement(prev, el);
      if (changes.length > 0) {
        bump(el.builtInCategory ?? el.category, 'modified');
        modified.push({ elementId: el.elementId, uniqueId: el.uniqueId ?? null, category: el.builtInCategory ?? el.category ?? null, changes });
      }
    }
  }
  for (const [key, prev] of baseMap.entries()) {
    if (!currMap.has(key)) {
      bump(prev.builtInCategory ?? prev.category, 'deleted');
      deleted.push({ elementId: prev.elementId, uniqueId: prev.uniqueId ?? null, category: prev.builtInCategory ?? prev.category ?? null, type: prev.type ?? null });
    }
  }

  const qualityDelta = (base.quality && curr.quality) ? {
    warningDelta: (curr.quality.warningCount ?? 0) - (base.quality.warningCount ?? 0),
    clashDelta: (curr.quality.clashCount ?? 0) - (base.quality.clashCount ?? 0),
    missingDelta: (curr.quality.missingCount ?? 0) - (base.quality.missingCount ?? 0),
    healthScoreDelta: (curr.quality.healthScore !== undefined && base.quality.healthScore !== undefined)
      ? Math.round((curr.quality.healthScore - base.quality.healthScore) * 10) / 10 : null,
  } : null;

  const summary = {
    baselineId: args.baselineId,
    currentId: args.currentId,
    baselineCount: base.elementCount,
    currentCount: curr.elementCount,
    addedCount: added.length,
    deletedCount: deleted.length,
    modifiedCount: modified.length,
    unchangedCount: curr.elementCount - added.length - modified.length,
    byCategoryDelta,
    qualityDelta,
  };

  if (args.operation === 'compare') {
    return {
      schemaVersion: 1,
      operation: 'compare',
      summary,
      added: added.slice(0, cap),
      deleted: deleted.slice(0, cap),
      modified: modified.slice(0, cap),
      truncated: added.length > cap || deleted.length > cap || modified.length > cap,
    };
  }

  // color_plan: build review-ready set_view_filter_override / graphic override operations (never writes directly)
  if (!args.viewId) {
    throw Object.assign(new Error('color_plan requires target viewId.'), { code: 'invalid_snapshot_input' });
  }
  const candidateOperations = [];
  if (added.length > 0) {
    candidateOperations.push({
      operationType: 'set_element_graphic_override',
      viewId: args.viewId,
      elementIds: added.slice(0, 500).map(x => x.elementId),
      color: { red: 34, green: 197, blue: 94 },
      label: `Added vs ${args.baselineId}`,
    });
  }
  if (modified.length > 0) {
    candidateOperations.push({
      operationType: 'set_element_graphic_override',
      viewId: args.viewId,
      elementIds: modified.slice(0, 500).map(x => x.elementId),
      color: { red: 245, green: 158, blue: 11 },
      label: `Modified vs ${args.baselineId}`,
    });
  }
  return {
    schemaVersion: 1,
    operation: 'color_plan',
    readOnlyCandidate: true,
    viewId: args.viewId,
    summary,
    legend: { added: '#22C55E (green)', modified: '#F59E0B (amber)', deletedCount: deleted.length },
    candidateOperations,
  };
}
