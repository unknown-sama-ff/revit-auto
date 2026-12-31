import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { buildXlsxWorkbookBuffer, columnIndexToLetter } from '../xlsx-writer.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildBoqSheets, exportBoqWorkbook, parsePricingCsv, buildBoqCostEstimate, buildBoqScopeComparison } from '../boq-export.mjs';
import { ledgerDigest } from '../cad-expected-scope.mjs';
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

const sample = {
  summaryRows: [
    { discipline: 'MEP', category: 'Pipe', categoryName: '管道', familyName: '管段', typeName: 'DN100', material: '钢', level: '1F', lengthM: 2 },
    { discipline: 'Structure', category: 'Beam', categoryName: '梁', familyName: '预制梁', typeName: 'Y1', material: '混凝土', count: 2 },
    { discipline: 'MEP', category: 'Pipe', categoryName: '管道', familyName: '管段', typeName: 'DN100', material: '钢', level: '2F', lengthM: 3 }
  ]
};
const priceCsv = '类别,计价基准,项目名称,项目编码,项目特征,综合单价,主材单价,损耗率\n' +
  'Pipe,lengthM,给水管,010203004005,,10,7,10%\n' +
  'Beam,count,预制构件,Q-1,梁安装,30,,0%';
const gb = { template: 'gb50500' };

test('GB pricing aliases preserve text codes, flag nonstandard codes and leave the default template unchanged', () => {
  const rules = parsePricingCsv(priceCsv);
  assert.equal(rules[0].boqCode, '010203004005');
  assert.equal(rules[0].boqCodeWarning, undefined);
  assert.match(rules[1].boqCodeWarning, /12位/);
  const [english] = parsePricingCsv('projectName,featureDesc,boqCode,unitPrice\n灯具,吊装,000000000012,123');
  assert.equal(english.projectName, '灯具');
  assert.equal(english.featureDesc, '吊装');
  assert.equal(english.boqCode, '000000000012');
  const est = buildBoqCostEstimate(sample, rules);
  assert.deepEqual(buildBoqSheets(sample, est, { template: 'standard' }), buildBoqSheets(sample, est));
  assert.equal(buildBoqSheets(sample, null, gb).length, 6);
  assert.throws(() => buildBoqSheets(sample, est, { template: 'bad' }), { code: 'invalid_boq_template' });
  assert.throws(() => buildBoqSheets(sample, { ...est, currency: 'USD' }, gb), { code: 'invalid_boq_currency' });
});

test('GB BOQ groups nonconsecutive disciplines, totals subtotals only and aggregates materials across floors', () => {
  const sheets = buildBoqSheets(sample, buildBoqCostEstimate(sample, parsePricingCsv(priceCsv)), gb);
  assert.equal(sheets.length, 7);
  const [bill, materials] = sheets.slice(-2);
  assert.equal(bill.name, '分部分项工程量清单与计价表');
  assert.deepEqual(bill.rows[0], ['序号', '项目编码', '项目名称', '项目特征', '计量单位', '工程量', '综合单价(元)', '合价(元)', '备注']);
  assert.deepEqual(bill.rows[1].slice(0, 8), [1, '010203004005', '给水管', '管道；管段 / DN100；钢', 'm', 2, 10, { formula: 'ROUND(F2*G2,2)', cached: 20 }]);
  assert.deepEqual(bill.rows[3][7], { formula: 'SUM(H2:H3)', cached: 50 });
  assert.equal(bill.rows[4][3], '梁安装');
  assert.match(bill.rows[4][8], /12位/);
  assert.deepEqual(bill.rows.at(-1)[7], { formula: 'SUM(H4,H6)', cached: 110 });
  assert.equal(materials.name, '主要材料和工程设备一览表');
  assert.deepEqual(materials.rows[0], ['序号', '名称、规格、型号', '单位', '数量', '单价(元)', '合价(元)', '备注']);
  assert.equal(materials.rows.length, 4);
  assert.deepEqual(materials.rows[1], [1, '钢 / DN100', 'm', 5.5, 7, { formula: 'ROUND(D2*E2,2)', cached: 38.5 }, '']);
  assert.match(materials.rows[2][6], /暂估/);
  assert.deepEqual(materials.rows.at(-1)[5], { formula: 'SUM(F2:F3)', cached: 98.5 });
});

