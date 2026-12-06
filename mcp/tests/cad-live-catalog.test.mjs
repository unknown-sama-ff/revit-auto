import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseWallWidthFromTypeName, parseSectionDimensionsFromName, parseOpeningTypeMetadata,
  synthesizeRevitCatalogFromSnapshot, fetchLiveRevitCatalog
} from '../cad-live-catalog.mjs';
import { parseCliArgs, runCli } from '../cad-build-cli.mjs';
import { resolveCatalogBindings } from '../cad-build-pipeline.mjs';
import { validateOperations } from '../workflows.mjs';

test('wall names must identify an unambiguous basic wall thickness', () => {
  for (const [name, width] of Object.entries({
    'Generic 200mm': 200, 'Interior 200 mm': 200, '隔墙240厚': 240,
    'Generic 150_mm': 150, 'Wall-200': 200, '混凝土墙 300': 300
  })) assert.equal(parseWallWidthFromTypeName(name), width, name);
  for (const name of ['幕墙 200mm', 'Curtain 200mm', '叠层墙 240厚', 'Stacked Wall-200',
    '防火卷帘 200mm', 'Shutter 200mm', '120 mm / 200 mm', 'Wall 200x300mm', 'Wall-15', 'Generic']) {
    assert.equal(parseWallWidthFromTypeName(name), null, name);
  }
});

test('parse rectangular sections and opening codes, dimensions and explicit leaf evidence', () => {
  for (const [name, widthMm, depthMm] of [
    ['KZ_500x500', 500, 500], ['KL_300×700', 300, 700], ['400*600mm', 400, 600], ['300X600', 300, 600]
  ]) assert.deepEqual(parseSectionDimensionsFromName(name), { widthMm, depthMm, key: `${widthMm}x${depthMm}` });
  for (const name of ['50x600', '400x3100', '400x600x800', '400x600 / 450x600']) {
    assert.equal(parseSectionDimensionsFromName(name), null);
  }
  assert.deepEqual(parseOpeningTypeMetadata({ id: 1, family: '子母防火门', type: 'gfmy_ 1523' }), {
    code: 'GFMY1523', rawCode: 'gfmy_ 1523',
    dimensions: { widthMm: 1500, heightMm: 2300, sizeKey: '1500x2300' },
    isDoubleLeaf: true, isSingleLeaf: false, isFireDoor: true, isLouver: false
  });
  for (const code of ['M1523', 'C1824', 'FM1221', 'LBY2431', 'MQ3030']) {
    assert.equal(parseOpeningTypeMetadata({ name: code }).code, code);
  }
  assert.equal(parseOpeningTypeMetadata({ name: 'win_C-1518_2' }).code, 'C1518');
  assert.equal(parseOpeningTypeMetadata({ name: 'M1021-A' }).code, 'M1021-A');
  const single = parseOpeningTypeMetadata({ family: 'Single-Leaf', name: '1800×2400 mm' });
  assert.equal(single.dimensions.sizeKey, '1800x2400');
  assert.equal(single.isSingleLeaf, true);
  assert.equal(single.isDoubleLeaf, false);
  assert.equal(parseOpeningTypeMetadata({ name: 'Single Leaf Double Glazed Door' }).isDoubleLeaf, false);
  assert.equal(parseOpeningTypeMetadata({ name: 'LBY2431' }).isLouver, true);
});

