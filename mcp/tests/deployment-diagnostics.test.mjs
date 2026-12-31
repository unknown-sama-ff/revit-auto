import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {powershellArgs, powershellExe} from './powershell.mjs';

const root=path.resolve(import.meta.dirname,'../..');
const helper=fs.readFileSync(path.join(root,'v27/deployment.ps1'),'utf8');
const template=fs.readFileSync(path.join(root,'v27/RevitAutoV27.addin.example'),'utf8');
const quote=s=>"'"+s.replaceAll("'","''")+"'";

test('both installation entry points expose read-only diagnostics before any write',()=>{
 for(const name of ['install-v27.ps1','install-codex-revit-custom.ps1']){
  const source=fs.readFileSync(path.join(root,name),'utf8');
  assert.match(source,/if\(\$DryRun\)\{\s*(?:\. \(Join-Path [^\n]+\s*)?Get-V27EnvironmentReport [^\n]+\s*return\s*\}/);
 }
 assert.match(helper,/InstallationLocation/);
 assert.match(helper,/DriveType -ne 'Fixed'/);
 assert.match(helper,/Loopback/);
 assert.match(helper,/GetActiveTcpListeners/);
 assert.doesNotMatch(helper,/\.Connect(?:Async)?\(/);
});

test('dry-run reports invalid API, stale manifest, absent core and unreachable listener without installer side effects',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ra-dry-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 for(const f of ['install-v27.ps1','install-codex-revit-custom.ps1','v27/deployment.ps1','v27/RevitAutoV27.csproj']){
  fs.mkdirSync(path.dirname(path.join(dir,f)),{recursive:true});
  fs.copyFileSync(path.join(root,f),path.join(dir,f));
 }
 const token='fixture'.repeat(8);
 fs.mkdirSync(path.join(dir,'runtime'));
 fs.writeFileSync(path.join(dir,'runtime/bridge.json'),JSON.stringify({port:0,token}));
 const addin=path.join(dir,'Autodesk/Revit/Addins/2026/RevitAutoV27.addin');
 fs.mkdirSync(path.dirname(addin),{recursive:true});
 fs.writeFileSync(addin,template);
 const before=()=>fs.readdirSync(dir,{recursive:true}).sort().map(f=>[f,fs.statSync(path.join(dir,f)).isFile()?fs.readFileSync(path.join(dir,f),'utf8'):null]);
 const baseline=before();
 for(const f of ['install-v27.ps1','install-codex-revit-custom.ps1']){
  const script="$ErrorActionPreference='Stop'; $env:APPDATA="+quote(dir)+"; & "+quote(path.join(dir,f))+" -DryRun -RevitYear 2026 -RevitInstallDir "+quote(dir)+(f==='install-v27.ps1'?' -HotReload -RegisterCodex':' -Mode Install');
  const result=spawnSync(process.platform==='win32'?powershellExe:'pwsh',powershellArgs(script),{cwd:dir,encoding:'utf8',timeout:20000});
  assert.equal(result.status,0,result.stderr||result.error?.message);
  assert.ok(!result.stdout.includes(token));
  const report=JSON.parse(result.stdout);
  assert.equal(report.dryRun,true);
  assert.match(report.mcpInstallNote,/facade.*accoreconsole\.exe.*REVIT_AI_DWG_CONSOLE_PATH/);
  assert.equal(report.revitYear,'2026');
  assert.equal(report.ok,false);
  assert.ok(report.checks.length>=5);
  assert.ok(report.checks.every(check=>!check.ok && check.remedy));
  if(f==='install-v27.ps1') assert.ok(report.checks.some(check=>check.code==='hotload.core'));
  assert.deepEqual(before(),baseline);
 }
});
