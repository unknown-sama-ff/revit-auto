import { classifyOpeningCode } from './cad-semantic-extractor.mjs';
import { validateArchitectureTypeCopy } from './architecture-type-copy.mjs';

const doors = new Set(['door', 'double_leaf_door', 'fire_door', 'steel_door', 'aluminum_glass_door', 'fire_shutter', 'OST_Doors']);
const windows = new Set(['window', 'fixed_window', 'casement_window', 'fire_window', 'louver', 'OST_Windows']);
const validId = id => Number.isSafeInteger(id) && id > 0;
const normalizeTypeName = value => typeof value === 'string' ? value.normalize('NFKC').trim().toUpperCase() : '';

export function specialtyOpeningSourceKey(category, wide) {
  switch (category) {
    case 'fire_door': return wide ? 'doubleFireDoorSymbolId' : 'fireDoorSymbolId';
    case 'steel_door': return wide ? 'doubleSteelDoorSymbolId' : 'steelDoorSymbolId';
    case 'fire_shutter': return 'fireShutterSymbolId';
    case 'fire_window': return 'fireWindowSymbolId';
    case 'louver': return 'louverWindowSymbolId';
    case 'fixed_window': return 'fixedWindowSymbolId';
    case 'casement_window': return 'casementWindowSymbolId';
    default: return null;
  }
}

export function normalizeOpeningCategory(category) {
  if (/^(?:OST_Doors|doors?|门)$/i.test(category)) return 'OST_Doors';
  if (/^(?:OST_Windows|windows?|窗)$/i.test(category)) return 'OST_Windows';
  return category;
}

