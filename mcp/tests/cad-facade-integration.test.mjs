
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildFacadeMaterialStage, facadeMaterialsBatchId } from '../cad-facade-material-stage.mjs';
import { buildStagedExecutionPlan, runCadBuildPipeline } from '../cad-build-pipeline.mjs';
import { runStagedExecution } from '../cad-execution-runner.mjs';

const projectPath = path.join(os.tmpdir(),'synthetic-facade.rvt');
const pin = {documentIdentity:'facade-test-session',documentRevision:10};
const color = {red:90,green:96,blue:102};
const material = {name:'Synthetic finish',materialClass:'Metal',color,transparency:0};
const pattern = {name:'Synthetic grooves',target:'Model',gridSpacingMm:120,angleDegrees:0};
const exterior = {typeName:'Synthetic facade wall',baseTypeId:10,finishWidthMm:24,
  insulation:{materialId:20,widthMm:80},structure:{materialId:21,widthMm:175}};
const louverMaterial = {...material,name:'Synthetic louver finish'};
const catalog = {...pin,complete:true,materials:[{id:20,name:'Test insulation'},{id:21,name:'Test structure'},
  {id:23,...louverMaterial,appearance:{color,transparency:0},surfaceForegroundPatternId:22,surfacePatternColor:color}],
  fillPatterns:[{id:22,...pattern,singleGrid:true}],
  wallTypes:[{id:10,name:'Synthetic base',kind:'Basic',simpleCompound:true},{id:11,name:'Synthetic partition',kind:'Basic'}]};
const options = {catalog,finishes:[{key:'aluminum_panel',material,exterior}],interiorWallTypeId:11};
const facadeRecipes = {...options,finishes:[...options.finishes,{key:'louver_metal',material:louverMaterial,pattern}],
  louverFinishKey:'louver_metal',semanticReport:{facadeMaterials:{materials:[{key:'aluminum_panel'}]},openings:{louverTypeCount:1}}};

function planWithWalls(routes = [
  {floorKey:'1F',operationId:'wall_out',sourceWallTypeId:10,role:'exterior',finishKey:'aluminum_panel',flip:true},
  {floorKey:'1F',operationId:'wall_in',sourceWallTypeId:10,role:'interior'}
], familyOperations = []) {
  const wall = (id,xMm) => ({operationType:'create_wall',id,wallTypeId:10,levelId:9,heightMm:3000,
    start:{xMm,yMm:0},end:{xMm,yMm:3000}});
  return buildStagedExecutionPlan({
    orchestrationResult:{floors:[{floorKey:'1F',stagedBatches:[
      {operations:[wall('wall_out',0),wall('wall_in',700),wall('wall_unreviewed',1400)]}
    ]}]}, familyOperations, facadeStage:{...buildFacadeMaterialStage(facadeRecipes),wallRoutes:routes}
  });
}

test('family loads and facade setup coexist but remain separate reviewed stages', () => {
  const plan = planWithWalls(undefined, [{operationType:'load_family',familyKey:'synthetic-family'}]);
  assert.equal(plan.stages[0].stageKey,'00_families');
  assert.equal(plan.stages[0].batches[0].operations[0].operationType,'load_family');
  assert.equal(plan.facadeMaterials.batchId,facadeMaterialsBatchId);
  const architecture = plan.stages.find(stage => stage.stageKey === '03_architecture');
  assert.equal(architecture.batches[0].batchId,facadeMaterialsBatchId);
  assert.ok(architecture.batches[0].operations.every(op => op.operationType !== 'load_family'));
});

async function artifacts(t, executionPlan=planWithWalls()) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'facade-integration-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  await fs.mkdir(path.join(dir,'stages'));
  const stages = [];
  for(const stage of executionPlan.stages) {
    const metadata = [];
    for(const {operations,...batch} of stage.batches) {
      await fs.writeFile(path.join(dir,'stages',batch.batchId+'.json'),
        JSON.stringify({...batch,stageKey:stage.stageKey,operations}));
      metadata.push(batch);
    }
    stages.push({...stage,batches:metadata});
  }
  await fs.writeFile(path.join(dir,'manifest.json'),JSON.stringify({
    catalogBinding:{catalogMode:'live_revit_catalog',documentIdentity:pin.documentIdentity,boundLevels:[]},
    executionPlan:{...executionPlan,stages}
  }));
  return dir;
}

