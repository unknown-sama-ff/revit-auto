import assert from 'node:assert/strict';
import test from 'node:test';
import { planCadFamilyAutoload } from '../cad-family-autoload.mjs';

const asset = { familyKey: 'beam', expectedFamilyName: 'Rectangular concrete beam', expectedCategoryId: -2001320,
  requiredTypes: ['Standard'], sha256: 'a'.repeat(64) };
const catalog = { assets: [asset], catalogSha256: 'b'.repeat(64) };

test('autoload defaults to disabled and fails closed without an approved library', () => {
  assert.deepEqual(planCadFamilyAutoload({ missing: ['concreteBeam'], catalog }).operations, []);
  assert.equal(planCadFamilyAutoload({ enabled: true, missing: ['concreteBeam'] }).unresolved[0].reason, 'unverified_library');
});
test('pins a unique registered asset and deduplicates demands without paths or replacement', () => {
  const { operations } = planCadFamilyAutoload({ enabled: true, missing: ['concreteBeam','concreteBeam'], catalog });
  assert.deepEqual(operations, [{ operationType: 'load_family', familyKey: asset.familyKey, expectedFamilyName: asset.expectedFamilyName,
    expectedCategoryId: asset.expectedCategoryId, requiredTypes: asset.requiredTypes, sha256: asset.sha256,
    catalogSha256: catalog.catalogSha256, conflictPolicy: 'reject', overwriteTypeParameters: false }]);
});
test('rejects ambiguity, wrong categories and malformed source hashes', () => {
  const ambiguous = { ...catalog, assets: [asset, { ...asset, familyKey: 'another' }] };
  assert.equal(planCadFamilyAutoload({ enabled: true, missing: ['concreteBeam'], catalog: ambiguous }).unresolved[0].reason, 'ambiguous_asset');
  assert.equal(planCadFamilyAutoload({ enabled: true, missing: ['doubleDoor'], catalog }).unresolved[0].reason, 'missing_asset');
  assert.equal(planCadFamilyAutoload({ enabled: true, missing: ['concreteBeam'], catalog: { ...catalog, catalogSha256: 'invalid' } }).unresolved[0].reason, 'invalid_library');
});

test('CLI opt-in requires live catalog; emitted operation is in standalone first stage', async () => {
  const { parseCliArgs } = await import('../cad-build-cli.mjs');
  const { buildStagedExecutionPlan } = await import('../cad-build-pipeline.mjs');
  assert.throws(() => parseCliArgs(['--auto-load-families']), /requires --from-revit-live/);
  assert.equal(parseCliArgs(['--auto-load-families', '--from-revit-live']).autoLoadFamilies, true);
  const { operations } = planCadFamilyAutoload({ enabled: true, missing: ['concreteBeam'], catalog });
  const plan = buildStagedExecutionPlan({ familyOperations: operations });
  assert.equal(plan.stages[0].stageKey, '00_families');
  assert.deepEqual(plan.stages[0].batches[0].operations, operations);
  assert.equal(plan.summary.allValid, true);
  assert.equal(buildStagedExecutionPlan({}).stages.some(row => row.stageKey === '00_families'), false);
});

test('execute CLI rejects family and datum stages together before any Revit RPC', async t => {
  const fs = await import('node:fs/promises');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const { buildStagedExecutionPlan } = await import('../cad-build-pipeline.mjs');
  const { runExecuteCli } = await import('../cad-execute-cli.mjs');
  const { operations: familyOperations } = planCadFamilyAutoload({
    enabled: true, missing: ['concreteBeam'], catalog
  });
  const executionPlan = buildStagedExecutionPlan({
    familyOperations,
    datumResult: { operations: [{ id: 'level_fixture', operationType: 'create_level', name: 'Fixture level', elevationMm: 0 }] }
  });
  assert.deepEqual(executionPlan.validationErrors, []);
  const stages = executionPlan.stages.filter(stage => stage.batchCount > 0);
  assert.deepEqual(stages.map(stage => stage.stageKey), ['00_families', '01_datums']);

  const artifactDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cad-family-stage-'));
  t.after(() => fs.rm(artifactDir, { force: true, recursive: true }));
  const stagesDir = path.join(artifactDir, 'stages');
  await fs.mkdir(stagesDir);
  for (const { stageKey, batches } of stages) {
    for (const batch of batches) {
      await fs.writeFile(path.join(stagesDir, batch.batchId + '.json'), JSON.stringify({ ...batch, stageKey }));
    }
  }
  await fs.writeFile(path.join(artifactDir, 'manifest.json'), JSON.stringify({
    executionPlan,
    catalogBinding: { catalogMode: 'live_revit_catalog', boundLevels: [] }
  }));

  const calls = [];
  let stderr = '';
  const exitCode = await runExecuteCli([
    artifactDir, '--execute', '--allow-document', path.join(artifactDir, 'fixture.rvt'),
    '--stages', '00_families,01_datums'
  ], {
    stdout: { write() {} },
    stderr: { write(chunk) { stderr += chunk; } }
  }, {
    async callRevitImpl(method) {
      calls.push(method);
      assert.fail('Unexpected Revit RPC: ' + method);
    }
  });
  assert.deepEqual(calls, []);
  assert.equal(exitCode, 1);
  assert.match(stderr, /Run 00_families separately, then rebuild the live catalog and CAD plan/);
});

