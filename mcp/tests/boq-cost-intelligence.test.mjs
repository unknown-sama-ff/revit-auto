import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  parsePricingCsv,
  parseRegionModifiersCsv,
  buildBoqCostEstimate,
  buildBoqSheets,
  exportBoqWorkbook
} from '../boq-export.mjs';
import { renderBoqDashboardHtml } from '../boq-dashboard.mjs';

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

test('parseRegionModifiersCsv parses multipliers and signed percentage deltas, and fails closed on ambiguous inputs', () => {
  const csv = '\uFEFF地区编码,地区名称,材料系数,人工系数,机械系数,综合系数\n' +
    '310000,上海,+5%,+18%,1.02,1.10\n' +
    '01003,Amherst MA,+5%,+36%,+2%,\n' +
    '510000,广州,0%,-3%,0.98,\n';
  const rows = parseRegionModifiersCsv(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    regionCode: '310000',
    region: '上海',
    material: 1.05,
    labor: 1.18,
    equipment: 1.02,
    composite: 1.1
  });
  assert.deepEqual(rows[1], {
    regionCode: '01003',
    region: 'Amherst MA',
    material: 1.05,
    labor: 1.36,
    equipment: 1.02
  });
  assert.equal(rows[2].material, 1);
  assert.equal(rows[2].labor, 0.97);

  // Ambiguous unsigned non-zero percentage fails closed
  assert.throws(() => parseRegionModifiersCsv('地区编码,材料系数\n310000,5%\n'), { code: 'invalid_region_modifier' });
  // Zero / negative multipliers fail closed
  assert.throws(() => parseRegionModifiersCsv('地区编码,材料系数\n310000,0\n'), { code: 'invalid_region_modifier' });
  assert.throws(() => parseRegionModifiersCsv('地区编码,人工系数\n310000,-120%\n'), { code: 'invalid_region_modifier' });
});

test('material/labor/equipment breakdown applies regional modifiers, exact arithmetic identity, and split indirect/profit', () => {
  const csv = '定额编码,类别,项目名称,关键词,排除词,计价基准,材料费,人工费,机械费,损耗率\n' +
    '030411001001,OST_ElectricalFixtures,双联五孔插座,20A;双联,地插;防爆,count,24,17.1,0,0%\n' +
    '030411002001,OST_Conduit,镀锌线管敷设,EMT,柔性,lengthM,7.61,15.7,0.5,5%\n' +
    '030404001001,OST_ElectricalEquipment,照明配电箱,125A,,count,937,153,0,0%\n';
  const rules = parsePricingCsv(csv);
  assert.equal(rules.length, 3);
  assert.equal(rules[0].unitPrice, 41.1);
  assert.deepEqual(rules[0].keywords, ['20a', '双联']);
  assert.deepEqual(rules[0].excludeKeywords, ['地插', '防爆']);

  const boq = {
    documentTitle: '商业机电电气样例',
    summaryRows: [
      { discipline: 'MEP', level: '1F', category: 'OST_ElectricalFixtures', categoryName: '电气装置', familyName: '双联插座', typeName: '20A 普通墙面', material: 'PC', count: 30 },
      { discipline: 'MEP', level: '1F', category: 'OST_ElectricalFixtures', categoryName: '电气装置', familyName: '双联地插', typeName: '20A 防护地插', material: '铜', count: 4 },
      { discipline: 'MEP', level: '1F', category: 'OST_Conduit', categoryName: '线管', familyName: 'EMT 金属管', typeName: 'DN20', material: '镀锌钢', lengthM: 200 },
      { discipline: 'MEP', level: '1F', category: 'OST_ElectricalEquipment', categoryName: '电气设备', familyName: '配电箱', typeName: '125A 20回路', material: '冷轧钢', count: 2 }
    ]
  };

  const est = buildBoqCostEstimate(boq, rules, {
    currency: 'CNY',
    regionModifiers: { region: '上海 2026Q4', material: '+5%', labor: '+36%', equipment: '+2%' },
    indirectRate: 0.15,
    profitRate: 0.10,
    taxRate: 0.09,
    grossFloorAreaM2: 400,
    estimateClass: 'detailed'
  });

  // Floor box excluded by excludeKeywords ("地插") -> tracked cleanly as unpriced TBD
  assert.equal(est.pricedRowCount, 3);
  assert.equal(est.unpricedRowCount, 1);
  assert.equal(est.unpricedItems[0].familyName, '双联地插');

  // Verify exact arithmetic identity: material + labor + equipment === directCost
  assert.equal(est.costBreakdown.hasComponentSplit, true);
  assert.equal(
    Math.round((est.costBreakdown.materialTotal + est.costBreakdown.laborTotal + est.costBreakdown.equipmentTotal) * 100) / 100,
    est.directCost
  );

  // Verify split indirect -> profit -> tax sequence:
  // indirect = round2(direct * 0.15), profit = round2((direct + indirect) * 0.10), tax = round2((direct + indirect + profit) * 0.09)
  const expectedIndirect = Math.round(est.directCost * 0.15 * 100) / 100;
  const expectedProfit = Math.round((est.directCost + expectedIndirect) * 0.10 * 100) / 100;
  const expectedPreTax = Math.round((est.directCost + expectedIndirect + expectedProfit) * 100) / 100;
  const expectedTax = Math.round(expectedPreTax * 0.09 * 100) / 100;
  assert.equal(est.indirectAmount, expectedIndirect);
  assert.equal(est.profitAmount, expectedProfit);
  assert.equal(est.preTaxTotal, expectedPreTax);
  assert.equal(est.taxAmount, expectedTax);
  assert.equal(est.grandTotal, Math.round((expectedPreTax + expectedTax) * 100) / 100);

  // Analytics: costPerM2, topCostDrivers, confidenceInterval (detailed = 6% / 8%, incomplete flagged)
  assert.equal(est.analytics.costPerM2, Math.round((est.grandTotal / 400) * 100) / 100);
  assert.equal(est.analytics.topCostDrivers.length, 3);
  assert.ok(est.analytics.topCostDrivers[0].lineTotal >= est.analytics.topCostDrivers[1].lineTotal);
  assert.equal(est.analytics.confidenceInterval.estimateClass, 'detailed');
  assert.equal(est.analytics.confidenceInterval.isCompleteEstimate, false);
  assert.equal(est.analytics.confidenceInterval.ci90.pct, 6);
  assert.equal(est.analytics.confidenceInterval.ci95.pct, 8);
  assert.match(est.analytics.confidenceInterval.caveat, /1 项未套价/);

  // Fail closed when both markupRate and indirectRate/profitRate are provided
  assert.throws(
    () => buildBoqCostEstimate(boq, rules, { markupRate: 0.1, indirectRate: 0.15 }),
    { code: 'invalid_pricing_rate' }
  );
});

