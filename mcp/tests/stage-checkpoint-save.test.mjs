import test from 'node:test';
import assert from 'node:assert/strict';
import {callStageCheckpoint} from '../stage-checkpoint-save.mjs';

const operationId='1'.repeat(32), requestSha256='a'.repeat(64);
const bind={operationId,requestSha256};
const pin={documentIdentity:'synthetic-doc',expectedRevision:14,stageId:'基础-1'};
const out={...bind,documentIdentity:pin.documentIdentity,documentRevision:14,stageId:pin.stageId};
const health={warnings:0,unregisteredHardCollisions:0,unexplainedDeletions:0,collisionCoverageComplete:true,deletionHistoryComplete:true,checkedTargets:4,scannedPairs:3,checkedLinks:0};
const ask={...bind,authorization:null};
test('stage preferences require a Boolean and bounded retention, and verify readback',async()=>{
  let calls=0;
  const mock=async(m,p,s,opt)=>{calls++;assert.equal(m,'revit.lifecycle.checkpoint_preference_set');assert.deepEqual(opt.requiredFeatures,['stage-checkpoint-save-v1']);return {...p,lastBackupPath:null};};
  for(const config of [{enabled:'true',maxBackups:10},{enabled:true,maxBackups:51},{enabled:false,maxBackups:0}]){
    await assert.rejects(callStageCheckpoint('checkpoint_preference_set',config,mock));
  }
  assert.equal(calls,0);
  assert.deepEqual(await callStageCheckpoint('checkpoint_preference_set',{enabled:false,maxBackups:10},mock),{enabled:false,maxBackups:10,lastBackupPath:null});
  assert.equal(calls,1);
});
test('preview is pinned and accepts no external path or substitute gate',async()=>{
  const accepted={...out,status:'preview',saved:false,healthVerified:false};
  assert.deepEqual(await callStageCheckpoint('checkpoint_prepare',pin,async(m)=>{assert.equal(m,'revit.lifecycle.checkpoint_prepare');return accepted;}),accepted);
  await assert.rejects(callStageCheckpoint('checkpoint_prepare',{...pin,path:'external.rvt'},async()=>assert.fail('should not dispatch')));
  await assert.rejects(callStageCheckpoint('checkpoint_prepare',pin,async()=>({...accepted,documentRevision:15})),/pinned/);
});
test('default/health blocks are not retried and cannot be replaced with caller assertions',async()=>{
  for(const authorization of [null,'CONFIRM_STAGE_CHECKPOINT_SAVE']){
    let n=0;
    const block=Object.assign(new Error('native policy blocked stage save'),{code:authorization?'checkpoint_health_blocked':'checkpoint_disabled'});
    await assert.rejects(callStageCheckpoint('checkpoint_save_once',{...ask,authorization},async()=>{n++;throw block;}),e=>e===block);
    assert.equal(n,1);
  }
  await assert.rejects(callStageCheckpoint('checkpoint_save_once',{...ask,collisions:0},async()=>assert.fail('caller cannot supply health')));
});
test('lost save result gets no second write and bound observation cannot turn unknown into success',async()=>{
  const methods=[];
  const call=async(m)=>{methods.push(m);if(m.endsWith('once'))throw new Error('request outcome unknown');return {...out,status:'save_outcome_unknown',saved:null};};
  await assert.rejects(callStageCheckpoint('checkpoint_save_once',ask,call),/unknown/);
  assert.equal((await callStageCheckpoint('checkpoint_get',bind,call)).saved,null);
  assert.deepEqual(methods,['revit.lifecycle.checkpoint_save_once','revit.lifecycle.checkpoint_get']);
  await assert.rejects(callStageCheckpoint('checkpoint_get',bind,async()=>({...out,requestSha256:'b'.repeat(64),status:'preview',saved:false})),/exact preview/);
});
test('saved requires a verified backup, a healthy native receipt, and a read-back digest',async()=>{
  const receipt={...out,status:'saved',saved:true,backupPath:'_checkpoints/model-stage.rvt',backupSha256:'b'.repeat(64),
    backupBytes:42,savedSha256:'c'.repeat(64),savedUtc:'2026-01-01T01:02:03Z',elapsedMs:32,health};
  assert.deepEqual(await callStageCheckpoint('checkpoint_save_once',ask,async()=>receipt),receipt);
  await assert.rejects(callStageCheckpoint('checkpoint_save_once',ask,async()=>({...receipt,backupSha256:null})));
  await assert.rejects(callStageCheckpoint('checkpoint_save_once',ask,async()=>({...receipt,health:{...health,warnings:1}})));
});

test('a new both-mode setting requires matching native scope before it is reported as enabled',async()=>{
  const req={enabled:true,maxBackups:10,modeScope:'fast_and_precision'};
  assert.deepEqual(await callStageCheckpoint('checkpoint_preference_set',req,async(m,p)=>p),req);
  for(const wrong of [{enabled:true,maxBackups:10},{...req,modeScope:'fast_only'}]) {
    await assert.rejects(callStageCheckpoint('checkpoint_preference_set',req,async()=>wrong),/readback/);
  }
  await assert.rejects(callStageCheckpoint('checkpoint_preference_set',{...req,modeScope:'any'},async()=>assert.fail('bad scope')));
});