function mock({badEvidence=false}={}) {
  const calls = [];
  const plans = new Map();
  const state = {revision:pin.documentRevision,interruptWalls:true,unavailablePlan:false};
  const callRevitImpl = async (method, params)=>{
    calls.push([method,structuredClone(params)]);
    if (method === 'revit.context.get')
      return {active:true,document:{identity:pin.documentIdentity,revision:state.revision,path:projectPath}};
    if (method === 'revit.plan.create') {
      assert.equal(params.documentIdentity,pin.documentIdentity);
      assert.equal(params.expectedRevision,state.revision);
      const planId='plan-'+calls.length;
      if (state.interruptWalls && params.operations.some(op=>op.operationType==='create_wall'))
        throw new Error('Synthetic interruption before wall preview');
      const plan={planId,status:'pending',documentIdentity:params.documentIdentity,
        documentRevision:params.expectedRevision,operations:structuredClone(params.operations)};
      plans.set(planId,plan);
      return plan;
    }
    if (method === 'revit.plan.get') {
      if (state.unavailablePlan) throw new Error('Original native plan unavailable');
      return plans.get(params.planId);
    }
    if (method === 'revit.plan.cancel') {
      plans.delete(params.planId);
      return {status:'cancelled'};
    }
    if (method === 'revit.plan.confirm') {
      const plan=plans.get(params.planId);
      assert.equal(plan.status,'pending');
      assert.equal(params.allowDocumentPath,projectPath);
      const operations=plan.operations;
      const references=Object.fromEntries(operations.filter(op=>
        ['create_material','duplicate_type'].includes(op.operationType)).map((op,i)=>[op.id,200+i]));
      const id=value=>typeof value==='string'?references[value.slice(1)]:value;
      const operationEvidence=operations.flatMap((op,i)=>{
        let evidence;
        switch (op.operationType) {
          case 'create_material':
            evidence={elementId:references[op.id],nativeGraphicsReadbackVerified:true,appearanceAssetContentsVerified:true}; break;
          case 'set_compound_layers':
            evidence={typeId:id(op.typeId),nativeCompoundStructureVerified:!badEvidence,layerCount:3,
              exteriorShellLayers:2,interiorShellLayers:0,structuralMaterialIndex:2}; break;
        }
        return evidence ? [{operationIndex:i+1,operationType:op.operationType,evidence}] : [];
      });
      const createdElementIds=Object.values(references);
      const startRevision=state.revision++;
      const receipt={planId:plan.planId,status:'committed',saved:false,completedOperationCount:operations.length,
        references,createdElementIds,operationEvidence,
        materialCreationVerification:{phase:'after-transaction-commit',
          elements:operationEvidence.filter(item=>item.operationType==='create_material').map(item=>item.evidence)},
        nativeChanges:{documentIdentity:pin.documentIdentity,startRevision,endRevision:state.revision,
          executionOutcome:'committed',revisionCoverageComplete:true,
          observedAddedElementIds:createdElementIds,observedDeletedElementIds:[]}};
      Object.assign(plan,{status:'committed',receipt});
      return receipt;
    }
    if (method === 'revit.audit.run') return {documentIdentity:pin.documentIdentity,documentRevision:state.revision,
      architectureGeometryAudit:{materialAppearanceIssueTotalCount:0}};
    assert.fail('Unexpected RPC '+method);
  };
  return {calls,state,callRevitImpl};
}

test('the normal pipeline exports reviewed facade specs only when explicitly opted in',async t=>{
  const input={solveFloors:false,includeFoundations:false,
    sourceRecords:[{label:'Synthetic elevations',role:'arch_elev_sec',records:[
      {t:'TEXT',l:'A-NOTE',v:'\u94dd\u5355\u677f',p:[0,0]}
    ]}],revitCatalog:{metadata:pin}};
  const ordinary=await runCadBuildPipeline(input);
  assert.equal(ordinary.executionPlan.facadeMaterials,undefined);
  const outputDir=await fs.mkdtemp(path.join(os.tmpdir(),'facade-pipeline-'));
  t.after(()=>fs.rm(outputDir,{recursive:true,force:true}));
  const enabled=await runCadBuildPipeline({...input,facadeMaterialStage:options,outputDir},{allowArbitraryOutputDir:true});
  const manifest=JSON.parse(await fs.readFile(path.join(outputDir,'manifest.json'),'utf8'));
  assert.deepEqual(manifest.executionPlan.facadeMaterials,enabled.executionPlan.facadeMaterials);
  const facadeBatch=JSON.parse(await fs.readFile(path.join(outputDir,'stages',facadeMaterialsBatchId+'.json'),'utf8'));
  assert.deepEqual(facadeBatch.operations.map(op=>op.operationType),['create_material','duplicate_type','set_compound_layers']);
  assert.equal(enabled.executionPlan.facadeMaterials.batchId,facadeMaterialsBatchId);
  assert.equal(enabled.executionPlan.stages.find(s=>s.stageKey==='03_architecture').batches[0].batchId,facadeMaterialsBatchId);
  await assert.rejects(runCadBuildPipeline({...input,facadeMaterialStage:{...options,catalog:{...catalog,complete:false}}}));
  await assert.rejects(runCadBuildPipeline({...input,facadeMaterialStage:{...options,
    finishes:[{...options.finishes[0],pattern}]}}), /existing material with a verified pattern binding/);
  await assert.rejects(runCadBuildPipeline({...input,revitCatalog:{metadata:{...pin,documentRevision:11}},facadeMaterialStage:options}),
    /same document session and revision/);
});