function snapshot() {
  return {
    document: { title: 'Synthetic document', identity: 'mock-doc' }, revitBuild: 'mock-build',
    levels: [{ id: 2, name: 'Upper', elevationMm: 3600 }, { id: 1, name: 'Lower', elevationMm: 0 }],
    elementTypes: [
      { id: 3, name: 'Basic Wall 200mm', className: 'WallType' },
      { id: 4, name: 'Curtain Wall', className: 'WallType' },
      { id: 5, name: 'Curtain Shutter Grid 240mm', className: 'WallType' },
      { id: 6, name: '幕墙 网格', className: 'WallType' },
      { id: 7, name: '占位雨篷', className: 'FloorType' },
      { id: 8, name: '结构混凝土楼板', className: 'FloorType' },
      { id: 9, name: 'Generic Roof', className: 'RoofType' },
      { id: 10, name: 'Generic Stair', className: 'StairsType' },
      { id: 11, name: 'Generic Railing', className: 'RailingType' },
      { id: 12, name: 'Generic Wall 240mm', className: 'WallType', wallKind: 'Curtain' }
    ],
    familyTypes: [
      { id: 13, category: '结构柱', family: 'Steel Column', type: '500x500' },
      { id: 14, category: '结构柱', family: 'Concrete Rectangular', type: '500x500' },
      { id: 15, category: '结构框架', family: '混凝土矩形梁', type: 'KL_300×600' },
      { id: 16, category: '门', family: '单扇门', type: 'M1824 1800x2400' },
      { id: 17, category: '门', family: '防火门', type: 'FM1221' },
      { id: 18, category: '窗', family: 'Fixed Window', type: 'C1824' },
      { id: 19, category: '窗', family: '百叶窗', type: 'LBY2431' },
      { id: 20, category: '结构柱', family: 'Concrete Rectangular', type: '600x600', placement: 'ViewBased' }
    ],
    typesByCategory: {
      OST_Doors: [{ id: 16, name: 'M1824 1800x2400', type: null, className: 'FamilySymbol' }]
    }
  };
}

test('synthesize all catalog categories with native wall kind and specialty gaps', () => {
  const data = snapshot();
  const catalog = synthesizeRevitCatalogFromSnapshot(data);
  assert.deepEqual(catalog.levels.map(level => level.id), [1, 2]);
  assert.deepEqual(catalog.wallTypes.map(wall => wall.id), [3]);
  assert.equal(catalog.defaultWallTypeId, 3);
  assert.equal(catalog.curtainWallTypeId, 6);
  assert.equal(catalog.floorTypeId, 8);
  assert.deepEqual([catalog.roofTypeId, catalog.stairTypeId, catalog.railingTypeId], [9, 10, 11]);
  assert.deepEqual(catalog.columnSymbolMap, { '500x500': 14 });
  assert.deepEqual(catalog.beamSymbolMap, { '300x600': 15 });
  assert.equal(catalog.defaultColumnSymbolId, 14);
  assert.equal(catalog.defaultBeamSymbolId, 15);
  assert.equal(catalog.defaultDoorSymbolId, 16);
  assert.equal(catalog.doubleDoorSymbolId, null);
  assert.equal(catalog.fireDoorSymbolId, 17);
  assert.equal(catalog.louverWindowSymbolId, 19);
  assert.deepEqual(catalog.doorSymbolMap, { M1824: 16, FM1221: 17, '1800x2400': 16 });
  assert.deepEqual(catalog.windowSymbolMap, { C1824: 18, LBY2431: 19, '1800x2400': 18 });
  assert.equal(catalog.defaultWindowSymbolId, 18);
  assert.equal(catalog.metadata.source, 'revit_live_readonly');
  assert.equal(catalog.metadata.documentIdentity, 'mock-doc');
  assert.equal(catalog.metadata.countsByCategory.OST_Doors, 2);

  const semanticReport = { openings: { fireDoorTypeCount: 1, louverTypeCount: 1, doubleLeafDoorTypeCount: 1 } };
  const binding = resolveCatalogBindings({}, semanticReport, [], catalog);
  assert.match(binding.catalogGaps.join('\n'), /doubleDoorSymbolId/);
  assert.equal(binding.solverDefaults.fireDoorSymbolId, 17);
  assert.equal(binding.solverDefaults.louverWindowSymbolId, 19);
  assert.equal(binding.solverDefaults.doubleDoorSymbolId, undefined);
  const gaps = resolveCatalogBindings({}, semanticReport, [], {
    ...catalog, fireDoorSymbolId: null, louverWindowSymbolId: null,
    doorSymbolMap: { M1824: 16 }, windowSymbolMap: { C1824: 18 }
  }).catalogGaps.join('\n');
  assert.match(gaps, /防火门/);
  assert.match(gaps, /百叶/);
  data.typesByCategory.OST_Doors.push({ id: 21, family: 'Double Leaf', name: 'M1624' });
  const complete = synthesizeRevitCatalogFromSnapshot(data);
  assert.equal(resolveCatalogBindings({}, semanticReport, [], complete).solverDefaults.doubleDoorSymbolId, 21);
});

