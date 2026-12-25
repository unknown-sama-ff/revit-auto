import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseIfcStep } from './ifc-step-syntax.mjs';
import { inspectIfc } from './ifc-step-reader.mjs';
import { validateIfcIds } from './ifc-ids-validator.mjs';

// 1. One-stop IFC Delivery Closure (revit_deliver_ifc):
// Combines IFC inspection (Pset & inventory coverage + site/georeference check)
// with buildingSMART IDS validation into a single auditable receipt.
export const deliverIfcInputShape = {
  ifcPath: z.string().min(1).max(4096),
  idsPath: z.string().min(1).max(4096).optional(),
  specifications: z.array(z.record(z.string(), z.unknown())).max(100).optional(),
  requiredPsets: z.array(z.string().min(1).max(120)).max(50).optional(),
  minInventoryCoveragePct: z.number().min(0).max(100).optional(),
  requireGeoreference: z.boolean().optional()
};

export async function runDeliverIfc(args, signal) {
  const parsed = z.strictObject(deliverIfcInputShape).parse(args);
  if (!path.isAbsolute(parsed.ifcPath))
    throw Object.assign(new Error('ifcPath must be an absolute path.'), { code: 'invalid_deliver_ifc' });

  const inspected = await inspectIfc({ path: parsed.ifcPath, topN: 100 }, signal);
  const rawIfc = fs.readFileSync(parsed.ifcPath, 'utf8');
  const ifcSha256 = crypto.createHash('sha256').update(rawIfc).digest('hex');

  const hasMapConversion = /IFCMAPCONVERSION\s*\(/i.test(rawIfc);
  const hasProjectedCrs = /IFCPROJECTEDCRS\s*\(/i.test(rawIfc);
  const hasSiteLatLon = /IFCSITE\s*\([^;]*\(\s*-?\d+\s*,\s*-?\d+/i.test(rawIfc);
  const georeference = {
    hasMapConversion,
    hasProjectedCrs,
    hasSiteLatLon,
    verified: hasMapConversion || hasProjectedCrs || hasSiteLatLon
  };

  const inv = inspected.inventory ?? { total: 0, covered: 0, missing: 0, duplicateCodes: 0 };
  const coveragePct = inv.total > 0 ? Math.round((inv.covered / inv.total) * 10000) / 100 : 0;
  const minCov = parsed.minInventoryCoveragePct ?? 0;

  const psetNamesPresent = new Set(
    (inspected.propertySets ?? []).map(p => (typeof p === 'string' ? p : p?.name)).filter(Boolean)
  );
  const missingPsets = (parsed.requiredPsets ?? []).filter(p => !psetNamesPresent.has(p));

  let idsResult = null;
  if (parsed.idsPath || (parsed.specifications && parsed.specifications.length > 0)) {
    idsResult = await validateIfcIds({
      ifcPath: parsed.ifcPath,
      ...(parsed.idsPath ? { idsPath: parsed.idsPath } : {}),
      ...(parsed.specifications ? { specifications: parsed.specifications } : {})
    }, signal);
  }

  const blockers = [];
  if (inv.duplicateCodes > 0) blockers.push(`duplicate_inventory_codes:${inv.duplicateCodes}`);
  if (inv.total > 0 && coveragePct < minCov) blockers.push(`inventory_coverage_below_threshold:${coveragePct}%<${minCov}%`);
  if (missingPsets.length > 0) blockers.push(`missing_required_psets:${missingPsets.join(',')}`);
  if (parsed.requireGeoreference && !georeference.verified) blockers.push('missing_georeference');
  if (idsResult && idsResult.verdict === 'fail') blockers.push('ids_validation_failed');

  const partialReasons = [];
  if (idsResult && idsResult.verdict === 'partial') partialReasons.push('ids_validation_partial');

  const verdict = blockers.length > 0 ? 'fail' : partialReasons.length > 0 ? 'partial' : 'pass';
  return {
    schema: 'revit-auto.deliver-ifc/1',
    readOnly: true,
    ifcPath: parsed.ifcPath,
    ifcSha256,
    ifcSchema: inspected.schema ?? inspected.fileSchema ?? 'unknown',
    verdict,
    readyForDelivery: verdict === 'pass',
    blockers,
    partialReasons,
    inventory: { ...inv, coveragePct, minRequiredPct: minCov },
    missingPsets,
    georeference,
    idsSummary: idsResult ? {
      verdict: idsResult.verdict,
      specificationCount: idsResult.specificationCount,
      passedSpecifications: idsResult.passedSpecifications,
      failedSpecifications: idsResult.failedSpecifications,
      partialSpecifications: idsResult.partialSpecifications
    } : null,
    deliveryReceipt: idsResult?.deliveryReceipt ?? null
  };
}

// 2. IFC-to-BIM Geometry Extractor & Candidate Planner (revit_ifc_to_bim_plan):
// Parses IFCBUILDINGSTOREY, IFCWALL*, IFCCOLUMN, IFCBEAM, IFCSLAB, IFCDOOR, IFCWINDOW
// using full IFCLOCALPLACEMENT chain composition -> millimeter coordinates + candidate plan.
export const ifcToBimInputShape = {
  ifcPath: z.string().min(1).max(4096),
  unitScaleToMm: z.number().finite().positive().optional(),
  maxElements: z.number().int().min(1).max(5000).optional()
};

function vec3(rows, refObj, fallback = [0, 0, 0]) {
  const r = refObj?.ref ? rows.get(refObj.ref) : null;
  if (!r || !Array.isArray(r.args?.[0])) return fallback;
  const c = r.args[0].map(Number);
  return [Number.isFinite(c[0]) ? c[0] : 0, Number.isFinite(c[1]) ? c[1] : 0, Number.isFinite(c[2]) ? c[2] : 0];
}

function norm3([x, y, z]) {
  const l = Math.hypot(x, y, z);
  return l > 1e-12 ? [x / l, y / l, z / l] : [0, 0, 1];
}

function cross3([ax, ay, az], [bx, by, bz]) {
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

function composePlacement(rows, placementRef, depth = 0) {
  const identity = { origin: [0, 0, 0], xAxis: [1, 0, 0], yAxis: [0, 1, 0], zAxis: [0, 0, 1] };
  if (!placementRef?.ref || depth > 16) return identity;
  const pl = rows.get(placementRef.ref);
  if (!pl || pl.entity !== 'IFCLOCALPLACEMENT') return identity;

  const parent = composePlacement(rows, pl.args[0], depth + 1);
  const axisEnt = pl.args[1]?.ref ? rows.get(pl.args[1].ref) : null;
  if (!axisEnt) return parent;

  const loc = vec3(rows, axisEnt.args[0], [0, 0, 0]);
  const zAxis = norm3(vec3(rows, axisEnt.args[1], [0, 0, 1]));
  const rawX = vec3(rows, axisEnt.args[2], [1, 0, 0]);
  const dot = rawX[0] * zAxis[0] + rawX[1] * zAxis[1] + rawX[2] * zAxis[2];
  const xAxis = norm3([rawX[0] - dot * zAxis[0], rawX[1] - dot * zAxis[1], rawX[2] - dot * zAxis[2]]);
  const yAxis = norm3(cross3(zAxis, xAxis));

  const transformVec = ([vx, vy, vz]) => [
    parent.xAxis[0] * vx + parent.yAxis[0] * vy + parent.zAxis[0] * vz,
    parent.xAxis[1] * vx + parent.yAxis[1] * vy + parent.zAxis[1] * vz,
    parent.xAxis[2] * vx + parent.yAxis[2] * vy + parent.zAxis[2] * vz
  ];

  const worldLoc = transformVec(loc);
  return {
    origin: [parent.origin[0] + worldLoc[0], parent.origin[1] + worldLoc[1], parent.origin[2] + worldLoc[2]],
    xAxis: norm3(transformVec(xAxis)),
    yAxis: norm3(transformVec(yAxis)),
    zAxis: norm3(transformVec(zAxis))
  };
}

function applyTransform(frame, [lx, ly, lz]) {
  return [
    frame.origin[0] + frame.xAxis[0] * lx + frame.yAxis[0] * ly + frame.zAxis[0] * lz,
    frame.origin[1] + frame.xAxis[1] * lx + frame.yAxis[1] * ly + frame.zAxis[1] * lz,
    frame.origin[2] + frame.xAxis[2] * lx + frame.yAxis[2] * ly + frame.zAxis[2] * lz
  ];
}

function detectLengthScaleToMm(rows) {
  for (const r of rows.values()) {
    if (r.entity === 'IFCSIUNIT' && r.args[1]?.enum === 'LENGTHUNIT' && r.args[3]?.enum === 'METRE') {
      const prefix = r.args[2]?.enum;
      if (prefix === 'MILLI') return 1.0;
      if (prefix === 'CENTI') return 10.0;
      return 1000.0;
    }
  }
  return 1000.0;
}

function extractExtrusionProfile(rows, repRef) {
  const rep = repRef?.ref ? rows.get(repRef.ref) : null;
  if (!rep || rep.entity !== 'IFCPRODUCTDEFINITIONSHAPE') return null;
  const shapeReps = Array.isArray(rep.args[2]) ? rep.args[2] : [];
  for (const srRef of shapeReps) {
    const sr = srRef?.ref ? rows.get(srRef.ref) : null;
    if (!sr || !Array.isArray(sr.args[3])) continue;
    for (const itemRef of sr.args[3]) {
      const item = itemRef?.ref ? rows.get(itemRef.ref) : null;
      if (!item || item.entity !== 'IFCEXTRUDEDAREASOLID') continue;
      const depth = Number(item.args[3]);
      const prof = item.args[0]?.ref ? rows.get(item.args[0].ref) : null;
      if (!prof) continue;
      if (prof.entity === 'IFCRECTANGLEPROFILEDEF') {
        const xDim = Number(prof.args[3]);
        const yDim = Number(prof.args[4]);
        return { kind: 'rectangle', xDim, yDim, depth };
      }
      if (prof.entity === 'IFCCIRCLEPROFILEDEF') {
        const radius = Number(prof.args[3]);
        return { kind: 'circle', radius, depth };
      }
      if (prof.entity === 'IFCARBITRARYCLOSEDPROFILEDEF') {
        const curve = prof.args[2]?.ref ? rows.get(prof.args[2].ref) : null;
        if (curve?.entity === 'IFCPOLYLINE' && Array.isArray(curve.args[0])) {
          const pts = curve.args[0].map(pRef => vec3(rows, pRef, [0, 0, 0]));
          return { kind: 'polygon', points: pts, depth };
        }
      }
    }
  }
  return null;
}

function parseStepArgsList(raw) {
  const args = [];
  let i = 0;
  const n = raw.length;
  function skipWs() { while (i < n && /\s/.test(raw[i])) i++; }
  function parseVal() {
    skipWs();
    if (i >= n) return null;
    const ch = raw[i];
    if (ch === '$') { i++; return null; }
    if (ch === '*') { i++; return '*'; }
    if (ch === "'") {
      i++;
      let out = '';
      while (i < n) {
        if (raw[i] === "'" && raw[i + 1] === "'") { out += "'"; i += 2; }
        else if (raw[i] === "'") { i++; break; }
        else { out += raw[i++]; }
      }
      return out;
    }
    if (ch === '#') {
      i++;
      let num = '';
      while (i < n && /\d/.test(raw[i])) num += raw[i++];
      return { ref: Number(num) };
    }
    if (ch === '.') {
      i++;
      let en = '';
      while (i < n && raw[i] !== '.') en += raw[i++];
      if (raw[i] === '.') i++;
      return { enum: en.toUpperCase() };
    }
    if (ch === '(') {
      i++;
      const arr = [];
      skipWs();
      while (i < n && raw[i] !== ')') {
        arr.push(parseVal());
        skipWs();
        if (raw[i] === ',') i++;
        skipWs();
      }
      if (raw[i] === ')') i++;
      return arr;
    }
    let tok = '';
    while (i < n && !/[,)]/.test(raw[i])) tok += raw[i++];
    tok = tok.trim();
    const num = Number(tok);
    return tok !== '' && Number.isFinite(num) ? num : tok;
  }
  skipWs();
  while (i < n) {
    args.push(parseVal());
    skipWs();
    if (raw[i] === ',') i++;
    else break;
  }
  return args;
}

function parseGeometryRows(stepText) {
  const rows = new Map();
  const re = /#(\d+)\s*=\s*([A-Z0-9_]+)\s*\(([\s\S]*?)\)\s*;/gi;
  let m;
  while ((m = re.exec(stepText)) !== null) {
    const stepId = Number(m[1]);
    const entity = m[2].toUpperCase();
    rows.set(stepId, { stepId, entity, args: parseStepArgsList(m[3]) });
  }
  return rows;
}

export async function buildIfcToBimPlan(args) {
  const parsedArgs = z.strictObject(ifcToBimInputShape).parse(args);
  if (!path.isAbsolute(parsedArgs.ifcPath))
    throw Object.assign(new Error('ifcPath must be an absolute path.'), { code: 'invalid_ifc_to_bim' });

  const stepText = fs.readFileSync(parsedArgs.ifcPath, 'utf8');
  const ifcSha256 = crypto.createHash('sha256').update(stepText).digest('hex');
  await parseIfcStep(parsedArgs.ifcPath); // Enforces REVIT_AI_IMPORT_ROOTS & STEP syntax bounds
  const rows = parseGeometryRows(stepText);
  const scale = parsedArgs.unitScaleToMm ?? detectLengthScaleToMm(rows);
  const maxElements = parsedArgs.maxElements ?? 2000;

  const levels = [];
  const walls = [];
  const columns = [];
  const beams = [];
  const slabs = [];
  const openings = [];
  const unmapped = [];

  for (const r of rows.values()) {
    if (r.entity === 'IFCBUILDINGSTOREY') {
      const elev = Number(r.args[9]);
      levels.push({
        globalId: r.args[0] ?? null,
        name: r.args[2] ?? `Level_${r.stepId}`,
        elevationMm: Number.isFinite(elev) ? Math.round(elev * scale * 100) / 100 : 0
      });
    }
  }

  let processed = 0;
  for (const r of rows.values()) {
    if (processed >= maxElements) break;
    const e = r.entity;
    const isWall = e === 'IFCWALL' || e === 'IFCWALLSTANDARDCASE';
    const isCol = e === 'IFCCOLUMN' || e === 'IFCCOLUMNSTANDARDCASE';
    const isBeam = e === 'IFCBEAM' || e === 'IFCBEAMSTANDARDCASE';
    const isSlab = e === 'IFCSLAB' || e === 'IFCSLABSTANDARDCASE';
    const isDoorWin = e === 'IFCDOOR' || e === 'IFCWINDOW';
    if (!isWall && !isCol && !isBeam && !isSlab && !isDoorWin) continue;
    processed++;

    const frame = composePlacement(rows, r.args[5]);
    const prof = extractExtrusionProfile(rows, r.args[6]);
    const originMm = frame.origin.map(v => Math.round(v * scale * 100) / 100);

    if (isWall) {
      if (prof?.kind === 'rectangle') {
        const len = Math.max(prof.xDim, prof.yDim) * scale;
        const thick = Math.min(prof.xDim, prof.yDim) * scale;
        const axis = prof.xDim >= prof.yDim ? frame.xAxis : frame.yAxis;
        const end = [
          Math.round((frame.origin[0] * scale + axis[0] * len) * 100) / 100,
          Math.round((frame.origin[1] * scale + axis[1] * len) * 100) / 100
        ];
        walls.push({
          globalId: r.args[0], name: r.args[2],
          start: { xMm: originMm[0], yMm: originMm[1] },
          end: { xMm: end[0], yMm: end[1] },
          baseZMm: originMm[2],
          thicknessMm: Math.round(thick * 100) / 100,
          heightMm: Math.round(prof.depth * scale * 100) / 100
        });
      } else {
        unmapped.push({ globalId: r.args[0], entity: e, name: r.args[2], reason: 'unsupported_wall_representation' });
      }
    } else if (isCol) {
      columns.push({
        globalId: r.args[0], name: r.args[2],
        point: { xMm: originMm[0], yMm: originMm[1], zMm: originMm[2] },
        widthMm: prof?.kind === 'rectangle' ? Math.round(prof.xDim * scale * 100) / 100 : (prof?.kind === 'circle' ? Math.round(prof.radius * 2 * scale * 100) / 100 : null),
        depthMm: prof?.kind === 'rectangle' ? Math.round(prof.yDim * scale * 100) / 100 : (prof?.kind === 'circle' ? Math.round(prof.radius * 2 * scale * 100) / 100 : null),
        heightMm: prof ? Math.round(prof.depth * scale * 100) / 100 : null
      });
    } else if (isBeam) {
      const span = prof ? prof.depth * scale : 0;
      const end = applyTransform(frame, [0, 0, prof?.depth ?? 0]).map(v => Math.round(v * scale * 100) / 100);
      beams.push({
        globalId: r.args[0], name: r.args[2],
        start: { xMm: originMm[0], yMm: originMm[1], zMm: originMm[2] },
        end: { xMm: end[0], yMm: end[1], zMm: end[2] },
        lengthMm: Math.round(span * 100) / 100,
        sectionWidthMm: prof?.kind === 'rectangle' ? Math.round(prof.xDim * scale * 100) / 100 : null,
        sectionHeightMm: prof?.kind === 'rectangle' ? Math.round(prof.yDim * scale * 100) / 100 : null
      });
    } else if (isSlab) {
      let boundary = null;
      if (prof?.kind === 'polygon') {
        boundary = prof.points.map(p => {
          const w = applyTransform(frame, p);
          return { xMm: Math.round(w[0] * scale * 100) / 100, yMm: Math.round(w[1] * scale * 100) / 100 };
        });
      } else if (prof?.kind === 'rectangle') {
        const hx = prof.xDim / 2, hy = prof.yDim / 2;
        boundary = [[-hx, -hy, 0], [hx, -hy, 0], [hx, hy, 0], [-hx, hy, 0]].map(p => {
          const w = applyTransform(frame, p);
          return { xMm: Math.round(w[0] * scale * 100) / 100, yMm: Math.round(w[1] * scale * 100) / 100 };
        });
      }
      if (boundary) {
        slabs.push({ globalId: r.args[0], name: r.args[2], elevationMm: originMm[2], thicknessMm: Math.round(prof.depth * scale * 100) / 100, boundary });
      } else {
        unmapped.push({ globalId: r.args[0], entity: e, name: r.args[2], reason: 'unsupported_slab_representation' });
      }
    } else if (isDoorWin) {
      openings.push({
        globalId: r.args[0],
        kind: e === 'IFCDOOR' ? 'door' : 'window',
        name: r.args[2],
        point: { xMm: originMm[0], yMm: originMm[1], zMm: originMm[2] },
        heightMm: Number.isFinite(Number(r.args[8])) ? Math.round(Number(r.args[8]) * scale * 100) / 100 : null,
        widthMm: Number.isFinite(Number(r.args[9])) ? Math.round(Number(r.args[9]) * scale * 100) / 100 : null
      });
    }
  }

  return {
    schema: 'revit-auto.ifc-to-bim-plan/1',
    readOnly: true,
    ifcPath: parsedArgs.ifcPath,
    ifcSha256,
    unitScaleToMm: scale,
    counts: {
      levels: levels.length,
      walls: walls.length,
      columns: columns.length,
      beams: beams.length,
      slabs: slabs.length,
      openings: openings.length,
      unmapped: unmapped.length
    },
    levels,
    walls,
    columns,
    beams,
    slabs,
    openings,
    unmapped,
    note: 'Read-only IFC-to-BIM extraction. Pair each candidate with verified Revit type IDs and preview via revit_plan_create before writing.'
  };
}