test('wall routing requires an explicit unique operation and unchanged basic source',()=>{
  assert.throws(()=>planWithWalls([{floorKey:'1F',operationId:'missing',sourceWallTypeId:10,role:'interior'}]),/one unchanged wall/);
  assert.throws(()=>planWithWalls([{floorKey:'1F',operationId:'wall_in',sourceWallTypeId:12,role:'interior'}]),/one unchanged wall/);
  const arch=planWithWalls().stages.find(s=>s.stageKey==='03_architecture');
  assert.equal(arch.batches[0].batchId,facadeMaterialsBatchId);
  assert.equal(arch.allBatchesValid,true);
  assert.equal(arch.batches[1].selfContained,false);
  const [outer,inner,unreviewed]=arch.batches[1].operations;
  assert.match(outer.wallTypeId,/^@facade_wall_/);
  assert.equal(outer.flip,true);
  assert.equal(inner.wallTypeId,11);
  assert.equal(unreviewed.wallTypeId,10);
});

test('materials commit once, and resumed walls use IDs re-audited against the original plan',async t=>{
  const artifactDir=await artifacts(t);
  const {state,calls,callRevitImpl}=mock();
  const config={artifactDir,mode:'execute',allowDocumentPath:projectPath,callRevitImpl};
  const first=await runStagedExecution(config);
  assert.equal(first.status,'failed_preview');
  assert.equal(first.batches[0].status,'committed');
  assert.equal(first.finalRevision,11);
  assert.equal(first.louverMaterialId,23);
  const saved=JSON.parse(await fs.readFile(first.checkpointPath,'utf8'));
  assert.equal(saved.batches[0].committedRevision,11);
  state.interruptWalls=false;
  const before=calls.length;
  const resumed=await runStagedExecution({...config,resume:true});
  assert.equal(resumed.status,'completed');
  assert.equal(resumed.batchesSkipped,1);
  assert.equal(resumed.louverMaterialId,23);
  assert.equal(resumed.auditSummary.materialAppearanceIssueTotalCount,0);
  const resumedCalls=calls.slice(before);
  assert.equal(resumedCalls[1][0],'revit.plan.get');
  assert.equal(resumedCalls[1][1].planId,first.batches[0].planId);
  const previews=resumedCalls.filter(([method])=>method==='revit.plan.create');
  assert.equal(previews.length,1);
  assert.deepEqual(previews[0][1].operations.map(op=>op.wallTypeId),[201,11,10]);
  assert.equal(calls.filter(([method])=>method==='revit.plan.confirm').length,2);
});

test('missing native receipt evidence or a substituted checkpoint fails closed',async t=>{
  const badDir=await artifacts(t);
  const bad=mock({badEvidence:true});
  const unverified=await runStagedExecution({artifactDir:badDir,mode:'execute',allowDocumentPath:projectPath,callRevitImpl:bad.callRevitImpl});
  assert.equal(unverified.status,'commit_unverified');
  assert.deepEqual(unverified.facadeReferences,{});
  assert.equal(bad.calls.filter(([method])=>method==='revit.plan.create').length,1);

  const artifactDir=await artifacts(t);
  const {state,calls,callRevitImpl}=mock();
  const config={artifactDir,mode:'execute',allowDocumentPath:projectPath,callRevitImpl};
  const first=await runStagedExecution(config);
  state.unavailablePlan=true;
  const unavailable=await runStagedExecution({...config,resume:true});
  assert.equal(unavailable.status,'blocked_resume_facade_evidence');
  assert.match(unavailable.error,/Original native plan unavailable/);
  state.unavailablePlan=false;
  const checkpoint=JSON.parse(await fs.readFile(first.checkpointPath,'utf8'));
  const alias=Object.keys(checkpoint.facadeReferences).find(key=>key.startsWith('facade_wall_'));
  checkpoint.facadeReferences[alias]=999;
  await fs.writeFile(first.checkpointPath,JSON.stringify(checkpoint));
  state.interruptWalls=false;
  const before=calls.length;
  const result=await runStagedExecution({...config,resume:true});
  assert.equal(result.status,'blocked_resume_facade_evidence');
  assert.deepEqual(calls.slice(before).map(([method])=>method),['revit.context.get','revit.plan.get']);
});

test('a facade artifact cannot redirect compound layers to an existing native type',async t=>{
  const plan=planWithWalls();
  plan.stages.find(s=>s.stageKey==='03_architecture').batches[0].operations
    .find(op=>op.operationType==='set_compound_layers').typeId=10;
  const artifactDir=await artifacts(t,plan);
  const {calls,callRevitImpl}=mock();
  await assert.rejects(runStagedExecution({artifactDir,callRevitImpl}),/may target only a type copied/);
  assert.deepEqual(calls,[]);
});

test('preview does not submit walls with unresolved aliases and stale catalogs do not preview',async t=>{
  const artifactDir=await artifacts(t);
  const {state,calls,callRevitImpl}=mock();
  const preview=await runStagedExecution({artifactDir,callRevitImpl});
  assert.equal(preview.status,'blocked_unresolved_facade_type');
  assert.deepEqual(calls.map(([method])=>method),['revit.context.get','revit.plan.create','revit.plan.cancel']);
  state.revision++;
  const before=calls.length;
  const stale=await runStagedExecution({artifactDir,callRevitImpl});
  assert.equal(stale.status,'blocked_facade_catalog_pin');
  assert.deepEqual(calls.slice(before).map(([method])=>method),['revit.context.get']);
});