test('structural section copy requires exact native family and refuses mismatched receipt or dimension', async () => {
  const { rebindCadStructuralPlacement } = await import('../cad-execution-runner.mjs');
  const { createCadStructuralTypeCopy, verifyCadStructuralTypeCopy } = await import('../cad-structural-solver.mjs');
  const fields = ['b', 'h'].map((name, index) => ({ name, id: 10 + index, storageType: 'Double', readOnly: false }));
  const source = { id: 11, categoryId: -2001320, placement: 'CurveDrivenStructural', family: 'Concrete', className: 'FamilySymbol' };
  const spec = { kind: 'beam', widthMm: 250, depthMm: 600, source, dimensions: fields };
  const result = createCadStructuralTypeCopy(spec);
  assert.deepEqual(result.operation.parameters, { b: { value: 250, unit: 'mm' }, h: { value: 600, unit: 'mm' } });
  assert.equal(createCadStructuralTypeCopy({ ...spec, dimensions: [fields[0], fields[0]] }), null);
  const inspected = { summary: { ...source, id: 12, name: result.binding.name, type: null },
    parameters: fields.map((p, i) => ({ ...p, value: [250, 600][i] / 304.8, valueSupported: true })) };
  assert.equal(verifyCadStructuralTypeCopy(result.binding, 12, inspected), 12);
  const op = { id: 'beam-fixture', operationType: 'create_structural_beam', symbolId: 11 };
  const bind = { placementId: op.id, section: result.binding, committedId: 12, inspected };
  assert.equal(rebindCadStructuralPlacement(op, bind).symbolId, 12);
  assert.throws(() => rebindCadStructuralPlacement(op, { ...bind, committedId: 11 }), /fallback/);
  assert.throws(() => rebindCadStructuralPlacement({ ...op, id: 'wrong' }, bind), /reviewed section/);
  assert.equal(verifyCadStructuralTypeCopy(result.binding, 11, inspected), null);
  assert.equal(verifyCadStructuralTypeCopy(result.binding, 12, { ...inspected, summary: { ...inspected.summary, name: "Wrong fixture name", type: result.binding.name } }), null);
  assert.equal(verifyCadStructuralTypeCopy(result.binding, 12, { ...inspected, parameters: [inspected.parameters[0]] }), null);
});