test('minMatchConfidence triggers TBD fallback with nearestCandidate and ambiguous rules list conflictingCandidates', () => {
  const boq = {
    summaryRows: [
      { discipline: 'Architecture', level: '1F', category: 'OST_Walls', categoryName: '墙', familyName: '基本墙', typeName: '200mm 砌体墙', material: '加气块', areaM2: 80 },
      { discipline: 'Structure', level: '1F', category: 'OST_StructuralColumns', categoryName: '结构柱', familyName: '钢柱', typeName: 'H400', material: 'Q355B', count: 4 }
    ]
  };
  const rules = [
    // Only category matched -> confidence = 0.70 (below 0.85 threshold)
    { category: 'OST_Walls', basis: 'areaM2', unitPrice: 220, quotaCode: '010401001001', projectName: '通用墙体' },
    // Ambiguous rules for steel column
    { category: 'OST_StructuralColumns', material: 'Q355B', basis: 'count', unitPrice: 3800, quotaCode: '010602001001', projectName: '钢柱A' },
    { category: 'OST_StructuralColumns', material: 'Q355B', basis: 'count', unitPrice: 4100, quotaCode: '010602001002', projectName: '钢柱B' }
  ];

  const est = buildBoqCostEstimate(boq, rules, { minMatchConfidence: 0.85 });
  assert.equal(est.pricedRowCount, 0);
  assert.equal(est.unpricedRowCount, 2);

  assert.equal(est.items[0].unpricedReason, 'below_confidence_threshold');
  assert.equal(est.items[0].nearestCandidate.quotaCode, '010401001001');
  assert.equal(est.items[0].nearestCandidate.matchConfidence, 0.7);

  assert.equal(est.items[1].unpricedReason, 'ambiguous_pricing_rules');
  assert.equal(est.items[1].conflictingCandidates.length, 2);
  assert.deepEqual(est.items[1].conflictingCandidates.map(c => c.unitPrice), [3800, 4100]);
});

