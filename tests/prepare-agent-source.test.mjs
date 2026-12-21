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
 'v27/RevitVersionCompatRules.cs','tests/CoreTests/RevitVersionCompatRulesTests.cs','mcp/tests/revit-multiversion.test.mjs',
 ...['ifc-step-syntax','ifc-step-reader','ifc-ids-xml','ifc-ids-validator'].map(n=>'mcp/'+n+'.mjs'),
 ...['ifc-step-syntax','ifc-step-reader','ifc-ids-validator'].map(n=>'mcp/tests/'+n+'.test.mjs'),
 ...['priority-join-planner','architecture-finish-site-input','sheet-pack','view-region-inspect'].map(n=>'mcp/'+n+'.mjs'),
 ...['architecture-finish-site','sheet-pack-and-legend','view-region-inspect'].map(n=>'mcp/tests/'+n+'.test.mjs'),
 ...['ArchitectureFinishAndSite','LegendGeneration','ViewRegionInspect'].flatMap(n=>[
   'v27/'+n+'Rules.cs','v27/'+n+'Service.cs','tests/CoreTests/'+n+'RulesTests.cs']),
 'mcp/local-family-scan.mjs','mcp/native-model-export.mjs','mcp/native-036-input.mjs','mcp/tests/native-036.test.mjs',
 'v27/FlushTerminalFamilyService.cs',
 ...['MepSystemTypeConfig','MepCurveEndpointNudge','MepSlopedPipe','MepCurveResize','MepRoutingPreferences','MepPenetrationSleeves'].flatMap(n=>['Rules','Service'].map(k=>'v27/'+n+k+'.cs')),
 ...['FlushTerminalFamily','MepCurveEndpointNudge','MepPenetrationSleevesRules','MepRoutingPreferencesRules','MepSlopeResize','MepSystemTypeConfig'].map(n=>'tests/CoreTests/'+n+'Tests.cs'),
 'tests/prepare-agent-source.test.mjs', 'docs/release-v0.3.9.md', 'docs/release-v0.4.0.md',
 'docs/release-v0.5.0.md','mcp/drawing-050.mjs','mcp/tests/drawing-050.test.mjs','mcp/mep-crossing-gap.mjs',
 'v27/AdaptiveDuctJunctionService.cs','v27/MepRouteTransactionGate.cs','v27/RefinedCoordinationRfi.cs',
 'mcp/drawing-040.mjs','mcp/drawing-040-input.mjs','mcp/drawing-040-policy.mjs','mcp/mep-clash-resolve.mjs',
 'mcp/tests/drawing-040.test.mjs','mcp/tests/mep-clash-resolve.test.mjs','tests/CoreTests/Drawing040RulesTests.cs',
 'v27/Drawing040Rules.cs','v27/Drawing040Source.cs','v27/Drawing040Projection.cs',
 'mcp/duct-terminal-adapter-plan.mjs', 'mcp/tests/duct-terminal-adapter-plan.test.mjs', 'mcp/tests/coordination-v039.test.mjs',
 ...['AutonomousFamilyPreference','BatchRollbackRules','ConnectDuctTerminalBranchService','CoordinationDevicePlacementService','MepCoordinationExecutionGuard','MepCoordinationExecutionRules','MepCoordinationPriorityRules','ModelingModePreference','QaCoordinationRules','QaCoordinationService','SplitAndOffsetMepRunService','SplitAndReduceDuctRunService'].map(n=>'v27/'+n+'.cs'),
 ...['BatchRollbackRules','MepCoordinationPriorityRules','QaCoordinationRules'].map(n=>'tests/CoreTests/'+n+'Tests.cs')
];

test('public agent-source preparation includes v0.3.6 through v0.5.0 reviewed sources and validates file integrity',async t=>{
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
