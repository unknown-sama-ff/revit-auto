import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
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
    assert.equal(calls.filter(c => c.method === 'revit.boq.extract').length, 7);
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
