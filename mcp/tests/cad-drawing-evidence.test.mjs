import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { unzipSync, strFromU8 } from 'fflate';
import { buildCadDrawingEvidence } from '../cad-drawing-evidence.mjs';
import { analyzeCadModelReview, buildCadModelReviewXlsxBuffer, findCachedCadGeometryBySha256, loadCadTakeoffFromPaths } from '../cad-model-review.mjs';
import { runCadPreflight, runShardedCadPreflight, resetCadPreflightCircuitBreaker } from '../cad-preflight.mjs';
import { readCadShardedGeometry, readCadGeometrySource, cadPreflightIssue, reviewCadUnreadableTail } from '../local-files.mjs';
import { buildDrawingProfile, queryCadSpatial, clusterCadText } from '../cad-spatial-query.mjs';
import { extractCadSemantics } from '../cad-semantic-extractor.mjs';
import { scopeFloorKey, buildExpectedScopeLedger } from '../cad-expected-scope.mjs';
import { buildBoqScopeComparison } from '../boq-export.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');

test('beam evidence never borrows a handle from another drawing or an ambiguous block', () => {
  const line=(s,y,h)=>({t:'LINE',l:'BEAM',h,p1:[0,y],p2:[5000,y],cadSourceIndex:s});
  const mark=(s,v)=>({t:'TEXT',l:'BEAM_TEXT',h:'C',p:[1200,400],v,r:0,cadSourceIndex:s});
  const rows=[line(1,0,'A'),line(1,500,'B'),mark(1,'500×900'),line(2,0,'A'),line(2,200,'B')];
  const get=sourceIndex=>buildCadDrawingEvidence({structRecords:rows,elementMatching:{beams:{sectionMismatches:[
    {floorKey:'2F',elementId:7,sourceIndex,edgeHandles:['A','B'],calloutHandle:'C'}]}}}).beams[0];
  assert.equal(get(2).drawnWidthMm,200);
  assert.equal(get(2).primaryCallout,null);
  assert.equal(get(3).edgeLines.length,0);
  assert.equal(get(undefined).edgeLines.length,0);
  rows.push(mark(2,'200×600'),mark(2,'200×650'));
  assert.equal(get(2).primaryCallout,null);
});

test('buildCadDrawingEvidence verifies beam edges, aligned callout, orthogonal competing callout and elevation guard', () => {
  const structRecords = [
    { t: 'LINE', h: '5C9CA', l: 'BEAM', p1: [1000, 2000], p2: [6250, 2000], cadSourceIndex: 1 },
    { t: 'LINE', h: '5C9C9', l: 'BEAM', p1: [1000, 2200], p2: [6250, 2200], cadSourceIndex: 1 },
    { t: 'TEXT', h: '5C9CE', l: 'BEAM_TEXT', v: '200×600', p: [3600, 2653.25], r: 0, cadSourceIndex: 1 },
    { t: 'TEXT', h: '5B681', l: 'BEAM_TEXT', v: '200×700', p: [1100, 2800], r: Math.PI / 2, cadSourceIndex: 1 }
  ];
  const elementMatching = {
    beams: {
      sectionMismatches: [{
        elementId: 359553,
        floorKey: '2F',
        sectionStatus: 'mismatch',
        cadSection: '200×600',
        revitSection: '200×700',
        revitType: '混凝土矩形梁 200×700',
        registeredAxisMm: [5200, 48600, 10450, 48600],
        edgeHandles: ['5C9CA', '5C9C9'],
        calloutHandle: '5C9CE'
      }],
      inferredMismatches: []
    }
  };
  const memberEndpoints = {
    rows: [{ elementId: 359553, modelLevelMm: 5100, axisStartZMm: 5100, axisEndZMm: 5100, cadTopMm: null }]
  };

  const ev = buildCadDrawingEvidence({ structRecords, elementMatching, memberEndpoints });
  assert.equal(ev.hasFindings, true);
  assert.equal(ev.beams.length, 1);
  const b = ev.beams[0];
  assert.equal(b.elementId, 359553);
  assert.equal(b.edgesParallel, true);
  assert.equal(b.drawnWidthMm, 200);
  assert.equal(b.drawnSpanMm, 5250);
  assert.equal(b.primaryCallout.handle, '5C9CE');
  assert.equal(b.primaryCallout.rotationDeg, 0);
  assert.equal(b.primaryCallout.alignedWithBeam, true);
  assert.equal(b.primaryCallout.projectsInsideSpan, true);
  assert.equal(b.primaryCallout.perpendicularDistMm, 553.25);
  assert.equal(b.nearbyCompetingCallouts.length, 1);
  assert.equal(b.nearbyCompetingCallouts[0].handle, '5B681');
  assert.equal(b.nearbyCompetingCallouts[0].matchesRevitSection, true);
  assert.equal(b.nearbyCompetingCallouts[0].orthogonalToBeam, true);
  assert.equal(b.elevationBasis.modelLevelMm, 5100);
  assert.equal(b.elevationBasis.hasCadTopBasis, false);
  assert.match(b.reviewNote, /5B681.*正交/);
  assert.match(b.reviewNote, /禁止从截面差推导整体抬降/);
});

