#!/usr/bin/env node
// Cross-version RevitAPI binary compatibility gate (Revit 2025 .NET 8 vs Revit 2027 .NET 10).
// Verifies actual compiled RevitAutoV27.dll PE metadata against real Autodesk RevitAPI.dll / RevitAPIUI.dll.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const TOOL_PROJECT = path.join(REPO_ROOT, 'tools', 'ApiCompatTool', 'ApiCompatTool.csproj');

function findRevitDir(year) {
  const envKey = `REVIT_${year}_INSTALL_DIR`;
  const candidates = [
    process.env[envKey],
    `C:\\Program Files\\Autodesk\\Revit ${year}`,
    `D:\\revit ${year}\\Autodesk\\Revit ${year}`,
    `D:\\Autodesk\\Revit ${year}`,
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'RevitAPI.dll')) && fs.existsSync(path.join(dir, 'RevitAPIUI.dll'))) {
      return dir;
    }
  }
  return null;
}

function runTool(toolArgs) {
  const res = spawnSync('dotnet', ['run', '--project', TOOL_PROJECT, '-c', 'Release', '--no-launch-profile', '--', ...toolArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch {
    parsed = null;
  }
  return { status: res.status, parsed, stdout: res.stdout, stderr: res.stderr };
}

export function runBinaryApiCompatCheck({ revit2025Dir = findRevitDir(2025), revit2027Dir = findRevitDir(2027) } = {}) {
  const dll2027 = path.join(REPO_ROOT, 'v27', 'bin', 'Release', 'net10.0-windows-revit2027', 'RevitAutoV27.dll');
  const dll2025 = path.join(REPO_ROOT, 'v27', 'bin', 'Release', 'net8.0-windows-revit2025', 'RevitAutoV27.dll');

  const results = { ok: true, checks: {}, sdkDiff: null, skipped: [] };

  if (revit2027Dir && fs.existsSync(dll2027)) {
    const args = ['--plugin', dll2027, '--revit-dir', revit2027Dir];
    if (revit2025Dir) args.push('--compare-revit-dir', revit2025Dir);
    const r = runTool(args);
    results.checks.revit2027 = r.parsed ?? { ok: false, stderr: r.stderr, stdout: r.stdout };
    if (r.status !== 0 || !r.parsed?.ok) results.ok = false;
  } else {
    results.skipped.push({ target: 'revit2027', reason: !revit2027Dir ? 'Revit 2027 SDK not found' : 'Revit 2027 DLL not built' });
  }

  if (revit2025Dir && fs.existsSync(dll2025)) {
    const args = ['--plugin', dll2025, '--revit-dir', revit2025Dir];
    if (revit2027Dir) args.push('--compare-revit-dir', revit2027Dir);
    const r = runTool(args);
    results.checks.revit2025 = r.parsed ?? { ok: false, stderr: r.stderr, stdout: r.stdout };
    if (r.status !== 0 || !r.parsed?.ok) results.ok = false;
  } else {
    results.skipped.push({ target: 'revit2025', reason: !revit2025Dir ? 'Revit 2025 SDK not found' : 'Revit 2025 DLL not built' });
  }

  if (revit2025Dir && revit2027Dir) {
    const diff = runTool(['--diff', revit2025Dir, revit2027Dir]);
    results.sdkDiff = diff.parsed ?? { stderr: diff.stderr };
  }

  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const report = runBinaryApiCompatCheck();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
