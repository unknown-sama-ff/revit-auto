import fs from 'node:fs/promises';
import path from 'node:path';

const instance = /^bridge-(20\d\d)-([1-9]\d{0,9})\.json$/;
const pipeInstance = /^pipe-(20\d\d)-([1-9]\d{0,9})\.json$/;
const validPipeName = name => typeof name==='string' && /^revit-auto-20\d\d-[1-9]\d{0,9}-[a-f0-9]{16}$/.test(name);
export function parseTransportMode(raw = process.env.REVIT_AUTO_TRANSPORT) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'pipe_preferred';
  const mode = String(raw).trim().toLowerCase();
  if (['pipe_preferred', 'pipe_only', 'tcp_only'].includes(mode)) return mode;
  throw failure('invalid_transport_mode', `Unsupported REVIT_AUTO_TRANSPORT "${raw}". Expected pipe_preferred, pipe_only, or tcp_only.`);
}
const validPid = pid => Number.isInteger(pid) && pid > 0 && pid <= 2147483647;
const validYear = year => Number.isInteger(year) && year >= 2025 && year <= 2099;
const targetId = (year,pid) => 'revit-'+year+'-'+pid;
const failure = (code,message,details) => Object.assign(new Error(message),{code,details});
const mismatch = () => failure('target_identity_mismatch','The original Revit process identity cannot be verified. List targets and explicitly switch before proceeding.');
const invalid = () => failure('invalid_bridge_settings','Invalid bridge settings. Run install-v27.ps1 first.');

// Date.parse alone truncates .NET ticks. Preserve all seven digits for PID reuse checks.
function utc(value) {
  const match = typeof value==='string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,7}))?(?:Z|\+00:00)$/.exec(value);
  if (!match) return null;
  const t = Date.parse(match[1]+'Z');
  if (!Number.isFinite(t) || t<=0 || new Date(t).toISOString().slice(0,19)!==match[1]) return null;
  return match[1]+'.'+(match[2]??'').padEnd(7,'0')+'Z';
}

function identity({targetId,pid,processStartUtc}) {
  return {targetId,pid,processStartUtc:utc(processStartUtc)};
}

function same(a,b) {
  return a.pid===b.pid && a.targetId===b.targetId && utc(a.processStartUtc)===utc(b.processStartUtc);
}

function validate(settings, fileName, raw) {
  if (!settings || typeof settings.token!=='string' || settings.token.length<40 ||
      !Number.isInteger(Number(settings.port)) || settings.port<1024 || settings.port>65535) throw invalid();
  const {token,port,pid,revitYear,startedUtc,processStartUtc} = settings;
  if (!fileName && !Object.hasOwn(settings,'targetId') && !Object.hasOwn(settings,'processStartUtc'))
    return {token,port:Number(port)};
  const keys=['schemaVersion','targetId','port','token','pid','processStartUtc','revitYear','startedUtc'];
  // JSON.parse keeps the last value on duplicate keys. This is a flat scalar
  // record: count separators outside strings before accepting it.
  const separators=raw.replace(/"(?:[^"\\]|\\.)*"/g,'').split(':').length-1;
  if (separators!==keys.length || Object.keys(settings).length!==keys.length || !keys.every(key=>Object.hasOwn(settings,key)) ||
      settings.schemaVersion!==1 || !validPid(pid) || !validYear(revitYear) ||
      (fileName && fileName!=='bridge-'+revitYear+'-'+pid+'.json') ||
      settings.targetId!==targetId(revitYear,pid) || !Number.isInteger(port) ||
      !/^[!-~]{40,512}$/.test(token) || !utc(startedUtc) || !utc(processStartUtc) ||
      utc(startedUtc)<utc(processStartUtc)) throw invalid();
  return {token,port,targetIdentity:identity(settings),revitYear};
}

async function checkDirectory(dir) {
  // lstat each ancestor instead of comparing realpath strings: Windows 8.3 aliases
  // expand to different paths but are not symbolic links or junctions.
  const absolute=path.resolve(dir);
  let current=path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep)) {
    current=path.join(current,part);
    const stat=await fs.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw invalid();
  }
}

async function readConfig(file,fileName) {
  let handle;
  try {
    await checkDirectory(path.dirname(file));
    const stats=await fs.lstat(file);
    if (!stats.isFile() || stats.size>65536) throw invalid();
    handle=await fs.open(file,'r');
    const opened=await handle.stat();
    if (!opened.isFile() || opened.ino!==stats.ino || opened.dev!==stats.dev || opened.size>65536) throw invalid();
    const content=(await handle.readFile('utf8')).replace(/^\uFEFF/,'');
    const after=await handle.stat();
    const current=await fs.lstat(file);
    if (!current.isFile() || current.ino!==opened.ino || current.dev!==opened.dev ||
        after.size!==opened.size || after.mtimeMs!==opened.mtimeMs || after.ino!==opened.ino) throw invalid();
    return validate(JSON.parse(content),fileName,content);
  } catch { throw invalid(); } // Never forward a JSON parser excerpt or path containing credentials.
  finally { await handle?.close(); }
}

