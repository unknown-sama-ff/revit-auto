import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { validateIfcIds, ifcIdsInputSchema, ifcIdsReceiptSchema } from '../ifc-ids-validator.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const model = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');
FILE_NAME('walls.ifc','2025-01-01T00:00:00',('Tester'),('Example'),'Test','Test','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCWALL('0000000000000000000001',$,'Wall A','Exterior','Screen',$,$,'W01',.USERDEFINED.);
#2=IFCWALL('0000000000000000000002',$,'Wall B',$,$,$,$,'W02',.STANDARD.);
#3=IFCWALLSTANDARDCASE('0000000000000000000003',$,'Not selected',$,$,$,$,'W03',.STANDARD.);
#4=IFCBUILDINGSTOREY('0000000000000000000004',$,'L1',$,$,$,$,'First',.ELEMENT.,0.);
#5=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000005',$,$,$,(#1,#2,#3),#4);
#6=IFCPROPERTYSINGLEVALUE('分级',$,IFCLABEL('甲级'),$);
#7=IFCPROPERTYSINGLEVALUE('Index',$,IFCREAL(2.5),$);
#8=IFCPROPERTYSET('0000000000000000000008',$,'Pset_A',$,(#6,#7));
#9=IFCWALLTYPE('0000000000000000000009',$,'Type A',$,$,(#8),$,$,'Screen',.USERDEFINED.);
#10=IFCRELDEFINESBYTYPE('0000000000000000000010',$,$,$,(#1),#9);
#11=IFCCLASSIFICATION('Example','1',$,'Class A',$,$,$);
#12=IFCCLASSIFICATIONREFERENCE($,'01.02','Walls',#11,$,$);
#13=IFCRELASSOCIATESCLASSIFICATION('0000000000000000000013',$,$,$,(#1),#12);
#14=IFCMATERIAL('Core',$,'Steel');
#15=IFCRELASSOCIATESMATERIAL('0000000000000000000015',$,$,$,(#1),#14);
ENDSEC;
END-ISO-10303-21;
`.replace('分级','\\X2\\52067EA7\\X0\\').replace('甲级','\\X2\\75327EA7\\X0\\');

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ids:ids xmlns:ids="http://standards.buildingsmart.org/IDS" xmlns:xs="http://www.w3.org/2001/XMLSchema">
  <ids:info><ids:title>Test</ids:title></ids:info>
  <ids:specifications>
    <ids:specification name="Wall contract" ifcVersion="IFC4">
      <ids:applicability minOccurs="1" maxOccurs="unbounded">
        <ids:entity><ids:name><ids:simpleValue>IFCWALL</ids:simpleValue></ids:name></ids:entity>
        <ids:attribute><ids:name><ids:simpleValue>Tag</ids:simpleValue></ids:name>
          <ids:value><xs:restriction base="xs:string"><xs:pattern value="W0[1]"/></xs:restriction></ids:value>
        </ids:attribute>
      </ids:applicability>
      <ids:requirements>
        <ids:entity><ids:name><ids:simpleValue>IFCWALL</ids:simpleValue></ids:name></ids:entity>
        <ids:partOf relation="IFCRELCONTAINEDINSPATIALSTRUCTURE" cardinality="required">
          <ids:entity><ids:name><ids:simpleValue>IFCBUILDINGSTOREY</ids:simpleValue></ids:name></ids:entity>
        </ids:partOf>
        <ids:classification cardinality="required">
          <ids:value><ids:simpleValue>01.02</ids:simpleValue></ids:value>
          <ids:system><ids:simpleValue>Class A</ids:simpleValue></ids:system>
        </ids:classification>
        <ids:attribute cardinality="required"><ids:name><ids:simpleValue>Name</ids:simpleValue></ids:name>
          <ids:value><xs:restriction base="xs:string"><xs:length value="6"/></xs:restriction></ids:value>
        </ids:attribute>
        <ids:property dataType="IFCLABEL" cardinality="required">
          <ids:propertySet><ids:simpleValue>Pset_A</ids:simpleValue></ids:propertySet>
          <ids:baseName><ids:simpleValue>分级</ids:simpleValue></ids:baseName>
          <ids:value><xs:restriction base="xs:string">
            <xs:enumeration value="甲级"/><xs:enumeration value="乙级"/>
          </xs:restriction></ids:value>
        </ids:property>
        <ids:property dataType="IFCREAL" cardinality="required">
          <ids:propertySet><ids:simpleValue>Pset_A</ids:simpleValue></ids:propertySet>
          <ids:baseName><ids:simpleValue>Index</ids:simpleValue></ids:baseName>
          <ids:value><xs:restriction base="xs:double">
            <xs:minInclusive value="2.5"/><xs:maxExclusive value="3"/>
          </xs:restriction></ids:value>
        </ids:property>
        <ids:material cardinality="required"><ids:value><ids:simpleValue>Core</ids:simpleValue></ids:value></ids:material>
      </ids:requirements>
    </ids:specification>
  </ids:specifications>
</ids:ids>`;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'ids-audit-'));
  const dir = path.join(root,'allowed');
  await fs.mkdir(dir);
  const previous = process.env.REVIT_AI_IMPORT_ROOTS;
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  t.after(async () => {
    if(previous===undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = previous;
    await fs.rm(root,{recursive:true,force:true});
  });
  async function put(name,data) {
    const file=path.join(dir,name);
    await fs.writeFile(file,data);
    return file;
  }
  return {dir,put,ifcPath:await put('model.ifc',model),idsPath:await put('spec.ids',xml)};
}
const walls={facet:'entity',name:'IfcWall'};
const first={facet:'attribute',name:'Tag',value:'W01'};
const index={facet:'property',propertySet:'Pset_A',baseName:'Index',dataType:'IFCREAL'};
const spec=(requirements,opts={})=>({name:'Wall',ifcVersion:'IFC4',minOccurs:1,applicability:[walls,first],requirements,...opts});