async function structuralSectionFixture(t, { readbackDepthMm = 600 } = {}) {
  const fs = await import('node:fs/promises');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const { createCadStructuralTypeCopy } = await import('../cad-structural-solver.mjs');
  const { runStagedExecution } = await import('../cad-execution-runner.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'section-fixture-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'stages'));
  const src = { id: 20, categoryId: -2001320, placement: 'CurveDrivenStructural', family: 'Concrete', className: 'FamilySymbol' };
  const dims = ['b', 'h'].map((name, i) => ({ name, id: 30 + i, storageType: 'Double', readOnly: false }));
  const { operation, binding } = createCadStructuralTypeCopy({ kind: 'beam', widthMm: 250, depthMm: 600, source: src, dimensions: dims });
  const placement = { id: 'beam_1', symbolId: 20, operationType: 'create_structural_beam', levelId: 123,
    start: { xMm: 0, yMm: 0, zMm: 0 }, end: { xMm: 900, yMm: 0, zMm: 0 } };
  const keys = ['02_structure_batch_00_struct_types', '03_architecture_batch_01'];
  const stages = [];
  for (const [i, stageKey] of ['02_structure', '03_architecture'].entries()) {
    const meta = { batchId: keys[i], operationCount: 1, valid: true };
    await fs.writeFile(path.join(dir, 'stages', keys[i] + '.json'), JSON.stringify({ ...meta, stageKey, operations: [i ? placement : operation] }));
    stages.push({ stageKey, batches: [meta], batchCount: 1, allBatchesValid: true });
  }
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ catalogBinding: { catalogMode: 'live_revit_catalog', boundLevels: [], boundLevelCount: 0 },
    executionPlan: { summary: { allValid: true }, stages }, structuralBindings: [{ placementId: placement.id, section: binding }] }));
  const allowDocumentPath = path.resolve(dir, 'Fixture.rvt');
  let revision = 1;
  let plan;
  let lastSymbol;
  const calls = [];
  const callRevitImpl = async (method, params) => {
    if (method !== 'revit.context.get') calls.push(method);
    switch (method) {
      case 'revit.context.get': return { active: true, document: { identity: 'fixture', revision, path: allowDocumentPath } };
      case 'revit.plan.create':
        assert.equal(params.expectedRevision, revision);
        plan = params.operations[0];
        if (plan.operationType === 'create_structural_beam') lastSymbol = plan.symbolId;
        return { status: 'pending', planId: String(revision), documentIdentity: 'fixture', documentRevision: revision };
      case 'revit.plan.confirm': {
        assert.equal(params.planId, String(revision));
        const startRevision = revision;
        revision++;
        return { status: 'committed', planId: params.planId, references: { [plan.id]: 21 },
          nativeChanges: { documentIdentity: 'fixture', startRevision, endRevision: revision } };
      }
      case 'revit.inspect':
        assert.deepEqual(params.elementIds, [21]);
        return { items: [{ summary: { ...src, id: 21, name: binding.name, type: null }, parameters:
          dims.map((p, i) => ({ ...p, value: [250, readbackDepthMm][i] / 304.8, valueSupported: true })) }] };
      default: throw Error(method);
    }
  };
  const options = { artifactDir: dir, mode: 'execute', allowDocumentPath, auditAfter: false, callRevitImpl };
  return { fs, operation, options, calls, runStagedExecution, get lastSymbol() { return lastSymbol; } };
}

test('runner persists a verified section receipt and rebinds placement on resume', async t => {
  const fixture = await structuralSectionFixture(t);
  const { fs, operation, options, runStagedExecution } = fixture;
  const first = await runStagedExecution({ ...options, stagesFilter: ['02_structure'] });
  assert.equal(first.status, 'completed', JSON.stringify(first));
  const accepted = JSON.parse(await fs.readFile(first.checkpointPath, 'utf8'));
  assert.equal(accepted.createdStructuralTypes[operation.id], 21);
  const resumed = await runStagedExecution({ ...options, stagesFilter: ['03_architecture'], resume: true });
  assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
  assert.equal(fixture.lastSymbol, 21);
});

test('runner persists commit_unverified and refuses resume after incorrect native section read-back', async t => {
  const { fs, operation, options, calls, runStagedExecution } = await structuralSectionFixture(t, { readbackDepthMm: 650 });
  const execution = { ...options, stopOnError: false };
  const first = await runStagedExecution(execution);
  assert.equal(first.status, 'commit_unverified', JSON.stringify(first));
  assert.equal(first.batchesTotal, 2);
  assert.deepEqual(calls, ['revit.plan.create', 'revit.plan.confirm', 'revit.inspect']);

  const checkpointText = await fs.readFile(first.checkpointPath, 'utf8');
  const checkpoint = JSON.parse(checkpointText);
  assert.equal(checkpoint.batches.length, 1);
  const [batch] = checkpoint.batches;
  assert.equal(batch.batchId, '02_structure_batch_00_struct_types');
  assert.equal(batch.planId, '1');
  assert.equal(batch.status, 'commit_unverified');
  assert.match(batch.error, /failed exact native section read-back/);
  assert.equal(checkpoint.createdStructuralTypes[operation.id], undefined);

  const resumed = await runStagedExecution({ ...execution, resume: true });
  assert.match(resumed.status, /^blocked_(?:unresolved_confirm|resume_state_mismatch)$/, JSON.stringify(resumed));
  assert.deepEqual(calls.slice(3), []);
  assert.equal(await fs.readFile(first.checkpointPath, 'utf8'), checkpointText);
});

test('Chinese rectangular-concrete assets match both common word orders in approved categories', () => {
  const rows = [
    ['concreteBeam', -2001320, '矩形混凝土梁', '混凝土-矩形梁'],
    ['concreteColumn', -2001330, '矩形混凝土柱', '混凝土-矩形-柱']
  ];
  for (const [kind, category, ...names] of rows) {
    for (const expectedFamilyName of names) {
      const row = { ...asset, expectedFamilyName, expectedCategoryId: category };
      const result = planCadFamilyAutoload({ enabled:true, missing:[kind], catalog:{ ...catalog, assets:[row] } });
      assert.equal(result.operations.length, 1, expectedFamilyName);
      assert.equal(result.operations[0].expectedCategoryId, category);
      assert.equal(result.operations[0].sha256, row.sha256);
    }
  }
});

