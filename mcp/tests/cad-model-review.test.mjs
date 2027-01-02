import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import {
  collectFullModelBoq,
  classifyModelElement,
  normalizeReviewFloorKey,
  summarizeModelConcrete,
  extractCadConcreteExpectations,
  compareLevels,
  analyzeCadModelReview,
  buildCadModelReviewXlsxBuffer,
  findCachedCadGeometryBySha256,
  loadCadTakeoffFromPaths,
  runCadModelReview
} from '../cad-model-review.mjs';
import {
  parseStructuralDesignNotes,
  extractStandaloneAxisGrid,
  extractRcWallsFromLayer,
  reviewFrameEnclosure,
  estimateStructuralConcreteFromCad
} from '../cad-concrete-takeoff.mjs';

test('normalizeReviewFloorKey handles Chinese, Revit default, and suspicious levels', () => {
  assert.equal(normalizeReviewFloorKey('B1 (-5.400)'), 'B1');
  assert.equal(normalizeReviewFloorKey('标高 1'), '1F');
  assert.equal(normalizeReviewFloorKey('首层'), '1F');
  assert.equal(normalizeReviewFloorKey('2F (5.100)'), '2F');
  assert.equal(normalizeReviewFloorKey('RF (34.200)'), 'RF');
  assert.equal(normalizeReviewFloorKey('机房顶 (39.050)'), 'MRF');
  assert.equal(normalizeReviewFloorKey('室外地坪 (-0.600)'), 'SITE');
  assert.equal(normalizeReviewFloorKey('标高 2'), 'UNMAPPED:标高 2');
  assert.equal(normalizeReviewFloorKey('地下一层 (-4.500)'), 'B1');
  assert.equal(normalizeReviewFloorKey('负二层'), 'B2');
  assert.equal(normalizeReviewFloorKey('-2F (-8.000)'), 'B2');
  assert.equal(normalizeReviewFloorKey('十一层结构'), '11F');
  assert.equal(normalizeReviewFloorKey('第二十三层'), '23F');
  assert.equal(normalizeReviewFloorKey('二十层 (60.100)'), '20F');
  assert.equal(normalizeReviewFloorKey('屋面机房'), 'MRF');
  assert.equal(normalizeReviewFloorKey('夹层 (4.500)'), 'M1');
  assert.equal(normalizeReviewFloorKey('M1'), 'M1');
});

test('classifyModelElement separates RC walls, excludes masonry, rejects steel misuse, and prefers native material takeoff', () => {
  const rcWall = classifyModelElement({ category: 'OST_Walls', typeName: '剪力墙 300mm', material: '现浇钢筋混凝土 C35', volumeM3: 12 });
  assert.equal(rcWall.bucket, 'rc_wall');
  assert.equal(rcWall.inConcreteScope, true);
  assert.equal(rcWall.concreteGrade, 'C35');

  const aacWall = classifyModelElement({ category: 'OST_Walls', typeName: '内墙 200mm', material: '200厚蒸压加气混凝土砌块', volumeM3: 18 });
  assert.equal(aacWall.bucket, 'masonry_wall');
  assert.equal(aacWall.inConcreteScope, false);

  const steelCol = classifyModelElement({ category: 'OST_StructuralColumns', familyName: 'UC-普通柱-柱', typeName: 'H400x400', material: '钢', volumeM3: 2 });
  assert.equal(steelCol.isSteelFamily, true);
  assert.equal(steelCol.inConcreteScope, false);

  const rcCol = classifyModelElement({ category: 'OST_StructuralColumns', familyName: '混凝土-矩形-柱', typeName: '600x600', material: '现浇钢筋混凝土 C50', volumeM3: 5 });
  assert.equal(rcCol.isSteelFamily, false);
  assert.equal(rcCol.inConcreteScope, true);

  // Legacy BOQ without material breakdown -> masked caveat
  const maskedSlab = classifyModelElement({ category: 'OST_Floors', familyName: '楼板', typeName: '现浇楼板 150mm', material: '防潮', volumeM3: 25 });
  assert.equal(maskedSlab.caveat, 'finish_layer_masks_concrete');

  // Upgraded C# BOQ with native GetMaterialVolume breakdown -> exact structural concrete volume, zero mask caveat!
  const takeoffSlab = classifyModelElement({
    category: 'OST_Floors', familyName: '楼板', typeName: '现浇楼板 150mm', material: '防潮',
    volumeM3: 25, concreteVolumeM3: 18.5, materialBreakdownSource: 'native_material_takeoff',
    materialVolumes: [{ name: '防潮', volumeM3: 6.5, isConcrete: false }, { name: '现浇钢筋混凝土 C35', volumeM3: 18.5, isConcrete: true }]
  });
  assert.equal(takeoffSlab.volumeM3, 18.5);
  assert.equal(takeoffSlab.caveat, null);
  assert.equal(takeoffSlab.concreteGrade, 'C35');

  const zeroStair = classifyModelElement({ category: 'OST_Stairs', familyName: '现场浇注楼梯', typeName: '整体浇筑楼梯', material: '现浇钢筋混凝土 C35', volumeM3: 0 });
  assert.equal(zeroStair.caveat, 'zero_volume_in_revit');

  const fallbackStair = classifyModelElement({
    category: 'OST_Stairs', familyName: '现场浇注楼梯', typeName: '整体浇筑楼梯',
    material: '现浇钢筋混凝土 C35', volumeM3: 4.2, volumeSource: 'solid_geometry_fallback'
  });
  assert.equal(fallbackStair.caveat, null);
  assert.equal(fallbackStair.volumeM3, 4.2);
});

test('parseStructuralDesignNotes and extractStandaloneAxisGrid work on PKPM/YJK notes and lines', () => {
  const recs = [
    { t: 'MTEXT', l: 'TEXT', v: '设计说明：梁板混凝土强度等级均为C35；未注明板厚均为130mm，未注明方形框架柱截面均为700×700，未注明次梁截面均为200×400。' },
    { t: 'LINE', l: 'AXIS', p1: [0, 0], p2: [0, 20000] },
    { t: 'LINE', l: 'AXIS', p1: [8000, 0], p2: [8000, 20000] },
    { t: 'LINE', l: 'AXIS', p1: [0, 0], p2: [16000, 0] },
    { t: 'LINE', l: 'AXIS', p1: [0, 9000], p2: [16000, 9000] }
  ];
  const notes = parseStructuralDesignNotes(recs);
  assert.equal(notes.defaultSlabThicknessMm, 130);
  assert.deepEqual(notes.defaultSquareColumnMm, { widthMm: 700, depthMm: 700 });
  assert.deepEqual(notes.defaultSecondaryBeamMm, { widthMm: 200, depthMm: 400 });
  assert.equal(notes.defaultConcreteGrades.beam, 'C35');
  const grid = extractStandaloneAxisGrid(recs);
  assert.equal(grid.hasGrid, true);
  assert.equal(grid.verticalCount, 2);
  assert.equal(grid.horizontalCount, 2);
});

test('summarizeModelConcrete aggregates by category, grade, and excludes masonry walls accurately', () => {
  const boq = {
    detailsTruncated: false,
    details: [
      { elementId: 1, category: 'OST_StructuralFoundation', level: 'B1 (-5.400)', familyName: 'P3_Pile_D700', typeName: 'Default', material: '现浇钢筋混凝土 C35', volumeM3: 20 },
      { elementId: 2, category: 'OST_StructuralFoundation', level: 'B1 (-5.400)', familyName: 'P3_Cap_CT02', typeName: 'Default', material: '现浇钢筋混凝土 C35', volumeM3: 10 },
      { elementId: 3, category: 'OST_StructuralColumns', level: '标高 1', familyName: '混凝土-矩形-柱', typeName: '600x600', material: '现浇钢筋混凝土 C50', volumeM3: 5 },
      { elementId: 4, category: 'OST_StructuralFraming', level: '2F (5.100)', familyName: '混凝土-矩形梁', typeName: 'KL_300x600', material: '现浇钢筋混凝土 C35', volumeM3: 4 },
      { elementId: 5, category: 'OST_Floors', level: '2F (5.100)', familyName: '楼板', typeName: '混凝土板 120mm', material: '防潮', volumeM3: 30 },
      { elementId: 6, category: 'OST_Walls', level: '2F (5.100)', familyName: '基本墙', typeName: '剪力墙 250mm', material: '现浇钢筋混凝土 C35', volumeM3: 15 },
      { elementId: 7, category: 'OST_Walls', level: '2F (5.100)', familyName: '基本墙', typeName: '砌块墙 200mm', material: '200厚蒸压加气混凝土砌块', volumeM3: 40 },
      { elementId: 8, category: 'OST_Stairs', level: '2F (5.100)', familyName: '现场浇注楼梯', typeName: '整体浇筑楼梯', material: '现浇钢筋混凝土 C35', volumeM3: 0 }
    ]
  };
  const s = summarizeModelConcrete(boq);
  assert.equal(s.totalConcreteVolumeM3, 84);
  assert.equal(s.directConcreteMaterialVolumeM3, 54);
  assert.equal(s.finishMaskedVolumeM3, 30);
  assert.equal(s.excludedWalls.masonry_wall.volumeM3, 40);
  assert.equal(s.byCategory.foundation.subKinds.pile.volumeM3, 20);
  assert.equal(s.byCategory.foundation.subKinds.cap.volumeM3, 10);
  assert.equal(s.zeroVolumeStairCount, 1);
  assert.equal(s.byGrade.C35, 49);
  assert.equal(s.byGrade.C50, 5);
});

test('extractCadConcreteExpectations merges standalone structural takeoff and explicit specs', () => {
  const structuralTakeoff = {
    notes: { rawHits: ['未注板厚=130mm'] },
    axisGrid: { verticalCount: 4, horizontalCount: 3, hasGrid: true },
    beamTakeoff: {
      count: 10, explicitCount: 6, fallbackCount: 4,
      explicitGrossVolumeM3: 80, fallbackGrossVolumeM3: 20,
      grossVolumeM3: 100, netDeductedReferenceM3: 92,
      oversizedSpans: [{ spanMm: 28000, widthMm: 300, depthMm: 700, xMm: 100, yMm: 200 }],
      byFloor: { '2F': 100 }
    },
    columnTakeoff: { instanceCount: 8, unboundFrameCount: 0, grossVolumeM3: 40, netDeductedReferenceM3: 40, byFloor: { '1F': 40 } },
    slabTakeoff: { grossEnvelopeVolumeM3: 200, netDeductedReferenceM3: 180, byFloor: {} },
    foundationTakeoff: { pileCount: 10, capCount: 5, volumeM3: null, missingBasis: ['缺桩长'] }
  };
  const exp = extractCadConcreteExpectations({ structuralTakeoff });
  assert.equal(exp.categories.beam.volumeM3, 100);
  assert.equal(exp.categories.beam.netRefVolumeM3, 92);
  assert.equal(exp.categories.column.volumeM3, 40);
  assert.equal(exp.categories.slab.status, 'partial');
  assert.equal(exp.categories.foundation.status, 'unknown');
  assert.equal(exp.oversizedBeamSpans.length, 1);
});

test('compareLevels flags unmapped suspicious levels and elevation mismatches', () => {
  const res = compareLevels(
    [{ id: 1, name: '标高 1', elevationMm: 0 }, { id: 2, name: '标高 2', elevationMm: 4000 }, { id: 3, name: '2F (5.100)', elevationMm: 5100 }],
    [{ floorKey: '1F', elevationMm: 0 }, { floorKey: '2F', elevationMm: 5000 }],
    [{ floorKey: 'UNMAPPED:标高 2', elementCount: 32, concreteVolumeM3: 13.79 }]
  );
  assert.ok(res.issues.some(i => i.code === 'unmapped_model_level' && i.elementCount === 32));
  assert.ok(res.issues.some(i => i.code === 'level_elevation_mismatch' && i.floorKey === '2F' && i.deltaMm === 100));
});

