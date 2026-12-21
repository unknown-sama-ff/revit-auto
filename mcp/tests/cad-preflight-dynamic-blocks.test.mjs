import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { decodeHatchBoundary, evaluateCadCompleteness } from '../cad-preflight.mjs';
import { extractCadSemantics } from '../cad-semantic-extractor.mjs';
import { reviewGbCadMep } from '../cad-gb-mep.mjs';

const insert = { t: 'INSERT', h: 'A1', l: '0', b: '*U17', p: [12, 42], a: [],
  effectiveBlockName: 'M0921', effectiveNameSource: 'AcDbBlockRepBTag',
  dynamicProperties: [{ key: '22', group: 1, value: 'open' }] };

test('anonymous INSERT uses its resolved definition, retaining handle, property evidence and raw name', async () => {
  const preflight = evaluateCadCompleteness({ blocks: [{ ...insert, blockName: insert.b, handle: insert.h }] });
  assert.deepEqual(preflight.extractedHighlights.topBlocks, [{ name: 'M0921', count: 1 }]);
  const result = await extractCadSemantics({ primitives: [insert,
    { ...insert, h: 'B2', b: 'C1515', effectiveBlockName: 'M0921', a: [{ value: 'M0921' }] },
    { ...insert, h: 'B3', b: '*U8', effectiveBlockName: 'PILE_square' }] });
  assert.deepEqual(result.openings.inventory.map(x => [x.code, x.planInsertCount]), [['M0921', 2]]);
  assert.equal(result.structure.pileEntityCount, 1);
  assert.equal(result.dynamicBlocks.samples[0].blockName, '*U17');
  assert.deepEqual(result.dynamicBlocks.samples[0].dynamicProperties, insert.dynamicProperties);
  assert.equal(result.dynamicBlocks.samples[0].handle, 'A1');
  const review = reviewGbCadMep({ entities: [{ ...insert, effectiveBlockName: '消防水' }] });
  assert.equal(review.rows[0].discipline, 'plumbing');
});

test('legacy INSERT attributes, b and blockName remain usable without new fields; blank names do not override', async () => {
  const report = await extractCadSemantics({ primitives: [
    { t: 'INSERT', b: 'DOOR', a: [{ val: 'M0921' }] },
    { t: 'INSERT', b: 'M1021', effectiveBlockName: ' ' },
    { t: 'INSERT', blockName: 'C1212', a: [{ visible: false, value: 'M1823' }] },
    { t: 'INSERT', b: '*U0', effectiveNameSource: 'readError' }
  ] });
  assert.deepEqual(report.openings.inventory.map(row => row.code), ['C1212', 'M0921', 'M1021']);
  assert.deepEqual(report.xrefs, []);
  assert.equal(report.dynamicBlocks.count, 0);
  assert.equal(report.hatches.count, 0);
});

test('XREF block table and repeated sidecar rows deduplicate without looking up the target', async () => {
  const ref = { t: 'XREF', blockName: 'Plan', flags: 36, xrefPath: 'plan.dwg' };
  const overlay = { t: 'XREF', blockName: 'Grid', flags: 8, xrefPath: 'grid.dwg' };
  const preflight = evaluateCadCompleteness({ xrefs: [ref], entities: [ref, overlay, insert] });
  assert.deepEqual(preflight.extractedHighlights.xrefs.map(x => [x.blockName, x.xrefPath, x.resolutionStatus]),
    [['Plan', 'plan.dwg', 'resolved'], ['Grid', 'grid.dwg', 'unresolved']]);
  assert.ok(preflight.missingOrAmbiguousItems.some(s => s.includes('外部参照')));
  const result = await extractCadSemantics({ primitives: [ref, ref, overlay] });
  assert.equal(result.xrefs.length, 2);
  assert.equal(result.xrefs[1].flags, 8);
});

test('LEADER and MULTILEADER keep separate arrow paths, text association and degraded evidence', async () => {
  const path = [[1, 2], [3, 4], [5, 6]];
  const report = await extractCadSemantics({ primitives: [
    { t: 'LEADER', h: 'A', v: 'DN65', annotationHandle: 'B', leaderLines: [path], textPoint: [3, 4] },
    { t: 'MULTILEADER', h: 'C', v: 'DN50', leaderLines: [path, [[5, 5], [6, 7]]] },
    { t: 'MLEADER', h: 'D', v: '', leaderLines: [], readError: true }
  ] });
  assert.equal(report.leaders.count, 3);
  assert.equal(report.leaders.reviewCount, 1);
  const [single, multi, unknown] = report.leaders.samples;
  assert.deepEqual(single.anchor, [1, 2]);
  assert.equal(single.annotationHandle, 'B');
  assert.deepEqual(single.textPoint, [3, 4]);
  assert.equal(multi.paths.length, 2);
  assert.equal(multi.text, 'DN50');
  assert.equal(unknown.anchor, null);
});

