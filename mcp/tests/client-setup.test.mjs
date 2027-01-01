import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {powershellArgs, powershellExe} from './powershell.mjs';
import {resolveCadConsole} from '../cad-console.mjs';
import {runCadWindow} from '../cad-preflight-window.mjs';
import {runCadPreflight} from '../cad-preflight.mjs';

const root=path.resolve(import.meta.dirname,'../..');
const windows=process.platform==='win32';
const shell=windows ? powershellExe : 'pwsh';
function profile(t) {
  const dir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ra user-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const env={...process.env,USERPROFILE:dir,APPDATA:path.join(dir,'AppData'),CODEX_HOME:path.join(dir,'.codex'),
    CLAUDE_CONFIG_DIR:path.join(dir,'.claude'),REVIT_AI_DWG_CONSOLE_PATH:path.join(dir,'absent','accoreconsole.exe')};
  const ps=(cmd,exe=shell)=>{
    const result=spawnSync(exe,powershellArgs("$ErrorActionPreference='Stop'; "+cmd),
      {cwd:root,env,timeout:30000,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr || result.error?.message || result.stdout);
    return result.stdout.trim();
  };
  return {dir,ps};
}

test('CAD selection preserves explicit overrides, cancellation and a missing optional installation',async()=>{
  const never=async()=>assert.fail('no discovery with explicit path');
  const env={REVIT_AI_DWG_CONSOLE_PATH:'env-path'};
  assert.equal(await resolveCadConsole('chosen',undefined,never,env),'chosen');
  assert.equal(await resolveCadConsole(undefined,undefined,never,env),'env-path');
  assert.equal(await resolveCadConsole(undefined,undefined,async()=>'found',{}),'found');
  await assert.rejects(resolveCadConsole(undefined,undefined,async()=>null,{}),{code:'missing_cad_console_path'});
  await assert.rejects(resolveCadConsole(null,AbortSignal.abort(),never,{}),{name:'AbortError'});
});

test('both DWG preflights use the resolver but JSON does not launch CAD discovery',async t=>{
  const {dir}=profile(t);
  const original=process.env.REVIT_AI_DWG_CONSOLE_PATH;
  delete process.env.REVIT_AI_DWG_CONSOLE_PATH;
  try {
    const filePath=path.join(dir,'dummy.dwg');
    const discovered=path.join(dir,'accoreconsole.exe');
    const inputs=[];
    const capture=async options=>{inputs.push(options.consolePath);throw new Error('stop-before-launch');};
    const deps={discoverCadConsole:async()=>discovered,permittedPath:async p=>p,runner:capture,runPreflightScript:capture,outputDirectory:dir};
    await assert.rejects(runCadPreflight({filePath,outputDirectory:dir,autoRecover:false},undefined,deps),/stop-before-launch/);
    await assert.rejects(runCadWindow({filePath},undefined,deps),/stop-before-launch/);
    assert.deepEqual(inputs,[discovered,discovered]);
    let discoveredForJson=false;
    await runCadPreflight({preflightData:{}},undefined,{discoverCadConsole:()=>{discoveredForJson=true;}}).catch(()=>{});
    assert.equal(discoveredForJson,false);
  } finally {
    if(original===undefined)delete process.env.REVIT_AI_DWG_CONSOLE_PATH;
    else process.env.REVIT_AI_DWG_CONSOLE_PATH=original;
  }
});

test('client registration supports both launchers and never replaces the other mode',t=>{
  const {dir,ps}=profile(t);
  for(const hot of [true,false]){
    const file=path.join(dir,String(hot)+'.toml');
    fs.writeFileSync(file,'# keep\n');
    const run=flag=>JSON.parse(ps("& ./install-codex-revit-custom.ps1 -Mode Install -ConfigPath '"+file.replaceAll("'","''")+"' "+(flag?'-HotReload':'')));
    const result=run(hot);
    assert.equal(result.status,'INSTALLED');
    assert.equal(path.basename(result.serverPath),hot?'revit-custom-hot.mjs':'revit-custom.mjs');
    const initial=fs.readFileSync(file,'utf8');
    assert.match(initial,/REVIT_AUTO_SCHEMA_MODE = "facade"/);
    assert.equal(run(!hot).status,'ALREADY_CONFIGURED');
    assert.equal(fs.readFileSync(file,'utf8'),initial);
  }
});

test('CAD candidate resolver handles non-system roots, ambiguity and an invalid override without executing files',t=>{
  const {ps}=profile(t);
  const result=JSON.parse(ps([
    '. ./scripts/find-cad-console.ps1',
    'function Get-CadInstallDirectories { "F:\\Vendor\\CAD-A"; "E:\\Other\\CAD-B" }',
    '$invalid=Find-CadConsole',
    '$env:REVIT_AI_DWG_CONSOLE_PATH=$null',
    'function Get-CadVerifiedConsole($File) { [pscustomobject]@{path=$File;version=if($File.StartsWith("F:")){[version]"26.1"}else{[version]"24.0"}} }',
    '$newest=Find-CadConsole',
    'function Get-CadVerifiedConsole($File) { [pscustomobject]@{path=$File;version=[version]"26.1"} }',
    '$ambiguous=Find-CadConsole',
    'function Get-CadVerifiedConsole($File) {}',
    '$missing=Find-CadConsole',
    '@($invalid,$newest,$ambiguous,$missing)|ConvertTo-Json -Compress'
  ].join(';')));
  assert.deepEqual(result.map(r=>r.status),['explicit_unverified','verified','ambiguous','not_found']);
  assert.match(result[1].path,/^F:.*accoreconsole\.exe$/);
  assert.equal(result[2].path,null);
});

if (windows) {
  test('doctor previews without writes, tests an isolated MCP and installs only explicitly selected skills',t=>{
    const {dir,ps}=profile(t);
    const command='& ./scripts/revit-doctor.ps1 -Offline -HotReload -Json';
    const preview=JSON.parse(ps(command+' -WhatIf -InstallSkillFor Codex,ClaudeCode,Cursor'));
    assert.equal(preview.preview,true);
    assert.equal(preview.mcp,null);
    assert.ok(preview.clients.every(c=>c.status==='would_install'));
    assert.ok(!fs.existsSync(path.join(dir,'.agents')));
    assert.ok(!fs.existsSync(path.join(dir,'.claude')));
    const installed=JSON.parse(ps(command+' -InstallSkillFor ClaudeCode,Cursor'));
    assert.equal(installed.mcpOk,true);
    assert.equal(installed.bridgeVerified,false);
    assert.equal(installed.mcp.mcpHot,true);
    assert.equal(installed.mcp.bridge,'skipped');
    assert.equal(installed.cad.status,'explicit_unverified');
    const [codex,claude,cursor]=installed.clients;
    assert.equal(codex.status,'absent');
    assert.ok(!fs.existsSync(codex.path));
    for(const item of [claude,cursor]){
      assert.equal(item.status,'installed');
      const text=fs.readFileSync(item.path,'utf8');
      assert.match(text,/^---\nname: revit-cad-auto-modeling\n/);
      assert.match(text,/file:.*skills\/revit-cad-auto-modeling\/SKILL\.md/);
    }
    fs.writeFileSync(claude.path,'# my skill\n');
    const next=JSON.parse(ps(command+' -InstallSkillFor Codex,ClaudeCode,Cursor'));
    assert.equal(next.requestedSkillsOk,false);
    assert.deepEqual(next.clients.map(x=>x.status),['installed','existing_preserved','installed']);
    assert.equal(fs.readFileSync(claude.path,'utf8'),'# my skill\n');
  });

  test('installation preview cannot install skills through a redirected directory',t=>{
    const {dir,ps}=profile(t);
    const other=path.join(dir,'other');
    fs.mkdirSync(other);
    fs.symlinkSync(other,path.join(dir,'.claude'),'junction');
    const text=ps('& ./scripts/install-revit2027.ps1 -WhatIf -HotReload -InstallSkillFor ClaudeCode,Codex');
    assert.match(text,/\[ClaudeCode\].*unsafe_path/);
    assert.match(text,/\[Codex\].*would_install/);
    const actual=JSON.parse(ps('& ./scripts/revit-doctor.ps1 -Offline -InstallSkillFor ClaudeCode -Json'));
    assert.equal(actual.clients.find(c=>c.client==='ClaudeCode').status,'unsafe_path');
    assert.ok(!fs.existsSync(path.join(dir,'.agents')));
    assert.deepEqual(fs.readdirSync(other),[]);
  });
}
