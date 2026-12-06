import { callRevit } from './bridge.mjs';
import { readLiveFacadeCatalog } from './cad-facade-material-stage.mjs';

const categories = {
  OST_Walls: /^(?:walls?|墙)$/i,
  OST_Floors: /^(?:floors?|楼板|楼地板)$/i,
  OST_Ceilings: /^(?:ceilings?|天花板|吊顶)$/i,
  OST_Roofs: /^(?:roofs?|屋顶)$/i,
  OST_Stairs: /^(?:stairs?|楼梯)$/i,
  OST_StairsRailing: /^(?:railings?|栏杆|栏杆扶手)$/i,
  OST_CurtainWallMullions: /^(?:curtain wall mullions?|幕墙竖梃|幕墙竖挺)$/i,
  OST_StructuralColumns: /^(?:structural columns?|结构柱)$/i,
  OST_StructuralFraming: /^(?:structural framing|结构框架)$/i,
  OST_StructuralFoundation: /^(?:structural foundations?|结构基础)$/i,
  OST_Doors: /^(?:doors?|门)$/i,
  OST_Windows: /^(?:windows?|窗)$/i
};
const systemClasses = {
  OST_Walls: 'WallType', OST_Floors: 'FloorType', OST_Ceilings: 'CeilingType', OST_Roofs: 'RoofType',
  OST_Stairs: 'StairsType', OST_StairsRailing: 'RailingType', OST_CurtainWallMullions: 'MullionType'
};
const curtain = /幕墙|curtain/i;
const curtainWall = /幕墙|curtain|storefront|店面/i;
const curtainGrid = /店面|storefront|竖挺|竖梃|横梃|mullion|grid|网格/i;
const bareCurtainWall = /^(?:幕墙(?:\s*\d+)?|curtain wall(?:\s+\d+)?|裸幕墙|bare curtain wall|无网格幕墙|无竖[梃挺]幕墙)$/i;
const interiorWall = /内部|内墙|隔断|隔墙|Interior|Partition|石膏板|Gypsum/i;
const steelSection = /热轧H型钢|H型钢|工字钢|型钢|钢梁|钢柱|\b(?:UC|UB|HW|HM|HN)\b|steel|wide[ _-]?flange|universal[ _-]?(?:beam|column)/i;
const concreteSection = /混凝土|concrete/i;
const rectangularSection = /矩形|rectangular/i;
const isRectangularConcreteFamily = name =>
  concreteSection.test(name) && rectangularSection.test(name) && !steelSection.test(name);
const stacked = /叠层|stacked/i;
const shutter = /卷帘|shutter/i;
const validId = id => Number.isSafeInteger(id) && id > 0;
const normalized = value => String(value ?? '').normalize('NFKC').trim();
const gridNameOrder = new Intl.Collator('en', { numeric: true });
const typeName = entry => entry.type || entry.name || '';
const description = entry => [entry.family, entry.type, entry.name].filter(Boolean).join(' ');
const stripFoundation = /条(?:形)?基|wall[ _-]+foundation|strip[ _-]+footing/i;
const capOrFooting = /承台|独基|独立基础|footing|pile[ _-]+cap/i;
const pileFoundation = /桩|\bpiles?\b/i;

function foundationBindings(entries) {
  const wall = entries.find(entry => stripFoundation.test(description(entry)));
  const ranked = rankEntries(entries.filter(entry => entry.className !== 'WallFoundationType' &&
    !stripFoundation.test(description(entry))), name =>
    capOrFooting.test(name) ? 2 : pileFoundation.test(name) ? -1 : Number(/foundation|基础/i.test(name)));
  const map = new Map();
  // A pile symbol is not a cap or footing, even if it has a rectangular size label.
  const isolated = ranked.filter(entry => capOrFooting.test(description(entry)) || !pileFoundation.test(description(entry)));
  for (const entry of isolated) {
    const labels = [typeName(entry), entry.family].map(normalized);
    const code = labels.map(label => label.match(/(?<![a-z0-9])(CT|JC|DJ|ZJ|ZH|GZJ)[ _-]*(\d+[a-z]?)(?![a-z0-9])/i))
      .find(Boolean);
    const pair = labels.map(label => readPair(label, 300, 12000)).find(Boolean);
    for (const key of [code && (code[1] + code[2]).toUpperCase(), pair && pair.join('x')]) {
      if (key && !map.has(key)) map.set(key, entry.id);
    }
  }
  const isolatedIds = new Set(isolated.map(entry => entry.id));
  return {
    defaultId: ranked[0]?.id ?? null, map: Object.fromEntries(map), wallId: wall?.id ?? null,
    pileIds: ranked.filter(entry => !isolatedIds.has(entry.id)).map(entry => entry.id)
  };
}

