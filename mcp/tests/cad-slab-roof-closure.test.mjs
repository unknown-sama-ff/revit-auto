import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cutFloorEdgeOpening, extractPlanarOuterContours, mergeAdjacentCoplanarContours, nestInnerOpeningsInContour, synthesizeBuildingSlabsAndRoofs }
  from '../cad-slab-roof-closure.mjs';
import { buildStagedExecutionPlan, runCadBuildPipeline } from '../cad-build-pipeline.mjs';
import { parseCliArgs, runCli } from '../cad-build-cli.mjs';
import { validateOperations } from '../workflows.mjs';
import { validateHorizontalProfile } from '../ceiling-creation.mjs';
import polygonClipping from 'polygon-clipping';

const rect = [[0, 0], [8000, 0], [8000, 6000], [0, 6000]];
const ell = [[0, 0], [8000, 0], [8000, 3000], [4000, 3000], [4000, 6000], [0, 6000]];
const vee = [[0, 0], [8000, 0], [8000, 6000], [6000, 6000], [6000, 2000], [2000, 2000], [2000, 6000], [0, 6000]];
const edges = loop => loop.map(([x1, y1], i) => {
  const [x2, y2] = loop[(i + 1) % loop.length];
  return { x1, y1, x2, y2 };
});
const profile = (loop, zMm = 0) => loop.map(([xMm, yMm]) => ({ xMm, yMm, zMm }));
const signedArea = loop => loop.reduce((sum, p, i) => {
  const q = loop[(i + 1) % loop.length];
  return sum + p.xMm * q.yMm - p.yMm * q.xMm;
}, 0) / 2e6;

test('sub-square-millimetre contour debris does not register as a vertex-limit rejection', () => {
  const sliver = [[10000, 0], [10002, 0], [10002, 0.5]];
  const result = extractPlanarOuterContours([...edges(rect), ...edges(sliver)], {
    snapToleranceMm: 0.01, maxBridgeGapMm: 0, minEdgeLengthMm: 0.1
  });
  assert.equal(result.contours.length, 1);
  assert.equal(result.contours[0].areaSqM, 48);
  assert.deepEqual(result.diagnostics.rejectedReasons, ['insufficient_area']);
});

function rectangle(x1, y1, x2, y2, zMm = 0) {
  return {
    boundary: profile([[x1, y1], [x2, y1], [x2, y2], [x1, y2]], zMm),
    areaSqM: (x2 - x1) * (y2 - y1) / 1e6,
    perimeterMm: 2 * (x2 - x1 + y2 - y1), vertexCount: 4, sourceSegmentCount: 4
  };
}

test('reviewed floor edge cuts preserve the sketch plane and remove only the supplied footprint',()=>{
  const rect=(...args)=>rectangle(...args,3200).boundary;
  const outer=rect(0,0,3000,2000);
  const corner=rect(2500,1400,3000,2000);
  assert.equal(nestInnerOpeningsInContour(outer,[{id:'edge',polygon:corner}]).acceptedCount,0);
  const result=cutFloorEdgeOpening(outer,[...corner].reverse());
  assert.equal(result.length,6);
  assert.equal(signedArea(result),5.7);
  assert.ok(result.every(p=>p.zMm===3200));
  assert.equal(signedArea(outer),6);
  assert.equal(cutFloorEdgeOpening(outer,rect(1200,0,1600,500)).length,8);
  for(const bad of [rect(500,500,1200,1000),rect(1200,0,1600,2000),
    rect(-10,0,500,500),rectangle(0,0,500,500,3100).boundary,outer])
    assert.throws(()=>cutFloorEdgeOpening(outer,bad));
});

function solveLargeSlab(loop, openings = []) {
  const floorKey = 'TEST_FLOOR';
  const wallOps = edges(loop).map(({ x1, y1, x2, y2 }) => ({ operationType: 'create_wall', heightMm: 3000,
    start: { xMm: x1, yMm: y1 }, end: { xMm: x2, yMm: y2 } }));
  const result = synthesizeBuildingSlabsAndRoofs({
    boundLevels: [{ floorKey, levelId: 1, elevationMm: 0, isRoof: false }], floorTypeId: 2,
    archFloorOperations: { [floorKey]: wallOps }, floorOpeningCandidatesByFloor: { [floorKey]: openings }
  });
  const ops = result.floorOpsByFloor.get(floorKey) ?? [];
  assert.ok(loop.length > 150);
  assert.ok(result.summary.perFloor[0].contourCount >= 1);
  assert.ok(ops.length > 0, result.summary.perFloor[0].diagnostics.rejectedReasons.join(', '));
  validateOperations(ops);
  for (const { boundary, innerLoops = [] } of ops) {
    validateHorizontalProfile(boundary);
    assert.ok(signedArea(boundary) > 0);
    for (const hole of innerLoops) {
      validateHorizontalProfile(hole);
      assert.ok(signedArea(hole) < 0);
    }
  }
  return ops;
}

test('a densely sampled closed floor is simplified within the native vertex and area limits', () => {
  const loop = Array.from({ length: 192 }, (_, i) => {
    const angle = i * Math.PI / 96;
    return [18000 * Math.cos(angle), 18000 * Math.sin(angle)];
  });
  const [slab, ...extra] = solveLargeSlab(loop);
  assert.equal(extra.length, 0);
  assert.ok(slab.boundary.length <= 128);
  assert.ok(Math.abs(signedArea(slab.boundary) / signedArea(profile(loop)) - 1) <= 0.05);
  assert.ok(edges(slab.boundary.map(({ xMm, yMm }) => [xMm, yMm]))
    .every(({ x1, y1, x2, y2 }) => Math.hypot(x2 - x1, y2 - y1) >= 50));
});

