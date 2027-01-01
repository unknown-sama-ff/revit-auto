import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '../..');

test('plugin csproj, MCP package/lock/server, and bridge.info versions stay in sync', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'mcp', 'package.json'), 'utf8'));
  const lock = JSON.parse(await fs.readFile(path.join(repoRoot, 'mcp', 'package-lock.json'), 'utf8'));
  const csproj = await fs.readFile(path.join(repoRoot, 'v27', 'RevitAutoV27.csproj'), 'utf8');
  const hotHost = await fs.readFile(path.join(repoRoot, 'v27-hotload', 'RevitAutoV27.HotHost.csproj'), 'utf8');
  const serverEntry = await fs.readFile(path.join(repoRoot, 'mcp', 'revit-custom.mjs'), 'utf8');
  const router = await fs.readFile(path.join(repoRoot, 'v27', 'RevitCommandRouter.cs'), 'utf8');

  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);
  assert.equal(lock.version, pkg.version, 'mcp/package-lock.json top-level version mismatch');
  assert.equal(lock.packages?.['']?.version, pkg.version, 'mcp/package-lock.json root package version mismatch');

  const csprojMatch = csproj.match(/<Version>([^<]+)<\/Version>/);
  assert.ok(csprojMatch, 'v27/RevitAutoV27.csproj must declare <Version>');
  assert.equal(csprojMatch[1].trim(), pkg.version, 'v27/RevitAutoV27.csproj <Version> must match mcp/package.json version');

  assert.equal(hotHost.match(/<Version>([^<]+)<\/Version>/)?.[1]?.trim(), pkg.version, 'hot host version mismatch');

  const serverMatch = serverEntry.match(/new\s+McpServer\(\s*\{\s*name\s*:\s*['"]revit-custom['"]\s*,\s*version\s*:\s*['"]([^'"]+)['"]\s*\}/);
  assert.ok(serverMatch, 'mcp/revit-custom.mjs must declare McpServer version');
  assert.equal(serverMatch[1].trim(), pkg.version, 'mcp/revit-custom.mjs McpServer version must match mcp/package.json version');

  const serverConstMatch = serverEntry.match(/const\s+SERVER_VERSION\s*=\s*['"]([^'"]+)['"]/);
  if (serverConstMatch) {
    assert.equal(serverConstMatch[1].trim(), pkg.version, 'mcp/revit-custom.mjs SERVER_VERSION must match mcp/package.json version');
  }

  assert.doesNotMatch(
    router,
    /"revit\.bridge\.info"\s*=>[\s\S]{0,220}?\bversion\s*=\s*"[^"]+"/,
    'v27/RevitCommandRouter.cs revit.bridge.info must read the assembly version dynamically'
  );
});