/** Read an unambiguous millimeter thickness from a basic wall type label. */
export function parseWallWidthFromTypeName(name) {
  const label = normalized(name);
  if (curtain.test(label) || stacked.test(label) || shutter.test(label)) return null;
  if (/\d\s*[x×*]\s*\d/i.test(label)) return null;
  const explicit = [...label.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*_?\s*(?:mm\b|毫米|厚)/gi)];
  const implicit = [...label.matchAll(/(?:wall\b|墙)[ _-]+(\d+(?:\.\d+)?)(?![\d.]|\s*[x×*]\s*\d)(?=$|[\s_()])/gi)];
  const widths = new Set([...explicit, ...implicit].map(match => Number(match[1])));
  const [width] = widths;
  return widths.size === 1 && width >= 20 && width <= 1200 ? width : null;
}

function readPair(label, min, max) {
  const name = normalized(label);
  if (/\d\s*[x×*]\s*\d+(?:\.\d+)?\s*[x×*]\s*\d/i.test(name)) return null;
  const pairs = [...name.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)(?![\d.])/gi)];
  if (pairs.length !== 1) return null;
  const [, a, b] = pairs[0];
  const values = [Number(a), Number(b)];
  return values.every(value => value >= min && value <= max) ? values : null;
}

/** Read the two dimensions of a rectangular section in their named order. */
export function parseSectionDimensionsFromName(name) {
  const pair = readPair(name, 100, 3000);
  if (!pair) return null;
  const [widthMm, depthMm] = pair;
  return { widthMm, depthMm, key: `${widthMm}x${depthMm}` };
}

/** Decode opening labels. Leaf count requires explicit family/type wording. */
export function parseOpeningTypeMetadata(entry) {
  const labels = [entry.type, entry.name, entry.family].filter(Boolean);
  const match = labels.map(label => normalized(label).match(
    /(?<![a-z0-9])(GFMY|GFMJ|GFMB|FMB|FJM|FM[甲乙丙]?|LBY|BYC|MQ|MLC|MC|FC[JY]?|GM|LM|GDC|PC|M|C)[\s_-]*(\d{4,5})((?:-[\p{L}\d]+)?)(?![a-z0-9])/iu
  )).find(Boolean);
  const [rawCode = null, prefix, digits, suffix] = match ?? [];
  const code = match ? (prefix + digits + suffix).toUpperCase() : null;
  const pair = labels.map(label => readPair(label, 100, 10000)).find(Boolean)
    ?? (digits ? [Number(digits.slice(0, -2)) * 100, Number(digits.slice(-2)) * 100] : null);
  const [widthMm, heightMm] = pair ?? [];
  const label = normalized(description(entry));
  const isDoubleLeaf = /双扇|双开|对开|子母|\bdouble(?:[ _-]?(?:leaf|door|swing)\b|\b(?![ _-]*(?:glaz|pane|glass|insulat)))/i.test(label);
  return {
    code, rawCode,
    dimensions: widthMm && heightMm ? { widthMm, heightMm, sizeKey: `${widthMm}x${heightMm}` } : null,
    isDoubleLeaf,
    isSingleLeaf: !isDoubleLeaf && /单扇|单开|\bsingle(?:[ _-]?(?:leaf|door|swing))?\b/i.test(label),
    isFireDoor: !shutter.test(label) && (/防火门|防火钢门|\bfire[ _-]?(?:rated|door)\b/i.test(label) || /^(?:GFM|FM)/.test(code ?? '')),
    isLouver: /百叶|louv(?:er|re)/i.test(label) || /^(?:LBY|BYC)/.test(code ?? '')
  };
}

