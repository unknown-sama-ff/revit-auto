import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildDrawingProfile, queryCadSpatial, clusterCadText } from '../cad-spatial-query.mjs';

async function fixture(t,rows) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'geometry-'));
  const prev = process.env.REVIT_AI_IMPORT_ROOTS;
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  t.after(async () => {
    if (prev === undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = prev;
    await fs.rm(dir,{recursive:true,force:true});
  });
  const geometryJsonlPath = path.join(dir,'geometry.jsonl');
  const raw = '\uFEFF'+rows.map(row => JSON.stringify(row)).join('\r\n');
  await fs.writeFile(geometryJsonlPath,raw);
  return {dir,raw,source:{geometryJsonlPath}};
}
const rows = [
  {t:'XREF',blockName:'Ref',xrefPath:'sample.dwg',flags:4},
  {t:'INSERT',h:'A',b:'*U8',effectiveBlockName:'Pump',p:[0,0],l:'Plant',a:[{value:'pump note'}]},
  {t:'LINE',h:'A',l:'Plant',p1:[-1,0],p2:[4,0]},
  {type:'TEXT',handle:'B',text:'南',point:{x:3,y:5},layer:'Note',height:2},
  {t:'MTEXT',h:'C',v:'Unit',p:[9,7],ht:4,l:'Note'},
  {t:'CIRCLE',h:'D',p:[20,20],r:1,l:'Plant'},
  {t:'LINE',h:'E',l:'Local',measurementSpace:'block_local',p1:[900,900],p2:[800,800]},
  {t:'TEXT',h:'F',l:'Paper',v:'PAPER',ht:99,p:[-99,-99],layout:'Layout1'},
  {t:'DXF_RAW',entityType:'HATCH',h:'G',numericGroups:[[92,2],[72,0],[73,1],[93,3],[10,[0,0]],[10,[4,0]],[10,[2,3]]]},
  {t:'LEADER',h:'H',v:'WATER',leaderLines:[[[4,1],[17,9]]],textPoint:[18,10]}
];
const box = { minX:-1,minY:0,maxX:21,maxY:21 };

test('profile hashes exact BOM/CRLF bytes once, unions handles, counts dynamic names and excludes non-model extents',async t=>{
  const {raw,source} = await fixture(t,rows);
  const p = await buildDrawingProfile({...source,topN:2});
  assert.deepEqual(p.snapshotDigest,{sha256:createHash('sha256').update(raw).digest('hex'),bytes:Buffer.byteLength(raw),lines:10});
  assert.equal(p.totalEntities,9);
  assert.equal(p.spatialEntityCount,6);
  assert.deepEqual(p.boundingBox,box);
  assert.deepEqual(p.topBlocks,[{name:'Pump',count:1}]);
  assert.deepEqual(p.topLayers[0],{name:'Plant',count:3});
  assert.equal(p.topTypes.length,2);
  assert.equal(p.xrefs.unresolved,1);
  assert.deepEqual(p.textHeight,{count:2,min:2,median:3,max:4});
  assert.deepEqual(p.recommendedGrid,{xBands:1,yBands:1});
  assert.equal(await fs.readFile(source.geometryJsonlPath,'utf8'),raw);
});

test('bbox intersects rather than contains, X/Y bands partition records once, raw and effective filters compose',async t=>{
  const {source} = await fixture(t,rows);
  const query = options => queryCadSpatial({...source,...options});
  const all = await query({bbox:box});
  assert.equal(all.totalMatched,7);
  for (const axis of ['x','y']) {
    const parts = await Promise.all([0,1,2].map(index => query({band:{axis,index,total:3}})));
    assert.deepEqual(parts.flatMap(p=>p.items).length,7);
    const keys = items=>items.map(row=>JSON.stringify(row)).sort();
    assert.deepEqual(keys(parts.flatMap(p=>p.items)),keys(all.items));
  }
  await assert.rejects(query({bbox:box,band:{axis:'x',index:0,total:2}}));
  await assert.rejects(query({band:{axis:'y',index:2,total:2}}));
  await assert.rejects(query({bbox:{...box,maxX:-2}}));
  assert.equal((await query({bbox:{minX:2,minY:1,maxX:2,maxY:1},types:['HATCH']})).items[0].h,'G');
  assert.equal((await query({layers:['note'],types:['mtext'],textQuery:'nIt'})).items[0].h,'C');
  assert.equal((await query({blockNames:['*u8'],textQuery:'NoTe'})).totalMatched,1);
  assert.equal((await query({blockNames:['pUMP']})).totalMatched,1);
  assert.equal((await query({types:['XREF']})).totalMatched,1);
  // Real cad-preflight INSERT attributes use { tag, val } in addition to { value }
  const {source: valSource} = await fixture(t, [
    {t:'INSERT',h:'T1',b:'TITLEBLOCK',p:[0,0],l:'TITLE',a:[{tag:'图名',val:'三层梁平法施工图'}]}
  ]);
  assert.equal((await queryCadSpatial({...valSource, textQuery:'三层梁平法'})).totalMatched, 1);
});

