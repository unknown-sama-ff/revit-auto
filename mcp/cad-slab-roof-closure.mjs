import { validateHorizontalProfile } from './ceiling-creation.mjs';

import polygonClipping from 'polygon-clipping';

const EPS = 1e-5;
const xy = (x, y) => ({ xMm: x, yMm: y });
const sub = (a, b) => xy(a.xMm - b.xMm, a.yMm - b.yMm);
const cross = (a, b) => a.xMm * b.yMm - a.yMm * b.xMm;
const dot = (a, b) => a.xMm * b.xMm + a.yMm * b.yMm;
const distance = (a, b) => Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm);
const compare = (a, b) => a.xMm - b.xMm || a.yMm - b.yMm;
const interpolate = (a, b, t) => xy(a.xMm + (b.xMm - a.xMm) * t, a.yMm + (b.yMm - a.yMm) * t);
const edgesOf = points => points.map((p, i) => [p, points[(i + 1) % points.length]]);
const area = points => edgesOf(points).reduce((sum, [a, b]) =>
  sum + cross(sub(a, points[0]), sub(b, points[0])), 0) / 2;
const projection = (p, a, b) => {
  const ab = sub(b, a);
  return dot(sub(p, a), ab) / dot(ab, ab);
};
const pointDistance = (p, a, b) => distance(p,
  interpolate(a, b, Math.max(0, Math.min(1, projection(p, a, b)))));
const same = (a, b) => distance(a, b) <= EPS;
const onSegment = (p, a, b) => pointDistance(p, a, b) <= EPS;

function lineIntersection(a, b, c, d) {
  const ab = sub(b, a);
  const cd = sub(d, c);
  const denominator = cross(ab, cd);
  if (Math.abs(denominator) <= EPS * EPS) return null;
  return [cross(sub(c, a), cd) / denominator, cross(sub(c, a), ab) / denominator];
}

function intersects(a, b, c, d) {
  const hit = lineIntersection(a, b, c, d);
  return Boolean(hit?.every(t => t >= 0 && t <= 1)) ||
    onSegment(a, c, d) || onSegment(b, c, d) || onSegment(c, a, b) || onSegment(d, a, b);
}

function inside(p, loop) {
  let result = false;
  for (const [a, b] of edgesOf(loop)) {
    if (onSegment(p, a, b)) return false;
    if ((a.yMm > p.yMm) !== (b.yMm > p.yMm) &&
        p.xMm < (b.xMm - a.xMm) * (p.yMm - a.yMm) / (b.yMm - a.yMm) + a.xMm) result = !result;
  }
  return result;
}

function polygonDistance(a, b) {
  let minimum = Infinity;
  for (const [p, q] of edgesOf(a)) {
    for (const [r, s] of edgesOf(b)) {
      if (intersects(p, q, r, s)) return 0;
      minimum = Math.min(minimum, pointDistance(p, r, s), pointDistance(q, r, s),
        pointDistance(r, p, q), pointDistance(s, p, q));
    }
  }
  return minimum;
}

function containsContour(outer, inner, tolerance = EPS) {
  const outerEdges = edgesOf(outer);
  const contained = p => inside(p, outer) || outerEdges.some(([a, b]) => pointDistance(p, a, b) <= tolerance);
  if (!inner.every(contained)) return false;
  return edgesOf(inner).every(([a, b]) => {
    const cuts = [0, 1];
    for (const [c, d] of outerEdges) {
      const hit = lineIntersection(a, b, c, d);
      if (hit?.every(t => t > 0 && t < 1)) cuts.push(hit[0]);
      if (onSegment(c, a, b)) cuts.push(Math.max(0, Math.min(1, projection(c, a, b))));
    }
    cuts.sort((x, y) => x - y);
    return cuts.slice(1).every((end, i) => contained(interpolate(a, b, (cuts[i] + end) / 2)));
  });
}

// Sweep by lower X bounds and discard pairs outside the expanded Y intervals.
function forNearbyPairs(segments, padding, visit) {
  const boxes = segments.map(([a, b], i) => ({
    i, left: Math.min(a.xMm, b.xMm), right: Math.max(a.xMm, b.xMm),
    bottom: Math.min(a.yMm, b.yMm), top: Math.max(a.yMm, b.yMm)
  })).sort((a, b) => a.left - b.left || a.i - b.i);
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i];
    for (let j = i + 1; j < boxes.length && boxes[j].left <= a.right + padding; j++) {
      const b = boxes[j];
      if (a.bottom <= b.top + padding && b.bottom <= a.top + padding) visit(a.i, b.i);
    }
  }
}

