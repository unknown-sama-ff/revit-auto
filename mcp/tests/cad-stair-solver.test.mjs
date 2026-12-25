import test from 'node:test';
import assert from 'node:assert/strict';
import { detectStairFrames, extractStairFlightsFromLines, parseStairCallout, solveStairDetails } from '../cad-stair-solver.mjs';
import { validateOperations } from '../workflows.mjs';

function treads({ start, direction, risers, tread, width, angle }) {
  return Array.from({ length: risers }, (_, i) => {
    const radians = (angle + (i % 3) * 0.2) * Math.PI / 180;
    const x = start[0] + direction[0] * tread * i;
    const y = start[1] + direction[1] * tread * i;
    const dx = -Math.sin(radians) * width / 2;
    const dy = Math.cos(radians) * width / 2;
    return { t: 'LINE', l: 'STAIR', p1: [x - dx, y - dy], p2: [x + dx, y + dy] };
  });
}

const base = { floorKey: 'B1', levelId: 1, elevationMm: -3025.25 };
const top = { floorKey: '1F', levelId: 2, elevationMm: 0 };
const lowerFlight = { start: [0, 0], direction: [1, 0], risers: 8, tread: 280, width: 1400, angle: 1 };
const upperFlight = { start: [450, 1260], direction: [1, 0], risers: 10, tread: 300, width: 1400, angle: 2 };

const identityCalibration = { origin: { x: 0, y: 0 }, scaleMmPerUnit: 1 };

async function solve(primitives, landingMode = 'automaticBetweenRuns', calibration = identityCalibration, options = {}) {
  const result = await solveStairDetails({
    primitives, calibration, landingMode,
    archLevels: [base, top], defaultFloorKey: base.floorKey, stairTypeId: 3, ...options
  });
  assert.equal(result.summary.emittedStairCount, 1);
  validateOperations(result.operations);
  return result;
}

const vector = (a, b) => [a.xMm - b.xMm, a.yMm - b.yMm];
const dot = ([a, b], [c, d]) => a * c + b * d;
const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, [actual, expected].join(' != '));

function assertRiserGeometry(stair, risers = [8, 10]) {
  const [first, second] = stair.runs;
  assert.deepEqual(stair.runs.map(run => run.risersNumber), risers);
  assert.equal(stair.desiredRisersNumber, risers[0] + risers[1]);
  const rise = (top.elevationMm - base.elevationMm) / stair.desiredRisersNumber;
  assert.equal(first.start.zMm, base.elevationMm);
  assert.equal(second.start.zMm, first.start.zMm + first.risersNumber * rise);
  closeTo(second.start.zMm + second.risersNumber * rise, top.elevationMm);
  for (const run of stair.runs) {
    assert.equal(run.end.zMm, run.start.zMm);
    closeTo(Math.hypot(...vector(run.end, run.start)), (run.risersNumber - 1) * stair.treadDepthMm);
  }
}

test('automatic dog-leg landing aligns noisy, overlapping flights with unequal riser counts', async () => {
  const origin = { x: 18000, y: -12000 };
  const primitives = [...treads(lowerFlight), ...treads(upperFlight)].map(line => ({
    ...line, p1: [line.p1[0] + origin.x, line.p1[1] + origin.y], p2: [line.p2[0] + origin.x, line.p2[1] + origin.y]
  }));
  const raw = extractStairFlightsFromLines(primitives).flights;
  assert.equal(raw.length, 2);
  assert.notEqual(raw[0].endPt[0], raw[1].startPt[0]);
  assert.ok(Math.abs(raw[1].startPt[1] - raw[0].endPt[1]) < (raw[0].runWidthMm + raw[1].runWidthMm) / 2);

  const result = await solve(primitives, 'automaticBetweenRuns', { origin, scaleMmPerUnit: 1 });
  const stair = result.operations[0];
  assert.equal(stair.landingMode, 'automaticBetweenRuns');
  assert.ok(Math.abs(stair.treadDepthMm - 290) < 0.25);
  assertRiserGeometry(stair);
  const [first, second] = stair.runs;
  assert.ok(first.end.xMm > first.start.xMm);
  assert.ok(second.end.xMm < second.start.xMm);
  assert.equal(first.end.yMm, first.start.yMm);
  assert.equal(second.end.yMm, second.start.yMm);
  assert.equal(dot(vector(second.start, first.end), [1, 0]), 0);
  const clearance = Math.abs(second.start.yMm - first.end.yMm) - (first.widthMm + second.widthMm) / 2;
  assert.ok(clearance >= 50, clearance);
  assert.deepEqual(result.stairs[0].runWidthsMm, stair.runs.map(run => run.widthMm));
});