test('pipeline plans the missing concrete family despite a generic beam and skips it after a catalog refresh', async () => {
  const { runCadBuildPipeline } = await import('../cad-build-pipeline.mjs');
  const { synthesizeRevitCatalogFromSnapshot } = await import('../cad-live-catalog.mjs');
  const members = {
    OST_StructuralFraming: [{ id: 10, family: 'Generic beam', type: 'Standard', className: 'FamilySymbol' }],
    OST_StructuralColumns: [{ id: 11, family: 'Rectangular concrete column', type: 'Standard', className: 'FamilySymbol' }]
  };
  const run = (typesByCategory, autoLoadFamilies, familyLibrary = catalog) => runCadBuildPipeline({
    sourceRecords: [{ label: 'fixture.jsonl', records: [] }],
    autoLoadFamilies,
    revitCatalog: { ...synthesizeRevitCatalogFromSnapshot({ typesByCategory }), familyLibrary }
  });
  const loads = result => result.executionPlan.stages.find(stage => stage.stageKey === '00_families')?.operationCount ?? 0;

  assert.equal(loads(await run(members, false)), 0);
  assert.equal(loads(await run(members, true)), 1);
  const missing = await run(members, true, { ...catalog, assets: [] });
  assert.ok(missing.blockers.some(row => row.message.includes('矩形混凝土梁：注册目录无匹配资产')));
  assert.equal(loads(await run({
    ...members,
    OST_StructuralFraming: [...members.OST_StructuralFraming,
      { id: 12, family: asset.expectedFamilyName, type: 'Standard', className: 'FamilySymbol' }]
  }, true)), 0);
});

