import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const pointCloudPlanInputShape = {
  cloudPath: z.string().min(1).max(4096).optional(),
  pointsMm: z.array(z.tuple([z.number().finite(), z.number().finite(), z.number().finite()])).min(10).max(100000).optional(),
  unitScaleToMm: z.number().finite().positive().optional(),
  voxelSizeMm: z.number().finite().min(10).max(1000).default(50),
  planeDistanceThresholdMm: z.number().finite().min(5).max(200).default(25),
  minPlaneInliers: z.number().int().min(10).max(10000).default(20),
  maxPlanes: z.number().int().min(1).max(50).default(12),
  detectCylinders: z.boolean().default(true),
  cylinderDistanceThresholdMm: z.number().finite().min(5).max(150).default(20),
  minCylinderInliers: z.number().int().min(10).max(10000).default(18),
  seed: z.number().int().min(1).max(2147483647).default(20261225)
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function parsePointCloudFile(filePath, unitScaleToMm = 1000) {
  if (!path.isAbsolute(filePath))
    throw Object.assign(new Error('cloudPath must be an absolute path.'), { code: 'invalid_point_cloud' });
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.las') {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 227 || buf.toString('ascii', 0, 4) !== 'LASF')
      throw Object.assign(new Error('Invalid LAS header (expected LASF signature).'), { code: 'invalid_point_cloud' });
    const offsetToPointData = buf.readUInt32LE(96);
    const recordLength = buf.readUInt16LE(105);
    const legacyCount = buf.readUInt32LE(107);
    const xScale = buf.readDoubleLE(131), yScale = buf.readDoubleLE(139), zScale = buf.readDoubleLE(147);
    const xOff = buf.readDoubleLE(155), yOff = buf.readDoubleLE(163), zOff = buf.readDoubleLE(171);
    const count = Math.min(legacyCount, 200_000);
    const pts = [];
    for (let i = 0; i < count; i++) {
      const base = offsetToPointData + i * recordLength;
      if (base + 12 > buf.length) break;
      const x = (buf.readInt32LE(base) * xScale + xOff) * unitScaleToMm;
      const y = (buf.readInt32LE(base + 4) * yScale + yOff) * unitScaleToMm;
      const z = (buf.readInt32LE(base + 8) * zScale + zOff) * unitScaleToMm;
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) pts.push([x, y, z]);
    }
    return pts;
  }

  const text = fs.readFileSync(filePath, 'utf8');
  const lines = text.split(/\r?\n/);
  const pts = [];

  if (ext === '.ply') {
    let headerEnded = false;
    for (const raw of lines) {
      const line = raw.trim();
      if (!headerEnded) {
        if (line === 'end_header') headerEnded = true;
        continue;
      }
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 3) continue;
      const x = Number(parts[0]) * unitScaleToMm;
      const y = Number(parts[1]) * unitScaleToMm;
      const z = Number(parts[2]) * unitScaleToMm;
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) pts.push([x, y, z]);
      if (pts.length >= 200_000) break;
    }
    return pts;
  }

  // .xyz / .pts / .csv
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const parts = line.split(/[\s,;]+/);
    if (parts.length < 3) continue;
    const x = Number(parts[0]) * unitScaleToMm;
    const y = Number(parts[1]) * unitScaleToMm;
    const z = Number(parts[2]) * unitScaleToMm;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) pts.push([x, y, z]);
    if (pts.length >= 200_000) break;
  }
  return pts;
}

export function voxelDownsample(points, voxelMm) {
  const buckets = new Map();
  for (const p of points) {
    const key = `${Math.floor(p[0] / voxelMm)},${Math.floor(p[1] / voxelMm)},${Math.floor(p[2] / voxelMm)}`;
    let b = buckets.get(key);
    if (!b) { b = [0, 0, 0, 0]; buckets.set(key, b); }
    b[0] += p[0]; b[1] += p[1]; b[2] += p[2]; b[3] += 1;
  }
  const out = [];
  for (const b of buckets.values()) out.push([b[0] / b[3], b[1] / b[3], b[2] / b[3]]);
  return out;
}

