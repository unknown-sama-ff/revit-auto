import fs from 'node:fs/promises';
import path from 'node:path';
import { newDeliveryDirectory, readCadText, spreadsheetCsvCell } from './local-files.mjs';
import { buildXlsxWorkbookBuffer } from './xlsx-writer.mjs';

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

function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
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
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inQuotes) throw Object.assign(new Error("Unclosed pricing CSV quote."), { code: "invalid_pricing_csv" });
  cells.push(cur.trim());
  return cells;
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
  const lines = clean.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length < 2) return [];
  const rawHeaders = parseCsvLine(lines[0]);
  const keys = rawHeaders.map(h => PRICING_HEADER_MAP[h.replace(/\s+/g, '').toLowerCase()] ?? PRICING_HEADER_MAP[h.trim()] ?? null);
  const rules = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = parseCsvLine(lines[i]);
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
    rules.push(rule);
  }
  return rules;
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

function pickBasis(row, requestedBasis) {
  if (requestedBasis && Object.prototype.hasOwnProperty.call(BASIS_UNIT_LABELS, requestedBasis)) {
    return requestedBasis;
  }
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
  const rules = Array.isArray(pricingRules) ? pricingRules : [];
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
    if (bestRule && (!validNonnegative(row[basis]) || Number(row[basis]) === 0)) bestRule = null;
    const baseQty = round4(row[basis] ?? 0);
    if (!bestRule) {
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
        notes: '未匹配单价（需人工补充定额或单价）'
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
      notes: bestRule.notes ?? ''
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

function csvCell(value) { return spreadsheetCsvCell(value); }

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

/**
 * Compile normalized BOQ takeoff data into 4 Excel worksheets with live SUM formulas:
 * 1. 工程量总汇总 (grouped by discipline / level / category / family / type / material)
 * 2. 按楼层汇总
 * 3. 按专业汇总
 * 4. 构件明细表
 */
export function buildBoqSheets(boqData, costEstimate = null) {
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
  pricingOptions
}, signal) {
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



  let resolvedPricingRules = Array.isArray(pricingRules) ? [...pricingRules] : [];
  if (typeof pricingCsvPath === 'string' && pricingCsvPath.trim().length > 0) {
    const csvContent = await readCadText(pricingCsvPath, '.csv');
    resolvedPricingRules.push(...parsePricingCsv(csvContent));
  }
  const costEstimate = (resolvedPricingRules.length > 0 || pricingOptions)
    ? buildBoqCostEstimate(data, resolvedPricingRules, pricingOptions ?? {})
    : null;

  const safeDir = await newDeliveryDirectory(outputDirectory);
  const safePrefix = String(filePrefix || 'boq-takeoff').replace(/[^a-zA-Z0-9_-]/g, '_');
  const sheets = buildBoqSheets(data, costEstimate);
  const xlsxBuffer = buildXlsxWorkbookBuffer(sheets);

  const xlsxPath = path.join(safeDir, `${safePrefix}.xlsx`);
  const csvPath = path.join(safeDir, `${safePrefix}-summary.csv`);
  const jsonPath = path.join(safeDir, `${safePrefix}.json`);

  const csvRows = sheets[0].rows.map(row =>
    row.map(cell => (cell && typeof cell === 'object' && 'formula' in cell ? cell.cached : cell))
  );

  await fs.writeFile(xlsxPath, xlsxBuffer);
  await fs.writeFile(csvPath, toCsv(csvRows), 'utf8');
  await fs.writeFile(jsonPath, JSON.stringify({
    schema: 'revit-auto-boq-report-v1',
    createdAtUtc: new Date().toISOString(),
    ...data,
    ...(costEstimate ? { costEstimate } : {})
  }, null, 2), 'utf8');

  return {
    outputDirectory: safeDir,
    xlsxPath,
    csvPath,
    jsonPath,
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