test('XML: six facets, XSD restrictions, inherited Chinese type properties and exact receipt hashes', async t=>{
  const {ifcPath,idsPath,put}=await fixture(t);
  const out=await validateIfcIds({ifcPath,idsPath});
  assert.equal(out.verdict,'pass',JSON.stringify(out));
  assert.deepEqual(out.incomplete,[]);
  assert.equal(out.specifications[0].applicableCount,1);
  assert.deepEqual(out.deliveryReceipt,{schemaVersion:1,ifcSha256:hash(model),idsSha256:hash(xml),
    verdict:'pass',specificationCount:1,passedSpecifications:1,failedSpecifications:0,
    partialSpecifications:0,applicableEntities:1,failedEntities:0});
  assert.ok(ifcIdsReceiptSchema.safeParse(out.deliveryReceipt).success);
  for(const [old,value] of [['甲级','丙级'],['value="6"','value="7"'],['value="3"','value="2.5"'],
    ['Core','Other'],['01.02','1.02'],['IFCBUILDINGSTOREY','IFCSITE'],['IFCREAL','IFCINTEGER']]){
    const bad=await put('negative.ids',xml.replace(old,value));
    const result=await validateIfcIds({ifcPath,idsPath:bad});
    assert.equal(result.verdict,'fail',old);
    assert.equal(result.specifications[0].failedEntities[0].stepId,1);
  }
});

test('inline: six applicability/requirement facets, USERDEFINED ObjectType and numeric limits',async t=>{
  const {ifcPath}=await fixture(t);
  const facets=[{...walls,predefinedType:'Screen'},
    {facet:'attribute',name:'Name',value:{minLength:5,maxLength:6}},
    {...index,value:{minExclusive:2,maxInclusive:2.5}},
    {facet:'material',value:'Steel'},{facet:'classification',system:'Class A',value:'01.02'},
    {facet:'partOf',entity:{name:'IFCBUILDINGSTOREY'},relation:'IFCRELCONTAINEDINSPATIALSTRUCTURE'}];
  const input={ifcPath,specifications:[spec(facets,{applicability:facets})]};
  const out=await validateIfcIds(input);
  assert.equal(out.verdict,'pass',JSON.stringify(out));
  assert.equal(out.specifications[0].passedCount,1);
  assert.equal(out.deliveryReceipt.idsSha256,(await validateIfcIds(input)).deliveryReceipt.idsSha256);
  const bad=await validateIfcIds({ifcPath,specifications:[spec([{...index,value:{minExclusive:2.5}}])]});
  assert.equal(bad.verdict,'fail');
});