function fitPlaneRansac(points, distThreshMm, rng, iterations = 320) {
  const n = points.length;
  if (n < 3) return null;
  let bestInliers = [];
  let bestPlane = null;

  for (let it = 0; it < iterations; it++) {
    const i1 = Math.floor(rng() * n);
    const i2 = Math.floor(rng() * n);
    const i3 = Math.floor(rng() * n);
    if (i1 === i2 || i2 === i3 || i1 === i3) continue;
    const p1 = points[i1], p2 = points[i2], p3 = points[i3];
    const ux = p2[0] - p1[0], uy = p2[1] - p1[1], uz = p2[2] - p1[2];
    const vx = p3[0] - p1[0], vy = p3[1] - p1[1], vz = p3[2] - p1[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-3) continue;
    const a = nx / len, b = ny / len, c = nz / len;
    const d = -(a * p1[0] + b * p1[1] + c * p1[2]);

    const inliers = [];
    for (let j = 0; j < n; j++) {
      const q = points[j];
      if (Math.abs(a * q[0] + b * q[1] + c * q[2] + d) <= distThreshMm) inliers.push(j);
    }
    if (inliers.length > bestInliers.length) {
      bestInliers = inliers;
      bestPlane = { a, b, c, d };
    }
  }
  if (!bestPlane) return null;

  let sumSq = 0;
  for (const idx of bestInliers) {
    const q = points[idx];
    const dist = bestPlane.a * q[0] + bestPlane.b * q[1] + bestPlane.c * q[2] + bestPlane.d;
    sumSq += dist * dist;
  }
  const rmseMm = Math.sqrt(sumSq / bestInliers.length);
  return { plane: bestPlane, inlierIndices: bestInliers, rmseMm };
}

function fitAxisAlignedCylinder(points, distThreshMm, minInliers) {
  // Detects horizontal (X/Y) or vertical (Z) cylindrical pipe/column runs cleanly
  if (points.length < minInliers) return null;
  const axes = [
    { name: 'X', fixedA: 1, fixedB: 2, spanAxis: 0 },
    { name: 'Y', fixedA: 0, fixedB: 2, spanAxis: 1 },
    { name: 'Z', fixedA: 0, fixedB: 1, spanAxis: 2 }
  ];
  let best = null;
  for (const ax of axes) {
    let sumA = 0, sumB = 0;
    for (const p of points) { sumA += p[ax.fixedA]; sumB += p[ax.fixedB]; }
    const ca = sumA / points.length, cb = sumB / points.length;
    const radii = points.map(p => Math.hypot(p[ax.fixedA] - ca, p[ax.fixedB] - cb)).sort((x, y) => x - y);
    const medR = radii[Math.floor(radii.length / 2)];
    if (medR < 15 || medR > 1000) continue;
    const inliers = [];
    let sumSq = 0;
    let minSpan = Infinity, maxSpan = -Infinity;
    for (let i = 0; i < points.length; i++) {
      const r = Math.hypot(points[i][ax.fixedA] - ca, points[i][ax.fixedB] - cb);
      const err = Math.abs(r - medR);
      if (err <= distThreshMm) {
        inliers.push(i);
        sumSq += err * err;
        minSpan = Math.min(minSpan, points[i][ax.spanAxis]);
        maxSpan = Math.max(maxSpan, points[i][ax.spanAxis]);
      }
    }
    if (inliers.length >= minInliers && (maxSpan - minSpan) >= 150) {
      const rmse = Math.sqrt(sumSq / inliers.length);
      if (!best || inliers.length > best.inlierIndices.length) {
        const start = [0, 0, 0], end = [0, 0, 0];
        start[ax.fixedA] = ca; start[ax.fixedB] = cb; start[ax.spanAxis] = minSpan;
        end[ax.fixedA] = ca; end[ax.fixedB] = cb; end[ax.spanAxis] = maxSpan;
        best = {
          axis: ax.name,
          radiusMm: Math.round(medR * 10) / 10,
          diameterMm: Math.round(medR * 2 * 10) / 10,
          startMm: { xMm: Math.round(start[0] * 10) / 10, yMm: Math.round(start[1] * 10) / 10, zMm: Math.round(start[2] * 10) / 10 },
          endMm: { xMm: Math.round(end[0] * 10) / 10, yMm: Math.round(end[1] * 10) / 10, zMm: Math.round(end[2] * 10) / 10 },
          inlierIndices: inliers,
          rmseMm: Math.round(rmse * 100) / 100
        };
      }
    }
  }
  return best;
}