test('GB rates never blend mismatched prices or units, and quantities at a half-cent round as in Excel', () => {
  const rows = ['A', 'B', 'C'].map(category => ({ category, material: '钢', typeName: 'A1', count: 1, lengthM: 1.005 }));
  const rules = rows.map(({ category }, i) => ({ category, basis: i === 2 ? 'count' : 'lengthM', unitPrice: 1 + i, quotaCode: '000123000123' }));
  const data = { summaryRows: rows };
  const [bill, materials] = buildBoqSheets(data, buildBoqCostEstimate(data, rules), gb).slice(-2);
  assert.equal(bill.rows[1][1], '000123000123');
  assert.equal(bill.rows[1][7].cached, 1.01);
  assert.equal(materials.rows.length, 4);
  assert.deepEqual(materials.rows[1].slice(3, 6), [2.01, '', '']);
  assert.match(materials.rows[1][6], /复核/);
  assert.equal(materials.rows.at(-1)[5].cached, 3);
  const unpriced = buildBoqSheets(data, null, gb).at(-2);
  assert.equal(unpriced.rows[1][6], '');
  assert.match(unpriced.rows.at(-1)[8], /3 项未套价/);
  assert.equal(buildBoqSheets({}, null, gb).at(-1).rows.at(-1)[5].formula, 'SUM(0)');
});

test('revit_boq_export advertises template, rejects invalid values and writes offline GB formulas with caches', async () => {
  const tempOut = path.join(packageRoot, 'exports', `test-boq-gb-${Date.now()}`);
  const client = new Client({ name: 'boq-template-contract', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../revit-custom.mjs'), '--profile=full'], stderr: 'ignore',
      env: { REVIT_AI_CONFIG: path.join(tempOut, 'unused.json') } }));
    const tool = (await client.listTools()).tools.find(t => t.name === 'revit_boq_export');
    assert.deepEqual(tool.inputSchema.properties.template.enum, ['standard', 'gb50500']);
    assert.equal(tool.inputSchema.properties.expectedScopeLedger.type, 'object');
    assert.equal(tool.inputSchema.required?.includes('expectedScopeLedger') ?? false, false);
    const args = { outputDirectory: tempOut, boqData: sample, pricingRules: parsePricingCsv(priceCsv) };
    const invalid = await client.callTool({ name: tool.name, arguments: { ...args, template: 'unsupported' } });
    assert.equal(invalid.isError, true);
    const result = await client.callTool({ name: tool.name, arguments: { ...args, ...gb } });
    assert.ok(!result.isError, result.content[0].text);
    const receipt = JSON.parse(result.content[0].text);
    const xml = unzipEntries(await fs.readFile(receipt.xlsxPath));
    assert.match(xml.get('xl/worksheets/sheet6.xml'), /<t>010203004005<\/t>/);
    assert.match(xml.get('xl/worksheets/sheet6.xml'), /<f>SUM\(H4,H6\)<\/f><v>110<\/v>/);
    assert.match(xml.get('xl/worksheets/sheet7.xml'), /<f>SUM\(F2:F3\)<\/f><v>98\.5<\/v>/);
  } finally {
    await client.close();
    await fs.rm(tempOut, { recursive: true, force: true });
  }
});


const quantifiedOpenings = {
  summaryRows: [
    { category: 'OST_Doors', categoryName: '门', discipline: 'Architecture', level: '首层',
      typeName: 'M0921', count: 2, areaM2: 8.5, openingAreaM2: 1.89, openingAreaSource: 'mixed', openingAreaUncalibratedCount: 1 },
    { category: 'OST_Windows', categoryName: '窗', discipline: 'Architecture', level: '首层',
      typeName: 'C1215', count: 1, areaM2: 6.4, openingAreaM2: 1.8, openingAreaSource: 'code_fallback' }
  ],
  details: [
    { elementId: 11, category: 'OST_Doors', typeName: '900×2100', typeMark: 'Ｍ０９２１', level: '首层',
      areaM2: 4.2, openingAreaM2: 1.89, openingAreaSource: 'parameter' },
    { elementId: 22, category: 'OST_Doors', typeName: '900×2100', typeMark: 'M0921', level: '首层',
      areaM2: 4.3, openingAreaM2: 0, openingAreaSource: 'unavailable', missingHost: true },
    { elementId: 33, category: 'OST_Windows', typeName: 'C1215', typeMark: 'C1215', level: '首层',
      areaM2: 6.4, openingAreaM2: 1.8, openingAreaSource: 'code_fallback' }
  ],
  detailsTruncated: false,
  totals: { elementCount: 3 },
  healthCheck: {
    openingAreaCalibration: {
      doors: { count: 2, surfaceAreaM2: 4.2, openingAreaM2: 1.89, ratio: 2.2222, uncalibratedCount: 1, warning: true },
      windows: { count: 1, surfaceAreaM2: 6.4, openingAreaM2: 1.8, ratio: 3.5556, uncalibratedCount: 0 }
    },
    missingHost: { count: 1, elementIds: [22] }, zeroQuantityElements: { count: 0, elementIds: [] },
    categoryPresenceWarnings: [{ code: 'missing_roof', category: 'OST_Roofs' }],
    ratioSanityWarnings: [{ code: 'opening_area_ratio', message: '门窗面积口径差异' }],
    summary: { status: 'warning', warningCount: 2, blockerCount: 0 }
  }
};

