import fs from 'node:fs/promises';
import path from 'node:path';
import { newDeliveryDirectory } from './local-files.mjs';
import { buildXlsxWorkbookBuffer } from './xlsx-writer.mjs';

function round4(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function csvCell(value) {
  const text = String(value ?? '');
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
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

/**
 * Compile normalized BOQ takeoff data into 4 Excel worksheets with live SUM formulas:
 * 1. 工程量总汇总 (grouped by discipline / level / category / family / type / material)
 * 2. 按楼层汇总
 * 3. 按专业汇总
 * 4. 构件明细表
 */
export function buildBoqSheets(boqData) {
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

  return [
    { name: '工程量总汇总', rows: s1Rows, totalRowIndex: summaryRows.length > 0 ? s1TotalIndex : -1 },
    { name: '按楼层汇总', rows: s2Rows, totalRowIndex: byLevel.length > 0 ? s2TotalIndex : -1 },
    { name: '按专业汇总', rows: s3Rows, totalRowIndex: byDiscipline.length > 0 ? s3TotalIndex : -1 },
    { name: '构件明细表', rows: s4Rows, totalRowIndex: -1 }
  ];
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
  maxDetailRows = 2000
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

  const safeDir = await newDeliveryDirectory(outputDirectory);
  await fs.mkdir(safeDir, { recursive: true });

  const safePrefix = String(filePrefix || 'boq-takeoff').replace(/[^a-zA-Z0-9_-]/g, '_');
  const sheets = buildBoqSheets(data);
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
    ...data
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
    detailsTruncated: Boolean(data.detailsTruncated)
  };
}
