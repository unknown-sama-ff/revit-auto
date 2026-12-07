import test from 'node:test';
import assert from 'node:assert/strict';
import {previewParameterImport,exportParameterTable} from '../parameter-import.mjs';
import {parseDelimited} from '../imports.mjs';

const pin={documentIdentity:'test-document',expectedRevision:3};
function bridge(resolve){
 const calls=[];
 return {calls,call:async(method,payload)=>{
  calls.push({method,payload});
  if(method==='revit.context.get')return {active:true,document:{identity:pin.documentIdentity,revision:3,path:'',isModified:false}};
  if(method==='revit.parameter_table.resolve')return {rows:resolve.map(matches=>({matches}))};
  if(method==='revit.parameter_table.export')return {key:'UniqueId',rows:[{selector:'unique-a',parameter:'Comments',valueJson:'"quoted, text"'}]};
  if(method==='revit.plan.create')return {planId:'test-plan',status:'pending',documentIdentity:pin.documentIdentity,documentRevision:3};
  throw Error(method);
 }};
}

test('CSV keys resolve on the pinned model; only reviewed numeric IDs enter the plan',async()=>{
 const fake=bridge([[42],[43]]);
 const rows=parseDelimited('Mark,UniqueId,ElementId,parameter,valueJson\nM-A,,,Comments,"""mark"""\n,unique-a,,Comments,"""unique"""\n,,44,Comments,2',',');
 const result=await previewParameterImport({...pin,input:{rows}},fake.call);
 assert.equal(result.planCreated,true);
 const resolution=fake.calls.find(x=>x.method==='revit.parameter_table.resolve').payload;
 assert.deepEqual(resolution,{...pin,rows:[{kind:'Mark',value:'M-A'},{kind:'UniqueId',value:'unique-a'}]});
 const plan=fake.calls.find(x=>x.method==='revit.plan.create').payload;
 assert.deepEqual(plan.operations.map(x=>x.elementId),[42,43,44]);
 assert.ok(plan.operations.every(x=>!Object.hasOwn(x,'Mark')&&!Object.hasOwn(x,'UniqueId')));
});

test('missing and ambiguous selectors report row errors without creating a partial plan',async()=>{
 const fake=bridge([[],[11,12]]);
 const result=await previewParameterImport({...pin,input:{rows:[
  {Mark:'missing',parameter:'Comments',value:'x'},{Mark:'ambiguous',parameter:'Comments',value:'y'}
 ]}},fake.call);
 assert.deepEqual(result.issues.map(x=>[x.row,x.field]),[[2,'Mark'],[3,'Mark']]);
 assert.equal(result.planCreated,false);
 assert.ok(fake.calls.every(x=>x.method!=='revit.plan.create'));
});

test('read-only export round trips the CSV with explicit quoting',async()=>{
 const fake=bridge([]);
 const output=await exportParameterTable({...pin,key:'UniqueId',elementIds:[42],parameters:['Comments']},fake.call);
 assert.equal(output.readOnly,true);
 assert.deepEqual(parseDelimited(output.csv,',').map(row=>({...row})),[{UniqueId:'unique-a',parameter:'Comments',valueJson:'"quoted, text"'}]);
 assert.deepEqual(fake.calls.map(x=>x.method),['revit.context.get','revit.parameter_table.export','revit.context.get']);
});

