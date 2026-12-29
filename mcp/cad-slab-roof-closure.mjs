import { validateHorizontalProfile } from './ceiling-creation.mjs';

import polygonClipping from 'polygon-clipping';
import { validateOperations } from './workflows.mjs';

const EPS = 1e-5;
const MAX_PROFILE_VERTICES = 128;
const MIN_SKETCH_EDGE_MM = 1.5;
const DEFAULT_MIN_AREA_SQ_M = 6;
const round2 = value => Math.round(value * 100) / 100;
const xy = (x, y) => ({ xMm: x, yMm: y });
const sub = (a, b) => xy(a.xMm - b.xMm, a.yMm - b.yMm);
const cross = (a, b) => a.xMm * b.yMm - a.yMm * b.xMm;
const dot = (a, b) => a.xMm * b.xMm + a.yMm * b.yMm;
const distance = (a, b) => Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm);
const compare = (a, b) => a.xMm - b.xMm || a.yMm - b.yMm;
const interpolate = (a, b, t) => xy(a.xMm + (b.xMm - a.xMm) * t, a.yMm + (b.yMm - a.yMm) * t);
const edgesOf = points => points.map((p, i) => [p, points[(i + 1) % points.length]]);
const perimeter = loop => edgesOf(loop).reduce((sum, edge) => sum + distance(...edge), 0);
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
  if (Math.max(a.xMm, b.xMm) + EPS < Math.min(c.xMm, d.xMm) ||
      Math.max(c.xMm, d.xMm) + EPS < Math.min(a.xMm, b.xMm) ||
      Math.max(a.yMm, b.yMm) + EPS < Math.min(c.yMm, d.yMm) ||
      Math.max(c.yMm, d.yMm) + EPS < Math.min(a.yMm, b.yMm)) return false;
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