test('signed pagination returns every matching record; bit flips, stale files, foreign sessions and query edits fail closed',async t=>{
  const {raw,source} = await fixture(t,rows);
  const opts = {...source,bbox:box,limit:2};
  const first = await queryCadSpatial(opts), cursor = first.nextCursor;
  const all = [...first.items];
  let page = first;
  while (page.truncated) {
    page = await queryCadSpatial({...opts,cursor:page.nextCursor});
    assert(page.returnedCount <= 2 && page.returnedCount > 0);
    all.push(...page.items);
  }
  assert.equal(page.nextCursor,null);
  assert.deepEqual(all,(await queryCadSpatial({...source,bbox:box})).items);
  const invalid = {code:'stale_or_invalid_cursor'};
  const edited = cursor.slice(0,-1)+(cursor.endsWith('a')?'b':'a');
  for (const change of [{limit:3},{types:['LINE']},{cursor:edited},{cursor:'broken'}])
    await assert.rejects(queryCadSpatial({...opts,cursor,...change}),invalid);
  const other=new Client({name:'independent-cad-cursor-session',version:'1.0'});
  try {
    await other.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs')],
      stderr:'pipe',env:{REVIT_AI_IMPORT_ROOTS:path.dirname(source.geometryJsonlPath),
        REVIT_AI_CONFIG:path.join(path.dirname(source.geometryJsonlPath),'unused.json'),
        REVIT_AUTO_TOOL_PROFILE:'full',REVIT_AUTO_SCHEMA_MODE:'direct'}}));
    const reply=await other.callTool({name:'revit_cad_query',arguments:{...opts,cursor}});
    assert.equal(reply.isError,true);
    assert.equal(JSON.parse(reply.content[0].text).code,invalid.code);
  } finally { await other.close(); }
  await fs.writeFile(source.geometryJsonlPath,raw.replace('Unit','unit'));
  await assert.rejects(queryCadSpatial({...opts,cursor}),invalid);
  await fs.writeFile(source.geometryJsonlPath,'{');
  await assert.rejects(queryCadSpatial({...opts,cursor}),invalid);
  await assert.rejects(queryCadSpatial(source),{code:'invalid_cad_record'});
});

test('cluster modes use drawing heights, filter before grouping and preserve deterministic reading order and offsets',async t=>{
  const {source} = await fixture(t,[
    {t:'MLEADER',h:'B',v:'B',l:'a',textPoint:[6,10],p:[900,800]},
    {t:'TEXT',h:'A',v:'A',ht:2,l:'a',p:[0,10]},
    {t:'ATTRIB',h:'D',v:'D',ht:2,l:'a',p:[19,9]},
    {t:'MTEXT',h:'C',v:'C',l:'a',p:[0,9]},
    {t:'LEADER',h:'E',v:'E',l:'b',leaderLines:[[[50,15],[100,15]]]},
    {t:'TEXT',h:'F',v:'F',l:'a',p:[900,900]},
    {t:'TEXT',h:'G',v:'G',l:'a',p:[0,9],space:'paper'},
    {t:'TEXT',h:'H',v:'H',l:'a',p:[null,9]}
  ]);
  const options = {...source,bbox:box,layers:['a']};
  const run = mode => clusterCadText({...options,mode});
  const profiles = await Promise.all(['weak','normal','strong'].map(run));
  assert.deepEqual(profiles.map(p=>p.totalClusters),[3,2,1]);
  assert.equal(profiles[1].fallbackTextHeight,2);
  assert.equal(profiles[2].items[0].text,'A\nB\nC\nD');
  assert.equal(profiles[2].items[0].mainLayer,'a');
  assert.deepEqual(profiles[2].items[0].bbox,{minX:0,minY:9,maxX:19,maxY:10});
  assert.deepEqual(profiles[2],await run('strong'));
  assert.deepEqual((await clusterCadText({...options,limit:1,offset:1})).items,profiles[1].items.slice(1));
  assert.equal((await clusterCadText({...options,fallbackTextHeight:0.1})).totalClusters,4);
  assert.equal((await clusterCadText({...source,layers:['b']})).items[0].text,'E');
});

