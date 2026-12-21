import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectIfc, readIfcStep, ifcInspectSchema } from '../ifc-step-reader.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'step-index-'));
  const dir = path.join(root, 'allowed');
  await fs.mkdir(dir);
  const previous = process.env.REVIT_AI_IMPORT_ROOTS;
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  return { dir, put: async (name, content) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, content);
    return file;
  }};
}

// All geometry, IDs and property values here are synthetic. Generate unique compressed GUIDs.
function sample(schema = 'IFC4') {
  const legacy = schema === 'IFC2X3';
  const source = String.raw`ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');
FILE_NAME('model.ifc','2025-01-01T00:00:00',('Tester'),('Example'),'Test','Test','');
FILE_SCHEMA(('${schema}'));
ENDSEC;
DATA;
/* never index #999=IFCWALL(); */
#1=IFCORGANIZATION($,'Test',$,$,$);
#2=IFCPERSON($,'Tester',$,$,$,$,$,$);
#3=IFCPERSONANDORGANIZATION(#2,#1,$);
#4=IFCAPPLICATION(#1,'1','Test','Test');
#5=IFCOWNERHISTORY(#3,#4,$,.ADDED.,$,$,$,1700000000);
#6=IFCCARTESIANPOINT((0.,0.,0.));
#7=IFCAXIS2PLACEMENT3D(#6,$,$);
#8=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#7,$);
#9=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#10=IFCUNITASSIGNMENT((#9));
#11=IFCPROJECT('@',#5,'Campus',$,$,$,$,(#8),#10);
#12=IFCBUILDING('@',#5,'Building',$,$,$,$,$,.ELEMENT.,$,$,$);
#13=IFCBUILDINGSTOREY('@',#5,'L1',$,$,$,$,'Floor A',.ELEMENT.,3.6);
#14=IFCRELAGGREGATES('@',#5,$,$,#11,(#12));
#15=IFCRELAGGREGATES('@',#5,$,$,#12,(#13));
#20=IFCWALL('@',#5,'Wall''s; #1',
  /* #201 */ 'Exterior',$,$,$,'W-01'${legacy ? '' : ',.STANDARD.'});
#21=IFCDOOR('@',#5,'Entry',$,$,$,$,'D-01',2.,1.${legacy ? '' : ',.DOOR.,.SINGLE_SWING_LEFT.,$'});
#22=IFCOPENINGELEMENT('@',#5,'Opening',$,$,$,$,$${legacy ? '' : ',.OPENING.'});
#23=IFCBEAM('@',#5,'Beam',$,$,$,$,'B-01'${legacy ? '' : ',.BEAM.'});
#24=IFCRELVOIDSELEMENT('@',#5,$,$,#20,#22);
#25=IFCRELFILLSELEMENT('@',#5,$,$,#22,#21);
#26=IFCRELCONTAINEDINSPATIALSTRUCTURE('@',#5,$,$,(#20,#21,#23),#13);
#30=IFCPROPERTYSINGLEVALUE('\X2\989C8272\X0\',$,IFCLABEL('\X2\7EA28272\X0\'),$);
#31=IFCPROPERTYLISTVALUE('Sizes',$,(IFCINTEGER(4),IFCINTEGER(9)),$);
#32=IFCPROPERTYENUMERATEDVALUE('Zone',$,(IFCLABEL('A'),IFCLABEL('B')),$);
#33=IFCPROPERTYBOUNDEDVALUE('Limit',$,IFCREAL(50.),IFCREAL(10.),$${legacy ? '' : ',IFCREAL(35.)'});
#34=IFCPROPERTYSET('@',#5,'Pset_A',$,(#30,#31,#32,#33));
#35=IFCRELDEFINESBYPROPERTIES('@',#5,$,$,(#20),#34);
#36=IFCPROPERTYSINGLEVALUE('\X2\989C8272\X0\',$,IFCLABEL('not instance'),$);
#37=IFCPROPERTYSINGLEVALUE('Rated',$,IFCBOOLEAN(.T.),$);
#38=IFCPROPERTYSET('@',#5,'Pset_A',$,(#36,#37));
#39=IFCWALLTYPE('@',#5,'Wall type',$,$,(#38),$,$,$,.STANDARD.);
#40=IFCRELDEFINESBYTYPE('@',#5,$,$,(#20),#39);
#41=IFCCLASSIFICATION('Test','1',$,'Class A'${legacy ? '' : ',$,$,$'});
#42=IFCCLASSIFICATIONREFERENCE($,'01.02','Walls',#41${legacy ? '' : ',$,$'});
#43=IFCRELASSOCIATESCLASSIFICATION('@',#5,$,$,(#20),#42);
#44=IFCMATERIAL('Board'${legacy ? '' : ",$,'Wood'"});
#45=IFCMATERIAL('Core'${legacy ? '' : ",$,'Steel'"});
#46=IFCMATERIALLAYER(#44,0.04,$${legacy ? '' : ',$,$,$,$'});
#47=IFCMATERIALLAYER(#45,0.12,$${legacy ? '' : ',$,$,$,$'});
#48=IFCMATERIALLAYERSET((#46,#47),'Assembly'${legacy ? '' : ',$'});
#49=IFCMATERIALLAYERSETUSAGE(#48,.AXIS2.,.POSITIVE.,0.${legacy ? '' : ',$'});
#50=IFCRELASSOCIATESMATERIAL('@',#5,$,$,(#20),#49);
#51=IFCPROPERTYSINGLEVALUE('InventoryCode',$,IFCIDENTIFIER('C001'),$);
#52=IFCPROPERTYSET('@',#5,'RevitAuto_Identity',$,(#51));
#53=IFCRELDEFINESBYPROPERTIES('@',#5,$,$,(#20),#52);
#54=IFCPROPERTYSINGLEVALUE('RevitAuto_InventoryCode',$,IFCIDENTIFIER('C001'),$);
#55=IFCPROPERTYSET('@',#5,'Other',$,(#54));
#56=IFCRELDEFINESBYPROPERTIES('@',#5,$,$,(#21),#55);
${['LENGTH','AREA','VOLUME','COUNT','WEIGHT'].map((kind,i) =>
  '#' + (60+i) + '=IFCQUANTITY' + kind + "('" + kind + "',$,$," + (i+1) + '.' + (legacy ? '' : ',$') + ');').join('\n')}
#65=IFCELEMENTQUANTITY('@',#5,'Qto_A',$,$,(#60,#61,#62,#63,#64));
#66=IFCRELDEFINESBYPROPERTIES('@',#5,$,$,(#20),#65);
ENDSEC;
END-ISO-10303-21;
`;
  let guid = 0;
  return source.replaceAll('@', () => String(++guid).padStart(22,'0'));
}

