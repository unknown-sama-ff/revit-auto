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

test('coordinationInventory reuses valid BOQ uniqueId with zero revit.search calls', async () => {
  const rows = [
    physical(101, 'OST_DuctCurves', { lengthM: 4.5 }),
    physical(102, 'OST_PipeCurves', { lengthM: 3.2 }),
    physical(103, 'OST_CableTray', { lengthM: 6.0 })
  ];
  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-reuse-uid-'));
  const searchCalls = [];
  let contextGetCalls = 0;
  const callRevit = async (method, p) => {
    if (method === 'revit.context.get') {
      contextGetCalls++;
      return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
    }
    if (method === 'revit.boq.extract') {
      return { details: rows.filter(r => p.categories.includes(r.category)) };
    }
    if (method === 'revit.search') {
      searchCalls.push(p.category);
      throw new Error(`Unexpected revit.search call for ${p.category}`);
    }
    throw new Error(`Unexpected method ${method}`);
  };
  try {
    const out = await exportDeliveryPackage({
      documentIdentity: 'doc',
      expectedRevision: 7,
      outputDirectory: dir,
      includeAudit: false,
      coordinationTakeoff: true
    }, callRevit);
    assert.equal(searchCalls.length, 0);
    assert.equal(contextGetCalls, 3);
    assert.equal(out.coordinationTakeoff.rowCount, 3);
    const allCsv = (await Promise.all(out.coordinationTakeoff.files.map(f => fs.readFile(f, 'utf8')))).join('\n');
    for (const row of rows) {
      assert.ok(allCsv.includes(coordinationInventoryCode(row.uniqueId)), `missing code for ${row.elementId}`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinationInventory falls back to revit.search only for categories with missing uniqueId', async () => {
  const duct1 = physical(201, 'OST_DuctCurves');
  const duct2 = physical(202, 'OST_DuctCurves');
  const pipeHasUid = physical(203, 'OST_PipeCurves');
  const pipeUndefUid = physical(204, 'OST_PipeCurves');
  const pipeNullUid = physical(205, 'OST_PipeCurves');
  const pipeEmptyUid = physical(206, 'OST_PipeCurves');
  const tray1 = physical(207, 'OST_CableTray');
  const boqRows = [
    duct1,
    duct2,
    pipeHasUid,
    { elementId: pipeUndefUid.elementId, category: pipeUndefUid.category },
    { elementId: pipeNullUid.elementId, category: pipeNullUid.category, uniqueId: null },
    { elementId: pipeEmptyUid.elementId, category: pipeEmptyUid.category, uniqueId: '' },
    tray1
  ];
  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-mixed-uid-'));
  const searchCategories = [];
  const callRevit = async (method, p) => {
    if (method === 'revit.context.get') return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
    if (method === 'revit.boq.extract') return { details: boqRows.filter(r => p.categories.includes(r.category)) };
    if (method === 'revit.search') {
      searchCategories.push(p.category);
      assert.equal(p.category, 'OST_PipeCurves');
      return {
        items: [
          { id: pipeHasUid.elementId, uniqueId: pipeHasUid.uniqueId },
          { id: pipeUndefUid.elementId, uniqueId: pipeUndefUid.uniqueId },
          { id: pipeNullUid.elementId, uniqueId: pipeNullUid.uniqueId },
          { id: pipeEmptyUid.elementId, uniqueId: pipeEmptyUid.uniqueId }
        ],
        hasMore: false
      };
    }
    throw new Error(`Unexpected method ${method}`);
  };
  try {
    const out = await exportDeliveryPackage({
      documentIdentity: 'doc',
      expectedRevision: 7,
      outputDirectory: dir,
      includeAudit: false,
      coordinationTakeoff: true
    }, callRevit);
    assert.deepEqual(searchCategories, ['OST_PipeCurves']);
    assert.equal(out.coordinationTakeoff.rowCount, 7);
    const allCsv = (await Promise.all(out.coordinationTakeoff.files.map(f => fs.readFile(f, 'utf8')))).join('\n');
    for (const row of [duct1, duct2, pipeHasUid, pipeUndefUid, pipeNullUid, pipeEmptyUid, tray1]) {
      assert.ok(allCsv.includes(coordinationInventoryCode(row.uniqueId)), `missing code for ${row.elementId}`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinationInventory fails closed on malformed non-empty BOQ uniqueId without revit.search fallback', async () => {
  const validUid = physical(301, 'OST_DuctCurves').uniqueId;
  const malformedValues = ['957', 123, '   ', false, 0, `${validUid}!`];
  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-malformed-uid-'));
  try {
    for (const badUniqueId of malformedValues) {
      let searchCalls = 0;
      const callRevit = async (method, p) => {
        if (method === 'revit.context.get') return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
        if (method === 'revit.boq.extract') {
          return { details: p.categories.includes('OST_DuctCurves') ? [{ elementId: 301, category: 'OST_DuctCurves', uniqueId: badUniqueId }] : [] };
        }
        if (method === 'revit.search') {
          searchCalls++;
          return { items: [{ id: 301, uniqueId: validUid }], hasMore: false };
        }
        throw new Error(`Unexpected method ${method}`);
      };
      await assert.rejects(
        exportDeliveryPackage({
          documentIdentity: 'doc',
          expectedRevision: 7,
          outputDirectory: dir,
          includeAudit: false,
          coordinationTakeoff: true
        }, callRevit),
        /Missing or unsupported native UniqueId/
      );
      assert.equal(searchCalls, 0, `revit.search should not be called for malformed uniqueId ${JSON.stringify(badUniqueId)}`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinationInventory rejects invalid elementId even when BOQ uniqueId is valid', async () => {
  const validUid = physical(401, 'OST_DuctCurves').uniqueId;
  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-invalid-id-'));
  try {
    for (const badId of [0, -1, '401', 1.5, null]) {
      let searchCalls = 0;
      const callRevit = async (method, p) => {
        if (method === 'revit.context.get') return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
        if (method === 'revit.boq.extract') {
          return { details: p.categories.includes('OST_DuctCurves') ? [{ elementId: badId, category: 'OST_DuctCurves', uniqueId: validUid }] : [] };
        }
        if (method === 'revit.search') {
          searchCalls++;
          return { items: [{ id: badId, uniqueId: validUid }], hasMore: false };
        }
        throw new Error(`Unexpected method ${method}`);
      };
      await assert.rejects(
        exportDeliveryPackage({
          documentIdentity: 'doc',
          expectedRevision: 7,
          outputDirectory: dir,
          includeAudit: false,
          coordinationTakeoff: true
        }, callRevit),
        /Incomplete native identifier inventory/
      );
      assert.equal(searchCalls, 0);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinationInventory rejects duplicate uniqueId across BOQ and revit.search sources', async () => {
  const sharedUid = physical(501, 'OST_DuctCurves').uniqueId;
  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-dup-uid-'));
  try {
    // Cross-source duplicate: 1 from BOQ row, 1 from revit.search (different case)
    const callMixed = async (method, p) => {
      if (method === 'revit.context.get') return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
      if (method === 'revit.boq.extract') {
        const rows = [
          { elementId: 501, category: 'OST_DuctCurves', uniqueId: sharedUid },
          { elementId: 502, category: 'OST_PipeCurves' }
        ];
        return { details: rows.filter(r => p.categories.includes(r.category)) };
      }
      if (method === 'revit.search') {
        assert.equal(p.category, 'OST_PipeCurves');
        return { items: [{ id: 502, uniqueId: sharedUid.toUpperCase() }], hasMore: false };
      }
      throw new Error(`Unexpected method ${method}`);
    };
    await assert.rejects(
      exportDeliveryPackage({
        documentIdentity: 'doc',
        expectedRevision: 7,
        outputDirectory: dir,
        includeAudit: false,
        coordinationTakeoff: true
      }, callMixed),
      /Duplicate native identifiers/
    );

    // BOQ-only duplicate: both rows carry the same uniqueId directly
    let searchCalls = 0;
    const callBoqOnly = async (method, p) => {
      if (method === 'revit.context.get') return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
      if (method === 'revit.boq.extract') {
        const rows = [
          { elementId: 501, category: 'OST_DuctCurves', uniqueId: sharedUid },
          { elementId: 502, category: 'OST_PipeCurves', uniqueId: sharedUid.toUpperCase() }
        ];
        return { details: rows.filter(r => p.categories.includes(r.category)) };
      }
      if (method === 'revit.search') {
        searchCalls++;
        return { items: [], hasMore: false };
      }
      throw new Error(`Unexpected method ${method}`);
    };
    await assert.rejects(
      exportDeliveryPackage({
        documentIdentity: 'doc',
        expectedRevision: 7,
        outputDirectory: dir,
        includeAudit: false,
        coordinationTakeoff: true
      }, callBoqOnly),
      /Duplicate native identifiers/
    );
    assert.equal(searchCalls, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinationInventory consolidates revit.boq.extract into 1 call for default MEP and allDisciplines', async () => {
  const mepRows = [
    physical(601, 'OST_DuctCurves', { lengthM: 5.0 }),
    physical(602, 'OST_PipeCurves', { lengthM: 4.0 }),
    physical(603, 'OST_CableTray', { lengthM: 3.0 }),
    physical(604, 'OST_GenericModel', { volumeM3: 1.0 })
  ];
  const allRows = [
    ...mepRows,
    physical(605, 'OST_Walls', { areaM2: 12.0 }),
    physical(606, 'OST_StructuralColumns', { volumeM3: 2.5 }),
    physical(607, 'OST_FlexDuctCurves', { lengthM: 2.0 })
  ];
  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-consolidated-'));
  try {
    // Default MEP coordination mode: 1 revit.boq.extract call (18 categories) instead of 4
    const mepBoqCalls = [];
    let mepContextCalls = 0;
    const outMep = await exportDeliveryPackage({
      documentIdentity: 'doc',
      expectedRevision: 7,
      outputDirectory: path.join(dir, 'mep'),
      includeAudit: false,
      coordinationTakeoff: true
    }, async (method, p) => {
      if (method === 'revit.context.get') {
        mepContextCalls++;
        return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
      }
      if (method === 'revit.boq.extract') {
        mepBoqCalls.push(p.categories);
        const set = new Set(p.categories);
        const details = mepRows.filter(r => set.has(r.category));
        return {
          documentIdentity: 'doc',
          documentRevision: 7,
          detailsTruncated: false,
          detailsReturnedCount: details.length,
          totals: { elementCount: details.length },
          details
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    assert.equal(mepBoqCalls.length, 1);
    assert.equal(mepBoqCalls[0].length, 18);
    assert.equal(mepContextCalls, 3);
    assert.equal(outMep.coordinationTakeoff.rowCount, 4);

    // allDisciplines mode: 1 revit.boq.extract call (41 categories) instead of 7
    const allBoqCalls = [];
    let allContextCalls = 0;
    const outAll = await exportDeliveryPackage({
      documentIdentity: 'doc',
      expectedRevision: 7,
      outputDirectory: path.join(dir, 'all'),
      includeAudit: false,
      coordinationTakeoff: true,
      inventoryScope: 'allDisciplines'
    }, async (method, p) => {
      if (method === 'revit.context.get') {
        allContextCalls++;
        return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
      }
      if (method === 'revit.boq.extract') {
        allBoqCalls.push(p.categories);
        const set = new Set(p.categories);
        const details = allRows.filter(r => set.has(r.category));
        return {
          documentIdentity: 'doc',
          documentRevision: 7,
          detailsTruncated: false,
          detailsReturnedCount: details.length,
          totals: { elementCount: details.length },
          details
        };
      }
      throw new Error(`Unexpected method ${method}`);
    });
    assert.equal(allBoqCalls.length, 1);
    assert.equal(allBoqCalls[0].length, 41);
    assert.equal(allContextCalls, 3);
    assert.equal(outAll.coordinationTakeoff.rowCount, 7);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinationInventory re-bucketing yields bit-for-bit identical exports and audit on interleaved ElementMulticategoryFilter output', async () => {
  const flexDuctOwner = physical(701, 'OST_FlexDuctCurves', { categoryName: 'FlexDuct', typeName: 'FD-1', material: 'Alu', lengthM: 1.1 });
  flexDuctOwner.inventoryValue = coordinationInventoryCode(flexDuctOwner.uniqueId);
  const wallOwner = physical(702, 'OST_Walls', { categoryName: 'Walls', typeName: 'W-200', material: 'Concrete', areaM2: 14.3 });
  wallOwner.inventoryValue = coordinationInventoryCode(wallOwner.uniqueId);

  // Interleave extraMep, structure, and architecture BEFORE legacyGroups to simulate Revit ElementMulticategoryFilter
  const interleavedRows = [
    flexDuctOwner,
    physical(703, 'OST_FlexPipeCurves', { categoryName: 'FlexPipe', typeName: 'FP-1', material: 'PEX', lengthM: 2.3 }),
    physical(704, 'OST_Conduit', { categoryName: 'Conduit', typeName: 'C-25', material: 'PVC', lengthM: 3.7, inventoryValue: wallOwner.inventoryValue }),
    physical(705, 'OST_StructuralFraming', { categoryName: 'Framing', typeName: 'B-300', material: 'Concrete', lengthM: 6.2, volumeM3: 1.8 }),
    wallOwner,
    physical(706, 'OST_Doors', { categoryName: 'Doors', typeName: 'D-900', material: 'Wood', hostId: null }),
    physical(707, 'OST_GenericModel', { categoryName: 'Generic', typeName: 'GM-1', material: 'Steel', volumeM3: 0.4 }),
    physical(708, 'OST_CableTray', { categoryName: 'CableTray', typeName: 'CT-200', material: 'Steel', lengthM: 5.5, inventoryValue: flexDuctOwner.inventoryValue }),
    physical(709, 'OST_PipeCurves', { categoryName: 'Pipe', typeName: 'DN100', material: 'Steel', lengthM: 8.1 }),
    physical(710, 'OST_DuctCurves', { categoryName: 'Duct', typeName: 'D-400', material: 'Galv', lengthM: 9.4 }),
    physical(711, 'OST_Windows', { categoryName: 'Windows', typeName: 'Win-1', material: 'Glass', hostId: null }),
    physical(712, 'OST_ElectricalFixtures', { categoryName: 'ElecFix', typeName: 'Socket', material: 'Plastic', areaM2: 0.1 })
  ];

  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-determinism-'));
  try {
    let singleBoqCalls = 0;
    const singleOut = await exportDeliveryPackage({
      documentIdentity: 'doc-det',
      expectedRevision: 9,
      outputDirectory: path.join(dir, 'single'),
      includeAudit: false,
      coordinationTakeoff: true,
      inventoryScope: 'allDisciplines'
    }, async (method, p) => {
      if (method === 'revit.context.get') return { document: { identity: 'doc-det', revision: 9 }, coordinationMode: { mode: 'coordination' } };
      if (method === 'revit.boq.extract') {
        singleBoqCalls++;
        const set = new Set(p.categories);
        const details = interleavedRows.filter(r => set.has(r.category));
        return { documentIdentity: 'doc-det', documentRevision: 9, detailsTruncated: false, detailsReturnedCount: details.length, totals: { elementCount: details.length }, details };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    let fallbackBoqCalls = 0;
    const fallbackOut = await exportDeliveryPackage({
      documentIdentity: 'doc-det',
      expectedRevision: 9,
      outputDirectory: path.join(dir, 'fallback'),
      includeAudit: false,
      coordinationTakeoff: true,
      inventoryScope: 'allDisciplines'
    }, async (method, p) => {
      if (method === 'revit.context.get') return { document: { identity: 'doc-det', revision: 9 }, coordinationMode: { mode: 'coordination' } };
      if (method === 'revit.boq.extract') {
        fallbackBoqCalls++;
        const set = new Set(p.categories);
        const details = interleavedRows.filter(r => set.has(r.category));
        if (fallbackBoqCalls === 1) {
          return { documentIdentity: 'doc-det', documentRevision: 9, detailsTruncated: true, detailsReturnedCount: details.length, totals: { elementCount: details.length + 1 }, details };
        }
        return { documentIdentity: 'doc-det', documentRevision: 9, detailsTruncated: false, detailsReturnedCount: details.length, totals: { elementCount: details.length }, details };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    assert.equal(singleBoqCalls, 1);
    assert.equal(fallbackBoqCalls, 8); // 1 truncated consolidated + 7 per-group
    assert.equal(singleOut.coordinationTakeoff.rowCount, fallbackOut.coordinationTakeoff.rowCount);
    assert.deepEqual(singleOut.coordinationTakeoff.inventoryAudit, fallbackOut.coordinationTakeoff.inventoryAudit);
    assert.deepEqual(singleOut.coordinationTakeoff.checksums, fallbackOut.coordinationTakeoff.checksums);

    const xlsxSingle = await fs.readFile(singleOut.coordinationTakeoff.spreadsheet);
    const xlsxFallback = await fs.readFile(fallbackOut.coordinationTakeoff.spreadsheet);
    assert.equal(Buffer.compare(xlsxSingle, xlsxFallback), 0, 'XLSX bytes must be bit-for-bit identical');

    assert.equal(singleOut.coordinationTakeoff.files.length, fallbackOut.coordinationTakeoff.files.length);
    for (let i = 0; i < singleOut.coordinationTakeoff.files.length; i++) {
      const csvSingle = await fs.readFile(singleOut.coordinationTakeoff.files[i]);
      const csvFallback = await fs.readFile(fallbackOut.coordinationTakeoff.files[i]);
      assert.equal(Buffer.compare(csvSingle, csvFallback), 0, `CSV #${i + 1} bytes must be bit-for-bit identical`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinationInventory falls back to per-group queries on truncation, count mismatch, and oversized-response errors', async () => {
  const rows = [
    physical(801, 'OST_DuctCurves', { lengthM: 2 }),
    physical(802, 'OST_PipeCurves', { lengthM: 3 }),
    physical(803, 'OST_CableTray', { lengthM: 4 }),
    physical(804, 'OST_GenericModel', { volumeM3: 1 }),
    physical(805, 'OST_Walls', { areaM2: 10 }),
    physical(806, 'OST_StructuralColumns', { volumeM3: 2 }),
    physical(807, 'OST_FlexDuctCurves', { lengthM: 1 })
  ];
  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-fallback-'));
  try {
    const scenarios = [
      {
        name: 'mep-detailsTruncated',
        allDisciplines: false,
        expectedGroupCalls: 4,
        expectedRows: 4,
        firstResponse: details => ({ details, detailsTruncated: true })
      },
      {
        name: 'mep-totalsMismatch',
        allDisciplines: false,
        expectedGroupCalls: 4,
        expectedRows: 4,
        firstResponse: details => ({ details, detailsTruncated: false, totals: { elementCount: details.length + 1 } })
      },
      {
        name: 'mep-returnedCountMismatch',
        allDisciplines: false,
        expectedGroupCalls: 4,
        expectedRows: 4,
        firstResponse: details => ({ details, detailsTruncated: false, detailsReturnedCount: details.length - 1 })
      },
      {
        name: 'mep-response_too_large',
        allDisciplines: false,
        expectedGroupCalls: 4,
        expectedRows: 4,
        firstError: Object.assign(new Error('Response exceeds budget'), { code: 'response_too_large' })
      },
      {
        name: 'mep-bridge_response_too_large',
        allDisciplines: false,
        expectedGroupCalls: 4,
        expectedRows: 4,
        firstError: Object.assign(new Error('Bridge response exceeds 16 MB'), { code: 'bridge_response_too_large' })
      },
      {
        name: 'all-detailsTruncated',
        allDisciplines: true,
        expectedGroupCalls: 7,
        expectedRows: 7,
        firstResponse: details => ({ details, detailsTruncated: true })
      },
      {
        name: 'all-bridge_response_too_large',
        allDisciplines: true,
        expectedGroupCalls: 7,
        expectedRows: 7,
        firstError: Object.assign(new Error('Bridge response exceeds 16 MB'), { code: 'bridge_response_too_large' })
      }
    ];

    for (const sc of scenarios) {
      let boqCalls = 0;
      const out = await exportDeliveryPackage({
        documentIdentity: 'doc',
        expectedRevision: 7,
        outputDirectory: path.join(dir, sc.name),
        includeAudit: false,
        coordinationTakeoff: true,
        ...(sc.allDisciplines ? { inventoryScope: 'allDisciplines' } : {})
      }, async (method, p) => {
        if (method === 'revit.context.get') return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
        if (method === 'revit.boq.extract') {
          boqCalls++;
          const set = new Set(p.categories);
          const details = rows.filter(r => set.has(r.category));
          if (boqCalls === 1) {
            if (sc.firstError) throw sc.firstError;
            return sc.firstResponse(details);
          }
          return {
            documentIdentity: 'doc',
            documentRevision: 7,
            detailsTruncated: false,
            detailsReturnedCount: details.length,
            totals: { elementCount: details.length },
            details
          };
        }
        throw new Error(`Unexpected method ${method}`);
      });
      assert.equal(boqCalls, 1 + sc.expectedGroupCalls, `${sc.name} should execute 1 consolidated + ${sc.expectedGroupCalls} fallback calls`);
      assert.equal(out.coordinationTakeoff.rowCount, sc.expectedRows, `${sc.name} row count`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('coordinationInventory throws immediately without fallback on non-array details, scope drift, pin drift, and non-oversized errors', async () => {
  const validRow = physical(901, 'OST_DuctCurves', { lengthM: 2 });
  const root = path.join(packageRoot, 'exports');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'test-coord-nofallback-'));
  try {
    const cases = [
      {
        name: 'non-array-details',
        handler: async () => ({ details: null, detailsTruncated: true }),
        pattern: /Takeoff detail inventory truncated/
      },
      {
        name: 'scope-drift',
        handler: async () => ({ details: [validRow, physical(902, 'OST_Rooms')], detailsTruncated: true }),
        pattern: /Native takeoff category scope drift/
      },
      {
        name: 'pin-drift-revision',
        handler: async () => ({ documentIdentity: 'doc', documentRevision: 8, details: [validRow], detailsTruncated: true }),
        pattern: /Exact document\/revision/
      },
      {
        name: 'pin-drift-identity',
        handler: async () => ({ documentIdentity: 'other-doc', documentRevision: 7, details: [validRow] }),
        pattern: /Exact document\/revision/
      },
      {
        name: 'bridge-cancelled',
        handler: async () => { throw Object.assign(new Error('Cancelled'), { code: 'bridge_cancelled' }); },
        pattern: /Cancelled/
      },
      {
        name: 'bridge-timeout',
        handler: async () => { throw Object.assign(new Error('Timed out'), { code: 'bridge_timeout' }); },
        pattern: /Timed out/
      }
    ];

    for (const c of cases) {
      let boqCalls = 0;
      await assert.rejects(
        exportDeliveryPackage({
          documentIdentity: 'doc',
          expectedRevision: 7,
          outputDirectory: path.join(dir, c.name),
          includeAudit: false,
          coordinationTakeoff: true
        }, async (method) => {
          if (method === 'revit.context.get') return { document: { identity: 'doc', revision: 7 }, coordinationMode: { mode: 'coordination' } };
          if (method === 'revit.boq.extract') {
            boqCalls++;
            return c.handler();
          }
          throw new Error(`Unexpected method ${method}`);
        }),
        c.pattern,
        c.name
      );
      assert.equal(boqCalls, 1, `${c.name} must throw immediately without falling back to per-group calls`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