function validateSwitch(input) {
  const keys=Object.keys(input??{}).sort().join(',');
  if ((keys==='reset' && input.reset===true) ||
      (keys==='targetId' && typeof input.targetId==='string' && /^revit-20\d\d-[1-9]\d{0,9}$/.test(input.targetId)) ||
      (validPid(input?.pid) && (keys==='pid' || (keys==='pid,revitYear' && validYear(input.revitYear))))) return;
  throw failure('invalid_target_selector','Use targetId, pid with optional revitYear, or reset: true.');
}

function verify(route, info) {
  const year=Number(info?.revitYear??info?.revitVersion??route.revitYear);
  if (!validYear(year) || (info?.revitVersion!==undefined && Number(info.revitVersion)!==year) ||
      !validPid(info?.pid) || !utc(info.processStartUtc) ||
      info.protocol!=='revit-auto-2027-v2' || info.targetId!==targetId(year,info.pid) ||
      !Array.isArray(info.features) || !info.features.includes('multi-instance-bridge-v1') ||
      (route.targetIdentity && !same(route.targetIdentity,info))) throw mismatch();
  route.targetIdentity=identity(info);
  route.revitYear=year;
}

function validatePipeDescriptor(settings, fileName, raw) {
  if (!settings || typeof settings.token!=='string' || !validPipeName(settings.pipeName)) throw invalid();
  const {token,pipeName,pid,revitYear,startedUtc,processStartUtc} = settings;
  const keys=['schemaVersion','targetId','pipeName','token','pid','processStartUtc','revitYear','startedUtc'];
  const separators=raw.replace(/"(?:[^"\\]|\\.)*"/g,'').split(':').length-1;
  if (separators!==keys.length || Object.keys(settings).length!==keys.length || !keys.every(key=>Object.hasOwn(settings,key)) ||
      settings.schemaVersion!==1 || !validPid(pid) || !validYear(revitYear) ||
      (fileName && fileName!=='pipe-'+revitYear+'-'+pid+'.json') ||
      settings.targetId!==targetId(revitYear,pid) ||
      !pipeName.startsWith(`revit-auto-${revitYear}-${pid}-`) ||
      !/^[!-~]{40,512}$/.test(token) || !utc(startedUtc) || !utc(processStartUtc) ||
      utc(startedUtc)<utc(processStartUtc)) throw invalid();
  return {token,pipeName,targetIdentity:identity(settings),revitYear};
}

async function readPipeDescriptor(file, fileName) {
  let handle;
  try {
    await checkDirectory(path.dirname(file));
    const stats=await fs.lstat(file);
    if (!stats.isFile() || stats.size>65536) return null;
    handle=await fs.open(file,'r');
    const opened=await handle.stat();
    if (!opened.isFile() || opened.ino!==stats.ino || opened.dev!==stats.dev || opened.size>65536) return null;
    const content=(await handle.readFile('utf8')).replace(/^\uFEFF/,'');
    return validatePipeDescriptor(JSON.parse(content),fileName,content);
  } catch { return null; }
  finally { await handle?.close(); }
}

const publicTarget = route => ({...route.targetIdentity,revitYear:route.revitYear,port:route.port,...(route.pipeName?{transport:parseTransportMode()==='tcp_only'?'tcp':'named_pipe'}:{})});
const unavailable = () => failure('target_unavailable','No verified Revit bridge matches the selection. Check revit_target_list.');

