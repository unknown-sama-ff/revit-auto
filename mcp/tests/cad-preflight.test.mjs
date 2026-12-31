import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { evaluateCadCompleteness, evaluateSkillsReadiness, runCadPreflight } from '../cad-preflight.mjs';
import { getWorkflow } from '../workflow-registry.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const psScript = path.join(repoRoot, 'tools', 'inspect-cad-preflight.ps1');
const lspScript = path.join(repoRoot, 'tools', 'cad-preflight-readonly.lsp');
const quote = value => `'${value.replaceAll("'", "''")}'`;

function completeFixture() {
  return {
    schemaVersion: 1,
    status: 'cad-preflight-readonly',
    readOnlyRequested: true,
    saveRequested: false,
    dbmodBefore: 0,
    dbmodAfter: 0,
    insunits: 4,
    lunits: 2,
    measurement: 1,
    extMin: [0, 0, 0],
    extMax: [18000, 12000, 0],
    layouts: ['Model', 'Layout1'],
    layers: [
      { name: 'AXIS', flags: 0, color: 1, frozen: false, locked: false, off: false },
      { name: 'PIPE-CW', flags: 0, color: 4, frozen: false, locked: false, off: false },
      { name: 'DIM', flags: 0, color: 2, frozen: false, locked: false, off: false },
      { name: 'TEXT', flags: 0, color: 7, frozen: false, locked: false, off: false }
    ],
    layerCount: 4,
    layersTruncated: false,
    modelSpaceEntityCount: 55,
    paperSpaceEntityCount: 0,
    proxyEntityCount: 0,
    geometrySummary: { line: 30, polyline: 10, circle: 2, arc: 0, text: 6, dimension: 4, insert: 3, proxy: 0, other: 0 },
    countsByType: { LINE: 30, LWPOLYLINE: 10, CIRCLE: 2, TEXT: 4, MTEXT: 2, DIMENSION: 4, INSERT: 3 },
    countsByLayer: { AXIS: 8, 'PIPE-CW': 32, DIM: 4, TEXT: 11 },
    paperSpaceCountsByType: {},
    textsTruncated: false,
    texts: [
      { handle: '10', type: 'MTEXT', layer: 'TEXT', text: '水泵房平面图 比例 1:50 单位: mm' },
      { handle: '11', type: 'TEXT', layer: 'TEXT', text: '1-1 剖面图 地面标高 ±0.000 管中心标高 +1.200m' },
      { handle: '12', type: 'TEXT', layer: 'TEXT', text: '冷却水供水管 DN100 离心水泵 Q=50m3/h' },
      { handle: '13', type: 'TEXT', layer: 'AXIS', text: '1~4轴 A~C轴 轴网定位' }
    ],
    dimensionsTruncated: false,
    dimensions: [
      { handle: '20', layer: 'DIM', textOverride: '', measurement: 6000, dimStyle: 'ISO-25', dimType: 32 },
      { handle: '21', layer: 'DIM', textOverride: '', measurement: 4500, dimStyle: 'ISO-25', dimType: 32 }
    ],
    blocksTruncated: false,
    blocks: [
      { handle: '30', layer: 'PIPE-CW', blockName: 'PUMP_VERTICAL', point: [2000, 3000, 0], scale: [1, 1, 1], rotation: 0, attributes: [{ tag: 'MODEL', value: 'ISG80-160' }] }
    ],
    paperSpaceTextsTruncated: false,
    paperSpaceTexts: []
  };
}