test('an over-limit winged slab splits exactly and keeps its atrium void in one piece', () => {
  const bays = 44;
  const loop = [[0, 0], [bays * 1400, 0], [bays * 1400, 6000]];
  for (let i = bays - 1; i >= 0; i--) {
    const x = i * 1400;
    loop.push([x + 1050, 6000], [x + 1050, 6650], [x + 350, 6650], [x + 350, 6000]);
  }
  loop.push([0, 6000]);
  const atrium = profile([[1000, 1500], [3000, 1500], [3000, 3500], [1000, 3500]]);
  const ops = solveLargeSlab(loop, [{ id: 'atrium', polygon: atrium }]);
  assert.ok(ops.length > 1);
  assert.equal(ops.flatMap(op => op.innerLoops ?? []).length, 1);
  const expectedArea = signedArea(profile(loop)) - signedArea(atrium);
  const area = ops.reduce((sum, op) => sum + signedArea(op.boundary) + (op.innerLoops ?? []).reduce(
    (holes, hole) => holes + signedArea(hole), 0), 0);
  assert.ok(Math.abs(area - expectedArea) < 1e-6);
  const ring = boundary => [...boundary, boundary[0]].map(({ xMm, yMm }) => [xMm, yMm]);
  const polygons = ops.map(op => [ring(op.boundary), ...(op.innerLoops ?? []).map(ring)]);
  for (const [i, polygon] of polygons.entries()) {
    for (const other of polygons.slice(i + 1)) assert.deepEqual(polygonClipping.intersection(polygon, other), []);
  }
  assert.deepEqual(polygonClipping.xor([ring(profile(loop)), ring(atrium)], polygonClipping.union(...polygons)), []);
});

test('rectangles that share a 3 m edge merge into one area-preserving rectangle', () => {
  const first = rectangle(0, 0, 4000, 3000, 1200);
  const second = rectangle(4000, 0, 7000, 3000, 1200);
  second.boundary.reverse();
  const result = mergeAdjacentCoplanarContours([first, second]);
  const expected = rectangle(0, 0, 7000, 3000, 1200);
  assert.deepEqual(result, { contours: [{ ...expected, sourceSegmentCount: 8 }],
    mergedGroupCount: 1, preMergeCount: 2, postMergeCount: 1 });
  assert.equal(result.contours[0].areaSqM, first.areaSqM + second.areaSqM);
  validateHorizontalProfile(result.contours[0].boundary);
});

test('coplanar union removes a submillimeter step without losing either plate', () => {
  const a = rectangle(0, 0, 6000, 4000, 123.456);
  const b = rectangle(3000, 0.6, 9000, 4000, 123.456);
  const { contours, mergedGroupCount } = mergeAdjacentCoplanarContours([a, b]);
  assert.equal(mergedGroupCount, 1);
  const [{ boundary }] = contours;
  assert.equal(boundary.length, 4);
  assert.ok(boundary.every(p => p.zMm === 123.46));
  assert.ok(Math.abs(signedArea(boundary) - 36) < 0.004);
  validateHorizontalProfile(boundary);
  validateOperations([{ operationType: 'create_floor', floorTypeId: 1, levelId: 2, boundary }]);
});

test('point contact, short shared edges, separated wings and separate planes keep their original contours', () => {
  const first = rectangle(0, 0, 3000, 3000);
  for (const second of [
    rectangle(3000, 3000, 6000, 6000), rectangle(3000, 2950, 6000, 5950),
    rectangle(4500, 0, 7500, 3000), rectangle(3000, 0, 6000, 3000, 3000)
  ]) {
    const originals = [first, second];
    const result = mergeAdjacentCoplanarContours(originals);
    assert.deepEqual(result, { contours: originals, mergedGroupCount: 0, preMergeCount: 2, postMergeCount: 2 });
    result.contours.forEach(contour => validateHorizontalProfile(contour.boundary));
  }
});

test('bounded seam fills only the measured gap, and extraction reports merge counts and honors the opt-out', () => {
  const first = rectangle(0, 0, 3000, 3000);
  const second = rectangle(3020, 1000, 6020, 4000);
  const { contours } = mergeAdjacentCoplanarContours([first, second]);
  assert.equal(contours.length, 1);
  validateHorizontalProfile(contours[0].boundary);
  assert.equal(contours[0].areaSqM, 18.04);
  assert.equal(signedArea(contours[0].boundary), 18.04);
  assert.equal(mergeAdjacentCoplanarContours([first, second], { mergeToleranceMm: 19 }).postMergeCount, 2);

  const segments = [first, second].flatMap(contour => edges(contour.boundary.map(p => [p.xMm, p.yMm])));
  const options = { snapToleranceMm: 1, maxBridgeGapMm: 1 };
  const counts = ({ diagnostics: d }) => [d.preMergeContourCount, d.postMergeContourCount, d.mergedGroupCount];
  assert.deepEqual(counts(extractPlanarOuterContours(segments, options)), [2, 1, 1]);
  assert.deepEqual(counts(extractPlanarOuterContours(segments, { ...options, mergeAdjacentContours: false })), [2, 2, 0]);

  for (const degrees of [5, 10, 15, 35, 55]) {
    const angle = degrees * Math.PI / 180;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const rotated = [first, second].map(contour => ({ ...contour, boundary: contour.boundary.map(p => ({
      xMm: p.xMm * cos - p.yMm * sin, yMm: p.xMm * sin + p.yMm * cos, zMm: p.zMm
    })) }));
    const diagonal = mergeAdjacentCoplanarContours(rotated).contours;
    assert.equal(diagonal.length, 1, `expected the same seam at ${degrees} degrees`);
    assert.ok(Math.abs(diagonal[0].areaSqM - 18.04) < 1e-8);
    validateHorizontalProfile(diagonal[0].boundary);
  }
});