const hatch = [[10, [0, 0, 0]], [91, 2], [92, 1], [93, 2],
  [72, 1], [10, [0, 0]], [11, [2, 0]],
  [72, 2], [10, [1, 0]], [40, 1], [50, 0], [51, Math.PI], [73, 1], [97, 0],
  [92, 2], [72, 1], [73, 1], [93, 3],
  [10, [0.5, 0.1]], [42, 0.25], [10, [0.7, 0.1]], [10, [0.6, 0.3]],
  [97, 0], [75, 0], [98, 1], [10, [2, 5]]];

test('legacy DXF_RAW HATCH decodes ordered line/arc and bulged polyline loops, never elevation/seed points', async () => {
  const row = { t: 'DXF_RAW', entityType: 'HATCH', numericGroups: hatch };
  const result = decodeHatchBoundary(row);
  assert.equal(result.status, 'decoded');
  assert.equal(result.loops.length, 2);
  assert.deepEqual(result.loops[0].edges, [
    { type: 'line', start: [0, 0], end: [2, 0] },
    { type: 'arc', center: [1, 0], radius: 1, startAngle: 0, endAngle: Math.PI, counterClockwise: true }
  ]);
  const poly = result.loops[1];
  assert.equal(poly.type, 'polyline');
  assert.equal(poly.closed, true);
  assert.deepEqual(poly.vertices.map(v => v.bulge), [0.25, 0, 0]);
  const report = await extractCadSemantics({ primitives: [row, { t: 'HATCH', numericGroups: [[91, 5]] }] });
  assert.equal(report.hatches.count, 2);
  assert.equal(report.hatches.reviewCount, 1);
});

test('elliptical HATCH edge uses major axis vector, axis ratio and source orientation', () => {
  const result = decodeHatchBoundary([[92, 1], [93, 1], [72, 3], [10, [1, 1]], [11, [2, 0]],
    [40, 0.5], [50, 0], [51, 2 * Math.PI], [73, 0], [97, 0]]);
  const edge = result.loops[0].edges[0];
  assert.equal(edge.type, 'ellipse');
  assert.deepEqual(edge.majorAxis, [2, 0]);
  assert.equal(edge.ratio, 0.5);
  assert.equal(edge.counterClockwise, false);
});

test('truncated, malformed, invalid radius, unsupported spline and excessive HATCH counts fail closed per entity', () => {
  for (const groups of [null, [], [[91, 2147483647]], hatch.slice(0, 14), hatch.slice(0, 18),
    hatch.map(([k, v]) => [k, k === 40 ? -1 : v]), hatch.map(([k, v]) => [k, k === 11 ? [NaN, 0] : v]),
    [[92, 0], [93, 1], [72, 4]], [[92, 2], [72, 0], [73, 1], [93, 2], [10, null]]]) {
    const result = decodeHatchBoundary(groups);
    assert.equal(result.status, 'review');
    assert.ok(result.reason);
    assert.deepEqual(result.loops, []);
  }
});

test('headless LISP keeps DXF evidence paths read-only with per-entity exception handling', async () => {
  const source = await readFile(new URL('../../tools/cad-preflight-readonly.lsp', import.meta.url), 'utf8');
  assert.match(source, /AcDbBlockRepBTag/);
  assert.match(source, /AcDbRepData/);
  assert.match(source, /ACAD_ENHANCEDBLOCKDATA/);
  assert.match(source, /vl-catch-all-apply 'cp-block-fields/);
  assert.match(source, /vl-catch-all-apply 'cp-leader-fields/);
  assert.match(source, /LEADER_LINE\{/);
  assert.match(source, /cp-write-xrefs f gf/);
  assert.match(source, /entget-ocs-radians/);
  assert.doesNotMatch(source, /\((?:entmake[x]?|entmod|entdel|dictadd|vlax-[^\s]*|command|setvar|findfile)\b/i);
});
