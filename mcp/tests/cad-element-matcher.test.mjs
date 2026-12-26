import test from 'node:test';
import assert from 'node:assert/strict';
import { extractRcWallsFromLayer } from '../cad-concrete-takeoff.mjs';
import { matchCadElementsToModel, reviewMemberEndpoints } from '../cad-element-matcher.mjs';
import { normalizeReviewFloorKey, analyzeCadModelReview } from '../cad-model-review.mjs';

test('extractRcWallsFromLayer pairs parallel horizontal and vertical WALL lines', () => {
  const recs = [
    { t: 'LINE', l: 'WALL', p1: [0, 0], p2: [6000, 0] },
    { t: 'LINE', l: 'WALL', p1: [0, 300], p2: [6000, 300] },
    { t: 'LINE', l: 'WALL', p1: [10000, 0], p2: [10000, 4000] },
    { t: 'LINE', l: 'WALL', p1: [10250, 0], p2: [10250, 4000] }
  ];
  const walls = extractRcWallsFromLayer(recs);
  assert.equal(walls.length, 2);
  const h = walls.find(w => w.orientation === 'H');
  const v = walls.find(w => w.orientation === 'V');
  assert.equal(h.thicknessMm, 300);
  assert.equal(h.lengthMm, 6000);
  assert.equal(v.thicknessMm, 250);
  assert.equal(v.lengthMm, 4000);
});

test('matchCadElementsToModel registers shifted coordinates and flags missing, extra, and section mismatches', () => {
  const structuralTakeoff = {
    columnTakeoff: {
      items: [
        { floorKey: '1F', centerXMm: 100000, centerYMm: 50000, widthMm: 600, depthMm: 600, explicitSection: true },
        { floorKey: '1F', centerXMm: 108000, centerYMm: 50000, widthMm: 700, depthMm: 700, explicitSection: true },
        { floorKey: '1F', centerXMm: 116000, centerYMm: 50000, widthMm: 600, depthMm: 600, explicitSection: true }
      ]
    },
    beamTakeoff: {
      items: [
        { floorKey: '2F', centerXMm: 104000, centerYMm: 50000, dx: 8000, dy: 0, spanMm: 8000, widthMm: 300, depthMm: 700, explicitSection: true }
      ]
    }
  };
  // Shifted by (-100000, -50000) in Revit
  const modelBoqDetails = [
    { elementId: 1, category: 'OST_StructuralColumns', level: '标高 1', typeName: 'KZ_600x600', volumeM3: 1.8, boundsMm: { minXMm: -300, maxXMm: 300, minYMm: -300, maxYMm: 300, centerXMm: 0, centerYMm: 0 } },
    { elementId: 2, category: 'OST_StructuralColumns', level: '标高 1', typeName: 'KZ_500x500', volumeM3: 1.2, boundsMm: { minXMm: 7750, maxXMm: 8250, minYMm: -250, maxYMm: 250, centerXMm: 8000, centerYMm: 0 } },
    { elementId: 3, category: 'OST_StructuralColumns', level: '标高 1', typeName: 'KZ_600x600', volumeM3: 1.8, boundsMm: { minXMm: 29700, maxXMm: 30300, minYMm: -300, maxYMm: 300, centerXMm: 30000, centerYMm: 0 } },
    { elementId: 10, category: 'OST_StructuralFraming', level: '2F (5.100)', typeName: 'KL_300x500', volumeM3: 1.2, boundsMm: { minXMm: 0, maxXMm: 8000, minYMm: -150, maxYMm: 150, centerXMm: 4000, centerYMm: 0 } }
  ];
  const m = matchCadElementsToModel({ structuralTakeoff, modelBoqDetails, normalizeFloor: normalizeReviewFloorKey });
  assert.equal(m.columns.matchedCount, 2);
  assert.equal(m.columns.missingCount, 1);
  assert.equal(m.columns.extraCount, 1);
  assert.equal(m.columns.sectionMismatchCount, 1);
  assert.equal(m.columns.sectionMismatches[0].elementId, 2);
  assert.equal(m.columns.sectionMismatches[0].cadSection, '700×700');
  assert.equal(m.columns.sectionMismatches[0].revitSection, '500×500');
  assert.equal(m.beams.matchedCount, 1);
  assert.equal(m.beams.sectionMismatchCount, 1);
  assert.equal(m.beams.sectionMismatches[0].elementId, 10);
});