test('positive-area overlap is counted once and a courtyard cluster keeps every original piece', () => {
  const a = rectangle(0, 0, 4000, 3000);
  const b = rectangle(2000, 1000, 5000, 4000);
  const { contours } = mergeAdjacentCoplanarContours([a, b]);
  assert.equal(contours.length, 1);
  validateHorizontalProfile(contours[0].boundary);
  assert.equal(contours[0].areaSqM, 17);
  assert.equal(contours[0].vertexCount, 8);

  const courtyard = [rectangle(0, 0, 6000, 1000), rectangle(0, 5000, 6000, 6000),
    rectangle(0, 1000, 1000, 5000), rectangle(5000, 1000, 6000, 5000)];
  const result = mergeAdjacentCoplanarContours(courtyard);
  assert.equal(result.mergedGroupCount, 0);
  assert.deepEqual(result.contours, courtyard);
  result.contours.forEach(contour => validateHorizontalProfile(contour.boundary));
});

test('outer face preserves rectangular, L-shaped and U-shaped geometry and ignores internal crossings', () => {
  for (const [loop, expectedArea] of [[rect, 48], [ell, 36], [vee, 32]]) {
    const lines = edges(loop).map((segment, i) => ({ ...segment, sourceKind: i % 2 ? 'wall' : 'beam' }));
    lines.push({ x1: 0, y1: 1000, x2: 8000, y2: 1000 },
      { x1: 1000, y1: 0, x2: 1000, y2: 6000 },
      { x1: 2000, y1: 0, x2: 4000, y2: 0 });
    const expectedBoundary = profile(loop, 2800);
    const { contours } = extractPlanarOuterContours(lines, { elevationMm: 2800 });
    assert.equal(contours.length, 1);
    assert.equal(contours[0].areaSqM, expectedArea);
    assert.equal(contours[0].vertexCount, loop.length);
    assert.deepEqual(contours[0].boundary, expectedBoundary);
    assert.deepEqual(extractPlanarOuterContours(lines.toReversed(), { elevationMm: 2800 }).contours, contours);
  }
});

test('bounded perpendicular bridge restores the original corner; near T spur is pruned', () => {
  const lines = edges(rect);
  lines[0].x1 += 230;
  lines[3].y2 += 240;
  lines.push({ x1: 2400, y1: 95, x2: 2400, y2: 1400 });
  const result = extractPlanarOuterContours(lines);
  assert.deepEqual(result.contours[0].boundary, profile(rect));
  assert.equal(result.diagnostics.bridgedGapCount, 1);
  assert.equal(result.diagnostics.prunedSpurCount, 1);
  assert.deepEqual(extractPlanarOuterContours(lines, { maxBridgeGapMm: 0 }).contours, []);
});

test('a proposed gap bridge cannot cross another segment', () => {
  const lines = edges(rect);
  lines[0].x1 = 240;
  lines[3].y2 = 250;
  lines.push({ x1: -200, y1: 140, x2: 75, y2: 140 });
  const result = extractPlanarOuterContours(lines, { snapToleranceMm: 0 });
  assert.equal(result.diagnostics.bridgedGapCount, 0);
  assert.deepEqual(result.contours, []);
});

test('openings require clearance on every edge, do not overlap, and are oriented CW', () => {
  const valid = [[500, 500], [1700, 500], [1700, 1700], [500, 1700]];
  const candidates = [
    { id: 'shaft', polygon: profile(valid) },
    { id: 'touching', polygon: profile([[0, 2500], [1500, 2500], [1500, 3500], [0, 3500]]) },
    { id: 'overlap', polygon: profile([[1100, 1100], [1800, 1100], [1800, 2700], [1100, 2700]]) },
    { id: 'crosses-courtyard', polygon: profile([[1000, 2500], [7000, 2500], [7000, 3500], [1000, 3500]]) }
  ];
  const result = nestInnerOpeningsInContour(profile(vee), candidates, { elevationMm: 3100 });
  assert.equal(result.acceptedCount, 1);
  assert.equal(signedArea(result.innerLoops[0]), -1.44);
  assert.ok(result.innerLoops[0].every(p => p.zMm === 3100));
  assert.deepEqual(result.rejected.map(r => r.id), ['touching', 'overlap', 'crosses-courtyard']);
});

const levels = [
  { floorKey: '1F', levelId: 1, elevationMm: 0 },
  { floorKey: '2F', levelId: 2, elevationMm: 3200 },
  { floorKey: 'RF', levelId: 3, elevationMm: 6400 }
];
const wall = ({ x1, y1, x2, y2 }, i, levelId = 3) => ({
  id: `wall_${i + 1}`, operationType: 'create_wall', wallTypeId: 4, levelId, heightMm: 3200,
  start: { xMm: x1, yMm: y1 }, end: { xMm: x2, yMm: y2 }
});
const segment = (x1, y1, x2, y2) => ({ x1, y1, x2, y2 });
const beam = (line, i, levelId = 2) => ({
  ...wall(line, i, levelId), operationType: 'create_structural_beam'
});

test('split floor heals short cut edges on both sides and keeps the cleaned atrium loop', () => {
  const bays = 40;
  const width = bays * 1500;
  const cut = width / 2;
  const loop = [[0, 0], [cut + 0.4, 1000], [width, 0], [width, 7000]];
  for (let i = bays - 1; i >= 0; i--) {
    const x = i * 1500;
    const right = i === bays / 2 - 1 ? cut - 0.4 : x + 1100;
    loop.push([right, 7000], [right, 7800], [x + 400, 7800], [x + 400, 7000]);
  }
  loop.push([0, 7000]);
  const hole = profile([[1000, 1000], [1000, 1000.5], [2000, 1000.3], [3000, 1000], [3000, 3000],
    [2000, 3000], [2000, 3150], [2000, 3000], [1000, 3000], [1000.2, 1000]]);
  const ops = solveLargeSlab(loop, [{ id: 'void', polygon: hole }]);
  assert.equal(ops.length, 2);
  assert.equal(Math.max(...ops[0].boundary.map(p => p.xMm)), cut);
  assert.equal(Math.min(...ops[1].boundary.map(p => p.xMm)), cut);
  const openings = ops.flatMap(op => op.innerLoops ?? []);
  assert.equal(openings.length, 1);
  assert.equal(openings[0].length, 4);
  const netArea = ops.reduce((sum, op) => sum + signedArea(op.boundary), signedArea(openings[0]));
  assert.ok(Math.abs(netArea - (signedArea(profile(loop)) - 4)) < 0.002);
});