function inferCategory(entry) {
  if (entry.className === 'WallFoundationType') return 'OST_StructuralFoundation';
  const byClass = Object.keys(systemClasses).find(key => systemClasses[key] === entry.className);
  return byClass ?? Object.keys(categories).find(key => key === entry.category || categories[key].test(entry.category));
}

function rankEntries(entries, score) {
  return [...entries].sort((a, b) => score(description(b)) - score(description(a)) || a.id - b.id);
}

function structuralBindings(entries) {
  const ranked = rankEntries(entries, name =>
    4 * Number(concreteSection.test(name)) + Number(rectangularSection.test(name))
    - 5 * Number(steelSection.test(name)));
  const sections = new Map();
  for (const entry of ranked) {
    const section = parseSectionDimensionsFromName(typeName(entry)) ?? parseSectionDimensionsFromName(entry.family);
    if (section && !sections.has(section.key)) sections.set(section.key, entry.id);
  }
  return {
    defaultId: ranked[0]?.id ?? null, map: Object.fromEntries(sections),
    defaultIsSteel: ranked.length > 0 && steelSection.test(description(ranked[0])),
    steelOnly: ranked.length > 0 && ranked.every(entry => steelSection.test(description(entry))),
    hasConcreteFamily: ranked.some(entry => {
      const name = description(entry);
      return !steelSection.test(name) && (concreteSection.test(name) || rectangularSection.test(name));
    })
  };
}

function exteriorWallScore(name) {
  if (interiorWall.test(name)) return -6;
  if (/外墙|exterior/i.test(name)) return 6;
  return /常规|普通|通用|基本|generic|basic|混凝土|concrete/i.test(name) ? 3 : 0;
}

function openingBindings(entries, isDoor) {
  const classified = entries.filter(entry => !curtain.test(description(entry)))
    .map(entry => {
      const metadata = parseOpeningTypeMetadata(entry);
      const code = metadata.code ?? '';
      const label = normalized(description(entry));
      return { id: entry.id, ...metadata, shutter: shutter.test(label),
        isFireWindow: /防火窗|\bfire[ _-]?(?:rated|window)\b/i.test(label) || /^FC/.test(code),
        isSteelDoor: /钢质门|钢门|\bsteel[ _-]?door\b/i.test(label) || /^GM/.test(code),
        isFixedWindow: /固定窗|\bfixed\b/i.test(label) || /^GDC/.test(code),
        isCasementWindow: /平开窗|\bcasement\b/i.test(label) || /^PC/.test(code),
        isFireShutter: /防火卷帘|\bfire[ _-]?shutter\b/i.test(label) || /^FJM/.test(code)
      };
    });
  const openings = classified.filter(opening => !opening.shutter && !opening.isFireShutter)
    .filter(opening => !/^(?:FJM|MQ)/.test(opening.code ?? ''));
  const regular = openings.filter(opening => isDoor
    ? !opening.isFireDoor && !opening.isSteelDoor
    : !opening.isFireWindow && !opening.isLouver && !opening.isCasementWindow);
  const map = new Map();
  for (const opening of openings) {
    if (opening.code && !map.has(opening.code)) map.set(opening.code, opening.id);
  }
  // Size alone cannot distinguish a fire-rated or louver opening from a regular one.
  for (const opening of regular) {
    const key = opening.dimensions?.sizeKey;
    if (key && !map.has(key)) map.set(key, opening.id);
  }
  return {
    map: Object.fromEntries(map),
    defaultId: (isDoor ? regular.find(opening => opening.isSingleLeaf) ?? regular.find(opening => !opening.isDoubleLeaf) : regular[0])?.id ?? null,
    doubleId: regular.find(opening => opening.isDoubleLeaf)?.id ?? null,
    singleIds: openings.filter(opening => opening.isSingleLeaf).map(opening => opening.id),
    fireId: openings.find(opening => opening.isFireDoor && !opening.isDoubleLeaf)?.id ?? null,
    doubleFireId: openings.find(opening => opening.isFireDoor && opening.isDoubleLeaf)?.id ?? null,
    steelId: openings.find(opening => opening.isSteelDoor && !opening.isFireDoor && !opening.isDoubleLeaf)?.id ?? null,
    doubleSteelId: openings.find(opening => opening.isSteelDoor && !opening.isFireDoor && opening.isDoubleLeaf)?.id ?? null,
    fireWindowId: openings.find(opening => opening.isFireWindow)?.id ?? null,
    fixedId: openings.find(opening => opening.isFixedWindow && !opening.isFireWindow && !opening.isLouver)?.id ?? null,
    casementId: openings.find(opening => opening.isCasementWindow && !opening.isFireWindow && !opening.isLouver)?.id ?? null,
    fireShutterId: classified.find(opening => opening.isFireShutter)?.id ?? null,
    louverId: openings.find(opening => opening.isLouver)?.id ?? null
  };
}