test('buildCadDrawingEvidence detects open cap outlines enclosing piles and axis-aligned boundary foundation groups', () => {
  const structRecords = [
    // Unclosed CT3 outline with 3 double-semicircle piles inside
    { t: 'TEXT', h: '175721', l: 'BASE_TEXT', v: 'CT3', p: [10500, 10500], r: 0, cadSourceIndex: 1 },
    { t: 'LWPOLYLINE', h: '175732', l: 'BASE', c: false, pts: [[9000, 9000], [13000, 9000], [13000, 13000], [9000, 10412.51]], cadSourceIndex: 1 },
    { t: 'LWPOLYLINE', h: '175727', l: 'PILE_DASH', c: true, b: [1, 1], pts: [[10000, 10000], [10750, 10000]], cadSourceIndex: 1 },
    { t: 'LWPOLYLINE', h: '175724', l: 'PILE_DASH', c: true, b: [1, 1], pts: [[11500, 10000], [12200, 10000]], cadSourceIndex: 1 },
    { t: 'LWPOLYLINE', h: '175720', l: 'PILE_DASH', c: true, b: [1, 1], pts: [[10500, 12000], [11200, 12000]], cadSourceIndex: 1 },
    // Boundary axis row with 3 CT01 inserts + inner axis + 接C栋 text
    { t: 'LINE', h: '4D658B', l: 'AXIS', p1: [0, 30000], p2: [40000, 30000], cadSourceIndex: 1 },
    { t: 'LINE', h: '457C3', l: 'AXIS', p1: [0, 26525], p2: [40000, 26525], cadSourceIndex: 1 },
    { t: 'TEXT', h: '225176', l: 'PUB_TEXT', v: '接C栋', p: [20000, 31200], r: 0, cadSourceIndex: 1 },
    { t: 'INSERT', h: '4F598', l: 'BASE', b: 'CT01', p: [10000, 30000], cadSourceIndex: 1 },
    { t: 'INSERT', h: '4F599', l: 'BASE', b: 'CT01', p: [18000, 30000], cadSourceIndex: 1 },
    { t: 'INSERT', h: '4F59A', l: 'BASE', b: 'CT01', p: [26000, 30000], cadSourceIndex: 1 }
  ];

  const foundationMatching = {
    rows: [
      { kind: 'pile', status: 'matched', cadXYMm: [15000, 15000], registeredXYMm: [15000, 60475] },
      { kind: 'pile', status: 'cad_only', handle: '175727', diameterMm: 750, cadXYMm: [10375, 10000], registeredXYMm: [10375, 55475], sourceIndex: 1 },
      { kind: 'pile', status: 'cad_only', handle: '175724', diameterMm: 700, cadXYMm: [11850, 10000], registeredXYMm: [11850, 55475], sourceIndex: 1 },
      { kind: 'pile', status: 'cad_only', handle: '175720', diameterMm: 700, cadXYMm: [10850, 12000], registeredXYMm: [10850, 57475], sourceIndex: 1 },
      { kind: 'pile', status: 'cad_only', handle: '4F598', sourceBlock: 'CT01', diameterMm: 700, cadXYMm: [10000, 30000], registeredXYMm: [10000, 75475], sourceIndex: 1 },
      { kind: 'cap', status: 'cad_only', handle: '4F598', sourceBlock: 'CT01', shapeStatus: 'rectangle', cadXYMm: [10000, 30000], registeredXYMm: [10000, 75475], sourceIndex: 1 },
      { kind: 'pile', status: 'cad_only', handle: '4F599', sourceBlock: 'CT01', diameterMm: 700, cadXYMm: [18000, 30000], registeredXYMm: [18000, 75475], sourceIndex: 1 },
      { kind: 'cap', status: 'cad_only', handle: '4F599', sourceBlock: 'CT01', shapeStatus: 'rectangle', cadXYMm: [18000, 30000], registeredXYMm: [18000, 75475], sourceIndex: 1 },
      { kind: 'pile', status: 'cad_only', handle: '4F59A', sourceBlock: 'CT01', diameterMm: 700, cadXYMm: [26000, 30000], registeredXYMm: [26000, 75475], sourceIndex: 1 },
      { kind: 'cap', status: 'cad_only', handle: '4F59A', sourceBlock: 'CT01', shapeStatus: 'rectangle', cadXYMm: [26000, 30000], registeredXYMm: [26000, 75475], sourceIndex: 1 }
    ]
  };

  const ev = buildCadDrawingEvidence({ structRecords, foundationMatching });
  assert.equal(ev.hasFindings, true);
  assert.equal(ev.foundation.cadOnlyCount, 9);
  assert.equal(ev.foundation.openCapOutlines.length, 1);
  const open = ev.foundation.openCapOutlines[0];
  assert.equal(open.handle, '175732');
  assert.equal(open.endpointGapMm, 1412.51);
  assert.equal(open.nearestLabel.handle, '175721');
  assert.equal(open.nearestLabel.text, 'CT3');
  assert.deepEqual(open.diametersMm, [700, 700, 750]);
  assert.ok(open.enclosedPiles.every(p => p.isDoubleSemicircle && p.rawMeasuredDiameterMm === p.diameterMm));

  assert.equal(ev.foundation.axisAlignedGroups.length, 1);
  const grp = ev.foundation.axisAlignedGroups[0];
  assert.equal(grp.distinctHandleCount, 3);
  assert.equal(grp.pileCount, 3);
  assert.equal(grp.capCount, 3);
  assert.equal(grp.registeredCoordMm, 75475);
  assert.equal(grp.sharedAxis.handle, '4D658B');
  assert.equal(grp.nearestInnerAxis.handle, '457C3');
  assert.equal(grp.nearestInnerAxis.spacingMm, 3475);
  assert.equal(grp.boundaryAnnotations[0].handle, '225176');
  assert.equal(grp.boundaryAnnotations[0].text, '接C栋');
  assert.equal(ev.foundation.unclassifiedCadOnly.length, 0);

  // Verify Markdown & Excel integration via analyzeCadModelReview
  const review = analyzeCadModelReview({
    modelBoq: { details: [] },
    structRecords,
    structuralTakeoff: {
      foundationTakeoff: {
        piles: [], caps: [], pileCountsByDiameter: {}, unresolvedCapBlocks: [],
        outsidePlan: { piles: [], caps: [] }
      }
    }
  });
  assert.equal(review.drawingEvidence.hasFindings, false);
  const reviewWithEv = { ...review, drawingEvidence: ev };
  const xlsx = unzipSync(buildCadModelReviewXlsxBuffer(reviewWithEv));
  assert.match(strFromU8(xlsx['xl/workbook.xml']), /原图句柄核对/);
  const sheetXml = Object.entries(xlsx).find(([k, v]) => k.startsWith('xl/worksheets/') && strFromU8(v).includes('175732'));
  assert.ok(sheetXml);
  assert.match(strFromU8(sheetXml[1]), /接C栋/);
});

