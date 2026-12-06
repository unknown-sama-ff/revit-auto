import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { buildXlsxWorkbookBuffer, columnIndexToLetter } from '../xlsx-writer.mjs';
import { buildBoqSheets, exportBoqWorkbook } from '../boq-export.mjs';
import { planSheetSet, exportSheetSetBundle, PAPER_SIZES_MM } from '../sheet-set-planner.mjs';

const packageRoot = path.resolve(import.meta.dirname, '..', '..');

function unzipEntries(buf) {
  const entries = new Map();
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = inflateRawSync(buf.subarray(dataStart, dataStart + compressedSize));
    entries.set(name, raw.toString('utf8'));
    offset = dataStart + compressedSize;
  }
  return entries;
}

test('buildXlsxWorkbookBuffer produces valid OOXML ZIP with formulas and Chinese headers', () => {
  assert.equal(columnIndexToLetter(0), 'A');
  assert.equal(columnIndexToLetter(25), 'Z');
  assert.equal(columnIndexToLetter(26), 'AA');

  const buf = buildXlsxWorkbookBuffer([
    {
      name: '工程量总汇总',
      rows: [
        ['专业', '数量', '面积 (m²)'],
        ['建筑', 10, 125.5],
        ['合计', { formula: 'SUM(B2:B2)', cached: 10 }, { formula: 'SUM(C2:C2)', cached: 125.5 }]
      ],
      totalRowIndex: 2
    }
  ]);

  assert.equal(buf[0], 0x50); // 'P'
  assert.equal(buf[1], 0x4b); // 'K'
  const entries = unzipEntries(buf);
  assert.ok(entries.has('[Content_Types].xml'));
  assert.ok(entries.has('xl/workbook.xml'));
  assert.ok(entries.has('xl/styles.xml'));
  assert.ok(entries.has('xl/worksheets/sheet1.xml'));
  assert.match(entries.get('xl/workbook.xml'), /工程量总汇总/);
  assert.match(entries.get('xl/worksheets/sheet1.xml'), /<f>SUM\(B2:B2\)<\/f>/);
});

test('exportBoqWorkbook writes 4-sheet .xlsx, UTF-8 BOM .csv, and .json via read-only revit.boq.extract', async () => {
  const tempOut = path.join(packageRoot, 'exports', `test-boq-${Date.now()}`);
  const sampleBoq = {
    documentTitle: 'SampleTower',
    units: { length: 'm', area: 'm2', volume: 'm3' },
    totals: { elementCount: 3, lengthM: 18.5, areaM2: 64.2, volumeM3: 14.8 },
    byDiscipline: [
      { discipline: 'Architecture', count: 2, lengthM: 12.5, areaM2: 44.2, volumeM3: 8.8 },
      { discipline: 'Structure', count: 1, lengthM: 6.0, areaM2: 20.0, volumeM3: 6.0 }
    ],
    byLevel: [
      { level: '1F', count: 3, lengthM: 18.5, areaM2: 64.2, volumeM3: 14.8 }
    ],
    summaryRows: [
      { discipline: 'Architecture', level: '1F', category: 'OST_Walls', categoryName: '墙', familyName: '基本墙', typeName: '常规 - 200mm', material: '混凝土', count: 2, lengthM: 12.5, areaM2: 44.2, volumeM3: 8.8 },
      { discipline: 'Structure', level: '1F', category: 'OST_StructuralFraming', categoryName: '结构框架', familyName: '混凝土梁', typeName: '300x600', material: 'C30', count: 1, lengthM: 6.0, areaM2: 20.0, volumeM3: 6.0 }
    ],
    detailsTruncated: false,
    details: [
      { elementId: 1001, discipline: 'Architecture', level: '1F', category: 'OST_Walls', categoryName: '墙', familyName: '基本墙', typeName: '常规 - 200mm', material: '混凝土', lengthM: 12.5, areaM2: 44.2, volumeM3: 8.8 }
    ]
  };

  let calledMethod = null;
  const mockCallRevit = async (method) => {
    calledMethod = method;
    return sampleBoq;
  };

  try {
    const sheets = buildBoqSheets(sampleBoq);
    assert.equal(sheets.length, 4);
    assert.deepEqual(sheets.map(s => s.name), ['工程量总汇总', '按楼层汇总', '按专业汇总', '构件明细表']);

    const res = await exportBoqWorkbook({
      callRevit: mockCallRevit,
      documentIdentity: 'doc-boq-1',
      expectedRevision: 3,
      outputDirectory: tempOut,
      filePrefix: 'sample-boq'
    });

    assert.equal(calledMethod, 'revit.boq.extract');
    assert.ok(res.xlsxBytes > 500);
    const xlsxBuf = await fs.readFile(res.xlsxPath);
    const zipEntries = unzipEntries(xlsxBuf);
    assert.ok(zipEntries.has('xl/worksheets/sheet4.xml'));
    assert.match(zipEntries.get('xl/worksheets/sheet1.xml'), /<f>SUM\(I2:I3\)<\/f>/);

    const csvText = await fs.readFile(res.csvPath, 'utf8');
    assert.equal(csvText.charCodeAt(0), 0xfeff);
    assert.match(csvText, /常规 - 200mm/);

    const jsonDoc = JSON.parse(await fs.readFile(res.jsonPath, 'utf8'));
    assert.equal(jsonDoc.schema, 'revit-auto-boq-report-v1');
    assert.equal(jsonDoc.totals.elementCount, 3);
  } finally {
    await fs.rm(tempOut, { recursive: true, force: true });
  }
});

