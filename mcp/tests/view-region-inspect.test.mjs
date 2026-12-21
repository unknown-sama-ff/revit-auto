import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {viewRegionInspectSchema,inspectVisualQaRegion} from '../view-region-inspect.mjs';

const args={documentIdentity:'fixture-doc',expectedRevision:4,viewId:123,region:{minU:0,minV:.2,maxU:.75,maxV:.95}};
const nativeReceipt={documentIdentity:'fixture-doc',documentRevision:4,viewId:123,region:args.region,
  mappedCropBoundsMm:{minX:0,minY:100,maxX:200,maxY:600},widthPixels:2048,heightPixels:1024,
  file:'exports/fixture/region.png',fileBytes:128,stateVerified:true,viewRestored:true,modelRevisionUnchanged:true,savedModel:false};
const toData=res=>JSON.parse(res.content[0].text);

test('normalized crop validates both dimensions, document pin and nested strict fields',()=>{
  assert.deepEqual(viewRegionInspectSchema.parse(args),args);
  assert(viewRegionInspectSchema.safeParse({...args,region:{minU:.95,minV:0,maxU:1,maxV:.05},pixelSize:4096,resolutionDpi:600}).success);
  for(const item of [{...args,answer:true},{...args,documentIdentity:'  '},{...args,viewId:0},
    {...args,expectedRevision:undefined},{...args,expectedRevision:-1},{...args,pixelSize:599},
    {...args,resolutionDpi:96},{...args,region:{...args.region,extra:1}},{...args,region:{...args.region,maxU:.049}},
    {...args,region:{...args.region,maxV:.249}}, {...args,region:{...args.region,maxV:1.01}},
    {...args,region:{...args.region,maxU:Infinity}}]) assert.equal(viewRegionInspectSchema.safeParse(item).success,false,JSON.stringify(item));
});
test('visual QA helper rejects an unverified or different native snapshot',async()=>{
  assert.equal(await inspectVisualQaRegion(args,async()=>nativeReceipt),nativeReceipt);
  for(const receipt of [{...nativeReceipt,viewRestored:false},{...nativeReceipt,stateVerified:false},
    {...nativeReceipt,documentRevision:5},{...nativeReceipt,viewId:2},{...nativeReceipt,savedModel:true},
    {...nativeReceipt,region:{...args.region,minU:.01}},{...nativeReceipt,mappedCropBoundsMm:{minX:0,minY:0,maxX:0,maxY:1}},{...nativeReceipt,widthPixels:0},{...nativeReceipt,fileBytes:12}])
    await assert.rejects(inspectVisualQaRegion(args,async()=>receipt),{code:'view_region_state_unverified'});
});

