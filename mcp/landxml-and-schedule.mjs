import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
  parseTagValue: false
});

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

// Monotone chain 2D convex hull for Toposolid outer boundary
function convexHull2D(pts) {
  const unique = [];
  const seen = new Set();
  for (const p of pts) {
    const k = `${Math.round(p.xMm * 10)},${Math.round(p.yMm * 10)}`;
    if (!seen.has(k)) { seen.add(k); unique.push(p); }
  }
  if (unique.length < 3) return unique;
  unique.sort((a, b) => a.xMm !== b.xMm ? a.xMm - b.xMm : a.yMm - b.yMm);
  const cross = (o, a, b) => (a.xMm - o.xMm) * (b.yMm - o.yMm) - (a.yMm - o.yMm) * (b.xMm - o.xMm);
  const lower = [];
  for (const p of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = unique.length - 1; i >= 0; i--) {
    const p = unique[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

// 1. LandXML TIN -> Toposolid Candidate Plan
export const landXmlToposolidInputShape = {
  landXmlPath: z.string().min(1).max(4096),
  surfaceName: z.string().min(1).max(160).optional(),
  toposolidTypeId: z.number().int().positive().optional(),
  levelId: z.number().int().positive().optional(),
  originShiftMm: z.object({ xMm: z.number().finite(), yMm: z.number().finite(), zMm: z.number().finite() }).strict().optional(),
  maxPoints: z.number().int().min(3).max(20000).default(5000)
};

export function planLandXmlToposolid(args) {
  const p = z.strictObject(landXmlToposolidInputShape).parse(args);
  if (!path.isAbsolute(p.landXmlPath))
    throw Object.assign(new Error('landXmlPath must be an absolute path.'), { code: 'invalid_landxml' });

  const raw = fs.readFileSync(p.landXmlPath, 'utf8');
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  const doc = xmlParser.parse(raw);
  const root = doc?.LandXML;
  if (!root) throw Object.assign(new Error('File is not a valid LandXML document.'), { code: 'invalid_landxml' });

  let scaleToMm = 1000.0;
  const metricUnit = root.Units?.Metric?.['@_linearUnit']?.toLowerCase();
  const imperialUnit = root.Units?.Imperial?.['@_linearUnit']?.toLowerCase();
  if (metricUnit === 'millimeter' || metricUnit === 'millimeters') scaleToMm = 1.0;
  else if (metricUnit === 'centimeter' || metricUnit === 'centimeters') scaleToMm = 10.0;
  else if (imperialUnit === 'foot' || imperialUnit === 'ussurveyfoot') scaleToMm = 304.8;

  const surfaces = asArray(root.Surfaces?.Surface);
  if (surfaces.length === 0)
    throw Object.assign(new Error('No <Surface> elements found in LandXML.'), { code: 'invalid_landxml' });

  const chosen = p.surfaceName
    ? surfaces.find(s => String(s?.['@_name'] ?? '').trim() === p.surfaceName.trim())
    : surfaces[0];
  if (!chosen)
    throw Object.assign(new Error(`Surface '${p.surfaceName}' not found in LandXML.`), { code: 'invalid_landxml' });

  const def = chosen.Definition;
  const rawPnts = asArray(def?.Pnts?.P);
  const shift = p.originShiftMm ?? { xMm: 0, yMm: 0, zMm: 0 };
  const pointMap = new Map();
  for (const pt of rawPnts) {
    const id = String(pt?.['@_id'] ?? '');
    const text = typeof pt === 'string' ? pt : String(pt?.['#text'] ?? '');
    const parts = text.trim().split(/\s+/).map(Number);
    // LandXML convention: Northing (Y), Easting (X), Elevation (Z)
    if (parts.length < 3 || !parts.every(Number.isFinite)) continue;
    const [northing, easting, elev] = parts;
    const entry = {
      id,
      xMm: Math.round((easting * scaleToMm - shift.xMm) * 100) / 100,
      yMm: Math.round((northing * scaleToMm - shift.yMm) * 100) / 100,
      zMm: Math.round((elev * scaleToMm - shift.zMm) * 100) / 100
    };
    pointMap.set(id, entry);
  }

  // Keep only points referenced by visible faces when faces exist
  const rawFaces = asArray(def?.Faces?.F);
  const usedIds = new Set();
  for (const f of rawFaces) {
    if (f?.['@_i'] === '1') continue; // invisible face
    const text = typeof f === 'string' ? f : String(f?.['#text'] ?? '');
    for (const tok of text.trim().split(/\s+/)) if (tok) usedIds.add(tok);
  }

  let points = usedIds.size > 0
    ? [...usedIds].map(id => pointMap.get(id)).filter(Boolean)
    : [...pointMap.values()];
  const truncated = points.length > p.maxPoints;
  if (truncated) points = points.slice(0, p.maxPoints);
  if (points.length < 3)
    throw Object.assign(new Error('LandXML surface has fewer than 3 valid points.'), { code: 'invalid_landxml' });

  const boundary = convexHull2D(points).map(pt => ({ xMm: pt.xMm, yMm: pt.yMm }));
  const operations = p.toposolidTypeId && p.levelId
    ? [{
      operationType: 'create_toposolid',
      toposolidTypeId: p.toposolidTypeId,
      levelId: p.levelId,
      boundary,
      points: points.map(pt => ({ xMm: pt.xMm, yMm: pt.yMm, zMm: pt.zMm }))
    }]
    : [];

  return {
    schema: 'revit-auto.landxml-toposolid-plan/1',
    readOnly: true,
    landXmlPath: p.landXmlPath,
    sha256,
    surfaceName: String(chosen['@_name'] ?? 'unnamed'),
    scaleToMm,
    pointCount: points.length,
    truncated,
    boundaryPointCount: boundary.length,
    boundary,
    elevationRangeMm: {
      minZMm: Math.min(...points.map(pt => pt.zMm)),
      maxZMm: Math.max(...points.map(pt => pt.zMm))
    },
    operations
  };
}

// 2. 4D Schedule Linker (MS Project MSPDI XML or CSV -> set_parameter plan)
export const schedule4dLinkInputShape = {
  schedulePath: z.string().min(1).max(4096),
  elements: z.array(z.object({
    elementId: z.number().int().positive(),
    expectedUniqueId: z.string().min(1).optional(),
    wbsCode: z.string().min(1).max(120)
  }).strict()).min(1).max(5000),
  taskParameterName: z.string().min(1).max(120).default('Comments'),
  startDateParameterName: z.string().min(1).max(120).optional(),
  finishDateParameterName: z.string().min(1).max(120).optional()
};

function parseScheduleTasks(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  const ext = path.extname(filePath).toLowerCase();
  const tasks = [];

  if (ext === '.xml') {
    const parsed = xmlParser.parse(raw);
    const rawTasks = asArray(parsed?.Project?.Tasks?.Task);
    for (const t of rawTasks) {
      const code = String(t?.WBS ?? t?.OutlineNumber ?? t?.UID ?? '').trim();
      const name = String(t?.Name ?? '').trim();
      if (!code || !name) continue;
      tasks.push({
        wbsCode: code,
        name,
        startDate: String(t?.Start ?? '').slice(0, 10) || null,
        finishDate: String(t?.Finish ?? '').slice(0, 10) || null
      });
    }
    return { format: 'mspdi_xml', sha256, tasks };
  }

  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return { format: 'csv', sha256, tasks: [] };
  const headers = lines[0].split(',').map(h => h.trim().toLowerCase());
  const codeIdx = headers.findIndex(h => ['wbs', 'wbscode', 'taskcode', 'code'].includes(h));
  const nameIdx = headers.findIndex(h => ['name', 'taskname', 'task'].includes(h));
  const startIdx = headers.findIndex(h => ['start', 'startdate', 'planstart'].includes(h));
  const finishIdx = headers.findIndex(h => ['finish', 'finishdate', 'end', 'enddate'].includes(h));
  if (codeIdx < 0) throw Object.assign(new Error('Schedule CSV requires a wbs/wbsCode/taskCode/code column.'), { code: 'invalid_schedule_4d' });

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map(c => c.trim());
    const code = cols[codeIdx];
    if (!code) continue;
    tasks.push({
      wbsCode: code,
      name: nameIdx >= 0 ? (cols[nameIdx] ?? code) : code,
      startDate: startIdx >= 0 ? (cols[startIdx] || null) : null,
      finishDate: finishIdx >= 0 ? (cols[finishIdx] || null) : null
    });
  }
  return { format: 'csv', sha256, tasks };
}

export function planSchedule4dLink(args) {
  const p = z.strictObject(schedule4dLinkInputShape).parse(args);
  if (!path.isAbsolute(p.schedulePath))
    throw Object.assign(new Error('schedulePath must be an absolute path.'), { code: 'invalid_schedule_4d' });

  const { format, sha256, tasks } = parseScheduleTasks(p.schedulePath);
  const taskMap = new Map(tasks.map(t => [t.wbsCode.toLowerCase(), t]));

  const operations = [];
  const unmatchedElements = [];
  let matchedCount = 0;

  for (const el of p.elements) {
    const task = taskMap.get(el.wbsCode.trim().toLowerCase());
    if (!task) {
      unmatchedElements.push({ elementId: el.elementId, wbsCode: el.wbsCode });
      continue;
    }
    matchedCount++;
    const guard = el.expectedUniqueId ? { expectedUniqueId: el.expectedUniqueId } : {};
    operations.push({
      operationType: 'set_parameter',
      elementId: el.elementId,
      parameter: p.taskParameterName,
      value: `${task.wbsCode} | ${task.name}${task.startDate && task.finishDate ? ` (${task.startDate}..${task.finishDate})` : ''}`,
      ...guard
    });
    if (p.startDateParameterName && task.startDate) {
      operations.push({ operationType: 'set_parameter', elementId: el.elementId, parameter: p.startDateParameterName, value: task.startDate, ...guard });
    }
    if (p.finishDateParameterName && task.finishDate) {
      operations.push({ operationType: 'set_parameter', elementId: el.elementId, parameter: p.finishDateParameterName, value: task.finishDate, ...guard });
    }
  }

  return {
    schema: 'revit-auto.schedule-4d-link/1',
    readOnly: true,
    schedulePath: p.schedulePath,
    format,
    sha256,
    totalTasks: tasks.length,
    matchedElementCount: matchedCount,
    unmatchedElementCount: unmatchedElements.length,
    unmatchedElements: unmatchedElements.slice(0, 100),
    operationCount: operations.length,
    operations
  };
}

// 3. BOQ vs External Budget Reconciliation (revit_budget_compare)
const boqRowSchema = z.object({
  code: z.string().min(1).max(120),
  name: z.string().max(240).optional(),
  unit: z.string().max(40).optional(),
  quantity: z.number().finite().min(0),
  unitPrice: z.number().finite().min(0).optional()
}).strict();

export const budgetCompareInputShape = {
  modelRows: z.array(boqRowSchema).min(1).max(5000),
  budgetRows: z.array(boqRowSchema).min(1).max(5000),
  tolerancePct: z.number().finite().min(0).max(100).default(5.0),
  modelCoverageComplete: z.boolean().default(true)
};

export function compareBudgetAgainstBoq(args) {
  const p = z.strictObject(budgetCompareInputShape).parse(args);
  if (!p.modelCoverageComplete) {
    throw Object.assign(
      new Error('Refusing budget comparison on partial/incomplete model quantities. Complete the full BOQ takeoff first.'),
      { code: 'partial_boq_rejected' }
    );
  }

  const agg = rows => {
    const m = new Map();
    for (const r of rows) {
      const k = r.code.trim().toUpperCase();
      const prev = m.get(k) ?? { code: r.code.trim(), name: r.name ?? '', unit: r.unit ?? '', quantity: 0, totalCost: 0, hasPrice: false };
      prev.quantity += r.quantity;
      if (r.unitPrice !== undefined) { prev.totalCost += r.quantity * r.unitPrice; prev.hasPrice = true; }
      if (!prev.name && r.name) prev.name = r.name;
      if (!prev.unit && r.unit) prev.unit = r.unit;
      m.set(k, prev);
    }
    return m;
  };

  const modelMap = agg(p.modelRows);
  const budgetMap = agg(p.budgetRows);
  const allKeys = [...new Set([...modelMap.keys(), ...budgetMap.keys()])].sort();

  const rows = [];
  let exceededCount = 0;
  let missingInModelCount = 0;
  let extraInModelCount = 0;

  for (const k of allKeys) {
    const m = modelMap.get(k);
    const b = budgetMap.get(k);
    if (!m && b) {
      missingInModelCount++;
      rows.push({ code: b.code, name: b.name, unit: b.unit, modelQty: 0, budgetQty: b.quantity, deltaQty: -b.quantity, variancePct: -100, status: 'missing_in_model' });
    } else if (m && !b) {
      extraInModelCount++;
      rows.push({ code: m.code, name: m.name, unit: m.unit, modelQty: m.quantity, budgetQty: 0, deltaQty: m.quantity, variancePct: null, status: 'extra_in_model' });
    } else {
      const delta = m.quantity - b.quantity;
      const pct = b.quantity > 0 ? Math.round((delta / b.quantity) * 10000) / 100 : (m.quantity === 0 ? 0 : 100);
      const exceeded = Math.abs(pct) > p.tolerancePct;
      if (exceeded) exceededCount++;
      rows.push({
        code: b.code,
        name: b.name || m.name,
        unit: b.unit || m.unit,
        modelQty: Math.round(m.quantity * 1000) / 1000,
        budgetQty: Math.round(b.quantity * 1000) / 1000,
        deltaQty: Math.round(delta * 1000) / 1000,
        variancePct: pct,
        status: exceeded ? 'variance_exceeded' : 'within_tolerance'
      });
    }
  }

  const markdown = [
    '| 编码 | 名称 | 单位 | 模型量 | 预算量 | 差额 | 偏差% | 状态 |',
    '|---|---|---|---:|---:|---:|---:|---|',
    ...rows.slice(0, 100).map(r => `| ${r.code} | ${r.name || '—'} | ${r.unit || '—'} | ${r.modelQty} | ${r.budgetQty} | ${r.deltaQty} | ${r.variancePct ?? '—'}% | ${r.status} |`)
  ].join('\n');

  return {
    schema: 'revit-auto.budget-compare/1',
    readOnly: true,
    tolerancePct: p.tolerancePct,
    totalCodes: rows.length,
    exceededCount,
    missingInModelCount,
    extraInModelCount,
    passed: exceededCount === 0 && missingInModelCount === 0 && extraInModelCount === 0,
    rows,
    markdown
  };
}
