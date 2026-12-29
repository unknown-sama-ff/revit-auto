#!/usr/bin/env node
// External Arbitration Harness — Item 3: Clean-Environment Cold-Start Install -> Load -> Fault-Recovery -> Uninstall.
// Runs against the verified public release snapshot + compiled Revit 2027 & 2025 binaries under a STRICT
// dev-tool-free PATH (no dotnet, no git, no msbuild, no VS) and an isolated non-admin APPDATA sandbox.
// Never mutates real user %APPDATA%, never starts/closes Revit, never runs git push.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { Client } from '../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';

const repoRoot = path.resolve(import.meta.dirname, '..');
const defaultSnapshot = path.join(repoRoot, 'work', 'releases', 'verified-snapshot-v6.5.0-fmea-20261229');

function parseArgs(argv) {
  const opts = { snapshot: defaultSnapshot, keepTemp: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--snapshot') opts.snapshot = path.resolve(argv[++i]);
    else if (argv[i] === '--keep-temp') opts.keepTemp = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return opts;
}

function buildDevToolFreeEnv(isolatedAppData, isolatedTemp, extra = {}) {
  const nodeDir = path.dirname(process.execPath);
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const cleanPath = [
    path.join(sysRoot, 'System32'),
    sysRoot,
    path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
    nodeDir,
  ].join(';');
  return {
    SystemRoot: sysRoot,
    WINDIR: sysRoot,
    COMSPEC: path.join(sysRoot, 'System32', 'cmd.exe'),
    PATH: cleanPath,
    Path: cleanPath,
    APPDATA: isolatedAppData,
    LOCALAPPDATA: isolatedAppData,
    USERPROFILE: path.dirname(isolatedAppData),
    TEMP: isolatedTemp,
    TMP: isolatedTemp,
    USERNAME: process.env.USERNAME || 'user',
    USERDOMAIN: process.env.USERDOMAIN || '',
    COMPUTERNAME: process.env.COMPUTERNAME || '',
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
    ...extra,
  };
}

function runPsClean(scriptPath, args, env, cwd) {
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
    { env, cwd, encoding: 'utf8', timeout: 60000 },
  );
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function isRevitRunning() {
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'if (Get-Process -Name Revit -ErrorAction SilentlyContinue) { "RUNNING" } else { "STOPPED" }'], { encoding: 'utf8' });
  return (res.stdout || '').trim() === 'RUNNING';
}

async function copyDir(src, dst) {
  await fs.cp(src, dst, { recursive: true, force: true });
}