/** Merge context and search snapshots into the pipeline's catalog contract. */
export function synthesizeRevitCatalogFromSnapshot(snapshot = {}) {
  const merged = new Map();
  const add = (entry, bucket) => {
    if (!validId(entry?.id)) return;
    const previous = merged.get(entry.id);
    // Search summaries can contain nulls for fields present in context.
    const fields = Object.fromEntries(Object.entries(entry).filter(([, value]) => value != null && value !== ''));
    merged.set(entry.id, { ...previous, ...fields, bucket: bucket ?? previous?.bucket });
  };
  for (const entry of snapshot.elementTypes ?? []) add(entry);
  for (const entry of snapshot.familyTypes ?? []) add({ className: 'FamilySymbol', ...entry });
  for (const [bucket, entries] of Object.entries(snapshot.typesByCategory ?? {})) {
    for (const entry of entries) add(entry, bucket);
  }
  const groups = Object.fromEntries(Object.keys(categories).map(key => [key, []]));
  for (const entry of merged.values()) {
    const key = entry.bucket ?? inferCategory(entry);
    const expectedClass = systemClasses[key] ?? 'FamilySymbol';
    const wallFoundationType = key === 'OST_StructuralFoundation' && entry.className === 'WallFoundationType';
    if (groups[key] && (!entry.className || entry.className === expectedClass || wallFoundationType) && entry.placement !== 'ViewBased') {
      groups[key].push(entry);
    }
  }
  for (const entries of Object.values(groups)) entries.sort((a, b) => a.id - b.id);

  const walls = groups.OST_Walls.filter(entry => !shutter.test(description(entry)));
  const curtainTypes = walls.filter(entry => entry.wallKind ? entry.wallKind === 'Curtain' : curtainWall.test(description(entry)));
  const curtainType = rankEntries(curtainTypes, name =>
    bareCurtainWall.test(normalized(name)) ? 0 : curtainGrid.test(name) ? 6 : /斜窗|sloped/i.test(name) ? -2 : 0)[0];
  const straightMullions = groups.OST_CurtainWallMullions.filter(entry => entry.className === 'MullionType' &&
    !/corner|trapezoid|quad[ _-]?corner|角[部隅]|转角|梯形/i.test(description(entry)));
  const defaultCurtainMullionTypeId = rankEntries(straightMullions, name =>
    /矩形|rectangular/i.test(name) ? 1 : 0)[0]?.id;
  const basicWalls = walls.filter(entry => entry.wallKind ? entry.wallKind === 'Basic'
    : !curtainTypes.includes(entry) && !stacked.test(description(entry)))
    .map(entry => {
      const name = typeName(entry);
      return { id: entry.id, name, widthMm: parseWallWidthFromTypeName(name.replace(/幕墙外墙/g, '外墙')) };
    });
  const interiorWalls = basicWalls.filter(wall => interiorWall.test(wall.name));
  const nonInteriorWalls = basicWalls.filter(wall => !interiorWall.test(wall.name));
  const defaultWall = [...(nonInteriorWalls.length ? nonInteriorWalls : interiorWalls)].sort((a, b) =>
    exteriorWallScore(b.name) - exteriorWallScore(a.name) ||
    (a.widthMm === null ? Infinity : Math.abs(a.widthMm - 200)) -
      (b.widthMm === null ? Infinity : Math.abs(b.widthMm - 200)) || a.id - b.id)[0];
  const interiorWallType = [...interiorWalls].sort((a, b) =>
    Number(b.widthMm !== null && b.widthMm <= 150) - Number(a.widthMm !== null && a.widthMm <= 150) || a.id - b.id)[0];
  // The pipeline takes the first thickness match. Only thin buckets may select partitions when other types exist.
  const thicknessScore = wall => interiorWall.test(wall.name) && wall.widthMm <= 150 ? 7 : exteriorWallScore(wall.name);
  const wallTypes = basicWalls.filter(wall => wall.widthMm !== null &&
    (!nonInteriorWalls.length || !interiorWall.test(wall.name) || wall.widthMm <= 150))
    .sort((a, b) => thicknessScore(b) - thicknessScore(a) || a.widthMm - b.widthMm || a.id - b.id);
  const column = structuralBindings(groups.OST_StructuralColumns);
  const beam = structuralBindings(groups.OST_StructuralFraming);
  const catalogDiagnostics = {
    beamSteelOnlyFallback: beam.steelOnly, beamDefaultIsSteel: beam.defaultIsSteel,
    hasConcreteBeamFamily: beam.hasConcreteFamily,
    hasRectangularConcreteBeamFamily: groups.OST_StructuralFraming.some(entry => isRectangularConcreteFamily(entry.family ?? '')),
    columnSteelOnlyFallback: column.steelOnly, columnDefaultIsSteel: column.defaultIsSteel,
    hasConcreteColumnFamily: column.hasConcreteFamily,
    hasRectangularConcreteColumnFamily: groups.OST_StructuralColumns.some(entry => isRectangularConcreteFamily(entry.family ?? '')),
    hasIsolatedFoundationFamily: groups.OST_StructuralFoundation.some(entry =>
      entry.className !== 'WallFoundationType' && !stripFoundation.test(description(entry)) && capOrFooting.test(description(entry))),
    curtainWallBareDefault: Boolean(curtainType && bareCurtainWall.test(normalized(typeName(curtainType)))),
    interiorWallOnlyFallback: !nonInteriorWalls.length && interiorWalls.length > 0
  };
  const warnings = [...(snapshot.warnings ?? [])];
  if (beam.steelOnly) warnings.push('当前 Revit 目录仅有型钢梁。请载入矩形混凝土梁 .rfa 族后重新获取目录。');
  if (column.steelOnly) warnings.push('当前 Revit 目录仅有型钢柱。请载入矩形混凝土柱 .rfa 族后重新获取目录。');
  if (catalogDiagnostics.interiorWallOnlyFallback) {
    warnings.push('当前 Revit 目录仅有内墙类型，默认墙和外墙已回退到内墙类型。请添加外墙或常规墙类型。');
  }
  if (catalogDiagnostics.curtainWallBareDefault) {
    warnings.push(defaultCurtainMullionTypeId
      ? '默认幕墙为无网格、无竖梃类型。CAD 构建可使用已核验的原生竖梃类型预先配置。'
      : '默认幕墙为无网格、无竖梃类型。请添加店面或带网格和竖梃的幕墙类型。');
  }
  const foundation = foundationBindings(groups.OST_StructuralFoundation);
  const door = openingBindings(groups.OST_Doors, true);
  const window = openingBindings(groups.OST_Windows, false);
  const levels = [...new Map((snapshot.levels ?? []).filter(level => validId(level?.id) && Number.isFinite(level.elevationMm))
    .map(({ id, name, elevationMm }) => [id, { id, name, elevationMm }])).values()]
    .sort((a, b) => a.elevationMm - b.elevationMm || a.id - b.id);
  const gridsByName = new Map();
  for (const entry of snapshot.grids ?? []) {
    const rawName = typeof entry === 'string' ? entry : entry?.name;
    if (typeof rawName !== 'string') continue;
    const key = normalized(rawName).toUpperCase();
    if (!key) continue;
    const name = rawName.trim();
    const id = validId(entry?.id) ? entry.id : validId(entry?.elementId) ? entry.elementId : null;
    const previous = gridsByName.get(key);
    if (!previous || (id !== null && (previous.id === null || id < previous.id))) {
      gridsByName.set(key, { id, name });
    }
  }
  const grids = [...gridsByName.values()].sort((a, b) => gridNameOrder.compare(a.name, b.name)
    || (a.name < b.name ? -1 : Number(a.name > b.name)));
  const materials = Array.isArray(snapshot.materials) ? snapshot.materials : [];
  const materialEntries = new Map(materials.filter(entry => validId(entry?.id) &&
    (!entry.className || entry.className === 'Material')).map(entry => [entry.id, entry]));
  const matches = [...materialEntries.values()].filter(entry => /百叶|louv(?:er|re)/i.test(normalized(entry.name)));
  const louverMaterialId = validId(snapshot.louverMaterialId) ? snapshot.louverMaterialId
    : matches.length === 1 ? matches[0].id : null;
  const louverMaterialHasModelPattern = louverMaterialId !== null && (
    (louverMaterialId === snapshot.louverMaterialId && snapshot.louverMaterialHasModelPattern === true) ||
    materialEntries.get(louverMaterialId)?.hasModelPattern === true);
  const deliveryViewTypes = {};
  const viewFamilyTypes = [...merged.values()].filter(entry => entry.className === 'ViewFamilyType')
    .sort((a, b) => a.id - b.id);
  for (const [key, family] of [
    ['floorPlanViewFamilyTypeId', 'FloorPlan'], ['view3dFamilyTypeId', 'ThreeDimensional'], ['sectionViewFamilyTypeId', 'Section']
  ]) {
    const type = viewFamilyTypes.find(entry => entry.viewFamily === family);
    if (type) deliveryViewTypes[key] = type.id;
  }
  return {
    levels, grids, wallTypes, defaultWallTypeId: defaultWall?.id ?? null, exteriorWallTypeId: defaultWall?.id ?? null,
    interiorWallTypeId: interiorWallType?.id ?? null, catalogDiagnostics,
    ...deliveryViewTypes,
    curtainWallTypeId: curtainType?.id ?? null,
    ...(defaultCurtainMullionTypeId && { defaultCurtainMullionTypeId }),
    floorTypeId: rankEntries(groups.OST_Floors, name =>
      2 * Number(/结构|混凝土|通用|structural|concrete|generic|slab/i.test(name))
      - 4 * Number(/雨篷|雨棚|占位|铺装|装饰|placeholder|canopy|paving|finish/i.test(name)))[0]?.id ?? null,
    ceilingTypeId: rankEntries(groups.OST_Ceilings, name =>
      2 * Number(/石膏|复合|矿棉|通用|gypsum|compound|generic|plain/i.test(name)))[0]?.id ?? null,
    roofTypeId: groups.OST_Roofs[0]?.id ?? null,
    railingTypeId: rankEntries(groups.OST_StairsRailing, name => /1100|1200|防护|guard/i.test(name) ? 2 : /玻璃|glass/i.test(name) ? -1 : 0)[0]?.id ?? null,
    stairTypeId: groups.OST_Stairs[0]?.id ?? null,
    defaultColumnSymbolId: column.defaultId, columnSymbolMap: column.map,
    defaultBeamSymbolId: beam.defaultId, beamSymbolMap: beam.map,
    defaultFoundationSymbolId: foundation.defaultId, foundationSymbolMap: foundation.map, wallFoundationTypeId: foundation.wallId,
    ...(foundation.pileIds.length && { pileFoundationSymbolIds: foundation.pileIds }),
    defaultDoorSymbolId: door.defaultId, doubleDoorSymbolId: door.doubleId,
    ...(door.singleIds.length && { singleLeafDoorSymbolIds: door.singleIds }),
    fireDoorSymbolId: door.fireId, doorSymbolMap: door.map,
    doubleFireDoorSymbolId: door.doubleFireId, fireShutterSymbolId: door.fireShutterId,
    steelDoorSymbolId: door.steelId, doubleSteelDoorSymbolId: door.doubleSteelId,
    fireWindowSymbolId: window.fireWindowId, fixedWindowSymbolId: window.fixedId, casementWindowSymbolId: window.casementId,
    defaultWindowSymbolId: window.defaultId, louverWindowSymbolId: window.louverId, windowSymbolMap: window.map,
    existingOpeningTypeNames: ['OST_Doors', 'OST_Windows'].flatMap(category => groups[category]
      .filter(entry => normalized(typeName(entry)))
      .map(entry => ({ category, name: typeName(entry), symbolId: entry.id }))),
    ...(snapshot.doorDimensionParams !== undefined && { doorDimensionParams: snapshot.doorDimensionParams }),
    ...(snapshot.windowDimensionParams !== undefined && { windowDimensionParams: snapshot.windowDimensionParams }),
    louverMaterialId, louverMaterialHasModelPattern,
    metadata: {
      source: 'revit_live_readonly', capturedAt: new Date().toISOString(),
      revitBuild: snapshot.revitBuild ?? null,
      documentTitle: snapshot.document?.title ?? null,
      documentIdentity: snapshot.document?.identity ?? null,
      gridCount: grids.length,
      countsByCategory: Object.fromEntries(Object.entries(groups).map(([key, entries]) => [key, entries.length])),
      warnings
    }
  };
}