export function normalizeOpeningCode(value) {
  const label = normalizeTypeName(value).replace(/^(?:DOOR|WINDOW|WIN)[\s_-]+/, '')
    .split('(', 1)[0].trim().replace(/#\d+X?$/, '').trim();
  // Keep schedule variants such as M1021-A distinct from separator variants such as M-1021.
  const code = label.match(/^([\p{L}]+)[\s_-]*(\d+)((?:-[\p{L}\d]+)?)(?=$|[\s_])/u);
  return code ? code[1] + code[2] + code[3] : label.split(/[\s_]/, 1)[0];
}

function openingNameEntries(names) {
  if (Array.isArray(names)) return names.map(entry => typeof entry === 'string' ? { name: entry } : entry);
  return Object.entries(names ?? {}).map(([name, value]) => typeof value === 'object'
    ? { name, ...value } : { name, symbolId: value });
}

function existingOpeningLookup(catalog) {
  const names = [
    ...openingNameEntries(catalog.existingOpeningTypeNames),
    ...(catalog.familyTypes ?? []),
    ...(catalog.liveCatalog?.familyTypes ?? [])
  ];
  const codeMaps = new Map([
    ['OST_Doors', [catalog.doorSymbolMap, catalog.doorTypeByCode]],
    ['OST_Windows', [catalog.windowSymbolMap, catalog.windowTypeByCode]]
  ].map(([category, sources]) => [category, new Map(sources.flatMap(source =>
    Object.entries(source ?? {}).flatMap(([code, entry]) => {
      const id = entry?.symbolId ?? entry?.id ?? entry;
      return validId(id) ? [[normalizeOpeningCode(code), { symbolId: id, typeName: entry?.typeName ?? entry?.name }]] : [];
    })))]));

  return (category, code, typeName) => {
    const rows = names.filter(entry => entry && (!entry.category || normalizeOpeningCategory(entry.category) === category))
      .map(entry => ({ typeName: entry.type ?? entry.typeName ?? entry.name, symbolId: entry.symbolId ?? entry.id }));
    const exact = rows.filter(row => typeName && normalizeTypeName(row.typeName) === normalizeTypeName(typeName));
    const mapped = codeMaps.get(category).get(code);
    const matches = exact.length ? exact : rows.filter(row => normalizeOpeningCode(row.typeName) === code);
    if (!exact.length && mapped) {
      return { ...mapped, typeName: mapped.typeName ?? matches.find(row => row.symbolId === mapped.symbolId)?.typeName };
    }
    if (!matches.length) return null;
    const ids = new Set(matches.map(row => row.symbolId).filter(validId));
    const mappedId = mapped?.symbolId;
    const symbolId = ids.size === 1 ? [...ids][0] : (ids.has(mappedId) || !ids.size ? mappedId : null);
    return { typeName: matches.find(row => row.symbolId === symbolId)?.typeName ?? matches[0].typeName, symbolId: symbolId ?? null };
  };
}

function openingRows(openings) {
  const inventory = openings?.inventory ?? openings;
  if (Array.isArray(inventory)) return inventory;
  if (!inventory || typeof inventory !== 'object') return [];
  return Object.entries(inventory).map(([code, row]) => ({ code, ...row }));
}

export function buildOpeningTypeCopyPlan({ semanticReport, revitCatalog = null, isLiveCatalog = false, options = {} } = {}) {
  const operations = [], batches = [], typeBindings = [], skippedExisting = [], skippedCodes = [], warnings = [];
  const result = { operations, batches, typeBindings, skippedExisting, skippedCodes, warnings };
  if (options.autoCreateOpeningTypes === false) return result;

  function skip(code, reason, message) {
    skippedCodes.push({ code, reason });
    warnings.push(`${code}: ${message}`);
  }

  const seen = new Set(), operationIds = new Set(), sourceNames = new Map();
  const catalog = revitCatalog ?? {};
  const findExisting = existingOpeningLookup(catalog);
  for (const row of openingRows(semanticReport?.openings)) {
    const code = normalizeTypeName(row?.code);
    const normalizedCode = normalizeOpeningCode(code);
    if (!normalizedCode) continue;
    const classification = row.category ?? classifyOpeningCode(normalizedCode).category;
    const isDoor = doors.has(classification);
    if (!isDoor && !windows.has(classification)) continue;
    const category = isDoor ? 'OST_Doors' : 'OST_Windows';
    const key = `${category}:${normalizedCode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { widthMm, heightMm } = row;
    const hasDimensions = [widthMm, heightMm].every(value => Number.isFinite(value) && Math.round(value) > 0 &&
      Math.round(value) <= 1e8);

    const wide = isDoor && classification !== 'fire_shutter' &&
      (Math.round(widthMm) >= 1400 || row.isDoubleLeaf === true || row.expectedLeafMode === 'double' ||
      classification === 'double_leaf_door');
    const specialtyKey = specialtyOpeningSourceKey(classification, wide);
    const sourceTypeId = specialtyKey ? catalog[specialtyKey]
      : wide ? catalog.doubleDoorSymbolId : isDoor ? catalog.defaultDoorSymbolId : catalog.defaultWindowSymbolId;
    const names = sourceNames.get(sourceTypeId) ?? new Set();
    const nameCode = normalizedCode.replace(/[\\/:{}\[\]|;<>?`~\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 150).trim() || 'Opening';
    const nameBase = hasDimensions ? `${nameCode} (${Math.round(widthMm)}x${Math.round(heightMm)})` : null;
    let name = nameBase;
    for (let index = 2; name && names.has(name); index++) name = `${nameBase} ${index}`;
    const existing = findExisting(category, normalizedCode, name) ??
      (row.aliases ?? []).map(alias => findExisting(category, normalizeOpeningCode(alias), null)).find(Boolean);
    if (existing) {
      const binding = { code, category, typeName: existing.typeName ?? name ?? code, symbolId: existing.symbolId };
      skippedExisting.push(binding);
      if (validId(existing.symbolId)) typeBindings.push({ ...binding, sourceTypeId: existing.symbolId });
      else warnings.push(`${code}: 已存在匹配的门窗类型，但无法确定唯一的类型 ID，已跳过类型复制。`);
      if (name) {
        names.add(name);
        sourceNames.set(sourceTypeId, names);
      }
      continue;
    }
    if (!hasDimensions) continue;
    if (/^(?:BM|ZM)\d/u.test(normalizedCode) && !specialtyKey) {
      skip(code, 'explicit_door_mapping_required', '本项目门型代号只可用于对账，须绑定对应门族后再建模。');
      continue;
    }
    if (!validId(sourceTypeId) || (wide && (sourceTypeId === catalog.defaultDoorSymbolId ||
        catalog.singleLeafDoorSymbolIds?.includes(sourceTypeId)))) {
      if (wide) skip(code, 'missing_double_door_source', '缺少经明确绑定的双扇门源类型，已跳过类型复制。');
      else skip(code, 'missing_source_type', `缺少${isLiveCatalog ? '当前 Revit 目录中的' : ''}${category} 源类型，已跳过类型复制。`);
      continue;
    }
    const params = isDoor ? options.doorDimensionParams ?? catalog.doorDimensionParams
      : options.windowDimensionParams ?? catalog.windowDimensionParams;

    const idBase = `otype_${code.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'opening'}`;
    let id = idBase;
    for (let index = 2; operationIds.has(id); index++) id = `${idBase}_${index}`;
    const op = {
      operationType: 'duplicate_architecture_type', id, sourceTypeId, name, category,
      dimensions: [
        { parameterId: params?.width?.parameterId, name: params?.width?.name, valueMm: Math.round(widthMm) },
        { parameterId: params?.height?.parameterId, name: params?.height?.name, valueMm: Math.round(heightMm) }
      ]
    };
    try {
      validateArchitectureTypeCopy(op);
    } catch (error) {
      if (error.name !== 'ZodError') throw error;
      skip(code, 'missing_dimension_params', '缺少有效且不同的宽度与高度参数 ID 和原生参数名，已跳过类型复制。');
      continue;
    }
    operationIds.add(id);
    names.add(name);
    sourceNames.set(sourceTypeId, names);
    operations.push(op);
    typeBindings.push({ opId: id, code, typeName: name, category, sourceTypeId, widthMm, heightMm });
  }

  const limit = Math.max(1, Math.min(1000, Math.trunc(options.maxOpsPerBatch) || 900));
  for (let offset = 0; offset < operations.length; offset += limit) {
    const chunk = operations.slice(offset, offset + limit);
    const suffix = operations.length > limit ? `_${batches.length + 1}` : '';
    batches.push({
      batchId: `03_architecture_batch_00_opening_types${suffix}`, stage: '03_architecture', floorKey: 'OPENING_TYPES',
      summary: 'Opening schedule type copies', operations: chunk,
      operationTypes: { duplicate_architecture_type: chunk.length }
    });
  }
  return result;
}