test('explicit recovery joins only the original receipt and previews without rewriting its checkpoint', async t => {
  const fs = await import('node:fs/promises');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { createCadStructuralTypeCopy } = await import('../cad-structural-solver.mjs');
  const { runStagedExecution } = await import('../cad-execution-runner.mjs');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'recover-fixture-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'stages'));
  const dims = ['b', 'h'].map((name, i) => ({ name, id: 30 + i, storageType: 'Double', readOnly: false }));
  const types = [
    { kind:'beam', categoryId:-2001320, placement:'CurveDrivenStructural', id:20, family:'Fixture Beam', widthMm:250, depthMm:600 },
    { kind:'column', categoryId:-2001330, placement:'TwoLevelsBased', id:22, family:'Fixture Column', widthMm:600, depthMm:600 }
  ];
  const prepared = types.map(s => createCadStructuralTypeCopy({ ...s, source:{ ...s, className:'FamilySymbol' }, dimensions:dims }));
  const ops = prepared.map(x => x.operation);
  const positions = [
    { id:'test_beam',symbolId:20,operationType:'create_structural_beam',levelId:101,start:{xMm:0,yMm:0,zMm:0},end:{xMm:1000,yMm:0,zMm:0}},
    { id:'test_column',symbolId:22,operationType:'create_structural_column',baseLevelId:101,topLevelId:102,baseOffsetMm:0,topOffsetMm:0,point:{xMm:1500,yMm:0}}
  ];
  const rows = [
    ['02_structure','02_structure_batch_00_struct_types',ops],
    ['03_architecture','03_architecture_batch_01',positions]
  ];
  const stages = rows.map(([stageKey,batchId])=>({ stageKey, batches:[{batchId,valid:true,operationCount:2}] }));
  const manifest = { catalogBinding:{catalogMode:'live_revit_catalog',boundLevels:[],documentIdentity:'fixture'},
    executionPlan:{summary:{allValid:true},stages}, structuralBindings:prepared.map((x,i)=>({placementId:positions[i].id,section:x.binding})) };
  const digest = createHash('sha256');
  const save = async (file, value) => {
    const data = JSON.stringify(value);
    digest.update(JSON.stringify([file,data]));
    await fs.writeFile(path.join(dir,file),data);
  };
  await save('manifest.json',manifest);
  for (const [stageKey,batchId,operations] of rows) await save(path.join('stages',batchId+'.json'),{stageKey,batchId,valid:true,operationCount:2,operations});
  const checkpoint = JSON.stringify({version:1,mode:'execute',documentIdentity:'fixture',artifactDigest:digest.digest('hex'),finalRevision:1,
    createdStructuralTypes:{},batches:[{batchId:rows[0][1],stageKey:rows[0][0],status:'commit_unverified',planId:'source',expectedRevision:1}]});
  const cpPath = path.join(dir,'execution-checkpoint.json');
  await fs.writeFile(cpPath,checkpoint);
  const allowDocumentPath = path.join(dir,'Fixture.rvt');
  let revision = 2, created = 0, cancelled = 0, confirmations = 0, tamper, observed;
  const callRevitImpl = async (method, params) => {
    if (method==='revit.context.get') return {active:true,document:{identity:'fixture',revision,path:allowDocumentPath,isModified:true,isReadOnly:false,isFamilyDocument:false}};
    if (method==='revit.plan.get') return {planId:'source',status:'committed',documentIdentity:'fixture',documentRevision:1,operations:ops,
      receipt:{planId:'source',status:'committed',saved:false,completedOperationCount:2,changedElementIds:[],createdElementIds:[21,23],
        references:Object.fromEntries(ops.map((x,i)=>[x.id,21+2*i])),nativeChanges:{documentIdentity:'fixture',startRevision:1,endRevision:tamper==='revision'?3:2}}};
    if (method==='revit.inspect') return {items:params.elementIds.map(id=>{
      const i=id>=22?1:0, s=types[i], copied=id!==s.id;
      return {summary:{...s,id,className:'FamilySymbol',name:copied?ops[i].name:'Fixture Original'},
        parameters:dims.map((p,j)=>({...p,value:(j?s.depthMm:s.widthMm)/304.8,valueSupported:true}))};
    })};
    if (method==='revit.search') return {documentIdentity:'fixture',items:tamper==='placement'?[{}]:[],hasMore:false};
    if (method==='revit.plan.create'){created++;observed=params.operations.map(o=>o.symbolId); return {status:'pending',planId:'placement',documentIdentity:'fixture',documentRevision:2};}
    if (method==='revit.plan.cancel'){cancelled++;return {status:'cancelled'};}
    if (method==='revit.plan.confirm'){confirmations++;revision++;return {status:'committed',planId:'placement'};}
    throw Error(method);
  };
  const options={artifactDir:dir,allowDocumentPath,stagesFilter:['03_architecture'],resume:true,auditAfter:false,callRevitImpl};
  assert.notEqual((await runStagedExecution({...options,mode:'execute'})).status,'completed');
  for (const bad of ['revision','placement']){
    tamper=bad;
    assert.equal((await runStagedExecution({...options,mode:'execute',recoverStructuralCopy:true})).status,'blocked_structural_recovery');
    assert.equal(await fs.readFile(cpPath,'utf8'),checkpoint);
  }
  tamper=null;
  const p=await runStagedExecution({...options,mode:'dry-run-preview',recoverStructuralCopy:true});
  assert.equal(p.status,'completed',JSON.stringify(p));assert.equal(created,1);assert.equal(cancelled,1);assert.equal(confirmations,0);
  assert.deepEqual(observed,[21,23]);assert.equal(await fs.readFile(cpPath,'utf8'),checkpoint);
  const r=await runStagedExecution({...options,mode:'execute',recoverStructuralCopy:true});
  assert.equal(r.status,'completed',JSON.stringify(r));assert.equal(confirmations,1);assert.equal(created,2);
  assert.equal(JSON.parse(await fs.readFile(cpPath,'utf8')).batches[0].recoveredFrom,'commit_unverified');
});

test('explicit type catalog fallback requires pinned additive named types', async () => {
  const { familyLoadOperations } = await import('../family-load.mjs');
  const row = { familyKey: asset.familyKey, conflictPolicy: 'reject', overwriteTypeParameters: false };
  const input = { families: [{ ...row, allowTypeCatalogFallback: true }] };
  const pinned = { ...asset, typeCatalogSha256: 'c'.repeat(64) };
  assert.equal(familyLoadOperations({ families: [row] }, [pinned], catalog.catalogSha256)[0].allowTypeCatalogFallback, undefined);
  assert.equal(familyLoadOperations(input, [pinned], catalog.catalogSha256)[0].allowTypeCatalogFallback, true);
  assert.throws(() => familyLoadOperations(input, [asset], catalog.catalogSha256), e => e.code === 'type_catalog_not_pinned');
  assert.throws(() => familyLoadOperations(input, [{ ...pinned, requiredTypes: [] }], catalog.catalogSha256));
  assert.throws(() => familyLoadOperations({ families: [{ ...input.families[0], conflictPolicy: 'replace' }] }, [pinned], catalog.catalogSha256));
});