function openingDimensionParams(item) {
  const dimension = pattern => {
    const matches = (Array.isArray(item?.parameters) ? item.parameters : [])
      .filter(parameter => pattern.test(normalized(parameter?.name)));
    if (matches.length !== 1) return null;
    const { id, name, readOnly, storageType } = matches[0];
    return Number.isSafeInteger(id) && id !== 0 && readOnly !== true && (!storageType || storageType === 'Double')
      ? { parameterId: id, name } : null;
  };
  const width = dimension(/^(?:width|宽度)$/i);
  const height = dimension(/^(?:height|高度)$/i);
  return width && height && width.parameterId !== height.parameterId ? { width, height } : null;
}

/** Read the active document through context and bounded category searches. */
export async function fetchLiveRevitCatalog({ callRevitImpl = callRevit, pageSize = 200, maxPagesPerCategory = 10,
  includeMaterials = false, includeOpeningTypeParams = false, includeFamilyLibrary = false, facadeMaterialStage } = {}) {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500 ||
      !Number.isSafeInteger(maxPagesPerCategory) || maxPagesPerCategory < 1 || (maxPagesPerCategory - 1) * pageSize > 100000) {
    throw new RangeError('Live catalog pagination exceeds the supported Revit search bounds.');
  }
  const context = await callRevitImpl('revit.context.get', {});
  if (context.active === false) throw new Error(context.message ?? 'Open a project in Revit first.');
  const facadePin = facadeMaterialStage === undefined ? null : context.document;
  if (facadeMaterialStage !== undefined && (context.active !== true || !facadePin?.identity ||
      facadePin.isFamilyDocument === true || !Number.isSafeInteger(facadePin.revision) || facadePin.revision < 0))
    throw new Error('Facade evidence requires an active project with a document identity and revision.');
  const pins = facadePin ? {documentIdentity:facadePin.identity, expectedRevision:facadePin.revision} : {};
  const facadeEvidence = facadePin ? await readLiveFacadeCatalog(facadeMaterialStage, facadePin, callRevitImpl) : null;
  const warnings = [];
  const typesByCategory = {};
  async function searchCategory(category, types) {
    const items = [];
    for (let page = 0; page < maxPagesPerCategory; page++) {
      let result;
      try {
        result = await callRevitImpl('revit.search', { category, types, limit: pageSize, offset: page * pageSize, ...pins });
        if (!Array.isArray(result?.items)) throw new Error('Search did not return an item list.');
      } catch (error) {
        if (facadePin || error.name === 'AbortError' || error.code === 'no_active_document') throw error;
        warnings.push(`${category}: ${error.message ?? error}`);
        if (!types) return [];
        break;
      }
      if ((facadePin && result.documentIdentity !== facadePin.identity) ||
          (context.document?.identity && result.documentIdentity && result.documentIdentity !== context.document.identity)) {
        throw new Error('The active Revit document changed during live catalog discovery.');
      }
      items.push(...result.items);
      if (result.hasMore !== true) break;
      if (page + 1 === maxPagesPerCategory) {
        if (facadePin) throw new Error(`${category}: pinned catalog search reached the page limit.`);
        warnings.push(`${category}: search reached the page limit.`);
        if (category === 'OST_Materials') return [];
      }
    }
    return items;
  }
  for (const category of Object.keys(categories)) {
    if (category === 'OST_CurtainWallMullions') continue;
    typesByCategory[category] = await searchCategory(category, true);
  }
  const grids = await searchCategory('OST_Grids', false);
  const materials = includeMaterials === true ? await searchCategory('OST_Materials', false) : context.materials;
  const snapshot = { ...context, typesByCategory, grids, materials, warnings };
  let catalog = synthesizeRevitCatalogFromSnapshot(snapshot);
  if (catalog.catalogDiagnostics.curtainWallBareDefault && !catalog.defaultCurtainMullionTypeId) {
    typesByCategory.OST_CurtainWallMullions = await searchCategory('OST_CurtainWallMullions', true);
    catalog = synthesizeRevitCatalogFromSnapshot(snapshot);
  }
  if (includeFamilyLibrary) {
    const documentIdentity = context.document?.identity;
    const expectedRevision = context.document?.revision;
    if (typeof documentIdentity !== 'string' || !documentIdentity || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new Error('Family-library discovery requires the active document identity and revision.');
    }
    const library = await callRevitImpl('revit.family.library.get', { documentIdentity, expectedRevision });
    if (library?.documentIdentity !== documentIdentity || library.documentRevision !== expectedRevision) {
      throw new Error('The active Revit document changed during family-library discovery.');
    }
    catalog.familyLibrary = { assets: library.assets, catalogSha256: library.catalogSha256 };
    const sources = [
      ...(!catalog.catalogDiagnostics?.beamSteelOnlyFallback ? [catalog.defaultBeamSymbolId] : []),
      ...(!catalog.catalogDiagnostics?.columnSteelOnlyFallback ? [catalog.defaultColumnSymbolId] : [])
    ].filter(validId);
    if (sources.length) {
      const report = await callRevitImpl('revit.inspect', { elementIds: [...new Set(sources)] });
      const active = (await callRevitImpl('revit.context.get', {}))?.document;
      if (active?.identity !== documentIdentity || active.revision !== expectedRevision) {
        throw new Error('The active Revit document changed during structural type discovery.');
      }
      catalog.structuralCopySources = Object.fromEntries((report?.items ?? []).flatMap(row => {
        const s = row?.summary;
        if (!sources.includes(s?.id) || !isRectangularConcreteFamily(s.family ?? '')) return [];
        const parameters = row.parameters ?? [];
        const width = parameters.filter(p => /^(?:b|width|宽度|截面宽度)$/iu.test(p.name));
        const depth = parameters.filter(p => /^(?:h|height|depth|高度|截面高度)$/iu.test(p.name));
        return width.length === 1 && depth.length === 1 ? [[s.id, { source: s, dimensions: [width[0], depth[0]] }]] : [];
      }));
    }
  }
  if (facadePin) {
    catalog.metadata.documentRevision = facadePin.revision;
    catalog.facadeEvidence = facadeEvidence;
  }
  const verifyFinalPin = async () => {
    if (!facadePin) return;
    const final = await callRevitImpl('revit.context.get', {});
    if (final.active !== true || final.document?.identity !== facadePin.identity || final.document.revision !== facadePin.revision)
      throw new Error('The active Revit document or revision changed during facade catalog discovery.');
  };
  const openingTypes = [
    ['doorDimensionParams', catalog.defaultDoorSymbolId],
    ['windowDimensionParams', catalog.defaultWindowSymbolId]
  ].filter(([, id]) => validId(id));
  if (!includeOpeningTypeParams || !openingTypes.length) {
    await verifyFinalPin();
    return catalog;
  }

  let inspection;
  try {
    inspection = await callRevitImpl('revit.inspect', { elementIds: [...new Set(openingTypes.map(([, id]) => id))], ...pins });
  } catch (error) {
    if (facadePin || error.name === 'AbortError' || error.code === 'no_active_document') throw error;
    catalog.metadata.warnings.push(`Opening type inspection: ${error.message ?? error}`);
  }
  if (context.document?.identity && inspection?.documentIdentity &&
      inspection.documentIdentity !== context.document.identity) {
    throw new Error('The active Revit document changed during live catalog discovery.');
  }
  const items = Array.isArray(inspection?.items) ? inspection.items : [];
  for (const [field, id] of openingTypes) {
    catalog[field] = openingDimensionParams(items.find(item => item?.summary?.id === id));
    if (!catalog[field]) catalog.metadata.warnings.push(`Opening type ${id}: writable Width/Height parameter IDs unavailable.`);
  }
  await verifyFinalPin();
  return catalog;
}