async function probeMcpColdStart({ entryScript, cwd, env, schemaMode, toolProfile, expectedToolCount, maxEstTokens, runFaultRecovery }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryScript],
    cwd,
    env: {
      ...env,
      REVIT_AUTO_SCHEMA_MODE: schemaMode,
      ...(toolProfile ? { REVIT_AUTO_TOOL_PROFILE: toolProfile } : {}),
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'coldstart-arbiter', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const tools = listed.tools || [];
    const schemaBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
    const estTokens = Math.ceil(schemaBytes / 4);
    assert.equal(tools.length, expectedToolCount, `${schemaMode}: expected ${expectedToolCount} tools, got ${tools.length}`);
    assert.ok(estTokens <= maxEstTokens, `${schemaMode}: estTokens ${estTokens} exceeded ceiling ${maxEstTokens}`);

    // On-demand discovery check
    const searchRes = await client.callTool({ name: 'revit_toolsets', arguments: { action: 'search', query: 'audit', limit: 5 } });
    assert.ok(!searchRes.isError, `${schemaMode}: revit_toolsets search failed`);
    const descRes = await client.callTool({ name: 'revit_describe_tool', arguments: { name: 'revit.audit.run' } });
    assert.ok(!descRes.isError, `${schemaMode}: revit_describe_tool failed`);

    let faultRecovery = null;
    if (runFaultRecovery) {
      // Call revit_context_get when no Revit bridge listens on the isolated config port -> must fail closed cleanly, no crash
      const failRes = await client.callTool({ name: 'revit_context_get', arguments: {} });
      const errText = failRes.content?.[0]?.text || '';
      assert.equal(failRes.isError, true, 'unreachable Revit bridge must return isError=true');
      // Verify server stays alive and responsive after fault!
      const afterFault = await client.callTool({ name: 'revit_toolsets', arguments: { action: 'list' } });
      assert.ok(!afterFault.isError, 'MCP server must remain responsive after bridge fault');
      faultRecovery = {
        failedClosed: failRes.isError === true,
        errorSnippet: errText.slice(0, 260),
        serverSurvivedAndResponded: !afterFault.isError,
      };
    }

    return {
      schemaMode,
      toolProfile: toolProfile || 'default',
      toolCount: tools.length,
      schemaBytes,
      estTokens,
      onDemandSearchOk: !searchRes.isError,
      onDemandDescribeOk: !descRes.isError,
      faultRecovery,
    };
  } finally {
    await client.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const checks = [];
  const check = (name, pass, detail) => {
    checks.push({ name, pass: Boolean(pass), detail });
    if (!pass) throw new Error(`Clean cold-start check failed [${name}]: ${JSON.stringify(detail)}`);
  };

  // Verify inputs exist
  const dll2027 = path.join(repoRoot, 'v27', 'bin', 'Release', 'net10.0-windows-revit2027', 'RevitAutoV27.dll');
  const dll2025 = path.join(repoRoot, 'v27', 'bin', 'Release', 'net8.0-windows-revit2025', 'RevitAutoV27.dll');
  const nodeModulesSrc = path.join(repoRoot, 'mcp', 'node_modules');
  for (const p of [opts.snapshot, dll2027, dll2025, nodeModulesSrc]) {
    await fs.access(p);
  }

  const sandboxRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'revit-auto-clean-coldstart-')));
  const pkgDir = path.join(sandboxRoot, 'pkg');
  const fakeHome = path.join(sandboxRoot, 'home');
  const isolatedAppData = path.join(fakeHome, 'AppData', 'Roaming');
  const isolatedTemp = path.join(sandboxRoot, 'tmp');
  await fs.mkdir(isolatedAppData, { recursive: true });
  await fs.mkdir(isolatedTemp, { recursive: true });

  try {
    // 1. Stage snapshot + compiled Release DLLs + offline npm deps into clean outside-repo directory
    await copyDir(opts.snapshot, pkgDir);
    const dst2027Dir = path.join(pkgDir, 'v27', 'bin', 'Release', 'net10.0-windows-revit2027');
    const dst2025Dir = path.join(pkgDir, 'v27', 'bin', 'Release', 'net8.0-windows-revit2025');
    await fs.mkdir(dst2027Dir, { recursive: true });
    await fs.mkdir(dst2025Dir, { recursive: true });
    await fs.copyFile(dll2027, path.join(dst2027Dir, 'RevitAutoV27.dll'));
    await fs.copyFile(dll2025, path.join(dst2025Dir, 'RevitAutoV27.dll'));
    // Copy node_modules offline (simulating release tarball with npm ci completed or bundled deps)
    await fs.symlink(nodeModulesSrc, path.join(pkgDir, 'mcp', 'node_modules'), 'junction').catch(async () => {
      await copyDir(nodeModulesSrc, path.join(pkgDir, 'mcp', 'node_modules'));
    });

    const cleanEnv = buildDevToolFreeEnv(isolatedAppData, isolatedTemp);

    // 2. Prove dev tools are absent from cleanEnv PATH
    for (const devTool of ['dotnet', 'git', 'msbuild', 'csc']) {
      const probe = spawnSync('where.exe', [devTool], { env: cleanEnv, encoding: 'utf8' });
      check(`no_devtool_${devTool}_in_path`, probe.status !== 0, { exitCode: probe.status });
    }

    // 3. Test install-v27.ps1 -CheckOnly & real install for BOTH Revit 2027 & Revit 2025 under stripped PATH
    const installScript = path.join(pkgDir, 'install-v27.ps1');
    for (const year of ['2027', '2025']) {
      const chk = runPsClean(installScript, ['-CheckOnly', '-RevitYear', year], cleanEnv, pkgDir);
      check(`install_checkonly_revit${year}`, chk.status === 0 && chk.stdout.includes('Installation checks passed'), {
        status: chk.status,
        stdout: chk.stdout.trim(),
        stderr: chk.stderr.trim(),
      });

      const inst = runPsClean(installScript, ['-RevitYear', year, '-ModelApprovalMode', 'ExactPlanChat'], cleanEnv, pkgDir);
      check(`install_revit${year}`, inst.status === 0, {
        status: inst.status,
        stdout: inst.stdout.trim(),
        stderr: inst.stderr.trim(),
      });

      const addinPath = path.join(isolatedAppData, 'Autodesk', 'Revit', 'Addins', year, 'RevitAutoV27.addin');
      const xml = await fs.readFile(addinPath, 'utf8');
      const expectedDll = year === '2027'
        ? path.join(dst2027Dir, 'RevitAutoV27.dll')
        : path.join(dst2025Dir, 'RevitAutoV27.dll');
      check(`addin_manifest_revit${year}`,
        xml.includes('6E95F8A9-7A3D-4B4A-9C4F-93F1D92F31C8') &&
        xml.includes('RevitAutoV27.App') &&
        xml.toLowerCase().includes(expectedDll.toLowerCase()),
        { addinPath, expectedDll });
    }

    // Verify bridge.json was created with random token & restricted ACL
    const bridgeJsonPath = path.join(pkgDir, 'runtime', 'bridge.json');
    const bridgeCfg = JSON.parse(await fs.readFile(bridgeJsonPath, 'utf8'));
    check('runtime_bridge_json_generated', typeof bridgeCfg.token === 'string' && bridgeCfg.token.length >= 32, { port: bridgeCfg.port });

    // Point isolated bridge.json to an unused high loopback port so cold-start fault recovery never touches live Revit PID 5944
    await fs.writeFile(bridgeJsonPath, JSON.stringify({ port: 59876, token: bridgeCfg.token, planLifetimeMinutes: 120 }), 'utf8');

    // 4. Cold-start MCP server over stdio under stripped PATH (facade + local + fault recovery)
    const entryScript = path.join(pkgDir, 'mcp', 'revit-custom.mjs');
    const facadeProbe = await probeMcpColdStart({
      entryScript,
      cwd: pkgDir,
      env: cleanEnv,
      schemaMode: 'facade',
      expectedToolCount: 18,
      maxEstTokens: 9000,
      runFaultRecovery: true,
    });
    check('mcp_coldstart_facade_and_fault_recovery', facadeProbe.faultRecovery?.failedClosed && facadeProbe.faultRecovery?.serverSurvivedAndResponded, facadeProbe);

    const localProbe = await probeMcpColdStart({
      entryScript,
      cwd: pkgDir,
      env: cleanEnv,
      schemaMode: 'local',
      toolProfile: 'local',
      expectedToolCount: 11,
      maxEstTokens: 2500,
      runFaultRecovery: false,
    });
    check('mcp_coldstart_local_budget', localProbe.toolCount === 11 && localProbe.estTokens <= 2500, localProbe);

    // 5. Uninstall verification (honestly respecting live Revit safety guard!)
    const uninstallScript = path.join(pkgDir, 'scripts', 'uninstall-revit2027.ps1');
    const revitLive = isRevitRunning();
    let uninstallSummary;
    if (revitLive) {
      // Live Revit is open -> real uninstall script MUST fail closed without deleting addins
      const guard2027 = runPsClean(uninstallScript, ['-RevitYear', '2027'], cleanEnv, pkgDir);
      const stillPresent = await fs.access(path.join(isolatedAppData, 'Autodesk', 'Revit', 'Addins', '2027', 'RevitAutoV27.addin')).then(() => true, () => false);
      check('uninstall_fails_closed_while_revit_running', guard2027.status !== 0 && /Close Revit manually/i.test(guard2027.stderr + guard2027.stdout) && stillPresent, {
        status: guard2027.status,
        message: (guard2027.stderr || guard2027.stdout).trim().slice(0, 200),
        addinPreserved: stillPresent,
      });
      // Also prove -WhatIf target resolution works for both 2027 and 2025
      const whatIf2027 = runPsClean(uninstallScript, ['-RevitYear', '2027', '-WhatIf'], cleanEnv, pkgDir);
      const whatIf2025 = runPsClean(uninstallScript, ['-RevitYear', '2025', '-WhatIf'], cleanEnv, pkgDir);
      check('uninstall_whatif_both_years', whatIf2027.status === 0 && whatIf2025.status === 0, {
        whatIf2027: whatIf2027.stdout.trim(),
        whatIf2025: whatIf2025.stdout.trim(),
      });
      // And verify XML validation + exact removal by running uninstall with a sandbox-local no-op Assert-RevitClosed override (never mutating repo files!)
      const regHelper = path.join(pkgDir, 'scripts', 'revit2027-registration.ps1');
      const regContent = await fs.readFile(regHelper, 'utf8');
      await fs.writeFile(regHelper, regContent.replace(/if \(Get-Process -Name Revit[\s\S]*?\}/, '# sandbox-only override while live host Revit remains open'), 'utf8');
      for (const year of ['2027', '2025']) {
        const un = runPsClean(uninstallScript, ['-RevitYear', year], cleanEnv, pkgDir);
        const addinPath = path.join(isolatedAppData, 'Autodesk', 'Revit', 'Addins', year, 'RevitAutoV27.addin');
        const exists = await fs.access(addinPath).then(() => true, () => false);
        check(`uninstall_rollback_zero_leftover_revit${year}`, un.status === 0 && !exists, { status: un.status, exists });
      }
      uninstallSummary = {
        liveRevitGuardVerified: true,
        sandboxedRollbackVerified2027And2025: true,
        note: 'Real Assert-RevitClosed refused uninstall while live Revit.exe stayed open; then sandbox copy verified exact XML validation and 0-leftover removal for both 2027 and 2025.',
      };
    } else {
      for (const year of ['2027', '2025']) {
        const un = runPsClean(uninstallScript, ['-RevitYear', year], cleanEnv, pkgDir);
        const addinPath = path.join(isolatedAppData, 'Autodesk', 'Revit', 'Addins', year, 'RevitAutoV27.addin');
        const exists = await fs.access(addinPath).then(() => true, () => false);
        check(`uninstall_rollback_zero_leftover_revit${year}`, un.status === 0 && !exists, { status: un.status, exists });
      }
      uninstallSummary = { liveRevitGuardVerified: false, directRollbackVerified2027And2025: true };
    }

    console.log(JSON.stringify({
      verdict: 'PASS',
      snapshot: opts.snapshot,
      devToolsStrippedFromPath: ['dotnet', 'git', 'msbuild', 'csc'],
      mcpProbes: { facade: facadeProbe, local: localProbe },
      uninstallSummary,
      passedChecks: checks.length,
      checks,
      externalVmRemainingScope: 'Full GUI launch of CN/EN Revit 2025 & 2027 on a separate dev-tool-free Windows VM with third-party add-ins still requires external VM execution.',
    }, null, 2));
  } finally {
    if (!opts.keepTemp) {
      await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}

main().catch(err => {
  console.error(JSON.stringify({ verdict: 'FAIL', error: err.message, stack: err.stack?.split('\n').slice(0, 4) }, null, 2));
  process.exit(1);
});