async function multiStructuralPlacementFixture(t, {
  sectionCount = 3,
  placementCount = 25,
  includeBindings = true,
  bindPlacements = true,
  createdSectionCount = sectionCount,
  onContextGet,
  onInspect
} = {}) {
  const fs = await import('node:fs/promises');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { createCadStructuralTypeCopy } = await import('../cad-structural-solver.mjs');
  const { runStagedExecution } = await import('../cad-execution-runner.mjs');

  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'batch-struct-inspect-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'stages'));

  const dims = ['b', 'h'].map((name, i) => ({ name, id: 30 + i, storageType: 'Double', readOnly: false }));
  const sections = [];
  const sectionOps = [];
  const createdStructuralTypes = {};
  const inspectedById = new Map();

  for (let s = 0; s < sectionCount; s++) {
    const isColumn = s % 2 === 1;
    const widthMm = 200 + s * 10;
    const depthMm = 400 + s * 10;
    const sourceId = 1000 + s;
    const committedId = 5000 + s;
    const source = {
      id: sourceId,
      categoryId: isColumn ? -2001330 : -2001320,
      placement: isColumn ? 'TwoLevelsBased' : 'CurveDrivenStructural',
      family: isColumn ? 'Concrete Column' : 'Concrete Beam',
      className: 'FamilySymbol'
    };
    const { operation, binding } = createCadStructuralTypeCopy({
      kind: isColumn ? 'column' : 'beam',
      widthMm,
      depthMm,
      source,
      dimensions: dims
    });
    sections.push({ source, operation, binding, committedId, isColumn });
    sectionOps.push(operation);
    if (includeBindings && s < createdSectionCount) createdStructuralTypes[operation.id] = committedId;
    inspectedById.set(committedId, {
      summary: { ...source, id: committedId, name: binding.name, type: null },
      parameters: dims.map((p, idx) => ({ ...p, value: (idx ? depthMm : widthMm) / 304.8, valueSupported: true }))
    });
  }

  const placements = [];
  const structuralBindings = [];
  const expectedSymbolIds = [];
  for (let i = 0; i < placementCount; i++) {
    const sec = sections[i % sectionCount];
    const id = `placement_${i + 1}`;
    placements.push(sec.isColumn
      ? {
          id,
          symbolId: sec.source.id,
          operationType: 'create_structural_column',
          baseLevelId: 101,
          topLevelId: 102,
          baseOffsetMm: 0,
          topOffsetMm: 0,
          point: { xMm: i * 1000, yMm: 0 }
        }
      : {
          id,
          symbolId: sec.source.id,
          operationType: 'create_structural_beam',
          levelId: 101,
          start: { xMm: i * 1000, yMm: 0, zMm: 0 },
          end: { xMm: i * 1000 + 900, yMm: 0, zMm: 0 }
        });
    expectedSymbolIds.push(sec.committedId);
    if (includeBindings) {
      structuralBindings.push({ placementId: bindPlacements ? id : `other_batch_placement_${i + 1}`, section: sec.binding });
    }
  }

  const rows = [
    ['02_structure', '02_structure_batch_00_struct_types', sectionOps],
    ['03_architecture', '03_architecture_batch_01', placements]
  ];
  const stages = rows.map(([stageKey, batchId, operations]) => ({
    stageKey,
    batches: [{ batchId, valid: true, operationCount: operations.length }],
    batchCount: 1,
    allBatchesValid: true
  }));

  const manifest = {
    catalogBinding: { catalogMode: 'live_revit_catalog', boundLevels: [], boundLevelCount: 0, documentIdentity: 'fixture-batch' },
    executionPlan: { summary: { allValid: true }, stages },
    structuralBindings
  };

  const digest = createHash('sha256');
  const save = async (relFile, value) => {
    const data = JSON.stringify(value);
    digest.update(JSON.stringify([relFile, data]));
    await fs.writeFile(path.join(dir, relFile), data);
  };
  await save('manifest.json', manifest);
  for (const [stageKey, batchId, operations] of rows) {
    await save(path.join('stages', batchId + '.json'), {
      stageKey,
      batchId,
      valid: true,
      operationCount: operations.length,
      operations
    });
  }

  const allowDocumentPath = path.join(dir, 'FixtureBatch.rvt');
  await fs.writeFile(path.join(dir, 'execution-checkpoint.json'), JSON.stringify({
    version: 1,
    mode: 'dry-run-preview',
    documentIdentity: 'fixture-batch',
    artifactDigest: digest.digest('hex'),
    finalRevision: 2,
    remappedLevelIds: {},
    createdOpeningTypes: {},
    createdStructuralTypes,
    batches: [{
      batchId: '02_structure_batch_00_struct_types',
      stageKey: '02_structure',
      status: 'committed',
      planId: 'plan_struct_types',
      expectedRevision: 1
    }]
  }));

  const calls = [];
  const inspectChunks = [];
  let contextGetIndex = 0;
  let inspectIndex = 0;
  let previewOperations = null;

  const callRevitImpl = async (method, params) => {
    calls.push(method);
    if (method === 'revit.context.get') {
      contextGetIndex++;
      const defaultCtx = { active: true, document: { identity: 'fixture-batch', revision: 2, path: allowDocumentPath } };
      return onContextGet ? onContextGet(contextGetIndex, defaultCtx) : defaultCtx;
    }
    if (method === 'revit.inspect') {
      inspectIndex++;
      inspectChunks.push([...params.elementIds]);
      const defaultResponse = { items: params.elementIds.map(id => inspectedById.get(id) ?? { id, exists: false }) };
      return onInspect ? onInspect(inspectIndex, params.elementIds, defaultResponse, inspectedById) : defaultResponse;
    }
    if (method === 'revit.plan.create') {
      previewOperations = params.operations;
      return { status: 'pending', planId: 'plan_preview', documentIdentity: 'fixture-batch', documentRevision: 2 };
    }
    if (method === 'revit.plan.cancel') {
      return { status: 'cancelled' };
    }
    throw new Error('Unexpected method: ' + method);
  };

  const result = await runStagedExecution({
    artifactDir: dir,
    mode: 'dry-run-preview',
    allowDocumentPath,
    stagesFilter: ['03_architecture'],
    resume: true,
    auditAfter: false,
    callRevitImpl
  });

  return {
    result,
    calls,
    inspectChunks,
    sections,
    expectedSymbolIds,
    previewOperations
  };
}

