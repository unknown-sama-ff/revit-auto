import fs from 'node:fs/promises';
import path from 'node:path';
import { validateOperations } from './workflows.mjs';
import { newDeliveryDirectory } from './local-files.mjs';

export const PAPER_SIZES_MM = {
  A0: { widthMm: 1189, heightMm: 841, leftMarginMm: 25, marginMm: 10, titleBlockWidthMm: 180, titleBlockHeightMm: 56 },
  A1: { widthMm: 841, heightMm: 594, leftMarginMm: 25, marginMm: 10, titleBlockWidthMm: 180, titleBlockHeightMm: 56 },
  A2: { widthMm: 594, heightMm: 420, leftMarginMm: 25, marginMm: 10, titleBlockWidthMm: 180, titleBlockHeightMm: 56 },
  A3: { widthMm: 420, heightMm: 297, leftMarginMm: 25, marginMm: 5, titleBlockWidthMm: 140, titleBlockHeightMm: 42 },
  A4: { widthMm: 297, heightMm: 210, leftMarginMm: 25, marginMm: 5, titleBlockWidthMm: 110, titleBlockHeightMm: 36 }
};

function computeSlotCenters(paper, slotCount) {
  const usableLeft = paper.leftMarginMm + 15;
  const usableRight = paper.widthMm - paper.marginMm - 15;
  const usableBottom = paper.marginMm + paper.titleBlockHeightMm + 20;
  const usableTop = paper.heightMm - paper.marginMm - 15;
  const usableWidth = Math.max(100, usableRight - usableLeft);
  const usableHeight = Math.max(80, usableTop - usableBottom);

  const cols = slotCount <= 1 ? 1 : 2;
  const rows = slotCount <= 2 ? 1 : Math.ceil(slotCount / 2);
  const cellW = usableWidth / cols;
  const cellH = usableHeight / rows;

  const centers = [];
  for (let i = 0; i < slotCount; i++) {
    const col = i % cols;
    const rowFromTop = Math.floor(i / cols);
    const xMm = Math.round(usableLeft + cellW * (col + 0.5));
    const yMm = Math.round(usableTop - cellH * (rowFromTop + 0.5));
    centers.push({ xMm, yMm, zMm: 0 });
  }
  return centers;
}

/**
 * Plan a batch of Revit sheets with automatic titleblock assignment and non-overlapping
 * viewport grid placement inside the usable drawing frame (avoiding the bottom-right titleblock).
 * Returns 100% `validateOperations()`-checked `create_sheet` + `place_viewport` operations.
 */