test('220 mm CAD treads clamp to the selected minimum before aligning the dog-leg platform', async () => {
  const flights = [lowerFlight, upperFlight];
  const primitives = flights.flatMap(flight => treads({ ...flight, tread: 220, angle: 0 }));
  assert.deepEqual(extractStairFlightsFromLines(primitives).flights.map(flight => flight.treadDepthMm), [220, 220]);
  for (const [minimum, expected] of [[undefined, 260], [275, 275], [240, 250]]) {
    const { operations } = await solve(primitives, 'sketched', identityCalibration, { minTreadDepthMm: minimum });
    const [stair] = operations;
    assert.equal(stair.treadDepthMm, expected);
    assertRiserGeometry(stair);
    const [first, second] = stair.runs;
    closeTo(dot(vector(second.start, first.end), vector(first.end, first.start)), 0);
    assert.ok(Math.abs(second.start.yMm - first.end.yMm) - (first.widthMm + second.widthMm) / 2 >= 50);
    assert.equal(stair.landings[0].elevationMm, second.start.zMm);
  }
});

test('long CAD tread spacing caps at 400 mm and sets the full run length', async () => {
  const primitives = [lowerFlight, upperFlight].flatMap(flight => treads({ ...flight, tread: 410, angle: 0 }));
  assert.deepEqual(extractStairFlightsFromLines(primitives).flights.map(flight => flight.treadDepthMm), [410, 410]);
  const [stair] = (await solve(primitives)).operations;
  assert.equal(stair.treadDepthMm, 400);
  assertRiserGeometry(stair);
});

test('sketched dog-leg platform uses the normalized landing edge and exact riser elevation', async () => {
  const result = await solve([...treads(lowerFlight), ...treads(upperFlight)], 'sketched');
  const stair = result.operations[0];
  assert.equal(stair.landingMode, 'sketched');
  assertRiserGeometry(stair);
  const [first, second] = stair.runs;
  const [landing] = stair.landings;
  assert.equal(landing.elevationMm, second.start.zMm);
  assert.ok(landing.boundary.every(point => point.zMm === second.start.zMm && point.xMm >= first.end.xMm));
  assert.equal(landing.boundary.filter(point => point.xMm === first.end.xMm).length, 2);
});

test('rotated dog-leg flights retain the local stair axis and share a perpendicular landing edge', async () => {
  const theta = 20 * Math.PI / 180;
  const axis = [Math.cos(theta), Math.sin(theta)];
  const normal = [-axis[1], axis[0]];
  const result = await solve([
    ...treads({ ...lowerFlight, direction: axis, angle: 20 }),
    ...treads({ ...upperFlight, start: axis.map((u, i) => u * 800 + normal[i] * 1600), direction: axis, angle: 21 })
  ]);
  const stair = result.operations[0];
  const [first, second] = stair.runs;
  assertRiserGeometry(stair);
  const firstAxis = vector(first.end, first.start).map(d => d / ((first.risersNumber - 1) * stair.treadDepthMm));
  const secondAxis = vector(second.end, second.start).map(d => d / ((second.risersNumber - 1) * stair.treadDepthMm));
  closeTo(dot(firstAxis, secondAxis), -1);
  closeTo(dot(firstAxis, vector(second.start, first.end)), 0);
  closeTo(dot(firstAxis, axis), 1);
  const lateral = Math.abs(dot([-firstAxis[1], firstAxis[0]], vector(second.start, first.end)));
  assert.ok(lateral - (first.widthMm + second.widthMm) / 2 >= 50);
});