test('batched structural placement read-back deduplicates shared sections into one inspect and two context pins', async t => {
  const { result, calls, inspectChunks, sections, expectedSymbolIds, previewOperations } =
    await multiStructuralPlacementFixture(t, { sectionCount: 3, placementCount: 25 });

  assert.equal(result.status, 'completed', JSON.stringify(result));
  // 1 initial runner context.get + 3 read-back calls (context.get, inspect, context.get) + plan.create + plan.cancel
  assert.deepEqual(calls, [
    'revit.context.get',
    'revit.context.get',
    'revit.inspect',
    'revit.context.get',
    'revit.plan.create',
    'revit.plan.cancel'
  ]);
  assert.deepEqual(inspectChunks, [sections.map(s => s.committedId)]);
  assert.deepEqual(previewOperations.map(op => op.symbolId), expectedSymbolIds);
});

test('batched structural placement read-back handles out-of-order items and fails closed on missing or exists=false entries', async t => {
  const reordered = await multiStructuralPlacementFixture(t, {
    sectionCount: 3,
    placementCount: 9,
    onInspect: (_n, _ids, response) => ({ items: [...response.items].reverse() })
  });
  assert.equal(reordered.result.status, 'completed', JSON.stringify(reordered.result));
  assert.deepEqual(reordered.previewOperations.map(op => op.symbolId), reordered.expectedSymbolIds);

  const missingNoSummary = await multiStructuralPlacementFixture(t, {
    sectionCount: 3,
    placementCount: 6,
    onInspect: (_n, ids, response) => ({
      items: response.items.map((item, idx) => (idx === 1 ? { id: ids[1], exists: false } : item))
    })
  });
  assert.equal(missingNoSummary.result.batchesFailed, 1);
  assert.match(missingNoSummary.result.batches[0].error, /Missing verified structural section type; refusing source-type fallback/);
  assert.equal(missingNoSummary.previewOperations, null);

  const existsFalseWithSummary = await multiStructuralPlacementFixture(t, {
    sectionCount: 3,
    placementCount: 6,
    onInspect: (_n, _ids, response) => ({
      items: response.items.map((item, idx) => (idx === 2 ? { ...item, exists: false } : item))
    })
  });
  assert.equal(existsFalseWithSummary.result.batchesFailed, 1);
  assert.match(existsFalseWithSummary.result.batches[0].error, /Missing verified structural section type; refusing source-type fallback/);
  assert.equal(existsFalseWithSummary.previewOperations, null);
});