test('steel-only framing and columns retain fallback IDs with concrete-family gaps', () => {
  const steelFraming = ['热轧H型钢', 'UB', 'Wide Flange', 'HW', 'HM', 'HN', 'Universal Beam'];
  const steelColumns = ['UC-普通柱-柱', 'Universal Column'];
  const typesByCategory = {
    OST_StructuralFraming: steelFraming.map((family, i) => ({ id: i + 1, family, type: '300x500' })),
    OST_StructuralColumns: steelColumns.map((family, i) => ({ id: i + 10, family, type: '400x400' }))
  };
  const fallback = synthesizeRevitCatalogFromSnapshot({ typesByCategory });
  assert.equal(fallback.defaultBeamSymbolId, 1);
  assert.equal(fallback.defaultColumnSymbolId, 10);
  for (const member of ['Beam', 'Column']) {
    const prefix = member.toLowerCase();
    assert.equal(fallback.catalogDiagnostics[prefix + 'SteelOnlyFallback'], true);
    assert.equal(fallback.catalogDiagnostics[prefix + 'DefaultIsSteel'], true);
    assert.equal(fallback.catalogDiagnostics['hasConcrete' + member + 'Family'], false);
  }
  assert.equal(fallback.metadata.warnings.length, 2);
  assert.match(fallback.metadata.warnings[0], /矩形混凝土梁 \.rfa/);
  assert.match(fallback.metadata.warnings[1], /矩形混凝土柱 \.rfa/);

  typesByCategory.OST_StructuralFraming.push({ id: 21, family: '矩形混凝土梁', type: '300x500' });
  typesByCategory.OST_StructuralColumns.push({ id: 22, family: 'Concrete Rectangular Column', type: '400x400' });
  const concrete = synthesizeRevitCatalogFromSnapshot({ typesByCategory });
  assert.equal(concrete.defaultBeamSymbolId, 21);
  assert.equal(concrete.defaultColumnSymbolId, 22);
  assert.deepEqual(concrete.beamSymbolMap, { '300x500': 21 });
  assert.deepEqual(concrete.columnSymbolMap, { '400x400': 22 });
  for (const member of ['Beam', 'Column']) {
    const prefix = member.toLowerCase();
    assert.equal(concrete.catalogDiagnostics[prefix + 'SteelOnlyFallback'], false);
    assert.equal(concrete.catalogDiagnostics[prefix + 'DefaultIsSteel'], false);
    assert.equal(concrete.catalogDiagnostics['hasConcrete' + member + 'Family'], true);
  }
  assert.deepEqual(concrete.metadata.warnings, []);
});

const wallCatalog = (...names) => synthesizeRevitCatalogFromSnapshot({
  elementTypes: names.map((name, i) => ({ id: i + 1, name, className: 'WallType' }))
});

test('generic and exterior walls outrank thick interior types in catalog and pipeline thickness bindings', () => {
  const names = ['内部 - 砌块墙 190', '常规 - 200mm', '常规 - 300mm', 'Generic 150mm', 'Partition 150mm'];
  const generic = wallCatalog(...names);
  assert.equal(generic.defaultWallTypeId, 2);
  assert.equal(generic.exteriorWallTypeId, 2);
  assert.equal(generic.interiorWallTypeId, 5);

  const exterior = wallCatalog(...names, '外墙 200mm');
  assert.equal(exterior.defaultWallTypeId, 6);
  assert.equal(exterior.exteriorWallTypeId, 6);
  const rules = resolveCatalogBindings({ suggestedWallThicknessRules: [150, 180, 200, 300].map(cadWidthMm => ({ cadWidthMm })) },
    {}, [], exterior).solverDefaults.wallThicknessRules;
  assert.deepEqual(rules.map(({ cadWidthMm, wallTypeId }) => [cadWidthMm, wallTypeId]),
    [[150, 5], [180, 6], [200, 6], [300, 3]]);
  assert.deepEqual(exterior.metadata.warnings, []);
});