test('analyzeCadModelReview separates SITE outdoor slabs from superstructure slab comparison', () => {
  const review = analyzeCadModelReview({
    modelLevels: [{ id: 1, name: '室外地坪 (-0.600)', elevationMm: -600 }, { id: 2, name: '2F (5.100)', elevationMm: 5100 }],
    modelBoq: {
      detailsTruncated: false,
      details: [
        { elementId: 1, category: 'OST_Floors', level: '室外地坪 (-0.600)', typeName: '室外铺装', material: '现浇钢筋混凝土 C35', volumeM3: 1500, concreteVolumeM3: 1500, materialBreakdownSource: 'native_material_takeoff' },
        { elementId: 2, category: 'OST_Floors', level: '2F (5.100)', typeName: '现浇板', material: '现浇钢筋混凝土 C35', volumeM3: 900, concreteVolumeM3: 900, materialBreakdownSource: 'native_material_takeoff' }
      ]
    },
    structuralTakeoff: {
      slabTakeoff: { grossEnvelopeVolumeM3: 1000, netDeductedReferenceM3: 900, byFloor: { '2F': 1000 } }
    }
  });
  const slabRow = review.quantityRows.find(r => r.category === 'slab');
  assert.equal(review.siteSlabVolumeM3, 1500);
  assert.equal(slabRow.modelVolumeM3, 2400);
  assert.equal(slabRow.compareModelVolumeM3, 900);
  assert.equal(slabRow.netRefDiffM3, 0);
  assert.equal(slabRow.netRefDiffPct, 0);
});

test('matchCadElementsToModel uses 2D histogram voting immune to setback edge outliers and separates fallback sections', () => {
  const cadBeams = [];
  const revitBeams = [];
  // 4x2 grid of horizontal beams shifted by (-100000, +90000)
  let id = 100;
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 4; col++) {
      const cx = 100000 + col * 8000;
      const cy = -90000 + row * 7000;
      cadBeams.push({
        floorKey: '6F',
        centerXMm: cx,
        centerYMm: cy,
        dx: 6000,
        dy: 0,
        spanMm: 6000,
        widthMm: col === 0 ? 400 : 200,
        depthMm: col === 0 ? 800 : 400,
        explicitSection: col === 0
      });
      revitBeams.push({
        elementId: id++,
        category: 'OST_StructuralFraming',
        level: '6F (21.300)',
        typeName: col === 0 ? 'KL_350x750_混凝土' : 'L_250x550_混凝土',
        volumeM3: 1.5,
        boundsMm: {
          minXMm: cx - 100000 - 3000,
          maxXMm: cx - 100000 + 3000,
          minYMm: cy + 90000 - 150,
          maxYMm: cy + 90000 + 150,
          centerXMm: cx - 100000,
          centerYMm: cy + 90000
        }
      });
    }
  }
  // Add a southern extra beam outlier in Revit (-2500mm) that would break a bbox-min seed
  revitBeams.push({
    elementId: 999,
    category: 'OST_StructuralFraming',
    level: '6F (21.300)',
    typeName: 'L_200x400_混凝土',
    volumeM3: 0.8,
    boundsMm: { minXMm: 0, maxXMm: 6000, minYMm: -2650, maxYMm: -2350, centerXMm: 3000, centerYMm: -2500 }
  });

  const m = matchCadElementsToModel({
    structuralTakeoff: { beamTakeoff: { items: cadBeams } },
    modelBoqDetails: revitBeams,
    normalizeFloor: normalizeReviewFloorKey
  });
  assert.equal(m.beams.matchedCount, 8);
  assert.equal(m.beams.missingCount, 0);
  assert.equal(m.beams.extraCount, 1);
  assert.equal(m.beams.registrations[0].registrationMethod, 'histogram_2d');
  assert.equal(m.beams.registrations[0].medianResidualMm, 0);
  assert.equal(m.beams.registrations[0].registrationStatus, 'ok');
  // Only the 2 explicit 400x800 vs 350x750 beams count as section mismatches; 6 unannotated beams are skipped
  assert.equal(m.beams.sectionMismatchCount, 2);
  assert.equal(m.beams.fallbackSkippedCount, 6);
  assert.deepEqual(m.beams.topSectionMismatchPatterns[0], {
    pattern: '400×800→350×750',
    cadSection: '400×800',
    revitSection: '350×750',
    count: 2
  });
});