export function planPointCloudToBim(args) {
  const p = z.strictObject(pointCloudPlanInputShape).parse(args);
  let rawPoints;
  if (p.pointsMm) rawPoints = p.pointsMm;
  else if (p.cloudPath) rawPoints = parsePointCloudFile(p.cloudPath, p.unitScaleToMm ?? 1000);
  else throw Object.assign(new Error('Supply either cloudPath (.ply/.xyz/.pts/.las) or pointsMm.'), { code: 'invalid_point_cloud' });

  if (rawPoints.length < 10)
    throw Object.assign(new Error(`Point cloud has too few points (${rawPoints.length}).`), { code: 'invalid_point_cloud' });

  const downsampled = voxelDownsample(rawPoints, p.voxelSizeMm);
  const rng = mulberry32(p.seed);

  let remaining = downsampled.map((pt, idx) => ({ pt, idx }));
  const walls = [];
  const slabs = [];
  const cylinders = [];

  for (let k = 0; k < p.maxPlanes && remaining.length >= p.minPlaneInliers; k++) {
    const pts = remaining.map(r => r.pt);
    const fit = fitPlaneRansac(pts, p.planeDistanceThresholdMm, rng);
    if (!fit || fit.inlierIndices.length < p.minPlaneInliers) break;

    const inlierSet = new Set(fit.inlierIndices);
    const inlierPts = fit.inlierIndices.map(i => pts[i]);
    const { a, b, c } = fit.plane;

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const q of inlierPts) {
      if (q[0] < minX) minX = q[0]; if (q[0] > maxX) maxX = q[0];
      if (q[1] < minY) minY = q[1]; if (q[1] > maxY) maxY = q[1];
      if (q[2] < minZ) minZ = q[2]; if (q[2] > maxZ) maxZ = q[2];
    }

    if (Math.abs(c) >= 0.85) {
      const avgZ = inlierPts.reduce((s, q) => s + q[2], 0) / inlierPts.length;
      slabs.push({
        id: `slab_${slabs.length + 1}`,
        elevationMm: Math.round(avgZ * 10) / 10,
        boundary: [
          { xMm: Math.round(minX * 10) / 10, yMm: Math.round(minY * 10) / 10 },
          { xMm: Math.round(maxX * 10) / 10, yMm: Math.round(minY * 10) / 10 },
          { xMm: Math.round(maxX * 10) / 10, yMm: Math.round(maxY * 10) / 10 },
          { xMm: Math.round(minX * 10) / 10, yMm: Math.round(maxY * 10) / 10 }
        ],
        inlierCount: inlierPts.length,
        rmseMm: Math.round(fit.rmseMm * 100) / 100
      });
    } else if (Math.abs(c) <= 0.25) {
      // Vertical wall plane: project inliers onto horizontal tangent t = (-b, a)
      const tLen = Math.hypot(a, b);
      const tx = -b / tLen, ty = a / tLen;
      const cx = inlierPts.reduce((s, q) => s + q[0], 0) / inlierPts.length;
      const cy = inlierPts.reduce((s, q) => s + q[1], 0) / inlierPts.length;
      let tMin = Infinity, tMax = -Infinity;
      for (const q of inlierPts) {
        const proj = (q[0] - cx) * tx + (q[1] - cy) * ty;
        if (proj < tMin) tMin = proj;
        if (proj > tMax) tMax = proj;
      }
      const start = { xMm: Math.round((cx + tx * tMin) * 10) / 10, yMm: Math.round((cy + ty * tMin) * 10) / 10 };
      const end = { xMm: Math.round((cx + tx * tMax) * 10) / 10, yMm: Math.round((cy + ty * tMax) * 10) / 10 };
      walls.push({
        id: `wall_${walls.length + 1}`,
        start,
        end,
        lengthMm: Math.round(Math.hypot(end.xMm - start.xMm, end.yMm - start.yMm) * 10) / 10,
        baseZMm: Math.round(minZ * 10) / 10,
        heightMm: Math.round((maxZ - minZ) * 10) / 10,
        normalXY: { x: Math.round((a / tLen) * 1000) / 1000, y: Math.round((b / tLen) * 1000) / 1000 },
        inlierCount: inlierPts.length,
        rmseMm: Math.round(fit.rmseMm * 100) / 100
      });
    }

    remaining = remaining.filter((_, idx) => !inlierSet.has(idx));
  }

  if (p.detectCylinders && remaining.length >= p.minCylinderInliers) {
    for (let k = 0; k < 5 && remaining.length >= p.minCylinderInliers; k++) {
      const cyl = fitAxisAlignedCylinder(remaining.map(r => r.pt), p.cylinderDistanceThresholdMm, p.minCylinderInliers);
      if (!cyl) break;
      const inlierSet = new Set(cyl.inlierIndices);
      cylinders.push({
        id: `pipe_or_column_${cylinders.length + 1}`,
        kind: cyl.axis === 'Z' ? 'round_column_or_riser' : 'horizontal_pipe',
        axis: cyl.axis,
        diameterMm: cyl.diameterMm,
        startMm: cyl.startMm,
        endMm: cyl.endMm,
        inlierCount: cyl.inlierIndices.length,
        rmseMm: cyl.rmseMm
      });
      remaining = remaining.filter((_, idx) => !inlierSet.has(idx));
    }
  }

  return {
    schema: 'revit-auto.point-cloud-bim-plan/1',
    readOnly: true,
    rawPointCount: rawPoints.length,
    downsampledPointCount: downsampled.length,
    unassignedPointCount: remaining.length,
    counts: { walls: walls.length, slabs: slabs.length, cylinders: cylinders.length },
    walls,
    slabs,
    cylinders,
    note: 'Read-only RANSAC point-cloud segmentation. Verify detected wall/slab/pipe geometry and assign Revit type/level IDs before revit_plan_create.'
  };
}
