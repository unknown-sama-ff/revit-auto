import fs from 'node:fs/promises';
import path from 'node:path';
import { newDeliveryDirectory, readCadText, spreadsheetCsvCell } from './local-files.mjs';
import { buildXlsxWorkbookBuffer } from './xlsx-writer.mjs';
import { ledgerDigest, scopeFloorKey } from './cad-expected-scope.mjs';
import { openingInventory, scopeLevels, openingKey } from './cad-scope-matching.mjs';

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
  notes: 'notes', '备注': 'notes'
};

const BASIS_UNIT_LABELS = {
  count: '个/樘',
  lengthM: 'm',
  areaM2: 'm²',
  volumeM3: 'm³'
};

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
    const price = Number(rule.unitPrice);
    if (!validNonnegative(rule.unitPrice)) throw Object.assign(new Error("Pricing CSV row " + (i + 1) + " requires a finite nonnegative unit price."), { code: "invalid_pricing_csv" });
    rule.unitPrice = price;
    if (rule.wasteRate !== undefined) rule.wasteRate = rate(rule.wasteRate);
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

/**
 * Apply unit-price & waste-rate rules to BOQ summaryRows.
 * Unmatched rows are explicitly tracked in `unpricedItems` rather than silently priced at 0.
 */
export function buildBoqCostEstimate(boqData, pricingRules = [], pricingOptions = {}) {
  const summaryRows = Array.isArray(boqData?.summaryRows) ? boqData.summaryRows : [];
  const rules = Array.isArray(pricingRules) ? pricingRules.map(rule => ({ ...rule, ...gbPricingFields(rule ?? {}) })) : [];
  for (const rule of rules) {
    if (!validNonnegative(rule?.unitPrice))
      throw Object.assign(new Error('Pricing rule requires a finite nonnegative unit price.'), { code: 'invalid_pricing_rule' });
    if (rule.basis !== undefined && !Object.hasOwn(BASIS_UNIT_LABELS, rule.basis))
      throw Object.assign(new Error('Pricing rule has an unknown quantity basis.'), { code: 'invalid_pricing_rule' });
    if (rule.wasteRate !== undefined) rate(rule.wasteRate);
  }
  const currency = String(pricingOptions?.currency || 'CNY');
  const defaultWasteRate = rate(pricingOptions?.defaultWasteRate);
  const markupRate = rate(pricingOptions?.markupRate);
  const taxRate = rate(pricingOptions?.taxRate);

  const items = [];
  const unpricedItems = [];
  let directCost = 0;

  for (const row of summaryRows) {
    let bestRule = null;
    let bestScore = -1;
    let ambiguous = false;
    for (const rule of rules) {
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
      const totalScore = checks.reduce((acc, c) => acc + c.score, 0);
      if (totalScore > 0 && totalScore > bestScore) {
        bestScore = totalScore;
        bestRule = rule;
        ambiguous = false;
      } else if (totalScore > 0 && totalScore === bestScore && bestRule &&
          (Number(rule.unitPrice) !== Number(bestRule.unitPrice) || rule.basis !== bestRule.basis ||
           rate(rule.wasteRate, defaultWasteRate) !== rate(bestRule.wasteRate, defaultWasteRate))) {
        ambiguous = true;
      }
    }

    if (ambiguous) bestRule = null;
    const basis = pickBasis(row, bestRule?.basis);
    const quantity = pricedQuantity(row, basis);
    const matchedBeforeQtyCheck = bestRule !== null;
    if (bestRule && (!validNonnegative(quantity.value) || Number(quantity.value) === 0)) bestRule = null;
    const baseQty = round4(quantity.value ?? 0);
    if (!bestRule) {
      const reasonNote = ambiguous
        ? '未匹配单价（存在多条冲突单价规则，需人工消除歧义）'
        : matchedBeforeQtyCheck
          ? '未匹配单价（计价基准工程量为 0，未计入造价）'
          : '未匹配单价（需人工补充定额或单价）';
      const entry = {
        matched: false,
        unpricedReason: ambiguous ? "ambiguous_pricing_rules" : "no_applicable_price_or_quantity",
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
        ...quantity.metadata,
        notes: [reasonNote, quantity.note].filter(Boolean).join('；')
      };
      items.push(entry);
      unpricedItems.push(entry);
      continue;
    }

    const wasteRate = bestRule.wasteRate !== undefined ? rate(bestRule.wasteRate, defaultWasteRate) : defaultWasteRate;
    const adjustedQty = round4(baseQty * (1 + wasteRate));
    const unitPrice = round2(Number(bestRule.unitPrice));
    const lineTotal = round2(adjustedQty * unitPrice);
    directCost = round2(directCost + lineTotal);

    items.push({
      matched: true,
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
      ...gbPricingFields(bestRule),
      ...quantity.metadata,
      notes: [bestRule.notes, quantity.note].filter(Boolean).join('；')
    });
  }

  const markupAmount = round2(directCost * markupRate);
  const preTaxTotal = round2(directCost + markupAmount);
  const taxAmount = round2(preTaxTotal * taxRate);
  const grandTotal = round2(preTaxTotal + taxAmount);
  const pricedRowCount = items.length - unpricedItems.length;

  return {
    currency,
    defaultWasteRate,
    markupRate,
    taxRate,
    directCost,
    markupAmount,
    preTaxTotal,
    taxAmount,
    grandTotal,
    totalRowCount: items.length,
    pricedRowCount,
    unpricedRowCount: unpricedItems.length,
    coverageRatio: items.length > 0 ? round4(pricedRowCount / items.length) : 1,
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
      const markupRow = s5Rows.length + 1;
      s5Rows.push([
        '规费/管理费与利润', '', '', '', '', '', '', '', round4(costEstimate.markupRate), '', '',
        { formula: `ROUND(L${directRow}*I${markupRow},2)`, cached: round2(costEstimate.markupAmount) },
        ''
      ]);
      const taxRow = s5Rows.length + 1;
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
    sheets.push({ name: '造价估算汇总', rows: s5Rows, totalRowIndex });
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
  const costEstimate = (resolvedPricingRules.length > 0 || pricingOptions)
    ? buildBoqCostEstimate(data, resolvedPricingRules, pricingOptions ?? {})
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
  await fs.writeFile(jsonPath, JSON.stringify({
    schema: 'revit-auto-boq-report-v1',
    createdAtUtc: new Date().toISOString(),
    ...data,
    ...(scopeComparison ? { scopeComparison } : {}),
    ...(costEstimate ? { costEstimate } : {})
  }, null, 2), 'utf8');

  return {
    outputDirectory: safeDir,
    xlsxPath,
    csvPath,
    jsonPath,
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
        markupAmount: costEstimate.markupAmount,
        taxAmount: costEstimate.taxAmount,
        grandTotal: costEstimate.grandTotal,
        pricedRowCount: costEstimate.pricedRowCount,
        unpricedRowCount: costEstimate.unpricedRowCount,
        coverageRatio: costEstimate.coverageRatio
      }
    } : {})
  };
}
