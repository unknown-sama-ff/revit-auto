import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { solveCadTopology } from '../cad-topology-solver.mjs';
import {
  buildCadTopologyIR,
  validateCadTopologyIR,
  compareCadTopologyIRs,
  isPolygonSelfIntersecting,
} from '../cad-topology-ir.mjs';
import { emitRevitOperationsFromIR } from '../cad-revit-emitter.mjs';
import { callRevit } from '../bridge.mjs';

// Deterministic Mulberry32 PRNG for reproducible adversarial property/fuzz testing
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRoomDoubleLinePrimitives({ width = 6000, depth = 4000, wallThick = 200, layer = 'WALL', colLayer = 'COLUMN' } = {}) {
  const half = wallThick / 2;
  const prims = [];
  let h = 100;
  const addLine = (x1, y1, x2, y2, l = layer) => {
    prims.push({ t: 'LINE', l, h: (h++).toString(16), p1: [x1, y1], p2: [x2, y2] });
  };
  // 4 outer walls as clean double-line pairs
  // Bottom wall y=0, x in [0, width]
  addLine(-half, -half, width + half, -half);
  addLine(half, half, width - half, half);
  // Top wall y=depth, x in [0, width]
  addLine(half, depth - half, width - half, depth - half);
  addLine(-half, depth + half, width + half, depth + half);
  // Left wall x=0, y in [0, depth]
  addLine(-half, -half, -half, depth + half);
  addLine(half, half, half, depth - half);
  // Right wall x=width, y in [0, depth]
  addLine(width - half, half, width - half, depth - half);
  addLine(width + half, -half, width + half, depth + half);

  // Corner columns (400x400 closed LWPOLYLINE)
  const addCol = (cx, cy, s = 200) => {
    prims.push({
      t: 'LWPOLYLINE',
      l: colLayer,
      h: (h++).toString(16),
      c: true,
      pts: [[cx - s, cy - s], [cx + s, cy - s], [cx + s, cy + s], [cx - s, cy + s]],
    });
  };
  addCol(0, 0);
  addCol(width, 0);
  addCol(width, depth);
  addCol(0, depth);
  return prims;
}

function transformPrimitives(prims, { tx = 0, ty = 0, angleRad = 0, scale = 1, layerMap = null, explodePolylines = false } = {}) {
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const xf = ([x, y]) => [
    (x * cos - y * sin) * scale + tx,
    (x * sin + y * cos) * scale + ty,
  ];
  const out = [];
  for (const p of prims) {
    const l = layerMap?.[p.l] ?? p.l;
    if (p.t === 'LINE') {
      out.push({ ...p, l, p1: xf(p.p1), p2: xf(p.p2) });
    } else if (p.t === 'LWPOLYLINE') {
      const pts = p.pts.map(xf);
      if (explodePolylines && p.l !== 'COLUMN') {
        const n = p.c ? pts.length : pts.length - 1;
        for (let i = 0; i < n; i++) {
          out.push({ t: 'LINE', l, h: `${p.h}_${i}`, p1: pts[i], p2: pts[(i + 1) % pts.length] });
        }
      } else {
        out.push({ ...p, l, pts });
      }
    } else {
      out.push({ ...p, l });
    }
  }
  return out;
}

