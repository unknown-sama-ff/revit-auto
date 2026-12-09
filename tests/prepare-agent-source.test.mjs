import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';

const checkout=path.resolve(import.meta.dirname,'..');
const run=promisify(execFile);
const required=[
 'mcp/local-family-scan.mjs','mcp/native-model-export.mjs','mcp/native-036-input.mjs','mcp/tests/native-036.test.mjs',
 'v27/FlushTerminalFamilyService.cs',
 ...['MepSystemTypeConfig','MepCurveEndpointNudge','MepSlopedPipe','MepCurveResize','MepRoutingPreferences','MepPenetrationSleeves'].flatMap(n=>['Rules','Service'].map(k=>'v27/'+n+k+'.cs')),
 ...['FlushTerminalFamily','MepCurveEndpointNudge','MepPenetrationSleevesRules','MepRoutingPreferencesRules','MepSlopeResize','MepSystemTypeConfig'].map(n=>'tests/CoreTests/'+n+'Tests.cs'),
 'tests/prepare-agent-source.test.mjs'
];

test('public agent-source preparation includes every v0.3.6 source and validates file integrity',async t=>{
 let out=checkout;
 try{
   await fs.access(path.join(checkout,'tools','prepare-agent-source.mjs'));
   const temp=await fs.mkdtemp(path.join(os.tmpdir(),'agent-source-v036-'));
   t.after(()=>fs.rm(temp,{recursive:true,force:true}));
   out=path.join(temp,'public');
   const {stdout}=await run(process.execPath,['tools/prepare-agent-source.mjs','--out',out],{cwd:checkout,maxBuffer:1024*1024});
   assert.equal(JSON.parse(stdout).publicationPerformed,false);
 }catch(e){if(e.code!=='ENOENT')throw e;}
 const inv=JSON.parse(await fs.readFile(path.join(out,'agent-source-manifest.json'),'utf8'));
 assert.equal(inv.publicationPerformed,false);
 const entries=new Map(inv.files.map(f=>[f.path,f]));
 for(const name of required){
   assert.ok(entries.has(name),name);
   const bytes=await fs.readFile(path.join(out,name));
   assert.equal(createHash('sha256').update(bytes).digest('hex'),entries.get(name).sha256,name);
   assert.doesNotMatch(bytes.toString('utf8'),/[A-Z]:[\\/]+(?:Users|Desktop)[\\/]/i,name);
 }
});