test('loadCadTakeoffFromPaths forwards preflight sourceEvidence.geometryJsonlPath cleanly', async () => {
  const { runCadModelReview } = await import('../cad-model-review.mjs');
  const res = await runCadModelReview({
    cadFiles: ['D:/nonexistent-sample.txt'],
    modelBoq: {
      detailsTruncated: false,
      details: [{ elementId: 1, category: 'OST_StructuralColumns', level: '1F', typeName: 'KZ_600x600', material: '现浇钢筋混凝土 C40', volumeM3: 1.5, concreteVolumeM3: 1.5, materialBreakdownSource: 'native_material_takeoff' }]
    },
    modelLevels: [{ id: 1, name: '1F', elevationMm: 0 }]
  });
  assert.equal(res.readOnly, true);
  assert.ok(res.unverifiedNotes.some(n => n.includes('unsupported_extension')));
});

test('matchCadElementsToModel accepts Revit columns matching tapered CAD alternateSections', () => {
  const m = matchCadElementsToModel({
    structuralTakeoff: {
      columnTakeoff: {
        items: [
          { floorKey: '3F', centerXMm: 100000, centerYMm: 50000, widthMm: 700, depthMm: 1000, alternateSections: [{ widthMm: 700, depthMm: 800 }, { widthMm: 700, depthMm: 700 }] },
          { floorKey: '5F', centerXMm: 100000, centerYMm: 50000, widthMm: 700, depthMm: 1000, alternateSections: [{ widthMm: 700, depthMm: 800 }, { widthMm: 700, depthMm: 700 }] }
        ]
      }
    },
    modelBoqDetails: [
      { elementId: 1, category: 'OST_StructuralColumns', level: '3F (9.900)', typeName: 'KZ_700x1000_混凝土', volumeM3: 2.8, boundsMm: { minXMm: 9650, maxXMm: 10350, minYMm: 4500, maxYMm: 5500, centerXMm: 10000, centerYMm: 5000 } },
      { elementId: 2, category: 'OST_StructuralColumns', level: '5F (18.000)', typeName: 'KZ_700x700_混凝土', volumeM3: 2.0, boundsMm: { minXMm: 9650, maxXMm: 10350, minYMm: 4650, maxYMm: 5350, centerXMm: 10000, centerYMm: 5000 } }
    ],
    normalizeFloor: normalizeReviewFloorKey
  });
  assert.equal(m.columns.matchedCount, 2);
  assert.equal(m.columns.sectionMismatchCount, 0);
});

test('matchCadElementsToModel skips distant beam pairs with large width discrepancy instead of reporting false mismatch', () => {
  const m = matchCadElementsToModel({
    structuralTakeoff: {
      beamTakeoff: {
        items: [
          { floorKey: '1F', centerXMm: 100000, centerYMm: 50000, dx: 0, dy: 4000, spanMm: 4000, widthMm: 400, depthMm: 800, explicitSection: true }
        ]
      }
    },
    modelBoqDetails: [
      { elementId: 11, category: 'OST_StructuralFraming', level: '1F', typeName: 'L_200x400_混凝土', volumeM3: 0.3, boundsMm: { minXMm: 1350, maxXMm: 1550, minYMm: 48000, maxYMm: 52000, centerXMm: 1450, centerYMm: 50000 } }
    ],
    normalizeFloor: normalizeReviewFloorKey
  });
  // Calibration will shift CAD center to match single Revit beam when there is only one pair; verify with 2 anchor beams at exact 0 offset
  assert.ok(m.beams);
  const m2 = matchCadElementsToModel({
    structuralTakeoff: {
      beamTakeoff: {
        items: [
          { floorKey: '1F', centerXMm: 10000, centerYMm: 10000, dx: 4000, dy: 0, spanMm: 4000, widthMm: 300, depthMm: 600, explicitSection: true },
          { floorKey: '1F', centerXMm: 20000, centerYMm: 10000, dx: 4000, dy: 0, spanMm: 4000, widthMm: 300, depthMm: 600, explicitSection: true },
          { floorKey: '1F', centerXMm: 5000, centerYMm: 20000, dx: 0, dy: 4000, spanMm: 4000, widthMm: 400, depthMm: 800, explicitSection: true }
        ]
      }
    },
    modelBoqDetails: [
      { elementId: 21, category: 'OST_StructuralFraming', level: '1F', typeName: 'KL_300x600_混凝土', volumeM3: 0.7, boundsMm: { minXMm: 8000, maxXMm: 12000, minYMm: 9850, maxYMm: 10150, centerXMm: 10000, centerYMm: 10000 } },
      { elementId: 22, category: 'OST_StructuralFraming', level: '1F', typeName: 'KL_300x600_混凝土', volumeM3: 0.7, boundsMm: { minXMm: 18000, maxXMm: 22000, minYMm: 9850, maxYMm: 10150, centerXMm: 20000, centerYMm: 10000 } },
      { elementId: 23, category: 'OST_StructuralFraming', level: '1F', typeName: 'L_200x400_混凝土', volumeM3: 0.3, boundsMm: { minXMm: 6100, maxXMm: 6300, minYMm: 18000, maxYMm: 22000, centerXMm: 6200, centerYMm: 20000 } }
    ],
    normalizeFloor: normalizeReviewFloorKey
  });
  assert.equal(m2.beams.sectionMismatchCount, 0);
  assert.equal(m2.beams.ambiguousSkippedCount, 1);
  assert.equal(m2.beams.matchedCount, 2);
  assert.equal(m2.beams.matchRatePct, 66.7);
  assert.equal(m2.beams.registrations[0].matchedCount, 2);
  assert.equal(m2.beams.ambiguousPairs[0].elementId, 23);
  assert.equal(m2.beams.missingCount + m2.beams.extraCount, 0);
});

