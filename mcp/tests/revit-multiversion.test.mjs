import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {powershellArgs, powershellExe} from './powershell.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const read = name => fs.readFileSync(path.join(root,name),'utf8');
const quote = s => "'" + s.replaceAll("'","''") + "'";
const shell = process.platform === 'win32' ? powershellExe : 'pwsh';
const helper = read('v27/deployment.ps1');

test('F14: build, registration, hot host and core agree on the three supported SDKs', () => {
  for (const name of ['build-v27.ps1','install-v27.ps1','dev-hot-reload.ps1','install-codex-revit-custom.ps1','v27/deployment.ps1']) {
    const script = read(name);
    assert.match(script,/\[ValidateSet\('2025','2026','2027'\)\]\[string\]\$RevitYear\s*=\s*'2027'/,name);
    assert.doesNotMatch(script,/ValidateSet\([^)]*202[34]/);
  }
  for (const name of ['v27/RevitAutoV27.csproj','v27-hotload/RevitAutoV27.HotHost.csproj']) {
    const project = read(name);
    assert.doesNotMatch(project,/net48|202[34]|PackageReference/);
    assert.match(project,/Unsupported RevitYear/);
    assert.match(project,/<TreatWarningsAsErrors>true<\/TreatWarningsAsErrors>/);
    for (const year of [2025,2026,2027]) {
      assert.ok(project.includes("RevitApiMajor Condition=\"'$(RevitYear)' == '"+year+"'\">"+(year-2000)+"</RevitApiMajor>"));
      assert.ok(project.includes('$(REVIT_'+year+'_INSTALL_DIR)'));
      assert.ok(project.split('\n').some(line=>line.includes('<TargetFramework ') && line.includes("'"+year+"'") &&
        line.includes(year === 2027 ? 'net10.0-windows' : 'net8.0-windows')));
    }
  }
  assert.ok(read('v27/RevitAutoV27.csproj').includes('net8.0-windows-revit$(RevitYear)'));
  assert.ok(read('v27-hotload/RevitAutoV27.HotHost.csproj').includes('host-revit$(RevitYear)'));
  assert.ok(read('install-v27.ps1').includes('host-revit$RevitYear'));
  for(const name of ['install-v27.ps1','dev-hot-reload.ps1']) assert.ok(read(name).includes('hot-dev-revit$RevitYear'));
  assert.ok(read('dev-hot-reload.ps1').includes('hot-reload-$RevitYear.trigger'));
  assert.ok(helper.includes("foreach($name in @('RevitAPI','RevitAPIUI'))"));
  assert.ok(read('install-v27.ps1').includes('Assert-V27Dll $root $AssemblyPath $RevitYear'));
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ra-multi-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  for (const name of ['install-v27.ps1','v27/deployment.ps1','v27/RevitAutoV27.csproj']) {
    fs.mkdirSync(path.dirname(path.join(dir,name)),{recursive:true});
    fs.copyFileSync(path.join(root,name),path.join(dir,name));
  }
  const runtime=path.join(dir,'runtime');
  fs.mkdirSync(runtime);
  const token='synthetic-fixture-'.repeat(3);
  const put=(name,data)=>fs.writeFileSync(path.join(runtime,name),typeof data==='string'?data:JSON.stringify(data));
  const record=(pid,port,revitYear=2026)=>({
    schemaVersion:1,pid,revitYear,port,token,targetId:'revit-'+revitYear+'-'+pid,
    processStartUtc:'2026-02-01T01:00:00.1234001Z',startedUtc:'2026-02-01T01:00:01Z'
  });
  const dry=(year=2026,exe=shell)=>{
    const script="$ErrorActionPreference='Stop'; $env:APPDATA="+quote(dir)+"; & "+
      quote(path.join(dir,'install-v27.ps1'))+" -DryRun -RevitYear "+year+" -RevitInstallDir "+quote(dir);
    const result=spawnSync(exe,powershellArgs(script),{cwd:dir,encoding:'utf8',timeout:20000});
    assert.ok(!(result.stdout+result.stderr).includes(token));
    assert.equal(result.status,0,result.stderr||result.error?.message);
    assert.doesNotMatch(result.stdout,/"token"/i);
    return JSON.parse(result.stdout);
  };
  return {dir,runtime,token,put,record,dry};
}

test('F14: dry-run selects only well-formed same-year F3 registrations, no secrets, writes or TCP probes',async t=>{
  const {dir,runtime,token,put,record,dry}=fixture(t);
  let connections=0;
  const server=net.createServer(socket=>{connections++;socket.destroy()});
  t.after(()=>server.close());
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  const {port}=server.address();
  const unused=net.createServer();
  await new Promise((ok,fail)=>unused.once('error',fail).listen(0,'127.0.0.1',ok));
  const closedPort=unused.address().port;
  await new Promise(ok=>unused.close(ok));
  put('bridge.json',{port,token});
  put('bridge-2026-101.json',record(101,port));
  put('bridge-2026-102.json',{...record(102,closedPort),startedUtc:'2026-02-01T01:00:00.1234002+00:00'});
  put('bridge-2025-103.json',record(103,closedPort,2025));
  const invalid=[
    r=>({...r,pid:100}),r=>({...r,targetId:'wrong'}),r=>({...r,port:String(port)}),
    r=>({...r,token:' '.repeat(41)}),r=>({...r,revitYear:2025}),r=>({...r,extra:true}),
    r=>({...r,startedUtc:'2026-02-01T01:00:00.1234000Z'}),r=>({...r,processStartUtc:'invalid'}),
    r=>JSON.stringify(r).replace('{','{"pid":'+r.pid+','),r=>JSON.stringify(r).slice(0,-2),
    r=>({...r,schemaVersion:2}),r=>({...r,port:65536})
  ];
  invalid.forEach((change,i)=>put('bridge-2026-'+(200+i)+'.json',change(record(200+i,port))));
  put('bridge-2026-301.json',record(301,port));
  fs.renameSync(path.join(runtime,'bridge-2026-301.json'),path.join(dir,'link-target'));
  // Junction tests below also run on machines without symlink privileges.
  let linked=0;
  try {fs.symlinkSync(path.join(dir,'link-target'),path.join(runtime,'bridge-2026-301.json'),'file');linked=1;}
  catch(err){if(process.platform!=='win32'||err.code!=='EPERM')throw err;}
  const snapshot=()=>fs.readdirSync(dir,{recursive:true}).sort().map(f=>[f,fs.lstatSync(path.join(dir,f)).mtimeMs]);
  const before=snapshot();
  const report=dry();
  assert.equal(report.dryRun,true);
  assert.deepEqual(report.bridgeDiagnostics,{
    source:'registry',registeredInstanceCount:2,listeningInstanceCount:1,invalidRegistrationCount:invalid.length+linked,
    instances:[{pid:101,targetId:'revit-2026-101',port,loopbackTcp:true},
      {pid:102,targetId:'revit-2026-102',port:closedPort,loopbackTcp:false}],
    legacy:{configured:true,loopbackTcp:true},listenerSnapshotAvailable:true,scanComplete:true
  });
  const other=dry(2025);
  assert.equal(other.bridgeDiagnostics.registeredInstanceCount,1);
  assert.equal(other.checks.find(c=>c.code==='bridge.loopbackTcp').ok,false);
  const missing=dry(2027);
  assert.equal(missing.bridgeDiagnostics.registeredInstanceCount,0);
  assert.equal(missing.checks.find(c=>c.code==='bridge.configuration').ok,false);
  if (process.platform==='win32' && shell!=='powershell.exe')
    assert.deepEqual(dry(2026,'powershell.exe').bridgeDiagnostics,report.bridgeDiagnostics);
  assert.deepEqual(snapshot(),before);
  await new Promise(ok=>setImmediate(ok));
  assert.equal(connections,0);
});

test('F14: legacy-only settings remain usable; a redirected runtime directory cannot count as a registration',t=>{
  const {dir,runtime,put,token,record,dry}=fixture(t);
  put('bridge.json',{port:33021,token});
  const legacy=dry();
  assert.equal(legacy.bridgeDiagnostics.source,'legacy');
  assert.equal(legacy.checks.find(c=>c.code==='bridge.configuration').ok,true);
  put('bridge-2026-1.json',record(1,33021));
  fs.renameSync(runtime,path.join(dir,'actual'));
  fs.symlinkSync(path.join(dir,'actual'),runtime,process.platform==='win32'?'junction':'dir');
  const linked=dry();
  assert.equal(linked.bridgeDiagnostics.registeredInstanceCount,0);
  assert.equal(linked.bridgeDiagnostics.scanComplete,false);
  assert.equal(linked.checks.find(c=>c.code==='bridge.configuration').ok,false);
});

// Windows PowerShell uses an isolated reflection-only reader. Generate metadata-only
// assemblies with synthetic references, no installed SDK, plugin or executable code.
test('F14: same-name hot host/core are both inspected; a relabelled core cannot pass on the host identity',t=>{
  assert.match(helper,/GetAssemblyReference\(\$handle\)/);
  assert.match(helper,/ReflectionOnlyLoad/);
  if(process.platform!=='win32')return; // no Desktop CLR on non-Windows hosts
  const base=path.join(root,'.tmp');
  fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,'verify-refs-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const script=`
    $ErrorActionPreference='Stop'
    . ${quote(path.join(root,'v27/deployment.ps1'))}
    function New-MetadataFixture([string]$Name,[int]$Major){
      $id=[Reflection.AssemblyName]::new('RevitAutoV27')
      $builder=[AppDomain]::CurrentDomain.DefineDynamicAssembly($id,'Save',${quote(dir)})
      $module=$builder.DefineDynamicModule('fixture',$Name)
      foreach($api in @('RevitAPI','RevitAPIUI')){
        $dep=[Reflection.AssemblyName]::new($api)
        $dep.Version=[Version]::new($Major,0,0,0)
        $assembly=[AppDomain]::CurrentDomain.DefineDynamicAssembly($dep,'Save',${quote(dir)})
        $type=$assembly.DefineDynamicModule('stub',$api+'.dll').DefineType('Stub','Public').CreateType()
        $null=$module.GetTypeToken($type)
      }
      $builder.Save($Name)
    }
    New-MetadataFixture host.dll 27
    New-MetadataFixture core.dll 27
    New-MetadataFixture wrong.dll 25
    $env:REVIT_AUTO_METADATA_FILE='preserve-this-value'
    Assert-V27ApiReferences ${quote(path.join(dir,'host.dll'))} 2027
    if ($env:REVIT_AUTO_METADATA_FILE -ne 'preserve-this-value') {throw 'metadata path leaked'}
    Assert-V27ApiReferences ${quote(path.join(dir,'core.dll'))} 2027
    try {Assert-V27ApiReferences ${quote(path.join(dir,'wrong.dll'))} 2027;throw 'wrong year accepted'}
    catch {if($_.Exception.Message -notlike 'Plugin must reference RevitAPI*'){throw}}
    if ($env:REVIT_AUTO_METADATA_FILE -ne 'preserve-this-value') {throw 'metadata path leaked on rejection'}
    exit 0
  `;
  const result=spawnSync('powershell.exe',powershellArgs(script),{cwd:dir,encoding:'utf8',timeout:50000});
  assert.equal(result.status,0,result.stderr||result.error?.message);
});