test('roof fallback decomposes a point-pinched footprint and applies the area threshold to its lobes', () => {
  const base = { floorKey: 'LOWER', levelId: 1, elevationMm: 0, isRoof: false };
  const roof = { floorKey: 'UPPER', levelId: 2, elevationMm: 3500.126, isRoof: true };
  const footprint = profile([[0, 0], [4000, 0], [4000, 4000], [0, 4000], [0, 0],
    [-2000, 0], [-2000, -1000], [0, -1000]]);
  const input = {
    boundLevels: [base, roof], roofTypeId: 3,
    archFloorOperations: {
      LOWER: [{ operationType: 'create_floor', boundary: footprint }],
      UPPER: [wall(segment(0, 0, 4000, 0), 0, roof.levelId)]
    }
  };
  for (const [minAreaSqM, expectedAreas] of [[6, [16]], [1, [2, 16]]]) {
    const { roofOpsByFloor, summary } = synthesizeBuildingSlabsAndRoofs({ ...input, options: { minAreaSqM } });
    const ops = roofOpsByFloor.get(roof.floorKey) ?? [];
    assert.deepEqual(ops.map(op => signedArea(op.boundary)).sort((a, b) => a - b), expectedAreas,
      summary.perFloor.at(-1).diagnostics.rejectedReasons.join(', '));
    assert.ok(ops.every(op => op.boundary.every(p => p.zMm === 3500.13)));
    validateOperations(ops);
  }
});

test('roof Boolean difference clears a sliver at the cut without dropping the main deck', () => {
  const base = { floorKey: 'LOWER', levelId: 1, elevationMm: 0, isRoof: false };
  const roof = { floorKey: 'UPPER', levelId: 2, elevationMm: 3500, isRoof: true };
  const main = rectangle(0, 0, 9000, 7000).boundary;
  const wing = [[6000, 0.6], [9500, 0.6], [9500, 3500], [6000, 3500]];
  const { roofOpsByFloor, summary } = synthesizeBuildingSlabsAndRoofs({
    boundLevels: [base, roof], roofTypeId: 3,
    archFloorOperations: {
      LOWER: [{ operationType: 'create_floor', boundary: main }],
      UPPER: edges(wing).map((edge, i) => wall(edge, i, roof.levelId))
    },
    options: { mergeAdjacentContours: false }
  });
  const ops = roofOpsByFloor.get(roof.floorKey) ?? [];
  assert.equal(ops.length, 2, summary.perFloor.at(-1).diagnostics.rejectedReasons.join(', '));
  validateOperations(ops);
  assert.ok(Math.abs(ops.reduce((sum, op) => sum + signedArea(op.boundary), 0) - 64.75) < 0.005);
});

test('mixed walls, curtain wall and cross beams close a gapped floor as one plate around an atrium', () => {
  const masonry = [segment(0, 0, 4400, 0), segment(5800, 0, 12000, 0), segment(0, 0, 0, 8000)];
  const curtain = segment(12000, 0, 12000, 7200);
  const framing = [segment(0, 8000, 12400, 8000), segment(6000, -400, 6000, 8400),
    segment(-400, 4000, 12400, 4000)];
  const atrium = profile([[4500, 2600], [7500, 2600], [7500, 4600], [4500, 4600]]);
  const result = synthesizeBuildingSlabsAndRoofs({
    boundLevels: levels, floorTypeId: 5,
    archFloorOperations: { '2F': [...masonry, curtain].map((line, i) => wall(line, i, 2)) },
    structFloorOperations: { '2F': framing.map((line, i) => beam(line, i)) },
    floorOpeningCandidatesByFloor: { '2F': [{ id: 'atrium', polygon: atrium }] }
  });
  const [floor, ...extra] = result.floorOpsByFloor.get('2F');
  assert.deepEqual(extra, []);
  assert.equal(signedArea(floor.boundary), 96);
  assert.deepEqual(floor.innerLoops.map(signedArea), [-6]);
  assert.equal(result.summary.totalFloorAreaSqM, 90);
  assert.ok(result.summary.totalFloorAreaSqM / 96 > 0.85);
  const diagnostics = result.summary.perFloor.find(row => row.floorKey === '2F').diagnostics;
  assert.equal(diagnostics.bridgedGapCount, 1);
  assert.ok(diagnostics.bridgedJunctionCount > 0);
  assert.doesNotThrow(() => validateOperations([floor]));
});

test('facing bay contours merge across a narrow skewed seam and keep a separate wing', () => {
  const first = rectangle(0, 0, 4000, 3200);
  const second = { ...rectangle(4120, 0, 8200, 3200),
    boundary: profile([[4110, 0], [8200, 0], [8200, 3200], [4130, 3200]]) };
  const wing = rectangle(8900, 0, 12000, 3200);
  const result = mergeAdjacentCoplanarContours([first, second, wing]);
  assert.equal(result.mergedGroupCount, 1);
  assert.equal(result.postMergeCount, 2);
  assert.ok(Math.abs(signedArea(result.contours[0].boundary) - 26.24) < 1e-6);
  assert.deepEqual(result.contours[1], wing);
  result.contours.forEach(({ boundary }) => validateHorizontalProfile(boundary));
});