// One coordinator per MCP session. probe is the authenticated, bounded bridge.info transport.
export function createTargetRouter(runtimeDirectory,probe) {
  let bound=null, pinned=null, active=0, switching=false;
  const planOwners=new Map();

  async function catalog() {
    const explicit=process.env.REVIT_AI_CONFIG;
    if (explicit!==undefined) {
      if (!explicit.trim()) throw invalid();
      return {source:'explicit',files:[{file:path.resolve(explicit)}]};
    }
    let names;
    try {
      await checkDirectory(runtimeDirectory);
      names=(await fs.readdir(runtimeDirectory)).filter(n=>/^bridge-.*\.json$/i.test(n)).sort();
    } catch { throw invalid(); }
    if (names.length>256) throw failure('too_many_bridge_records','Too many instance records. Review runtime registrations.');
    if (!names.length) return {source:'legacy',files:[{file:path.join(runtimeDirectory,'bridge.json')}]};
    return {source:'registry',files:names.map(name=>({file:path.join(runtimeDirectory,name),name}))};
  }

  async function inspect({file,name},signal) {
    let route;
    try {
      if (name && !instance.test(name)) throw invalid();
      route=await readConfig(file,name);
      const transportMode=parseTransportMode();
      if (name && transportMode!=='tcp_only' && process.platform==='win32') {
        const pipeFileName=name.replace(/^bridge-/,'pipe-');
        if (pipeInstance.test(pipeFileName)) {
          const pipeDesc=await readPipeDescriptor(path.join(path.dirname(file),pipeFileName),pipeFileName);
          if (pipeDesc && route.targetIdentity && same(pipeDesc.targetIdentity,route.targetIdentity) && pipeDesc.token===route.token) {
            route.pipeName=pipeDesc.pipeName;
          }
        }
      }
      const info=await probe(route,signal);
      if (route.targetIdentity || info?.targetId || info?.processStartUtc) verify(route,info);
      else if (info?.protocol!=='revit-auto-2027-v2') throw mismatch();
      else if (validPid(info.pid)) route.legacyPid=info.pid;
      return {route,info,summary:{...publicTarget(route),status:'active',...(!route.targetIdentity?{legacy:true,pid:route.legacyPid}:{})}};
    } catch (error) {
      if (signal?.aborted) throw failure('bridge_cancelled','Target discovery was cancelled.');
      const reason=['target_identity_mismatch','invalid_bridge_settings'].includes(error?.code)?error.code:'unreachable';
      return {summary:{...(route?publicTarget(route):{}),status:'stale',reason}};
    }
  }

  async function discover(files,signal,selector) {
    if (selector) files=files.filter(({name})=>{
      if (!name) return true;
      const match=instance.exec(name);
      if (!match) return false;
      return selector.targetId ? targetId(match[1],match[2])===selector.targetId :
        Number(match[2])===selector.pid && (!selector.revitYear || Number(match[1])===selector.revitYear);
    });
    const result=[];
    for (let i=0;i<files.length;i+=8)
      result.push(...await Promise.all(files.slice(i,i+8).map(file=>inspect(file,signal))));
    return result;
  }

  async function list(signal) {
    const {source,files}=await catalog();
    const targets=(await discover(files,signal)).map(row=>row.summary);
    return {source,targets,boundTarget:bound && {...bound},pinnedTarget:pinned?.targetIdentity?{...pinned.targetIdentity}:null};
  }

  function select(rows, selector) {
    const matches=rows.filter(({summary:s})=>!selector || (selector.targetId
      ? s.targetId===selector.targetId : s.pid===selector.pid && (!selector.revitYear || s.revitYear===selector.revitYear)));
    const live=matches.filter(row=>row.route);
    if (live.length>1) throw failure('ambiguous_target','Multiple Revit instances are active. Use revit_target_switch first.',{
      candidates:live.map(({route})=>publicTarget(route))
    });
    if (!live.length) {
      if (matches.some(row=>row.summary.reason==='target_identity_mismatch')) throw mismatch();
      throw unavailable();
    }
    return live[0];
  }

  async function change(input, signal) {
    validateSwitch(input);
    if (active || switching) throw failure('target_busy','Finish active Revit requests before switching targets.');
    switching=true;
    try {
      if (input.reset) {
        bound=null; pinned=null;
      } else {
        const {files}=await catalog();
        const {route}=select(await discover(files,signal,input),input);
        if (!route.targetIdentity) throw mismatch();
        bound=route.targetIdentity; pinned=route;
      }
      return {boundTarget:bound && {...bound},reset:!bound};
    } finally { switching=false; }
  }

  async function scope(fn) {
    if (switching) throw failure('target_busy','A target switch is pending.');
    active++;
    try {return await fn();} finally {active--;}
  }

  async function resolve(signal) {
    const {source,files}=await catalog();
    if (source!=='registry' && !bound && !pinned?.targetIdentity) {
      const route=await readConfig(files[0].file);
      return {route,source};
    }
    const {route,info}=select(await discover(files,signal,bound),bound);
    return {route,info,source};
  }

  function confirm({route,source},info,planId) {
    if (route.targetIdentity || info?.targetId || info?.processStartUtc) verify(route,info);
    const compatible=other=>other.targetIdentity
      ? route.targetIdentity && same(other.targetIdentity,route.targetIdentity)
      : !route.targetIdentity && route.port===other.port && route.token===other.token && info.pid===other.legacyPid;
    if (pinned && !compatible(pinned)) throw mismatch();
    if (planId && planOwners.has(planId) && !compatible(planOwners.get(planId))) throw mismatch();
    if (!route.targetIdentity) route.legacyPid=info.pid;
    if (route.targetIdentity || source!=='explicit') pinned=route;
  }

  function remember(route,planId) {
    if (!planId || !route.targetIdentity) return;
    const previous=planOwners.get(planId);
    if (previous && !same(previous.targetIdentity,route.targetIdentity)) throw mismatch();
    planOwners.set(planId,{targetIdentity:route.targetIdentity});
  }

  return {list,change,scope,resolve,confirm,remember,
    pinnedIdentity:()=>pinned?.targetIdentity ? {...pinned.targetIdentity} : null};
}
