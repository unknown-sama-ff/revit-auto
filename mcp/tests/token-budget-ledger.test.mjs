import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Anti-inflation CI guardrails: prevents future PRs from silently inflating MCP tool count or token overhead.
const BUDGETS = [
  { label: 'local', env: { REVIT_AUTO_SCHEMA_MODE: 'local' }, maxTools: 12, maxBytes: 10000, maxTokens: 2500 },
  { label: 'facade', env: { REVIT_AUTO_SCHEMA_MODE: 'facade' }, maxTools: 20, maxBytes: 36000, maxTokens: 9000 },
  { label: 'core', env: { REVIT_AUTO_SCHEMA_MODE: 'direct', REVIT_AUTO_TOOL_PROFILE: 'core' }, maxTools: 20, maxBytes: 36000, maxTokens: 9000 },
  { label: 'compact_full', env: { REVIT_AUTO_SCHEMA_MODE: 'compact', REVIT_AUTO_TOOL_PROFILE: 'full' }, maxTools: 175, maxBytes: 160000, maxTokens: 40000 },
  { label: 'direct_full', env: { REVIT_AUTO_SCHEMA_MODE: 'direct', REVIT_AUTO_TOOL_PROFILE: 'full' }, maxTools: 175, maxBytes: 524288, maxTokens: 131072 },
];

async function measureProfile(env) {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-budget-'));
  const client = new Client({ name: 'token-budget-ledger', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../revit-custom.mjs')],
      stderr: 'pipe',
      env: {
        REVIT_AI_CONFIG: path.join(dir, 'unused.json'),
        REVIT_AI_EXECUTION_AUTHORIZATION: path.join(dir, 'auth.json'),
        ...env,
      },
    }));
    const listed = await client.listTools();
    const bytes = Buffer.byteLength(JSON.stringify(listed), 'utf8');
    return { tools: listed.tools.length, bytes, estTokens: Math.ceil(bytes / 4) };
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('MCP schema token budget ledger stays strictly within anti-inflation ceilings across all modes', async (t) => {
  const results = await Promise.all(BUDGETS.map(async b => ({ ...b, measured: await measureProfile(b.env) })));
  const summary = Object.fromEntries(results.map(r => [r.label, r.measured]));
  t.diagnostic(JSON.stringify(summary));

  for (const row of results) {
    assert.ok(row.measured.tools <= row.maxTools, `${row.label}: tools=${row.measured.tools} > ceiling ${row.maxTools}`);
    assert.ok(row.measured.bytes <= row.maxBytes, `${row.label}: bytes=${row.measured.bytes} > ceiling ${row.maxBytes}`);
    assert.ok(row.measured.estTokens <= row.maxTokens, `${row.label}: tokens=${row.measured.estTokens} > ceiling ${row.maxTokens}`);
  }
});
