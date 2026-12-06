
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFacadeMaterialStage, readLiveFacadeCatalog } from '../cad-facade-material-stage.mjs';
import { validateOperations } from '../workflows.mjs';

const finishColor = {red:88,green:99,blue:112};
const pattern = {name:'Synthetic parallel grooves',target:'Model',gridSpacingMm:120,angleDegrees:0};

function fixture() {
  return {
    semanticReport:{
      facadeMaterials:{materials:[{key:'terracotta_fluted',count:2},{key:'curtain_wall_glass'}]},
      openings:{louverTypeCount:1}
    },
    finishes:[
      {key:'terracotta_fluted',material:{name:'Synthetic tile',materialClass:'Ceramic',color:finishColor,transparency:0},
        exterior:{typeName:'Synthetic wrapped wall',baseTypeId:10,finishWidthMm:24,
          insulation:{materialId:20,widthMm:80},structure:{materialId:21,widthMm:175}}},
      {key:'perforated_metal',material:{name:'Synthetic louver metal',materialClass:'Metal',color:finishColor,transparency:0},pattern}
    ],
    catalog:{documentIdentity:'synthetic-session',documentRevision:8,complete:true,
      materials:[{id:20,name:'Synthetic insulation'},{id:21,name:'Synthetic structure'},
        {id:32,name:'Synthetic louver metal',materialClass:'Metal',color:finishColor,transparency:0,
          surfaceForegroundPatternId:30,surfacePatternColor:finishColor,appearance:{color:finishColor,transparency:0}}],
      fillPatterns:[{id:30,...pattern,singleGrid:true}],wallTypes:[{id:10,name:'Synthetic exterior base',kind:'Basic',simpleCompound:true},
        {id:11,name:'Synthetic interior type',kind:'Basic'}]},
    interiorWallTypeId:11,louverFinishKey:'perforated_metal'
  };
}

const materialOp = (stage,name) => stage.operations.find(row=>row.operationType==='create_material'&&row.name===name);

test('compiles one self-contained pinned batch and exposes wall, interior and louver bindings',()=>{
  const stage=buildFacadeMaterialStage(fixture());
  validateOperations(stage.operations);
  assert.equal(stage.batchId,'03_architecture_batch_00_materials');
  assert.equal(stage.documentIdentity,'synthetic-session');
  assert.equal(stage.expectedRevision,8);
  assert.deepEqual(stage.unmappedFinishKeys,['curtain_wall_glass']);
  const [louver,tile]=stage.finishBindings;
  assert.deepEqual(stage.operations.map(op=>op.operationType),['create_material','duplicate_type','set_compound_layers']);
  assert.equal(stage.louverMaterialRef,32);
  assert.equal(louver.fillPatternRef,30);
  assert.equal(louver.exteriorWallTypeRef,null);
  assert.equal(tile.fillPatternRef,null);
  assert.equal(stage.interiorWallTypeId,11);
  assert.equal(materialOp(stage,'Synthetic tile').syncAppearanceAsset,true);
  const copy=stage.operations.find(row=>row.operationType==='duplicate_type');
  const layers=stage.operations.find(row=>row.operationType==='set_compound_layers');
  assert.equal(copy.sourceTypeId,10);
  assert.equal(layers.typeId,tile.exteriorWallTypeRef);
  assert.equal(layers.typeId,'@'+copy.id);
  assert.deepEqual(layers.layers,[
    {function:'Finish1',widthMm:24,materialId:tile.materialRef,isCore:false},
    {function:'ThermalAir',widthMm:80,materialId:20,isCore:false},
    {function:'Structure',widthMm:175,materialId:21,isCore:true}
  ]);
});

test('input ordering has no effect on operations, aliases or bindings',()=>{
  const value=fixture();
  const expected=buildFacadeMaterialStage(value);
  value.finishes.reverse();
  value.semanticReport.facadeMaterials.materials.reverse();
  value.catalog.wallTypes.reverse();
  value.catalog.materials.reverse();
  assert.deepEqual(buildFacadeMaterialStage(value),expected);
});

function readback() {
  const value=fixture();
  const [tile]=value.finishes;
  const {material}=tile;
  value.catalog.materials.push({id:31,...material,appearance:{color:material.color,transparency:material.transparency}});
  value.catalog.wallTypes.push({id:33,name:tile.exterior.typeName,kind:'Basic',
    simpleCompound:true,structuralMaterialIndex:2,layers:[
      {function:'Finish1',widthMm:24,materialId:31,isCore:false},
      {function:'ThermalAir',widthMm:80,materialId:20,isCore:false},
      {function:'Structure',widthMm:175,materialId:21,isCore:true}
    ]});
  return value;
}

test('a fresh catalog with matching native readback results in zero repeat operations',()=>{
  const value=readback();
  value.catalog.documentRevision++;
  const stage=buildFacadeMaterialStage(value);
  assert.deepEqual(stage.operations,[]);
  assert.equal(stage.expectedRevision,9);
  assert.equal(stage.louverMaterialRef,32);
  assert.deepEqual(stage.finishBindings.find(row=>row.key==='terracotta_fluted'),
    {key:'terracotta_fluted',materialRef:31,fillPatternRef:null,exteriorWallTypeRef:33});
});