test('sharded preflight adapts window limit on row limit, deduplicates XREFs, verifies every volume, and rejects tampered/incomplete shards', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cad-sharded-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dwgPath = path.join(root, 'arch-plan.dwg');
  const dwgBytes = Buffer.from('AC1032-fake-arch-plan-payload-for-sharded-test');
  await fs.writeFile(dwgPath, dwgBytes);
  const sourceSha = sha(dwgBytes);
  const exeSha = '1'.repeat(64);
  const lispSha = '2'.repeat(64);
  const workRoot = path.join(root, 'work');
  const outRoot = path.join(workRoot, 'cad-preflight-sharded-test');
  await fs.mkdir(outRoot, { recursive: true });

  // Simulate 6 ModelSpace entities across adaptive windows where limit > 2 hits 150k row limit
  const handles = ['10A', '10B', '10C', '10D', '10E', '10F'];
  const xrefRow = { t: 'XREF', blockName: 'BG', flags: 36, xrefPath: 'bg.dwg', resolutionStatus: 'resolved' };
  const entityRows = handles.map((h, i) => ({
    t: 'LINE', h, l: 'WALL', p1: [i * 1000, 0], p2: [i * 1000 + 800, 0]
  }));
  let seq = 0;

  let unreadableAt = -1;
  const mockRunner = async ({ outputDirectory, modelWindowLimit, resumeManifestPath }) => {
    seq++;
    const runDir = path.join(outputDirectory, `cad-preflight-${seq.toString(16).padStart(32, '0')}`);
    await fs.mkdir(runDir, { recursive: true });
    let start = 0;
    let prevHandle = '';
    if (resumeManifestPath) {
      const prior = JSON.parse(await fs.readFile(resumeManifestPath, 'utf8'));
      start = prior.modelWindow.endExclusive;
      prevHandle = prior.modelWindow.lastHandle;
    }

    // Primary full run (no modelWindowLimit) or windowLimit > 2 simulates hitting 150,000-row cap
    if (!modelWindowLimit || modelWindowLimit > 2) {
      const logText = 'CAD_PREFLIGHT_ERROR: geometry-row-limit-use-model-windows\r\n';
      const logPath = path.join(runDir, 'console.decoded.log');
      await fs.writeFile(logPath, logText, 'utf8');
      const mf = {
        schemaVersion: 1, status: 'failed-unaccepted', consoleExitCode: 0,
        sourceSha256Before: sourceSha, sourceSha256After: sourceSha, copySha256After: sourceSha,
        executableSha256: exeSha, lispSha256: lispSha,
        failure: 'CAD preflight log validation failed; inspect complete raw logs.',
        artifacts: { 'console.decoded.log': { bytes: Buffer.byteLength(logText), sha256: sha(logText) } }
      };
      const mfPath = path.join(runDir, 'manifest.json');
      await fs.writeFile(mfPath, JSON.stringify(mf, null, 2), 'utf8');
      throw Object.assign(new Error('CAD preflight extraction failed (exit 1)'), {
        code: 'cad_preflight_extraction_failed', details: { manifestPath: mfPath }
      });
    }

    const endExclusive = Math.min(handles.length, start + modelWindowLimit);
    const missing = Number(endExclusive-1===unreadableAt);
    const lastHandle = missing ? '' : handles[endExclusive - 1];
    const rows = [xrefRow, ...entityRows.slice(start, endExclusive-missing)];
    const geomText = rows.map(r => JSON.stringify(r)).join('\n') + '\n';
    const geomPath = path.join(runDir, 'geometry.jsonl');
    await fs.writeFile(geomPath, geomText, 'utf8');

    const pf = {
      schemaVersion: 1, status: 'cad-preflight-readonly', readOnlyRequested: true, saveRequested: false,
      dbmodBefore: 0, dbmodAfter: 0, insunits: 4, lunits: 2, measurement: 1,
      extMin: [0, 0, 0], extMax: [6000, 1000, 0], layouts: ['Model'],
      layers: [{ name: 'WALL', flags: 0, color: 7, frozen: false, locked: false, off: false }],
      layerCount: 1, layersTruncated: false, xrefs: [xrefRow],
      modelWindow: { start, endExclusive, selectedTotal: handles.length, previousHandle: prevHandle, lastHandle },
      modelSpaceEntityCount: endExclusive - start, paperSpaceEntityCount: 0, proxyEntityCount: missing,
      geometryJsonlCount: rows.length,
      geometrySummary: { line: endExclusive - start, polyline: 0, circle: 0, arc: 0, text: 0, dimension: 0, insert: 0, proxy: 0, other: 0 },
      countsByType: { LINE: endExclusive - start-missing, UNREADABLE_ENTITY:missing }, countsByLayer: { WALL: endExclusive - start-missing },
      paperSpaceCountsByType: {}, textsTruncated: false, texts: [], dimensionsTruncated: false, dimensions: [],
      blocksTruncated: false, blocks: [], paperSpaceTextsTruncated: false, paperSpaceTexts: []
    };
    const pfText = JSON.stringify(pf);
    const pfPath = path.join(runDir, 'preflight.json');
    await fs.writeFile(pfPath, pfText, 'utf8');

    const mf = {
      schemaVersion: 1, status: 'cad-preflight-window-review-logs',
      coverage: 'model-selection-window-only', fullGeometryCertified: false,
      selectionEndReached: endExclusive === handles.length,
      consoleExitCode: 0, timedOut: false, stallDetected: false, skipGeometryJsonl: false,
      sourceSha256Before: sourceSha, sourceSha256After: sourceSha, copySha256After: sourceSha,
      executableSha256: exeSha, lispSha256: lispSha, dwgSignature: 'AC1032',
      modelWindow: pf.modelWindow, preflightPath: pfPath, geometryPath: geomPath,
      artifacts: {
        'preflight.json': { bytes: Buffer.byteLength(pfText), sha256: sha(pfText) },
        'geometry.jsonl': { bytes: Buffer.byteLength(geomText), sha256: sha(geomText) }
      }
    };
    const mfPath = path.join(runDir, 'manifest.json');
    await fs.writeFile(mfPath, JSON.stringify(mf, null, 2), 'utf8');
    return { manifestPath: mfPath };
  };

  resetCadPreflightCircuitBreaker(`cad-preflight:${dwgPath.toLowerCase()}`);
  const preflight = await runCadPreflight(
    { filePath: dwgPath, consolePath: 'C:\\fake\\accoreconsole.exe', outputDirectory: outRoot },
    undefined,
    { runPreflightScript: mockRunner }
  );
  assert.equal(preflight.sourceEvidence.sharded, true);
  assert.equal(preflight.sourceEvidence.partCount, 3);
  assert.equal(preflight.sourceEvidence.totalGeometryRows, 9); // 3 parts * (1 xref + 2 lines)
  assert.equal(preflight.drawingStats.modelSpaceEntityCount, 6);
  assert.equal(preflight.stallRecovery.recoveryOutcome, 'recovered_sharded_full');

  // Verify readCadShardedGeometry deduplicates repeated XREF rows across parts while checking raw line counts
  const verified = await readCadShardedGeometry(preflight.sourceEvidence.manifestPath, { allowLocalFs: true });
  assert.equal(verified.partCount, 3);
  assert.equal(verified.totalGeometryRows, 9);
  assert.equal(verified.deduplicatedXrefRows, 2);
  assert.equal(verified.records.length, 7); // 1 unique XREF + 6 LINEs
  assert.equal(cadPreflightIssue(verified.manifest), null);

  // Verify cad-model-review cache discovery hits the verified sharded bundle
  const hit = await findCachedCadGeometryBySha256({ dwgPath, workRoot });
  assert.ok(hit);
  assert.equal(hit.sharded, true);
  assert.equal(hit.partCount, 3);
  const loaded = await loadCadTakeoffFromPaths({ cadFiles: [dwgPath], workRoot, allowLocalFs: true });
  assert.equal(loaded.skippedFiles.length, 0);
  assert.equal(loaded.sources.length, 1);
  assert.equal(loaded.sources[0].origin, 'preflight_sharded_cache');
  assert.equal(loaded.sources[0].partCount, 3);
  assert.equal(loaded.sources[0].recordCount, 7);

  const combined=path.join(root,'combined.jsonl');
  await fs.writeFile(combined,verified.records.map(row=>JSON.stringify(row)).join('\r\n')+'\r\n');
  const mixed=await loadCadTakeoffFromPaths({cadFiles:[combined,preflight.sourceEvidence.manifestPath,dwgPath],workRoot,allowLocalFs:true});
  assert.equal(mixed.skippedFiles.length,0);
  assert.equal(mixed.sources.length,1);
  assert.equal(mixed.duplicateFiles.length,2);
  const mergedPath=path.join(path.dirname(preflight.sourceEvidence.manifestPath),'preflight.json');
  const saved=await fs.readFile(mergedPath);
  await fs.writeFile(mergedPath,'{}');
  await assert.rejects(readCadGeometrySource(preflight.sourceEvidence.manifestPath,{allowLocalFs:true}),{code:'cad_geometry_incomplete'});
  await fs.writeFile(mergedPath,saved);

  // Verify tampering a single line in part 1 fails verification and cache lookup rejects it!
  const part1Geom = path.join(path.dirname(preflight.sourceEvidence.manifestPath), verified.manifest.parts[1].runDir, 'geometry.jsonl');
  await fs.appendFile(part1Geom, '{"t":"LINE","h":"FF","l":"WALL","p1":[0,0],"p2":[1,0]}\n');
  await assert.rejects(
    readCadShardedGeometry(preflight.sourceEvidence.manifestPath, { allowLocalFs: true }),
    { code: 'cad_geometry_incomplete' }
  );
  assert.equal(await findCachedCadGeometryBySha256({ dwgPath, workRoot }), null);

  await t.test('a blank terminal handle yields only verified counts, never geometry or a cache hit', async()=>{
    const run=()=>runShardedCadPreflight({sourcePath:dwgPath,consolePath:'fake.exe',outputDirectory:outRoot,initialWindowLimit:2,runner:mockRunner});
    unreadableAt=handles.length-1;
    const failure=await run().then(()=>assert.fail('Unexpected full certification.'),e=>e);
    assert.equal(failure.code,'cad_sharded_review_only');
    const {manifestPath,review}=failure.details;
    const opts={allowLocalFs:true};
    const m=JSON.parse(await fs.readFile(manifestPath,'utf8'));
    assert.equal(m.fullGeometryCertified,false);
    assert.equal(cadPreflightIssue(m),'cad_preflight_incomplete');
    assert.deepEqual([review.unreadable,review.selectedTotal,review.partCount,review.reviewOnly],[1,6,3,true]);
    assert(!review.records && !review.preflightData && !review.manifest);
    await assert.rejects(readCadGeometrySource(manifestPath,opts),{code:'cad_geometry_incomplete'});
    assert.equal(await findCachedCadGeometryBySha256({dwgPath,workRoot}),null);
    // Retain summary access to earlier failed bundles without trusting their completion flag.
    const legacy={...m,status:'cad-preflight-sharded-complete-review-logs',coverage:'model-selection-sharded-complete',fullGeometryCertified:true};
    await fs.writeFile(manifestPath,JSON.stringify(legacy));
    assert.equal(cadPreflightIssue(legacy),'cad_preflight_incomplete');
    assert.deepEqual(await reviewCadUnreadableTail(manifestPath,opts),review);
    await assert.rejects(readCadGeometrySource(manifestPath,opts),{code:'cad_geometry_incomplete'});
    const terminal=path.join(path.dirname(manifestPath),m.parts.at(-1).runDir,'geometry.jsonl');
    await fs.appendFile(terminal,'{}\n');
    await assert.rejects(reviewCadUnreadableTail(manifestPath,opts),{code:'cad_geometry_incomplete'});
    unreadableAt=1;
    await assert.rejects(run(),{code:'cad_sharded_preflight_continuity_error'});
    unreadableAt=-1;
  });

  // Verify runShardedCadPreflight rejects incomplete coverage directly if a part drops out
  const partialBundle = path.join(root, 'partial-bundle');
  await fs.mkdir(partialBundle, { recursive: true });
  const badManifest = { ...verified.manifest, partCount: 2, parts: verified.manifest.parts.slice(0, 2) };
  const badMfPath = path.join(partialBundle, 'manifest.json');
  await fs.writeFile(badMfPath, JSON.stringify(badManifest), 'utf8');
  await assert.rejects(readCadShardedGeometry(badMfPath, { allowLocalFs: true }), { code: 'cad_geometry_incomplete' });
});