function expectedScopes(items) {
  const body = { schemaVersion: 1, coordinateFrame: 'revit-internal-mm', unverified: [], items };
  return { ...body, scopeDigest: ledgerDigest(body) };
}

const openingScope = (scopeId, openingCode, quantity, floorKey = null) => ({
  scopeId, kind: 'opening', status: 'confirmed', openingCode, quantity, floorKey, cadHandles: ['ABC', 'ABD']
});

test('BOQ appends native opening metrics to summary and detail sheets without replacing the legacy surface area', () => {
  const [summary, , , details, health] = buildBoqSheets(quantifiedOpenings);
  assert.deepEqual(summary.rows[0].slice(-2), ['洞口面积(m²)', '洞口面积来源']);
  assert.deepEqual(summary.rows[1].slice(-4), [8.5, 0, 1.89, 'mixed']);
  assert.deepEqual(summary.rows.at(-1).at(-2), { formula: 'SUM(K2:K3)', cached: 3.69 });
  assert.deepEqual(details.rows[0].slice(-2), summary.rows[0].slice(-2));
  assert.deepEqual(details.rows[2].slice(-2), ['', 'unavailable']);
  assert.equal(health.name, 'BOQ体检');
  assert.ok(health.rows.some(row => row[0] === '宿主缺失' && row[2] === 1 && row[7] === '22'));
  assert.ok(health.rows.some(row => row[0] === '构件类别覆盖' && row[1] === 'missing_roof'));
  assert.ok(health.rows.some(row => row[0] === '工程量比例复核' && row[1] === 'opening_area_ratio'));
  assert.deepEqual(buildBoqSheets(sample).map(sheet => sheet.name),
    ['工程量总汇总', '按楼层汇总', '按专业汇总', '构件明细表']);
});

test('doors and windows prefer calibrated opening area, disclose partial pricing, and keep count/legacy overrides', () => {
  const [door, window] = quantifiedOpenings.summaryRows;
  const rows = [
    door, window, { ...door, openingAreaM2: 0, openingAreaSource: 'unavailable' },
    { ...window, category: 'OST_Walls', categoryName: '墙', openingAreaM2: 0.25 }
  ];
  const priceRules = [
    { category: 'OST_Doors', unitPrice: 10, basis: 'areaM2' },
    { category: 'OST_Windows', unitPrice: 10 },
    { category: 'OST_Walls', unitPrice: 10, basis: 'areaM2' }
  ];
  const estimate = buildBoqCostEstimate({ summaryRows: rows }, priceRules);
  assert.deepEqual(estimate.items.map(row => row.baseQty), [1.89, 1.8, 8.5, 6.4]);
  assert.deepEqual(estimate.items.map(row => row.quantityBasisSource), ['openingAreaM2', 'openingAreaM2', 'legacyAreaM2', undefined]);
  assert.match(estimate.items[0].notes, /1 个未校准/);
  assert.match(estimate.items[2].notes, /沿用原面积/);
  const countPricing = buildBoqCostEstimate({ summaryRows: [door] }, [{ ...priceRules[0], basis: 'count' }]);
  assert.equal(countPricing.items[0].baseQty, 2);
});

test('CAD scope comparison checks exact documented quantities by code, keeps non-count evidence separate', () => {
  const ledger = expectedScopes([
    openingScope('s1', 'M0921', 1, '1F'), openingScope('s2', 'C1215', 1), openingScope('s3', 'M1021', 3),
    { scopeId: 's4', kind: 'wall', status: 'confirmed', cadHandles: ['A', 'B'] },
    { ...openingScope('s5', 'M1521', 5), status: 'out_of_scope' }
  ]);
  const report = buildBoqScopeComparison(quantifiedOpenings, ledger);
  assert.equal(report.status, 'mismatch');
  assert.deepEqual(report.nonQuantityKinds, ['wall']);
  assert.deepEqual(report.rows.map(r => [r.openingCode, r.expectedCount, r.actualCount, r.difference]),
    [['M0921', 1, 2, 1], ['C1215', 1, 1, 0], ['M1021', 3, 0, -3]]);
  assert.deepEqual(report.rows[0].elementIds, [11, 22]);
  assert.ok(buildBoqSheets(quantifiedOpenings, null, { expectedScopeLedger: ledger })
    .some(s => s.name === 'CAD应建实建对账'));
});

