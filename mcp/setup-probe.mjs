// Fresh stdio session. Never open a document, run a modeling operation or print tool payloads.
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const options = {timeout: 8000};
const matchesVersion = v => v === version || v === version + '.0';

export async function probeSetup({year, hot = false, offline = false, env = {}}) {
  if (![2025, 2026, 2027].includes(year)) throw new Error('Unsupported Revit year');
  const entry = hot ? 'revit-custom-hot.mjs' : 'revit-custom.mjs';
  // Use only SDK defaults and the selected package. Do not inherit a different checkout's
  // bridge, profile, worker or arbitrary client command from the caller's environment.
  const transport = new StdioClientTransport({
    command:process.execPath, args:[path.join(import.meta.dirname,entry)],
    cwd:import.meta.dirname, stderr:'ignore', env
  });
  const client = new Client({name:'revit-setup-probe',version});
  const report = {scope:'fresh-stdio', entry, version, mcp:false, facade:false, visibleTools:null,
    onDemand:false, mcpHot:false, bridge:offline ? 'skipped' : 'not_checked', loadedVersion:null,
    nativeHot:null, nativeHost:null, failure:null};
  let step = 'initialize';
  async function call(name, args = {}) {
    step = name;
    const result = await client.callTool({name,arguments:args},undefined,options);
    if (result.isError) throw new Error('Tool failed');
    return JSON.parse(result.content[0].text);
  }
  try {
    await client.connect(transport,options);
    const info = client.getServerVersion();
    if (info?.name !== 'revit-custom' || info.version !== version) throw new Error('Server mismatch');
    step = 'tools/list';
    const {tools} = await client.listTools({},options);
    report.visibleTools = tools.length;
    report.mcp = true;
    const profile = await call('revit_toolsets',{action:'list'});
    report.mcpHot = profile.mcpHotReload?.enabled === true && profile.mcpHotReload.workerPid > 0
      && !profile.mcpHotReload.lastReloadError;
    const name = 'revit_delivery_readiness';
    report.facade = profile.schemaMode === 'facade' && !tools.some(t => t.name === name);
    const search = await call('revit_toolsets',{action:'search',query:name});
    if (!search.matches.some(t=>t.name===name && t.readOnly)) throw new Error('Missing read-only tool');
    const desc = await call('revit_describe_tool',{name});
    if (desc.name!==name || desc.annotations?.readOnlyHint!==true || desc.inputSchema?.type!=='object')
      throw new Error('Unexpected schema');
    // An empty synthetic evidence set must report unknowns; no model or files are queried.
    const result = await call('revit_call_tool',{name,arguments:{scopeDigest:'a'.repeat(64),revision:1}});
    if (!(result.totals?.unknown>0)) throw new Error('Unexpected receipt');
    report.onDemand = true;
    if (offline) return report;

    report.bridge = 'unavailable';
    const {targets} = await call('revit_target_list');
    const active = targets.filter(t=>t.status === 'active');
    const matches = active.filter(t=>t.revitYear===year && t.targetId && t.processStartUtc);
    if (matches.length !== 1) {
      if (matches.length>1) report.bridge = 'ambiguous';
      else if (active.length) report.bridge = 'year_unverified';
      return report;
    }
    const target = matches[0];
    // The binding lifetime is this probe only. Refuse a restarted/reused PID.
    const {boundTarget} = await call('revit_target_switch',{targetId:target.targetId});
    if (boundTarget?.processStartUtc!==target.processStartUtc || boundTarget.targetId!==target.targetId)
      throw new Error('Target changed');
    const health = await call('revit_bridge_health');
    if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(health.loadedVersion)) throw new Error('No version');
    report.loadedVersion = health.loadedVersion;
    report.nativeHost = health.hotReloadHostAvailable===true;
    report.nativeHot = report.nativeHost && health.hotReloadReady===true;
    report.bridge = matchesVersion(health.loadedVersion) && !health.staleServer?.stale ? 'verified' : 'version_mismatch';
    if (health.partialWriteGate?.armed || health.idempotencyLedger?.inDoubtCount>0) report.bridge='review_required';
  } catch {
    report.failure = step;
  } finally {
    await client.close();
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2);
  const env={};
  if (process.env.REVIT_AUTO_MCP_HOT_RELOAD !== undefined)
    env.REVIT_AUTO_MCP_HOT_RELOAD=process.env.REVIT_AUTO_MCP_HOT_RELOAD;
  const status=await probeSetup({year:Number(args[0]),hot:args.includes('--hot'),offline:args.includes('--offline'),env});
  console.log(JSON.stringify(status));
}