test('cad-spatial-query and cad-semantic-extractor natively consume verified sharded preflight bundles', async t => {
  const repoExports = path.resolve(import.meta.dirname, '../../exports');
  const root = await fs.mkdtemp(path.join(repoExports, 'cad-sharded-spatial-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dwgPath = path.join(root, 'plan.dwg');
  await fs.writeFile(dwgPath, 'AC1032-sharded-spatial-test');
  const sourceSha = sha(await fs.readFile(dwgPath));
  const exeSha = 'a'.repeat(64);
  const lispSha = 'b'.repeat(64);

  const partRecords = [
    [
      { t: 'LINE', h: '11', l: 'WALL', p1: [0, 0], p2: [4000, 0] },
      { t: 'TEXT', h: '12', l: 'ROOM', v: '会议室', p: [1000, 1000], ht: 300 }
    ],
    [
      { t: 'LINE', h: '21', l: 'WALL', p1: [4000, 0], p2: [8000, 0] },
      { t: 'TEXT', h: '22', l: 'ROOM', v: '办公室', p: [5000, 1000], ht: 300 }
    ]
  ];
  let idx = 0;
  const runner = async ({ outputDirectory, resumeManifestPath }) => {
    const i = idx++;
    const dir = path.join(outputDirectory, `cad-preflight-${(i + 1).toString(16).padStart(32, '0')}`);
    await fs.mkdir(dir, { recursive: true });
    const prev = resumeManifestPath ? JSON.parse(await fs.readFile(resumeManifestPath, 'utf8')).modelWindow.lastHandle : '';
    const rows = partRecords[i];
    const geomText = rows.map(r => JSON.stringify(r)).join('\n') + '\n';
    const pf = {
      schemaVersion: 1, status: 'cad-preflight-readonly', readOnlyRequested: true, saveRequested: false,
      dbmodBefore: 0, dbmodAfter: 0, insunits: 4, lunits: 2, measurement: 1,
      extMin: [0, 0, 0], extMax: [8000, 2000, 0], layouts: ['Model'], layers: [], layerCount: 0, layersTruncated: false, xrefs: [],
      modelWindow: { start: i * 2, endExclusive: (i + 1) * 2, selectedTotal: 4, previousHandle: prev, lastHandle: rows.at(-1).h },
      modelSpaceEntityCount: 2, paperSpaceEntityCount: 0, proxyEntityCount: 0, geometryJsonlCount: 2,
      geometrySummary: { line: 1, polyline: 0, circle: 0, arc: 0, text: 1, dimension: 0, insert: 0, proxy: 0, other: 0 },
      countsByType: { LINE: 1, TEXT: 1 }, countsByLayer: { WALL: 1, ROOM: 1 }, paperSpaceCountsByType: {},
      textsTruncated: false, texts: [], dimensionsTruncated: false, dimensions: [], blocksTruncated: false, blocks: [],
      paperSpaceTextsTruncated: false, paperSpaceTexts: []
    };
    const pfText = JSON.stringify(pf);
    const pfPath = path.join(dir, 'preflight.json');
    const gmPath = path.join(dir, 'geometry.jsonl');
    await fs.writeFile(pfPath, pfText, 'utf8');
    await fs.writeFile(gmPath, geomText, 'utf8');
    const mf = {
      schemaVersion: 1, status: 'cad-preflight-window-review-logs',
      coverage: 'model-selection-window-only', fullGeometryCertified: false,
      selectionEndReached: i === 1, consoleExitCode: 0, timedOut: false, stallDetected: false, skipGeometryJsonl: false,
      sourceSha256Before: sourceSha, sourceSha256After: sourceSha, copySha256After: sourceSha,
      executableSha256: exeSha, lispSha256: lispSha, dwgSignature: 'AC1032',
      modelWindow: pf.modelWindow, preflightPath: pfPath, geometryPath: gmPath,
      artifacts: {
        'preflight.json': { bytes: Buffer.byteLength(pfText), sha256: sha(pfText) },
        'geometry.jsonl': { bytes: Buffer.byteLength(geomText), sha256: sha(geomText) }
      }
    };
    const mfPath = path.join(dir, 'manifest.json');
    await fs.writeFile(mfPath, JSON.stringify(mf), 'utf8');
    return { manifestPath: mfPath };
  };

  const sharded = await runShardedCadPreflight({
    sourcePath: dwgPath, consolePath: 'C:\\fake\\accoreconsole.exe', outputDirectory: root,
    initialWindowLimit: 2, runner
  });

  // 1. Unified source reader
  const unified = await readCadGeometrySource(sharded.manifestPath);
  assert.equal(unified.records.length, 4);
  assert.equal(unified.partCount, 2);

  // 2. Spatial profile, paginated query, and text clustering on sharded manifest.json
  const profile = await buildDrawingProfile({ geometryJsonlPath: sharded.manifestPath });
  assert.equal(profile.totalEntities, 4);
  assert.equal(profile.snapshotDigest.sharded, true);
  assert.equal(profile.snapshotDigest.partCount, 2);

  const page1 = await queryCadSpatial({ geometryJsonlPath: sharded.manifestPath, types: ['LINE'], limit: 1 });
  assert.equal(page1.totalMatched, 2);
  assert.equal(page1.returnedCount, 1);
  assert.ok(page1.nextCursor);
  const page2 = await queryCadSpatial({ geometryJsonlPath: sharded.manifestPath, types: ['LINE'], limit: 1, cursor: page1.nextCursor });
  assert.equal(page2.returnedCount, 1);
  assert.equal(page2.truncated, false);
  assert.deepEqual([page1.items[0].h, page2.items[0].h], ['11', '21']);

  const clustered = await clusterCadText({ geometryJsonlPath: sharded.manifestPath });
  assert.equal(clustered.totalTexts, 2);
  assert.equal(clustered.totalClusters, 2);

  // 3. Semantic extractor on sharded manifest.json
  const sem = await extractCadSemantics({ geometryJsonlPath: sharded.manifestPath });
  assert.equal(sem.totalRecordsScanned, 4);
  assert.equal(sem.sources[0].sharded, true);
  assert.equal(sem.sources[0].partCount, 2);
});

test('extractCadSemantics separates vertically stacked schedules, handles dash zero-cells, and recovers headerless continuation columns', async () => {
  const txt = (h, v, x, y) => ({ t: 'TEXT', h, l: 'TEXT', v, p: [x, y], ht: 150 });
  const primitives = [
    // Upper table: 门表 at x=0, y=20000
    txt('T1', '门表', 4000, 20600),
    txt('H1A', '设计编号', 0, 20000),
    txt('H1B', '洞口尺寸', 1100, 20000),
    txt('H1C', '1F', 2500, 20000),
    txt('H1D', '2F', 3000, 20000),
    txt('H1E', '总计', 3600, 20000),
    txt('R1A', 'M1124', -50, 19500),
    txt('R1B', '1100X2400', 1100, 19500),
    txt('R1C', '3', 2500, 19500),
    txt('R1D', '-', 3000, 19500),
    txt('R1E', '3', 3600, 19500),

    // Lower table directly below at same x=0, y=10000: 窗表 (must NOT bleed into 门表!)
    txt('T2', '窗表', 4000, 10600),
    txt('H2A', '设计编号', 0, 10000),
    txt('H2B', '洞口尺寸', 1100, 10000),
    txt('H2C', '1F', 2500, 10000),
    txt('H2D', '2F', 3000, 10000),
    txt('H2E', '总计', 3600, 10000),
    txt('R2A', 'C1222-1', -50, 9500),
    txt('R2B', '1200X2200', 1100, 9500),
    txt('R2C', '-', 2500, 9500),
    txt('R2D', '4', 3000, 9500),
    txt('R2E', '4', 3600, 9500),

    // Headerless right continuation column at x=18000, y=19500..18800 (matching exact column offsets)
    txt('C1A', 'C2431-1', 17950, 19500),
    txt('C1B', '2400X3100', 19100, 19500),
    txt('C1C', '5', 20500, 19500),
    txt('C1D', '5', 21000, 19500),
    txt('C1E', '10', 21600, 19500),

    txt('C2A', 'LBY2427-1', 17950, 19150),
    txt('C2B', '2400X2700', 19100, 19150),
    txt('C2C', '-', 20500, 19150),
    txt('C2D', '2', 21000, 19150),
    txt('C2E', '2', 21600, 19150),

    // Real designer typo row (1 + 2 = 3 != 4) must remain flagged as ambiguous!
    txt('C3A', 'C1227-2', 17950, 18800),
    txt('C3B', '1200X2700', 19100, 18800),
    txt('C3C', '1', 20500, 18800),
    txt('C3D', '2', 21000, 18800),
    txt('C3E', '4', 21600, 18800)
  ];

  const sem = await extractCadSemantics({ primitives });
  assert.deepEqual(
    sem.openings.scheduleTables.map(x => [x.title, x.typeCount, x.totalQuantity]),
    [['门表', 1, 3], ['窗表', 1, 4], ['窗表（续）', 3, 16]]
  );
  const openingItems = sem.expectedScopeLedger.items.filter(i => i.kind === 'opening');
  assert.equal(openingItems.length, 5);
  assert.equal(openingItems.find(i => i.openingCode === 'M1124').status, 'confirmed');
  assert.equal(openingItems.find(i => i.openingCode === 'C1222-1').status, 'confirmed');
  assert.equal(openingItems.find(i => i.openingCode === 'C2431-1').status, 'confirmed');
  assert.equal(openingItems.find(i => i.openingCode === 'LBY2427-1').status, 'confirmed');
  assert.equal(openingItems.find(i => i.openingCode === 'C1227-2').status, 'ambiguous');
});

test('buildCadDrawingEvidence triages matched conflict beams into candidate-matched vs outside-candidates', () => {
  const structRecords = [
    { t: 'LINE', h: 'AA1', l: 'BEAM', p1: [0, 0], p2: [5000, 0], cadSourceIndex: 1 },
    { t: 'LINE', h: 'AA2', l: 'BEAM', p1: [0, 250], p2: [5000, 250], cadSourceIndex: 1 }
  ];
  const elementMatching = {
    beams: {
      sectionMismatches: [],
      inferredMismatches: [],
      matchedPairs: [
        {
          elementId: 1001, floorKey: '2F', sectionStatus: 'conflict', revitSection: '250×600',
          sectionCandidates: [{ widthMm: 250, depthMm: 600, handle: 'C1' }, { widthMm: 250, depthMm: 700, handle: 'C2' }]
        },
        {
          elementId: 1002, floorKey: '2F', sectionStatus: 'conflict', revitSection: '250×800', revitType: 'KL_250x800',
          edgeHandles: ['AA1', 'AA2'],
          sectionCandidates: [{ widthMm: 250, depthMm: 600, handle: 'C1' }, { widthMm: 250, depthMm: 700, handle: 'C2' }]
        }
      ]
    }
  };
  const ev = buildCadDrawingEvidence({ structRecords, elementMatching });
  assert.equal(ev.hasFindings, true);
  assert.equal(ev.beamConflicts.totalMatched, 2);
  assert.equal(ev.beamConflicts.matchesCandidateCount, 1);
  assert.equal(ev.beamConflicts.outsideCandidatesCount, 1);
  assert.equal(ev.beamConflicts.outsideCandidates[0].elementId, 1002);
  assert.equal(ev.beamConflicts.outsideCandidates[0].drawnWidthMm, 250);
  assert.equal(ev.beamConflicts.outsideCandidates[0].drawnSpanMm, 5000);
});

test('scopeFloorKey handles parenthetical elevations, candidateCodes matches underscore typeNames, and identical exploded geometry does not poison scopeDigest', async () => {
  assert.equal(scopeFloorKey('1F (0.000)'), '1F');
  assert.equal(scopeFloorKey('B1 (-4.500)'), 'B1');
  assert.equal(scopeFloorKey('RF (34.200)'), 'RF');

  // Identical exploded roof polylines must not emit duplicate_scope_id
  const dupRoof = { t: 'LWPOLYLINE', h: 'R1', l: '屋面', c: true, pts: [[0, 0], [5000, 0], [5000, 5000], [0, 5000]] };
  const ledger = buildExpectedScopeLedger({
    primitives: [dupRoof, { ...dupRoof }],
    scheduleRows: [{
      src: 's1', code: 'M1124', handle: 'H1', coordinates: { xMm: 0, yMm: 0 },
      quantity: 2, quantityHandle: 'Q1', quantityCoordinates: { xMm: 100, yMm: 0 },
      floorQuantities: [
        { floorKey: '1F', columnHandle: 'C1', columnCoordinates: { xMm: 50, yMm: 100 }, quantity: 2, quantityHandle: 'F1', quantityCoordinates: { xMm: 50, yMm: 0 } }
      ]
    }, {
      src: 's1', code: 'C7231', handle: 'H2', coordinates: { xMm: 0, yMm: -350 },
      quantity: 1, quantityHandle: 'Q2', quantityCoordinates: { xMm: 100, yMm: -350 },
      floorQuantities: [
        { floorKey: '1F', columnHandle: 'C1', columnCoordinates: { xMm: 50, yMm: 100 }, quantity: 1, quantityHandle: 'F2', quantityCoordinates: { xMm: 50, yMm: -350 } }
      ]
    }]
  });
  const roofIds = ledger.items.filter(i => i.kind === 'roof').map(i => i.scopeId);
  assert.equal(roofIds.length, 1);

  const boq = {
    detailsTruncated: false,
    totals: { elementCount: 3 },
    levels: [{ id: 10, name: '1F (0.000)', elevationMm: 0 }],
    details: [
      { elementId: 1, category: 'OST_Doors', levelId: 10, level: '1F (0.000)', typeName: 'M_1124 (1100x2400mm)' },
      { elementId: 2, category: 'OST_Doors', levelId: 10, level: '1F (0.000)', typeName: 'M_1124 (1100x2400mm)' },
      // Contradictory typeMark (C1521 vs typeName C_7231) must stay flagged as ambiguous_native_type_match!
      { elementId: 3, category: 'OST_Windows', levelId: 10, level: '1F (0.000)', typeName: 'C_7231 (7200x3100mm)', typeMark: 'C1521' }
    ]
  };
  const cmp = buildBoqScopeComparison(boq, ledger);
  assert.deepEqual(cmp.evidenceIssues, []);
  const mRow = cmp.rows.find(r => r.openingCode === 'M1124');
  assert.equal(mRow.status, 'match');
  assert.equal(mRow.actualCount, 2);
  const cRow = cmp.rows.find(r => r.openingCode === 'C7231');
  assert.equal(cRow.status, 'unknown');
  assert.equal(cRow.reason, 'ambiguous_native_type_match');
});