// Use the same edge/intersection test as the closure engine. Both endpoints
// can be inside a concave perimeter while the segment crosses its recess.
export function segmentsOutsidePlanarContour(boundary, segments, toleranceMm = 1) {
  return segments.filter(({ x1, y1, x2, y2 }) =>
    !containsContour(boundary, [xy(x1, y1), xy(x2, y2)], toleranceMm));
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
  if (source instanceof Set) {
    for (const id of source) sources.add(id);
  } else if (source !== undefined) sources.add(source);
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

function planarEdges(vertices) {
  const edges = [];
  for (const a of vertices.values()) {
    for (const [b, sources] of a.neighbors) {
      if (compare(a.point, b.point) < 0) edges.push([a.point, b.point, sources]);
    }
  }
  return edges;
}

function bridgeGaps({ vertices, intern }, maxGap) {
  if (!(maxGap > 0)) return 0;
  const graphEdges = planarEdges(vertices);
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

function extendTJunctions(graph, maxGap) {
  if (!(maxGap > 0)) return { graph, count: 0 };
  const edges = planarEdges(graph.vertices);
  const rays = [...graph.vertices.values()].filter(v => v.neighbors.size === 1).map(v => {
    const other = v.neighbors.keys().next().value.point;
    return [v.point, interpolate(other, v.point, 1 + maxGap / distance(other, v.point))];
  });
  const stops = new Map();
  forNearbyPairs([...edges, ...rays], EPS, (i, j) => {
    if ((i < edges.length) === (j < edges.length)) return;
    const ray = Math.max(i, j) - edges.length;
    const [p, q] = rays[ray];
    const [a, b] = edges[Math.min(i, j)];
    const hit = lineIntersection(p, q, a, b);
    if (!hit || hit[0] * maxGap <= EPS || hit[0] > 1 ||
        hit[1] < -EPS / distance(a, b) || hit[1] > 1 + EPS / distance(a, b)) return;
    const angle = Math.abs(cross(sub(q, p), sub(b, a))) / (maxGap * distance(a, b));
    const stop = stops.get(ray);
    if (!stop || hit[0] < stop.t - EPS / maxGap || (Math.abs(hit[0] - stop.t) * maxGap <= EPS && angle > stop.angle)) {
      const end = hit[1] <= 0 ? a : hit[1] >= 1 ? b : interpolate(a, b, hit[1]);
      stops.set(ray, { t: hit[0], angle, end });
    }
  });
  // Stop at the first obstruction. Only a transverse edge can close a T.
  const extensions = [...stops].filter(([, stop]) => stop.angle >= Math.SQRT1_2)
    .map(([ray, stop]) => [rays[ray][0], stop.end]);
  return { graph: extensions.length ? buildGraph([...edges, ...extensions]) : graph, count: extensions.length };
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

function sanitizePolygonLoop(points, zMm) {
  const z = round2(zMm);
  const loop = points.map(p => ({ xMm: p.xMm, yMm: p.yMm, zMm: z }));
  for (let changed = true; changed && loop.length >= 3;) {
    changed = false;
    for (let i = 0; i < loop.length; i++) {
      const prev = loop[(i + loop.length - 1) % loop.length];
      const a = loop[i];
      const b = loop[(i + 1) % loop.length];
      const chord = sub(b, prev);
      if (distance(prev, a) < MIN_SKETCH_EDGE_MM || distance(prev, b) < MIN_SKETCH_EDGE_MM ||
          Math.abs(cross(sub(a, prev), sub(b, a))) < 1e-4 ||
          Math.abs(cross(chord, sub(a, prev))) < Math.hypot(chord.xMm, chord.yMm)) {
        loop.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return loop;
}

// The CAD envelope can exceed the operation limit before it is partitioned.
function validateCadBoundary(boundary) {
  if (boundary.length <= MAX_PROFILE_VERTICES) return validateHorizontalProfile(boundary);
  const z = boundary[0].zMm;
  for (const [i, [a, b]] of edgesOf(boundary).entries()) {
    const prev = boundary[(i + boundary.length - 1) % boundary.length];
    if ([a.xMm, a.yMm, a.zMm].some(v => !Number.isFinite(v) || Math.abs(v) > 1e8) ||
        Math.abs(a.zMm - z) > 0.01 || distance(a, b) < 1 ||
        Math.abs(cross(sub(a, prev), sub(b, a))) < 1e-8) throw new Error('invalid_cad_boundary');
    for (let j = i + 2; j < boundary.length; j++) {
      const next = (j + 1) % boundary.length;
      if (next !== i && intersects(a, b, boundary[j], boundary[next])) throw new Error('self_intersecting_cad_boundary');
    }
  }
  if (Math.abs(area(boundary)) < 1) throw new Error('insufficient_cad_boundary_area');
  return boundary;
}

function simplifyDraftingJogs(boundary) {
  const loop = boundary.slice();
  for (let changed = true; changed && loop.length > 3;) {
    changed = false;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[(i + loop.length - 1) % loop.length];
      const b = loop[i];
      const c = loop[(i + 1) % loop.length];
      const first = sub(b, a);
      const second = sub(c, b);
      const nearCollinear = dot(first, second) > 0 &&
        (pointDistance(b, a, c) <= 15 || Math.abs(cross(first, second)) <=
          distance(a, b) * distance(b, c) * Math.sin(Math.PI / 120));
      const microJog = distance(a, b) < 80 && distance(b, c) < 80;
      if ((!nearCollinear && !microJog) || distance(a, c) < 50) continue;
      const crosses = edgesOf(loop).some(([p, q]) => p !== a && p !== b && p !== c &&
        q !== a && q !== b && q !== c && intersects(a, c, p, q));
      if (crosses) continue;
      loop.splice(i, 1);
      changed = true;
      break;
    }
  }
  return loop;
}

function simplifyClosedByDistance(loop, tolerance) {
  // Two open chains with distinct anchors avoid a degenerate closing chord.
  const farthest = loop.reduce((best, p, i) => distance(loop[0], p) > distance(loop[0], loop[best]) ? i : best, 0);
  const simplifyChain = chain => {
    const keep = new Set([0, chain.length - 1]);
    const ranges = [[0, chain.length - 1]];
    while (ranges.length) {
      const [start, end] = ranges.pop();
      let far = tolerance;
      let split;
      for (let i = start + 1; i < end; i++) {
        const deviation = pointDistance(chain[i], chain[start], chain[end]);
        if (deviation > far) { far = deviation; split = i; }
      }
      if (split === undefined) continue;
      keep.add(split);
      ranges.push([start, split], [split, end]);
    }
    return chain.filter((_, i) => i < chain.length - 1 && keep.has(i));
  };
  return [...simplifyChain(loop.slice(0, farthest + 1)), ...simplifyChain([...loop.slice(farthest), loop[0]])];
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
  const maxSteps = blockEdges.length * 2 + 4;
  let from = start;
  let to = first;
  do {
    walk.push([from, to]);
    if (walk.length > maxSteps) return null;
    const next = ordered.get(to);
    const prevIdx = next.indexOf(from);
    if (prevIdx < 0) return null;
    [from, to] = [to, next[(prevIdx + next.length - 1) % next.length]];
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
const clippingPolygon = ({ boundary, innerHoles = [] }) => [boundary, ...innerHoles].map(clippingRing);
const clippingArea = polygons => polygons.reduce((sum, rings) => sum + rings.reduce((net, ring, i) =>
  net + (i ? -1 : 1) * Math.abs(area(fromClippingRing(ring))), 0), 0);

function sharedSeam([a, b], [c, d], tolerance, minLength) {
  const ab = sub(b, a);
  const cd = sub(d, c);
  const length = distance(a, b);
  const otherLength = distance(c, d);
  if (dot(ab, cd) > -Math.cos(3 * Math.PI / 180) * length * otherLength) return null;
  const cAlong = projection(c, a, b);
  const dAlong = projection(d, a, b);
  const start = Math.max(0, dAlong);
  const end = Math.min(1, cAlong);
  if (end <= start || (end - start) * length + EPS < minLength) return null;

  const first = start === 0 ? a : interpolate(a, b, start);
  const last = end === 1 ? b : interpolate(a, b, end);
  const onOther = position => interpolate(c, d, (position - cAlong) / (dAlong - cAlong));
  const oppositeFirst = onOther(start);
  const oppositeLast = onOther(end);
  const gaps = [oppositeFirst, oppositeLast].map((p, i) => -cross(ab, sub(p, i ? last : first)) / length);
  if (gaps.some(gap => Math.abs(gap) > tolerance + EPS)) return null;
  // The rings are CCW. Fill only the measured strip between their facing edges.
  if (gaps.every(gap => gap >= -EPS) && gaps.some(gap => gap > EPS)) {
    // Make the strip cross each seam by a numerical epsilon so that projecting
    // onto a rotated edge cannot leave a microscopic gap in the Boolean input.
    const [nearStart, farStart] = extendStripEnd(first, oppositeFirst, gaps[0]);
    const [nearEnd, farEnd] = extendStripEnd(last, oppositeLast, gaps[1]);
    return [nearStart, farStart, farEnd, nearEnd];
  }
  return gaps.every(gap => Math.abs(gap) <= EPS) ? [] : null;
}

function extendStripEnd(near, far, gap) {
  if (gap <= EPS) return [near, far];
  const extension = EPS / gap;
  return [interpolate(near, far, -extension), interpolate(near, far, 1 + extension)];
}

function orderedBoundary(loop, z, clockwise = false) {
  loop = sanitizePolygonLoop(loop, z);
  return orderSimpleBoundary(loop, clockwise);
}

function orderSimpleBoundary(loop, clockwise) {
  validateCadBoundary(loop);
  if ((area(loop) < 0) !== clockwise) loop.reverse();
  const start = loop.reduce((best, point, i) => compare(point, loop[best]) < 0 ? i : best, 0);
  return loop.slice(start).concat(loop.slice(0, start));
}

function splitAtPinch(loop) {
  for (let i = 0; i < loop.length; i++) {
    const point = loop[i];
    for (let j = i + 2; j < loop.length; j++) {
      if (i === 0 && j === loop.length - 1) continue;
      if (distance(point, loop[j]) < MIN_SKETCH_EDGE_MM) {
        return [loop.slice(i, j), [point, ...loop.slice(j + 1), ...loop.slice(0, i)]];
      }
    }
    for (let j = 0; j < loop.length; j++) {
      const next = (j + 1) % loop.length;
      if (j === i || next === i || pointDistance(point, loop[j], loop[next]) >= 1) continue;
      const walk = loop.slice(i).concat(loop.slice(0, i));
      const cut = (j - i + loop.length) % loop.length + 1;
      if (cut >= 3 && cut <= walk.length - 2) return [walk.slice(0, cut), [point, ...walk.slice(cut)]];
    }
  }
  return null;
}

function simpleBoundaries(points, z, clockwise, minAreaSqM) {
  const loop = sanitizePolygonLoop(points, z);
  if (loop.length < 3 && Math.abs(area(points)) < 1) throw new Error('insufficient_area');
  try {
    return [orderSimpleBoundary(loop, clockwise)];
  } catch (error) {
    const pinch = splitAtPinch(loop);
    if (!pinch) throw error;
    const sign = Math.sign(area(loop));
    const retained = pinch.map(piece => sanitizePolygonLoop(piece, z))
      .filter(piece => Math.abs(area(piece)) >= Math.max(1, minAreaSqM * 1e6));
    if (!retained.length || retained.some(piece => Math.sign(area(piece)) !== sign)) throw error;
    const boundaries = retained.flatMap(piece => simpleBoundaries(piece, z, clockwise, minAreaSqM));
    if (boundaries.some((boundary, i) => boundaries.slice(0, i).some(other =>
      clippingArea(polygonClipping.intersection([clippingRing(boundary)], [clippingRing(other)])) > 1))) throw error;
    return boundaries;
  }
}

function sketchPolygons(polygon, z, minAreaSqM) {
  const [outer, ...holes] = polygon;
  const profiles = simpleBoundaries(fromClippingRing(outer), z, false, minAreaSqM).map(boundary => [boundary]);
  for (const ring of holes) {
    for (const hole of simpleBoundaries(fromClippingRing(ring), z, true, 0)) {
      const owner = profiles.find(([boundary]) => containsContour(boundary, hole));
      if (!owner) throw new Error('inner_loop_outside_sketch');
      owner.push(hole);
    }
  }
  return profiles;
}

function holesFit(boundary, holes) {
  return holes.every((loop, i) => inside(loop[0], boundary) && polygonDistance(loop, boundary) > EPS &&
    holes.slice(0, i).every(other => polygonDistance(loop, other) > EPS &&
      !inside(loop[0], other) && !inside(other[0], loop)));
}

function safeSmallerBoundary(candidate, original, holes) {
  try {
    const boundary = orderedBoundary(simplify(candidate, 1, 2 * EPS), original[0].zMm);
    if (boundary.length >= original.length || edgesOf(boundary).some(edge => distance(...edge) < 50)) return null;
    const netArea = area(original) + holes.reduce((sum, loop) => sum + area(loop), 0);
    if (Math.abs(area(boundary) - area(original)) > 0.05 * netArea || !holesFit(boundary, holes)) return null;
    return boundary;
  } catch {
    return null;
  }
}

// Partition the net polygon so a seam either misses a hole or exposes the
// clipped parts of that void on the adjacent outer boundaries.
function splitSketchPolygon(polygon, elevationMm, maxHoles, minAreaSqM, depth = 0) {
  return sketchPolygons(polygon, elevationMm, minAreaSqM).flatMap(loops =>
    splitSketchProfile(loops, elevationMm, maxHoles, minAreaSqM, depth));
}

function splitSketchProfile(loops, elevationMm, maxHoles, minAreaSqM, depth) {
  if (loops.length - 1 <= maxHoles && loops.every(loop => loop.length <= MAX_PROFILE_VERTICES) &&
      holesFit(loops[0], loops.slice(1))) {
    return [loops];
  }
  if (depth === 24) throw new Error('sketch_split_depth_exceeded');
  const polygon = loops.map(clippingRing);
  const expectedArea = clippingArea([polygon]);
  const areaTolerance = Math.max(1, expectedArea * 1e-9);
  const [outer, ...holes] = polygon;
  const ranges = [0, 1].map(axis => outer.map(p => p[axis]).sort((a, b) => a - b));
  const cuts = ranges.flatMap((values, axis) => {
    // Try the median gaps first, favoring cuts that keep openings intact.
    const coordinates = [...values, ...holes.flatMap(ring => ring.map(p => p[axis]))];
    const distinct = [...new Set(coordinates)].sort((a, b) => a - b);
    return distinct.slice(1).map((end, i) => {
      const cut = (distinct[i] + end) / 2;
      const splitsHole = holes.some(ring => ring.some(p => p[axis] < cut) && ring.some(p => p[axis] > cut));
      const before = values.findIndex(value => value > cut);
      const holePenalty = holes.length && splitsHole === (maxHoles > 0) ? 1 : 0;
      return { axis, cut, score: Math.abs(before / values.length - 0.5) + holePenalty };
    });
  }).sort((a, b) => a.score - b.score);
  for (const { axis, cut } of cuts) {
    const lower = ranges.map(values => values[0]);
    const upper = ranges.map(values => values.at(-1));
    const leftUpper = upper.slice();
    const rightLower = lower.slice();
    leftUpper[axis] = rightLower[axis] = cut;
    const clip = ([x0, y0], [x1, y1]) => polygonClipping.intersection(polygon,
      [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]);
    try {
      const pieces = [...clip(lower, leftUpper), ...clip(rightLower, upper)];
      if (pieces.length < 2 || pieces.some(piece => clippingArea([piece]) >= expectedArea) ||
          Math.abs(clippingArea(pieces) - expectedArea) > areaTolerance) continue;
      // Both sides must keep the same cut line when a nearby short edge collapses.
      const snapToCut = point => {
        if (Math.abs(point[axis] - cut) >= MIN_SKETCH_EDGE_MM) return point;
        return axis === 0 ? [cut, point[1]] : [point[0], cut];
      };
      return pieces.flatMap(piece => splitSketchPolygon(
        piece.map(ring => ring.map(snapToCut)), elevationMm, maxHoles, minAreaSqM, depth + 1));
    } catch {
      // A cut can leave a degenerate edge near a corner. Try the next gap.
    }
  }
  throw new Error('no_valid_sketch_partition');
}

function floorProfiles(boundary, innerLoops, minAreaSqM) {
  if (innerLoops.length > 32 || innerLoops.some(loop => loop.length > MAX_PROFILE_VERTICES) || !holesFit(boundary, innerLoops)) {
    return splitSketchProfile([boundary, ...innerLoops], boundary[0].zMm, 32, minAreaSqM, 0);
  }
  if (boundary.length <= MAX_PROFILE_VERTICES) return [[boundary, ...innerLoops]];
  const original = boundary;
  const simplified = safeSmallerBoundary(simplifyDraftingJogs(original), original, innerLoops) ?? original;
  if (simplified.length <= MAX_PROFILE_VERTICES) return [[simplified, ...innerLoops]];
  for (const tolerance of [25, 50, 80, 120]) {
    const candidate = safeSmallerBoundary(simplifyClosedByDistance(simplified, tolerance), original, innerLoops);
    if (candidate?.length <= MAX_PROFILE_VERTICES) return [[candidate, ...innerLoops]];
  }
  try {
    return splitSketchProfile([original, ...innerLoops], original[0].zMm, 32, minAreaSqM, 0);
  } catch (error) {
    const candidate = safeSmallerBoundary(simplifyClosedByDistance(simplified, 180), original, innerLoops);
    if (candidate?.length <= MAX_PROFILE_VERTICES) return [[candidate, ...innerLoops]];
    throw error;
  }
}

export function mergeAdjacentCoplanarContours(contours, options = {}) {
  const { mergeToleranceMm = 150, minSharedEdgeMm = 100, elevationMm,
    preserveMergedHoles = false, minAreaSqM = DEFAULT_MIN_AREA_SQ_M } = options;
  const result = { contours, mergedGroupCount: 0, preMergeCount: contours.length, postMergeCount: contours.length };
  if (contours.length < 2) return result;

  const inputs = contours.flatMap((contour, index) => {
    if (!preserveMergedHoles && contour.innerHoles?.length) return [];
    const z = contour.boundary[0]?.zMm ?? elevationMm ?? 0;
    let loop;
    try {
      loop = orderedBoundary(contour.boundary, z);
    } catch {
      return [];
    }
    const xs = loop.map(p => p.xMm);
    const ys = loop.map(p => p.yMm);
    return [{ index, contour, z, loop, ring: clippingPolygon({ boundary: loop, innerHoles: contour.innerHoles }), edges: edgesOf(loop),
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
      const additions = [...group.slice(1).map(member => member.ring), ...seams];
      // Keep the Boolean area accounting on the source coordinates. Moving
      // seam vertices between operations would change the overlap measurement.
      for (const polygon of additions) {
        const polygonArea = clippingArea([polygon]);
        maximumArea += polygonArea;
        expectedArea += polygonArea - clippingArea(polygonClipping.intersection(union, polygon));
        union = polygonClipping.union(union, polygon);
      }
      if (union.length !== 1 || (!preserveMergedHoles && union[0].length !== 1)) continue;
      const profiles = sketchPolygons(union[0], z, minAreaSqM);
      if (profiles.length !== 1) continue;
      const [boundary, ...innerHoles] = profiles[0];
      const mergedArea = area(boundary) + innerHoles.reduce((sum, loop) => sum + area(loop), 0);
      const areaTolerance = Math.max(1, maximumArea * 1e-9,
        profiles[0].reduce((sum, loop) => sum + perimeter(loop), 0) * MIN_SKETCH_EDGE_MM);
      if (!holesFit(boundary, innerHoles) ||
          Math.abs(mergedArea - expectedArea) > areaTolerance || mergedArea > maximumArea + areaTolerance ||
          group.some(member => !containsContour(boundary, member.loop, MIN_SKETCH_EDGE_MM))) continue;

      replacements.set(input.index, {
        boundary, areaSqM: mergedArea / 1e6,
        ...(innerHoles.length && { innerHoles }),
        perimeterMm: perimeter(boundary),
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
    snapToleranceMm = 120, maxBridgeGapMm = 1500, minAreaSqM = DEFAULT_MIN_AREA_SQ_M,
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
  const noded = buildGraph(snapJunctions(snapped, snapToleranceMm, fixed));
  const bridgedGapCount = bridgeGaps(noded, maxBridgeGapMm);
  const { graph, count: bridgedJunctionCount } = extendTJunctions(noded, maxBridgeGapMm);
  const prunedSpurCount = pruneSpurs(graph.vertices);
  const diagnostics = {
    inputSegmentCount: segments.length, prunedSpurCount, bridgedGapCount, bridgedJunctionCount,
    componentCount: 0, rejectedReasons: []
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
    const simple = simplify(raw.slice(), minEdgeLengthMm, raw.length > MAX_PROFILE_VERTICES ? 2 * EPS : 5);
    // If approximate collinear simplification invalidates a narrow feature,
    // try the original walk.
    let boundaries;
    let rejection;
    for (const loop of [simple, raw]) {
      try {
        boundaries = simpleBoundaries(loop, elevationMm, false, minAreaSqM);
        break;
      } catch (error) {
        rejection = error.message.replace(/^Ceiling /, 'Contour ');
      }
    }
    if (boundaries) {
      const sources = new Set(outline.flatMap(([a, b]) => [...a.neighbors.get(b)]));
      contours.push(...boundaries.map(boundary => ({
        boundary, areaSqM: area(boundary) / 1e6, perimeterMm: perimeter(boundary),
        vertexCount: boundary.length, sourceSegmentCount: sources.size
      })));
    } else diagnostics.rejectedReasons.push(rejection);
  }
  if (!diagnostics.componentCount) diagnostics.rejectedReasons.push('no_closed_perimeter');
  const outer = options.includeInteriorContours ? contours : contours.filter(contour => !contours.some(other =>
    other.areaSqM > contour.areaSqM && containsContour(other.boundary, contour.boundary)));
  diagnostics.ignoredInteriorContourCount = contours.length - outer.length;
  outer.sort((a, b) => compare(a.boundary[0], b.boundary[0]) || b.areaSqM - a.areaSqM);
  const merged = options.mergeAdjacentContours === false
    ? { contours: outer, preMergeCount: outer.length, postMergeCount: outer.length, mergedGroupCount: 0 }
    : mergeAdjacentCoplanarContours(outer, { ...options, elevationMm });
  const accepted = merged.contours.filter(contour => {
    if (contour.areaSqM >= minAreaSqM) return true;
    diagnostics.rejectedReasons.push('insufficient_area');
    return false;
  });
  diagnostics.preMergeContourCount = merged.preMergeCount;
  diagnostics.postMergeContourCount = merged.postMergeCount;
  diagnostics.mergedGroupCount = merged.mergedGroupCount;
  return { contours: accepted, diagnostics };
}

// An explicitly reviewed opening sharing an edge is part of the outer
// sketch. Keep it separate from heuristic shaft and inner-loop detection.
export function cutFloorEdgeOpening(outerBoundary, opening) {
  const z = outerBoundary[0]?.zMm ?? 0;
  if (![...outerBoundary,...opening].every(p=>Number.isFinite(p.xMm) && Number.isFinite(p.yMm) &&
      Number.isFinite(p.zMm ?? z) && Math.abs((p.zMm ?? z)-z)<=EPS))
    throw new Error('edge_opening_plane_mismatch');
  const outer = orderedBoundary(outerBoundary,z);
  const cut = orderedBoundary(opening,z,true);
  if (!containsContour(outer,cut) || !edgesOf(outer).some(edge =>
      edgesOf(cut).some(other => sharedSeam(edge,other,0,MIN_SKETCH_EDGE_MM))))
    throw new Error('edge_opening_not_contained_on_edge');
  const result = polygonClipping.difference([clippingRing(outer)],[clippingRing(cut)]);
  if (result.length!==1 || result[0].length!==1)
    throw new Error('edge_opening_splits_or_removes_floor');
  const boundary = orderedBoundary(fromClippingRing(result[0][0]),z);
  if (Math.abs(area(boundary) - (area(outer)+area(cut)))>1 || !containsContour(outer,boundary))
    throw new Error('edge_opening_area_mismatch');
  return boundary;
}

export function nestInnerOpeningsInContour(outerBoundary, candidateOpenings, options = {}) {
  const {
    minOpeningAreaSqM = 1, minClearanceFromOuterMm = 100, elevationMm = outerBoundary[0]?.zMm ?? 0,
    existingInnerLoops = []
  } = options;
  const innerLoops = [...existingInnerLoops];
  const acceptedIds = [];
  const rejected = [];
  for (const { id, polygon } of candidateOpenings) {
    let loop;
    let reason;
    try {
      loop = orderedBoundary(polygon ?? [], elevationMm, true);
    } catch {
      reason = 'invalid_opening_polygon';
    }
    if (!reason && Math.abs(area(loop)) / 1e6 < minOpeningAreaSqM) reason = 'opening_below_minimum_area';
    if (!reason && (!loop.every(p => inside(p, outerBoundary)) ||
        polygonDistance(loop, outerBoundary) < Math.max(EPS, minClearanceFromOuterMm))) reason = 'outside_or_too_close_to_outer_boundary';
    if (!reason && innerLoops.some(other => polygonDistance(loop, other) <= EPS ||
        inside(loop[0], other) || inside(other[0], loop))) reason = 'overlapping_inner_opening';
    if (!reason && innerLoops.length >= 32) reason = 'floor_inner_loop_limit';
    if (reason) rejected.push({ id, reason });
    else {
      innerLoops.push(loop);
      if (id) acceptedIds.push(id);
    }
  }
  return { innerLoops, acceptedIds, acceptedCount: innerLoops.length, rejected };
}

const nativeId = id => Number.isSafeInteger(id) && id > 0;
const floorEntries = (collection, key) => (collection instanceof Map ? collection.get(key) : collection?.[key]) ?? [];
const totalArea = contours => contours.reduce((sum, contour) => sum + contour.areaSqM, 0);
const validPoint = p => Number.isFinite(p?.xMm) && Number.isFinite(p?.yMm);

function framedRoofPerimeter(contours, beams) {
  return contours.some(({ boundary, perimeterMm }) => {
    let supported = 0;
    for (const [a, b] of edgesOf(boundary)) {
      const length = distance(a, b);
      const intervals = [];
      for (const { start, end } of beams) {
        if ([start, end].some(p => Math.abs(cross(sub(b, a), sub(p, a))) > 150 * length)) continue;
        const [first, last] = [projection(start, a, b), projection(end, a, b)].sort((x, y) => x - y);
        if (first < 1 && last > 0) intervals.push([Math.max(0, first), Math.min(1, last)]);
      }
      let coveredThrough = 0;
      for (const [first, last] of intervals.sort(([x], [y]) => x - y)) {
        supported += Math.max(0, last - Math.max(first, coveredThrough)) * length;
        coveredThrough = Math.max(coveredThrough, last);
      }
    }
    return supported >= 0.5 * perimeterMm;
  });
}

function roofProfiles(contours, elevationMm, diagnostics, minAreaSqM) {
  const profiles = [];
  const covered = [];
  for (const contour of contours) {
    try {
      const polygon = clippingPolygon(contour);
      const pieces = covered.length ? polygonClipping.difference(polygon, covered) : [polygon];
      for (const piece of pieces) {
        try {
          for (const [boundary] of splitSketchPolygon(piece, elevationMm, 0, minAreaSqM)) {
            profiles.push(boundary);
            covered.push([clippingRing(boundary)]);
          }
        } catch (error) {
          diagnostics.rejectedReasons.push(`invalid_roof_profile: ${error.message}`);
        }
      }
    } catch (error) {
      diagnostics.rejectedReasons.push(`invalid_roof_profile: ${error.message}`);
    }
  }
  return profiles;
}

function shaftOpeningsAtLevel(operations, elevationMm, elevationById, prevElevationMm = null) {
  return operations.filter(op => {
    if (op.operationType !== 'create_opening' || (op.openingKind && op.openingKind !== 'shaft')) return false;
    const bottom = op.bottomElevationMm ?? op.baseElevationMm ?? elevationById.get(op.bottomLevelId ?? op.baseLevelId);
    const top = op.topElevationMm ?? elevationById.get(op.topLevelId);
    if (!Number.isFinite(bottom)) return false;
    if (Number.isFinite(top) && top > bottom) return bottom <= elevationMm && elevationMm <= top;
    return bottom === elevationMm || (Number.isFinite(prevElevationMm) && Math.abs(bottom - prevElevationMm) <= 50);
  }).map(op => ({ id: op.id, kind: 'shaft', polygon: op.boundary }));
}

function validateSketchOperation(operation, diagnostics) {
  try {
    // The floor operation validator also accepts sketches without native profile checks.
    if (operation.operationType === 'create_floor') {
      validateHorizontalProfile(operation.boundary);
      for (const hole of operation.innerLoops ?? []) validateHorizontalProfile(hole);
    }
    validateOperations([operation]);
    return true;
  } catch (error) {
    diagnostics.rejectedReasons.push(`${operation.id}: ${error.message}`);
    return false;
  }
}

const DEFAULT_TERRACE_MIN_AREA_SQ_M = 15;
const DEFAULT_PENTHOUSE_MIN_HEIGHT_MM = 2800;
const DEFAULT_PENTHOUSE_MIN_AREA_SQ_M = 2;

function wallEffectiveHeightMm(op, elevationMm, elevationById) {
  if (Number.isFinite(op.heightMm)) return op.heightMm;
  const topElevation = elevationById.get(op.topLevelId);
  if (!Number.isFinite(topElevation)) return NaN;
  return topElevation - elevationMm + (op.topOffsetMm ?? 0) - (op.offsetMm ?? 0);
}

function computeTerraceSetbackProfiles(lowerContours, upperContours, elevationMm, minTerraceAreaSqM, diagnostics) {
  if (!lowerContours.length || !upperContours.length) return [];
  try {
    const lowerMulti = lowerContours.map(clippingPolygon);
    const upperMulti = upperContours.map(clippingPolygon);
    const diff = polygonClipping.difference(lowerMulti, upperMulti);
    const profiles = [];
    for (const piece of diff) {
      try {
        for (const [boundary] of splitSketchPolygon(piece, elevationMm, 0, minTerraceAreaSqM)) {
          const areaSqM = Math.abs(area(boundary)) / 1e6;
          if (areaSqM < minTerraceAreaSqM) continue;
          profiles.push({ boundary, areaSqM, perimeterMm: perimeter(boundary) });
        }
      } catch (error) {
        diagnostics.rejectedReasons.push(`invalid_terrace_roof_profile: ${error.message}`);
      }
    }
    return profiles;
  } catch (error) {
    diagnostics.rejectedReasons.push(`invalid_terrace_roof_diff: ${error.message}`);
    return [];
  }
}

function medianNumber(values) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return NaN;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function extractPenthouseCapProfiles(walls, mainRoofOps, suppressedContours, elevationMm, elevationById, options, diagnostics) {
  const minHeightMm = options.penthouseMinHeightMm ?? DEFAULT_PENTHOUSE_MIN_HEIGHT_MM;
  const minAreaSqM = options.penthouseMinAreaSqM ?? DEFAULT_PENTHOUSE_MIN_AREA_SQ_M;
  const highWalls = walls.filter(op => {
    if (op.operationType !== 'create_wall' || op.id?.startsWith('curb_')) return false;
    if (/女儿墙|PARAPET/i.test(op.layer ?? '')) return false;
    const h = wallEffectiveHeightMm(op, elevationMm, elevationById);
    return Number.isFinite(h) && h >= minHeightMm && validPoint(op.start) && validPoint(op.end);
  });
  if (highWalls.length < 3) return [];
  const highSegments = highWalls.map(op => ({
    x1: op.start.xMm, y1: op.start.yMm, x2: op.end.xMm, y2: op.end.yMm
  }));
  const { contours: extracted } = extractPlanarOuterContours(highSegments, {
    snapToleranceMm: 120, maxBridgeGapMm: 300, minAreaSqM, mergeAdjacentContours: false,
    includeInteriorContours: true, elevationMm
  });
  const candidates = [...extracted];
  for (const contour of suppressedContours ?? []) {
    if (!contour?.boundary?.length) continue;
    const duplicate = candidates.some(existing =>
      Math.abs(existing.areaSqM - contour.areaSqM) <= 0.5 &&
      contour.boundary.every(p => inside(p, existing.boundary) || edgesOf(existing.boundary).some(([a, b]) => pointDistance(p, a, b) <= 200))
    );
    if (!duplicate) candidates.push(contour);
  }
  const mainDeckTotalArea = mainRoofOps.reduce((sum, op) => sum + Math.abs(area(op.boundary)) / 1e6, 0);
  const caps = [];
  for (const contour of candidates) {
    if (contour.areaSqM < minAreaSqM) continue;
    if (mainDeckTotalArea > 0 && contour.areaSqM > mainDeckTotalArea * 0.65) continue;
    const edges = edgesOf(contour.boundary);
    const matchedWalls = highWalls.filter(wall =>
      [wall.start, interpolate(wall.start, wall.end, 0.5), wall.end]
        .every(p => edges.some(([a, b]) => pointDistance(p, a, b) <= 250))
    );
    if (matchedWalls.length < 3) continue;
    const matchedLen = matchedWalls.reduce((sum, w) => sum + distance(w.start, w.end), 0);
    if (matchedLen < contour.perimeterMm * 0.5) continue;
    const topHeights = matchedWalls.map(w => wallEffectiveHeightMm(w, elevationMm, elevationById));
    const capHeightMm = round2(medianNumber(topHeights));
    if (!Number.isFinite(capHeightMm) || capHeightMm < minHeightMm) continue;
    const capElevationMm = round2(elevationMm + capHeightMm);
    const alreadyCapped = mainRoofOps.some(op => {
      const z = op.boundary[0]?.zMm;
      return Number.isFinite(z) && Math.abs(z - capElevationMm) <= 300 &&
        contour.boundary.every(p => inside(p, op.boundary) || edgesOf(op.boundary).some(([a, b]) => pointDistance(p, a, b) <= 200));
    });
    if (alreadyCapped) continue;
    const elevated = { ...contour, boundary: contour.boundary.map(p => ({ xMm: p.xMm, yMm: p.yMm, zMm: capElevationMm })) };
    for (const boundary of roofProfiles([elevated], capElevationMm, diagnostics, minAreaSqM)) {
      caps.push({
        boundary, capElevationMm, areaSqM: Math.abs(area(boundary)) / 1e6,
        perimeterMm: perimeter(boundary), enclosureWalls: matchedWalls
      });
    }
  }
  return caps;
}

export function synthesizeBuildingSlabsAndRoofs({
  boundLevels = [], archFloorOperations, boundaryWallsByFloor, structFloorOperations, stairOpeningOperations = [],
  floorOpeningCandidatesByFloor, floorTypeId, roofTypeId, floorStructural = true,
  emitJoinGeometry = true, options = {}
} = {}) {
  const floorOpsByFloor = new Map();
  const roofOpsByFloor = new Map();
  const joinOpsByFloor = new Map();
  const inferredRoofDecksByFloor = new Map();
  const minAreaSqM = options.minAreaSqM ?? DEFAULT_MIN_AREA_SQ_M;
  const minTerraceAreaSqM = options.minTerraceAreaSqM ?? DEFAULT_TERRACE_MIN_AREA_SQ_M;
  const emitTerraceRoofs = options.emitTerraceRoofs !== false;
  const emitPenthouseCapRoofs = options.emitPenthouseCapRoofs === true;
  const includeSiteGround = options.includeSiteGround === true;
  const siteGroundMarginMm = Number.isFinite(options.siteGroundMarginMm) && options.siteGroundMarginMm >= 2500
    ? options.siteGroundMarginMm : 6000;
  const siteGroundOffsetMm = Number.isFinite(options.siteGroundOffsetMm) && options.siteGroundOffsetMm <= 0 && options.siteGroundOffsetMm >= -1000
    ? options.siteGroundOffsetMm : -150;
  const levels = [...boundLevels].sort((a, b) => a.elevationMm - b.elevationMm);
  const elevationById = new Map(levels.map(level => [level.levelId, level.elevationMm]));
  const summary = {
    floorsClosedCount: 0, totalFloorSlabsEmitted: 0, totalRoofsEmitted: 0,
    totalTerraceRoofsEmitted: 0, totalTerraceRoofAreaSqM: 0, terraceParapetRequirements: [],
    totalPenthouseCapRoofsEmitted: 0, totalPenthouseCapAreaSqM: 0,
    siteGroundEmitted: false, siteGroundAreaSqM: 0,
    totalInnerOpeningsNested: 0, totalRoofJoinsEmitted: 0, totalFloorAreaSqM: 0,
    totalRoofAreaSqM: 0, preMergeFloorContourCount: 0, mergedFloorGroupCount: 0, perFloor: [], unclosedFloors: []
  };
  let occupiedContours = [];
  let prevOccupiedLevel = null;
  let siteGroundCandidate = null;
  const nestedShaftIds = new Set();
  const rejectedShaftIds = new Set();
  const usedTokens = new Set();
  for (const [index, level] of levels.entries()) {
    const { floorKey, levelId, elevationMm } = level;
    if (options.floorsFilter && !options.floorsFilter.has(floorKey.toUpperCase())) continue;
    const isRoof = level.isRoof ?? (/^(?:RF|ROOF|屋面|屋顶|机房|MRF)/i.test(floorKey) || index === levels.length - 1);
    const arch = floorEntries(archFloorOperations, floorKey);
    const canCloseBoundary = op => {
      const height = op.heightMm ?? (elevationById.get(op.topLevelId) - elevationMm +
        (op.topOffsetMm ?? 0) - (op.offsetMm ?? 0));
      const roofParapet = isRoof && height > 0 && !op.id?.startsWith('curb_');
      return op.operationType === 'create_wall' && (height >= 1000 || roofParapet) &&
        validPoint(op.start) && validPoint(op.end);
    };
    const walls = arch.filter(canCloseBoundary);
    const boundaryWalls = boundaryWallsByFloor?.get(floorKey)?.filter(canCloseBoundary) ?? walls;
    const structural = floorEntries(structFloorOperations, floorKey);
    const beams = structural.filter(op =>
      op.operationType === 'create_structural_beam' && validPoint(op.start) && validPoint(op.end));
    const anchorPoints = [...(options.anchorPoints ?? []), ...structural
      .filter(op => op.operationType === 'create_structural_column' && validPoint(op.point))
      .map(op => op.point)];
    const segments = [...boundaryWalls, ...beams].map(op => ({
      x1: op.start.xMm, y1: op.start.yMm, x2: op.end.xMm, y2: op.end.yMm
    }));
    const { contours: outer, diagnostics } = extractPlanarOuterContours(segments,
      { preserveMergedHoles: true, ...options, elevationMm, anchorPoints });
    const explicit = arch.filter(op => op.operationType === (isRoof ? 'create_footprint_roof' : 'create_floor'));
    // A small roof outline framed at this elevation can be a setback. The
    // lower envelope is evidence for the main deck when local closure is weak.
    const useBelowRoofEnvelope = isRoof && !explicit.length && segments.length > 0 && occupiedContours.length > 0 &&
      (!outer.length || (totalArea(outer) < totalArea(occupiedContours) * 0.5 && !framedRoofPerimeter(outer, beams)));
    const row = {
      floorKey, isRoof, explicitOperationCount: explicit.length, contourCount: outer.length,
      ignoredInteriorContourCount: diagnostics.ignoredInteriorContourCount, diagnostics,
      floorSlabsEmitted: 0, roofsEmitted: 0, terraceRoofsEmitted: 0, penthouseCapRoofsEmitted: 0,
      terraceParapetRequirements: [], innerOpeningsNested: 0, roofJoinsEmitted: 0,
      rejectedOpenings: []
    };
    summary.perFloor.push(row);
    if (outer.length || useBelowRoofEnvelope) summary.floorsClosedCount++;
    if (!outer.length && !explicit.length && !useBelowRoofEnvelope) {
      summary.unclosedFloors.push({ floorKey, reasons: diagnostics.rejectedReasons });
    }
    const typeId = isRoof ? roofTypeId : floorTypeId;
    if ((outer.length || useBelowRoofEnvelope) && !explicit.length && (!nativeId(typeId) || !nativeId(levelId))) {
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
        const shaftCandidates = shaftOpeningsAtLevel(stairOpeningOperations, elevationMm, elevationById, prevOccupiedLevel?.elevationMm ?? null);
        const shaftCandidateIds = new Set(shaftCandidates.map(c => c.id).filter(Boolean));
        const openingCandidates = [
          ...floorEntries(floorOpeningCandidatesByFloor, floorKey),
          ...shaftCandidates
        ];
        const floorNestedShaftIds = new Set();
        const floorOps = outer.flatMap(({ boundary, innerHoles = [] }, i) => {
          const { innerLoops, acceptedIds, acceptedCount, rejected } = nestInnerOpeningsInContour(boundary, openingCandidates,
            { ...options, elevationMm, existingInnerLoops: innerHoles });
          for (const id of acceptedIds) if (shaftCandidateIds.has(id)) floorNestedShaftIds.add(id);
          row.rejectedOpenings.push(...rejected);
          let profiles;
          try {
            profiles = floorProfiles(boundary, innerLoops, minAreaSqM);
          } catch (error) {
            diagnostics.rejectedReasons.push(`invalid_floor_profile: ${error.message}`);
            return [];
          }
          row.innerOpeningsNested += acceptedCount;
          return profiles.flatMap(([outline, ...holes], j) => {
            const operation = {
              id: `auto_floor_${prefix}_${i + 1}${j ? `_${j + 1}` : ''}`, operationType: 'create_floor', floorTypeId, levelId,
              structural: floorStructural !== false, boundary: outline, ...(holes.length && { innerLoops: holes })
            };
            if (!validateSketchOperation(operation, diagnostics)) return [];
            summary.totalFloorAreaSqM += (area(outline) + holes.reduce((sum, loop) => sum + area(loop), 0)) / 1e6;
            return [operation];
          });
        });
        for (const id of shaftCandidateIds) {
          if (floorNestedShaftIds.has(id)) nestedShaftIds.add(id);
          else rejectedShaftIds.add(id);
        }
        if (floorOps.length) floorOpsByFloor.set(floorKey, floorOps);
        row.floorSlabsEmitted = floorOps.length;
      }
      // A setback comparison uses the nearest occupied level beneath the roof,
      // including an explicitly modeled slab when plans lack a wall/beam loop.
      const currentContours = explicit.length ? explicit.map(({ boundary, innerLoops }) => ({
        boundary, innerHoles: innerLoops,
        areaSqM: Math.abs(area(boundary)) / 1e6 -
          (innerLoops ?? []).reduce((sum, loop) => sum + Math.abs(area(loop)) / 1e6, 0)
      })) : outer;
      if (emitTerraceRoofs && prevOccupiedLevel && prevOccupiedLevel.elevationMm >= -500 &&
          elevationMm > prevOccupiedLevel.elevationMm && currentContours.length > 0 &&
          prevOccupiedLevel.contours.length > 0 && nativeId(roofTypeId) && nativeId(levelId)) {
        const terraceProfiles = computeTerraceSetbackProfiles(
          prevOccupiedLevel.contours, currentContours, elevationMm, minTerraceAreaSqM, diagnostics
        );
        const terraceOps = terraceProfiles.map(({ boundary, areaSqM, perimeterMm }, k) => ({
          operation: {
            id: `auto_terrace_roof_${prefix}_${k + 1}`, operationType: 'create_footprint_roof',
            roofTypeId, levelId, boundary, edgeSlopes: boundary.map(() => 0)
          },
          areaSqM, perimeterMm
        })).filter(({ operation }) => validateSketchOperation(operation, diagnostics));
        if (terraceOps.length) {
          const existingRoofs = roofOpsByFloor.get(floorKey) ?? [];
          roofOpsByFloor.set(floorKey, [...existingRoofs, ...terraceOps.map(item => item.operation)]);
          row.terraceRoofsEmitted = terraceOps.length;
          row.roofsEmitted += terraceOps.length;
          for (const { operation, areaSqM, perimeterMm } of terraceOps) {
            summary.totalRoofAreaSqM += areaSqM;
            summary.totalTerraceRoofAreaSqM += areaSqM;
            const req = {
              floorKey, fromLowerFloorKey: prevOccupiedLevel.floorKey, roofId: operation.id,
              areaSqM: round2(areaSqM), perimeterMm: round2(perimeterMm), elevationMm,
              requiresParapetOrGuardrail: true
            };
            row.terraceParapetRequirements.push(req);
            summary.terraceParapetRequirements.push(req);
          }
          if (emitJoinGeometry) {
            const joins = joinOpsByFloor.get(floorKey) ?? [];
            const ids = new Set(joins.map(j => JSON.stringify([j.firstElementId, j.secondElementId])));
            for (const { operation: roof } of terraceOps) {
              const edges = edgesOf(roof.boundary);
              for (const wall of walls) {
                if (joins.length >= 24) break;
                if (typeof wall.id !== 'string' || !wall.id.trim() || wall.id.length > 80 || wall.id === roof.id) continue;
                const key = JSON.stringify([`@${wall.id}`, `@${roof.id}`]);
                if (ids.has(key) || [wall.start, interpolate(wall.start, wall.end, 0.5), wall.end]
                  .some(p => !edges.some(([a, b]) => pointDistance(p, a, b) <= 300))) continue;
                ids.add(key);
                joins.push({
                  id: `auto_terrace_join_${prefix}_${joins.length + 1}`, operationType: 'join_geometry',
                  firstElementId: `@${wall.id}`, secondElementId: `@${roof.id}`,
                  action: 'ensure_first_cuts', skipIfUnjoinable: true
                });
              }
            }
            if (joins.length) joinOpsByFloor.set(floorKey, joins);
            row.roofJoinsEmitted = joins.length;
          }
        }
      }
      occupiedContours = currentContours;
      if (currentContours.length > 0) prevOccupiedLevel = { floorKey, levelId, elevationMm, contours: currentContours };
      if (includeSiteGround && !siteGroundCandidate && Math.abs(elevationMm) <= 500 &&
          currentContours.length > 0 && nativeId(floorTypeId) && nativeId(levelId)) {
        siteGroundCandidate = { floorKey, levelId, elevationMm, contours: currentContours, row, diagnostics };
      }
    } else if (!explicit.length && (outer.length || useBelowRoofEnvelope) && nativeId(typeId) && nativeId(levelId)) {
      const mainDecks = [];
      if (useBelowRoofEnvelope) {
        for (const contour of occupiedContours) {
          try {
            for (const [boundary, ...innerHoles] of sketchPolygons(clippingPolygon(contour), elevationMm, minAreaSqM)) {
              mainDecks.push({ ...contour, boundary, innerHoles, perimeterMm: perimeter(boundary),
                areaSqM: (area(boundary) + innerHoles.reduce((sum, hole) => sum + area(hole), 0)) / 1e6 });
            }
          } catch (error) {
            row.diagnostics.rejectedReasons.push(`invalid_main_roof_deck_boundary: ${error.message}`);
          }
        }
      }
      const remainingRoofContours = outer.filter(contour => {
        if (!mainDecks.some(deck => !deck.innerHoles?.length && containsContour(deck.boundary, contour.boundary))) return true;
        (row.suppressedPenthouseContours ??= []).push(contour);
        return false;
      });
      if (mainDecks.length) row.isMainDeckFallback = true;
      const combinedRoofContours = [...remainingRoofContours, ...mainDecks];
      const roofContours = mainDecks.length && options.mergeAdjacentContours !== false
        ? mergeAdjacentCoplanarContours(combinedRoofContours, { preserveMergedHoles: true, ...options, elevationMm }).contours
        : combinedRoofContours;
      inferredRoofDecksByFloor.set(floorKey, roofContours);
      const roofOps = roofProfiles(roofContours, elevationMm, diagnostics, minAreaSqM).map((boundary, i) => ({
        id: `auto_roof_${prefix}_${i + 1}`, operationType: 'create_footprint_roof', roofTypeId, levelId,
        boundary, edgeSlopes: boundary.map(() => 0)
      })).filter(operation => validateSketchOperation(operation, diagnostics));
      const penthouseCaps = emitPenthouseCapRoofs
        ? extractPenthouseCapProfiles(walls, roofOps, row.suppressedPenthouseContours, elevationMm, elevationById, options, diagnostics)
            .map((cap, k) => ({
              ...cap,
              operation: {
                id: `auto_penthouse_roof_${prefix}_${k + 1}`, operationType: 'create_footprint_roof',
                roofTypeId, levelId, boundary: cap.boundary, edgeSlopes: cap.boundary.map(() => 0)
              }
            }))
            .filter(({ operation }) => validateSketchOperation(operation, diagnostics))
        : [];
      const allRoofOps = [...roofOps, ...penthouseCaps.map(cap => cap.operation)];
      if (allRoofOps.length) roofOpsByFloor.set(floorKey, allRoofOps);
      row.roofsEmitted = allRoofOps.length;
      row.penthouseCapRoofsEmitted = penthouseCaps.length;
      summary.totalRoofAreaSqM += allRoofOps.reduce((sum, op) => sum + Math.abs(area(op.boundary)) / 1e6, 0);
      summary.totalPenthouseCapAreaSqM += penthouseCaps.reduce((sum, cap) => sum + cap.areaSqM, 0);

      if (emitJoinGeometry) {
        const joins = [];
        const ids = new Set();
        const addJoin = (wall, roof, tag = 'auto_roof_join') => {
          if (joins.length >= 24) return;
          if (typeof wall.id !== 'string' || !wall.id.trim() || wall.id.length > 80 || wall.id === roof.id) return;
          const key = JSON.stringify([wall.id, roof.id]);
          if (ids.has(key)) return;
          ids.add(key);
          joins.push({
            id: `${tag}_${prefix}_${joins.length + 1}`, operationType: 'join_geometry',
            firstElementId: `@${wall.id}`, secondElementId: `@${roof.id}`,
            action: 'ensure_first_cuts', skipIfUnjoinable: true
          });
        };
        for (const roof of roofOps) {
          const edges = edgesOf(roof.boundary);
          for (const wall of walls) {
            if ([wall.start, interpolate(wall.start, wall.end, 0.5), wall.end]
              .some(p => !edges.some(([a, b]) => pointDistance(p, a, b) <= 300))) continue;
            addJoin(wall, roof);
          }
        }
        for (const cap of penthouseCaps) {
          for (const wall of cap.enclosureWalls) addJoin(wall, cap.operation, 'auto_penthouse_join');
        }
        if (joins.length) joinOpsByFloor.set(floorKey, joins);
        row.roofJoinsEmitted = joins.length;
      }
    }
    summary.totalFloorSlabsEmitted += row.floorSlabsEmitted;
    summary.totalRoofsEmitted += row.roofsEmitted;
    summary.totalTerraceRoofsEmitted += row.terraceRoofsEmitted;
    summary.totalPenthouseCapRoofsEmitted += row.penthouseCapRoofsEmitted;
    summary.totalInnerOpeningsNested += row.innerOpeningsNested;
    summary.totalRoofJoinsEmitted += row.roofJoinsEmitted;
  }
  if (includeSiteGround && siteGroundCandidate) {
    const { floorKey, levelId, elevationMm, contours, row, diagnostics } = siteGroundCandidate;
    const pts = contours.flatMap(c => c.boundary);
    const minX = Math.min(...pts.map(p => p.xMm)) - siteGroundMarginMm;
    const maxX = Math.max(...pts.map(p => p.xMm)) + siteGroundMarginMm;
    const minY = Math.min(...pts.map(p => p.yMm)) - siteGroundMarginMm;
    const maxY = Math.max(...pts.map(p => p.yMm)) + siteGroundMarginMm;
    const siteBoundary = [
      { xMm: round2(minX), yMm: round2(minY), zMm: round2(elevationMm) },
      { xMm: round2(maxX), yMm: round2(minY), zMm: round2(elevationMm) },
      { xMm: round2(maxX), yMm: round2(maxY), zMm: round2(elevationMm) },
      { xMm: round2(minX), yMm: round2(maxY), zMm: round2(elevationMm) }
    ];
    const siteOp = {
      id: 'auto_site_ground_1', operationType: 'create_floor', floorTypeId, levelId,
      structural: false, offsetMm: siteGroundOffsetMm, boundary: siteBoundary
    };
    if (validateSketchOperation(siteOp, diagnostics)) {
      floorOpsByFloor.set(floorKey, [...(floorOpsByFloor.get(floorKey) ?? []), siteOp]);
      const siteAreaSqM = Math.abs(area(siteBoundary)) / 1e6;
      row.floorSlabsEmitted += 1;
      row.siteGroundEmitted = true;
      summary.totalFloorSlabsEmitted += 1;
      summary.totalFloorAreaSqM += siteAreaSqM;
      summary.siteGroundEmitted = true;
      summary.siteGroundAreaSqM = round2(siteAreaSqM);
    }
  }
  const nestedShaftOpeningIds = new Set([...nestedShaftIds].filter(id => !rejectedShaftIds.has(id)));
  summary.nestedShaftOpeningIds = [...nestedShaftOpeningIds];
  return { floorOpsByFloor, roofOpsByFloor, joinOpsByFloor, inferredRoofDecksByFloor, nestedShaftOpeningIds, summary };
}
