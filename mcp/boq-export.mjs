import fs from 'node:fs/promises';
import path from 'node:path';
import { newDeliveryDirectory, readCadText, spreadsheetCsvCell } from './local-files.mjs';
import { buildXlsxWorkbookBuffer } from './xlsx-writer.mjs';
import { ledgerDigest, scopeFloorKey } from './cad-expected-scope.mjs';
import { openingInventory, scopeLevels, openingKey } from './cad-scope-matching.mjs';
import { renderBoqDashboardHtml } from './boq-dashboard.mjs';

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round4(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function validNonnegative(raw) {
  return (typeof raw === 'number' || typeof raw === 'string' && raw.trim() !== '') &&
    Number.isFinite(Number(raw)) && Number(raw) >= 0;
}

function rate(raw, fallback = 0) {
  const n = parseRate(raw, raw == null || raw === '' ? fallback : NaN);
  if (!Number.isFinite(n) || n < 0) throw Object.assign(new Error('Pricing rate must be finite and nonnegative.'), { code: 'invalid_pricing_rate' });
  return round4(n);
}

function parseRate(raw, fallback = 0) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : fallback;
  const s = String(raw).trim();
  if (!s) return fallback;
  if (s.endsWith('%')) {
    const v = Number(s.slice(0, -1).trim());
    return Number.isFinite(v) ? v / 100 : fallback;
  }
  const v = Number(s);
  return Number.isFinite(v) ? v : fallback;
}

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"' && csvText[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cur.trim());
      cur = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && csvText[i + 1] === '\n') i++;
      row.push(cur.trim());
      if (row.some(cell => cell.length > 0)) rows.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inQuotes) throw Object.assign(new Error("Unclosed pricing CSV quote."), { code: "invalid_pricing_csv" });
  row.push(cur.trim());
  if (row.some(cell => cell.length > 0)) rows.push(row);
  return rows;
}

const PRICING_HEADER_MAP = {
  discipline: 'discipline', '专业': 'discipline',
  category: 'category', '类别': 'category', '构件类别': 'category',
  categoryname: 'categoryName', '类别名称': 'categoryName',
  familyname: 'familyName', '族名称': 'familyName',
  typename: 'typeName', '类型名称': 'typeName',
  material: 'material', '主材质': 'material', '材质': 'material',
  basis: 'basis', '计价基准': 'basis', '工程量依据': 'basis',
  unit: 'unit', '单位': 'unit', '计量单位': 'unit',
  unitprice: 'unitPrice', '单价': 'unitPrice', '综合单价': 'unitPrice',
  wasterate: 'wasteRate', '损耗率': 'wasteRate', '损耗': 'wasteRate',
  quotacode: 'quotaCode', '定额编码': 'quotaCode', '清单编码': 'quotaCode',
  boqcode: 'boqCode', '项目编码': 'boqCode',
  projectname: 'projectName', '项目名称': 'projectName',
  featuredesc: 'featureDesc', '项目特征': 'featureDesc', '项目特征描述': 'featureDesc',
  materialunitprice: 'materialUnitPrice', '主材单价': 'materialUnitPrice',
  materialcost: 'materialCost', '材料费': 'materialCost', '材料单价': 'materialCost',
  laborcost: 'laborCost', '人工费': 'laborCost', '人工单价': 'laborCost',
  equipmentcost: 'equipmentCost', '机械费': 'equipmentCost', '机械单价': 'equipmentCost',
  keywords: 'keywords', '关键词': 'keywords', '规格关键词': 'keywords', speckeywords: 'keywords',
  excludekeywords: 'excludeKeywords', '排除词': 'excludeKeywords', '排除关键词': 'excludeKeywords', exclude: 'excludeKeywords',
  notes: 'notes', '备注': 'notes'
};

const REGION_HEADER_MAP = {
  regioncode: 'regionCode', '地区编码': 'regionCode', '邮编': 'regionCode', zip: 'regionCode', zipcode: 'regionCode',
  regionname: 'region', region: 'region', '地区名称': 'region', '地区': 'region', '城市': 'region',
  material: 'material', '材料系数': 'material', '材料调差': 'material', materialfactor: 'material',
  labor: 'labor', '人工系数': 'labor', '人工调差': 'labor', laborfactor: 'labor', labour: 'labor',
  equipment: 'equipment', '机械系数': 'equipment', '机械调差': 'equipment', equipmentfactor: 'equipment',
  composite: 'composite', '综合系数': 'composite', '综合调差': 'composite', compositefactor: 'composite'
};

const BASIS_UNIT_LABELS = {
  count: '个/樘',
  lengthM: 'm',
  areaM2: 'm²',
  volumeM3: 'm³'
};

function normalizeSearchText(value) {
  return String(value ?? '')
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .trim()
    .toLowerCase();
}

function parseKeywordList(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[;；|]/);
  return [...new Set(items.map(normalizeSearchText).filter(Boolean))];
}

function parseMultiplier(raw, fieldName = 'modifier') {
  if (raw === undefined || raw === null || raw === '') return 1;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw Object.assign(new Error(`Region ${fieldName} multiplier must be finite and positive.`), { code: 'invalid_region_modifier' });
    }
    return round4(raw);
  }
  const s = String(raw).trim();
  if (!s) return 1;
  if (s.endsWith('%')) {
    if (/^0(?:\.0+)?%$/.test(s)) return 1;
    if (!/^[+-]\d+(?:\.\d+)?%$/.test(s)) {
      throw Object.assign(
        new Error(`Region ${fieldName} percentage must include an explicit +/- sign (e.g. "+5%", "-3%") or be a positive multiplier (e.g. 1.05).`),
        { code: 'invalid_region_modifier' }
      );
    }
    const mult = round4(1 + Number(s.slice(0, -1)) / 100);
    if (!Number.isFinite(mult) || mult <= 0) {
      throw Object.assign(new Error(`Region ${fieldName} multiplier must remain positive after percentage adjustment.`), { code: 'invalid_region_modifier' });
    }
    return mult;
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) {
    throw Object.assign(new Error(`Region ${fieldName} multiplier must be finite and positive.`), { code: 'invalid_region_modifier' });
  }
  return round4(n);
}

/**
 * Parse a regional cost-modifier CSV (regionCode/ZIP/city -> material/labor/equipment/composite multipliers).
 */
export function parseRegionModifiersCsv(csvText) {
  const clean = String(csvText ?? '').replace(/^\uFEFF/, '');
  const parsedRows = parseCsvRows(clean);
  if (parsedRows.length < 2) return [];
  const rawHeaders = parsedRows[0];
  const keys = rawHeaders.map(h => REGION_HEADER_MAP[h.replace(/\s+/g, '').toLowerCase()] ?? REGION_HEADER_MAP[h.trim()] ?? null);
  const records = [];
  for (let i = 1; i < parsedRows.length; i++) {
    const cells = parsedRows[i];
    const row = {};
    for (let c = 0; c < keys.length; c++) {
      const k = keys[c];
      if (!k || cells[c] === undefined || cells[c] === '') continue;
      row[k] = cells[c];
    }
    const regionCode = String(row.regionCode ?? '').trim();
    const region = String(row.region ?? regionCode).trim();
    if (!regionCode && !region) {
      throw Object.assign(new Error(`Region modifiers CSV row ${i + 1} requires regionCode or region name.`), { code: 'invalid_region_modifier' });
    }
    const entry = {
      ...(regionCode ? { regionCode } : {}),
      region,
      material: parseMultiplier(row.material, 'material'),
      labor: parseMultiplier(row.labor, 'labor'),
      equipment: parseMultiplier(row.equipment, 'equipment')
    };
    if (row.composite !== undefined && row.composite !== '') {
      entry.composite = parseMultiplier(row.composite, 'composite');
    }
    records.push(entry);
  }
  return records;
}

function normalizeRegionModifiers(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) {
    throw Object.assign(new Error('regionModifiers must be an object.'), { code: 'invalid_region_modifier' });
  }
  const regionCode = raw.regionCode !== undefined && raw.regionCode !== null ? String(raw.regionCode).trim() : '';
  const region = raw.region !== undefined && raw.region !== null ? String(raw.region).trim() : (raw.regionName ? String(raw.regionName).trim() : regionCode);
  const normalized = {
    ...(regionCode ? { regionCode } : {}),
    ...(region ? { region } : {}),
    material: parseMultiplier(raw.material, 'material'),
    labor: parseMultiplier(raw.labor, 'labor'),
    equipment: parseMultiplier(raw.equipment, 'equipment')
  };
  if (raw.composite !== undefined && raw.composite !== null && raw.composite !== '') {
    normalized.composite = parseMultiplier(raw.composite, 'composite');
  }
  return normalized;
}

/**
 * Parse a UTF-8 (optional BOM) pricing CSV into normalized pricing rules.
 */