test('batched structural placement read-back chunks >100 unique section IDs with a pinned context check after every chunk', async t => {
  const { result, calls, inspectChunks, sections, expectedSymbolIds, previewOperations } =
    await multiStructuralPlacementFixture(t, { sectionCount: 105, placementCount: 120 });

  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(inspectChunks.length, 2);
  assert.equal(inspectChunks[0].length, 100);
  assert.equal(inspectChunks[1].length, 5);
  assert.deepEqual(inspectChunks.flat(), sections.map(s => s.committedId));
  assert.deepEqual(calls, [
    'revit.context.get',
    'revit.context.get',
    'revit.inspect',
    'revit.context.get',
    'revit.inspect',
    'revit.context.get',
    'revit.plan.create',
    'revit.plan.cancel'
  ]);
  assert.deepEqual(previewOperations.map(op => op.symbolId), expectedSymbolIds);
});

test('batched structural placement read-back fails closed on duplicate summary.id within or across chunks', async t => {
  const sameChunkDup = await multiStructuralPlacementFixture(t, {
    sectionCount: 3,
    placementCount: 6,
    onInspect: (_n, _ids, response) => ({ items: [response.items[0], response.items[1], response.items[1], response.items[2]] })
  });
  assert.equal(sameChunkDup.result.batchesFailed, 1);
  assert.match(sameChunkDup.result.batches[0].error, /Duplicate structural type read-back entry/);
  assert.equal(sameChunkDup.previewOperations, null);

  const crossChunkDup = await multiStructuralPlacementFixture(t, {
    sectionCount: 102,
    placementCount: 102,
    onInspect: (chunkIndex, _ids, response, inspectedById) =>
      chunkIndex === 2
        ? { items: [...response.items, inspectedById.get(5000)] }
        : response
  });
  assert.equal(crossChunkDup.result.batchesFailed, 1);
  assert.match(crossChunkDup.result.batches[0].error, /Duplicate structural type read-back entry/);
  assert.equal(crossChunkDup.previewOperations, null);
});

test('batched structural placement read-back fails closed on mid-chunk revision drift and preserves pre-check error ordering', async t => {
  // Drift detected on post-chunk-1 pin check stops before chunk 2 is inspected
  const midChunkDrift = await multiStructuralPlacementFixture(t, {
    sectionCount: 105,
    placementCount: 105,
    onContextGet: (n, ctx) => (n === 3 ? { ...ctx, document: { ...ctx.document, revision: 3 } } : ctx)
  });
  assert.equal(midChunkDrift.result.batchesFailed, 1);
  assert.match(midChunkDrift.result.batches[0].error, /Document changed during structural type read-back/);
  assert.equal(midChunkDrift.inspectChunks.length, 1);
  assert.equal(midChunkDrift.previewOperations, null);

  // Pre-check context.get runs BEFORE checking nativeId(committedId)
  const driftBeforeMissingId = await multiStructuralPlacementFixture(t, {
    sectionCount: 2,
    placementCount: 2,
    createdSectionCount: 0,
    onContextGet: (n, ctx) => (n === 2 ? { ...ctx, document: { ...ctx.document, revision: 3 } } : ctx)
  });
  assert.equal(driftBeforeMissingId.result.batchesFailed, 1);
  assert.match(driftBeforeMissingId.result.batches[0].error, /Document changed before structural type read-back/);
  assert.equal(driftBeforeMissingId.inspectChunks.length, 0);

  // When pinned and committedId is missing, fails with standalone copy message and 0 inspect calls
  const missingCommittedId = await multiStructuralPlacementFixture(t, {
    sectionCount: 2,
    placementCount: 2,
    createdSectionCount: 0
  });
  assert.equal(missingCommittedId.result.batchesFailed, 1);
  assert.match(missingCommittedId.result.batches[0].error, /Apply the standalone structural copy batch before previewing placement/);
  assert.equal(missingCommittedId.inspectChunks.length, 0);
});

test('batched structural placement read-back makes zero context.get or inspect calls when no operations match sectionBindings', async t => {
  const noBindings = await multiStructuralPlacementFixture(t, {
    sectionCount: 2,
    placementCount: 5,
    includeBindings: false
  });
  assert.equal(noBindings.result.status, 'completed', JSON.stringify(noBindings.result));
  assert.deepEqual(noBindings.calls, ['revit.context.get', 'revit.plan.create', 'revit.plan.cancel']);
  assert.equal(noBindings.inspectChunks.length, 0);

  const unmatchedBatch = await multiStructuralPlacementFixture(t, {
    sectionCount: 2,
    placementCount: 5,
    includeBindings: true,
    bindPlacements: false
  });
  assert.equal(unmatchedBatch.result.status, 'completed', JSON.stringify(unmatchedBatch.result));
  assert.deepEqual(unmatchedBatch.calls, ['revit.context.get', 'revit.plan.create', 'revit.plan.cancel']);
  assert.equal(unmatchedBatch.inspectChunks.length, 0);
});
