import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createAssumption, attachAssumptions } from '../assumptions.mjs';
import { normalizeFailureShape, computeCallFingerprint, createRepairMemoryStore, createPartialWriteGate } from '../repair-memory.mjs';
import { handleTemplateKit, TEMPLATE_KIT_SCHEMA } from '../template-kit.mjs';
import { parseEnterprisePolicy, evaluateEnterprisePolicy, ENTERPRISE_POLICY_SCHEMA } from '../enterprise-policy.mjs';
import { buildImpactPreviewPayload, narrowPlanOperations, renderImpactPreviewHtml, IMPACT_PREVIEW_URI, IMPACT_PREVIEW_MIME_TYPE } from '../impact-preview-app.mjs';
import { detectStaleServerVersion, installParentLifetimeGuard } from '../parent-lifetime.mjs';
import { deliveryReadiness } from '../delivery-readiness.mjs';
import { validateOperations } from '../workflows.mjs';

test('assumptions helper omits empty list and attaches structured ASSUMPTION entries when present', () => {
  const plain = attachAssumptions({ ok: true }, []);
  assert.equal(Object.hasOwn(plain, 'hasAssumptions'), false);
  assert.equal(Object.hasOwn(plain, 'assumptions'), false);

  const withAssump = attachAssumptions({ ok: true }, [
    createAssumption({ what: 'detach defaulted to true', why: 'Workshared file', override: 'detach' })
  ]);
  assert.equal(withAssump.hasAssumptions, true);
  assert.equal(withAssump.assumptions.length, 1);
  assert.equal(withAssump.assumptions[0].flag, 'ASSUMPTION');
});