export function parsePricingCsv(csvText) {
  const clean = String(csvText ?? '').replace(/^\uFEFF/, '');
  const parsedRows = parseCsvRows(clean);
  if (parsedRows.length < 2) return [];
  const rawHeaders = parsedRows[0];
  const keys = rawHeaders.map(h => PRICING_HEADER_MAP[h.replace(/\s+/g, '').toLowerCase()] ?? PRICING_HEADER_MAP[h.trim()] ?? null);
  const rules = [];
  for (let i = 1; i < parsedRows.length; i++) {
    const cells = parsedRows[i];
    const rule = {};
    for (let c = 0; c < keys.length; c++) {
      const k = keys[c];
      if (!k || cells[c] === undefined || cells[c] === '') continue;
      rule[k] = cells[c];
    }
    let hasComponentCosts = false;
    for (const comp of ['materialCost', 'laborCost', 'equipmentCost']) {
      if (rule[comp] !== undefined) {
        if (!validNonnegative(rule[comp])) {
          throw Object.assign(new Error(`Pricing CSV row ${i + 1} requires a finite nonnegative ${comp}.`), { code: 'invalid_pricing_csv' });
        }
        rule[comp] = round2(Number(rule[comp]));
        hasComponentCosts = true;
      }
    }
    if (rule.unitPrice === undefined && hasComponentCosts) {
      rule.unitPrice = round2((rule.materialCost ?? 0) + (rule.laborCost ?? 0) + (rule.equipmentCost ?? 0));
    }
    const price = Number(rule.unitPrice);
    if (!validNonnegative(rule.unitPrice)) throw Object.assign(new Error("Pricing CSV row " + (i + 1) + " requires a finite nonnegative unit price."), { code: "invalid_pricing_csv" });
    rule.unitPrice = price;
    if (rule.wasteRate !== undefined) rule.wasteRate = rate(rule.wasteRate);
    if (rule.keywords !== undefined) rule.keywords = parseKeywordList(rule.keywords);
    if (rule.excludeKeywords !== undefined) rule.excludeKeywords = parseKeywordList(rule.excludeKeywords);
    rules.push({ ...rule, ...gbPricingFields(rule) });
  }
  return rules;
}

function gbPricingFields(rule) {
  const projectName = String(rule.projectName ?? rule['项目名称'] ?? '').trim();
  const featureDesc = String(rule.featureDesc ?? rule['项目特征'] ?? rule['项目特征描述'] ?? '').trim();
  const boqCode = String(rule.boqCode ?? rule['项目编码'] ?? '').trim() || String(rule.quotaCode ?? '').trim();
  const materialUnitPrice = rule.materialUnitPrice ?? rule['主材单价'];
  if (materialUnitPrice !== undefined && !validNonnegative(materialUnitPrice)) {
    throw Object.assign(new Error('Material price must be finite and nonnegative.'), { code: 'invalid_pricing_rule' });
  }
  return {
    ...(projectName && { projectName }),
    ...(featureDesc && { featureDesc }),
    ...(boqCode && { boqCode }),
    ...(boqCode && !/^[0-9]{12}$/.test(boqCode) && { boqCodeWarning: '请核对项目编码：应为12位数字，原值已保留' }),
    ...(materialUnitPrice !== undefined && { materialUnitPrice: round2(materialUnitPrice) })
  };
}

function matchField(rowVal, ruleVal) {
  if (!ruleVal) return { matched: true, score: 0 };
  const a = String(rowVal ?? '').trim().toLowerCase();
  const b = String(ruleVal ?? '').trim().toLowerCase();
  if (!a || !b) return { matched: false, score: 0 };
  if (a === b) return { matched: true, score: 3 };
  if (a.includes(b)) return { matched: true, score: 1 };
  return { matched: false, score: 0 };
}


const OPENING_CATEGORY = new Set(['OST_DOORS', 'OST_WINDOWS', 'DOORS', 'WINDOWS', 'DOOR', 'WINDOW', '门', '窗']);
const isOpening = row => [row?.category, row?.categoryName]
  .some(value => OPENING_CATEGORY.has(String(value ?? '').trim().toUpperCase()));
const openingAreaColumns = ['洞口面积(m²)', '洞口面积来源'];
const isRecord = obj => obj !== null && typeof obj === 'object' && !Array.isArray(obj);
const validCount = n => Number.isSafeInteger(n) && n >= 0;
const openingArea = row => Number(row?.openingAreaM2) > 0 && validNonnegative(row?.openingAreaM2) ? round4(row.openingAreaM2) : '';
const openingColumnCells = row => [openingArea(row), typeof row?.openingAreaSource === 'string' ? row.openingAreaSource : ''];
const hasOpeningColumns = rows => rows.some(row => row &&
  (Object.hasOwn(row, 'openingAreaM2') || Object.hasOwn(row, 'openingAreaSource')));

function pricedQuantity(row, basis) {
  if (basis !== 'areaM2' || !isOpening(row) || !Object.hasOwn(row, 'openingAreaM2')) return { value: row[basis] };
  const useOpening = validNonnegative(row.openingAreaM2) && Number(row.openingAreaM2) > 0;
  const uncalibrated = row.openingAreaUncalibratedCount;
  const note = useOpening && validCount(uncalibrated) && uncalibrated > 0
    ? '仅计已校准洞口面积；' + uncalibrated + ' 个未校准（未估算）'
    : !useOpening ? '洞口面积不可用，沿用原面积' : '';
  return { value: useOpening ? row.openingAreaM2 : row[basis], note, metadata: {
    quantityBasisSource: useOpening ? 'openingAreaM2' : 'legacyAreaM2',
    ...(typeof row.openingAreaSource === 'string' && { openingAreaSource: row.openingAreaSource }),
    ...(validCount(uncalibrated) && { openingAreaUncalibratedCount: uncalibrated })
  } };
}

// Append rather than replace the existing area: geometric/material area and clear opening area are different evidence.
function appendOpeningColumns(rows, sourceRows, totalColumn) {
  if (!hasOpeningColumns(sourceRows)) return false;
  rows[0].push(...openingAreaColumns);
  for (const [i, source] of sourceRows.entries()) rows[i + 1].push(...openingColumnCells(source));
  const total = rows[sourceRows.length + 1];
  if (total) {
    const numeric = sourceRows.map(openingArea).filter(v => typeof v === 'number');
    total.push(numeric.length ? {
      formula: 'SUM(' + totalColumn + '2:' + totalColumn + (sourceRows.length + 1) + ')',
      cached: round4(numeric.reduce((sum, n) => sum + n, 0))
    } : '', '');
  }
  return true;
}

function idsText(value) {
  return Array.isArray(value) ? value.filter(id => typeof id === 'string' || Number.isSafeInteger(id)).join('；') : '';
}

function buildHealthSheet(health) {
  if (!isRecord(health)) return null;
  const rows = [
    ['检查项', '状态/提示', '数量', '表面积(m²)', '洞口面积(m²)', '表面积/洞口面积', '未校准数量', '构件ID', '备注']
  ];
  const { openingAreaCalibration, missingHost, zeroQuantityElements } = health;
  const count = n => validCount(n) ? n : '';
  const value = n => typeof n === 'number' && Number.isFinite(n) ? n : '';
  const text = v => typeof v === 'string' ? v : '';
  for (const [key, label] of [['doors', '门洞口面积'], ['windows', '窗洞口面积']]) {
    const item = openingAreaCalibration?.[key];
    if (!isRecord(item)) continue;
    rows.push([label, typeof item.warning === 'string' ? item.warning : item.warning === true ? '待复核' : '',
      count(item.count), value(item.surfaceAreaM2), value(item.openingAreaM2), value(item.ratio),
      count(item.uncalibratedCount), idsText(item.elementIds), '比例仅计算两种面积均有值的同一批构件']);
  }
  for (const [label, item] of [['宿主缺失', missingHost], ['工程量为零', zeroQuantityElements]]) {
    if (isRecord(item)) rows.push([label, '', count(item.count), '', '', '', '', idsText(item.elementIds), '']);
  }
  for (const [label, items] of [
    ['构件类别覆盖', health.categoryPresenceWarnings],
    ['工程量比例复核', health.ratioSanityWarnings]
  ]) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!isRecord(item)) continue;
      rows.push([label, text(item.code), count(item.count), '', '', value(item.ratio), '',
        idsText(item.elementIds), text(item.message ?? item.warning ?? item.category)]);
    }
  }
  const summary = health.summary;
  if (isRecord(summary)) {
    rows.push(['体检结果', text(summary.status), '', '', '', '', '', '',
      [
        ['告警', summary.healthWarnings ?? summary.warningCount],
        ['阻断', summary.healthBlockers ?? summary.blockerCount]
      ].filter(([, n]) => validCount(n)).map(([label, n]) => label + ' ' + n).join('；')]);
  }
  if (rows.length === 1) rows.push(['体检证据不可用', 'unknown']);
  return { name: 'BOQ体检', rows, totalRowIndex: -1 };
}

function summarizeHealthEvidence(health) {
  if (!isRecord(health)) return null;
  const evidence = {};
  const add = (key, value) => { if (validCount(value)) evidence[key] = value; };
  const calibration = health.openingAreaCalibration;
  const components = [calibration?.doors?.uncalibratedCount, calibration?.windows?.uncalibratedCount];
  add('missingHostCount', health.missingHost?.count);
  add('zeroQuantityCount', health.zeroQuantityElements?.count);
  if (components.every(validCount)) add('openingAreaUncalibrated', components[0] + components[1]);
  add('healthWarnings', health.summary?.healthWarnings ?? health.summary?.warningCount);
  add('healthBlockers', health.summary?.healthBlockers ?? health.summary?.blockerCount);
  return Object.keys(evidence).length ? evidence : null;
}