function snapEndpoints(segments, tolerance, fixed) {
  const canonical = new Map();
  const cells = new Map();
  const cellSize = Math.max(EPS, tolerance);
  for (const p of new Set(segments.flat().sort((a, b) => Number(fixed.has(b)) - Number(fixed.has(a)) || compare(a, b)))) {
    const x = Math.floor(p.xMm / cellSize);
    const y = Math.floor(p.yMm / cellSize);
    let nearest;
    let best = tolerance;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const q of cells.get(`${x + dx}:${y + dy}`) || []) {
          if (fixed.has(p) && q !== p) continue;
          const gap = distance(p, q);
          if (gap < best || (gap === best && (!nearest || compare(q, nearest) < 0))) {
            nearest = q;
            best = gap;
          }
        }
      }
    }
    canonical.set(p, nearest ?? p);
    if (!nearest) {
      const key = `${x}:${y}`;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(p);
    }
  }
  return segments.map(line => line.map(p => canonical.get(p))).filter(([a, b]) => a !== b);
}

function snapJunctions(segments, tolerance, fixed) {
  const hits = new Map();
  const propose = (p, otherEnd, [a, b]) => {
    if (p === a || p === b) return;
    const t = projection(p, a, b);
    if (t <= 0 || t >= 1) return;
    const q = interpolate(a, b, t);
    const gap = distance(p, q);
    if (fixed.has(p) && gap > EPS) return;
    // Keep nearby parallel wall and beam lines distinct.
    if (gap > EPS && Math.abs(cross(sub(otherEnd, p), sub(b, a))) <
        distance(p, otherEnd) * distance(a, b) * Math.sin(Math.PI / 12)) return;
    const current = hits.get(p);
    if (gap <= tolerance && (!current || gap < current.gap ||
        (gap === current.gap && compare(q, current.q) < 0))) hits.set(p, { q, gap, a, b });
  };
  forNearbyPairs(segments, tolerance, (i, j) => {
    const [a, b] = segments[i];
    const [c, d] = segments[j];
    propose(a, b, segments[j]);
    propose(b, a, segments[j]);
    propose(c, d, segments[i]);
    propose(d, c, segments[i]);
  });
  // Apply projections onto stationary targets. Split the target at the very same
  // vertex so floating-point reconstruction cannot detach the T junction.
  const cuts = new Map();
  const moves = new Map();
  for (const [p, { q, a, b }] of hits) {
    if (hits.get(a)?.gap > EPS || hits.get(b)?.gap > EPS) continue;
    moves.set(p, q);
    if (!cuts.has(a)) cuts.set(a, new Map());
    const byEnd = cuts.get(a);
    if (!byEnd.has(b)) byEnd.set(b, []);
    byEnd.get(b).push(q);
  }
  return segments.flatMap(([a, b], source) => {
    const points = [moves.get(a) ?? a, ...(cuts.get(a)?.get(b) || []).sort((p, q) =>
      projection(p, a, b) - projection(q, a, b)), moves.get(b) ?? b];
    return points.slice(1).map((p, i) => [points[i], p, source]).filter(([p, q]) => !same(p, q));
  });
}

function buildGraph(segments) {
  const cuts = segments.map(([a, b]) => [a, b]);
  forNearbyPairs(segments, EPS, (i, j) => {
    const [a, b] = segments[i];
    const [c, d] = segments[j];
    for (const p of [c, d]) if (onSegment(p, a, b)) cuts[i].push(p);
    for (const p of [a, b]) if (onSegment(p, c, d)) cuts[j].push(p);
    const hit = lineIntersection(a, b, c, d);
    if (hit?.every(t => t > 0 && t < 1)) {
      const p = interpolate(a, b, hit[0]);
      cuts[i].push(p);
      cuts[j].push(p);
    }
  });

  const vertices = new Map();
  const intern = p => {
    const key = `${Math.round(p.xMm / EPS)}:${Math.round(p.yMm / EPS)}`;
    if (!vertices.has(key)) vertices.set(key, { point: p, neighbors: new Map() });
    return vertices.get(key);
  };
  cuts.forEach((points, i) => {
    const [a, b, source] = segments[i];
    const ordered = [...new Set(points.sort((p, q) => projection(p, a, b) - projection(q, a, b)).map(intern))];
    for (let j = 1; j < ordered.length; j++) connect(ordered[j - 1], ordered[j], source);
  });
  return { vertices, intern };
}

function connect(a, b, source) {
  const sources = a.neighbors.get(b) ?? new Set();
  if (source !== undefined) sources.add(source);
  a.neighbors.set(b, sources);
  b.neighbors.set(a, sources);
}