test('explicit native fill references are used without creating or guessing patterns',()=>{
  const value=fixture();
  value.finishes[1].pattern={id:30,target:'Model'};
  const stage=buildFacadeMaterialStage(value);
  assert.equal(stage.finishBindings[0].fillPatternRef,30);
  assert.equal(stage.operations.some(row=>row.operationType==='set_material_appearance'),false);
  value.catalog.fillPatterns[0].target='Drafting';
  assert.throws(()=>buildFacadeMaterialStage(value),/reviewed pattern target/);
});

test('same names with drift or missing native evidence cannot be reused or overwritten',()=>{
  for(const change of [
    v=>{delete v.catalog.materials[2].appearance;},
    v=>{v.catalog.materials[2].surfacePatternColor={...finishColor,red:0};},
    v=>{v.catalog.wallTypes[2].layers[0].widthMm=25;},
    v=>{v.catalog.wallTypes[2].layers.reverse();},
    v=>{delete v.catalog.wallTypes[2].structuralMaterialIndex;},
    v=>{v.catalog.fillPatterns[0].gridSpacingMm=130;}
  ]){
    const value=readback();
    change(value);
    assert.throws(()=>buildFacadeMaterialStage(value),{code:'invalid_facade_material_stage'});
  }
});

test('unsafe layer thickness, source and material references fail',()=>{
  for (const width of [0,-1,5001,Infinity]) {
    const value=fixture();
    value.finishes[0].exterior.finishWidthMm=width;
    assert.throws(()=>buildFacadeMaterialStage(value));
  }
  for (const change of [
    v=>{v.finishes[0].exterior.insulation.materialId=700;},
    v=>{v.finishes[0].exterior.typeName=v.catalog.wallTypes[0].name;},
    v=>{v.catalog.wallTypes[0].simpleCompound=false;},
    v=>{v.catalog.wallTypes[0].kind='Curtain';},
    v=>{v.interiorWallTypeId=700;},
    v=>{v.catalog.complete=false;}
  ]){
    const value=fixture();
    change(value);
    assert.throws(()=>buildFacadeMaterialStage(value));
  }
});

test('conflicting names and unverified patterns are rejected',()=>{
  for(const change of [
    v=>{v.finishes[1].material.name='synthetic TILE';},
    v=>{v.finishes[1].pattern={...pattern,gridSpacingMm:200};},
    v=>{v.finishes[1].key=v.finishes[0].key;},
    v=>{v.catalog.materials.push({id:99,name:'synthetic INSULATION'});}
  ]){
    const value=fixture();
    change(value);
    assert.throws(()=>buildFacadeMaterialStage(value),{code:'invalid_facade_material_stage'});
  }
});

test('new patterned materials require separate native preparation',()=>{
  const value=fixture();
  value.catalog.materials.pop();
  assert.throws(()=>buildFacadeMaterialStage(value),/existing material with a verified pattern binding/);
  value.catalog.fillPatterns=[];
  assert.throws(()=>buildFacadeMaterialStage(value),/existing fill pattern with matching grid evidence/);
});

test('the stage does not infer louver material from broad facade callouts',()=>{
  const value=fixture();
  delete value.louverFinishKey;
  value.finishes.pop();
  const stage=buildFacadeMaterialStage(value);
  assert.equal(stage.louverDetected,true);
  assert.equal(stage.louverMaterialRef,null);

  value.finishes[0].key='unreviewed_finish';
  assert.throws(()=>buildFacadeMaterialStage(value),/No matching CAD evidence/);
  const configured=fixture();
  configured.semanticReport.openings.louverTypeCount=0;
  assert.throws(()=>buildFacadeMaterialStage(configured),/Louver binding/);
});


test('bounded native evidence keeps unknown appearance, grids and wall layers without guessing', async () => {
  const {finishes, interiorWallTypeId, catalog, ...rest}=fixture();
  const options={finishes, interiorWallTypeId};
  const pin={identity:catalog.documentIdentity,revision:catalog.documentRevision};
  const native={...catalog,
    materials:catalog.materials.map(row=>row.id===32 ? {...row,appearance:null}:row),
    fillPatterns:[{...catalog.fillPatterns[0],singleGrid:false,gridSpacingMm:null,angleDegrees:null}],
    wallTypes:[{...catalog.wallTypes[0],layers:null},catalog.wallTypes[1]]};
  const read=await readLiveFacadeCatalog(options,pin,async (method,params)=>{
    assert.equal(method,'revit.cad.facade_catalog');
    assert.equal(params.documentIdentity,pin.identity);
    assert.equal(params.expectedRevision,pin.revision);
    assert.deepEqual(params.materialIds,[20,21]);
    assert.deepEqual(params.wallTypeIds,[10,11]);
    return native;
  });
  assert.equal(read.materials.find(row=>row.id===32).appearance,null);
  assert.equal(read.fillPatterns[0].gridSpacingMm,null);
  assert.equal(read.wallTypes[0].layers,null);
  assert.throws(()=>buildFacadeMaterialStage({...rest,...options,catalog:read}),/matching|evidence|pattern/i);
  await assert.rejects(()=>readLiveFacadeCatalog(options,pin,async ()=>({...native,documentRevision:pin.revision+1})),/session or revision/);
});