test('an interior-only basic wall catalog warns when used as the exterior or default fallback', () => {
  const catalog = wallCatalog('内部 - 砌块墙 190', '幕墙 网格');
  assert.equal(catalog.defaultWallTypeId, 1);
  assert.equal(catalog.exteriorWallTypeId, 1);
  assert.equal(catalog.catalogDiagnostics.interiorWallOnlyFallback, true);
  assert.match(catalog.metadata.warnings[0], /仅有内墙类型/);
  const unlabelledWidth = wallCatalog('内部 - 砌块墙 190', 'Generic');
  assert.equal(unlabelledWidth.defaultWallTypeId, 2);
  assert.equal(unlabelledWidth.catalogDiagnostics.interiorWallOnlyFallback, false);
});

test('curtain selection prefers storefront and grid types, then bare types over sloped glazing', () => {
  for (const grid of ['店面', 'Storefront', '幕墙 竖挺', '幕墙 竖梃', 'Curtain Wall Grid']) {
    const catalog = wallCatalog('幕墙', '外玻璃斜窗 幕墙', grid);
    assert.equal(catalog.curtainWallTypeId, 3);
    assert.equal(catalog.catalogDiagnostics.curtainWallBareDefault, false);
    assert.deepEqual(catalog.metadata.warnings, []);
  }
  for (const bare of ['幕墙', ' curtain wall ']) {
    assert.equal(wallCatalog(bare).catalogDiagnostics.curtainWallBareDefault, true);
    const catalog = wallCatalog('Sloped Curtain Wall', bare);
    assert.equal(catalog.curtainWallTypeId, 2);
    assert.equal(catalog.catalogDiagnostics.curtainWallBareDefault, true);
    assert.match(catalog.metadata.warnings[0], /无网格、无竖梃/);
  }
});

test('synthesize deduplicates grid names and keeps the lowest valid ID and its display name', () => {
  const noGrids = synthesizeRevitCatalogFromSnapshot(snapshot());
  const catalog = synthesizeRevitCatalogFromSnapshot({ ...snapshot(), grids: [
    'B10', { id: -1, name: 'Ｂ１０' },
    'b2', { id: 12, name: 'B2' }, { elementId: 3, name: '  Ｂ２  ' },
    { id: 8, name: 'b2' }, { id: 6, name: 'A1' },
    { id: 7, name: '　' }, ' ', null
  ] });
  assert.deepEqual(noGrids.grids, []);
  assert.equal(noGrids.metadata.gridCount, 0);
  assert.deepEqual(catalog.grids, [
    { id: 6, name: 'A1' }, { id: 3, name: 'Ｂ２' }, { id: null, name: 'B10' }
  ]);
  assert.equal(catalog.metadata.gridCount, 3);
  assert.deepEqual(catalog.metadata.countsByCategory, noGrids.metadata.countsByCategory);
});

test('bare curtain fallback discovers a straight native mullion and excludes corner and family types', async () => {
  const [wallId, cornerId, familyId, plainId, straightId] = Array.from({ length: 5 }, (_, i) => i + 1);
  const bare = { id: wallId, name: 'Curtain Wall', className: 'WallType', wallKind: 'Curtain' };
  const mullions = [
    { id: cornerId, name: 'Rectangular Corner Mullion', className: 'MullionType' },
    { id: familyId, name: 'Rectangular Mullion', className: 'FamilySymbol' },
    { id: plainId, name: 'Circular Mullion', className: 'MullionType' },
    { id: straightId, name: 'Rectangular Mullion', className: 'MullionType' }
  ];
  const catalog = await fetchLiveRevitCatalog({ callRevitImpl: async (method, args) => {
    if (method === 'revit.context.get') return { active: true, elementTypes: [bare] };
    assert.equal(method, 'revit.search');
    if (args.category !== 'OST_CurtainWallMullions') return { items: [] };
    assert.equal(args.types, true);
    return { items: mullions };
  } });
  assert.equal(catalog.curtainWallTypeId, wallId);
  assert.equal(catalog.catalogDiagnostics.curtainWallBareDefault, true);
  assert.equal(catalog.defaultCurtainMullionTypeId, straightId);
  assert.equal(synthesizeRevitCatalogFromSnapshot({ elementTypes: [bare, ...mullions.slice(0, 2)] })
    .defaultCurtainMullionTypeId, undefined);
});