// CAD ledger opening entries carry explicit schedule quantities. Its other kinds may describe projections or wall
// runs, not instance counts: leave those for the existing CAD completeness geometry/evidence audit.
export function buildBoqScopeComparison(boqData, expectedScopeLedger, { filtered = false } = {}) {
  if (expectedScopeLedger === undefined || expectedScopeLedger === null) return null;
  const ledger = expectedScopeLedger;
  if (!isRecord(ledger) || ledger.schemaVersion !== 1 || !Array.isArray(ledger.items) || !Array.isArray(ledger.unverified)) {
    throw Object.assign(new Error('expectedScopeLedger must be a CAD expected-scope ledger (schemaVersion 1).'),
      { code: 'invalid_boq_expected_scope' });
  }
  const verifiedDigest = typeof ledger.scopeDigest === 'string' && ledger.scopeDigest === ledgerDigest(ledger);
  const evidenceIssues = [...(!verifiedDigest ? ['scope_digest_missing_or_mismatch'] : [])];
  const openings = [];
  const nonQuantityKinds = new Set();
  const scopeIds = new Set();
  let duplicateScope = false;
  for (const item of ledger.items) {
    if (!isRecord(item) || typeof item.scopeId !== 'string' || !item.scopeId ||
        !['confirmed', 'ambiguous', 'out_of_scope'].includes(item.status)) {
      evidenceIssues.push('invalid_scope_item');
      continue;
    }
    if (scopeIds.has(item.scopeId)) duplicateScope = true;
    scopeIds.add(item.scopeId);
    if (item.status === 'out_of_scope') continue;
    if (item.kind !== 'opening') {
      if (typeof item.kind === 'string') nonQuantityKinds.add(item.kind);
      continue;
    }
    const code = openingKey(item.openingCode);
    if (!code) {
      evidenceIssues.push('missing_opening_code');
      continue;
    }
    openings.push(item);
  }
  if (duplicateScope) evidenceIssues.push('duplicate_scope_id');

  const details = Array.isArray(boqData?.details) ? boqData.details : [];
  filtered ||= ['categories','disciplines','levels'].some(k=>Array.isArray(boqData?.filters?.[k]) && boqData.filters[k].length>0);
  const id = row => row?.elementId;
  const truncated = boqData?.detailsTruncated !== false || !Array.isArray(boqData?.details) ||
    boqData?.totals?.elementCount !== details.length ||
    (boqData.detailsReturnedCount!==undefined && boqData.detailsReturnedCount!==details.length) ||
    details.some(row=>row?.id!=null && String(row.id)!==String(id(row))) ||
    details.some(row => !(Number.isSafeInteger(id(row)) && id(row) > 0 || typeof id(row) === 'string' && id(row).trim())) ||
    new Set(details.map(row => String(id(row)))).size !== details.length;
  if (truncated) evidenceIssues.push('missing_complete_native_details');
  if (filtered) evidenceIssues.push('filtered_native_scope');
  const levels = scopeLevels(ledger, boqData ?? {});
  const openingRows = details.filter(isOpening);
  const byId = new Map(openingRows.map(row=>[id(row),row]));
  const {groups,check,overlaps,unclassifiedOpeningCount,unmatchedOpeningCount} =
    openingInventory(openings,openingRows,levels);
  if (unclassifiedOpeningCount) evidenceIssues.push('unclassified_native_openings');

  const rows = [];
  const batches = [...groups].flatMap(([code,group])=>overlaps.has(code)?[group]:group.map(row=>[row]));
  for (const items of batches) {
    const expected = items[0], result = check(expected);
    const hits = result.elementIds.map(key=>byId.get(key)).filter(Boolean);
    const categories = [...new Set(hits.map(r => r.categoryName || r.category).filter(Boolean))];
    const validExpected = items.length === 1 && expected.status === 'confirmed' &&
      validCount(expected.quantity) && expected.quantity>0 && Array.isArray(expected.cadHandles) &&
      new Set(expected.cadHandles.filter(h => typeof h === 'string' && h.trim())).size >= 2;
    const reason = !verifiedDigest || duplicateScope ? 'unverified_scope_ledger' :
      !validExpected ? 'ambiguous_cad_quantity' :
      filtered || truncated ? 'unverified_native_count' :
      result.actual===null ? result.reason : categories.length>1 ? 'ambiguous_native_type_match' : null;
    const expectedCount = validExpected ? expected.quantity : null;
    const actualCount = reason ? null : result.actual;
    const difference = reason ? null : actualCount - expectedCount;
    rows.push({
      kind: 'opening', openingCode: expected.openingCode, category: categories.length === 1 ? categories[0] : '门窗',
      expectedCount, actualCount, difference, matchedNativeCount: hits.length,
      status: reason ? 'unknown' : difference === 0 && !result.reason ? 'match' : 'mismatch',
      reason:reason ?? (result.reason==='opening_floor_count_mismatch'?result.reason:null),
      floorKey:scopeFloorKey(expected.floorKey)||null, elementIds: hits.map(id),matchSources:result.matchSources,
      ...(!reason && result.floorCounts ? {floorCounts:result.floorCounts}:{}),
      scopeIds: items.map(r => r.scopeId), cadHandles: [...new Set(items.flatMap(r => Array.isArray(r.cadHandles) ? r.cadHandles : []))]
    });
  }
  const mismatchCount = rows.filter(row => row.status === 'mismatch').length;
  const unknownCount = rows.filter(row => row.status === 'unknown').length;
  const verifiedComparison = rows.length > 0 && unknownCount === 0 && ledger.unverified.length === 0 && evidenceIssues.length === 0;
  return {
    schemaVersion: 1,
    scopeDigest: verifiedDigest ? ledger.scopeDigest : null,
    scope: 'cad-opening-schedule-quantity-only',
    status: verifiedComparison ? mismatchCount ? 'mismatch' : 'match' : 'unknown',
    mismatchCount, unknownCount, unmatchedOpeningCount, unclassifiedOpeningCount,
    evidenceIssues: [...new Set(evidenceIssues)], ledgerUnverifiedCount: ledger.unverified.length,
    nonQuantityKinds: [...nonQuantityKinds].sort(), rows
  };
}

function buildScopeSheet(comparison) {
  if (!comparison) return null;
  const rows = [['型号', '品类', '应建', '实建', '差值(实建-应建)', '状态', '原因', 'CAD句柄', '构件ID', '楼层', '分层对账（应建/实建）']];
  for (const row of comparison.rows) rows.push([
    row.openingCode, row.category, row.expectedCount ?? '', row.actualCount ?? '', row.difference ?? '', row.status,
    row.reason ?? '', idsText(row.cadHandles), idsText(row.elementIds), row.floorKey ?? '',
    (row.floorCounts??[]).map(f=>f.floorKey+' '+f.expected+'/'+f.actual).join('；')
  ]);
  if (comparison.status === 'unknown') rows.push(['对账证据待补', '', '', '', '', 'unknown',
    comparison.evidenceIssues.join('；') || 'CAD数量证据不足，或存在未确认项']);
  return { name: 'CAD应建实建对账', rows, totalRowIndex: -1 };
}

function pickBasis(row, requestedBasis) {
  if (requestedBasis && Object.prototype.hasOwnProperty.call(BASIS_UNIT_LABELS, requestedBasis)) {
    return requestedBasis;
  }
  if (isOpening(row) && validNonnegative(row.openingAreaM2) && Number(row.openingAreaM2) > 0) return 'areaM2';
  if (Number(row.volumeM3) > 0) return 'volumeM3';
  if (Number(row.areaM2) > 0) return 'areaM2';
  if (Number(row.lengthM) > 0) return 'lengthM';
  return 'count';
}

function ruleCandidateSummary(rule, matchConfidence, matchedBy) {
  return {
    quotaCode: rule.boqCode || rule.quotaCode || '',
    projectName: rule.projectName || rule.categoryName || rule.category || '',
    unitPrice: round2(Number(rule.unitPrice)),
    ...(rule.basis ? { basis: rule.basis } : {}),
    ...(matchConfidence !== undefined ? { matchConfidence } : {}),
    ...(Array.isArray(matchedBy) && matchedBy.length > 0 ? { matchedBy } : {})
  };
}

function effectiveRuleSignature(rule, defaultWasteRate, regionModifiers) {
  const waste = rule.wasteRate !== undefined ? rate(rule.wasteRate, defaultWasteRate) : defaultWasteRate;
  if (rule.hasComponentCosts) {
    const mat = round2((rule.materialCost ?? 0) * (regionModifiers?.material ?? 1));
    const lab = round2((rule.laborCost ?? 0) * (regionModifiers?.labor ?? 1));
    const eqp = round2((rule.equipmentCost ?? 0) * (regionModifiers?.equipment ?? 1));
    return `${round2(mat + lab + eqp)}|${rule.basis ?? ''}|${waste}|${mat}|${lab}|${eqp}`;
  }
  const unit = regionModifiers?.composite != null ? round2(Number(rule.unitPrice) * regionModifiers.composite) : round2(Number(rule.unitPrice));
  return `${unit}|${rule.basis ?? ''}|${waste}`;
}

/**
 * Apply unit-price, material/labor/equipment breakdown, regional modifiers,
 * keyword/exclusion matching, and waste-rate rules to BOQ summaryRows.
 * Unmatched / ambiguous / low-confidence rows are explicitly tracked in `unpricedItems`
 * rather than silently priced at 0.
 */