function bridgePath(a, b, maxGap) {
  const pa = a.point;
  const pb = b.point;
  const qa = a.neighbors.keys().next().value.point;
  const qb = b.neighbors.keys().next().value.point;
  const gap = distance(pa, pb);
  if (gap > maxGap || gap <= EPS) return null;
  const va = sub(pa, qa);
  const vb = sub(pb, qb);
  const delta = sub(pb, pa);
  // Collinear continuations face one another; perpendicular continuations
  // meet at the intersection of the two outward rays.
  const angularTolerance = Math.sin(5 * Math.PI / 180);
  if (dot(va, delta) > 0 && dot(vb, delta) < 0 &&
      Math.abs(cross(va, delta)) <= distance(pa, qa) * gap * angularTolerance &&
      Math.abs(cross(vb, delta)) <= distance(pb, qb) * gap * angularTolerance) return [pa, pb];
  if (Math.abs(dot(va, vb)) > distance(pa, qa) * distance(pb, qb) * angularTolerance) return null;
  const hit = lineIntersection(pa, interpolate(qa, pa, 2), pb, interpolate(qb, pb, 2));
  if (!hit || hit.some(t => t < 0)) return null;
  const corner = interpolate(qa, pa, 1 + hit[0]);
  if (distance(pa, corner) + distance(corner, pb) > maxGap) return null;
  return [pa, corner, pb].filter((p, i, path) => i === 0 || !same(path[i - 1], p));
}

function bridgeGaps({ vertices, intern }, maxGap) {
  if (!(maxGap > 0)) return 0;
  const graphEdges = [];
  for (const a of vertices.values()) {
    for (const b of a.neighbors.keys()) if (compare(a.point, b.point) < 0) graphEdges.push([a.point, b.point]);
  }
  const ends = [...vertices.values()].filter(v => v.neighbors.size === 1).sort((a, b) => compare(a.point, b.point));
  const candidates = [];
  forNearbyPairs(ends.map(v => [v.point, v.point]), maxGap, (i, j) => {
    const a = ends[i];
    const b = ends[j];
    const path = bridgePath(a, b, maxGap);
    if (!path) return;
    const edges = path.slice(1).map((p, k) => [path[k], p]);
    candidates.push({ a, b, path, edges, length: edges.reduce((sum, [p, q]) => sum + distance(p, q), 0) });
  });
  candidates.sort((a, b) => a.length - b.length || compare(a.a.point, b.a.point) || compare(a.b.point, b.b.point));
  let count = 0;
  for (const { a, b, path, edges } of candidates) {
    if (a.neighbors.size !== 1 || b.neighbors.size !== 1) continue;
    if (edges.some(([p, q]) => graphEdges.some(([r, s]) => {
      if (!intersects(p, q, r, s)) return false;
      const sharedEnd = [a.point, b.point].find(end =>
        (same(p, end) || same(q, end)) && (same(r, end) || same(s, end)));
      if (!sharedEnd) return true;
      return onSegment(same(p, sharedEnd) ? q : p, r, s) ||
        onSegment(same(r, sharedEnd) ? s : r, p, q);
    }))) continue;
    const chain = path.map(intern);
    for (let i = 1; i < chain.length; i++) connect(chain[i - 1], chain[i]);
    graphEdges.push(...edges);
    count++;
  }
  return count;
}

function pruneSpurs(vertices) {
  const queue = [...vertices.values()].filter(v => v.neighbors.size === 1);
  let count = 0;
  for (const a of queue) {
    if (a.neighbors.size !== 1) continue;
    const b = a.neighbors.keys().next().value;
    a.neighbors.delete(b);
    b.neighbors.delete(a);
    if (b.neighbors.size === 1) queue.push(b);
    count++;
  }
  return count;
}