test('CAD scope refuses zero estimates from missing/truncated/filtered details, stale digest and ambiguous native codes', () => {
  const ledger = expectedScopes([openingScope('s1', 'M0921', 2), openingScope('s2', 'C1215', 1)]);
  const unknown = (data, expected, options) => buildBoqScopeComparison(data, expected, options);
  assert.equal(unknown({ ...quantifiedOpenings, detailsTruncated: true }, ledger).rows[0].actualCount, null);
  assert.equal(unknown(quantifiedOpenings, ledger, { filtered: true }).rows[0].actualCount, null);
  assert.equal(unknown({...quantifiedOpenings,filters:{levels:['首层']}},ledger).rows[0].actualCount,null);
  assert.equal(unknown({...quantifiedOpenings,detailsReturnedCount:2},ledger).rows[0].actualCount,null);
  assert.equal(unknown({ ...quantifiedOpenings, details: [] }, ledger).status, 'unknown');
  assert.equal(unknown(quantifiedOpenings, { ...ledger, scopeDigest: 'edited' }).rows[0].reason, 'unverified_scope_ledger');
  const conflict = quantifiedOpenings.details.map((row, i) => i === 0 ? { ...row, mark: 'C1215' } : row);
  const result = unknown({ ...quantifiedOpenings, details: conflict }, ledger);
  assert.equal(result.rows.every(row => row.reason === 'ambiguous_native_type_match'), true);
  const crossCategory = quantifiedOpenings.details.map((row, i) => i === 2 ? { ...row, typeMark: 'M0921', typeName: 'other' } : row);
  assert.equal(unknown({ ...quantifiedOpenings, details: crossCategory }, ledger).rows[0].reason, 'ambiguous_native_type_match');
  const duplicate = expectedScopes([openingScope('s1', 'M0921', 2), openingScope('s2', 'M0921', 1)]);
  assert.equal(unknown(quantifiedOpenings, duplicate).rows[0].reason, 'ambiguous_cad_quantity');
  assert.throws(() => unknown(quantifiedOpenings, {}), {code: 'invalid_boq_expected_scope'});
});

test('a differently pinned BOQ cannot be exported as the current revision',async()=>{
  for(const pin of [{documentIdentity:'another'},{documentRevision:2}])
    await assert.rejects(exportBoqWorkbook({boqData:{...quantifiedOpenings,...pin},documentIdentity:'target',expectedRevision:3}),
      {code:'boq_scope_mismatch'});
});

test('new BOQ artifacts preserve opening and health evidence in workbook, CSV and JSON; scope remains offline', async () => {
  const tempOut = path.join(packageRoot, 'exports', 'test-boq-opening-' + Date.now());
  try {
    const ledger = expectedScopes([openingScope('s1', 'M0921', 1)]);
    const result = await exportBoqWorkbook({ boqData: quantifiedOpenings, outputDirectory: tempOut, expectedScopeLedger: ledger });
    const summary = await fs.readFile(result.csvPath, 'utf8');
    assert.match(summary, /洞口面积\(m²\),洞口面积来源/);
    assert.match(summary, /8\.5,0,1\.89,mixed/);
    const detail = await fs.readFile(result.detailCsvPath, 'utf8');
    assert.match(detail, /1\.8,code_fallback/);
    assert.match(await fs.readFile(result.healthCsvPath, 'utf8'), /宿主缺失,,1,,,,,22/);
    assert.match(await fs.readFile(result.scopeComparisonCsvPath, 'utf8'), /M0921,OST_Doors,1,2,1,mismatch/);
    const report = JSON.parse(await fs.readFile(result.jsonPath, 'utf8'));
    assert.deepEqual(report.healthCheck, quantifiedOpenings.healthCheck);
    assert.deepEqual(report.details, quantifiedOpenings.details);
    assert.deepEqual(report.summaryRows, quantifiedOpenings.summaryRows);
    assert.equal(report.scopeComparison.rows[0].difference, 1);
    assert.deepEqual(result.boqHealthEvidence, {
      missingHostCount: 1, zeroQuantityCount: 0, openingAreaUncalibrated: 1, healthWarnings: 2, healthBlockers: 0
    });
    const xml = unzipEntries(await fs.readFile(result.xlsxPath));
    assert.match(xml.get('xl/worksheets/sheet1.xml'), /<f>SUM\(K2:K3\)<\/f><v>3\.69<\/v>/);
    assert.match(xml.get('xl/workbook.xml'), /BOQ体检/);
    assert.match(xml.get('xl/workbook.xml'), /CAD应建实建对账/);
  } finally {
    await fs.rm(tempOut, { recursive: true, force: true });
  }
});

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
    assert.deepEqual(calls[1].params, {
      documentIdentity: 'doc-sheets-1', expectedRevision: 7, viewIds: [501, 502],
      outputDirectory: res.outputDirectory, fileNamePrefix: 'arch-set',
      acadVersion: 'R2018', targetUnit: 'Millimeter'
    });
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