test('floor and roof contour unions preserve a courtyard opening in native sketch profiles', () => {
  const bays = [rectangle(0, 0, 6000, 1000), rectangle(0, 5000, 6000, 6000),
    rectangle(0, 1040, 1000, 4960), rectangle(5000, 1040, 6000, 4960)];
  const operations = bays.flatMap(({ boundary }) => edges(boundary.map(({ xMm, yMm }) => [xMm, yMm])))
    .map((line, i) => wall(line, i, 2));
  const result = synthesizeBuildingSlabsAndRoofs({
    boundLevels: levels, archFloorOperations: {
      '2F': operations, RF: operations.map(op => ({ ...op, levelId: 3 }))
    },
    floorTypeId: 5, roofTypeId: 6,
    options: { snapToleranceMm: 1, maxBridgeGapMm: 0 }
  });
  const floors = result.floorOpsByFloor.get('2F');
  assert.equal(floors.length, 1);
  assert.equal(result.summary.mergedFloorGroupCount, 1);
  assert.equal(result.summary.totalInnerOpeningsNested, 1);
  assert.ok(Math.abs(signedArea(floors[0].boundary) - 36) < 1e-6);
  assert.ok(Math.abs(signedArea(floors[0].innerLoops[0]) + 16) < 1e-6);
  assert.ok(Math.abs(result.summary.totalFloorAreaSqM - 20) < 1e-6);
  assert.doesNotThrow(() => validateOperations(floors));
  const roofs = result.roofOpsByFloor.get('RF');
  assert.equal(roofs.length, 2);
  assert.ok(roofs.every(roof => Math.abs(signedArea(roof.boundary) - 10) < 1e-6));
  assert.ok(Math.abs(result.summary.totalRoofAreaSqM - 20) < 1e-6);
  assert.doesNotThrow(() => validateOperations(roofs));
});

test('a framed roof closes with a low parapet and retains a supported setback from the lower floor', () => {
  const setBack = [[1800, 1200], [6400, 1200], [6400, 4700], [1800, 4700]];
  const [parapet, ...frame] = edges(setBack);
  const result = synthesizeBuildingSlabsAndRoofs({
    boundLevels: [...levels.slice(0, -1), { ...levels.at(-1), isRoof: true }], floorTypeId: 5, roofTypeId: 6,
    archFloorOperations: {
      '2F': edges(rect).map((line, i) => wall(line, i, 2)),
      RF: [{ ...wall(parapet, 0), heightMm: 760 }]
    },
    structFloorOperations: { RF: [...frame, segment(4100, 1200, 4100, 4700)].map((line, i) => beam(line, i, 3)) }
  });
  const roofs = result.roofOpsByFloor.get('RF');
  assert.deepEqual(roofs.map(op => op.boundary), [profile(setBack, 6400)]);
  assert.equal(result.summary.totalRoofAreaSqM, 16.1);
  assert.equal(result.summary.perFloor.at(-1).isMainDeckFallback, undefined);
  assert.doesNotThrow(() => validateOperations(roofs));
});

test('an open roof outline uses the closed upper-story envelope when local closure is insufficient', () => {
  const result = synthesizeBuildingSlabsAndRoofs({
    boundLevels: levels, floorTypeId: 5, roofTypeId: 6,
    archFloorOperations: {
      '2F': edges(ell).map((line, i) => wall(line, i, 2)),
      RF: [{ ...wall(edges(ell)[0], 0), heightMm: 760 }]
    },
    structFloorOperations: { RF: [beam(segment(4000, 0, 4000, 3000), 0, 3)] }
  });
  assert.equal(result.summary.perFloor.at(-1).isMainDeckFallback, true);
  assert.deepEqual(result.roofOpsByFloor.get('RF').map(op => op.boundary), [profile(ell, 6400)]);
  assert.doesNotThrow(() => validateOperations(result.roofOpsByFloor.get('RF')));
});

test('open chains do not produce fabricated footprints', () => {
  const open = edges(rect).slice(0, 3);
  assert.deepEqual(extractPlanarOuterContours(open).contours, []);
  const { summary, floorOpsByFloor } = synthesizeBuildingSlabsAndRoofs({
    boundLevels: levels, archFloorOperations: { '1F': open.map((s, i) => wall(s, i, 1)) }, floorTypeId: 5
  });
  assert.equal(floorOpsByFloor.size, 0);
  assert.ok(summary.unclosedFloors.some(r => r.floorKey === '1F' && r.reasons.includes('no_closed_perimeter')));
});

test('point-connected wings produce two simple outer contours', () => {
  const wing = [[8000, 6000], [11000, 6000], [11000, 9000], [8000, 9000]];
  const result = extractPlanarOuterContours([...edges(rect), ...edges(wing)]);
  assert.equal(result.diagnostics.componentCount, 1);
  assert.deepEqual(result.diagnostics.rejectedReasons, []);
  assert.deepEqual(result.contours.map(c => c.boundary), [profile(rect), profile(wing)]);
});

test('an interior block sharing a corner with the perimeter is deduplicated', () => {
  const interior = [[0, 0], [5000, 1000], [1000, 4000]];
  const result = extractPlanarOuterContours([...edges(rect), ...edges(interior)]);
  assert.deepEqual(result.contours.map(c => c.boundary), [profile(rect)]);
  assert.equal(result.diagnostics.ignoredInteriorContourCount, 1);
});

test('a bridge preserves the exact concave main floor and separate wing', () => {
  const wing = [[10000, 0], [13000, 0], [13000, 3000], [10000, 3000]];
  const result = extractPlanarOuterContours([...edges(ell), ...edges(wing),
    { x1: 8000, y1: 1500, x2: 10000, y2: 1500 }]);
  assert.equal(result.diagnostics.componentCount, 1);
  assert.deepEqual(result.diagnostics.rejectedReasons, []);
  assert.deepEqual(result.contours.map(c => c.boundary), [profile(ell), profile(wing)]);
  assert.deepEqual(result.contours.map(c => c.sourceSegmentCount), [6, 4]);
});

