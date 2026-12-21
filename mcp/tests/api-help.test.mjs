import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { apiHelpSchema } from '../api-help.mjs';
import { TOOL_GROUP_BY_NAME } from '../tool-profiles.mjs';

test('API help enforces strict mode-specific fields and bounded pagination', () => {
  const search = { mode: 'search', query: 'Door' };
  const type = { mode: 'type', query: 'Document' };
  for (const request of [
    {}, { ...search, extra: true }, { ...search, query: ' ' }, { ...search, mode: 'eval' },
    { ...search, query: 'x'.repeat(121) }, { ...search, memberKind: 'all' }, { ...search, memberFilter: 'a' },
    { ...search, limit: 51 }, { ...type, query: 'x'.repeat(201) }, { ...type, limit: 101 },
    { ...type, memberFilter: 'x'.repeat(121) }, { ...type, memberKind: 'fields' },
    { ...type, offset: -1 }, { ...type, offset: 2147483648 }, { ...type, limit: 1.2 },
    { ...type, assembly: 'Other' }, { ...type, query: null },
  ]) assert.equal(apiHelpSchema.safeParse(request).success, false, JSON.stringify(request));
  apiHelpSchema.parse({ ...search, query: 'x'.repeat(120), limit: 50, offset: 0 });
  apiHelpSchema.parse({ ...type, query: 'x'.repeat(200), memberKind: 'enumValues', memberFilter: 'x'.repeat(120), limit: 100 });
  assert.equal(TOOL_GROUP_BY_NAME['revit.api.help'], 'admin');
});

test('API help SDK rejects invalid input and old bridges before dispatch, then passes through bounded metadata', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'api-help-'));
  const token = 'mock-api-help-'.repeat(5);
  const protocol = 'revit-auto-2027-v2', feature = 'readonly-api-help-v1';
  const features = [], calls = [];
  const sample = {
    revitVersion: '2027', revitBuild: 'fixture', assemblies: [{ name: 'RevitAPI', version: '27.0.0.0' }],
    mode: 'type', status: 'ambiguous', offset: 0, limit: 1, totalCount: 2, truncated: true,
    candidates: [{ fullName: 'Example.Sample', name: 'Sample', assembly: 'RevitAPI' }],
  };
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let buffer = '';
    socket.setEncoding('utf8').on('data', chunk => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      const { method, params, token: sent } = JSON.parse(buffer.split('\n')[0]);
      assert.equal(sent, token);
      calls.push({ method, params });
      const result = method === 'revit.bridge.info' ? { protocol, features, confirmationMode: 'chat' } : sample;
      socket.end(JSON.stringify({ protocol, ok: true, result }) + '\n');
    });
  });
  const client = new Client({ name: 'api-help-contract', version: '1' });
  t.after(async () => {
    await client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(folder, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = path.join(folder, 'bridge.json');
  await fs.writeFile(config, JSON.stringify({ port: server.address().port, token }));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(import.meta.dirname, '../revit-custom.mjs'), '--profile=full'],
    env: { REVIT_AI_CONFIG: config, REVIT_AI_READONLY_BRIDGE_INFO_CACHE_MS: '0' },
  }));
  const name = 'revit_api_help';
  const tool = (await client.listTools()).tools.find(item => item.name === name);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.idempotentHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  const call = args => client.callTool({ name, arguments: args });
  const query = { mode: 'type', query: 'Sample', assembly: 'RevitAPI', limit: 1 };
  for (const invalid of [{ ...query, unknown: 'x' }, { ...query, mode: 'search', memberKind: 'methods' }])
    assert.equal((await call(invalid)).isError, true);
  assert.equal(calls.length, 0);
  const denied = await call(query);
  assert.equal(denied.isError, true);
  const error = JSON.parse(denied.content[0].text);
  assert.equal(error.code, 'feature_not_loaded');
  assert.deepEqual(error.details.requiredFeatures, [feature]);
  assert.deepEqual(calls.map(c => c.method), ['revit.bridge.info']);
  features.push(feature);
  const response = await call(query);
  assert.notEqual(response.isError, true);
  assert.deepEqual(JSON.parse(response.content[0].text), sample);
  assert.deepEqual(calls.map(c => c.method), ['revit.bridge.info', 'revit.bridge.info', 'revit.api.help']);
  assert.deepEqual(calls.at(-1).params, query);
});
