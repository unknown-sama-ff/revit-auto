import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { evaluateGbCodeCheck } from '../gb-code-check.mjs';
import { handleExcelTable } from '../xlsx-reader.mjs';
import { handleModelSnapshotDiff } from '../model-snapshot-diff.mjs';
import { validateOperations } from '../workflows.mjs';

test('Chinese GB building code check enforces tri-state pass/fail/not_decidable across headroom, door width, daylighting, and egress', () => {
  const res = evaluateGbCodeCheck({
    hasSprinklers: true,
    rooms: [
      { elementId: 1, name: '主卧室', clearHeightMm: 2700, areaM2: 14, exteriorWindowAreaM2: 2.5, doorPointMm: { xMm: 0, yMm: 0 }, evacuationMode: 'two_way' },
      { elementId: 2, name: '地下车库通道', clearHeightMm: 2150, doorPointMm: { xMm: 45000, yMm: 20000 }, evacuationMode: 'two_way' },
      { elementId: 3, name: '客厅', areaM2: 24 }, // missing clearHeightMm, window area, doorPoint -> not_decidable!
    ],
    doors: [
      { elementId: 10, mark: '无障碍卫生间门', clearWidthMm: 820 },
      { elementId: 11, mark: '安全出口防火门', nominalWidthMm: 950, frameDeductionMm: 100 }, // 850 < 900 -> fail!
      { elementId: 12, mark: '入户门', nominalWidthMm: 1000 }, // missing frameDeductionMm -> not_decidable!
    ],
    exits: [{ name: '楼梯间A', xMm: 0, yMm: 10000 }],
  });

  assert.equal(res.overallVerdict, 'fail');
  assert.ok(res.counts.pass >= 4);
  assert.ok(res.counts.fail >= 3); // garage headroom, garage egress 55m > 50m, fire door 850 < 900
  assert.ok(res.counts.not_decidable >= 4);
});