test('CAD preflight LISP and PowerShell scripts enforce read-only safety and balanced syntax', async () => {
  const [psSource, lspSource] = await Promise.all([
    fs.readFile(psScript, 'utf8'),
    fs.readFile(lspScript, 'utf8')
  ]);
  assert.match(psSource, /\/readonly/);
  assert.match(psSource, /\/isolate/);
  assert.match(psSource, /FileAttributes\]::ReadOnly/);
  assert.match(psSource, /SHA256\]::Create/);
  assert.doesNotMatch(psSource, /Stop-Process|taskkill|New-Object\s+-ComObject|Documents\.Open|\.Save(?:As)?\(/i);
  assert.doesNotMatch(lspSource, /\((?:setvar|entmod|entdel|entmake|vl-load-com|vlax-get-acad-object|command)\b/i);
  assert.match(psSource, /Assert-PreflightScriptSyntax/);
  assert.match(psSource, /CAD_PREFLIGHT_GEOMETRY_OUTPUT/);
  assert.match(lspSource, /CAD_PREFLIGHT_GEOMETRY_OUTPUT/);

  const rawLines = lspSource.split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx++) {
    assert.ok(
      rawLines[idx].length <= 240,
      `Line ${idx + 1} in cad-preflight-readonly.lsp is ${rawLines[idx].length} chars (>240); wrap lines to avoid .scr buffer truncation`
    );
  }

  const stripped = rawLines.filter(line => !line.trimStart().startsWith(';')).join('\n');
  let depth = 0;
  let inString = false;
  let escape = false;
  for (const ch of stripped) {
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      assert.ok(depth >= 0, 'Unbalanced closing paren in cad-preflight-readonly.lsp');
    }
  }
  assert.equal(inString, false);
  assert.equal(depth, 0);
});