test('same-floor structural columns close beams ending 250 mm short of the corners', () => {
  const beams = edges(rect).map(({ x1, y1, x2, y2 }, i) => {
    const dx = Math.sign(x2 - x1) * 250;
    const dy = Math.sign(y2 - y1) * 250;
    return {
      ...wall({ x1: x1 + dx, y1: y1 + dy, x2: x2 - dx, y2: y2 - dy }, i, 2),
      operationType: 'create_structural_beam'
    };
  });
  const columns = profile(rect).map(point => ({ operationType: 'create_structural_column', point }));
  const inputs = { boundLevels: levels, floorTypeId: 5, options: { maxBridgeGapMm: 0 } };
  const withoutAnchors = synthesizeBuildingSlabsAndRoofs({
    ...inputs, structFloorOperations: new Map([['2F', beams], ['1F', columns]])
  });
  assert.equal(withoutAnchors.floorOpsByFloor.size, 0);
  const withAnchors = synthesizeBuildingSlabsAndRoofs({
    ...inputs, structFloorOperations: new Map([['2F', [...beams, ...columns]]])
  });
  const floors = withAnchors.floorOpsByFloor.get('2F');
  assert.deepEqual(floors.map(op => op.boundary), [profile(rect, 3200)]);
  assert.doesNotThrow(() => validateOperations(floors));
});

const penthouse = [[2000, 1500], [5000, 1500], [5000, 4500], [2000, 4500]];
const rooftopWing = [[10000, 1500], [13000, 1500], [13000, 4500], [10000, 4500]];

test('the main roof deck suppresses coplanar penthouse overlap and retains a disjoint wing', () => {
  for (const extra of [[], rooftopWing]) {
    const roofLines = [...edges(penthouse), ...edges(extra)];
    const result = synthesizeBuildingSlabsAndRoofs({
      boundLevels: levels, floorTypeId: 5, roofTypeId: 6,
      archFloorOperations: { '2F': edges(rect).map((s, i) => wall(s, i, 2)), RF: roofLines.map((s, i) => wall(s, i)) }
    });
    const row = result.summary.perFloor.at(-1);
    assert.equal(row.isMainDeckFallback, true);
    assert.deepEqual(row.suppressedPenthouseContours.map(c => c.boundary), [profile(penthouse, 6400)]);
    const roofs = result.roofOpsByFloor.get('RF');
    assert.deepEqual(roofs.map(op => op.boundary), [...(extra.length ? [profile(extra, 6400)] : []), profile(rect, 6400)]);
    assert.equal(result.summary.totalRoofAreaSqM, extra.length ? 57 : 48);
    assert.doesNotThrow(() => validateOperations(roofs));
  }
});

test('a disjoint roof wing and main deck compile with same-batch wall-cutting joins and spanning shaft voids', () => {
  const roofWalls = edges(rooftopWing).map((s, i) => wall(s, i));
  const lowerWalls = edges(rect).map((s, i) => wall(s, i, 2));
  const beam = { ...lowerWalls.pop(), operationType: 'create_structural_beam' };
  const shaft = {
    id: 'shaft', operationType: 'create_opening', openingKind: 'shaft', baseLevelId: 1, topLevelId: 2,
    boundary: profile([[500, 500], [2000, 500], [2000, 2000], [500, 2000]])
  };
  const autoSlabs = synthesizeBuildingSlabsAndRoofs({
    boundLevels: levels, archFloorOperations: { '2F': lowerWalls, RF: roofWalls },
    structFloorOperations: new Map([['2F', [beam]]]), stairOpeningOperations: [shaft],
    floorTypeId: 5, roofTypeId: 6
  });
  const floors = autoSlabs.floorOpsByFloor.get('2F');
  const roofs = autoSlabs.roofOpsByFloor.get('RF');
  const joins = autoSlabs.joinOpsByFloor.get('RF');
  assert.equal(floors[0].innerLoops.length, 1);
  assert.equal(autoSlabs.summary.totalFloorAreaSqM, 45.75);
  assert.deepEqual(roofs.map(r => signedArea(r.boundary)), [9, 48]);
  assert.ok(roofs.every(r => r.levelId === 3 && r.boundary.every(p => p.zMm === 6400) &&
    r.edgeSlopes.length === r.boundary.length && r.edgeSlopes.every(s => s === 0)));
  assert.equal(joins.length, 4);
  assert.ok(joins.every(j => j.action === 'ensure_first_cuts'));
  assert.doesNotThrow(() => validateOperations([...roofWalls, ...roofs, ...joins]));
  assert.doesNotThrow(() => validateOperations(floors));
  const plan = buildStagedExecutionPlan({
    autoSlabs, maxOpsPerBatch: 5,
    orchestrationResult: { floors: [{ floorKey: 'RF', stagedBatches: [{ operations: roofWalls }] }] }
  });
  assert.equal(plan.summary.allValid, true);
  assert.equal(plan.omittedAutoRoofJoins.RF, 2);
  assert.ok(plan.stages.flatMap(s => s.batches).every(b => b.selfContained));
});

function drawing() {
  const records = [];
  for (const [title, offset] of [['一层平面图', 0], ['二层平面图', 30000], ['屋面平面图', 60000]]) {
    const point = (x, y) => [x + offset, y];
    for (const [value, x] of [['1', 0], ['2', 4000], ['3', 8000]]) {
      records.push({ t: 'LINE', l: 'A-GRID', p1: point(x, -1000), p2: point(x, 7000) });
      records.push({ t: 'INSERT', l: 'A-GRID-BUBBLE', n: 'GRID_BUBBLE', p: point(x, -1500), a: [{ tag: 'A', val: value }] });
    }
    for (const [value, y] of [['A', 0], ['B', 6000]]) {
      records.push({ t: 'LINE', l: 'A-GRID', p1: point(-1000, y), p2: point(9000, y) });
      records.push({ t: 'INSERT', l: 'A-GRID-BUBBLE', n: 'GRID_BUBBLE', p: point(-1500, y), a: [{ tag: 'A', val: value }] });
    }
    for (const loop of [rect, [[200, 200], [7800, 200], [7800, 5800], [200, 5800]]]) {
      for (const { x1, y1, x2, y2 } of edges(loop)) {
        records.push({ t: 'LINE', l: 'A-WALL', p1: point(x1, y1), p2: point(x2, y2) });
      }
    }
    records.push({ t: 'LWPOLYLINE', l: 'A-VOID', c: true, pts: [
      point(500, 500), point(2000, 500), point(2000, 2000), point(500, 2000)
    ] });
    records.push({ t: 'TEXT', l: 'A-TEXT', p: point(4000, -3400), v: title });
  }
  return records;
}