test('exportBoqWorkbook resolves regionModifiersCsvPath, adds 材工机与调差分析 sheet, and writes XSS-safe HTML dashboard', async () => {
  const tempOut = path.join(packageRoot, 'exports', `test-boq-intel-${Date.now()}`);
  await fs.mkdir(tempOut, { recursive: true });
  const regionCsvPath = path.join(tempOut, 'region-modifiers.csv');
  await fs.writeFile(
    regionCsvPath,
    '\uFEFF地区编码,地区名称,材料系数,人工系数,机械系数,综合系数\n310000,上海,+5%,+20%,+2%,1.12\n',
    'utf8'
  );

  const sampleBoq = {
    documentTitle: '钢结构厂房 <script>alert(1)</script>',
    totals: { elementCount: 12, lengthM: 120, areaM2: 240, volumeM3: 32 },
    byDiscipline: [
      { discipline: 'Structure', count: 8, lengthM: 80, areaM2: 120, volumeM3: 24 },
      { discipline: 'MEP', count: 4, lengthM: 40, areaM2: 120, volumeM3: 8 }
    ],
    byLevel: [{ level: '1F', count: 12, lengthM: 120, areaM2: 240, volumeM3: 32 }],
    summaryRows: [
      { discipline: 'Structure', level: '1F', category: 'OST_StructuralFraming', categoryName: '钢梁', familyName: 'GJ1 <img onerror=alert(1)>', typeName: 'H400x200', material: 'Q355B', lengthM: 80 },
      { discipline: 'MEP', level: '1F', category: 'OST_Conduit', categoryName: '线管', familyName: 'EMT 镀锌管', typeName: 'DN25', material: '镀锌钢', lengthM: 40 }
    ],
    details: []
  };

  try {
    const res = await exportBoqWorkbook({
      boqData: sampleBoq,
      outputDirectory: tempOut,
      filePrefix: 'steel-mep-boq',
      regionModifiersCsvPath: regionCsvPath,
      regionCode: '310000',
      pricingRules: [
        { category: 'OST_StructuralFraming', material: 'Q355B', basis: 'lengthM', materialCost: 420, laborCost: 110, equipmentCost: 45, wasteRate: 0.03, boqCode: '010603001001', projectName: '实腹钢梁' },
        { category: 'OST_Conduit', keywords: ['emt'], basis: 'lengthM', materialCost: 18, laborCost: 22, equipmentCost: 2, wasteRate: 0.05, boqCode: '030411001001', projectName: '金属线管' }
      ],
      pricingOptions: { currency: 'CNY', indirectRate: 0.12, profitRate: 0.08, taxRate: 0.09, grossFloorAreaM2: 600 }
    });

    assert.ok(res.sheetNames.includes('材工机与调差分析'));
    assert.ok(res.htmlDashboardPath);
    assert.equal(res.costEstimate.regionModifiers.region, '上海');

    const html = await fs.readFile(res.htmlDashboardPath, 'utf8');
    assert.ok(!html.includes('<script>alert(1)</script>'), 'raw script tag must be HTML-escaped');
    assert.ok(!html.includes('<img onerror=alert(1)>'), 'raw img tag must be HTML-escaped');
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /commandfor="boq-items-table"/);
    assert.match(html, /@container \(width < 560px\)/);
    assert.match(html, /@media print/);

    const xlsxEntries = unzipEntries(await fs.readFile(res.xlsxPath));
    assert.ok(xlsxEntries.has('xl/worksheets/sheet6.xml'));
    assert.match(xlsxEntries.get('xl/worksheets/sheet5.xml'), /间接费\/管理费/);
    assert.match(xlsxEntries.get('xl/worksheets/sheet6.xml'), /<f>ROUND\(D2\*E2,2\)<\/f>/);

    // Missing regionCode fails closed
    await assert.rejects(
      exportBoqWorkbook({
        boqData: sampleBoq,
        outputDirectory: tempOut,
        regionModifiersCsvPath: regionCsvPath,
        regionCode: '999999'
      }),
      { code: 'region_modifier_not_found' }
    );
  } finally {
    await fs.rm(tempOut, { recursive: true, force: true });
  }
});

test('revit_boq_export MCP schema advertises regional modifiers and HTML dashboard options', async () => {
  const tempOut = path.join(packageRoot, 'exports', `test-boq-mcp-intel-${Date.now()}`);
  const client = new Client({ name: 'boq-intel-contract', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../revit-custom.mjs'), '--profile=full'],
      stderr: 'ignore',
      env: { REVIT_AI_CONFIG: path.join(tempOut, 'unused.json') }
    }));
    const tool = (await client.listTools()).tools.find(t => t.name === 'revit_boq_export');
    assert.equal(tool.inputSchema.properties.regionModifiersCsvPath.type, 'string');
    assert.equal(tool.inputSchema.properties.regionCode.type, 'string');
    assert.equal(tool.inputSchema.properties.exportHtmlDashboard.type, 'boolean');
  } finally {
    await client.close();
    await fs.rm(tempOut, { recursive: true, force: true });
  }
});

test('renderBoqDashboardHtml gracefully handles empty estimate with zero items', () => {
  const html = renderBoqDashboardHtml({ boqData: { documentTitle: '空模型' }, costEstimate: buildBoqCostEstimate({ summaryRows: [] }) });
  assert.match(html, /空模型/);
  assert.match(html, /当前无清单明细数据/);
});