export function buildBoqCostEstimate(boqData, pricingRules = [], pricingOptions = {}) {
  const summaryRows = Array.isArray(boqData?.summaryRows) ? boqData.summaryRows : [];
  const rules = Array.isArray(pricingRules) ? pricingRules.map(rawRule => {
    const r = rawRule ?? {};
    let hasComponentCosts = false;
    const compCosts = {};
    for (const comp of ['materialCost', 'laborCost', 'equipmentCost']) {
      if (r[comp] !== undefined && r[comp] !== null && r[comp] !== '') {
        if (!validNonnegative(r[comp])) {
          throw Object.assign(new Error(`Pricing rule requires a finite nonnegative ${comp}.`), { code: 'invalid_pricing_rule' });
        }
        compCosts[comp] = round2(Number(r[comp]));
        hasComponentCosts = true;
      }
    }
    const derivedUnitPrice = (r.unitPrice === undefined || r.unitPrice === null || r.unitPrice === '') && hasComponentCosts
      ? round2((compCosts.materialCost ?? 0) + (compCosts.laborCost ?? 0) + (compCosts.equipmentCost ?? 0))
      : r.unitPrice;
    return {
      ...r,
      ...compCosts,
      unitPrice: derivedUnitPrice,
      hasComponentCosts,
      keywords: parseKeywordList(r.keywords),
      excludeKeywords: parseKeywordList(r.excludeKeywords),
      ...gbPricingFields(r)
    };
  }) : [];
  for (const rule of rules) {
    if (!validNonnegative(rule?.unitPrice))
      throw Object.assign(new Error('Pricing rule requires a finite nonnegative unit price.'), { code: 'invalid_pricing_rule' });
    if (rule.basis !== undefined && !Object.hasOwn(BASIS_UNIT_LABELS, rule.basis))
      throw Object.assign(new Error('Pricing rule has an unknown quantity basis.'), { code: 'invalid_pricing_rule' });
    if (rule.wasteRate !== undefined) rate(rule.wasteRate);
  }
  const currency = String(pricingOptions?.currency || 'CNY');
  const defaultWasteRate = rate(pricingOptions?.defaultWasteRate);
  const hasSplitMarkup = pricingOptions?.indirectRate !== undefined || pricingOptions?.profitRate !== undefined;
  if (hasSplitMarkup && pricingOptions?.markupRate !== undefined) {
    throw Object.assign(new Error('Specify either markupRate or indirectRate/profitRate, not both.'), { code: 'invalid_pricing_rate' });
  }
  const markupRate = rate(pricingOptions?.markupRate);
  const indirectRate = hasSplitMarkup ? rate(pricingOptions?.indirectRate) : undefined;
  const profitRate = hasSplitMarkup ? rate(pricingOptions?.profitRate) : undefined;
  const taxRate = rate(pricingOptions?.taxRate);

  const minMatchConfidence = pricingOptions?.minMatchConfidence !== undefined ? Number(pricingOptions.minMatchConfidence) : 0;
  if (!Number.isFinite(minMatchConfidence) || minMatchConfidence < 0 || minMatchConfidence > 1) {
    throw Object.assign(new Error('minMatchConfidence must be a finite number between 0 and 1.'), { code: 'invalid_pricing_rule' });
  }
  const grossFloorAreaM2 = pricingOptions?.grossFloorAreaM2 !== undefined ? Number(pricingOptions.grossFloorAreaM2) : null;
  if (grossFloorAreaM2 !== null && (!Number.isFinite(grossFloorAreaM2) || grossFloorAreaM2 <= 0)) {
    throw Object.assign(new Error('grossFloorAreaM2 must be a finite positive number.'), { code: 'invalid_pricing_rule' });
  }
  const estimateClass = pricingOptions?.estimateClass ?? 'preliminary';
  if (estimateClass !== 'preliminary' && estimateClass !== 'detailed') {
    throw Object.assign(new Error('estimateClass must be preliminary or detailed.'), { code: 'invalid_pricing_rule' });
  }
  const regionModifiers = normalizeRegionModifiers(pricingOptions?.regionModifiers);
  const hasAnyRegionalFactor = Boolean(
    regionModifiers && (
      regionModifiers.material !== 1 || regionModifiers.labor !== 1 ||
      regionModifiers.equipment !== 1 || (regionModifiers.composite !== undefined && regionModifiers.composite !== 1)
    )
  );

  const items = [];
  const unpricedItems = [];
  let directCost = 0;
  let materialTotal = 0;
  let laborTotal = 0;
  let equipmentTotal = 0;
  let unsplitCompositeTotal = 0;
  let hasComponentSplit = false;

  const FIELD_NAMES = ['discipline', 'category', 'categoryName', 'familyName', 'typeName', 'material'];

  for (const row of summaryRows) {
    const haystack = normalizeSearchText([
      row.discipline, DISCIPLINE_CN[row.discipline], row.category, row.categoryName,
      row.familyName, row.typeName, row.material
    ].filter(Boolean).join(' '));

    let bestRule = null;
    let bestScore = -1;
    let bestConfidence = 0;
    let bestMatchedBy = [];
    let ambiguous = false;
    let conflictingRules = [];
    let partialCandidate = null;

    for (const rule of rules) {
      if (rule.excludeKeywords.length > 0 && rule.excludeKeywords.some(kw => haystack.includes(kw))) {
        continue;
      }

      const checks = [
        matchField(row.discipline, rule.discipline),
        matchField(row.category, rule.category),
        matchField(row.categoryName || row.category, rule.categoryName),
        matchField(row.familyName, rule.familyName),
        matchField(row.typeName, rule.typeName),
        matchField(row.material, rule.material)
      ];
      // Also allow rule.category to match Chinese categoryName if category code wasn't provided
      if (rule.category && !checks[1].matched) {
        const alt = matchField(row.categoryName, rule.category);
        if (alt.matched) checks[1] = alt;
      }
      if (checks.some(c => !c.matched)) continue;

      const specifiedFields = FIELD_NAMES.filter((_, idx) => checks[idx].score > 0);
      const fieldScore = checks.reduce((acc, c) => acc + c.score, 0);
      const kwTotal = rule.keywords.length;
      const kwMatched = kwTotal > 0 ? rule.keywords.filter(kw => haystack.includes(kw)).length : 0;

      if (kwTotal > 0 && kwMatched < kwTotal) {
        // Track strongest partial keyword match for estimator review when no full match succeeds
        if (kwMatched > 0 || fieldScore > 0) {
          const partialMax = specifiedFields.length * 3 + kwTotal * 2;
          const partialConf = partialMax > 0 ? round4(Math.min(0.65, ((fieldScore + kwMatched * 2) / partialMax) * 0.7)) : 0;
          if (!partialCandidate || partialConf > partialCandidate.matchConfidence) {
            partialCandidate = ruleCandidateSummary(rule, partialConf, [...specifiedFields, `keywords(${kwMatched}/${kwTotal})`]);
          }
        }
        continue;
      }

      const totalScore = fieldScore + kwMatched * 2;
      if (totalScore <= 0) continue;

      const maxPossible = specifiedFields.length * 3 + kwTotal * 2;
      const matchedAttrCount = specifiedFields.length + (kwTotal > 0 ? 1 : 0);
      const fieldQuality = maxPossible > 0 ? totalScore / maxPossible : 0;
      const specificity = Math.min(1, 0.55 + 0.15 * matchedAttrCount);
      const confidence = round4(Math.min(1, fieldQuality * specificity));
      const matchedBy = [...specifiedFields, ...(kwTotal > 0 ? ['keywords'] : [])];

      if (totalScore > bestScore || (totalScore === bestScore && confidence > bestConfidence)) {
        bestScore = totalScore;
        bestConfidence = confidence;
        bestRule = rule;
        bestMatchedBy = matchedBy;
        ambiguous = false;
        conflictingRules = [rule];
      } else if (totalScore === bestScore && bestRule &&
          effectiveRuleSignature(rule, defaultWasteRate, regionModifiers) !== effectiveRuleSignature(bestRule, defaultWasteRate, regionModifiers)) {
        ambiguous = true;
        conflictingRules.push(rule);
      }
    }

    let belowConfidence = false;
    let nearestCandidate = null;
    if (ambiguous) {
      bestRule = null;
    } else if (bestRule && bestConfidence < minMatchConfidence) {
      belowConfidence = true;
      nearestCandidate = ruleCandidateSummary(bestRule, bestConfidence, bestMatchedBy);
      bestRule = null;
    } else if (!bestRule && partialCandidate) {
      nearestCandidate = partialCandidate;
    }

    const basis = pickBasis(row, bestRule?.basis);
    const quantity = pricedQuantity(row, basis);
    const matchedBeforeQtyCheck = bestRule !== null;
    if (bestRule && (!validNonnegative(quantity.value) || Number(quantity.value) === 0)) bestRule = null;
    const baseQty = round4(quantity.value ?? 0);
    if (!bestRule) {
      const reasonNote = ambiguous
        ? '未匹配单价（存在多条冲突单价规则，需人工消除歧义）'
        : belowConfidence
          ? `未匹配单价（最高匹配置信度 ${Math.round(bestConfidence * 100)}% 低于阈值 ${Math.round(minMatchConfidence * 100)}%，标为 TBD 待人工复核）`
          : matchedBeforeQtyCheck
            ? '未匹配单价（计价基准工程量为 0，未计入造价）'
            : '未匹配单价（需人工补充定额或单价）';
      const unpricedReason = ambiguous
        ? 'ambiguous_pricing_rules'
        : belowConfidence
          ? 'below_confidence_threshold'
          : 'no_applicable_price_or_quantity';
      const entry = {
        matched: false,
        unpricedReason,
        discipline: DISCIPLINE_CN[row.discipline] ?? row.discipline ?? '其他',
        level: row.level ?? 'Unassigned',
        categoryName: row.categoryName || row.category || '',
        familyName: row.familyName ?? '',
        typeName: row.typeName ?? '',
        material: row.material ?? '',
        basis,
        unit: BASIS_UNIT_LABELS[basis] ?? '',
        baseQty,
        wasteRate: 0,
        adjustedQty: baseQty,
        unitPrice: null,
        lineTotal: 0,
        quotaCode: '',
        ...(ambiguous ? { conflictingCandidates: conflictingRules.slice(0, 5).map(r => ruleCandidateSummary(r)) } : {}),
        ...(nearestCandidate ? { nearestCandidate } : {}),
        ...quantity.metadata,
        notes: [reasonNote, quantity.note].filter(Boolean).join('；')
      };
      items.push(entry);
      unpricedItems.push(entry);
      continue;
    }

    const wasteRate = bestRule.wasteRate !== undefined ? rate(bestRule.wasteRate, defaultWasteRate) : defaultWasteRate;
    const adjustedQty = round4(baseQty * (1 + wasteRate));
    let unitPrice;
    let lineTotal;
    let componentFields = {};
    let regionNote = '';

    if (bestRule.hasComponentCosts) {
      hasComponentSplit = true;
      const matMult = regionModifiers?.material ?? 1;
      const labMult = regionModifiers?.labor ?? 1;
      const eqpMult = regionModifiers?.equipment ?? 1;
      const baseMaterialCost = round2(bestRule.materialCost ?? 0);
      const baseLaborCost = round2(bestRule.laborCost ?? 0);
      const baseEquipmentCost = round2(bestRule.equipmentCost ?? 0);
      const adjustedMaterialUnit = round2(baseMaterialCost * matMult);
      const adjustedLaborUnit = round2(baseLaborCost * labMult);
      const adjustedEquipmentUnit = round2(baseEquipmentCost * eqpMult);
      unitPrice = round2(adjustedMaterialUnit + adjustedLaborUnit + adjustedEquipmentUnit);
      const materialLineTotal = round2(adjustedQty * adjustedMaterialUnit);
      const laborLineTotal = round2(adjustedQty * adjustedLaborUnit);
      const equipmentLineTotal = round2(adjustedQty * adjustedEquipmentUnit);
      lineTotal = round2(materialLineTotal + laborLineTotal + equipmentLineTotal);
      materialTotal = round2(materialTotal + materialLineTotal);
      laborTotal = round2(laborTotal + laborLineTotal);
      equipmentTotal = round2(equipmentTotal + equipmentLineTotal);
      componentFields = {
        baseMaterialCost,
        baseLaborCost,
        baseEquipmentCost,
        adjustedMaterialUnit,
        adjustedLaborUnit,
        adjustedEquipmentUnit,
        materialLineTotal,
        laborLineTotal,
        equipmentLineTotal
      };
    } else {
      const rawPrice = round2(Number(bestRule.unitPrice));
      if (regionModifiers?.composite !== undefined) {
        unitPrice = round2(rawPrice * regionModifiers.composite);
      } else {
        unitPrice = rawPrice;
        if (hasAnyRegionalFactor) regionNote = '仅含综合单价，未套用分项地区调差';
      }
      lineTotal = round2(adjustedQty * unitPrice);
      unsplitCompositeTotal = round2(unsplitCompositeTotal + lineTotal);
    }

    directCost = round2(directCost + lineTotal);
    const confidenceLevel = bestConfidence >= 0.85 ? 'high' : bestConfidence >= 0.65 ? 'medium' : 'low';

    items.push({
      matched: true,
      matchScore: bestScore,
      matchConfidence: bestConfidence,
      confidenceLevel,
      matchedBy: bestMatchedBy,
      discipline: DISCIPLINE_CN[row.discipline] ?? row.discipline ?? '其他',
      level: row.level ?? 'Unassigned',
      categoryName: row.categoryName || row.category || '',
      familyName: row.familyName ?? '',
      typeName: row.typeName ?? '',
      material: row.material ?? '',
      basis,
      unit: bestRule.unit || BASIS_UNIT_LABELS[basis] || '',
      baseQty,
      wasteRate: round4(wasteRate),
      adjustedQty,
      unitPrice,
      lineTotal,
      quotaCode: bestRule.quotaCode ?? '',
      ...componentFields,
      ...gbPricingFields(bestRule),
      ...quantity.metadata,
      notes: [bestRule.notes, regionNote, quantity.note].filter(Boolean).join('；')
    });
  }

  let indirectAmount;
  let profitAmount;
  let markupAmount;
  if (hasSplitMarkup) {
    indirectAmount = round2(directCost * indirectRate);
    profitAmount = round2((directCost + indirectAmount) * profitRate);
    markupAmount = round2(indirectAmount + profitAmount);
  } else {
    markupAmount = round2(directCost * markupRate);
  }
  const preTaxTotal = round2(directCost + markupAmount);
  const taxAmount = round2(preTaxTotal * taxRate);
  const grandTotal = round2(preTaxTotal + taxAmount);
  const pricedRowCount = items.length - unpricedItems.length;
  const coverageRatio = items.length > 0 ? round4(pricedRowCount / items.length) : 1;

  // Build cost analytics: discipline breakdown, top cost drivers, confidence intervals, assumptions & exclusions
  const discMap = new Map();
  for (const it of items) {
    const key = it.discipline || '其他';
    const cur = discMap.get(key) ?? { discipline: key, itemCount: 0, pricedCount: 0, unpricedCount: 0, directCost: 0 };
    cur.itemCount++;
    if (it.matched) {
      cur.pricedCount++;
      cur.directCost = round2(cur.directCost + it.lineTotal);
    } else {
      cur.unpricedCount++;
    }
    discMap.set(key, cur);
  }
  const byDisciplineAnalytics = [...discMap.values()]
    .map(d => ({ ...d, sharePct: directCost > 0 ? round2((d.directCost / directCost) * 100) : 0 }))
    .sort((a, b) => b.directCost - a.directCost);

  const topCostDrivers = items
    .filter(it => it.matched && it.lineTotal > 0)
    .sort((a, b) => b.lineTotal - a.lineTotal)
    .slice(0, 5)
    .map(it => ({
      label: it.projectName || [it.categoryName, it.typeName].filter(Boolean).join(' · ') || it.familyName || '未命名项',
      discipline: it.discipline,
      categoryName: it.categoryName,
      quotaCode: it.boqCode || it.quotaCode || '',
      adjustedQty: it.adjustedQty,
      unit: it.unit,
      lineTotal: it.lineTotal,
      shareOfDirectPct: directCost > 0 ? round2((it.lineTotal / directCost) * 100) : 0
    }));

  const ciPcts = estimateClass === 'detailed' ? { p90: 0.06, p95: 0.08 } : { p90: 0.10, p95: 0.15 };
  const confidenceInterval = {
    estimateClass,
    isCompleteEstimate: unpricedItems.length === 0,
    ci90: { pct: ciPcts.p90 * 100, low: round2(grandTotal * (1 - ciPcts.p90)), high: round2(grandTotal * (1 + ciPcts.p90)) },
    ci95: { pct: ciPcts.p95 * 100, low: round2(grandTotal * (1 - ciPcts.p95)), high: round2(grandTotal * (1 + ciPcts.p95)) },
    caveat: unpricedItems.length > 0
      ? `含 ${unpricedItems.length} 项未套价（TBD），当前总计为不完全估算，须补齐后方可用于投标或终审。`
      : estimateClass === 'detailed'
        ? '详细估算参考置信区间（90% ±6% / 95% ±8%），仍须结合市场询价与措施项目复核。'
        : '初步估算参考置信区间（90% ±10% / 95% ±15%），适用于方案比选与概算阶段。'
  };

  const assumptions = [
    `计价币种：${currency}；默认损耗率：${round2(defaultWasteRate * 100)}%`,
    hasSplitMarkup
      ? `取费顺序：直接费 → 间接费/管理费 ${round2(indirectRate * 100)}% → 利润 ${round2(profitRate * 100)}%（按直接费+间接费计） → 税金 ${round2(taxRate * 100)}%`
      : `取费顺序：直接费 → 规费/管理费与利润 ${round2(markupRate * 100)}% → 税金 ${round2(taxRate * 100)}%`,
    regionModifiers
      ? `地区调差（${regionModifiers.region || regionModifiers.regionCode || '自定义'}）：材料 ×${regionModifiers.material}，人工 ×${regionModifiers.labor}，机械 ×${regionModifiers.equipment}${regionModifiers.composite !== undefined ? `，综合 ×${regionModifiers.composite}` : ''}`
      : '地区调差：未启用（采用原始基准单价）',
    ...(minMatchConfidence > 0 ? [`自动套价置信度门禁：≥ ${Math.round(minMatchConfidence * 100)}%（低于阈值自动降级为 TBD 人工复核）`] : []),
    ...(grossFloorAreaM2 !== null ? [`建筑面积口径：${grossFloorAreaM2} m²，折合单方造价 ${round2(grandTotal / grossFloorAreaM2)} ${currency}/m²`] : [])
  ];
  const exclusions = [
    '模型未建模的临时措施、零星管件/辅材、报建审批费与不可预见费需另行计列。',
    ...(unpricedItems.length > 0 ? [`${unpricedItems.length} 项未套价构件（TBD）当前合价按 0 处理且未计入总价，需造价员补齐单价。`] : []),
    ...(boqData?.healthCheck?.summary?.status && boqData.healthCheck.summary.status !== 'ok'
      ? [`BOQ 体检状态为 ${boqData.healthCheck.summary.status}，请优先核对 BOQ 体检表中的告警项。`]
      : [])
  ];

  const costBreakdown = {
    materialTotal,
    laborTotal,
    equipmentTotal,
    unsplitCompositeTotal,
    hasComponentSplit
  };

  return {
    currency,
    defaultWasteRate,
    markupRate: hasSplitMarkup ? round4(directCost > 0 ? markupAmount / directCost : 0) : markupRate,
    ...(hasSplitMarkup ? { indirectRate, profitRate, indirectAmount, profitAmount } : {}),
    taxRate,
    ...(regionModifiers ? { regionModifiers } : {}),
    ...(minMatchConfidence > 0 ? { minMatchConfidence } : {}),
    directCost,
    markupAmount,
    preTaxTotal,
    taxAmount,
    grandTotal,
    totalRowCount: items.length,
    pricedRowCount,
    unpricedRowCount: unpricedItems.length,
    coverageRatio,
    costBreakdown,
    analytics: {
      byDiscipline: byDisciplineAnalytics,
      costBreakdown,
      topCostDrivers,
      ...(grossFloorAreaM2 !== null ? { grossFloorAreaM2, costPerM2: round2(grandTotal / grossFloorAreaM2) } : {}),
      confidenceInterval,
      assumptions,
      exclusions
    },
    items,
    unpricedItems
  };
}