test('PowerShell 5.1 parser accepts inspect-cad-preflight.ps1 and CheckOnly runs without spawning CAD', { skip: process.platform !== 'win32' }, async () => {
  const parseRes = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile(${quote(psScript)},[ref]$t,[ref]$e);if($e.Count){$e|Out-String|Write-Error;exit 1}`
  ], { encoding: 'utf8', timeout: 20000 });
  assert.equal(parseRes.status, 0, parseRes.stderr || parseRes.error?.message);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-preflight-check-'));
  try {
    const input = path.join(dir, 'sample.dwg');
    const fakeConsole = path.join(dir, 'accoreconsole.exe');
    const outDir = path.join(dir, 'must-not-exist');
    await fs.writeFile(input, 'AC1021fixture');
    await fs.writeFile(fakeConsole, 'mock-console');
    const cmd = `function Get-AuthenticodeSignature {param($LiteralPath) [pscustomobject]@{Status='Valid';SignerCertificate=[pscustomobject]@{Subject='CN=Autodesk mock'}}}; & ${quote(psScript)} -SourcePath ${quote(input)} -ConsolePath ${quote(fakeConsole)} -OutputDirectory ${quote(outDir)} -CheckOnly`;
    const checkRes = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: 20000 });
    assert.equal(checkRes.status, 0, checkRes.stderr);
    const parsed = JSON.parse(checkRes.stdout.replace(/^\uFEFF/, ''));
    assert.equal(parsed.status, 'inputs-checked');
    assert.equal(parsed.processStarted, false);
    await assert.rejects(fs.access(outDir));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('evaluateCadCompleteness marks a complete drawing complete with Yes-to-start gate', () => {
  const report = evaluateCadCompleteness(completeFixture(), {
    modelingGoal: 'pump_room',
    availableSkills: ['revit-cad-auto-modeling', 'dwg-field-review']
  });
  assert.equal(report.verdict, 'complete');
  assert.equal(report.missingOrAmbiguousItems.length, 0);
  assert.equal(report.readOnly, true);
  assert.equal(report.planCreated, false);
  assert.equal(report.skillsCheck.requiresSkillInstallConfirmation, false);
  assert.equal(report.userConfirmationGate.required, true);
  assert.equal(report.userConfirmationGate.canStartModelingNow, false);
  assert.equal(report.userConfirmationGate.bypassedByProjectAuthorization, false);
  assert.equal(report.userConfirmationGate.choices[0].id, 'confirm_start_modeling');
});

test('evaluateCadCompleteness flags proxy entities, missing elevations/grids, and unitless drawings as incomplete', () => {
  const incomplete = completeFixture();
  incomplete.insunits = 0;
  incomplete.proxyEntityCount = 14;
  incomplete.geometrySummary.proxy = 14;
  incomplete.layers = [{ name: '0', flags: 0, color: 7, frozen: false, locked: false, off: false }];
  incomplete.countsByLayer = { '0': 20 };
  incomplete.texts = [{ handle: '1', type: 'TEXT', layer: '0', text: '仅平面草图' }];
  incomplete.dimensions = [];
  incomplete.geometrySummary.dimension = 0;

  const report = evaluateCadCompleteness(incomplete, { modelingGoal: 'pump_room' });
  assert.equal(report.verdict, 'incomplete');
  assert.ok(report.missingOrAmbiguousItems.some(msg => /ACAD_PROXY_ENTITY/.test(msg)));
  assert.ok(report.missingOrAmbiguousItems.some(msg => /标高/.test(msg)));
  assert.ok(report.missingOrAmbiguousItems.some(msg => /轴网/.test(msg)));
  assert.ok(report.missingOrAmbiguousItems.some(msg => /INSUNITS=0/.test(msg)));
  assert.ok(report.missingOrAmbiguousItems.some(msg => /尺寸标注/.test(msg)));
  assert.deepEqual(
    report.userConfirmationGate.choices.map(c => c.id),
    ['proceed_incomplete_modeling', 'supplement_drawings']
  );
});

test('evaluateSkillsReadiness requires user confirmation when required skills are missing', () => {
  const missing = evaluateSkillsReadiness({
    availableSkills: ['libredwg'],
    requiredSkills: ['revit-cad-auto-modeling', 'dwg-field-review']
  });
  assert.equal(missing.requiresSkillInstallConfirmation, true);
  assert.deepEqual(missing.missingSkills, ['revit-cad-auto-modeling', 'dwg-field-review']);
});

test('workflow registry exposes imports.cad_preflight as read-only', () => {
  const wf = getWorkflow('imports.cad_preflight');
  assert.ok(wf);
  assert.equal(wf.enabled, true);
  assert.equal(wf.destructiveLevel, 'read-only');
});

test('revit-custom MCP exposes revit_cad_preflight tool and cad-preflight-guide resource offline', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, 'mcp', 'revit-custom.mjs'), '--profile=full'],
    cwd: repoRoot,
    stderr: 'pipe'
  });
  const client = new Client({ name: 'cad-preflight-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const tool = listed.tools.find(item => item.name === 'revit_cad_preflight');
    assert.ok(tool, 'revit_cad_preflight must be registered in revit-custom MCP');
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.destructiveHint, false);

    const guideRes = await client.readResource({ uri: 'revit-custom://cad-preflight-guide' });
    const guide = JSON.parse(guideRes.contents[0].text);
    assert.equal(guide.apiIntegrationDeferred, true);
    assert.equal(guide.mandatoryPreModelingGate.length, 4);
    assert.equal(guide.mandatoryPreDeliveryAuditGate.length, 5);
    assert.deepEqual(
      guide.mandatoryPreDeliveryAuditGate.map(item => item.id),
      [
        'xy_plan_geometry_and_topology',
        'z_axis_elevation_and_construction',
        'material_family_consistency',
        'native_audit_clash_and_visual_proof',
        'completeness_schedules_and_hygiene'
      ]
    );

    const callRes = await client.callTool({
      name: 'revit_cad_preflight',
      arguments: { preflightData: completeFixture(), modelingGoal: 'pump_room', availableSkills: ['revit-cad-auto-modeling'] }
    });
    assert.equal(callRes.isError, undefined);
    const payload = JSON.parse(callRes.content[0].text);
    assert.equal(payload.verdict, 'complete');
    assert.equal(payload.userConfirmationGate.canStartModelingNow, false);
  } finally {
    await client.close();
  }
});

test('runCadPreflight rejects conflicting or missing sources', async () => {
  await assert.rejects(() => runCadPreflight({}), /Provide either filePath/);
  await assert.rejects(() => runCadPreflight({ filePath: 'a.json', preflightData: {} }), /not both/);
});

test('Assert-PreflightScriptSyntax rejects oversized LISP lines and unbalanced expressions before starting CAD', { skip: process.platform !== 'win32' }, () => {
  const cmd = [
    `$ErrorActionPreference='Stop'`,
    `$tokens=$null;$errors=$null`,
    `$ast=[System.Management.Automation.Language.Parser]::ParseFile(${quote(psScript)},[ref]$tokens,[ref]$errors)`,
    `if($errors.Count){throw ($errors|Out-String)}`,
    `$ast.FindAll({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst]},$true)|ForEach-Object{Invoke-Expression $_.Extent.Text}`,
    `$long='(defun x () \"' + ('a'*520) + '\")'`,
    `$rejectedLong=$false; try { [void](Assert-PreflightScriptSyntax $long) } catch { if ($_.Exception.Message -match 'exceeds 500 characters') { $rejectedLong=$true } }`,
    `if (-not $rejectedLong) { throw 'Oversized LISP line was not rejected' }`,
    `$unbalanced='(defun x () (princ \"hi\")'`,
    `$rejectedUnbalanced=$false; try { [void](Assert-PreflightScriptSyntax $unbalanced) } catch { if ($_.Exception.Message -match 'unbalanced') { $rejectedUnbalanced=$true } }`,
    `if (-not $rejectedUnbalanced) { throw 'Unbalanced LISP was not rejected' }`,
    `Write-Output 'ok'`
  ].join(';');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8', timeout: 20000 });
  assert.equal(res.status, 0, res.stderr || res.error?.message);
  assert.equal(res.stdout.trim(), 'ok');
});

test('runCadPreflight serializes concurrent DWG preflight runs and returns geometryJsonlPath', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-preflight-queue-'));
  try {
    const dwgA = path.join(dir, 'a.dwg');
    const dwgB = path.join(dir, 'b.dwg');
    const fakeConsole = path.join(dir, 'accoreconsole.exe');
    await fs.writeFile(dwgA, 'AC1021-a');
    await fs.writeFile(dwgB, 'AC1021-b');
    await fs.writeFile(fakeConsole, 'mock');

    let active = 0;
    let maxConcurrent = 0;
    const order = [];

    const mockRunner = async ({ sourcePath }) => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      order.push(`start:${path.basename(sourcePath)}`);
      await new Promise(r => setTimeout(r, 25));
      const runDir = path.join(dir, `run-${path.basename(sourcePath, '.dwg')}`);
      await fs.mkdir(runDir, { recursive: true });
      const preflightPath = path.join(runDir, 'preflight.json');
      const geometryPath = path.join(runDir, 'geometry.jsonl');
      const manifestPath = path.join(runDir, 'manifest.json');
      const fixture = { ...completeFixture(), geometryJsonlCount: 42 };
      await fs.writeFile(preflightPath, JSON.stringify(fixture), 'utf8');
      await fs.writeFile(geometryPath, '{"t":"LINE","h":"10","l":"AXIS","p1":[0,0],"p2":[1000,0]}\n', 'utf8');
      await fs.writeFile(manifestPath, JSON.stringify({
        schemaVersion: 1,
        status: 'cad-preflight-complete-review-logs',
        preflightPath,
        geometryPath,
        sourceSha256Before: 'AA',
        sourceSha256After: 'AA',
        copySha256After: 'AA',
        dwgSignature: 'AC1021',
        artifacts: { 'geometry.jsonl': { bytes: 58, sha256: 'BB' } }
      }), 'utf8');
      order.push(`end:${path.basename(sourcePath)}`);
      active--;
      return { manifestPath, stdout: manifestPath, stderr: '' };
    };

    const [resA, resB] = await Promise.all([
      runCadPreflight({ filePath: dwgA, consolePath: fakeConsole, outputDirectory: dir, modelingGoal: 'pump_room' }, undefined, { runPreflightScript: mockRunner }),
      runCadPreflight({ filePath: dwgB, consolePath: fakeConsole, outputDirectory: dir, modelingGoal: 'pump_room' }, undefined, { runPreflightScript: mockRunner })
    ]);

    assert.equal(maxConcurrent, 1, 'Concurrent DWG preflight runs must be serialized');
    assert.deepEqual(order, ['start:a.dwg', 'end:a.dwg', 'start:b.dwg', 'end:b.dwg']);
    assert.ok(resA.sourceEvidence.geometryJsonlPath.endsWith('geometry.jsonl'));
    assert.equal(resA.sourceEvidence.geometryJsonlBytes, 58);
    assert.equal(resA.drawingStats.geometryJsonlCount, 42);
    assert.ok(resB.sourceEvidence.geometryJsonlPath.endsWith('geometry.jsonl'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('evaluateCadCompleteness detects INSUNITS vs MEASUREMENT unit conflict and dimension text override mismatches', () => {
  const fixture = completeFixture();
  fixture.insunits = 4; // Millimeters (metric)
  fixture.measurement = 0; // Imperial conflict
  fixture.dimensions = [
    { handle: '20', layer: 'DIM', textOverride: '', measurement: 6000, dimStyle: 'ISO-25', dimType: 32 },
    { handle: '21', layer: 'DIM', textOverride: '<>mm', measurement: 4500, dimStyle: 'ISO-25', dimType: 32 },
    { handle: '22', layer: 'DIM', textOverride: '3.6m', measurement: 3600, dimStyle: 'ISO-25', dimType: 32 },
    { handle: '23', layer: 'DIM', textOverride: '4200', measurement: 3800, dimStyle: 'ISO-25', dimType: 32 },
    { handle: '24', layer: 'DIM', textOverride: '{\\A1;Ø250}', measurement: 200, dimStyle: 'ISO-25', dimType: 32 }
  ];

  const report = evaluateCadCompleteness(fixture, { modelingGoal: 'architecture' });
  assert.equal(report.checks.unitsAndScale.measurementConflict, true);
  assert.equal(report.checks.unitsAndScale.status, 'warning');
  assert.ok(report.warnings.some(msg => /INSUNITS=4.*MEASUREMENT=0/.test(msg)));

  assert.equal(report.checks.dimensionConsistency.status, 'warning');
  assert.equal(report.checks.dimensionConsistency.checkedCount, 5);
  assert.equal(report.checks.dimensionConsistency.overrideCount, 3);
  assert.equal(report.checks.dimensionConsistency.mismatchCount, 2);
  assert.deepEqual(
    report.checks.dimensionConsistency.mismatches.map(m => m.handle),
    ['23', '24']
  );
  assert.ok(report.warnings.some(msg => /手动改字且与几何实测值不一致/.test(msg)));
});

test('Large sidecars rotate UTF-8 writers only between complete model entities', async () => {
  const src = await fs.readFile(lspScript, 'utf8');
  assert.equal(src.match(/\(open geomOut "w" "utf8"\)/g)?.length, 1);
  assert.match(src, /\(while \(< n winEnd\)\s+\(if \(and gf \(>= \(- geomCount chunkStart\) 2048\)\)\s+\(progn\s+\(close gf\)\s+\(setq gf \(open geomOut "a" "utf8"\) chunkStart geomCount\)\s+\(cp-need gf/);
  assert.doesNotMatch(src, /geomCount 80000/);
  assert.match(src, /\(while be\s+\(cp-need \(< geomCount 150000\) "geometry-row-limit-use-model-windows"\)/);
  assert.match(src, /\(cp-need \(< depth 12\) "block-depth-limit"\)/);
});
test('Unsolved native outlines keep ordered numeric groups outside solved primitives', async () => {
  const src = await fs.readFile(lspScript, 'utf8');
  assert.match(src, /"HATCH" "ELLIPSE" "SPLINE" "WIPEOUT"[\s\S]*?\(cp-write-raw gf qh qLayer typ d\)\s+\(setq geomCount \(1\+ geomCount\)\)/);
  assert.match(src, /DXF_RAW.*qh.*qLayer[\s\S]*?numericGroups[\s\S]*?\(foreach pair d/);
});
test('Nested CAD annotations retain child provenance and label local dimensions', async () => {
  const source = await fs.readFile(lspScript, 'utf8');
  const begin = source.indexOf('(defun cp-expand-block');
  assert.ok(begin >= 0);
  const block = source.slice(begin, begin + 10000);
  assert.match(block, /\(= btyp "TEXT"\)/);
  assert.match(block, /\(= btyp "MTEXT"\)/);
  assert.match(block, /\(= btyp "ATTRIB"\)/);
  assert.match(block, /cp-quote \(cp-dxf 2 bd\)/);
  assert.match(block, /\(= btyp "DIMENSION"\)/);
  assert.match(block, /childHandle/);
  assert.match(block, /measurementSpace.*block_local/);
  assert.match(block, /cp-xform \(cp-dxf 13 bd\)/);
});
test('CAD preflight preserves World-XY filled symbols in polygon order and does not classify them', async () => {
  const source = await fs.readFile(lspScript, 'utf8');
  const helper = source.slice(source.indexOf('(defun cp-write-solid2'), source.indexOf('(defun cp-expand-block'));
  assert.match(helper, /foreach code '\(10 11 13 12\)/);
  assert.match(helper, /equal normal '\(0\.0 0\.0 1\.0\)/);
  assert.match(source, /\(= btyp "SOLID"\)/);
  assert.match(source, /\(= typ "SOLID"\)/);
});

test('coordinate guard uses farthest XYZ corner in metres, not the diagonal span or paper space', () => {
  const report = (insunits, extMin, extMax, options) =>
    evaluateCadCompleteness({...completeFixture(), insunits, extMin, extMax}, options);
  const normal=report(4, [-6000000, 0], [0,8000000]);
  assert.equal(normal.coordinateSafety.maxDistanceFromOriginM,10000);
  assert.equal(normal.coordinateSafety.status,'ok');
  assert.equal(normal.coordinateSafety.suggestedOriginShiftMm,null);
  const warning=report(6, [-12000, 0, 0], [-10000,9000,0]);
  assert.equal(warning.coordinateSafety.status,'warning');
  assert.equal(warning.coordinateSafety.maxDistanceFromOriginM,15000);
  assert.equal(warning.coordinateSafety.maxAbsoluteCoordinateM,12000);
  assert.deepEqual(warning.coordinateSafety.boundingBoxMm,{min:[-12000000,0,0],max:[-10000000,9000000,0]});
  assert.deepEqual(warning.coordinateSafety.suggestedOriginShiftMm,{xMm:-11000000,yMm:4500000});
  assert.equal(warning.verdict,'complete');
  const blocked=report(6,[24000,24000],[24001,24001]);
  assert.equal(blocked.coordinateSafety.status,'exceeds_revit_limit');
  assert.equal(blocked.verdict,'incomplete');
  assert.equal(blocked.userConfirmationGate.blockedBy,'coordinateSafety');
  assert.ok(blocked.missingOrAmbiguousItems.some(s=>s.includes('平移')));
  assert.ok(blocked.coordinateSafety.maxDistanceAfterShiftM < 1);
  const vertical=report(4,[0,0,0],[1000,0,33000000]);
  assert.ok(vertical.coordinateSafety.maxDistanceAfterShiftM>32000);
  assert.ok(vertical.warnings.some(s=>s.includes('分区或复核高程')));
  for (const invalid of [report(0,[0,0],[1,1]), report(6,[2,2],[1,1]),report(6,[0,0],[NaN,0])]) {
    assert.equal(invalid.coordinateSafety.status,'warning');
    assert.equal(invalid.coordinateSafety.maxDistanceFromOriginM,null);
  }
});

test('assembly drawing units are reviewed separately from diameter units; guard options reach MCP', async () => {
  const preflightData={...completeFixture(), extMin:[60000, 40000], extMax:[60200, 40025],
    texts:[{text:'图示管径为毫米，其余均以米计。'}]};
  const normal=await runCadPreflight({preflightData});
  assert.equal(normal.coordinateSafety.unitsConflict,true);
  assert.equal(normal.userConfirmationGate.blockedBy,'coordinateSafety');
  const checked=await runCadPreflight({preflightData,coordinateUnits:'m'});
  assert.equal(checked.coordinateSafety.status,'exceeds_revit_limit');
  assert.equal(checked.coordinateSafety.mmPerUnit,1000);
  const custom=await runCadPreflight({preflightData,coordinateUnits:'mm',coordinateWarningM:25,coordinateLimitM:70});
  assert.equal(custom.coordinateSafety.status,'exceeds_revit_limit');
  assert.throws(()=>evaluateCadCompleteness(preflightData,{coordinateLimitM:5}),/coordinateWarningM/);
  assert.throws(()=>evaluateCadCompleteness(preflightData,{coordinateUnits:'cm'}),/coordinateUnits/);
});

test('inline model geometry fallback excludes paper space and includes circle radius',()=>{
  const r=evaluateCadCompleteness({insunits:6,entities:[
    {t:'CIRCLE',p:[12000,0],r:4}, {type:'LINE',start:[12,2],end:[13,4]},
    {t:'LINE',space:'paper',p1:[50000,0],p2:[60000,0]}]});
  assert.deepEqual(r.coordinateSafety.boundingBoxMm,{min:[12000,-4000],max:[12004000,4000]});
  assert.equal(r.coordinateSafety.status,'warning');
});

const clusterFixture = entities => ({
  ...completeFixture(), insunits: 6, extMin: [0, 0, -2], extMax: [1000000, 6800000, 3], entities
});
const compactCore = (x = 500000, y = 3400000, n = 10) => Array.from({ length: n }, (_, i) => ({
  type: 'LINE', handle: 'A' + i, layer: 'CORE', start: [x + 40*i,y + 30*i], end: [x + 40*i + 20,y + 30*i + 10]
}));

test('dominant CAD core isolates remote and origin records but does not unblock the original', () => {
  const entities = [
    ...compactCore(),
    { t: 'CIRCLE', h: 'F0', l: 'REFERENCE', p: [0,0], r: 1 },
    { t: 'LINE', h: 'F1', p1: [1000000,6800000], p2: [1000001,6800001] },
    { t: 'LINE', h: 'F1', fb: 'BLOCK', p1: [1000000,6800000], p2: [1000002,6800002] },
    { t: 'POINT', h: 'PP', space: 'paper', p: [0,0] },
    { t: 'POINT', h: 'P2', layout: 'Sheet 1', p: [0,0] }
  ];
  const report = evaluateCadCompleteness(clusterFixture(entities));
  const c = report.coordinateSafety.clusterAnalysis;
  assert.equal(c.status, 'dominant-core');
  assert.equal(c.coreFitsRevitLimit, true);
  assert.equal(c.totalSampledEntities,12);
  assert.equal(c.coreEntityCount,10);
  assert.equal(c.outlierEntityCount,2);
  assert.equal(c.outlierRatio,2/12);
  assert.deepEqual(c.coreBoundingBoxMm,{ min:[500000000,3400000000,-2000], max:[500380000,3400280000,3000] });
  assert.deepEqual(c.coreSuggestedOriginShiftMm, { xMm:500190000,yMm:3400140000 });
  assert.equal(c.coreMaxDistanceAfterShiftM,Math.hypot(190,140,3));
  assert.deepEqual(c.outlierSampleHandles.map(e=>e.handle), ['F0','F1']);
  assert.equal(c.outlierSampleHandles[0].layer, 'REFERENCE');
  assert.equal(report.coordinateSafety.status,'exceeds_revit_limit');
  assert.equal(report.userConfirmationGate.blockedBy,'coordinateSafety');
  assert.equal(report.userConfirmationGate.canStartModelingNow,false);
  assert.deepEqual(report.userConfirmationGate.choices.map(x=>x.id), ['review_coordinates']);
  assert.ok(report.warnings.some(w=>w.includes('2 个远端候选图元')));
});

test('comparable remote zones require partition, even if one passes the minimum core share', () => {
  for (const n of [10,6]) {
    const second = compactCore(850000, 6100000, n).map((e,i)=>({ ...e, handle:'B'+i }));
    const c = evaluateCadCompleteness(clusterFixture([...compactCore(),...second])).coordinateSafety.clusterAnalysis;
    assert.equal(c.status,'manual-partition');
    assert.equal(c.coreFitsRevitLimit,false);
    assert.equal(c.coreSuggestedOriginShiftMm,null);
    assert.equal(c.outlierEntityCount,0);
    assert.deepEqual(c.outlierSampleHandles,[]);
  }
});

test('compact large-origin drawing and unavailable geometry do not trigger clustering', () => {
  const compact = evaluateCadCompleteness({
    ...clusterFixture(compactCore()), extMin:[500000,3400000], extMax:[500380,3400280]
  });
  assert.equal(compact.coordinateSafety.status,'exceeds_revit_limit');
  assert.ok(compact.coordinateSafety.maxDistanceAfterShiftM < 1000);
  assert.equal(compact.coordinateSafety.clusterAnalysis,null);
  assert.equal(evaluateCadCompleteness(clusterFixture(undefined)).coordinateSafety.clusterAnalysis,null);
});

test('long entities touching the core are not reported as disposable outliers', () => {
  const c = evaluateCadCompleteness(clusterFixture([
    ...compactCore(),
    {type:'LINE',handle:'LONG',start:[500000,3400000],end:[900000,3400000]}
  ])).coordinateSafety.clusterAnalysis;
  assert.equal(c.status,'crossing-geometry-review');
  assert.equal(c.coreFitsRevitLimit,false);
  assert.deepEqual(c.outlierSampleHandles,[]);
});

test('core diagnostics preserve an excessive vertical envelope when CAD geometry only has XY', () => {
  const report = evaluateCadCompleteness({ ...clusterFixture(compactCore()), extMax:[1000000,6800000,40000] });
  assert.equal(report.coordinateSafety.clusterAnalysis.status,'core-over-limit');
  assert.equal(report.coordinateSafety.clusterAnalysis.coreFitsRevitLimit,false);
  assert.ok(report.coordinateSafety.clusterAnalysis.coreMaxDistanceAfterShiftM > 40000);
});

test('preflight reads geometry sidecar for cluster advice without MEP review, malformed data stays unverified', async () => {
  const dir = await fs.mkdtemp(path.join(repoRoot,'cad-cluster-test-'));
  try {
    const filePath = path.join(dir,'preflight.json');
    const sidecar = path.join(dir,'geometry.jsonl');
    await fs.writeFile(filePath,JSON.stringify(clusterFixture(undefined)));
    const lines = [...compactCore(), { t:'POINT',h:'F0',p:[0,0] }].map(e=>JSON.stringify(e)).join('\n');
    await fs.writeFile(sidecar, lines+'\n');
    const valid = await runCadPreflight({ filePath });
    assert.equal(valid.gbMepReview,undefined);
    assert.equal(valid.coordinateSafety.clusterAnalysis.coreFitsRevitLimit,true);
    assert.equal(valid.coordinateSafety.clusterAnalysis.outlierEntityCount,1);
    assert.equal(valid.userConfirmationGate.blockedBy,'coordinateSafety');
    await fs.writeFile(sidecar,lines+'\n{broken');
    const invalid = await runCadPreflight({ filePath });
    assert.equal(invalid.coordinateSafety.clusterAnalysis.status,'incomplete-geometry');
    assert.equal(invalid.coordinateSafety.clusterAnalysis.coreFitsRevitLimit,false);
    assert.equal(invalid.userConfirmationGate.blockedBy,'coordinateSafety');
  } finally {
    await fs.rm(dir,{ recursive:true, force:true });
  }
});

test('single-process streamed sharding rotates safely before heavy INSERTs and accepts canonical sharded manifests without multi-process fallback', async () => {
  const lsp = await fs.readFile(lspScript, 'utf8');
  assert.match(lsp, /CAD_PREFLIGHT_STREAM_PARTS_DIR/);
  assert.match(lsp, /\(= typ "INSERT"\)\s*\(>= geomCount 10000\)/);
  assert.match(lsp, /\(< partIdx 110\)/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revit-cad-stream-shard-'));
  try {
    const fakeDwg = path.join(dir, 'large.dwg');
    const fakeConsole = path.join(dir, 'accoreconsole.exe');
    const runDir = path.join(dir, 'cad-preflight-streamed');
    const outDir = path.join(dir, 'out');
    await fs.writeFile(fakeDwg, 'AC1032-fake-dwg');
    await fs.writeFile(fakeConsole, 'MZ-mock');
    await fs.mkdir(runDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });

    const preflightPath = path.join(runDir, 'preflight.json');
    const manifestPath = path.join(runDir, 'manifest.json');
    const pf = { ...completeFixture(), sharded: true, partCount: 2, geometryJsonlCount: 55 };
    const manifest = {
      schemaVersion: 1,
      status: 'cad-preflight-sharded-complete-review-logs',
      sharded: true,
      singleProcessStreamed: true,
      partCount: 2,
      selectedTotal: 55,
      totalGeometryRows: 55,
      consoleExitCode: 0,
      preflightPath,
      source: fakeDwg,
      sourceSha256Before: 'a'.repeat(64),
      sourceSha256After: 'a'.repeat(64),
      copySha256After: 'a'.repeat(64),
      executableSha256: 'b'.repeat(64),
      lispSha256: 'c'.repeat(64),
      geometryPartsDigest: 'd'.repeat(64),
      artifacts: { 'preflight.json': { bytes: 1, sha256: 'e'.repeat(64) } },
    };
    await fs.writeFile(preflightPath, JSON.stringify(pf));
    await fs.writeFile(manifestPath, JSON.stringify(manifest));

    let calls = 0;
    const res = await runCadPreflight(
      { filePath: fakeDwg, consolePath: fakeConsole, outputDirectory: outDir },
      undefined,
      {
        runPreflightScript: async () => {
          calls++;
          return { manifestPath, stdout: manifestPath, stderr: '' };
        },
      },
    );
    assert.equal(calls, 1, 'streamed single-process sharding must not invoke multi-process window retries');
    assert.equal(res.sourceEvidence.sharded, true);
    assert.equal(res.sourceEvidence.singleProcessStreamed, true);
    assert.equal(res.sourceEvidence.manifestPath, manifestPath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