test('snapshot uses an explicit or uniquely named louver material and retains its pattern flag', () => {
  const ordinary = { id: 11, name: 'Clear glass', hasModelPattern: true };
  const louvers = { id: 12, name: '铝合金百叶', hasModelPattern: true };
  assert.equal(synthesizeRevitCatalogFromSnapshot({ materials: [ordinary] }).louverMaterialId, null);
  const named = synthesizeRevitCatalogFromSnapshot({ materials: [ordinary, louvers] });
  assert.equal(named.louverMaterialId, 12);
  assert.equal(named.louverMaterialHasModelPattern, true);
  const ambiguous = synthesizeRevitCatalogFromSnapshot({ materials: [louvers, { id: 13, name: 'Aluminium Louvre' }] });
  assert.equal(ambiguous.louverMaterialId, null);
  const explicit = synthesizeRevitCatalogFromSnapshot({ materials: [ordinary, louvers], louverMaterialId: 14 });
  assert.equal(explicit.louverMaterialId, 14);
  assert.equal(explicit.louverMaterialHasModelPattern, false);
});

test('opt-in material search uses read-only instance pagination and degrades on unsupported builds', async () => {
  for (const supported of [true, false]) {
    const offsets = [];
    const catalog = await fetchLiveRevitCatalog({ includeMaterials: true, pageSize: 1, callRevitImpl: async (method, params) => {
      if (method === 'revit.context.get') return { active: true };
      assert.equal(method, 'revit.search');
      if (params.category !== 'OST_Materials') return { items: [] };
      assert.equal(params.types, false);
      offsets.push(params.offset);
      if (!supported) throw new Error('Search unavailable');
      return params.offset === 0 ? { items: [{ id: 11, name: 'Glass' }], hasMore: true }
        : { items: [{ id: 12, name: 'Louver finish' }], hasMore: false };
    } });
    assert.equal(catalog.louverMaterialId, supported ? 12 : null);
    assert.deepEqual(offsets, supported ? [0, 1] : [0]);
    assert.equal(catalog.metadata.warnings.some(warning => warning.includes('OST_Materials')), !supported);
  }
});

test('fetch paginates read-only searches, preserves context data and warns on failures and limits', async () => {
  const calls = [];
  const catalog = await fetchLiveRevitCatalog({
    pageSize: 1, maxPagesPerCategory: 2,
    async callRevitImpl(method, args) {
      calls.push([method, args]);
      if (method === 'revit.context.get') return snapshot();
      assert.equal(method, 'revit.search');
      assert.equal(args.types, args.category !== 'OST_Grids');
      assert.equal(args.limit, 1);
      if (args.category === 'OST_Floors') throw new Error('category unavailable');
      if (args.category === 'OST_Doors') {
        return { items: [{ id: 30 + args.offset, name: 'Double Door 1800x2400' }], hasMore: true };
      }
      if (args.category === 'OST_Grids') {
        return { items: [{ id: 40 + args.offset, name: `A${2 - args.offset}` }], hasMore: true, documentIdentity: 'mock-doc' };
      }
      return { items: [], hasMore: false };
    }
  });
  assert.deepEqual(calls[0], ['revit.context.get', {}]);
  assert.equal(calls.length, 15);
  assert.ok(calls.some(([method, args]) =>
    method === 'revit.search' && args.category === 'OST_Ceilings' && args.types));
  assert.ok(calls.some(([method, args]) =>
    method === 'revit.search' && args.category === 'OST_StructuralFoundation' && args.types));
  assert.deepEqual(calls.filter(([, args]) => args.category === 'OST_Doors').map(([, args]) => args.offset), [0, 1]);
  assert.deepEqual(calls.filter(([, args]) => args.category === 'OST_Grids').map(([, args]) => args.offset), [0, 1]);
  assert.deepEqual(catalog.grids, [{ id: 41, name: 'A1' }, { id: 40, name: 'A2' }]);
  assert.equal(catalog.floorTypeId, 8);
  assert.equal(catalog.doubleDoorSymbolId, 30);
  assert.equal(catalog.metadata.countsByCategory.OST_Doors, 4);
  assert.deepEqual(catalog.metadata.warnings, [
    'OST_Floors: category unavailable', 'OST_Doors: search reached the page limit.', 'OST_Grids: search reached the page limit.'
  ]);
});