test('analyzeCadModelReview detects mismatches, populates elementAnomalies, and builds valid XLSX buffer', () => {
  const review = analyzeCadModelReview({
    documentInfo: { title: 'TestModel', identity: 'abc', revision: 3 },
    modelLevels: [{ id: 1, name: '标高 1', elevationMm: 0 }, { id: 2, name: '2F (4.000)', elevationMm: 4000 }],
    modelBoq: {
      detailsTruncated: false,
      details: [
        { elementId: 10, category: 'OST_StructuralColumns', level: '标高 1', familyName: '混凝土-矩形-柱', typeName: '500x500', material: '现浇钢筋混凝土 C40', volumeM3: 10 },
        { elementId: 11, category: 'OST_StructuralFraming', level: '2F (4.000)', familyName: '混凝土-矩形梁', typeName: '300x600', material: '现浇钢筋混凝土 C35', volumeM3: 19 },
        { elementId: 12, category: 'OST_Stairs', level: '标高 1', familyName: '现场浇注楼梯', typeName: '整体浇筑楼梯', material: '现浇钢筋混凝土 C35', volumeM3: 0 }
      ]
    },
    modelAudit: {
      warningCount: 0,
      architectureGeometryAudit: {
        isolatedShortWallStubTotalCount: 1,
        isolatedShortWallStubs: [{ wallId: 99, lengthMm: 450, startConnected: false, endConnected: true }],
        closeParallelOverlappingWallTotalCount: 0
      }
    },
    cadExpectations: {
      levels: [{ floorKey: '1F', elevationMm: 0 }, { floorKey: '2F', elevationMm: 4000 }],
      concreteByCategory: {
        column: { volumeM3: 15, count: 10 },
        beam: { volumeM3: 20, count: 1 }
      }
    }
  });
  assert.equal(review.readOnly, true);
  assert.equal(review.overallStatus, 'fail_review_required');
  assert.ok(review.elementAnomalies.some(a => a.type === '孤立短墙头' && a.elementId === 99));
  assert.ok(review.elementAnomalies.some(a => a.type === '现浇楼梯零体积' && a.elementId === 12));
  const xlsx = buildCadModelReviewXlsxBuffer(review);
  assert.ok(Buffer.isBuffer(xlsx) && xlsx.length > 1000);
  assert.equal(xlsx[0], 0x50); // 'P'
  assert.equal(xlsx[1], 0x4b); // 'K'
});

test('loadCadTakeoffFromPaths safely skips raw DWG when extractDwg is false', async () => {
  const res = await loadCadTakeoffFromPaths({ cadFiles: ['fake.dwg'], extractDwg: false });
  assert.equal(res.skippedFiles.length, 1);
  assert.equal(res.skippedFiles[0].reason, 'raw_dwg_requires_extractDwg_true');
  assert.equal(res.cacheHits.length, 0);
});