test('import roots, linked directories, oversized inputs and incomplete manifests fail closed',async t=>{
  const {dir,source,raw} = await fixture(t,rows);
  const sub = path.join(dir,'cad-preflight-'+'f'.repeat(32));
  await fs.mkdir(sub);
  const geometryJsonlPath = path.join(sub,'geometry.jsonl');
  await fs.copyFile(source.geometryJsonlPath,geometryJsonlPath);
  await assert.rejects(buildDrawingProfile({geometryJsonlPath}),{code:'cad_geometry_incomplete'});
  const receipt = {status:'cad-preflight-complete-review-logs',consoleExitCode:0,
    artifacts:{'geometry.jsonl':{bytes:Buffer.byteLength(raw),sha256:createHash('sha256').update(raw).digest('hex')}}};
  await fs.writeFile(path.join(sub,'manifest.json'),JSON.stringify(receipt));
  assert.equal((await buildDrawingProfile({geometryJsonlPath})).totalEntities,9);
  await fs.writeFile(geometryJsonlPath,raw.replace('Unit','UNIT'));
  await assert.rejects(queryCadSpatial({geometryJsonlPath}),{code:'cad_geometry_incomplete'});
  const link = path.join(dir,'alias');
  await fs.symlink(sub,link,process.platform === 'win32'?'junction':'dir');
  await assert.rejects(queryCadSpatial({geometryJsonlPath:path.join(link,'geometry.jsonl')}),{code:'cad_path_alias'});
  await fs.truncate(geometryJsonlPath,20*1024*1024+1);
  await assert.rejects(clusterCadText({geometryJsonlPath}),/20 MB/);
  process.env.REVIT_AI_IMPORT_ROOTS = sub;
  await assert.rejects(queryCadSpatial(source),/outside/);
});

test('streamed giant rows are explicitly summarized, not silently omitted; page sizes stay bounded',async t=>{
  const {source} = await fixture(t,[{t:'TEXT',v:'中'.repeat(88000),p:[1,2]},...rows]);
  const result = await queryCadSpatial({...source,limit:1});
  assert.equal(result.items[0].truncated,true);
  assert.equal(result.items[0].line,1);
  assert.equal(result.returnedCount,1);
  assert.equal(result.truncated,true);
  await assert.rejects(queryCadSpatial({...source,limit:201}));
  await assert.rejects(queryCadSpatial({...source,limit:0}));
});

test('real stdio MCP: CAD tools are read-only, strict, and work without a live bridge',async t=>{
  const {dir,source} = await fixture(t,rows);
  const client = new Client({name:'spatial-test',version:'1.0.0'});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[path.resolve(import.meta.dirname,'../revit-custom.mjs')],stderr:'pipe',
      env:{REVIT_AI_IMPORT_ROOTS:dir,REVIT_AI_CONFIG:path.join(dir,'unused.json'),
        REVIT_AI_EXECUTION_AUTHORIZATION:path.join(dir,'unused-policy.json'),
        REVIT_AUTO_SCHEMA_MODE:'direct',REVIT_AUTO_TOOL_PROFILE:'cad_modeling'}}));
    const tools = (await client.listTools()).tools;
    for (const [name,field] of [['revit_cad_profile','totalEntities'],['revit_cad_query','totalMatched'],['revit_cad_cluster_text','totalClusters']]) {
      const tool = tools.find(t => t.name === name);
      assert.equal(tool?.annotations?.readOnlyHint,true,name);
      assert(tool.inputSchema.required.includes('geometryJsonlPath'));
      const result = await client.callTool({name,arguments:source});
      assert(!result.isError,JSON.stringify(result.content));
      assert(JSON.parse(result.content[0].text)[field]>0);
    }
    const failed = await client.callTool({name:'revit_cad_query',arguments:{...source,cursor:'not-signed'}});
    assert.equal(failed.isError,true);
    assert.equal(JSON.parse(failed.content[0].text).code,'stale_or_invalid_cursor');
  } finally { await client.close(); }
});
