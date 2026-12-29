import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseToolProfileConfig, LOCAL_ESSENTIAL_TOOLS } from '../tool-profiles.mjs';

async function withClient(env, args, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-local-mode-'));
  const client = new Client({ name: 'local-mode-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../revit-custom.mjs'), ...args],
      stderr: 'pipe',
      env: {
        REVIT_AI_CONFIG: path.join(dir, 'unused.json'),
        REVIT_AI_EXECUTION_AUTHORIZATION: path.join(dir, 'auth.json'),
        ...env,
      },
    }));
    return await fn(client);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('parseToolProfileConfig supports local and compact schema modes cleanly', () => {
  const localByProfile = parseToolProfileConfig(['--profile', 'local'], {});
  assert.equal(localByProfile.mode, 'local');
  const localByEnv = parseToolProfileConfig([], { REVIT_AUTO_SCHEMA_MODE: 'local' });
  assert.equal(localByEnv.mode, 'local');
  const compactByEnv = parseToolProfileConfig([], { REVIT_AUTO_SCHEMA_MODE: 'compact', REVIT_AUTO_TOOL_PROFILE: 'full' });
  assert.equal(compactByEnv.mode, 'compact');
});

test('local schema mode exposes 11 ultra-compact tools under 3,000 estimated tokens and enforces strict runtime schema', async (t) => {
  await withClient({ REVIT_AUTO_SCHEMA_MODE: 'local' }, [], async (client) => {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, LOCAL_ESSENTIAL_TOOLS.length);
    const bytes = Buffer.byteLength(JSON.stringify(listed), 'utf8');
    const estTokens = Math.ceil(bytes / 4);
    t.diagnostic(`local mode: tools=${listed.tools.length}, bytes=${bytes}, estTokens=${estTokens}`);
    assert.ok(estTokens < 3000, `local mode exceeded 3,000 token budget: ${estTokens} tokens (${bytes} bytes)`);

    // Bilingual Chinese & English search inside revit_toolsets works in local mode!
    const zhSearch = await client.callTool({ name: 'revit_toolsets', arguments: { action: 'search', query: '导出工程量 清单', limit: 5 } });
    assert.notEqual(zhSearch.isError, true);
    const zhData = JSON.parse(zhSearch.content[0].text);
    assert.ok(zhData.matches.some(m => m.name.includes('boq')), 'Expected BOQ tool for Chinese query');
    assert.ok(zhData.matches[0].schemaUri.startsWith('revit-custom://contract/tools/'));

    const enSearch = await client.callTool({ name: 'revit_toolsets', arguments: { action: 'search', query: 'rebar reinforcement', limit: 5 } });
    const enData = JSON.parse(enSearch.content[0].text);
    assert.ok(enData.matches.some(m => m.name.includes('rebar')));

    // On-demand contract resource URI returns full exact JSON schema for hidden tools
    const res = await client.readResource({ uri: 'revit-custom://contract/tools/revit_boq_export' });
    const contract = JSON.parse(res.contents[0].text);
    assert.equal(contract.name, 'revit_boq_export');
    assert.equal(contract.inputSchema.type, 'object');

    // Runtime strict schema still catches bad args and returns schemaHelpUri!
    const bad = await client.callTool({ name: 'revit_plan_get', arguments: { unexpectedField: 123 } });
    assert.equal(bad.isError, true);
    const badPayload = JSON.parse(bad.content[0].text);
    assert.equal(badPayload.code, 'invalid_tool_arguments');
    assert.equal(badPayload.schemaHelpUri, 'revit-custom://contract/tools/revit_plan_get');
  });
});

test('compact schema mode keeps all tools directly visible while cutting full schema bytes by >60%', async (t) => {
  const [directList, compactList] = await Promise.all([
    withClient({ REVIT_AUTO_SCHEMA_MODE: 'direct', REVIT_AUTO_TOOL_PROFILE: 'full' }, [], c => c.listTools()),
    withClient({ REVIT_AUTO_SCHEMA_MODE: 'compact', REVIT_AUTO_TOOL_PROFILE: 'full' }, [], c => c.listTools()),
  ]);
  assert.equal(compactList.tools.length, directList.tools.length);
  const directBytes = Buffer.byteLength(JSON.stringify(directList), 'utf8');
  const compactBytes = Buffer.byteLength(JSON.stringify(compactList), 'utf8');
  const savingsPct = ((1 - compactBytes / directBytes) * 100).toFixed(1);
  t.diagnostic(`direct=${directBytes}B (${Math.ceil(directBytes/4)} tok), compact=${compactBytes}B (${Math.ceil(compactBytes/4)} tok), savings=${savingsPct}%`);
  assert.ok(compactBytes < directBytes * 0.4, `Expected >60% reduction, got ${savingsPct}%`);
});
