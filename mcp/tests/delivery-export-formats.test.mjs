import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { fileURLToPath } from 'node:url';
import { exportDeliveryPackage, deliveryExportRequestSchema, coordinationInventoryCode, auditCoordinationIfc } from '../delivery-export.mjs';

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