test('findCachedCadGeometryBySha256 and loadCadTakeoffFromPaths reuse matching manifest cache even when extractDwg is false', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-sha-cache-'));
  try {
    const dwgPath = path.join(tmpDir, 'sample.dwg');
    const dwgBytes = Buffer.from('AC1018-mock-dwg-bytes-v1');
    await fs.writeFile(dwgPath, dwgBytes);
    const sha = crypto.createHash('sha256').update(dwgBytes).digest('hex');

    const runDir = path.join(tmpDir, 'cache', 'run-01');
    await fs.mkdir(runDir, { recursive: true });
    const geoPath = path.join(runDir, 'geometry.jsonl');
    await fs.writeFile(geoPath, JSON.stringify({ t: 'MTEXT', l: 'TEXT', v: '一层结构平面图' }) + '\n', 'utf8');
    await fs.writeFile(path.join(runDir, 'manifest.json'), JSON.stringify({
      sourceSha256After: sha.toUpperCase(),
      geometryPath: geoPath,
      skipGeometryJsonl: false
    }), 'utf8');

    const hit = await findCachedCadGeometryBySha256({ dwgPath, cacheRoots: [path.join(tmpDir, 'cache')] });
    assert.ok(hit);
    assert.equal(hit.geometryJsonlPath, path.resolve(geoPath));
    assert.equal(hit.sourceSha256, sha);

    const loaded = await loadCadTakeoffFromPaths({
      cadFiles: [dwgPath],
      extractDwg: false,
      cacheRoots: [path.join(tmpDir, 'cache')],
      allowLocalFs: true
    });
    assert.equal(loaded.skippedFiles.length, 0);
    assert.equal(loaded.cacheHits.length, 1);

    // Changing DWG bytes must miss cache and safely skip when extractDwg is false
    await fs.writeFile(dwgPath, Buffer.from('AC1018-mock-dwg-bytes-v2-changed'));
    const miss = await loadCadTakeoffFromPaths({
      cadFiles: [dwgPath],
      extractDwg: false,
      cacheRoots: [path.join(tmpDir, 'cache')],
      allowLocalFs: true
    });
    assert.equal(miss.cacheHits.length, 0);
    assert.equal(miss.skippedFiles.length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

async function cacheFixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'dwg-review-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const workRoot=path.join(root,'work');
  const dwgPath=path.join(root,'input','structure.dwg');
  await fs.mkdir(path.dirname(dwgPath));
  const source=Buffer.from('AC1018-' + crypto.randomUUID());
  const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
  const sourceHash=sha(source);
  await fs.writeFile(dwgPath,source);
  const text=JSON.stringify({t:'TEXT',l:'图名',p:[0,0],v:'一层结构平面图'})+'\r\n';
  const run=async (number,patch={},geometry=text,subdir='batch')=>{
    const dir=path.join(workRoot,subdir,'cad-preflight','run-'+number,
      'cad-preflight-'+number.toString(16).padStart(32,'0'));
    await fs.mkdir(dir,{recursive:true});
    const receipt={status:'cad-preflight-complete-review-logs',consoleExitCode:0,
      sourceSha256Before:sourceHash.toUpperCase(),sourceSha256After:sourceHash,copySha256After:sourceHash,
      artifacts:{'geometry.jsonl':{bytes:Buffer.byteLength(geometry),sha256:sha(geometry)}},...patch};
    await fs.writeFile(path.join(dir,'manifest.json'),'\uFEFF'+JSON.stringify(receipt));
    await fs.writeFile(path.join(dir,'geometry.jsonl'),geometry);
    return dir;
  };
  const load=(options={})=>loadCadTakeoffFromPaths({cadFiles:[dwgPath],workRoot,allowLocalFs:true,...options});
  return {root,workRoot,dwgPath,sourceHash,text,sha,run,load};
}

test('DWG project lookup binds full receipts, skips failed runs and falls through damaged retries', async t => {
  const {workRoot,dwgPath,sourceHash,text,sha,run,load}=await cacheFixture(t);
  await run(1,{status:'failed-unaccepted',consoleExitCode:0});
  await run(2,{skipGeometryJsonl:true});
  await run(3,{modelWindow:{start:0,endExclusive:1,selectedTotal:1}});
  await run(4,{sourceSha256Before:sha('different')});
  await run(5,{copySha256After:sha('bad-copy')});
  await run(6,{copySha256After:undefined});
  await run(7,{fullGeometryCertified:false});
  await run(8,{artifacts:{'geometry.jsonl':{bytes:Buffer.byteLength(text),sha256:sha('unrelated')}}});
  await run(9,{},text+'[]\n');
  await run(10,{stallDetected:true});
  await run(11,{timedOut:true});
  await run(12,{},text,'releases');
  const unrelated=path.join(workRoot,'batch','cad-preflight','not-a-native-run');
  await fs.mkdir(unrelated);
  await fs.writeFile(path.join(unrelated,'manifest.json'),JSON.stringify({sourceSha256After:sourceHash}));
  await fs.writeFile(path.join(unrelated,'geometry.jsonl'),text);
  assert.equal(await findCachedCadGeometryBySha256({dwgPath,workRoot}),null);
  const good=await run(13,{},'\uFEFF'+text);
  const hit=await findCachedCadGeometryBySha256({dwgPath,workRoot});
  assert.equal(hit.geometryJsonlPath,path.join(good,'geometry.jsonl'));
  assert.equal(hit.geometrySha256,sha('\uFEFF'+text));
  assert.equal(await findCachedCadGeometryBySha256({dwgPath,workRoot,cacheRoots:[path.dirname(dwgPath)]}),null);
  const copy=path.join(path.dirname(dwgPath),'geometry-copy.jsonl');
  await fs.writeFile(copy,text.replace('\r\n','\n'));
  const result=await load({cadFiles:[dwgPath,copy]});
  assert.equal(result.sources.length,1);
  assert.equal(result.sources[0].sourceSha256,sourceHash);
  assert.equal(result.sources[0].geometrySha256,hit.geometrySha256);
  assert.equal(result.duplicateFiles[0].reason,'duplicate_geometry');
  const recent=await run(14,{finishedUtc:'2026-04-15T00:00:00Z'});
  await run(15,{finishedUtc:'2026-04-16T00:00:00Z',status:'failed-unaccepted'});
  const latest=await findCachedCadGeometryBySha256({dwgPath,workRoot});
  assert.equal(latest.geometryJsonlPath,path.join(recent,'geometry.jsonl'));
  const stop=new AbortController(); stop.abort();
  await assert.rejects(load({signal:stop.signal}),{name:'AbortError'});
});

test('row-limit evidence requires an exact diagnostic log and cannot override a successful retry', async t => {
  const {sha,run,load}=await cacheFixture(t);
  const log='CAD_PREFLIGHT_ERROR: geometry-row-limit-use-model-windows\r\n';
  const bad=await run(1,{status:'failed-unaccepted',consoleExitCode:0,artifacts:{
    'console.decoded.log':{bytes:Buffer.byteLength(log),sha256:sha(log)}
  }});
  const file=path.join(bad,'console.decoded.log');
  await fs.writeFile(file,log);
  const result=await load();
  assert.equal(result.skippedFiles[0].reason,'cad_geometry_row_limit');
  assert.equal(result.structuralTakeoff,null);
  await fs.writeFile(file,log.replace('limit','count'));
  assert.equal((await load()).skippedFiles[0].reason,'cad_preflight_incomplete');
  await fs.writeFile(file,log);
  await run(2);
  assert.equal((await load()).cacheHits.length,1);
});

test('review lists DWG provenance, partial scope and layout exclusions in JSON, Markdown and Excel', async t => {
  const {root,workRoot,sourceHash,dwgPath,run}=await cacheFixture(t);
  const rows=[{t:'TEXT',l:'图名',p:[2000,0],v:'四层叠合楼板平面布置图'}];
  for(let i=0;i<24;i++) rows.push({t:'LINE',l:'BEAM',p1:[0,i*400],p2:[8000,i*400]});
  const good=await run(1,{},rows.map(r=>JSON.stringify(r)).join('\n'));
  // Exercise discovery beside a drawing without configuring global import roots.
  const adjacent=path.join(path.dirname(dwgPath),path.basename(good));
  await fs.rename(good,adjacent);
  const broken=path.join(root,'broken.jsonl');
  await fs.writeFile(broken,'{"t":"TEXT"}\nnull\n');
  const report=await runCadModelReview({modelBoq:{details:[]},cadFiles:[dwgPath,dwgPath,broken],
    outputDir:path.join(workRoot,'review')},null,undefined,{allowArbitraryOutputDir:true});
  assert.deepEqual([report.cadInputs.readCount,report.cadInputs.skippedCount,report.cadInputs.duplicateCount],[1,1,1]);
  assert.equal(report.cadInputs.rows[0].sourceSha256,sourceHash);
  assert.equal(report.cadInputs.rows[0].runId,path.basename(adjacent));
  assert.equal(report.referenceLayouts[0].sourceIndex,1);
  assert.ok(report.findings.some(f=>f.code==='cad_input_incomplete' && f.severity==='P1'));
  assert.notEqual(report.overallStatus,'pass');
  assert.equal(report.unverifiedNotes.some(s=>s.includes('命中')),false);
  assert.match(report.markdown,/四层叠合楼板平面布置图/);
  assert.match(report.markdown,/已核验缓存/);
  const data=await fs.readFile(report.writtenArtifacts.jsonPath,'utf8');
  assert.deepEqual(JSON.parse(data).cadInputs,report.cadInputs);
  assert.equal(data.includes(JSON.stringify(root).slice(1,-1)),false);
  const book=unzipSync(await fs.readFile(report.writtenArtifacts.xlsxPath));
  assert.match(strFromU8(book['xl/workbook.xml']),/图纸来源与排除/);
  const evidence=Object.entries(book).find(([k,b])=>k.startsWith('xl/worksheets/')&&strFromU8(b).includes(sourceHash));
  assert.ok(evidence);
  assert.match(strFromU8(evidence[1]),/precast_layout/);
  assert.match(strFromU8(evidence[1]),/cad_geometry_incomplete/);
});

test('estimateStructuralConcreteFromCad filters unannotated wide/oversized artifacts while keeping explicit beams', () => {
  const recs = [
    // Frame title
    { t: 'TEXT', l: 'TEXT', v: '二层梁平法施工图', p: [0, 30000] },
    // 10 realistic beams (200mm wide, 6m long) + 2 unannotated artifacts (1000mm wide, 40m span)
    ...Array.from({ length: 10 }, (_, i) => [
      { t: 'LINE', l: 'BEAM', p1: [0, i * 2000], p2: [6000, i * 2000] },
      { t: 'LINE', l: 'BEAM', p1: [0, i * 2000 + 200], p2: [6000, i * 2000 + 200] }
    ]).flat(),
    // Wide unannotated parallel artifact (1000mm gap, 8m span)
    { t: 'LINE', l: 'BEAM', p1: [10000, 0], p2: [18000, 0] },
    { t: 'LINE', l: 'BEAM', p1: [10000, 1000], p2: [18000, 1000] },
    // Oversized unannotated border line (300mm gap, 40m span)
    { t: 'LINE', l: 'BEAM', p1: [0, 24000], p2: [40000, 24000] },
    { t: 'LINE', l: 'BEAM', p1: [0, 24300], p2: [40000, 24300] },
    // Explicit labeled large transfer beam (700x1200, 6m span) - MUST be kept!
    { t: 'LINE', l: 'BEAM', p1: [25000, 0], p2: [31000, 0] },
    { t: 'LINE', l: 'BEAM', p1: [25000, 700], p2: [31000, 700] },
    { t: 'TEXT', l: 'TEXT', v: 'KL1(1) 700x1200', p: [27500, 350] }
  ];
  const filtered = estimateStructuralConcreteFromCad(recs);
  const unfiltered = estimateStructuralConcreteFromCad(recs, { filterUnannotatedArtifacts: false });
  assert.ok(filtered.beamTakeoff.artifactFilter.skippedCount >= 1);
  assert.ok(filtered.beamTakeoff.grossVolumeM3 < unfiltered.beamTakeoff.grossVolumeM3);
  assert.ok(filtered.beamTakeoff.items.some(b => b.explicitSection && b.widthMm === 700 && b.depthMm === 1200));
  assert.ok(filtered.beamTakeoff.deductionFactor >= 0.76 && filtered.beamTakeoff.deductionFactor <= 0.92);
});

test('analyzeCadModelReview reports dual-basis gross (b*h*L) and net volumes for structural beams', () => {
  const review = analyzeCadModelReview({
    modelBoq: {
      detailsTruncated: false,
      details: [
        { elementId: 21, category: 'OST_StructuralFraming', level: '2F (5.100)', familyName: '混凝土-矩形梁', typeName: 'KL_300x600_混凝土', material: '现浇钢筋混凝土 C35', lengthM: 10, volumeM3: 1.41 }
      ]
    },
    cadExpectations: {
      concreteByCategory: {
        beam: { volumeM3: 1.80, netRefVolumeM3: 1.41, count: 1 }
      }
    }
  });
  const beamRow = review.quantityRows.find(r => r.category === 'beam');
  assert.equal(beamRow.modelGrossVolumeM3, 1.8);
  assert.equal(beamRow.grossDiffPct, 0);
  assert.equal(beamRow.netRefDiffPct, 0);
  assert.equal(beamRow.status, 'match');
  assert.match(review.markdown, /模型毛量/);
});

test('runCadModelReview collects per-category BOQ without writes and writes MD + JSON + XLSX', async () => {
  const calls = [];
  const mockCallRevit = async (method, params) => {
    calls.push({ method, params });
    if (method === 'revit.context.get') {
      return { document: { title: 'MockProj', identity: 'id-1', revision: 1 }, levels: [{ id: 1, name: '1F', elevationMm: 0 }] };
    }
    if (method === 'revit.boq.extract') {
      return { documentTitle: 'MockProj', documentIdentity: 'id-1', documentRevision: 1, detailsTruncated: false, details: [] };
    }
    if (method === 'revit.audit.run') {
      return { warningCount: 0, architectureGeometryAudit: {} };
    }
    throw new Error(`Unexpected write or unknown method: ${method}`);
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-model-review-'));
  try {
    const res = await runCadModelReview({ outputDir: tmpDir }, mockCallRevit, undefined, { allowArbitraryOutputDir: true });
    assert.equal(res.readOnly, true);
    assert.ok(calls.every(c => ['revit.context.get', 'revit.boq.extract', 'revit.audit.run'].includes(c.method)));
    const boqCalls = calls.filter(c => c.method === 'revit.boq.extract');
    assert.equal(boqCalls.length, 1);
    assert.equal(boqCalls[0].params.categories.length, 7);
    assert.ok(res.writtenArtifacts?.reportPath);
    assert.ok(res.writtenArtifacts?.jsonPath);
    assert.ok(res.writtenArtifacts?.xlsxPath);
    const md = await fs.readFile(res.writtenArtifacts.reportPath, 'utf8');
    assert.match(md, /MockProj/);
    const xlsxStat = await fs.stat(res.writtenArtifacts.xlsxPath);
    assert.ok(xlsxStat.size > 1000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ambiguous model or CAD elevations block only the affected floor', () => {
  const review = analyzeCadModelReview({
    modelLevels: [
      { id: 11, name: '1F 塔楼', elevationMm: 0 }, { id: 12, name: '1F 裙楼', elevationMm: 150 },
      { id: 13, name: '2F', elevationMm: 4500 }, { id: 14, name: '3F', elevationMm: 8500 }
    ],
    cadLevelTable: { levels: [
      { floorKey: '1F', elevationMm: 0 }, { floorKey: '2F', elevationMm: 4200 },
      { floorKey: '2F', elevationMm: 4500 }, { floorKey: '3F', elevationMm: 8500 }
    ] },
    modelBoq: { details: ['1F 塔楼','2F','3F'].map((level,i) => ({
      elementId: 10+i, category: 'OST_StructuralColumns', level, typeName: '500x500', boundsMm: { centerXMm: 0, centerYMm: 0 }
    })) },
    structuralTakeoff: { columnTakeoff: { items: ['1F','2F','3F'].map(floorKey => ({
      floorKey, centerXMm: 0, centerYMm: 0, widthMm: 500, depthMm: 500
    })) } }
  });
  assert.deepEqual(review.levelReview.rows.map(x => x.status), ['ambiguous_level','ambiguous_level','match']);
  assert.equal(review.levelReview.rows[0].modelElevationMm, null);
  assert.equal(review.levelReview.rows[1].cadElevationMm, null);
  const group = review.elementMatching.columns;
  assert.equal(group.matchedCount, 1);
  assert.equal(group.missingCount + group.extraCount, 0);
  assert.equal(group.unregisteredFloors.filter(x => x.reason === 'multiple_levels').length, 2);
});

test('recovery uses pinned, complete and disjoint native floor reads without counting the original page twice', async () => {
  const category = 'OST_StructuralFraming';
  const levels = ['1F (0.00)', '夹层', 'Unassigned'];
  const rows = Array.from({ length: 5100 }, (_, i) => ({ elementId: i+1, category, level: levels[Math.floor(i / 1700)] }));
  const calls = [];
  const read = async (method, args) => {
    assert.equal(method, 'revit.boq.extract');
    calls.push(args);
    const all = args.levels ? rows.filter(r => args.levels.includes(r.level)) : rows;
    return { documentIdentity: 'review', documentRevision: 0, details: all.slice(0,5000),
      byLevel: levels.map(level => ({level, count: 1700})), totals: {elementCount: all.length}, detailsTruncated: all.length > 5000 };
  };
  const boq = await collectFullModelBoq(read, {}, undefined, [category, category]);
  assert.deepEqual(calls.slice(1).map(c=>c.levels), [levels.slice(0,2),levels.slice(2)]);
  assert.ok(calls.slice(1).every(c => c.documentIdentity === 'review' && c.expectedRevision === 0));
  assert.equal(boq.details.length, 5100);
  assert.equal(new Set(boq.details.map(r=>r.elementId)).size, 5100);
  assert.equal(boq.totals.elementCount, 5100);
  assert.equal(boq.detailsTruncated, false);
  assert.equal(boq.categoryCounts[0].levelBatches, 2);
});

test('duplicate split rows and a single oversized level cannot silently pass BOQ completeness', async () => {
  const category = 'OST_Walls';
  const rows = Array.from({length: 5000}, (_,i) => ({ elementId: i+1, category, level: '1F' }));
  for (const byLevel of [[{level:'1F',count:5001}], [{level:'1F',count:5000},{level:'2F',count:1}]]) {
    const result = await collectFullModelBoq(async (_method, args) => {
      if (!args.levels) return { details: rows, detailsTruncated: true, totals: { elementCount: 5001 }, byLevel };
      return { details: args.levels.includes('2F') ? [{...rows[0],level:'2F'}] : rows, detailsTruncated: false };
    }, {}, undefined, [category]);
    assert.equal(result.detailsTruncated, true);
    assert.equal(result.detailsReturnedCount, 5000);
    assert.equal(result.totals.elementCount, 5001);
  }
  await assert.rejects(collectFullModelBoq(async () => ({ details: [], documentIdentity: 'doc', documentRevision: 1 }),
    { documentIdentity: 'doc', expectedRevision: 0 }, undefined, [category]), /修订号/);
  await assert.rejects(collectFullModelBoq(async () => ({}), {}, undefined, [category]), /未返回/);
});

test('collectFullModelBoq consolidates 7 concrete categories into 1 call with ordered buckets and no filters leakage', async () => {
  const expectedOrder = [
    'OST_StructuralFoundation',
    'OST_StructuralColumns',
    'OST_StructuralFraming',
    'OST_Floors',
    'OST_Roofs',
    'OST_Walls',
    'OST_Stairs'
  ];
  const scrambledRows = [
    { elementId: 101, category: 'OST_Walls', level: '1F', volumeM3: 2 },
    { elementId: 201, category: 'OST_StructuralColumns', level: '1F', volumeM3: 1 },
    { elementId: 102, category: 'OST_Walls', level: '2F', volumeM3: 3 },
    { elementId: 301, category: 'OST_Floors', level: '2F', volumeM3: 4 }
  ];
  const calls = [];
  const boq = await collectFullModelBoq(async (method, params) => {
    calls.push({ method, params });
    return {
      documentTitle: 'Tower',
      documentIdentity: 'doc-1',
      documentRevision: 2,
      filters: { categories: params.categories, disciplines: null, levels: null },
      levels: [{ id: 1, name: '1F', elevationMm: 0 }],
      totals: { elementCount: scrambledRows.length },
      detailsTruncated: false,
      detailsReturnedCount: scrambledRows.length,
      details: scrambledRows
    };
  }, { documentIdentity: 'doc-1', expectedRevision: 2 });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params.categories, expectedOrder);
  assert.equal('filters' in boq, false);
  assert.equal(boq.documentTitle, 'Tower');
  assert.equal(boq.detailsTruncated, false);
  assert.equal(boq.detailsReturnedCount, 4);
  assert.equal(boq.totals.elementCount, 4);
  assert.deepEqual(boq.categoryCounts, [
    { category: 'OST_StructuralFoundation', total: 0, returned: 0, truncated: false, levelBatches: 0 },
    { category: 'OST_StructuralColumns', total: 1, returned: 1, truncated: false, levelBatches: 0 },
    { category: 'OST_StructuralFraming', total: 0, returned: 0, truncated: false, levelBatches: 0 },
    { category: 'OST_Floors', total: 1, returned: 1, truncated: false, levelBatches: 0 },
    { category: 'OST_Roofs', total: 0, returned: 0, truncated: false, levelBatches: 0 },
    { category: 'OST_Walls', total: 2, returned: 2, truncated: false, levelBatches: 0 },
    { category: 'OST_Stairs', total: 0, returned: 0, truncated: false, levelBatches: 0 }
  ]);
  assert.deepEqual(boq.details.map(r => r.elementId), [201, 301, 101, 102]);

  // Empty categories list returns empty without invoking bridge
  let emptyCalled = 0;
  const emptyBoq = await collectFullModelBoq(async () => { emptyCalled++; return { details: [] }; }, { documentIdentity: 'doc-1', expectedRevision: 2 }, undefined, []);
  assert.equal(emptyCalled, 0);
  assert.deepEqual(emptyBoq.details, []);
  assert.deepEqual(emptyBoq.categoryCounts, []);
  assert.equal(emptyBoq.totals.elementCount, 0);
  assert.equal(emptyBoq.detailsTruncated, false);
});

test('runCadModelReview with includeOpeningReview uses 2 consolidated BOQ calls (7 concrete + 2 openings)', async () => {
  const boqCalls = [];
  const mockCallRevit = async (method, params) => {
    if (method === 'revit.context.get') {
      return { document: { title: 'OpeningProj', identity: 'open-1', revision: 3 }, levels: [{ id: 1, name: '1F', elevationMm: 0 }] };
    }
    if (method === 'revit.boq.extract') {
      boqCalls.push(params);
      const isOpening = params.categories.includes('OST_Doors');
      const details = isOpening
        ? [{ elementId: 901, category: 'OST_Doors', level: '1F', typeName: 'M0921' }]
        : [{ elementId: 101, category: 'OST_Walls', level: '1F', typeName: 'RC_200', material: '现浇混凝土 C30', volumeM3: 2 }];
      return {
        documentTitle: 'OpeningProj',
        documentIdentity: 'open-1',
        documentRevision: 3,
        filters: { categories: params.categories },
        levels: [{ id: 1, name: '1F', elevationMm: 0 }],
        totals: { elementCount: details.length },
        detailsTruncated: false,
        detailsReturnedCount: details.length,
        details
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  };
  const review = await runCadModelReview({ includeOpeningReview: true, includeNativeAudit: false }, mockCallRevit);
  assert.equal(boqCalls.length, 2);
  assert.equal(boqCalls[0].categories.length, 7);
  assert.deepEqual(boqCalls[1].categories, ['OST_Doors', 'OST_Windows']);
  assert.equal(review.readOnly, true);
});

test('collectFullModelBoq falls back to per-category reads with levelBatches recovery on consolidated truncation', async () => {
  const levels = ['1F', '2F', '3F'];
  const colRows = [{ elementId: 1, category: 'OST_StructuralColumns', level: '1F' }, { elementId: 2, category: 'OST_StructuralColumns', level: '2F' }];
  const beamRows = Array.from({ length: 5100 }, (_, i) => ({
    elementId: 100 + i,
    category: 'OST_StructuralFraming',
    level: levels[Math.floor(i / 1700)]
  }));
  const allRows = [...colRows, ...beamRows];
  const calls = [];
  const boq = await collectFullModelBoq(async (_method, params) => {
    calls.push(params);
    let subset = allRows.filter(r => params.categories.includes(r.category));
    if (params.levels) subset = subset.filter(r => params.levels.includes(r.level));
    const byLevel = levels
      .map(level => ({ level, count: subset.filter(r => r.level === level).length }))
      .filter(entry => entry.count > 0);
    return {
      documentTitle: 'LargeModel',
      documentIdentity: 'big-doc',
      documentRevision: 4,
      details: subset.slice(0, 5000),
      byLevel,
      totals: { elementCount: subset.length },
      detailsReturnedCount: Math.min(subset.length, 5000),
      detailsTruncated: subset.length > 5000
    };
  }, {}, undefined, ['OST_StructuralColumns', 'OST_StructuralFraming']);

  // Call 0: consolidated (2 cats, truncated) -> Call 1: Columns -> Call 2: Framing (truncated) -> Call 3-4: Framing levelBatches
  assert.deepEqual(calls[0].categories, ['OST_StructuralColumns', 'OST_StructuralFraming']);
  assert.deepEqual(calls[1].categories, ['OST_StructuralColumns']);
  assert.deepEqual(calls[2].categories, ['OST_StructuralFraming']);
  assert.deepEqual(calls.slice(3).map(c => c.levels), [['1F', '2F'], ['3F']]);
  assert.ok(calls.slice(1).every(c => c.documentIdentity === 'big-doc' && c.expectedRevision === 4));
  assert.equal(boq.detailsTruncated, false);
  assert.equal(boq.details.length, 5102);
  assert.equal(boq.totals.elementCount, 5102);
  assert.deepEqual(boq.categoryCounts, [
    { category: 'OST_StructuralColumns', total: 2, returned: 2, truncated: false, levelBatches: 0 },
    { category: 'OST_StructuralFraming', total: 5100, returned: 5100, truncated: false, levelBatches: 2 }
  ]);
});

test('collectFullModelBoq falls back only on response_too_large and bridge_response_too_large wire errors', async () => {
  const cats = ['OST_Walls', 'OST_Floors'];
  for (const code of ['response_too_large', 'bridge_response_too_large']) {
    const calls = [];
    const boq = await collectFullModelBoq(async (_method, params) => {
      calls.push(params.categories);
      if (params.categories.length > 1) {
        const err = new Error(`Simulated ${code}`);
        err.code = code;
        throw err;
      }
      const cat = params.categories[0];
      return {
        documentIdentity: 'doc-size',
        documentRevision: 1,
        details: [{ elementId: cat === 'OST_Walls' ? 1 : 2, category: cat, level: '1F' }],
        totals: { elementCount: 1 },
        detailsTruncated: false
      };
    }, {}, undefined, cats);
    assert.deepEqual(calls, [cats, ['OST_Walls'], ['OST_Floors']]);
    assert.equal(boq.details.length, 2);
    assert.equal(boq.detailsTruncated, false);
  }

  for (const err of [
    Object.assign(new Error('timeout'), { code: 'bridge_timeout' }),
    Object.assign(new Error('cancelled'), { code: 'bridge_cancelled' }),
    Object.assign(new Error('aborted'), { name: 'AbortError' })
  ]) {
    let attempts = 0;
    await assert.rejects(collectFullModelBoq(async () => {
      attempts++;
      throw err;
    }, {}, undefined, cats), e => e === err);
    assert.equal(attempts, 1);
  }
});

test('collectFullModelBoq falls back on out-of-scope categories or count mismatches, but rethrows revision drift and missing details immediately', async () => {
  const cats = ['OST_Walls', 'OST_Floors'];

  // Out-of-scope / "Unknown" category falls back cleanly
  for (const badRow of [{ elementId: 9, category: 'Unknown' }, { elementId: 9, category: 'OST_Doors' }, { elementId: 9 }]) {
    const calls = [];
    const boq = await collectFullModelBoq(async (_method, params) => {
      calls.push(params.categories);
      if (params.categories.length > 1) {
        return { documentIdentity: 'doc-x', documentRevision: 1, details: [badRow], detailsTruncated: false };
      }
      const cat = params.categories[0];
      return { documentIdentity: 'doc-x', documentRevision: 1, details: [{ elementId: cat === 'OST_Walls' ? 1 : 2, category: cat }], detailsTruncated: false };
    }, {}, undefined, cats);
    assert.deepEqual(calls, [cats, ['OST_Walls'], ['OST_Floors']]);
    assert.deepEqual(boq.details.map(r => r.category), ['OST_Walls', 'OST_Floors']);
  }

  // totals.elementCount or detailsReturnedCount mismatch falls back cleanly
  for (const mismatchPayload of [
    { details: [{ elementId: 1, category: 'OST_Walls' }], totals: { elementCount: 2 }, detailsTruncated: false },
    { details: [{ elementId: 1, category: 'OST_Walls' }], detailsReturnedCount: 2, detailsTruncated: false }
  ]) {
    const calls = [];
    const boq = await collectFullModelBoq(async (_method, params) => {
      calls.push(params.categories);
      if (params.categories.length > 1) return { documentIdentity: 'doc-m', documentRevision: 1, ...mismatchPayload };
      const cat = params.categories[0];
      return { documentIdentity: 'doc-m', documentRevision: 1, details: [{ elementId: cat === 'OST_Walls' ? 1 : 2, category: cat }], detailsTruncated: false };
    }, {}, undefined, cats);
    assert.deepEqual(calls, [cats, ['OST_Walls'], ['OST_Floors']]);
    assert.equal(boq.details.length, 2);
  }

  // Revision drift on consolidated response throws immediately (even if detailsTruncated: true) without fallback
  let revCalls = 0;
  await assert.rejects(collectFullModelBoq(async () => {
    revCalls++;
    return { documentIdentity: 'doc', documentRevision: 2, details: [], detailsTruncated: true };
  }, { documentIdentity: 'doc', expectedRevision: 1 }, undefined, cats), /修订号/);
  assert.equal(revCalls, 1);

  // Missing details array on consolidated response throws immediately without fallback
  let missingCalls = 0;
  await assert.rejects(collectFullModelBoq(async () => {
    missingCalls++;
    return { documentIdentity: 'doc', documentRevision: 1 };
  }, { documentIdentity: 'doc', expectedRevision: 1 }, undefined, cats), /未返回/);
  assert.equal(missingCalls, 1);

  // Deduplicated single category [cat, cat] completely bypasses consolidated fast-path (no response_too_large retry)
  let singleCalls = 0;
  await assert.rejects(collectFullModelBoq(async (_method, params) => {
    singleCalls++;
    assert.deepEqual(params.categories, ['OST_Walls']);
    const err = new Error('Too large');
    err.code = 'response_too_large';
    throw err;
  }, {}, undefined, ['OST_Walls', 'OST_Walls']), e => e.code === 'response_too_large');
  assert.equal(singleCalls, 1);
});

test('conflict retains geometry but no guessed depth or volume, with candidates and source coordinates in Excel', () => {
  const records = [
    { t: 'TEXT', l: 'TEXT', p: [0, 22000], v: '二层梁平法施工图' },
    ...[0, 5000, 10000].flatMap(x=> [0,200].map(y => ({ t: 'LINE', l: 'BEAM', p1: [x,y], p2: [x+4000,y] }))),
    { t:'TEXT', l:'截面', p:[2000,100], v:'200×500' },
    { t:'TEXT', l:'截面', p:[12000,100], v:'200×700' },
    ...Array.from({ length: 8 }, (_, i) => [0,200].map(y=>({
      t:'LINE',l:'BEAM',p1:[0,4000+i*2000+y],p2:[4000,4000+i*2000+y]
    }))).flat()
  ];
  const t = estimateStructuralConcreteFromCad(records);
  const b = t.beamTakeoff;
  assert.equal(b.explicitCount,2);
  assert.equal(b.conflictCount,1);
  assert.equal(b.fallbackCount,8);
  assert.equal(b.count,11);
  assert.equal(b.grossVolumeM3,3.52);
  const conflict=b.items.find(x=>x.sectionEvidenceSource==='conflicting_span_callouts');
  assert.equal(conflict.depthMm,null);
  assert.deepEqual(conflict.sectionCandidates.map(x=>x.depthMm),[500,700]);
  const review=analyzeCadModelReview({structuralTakeoff:t,modelBoq:{details: b.items.map((x,i)=>({
    category:'OST_StructuralFraming',elementId:i+1,level:x.floorKey, typeName:'L_200x500', material:'混凝土 C30',
    boundsMm:{centerXMm:x.centerXMm,centerYMm:x.centerYMm,minXMm:x.centerXMm-2000,maxXMm:x.centerXMm+2000,minYMm:x.centerYMm-100,maxYMm:x.centerYMm+100}
  }))}});
  assert.equal(review.quantityRows.find(q=>q.category==='beam').status,'partial');
  assert.equal(review.elementMatching.beams.sectionCounts.conflict,1);
  assert.match(review.markdown,/相邻截面标注冲突/);
  const xlsx=unzipSync(buildCadModelReviewXlsxBuffer(review));
  assert.match(strFromU8(xlsx['xl/workbook.xml']),/梁截面冲突复核/);
  const xml=strFromU8(xlsx['xl/worksheets/sheet6.xml']);
  assert.match(xml,/200×500.*2000, 100.*200×700.*12000, 100/);
});

test('interactive response stays bounded while the saved CAD comparison has every unmatched element', async () => {
  const tmpDir=await fs.mkdtemp(path.join(os.tmpdir(),'review-all-'));
  try {
    const items = Array.from({length:151},(_,i)=>({floorKey:'1F',centerXMm:i*6000,centerYMm:0,widthMm:500,depthMm:500}));
    const response=await runCadModelReview({
      outputDir:tmpDir,structuralTakeoff:{columnTakeoff:{items}},
      modelBoq:{details:[{elementId:10,category:'OST_StructuralColumns',level:'1F',typeName:'500x500',boundsMm:{centerXMm:0,centerYMm:0}}]}
    },null,undefined,{allowArbitraryOutputDir:true});
    assert.equal(response.elementMatching.columns.sampled,true);
    assert.equal(response.elementMatching.columns.missingInModel.length,120);
    assert.equal(response.elementAnomaliesSampled,true);
    const full=JSON.parse(await fs.readFile(response.writtenArtifacts.jsonPath,'utf8'));
    assert.equal(full.elementMatching.columns.missingInModel.length,150);
    assert.equal(full.elementMatching.columns.matchedPairs.length,1);
    const xml=strFromU8(unzipSync(await fs.readFile(response.writtenArtifacts.xlsxPath))['xl/worksheets/sheet5.xml']);
    assert.equal(xml.match(/CAD 未配对/g).length,150);
    assert.equal(xml.match(/<row /g).length,152);
  } finally {
    await fs.rm(tmpDir,{recursive:true,force:true});
  }
});

test('Excel gross and net formulas use the same above-ground slab basis as the comparison', () => {
  const review=analyzeCadModelReview({
    modelBoq:{details:['室外地坪','2F'].map((level,i)=>({elementId:i+1,category:'OST_Floors',level,
      typeName:'板',material:'现浇混凝土 C30',volumeM3:i?90:30}))},
    structuralTakeoff:{slabTakeoff:{grossEnvelopeVolumeM3:100,netDeductedReferenceM3:90,byFloor:{'2F':100}}}
  });
  const sheet=strFromU8(unzipSync(buildCadModelReviewXlsxBuffer(review))['xl/worksheets/sheet1.xml']);
  assert.match(sheet,/<c r="E5"[^>]*><v>90<\/v>/);
  assert.match(sheet,/<c r="H5"[^>]*><v>90<\/v>/);
  assert.match(sheet,/<c r="I5"[^>]*><f>ROUND\(H5-G5,2\)<\/f><v>0<\/v>/);
  assert.equal(review.quantityRows.find(r=>r.category==='slab').modelVolumeM3,120);
});

test('UTF-8 preflight integrity compares byte counts and rejects later edits in both loading paths', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'review-unicode-'));
  const originalRoots = process.env.REVIT_AI_IMPORT_ROOTS;
  try {
    process.env.REVIT_AI_IMPORT_ROOTS = base;
    const run = path.join(base,'cad-preflight-'+'a'.repeat(32));
    await fs.mkdir(run);
    const geometry = path.join(run,'geometry.jsonl');
    const data = Buffer.from(JSON.stringify({ t:'TEXT', l:'截面', v:'二层结构平面图', p:[0,0] })+'\n');
    await fs.writeFile(geometry,data);
    await fs.writeFile(path.join(run,'manifest.json'),JSON.stringify({
      status:'cad-preflight-complete-review-logs',consoleExitCode:0,
      artifacts:{'geometry.jsonl':{bytes:data.length,sha256:crypto.createHash('sha256').update(data).digest('hex')}}
    }));
    for (const allowLocalFs of [false,true]) {
      const good = await loadCadTakeoffFromPaths({cadFiles:[geometry],allowLocalFs});
      assert.deepEqual(good.skippedFiles,[]);
    }
    await fs.appendFile(geometry,' ');
    for (const allowLocalFs of [false,true]) {
      const changed = await loadCadTakeoffFromPaths({cadFiles:[geometry],allowLocalFs});
      assert.equal(changed.skippedFiles[0].reason,'cad_geometry_incomplete');
    }
  } finally {
    if (originalRoots==null) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS=originalRoots;
    await fs.rm(base,{recursive:true,force:true});
  }
});

test('floor comparison uses only available CAD categories and compares gross beam volume', () => {
  const input = {
    modelBoq: { details: [
      { elementId: 1, category: 'OST_StructuralFoundation', level: '地下一层', material:'混凝土 C30',volumeM3:1000 },
      { elementId: 2, category: 'OST_StructuralFraming', level: 'B1', material:'混凝土 C30',typeName:'L_200x500',lengthM:10,volumeM3:0.75 },
      { elementId: 3, category: 'OST_Floors', level:'1F', volumeM3: 210, material: '混凝土 C30' }
    ] },
    cadExpectations: { concreteByLevel:[
      { floorKey:'B1', category:'beam',volumeM3:1.25 },
      { floorKey:'2F', category:'slab',volumeM3:80 }
    ] }
  };
  const review=analyzeCadModelReview(input);
  const [basement] = review.levelQuantityRows.filter(r=>r.floorKey==='B1');
  assert.equal(basement.modelConcreteM3,1000.75);
  assert.equal(basement.compareModelGrossM3,1);
  assert.equal(basement.diffM3,-0.25);
  assert.equal(basement.diffPct,-20);
  assert.equal(basement.excludedModelM3,1000);
  assert.deepEqual(basement.excludedCategories,['foundation']);
  assert.equal(review.levelQuantityRows.find(r=>r.floorKey==='1F').diffM3,null);
  assert.equal(review.levelQuantityRows.find(r=>r.floorKey==='2F').diffM3,-80);
  const sheet=strFromU8(unzipSync(buildCadModelReviewXlsxBuffer(review))['xl/worksheets/sheet2.xml']);
  assert.match(sheet,/<f>ROUND\(D\d-C\d,2\)<\/f><v>-0.25<\/v>/);
  assert.match(sheet,/未比 结构基础/);
  input.modelBoq.detailsTruncated=true;
  assert.ok(analyzeCadModelReview(input).levelQuantityRows.every(r=>r.diffM3===null));
});

test('category totals compare the same CAD floors and keep unpriced model quantities visible', () => {
  const rows = [
    ['B1', 'OST_Floors', 100], ['一层', 'OST_Floors', 7], ['2F', 'OST_Floors', 9],
    ['RF', 'OST_Floors', 3], ['室外地坪', 'OST_Floors', 40], ['B1', 'OST_StructuralFoundation', 200],
    ['2F', 'OST_Roofs', 8], ['ROOF_MR', 'OST_Roofs', 12]
  ];
  const review = analyzeCadModelReview({
    modelBoq: { details: rows.map(([level,category,volumeM3],i) =>
      ({elementId:i+1,level,category,volumeM3,material:'现浇混凝土 C35'})) },
    structuralTakeoff: {
      slabTakeoff:{grossEnvelopeVolumeM3:20, netDeductedReferenceM3:18, byFloor:{'1F':10,'二层':10}},
      roofTakeoff:{grossEnvelopeVolumeM3:15, netDeductedReferenceM3:12, byFloor:{ROOF_MR:15}}
    }
  });
  const [foundation,,,slab,roof] = review.quantityRows;
  assert.equal(slab.modelVolumeM3,159);
  assert.equal(slab.compareModelVolumeM3,16);
  assert.equal(slab.compareModelGrossVolumeM3,16);
  assert.equal(slab.compareModelCount,2);
  assert.equal(slab.grossDiffPct,-20);
  assert.equal(slab.netRefDiffM3,-2);
  assert.deepEqual(slab.comparisonScope.excludedFloors.map(f=>f.floorKey),['B1','RF','SITE']);
  assert.equal(roof.compareModelVolumeM3,12);
  assert.equal(foundation.compareModelVolumeM3,null);
  assert.equal(foundation.modelVolumeM3,200);
  assert.equal(review.summary.comparedModelM3,28);
  assert.equal(review.summary.excludedModelM3,351);
  assert.equal(review.summary.comparedCadNetRefM3,30);
  assert.equal(review.summary.comparedModelGrossM3,
    review.levelQuantityRows.reduce((a,b)=>a+(b.compareModelGrossM3??0),0));
  assert.match(review.markdown,/B1 100、RF 3、SITE 40/);
  const xml = strFromU8(unzipSync(buildCadModelReviewXlsxBuffer(review))['xl/worksheets/sheet1.xml']);
  assert.match(xml,/<c r="H9"[^>]*><f>SUM\(H2:H8\)<\/f><v>28<\/v>/);
  assert.match(xml,/<c r="I9"[^>]*><f>ROUND\(H9-G9,2\)<\/f><v>-2<\/v>/);
  assert.match(xml,/<c r="M9"[^>]*><f>SUM\(M2:M8\)<\/f><v>379<\/v>/);
  assert.doesNotMatch(xml,/ROUND\(H2-G2/);
});

test('independent per-floor overrides are not added to a previous takeoff and conflicts suspend totals', () => {
  const input = {
    structuralTakeoff:{slabTakeoff:{grossEnvelopeVolumeM3:10,netDeductedReferenceM3:9,byFloor:{'1F':10}}},
    modelBoq:{details:[{elementId:1,category:'OST_Floors',level:'1F',volumeM3:9,material:'混凝土 C30'}]},
    cadExpectations:{concreteByLevel:[{floorKey:'1F',category:'slab',volumeM3:10}]}
  };
  assert.equal(analyzeCadModelReview(input).quantityRows[3].netRefDiffM3,0);
  input.cadExpectations.concreteByLevel[0].volumeM3=8;
  const inconsistent = analyzeCadModelReview(input);
  assert.equal(inconsistent.quantityRows[3].status,'blocked');
  assert.equal(inconsistent.quantityRows[3].grossDiffM3,null);
  assert.ok(inconsistent.findings.some(x=>x.code==='quantity_scope_blocked'));
  assert.equal(inconsistent.levelQuantityRows[0].cadConcreteM3,8);
  delete input.structuralTakeoff;
  assert.equal(analyzeCadModelReview(input).quantityRows[3].cadVolumeM3,8);
  for (const changes of [
    {modelBoq:{...input.modelBoq,detailsTruncated:true}},
    {modelLevels:[{name:'1F',elevationMm:0},{name:'一层',elevationMm:300}]}
  ]) {
    const r = analyzeCadModelReview({...input,...changes});
    assert.equal(r.quantityRows[3].status,'blocked');
    assert.equal(r.quantityRows[3].compareModelVolumeM3,null);
    assert.equal(r.levelQuantityRows[0].excludedModelM3,9);
    assert.equal(r.summary.comparedModelM3,null);
    const xl = unzipSync(buildCadModelReviewXlsxBuffer(r));
    assert.doesNotMatch(strFromU8(xl['xl/worksheets/sheet1.xml']),/ROUND\(H5-G5|SUM\(H2:H8/);
    assert.doesNotMatch(strFromU8(xl['xl/worksheets/sheet2.xml']),/ROUND\(D2-C2|SUM\(C2:C2/);
  }
});

test('CAD floor-only quantities preserve zero, missing beams, gross cutbacks and settlement rounding', () => {
  const input = {
    modelBoq:{details:['1F','2F'].map((level,i)=>({level,elementId:i+1,category:'OST_StructuralFraming',
      material:'混凝土 C35',typeName:'KL_300x500',lengthM:10,volumeM3:1.25}))},
    cadExpectations:{concreteByLevel:[{category:'beam',floorKey:'1F',volumeM3:1.5},
      {category:'beam',floorKey:'3F',volumeM3:0.5}]}
  };
  const beam = analyzeCadModelReview(input).quantityRows[2];
  assert.equal(beam.modelGrossVolumeM3,3);
  assert.equal(beam.compareModelGrossVolumeM3,1.5);
  assert.equal(beam.compareModelVolumeM3,1.25);
  assert.equal(beam.grossDiffM3,-0.5);
  assert.equal(beam.modelCount,2);
  assert.equal(beam.compareModelCount,1);
  input.cadExpectations.concreteByLevel = [{category:'beam',floorKey:'1F',volumeM3:0}];
  const zero = analyzeCadModelReview(input);
  assert.equal(zero.quantityRows[2].status,'mismatch');
  assert.equal(zero.quantityRows[2].netRefDiffPct,null);
  assert.doesNotMatch(zero.markdown,/null%|NaN|undefined/);
  input.cadExpectations.concreteByCategory={beam:{volumeM3:3.01}};
  input.cadExpectations.concreteByLevel=['1F','2F'].map(floorKey=>({category:'beam',floorKey,volumeM3:1.5}));
  assert.equal(analyzeCadModelReview(input).quantityRows[2].compareModelGrossVolumeM3,3);
});

test('pipeline roof and wall operations only fill missing categories, and foundations need a floor source', () => {
  const r = extractCadConcreteExpectations({
    structuralTakeoff:{roofTakeoff:{grossEnvelopeVolumeM3:3,netDeductedReferenceM3:2.9,byFloor:{RF:3}},
      rcWallTakeoff:{grossVolumeM3:2,count:1,byFloor:{'1F':2},totalLengthM:4}},
    cadPipelineResult:{executionPlan:{stages:[{batches:[{floorKey:'1F',operations:[
      {operationType:'create_footprint_roof',thicknessMm:200,boundary:[{xMm:0,yMm:0},{xMm:1000,yMm:0},{xMm:0,yMm:1000}]},
      {operationType:'create_wall',typeName:'现浇混凝土墙',start:{xMm:0,yMm:0},end:{xMm:4000,yMm:0},heightMm:3000,thicknessMm:200}
    ]}]}]}},
    cadExpectations:{foundations:{raft:{areaM2:120,thicknessMm:500}}}
  });
  assert.equal(r.categories.roof.volumeM3,3);
  assert.equal(r.categories.rc_wall.volumeM3,2);
  assert.deepEqual(r.categories.foundation.levelVolumes,{});
  assert.equal(r.categories.foundation.volumeM3,60);
});

test('concave framing traces exclude the recess and reject an unsupported shortcut with both ends inside', () => {
  const plan = { t:'LWPOLYLINE', l:'BEAM', c:true, h:'P1',
    pts:[[0,0],[10000,0],[10000,8000],[7000,8000],[7000,3000],[3000,3000],[3000,8000],[0,8000]] };
  const single = reviewFrameEnclosure([plan],150);
  assert.equal(single.status,'single');
  assert.equal(single.largestAreaM2,60);
  assert.equal(single.referenceVolumeM3,9);
  const cross = reviewFrameEnclosure([plan,{t:'LINE',l:'BEAM',p1:[1000,6000],p2:[9000,6000],h:'B2'}],150);
  // A cross bar can create another closed area. If so its remaining
  // external span must be reflected in the new perimeter, not the old one.
  assert.ok(cross.status!=='single'||cross.largestAreaM2===72);
  const outside = reviewFrameEnclosure([plan,{t:'LINE',l:'BEAM',p1:[9000,1000],p2:[14000,1000],h:'B3'}],150);
  assert.equal(outside.status,'outlying_segments');
  assert.deepEqual(outside.outsideHandles,['B3']);
  assert.equal(outside.referenceVolumeM3,null);
  assert.equal(reviewFrameEnclosure([{...plan,c:false}],150).status,'open');
  assert.equal(reviewFrameEnclosure([{...plan,b:[0,0.12]}],150).referenceVolumeM3,null);
  assert.equal(reviewFrameEnclosure([plan,{...plan,pts:plan.pts.map(([x,y])=>[x+18000,y])}],150).status,'fragmented');
  const open = [...plan.pts.map((p,i)=>({t:'LINE',l:'BEAM',p1:p,p2:plan.pts[(i+1)%plan.pts.length]}))];
  open.at(-1).p2 = [0,20];
  assert.equal(reviewFrameEnclosure(open,150).referenceVolumeM3,null);
  const report = analyzeCadModelReview({
    structuralTakeoff:{slabTakeoff:{grossEnvelopeVolumeM3:12,netDeductedReferenceM3:10.8,byFloor:{'1F':12},
      frames:[{floorKey:'1F',envelopeAreaM2:80,thicknessMm:150,grossVolumeM3:12,enclosure:single}]}},
    modelBoq:{details:[{category:'OST_Floors',level:'1F',material:'混凝土',volumeM3:8.5}]}
  });
  assert.equal(report.quantityRows[3].cadVolumeM3,12);
  assert.equal(report.planEnclosures[0].modelFloorM3,8.5);
  assert.match(report.markdown,/80\.00 \| 60\.00 \| 1 \| 0 \| 150 \| 9\.00 \| 8\.50/);
  assert.match(strFromU8(unzipSync(buildCadModelReviewXlsxBuffer(report))['xl/workbook.xml']),/板与屋面外轮廓/);
});

test('pile circles inside a cap insert retain mixed diameters, reject chords and do not duplicate the parent', () => {
  const arc = (x,d,b=1)=>({t:'LWPOLYLINE',l:'PILE_DASH',fb:'CT2',h:'A',c:true,b:[b,b],
    pts:[[x-d/2,0],[x+d/2,0]]});
  const records=[{t:'INSERT',l:'PILE',b:'CT2',h:'A',p:[1000,0]},arc(0,600),arc(2000,800,-1),
    {...arc(3000,700),c:false},{...arc(5000,600),b:[-1,1]},
    {t:'LWPOLYLINE',l:'BASE',fb:'CT2',h:'A',c:true,pts:[[-1000,-1000],[3000,-1000],[3000,1000],[-1000,1000]]}];
  const options={pileLengthOverrideMm:10000,capHeightOverrideMm:1000};
  const get = rows => estimateStructuralConcreteFromCad(rows,options).foundationTakeoff;
  const f=get(records);
  assert.equal(f.pileCount,2);
  assert.deepEqual(f.pileCountsByDiameter,{600:1,800:1});
  assert.equal(f.capCount,1);
  assert.equal(f.volumeM3,15.85);
  assert.equal(get([...records].reverse()).volumeM3,f.volumeM3);
  assert.equal(get([records[0]]).pileCount,0);
  assert.equal(get([records[0]]).unresolvedCapBlocks.length,1);
  assert.equal(get([...records,arc(0,800)]).volumeM3,null);
  const alt = get([...records,{...records.at(-1),pts:[[-1000,-2000],[3000,-2000],[3000,2000],[-1000,2000]]}]);
  assert.equal(alt.capCount,1);
  assert.equal(alt.caps[0].shapeStatus,'multiple_outlines');
  assert.equal(alt.volumeM3,null);
});

test('cap takeoff measures rotated rectangles and never charges an open or curved bounding box', () => {
  const outline = {t:'LWPOLYLINE',l:'BASE',c:true,pts:[[0,0],[1600,1200],[1000,2000],[-600,800]]};
  const read = rows=>estimateStructuralConcreteFromCad(rows,{capHeightOverrideMm:1000}).foundationTakeoff;
  assert.equal(read([outline]).volumeM3,2);
  assert.equal(read([{...outline,c:false}]).volumeM3,null);
  assert.equal(read([{...outline,c:false,pts:[...outline.pts,[0,0]]}]).volumeM3,2);
  assert.equal(read([{...outline,b:[0,0.01,0,0]}]).volumeM3,null);
  const many=read(Array.from({length:503},(_,i)=>({...outline,pts:outline.pts.map(([x,y])=>[x+i*4000,y])})));
  assert.equal(many.caps.length,503);
  assert.equal(many.volumeM3,1006);
  const ambiguous=estimateStructuralConcreteFromCad([outline,{t:'TEXT',v:'承台厚1000mm，承台厚1200mm'}]).foundationTakeoff;
  assert.equal(ambiguous.volumeM3,null);
  assert.match(ambiguous.missingBasis.join(' '),/多值/);
});

test('pile matching uses a common plan translation, native diameters, and only the linked underside contact', async () => {
  const xy = [[0,0],[4200,0],[0,5300],[6200,3400]];
  const piles = xy.map(([x,y],i)=>({cx:x+900000,cy:y-120000,handle:'P'+i,sourceBlock:'CT1',diameterMm:700}));
  piles.push({cx:920000,cy:-100000,handle:'extra',diameterMm:700});
  const caps = piles.slice(0,4).map(p=>({...p,diameterMm:undefined,shapeStatus:'rectangle',
    outlines:[{widthMm:1800,depthMm:1800,rotationDegrees:0,boundsWidthMm:1800,boundsDepthMm:1800}]}));
  const details = xy.flatMap(([x,y],i)=>[0,1].map(cap=>({level:'B1',elementId:i+1+cap*10,
    category:'OST_StructuralFoundation',typeName:cap?'承台':'桩',volumeM3:1,
    boundsMm:{minXMm:x-(cap?900:350),maxXMm:x+(cap?900:350),minYMm:y-(cap?900:348.5),maxYMm:y+(cap?900:348.5)}})));
  const members = details.map(d=>({elementId:d.elementId,category:'Foundation',fineSolidCount:1,...d.boundsMm,
    topZMm:d.elementId>10?-1000:-2000,bottomZMm:d.elementId>10?-2000:-12000}));
  const foundationHeads = xy.map(([x,y],i)=>({elementId:i+1,centerXMm:x,centerYMm:y,diameterMm:i===2?750:700,
    topZMm:-2000,bottomZMm:-12000,sampleCount:9,incomplete:i===3,contactTargetIds:[i===1?11:i+11]}));
  const input = {modelBoq:{details},modelAudit:{architectureGeometryAudit:{steelGeometry:{members,foundationHeads,truncated:false}}},
    structuralTakeoff:{foundationTakeoff:{piles,caps,pileCount:5,capCount:4,volumeM3:null}}};
  const r = analyzeCadModelReview(input);
  const f = r.foundationMatching;
  assert.equal(f.pile.matched,4);
  assert.equal(f.pile.cadOnly,1);
  assert.equal(f.pile.differentSize,1);
  assert.equal(f.pile.sameDiameter,3);
  assert.equal(f.cap.matched,4);
  assert.equal(f.equalElevationCount,4);
  assert.equal(f.sampledContactCount,2);
  assert.equal(f.rows.find(x=>x.elementId===2).jointStatus,'contact_unverified');
  assert.equal(f.rows.find(x=>x.elementId===4).jointStatus,'contact_unverified');
  assert.deepEqual(f.rows.find(x=>x.handle==='extra').registeredXYMm,[20000,20000]);
  assert.match(strFromU8(unzipSync(buildCadModelReviewXlsxBuffer(r))['xl/workbook.xml']),/桩位与承台/);
  assert.match(r.markdown,/九点接触对应承台 2 根/);
  assert.equal((await runCadModelReview({...input,modelBoq:{...input.modelBoq,detailsTruncated:true}})).foundationMatching.registration.status,'unverified');
  const weak = analyzeCadModelReview({...input,modelBoq:{details:details.slice(0,4)}});
  assert.equal(weak.foundationMatching.registration.status,'unverified');
  assert.equal(weak.foundationMatching.pile.cadOnly,0);
});

test('partial scan and no architectural evidence cannot pass from empty defect arrays', () => {
  const input={modelBoq:{details:[]},cadExpectations:{concreteByCategory:{beam:{volumeM3:0}}}};
  const r=analyzeCadModelReview({...input,modelAudit:{ auditCoverage:{architectureGeometry:true,deepSteelGeometry:false},
    architectureGeometryAudit:{steelGeometry:{truncated:true,coverage:{candidateMemberCount:3210,collectedMemberCount:2000,
    structuralMemberCount:1200,examinedEndpointCount:0,stopReasons:['member_limit']},unknown:[]}} }});
  assert.equal(r.summary.geometryTruncated,true);
  assert.ok(r.findings.some(f=>f.code==='geometry_audit_truncated'));
  assert.match(r.markdown,/2000\/3210/);
  assert.match(r.markdown,/0\/2400/);
  assert.doesNotMatch(r.markdown,/未检出原生几何质量缺陷/);
  const absent=analyzeCadModelReview({...input,modelAudit:{auditCoverage:{architectureGeometry:false}}});
  assert.equal(absent.summary.geometryTruncated,null);
  assert.ok(absent.findings.some(f=>f.code==='geometry_audit_unavailable'));
  assert.notEqual(absent.overallStatus,'pass');
});

test('native openings, true gaps, uneven contact and uncertain projections have distinct status and counts', () => {
  const modelAudit={auditCoverage:{architectureGeometry:true,deepSteelGeometry:true},
    architectureGeometryAudit:{
      beamEndpointGapTotalCount:2,
      wallToWallEndpointGapTotalCount:110,
      wallToWallEndpointGaps:Array.from({length:100},(_,i)=>({ wallId:i+1,nearestWallId:i+101,endpoint:'end',clearGapMm:5 })),
      steelGeometry:{
        truncated:false,unknown:[{elementId:1,endpoint:'start',targetId:9,targetKind:'Wall',sampledMinimumMm:50,
          reasonCode:'non_bearing_wall',check:'Endpoint'}],
        structuralBeamEndpointGaps:[
          {beamId:10,endpoint:'end',nearestTargetId:1,nearestTargetKind:'Column',clearGapMm:5,sampledMaximumMm:6,evidence:'FineSolidTipVertexToFaceSample'},
          {beamId:11,endpoint:'start',nearestTargetId:2,nearestTargetKind:'Column',clearGapMm:0,sampledMaximumMm:45,evidence:'UnevenFaceContactCandidate'}
        ],
        spliceAlignmentCandidates:[{firstId:10,secondId:12,undersideStepMm:10,topStepMm:12,axisLateralOffsetMm:35}]
      }
    }};
  const modelBoq={details:[{elementId:1,level:'3F',category:'OST_StructuralFraming',typeName:'L_200x400',material:'混凝土 C25',volumeM3:1}]};
  const r=analyzeCadModelReview({modelBoq,modelAudit});
  assert.equal(r.auditSummary.defects.find(d=>d.key==='beamEndpointGapTotalCount').count,1);
  assert.equal(r.auditSummary.defects.find(d=>d.key==='unevenFaceContacts').count,1);
  assert.equal(r.elementAnomalies.filter(a=>a.type==='墙端未接缝隙').length,100);
  assert.equal(r.elementAnomalies.filter(a=>a.type==='端面间隙候选').length,1);
  assert.equal(r.elementAnomalies.find(a=>a.type==='端面局部接触待核').severity,'P1');
  assert.ok(r.elementAnomalies.some(a=>a.type==='相邻钢构件错台候选'));
  assert.equal(r.auditSummary.geometry.unknownByReason.non_bearing_wall,1);
  assert.match(r.markdown,/原生明细仅返回 100 处/);
  const xl=unzipSync(buildCadModelReviewXlsxBuffer(r));
  assert.match(strFromU8(xl['xl/workbook.xml']),/几何未判定明细/);
  const last=Object.entries(xl).filter(([n])=>n.startsWith('xl/worksheets/')).at(-1)[1];
  assert.match(strFromU8(last),/3F.*L_200x400.*非承重墙/);
});

test('deep review pins the request and rejects stale or missing native depth evidence', async () => {
  const calls=[];
  const read=async(method,params)=>{
    calls.push({method,params});
    if(method==='revit.context.get')return {document:{identity:'live',revision:0}};
    if(method==='revit.boq.extract')return {documentIdentity:'live',documentRevision:0,details:[],detailsTruncated:false};
    if(method==='revit.audit.run')return {documentIdentity:'live',documentRevision:0,auditCoverage:{deepSteelGeometry:true,architectureGeometry:true},
      architectureGeometryAudit:{steelGeometry:{truncated:false,unknown:[]}}};
    throw new Error('unexpected operation');
  };
  const result=await runCadModelReview({deepSteelGeometry:true},read);
  assert.deepEqual(calls.at(-1).params,{documentIdentity:'live',expectedRevision:0,auditScope:'architecture',deepSteelGeometry:true});
  assert.equal(result.auditSummary.geometry.deep,true);
  await assert.rejects(runCadModelReview({modelBoq:{documentIdentity:'doc',documentRevision:0,details:[]},
    modelAudit:{documentIdentity:'doc',documentRevision:1}}),/修订号不一致/);
  await assert.rejects(runCadModelReview({deepSteelGeometry:true,modelBoq:{details:[]},modelAudit:{}}),/覆盖证据/);
  await assert.rejects(runCadModelReview({deepSteelGeometry:true,includeNativeAudit:false},read),/原生审计/);
});

test('missing grades are not mistaken for a composite finish mask', () => {
  const r=summarizeModelConcrete({details:[
    {elementId:1,category:'OST_StructuralFraming',typeName:'L_200x400',material:'混凝土',volumeM3:5,level:'1F'}
  ]});
  assert.equal(r.byGrade.unspecified,5);
  assert.equal(r.byGrade.masked_by_finish_or_insulation,undefined);
});

test('member endpoint evidence preserves reversal, actual extents, unresolved contacts and missing datum', () => {
  const profile={elementId:1,category:'Framing',fineSolidCount:1,startMm:{x:3700,y:0,z:5000},endMm:{x:100,y:0,z:5000},
    minXMm:100,maxXMm:3700,minYMm:-100,maxYMm:100,bottomZMm:4400,topZMm:4870};
  const beam={floorKey:'2F',centerXMm:2000,centerYMm:0,widthMm:200,depthMm:600,dx:4000,dy:0,spanMm:4000,
    axisMm:[4000,0,0,0],sectionEvidenceSource:'direct_callout',topOffsetMm:-100};
  const input={
    modelLevels:[{name:'2F',elevationMm:5100}],
    cadLevelTable:{levels:[{floorKey:'2F',elevationMm:5100}]},
    structuralTakeoff:{beamTakeoff:{items:[beam]}},
    modelBoq:{details:[{elementId:1,category:'OST_StructuralFraming',level:'2F',material:'混凝土 C35',typeName:'L_200x600',
      boundsMm:{minXMm:0,maxXMm:4000,minYMm:-100,maxYMm:100,centerXMm:2000,centerYMm:0}}]},
    modelAudit:{architectureGeometryAudit:{steelGeometry:{members:[profile],truncated:false,
      coverage:{candidateMemberCount:1,collectedMemberCount:1,structuralMemberCount:1,examinedEndpointCount:2},
      unknown:[{elementId:1,endpoint:'end',check:'Endpoint',reasonCode:'non_bearing_wall',targetId:5}]}}}
  };
  const r=analyzeCadModelReview(input);
  assert.equal(r.memberEndpoints.oneUnknownCount,1);
  const pair=r.memberEndpoints.rows[0];
  assert.equal(pair.cadTopMm,5000);
  assert.equal(pair.topZMm,4870);
  assert.deepEqual(pair.ends.map(e=>e.insetMm),[300,100]);
  assert.deepEqual(pair.ends.map(e=>e.status),['no_finding','unknown']);
  const xl=unzipSync(buildCadModelReviewXlsxBuffer(r));
  assert.match(strFromU8(xl['xl/workbook.xml']),/梁柱两端与标高/);
  const sheet=Object.entries(xl).find(([n,b])=>n.startsWith('xl/worksheets/')&&strFromU8(b).includes('内退①'));
  assert.match(strFromU8(sheet[1]),/<autoFilter ref="A1:X2"\/>/);
  input.modelAudit.architectureGeometryAudit.steelGeometry.truncated=true;
  beam.sectionEvidenceSource='collinear_span_propagation';
  const other=analyzeCadModelReview(input).memberEndpoints.rows[0];
  assert.equal(other.cadTopMm,null);
  assert.equal(other.ends[0].status,'not_verified');
});

test('endpoint measurements separate axis location, solid trim, contact evidence and uncited level offsets', () => {
  const member = {elementId:9,category:'Framing',fineSolidCount:1,startMm:{x:3900,y:0,z:6200},endMm:{x:100,y:0,z:6200},
    minXMm:220,maxXMm:3900,minYMm:-100,maxYMm:100,bottomZMm:5600,topZMm:6200};
  const measurement={elementId:9,endpoint:'end',result:'sampled_contact',tipMinZMm:5600,tipMaxZMm:6200,
    projectedPointCount:4,tipPointCount:4,targetKind:'Column',targetId:33,sampledMinimumMm:0,sampledMaximumMm:0.1,
    solidInsetFromAxisMm:120};
  const pending={...measurement,endpoint:'start',result:'unknown',reasonCode:'floor_or_roof_only',targetKind:'Floor',
    projectedPointCount:2,solidInsetFromAxisMm:0,sampledMaximumMm:undefined};
  const steel={members:[member],truncated:false,coverage:{structuralMemberCount:1,examinedEndpointCount:2},
    unknown:[{...pending,check:'Endpoint'}],endpointMeasurements:[pending,measurement]};
  const input={
    modelLevels:[{name:'二层',elevationMm:5000}],
    structuralTakeoff:{beamTakeoff:{items:[0,10000,30000].map(x=>({floorKey:'2F',centerXMm:x+2000,centerYMm:0,
      widthMm:200,depthMm:600,dx:4000,dy:0,spanMm:4000,axisMm:[x,0,x+4000,0],sectionEvidenceSource:'direct_callout'}))}},
    modelBoq:{details:[0,10000,30000].map((x,i)=>({elementId:9+i,category:'OST_StructuralFraming',typeName:'B_200x600',
      level:'2F',material:'混凝土 C30',boundsMm:{minXMm:x,maxXMm:x+4000,minYMm:-100,maxYMm:100,centerXMm:x+2000,centerYMm:0}}))},
    modelAudit:{architectureGeometryAudit:{steelGeometry:steel}}
  };
  const result=analyzeCadModelReview(input);
  const r=result.memberEndpoints.rows.find(x=>x.elementId===9);
  assert.equal(r.elevationReview,'level_offset_unconfirmed');
  assert.deepEqual(r.axisOffsetsMm,[1200,1200]);
  assert.equal(r.cadTopMm,null);
  assert.deepEqual(r.ends.map(e=>e.axisInsetMm),[100,100]);
  assert.deepEqual(r.ends.map(e=>e.insetMm),[100,220]);
  assert.deepEqual(r.ends.map(e=>e.solidInsetFromAxisMm),[0,120]);
  assert.deepEqual(r.ends.map(e=>e.cadXYMm),[[4000,0],[0,0]]);
  assert.deepEqual(r.ends.map(e=>e.reviewAxisPosition),[true,false]);
  assert.equal(result.memberEndpoints.measuredEndpointCount,2);
  assert.equal(result.memberEndpoints.endpointCounts.sampled_contact,1);
  assert.equal(result.memberEndpoints.unverifiedCount,2);
  assert.equal(r.ends[1].targetId,33);
  assert.match(result.markdown,/梁标高待核/);
  const xml=unzipSync(buildCadModelReviewXlsxBuffer(result));
  const sheet=Object.entries(xml).find(([name,buf])=>name.startsWith('xl/worksheets/')&&strFromU8(buf).includes('轴线相对图示内退'));
  assert.match(strFromU8(sheet[1]),/轴线定位待核/);
  assert.match(strFromU8(sheet[1]),/采样点接触/);
  input.structuralTakeoff.beamTakeoff.items[0].absoluteTopElevationMm=6200;
  assert.equal(analyzeCadModelReview(input).memberEndpoints.elevationReviewCount,0);
  for (const records of [[measurement,measurement],[{...measurement,projectedPointCount:2}],[],[{...measurement,sampledMaximumMm:25}]]) {
    steel.endpointMeasurements=records;
    const edited=analyzeCadModelReview(input).memberEndpoints.rows.find(x=>x.elementId===9);
    assert.equal(edited.ends[1].status,'not_verified');
  }
});

test('deep review uses the project datum for levels, not survey-relative display coordinates', async () => {
  const result=await runCadModelReview({includeNativeAudit:false,cadLevelTable:{levels:[{floorKey:'2F',elevationMm:5000}]}},
    async method=>method==='revit.context.get'
      ? {document:{identity:'doc',revision:0},levels:[{name:'2F',elevationMm:126000}]}
      : {documentIdentity:'doc',documentRevision:0,levels:[{name:'2F',elevationMm:5000}],details:[]});
  assert.equal(result.levelReview.rows[0].status,'match');
  assert.equal(result.levelReview.rows[0].modelElevationMm,5000);
  assert.equal(compareLevels([{name:'1F',elevationMm:null}],[{floorKey:'1F',elevationMm:0}]).rows[0].modelElevationMm,null);
});

test('explicit steel members remain visible in native audit but cannot consume a concrete beam pairing', () => {
  const model=(elementId, familyName, typeName, material) => ({elementId,level:'2F',category:'OST_StructuralFraming',
    familyName,typeName,material,lengthM:4,volumeM3:0.4,
    boundsMm:{centerXMm:1000,centerYMm:1000,minXMm:-1000,maxXMm:3000,minYMm:900,maxYMm:1100}});
  const steel=model(1,'热轧H型钢','H400x200','钢材 Q355');
  const concrete=model(2,'混凝土矩形梁','KL_200x600_C35','现浇混凝土');
  const input={
    modelBoq:{details:[steel,concrete]},
    modelAudit:{architectureGeometryAudit:{steelGeometry:{truncated:false,unknown:[]}}},
    structuralTakeoff:{beamTakeoff:{items:[{floorKey:'2F',centerXMm:1000,centerYMm:1000,
      widthMm:200,depthMm:600,spanMm:4000,dx:4000,dy:0,explicitSection:true}]}}
  };
  const review=analyzeCadModelReview(input);
  assert.equal(review.elementMatching.beams.totalRevit,1);
  assert.equal(review.elementMatching.beams.matchedPairs[0].elementId,2);
  assert.equal(review.elementMatching.beams.sectionMismatchCount,0);
  assert.equal(review.memberEndpoints.rows.find(r=>r.elementId===1).sectionStatus,'steel_separate');
  assert.equal(review.steelMembersInConcreteCats.length,1);
  assert.equal(review.modelByGrade.C35,0.4);
  assert.equal(review.elementAnomalies.find(a=>a.elementId===1).severity,'P1');
  input.modelAudit.architectureGeometryAudit.structuralFamilyMismatches=[{elementId:1}];
  input.modelAudit.architectureGeometryAudit.structuralFamilyMismatchTotalCount=1;
  const wrong=analyzeCadModelReview(input);
  assert.equal(wrong.elementAnomalies.find(a=>a.elementId===1).severity,'P0');
  assert.equal(wrong.overallStatus,'fail_review_required');
  assert.equal(classifyModelElement({...concrete,materialBreakdownSource:'native_material_takeoff',concreteVolumeM3:null}).volumeM3,0.4);
});

test('duplicate file, directory and cached geometry inputs contribute once, stale caches do not mask good ones', async () => {
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'geometry-reuse-'));
  try {
    const dwgPath=path.join(base,'source.dwg');
    const source=Buffer.from('AC1018 TEST');
    const bytes=Buffer.from(JSON.stringify({t:'TEXT',l:'TEXT',p:[0,0],v:'一层结构平面图'})+'\n');
    const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
    await fs.writeFile(dwgPath,source);
    for (const [i,kind] of ['timed_out','corrupt','valid'].entries()) {
      const dir=path.join(base,'cache','cad-preflight-'+String(i).repeat(32));
      await fs.mkdir(dir,{recursive:true});
      await fs.writeFile(path.join(dir,'manifest.json'),JSON.stringify({
        sourceSha256Before:sha(source),sourceSha256After:sha(source),status:'cad-preflight-complete-review-logs',
        timedOut:kind==='timed_out',consoleExitCode:0,artifacts:{'geometry.jsonl':{bytes:bytes.length,sha256:sha(bytes)}}
      }));
      await fs.writeFile(path.join(dir,'geometry.jsonl'),kind==='corrupt'?Buffer.alloc(bytes.length):bytes);
    }
    const copy=path.join(base,'copy.jsonl');
    await fs.writeFile(copy,bytes);
    const r=await loadCadTakeoffFromPaths({cadFiles:[dwgPath,copy],cadInputDir:base,
      cacheRoots:[path.join(base,'cache')],allowLocalFs:true});
    assert.equal(r.cacheHits.length,1);
    assert.equal(path.basename(path.dirname(r.cacheHits[0].geometryJsonlPath)),'cad-preflight-'+'2'.repeat(32));
    assert.equal(r.duplicateFiles.filter(x=>x.reason==='duplicate_geometry').length,1);
    assert.equal(r.duplicateFiles.filter(x=>x.reason==='duplicate_input_path').length,2);
    assert.deepEqual(r.skippedFiles,[]);
    // Also verify passing a directory directly inside cadFiles expands and deduplicates cleanly
    const dirInFiles = await loadCadTakeoffFromPaths({ cadFiles: [base, copy], cacheRoots: [path.join(base, 'cache')], allowLocalFs: true });
    assert.equal(dirInFiles.duplicateFiles.filter(x => x.reason === 'duplicate_input_path').length, 1);
    assert.equal(dirInFiles.duplicateFiles.filter(x => x.reason === 'duplicate_geometry').length, 1);
    assert.deepEqual(dirInFiles.skippedFiles, []);
    // Unrecognized/arch_plan CAD roles are surfaced in ignoredFiles instead of silently dropped
    const archPlan = path.join(base, 'arch-plan.jsonl');
    await fs.writeFile(archPlan, JSON.stringify({ t: 'TEXT', l: 'TEXT', p: [0, 0], v: '首层建筑平面图' }) + '\n' +
      JSON.stringify({ t: 'LINE', l: 'WALL', p1: [0, 0], p2: [6000, 0] }) + '\n');
    const withIgnored = await loadCadTakeoffFromPaths({ cadFiles: [archPlan], allowLocalFs: true });
    assert.equal(withIgnored.ignoredFiles.length, 1);
    assert.equal(withIgnored.skippedFiles.length, 0);
  } finally {
    await fs.rm(base,{recursive:true,force:true});
  }
});

test('concrete takeoff parses column/foundation grades, pile diameter, polyline shear walls, floor-range column plans and ROOF_MR', () => {
  const notes = parseStructuralDesignNotes([
    { t: 'TEXT', v: '框架柱混凝土强度等级均为C40，基础混凝土强度等级C35，有效桩径Φ800mm，桩长18m，承台高1200mm' }
  ]);
  assert.equal(notes.defaultConcreteGrades.column, 'C40');
  assert.equal(notes.defaultConcreteGrades.foundation, 'C35');
  assert.equal(notes.pileDiameterMm, 800);
  assert.equal(notes.pileLengthMm, 18000);
  assert.equal(notes.capHeightMm, 1200);

  const walls = extractRcWallsFromLayer([
    { t: 'LWPOLYLINE', l: 'S_WALL', closed: true, pts: [[0, 0], [4000, 0], [4000, 300], [0, 300]] },
    { t: 'LINE', l: '剪力墙', p1: [8000, 0], p2: [8000, 3000] },
    { t: 'LINE', l: '剪力墙', p1: [8250, 0], p2: [8250, 3000] }
  ]);
  assert.equal(walls.length, 2);
  assert.ok(walls.some(w => w.orientation === 'H' && w.thicknessMm === 300 && w.lengthMm === 4000));
  assert.ok(walls.some(w => w.orientation === 'V' && w.thicknessMm === 250 && w.lengthMm === 3000));

  assert.equal(normalizeReviewFloorKey('ROOF_MR'), 'MRF');
  const grossStar = summarizeModelConcrete({
    details: [{ elementId: 1, category: 'OST_StructuralFraming', level: '1F', typeName: 'KL_200*500_C30', material: '现浇混凝土', lengthM: 10, volumeM3: 0.8 }]
  });
  assert.equal(grossStar.byCategory.beam.grossVolumeM3, 1);

  // Markdown table escapes pipe characters and newlines cleanly
  const rev = analyzeCadModelReview({
    modelLevels: [{ id: 1, name: '1F | 夹层', elevationMm: 0 }],
    modelBoq: { details: [{ elementId: 1, category: 'OST_StructuralFraming', level: '1F | 夹层', typeName: 'KL | 200x500', material: '热轧H型钢', volumeM3: 1 }] }
  });
  assert.doesNotMatch(rev.markdown, /\| KL \| 200x500/);
  assert.match(rev.markdown, /KL ｜ 200x500/);

  // Foundation cap volume computes from cap widthMm/depthMm when capHeightOverrideMm is supplied
  const foundationTakeoff = estimateStructuralConcreteFromCad([
    { t: 'LWPOLYLINE', l: 'BASE', closed: true, pts: [[0, 0], [2000, 0], [2000, 2000], [0, 2000]] },
    { t: 'TEXT', l: 'TEXT', p: [1000, 1000], v: 'CT1 承台高1000mm' }
  ]).foundationTakeoff;
  assert.equal(foundationTakeoff.capCount, 1);
  assert.equal(foundationTakeoff.volumeM3, 4);

  // Column plan floor ranges (e.g. 1~3层柱平法施工图) bind across all floors in the range
  const colPlan = estimateStructuralConcreteFromCad([
    { t: 'TEXT', l: 'TEXT', p: [5000, -1000], v: '1~3层柱平法施工图' },
    { t: 'LINE', l: 'AXIS', p1: [0, 0], p2: [12000, 0] },
    { t: 'LINE', l: 'AXIS', p1: [0, 8000], p2: [12000, 8000] },
    { t: 'LWPOLYLINE', l: 'COLU', closed: true, pts: [[0, 0], [500, 0], [500, 500], [0, 500]] },
    { t: 'LWPOLYLINE', l: 'COLU', closed: true, pts: [[8000, 0], [8500, 0], [8500, 500], [8000, 500]] },
    { t: 'LWPOLYLINE', l: 'COLU', closed: true, pts: [[0, 8000], [500, 8000], [500, 8500], [0, 8500]] },
    { t: 'LWPOLYLINE', l: 'COLU', closed: true, pts: [[8000, 8000], [8500, 8000], [8500, 8500], [8000, 8500]] }
  ], {
    levelTable: {
      levels: [
        { floorKey: '1F', elevationMm: 0, heightToNextMm: 4000 },
        { floorKey: '2F', elevationMm: 4000, heightToNextMm: 4000 },
        { floorKey: '3F', elevationMm: 8000, heightToNextMm: 4000 },
        { floorKey: 'RF', elevationMm: 12000 }
      ]
    }
  });
  assert.deepEqual(colPlan.columnTakeoff.frames[0].floorKeys, ['1F', '2F', '3F']);
  assert.equal(colPlan.columnTakeoff.instanceCount, 12);
  assert.equal(colPlan.columnTakeoff.grossVolumeM3, 12);
});