for (const schema of ['IFC2X3','IFC4']) test(schema + ' inspect counts physical products and inventory duplicates without geometry', async t => {
  const { put } = await fixture(t);
  const content = sample(schema);
  const file = await put('model.ifc',content);
  const result = await inspectIfc({path:file});
  assert.equal(result.sha256, createHash('sha256').update(content).digest('hex'));
  assert.equal(result.fileSizeBytes, Buffer.byteLength(content));
  assert.equal(result.schema, schema);
  assert.equal(result.totalStepEntities, content.match(/^#\d+=/gm).length);
  assert.equal(result.entityCounts.IFCWALL, 1);
  assert.equal(result.storeys[0].name, 'L1');
  assert.equal(result.storeys[0].elevation, 3.6);
  assert.ok(result.propertySetNames.includes('Pset_A'));
  assert.ok(result.classificationSystems.includes('Class A'));
  const {total,covered,missing,duplicateCodes} = result.inventoryCodeAudit;
  assert.deepEqual([total,covered,missing,duplicateCodes],[3,2,1,1]);
  assert.deepEqual(result.incomplete, []);
  assert.equal(Object.keys((await inspectIfc({path:file,topN:1})).entityCounts).length,1);
  const graph = await readIfcStep(file);
  assert.equal(graph.products.length, result.indexedProductCount);
  assert.ok(!graph.byId.has(6) && !graph.byId.has(999));
  const item = id => graph.products.find(p=>p.stepId===id);
  const wall = item(20);
  assert.equal(wall.name,"Wall's; #1");
  assert.equal(wall.tag,'W-01');
  assert.equal(wall.typeId,39);
  assert.equal(wall.properties.filter(p=>p.baseName==='颜色').length,1);
  const prop = key => wall.properties.find(p=>p.baseName===key);
  assert.equal(prop('颜色').value,'红色');
  assert.equal(prop('Rated').inherited,true);
  assert.equal(prop('Rated').value,true);
  assert.deepEqual(prop('Sizes').value,[4,9]);
  assert.deepEqual(prop('Zone').value,['A','B']);
  assert.ok(prop('Limit'));
  assert.deepEqual(wall.properties.filter(p=>p.propertySet==='Qto_A').map(p=>p.value).sort(),[1,2,3,4,5]);
  assert.ok(wall.classifications.some(c=>c.system==='Class A' && c.value==='01.02'));
  for (const name of ['Board','Core']) assert.ok(wall.materials.some(m=>m.name===name));
  for (const [id,parent,relation] of [[20,13,'IFCRELCONTAINEDINSPATIALSTRUCTURE'],[13,12,'IFCRELAGGREGATES'],
    [22,20,'IFCRELVOIDSELEMENT'],[21,22,'IFCRELFILLSELEMENT']]) {
    assert.ok(item(id).parents.some(p=>p.stepId===parent && p.relation===relation),relation);
  }
});

test('strict inspect inputs and local-only STEP path boundary', async t => {
  const {dir, put}=await fixture(t);
  const content=sample();
  const safe=await put('model.ifc',content);
  for (const extra of [{topN:0},{topN:201},{write:true}]) assert.ok(!ifcInspectSchema.safeParse({path:safe,...extra}).success);
  const hard=path.join(dir,'hard.ifc');
  await fs.link(safe,hard);
  const target=path.join(dir,'actual');
  await fs.mkdir(target);
  await put('actual/file.ifc',content);
  await fs.symlink(target,path.join(dir,'alias'),process.platform==='win32'?'junction':'dir');
  await fs.mkdir(path.join(dir,'runtime'));
  for (const file of [await put('../outside.ifc',content),hard,path.join(dir,'alias','file.ifc'),
    await put('runtime/test.ifc',content),await put('wrong.txt',content),
    path.join(dir,'AUX.ifc'),safe+':note.ifc','//example.invalid/share/model.ifc']) {
    await assert.rejects(inspectIfc({path:file}));
  }
  for (const fake of ['%PDF-1.7','PK\x03\x04','   ',Buffer.from('d0cf11e0a1b11ae1','hex')]) {
    await assert.rejects(inspectIfc({path:await put('fake.ifc',fake)}));
  }
});

test('additional profile, constituent and list associations preserve each owning element; nests are directional',async t=>{
  const {put}=await fixture(t);
  const extra=`#70=IFCMATERIALCONSTITUENT('Frame',$,#44,0.4,$);
#71=IFCMATERIALCONSTITUENT('Panel',$,#45,0.6,$);
#72=IFCMATERIALCONSTITUENTSET('Door set',$,(#70,#71));
#73=IFCRELASSOCIATESMATERIAL('0000000000000000000073',#5,$,$,(#21),#72);
#74=IFCRECTANGLEPROFILEDEF(.AREA.,'Section',$,0.5,0.2);
#75=IFCMATERIALPROFILE('Beam section',$,#45,#74,$,$);
#76=IFCMATERIALPROFILESET('Beam set',$,(#75),$);
#77=IFCMATERIALPROFILESETUSAGE(#76,5,$);
#78=IFCRELASSOCIATESMATERIAL('0000000000000000000078',#5,$,$,(#23),#77);
#79=IFCDISCRETEACCESSORY('0000000000000000000079',#5,'Clip',$,$,$,$,$,.BRACKET.);
#80=IFCMATERIALLIST((#44));
#81=IFCRELASSOCIATESMATERIAL('0000000000000000000081',#5,$,$,(#79),#80);
#82=IFCRELNESTS('0000000000000000000082',#5,$,$,#23,(#79));
`;
  const file=await put('associations.ifc',sample().replace('ENDSEC;\nEND-ISO',extra+'ENDSEC;\nEND-ISO'));
  const graph=await readIfcStep(file);
  const item=id=>graph.products.find(p=>p.stepId===id);
  for(const [id,name] of [[21,'Board'],[21,'Core'],[23,'Core'],[79,'Board']]){
    assert.ok(item(id).materials.some(m=>m.name===name),id+':'+name);
  }
  assert.ok(!item(23).materials.some(m=>m.name==='Board'));
  assert.ok(item(79).parents.some(p=>p.stepId===23 && p.relation==='IFCRELNESTS'));
  assert.ok(!item(23).parents.some(p=>p.stepId===79));
});

test('cyclic material/classification evidence and unresolved property sets never look complete',async t=>{
  const {put}=await fixture(t);
  for(const [name,bad] of [
    ['material',sample().replace('IFCMATERIALLAYERSETUSAGE(#48','IFCMATERIALLAYERSETUSAGE(#49')],
    ['classification',sample().replace("'Walls',#41","'Walls',#42")],
    ['missing',sample().replace('(#20),#34','(#20),#9999')],
  ]) {
    const result=await inspectIfc({path:await put(name+'.ifc',bad)});
    assert.ok(result.incomplete.length>0,name);
  }
});