async function fixture(mode,fn){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'region-inspect-fixture-'));
  const token='region-fixture-token-'.repeat(3), calls=[];
  const socketServer=net.createServer(socket=>{
    socket.setEncoding('utf8');let input='';
    socket.on('data',chunk=>{
      input+=chunk; const end=input.indexOf('\n');
      if(end<0)return;
      const request=JSON.parse(input.slice(0,end)); input=input.slice(end+1);
      assert.equal(request.token,token);calls.push(request);
      let result;
      if(request.method==='revit.bridge.info')result={protocol:'revit-auto-2027-v2',confirmationMode:'chat',features:mode==='old'?[]:['view-region-inspect-v1','architecture-finish-site-v1','legend-from-families-v1']};
      else if(request.method==='revit.view.inspect_region'){
        if(mode==='dropped'){socket.destroy();return;}
        result=nativeReceipt;
      }else if(request.method==='revit.plan.create')result={status:'pending',planId:'synthetic-preview'};else result={document:{identity:'fixture-doc',revision:4}};
      socket.end(JSON.stringify({protocol:'revit-auto-2027-v2',ok:true,result})+'\n');
    });
  });
  const client=new Client({name:'region-inspect-fixture',version:'1.0'});
  try{
    await new Promise(resolve=>socketServer.listen(0,'127.0.0.1',resolve));
    const config=path.join(dir,'bridge.json');
    await fs.writeFile(config,JSON.stringify({port:socketServer.address().port,token}),'utf8');
    await client.connect(new StdioClientTransport({command:process.execPath,stderr:'pipe',
      args:[path.resolve(import.meta.dirname,'../revit-custom.mjs')],
      env:{REVIT_AI_CONFIG:config,REVIT_AUTO_SCHEMA_MODE:'direct',REVIT_AUTO_TOOL_PROFILE:'full'}}));
    await fn(client,calls);
  }finally{
    await client.close();
    await new Promise(resolve=>socketServer.close(resolve));
    await fs.rm(dir,{recursive:true,force:true});
  }
}
test('real stdio lists non-idempotent region evidence; old plugins reject before dispatch',async()=>{
  await fixture('old',async(client,calls)=>{
    const listed=(await client.listTools()).tools.find(t=>t.name==='revit_view_inspect_region');
    assert.equal(listed.annotations.readOnlyHint,true);
    assert.equal(listed.annotations.idempotentHint,false);
    assert.equal(listed.annotations.destructiveHint,false);
    assert.equal(listed.inputSchema.additionalProperties,false);
    const answer=await client.callTool({name:listed.name,arguments:args});
    assert.equal(answer.isError,true);
    assert.equal(toData(answer).code,'feature_not_loaded');
    assert(toData(answer).details.requiredFeatures.includes('view-region-inspect-v1'));
    assert(!calls.some(row=>row.method==='revit.view.inspect_region'));
  });
});
test('real stdio forwards pinned exact crop once and returns the verified receipt',async()=>{
  await fixture('new',async(client,calls)=>{
    const answer=await client.callTool({name:'revit_view_inspect_region',arguments:args});
    assert.notEqual(answer.isError,true,JSON.stringify(answer));
    assert.deepEqual(toData(answer),nativeReceipt);
    assert.deepEqual(calls.filter(row=>row.method==='revit.view.inspect_region').map(row=>row.params),[args]);
  });
});
test('socket loss after receipt of a region command never replays the PNG export',async()=>{
  await fixture('dropped',async(client,calls)=>{
    const answer=await client.callTool({name:'revit_view_inspect_region',arguments:args});
    assert.equal(answer.isError,true);
    assert.equal(calls.filter(row=>row.method==='revit.view.inspect_region').length,1);
  });
});

test('stdio validates explicit finish, split, excavation and legend plans before native transport',async()=>{
  const samples=[
    ['architecture-finish-site-v1',{operationType:'create_room_finishes',roomId:101,floorFinish:{floorTypeId:104}}],
    ['architecture-finish-site-v1',{operationType:'split_multilayer_wall',elementId:101,coreTypeId:102,finishLayers:[{side:'exterior',typeId:104}]}],
    ['architecture-finish-site-v1',{operationType:'split_multilayer_floor',elementId:101,coreTypeId:102,finishLayers:[{side:'bottom',typeId:104}]}],
    ['architecture-finish-site-v1',{operationType:'excavate_toposolid',toposolidId:101,cutterElementId:104}],
    ['legend-from-families-v1',{operationType:'create_family_legend',sourceLegendViewId:101,templateComponentId:104,newLegendName:'Reviewed legend',familyTypeIds:[105]}]
  ];
  for(const mode of ['old','new'])await fixture(mode,async(client,calls)=>{
    for(const [feature,operation] of samples){
      const answer=await client.callTool({name:'revit_plan_create',arguments:{
        summary:'Reviewed native operation',documentIdentity:'fixture-doc',expectedRevision:4,operations:[operation]
      }});
      const data=toData(answer);
      if(mode==='old'){
        assert.equal(answer.isError,true);
        assert.equal(data.code,'feature_not_loaded');
        assert(data.details.requiredFeatures.includes(feature));
      }else{
        assert.notEqual(answer.isError,true,JSON.stringify(data));
        assert.equal(data.status,'pending');
      }
    }
    assert.deepEqual(calls.filter(row=>row.method==='revit.plan.create').map(row=>row.params.operations),
      mode==='old'?[]:samples.map(([,operation])=>[operation]));
  });
});
