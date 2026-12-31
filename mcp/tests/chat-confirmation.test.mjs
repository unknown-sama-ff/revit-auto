import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const root=path.resolve(import.meta.dirname,'../..');
test('backend commit contains no secondary model confirmation dialog',async()=>{
  const source=await fs.readFile(path.join(root,'v27/RevitCommandRouter.cs'),'utf8');
  assert.doesNotMatch(source,/TaskDialog|dialog\.Show\(/);
});
test('transaction warnings are captured and returned to chat instead of asking in Revit',async()=>{
  const router=await fs.readFile(path.join(root,'v27/RevitCommandRouter.cs'),'utf8');
  const kernel=await fs.readFile(path.join(root,'v27/UnifiedFailureKernel.cs'),'utf8');
  assert.match(kernel,/accessor\.DeleteWarning\(dismissable\)/);
  assert.match(kernel,/ProceedWithRollBack/);
  assert.match(router,/new UnifiedFailureKernel\(/);
  assert.match(router,/SetFailuresPreprocessor\(failureCapture\)/);
  assert.match(router,/warnings = .*failureCapture\.Messages/);
});
test('MCP keeps one chat approval and exposes optional exact BIM plan attestation',async t=>{
  const client=new Client({name:'chat-confirmation-contract',version:'1.0'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'mcp/revit-custom.mjs'), '--profile=full'],env:{REVIT_AI_EXECUTION_AUTHORIZATION:path.join(root,'work','manual-chat-contract-'+process.pid+'.json')},stderr:'pipe'}));
  const list=await client.listTools();
  for(const name of ['revit_plan_confirm','revit_import_commit']){
    const tool=list.tools.find(t=>t.name===name);
    assert.deepEqual(tool.inputSchema.required,['planId']);
    assert.deepEqual(Object.keys(tool.inputSchema.properties),['planId','approvedPlanId']);
    assert.equal(tool.inputSchema.properties.approvedPlanId.pattern,'^[a-f0-9]{32}$');
    assert.match(tool.description,/chat approval/i);
    assert.match(tool.description,/without.*Revit.*dialog/i);
  }
  const safety=await client.readResource({uri:'revit-custom://safety'});
  assert.match(safety.contents[0].text,/chat approval/i);
  assert.doesNotMatch(safety.contents[0].text,/defaults No/);
});
test('native batch status observes committed work only and keeps verification inside Undo group',async()=>{
  const source=await fs.readFile(path.join(root,'v27/RevitCommandRouter.cs'),'utf8');
  const group=source.indexOf('new TransactionGroup(doc, undoLabel)');
  const verification=source.indexOf('VerifyArchitecturePrimary("after-transaction-commit")', group);
  const assimilate=source.indexOf('group.Assimilate()',group);
  const record=source.indexOf('ConnectionStatus.RecordCommitted(doc, undoLabel',group);
  assert(group >= 0 && group < verification && verification < assimilate && assimilate < record);
  assert.match(source,/if \(group\.GetStatus\(\) == TransactionStatus\.Started\) group\.RollBack\(\)/);
});
test('recent-element modeless panel pins requests to the same batch and document',async()=>{
  const source=await fs.readFile(path.join(root,'v27/ConnectionStatus.cs'),'utf8');
  assert.match(source,/ExternalEvent\.Create\(new LocateRecent\(\)\)/);
  assert.doesNotMatch(source,/ShowDialog\s*\(|TaskDialog\.Show\s*\(/);
  assert.match(source,/!history\.Contains\(requested\)/);
  assert.match(source,/requested\.Identity != RevitCommandRouter\.Identity\(uiDoc\.Document\)/);
  assert.match(source,/requested\.UniqueIds\s*\.Select\(uid\s*=>\s*uiDoc\.Document\.GetElement\(uid\)\)\s*\.OfType<Element>\(\)\s*\.Where\(e\s*=>\s*e is not ElementType\)/);
  assert.match(source,/modelIds\s*=\s*matched\s*\.Where\(e\s*=>\s*e is not View && e\.get_BoundingBox\(null\) is not null\)/);
  assert.match(source,/Selection\.SetElementIds\(modelIds\)/);
  assert.match(source,/ShowElements\(modelIds\)/);
  assert.match(source,/matched\.OfType<View>\(\)\.FirstOrDefault\(v\s*=>\s*!v\.IsTemplate && v\.CanBePrinted\)/);
  assert.match(source,/RequestViewChange\(targetView\)/);
  assert.match(source,/RequestViewChange\(targetView\)[\s\S]{0,200}EnterCompactMode\(\)/);
});
