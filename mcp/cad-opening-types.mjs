import { classifyOpeningCode } from './cad-semantic-extractor.mjs';
import { validateArchitectureTypeCopy } from './architecture-type-copy.mjs';

const doors = new Set(['door', 'double_leaf_door', 'fire_door', 'steel_door', 'aluminum_glass_door', 'OST_Doors']);
const windows = new Set(['window', 'louver', 'OST_Windows']);
const validId = id => Number.isSafeInteger(id) && id > 0;

function openingRows(openings) {
  const inventory = openings?.inventory ?? openings;
  if (Array.isArray(inventory)) return inventory;
  if (!inventory || typeof inventory !== 'object') return [];
  return Object.entries(inventory).map(([code, row]) => ({ code, ...row }));
}

export function buildOpeningTypeCopyPlan({ semanticReport, revitCatalog = null, isLiveCatalog = false, options = {} } = {}) {
  const operations = [], batches = [], typeBindings = [], skippedCodes = [], warnings = [];
  const result = { operations, batches, typeBindings, skippedCodes, warnings };
  if (options.autoCreateOpeningTypes === false) return result;

  function skip(code, reason, message) {
    skippedCodes.push({ code, reason });
    warnings.push(`${code}: ${message}`);
  }

  const seen = new Set(), operationIds = new Set(), sourceNames = new Map();
  const catalog = revitCatalog ?? {};
  for (const row of openingRows(semanticReport?.openings)) {
    const code = typeof row?.code === 'string' ? row.code.normalize('NFKC').trim().toUpperCase() : '';
    if (!code) continue;
    const classification = row.category ?? classifyOpeningCode(code).category;
    const isDoor = doors.has(classification);
    if (!isDoor && !windows.has(classification)) continue;
    const category = isDoor ? 'OST_Doors' : 'OST_Windows';
    const key = `${category}:${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const map = isDoor ? catalog.doorSymbolMap : catalog.windowSymbolMap;
    if (validId(map?.[code] ?? map?.[row.code])) continue;
    const { widthMm, heightMm } = row;
    if (![widthMm, heightMm].every(value => Number.isFinite(value) && Math.round(value) > 0 &&
        Math.round(value) <= 1e8)) continue;

    const wide = isDoor && (Math.round(widthMm) >= 1400 || row.isDoubleLeaf === true || row.expectedLeafMode === 'double' ||
      classification === 'double_leaf_door');
    const sourceTypeId = wide ? catalog.doubleDoorSymbolId : (isDoor
      ? [classification === 'fire_door' ? catalog.fireDoorSymbolId : undefined, catalog.defaultDoorSymbolId]
      : [classification === 'louver' ? catalog.louverWindowSymbolId : undefined, catalog.defaultWindowSymbolId]).find(validId);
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
    const names = sourceNames.get(sourceTypeId) ?? new Set();
    const nameCode = code.replace(/[\\/:{}\[\]|;<>?`~\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 150).trim() || 'Opening';
    const nameBase = `${nameCode} (${Math.round(widthMm)}x${Math.round(heightMm)})`;
    let name = nameBase;
    for (let index = 2; names.has(name.toUpperCase()); index++) name = `${nameBase} ${index}`;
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
    names.add(name.toUpperCase());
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