test('fetch rejects a document switch when search provides identity', async () => {
  await assert.rejects(fetchLiveRevitCatalog({
    callRevitImpl: async method => method === 'revit.context.get'
      ? snapshot()
      : { items: [], documentIdentity: 'second-doc' }
  }), /active Revit document changed/);
});

test('fetch rejects a document switch on a later grid page', async () => {
  await assert.rejects(fetchLiveRevitCatalog({
    pageSize: 1,
    async callRevitImpl(method, { category, offset }) {
      if (method === 'revit.context.get') return snapshot();
      return {
        items: [], hasMore: category === 'OST_Grids',
        documentIdentity: category === 'OST_Grids' && offset === 1 ? 'second-doc' : 'mock-doc'
      };
    }
  }), /active Revit document changed/);
});

test('fetch discards partial grids after a nonfatal search failure', async () => {
  const catalog = await fetchLiveRevitCatalog({
    pageSize: 1,
    async callRevitImpl(method, { category, offset }) {
      if (method === 'revit.context.get') return snapshot();
      if (category !== 'OST_Grids') return { items: [] };
      if (offset > 0) throw new Error('grid page unavailable');
      return { items: [{ id: 25, name: 'A1' }], hasMore: true };
    }
  });
  assert.deepEqual(catalog.grids, []);
  assert.equal(catalog.metadata.gridCount, 0);
  assert.deepEqual(catalog.metadata.warnings, ['OST_Grids: grid page unavailable']);
});

test('CLI live flag is exclusive with a catalog file', () => {
  assert.equal(parseCliArgs(['--from-revit-live', 'drawing.jsonl']).fromRevitLive, true);
  assert.throws(() => parseCliArgs(['--catalog', 'types.json', '--from-revit-live']), /cannot be combined/);
  const optedOut = parseCliArgs(['--no-foundations', '--foundation-elevation-mm', '-850', '--no-opening-types']);
  assert.equal(optedOut.includeFoundations, false);
  assert.equal(optedOut.foundationElevationMm, -850);
  assert.equal(optedOut.autoCreateOpeningTypes, false);
  assert.throws(() => parseCliArgs(['--foundation-elevation-mm', '--no-opening-types']), /finite absolute elevation/);
});

test('foundation discovery separates pile caps, piles and wall foundations', () => {
  const types = [
    { id: 1, className: 'FamilySymbol', name: 'Round Pile 450' },
    { id: 2, className: 'FamilySymbol', name: '承台 CT-5 1200×1000' },
    { id: 3, className: 'WallFoundationType', name: 'Strip Footing 600×300' },
    { id: 4, className: 'FamilySymbol', name: 'Isolated Footing DJ-8 1400x1400' }
  ];
  const doorDimensionParams = { width: { parameterId: -10, name: '宽度' }, height: { parameterId: -11, name: '高度' } };
  const windowDimensionParams = { width: { parameterId: -12, name: 'Width' }, height: { parameterId: -13, name: 'Height' } };
  const catalog = synthesizeRevitCatalogFromSnapshot({ typesByCategory: { OST_StructuralFoundation: types },
    doorDimensionParams, windowDimensionParams });
  assert.equal(catalog.defaultFoundationSymbolId, 2);
  assert.deepEqual(catalog.foundationSymbolMap, { CT5: 2, '1200x1000': 2, DJ8: 4, '1400x1400': 4 });
  assert.equal(catalog.wallFoundationTypeId, 3);
  assert.deepEqual(catalog.pileFoundationSymbolIds, [1]);
  assert.equal(catalog.metadata.countsByCategory.OST_StructuralFoundation, 4);
  assert.deepEqual(catalog.doorDimensionParams, doorDimensionParams);
  assert.deepEqual(catalog.windowDimensionParams, windowDimensionParams);
});