test('optional is not an exemption for wrong present values; prohibited and occurrence limits are enforced',async t=>{
  const {ifcPath}=await fixture(t);
  const absent={facet:'property',propertySet:'Pset_A',baseName:'Absent'};
  const never=[{facet:'entity',name:'IFCSLAB'}];
  const specifications=[
    spec([{...absent,cardinality:'optional'},{...absent,cardinality:'prohibited'}]),
    spec([{...index,value:3,cardinality:'optional'}]),
    spec([{...index,cardinality:'prohibited'}]),
    spec([absent],{applicability:never,minOccurs:0}),
    spec([absent],{applicability:never,minOccurs:1}),
    spec([walls],{applicability:[walls],minOccurs:0,maxOccurs:0}),
    spec([walls],{applicability:[walls],minOccurs:1,maxOccurs:1}),
  ].map((s,i)=>({...s,name:'Spec '+i}));
  const out=await validateIfcIds({ifcPath,specifications});
  assert.deepEqual(out.specifications.map(s=>s.status),['pass','fail','fail','not_applicable','fail','fail','fail']);
  assert.equal(out.verdict,'fail');
});

test('exact entity name excludes subtypes, failures capped but counts remain exact',async t=>{
  const {ifcPath}=await fixture(t);
  const out=await validateIfcIds({ifcPath,maxFailuresPerSpec:1,
    specifications:[spec([{...first,value:'none'}],{applicability:[walls]})]});
  assert.equal(out.verdict,'fail');
  const r=out.specifications[0];
  assert.deepEqual([r.applicableCount,r.failedCount,r.failedEntities.length,r.failedEntitiesTruncated],[2,2,1,true]);
  const sample=r.failedEntities[0];
  assert.equal(sample.entity,'IFCWALL');
  assert.equal(sample.globalId,String(sample.stepId).padStart(22,'0'));
  assert.ok(sample.name.startsWith('Wall ') && sample.reasons.length>0);
  assert.equal(out.deliveryReceipt.failedEntities,2);
});

test('fail closed on hazardous regex, unknown XML facets and restrictions, and truncated STEP',async t=>{
  const {ifcPath,put,idsPath}=await fixture(t);
  for (const pattern of ['(a+)+$','(a)\\1','[','a'.repeat(257)]) {
    const out=await validateIfcIds({ifcPath,specifications:[spec([{...first,value:{pattern}}])]});
    assert.equal(out.verdict,'partial',pattern);
    assert.ok(out.incomplete.includes('unsupported_or_unsafe_regex_pattern'));
  }
  for (const badXml of [xml.replace('<ids:requirements>','<ids:requirements><ids:futureFacet/>'),
    xml.replace('<ids:material ', '<ids:material xmlns:ids="urn:other" '),
    xml.replace('xs:length','xs:fractionDigits'),xml.replace('W0[1]','(a+)+$')]) {
    const out=await validateIfcIds({ifcPath,idsPath:await put('unknown.ids',badXml)});
    assert.equal(out.verdict,'partial',JSON.stringify(out));
    assert.ok(out.incomplete.length);
  }
  const partial=await validateIfcIds({idsPath,ifcPath:await put('truncated.ifc',model.split('END-ISO')[0])});
  assert.equal(partial.verdict,'partial');
  assert.ok(partial.incomplete.length);
});

test('XML rejects DTD and entity declarations, unsafe paths, oversize files and aliases',async t=>{
  const {dir,put,ifcPath,idsPath}=await fixture(t);
  for(const declaration of ['<!DOCTYPE ids [<!ENTITY e SYSTEM "file:///never-read">]>','<!ENTITY boom "x">']){
    const unsafe=await put('unsafe.ids',xml.replace('<ids:ids ',declaration+'\n<ids:ids '));
    await assert.rejects(validateIfcIds({ifcPath,idsPath:unsafe}));
  }
  const hard=path.join(dir,'hard.ids');
  await fs.link(idsPath,hard);
  await fs.mkdir(path.join(dir,'inner'));
  await put('inner/spec.ids',xml);
  await fs.symlink(path.join(dir,'inner'),path.join(dir,'alias'),process.platform==='win32'?'junction':'dir');
  for(const file of [await put('../outside.ids',xml),hard,path.join(dir,'alias','spec.ids'),
    await put('large.ids',xml+' '.repeat(10*1024*1024)),await put('other.xml',xml)]){
    await assert.rejects(validateIfcIds({ifcPath,idsPath:file}));
  }
});