test('planSheetSet lays out multi-viewport sheets within usable A1 frame avoiding titleblock and passes validateOperations', () => {
  const plan = planSheetSet({
    titleBlockId: 888,
    paperSize: 'A1',
    viewsPerSheet: 4,
    sheetNumberPrefix: 'A-',
    startNumber: 101,
    views: [
      { viewId: 101, name: '1F 平面图' },
      { viewId: 102, name: '2F 平面图' },
      { viewId: 103, name: '南立面' },
      { viewId: 104, name: '1-1 剖面' },
      { viewId: 105, name: '三维轴测' }
    ]
  });

  assert.equal(plan.sheetCount, 2);
  assert.equal(plan.viewportCount, 5);
  assert.equal(plan.operationCount, 7);
  assert.equal(plan.layoutSummary[0].number, 'A-101');
  assert.equal(plan.layoutSummary[1].number, 'A-102');

  const paper = PAPER_SIZES_MM.A1;
  const pts = plan.layoutSummary[0].viewports.map(v => v.pointMm);
  // Ensure all 4 viewport centers are distinct and well inside A1 usable bounds above the titleblock
  assert.equal(new Set(pts.map(p => `${p.xMm},${p.yMm}`)).size, 4);
  for (const p of pts) {
    assert.ok(p.xMm > paper.leftMarginMm && p.xMm < paper.widthMm - paper.marginMm);
    assert.ok(p.yMm > paper.marginMm + paper.titleBlockHeightMm && p.yMm < paper.heightMm - paper.marginMm);
  }
});

test('exportSheetSetBundle exports PDF, DWG, sheet-index.csv, and manifest using read-only calls', async () => {
  const tempOut = path.join(packageRoot, 'exports', `test-sheet-set-${Date.now()}`);
  const calls = [];
  const mockCallRevit = async (method, params) => {
    calls.push({ method, params });
    if (method === 'revit.export.pdf') return { exported: true, files: ['set.pdf'] };
    if (method === 'revit.export.dwg') return { exported: true, files: ['A-101.dwg', 'A-102.dwg'] };
    throw new Error('Unexpected method: ' + method);
  };

  try {
    const res = await exportSheetSetBundle({
      callRevit: mockCallRevit,
      documentIdentity: 'doc-sheets-1',
      expectedRevision: 7,
      outputDirectory: tempOut,
      bundleName: 'arch-set',
      sheets: [
        { sheetId: 501, number: 'A-101', name: '首层平面图', discipline: '建筑' },
        { sheetId: 502, number: 'A-102', name: '二层平面图', discipline: '建筑' }
      ]
    });

    assert.deepEqual(calls.map(c => c.method), ['revit.export.pdf', 'revit.export.dwg']);
    assert.deepEqual(calls[0].params.viewIds, [501, 502]);
    assert.equal(calls[0].params.fileName, 'arch-set.pdf');
    assert.equal(res.sheetCount, 2);

    const csv = await fs.readFile(res.indexCsvPath, 'utf8');
    assert.match(csv, /A-101,首层平面图/);
    const manifest = JSON.parse(await fs.readFile(res.manifestPath, 'utf8'));
    assert.equal(manifest.schema, 'revit-auto-sheet-set-bundle-v1');
    assert.equal(manifest.sheetCount, 2);
  } finally {
    await fs.rm(tempOut, { recursive: true, force: true });
  }
});