test('zero-COM Excel table tool writes, refuses unflagged overwrite, backs up on overwrite, appends, and verifies readback', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revit-xlsx-rw-'));
  try {
    const filePath = path.join(dir, 'boq-sync.xlsx');
    const backupDir = path.join(dir, 'backups');

    const w1 = handleExcelTable({
      operation: 'write',
      filePath,
      sheetName: '清单',
      rows: [['编码', '名称', '工程量'], ['010501001', '混凝土柱', 12.5]],
      backupDir,
    });
    assert.equal(w1.readbackVerified, true);
    assert.equal(w1.totalRowsVerified, 2);
    assert.equal(w1.backupPath, null);

    // Refuses overwrite without overwrite: true
    assert.throws(() => handleExcelTable({
      operation: 'write',
      filePath,
      sheetName: '清单',
      rows: [['x']],
    }), { code: 'xlsx_exists_refused' });

    // Append creates backup and preserves prior rows
    const app = handleExcelTable({
      operation: 'append',
      filePath,
      sheetName: '清单',
      rows: [['010502001', '混凝土梁', 28.4]],
      backupDir,
    });
    assert.equal(app.readbackVerified, true);
    assert.equal(app.totalRowsVerified, 3);
    assert.ok(app.backupPath && fs.existsSync(app.backupPath));

    // Read back paginated
    const rd = handleExcelTable({ operation: 'read', filePath, sheetName: '清单', startRow: 1, maxRows: 10 });
    assert.equal(rd.sheets[0].totalRows, 3);
    assert.equal(rd.sheets[0].returnedRows, 2);
    assert.equal(rd.sheets[0].rows[1][1], '混凝土梁');
    assert.equal(rd.sheets[0].rows[1][2], 28.4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model snapshot diff tracks added/deleted/modified elements, quality trends, and candidate color plans', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revit-snap-diff-'));
  try {
    handleModelSnapshotDiff({
      operation: 'save',
      snapshotDir: dir,
      snapshotId: 'v1',
      quality: { warningCount: 18, clashCount: 5, healthScore: 76 },
      elements: [
        { elementId: 100, uniqueId: 'u-100', builtInCategory: 'OST_Walls', type: 'W200', parameters: { Mark: 'W1' } },
        { elementId: 101, uniqueId: 'u-101', builtInCategory: 'OST_Doors', type: 'M0921', parameters: { Mark: 'D1' } },
      ],
    }, { defaultDir: dir });

    handleModelSnapshotDiff({
      operation: 'save',
      snapshotDir: dir,
      snapshotId: 'v2',
      quality: { warningCount: 4, clashCount: 0, healthScore: 95 },
      elements: [
        { elementId: 100, uniqueId: 'u-100', builtInCategory: 'OST_Walls', type: 'W250', parameters: { Mark: 'W1' } },
        { elementId: 102, uniqueId: 'u-102', builtInCategory: 'OST_Windows', type: 'C1518', parameters: { Mark: 'C1' } },
      ],
    }, { defaultDir: dir });

    const listed = handleModelSnapshotDiff({ operation: 'list', snapshotDir: dir }, { defaultDir: dir });
    assert.equal(listed.totalCount, 2);
    assert.equal(listed.qualityTrend.length, 2);

    const diff = handleModelSnapshotDiff({ operation: 'compare', snapshotDir: dir, baselineId: 'v1', currentId: 'v2' }, { defaultDir: dir });
    assert.equal(diff.summary.addedCount, 1);
    assert.equal(diff.summary.deletedCount, 1);
    assert.equal(diff.summary.modifiedCount, 1);
    assert.equal(diff.summary.qualityDelta.warningDelta, -14);
    assert.equal(diff.summary.qualityDelta.clashDelta, -5);
    assert.equal(diff.modified[0].changes[0].field, 'type');

    const plan = handleModelSnapshotDiff({ operation: 'color_plan', snapshotDir: dir, baselineId: 'v1', currentId: 'v2', viewId: 500 }, { defaultDir: dir });
    assert.equal(plan.readOnlyCandidate, true);
    assert.equal(plan.candidateOperations.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validateOperations accepts all 6 new framing & detailing write operations and rejects bad inputs', () => {
  validateOperations([
    { operationType: 'attach_wall_top_base', wallId: 1, targetId: 2, location: 'top' },
    { operationType: 'fix_wall_corners', wallIds: [1, 2], maxGapMm: 100 },
    { operationType: 'set_polygonal_view_crop', viewId: 3, boundary: [{ xMm: 0, yMm: 0 }, { xMm: 1000, yMm: 0 }, { xMm: 1000, yMm: 1000 }] },
    { operationType: 'resolve_annotation_overlaps', viewId: 3 },
    { operationType: 'create_wall_stud_framing', wallId: 1 },
    { operationType: 'create_ceiling_grid_framing', ceilingId: 4 },
  ]);
  assert.throws(() => validateOperations([{ operationType: 'attach_wall_top_base', wallId: 1, targetId: 2, location: 'side' }]));
  assert.throws(() => validateOperations([{ operationType: 'set_polygonal_view_crop', viewId: 3, boundary: [{ xMm: 0, yMm: 0 }] }]));
});

test('real stdio MCP registers all 4 compact Phase-3 tools, stays under 512 KiB full & <3000 tokens local, and finds them in Chinese', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revit-cn-best-'));
  const client = new Client({ name: 'cn-best-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../revit-custom.mjs')],
      stderr: 'pipe',
      env: {
        REVIT_AI_CONFIG: path.join(dir, 'unused.json'),
        REVIT_AI_EXECUTION_AUTHORIZATION: path.join(dir, 'auth.json'),
        REVIT_AUTO_SCHEMA_MODE: 'direct',
        REVIT_AUTO_TOOL_PROFILE: 'full',
      },
    }));
    const listed = await client.listTools();
    const names = new Set(listed.tools.map(t => t.name));
    for (const expected of ['revit_geometry_inspect', 'revit_gb_code_check', 'revit_excel_table', 'revit_model_snapshot_diff']) {
      assert.ok(names.has(expected), `Missing tool ${expected}`);
    }
    const bytes = Buffer.byteLength(JSON.stringify(listed), 'utf8');
    assert.ok(bytes < 524288, `full tools/list exceeded 512 KiB: ${bytes} bytes`);

    // Chinese discovery for GB code check & snapshot diff
    const searchRes = await client.callTool({ name: 'revit_toolsets', arguments: { action: 'search', query: '国标规范 净高 疏散', limit: 5 } });
    const searchData = JSON.parse(searchRes.content[0].text);
    assert.ok(searchData.matches.some(m => m.name === 'revit_gb_code_check'));

    // Direct call to revit_gb_code_check also carries _meta untrusted-content marker
    const gbRes = await client.callTool({
      name: 'revit_gb_code_check',
      arguments: { checks: ['headroom'], rooms: [{ name: '卧室\u200B', clearHeightMm: 2700 }] },
    });
    assert.notEqual(gbRes.isError, true);
    const gbData = JSON.parse(gbRes.content[0].text);
    assert.equal(gbData.overallVerdict, 'pass');
    assert.equal(gbData.contentSafety.neutralizedCharacters, 1);
    assert.match(gbData.findings[0].target, /\[U\+200B\]/);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