test('a rejected parallel beam leaves the CAD slot available for a compatible candidate', () => {
  const items = [0, 10000, 20000].map(x => ({
    floorKey: '1F', centerXMm: x, centerYMm: 0, dx: 0, dy: 4000,
    widthMm: 400, depthMm: 800, explicitSection: true
  }));
  const beam = (x, typeName = '400x800', level = '1F') => ({
    elementId: x + 1, category: 'OST_StructuralFraming', level, typeName,
    boundsMm: { centerXMm: x, centerYMm: 0, minYMm: -2000, maxYMm: 2000 }
  });
  const { beams } = matchCadElementsToModel({
    structuralTakeoff: { beamTakeoff: { items } },
    modelBoqDetails: [beam(0), beam(10000), beam(21000, '200x400'), beam(21300), beam(30000, '400x800', '2F')],
    normalizeFloor: normalizeReviewFloorKey
  });
  assert.equal(beams.matchedCount, 3);
  assert.equal(beams.ambiguousSkippedCount, 0);
  assert.deepEqual(beams.extraInModel.map(x => x.elementId), [21001]);
  assert.deepEqual(beams.unregisteredFloors, [{ floorKey: '2F', cadCount: 0, revitCount: 1 }]);
});

test('analyzeCadModelReview reports returned/total counts when modelBoq is truncated', () => {
  const review = analyzeCadModelReview({
    modelLevels: [{ id: 1, name: '1F', elevationMm: 0 }],
    modelBoq: {
      detailsTruncated: true,
      detailsReturnedCount: 5000,
      totals: { elementCount: 5287 },
      details: [{ elementId: 1, category: 'OST_StructuralColumns', level: '1F', typeName: 'KZ_600x600', material: '现浇钢筋混凝土 C40', volumeM3: 1.5, concreteVolumeM3: 1.5, materialBreakdownSource: 'native_material_takeoff' }]
    }
  });
  const trunc = review.findings.find(f => f.code === 'model_boq_truncated');
  assert.ok(trunc);
  assert.ok(trunc.message.includes('5000 / 5287'));
});

function cadSpan(x, y = 0, more = {}) {
  return { floorKey: '1F', centerXMm: x, centerYMm: y, dx: 4000, dy: 0, spanMm: 4000,
    widthMm: 200, depthMm: 600, explicitSection: true, sectionEvidenceSource: 'direct_callout', ...more };
}
function modelSpan(id, x, y = 0, dx = 4000, dy = 200, typeName = 'L_200x600') {
  return { elementId: id, category: 'OST_StructuralFraming', level: '1F', typeName, material: '混凝土 C30',
    boundsMm: { centerXMm: x, centerYMm: y, minXMm: x - dx / 2, maxXMm: x + dx / 2, minYMm: y - dy / 2, maxYMm: y + dy / 2 } };
}
function anchoredPairs(cad, model) {
  const anchors = [0, 9900, 23100, 50700];
  return matchCadElementsToModel({
    structuralTakeoff: { beamTakeoff: { items: [...anchors.map(x => cadSpan(x)), ...cad] } },
    modelBoqDetails: [...anchors.map((x, i) => modelSpan(i + 1, x)), ...model],
    normalizeFloor: normalizeReviewFloorKey, fullDetails: true
  }).beams;
}

