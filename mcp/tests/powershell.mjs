import { spawnSync } from 'node:child_process';

export const hasPwsh = process.platform === 'win32' && spawnSync('pwsh', [
  '-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'
]).status === 0;

export const powershellExe = hasPwsh ? 'pwsh.exe' : 'powershell.exe';

export function powershellArgs(script) {
  const utf8 = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);';
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(utf8 + script, 'utf16le').toString('base64')];
}