test('the pipeline synthesizes Stage 3 operations and the CLI flag disables them', async () => {
  const records = drawing();
  const result = await runCadBuildPipeline({
    sourceRecords: [{ role: 'arch_plan', records }], autoPlaceRooms: false,
    solverDefaults: { floorOpeningLayers: ['A-VOID'] }
  });
  assert.equal(result.summary.autoFloorsEmitted, 2);
  assert.equal(result.summary.autoRoofsEmitted, 1);
  assert.equal(result.summary.autoInnerOpeningsNested, 2);
  assert.deepEqual(result.autoSlabsSummary.unclosedFloors, []);
  assert.ok(result.autoSlabsSummary.totalRoofJoinsEmitted > 0);
  assert.equal(result.summary.validationPassRatePct, 100);
  for (const stage of result.executionPlan.stages) {
    for (const batch of stage.batches) {
      assert.equal(batch.selfContained, true);
      assert.doesNotThrow(() => validateOperations(batch.operations));
      for (const op of batch.operations.filter(op => op.id?.startsWith('auto_'))) {
        assert.equal(stage.stageKey, '03_architecture');
      }
    }
  }

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-closure-'));
  try {
    const input = path.join(temp, 'drawing.jsonl');
    const output = path.join(temp, 'build');
    await fs.writeFile(input, records.map(record => JSON.stringify(record)).join('\n'));
    const cli = async args => {
      let stdout = '';
      let stderr = '';
      const code = await runCli(['--input', input, '--output', output, '--json', ...args], {
        stdout: { write: data => { stdout += data; } },
        stderr: { write: data => { stderr += data; } }
      });
      assert.equal(code, 0, stderr);
      return JSON.parse(stdout);
    };
    const enabled = await cli([]);
    assert.equal(enabled.summary.autoFloorsEmitted, 2);
    const manifest = JSON.parse(await fs.readFile(path.join(output, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.autoSlabsSummary, enabled.autoSlabsSummary);
    assert.match(await fs.readFile(path.join(output, 'report.md'), 'utf8'), /自动楼板与屋顶/);
    assert.equal(parseCliArgs(['--input', input, '--no-auto-slabs']).autoCloseSlabsAndRoofs, false);
    const disabled = await cli(['--no-auto-slabs']);
    assert.equal(disabled.autoSlabsSummary, null);
    assert.equal(disabled.summary.autoFloorsEmitted, 0);
    assert.equal(disabled.summary.autoRoofsEmitted, 0);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test('multistory setbacks synthesize non-overlapping terrace roofs >= 15 m² and skip small or underground setbacks', () => {
  const setbackLevels = [
    { floorKey: 'B1', levelId: 1, elevationMm: -4000 },
    { floorKey: '1F', levelId: 2, elevationMm: 0 },
    { floorKey: '2F', levelId: 3, elevationMm: 4200 },
    { floorKey: '3F', levelId: 4, elevationMm: 8000 },
    { floorKey: 'RF', levelId: 5, elevationMm: 11800, isRoof: true }
  ];
  const b1 = [[0, 0], [16000, 0], [16000, 12000], [0, 12000]];
  const f1 = [[0, 0], [12000, 0], [12000, 10000], [0, 10000]];
  const f2 = [[0, 0], [12000, 0], [12000, 6000], [0, 6000]];
  const f3 = [[0, 0], [11000, 0], [11000, 6000], [0, 6000]];
  const mkWalls = (pts, lvl, tag) => edges(pts).map((s, i) => ({
    ...wall(s, i, lvl), id: `${tag}_w${i + 1}`, heightMm: 3800
  }));
  const f2Walls = mkWalls(f2, 3, 'f2');
  const result = synthesizeBuildingSlabsAndRoofs({
    boundLevels: setbackLevels, floorTypeId: 5, roofTypeId: 6,
    archFloorOperations: {
      B1: mkWalls(b1, 1, 'b1'),
      '1F': mkWalls(f1, 2, 'f1'),
      '2F': f2Walls,
      '3F': mkWalls(f3, 4, 'f3'),
      RF: mkWalls(f3, 5, 'rf').map(op => ({ ...op, heightMm: 1200 }))
    }
  });
  assert.equal(result.roofOpsByFloor.get('1F'), undefined);
  const f2Terraces = result.roofOpsByFloor.get('2F');
  assert.equal(f2Terraces.length, 1);
  assert.equal(signedArea(f2Terraces[0].boundary), 48);
  assert.ok(f2Terraces[0].boundary.every(p => p.zMm === 4200 && p.yMm >= 6000 - 1));
  assert.equal(result.roofOpsByFloor.get('3F'), undefined);
  assert.equal(result.summary.totalTerraceRoofsEmitted, 1);
  assert.equal(Math.round(result.summary.totalTerraceRoofAreaSqM), 48);
  assert.equal(result.summary.terraceParapetRequirements.length, 1);
  assert.equal(result.summary.terraceParapetRequirements[0].requiresParapetOrGuardrail, true);
  assert.doesNotThrow(() => validateOperations([
    ...f2Walls,
    ...result.floorOpsByFloor.get('2F'),
    ...f2Terraces,
    ...(result.joinOpsByFloor.get('2F') ?? [])
  ]));
});

test('rooftop high-wall penthouse enclosures get capped at top elevation with wall-cutting joins', () => {
  const rfLevels = [
    { floorKey: '1F', levelId: 1, elevationMm: 0 },
    { floorKey: 'RF', levelId: 2, elevationMm: 4000, isRoof: true }
  ];
  const deck = [[0, 0], [16000, 0], [16000, 12000], [0, 12000]];
  const core = [[5000, 4000], [9000, 4000], [9000, 8000], [5000, 8000]];
  const parapets = edges(deck).map((s, i) => ({
    ...wall(s, i, 2), id: `parapet_${i + 1}`, heightMm: 1200
  }));
  const coreWalls = edges(core).map((s, i) => ({
    ...wall(s, i, 2), id: `core_${i + 1}`, heightMm: 3600
  }));
  const result = synthesizeBuildingSlabsAndRoofs({
    boundLevels: rfLevels, floorTypeId: 5, roofTypeId: 6,
    archFloorOperations: {
      '1F': edges(deck).map((s, i) => ({ ...wall(s, i, 1), id: `f1_${i + 1}`, heightMm: 4000 })),
      RF: [...parapets, ...coreWalls]
    },
    options: { emitPenthouseCapRoofs: true }
  });
  const rfRoofs = result.roofOpsByFloor.get('RF');
  const mainDeck = rfRoofs.find(op => op.id.startsWith('auto_roof_'));
  const capRoof = rfRoofs.find(op => op.id.startsWith('auto_penthouse_roof_'));
  assert.ok(mainDeck);
  assert.ok(capRoof);
  assert.equal(signedArea(mainDeck.boundary), 192);
  assert.equal(signedArea(capRoof.boundary), 16);
  assert.ok(mainDeck.boundary.every(p => p.zMm === 4000));
  assert.ok(capRoof.boundary.every(p => p.zMm === 7600));
  assert.equal(result.summary.totalPenthouseCapRoofsEmitted, 1);
  assert.equal(Math.round(result.summary.totalPenthouseCapAreaSqM), 16);
  const joins = result.joinOpsByFloor.get('RF') ?? [];
  assert.ok(joins.some(j => j.firstElementId === '@parapet_1' && j.secondElementId === `@${mainDeck.id}` && j.action === 'ensure_first_cuts'));
  assert.ok(joins.some(j => j.firstElementId === '@core_1' && j.secondElementId === `@${capRoof.id}` && j.action === 'ensure_first_cuts'));
  assert.doesNotThrow(() => validateOperations([...parapets, ...coreWalls, ...rfRoofs, ...joins]));
});

test('stairwell shaft openings nest into upper slabs, deduplicate Stage 4 create_opening, and emit exterior site ground slab', () => {
  const multiLevels = [
    { floorKey: '1F', levelId: 1, elevationMm: 0 },
    { floorKey: '2F', levelId: 2, elevationMm: 4000 },
    { floorKey: 'RF', levelId: 3, elevationMm: 8000, isRoof: true }
  ];
  const footprint = [[0, 0], [16000, 0], [16000, 12000], [0, 12000]];
  const mkWalls = (lvl, tag) => edges(footprint).map((s, i) => ({
    ...wall(s, i, lvl), id: `${tag}_w${i + 1}`, heightMm: 4000
  }));
  const shaftOp = {
    id: 'stair_opening_1_S1', operationType: 'create_opening', openingKind: 'shaft',
    baseLevelId: 1, topLevelId: 2,
    boundary: profile([[4000, 3000], [7000, 3000], [7000, 7000], [4000, 7000]], 0)
  };
  const autoSlabs = synthesizeBuildingSlabsAndRoofs({
    boundLevels: multiLevels, floorTypeId: 5, roofTypeId: 6,
    archFloorOperations: {
      '1F': mkWalls(1, 'f1'),
      '2F': mkWalls(2, 'f2'),
      RF: mkWalls(3, 'rf').map(op => ({ ...op, heightMm: 1200 }))
    },
    stairOpeningOperations: [shaftOp],
    options: { includeSiteGround: true, siteGroundMarginMm: 6000, siteGroundOffsetMm: -150 }
  });
  assert.ok(autoSlabs.nestedShaftOpeningIds.has('stair_opening_1_S1'));
  const f2Slabs = autoSlabs.floorOpsByFloor.get('2F');
  assert.equal(f2Slabs[0].innerLoops.length, 1);
  const f1Slabs = autoSlabs.floorOpsByFloor.get('1F');
  const siteGround = f1Slabs.find(op => op.id === 'auto_site_ground_1');
  assert.ok(siteGround);
  assert.equal(siteGround.structural, false);
  assert.equal(siteGround.offsetMm, -150);
  assert.equal(Math.min(...siteGround.boundary.map(p => p.xMm)), -6000);
  assert.equal(Math.max(...siteGround.boundary.map(p => p.xMm)), 22000);
  assert.equal(autoSlabs.summary.siteGroundEmitted, true);
  assert.doesNotThrow(() => validateOperations([...f1Slabs, ...f2Slabs]));

  const plan = buildStagedExecutionPlan({
    autoSlabs, deduplicateNestedShaftOpenings: true, maxOpsPerBatch: 100,
    orchestrationResult: {
      floors: [
        { floorKey: '1F', stagedBatches: [{ operations: mkWalls(1, 'f1') }] },
        { floorKey: '2F', stagedBatches: [{ operations: mkWalls(2, 'f2') }] }
      ],
      stairReport: { stagedBatches: [{ operations: [shaftOp] }] }
    }
  });
  const stage4Ops = plan.stages.find(s => s.stageKey === '04_stairs_and_shafts').batches.flatMap(b => b.operations);
  assert.equal(stage4Ops.some(op => op.id === 'stair_opening_1_S1'), false);
  assert.equal(plan.summary.allValid, true);
});
