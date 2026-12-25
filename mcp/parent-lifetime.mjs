import fs from 'node:fs';
import path from 'node:path';

export function detectStaleServerVersion({ runningVersion, packageJsonPath, bridgeInfo } = {}) {
  let installedPackageVersion = null;
  if (packageJsonPath) {
    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
      installedPackageVersion = typeof pkg?.version === 'string' ? pkg.version.trim() : null;
    } catch {
      installedPackageVersion = null;
    }
  }
  const loadedPluginVersion = typeof bridgeInfo?.version === 'string'
    ? bridgeInfo.version.trim()
    : (typeof bridgeInfo?.loadedVersion === 'string' ? bridgeInfo.loadedVersion.trim() : null);

  const serverStale = Boolean(runningVersion && installedPackageVersion && runningVersion !== installedPackageVersion);
  const pluginVersionDrift = Boolean(runningVersion && loadedPluginVersion && runningVersion !== loadedPluginVersion);

  const reasons = [];
  if (serverStale) reasons.push(`MCP server running v${runningVersion}, but disk package.json is v${installedPackageVersion}. Restart/reload the MCP server.`);
  if (pluginVersionDrift) reasons.push(`MCP server v${runningVersion} differs from loaded Revit add-in v${loadedPluginVersion}. Hot-reload or reload the add-in.`);

  return {
    stale: serverStale || pluginVersionDrift,
    serverStale,
    pluginVersionDrift,
    runningServerVersion: runningVersion ?? null,
    installedPackageVersion,
    loadedPluginVersion,
    reasons
  };
}

export function inspectWerCrashDumps({ crashDumpDir, recentWindowMinutes = 30, nowMs = Date.now() } = {}) {
  const dir = crashDumpDir ?? (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'CrashDumps') : null);
  if (!dir || !fs.existsSync(dir)) {
    return { checked: Boolean(dir), found: false, recentWrite: false, latestDump: null };
  }
  try {
    const entries = fs.readdirSync(dir)
      .filter(f => /^Revit\.exe.*\.dmp$/i.test(f))
      .map(f => {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        return { fileName: f, bytes: st.size, mtimeMs: st.mtimeMs, lastWriteUtc: new Date(st.mtimeMs).toISOString() };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (entries.length === 0) return { checked: true, found: false, recentWrite: false, latestDump: null };
    const latest = entries[0];
    const recentWrite = (nowMs - latest.mtimeMs) <= recentWindowMinutes * 60 * 1000;
    return {
      checked: true,
      found: true,
      recentWrite,
      dumpCount: entries.length,
      latestDump: { fileName: latest.fileName, bytes: latest.bytes, lastWriteUtc: latest.lastWriteUtc }
    };
  } catch {
    return { checked: false, found: false, recentWrite: false, latestDump: null };
  }
}

export function installParentLifetimeGuard({
  env = process.env,
  stdin = process.stdin,
  parentPid = process.ppid,
  intervalMs = 5000,
  isPidAlive = pid => {
    try { process.kill(pid, 0); return true; }
    catch (err) { return err?.code === 'EPERM'; }
  },
  onOrphan = () => process.exit(0)
} = {}) {
  if (env.REVIT_AUTO_PARENT_WATCH === '0') {
    return { active: false, reason: 'disabled_by_env', stop() {} };
  }
  let stopped = false;
  let timer = null;

  const trigger = reason => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    onOrphan(reason);
  };

  const onStdinEnd = () => trigger('stdin_closed');
  if (stdin && typeof stdin.on === 'function') {
    stdin.on('end', onStdinEnd);
    stdin.on('close', onStdinEnd);
  }

  if (Number.isInteger(parentPid) && parentPid > 1) {
    timer = setInterval(() => {
      if (!isPidAlive(parentPid)) trigger('parent_exited');
    }, Math.max(250, intervalMs));
    if (typeof timer.unref === 'function') timer.unref();
  }

  return {
    active: true,
    parentPid,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (stdin && typeof stdin.off === 'function') {
        stdin.off('end', onStdinEnd);
        stdin.off('close', onStdinEnd);
      }
    }
  };
}