function csvCell(value) {
  const unwrapped = value && typeof value === 'object' && 'formula' in value ? value.cached : value;
  return spreadsheetCsvCell(unwrapped);
}

function toCsv(rows) {
  return '\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

const DISCIPLINE_CN = {
  Architecture: '建筑',
  Structure: '结构',
  MEP: '机电',
  Site: '场地',
  Other: '其他'
};

function checkTemplate(template) {
  if (template !== 'standard' && template !== 'gb50500') {
    throw Object.assign(new Error('template must be standard or gb50500.'), { code: 'invalid_boq_template' });
  }
}

// Inputs are already rounded to four quantity and two price decimals.
// Use fixed-point multiplication so a half-cent rounds as in Excel ROUND.
function amountCell(quantity, price, cells) {
  const scaled = BigInt(Math.round(quantity * 10000)) * BigInt(Math.round(price * 100));
  return { formula: `ROUND(${cells},2)`, cached: Number((scaled + 5000n) / 10000n) / 100 };
}

function buildGbSheets(estimate) {
  if (!['CNY', 'RMB', '元', '人民币'].includes(String(estimate.currency || 'CNY').toUpperCase())) {
    throw Object.assign(new Error('gb50500 prices must be in yuan.'), { code: 'invalid_boq_currency' });
  }
  const rows = [['序号', '项目编码', '项目名称', '项目特征', '计量单位', '工程量', '综合单价(元)', '合价(元)', '备注']];
  const materials = [['序号', '名称、规格、型号', '单位', '数量', '单价(元)', '合价(元)', '备注']];
  const byDiscipline = new Map();
  const byMaterial = new Map();
  for (const item of estimate.items) {
    if (!byDiscipline.has(item.discipline)) byDiscipline.set(item.discipline, []);
    byDiscipline.get(item.discipline).push(item);

    const material = String(item.material || '').trim();
    const spec = String(item.typeName || item.familyName || item.categoryName || '').trim();
    const unit = String(item.unit || '').trim();
    const key = JSON.stringify([material, spec, unit]);
    if (!byMaterial.has(key)) {
      byMaterial.set(key, { label: [material, spec].filter(Boolean).join(' / '), unit, qty: 0, prices: new Set(), estimated: false });
    }
    const group = byMaterial.get(key);
    // BOQ uses net installed quantities; material takeoff includes the specified waste.
    group.qty = round4(group.qty + item.adjustedQty);
    group.prices.add(item.materialUnitPrice ?? item.unitPrice);
    if (item.materialUnitPrice == null) group.estimated = true;
  }

  let serial = 0;
  let total = 0;
  let unpriced = 0;
  const subtotalRefs = [];
  for (const [discipline, items] of byDiscipline) {
    const first = rows.length + 1;
    let subtotal = 0;
    for (const item of items) {
      const n = rows.length + 1;
      const { projectName, featureDesc, boqCode, boqCodeWarning } = gbPricingFields(item);
      const familyType = [item.familyName, item.typeName].filter(Boolean).join(' / ');
      const feature = featureDesc || [item.categoryName, familyType, item.material].filter(Boolean).join('；');
      const amount = item.matched ? amountCell(item.baseQty, item.unitPrice, `F${n}*G${n}`) : '';
      if (!item.matched) unpriced++;
      subtotal = round2(subtotal + (amount.cached ?? 0));
      rows.push([++serial, boqCode || '', projectName || item.categoryName || familyType, feature,
        String(item.unit), item.baseQty, item.unitPrice ?? '', amount,
        [item.notes, boqCodeWarning].filter(Boolean).join('；')]);
    }
    rows.push([`${discipline}小计`, '', '', '', '', '', '',
      { formula: `SUM(H${first}:H${rows.length})`, cached: subtotal }, '']);
    subtotalRefs.push(`H${rows.length}`);
    total = round2(total + subtotal);
  }
  rows.push(['合计', '', '', '', '', '', '',
    { formula: `SUM(${subtotalRefs.join(',') || '0'})`, cached: total },
    unpriced ? `${unpriced} 项未套价，未计入合计` : '']);

  let materialTotal = 0;
  let pending = 0;
  for (const group of byMaterial.values()) {
    const n = materials.length + 1;
    const price = group.prices.size === 1 ? [...group.prices][0] : null;
    const amount = price != null ? amountCell(group.qty, price, `D${n}*E${n}`) : '';
    const note = price == null ? '缺价或单价不一致，请复核' : group.estimated ? '按综合单价暂估，非采购报价' : '';
    if (price == null) pending++;
    materialTotal = round2(materialTotal + (amount.cached ?? 0));
    materials.push([n - 1, group.label, group.unit, group.qty, price ?? '', amount, note]);
  }
  materials.push(['合计', '', '', '', '',
    { formula: materials.length > 1 ? `SUM(F2:F${materials.length})` : 'SUM(0)', cached: materialTotal },
    pending ? `${pending} 项未计入合计` : '']);
  return [
    { name: '分部分项工程量清单与计价表', rows, totalRowIndex: rows.length - 1 },
    { name: '主要材料和工程设备一览表', rows: materials, totalRowIndex: materials.length - 1 }
  ];
}

/**
 * Compile normalized BOQ takeoff data into 4 Excel worksheets with live SUM formulas:
 * 1. 工程量总汇总 (grouped by discipline / level / category / family / type / material)
 * 2. 按楼层汇总
 * 3. 按专业汇总
 * 4. 构件明细表
 */
export function buildBoqSheets(boqData, costEstimate = null, { template = 'standard', expectedScopeLedger,
  scopeComparison = buildBoqScopeComparison(boqData, expectedScopeLedger) } = {}) {
  checkTemplate(template);
  const summaryRows = Array.isArray(boqData?.summaryRows) ? boqData.summaryRows : [];
  const byLevel = Array.isArray(boqData?.byLevel) ? boqData.byLevel : [];
  const byDiscipline = Array.isArray(boqData?.byDiscipline) ? boqData.byDiscipline : [];
  const details = Array.isArray(boqData?.details) ? boqData.details : [];

  // Sheet 1: 工程量总汇总
  const s1Rows = [
    ['专业', '楼层', '构件类别', '族名称', '类型名称', '主材质', '数量', '长度 (m)', '面积 (m²)', '体积 (m³)']
  ];
  for (const r of summaryRows) {
    s1Rows.push([
      DISCIPLINE_CN[r.discipline] ?? r.discipline ?? '其他',
      r.level ?? 'Unassigned',
      r.categoryName || r.category || '',
      r.familyName ?? '',
      r.typeName ?? '',
      r.material ?? '',
      Number(r.count ?? 0),
      round4(r.lengthM),
      round4(r.areaM2),
      round4(r.volumeM3)
    ]);
  }
  const s1LastDataRow = s1Rows.length;
  const s1TotalIndex = s1Rows.length;
  if (summaryRows.length > 0) {
    s1Rows.push([
      '合计', '', '', '', '', '',
      { formula: `SUM(G2:G${s1LastDataRow})`, cached: boqData?.totals?.elementCount ?? summaryRows.reduce((a, r) => a + Number(r.count ?? 0), 0) },
      { formula: `SUM(H2:H${s1LastDataRow})`, cached: round4(boqData?.totals?.lengthM ?? summaryRows.reduce((a, r) => a + Number(r.lengthM ?? 0), 0)) },
      { formula: `SUM(I2:I${s1LastDataRow})`, cached: round4(boqData?.totals?.areaM2 ?? summaryRows.reduce((a, r) => a + Number(r.areaM2 ?? 0), 0)) },
      { formula: `SUM(J2:J${s1LastDataRow})`, cached: round4(boqData?.totals?.volumeM3 ?? summaryRows.reduce((a, r) => a + Number(r.volumeM3 ?? 0), 0)) }
    ]);
  }

  // Sheet 2: 按楼层汇总
  const s2Rows = [['楼层', '构件数量', '总长度 (m)', '总面积 (m²)', '总体积 (m³)']];
  for (const r of byLevel) {
    s2Rows.push([r.level ?? 'Unassigned', Number(r.count ?? 0), round4(r.lengthM), round4(r.areaM2), round4(r.volumeM3)]);
  }
  const s2Last = s2Rows.length;
  const s2TotalIndex = s2Rows.length;
  if (byLevel.length > 0) {
    s2Rows.push([
      '合计',
      { formula: `SUM(B2:B${s2Last})`, cached: byLevel.reduce((a, r) => a + Number(r.count ?? 0), 0) },
      { formula: `SUM(C2:C${s2Last})`, cached: round4(byLevel.reduce((a, r) => a + Number(r.lengthM ?? 0), 0)) },
      { formula: `SUM(D2:D${s2Last})`, cached: round4(byLevel.reduce((a, r) => a + Number(r.areaM2 ?? 0), 0)) },
      { formula: `SUM(E2:E${s2Last})`, cached: round4(byLevel.reduce((a, r) => a + Number(r.volumeM3 ?? 0), 0)) }
    ]);
  }

  // Sheet 3: 按专业汇总
  const s3Rows = [['专业', '英文标识', '构件数量', '总长度 (m)', '总面积 (m²)', '总体积 (m³)']];
  for (const r of byDiscipline) {
    s3Rows.push([
      DISCIPLINE_CN[r.discipline] ?? r.discipline ?? '其他',
      r.discipline ?? 'Other',
      Number(r.count ?? 0),
      round4(r.lengthM),
      round4(r.areaM2),
      round4(r.volumeM3)
    ]);
  }
  const s3Last = s3Rows.length;
  const s3TotalIndex = s3Rows.length;
  if (byDiscipline.length > 0) {
    s3Rows.push([
      '合计', '',
      { formula: `SUM(C2:C${s3Last})`, cached: byDiscipline.reduce((a, r) => a + Number(r.count ?? 0), 0) },
      { formula: `SUM(D2:D${s3Last})`, cached: round4(byDiscipline.reduce((a, r) => a + Number(r.lengthM ?? 0), 0)) },
      { formula: `SUM(E2:E${s3Last})`, cached: round4(byDiscipline.reduce((a, r) => a + Number(r.areaM2 ?? 0), 0)) },
      { formula: `SUM(F2:F${s3Last})`, cached: round4(byDiscipline.reduce((a, r) => a + Number(r.volumeM3 ?? 0), 0)) }
    ]);
  }

  // Sheet 4: 构件明细表
  const s4Rows = [['ElementId', '专业', '楼层', '类别', '族名称', '类型名称', '主材质', '长度 (m)', '面积 (m²)', '体积 (m³)']];
  for (const d of details) {
    s4Rows.push([
      Number(d.elementId ?? 0),
      DISCIPLINE_CN[d.discipline] ?? d.discipline ?? '其他',
      d.level ?? 'Unassigned',
      d.categoryName || d.category || '',
      d.familyName ?? '',
      d.typeName ?? '',
      d.material ?? '',
      round4(d.lengthM),
      round4(d.areaM2),
      round4(d.volumeM3)
    ]);
  }

  appendOpeningColumns(s1Rows, summaryRows, 'K');
  appendOpeningColumns(s2Rows, byLevel, 'F');
  appendOpeningColumns(s3Rows, byDiscipline, 'G');
  appendOpeningColumns(s4Rows, details);

  const sheets = [
    { name: '工程量总汇总', rows: s1Rows, totalRowIndex: summaryRows.length > 0 ? s1TotalIndex : -1 },
    { name: '按楼层汇总', rows: s2Rows, totalRowIndex: byLevel.length > 0 ? s2TotalIndex : -1 },
    { name: '按专业汇总', rows: s3Rows, totalRowIndex: byDiscipline.length > 0 ? s3TotalIndex : -1 },
    { name: '构件明细表', rows: s4Rows, totalRowIndex: -1 }
  ];

  if (costEstimate && Array.isArray(costEstimate.items)) {
    const currency = costEstimate.currency || 'CNY';
    const s5Rows = [[
      '定额/清单编码', '专业', '楼层', '构件类别', '族/类型', '主材质',
      '单位', '净工程量', '损耗率', '含损耗工程量', `综合单价 (${currency})`, `合价 (${currency})`, '状态/备注'
    ]];
    for (let i = 0; i < costEstimate.items.length; i++) {
      const it = costEstimate.items[i];
      const excelRow = i + 2;
      s5Rows.push([
        it.quotaCode || '',
        it.discipline,
        it.level,
        it.categoryName,
        [it.familyName, it.typeName].filter(Boolean).join(' / '),
        it.material,
        it.unit,
        round4(it.baseQty),
        round4(it.wasteRate),
        { formula: `ROUND(H${excelRow}*(1+I${excelRow}),4)`, cached: round4(it.adjustedQty) },
        it.matched ? round2(it.unitPrice) : '',
        it.matched ? { formula: `ROUND(J${excelRow}*K${excelRow},2)`, cached: round2(it.lineTotal) } : 0,
        it.matched ? (it.notes || '已套价') : (it.notes || '未匹配单价')
      ]);
    }
    const lastItemRow = s5Rows.length;
    let totalRowIndex = -1;
    if (costEstimate.items.length > 0) {
      const directRow = s5Rows.length + 1;
      s5Rows.push([
        '直接费小计', '', '', '', '', '', '', '', '', '', '',
        { formula: `SUM(L2:L${lastItemRow})`, cached: round2(costEstimate.directCost) },
        `已套价 ${costEstimate.pricedRowCount}/${costEstimate.totalRowCount} 项`
      ]);
      let taxRow;
      if (costEstimate.indirectAmount !== undefined) {
        const indirectRow = s5Rows.length + 1;
        s5Rows.push([
          '间接费/管理费', '', '', '', '', '', '', '', round4(costEstimate.indirectRate), '', '',
          { formula: `ROUND(L${directRow}*I${indirectRow},2)`, cached: round2(costEstimate.indirectAmount) },
          ''
        ]);
        const profitRow = s5Rows.length + 1;
        s5Rows.push([
          '利润', '', '', '', '', '', '', '', round4(costEstimate.profitRate), '', '',
          { formula: `ROUND((L${directRow}+L${indirectRow})*I${profitRow},2)`, cached: round2(costEstimate.profitAmount) },
          ''
        ]);
        taxRow = s5Rows.length + 1;
        s5Rows.push([
          '税金', '', '', '', '', '', '', '', round4(costEstimate.taxRate), '', '',
          { formula: `ROUND((L${directRow}+L${indirectRow}+L${profitRow})*I${taxRow},2)`, cached: round2(costEstimate.taxAmount) },
          ''
        ]);
        totalRowIndex = s5Rows.length;
        s5Rows.push([
          `造价估算总计 (${currency})`, '', '', '', '', '', '', '', '', '', '',
          { formula: `L${directRow}+L${indirectRow}+L${profitRow}+L${taxRow}`, cached: round2(costEstimate.grandTotal) },
          costEstimate.unpricedRowCount > 0 ? `含 ${costEstimate.unpricedRowCount} 项未套价（未计入总价）` : '全部已套价'
        ]);
      } else {
        const markupRow = s5Rows.length + 1;
        s5Rows.push([
          '规费/管理费与利润', '', '', '', '', '', '', '', round4(costEstimate.markupRate), '', '',
          { formula: `ROUND(L${directRow}*I${markupRow},2)`, cached: round2(costEstimate.markupAmount) },
          ''
        ]);
        taxRow = s5Rows.length + 1;
        s5Rows.push([
          '税金', '', '', '', '', '', '', '', round4(costEstimate.taxRate), '', '',
          { formula: `ROUND((L${directRow}+L${markupRow})*I${taxRow},2)`, cached: round2(costEstimate.taxAmount) },
          ''
        ]);
        totalRowIndex = s5Rows.length;
        s5Rows.push([
          `造价估算总计 (${currency})`, '', '', '', '', '', '', '', '', '', '',
          { formula: `L${directRow}+L${markupRow}+L${taxRow}`, cached: round2(costEstimate.grandTotal) },
          costEstimate.unpricedRowCount > 0 ? `含 ${costEstimate.unpricedRowCount} 项未套价（未计入总价）` : '全部已套价'
        ]);
      }
    }
    sheets.push({ name: '造价估算汇总', rows: s5Rows, totalRowIndex });

    if (costEstimate.costBreakdown?.hasComponentSplit || costEstimate.regionModifiers) {
      const reg = costEstimate.regionModifiers ?? { material: 1, labor: 1, equipment: 1 };
      const compRows = [[
        '项目/构件', '专业', '单位', '含损耗工程量',
        `调后材料单价 (${currency})`, `调后人工单价 (${currency})`, `调后机械单价 (${currency})`,
        `材料合价 (${currency})`, `人工合价 (${currency})`, `机械合价 (${currency})`, `综合合价 (${currency})`, '匹配置信度'
      ]];
      for (const it of costEstimate.items) {
        const r = compRows.length + 1;
        const label = it.projectName || [it.categoryName, it.typeName].filter(Boolean).join(' / ') || it.familyName || '';
        const hasSplit = it.matched && it.adjustedMaterialUnit !== undefined;
        compRows.push([
          label,
          it.discipline,
          it.unit,
          round4(it.adjustedQty),
          hasSplit ? round2(it.adjustedMaterialUnit) : '',
          hasSplit ? round2(it.adjustedLaborUnit) : '',
          hasSplit ? round2(it.adjustedEquipmentUnit) : '',
          hasSplit ? { formula: `ROUND(D${r}*E${r},2)`, cached: round2(it.materialLineTotal) } : 0,
          hasSplit ? { formula: `ROUND(D${r}*F${r},2)`, cached: round2(it.laborLineTotal) } : 0,
          hasSplit ? { formula: `ROUND(D${r}*G${r},2)`, cached: round2(it.equipmentLineTotal) } : 0,
          it.matched ? round2(it.lineTotal) : 0,
          it.matched ? `${Math.round((it.matchConfidence ?? 1) * 100)}%` : 'TBD'
        ]);
      }
      let compTotalIdx = -1;
      if (costEstimate.items.length > 0) {
        const last = compRows.length;
        compTotalIdx = compRows.length;
        compRows.push([
          `合计（地区：${reg.region || reg.regionCode || '基准'}，材×${reg.material}/工×${reg.labor}/机×${reg.equipment}）`,
          '', '', '', '', '', '',
          { formula: `SUM(H2:H${last})`, cached: round2(costEstimate.costBreakdown?.materialTotal ?? 0) },
          { formula: `SUM(I2:I${last})`, cached: round2(costEstimate.costBreakdown?.laborTotal ?? 0) },
          { formula: `SUM(J2:J${last})`, cached: round2(costEstimate.costBreakdown?.equipmentTotal ?? 0) },
          { formula: `SUM(K2:K${last})`, cached: round2(costEstimate.directCost) },
          ''
        ]);
      }
      sheets.push({ name: '材工机与调差分析', rows: compRows, totalRowIndex: compTotalIdx });
    }
  }

  if (template === 'gb50500') sheets.push(...buildGbSheets(costEstimate ?? buildBoqCostEstimate(boqData)));
  const healthSheet = buildHealthSheet(boqData?.healthCheck);
  const scopeSheet = buildScopeSheet(scopeComparison);
  if (healthSheet) sheets.push(healthSheet);
  if (scopeSheet) sheets.push(scopeSheet);
  return sheets;
}

/**
 * Extract read-only BOQ quantities from Revit (or use provided offline `boqData`)
 * and write `.xlsx` workbook, UTF-8 BOM `.csv`, and `.json` report under `exports/`.
 */
export async function exportBoqWorkbook({
  callRevit,
  boqData,
  documentIdentity,
  expectedRevision,
  outputDirectory,
  filePrefix = 'boq-takeoff',
  disciplines,
  categories,
  levels,
  includeDetails = true,
  maxDetailRows = 2000,
  pricingRules,
  pricingCsvPath,
  pricingOptions,
  regionModifiersCsvPath,
  regionCode,
  exportHtmlDashboard,
  expectedScopeLedger,
  template = 'standard'
}, signal) {
  checkTemplate(template);
  let data = boqData;
  if (!data) {
    if (typeof callRevit !== 'function') {
      throw new Error('exportBoqWorkbook requires either callRevit or pre-extracted boqData.');
    }
    const req = {
      ...(documentIdentity ? { documentIdentity } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(Array.isArray(disciplines) && disciplines.length > 0 ? { disciplines } : {}),
      ...(Array.isArray(categories) && categories.length > 0 ? { categories } : {}),
      ...(Array.isArray(levels) && levels.length > 0 ? { levels } : {}),
      includeDetails,
      maxDetailRows
    };
    data = await callRevit('revit.boq.extract', req, signal);
  }
  if ((documentIdentity!==undefined && data?.documentIdentity!==undefined && data.documentIdentity!==documentIdentity) ||
      (expectedRevision!==undefined && data?.documentRevision!==undefined && data.documentRevision!==expectedRevision))
    throw Object.assign(new Error('工程量回执与所选文档或修订不一致，未生成文件。'),{code:'boq_scope_mismatch'});
  let resolvedPricingRules = Array.isArray(pricingRules) ? [...pricingRules] : [];
  if (typeof pricingCsvPath === 'string' && pricingCsvPath.trim().length > 0) {
    const csvContent = await readCadText(pricingCsvPath, '.csv');
    resolvedPricingRules.push(...parsePricingCsv(csvContent));
  }
  let resolvedPricingOptions = pricingOptions ? { ...pricingOptions } : undefined;
  if (typeof regionModifiersCsvPath === 'string' && regionModifiersCsvPath.trim().length > 0) {
    const regionCsv = await readCadText(regionModifiersCsvPath, '.csv');
    const records = parseRegionModifiersCsv(regionCsv);
    const key = normalizeSearchText(regionCode ?? resolvedPricingOptions?.regionCode);
    if (!key) {
      throw Object.assign(new Error('regionCode is required when regionModifiersCsvPath is provided.'), { code: 'region_modifier_not_found' });
    }
    const found = records.find(r =>
      normalizeSearchText(r.regionCode) === key || normalizeSearchText(r.region) === key
    );
    if (!found) {
      throw Object.assign(new Error(`Region modifier "${regionCode ?? resolvedPricingOptions?.regionCode}" not found in CSV.`), { code: 'region_modifier_not_found' });
    }
    resolvedPricingOptions = { ...(resolvedPricingOptions ?? {}), regionModifiers: found };
  }
  const costEstimate = (resolvedPricingRules.length > 0 || resolvedPricingOptions)
    ? buildBoqCostEstimate(data, resolvedPricingRules, resolvedPricingOptions ?? {})
    : null;

  const filtered = includeDetails === false || [disciplines, categories, levels, data?.filters?.disciplines,
    data?.filters?.categories, data?.filters?.levels].some(list => Array.isArray(list) && list.length > 0);
  const scopeComparison = buildBoqScopeComparison(data, expectedScopeLedger, { filtered });
  const healthCheck = isRecord(data?.healthCheck) ? data.healthCheck : null;
  const boqHealthEvidence = summarizeHealthEvidence(healthCheck);
  const sheets = buildBoqSheets(data, costEstimate, { template, scopeComparison });
  const safeDir = await newDeliveryDirectory(outputDirectory);
  const safePrefix = String(filePrefix || 'boq-takeoff').replace(/[^a-zA-Z0-9_-]/g, '_');
  const xlsxBuffer = buildXlsxWorkbookBuffer(sheets);

  const xlsxPath = path.join(safeDir, `${safePrefix}.xlsx`);
  const csvPath = path.join(safeDir, `${safePrefix}-summary.csv`);
  const jsonPath = path.join(safeDir, `${safePrefix}.json`);
  const createdAtUtc = new Date().toISOString();

  const csvRows = sheets[0].rows.map(row =>
    row.map(cell => (cell && typeof cell === 'object' && 'formula' in cell ? cell.cached : cell))
  );

  await fs.writeFile(xlsxPath, xlsxBuffer);
  await fs.writeFile(csvPath, toCsv(csvRows), 'utf8');
  const extraCsv = {};
  for (const [key, name, suffix, enabled] of [
    ['detailCsvPath', '构件明细表', 'details', includeDetails && hasOpeningColumns(Array.isArray(data.details) ? data.details : [])],
    ['healthCsvPath', 'BOQ体检', 'health', healthCheck],
    ['scopeComparisonCsvPath', 'CAD应建实建对账', 'scope-comparison', scopeComparison]
  ]) {
    if (!enabled) continue;
    const output = path.join(safeDir, safePrefix + '-' + suffix + '.csv');
    await fs.writeFile(output, toCsv(sheets.find(sheet => sheet.name === name).rows), 'utf8');
    extraCsv[key] = output;
  }
  let htmlDashboardPath;
  const shouldWriteDashboard = exportHtmlDashboard === true || (exportHtmlDashboard !== false && Boolean(costEstimate));
  if (shouldWriteDashboard) {
    htmlDashboardPath = path.join(safeDir, `${safePrefix}-dashboard.html`);
    const dashboardEstimate = costEstimate ?? buildBoqCostEstimate(data, [], {});
    const html = renderBoqDashboardHtml({
      boqData: data,
      costEstimate: dashboardEstimate,
      scopeComparison,
      healthCheck,
      generatedAtUtc: createdAtUtc
    });
    await fs.writeFile(htmlDashboardPath, html, 'utf8');
  }
  await fs.writeFile(jsonPath, JSON.stringify({
    schema: 'revit-auto-boq-report-v1',
    createdAtUtc,
    ...data,
    ...(scopeComparison ? { scopeComparison } : {}),
    ...(costEstimate ? { costEstimate } : {})
  }, null, 2), 'utf8');

  return {
    outputDirectory: safeDir,
    xlsxPath,
    csvPath,
    jsonPath,
    ...(htmlDashboardPath ? { htmlDashboardPath } : {}),
    ...extraCsv,
    ...(healthCheck ? { healthCheck } : {}),
    ...(boqHealthEvidence ? { boqHealthEvidence } : {}),
    ...(scopeComparison ? { scopeComparison: {
      status: scopeComparison.status, mismatchCount: scopeComparison.mismatchCount, unknownCount: scopeComparison.unknownCount
    } } : {}),
    xlsxBytes: xlsxBuffer.length,
    sheetNames: sheets.map(s => s.name),
    totals: data.totals ?? null,
    summaryRowCount: (data.summaryRows ?? []).length,
    levelCount: (data.byLevel ?? []).length,
    disciplineCount: (data.byDiscipline ?? []).length,
    detailsReturnedCount: (data.details ?? []).length,
    detailsTruncated: Boolean(data.detailsTruncated),
    ...(costEstimate ? {
      costEstimate: {
        currency: costEstimate.currency,
        directCost: costEstimate.directCost,
        ...(costEstimate.indirectAmount !== undefined ? { indirectAmount: costEstimate.indirectAmount, profitAmount: costEstimate.profitAmount } : {}),
        markupAmount: costEstimate.markupAmount,
        taxAmount: costEstimate.taxAmount,
        grandTotal: costEstimate.grandTotal,
        ...(costEstimate.regionModifiers ? { regionModifiers: costEstimate.regionModifiers } : {}),
        ...(costEstimate.costBreakdown?.hasComponentSplit ? { costBreakdown: costEstimate.costBreakdown } : {}),
        ...(costEstimate.analytics?.costPerM2 !== undefined ? { costPerM2: costEstimate.analytics.costPerM2 } : {}),
        confidenceInterval: costEstimate.analytics.confidenceInterval,
        pricedRowCount: costEstimate.pricedRowCount,
        unpricedRowCount: costEstimate.unpricedRowCount,
        coverageRatio: costEstimate.coverageRatio
      }
    } : {})
  };
}