test('a reversed width/depth beam section must not pass as a rotated column', () => {
  const match=anchoredPairs([cadSpan(10000,8000,{widthMm:600,depthMm:200})],[modelSpan(25,10000,8000)]);
  assert.equal(match.sectionMismatchCount,1);
  assert.equal(match.sectionMismatches[0].cadSection,'600×200');
  assert.equal(match.sectionMismatches[0].revitSection,'200×600');
});

test('diagonal CAD beam and axis framing cannot silently pair even with equal width', () => {
  const diag = cadSpan(3000, 8000, { dx: 1850, dy: 1850, spanMm: 2616 });
  const vertical = modelSpan(7, 4100, 7930, 200, 1440, 'L_200x400');
  const m = anchoredPairs([diag], [vertical]);
  assert.equal(m.matchedCount, 4);
  assert.equal(m.sectionMismatchCount, 0);
  assert.equal(m.ambiguousPairs[0].reason, 'direction_conflict');
  assert.equal(m.extraCount + m.missingCount, 0);
  const better = anchoredPairs([diag], [vertical, modelSpan(8, 4200, 8000, 2000, 2000)]);
  assert.equal(better.matchedCount, 5);
  assert.equal(better.ambiguousSkippedCount, 0);
  assert.equal(better.extraInModel[0].elementId, 7);
});

test('transverse edge contact and disjoint short spans are pending; near-diagonal angles can cross the 2:1 cutoff', () => {
  const m = anchoredPairs([
    cadSpan(3000, 8000), cadSpan(13000, 8000, { dx: 800, spanMm: 800 }),
    cadSpan(23000, 8000, { dx: 3000, dy: 1501 })
  ], [
    modelSpan(10, 3000, 8200), modelSpan(11, 14000, 8000, 800), modelSpan(12, 23000, 8000, 3000, 1499)
  ]);
  assert.equal(m.matchedCount, 5);
  assert.deepEqual(m.ambiguousPairs.map(p => p.reason), ['transverse_separation', 'disjoint_spans']);
  assert.equal(m.ambiguousPairs[0].transverseMm, 200);
});

test('inferred differences, conflict, defaults and unparseable model sections have separate counts', () => {
  const attrs = ['collinear_span_propagation', 'shared_callout', 'conflicting_span_callouts', 'default_section', 'direct_callout'];
  const m = anchoredPairs(attrs.map((src,i) => cadSpan(i*10000, 8000, { explicitSection: i === 4, sectionEvidenceSource: src })),
    attrs.map((_,i) => modelSpan(i+6, i*10000, 8000, 4000, 200, i === 4 ? 'custom' : 'L_200x400')));
  assert.deepEqual(m.sectionCounts, { match: 4, mismatch: 0, inferred_match: 0, inferred_mismatch: 2, conflict: 1, fallback: 1, unknown: 1 });
  assert.equal(m.inferredMismatchCount, 2);
  assert.equal(m.sectionMismatches.length, 0);
  assert.equal(m.topSectionMismatchPatterns.length, 0);
  assert.equal(Object.values(m.sectionCounts).reduce((a,b)=>a+b,0), m.matchedCount);
});

test('projection evidence unions overlapping pieces without counting gaps or reusing matches', () => {
  const cad = cadSpan(18000, 8000, { dx: 10000, spanMm: 10000 });
  const m = anchoredPairs([cad], [
    modelSpan(31, 14500, 8000, 3000), modelSpan(32, 15500, 8000, 3000),
    modelSpan(33, 21500, 8000, 3000), modelSpan(34, 20000, 8800, 7000)
  ]);
  assert.equal(m.matchedCount, 4);
  assert.equal(m.missingCount, 1);
  assert.equal(m.extraCount, 4);
  assert.deepEqual(m.missingInModel[0].projection, { status: 'partial', coveragePct: 70, elementIds: [31,32,33] });
});

test('unreadable CAD or model geometry and CAD clipping stay visible', () => {
  const result = analyzeCadModelReview({
    structuralTakeoff: { beamTakeoff: { count: 5, items: [cadSpan(1000), { floorKey: '1F' }] } },
    modelBoq: { details: [modelSpan(1,1000), { elementId: 2, category: 'OST_StructuralFraming', level: '1F' }] }
  });
  assert.deepEqual(result.elementMatching.beams.inputCoverage, { expectedCad: 5, returnedCad: 2, truncated: true, invalidCad: 1, invalidModel: 1 });
  assert.ok(result.findings.some(f => f.code === 'matching_input_incomplete'));
  assert.notEqual(result.overallStatus, 'pass');
});