test('Metamorphic rigid-transform equivariance across 25 randomized translations (incl. +10km), rotations, uniform scales, and layer renames', async () => {
  const rng = mulberry32(20261229);
  const basePrims = makeRoomDoubleLinePrimitives({ width: 6000, depth: 4200, wallThick: 200 });

  const solveFor = async (primitives, wallLayer, colLayer, wallThick, calibration = undefined) => solveCadTopology({
    primitives,
    wallLayers: [wallLayer],
    columnLayers: [colLayer],
    wallThicknessRules: [{ cadWidthMm: wallThick, toleranceMm: 15, wallTypeId: 101, name: `W${wallThick}` }],
    levelId: 1,
    defaultWallTypeId: 101,
    defaultColumnSymbolId: 201,
    fixOffAxisDegrees: 0,
    ...(calibration ? { calibration } : {}),
  });

  const baseline = await solveFor(basePrims, 'WALL', 'COLUMN', 200);
  assert.equal(validateCadTopologyIR(baseline.topologyIR).ok, true);
  assert.equal(baseline.topologyIR.summary.blockedReasonCount, 0);
  assert.equal(baseline.summary.solvedWallCount, 4);
  assert.equal(baseline.summary.columnCount, 4);

  // Test 25 randomized metamorphic trials (random translation, arbitrary rotation including 90/180/270/oblique, scale 0.75..2.0, arbitrary layer rename)
  const anglesDeg = [0, 90, 180, 270, 15, 37.5, 123, 215, 312];
  for (let trial = 0; trial < 25; trial++) {
    const isLargeCoord = trial % 5 === 0;
    const tx = isLargeCoord ? 10_000_000 + Math.round((rng() - 0.5) * 500_000) : Math.round((rng() - 0.5) * 200_000);
    const ty = isLargeCoord ? -8_500_000 + Math.round((rng() - 0.5) * 500_000) : Math.round((rng() - 0.5) * 200_000);
    const deg = trial < anglesDeg.length ? anglesDeg[trial] : rng() * 360;
    const angleRad = (deg * Math.PI) / 180;
    // Orthogonal angles test arbitrary scale; oblique angles test rigid isometric (scale=1)
    const scale = (deg % 90 === 0) ? (0.75 + Math.round(rng() * 5) * 0.25) : 1.0;
    const renamedWallLayer = `A_WALL_T${trial}`;
    const renamedColLayer = `S_COL_T${trial}`;
    const xformed = transformPrimitives(basePrims, {
      tx,
      ty,
      angleRad,
      scale,
      layerMap: { WALL: renamedWallLayer, COLUMN: renamedColLayer },
    });

    // Bring large-coordinate trial back via explicit calibration shift (simulating Survey -> PBP datum calibration)
    const calibration = isLargeCoord
      ? { origin: { x: tx, y: ty }, originShiftApplied: true }
      : undefined;

    const candidate = await solveFor(xformed, renamedWallLayer, renamedColLayer, Math.round(200 * scale), calibration);
    assert.equal(validateCadTopologyIR(candidate.topologyIR).ok, true, `Trial ${trial} produced invalid IR`);

    const metrics = compareCadTopologyIRs(baseline.topologyIR, candidate.topologyIR, {
      scale,
      positionToleranceMm: 2.0,
    });
    assert.equal(metrics.wallCountCandidate, 4, `Trial ${trial} (deg=${deg.toFixed(1)}, scale=${scale}) lost wall count`);
    assert.equal(metrics.columnCountCandidate, 4, `Trial ${trial} lost column count`);
    assert.equal(metrics.f1, 1, `Trial ${trial} wall length F1 dropped: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.maxLengthDiffMm <= 1.0, `Trial ${trial} length drift ${metrics.maxLengthDiffMm}mm > 1.0mm`);
    assert.ok(metrics.totalLengthRelError <= 0.001, `Trial ${trial} BOQ length rel error ${metrics.totalLengthRelError}`);
  }
});

test('Adversarial fuzzing (100 randomized degenerate cases): micro-gaps, self-intersections, >16km coords, NaN/Infinity, proxy storms, dim override conflicts', () => {
  const rng = mulberry32(99112233);

  // 1. 100 randomized adversarial IR inputs must NEVER throw and must deterministically block or route to reviewQueue
  for (let i = 0; i < 100; i++) {
    const mode = i % 6;
    const solved = { walls: [], columns: [], openings: [], floors: [], connectivity: { suspiciousGaps: [] } };
    const sourceMetadata = { sourceFile: `fuzz_${i}.dwg`, modelSpaceEntityCount: 100, proxyEntityCount: 0, dimensions: [] };

    if (mode === 0) {
      // NaN / Infinity poisoning
      solved.walls.push({ opId: `w_${i}`, x1: NaN, y1: 0, x2: Infinity, y2: 3000, thicknessMm: 200, layer: 'WALL' });
    } else if (mode === 1) {
      // Extreme municipal coordinates (> 16 km Revit origin wall, up to 10^8 mm)
      const big = 17_000_000 + Math.round(rng() * 83_000_000);
      solved.walls.push({ opId: `w_${i}`, x1: big, y1: -big, x2: big + 5000, y2: -big, thicknessMm: 200, layer: 'WALL' });
    } else if (mode === 2) {
      // Self-intersecting bowtie floor polygon
      const s = 1000 + Math.round(rng() * 5000);
      solved.floors.push({
        opId: `fl_${i}`,
        boundary: [{ xMm: 0, yMm: 0 }, { xMm: s, yMm: s }, { xMm: s, yMm: 0 }, { xMm: 0, yMm: s }],
      });
    } else if (mode === 3) {
      // Micro-segment / degenerate wall (0.01..5 mm)
      const micro = 0.01 + rng() * 4.9;
      solved.walls.push({ opId: `w_${i}`, x1: 0, y1: 0, x2: micro, y2: 0, thicknessMm: 200, layer: 'WALL' });
    } else if (mode === 4) {
      // Tianzheng proxy storm (>5% proxy entities)
      sourceMetadata.proxyEntityCount = 10 + Math.floor(rng() * 80);
      solved.walls.push({ opId: `w_${i}`, x1: 0, y1: 0, x2: 4000, y2: 0, thicknessMm: 200, layer: 'WALL' });
    } else {
      // Dimension override contradiction (>10mm mismatch vs measured geometry)
      const measured = 3000 + Math.round(rng() * 3000);
      const fakeText = String(measured + 50 + Math.round(rng() * 500));
      sourceMetadata.dimensions.push({ handle: `D${i}`, layer: 'DIM', textOverride: fakeText, measurement: measured });
      solved.walls.push({ opId: `w_${i}`, x1: 0, y1: 0, x2: measured, y2: 0, thicknessMm: 200, layer: 'WALL' });
    }

    const ir = buildCadTopologyIR(solved, { sourceMetadata });
    assert.equal(validateCadTopologyIR(ir).ok, true, `Fuzz case ${i} produced schema-invalid IR`);

    const emitted = emitRevitOperationsFromIR(ir, { levelId: 10, defaultWallTypeId: 101, floorTypeId: 301 });
    if (mode === 0 || mode === 1 || mode === 2 || mode === 4) {
      assert.equal(emitted.status, 'blocked', `Fuzz mode ${mode} must hard-block emission`);
      assert.equal(emitted.operations.length, 0, `Blocked fuzz mode ${mode} must emit 0 Revit ops`);
    } else if (mode === 3) {
      assert.equal(emitted.operations.length, 0, 'Degenerate micro-wall must be held in reviewQueue, never emitted');
      assert.ok(emitted.heldForReview.length >= 1);
    } else if (mode === 5) {
      assert.ok(ir.reviewQueue.some(r => r.kind === 'dimension_override_contradiction'), 'Dimension override mismatch must enter reviewQueue');
    }
  }

  // Direct self-intersection geometry check
  assert.equal(isPolygonSelfIntersecting([
    { xMm: 0, yMm: 0 }, { xMm: 1000, yMm: 1000 }, { xMm: 1000, yMm: 0 }, { xMm: 0, yMm: 1000 }
  ]), true);
  assert.equal(isPolygonSelfIntersecting([
    { xMm: 0, yMm: 0 }, { xMm: 1000, yMm: 0 }, { xMm: 1000, yMm: 1000 }, { xMm: 0, yMm: 1000 }
  ]), false);
});

test('Stage-3 Emitter enforces lineage tracing, never emits unapproved low-confidence walls or orphaned openings', () => {
  const ir = buildCadTopologyIR({
    walls: [
      { opId: 'w_good', x1: 0, y1: 0, x2: 5000, y2: 0, thicknessMm: 200, handles: ['1A', '1B'], layer: 'A-WALL' },
      { opId: 'w_gap', x1: 5000, y1: 0, x2: 5000, y2: 4000, thicknessMm: 200, handles: ['2A'], layer: 'A-WALL' },
    ],
    openings: [
      { opId: 'd_ok', kind: 'door', xMm: 2500, yMm: 0, widthMm: 900, hostWallId: 'w_good', tagCode: 'M0921', handles: ['3A'], layer: 'A-DOOR' },
      { opId: 'd_orphan', kind: 'door', xMm: 5000, yMm: 2000, widthMm: 900, hostWallId: 'w_gap', tagCode: 'M0921', handles: ['4A'], layer: 'A-DOOR' },
    ],
    connectivity: {
      suspiciousGaps: [{ wallId: 'w_gap', clearGapMm: 45 }],
    },
  }, { sourceMetadata: { sourceFile: 'plan.dwg', sourceSha256: 'abc123' } });

  const emitted = emitRevitOperationsFromIR(ir, {
    levelId: 1,
    wallTypeByThicknessMm: { '200': 501 },
    doorSymbolByWidthMm: { '900': 601 },
  });

  assert.equal(emitted.status, 'emitted_with_review_queue');
  // Only w_good and d_ok are emitted; w_gap is held for review, and d_orphan is held because its host wall was not emitted!
  assert.deepEqual(emitted.operations.map(o => o.id), ['w_good', 'd_ok']);
  assert.deepEqual(emitted.operations[0].cadTrace.handles, ['1A', '1B']);
  assert.deepEqual(emitted.operations[1].cadTrace.handles, ['3A']);
  assert.ok(emitted.heldForReview.some(r => r.elementRef === 'w_gap'));
  assert.ok(emitted.heldForReview.some(r => r.kind === 'missing_emitted_host_wall' && r.elementRef === 'd_orphan'));
});

test('Fault-injection: commit-moment socket drop verifies committed status via revit.plan.get without re-submitting write', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-fault-inject-'));
  const token = 'fault-inject-tok-'.repeat(4);
  let confirmAttempts = 0;
  let planGetAttempts = 0;
  const sockets = new Set();

  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = '';
      if (req.method === 'revit.bridge.info') {
        socket.end(JSON.stringify({
          protocol: 'revit-auto-2027-v2',
          ok: true,
          result: { protocol: 'revit-auto-2027-v2', confirmationMode: 'chat', pid: 7777, features: [] },
        }) + '\n');
      } else if (req.method === 'revit.plan.confirm') {
        confirmAttempts++;
        // Simulate abrupt TCP disconnect immediately AFTER Revit committed the transaction!
        socket.destroy();
      } else if (req.method === 'revit.plan.get') {
        planGetAttempts++;
        socket.end(JSON.stringify({
          protocol: 'revit-auto-2027-v2',
          ok: true,
          result: { planId: req.params.planId, status: 'committed' },
        }) + '\n');
      }
    });
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const config = path.join(folder, 'bridge.json');
  await fs.writeFile(config, JSON.stringify({ port: server.address().port, token }));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise(r => server.close(r));
    await fs.rm(folder, { recursive: true, force: true });
  });

  const oldConfig = process.env.REVIT_AI_CONFIG;
  process.env.REVIT_AI_CONFIG = config;
  t.after(() => {
    if (oldConfig === undefined) delete process.env.REVIT_AI_CONFIG;
    else process.env.REVIT_AI_CONFIG = oldConfig;
  });

  await assert.rejects(
    callRevit('revit.plan.confirm', { planId: 'fault-commit-drop-01' }, undefined, { probeTimeoutMs: 1000 }),
    err => {
      assert.equal(err.code, 'bridge_connection_closed');
      const sr = err.details?.stallReceipt;
      assert.equal(sr.automaticRetryAllowed, false);
      assert.equal(sr.recoveryOutcome, 'verified_state_only');
      assert.equal(sr.postTimeoutVerification.verified, true);
      assert.equal(sr.postTimeoutVerification.observedStatus, 'committed');
      assert.equal(sr.postTimeoutVerification.committed, true);
      return true;
    }
  );
  assert.equal(confirmAttempts, 1, 'Committed write must NEVER be re-submitted after post-commit socket drop');
  assert.equal(planGetAttempts, 1, 'Read-only revit.plan.get must prove committed state');
});
