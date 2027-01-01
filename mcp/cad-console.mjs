import {execFile} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);

// Discovery is lazy: a Revit-only session or extracted JSON needs no AutoCAD probe.
export async function discoverCadConsole(signal) {
  if (process.platform !== 'win32') return null;
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    // A PowerShell 7 parent can leak incompatible PS modules to Windows PowerShell 5.
    const env = {...process.env};
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'PSMODULEPATH') delete env[key];
    const {stdout} = await run(powershell, ['-NoProfile', '-NonInteractive', '-File',
      path.resolve(import.meta.dirname, '../scripts/find-cad-console.ps1'), '-Json'],
    {signal, env, windowsHide: true, timeout: 15000, maxBuffer: 16384});
    const record = JSON.parse(stdout.replace(/^\uFEFF/, ''));
    if (record.status === 'verified' && record.source === 'automatic' &&
        /^[A-Za-z]:\\.+\\accoreconsole\.exe$/i.test(record.path)) return record.path;
  } catch {
    signal?.throwIfAborted();
  }
  return null;
}

export async function resolveCadConsole(explicit, signal, discover = discoverCadConsole, env = process.env) {
  signal?.throwIfAborted();
  const selected = explicit || env.REVIT_AI_DWG_CONSOLE_PATH || await discover(signal);
  signal?.throwIfAborted();
  if (!selected) throw Object.assign(new Error(
    'No unambiguous verified AutoCAD Core Console. Set REVIT_AI_DWG_CONSOLE_PATH to accoreconsole.exe or reuse extracted preflight JSON.'),
  {code:'missing_cad_console_path'});
  return selected;
}
