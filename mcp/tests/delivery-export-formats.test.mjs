import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { fileURLToPath } from 'node:url';
import { planInventoryDelivery, exportDeliveryPackage, deliveryExportRequestSchema, coordinationInventoryCode, auditCoordinationIfc } from '../delivery-export.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('deliveryExportRequestSchema exposes PDF, DWG, and NWC options', () => {
  assert.ok(deliveryExportRequestSchema.includePdf);
  assert.ok(deliveryExportRequestSchema.pdfViewIds);
  assert.ok(deliveryExportRequestSchema.includeDwg);
  assert.ok(deliveryExportRequestSchema.dwgViewIds);
  assert.ok(deliveryExportRequestSchema.includeNwc);
  assert.ok(deliveryExportRequestSchema.nwcViewId);
});

test('exportDeliveryPackage dispatches revit.export.pdf, revit.export.dwg, and revit.export.nwc and records manifest', async () => {
  const exportsRoot = path.join(packageRoot, 'exports');
  await fs.mkdir(exportsRoot, { recursive: true });
  const baseDir = await fs.mkdtemp(path.join(exportsRoot, 'test-delivery-formats-'));
  const calls = [];
  const callRevit = async (method, params) => {
    calls.push({ method, params });
    if (method === 'revit.export.pdf') {
      return {
        exported: true,
        outputDirectory: path.join(params.outputDirectory, 'pdf-mock'),
        fileCount: 1,
        files: [{ outputPath: path.join(params.outputDirectory, 'pdf-mock', 'sheets.pdf'), fileName: 'sheets.pdf', bytes: 2048, sha256: 'aaa' }],
        saved: false
      };
    }
    if (method === 'revit.export.dwg') {
      return {
        exported: true,
        outputDirectory: path.join(params.outputDirectory, 'dwg-mock'),
        fileCount: 2,
        files: [
          { outputPath: path.join(params.outputDirectory, 'dwg-mock', 'plan_1.dwg'), fileName: 'plan_1.dwg', bytes: 4096, sha256: 'bbb' },
          { outputPath: path.join(params.outputDirectory, 'dwg-mock', 'plan_2.dwg'), fileName: 'plan_2.dwg', bytes: 5120, sha256: 'ccc' }
        ],
        saved: false
      };
    }
    if (method === 'revit.export.nwc') {
      return {
        exported: false,
        exporterAvailable: false,
        reason: 'navisworks_exporter_not_installed',
        saved: false
      };
    }
    throw new Error(`Unexpected method ${method}`);
  };

  try {
    const out = await exportDeliveryPackage({
      documentIdentity: 'doc-fmt-1',
      expectedRevision: 7,
      outputDirectory: path.join(baseDir, 'pkg'),
      includeAudit: false,
      includePdf: true,
      pdfViewIds: [1001, 1002],
      pdfFileName: 'sheets.pdf',
      pdfCombine: true,
      includeDwg: true,
      dwgViewIds: [1001, 1002],
      dwgFileNamePrefix: 'plan',
      includeNwc: true,
      nwcFileName: 'coord.nwc'
    }, callRevit);

    assert.equal(out.status, 'delivery_package_exported');
    assert.deepEqual(calls.map(c => c.method), ['revit.export.pdf', 'revit.export.dwg', 'revit.export.nwc']);
    assert.equal(out.pdf.exported, true);
    assert.equal(out.dwg.fileCount, 2);
    assert.equal(out.nwc.exporterAvailable, false);
    assert.ok(out.warnings.some(w => w.includes('navisworks_exporter_not_installed')));

    const md = await fs.readFile(out.reportMarkdownPath, 'utf8');
    assert.match(md, /## PDF Export/);
    assert.match(md, /## DWG Export/);
    assert.match(md, /## NWC Export/);
  } finally {
    await fs.rm(baseDir, { recursive: true, force: true });
  }
});

test('Inventories use full native UniqueId; detached IFC data cannot pass', () => {
  const code=coordinationInventoryCode('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-12345678');
  assert.equal(code,'RA-AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE-12345678');
  assert.throws(()=>coordinationInventoryCode('957'));
  const base=`#1=IFCDUCTSEGMENT('0123456789abcdefghijkl',$,'Name, O''Brien;','desc',$,$,$,$,$);
#2=IFCPROPERTYSINGLEVALUE('InventoryCode',$,IFCLABEL('${code}'),$);
#3=IFCPROPERTYSET('b',$,'RevitAuto_Identity',$,(#2));`;
  const link="#4=IFCRELDEFINESBYPROPERTIES('c',$,$,$,(#1),#3);";
  assert.equal(auditCoordinationIfc(base,[code]).status,'incomplete');
  assert.equal(auditCoordinationIfc(base+link,[code]).status,'verified');
  assert.equal(auditCoordinationIfc(base+link.replace('#1','#99'),[code]).status,'incomplete');
});
test('coordination BOQ has the same UID code and fails an unpinned or disabled workflow', async () => {
  const uid='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-12345678';
  const root=path.join(packageRoot,'exports');
  await fs.mkdir(root,{recursive:true});
  const dir=await fs.mkdtemp(path.join(root,'test-coordination-'));
  const args={documentIdentity:'doc',expectedRevision:7,outputDirectory:dir,includeAudit:false,coordinationTakeoff:true};
  let mode='strict';
  const callRevit=async(method,p)=>{
    if(method==='revit.context.get')return {document:{identity:'doc',revision:7},coordinationMode:{mode}};
    assert.equal(p.expectedRevision,7);
    if(method==='revit.boq.extract')return {details:p.categories.includes('OST_DuctCurves')?[{elementId:1,category:'OST_DuctCurves',lengthM:2}]:[]};
    if(method==='revit.search')return {items:[{id:1,uniqueId:uid}],hasMore:false};
    throw new Error(method);
  };
  try {
    await assert.rejects(exportDeliveryPackage(args,callRevit),/deep-coordination/);
    mode='coordination';
    const out=await exportDeliveryPackage(args,callRevit);
    const contents=await fs.readFile(out.coordinationTakeoff.files[0],'utf8');
    assert.ok(contents.includes(coordinationInventoryCode(uid)));
    const xlsx=await fs.readFile(out.coordinationTakeoff.spreadsheet);
    assert.equal(xlsx.subarray(0,2).toString(),'PK');
    assert.equal(out.coordinationTakeoff.ifcAudit.status,'not_exported');
  } finally {
    await fs.rm(dir,{recursive:true,force:true});
  }
});

test('native IFC inherited-code handling requires the exact rollback target and protected-code digest', async ()=>{
 const {ifcRequest}=await import('../native-model-export.mjs');
 const input={documentIdentity:'unit-test',expectedRevision:1,outputDirectory:'C:/workspace/exports',fileName:'test.ifc',
  viewId:5,inventoryPset:true,inventoryProbeDigest:'a'.repeat(64),inventoryProbeCount:20,
  inventoryIncrementIds:[11,12],inventoryProtectedDigest:'b'.repeat(64)};
 assert.equal(ifcRequest.parse(input).inventoryIncrementIds.length,2);
 for(const change of [{inventoryIncrementIds:[11,11]},{inventoryProtectedDigest:undefined},{inventoryProbeCount:2},{inventoryProbeDigest:undefined},{inventoryPset:false}]){
  assert.equal(ifcRequest.safeParse({...input,...change}).success,false);
 }
});

const physical = (elementId,category,extra={})=>({
  elementId,category,uniqueId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-'+elementId.toString(16).padStart(8,'0'),...extra
});

test('All-discipline split/copy plan protects actual owners and has order-independent digests',()=>{
  const source=physical(1,'OST_Walls');
  source.inventoryValue=coordinationInventoryCode(source.uniqueId);
  const copy=physical(4,'OST_Walls',{inventoryValue:source.inventoryValue});
  const clear=physical(5,'OST_StructuralFraming',{inventoryValue:null});
  const result=planInventoryDelivery([source,copy,clear]);
  assert.deepEqual(result.plan.inventoryIncrementIds,[4,5]);
  assert.equal(result.writeCount,2);
  assert.deepEqual(result.inheritedCopies,[{elementId:4,protectedOriginalElementId:1}]);
  assert.deepEqual(result.plan,planInventoryDelivery([clear,copy,source]).plan);
  assert.equal(result.plan.inventoryProtectedDigest,planInventoryDelivery([source]).plan.inventoryDigest);
  assert.equal(planInventoryDelivery([source]).writeCount,0);
  assert.equal(copy.inventoryValue,source.inventoryValue); // planner is read-only
  assert.throws(()=>planInventoryDelivery([copy]),/unverified/);
  assert.throws(()=>planInventoryDelivery([source,{...copy,inventoryValue:'!private'}]),/unverified/);
  assert.throws(()=>planInventoryDelivery([source,{...copy,uniqueId:source.uniqueId}]),/duplicate/);
  assert.throws(()=>planInventoryDelivery([{...source,uniqueId:null}]),/UniqueId/);
  assert.throws(()=>planInventoryDelivery([{...source,uniqueId:source.uniqueId+'!'}]),/UniqueId/);
  assert.throws(()=>planInventoryDelivery([{...source,areaM2:-1}]),/quantity/);
  assert.throws(()=>auditCoordinationIfc('',[source.inventoryValue,source.inventoryValue]),/duplicate/);
});

test('IFC4 real relationship audit covers architecture, structures and MEP and rejects conflicting Psets',()=>{
  const a=coordinationInventoryCode(physical(1,'OST_Doors').uniqueId);
  const b=coordinationInventoryCode(physical(2,'OST_Truss').uniqueId);
  const step = (entity,code)=>"#1="+entity+"('0123456789abcdefghijkl',$,$,$,$,$,$,$,$);"+
    "#2=IFCPROPERTYSINGLEVALUE('InventoryCode',$,IFCIDENTIFIER('"+code+"'),$);"+
    "#3=IFCPROPERTYSET('b',$,'RevitAuto_Identity',$,(#2));#4=IFCRELDEFINESBYPROPERTIES('c',$,$,$,(#1),#3);";
  for(const entity of ['IFCWALL','IFCDOOR','IFCWINDOW','IFCSLAB','IFCCURTAINWALL','IFCSTAIR','IFCCOLUMN','IFCBEAM','IFCFOOTING','IFCELEMENTASSEMBLY','IFCPIPESEGMENT']){
    const single=step(entity,a);
    assert.equal(auditCoordinationIfc(single,[a]).status,'verified',entity);
    assert.equal(auditCoordinationIfc(single.replace('(#2)','(#2,#2)'),[a]).status,'incomplete');
    const rel = "#6=IFCRELDEFINESBYPROPERTIES('d',$,$,$,(#1),";
    assert.equal(auditCoordinationIfc(single+rel+"#3);",[a]).status,'verified');
    assert.equal(auditCoordinationIfc(single+"#5=IFCPROPERTYSET('e',$,'RevitAuto_Identity',$,(#2));"+rel+"#5);",[a]).status,'incomplete');
    assert.equal(auditCoordinationIfc(single.replace('(#2)','(#2,#5)')+"#5=IFCPROPERTYSINGLEVALUE('InventoryCode',$,IFCLABEL('"+b+"'),$);",[a]).status,'incomplete');
  }
});

test('Scoped multi-discipline BOQ package groups metric quantities and flags a missing native door host',async()=>{
  const rows=[physical(1,'OST_Walls',{areaM2:10}),physical(2,'OST_Doors',{hostId:null}),physical(3,'OST_CurtainWallPanels',{areaM2:4}),
    physical(4,'OST_StructuralTruss',{lengthM:7}),physical(5,'OST_StructuralFoundation',{volumeM3:2}),physical(6,'OST_DuctFitting')];
  const root=path.join(packageRoot,'exports');
  await fs.mkdir(root,{recursive:true});
  const dir=await fs.mkdtemp(path.join(root,'test-all-disciplines-'));
  const args={documentIdentity:'doc',expectedRevision:7,outputDirectory:dir,includeAudit:false,coordinationTakeoff:true,inventoryScope:'allDisciplines'};
  const call=async(method,p)=>{
    if(method==='revit.context.get')return {document:{identity:'doc',revision:7},coordinationMode:{mode:'coordination'}};
    assert.equal(method,'revit.boq.extract');
    return {details:rows.filter(r=>p.categories.includes(r.category))};
  };
  try{
    const delivery=await exportDeliveryPackage(args,call);
    assert.equal(delivery.status,'delivery_package_partial');
    assert.ok(delivery.warnings.includes('inventory_host_confirmation_required'));
    const result=delivery.coordinationTakeoff;
    assert.equal(result.rowCount,6);
    assert.equal(result.files.length,3);
    const summary=Object.fromEntries(result.inventoryAudit.byDiscipline.map(r=>[r.discipline,r]));
    assert.equal(summary.Architecture.areaM2,14);
    assert.equal(summary.Structure.volumeM3,2);
    assert.equal(summary.Structure.lengthM,7);
    assert.equal(summary.MEP.count,1);
    assert.deepEqual(result.inventoryAudit.issues,[{elementId:2,reason:'missing_host'}]);
    assert.equal(result.inventoryAudit.writeCount,6);
    await assert.rejects(exportDeliveryPackage({...args,includeIfc:true,ifcVersion:'IFC2x3CV2'},call),/IFC4/);
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('Native all-discipline Pset schema remains explicit and does not weaken existing IFC requests',async()=>{
  const {ifcRequest}=await import('../native-model-export.mjs');
  const args={documentIdentity:'unit-test',expectedRevision:1,outputDirectory:'C:/workspace/exports',fileName:'test.ifc',
    viewId:7,inventoryPset:true,inventoryScope:'allDisciplines',ifcVersion:'IFC4'};
  assert.equal(ifcRequest.parse(args).inventoryScope,'allDisciplines');
  for(const change of [{inventoryScope:'everything'},{inventoryPset:false},{ifcVersion:'IFC2x3CV2'},{viewId:undefined}])
    assert.equal(ifcRequest.safeParse({...args,...change}).success,false);
  assert.ok(ifcRequest.safeParse({...args,inventoryScope:undefined,ifcVersion:'IFC2x3CV2'}).success);
});