function simplify(loop, minEdge, collinearTolerance = 5) {
  let changed = true;
  while (changed && loop.length > 3) {
    changed = false;
    for (let i = 0; i < loop.length; i++) {
      const prev = loop[(i + loop.length - 1) % loop.length];
      const next = loop[(i + 1) % loop.length];
      const p = loop[i];
      if (pointDistance(p, prev, next) <= collinearTolerance &&
          (projection(p, prev, next) >= 0 && projection(p, prev, next) <= 1 ||
           Math.min(distance(p, prev), distance(p, next)) < minEdge)) {
        loop.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return loop;
}

// Iterative Tarjan DFS keeps large CAD graphs off the JavaScript call stack.
function* biconnectedBlocks(root, discovered) {
  const edgeStack = [];
  const enter = (vertex, parent) => {
    const order = discovered.size;
    discovered.set(vertex, order);
    return { vertex, parent, order, low: order, neighbors: vertex.neighbors.keys() };
  };
  const stack = [enter(root, null)];
  while (stack.length) {
    const frame = stack.at(-1);
    const { vertex, parent } = frame;
    const { value: next, done } = frame.neighbors.next();
    if (!done) {
      if (next === parent) continue;
      if (!discovered.has(next)) {
        edgeStack.push([vertex, next]);
        stack.push(enter(next, vertex));
      } else if (discovered.get(next) < frame.order) {
        edgeStack.push([vertex, next]);
        frame.low = Math.min(frame.low, discovered.get(next));
      }
      continue;
    }
    stack.pop();
    const previous = stack.at(-1);
    if (!previous) continue;
    previous.low = Math.min(previous.low, frame.low);
    if (frame.low < previous.order) continue;
    const blockEdges = [];
    let edge;
    do {
      edge = edgeStack.pop();
      blockEdges.push(edge);
    } while (edge[0] !== parent || edge[1] !== vertex);
    if (blockEdges.length >= 3) yield blockEdges;
  }
}

function outerFace(blockEdges) {
  const adjacency = new Map();
  for (const [a, b] of blockEdges) {
    if (!adjacency.has(a)) adjacency.set(a, []);
    if (!adjacency.has(b)) adjacency.set(b, []);
    adjacency.get(a).push(b);
    adjacency.get(b).push(a);
  }
  const start = [...adjacency.keys()].reduce((best, v) => compare(v.point, best.point) < 0 ? v : best);
  const ordered = new Map();
  for (const [vertex, neighbors] of adjacency) {
    const angle = v => Math.atan2(v.point.yMm - vertex.point.yMm, v.point.xMm - vertex.point.xMm);
    ordered.set(vertex, neighbors.sort((a, b) => angle(a) - angle(b)));
  }
  const first = ordered.get(start).at(-1);
  const walk = [];
  let from = start;
  let to = first;
  do {
    walk.push([from, to]);
    const next = ordered.get(to);
    [from, to] = [to, next[(next.indexOf(from) + next.length - 1) % next.length]];
  } while (from !== start || to !== first);

  if (walk.length < 3 || new Set(walk.map(([a]) => a)).size !== walk.length) return null;
  return walk;
}

function snapToAnchors(lines, anchorPoints, tolerance, fixed) {
  if (!anchorPoints.length || !(tolerance > 0)) return lines;
  const anchors = anchorPoints.filter(validPoint).map(p => xy(p.xMm, p.yMm)).sort(compare);
  return lines.map(line => line.map(point => {
    let nearest = point;
    let best = tolerance;
    for (const anchor of anchors) {
      const gap = distance(point, anchor);
      if (gap > best || (gap === best && nearest !== point)) continue;
      nearest = anchor;
      best = gap;
    }
    if (nearest !== point) fixed.add(nearest);
    return nearest;
  })).filter(([a, b]) => !same(a, b));
}

const clippingRing = loop => [...loop, loop[0]].map(({ xMm, yMm }) => [xMm, yMm]);
const fromClippingRing = ring => ring.slice(0, -1).map(([x, y]) => xy(x, y));
const clippingArea = polygons => polygons.reduce((sum, rings) => sum + rings.reduce((net, ring, i) =>
  net + (i ? -1 : 1) * Math.abs(area(fromClippingRing(ring))), 0), 0);

function sharedSeam([a, b], [c, d], tolerance, minLength) {
  const ab = sub(b, a);
  const cd = sub(d, c);
  const length = distance(a, b);
  const otherLength = distance(c, d);
  if (dot(ab, cd) >= 0 || Math.abs(cross(ab, cd)) > EPS * Math.min(length, otherLength)) return null;
  const start = Math.max(0, projection(d, a, b));
  const end = Math.min(1, projection(c, a, b));
  if (end <= start || (end - start) * length + EPS < minLength) return null;

  const first = start === 0 ? a : interpolate(a, b, start);
  const last = end === 1 ? b : interpolate(a, b, end);
  const onOther = p => interpolate(c, d, Math.max(0, Math.min(1, projection(p, c, d))));
  const oppositeFirst = onOther(first);
  const oppositeLast = onOther(last);
  const gaps = [oppositeFirst, oppositeLast].map((p, i) => -cross(ab, sub(p, i ? last : first)) / length);
  if (gaps.some(gap => Math.abs(gap) > tolerance + EPS)) return null;
  // The rings are CCW. Fill only the measured strip between their facing edges.
  if (gaps.every(gap => gap > EPS)) {
    // Make the strip cross each seam by a numerical epsilon so that projecting
    // onto a rotated edge cannot leave a microscopic gap in the Boolean input.
    const [nearStart, farStart] = extendStripEnd(first, oppositeFirst, gaps[0]);
    const [nearEnd, farEnd] = extendStripEnd(last, oppositeLast, gaps[1]);
    return [nearStart, farStart, farEnd, nearEnd];
  }
  return gaps.every(gap => Math.abs(gap) <= EPS) ? [] : null;
}

function extendStripEnd(near, far, gap) {
  const extension = EPS / gap;
  return [interpolate(near, far, -extension), interpolate(near, far, 1 + extension)];
}

export function mergeAdjacentCoplanarContours(contours, options = {}) {
  const { mergeToleranceMm = 20, minSharedEdgeMm = 100, minEdgeLengthMm = 50, elevationMm } = options;
  const result = { contours, mergedGroupCount: 0, preMergeCount: contours.length, postMergeCount: contours.length };
  if (contours.length < 2) return result;

  const inputs = contours.flatMap((contour, index) => {
    if (contour.innerHoles?.length) return [];
    const z = contour.boundary[0]?.zMm ?? elevationMm ?? 0;
    const loop = contour.boundary.map(p => ({ ...p, zMm: p.zMm ?? z }));
    try {
      validateHorizontalProfile(loop);
    } catch {
      return [];
    }
    if (area(loop) < 0) loop.reverse();
    const xs = loop.map(p => p.xMm);
    const ys = loop.map(p => p.yMm);
    return [{ index, contour, z, loop, ring: [clippingRing(loop)], edges: edgesOf(loop),
      bounds: [xy(Math.min(...xs), Math.min(...ys)), xy(Math.max(...xs), Math.max(...ys))], links: [] }];
  });

  forNearbyPairs(inputs.map(input => input.bounds), mergeToleranceMm, (i, j) => {
    const a = inputs[i];
    const b = inputs[j];
    if (Math.abs(a.z - b.z) > 0.01) return;
    const seams = [];
    let adjacent = false;
    for (const first of a.edges) {
      for (const second of b.edges) {
        const seam = sharedSeam(first, second, mergeToleranceMm, minSharedEdgeMm);
        if (!seam) continue;
        adjacent = true;
        if (seam.length) seams.push([clippingRing(seam)]);
      }
    }
    if (!adjacent) {
      try {
        adjacent = clippingArea(polygonClipping.intersection(a.ring, b.ring)) > EPS * EPS;
      } catch {
        return;
      }
    }
    if (adjacent) {
      a.links.push({ other: b, seams });
      b.links.push({ other: a, seams: [] });
    }
  });

  const visited = new Set();
  const replacements = new Map();
  for (const input of inputs) {
    if (visited.has(input) || !input.links.length) continue;
    const group = [input];
    const seams = [];
    visited.add(input);
    for (const member of group) {
      for (const { other, seams: strips } of member.links) {
        seams.push(...strips);
        if (visited.has(other)) continue;
        visited.add(other);
        group.push(other);
      }
    }
    const z = elevationMm ?? input.z;
    const elevations = [z, ...group.map(member => member.z)];
    if (Math.max(...elevations) - Math.min(...elevations) > 0.01) continue;
    try {
      let union = [input.ring];
      let expectedArea = clippingArea(union);
      let maximumArea = expectedArea;
      for (const polygon of [...group.slice(1).map(member => member.ring), ...seams]) {
        const polygonArea = clippingArea([polygon]);
        maximumArea += polygonArea;
        expectedArea += polygonArea - clippingArea(polygonClipping.intersection(union, polygon));
        union = polygonClipping.union(union, polygon);
      }
      // Preserve the original pieces when the roof/floor outline needs a hole or multiple rings.
      if (union.length !== 1 || union[0].length !== 1) continue;
      const loop = simplify(fromClippingRing(union[0][0]), minEdgeLengthMm, 2 * EPS);
      if (area(loop) < 0) loop.reverse();
      const start = loop.reduce((best, point, i) => compare(point, loop[best]) < 0 ? i : best, 0);
      const boundary = [...loop.slice(start), ...loop.slice(0, start)].map(p => ({ ...p, zMm: z }));
      validateHorizontalProfile(boundary);
      const mergedArea = area(boundary);
      const areaTolerance = Math.max(1, maximumArea * 1e-9);
      if (Math.abs(mergedArea - expectedArea) > areaTolerance || mergedArea > maximumArea + areaTolerance ||
          group.some(member => !containsContour(boundary, member.loop, 2 * EPS))) continue;

      replacements.set(input.index, {
        boundary, areaSqM: mergedArea / 1e6,
        perimeterMm: edgesOf(boundary).reduce((sum, edge) => sum + distance(...edge), 0),
        vertexCount: boundary.length,
        sourceSegmentCount: group.reduce((sum, member) => sum + member.contour.sourceSegmentCount, 0)
      });
      for (const member of group.slice(1)) replacements.set(member.index, null);
      result.mergedGroupCount++;
    } catch {
      // A failed Boolean or invalid Revit profile leaves every original contour intact.
    }
  }
  if (replacements.size) {
    result.contours = contours.map((contour, i) => replacements.has(i) ? replacements.get(i) : contour).filter(Boolean);
    result.postMergeCount = result.contours.length;
  }
  return result;
}

export function extractPlanarOuterContours(segments, options = {}) {
  const {
    snapToleranceMm = 120, maxBridgeGapMm = 650, minAreaSqM = 6,
    minEdgeLengthMm = 50, elevationMm = 0, anchorPoints = [], anchorSnapMm = 350
  } = options;
  const lines = segments
    .map(s => [xy(s.x1, s.y1), xy(s.x2, s.y2)].sort(compare))
    .filter(line => line.every(p => Number.isFinite(p.xMm) && Number.isFinite(p.yMm)) &&
      distance(...line) >= minEdgeLengthMm)
    .sort(([a, b], [c, d]) => compare(a, c) || compare(b, d));
  const fixed = new Set();
  const anchored = snapToAnchors(lines, anchorPoints, anchorSnapMm, fixed);
  const snapped = snapEndpoints(anchored, snapToleranceMm, fixed);
  const graph = buildGraph(snapJunctions(snapped, snapToleranceMm, fixed));
  const bridgedGapCount = bridgeGaps(graph, maxBridgeGapMm);
  const prunedSpurCount = pruneSpurs(graph.vertices);
  const diagnostics = {
    inputSegmentCount: segments.length, prunedSpurCount, bridgedGapCount, componentCount: 0, rejectedReasons: []
  };
  const contours = [];
  const discovered = new Map();
  const blocks = [];
  for (const start of graph.vertices.values()) {
    if (discovered.has(start) || !start.neighbors.size) continue;
    diagnostics.componentCount++;
    for (const block of biconnectedBlocks(start, discovered)) blocks.push(block);
  }
  for (const block of blocks) {
    const outline = outerFace(block);
    if (!outline) {
      diagnostics.rejectedReasons.push('pinched_outer_boundary');
      continue;
    }
    const raw = outline.map(([v]) => v.point);
    const simple = simplify(raw.slice(), minEdgeLengthMm);
    // If approximate collinear simplification invalidates a narrow feature,
    // try the original walk.
    let contour;
    let rejection;
    for (const loop of [simple, raw]) {
      const areaSqM = Math.abs(area(loop)) / 1e6;
      if (loop.length < 3 || areaSqM < minAreaSqM) {
        rejection = 'insufficient_area';
        continue;
      }
      const ccw = area(loop) > 0 ? loop : [loop[0], ...loop.slice(1).reverse()];
      const boundary = ccw.map(p => ({ ...p, zMm: elevationMm }));
      try {
        validateHorizontalProfile(boundary);
      } catch (error) {
        rejection = error.message.replace(/^Ceiling /, 'Contour ');
        continue;
      }
      const sources = new Set(outline.flatMap(([a, b]) => [...a.neighbors.get(b)]));
      contour = {
        boundary, areaSqM, perimeterMm: edgesOf(boundary).reduce((sum, edge) => sum + distance(...edge), 0),
        vertexCount: boundary.length, sourceSegmentCount: sources.size
      };
      break;
    }
    if (contour) contours.push(contour);
    else diagnostics.rejectedReasons.push(rejection);
  }
  if (!diagnostics.componentCount) diagnostics.rejectedReasons.push('no_closed_perimeter');
  const outer = contours.filter(contour => !contours.some(other =>
    other.areaSqM > contour.areaSqM && containsContour(other.boundary, contour.boundary)));
  diagnostics.ignoredInteriorContourCount = contours.length - outer.length;
  outer.sort((a, b) => compare(a.boundary[0], b.boundary[0]) || b.areaSqM - a.areaSqM);
  const merged = options.mergeAdjacentContours === false
    ? { contours: outer, preMergeCount: outer.length, postMergeCount: outer.length, mergedGroupCount: 0 }
    : mergeAdjacentCoplanarContours(outer, { ...options, elevationMm });
  diagnostics.preMergeContourCount = merged.preMergeCount;
  diagnostics.postMergeContourCount = merged.postMergeCount;
  diagnostics.mergedGroupCount = merged.mergedGroupCount;
  return { contours: merged.contours, diagnostics };
}

export function nestInnerOpeningsInContour(outerBoundary, candidateOpenings, options = {}) {
  const {
    minOpeningAreaSqM = 1, minClearanceFromOuterMm = 100, elevationMm = outerBoundary[0]?.zMm ?? 0
  } = options;
  const innerLoops = [];
  const rejected = [];
  for (const { id, polygon } of candidateOpenings) {
    const loop = (polygon ?? []).map(p => ({ xMm: p.xMm, yMm: p.yMm, zMm: elevationMm }));
    if (loop.length > 3 && same(loop[0], loop.at(-1))) loop.pop();
    let reason;
    // Validate the input loop before any reversal so self-touching loops
    // cannot be silently repaired into a different opening.
    try {
      validateHorizontalProfile(loop);
    } catch {
      reason = 'invalid_opening_polygon';
    }
    if (!reason && Math.abs(area(loop)) / 1e6 < minOpeningAreaSqM) reason = 'opening_below_minimum_area';
    if (!reason && (!loop.every(p => inside(p, outerBoundary)) ||
        polygonDistance(loop, outerBoundary) < Math.max(EPS, minClearanceFromOuterMm))) reason = 'outside_or_too_close_to_outer_boundary';
    if (!reason && innerLoops.some(other => polygonDistance(loop, other) <= EPS ||
        inside(loop[0], other) || inside(other[0], loop))) reason = 'overlapping_inner_opening';
    if (!reason && innerLoops.length === 32) reason = 'floor_inner_loop_limit';
    if (reason) rejected.push({ id, reason });
    else innerLoops.push(area(loop) < 0 ? loop : loop.reverse());
  }
  return { innerLoops, acceptedCount: innerLoops.length, rejected };
}

const nativeId = id => Number.isSafeInteger(id) && id > 0;
const floorEntries = (collection, key) => (collection instanceof Map ? collection.get(key) : collection?.[key]) ?? [];
const totalArea = contours => contours.reduce((sum, contour) => sum + contour.areaSqM, 0);
const validPoint = p => Number.isFinite(p?.xMm) && Number.isFinite(p?.yMm);

function boundariesMeet(a, b) {
  return inside(a[0], b) || inside(b[0], a) || polygonDistance(a, b) <= EPS;
}

function shaftOpeningsAtLevel(operations, elevationMm, elevationById) {
  return operations.filter(op => {
    if (op.operationType !== 'create_opening' || (op.openingKind && op.openingKind !== 'shaft')) return false;
    const bottom = op.bottomElevationMm ?? op.baseElevationMm ?? elevationById.get(op.bottomLevelId ?? op.baseLevelId);
    const top = op.topElevationMm ?? elevationById.get(op.topLevelId);
    return Number.isFinite(bottom) && Number.isFinite(top) && bottom <= elevationMm && elevationMm <= top;
  }).map(op => ({ id: op.id, kind: 'shaft', polygon: op.boundary }));
}

export function synthesizeBuildingSlabsAndRoofs({
  boundLevels = [], archFloorOperations, structFloorOperations, stairOpeningOperations = [],
  floorOpeningCandidatesByFloor, floorTypeId, roofTypeId, floorStructural = true,
  emitJoinGeometry = true, options = {}
} = {}) {
  const floorOpsByFloor = new Map();
  const roofOpsByFloor = new Map();
  const joinOpsByFloor = new Map();
  const levels = [...boundLevels].sort((a, b) => a.elevationMm - b.elevationMm);
  const elevationById = new Map(levels.map(level => [level.levelId, level.elevationMm]));
  const summary = {
    floorsClosedCount: 0, totalFloorSlabsEmitted: 0, totalRoofsEmitted: 0,
    totalInnerOpeningsNested: 0, totalRoofJoinsEmitted: 0, totalFloorAreaSqM: 0,
    totalRoofAreaSqM: 0, preMergeFloorContourCount: 0, mergedFloorGroupCount: 0, perFloor: [], unclosedFloors: []
  };
  let occupiedContours = [];
  const usedTokens = new Set();
  for (const [index, level] of levels.entries()) {
    const { floorKey, levelId, elevationMm } = level;
    if (options.floorsFilter && !options.floorsFilter.has(floorKey.toUpperCase())) continue;
    const isRoof = level.isRoof === true || /^(?:RF|ROOF|屋面|屋顶|机房|MRF)/i.test(floorKey) || index === levels.length - 1;
    const arch = floorEntries(archFloorOperations, floorKey);
    const walls = arch.filter(op => {
      const height = op.heightMm ?? (elevationById.get(op.topLevelId) - elevationMm +
        (op.topOffsetMm ?? 0) - (op.offsetMm ?? 0));
      return op.operationType === 'create_wall' && height >= 1000 && validPoint(op.start) && validPoint(op.end);
    });
    const structural = floorEntries(structFloorOperations, floorKey);
    const beams = structural.filter(op =>
      op.operationType === 'create_structural_beam' && validPoint(op.start) && validPoint(op.end));
    const anchorPoints = [...(options.anchorPoints ?? []), ...structural
      .filter(op => op.operationType === 'create_structural_column' && validPoint(op.point))
      .map(op => op.point)];
    const segments = [...walls, ...beams].map(op => ({
      x1: op.start.xMm, y1: op.start.yMm, x2: op.end.xMm, y2: op.end.yMm
    }));
    const { contours: outer, diagnostics } = extractPlanarOuterContours(segments,
      { ...options, elevationMm, anchorPoints });
    const explicit = arch.filter(op => op.operationType === (isRoof ? 'create_footprint_roof' : 'create_floor'));
    const row = {
      floorKey, isRoof, explicitOperationCount: explicit.length, contourCount: outer.length,
      ignoredInteriorContourCount: diagnostics.ignoredInteriorContourCount, diagnostics,
      floorSlabsEmitted: 0, roofsEmitted: 0, innerOpeningsNested: 0, roofJoinsEmitted: 0,
      rejectedOpenings: []
    };
    summary.perFloor.push(row);
    if (outer.length) summary.floorsClosedCount++;
    if (!outer.length && !explicit.length) summary.unclosedFloors.push({ floorKey, reasons: diagnostics.rejectedReasons });
    const typeId = isRoof ? roofTypeId : floorTypeId;
    if (outer.length && !explicit.length && (!nativeId(typeId) || !nativeId(levelId))) {
      row.skippedReason = 'missing_type_or_level_id';
    }

    // Keep IDs bounded and unique even for long or non-ASCII floor names.
    let prefix = /^[A-Za-z0-9_-]{1,48}$/.test(floorKey) ? floorKey : `level_${index + 1}`;
    if (usedTokens.has(prefix)) prefix = `level_${index + 1}_cad`;
    while (usedTokens.has(prefix)) prefix += '_';
    usedTokens.add(prefix);
    if (!isRoof) {
      summary.preMergeFloorContourCount += diagnostics.preMergeContourCount;
      summary.mergedFloorGroupCount += diagnostics.mergedGroupCount;
      if (!explicit.length && nativeId(typeId) && nativeId(levelId)) {
        const openingCandidates = [
          ...floorEntries(floorOpeningCandidatesByFloor, floorKey),
          ...shaftOpeningsAtLevel(stairOpeningOperations, elevationMm, elevationById)
        ];
        const floorOps = outer.map(({ boundary, areaSqM }, i) => {
          const { innerLoops, acceptedCount, rejected } = nestInnerOpeningsInContour(boundary, openingCandidates,
            { ...options, elevationMm });
          row.innerOpeningsNested += acceptedCount;
          row.rejectedOpenings.push(...rejected);
          summary.totalFloorAreaSqM += areaSqM - innerLoops.reduce((sum, loop) => sum + Math.abs(area(loop)) / 1e6, 0);
          return {
            id: `auto_floor_${prefix}_${i + 1}`, operationType: 'create_floor', floorTypeId, levelId,
            structural: floorStructural !== false, boundary, ...(innerLoops.length && { innerLoops })
          };
        });
        if (floorOps.length) floorOpsByFloor.set(floorKey, floorOps);
        row.floorSlabsEmitted = floorOps.length;
      }
      // A setback comparison uses the nearest occupied level beneath the roof,
      // including an explicitly modeled slab when plans lack a wall/beam loop.
      occupiedContours = outer.length ? outer : explicit.map(({ boundary }) => ({
        boundary, areaSqM: Math.abs(area(boundary)) / 1e6
      }));
    } else if (!explicit.length && outer.length && nativeId(typeId) && nativeId(levelId)) {
      const mainDecks = [];
      if (totalArea(outer) < totalArea(occupiedContours) * 0.5) {
        for (const contour of occupiedContours) {
          const ordered = contour.boundary.slice();
          const start = ordered.reduce((best, point, i) => compare(point, ordered[best]) < 0 ? i : best, 0);
          const rotated = ordered.slice(start).concat(ordered.slice(0, start));
          const ccw = area(rotated) > 0 ? rotated : [rotated[0], ...rotated.slice(1).reverse()];
          const boundary = ccw.map(p => ({ xMm: p.xMm, yMm: p.yMm, zMm: elevationMm }));
          try {
            validateHorizontalProfile(boundary);
          } catch {
            row.diagnostics.rejectedReasons.push('invalid_main_roof_deck_boundary');
            continue;
          }
          mainDecks.push({ ...contour, boundary });
        }
      }
      const roofContours = outer.filter(contour => {
        if (!mainDecks.some(deck => boundariesMeet(contour.boundary, deck.boundary))) return true;
        (row.suppressedPenthouseContours ??= []).push(contour);
        return false;
      });
      if (mainDecks.length) row.isMainDeckFallback = true;
      roofContours.push(...mainDecks);
      const roofOps = roofContours.map(({ boundary }, i) => ({
        id: `auto_roof_${prefix}_${i + 1}`, operationType: 'create_footprint_roof', roofTypeId, levelId,
        boundary, edgeSlopes: boundary.map(() => 0)
      }));
      roofOpsByFloor.set(floorKey, roofOps);
      row.roofsEmitted = roofOps.length;
      summary.totalRoofAreaSqM += totalArea(roofContours);

      if (emitJoinGeometry) {
        const joins = [];
        const ids = new Set();
        for (const roof of roofOps) {
          const edges = edgesOf(roof.boundary);
          for (const wall of walls) {
            if (joins.length >= 24) break;
            if (typeof wall.id !== 'string' || !wall.id.trim() || wall.id.length > 80 || wall.id === roof.id) continue;
            const key = JSON.stringify([wall.id, roof.id]);
            if (ids.has(key) || [wall.start, interpolate(wall.start, wall.end, 0.5), wall.end]
              .some(p => !edges.some(([a, b]) => pointDistance(p, a, b) <= 300))) continue;
            ids.add(key);
            joins.push({
              id: `auto_roof_join_${prefix}_${joins.length + 1}`, operationType: 'join_geometry',
              firstElementId: `@${wall.id}`, secondElementId: `@${roof.id}`,
              action: 'ensure_first_cuts', skipIfUnjoinable: true
            });
          }
        }
        if (joins.length) joinOpsByFloor.set(floorKey, joins);
        row.roofJoinsEmitted = joins.length;
      }
    }
    summary.totalFloorSlabsEmitted += row.floorSlabsEmitted;
    summary.totalRoofsEmitted += row.roofsEmitted;
    summary.totalInnerOpeningsNested += row.innerOpeningsNested;
    summary.totalRoofJoinsEmitted += row.roofJoinsEmitted;
  }
  return { floorOpsByFloor, roofOpsByFloor, joinOpsByFloor, summary };
}