test('opening dimension inspection is opt-in, bounded and only returns writable native IDs', async () => {
  for (const includeOpeningTypeParams of [false, true]) {
    const inspections = [];
    const catalog = await fetchLiveRevitCatalog({ includeOpeningTypeParams, async callRevitImpl(method, args) {
      if (method === 'revit.context.get') return { active: true };
      if (method === 'revit.inspect') {
        inspections.push(args);
        return { items: [
          { summary: { id: 20 }, parameters: [
            { id: -11, name: '宽度', storageType: 'Double', readOnly: false },
            { id: -12, name: '高度', storageType: 'Double', readOnly: false }
          ] },
          { summary: { id: 21 }, parameters: [
            { id: -11, name: 'Width', storageType: 'Double', readOnly: true },
            { id: -12, name: 'Height', storageType: 'Double', readOnly: false }
          ] }
        ] };
      }
      assert.equal(method, 'revit.search');
      if (args.category === 'OST_Doors') return { items: [{ id: 20, name: 'Single Leaf Door' }] };
      if (args.category === 'OST_Windows') return { items: [{ id: 21, name: 'Fixed Window' }] };
      if (args.category === 'OST_StructuralFoundation') return { items: [{ id: 22, name: 'Pile Cap' }] };
      return { items: [] };
    } });
    assert.equal(catalog.defaultFoundationSymbolId, 22);
    if (includeOpeningTypeParams) {
      assert.deepEqual(inspections, [{ elementIds: [20, 21] }]);
      assert.deepEqual(catalog.doorDimensionParams,
        { width: { parameterId: -11, name: '宽度' }, height: { parameterId: -12, name: '高度' } });
      assert.equal(catalog.windowDimensionParams, null);
      assert.match(catalog.metadata.warnings[0], /Width\/Height/);
    } else {
      assert.deepEqual(inspections, []);
      assert.equal(catalog.doorDimensionParams, undefined);
      assert.equal(catalog.windowDimensionParams, undefined);
    }
  }
});

test('CLI writes a live catalog and validated pipeline artifacts using an injected fetch', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-live-catalog-'));
  try {
    const input = path.join(root, 'test-drawing.jsonl');
    const output = path.join(root, 'output');
    const records = [];
    for (let view = 0; view < 3; view++) {
      const x = view * 15000;
      records.push({ t: 'TEXT', l: 'A-ELEV', p: [x, -1000], v: `${view + 1}立面图` });
      for (const [floor, label, y] of [['1F', '%%P0.000', 0], ['2F', '3.600', 3600]]) {
        records.push({ t: 'TEXT', l: 'A-ELEV', p: [x, y], v: floor });
        records.push({ t: 'TEXT', l: 'A-ELEV', p: [x + 500, y + 100], v: label });
        records.push({ t: 'LINE', l: 'A-ELEV', p1: [x, y], p2: [x + 9000, y] });
      }
    }
    await fs.writeFile(input, records.map(record => JSON.stringify(record)).join('\n'));
    const catalog = synthesizeRevitCatalogFromSnapshot({ ...snapshot(), levels: [] });
    let stdout = '';
    let stderr = '';
    let fetched = 0;
    const code = await runCli(['--from-revit-live', '--input', input, '--output', output, '--json'], {
      stdout: { write: chunk => { stdout += chunk; } },
      stderr: { write: chunk => { stderr += chunk; } }
    }, { fetchLiveRevitCatalogImpl: async () => { fetched++; return catalog; } });
    assert.equal(code, 0, stderr);
    assert.equal(fetched, 1);
    const result = JSON.parse(stdout);
    assert.equal(result.liveCatalogPath, path.join(output, 'live-catalog.json'));
    assert.deepEqual(JSON.parse(await fs.readFile(result.liveCatalogPath, 'utf8')), catalog);
    const manifest = JSON.parse(await fs.readFile(path.join(output, 'manifest.json'), 'utf8'));
    assert.equal(manifest.catalogBinding.catalogMode, 'live_revit_catalog');
    assert.equal(manifest.summary.validationPassRatePct, 100);
    assert.match(await fs.readFile(path.join(output, 'report.md'), 'utf8'), /PASS \(100%\)/);
    const stageFiles = await fs.readdir(path.join(output, 'stages'));
    assert.ok(stageFiles.length > 0);
    for (const file of stageFiles) {
      const stage = JSON.parse(await fs.readFile(path.join(output, 'stages', file), 'utf8'));
      assert.equal(stage.catalogMode, 'live_revit_catalog');
      assert.ok(stage.operations.length > 0);
      assert.doesNotThrow(() => validateOperations(stage.operations));
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