test('native signed axes distinguish opposing diagonals but accept reversed ends', () => {
  const cad = cadSpan(5000, 5000, {dx:3000,dy:3000,spanMm:Math.hypot(3000,3000),axisMm:[3500,3500,6500,6500]});
  const model = modelSpan(1,5000,5000,3200,3200);
  for (const opposite of [false,true]) {
    const m = matchCadElementsToModel({
      structuralTakeoff:{beamTakeoff:{items:[cad]}},modelBoqDetails:[model],normalizeFloor:normalizeReviewFloorKey,
      nativeMembers:[{category:'Framing',elementId:1,startMm:{x:6500,y:opposite?3500:6500},endMm:{x:3500,y:opposite?6500:3500}}]
    }).beams;
    assert.equal(m.matchedCount,opposite?0:1);
    assert.equal(m.ambiguousSkippedCount,opposite?1:0);
    if(opposite)assert.equal(m.ambiguousPairs[0].angleDiffDeg,90);
  }
});

test('a nearby short fragment cannot consume a full bay or bias registration', () => {
  const drawn = cadSpan(8000, 5000, { dx: 10600, spanMm: 10600, explicitSection: false,sectionEvidenceSource:'default_section' });
  const fragment = modelSpan(45, 8125, 4700, 3050, 500, 'JL_500x1050');
  const single = anchoredPairs([drawn],[fragment]);
  assert.equal(single.matchedCount,4);
  assert.equal(single.ambiguousPairs[0].reason,'span_conflict');
  assert.equal(single.ambiguousPairs[0].modelSpanMm,3050);
  assert.equal(single.registrations[0].offsetXMm,0);
  const better = anchoredPairs([drawn],[fragment,modelSpan(46,8430,5000,10400,200)]);
  assert.equal(better.matchedCount,5);
  assert.equal(better.extraInModel[0].elementId,45);
  assert.equal(better.ambiguousSkippedCount,0);
});

test('CAD beams with tiny sub-millimeter drafting jitter still enforce position separation, projection coverage, and end insets', () => {
  const jitterBeam = cadSpan(3000, 8000, { dx: 4000, dy: 0.02, axisMm: [1000, 8000, 5000, 8000.02] });
  const shiftedParallel = modelSpan(51, 3000, 8250, 4000, 200);
  const sep = anchoredPairs([jitterBeam], [shiftedParallel]);
  assert.equal(sep.matchedCount, 4);
  assert.equal(sep.ambiguousPairs[0].reason, 'transverse_separation');

  const jitterLong = cadSpan(18000, 8000, { dx: 10000, dy: 0.05, spanMm: 10000, axisMm: [13000, 8000, 23000, 8000.05] });
  const proj = anchoredPairs([jitterLong], [modelSpan(52, 15500, 8000, 5000)]);
  assert.equal(proj.missingInModel[0].projection?.status, 'partial');
  assert.equal(proj.missingInModel[0].projection?.coveragePct, 50);

  const matched = anchoredPairs([jitterBeam], [modelSpan(53, 3000, 8000, 3600, 200)]);
  const ep = reviewMemberEndpoints({
    matching: { beams: matched, columns: { matchedPairs: [], ambiguousPairs: [{ elementId: 99 }] } },
    nativeMembers: [{
      elementId: 53, category: 'Framing', fineSolidCount: 1,
      startMm: { x: 1200, y: 8000, z: 5000 }, endMm: { x: 4800, y: 8000, z: 5000 },
      minXMm: 1200, maxXMm: 4800, minYMm: 7900, maxYMm: 8100, bottomZMm: 4400, topZMm: 5000
    }],
    geometry: { truncated: false, unknown: [], coverage: { structuralMemberCount: 1, examinedEndpointCount: 2 } },
    samples: undefined,
    modelBoqDetails: [
      modelSpan(53, 3000, 8000, 3600, 200),
      { elementId: 99, category: 'OST_StructuralColumns', level: '1F', typeName: 'KZ_600x600' }
    ],
    cadLevels: [{ floorKey: '1F', elevationMm: 0 }],
    normalizeFloor: normalizeReviewFloorKey
  });
  assert.deepEqual(ep.rows.find(r => r.elementId === 53).ends.map(e => e.insetMm), [200, 200]);
  assert.equal(ep.rows.find(r => r.elementId === 99).sectionStatus, 'ambiguous');
});