test('sheet-set rejects unsupported native DWG units before starting PDF or DWG export', async () => {
  await assert.rejects(exportSheetSetBundle({
    callRevit: async () => assert.fail('preflight should not call Revit'),
    documentIdentity: 'sheet-test', expectedRevision: 1, sheets: [1],
    dwgUnit: 'Foot'
  }), /requires R2013\/R2018 and Millimeter\/Meter/);
});

test('buildXlsxWorkbookBuffer strips XML control chars, handles non-finite numbers, preserves whitespace and guards reserved sheet names', () => {
  const buf = buildXlsxWorkbookBuffer([
    {
      name: "'History'",
      rows: [
        ['标题', '数值', '公式'],
        ['  含首尾空格\x00\x0B与控制符\n第二行  ', Number.NaN, { formula: '=SUM(B2:B2)', cached: Number.POSITIVE_INFINITY }]
      ]
    }
  ]);
  const entries = unzipEntries(buf);
  const wb = entries.get('xl/workbook.xml');
  const s1 = entries.get('xl/worksheets/sheet1.xml');
  assert.doesNotMatch(wb, /name="History"/i);
  assert.doesNotMatch(wb, /name="'/);
  assert.match(wb, /name="Sheet1"/);
  assert.doesNotMatch(s1, /[\x00-\x08\x0B\x0C\x0E-\x1F]/);
  assert.doesNotMatch(s1, />NaN</);
  assert.doesNotMatch(s1, />Infinity</);
  assert.match(s1, /<f>SUM\(B2:B2\)<\/f>/);
  assert.match(s1, /xml:space="preserve">  含首尾空格与控制符\n第二行  <\/t>/);
});

test('parsePricingCsv parses RFC-4180 quoted multiline GB feature descriptions and still rejects unclosed quotes', () => {
  const multilineCsv = '\uFEFF类别,计价基准,项目名称,项目编码,项目特征描述,综合单价\r\n' +
    'OST_StructuralFraming,volumeM3,矩形梁,010503002001,"1.混凝土种类:商品混凝土\r\n2.混凝土强度等级:C35\r\n3.备注:""pump""",685.5\r\n';
  const rules = parsePricingCsv(multilineCsv);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].boqCode, '010503002001');
  assert.equal(rules[0].unitPrice, 685.5);
  assert.match(rules[0].featureDesc, /商品混凝土\r\n2\.混凝土强度等级:C35\r\n3\.备注:"pump"/);
  assert.throws(() => parsePricingCsv('类别,综合单价\n"未闭合,100'), { code: 'invalid_pricing_csv' });
});

test('buildBoqCostEstimate distinguishes ambiguous pricing rules and zero quantities in notes', () => {
  const est = buildBoqCostEstimate({
    summaryRows: [
      { category: 'OST_Walls', categoryName: '墙', material: 'C30', volumeM3: 10 },
      { category: 'OST_Floors', categoryName: '板', material: 'C30', volumeM3: 0 }
    ]
  }, [
    { category: 'OST_Walls', unitPrice: 100, basis: 'volumeM3' },
    { category: 'OST_Walls', unitPrice: 120, basis: 'volumeM3' },
    { category: 'OST_Floors', unitPrice: 200, basis: 'volumeM3' }
  ]);
  assert.equal(est.items[0].unpricedReason, 'ambiguous_pricing_rules');
  assert.match(est.items[0].notes, /冲突单价规则/);
  assert.match(est.items[1].notes, /工程量为 0/);
});