test('strict schema requires exactly one source, bounded failures and rejects extra keys',async t=>{
  const {ifcPath,idsPath}=await fixture(t);
  const specifications=[spec([walls])];
  for(const args of [{},{idsPath,specifications},{idsPath,maxFailuresPerSpec:0},{idsPath,maxFailuresPerSpec:201},
    {specifications,write:true},{specifications:[spec([{...first,write:true}])]}]){
    assert.equal(ifcIdsInputSchema.safeParse({ifcPath,...args}).success,false);
  }
});

test('stdio delivery profile: strict read-only tools and live validator receipts consumed offline',async t=>{
  const {dir,ifcPath,idsPath}=await fixture(t);
  const client=new Client({name:'ifc-contract',version:'1.0.0'});
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[path.resolve(import.meta.dirname,'../revit-custom.mjs')],stderr:'pipe',
      env:{REVIT_AI_CONFIG:path.join(dir,'unused.json'),REVIT_AI_IMPORT_ROOTS:dir,
        REVIT_AUTO_SCHEMA_MODE:'direct',REVIT_AUTO_TOOL_PROFILE:'delivery'}}));
    const {tools}=await client.listTools();
    const inspect='revit_ifc_inspect',validate='revit_ifc_validate_ids';
    async function call(name,args){
      const res=await client.callTool({name,arguments:args});
      assert.ok(!res.isError,JSON.stringify(res.content));
      return JSON.parse(res.content[0].text);
    }
    for(const name of [inspect,validate]){
      const tool=tools.find(v=>v.name===name);
      assert.ok(tool,name);
      assert.equal(tool.annotations.readOnlyHint,true);
      assert.equal(tool.annotations.destructiveHint,false);
      assert.equal(tool.annotations.idempotentHint,true);
      assert.equal(tool.inputSchema.additionalProperties,false);
      const args=name===inspect?{path:ifcPath}:{ifcPath,idsPath};
      assert.equal((await client.callTool({name,arguments:{...args,write:true}})).isError,true);
    }
    assert.equal((await call(inspect,{path:ifcPath})).sha256,hash(model));
    for(const [params,expected] of [[{idsPath},'Pass'],[{specifications:[spec([{...first,value:'invalid'}])]},'Blocker']]){
      const {deliveryReceipt}=await call(validate,{ifcPath,...params});
      const ready=await call('revit_delivery_readiness',{scopeDigest:'a'.repeat(32),revision:4,idsAudit:deliveryReceipt});
      assert.equal(ready.items.find(i=>i.key==='idsAudit').status,expected);
      assert.equal(ready.ready,false);
    }
  } finally {await client.close();}
});

test('unit-bearing property values stay unverified when project units do not prove SI',async t=>{
  const {put}=await fixture(t);
  const ifcPath=await put('raw-units.ifc',model.replace('IFCREAL(2.5)','IFCLENGTHMEASURE(2.5)'));
  const out=await validateIfcIds({ifcPath,specifications:[spec([{
    ...index,dataType:'IFCLENGTHMEASURE',value:{minInclusive:2,maxInclusive:3}
  }])]});
  assert.equal(out.verdict,'partial');
  assert.ok(out.incomplete.includes('unresolved_ifc_property_units'));
});

test('an unknown imported object or a deep part-of cycle prevents an optimistic pass',async t=>{
  const {put}=await fixture(t);
  const cycle=model.replace('ENDSEC;\nEND-ISO-10303-21;',"#50=IFCSITE('0000000000000000000050',$,'Site',$,$,$,$,$,.ELEMENT.,$,$,$,$,$);\n#51=IFCRELAGGREGATES('0000000000000000000051',$,$,$,#4,(#50));\n#52=IFCRELAGGREGATES('0000000000000000000052',$,$,$,#50,(#4));\nENDSEC;\nEND-ISO-10303-21;");
  const modelWithUnknown=model.replace('ENDSEC;\nEND-ISO-10303-21;',"#53=IFCUNRECOGNISEDEXTENSION('0000000000000000000053',$,'Extension',$,$,$,$);\nENDSEC;\nEND-ISO-10303-21;");
  for(const [file,contents,requirement] of [
    ['cycle.ifc',cycle,{facet:'partOf',entity:{name:'IFCSITE'}}],
    ['unknown.ifc',modelWithUnknown,walls]
  ]) {
    const input={ifcPath:await put(file,contents),specifications:[spec([requirement])]};
    const out=await validateIfcIds(input);
    assert.equal(out.verdict,'partial',JSON.stringify(out));
    assert.ok(out.incomplete.length);
  }
});