test('repair memory redacts paths, validates remedies on second confirmation, quarantines matching fingerprints, and partial write gate blocks until re-read', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-repair-mem-'));
  try {
    const store = createRepairMemoryStore(path.join(dir, 'repair-memory.json'));
    const sampleWinPath = ['C:', 'Users', 'secret', 'model.rvt'].join('\\');
  const shape = normalizeFailureShape('revit_plan_create', 'wall_fail', `Failed on ${sampleWinPath} element 12345678`);
    assert.equal(shape.normalizedMessage.includes('secret'), false);
    assert.equal(shape.normalizedMessage.includes('<path>'), true);

    const fp = computeCallFingerprint('revit_plan_create', { operations: [{ operationType: 'delete_element', elementId: 999 }] });
    const fpSameShape = computeCallFingerprint('revit_plan_create', { operations: [{ operationType: 'delete_element', elementId: 123 }] });
    assert.equal(fp, fpSameShape, 'Fingerprint must depend on call shape, never raw element values.');

    const obs = store.handle({
      operation: 'observe',
      toolName: 'revit_plan_create',
      errorCode: 'wall_fail',
      message: `Failed on ${sampleWinPath} element 12345678`,
      callFingerprint: fp
    });
    assert.equal(obs.entry.occurrences, 1);

    const r1 = store.handle({ operation: 'remedy', shapeKey: obs.entry.shapeKey, remedy: 'Pass releaseEndJoins:true', author: 'bim-lead' });
    assert.equal(r1.remedy.validated, false);
    const r2 = store.handle({ operation: 'remedy', shapeKey: obs.entry.shapeKey, remedy: 'Pass releaseEndJoins:true', author: 'bim-lead' });
    assert.equal(r2.remedy.validated, true);

    store.handle({ operation: 'quarantine', shapeKey: obs.entry.shapeKey, reason: 'Known Revit crash', author: 'bim-lead' });
    const blocked = store.checkQuarantine('revit_plan_create', { operations: [{ operationType: 'delete_element', elementId: 555 }] });
    assert.equal(blocked?.code, 'call_quarantined');
    assert.equal(store.checkQuarantine('revit_repair_memory', { operation: 'list' }), null);

    store.handle({ operation: 'release', shapeKey: obs.entry.shapeKey });
    assert.equal(store.checkQuarantine('revit_plan_create', { operations: [{ operationType: 'delete_element', elementId: 555 }] }), null);

    const gate = createPartialWriteGate();
    gate.observeOutcome('revit_plan_confirm', { isError: true, payload: { code: 'host_error', details: { writeStarted: true, rolledBack: false } } });
    assert.equal(gate.checkBeforeCall('revit_plan_confirm')?.code, 'partial_write_gate_active');
    assert.equal(gate.checkBeforeCall('revit_context_get'), null);
    gate.observeOutcome('revit_context_get', { isError: false, payload: {} });
    assert.equal(gate.checkBeforeCall('revit_plan_confirm'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('template kit builds, validates, loads, and searches by mm dimensions with 0.5 mm tolerance', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-tkit-'));
  try {
    const kitPath = path.join(dir, 'standard-kit.json');
    const built = handleTemplateKit({
      operation: 'build_from_catalog',
      name: 'GB Concrete Standard',
      version: '1.0.0',
      outputPath: kitPath,
      entries: [
        { id: 'col-400', category: 'OST_StructuralColumns', familyName: '混凝土-矩形-柱', typeName: '400x400', nominalMm: { width: 400, depth: 400 }, usable: true },
        { id: 'col-500', category: 'OST_StructuralColumns', familyName: '混凝土-矩形-柱', typeName: '500x500', nominalMm: { width: 500, depth: 500 }, usable: true },
        { id: 'col-legacy', category: 'OST_StructuralColumns', familyName: 'Legacy', typeName: '400x400', nominalMm: { width: 400, depth: 400 }, usable: false }
      ]
    });
    assert.equal(built.schema, TEMPLATE_KIT_SCHEMA);
    assert.equal(built.entryCount, 3);

    const val = handleTemplateKit({ operation: 'validate', kitPath });
    assert.equal(val.valid, true);
    assert.equal(val.usableCount, 2);

    const exact = handleTemplateKit({ operation: 'find', kitPath, category: 'OST_StructuralColumns', dimsMm: { width: 400.2, depth: 399.8 }, policy: 'existing_only' });
    assert.equal(exact.status, 'matched');
    assert.equal(exact.matches.length, 1);
    assert.equal(exact.matches[0].id, 'col-400');

    const miss = handleTemplateKit({ operation: 'find', kitPath, category: 'OST_StructuralColumns', dimsMm: { width: 450, depth: 450 }, policy: 'existing_only' });
    assert.equal(miss.status, 'no_match');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('enterprise policy enforces read_only, workshared readonly, paused, and deny/allow lists', () => {
  const policy = parseEnterprisePolicy({
    schema: ENTERPRISE_POLICY_SCHEMA,
    policyId: 'corp-1',
    version: '1.0.0',
    settings: {
      permissionProfile: 'safe_write',
      forceReadOnlyOnWorkshared: true,
      deniedTools: ['revit_export_dwg']
    }
  });
  assert.equal(evaluateEnterprisePolicy(policy, 'revit_search').allowed, true);
  assert.equal(evaluateEnterprisePolicy(policy, 'revit_export_dwg').code, 'enterprise_policy_denied');
  assert.equal(evaluateEnterprisePolicy(policy, 'revit_plan_confirm', { isWorkshared: true }).code, 'enterprise_policy_workshared_readonly');
  assert.equal(evaluateEnterprisePolicy(policy, 'revit_plan_confirm', { isWorkshared: false }).allowed, true);
});

test('impact preview adapter summarizes operations, enforces non-empty narrowing, and renders HTML', () => {
  const ops = [
    { operationType: 'set_parameter', elementId: 101, parameter: 'Mark', value: 'W1', expectedUniqueId: 'uid-101' },
    { operationType: 'delete_element', elementId: 102 }
  ];
  const preview = buildImpactPreviewPayload({ planId: 'a'.repeat(32), documentRevision: 4 }, ops);
  assert.equal(preview.totalOperations, 2);
  assert.equal(preview.destructiveCount, 1);
  assert.equal(preview.guardedCount, 1);

  const narrowed = narrowPlanOperations(ops, [1]);
  assert.equal(narrowed.keptOperations.length, 1);
  assert.equal(narrowed.requiresFreshRehearsal, true);
  assert.throws(() => narrowPlanOperations(ops, [0, 1]), { code: 'empty_narrowed_plan' });
  const html = renderImpactPreviewHtml();
  assert.match(html, /Revit-Auto 写入影响预览/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
  assert.match(html, /@container preview-table/);
  assert.match(html, /--bg-canvas:\s*#0d0f14/);
});

test('stale server detector and parent lifetime guard detect version drift and stdin close', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-stale-'));
  try {
    const pkgPath = path.join(dir, 'package.json');
    await writeFile(pkgPath, JSON.stringify({ version: '6.4.0' }));
    const drift = detectStaleServerVersion({ runningVersion: '6.3.5', packageJsonPath: pkgPath, bridgeInfo: { version: '6.3.5' } });
    assert.equal(drift.stale, true);
    assert.equal(drift.serverStale, true);
    assert.equal(drift.pluginVersionDrift, false);

    const fakeStdin = new EventEmitter();
    let orphanReason = null;
    const guard = installParentLifetimeGuard({
      env: {},
      stdin: fakeStdin,
      parentPid: 0,
      onOrphan: r => { orphanReason = r; }
    });
    fakeStdin.emit('end');
    assert.equal(orphanReason, 'stdin_closed');
    guard.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('delivery readiness downgrades partial cooperative evidence to unknown', () => {
  const digest = 'a'.repeat(64);
  const res = deliveryReadiness({
    scopeDigest: 'b'.repeat(64),
    revision: 5,
    evidence: {
      clashes: { sha256: digest, revision: 5, scopeDigest: 'b'.repeat(64), complete: true, partial: true, checked: 10, expected: 10, hardClashes: 0, warnings: 0 }
    }
  });
  const clashRow = res.items.find(i => i.key === 'clashes');
  assert.equal(clashRow.status, 'unknown');
  assert.equal(clashRow.reason, 'incomplete_coverage');
  assert.equal(res.ready, false);
});

test('workflows validates identity guard fields and all 7 newly absorbed operations', () => {
  validateOperations([
    { operationType: 'delete_element', elementId: 101, expectedUniqueId: 'uid-101', expectedCategory: 'OST_Walls' },
    { operationType: 'set_wall_curve', wallId: 201, start: { xMm: 0, yMm: 0 }, end: { xMm: 5000, yMm: 0 }, releaseEndJoins: true },
    { operationType: 'repair_sheet_viewports_outside', sheetId: 301, marginMm: 10, notesWidthMm: 80 },
    { operationType: 'copy_view_graphics', sourceViewId: 401, targetViewIds: [402], include: ['filters', 'categories'] },
    { operationType: 'rectangularize_walls', wallIds: [201], maxAngleDeviationDeg: 2.5 },
    { operationType: 'split_by_level', elementIds: [201], levelIds: [10, 20] },
    { operationType: 'split_floor_loops', floorId: 501 },
    { operationType: 'embed_floors_in_toposolid', toposolidId: 601, floorIds: [501] }
  ]);

  assert.throws(
    () => validateOperations([{ operationType: 'delete_element', elementId: 101, unique_id: 'uid-101' }]),
    { code: 'invalid_identity_guard' }
  );
});

test('real stdio MCP exposes prompts, impact-preview MCP App, host-resident repair memory & template kit, and stays within tools/list byte ceiling', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-mcp-abs-'));
  const client = new Client({ name: 'horizun-absorption', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../revit-custom.mjs')],
      stderr: 'pipe',
      env: {
        REVIT_AI_CONFIG: path.join(dir, 'unused.json'),
        REVIT_AI_EXECUTION_AUTHORIZATION: path.join(dir, 'auth.json'),
        REVIT_AUTO_REPAIR_MEMORY: path.join(dir, 'repair-memory.json'),
        REVIT_AUTO_ENTERPRISE_POLICY: path.join(dir, 'missing-policy.json'),
        REVIT_AUTO_PARENT_WATCH: '0',
        REVIT_AUTO_SCHEMA_MODE: 'direct',
        REVIT_AUTO_TOOL_PROFILE: 'full'
      }
    }));

    // 1. Standard MCP Prompts
    const prompts = await client.listPrompts();
    assert(prompts.prompts.length >= 5);
    assert(prompts.prompts.some(p => p.name === 'cad-to-bim-kickoff'));
    const kickoffPrompt = await client.getPrompt({ name: 'cad-to-bim-kickoff', arguments: { cadPath: 'C:\\Plans\\1F.dxf' } });
    assert(kickoffPrompt.messages[0].content.text.includes('1F.dxf'));
    // Optional-only prompts must work when arguments is omitted (undefined)
    const safeStartNoArgs = await client.getPrompt({ name: 'health-first-safe-start' });
    assert(safeStartNoArgs.messages[0].content.text.includes('revit_bridge_health'));
    await assert.rejects(() => client.getPrompt({ name: 'cad-to-bim-kickoff' }), /Invalid arguments/);

    // 2. MCP App resource (ui://revit-auto/impact-preview)
    const resources = await client.listResources();
    assert(resources.resources.some(r => r.uri === IMPACT_PREVIEW_URI));
    const appRes = await client.readResource({ uri: IMPACT_PREVIEW_URI });
    assert.equal(appRes.contents[0].mimeType, IMPACT_PREVIEW_MIME_TYPE);
    assert.match(appRes.contents[0].text, /ui\/request-narrow-rehearsal/);

    // 3. Host-resident revit_repair_memory & QuarantineGate live
    const fp = computeCallFingerprint('revit_template_kit', { operation: 'validate', manifest: {} });
    const obsRes = JSON.parse((await client.callTool({
      name: 'revit_repair_memory',
      arguments: { operation: 'observe', toolName: 'revit_template_kit', errorCode: 'test_err', message: 'synthetic', callFingerprint: fp }
    })).content[0].text);
    await client.callTool({
      name: 'revit_repair_memory',
      arguments: { operation: 'quarantine', shapeKey: obsRes.entry.shapeKey, reason: 'Quarantine test', author: 'ci' }
    });
    const blockedCall = await client.callTool({
      name: 'revit_template_kit',
      arguments: { operation: 'validate', manifest: {} }
    });
    assert.equal(blockedCall.isError, true);
    assert.equal(JSON.parse(blockedCall.content[0].text).code, 'call_quarantined');

    await client.callTool({
      name: 'revit_repair_memory',
      arguments: { operation: 'release', shapeKey: obsRes.entry.shapeKey }
    });
    const unblockedCall = await client.callTool({
      name: 'revit_template_kit',
      arguments: { operation: 'validate', manifest: { schema: TEMPLATE_KIT_SCHEMA, name: 'Demo', version: '1.0', catalog: [] } }
    });
    assert.equal(unblockedCall.isError, undefined);
    assert.equal(JSON.parse(unblockedCall.content[0].text).valid, true);

    // 4. Tools/list byte ceiling check
    const listed = await client.listTools();
    const totalBytes = Buffer.byteLength(JSON.stringify(listed));
    assert(totalBytes < 524288, `tools/list bytes (${totalBytes}) exceeded 512 KiB budget ceiling`);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('strict deletion allowlist is optional but exact and isolated',()=>{
 const op={operationType:'delete_element',elementId:10,allowedDeletionIds:[10,11]};
 assert.doesNotThrow(()=>validateOperations([op]));
 assert.doesNotThrow(()=>validateOperations([{operationType:'delete_element',elementId:10}]));
 for(const ids of [null,[],[11],[10,10],[10,0],[10,'11'],[10,1.5]])
  assert.throws(()=>validateOperations([{...op,allowedDeletionIds:ids}]),/Strict deletion/);
 assert.throws(()=>validateOperations([op,op]),/Strict deletion/);
});