test('automatic L-turn places orthogonal non-overlapping runs around a corner landing', async () => {
  const result = await solve([
    ...treads(lowerFlight),
    ...treads({ ...upperFlight, start: [2250, 350], direction: [0, 1], angle: 91 })
  ]);
  const stair = result.operations[0];
  assertRiserGeometry(stair);
  assert.equal(result.stairs[0].layoutKind, 'l_turn');
  const [first, second] = stair.runs;
  assert.equal(first.start.yMm, first.end.yMm);
  assert.equal(second.start.xMm, second.end.xMm);
  assert.ok(second.end.yMm > second.start.yMm);
  const alongGap = second.start.xMm - second.widthMm / 2 - first.end.xMm;
  const acrossGap = second.start.yMm - first.widthMm / 2 - first.end.yMm;
  assert.ok(alongGap >= 50 - 1e-7, alongGap);
  assert.ok(acrossGap >= 50 - 1e-7, acrossGap);
  const opening = result.operations.find(op => op.openingKind === 'shaft');
  assert.ok(Math.max(...opening.boundary.map(p => p.xMm)) >= second.start.xMm + second.widthMm / 2);
});

test('coincident dog-leg axes report an impossible stairwell gap before emitting operations', async () => {
  const result = await solveStairDetails({
    primitives: [
      ...treads({ ...lowerFlight, angle: 0 }),
      ...treads({ ...upperFlight, start: [450, 25], width: 2100, angle: 0 })
    ],
    calibration: { origin: { x: 0, y: 0 }, scaleMmPerUnit: 1 },
    archLevels: [base, top], defaultFloorKey: base.floorKey, stairTypeId: 3
  });
  assert.equal(result.stairs[0].flightCount, 2);
  assert.ok(result.stairs[0].codeChecks.issues.some(issue => issue.code === 'insufficient_stairwell_spacing'));
  assert.deepEqual(result.operations, []);
});

test('stair solver preserves down_marker directionSource when DN is at flight end, parses B10/-2F callouts, and partitions multi-stair frames in single pass', () => {
  assert.equal(parseStairCallout('楼梯 LT1 地下十层平面详图')?.floorKey, 'B10');
  assert.equal(parseStairCallout('楼梯 LT2 -2F 平面详图')?.floorKey, 'B2');

  const primitives = [
    ...treads({ start: [0, 0], direction: [1, 0], risers: 6, tread: 280, width: 1200, angle: 0 }),
    { t: 'TEXT', l: 'TEXT', p: [1500, 0], v: '下' }
  ];
  const { flights } = extractStairFlightsFromLines(primitives);
  assert.equal(flights.length, 1);
  assert.equal(flights[0].directionSource, 'down_marker');
  assert.ok(flights[0].endPt[0] > flights[0].startPt[0]);

  const multiSheet = [
    { t: 'TEXT', l: 'TEXT', p: [0, -2000], v: '楼梯 LT1 一层平面详图' },
    ...treads({ start: [0, 0], direction: [1, 0], risers: 5, tread: 280, width: 1200, angle: 0 }),
    { t: 'TEXT', l: 'TEXT', p: [40000, -2000], v: '楼梯 LT2 二层平面详图' },
    ...treads({ start: [40000, 0], direction: [1, 0], risers: 5, tread: 280, width: 1200, angle: 0 })
  ];
  const detected = detectStairFrames(multiSheet);
  assert.equal(detected.frames.length, 2);
  assert.deepEqual(detected.frames.map(f => f.stairId), ['LT1', 'LT2']);
});