export function planSheetSet({
  titleBlockId,
  priorOperations = [],
  views = [],
  customSheets = null,
  paperSize = 'A1',
  viewsPerSheet = 1,
  sheetNumberPrefix = 'A-',
  startNumber = 101
} = {}) {
  if (!Number.isSafeInteger(titleBlockId) || titleBlockId <= 0) {
    throw new Error('planSheetSet requires a positive integer titleBlockId.');
  }
  const paper = PAPER_SIZES_MM[String(paperSize || 'A1').toUpperCase()];
  if (!paper) {
    throw new Error(`Unsupported paperSize '${paperSize}'. Supported: ${Object.keys(PAPER_SIZES_MM).join(', ')}.`);
  }
  if (!Number.isInteger(viewsPerSheet) || viewsPerSheet < 1 || viewsPerSheet > 4) {
    throw new Error('viewsPerSheet must be an integer in 1..4.');
  }

  let sheetSpecs;
  if (Array.isArray(customSheets) && customSheets.length > 0) {
    sheetSpecs = customSheets.map((s, idx) => ({
      number: String(s.number ?? `${sheetNumberPrefix}${startNumber + idx}`).trim(),
      name: String(s.name ?? `Sheet ${idx + 1}`).trim(),
      views: Array.isArray(s.views) ? s.views : []
    }));
  } else {
    if (!Array.isArray(views) || views.length === 0) {
      throw new Error('planSheetSet requires either non-empty views or customSheets.');
    }
    sheetSpecs = [];
    for (let i = 0; i < views.length; i += viewsPerSheet) {
      const chunk = views.slice(i, i + viewsPerSheet);
      const sheetIdx = sheetSpecs.length;
      const defaultName = chunk.length === 1
        ? (chunk[0].name || `视图 ${chunk[0].viewId}`)
        : chunk.map(v => v.name || `视图${v.viewId}`).join(' / ').slice(0, 80);
      sheetSpecs.push({
        number: `${sheetNumberPrefix}${startNumber + sheetIdx}`,
        name: defaultName,
        views: chunk
      });
    }
  }

  const operations = [];
  const layoutSummary = [];
  const usedNumbers = new Set();

  for (let sIdx = 0; sIdx < sheetSpecs.length; sIdx++) {
    const spec = sheetSpecs[sIdx];
    if (!spec.number) throw new Error(`Sheet at index ${sIdx} has an empty sheet number.`);
    if (usedNumbers.has(spec.number)) throw new Error(`Duplicate sheet number '${spec.number}'.`);
    usedNumbers.add(spec.number);

    const sheetOpId = `sheet_${sIdx + 1}`;
    operations.push({
      operationType: 'create_sheet',
      id: sheetOpId,
      titleBlockId,
      number: spec.number,
      name: spec.name
    });

    const centers = computeSlotCenters(paper, Math.max(1, spec.views.length));
    const placedViewports = [];

    for (let vIdx = 0; vIdx < spec.views.length; vIdx++) {
      const viewItem = spec.views[vIdx];
      const viewId = typeof viewItem === 'number' ? viewItem : viewItem?.viewId;
      if (viewId === undefined || viewId === null || viewId === '') {
        throw new Error(`Sheet '${spec.number}' view entry ${vIdx} is missing viewId.`);
      }
      const pt = viewItem?.point ?? centers[vIdx];
      const vpOpId = `vp_${sIdx + 1}_${vIdx + 1}`;
      operations.push({
        operationType: 'place_viewport',
        id: vpOpId,
        sheetId: `@${sheetOpId}`,
        viewId,
        xMm: pt.xMm,
        yMm: pt.yMm,
        zMm: pt.zMm ?? 0
      });
      placedViewports.push({
        operationId: vpOpId,
        viewId,
        viewName: viewItem?.name ?? '',
        pointMm: { xMm: pt.xMm, yMm: pt.yMm, zMm: pt.zMm ?? 0 }
      });
    }

    layoutSummary.push({
      operationId: sheetOpId,
      number: spec.number,
      name: spec.name,
      paperSize: String(paperSize || 'A1').toUpperCase(),
      viewportCount: placedViewports.length,
      viewports: placedViewports
    });
  }

  validateOperations([...priorOperations, ...operations]);

  return {
    paperSize: String(paperSize || 'A1').toUpperCase(),
    paperDimensionsMm: { widthMm: paper.widthMm, heightMm: paper.heightMm },
    sheetCount: layoutSummary.length,
    viewportCount: layoutSummary.reduce((sum, s) => sum + s.viewportCount, 0),
    operationCount: operations.length,
    layoutSummary,
    operations
  };
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Read-only batch export of a sheet set to native PDF and/or DWG delivery package under `exports/`,
 * accompanied by `sheet-index.csv`, `sheet-index.json`, and `sheet-set-manifest.json`.
 */
export async function exportSheetSetBundle({
  callRevit,
  documentIdentity,
  expectedRevision,
  sheets = [],
  outputDirectory,
  bundleName = 'sheet-set',
  exportPdf = true,
  exportDwg = true,
  combinePdf = true,
  dwgVersion = 'R2018',
  dwgUnit = 'Millimeter'
}, signal) {
  if (!Array.isArray(sheets) || sheets.length === 0 || sheets.length > 100) {
    throw new Error('exportSheetSetBundle requires 1..100 sheets.');
  }
  if (!exportPdf && !exportDwg) {
    throw new Error('exportSheetSetBundle requires at least one of exportPdf or exportDwg to be true.');
  }

  const viewIds = sheets.map(s => (typeof s === 'number' ? s : s.viewId ?? s.sheetId));
  if (viewIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error('Every sheet entry must have a positive integer sheetId/viewId.');
  }

  if (exportDwg && (!['R2013', 'R2018'].includes(dwgVersion) || !['Millimeter', 'Meter'].includes(dwgUnit))) {
    throw new Error('Sheet-set DWG export requires R2013/R2018 and Millimeter/Meter.');
  }

  const safeDir = await newDeliveryDirectory(outputDirectory);
  await fs.mkdir(safeDir, { recursive: true });
  const safeName = String(bundleName || 'sheet-set').replace(/[^a-zA-Z0-9_-]/g, '_');

  let pdfExport = null;
  let dwgExport = null;

  if (exportPdf) {
    pdfExport = await callRevit('revit.export.pdf', {
      documentIdentity,
      expectedRevision,
      viewIds,
      outputDirectory: safeDir,
      fileName: safeName + '.pdf',
      combine: combinePdf
    }, signal);
  }

  if (exportDwg) {
    dwgExport = await callRevit('revit.export.dwg', {
      documentIdentity,
      expectedRevision,
      viewIds,
      outputDirectory: safeDir,
      fileNamePrefix: safeName,
      acadVersion: dwgVersion,
      targetUnit: dwgUnit
    }, signal);
  }

  const indexRows = sheets.map((s, idx) => ({
    order: idx + 1,
    sheetId: viewIds[idx],
    number: typeof s === 'object' ? (s.number ?? '') : '',
    name: typeof s === 'object' ? (s.name ?? '') : '',
    discipline: typeof s === 'object' ? (s.discipline ?? '') : ''
  }));

  const csvLines = [
    ['序号', 'SheetId', '图号', '图名', '专业'],
    ...indexRows.map(r => [r.order, r.sheetId, r.number, r.name, r.discipline])
  ];
  const indexCsvPath = path.join(safeDir, 'sheet-index.csv');
  const indexJsonPath = path.join(safeDir, 'sheet-index.json');
  const manifestPath = path.join(safeDir, 'sheet-set-manifest.json');

  await fs.writeFile(indexCsvPath, '\uFEFF' + csvLines.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n', 'utf8');
  await fs.writeFile(indexJsonPath, JSON.stringify(indexRows, null, 2), 'utf8');

  const manifest = {
    schema: 'revit-auto-sheet-set-bundle-v1',
    createdAtUtc: new Date().toISOString(),
    documentIdentity,
    expectedRevision,
    outputDirectory: safeDir,
    sheetCount: indexRows.length,
    sheetIndexCsv: indexCsvPath,
    sheetIndexJson: indexJsonPath,
    pdfExport,
    dwgExport
  };
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  return {
    manifestPath,
    indexCsvPath,
    indexJsonPath,
    outputDirectory: safeDir,
    sheetCount: indexRows.length,
    pdfExport,
    dwgExport
  };
}
