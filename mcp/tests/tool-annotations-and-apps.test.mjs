import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { compareToolNames, buildToolAnnotations } from '../tool-annotations.mjs';
import { COLLISION_VIEWER_URI, COMPLETENESS_VIEWER_URI, MCP_APP_MIME_TYPE } from '../qa-viewer-apps.mjs';

test('buildToolAnnotations forbids destructive read-only tools and refines preview defaults', () => {
  assert.throws(() => buildToolAnnotations('revit.bad', 'Bad read', { readOnly: true, destructive: true }), {
    code: 'invalid_tool_annotations',
  });
  const planCreate = buildToolAnnotations('revit.plan.create', 'Preview a write plan.', { readOnly: false });
  assert.equal(planCreate.annotations.readOnlyHint, false);
  assert.equal(planCreate.annotations.destructiveHint, false);
  assert.equal(planCreate.title, 'Preview Model Write Plan');

  const planConfirm = buildToolAnnotations('revit.plan.confirm', 'Commit approved plan.', { readOnly: false });
  assert.equal(planConfirm.annotations.destructiveHint, true);

  const explicit = buildToolAnnotations('revit.lifecycle.prepare', 'Prepare lifecycle.', { readOnly: false, destructive: true });
  assert.equal(explicit.annotations.destructiveHint, true);
});

test('live MCP server returns deterministically sorted tools with titles, refined hints, and self-contained QA apps', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-meta-apps-'));
  const client = new Client({ name: 'meta-apps-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../revit-custom.mjs')],
      stderr: 'pipe',
      env: {
        REVIT_AI_CONFIG: path.join(dir, 'unused.json'),
        REVIT_AUTO_SCHEMA_MODE: 'direct',
        REVIT_AUTO_TOOL_PROFILE: 'full',
      },
    }));

    const { tools } = await client.listTools();
    const names = tools.map(t => t.name);
    const sorted = [...names].sort(compareToolNames);
    assert.deepEqual(names, sorted, 'tools/list must be deterministically sorted by codepoint');

    for (const t of tools) {
      assert.equal(typeof t.title, 'string', `${t.name} missing title`);
      assert(t.title.length > 0 && t.title.length <= 60, `${t.name} invalid title length: ${t.title}`);
      assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', `${t.name} missing readOnlyHint`);
      assert.equal(typeof t.annotations?.destructiveHint, 'boolean', `${t.name} missing destructiveHint`);
      if (t.annotations.readOnlyHint) {
        assert.equal(t.annotations.destructiveHint, false, `${t.name} cannot be both readOnly and destructive`);
      }
    }

    assert.equal(tools.find(t => t.name === 'revit_plan_create')?.annotations?.destructiveHint, false);
    assert.equal(tools.find(t => t.name === 'revit_plan_cancel')?.annotations?.destructiveHint, false);
    assert.equal(tools.find(t => t.name === 'revit_import_preview')?.annotations?.destructiveHint, false);
    assert.equal(tools.find(t => t.name === 'revit_plan_confirm')?.annotations?.destructiveHint, true);

    const collisionTool = tools.find(t => t.name === 'revit_collision_check');
    const completenessTool = tools.find(t => t.name === 'revit_cad_completeness_diff');
    assert.equal(collisionTool?._meta?.ui?.resourceUri, COLLISION_VIEWER_URI);
    assert.equal(completenessTool?._meta?.ui?.resourceUri, COMPLETENESS_VIEWER_URI);

    const { resources } = await client.listResources();
    for (const uri of [COLLISION_VIEWER_URI, COMPLETENESS_VIEWER_URI]) {
      const entry = resources.find(r => r.uri === uri);
      assert.ok(entry, `Missing MCP App resource ${uri}`);
      assert.equal(entry.mimeType, MCP_APP_MIME_TYPE);
      const read = await client.readResource({ uri });
      assert.equal(read.contents[0].mimeType, MCP_APP_MIME_TYPE);
      assert.match(read.contents[0].text, /ui\/notifications\/tool-result/);
      assert.doesNotMatch(read.contents[0].text, /(?:src|href)\s*=\s*["']https?:\/\//i);
    }
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
