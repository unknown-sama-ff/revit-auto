import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runCadWindow} from '../cad-preflight-window.mjs';

test('window end refuses to certify full geometry and does not offer another resume', async t => {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'cad-window-test-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'extract-a'); await fs.mkdir(dir);
  await fs.writeFile(path.join(dir,'geometry.jsonl'),'');
  const mf=path.join(dir,'manifest.json');
  const hash='0'.repeat(64);
  const record={status:'cad-preflight-window-review-logs',coverage:'model-selection-window-only',
    sourceSha256Before:hash,sourceSha256After:hash,copySha256After:hash,
    fullGeometryCertified:false,selectionEndReached:true,modelWindow:{start:0,endExclusive:2,selectedTotal:2}};
  await fs.writeFile(mf,JSON.stringify(record));
  const deps={outputDirectory:root,consolePath:'accoreconsole.exe',permittedPath:async v=>v,
    runner: async opts=>{assert.equal(opts.modelWindowLimit,2); return {manifestPath:mf};}};
  const args={filePath:'example.dwg',modelWindowLimit:2};
  const r=await runCadWindow(args,undefined,deps);
  assert.equal(r.fullGeometryCertified,false);
  assert.equal(r.resumeManifestPath,null);
  await fs.writeFile(mf,JSON.stringify({...record,fullGeometryCertified:true}));
  await assert.rejects(runCadWindow(args,undefined,deps),{code:'invalid_cad_window_receipt'});
  await assert.rejects(runCadWindow({...args,resumeManifestPath:path.resolve(root,'../manifest.json')},undefined,deps),
    {code:'invalid_cad_window_resume'});
});

test('full-preflight evaluation rejects an ordinal window even at selection end', async () => {
  const {evaluateCadCompleteness}=await import('../cad-preflight.mjs');
  assert.throws(()=>evaluateCadCompleteness({modelWindow:{start:0,endExclusive:1,selectedTotal:1}}),
    {code:'cad_window_not_full_geometry'});
});
