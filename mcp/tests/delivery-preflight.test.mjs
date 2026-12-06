import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {preflightDeliveryRecipe} from '../delivery-preflight.mjs';

const recipe = () => ({
  projectId:'example', recipeVersion:'1', deliveryId:'package-1', destinationRoot:'R:\\deliveries',
  packageName:'issued', sourceModels:[
    {id:'shell', sourcePath:'R:\\working\\shell.rvt', targetFileName:'A.rvt'},
    {id:'frame', sourcePath:'R:\\working\\frame.rvt', targetFileName:'S.rvt'}
  ], coordinates:{preserveLinkTransforms:true,packagedLinkPathType:'relative'},
  linkRules:[{sourceModelId:'shell',action:'repath',targetModelId:'frame'}],
  exports:[{format:'ifc',modelIds:['frame']}]
});

test('delivery preflight hashes recipes deterministically but preserves array order', () => {
  const data = recipe();
  const expected = preflightDeliveryRecipe(data);
  assert.deepEqual(preflightDeliveryRecipe(Object.fromEntries(Object.entries(data).reverse())), expected);
  data.sourceModels.reverse();
  assert.notEqual(preflightDeliveryRecipe(data).recipeSha256, expected.recipeSha256);
  assert.equal(expected.sourceModelCount, 2);
  assert.equal(expected.executionAuthorized, false);
  assert.equal(expected.fileSystemSafetyVerified, false);
});

test('delivery preflight rejects name aliases and path collisions on Windows', () => {
  for (const [configure, error] of [
    [r => r.packageName = '..', 'INVALID_PACKAGE_NAME'],
    [r => r.deliveryId = 'CON.txt', 'INVALID_DELIVERY_ID'],
    [r => r.destinationRoot = 'R:relative', 'INVALID_DESTINATION_ROOT'],
    [r => r.sourceModels[0].sourcePath = 'R:\\deliveries\\ISSUED\\a.RVT', 'SOURCE_OUTPUT_COLLISION'],
    [r => r.sourceModels[0].sourcePath = 'R:\\deliveries\\issued\\nested\\source.rvt', 'SOURCE_INSIDE_OUTPUT'],
    [r => r.sourceModels[0].sourcePath = 'R:\\deliveries\\.revit-auto-delivery-staging\\package-1\\source.rvt', 'SOURCE_INSIDE_OUTPUT'],
    [r => r.sourceModels[1].targetFileName = 'a.RVT', 'DUPLICATE_TARGET_NAME'],
    [r => r.sourceModels[1].sourcePath = 'r:\\Working\\SHELL.RVT', 'DUPLICATE_SOURCE_PATH'],
    [r => r.sourceModels[1].id = 'SHELL', 'DUPLICATE_MODEL_ID']
  ]) {
    const data = recipe(); configure(data);
    assert.throws(() => preflightDeliveryRecipe(data), {message:error});
  }
});

test('delivery preflight rejects nonportable coordinates and unknown model references', () => {
  for (const [configure, error] of [
    [r => r.coordinates.packagedLinkPathType = 'absolute','INVALID_COORDINATE_POLICY'],
    [r => r.linkRules[0].sourceModelId = 'unlisted','LINK_RULE_SOURCE_UNKNOWN'],
    [r => r.linkRules[0].targetModelId = 'unlisted','LINK_RULE_TARGET_UNKNOWN'],
    [r => r.exports[0].modelIds = ['unlisted'],'EXPORT_MODEL_UNKNOWN']
  ]) {
    const data = recipe(); configure(data);
    assert.throws(() => preflightDeliveryRecipe(data), {message:error});
  }
});

test('delivery CLI reads only its JSON, prints no paths, and refuses invalid or oversized files', t => {
  const base = mkdtempSync(join(tmpdir(), 'revit-delivery-preflight-'));
  t.after(() => rmSync(base, {recursive:true,force:true}));
  const file = join(base, 'recipe.json');
  const cli = fileURLToPath(new URL('../delivery-preflight.mjs', import.meta.url));
  writeFileSync(file, JSON.stringify(recipe()));
  const output = execFileSync(process.execPath,[cli,file],{encoding:'utf8'});
  assert.equal(JSON.parse(output).modelFilesRead, false);
  assert.doesNotMatch(output,/working|deliveries|sourcePath/);
  for (const [payload,code] of [['not JSON','INVALID_RECIPE_JSON'],[' '.repeat(65537),'INVALID_RECIPE_FILE']]) {
    writeFileSync(file,payload);
    const refused = spawnSync(process.execPath,[cli,file],{encoding:'utf8'});
    assert.equal(refused.status,2);
    assert.deepEqual(JSON.parse(refused.stdout),{status:'recipe_preflight_refused',code});
  }
});
