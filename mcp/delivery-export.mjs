import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { buildXlsxWorkbookBuffer } from './xlsx-writer.mjs';
import { z } from 'zod';

import {newDeliveryDirectory, spreadsheetCsvCell, writeNewArtifact, within} from './local-files.mjs';
const nonblank = z.string().min(1).max(200).refine(v => v.trim() === v && !/[\u0000-\u001f\u007f-\u009f]/u.test(v));
const safeId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const deliveryExportRequestSchema = {
  documentIdentity: nonblank,
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  outputDirectory: z.string().trim().min(1).max(1024),
  scheduleIds: z.array(safeId).max(30).optional(),
  coordinationTakeoff: z.boolean().optional(),
  inventoryPset:z.boolean().optional(),
  inventoryScope:z.literal('allDisciplines').optional(),
  includeAudit: z.boolean().optional(),
  includeMepDisconnects: z.boolean().optional(),
  mepDisconnectDomain: z.enum(['all', 'hvac', 'piping', 'electrical', 'cableTrayConduit']).optional(),
  includeElectricalAudit: z.boolean().optional(),
  includeIfc: z.boolean().optional(),
  ifcFileName: z.string().trim().min(5).max(200).optional(),
  ifcVersion: z.enum(['IFC2x3CV2', 'IFC4', 'IFC4RV', 'IFC4DTV']).optional(),
  exportBaseQuantities: z.boolean().optional(),
  spaceBoundaryLevel: z.number().int().min(0).max(2).optional(),
  filterViewId: safeId.optional(),
  includePdf: z.boolean().optional(),
  pdfViewIds: z.array(safeId).min(1).max(100).optional(),
  pdfFileName: z.string().trim().min(5).max(200).optional(),
  pdfCombine: z.boolean().optional(),
  pdfColorDepth: z.enum(['Color', 'GrayScale', 'BlackLine']).optional(),
  pdfRasterQuality: z.enum(['Low', 'Medium', 'High', 'Presentation']).optional(),
  pdfPaperFormat: z.enum(['Default', 'ISO_A0', 'ISO_A1', 'ISO_A2', 'ISO_A3', 'ISO_A4']).optional(),
  pdfPaperOrientation: z.enum(['Auto', 'Landscape', 'Portrait']).optional(),
  includeDwg: z.boolean().optional(),
  dwgViewIds: z.array(safeId).min(1).max(100).optional(),
  dwgFileNamePrefix: z.string().trim().min(1).max(120).optional(),
  dwgAcadVersion: z.enum(['Default', 'R2013', 'R2018']).optional(),
  dwgMergedViews: z.boolean().optional(),
  dwgTargetUnit: z.enum(['Default', 'Millimeter', 'Meter']).optional(),
  includeNwc: z.boolean().optional(),
  nwcFileName: z.string().trim().min(5).max(200).optional(),
  nwcViewId: safeId.optional(),
  nwcCoordinates: z.enum(['Internal', 'Shared']).optional()
};

function sanitizeFileName(name, fallback) {
  const clean = String(name || fallback).replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_').trim();
  return clean ? clean.slice(0, 80) : fallback;
}

export function coordinationInventoryCode(uniqueId) {
  if (typeof uniqueId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[0-9a-f]{8}$/i.test(uniqueId))
    throw new Error('Missing or unsupported native UniqueId.');
  return `RA-${uniqueId.toUpperCase()}`;
}

// Count only values belonging to an exported object through a native IFC property-set relation.
export function auditCoordinationIfc(step, expected) {
  if (!Array.isArray(expected) || new Set(expected).size !== expected.length ||
      expected.some(code => typeof code !== 'string' || !code.startsWith('RA-') ||
        coordinationInventoryCode(code.slice(3)) !== code)) throw new Error('Invalid or duplicate inventory ledger code.');
  const entities = new Map();
  const links = [];
  const rows = step.matchAll(/\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|#(\d+)\s*=\s*(IFC\w+)\s*\(((?:'(?:''|[^'])*'|[^';])*)\)\s*;/gi);
  for (const [,id,type,args] of rows) {
    if (!id || (!/^'(?:[0-3][A-Za-z0-9_$]{21})'/.test(args) && !['IFCPROPERTYSET','IFCRELDEFINESBYPROPERTIES','IFCPROPERTYSINGLEVALUE'].includes(type))) continue;
    if (entities.has(id)) throw new Error('Duplicate IFC STEP entity.');
    const values=[]; let last=0; let depth=0;
    for (const m of args.matchAll(/'(?:''|[^'])*'|[(),]/g)) {
      if (m[0]==='(') depth++;
      if (m[0]===')') depth--;
      if (m[0]===','&&depth===0){values.push(args.slice(last,m.index).trim());last=m.index+1;}
    }
    values.push(args.slice(last).trim());
    entities.set(id,{type,values});
    if(type==='IFCRELDEFINESBYPROPERTIES') links.push(values);
  }
  const conflictingObjects = new Set();
  const inventorySetByObject = new Map();
  const pairs = new Map(expected.map(code=>[code,new Set()]));
  const refs=s=>[...(s??'').matchAll(/#(\d+)/g)].map(x=>x[1]);
  for(const rel of links) for(const sid of refs(rel[5])){
    const set=entities.get(sid);
    if(set?.type!=='IFCPROPERTYSET'||set.values[2]!=="'RevitAuto_Identity'")continue;
    const objectIds=refs(rel[4]);
    let codeFieldSeen=false;
    for(const pid of refs(set.values[4])){
      const prop=entities.get(pid);
      if(prop?.type!=='IFCPROPERTYSINGLEVALUE'||prop.values[0]!=="'InventoryCode'")continue;
      const code=/^IFC(?:LABEL|IDENTIFIER|TEXT)\('(RA-[0-9A-F-]+)'\)$/.exec(prop.values[2])?.[1];
      for(const oid of objectIds) {
        const first=inventorySetByObject.get(oid);
        if(first!==undefined && first!==sid) conflictingObjects.add(oid);
        else inventorySetByObject.set(oid,sid);
      }
      if(codeFieldSeen) for(const oid of refs(rel[4])) conflictingObjects.add(oid);
      codeFieldSeen=true;
      if(!pairs.has(code)){
        for(const oid of refs(rel[4])) conflictingObjects.add(oid);
        continue;
      }
      for(const oid of refs(rel[4])){
        if(/^'[0-3][A-Za-z0-9_$]{21}'$/.test(entities.get(oid)?.values[0]??''))pairs.get(code).add(oid);
      }
    }
  }
  const objects=new Map(), guids=new Map();
  for(const ids of pairs.values()) for(const id of ids) {
    objects.set(id,(objects.get(id)??0)+1);
    const guid=entities.get(id).values[0];
    guids.set(guid,(guids.get(guid)??0)+1);
  }
  const missing=[],conflicting=[], matches=[];
  for(const [code,ids] of pairs) {
    if(!ids.size) missing.push(code);
    else {
      const id=[...ids][0], record=entities.get(id);
      if(ids.size!==1||conflictingObjects.has(id)||objects.get(id)!==1||guids.get(record.values[0])!==1||record.type.endsWith('TYPE')||
         /^IFC(?:REL|PROPERTY|MATERIAL|PROJECT|SITE|BUILDINGSTOREY)/.test(record.type)) conflicting.push(code);
      else matches.push({code,globalId:record.values[0].slice(1,-1),entityType:record.type});
    }
  }
  return {status:expected.length&&!missing.length&&!conflicting.length?'verified':'incomplete',
    requiredPset:'RevitAuto_Identity.InventoryCode',expected:expected.length,
    matched:expected.length-missing.length-conflicting.length,missing,conflicting,matches};
}

const architecture = ['OST_Walls','OST_Doors','OST_Windows','OST_Floors','OST_Roofs','OST_Ceilings',
  'OST_CurtainWallPanels','OST_CurtainWallMullions','OST_Stairs','OST_StairsRailing','OST_Ramps','OST_Columns'];
const structure = ['OST_StructuralColumns','OST_StructuralFraming','OST_StructuralFoundation','OST_Truss','OST_StructuralTruss','OST_Rebar'];
const extraMep = ['OST_FlexPipeCurves','OST_FlexDuctCurves','OST_Conduit','OST_ConduitFitting','OST_ElectricalFixtures'];
const legacyGroups = [
  ['OST_DuctCurves','OST_DuctFitting','OST_DuctAccessory','OST_DuctTerminal','OST_MechanicalEquipment','OST_DuctInsulations'],
  ['OST_PipeCurves','OST_PipeFitting','OST_PipeAccessory','OST_Sprinklers','OST_PlumbingFixtures','OST_PipeInsulations'],
  ['OST_CableTray','OST_CableTrayFitting','OST_ElectricalEquipment','OST_LightingFixtures','OST_FireAlarmDevices'],
  ['OST_GenericModel']
];
const disciplineByCategory = new Map([...legacyGroups.flat(),...extraMep].map(c=>[c,'MEP']));
for (const c of architecture) disciplineByCategory.set(c,'Architecture');
for (const c of structure) disciplineByCategory.set(c,'Structure');
disciplineByCategory.set('OST_GenericModel','Other');

// Propose corrections only when the retained source proves ownership. No model writes here.
export function planInventoryDelivery(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 15000) throw new Error('Inventory scope out of bounds.');
  const owners = new Map(), codes = new Map(), byDiscipline = new Map();
  const issues = [], inheritedCopies = [], targets = [];
  for (const row of rows) {
    const {elementId,category,uniqueId,inventoryValue,hostId} = row;
    const discipline=disciplineByCategory.get(category);
    const code=coordinationInventoryCode(uniqueId);
    if (!discipline || !Number.isSafeInteger(elementId) || elementId<=0 || codes.has(elementId) || owners.has(code))
      throw new Error('Unknown category, invalid or duplicate native inventory identity.');
    codes.set(elementId,code);
    owners.set(code,elementId);
    if (['OST_Doors','OST_Windows'].includes(category) && !(Number.isSafeInteger(hostId)&&hostId>0))
      issues.push({elementId,reason:'missing_host'});
    if (code!==inventoryValue) targets.push(row);
    const bucket=byDiscipline.get(discipline)??{discipline,count:0,lengthM:0,areaM2:0,volumeM3:0};
    bucket.count++;
    for (const key of ['lengthM','areaM2','volumeM3']) {
      const value=row[key];
      if (value==null) continue;
      if (!Number.isFinite(value) || value<0) throw new Error('Invalid native quantity.');
      bucket[key]+=value;
    }
    byDiscipline.set(discipline,bucket);
  }
  const targetIds = new Set(targets.map(r=>r.elementId));
  for (const {elementId,inventoryValue:prior} of targets) {
    if (prior==null || prior==='') continue;
    if (!owners.has(prior) || targetIds.has(owners.get(prior)))
      throw new Error('Refusing to overwrite an unverified inherited inventory value.');
    inheritedCopies.push({elementId,protectedOriginalElementId:owners.get(prior)});
  }
  const digest = values=>createHash('sha256').update(values.sort().join('\n')).digest('hex');
  const protectedCodes=[...codes].filter(([id])=>!targetIds.has(id)).map(([,code])=>code);
  const plan={inventoryScope:'allDisciplines', inventoryCount:rows.length,inventoryDigest:digest([...codes.values()])};
  if (protectedCodes.length && targets.length) {
    if(targets.length>2000) throw new Error('Exact protected increment exceeds the supported batch size.');
    plan.inventoryIncrementIds=[...targetIds].sort((a,b)=>a-b);
    plan.inventoryProtectedDigest=digest(protectedCodes);
  }
  return {plan,writeCount:targets.length,inheritedCopies,issues,byDiscipline:[...byDiscipline.values()]};
}

async function coordinationInventory(pins,callRevit,signal,allDisciplines) {
  const check=async(expected=pins.expectedRevision)=>{
    const c=await callRevit('revit.context.get',{},signal);
    if(c.document?.identity!==pins.documentIdentity||c.document?.revision!==expected||
       c.coordinationMode?.mode!=='coordination')
      throw new Error('Exact document/revision and deep-coordination mode required.');
  };
  await check();
  const groups=allDisciplines?[...legacyGroups,architecture,structure,extraMep]:legacyGroups;
  const allCategories=groups.flat();
  const allCategorySet=new Set(allCategories);
  const groupIndexByCategory=new Map();
  for(let g=0;g<groups.length;g++){
    for(const category of groups[g]) groupIndexByCategory.set(category,g);
  }
  const verifyNativePin=native=>{
    if((native?.documentIdentity!=null&&native.documentIdentity!==pins.documentIdentity)||
       (native?.documentRevision!=null&&native.documentRevision!==pins.expectedRevision))
      throw new Error('Exact document/revision and deep-coordination mode required.');
  };
  const isTruncated=native=>native.detailsTruncated===true||
    (native.totals?.elementCount!=null&&native.totals.elementCount!==native.details.length)||
    (native.detailsReturnedCount!=null&&native.detailsReturnedCount!==native.details.length);
  const rows=[];
  let fallbackToGroups=false;
  let consolidated=null;
  try{
    consolidated=await callRevit('revit.boq.extract',{...pins,includeDetails:true,maxDetailRows:5000,categories:allCategories},signal);
  }catch(err){
    if(err?.code==='response_too_large'||err?.code==='bridge_response_too_large') fallbackToGroups=true;
    else throw err;
  }
  if(!fallbackToGroups){
    verifyNativePin(consolidated);
    if(!Array.isArray(consolidated?.details)) throw new Error('Takeoff detail inventory truncated.');
    if(consolidated.details.some(row=>!allCategorySet.has(row?.category))) throw new Error('Native takeoff category scope drift.');
    if(isTruncated(consolidated)){
      fallbackToGroups=true;
    }else{
      const groupBuckets=groups.map(()=>[]);
      for(const row of consolidated.details) groupBuckets[groupIndexByCategory.get(row.category)].push(row);
      for(const bucket of groupBuckets) for(const row of bucket) rows.push(row);
    }
  }
  if(fallbackToGroups){
    for(const categories of groups){
      const native=await callRevit('revit.boq.extract',{...pins,includeDetails:true,maxDetailRows:5000,categories},signal);
      verifyNativePin(native);
      if(!Array.isArray(native?.details)||isTruncated(native)) throw new Error('Takeoff detail inventory truncated.');
      const categorySet=new Set(categories);
      if(native.details.some(row=>!categorySet.has(row?.category))) throw new Error('Native takeoff category scope drift.');
      for(const row of native.details) rows.push(row);
    }
  }
  if(!rows.length||rows.length>15000||new Set(rows.map(x=>x.elementId)).size!==rows.length)
    throw new Error('Takeoff inventory empty or duplicated.');
  if(allDisciplines){
    const audit=planInventoryDelivery(rows);
    await check();
    return {check,rows,codes:new Map(rows.map(r=>[r.elementId,coordinationInventoryCode(r.uniqueId)])),audit};
  }
  const codes=new Map();
  const pendingByCategory=new Map();
  for(const row of rows){
    const validId=Number.isSafeInteger(row.elementId)&&row.elementId>0;
    if(row.uniqueId!==undefined&&row.uniqueId!==null&&row.uniqueId!==''){
      const code=coordinationInventoryCode(row.uniqueId);
      if(!validId) throw new Error('Incomplete native identifier inventory.');
      codes.set(row.elementId,code);
    }else{
      if(!validId) throw new Error('Incomplete native identifier inventory.');
      let pending=pendingByCategory.get(row.category);
      if(!pending){pending=new Set();pendingByCategory.set(row.category,pending);}
      pending.add(row.elementId);
    }
  }
  for(const [category,pending] of pendingByCategory){
    for(let offset=0;pending.size && offset<15000;offset+=500){
      const page=await callRevit('revit.search',{...pins,category,types:false,offset,limit:500},signal);
      for(const row of page.items) if(pending.delete(row.id)) codes.set(row.id,coordinationInventoryCode(row.uniqueId));
      if(!page.hasMore || page.items.length===0)break;
    }
    if(pending.size) throw new Error('Incomplete native identifier inventory.');
  }
  if(codes.size!==rows.length||new Set(codes.values()).size!==rows.length)throw new Error('Duplicate native identifiers.');
  await check();
  return {check,rows,codes};
}

export async function exportDeliveryPackage(args, callRevit, signal) {
  const pins = { documentIdentity: args.documentIdentity, expectedRevision: args.expectedRevision };
  const allDisciplines=args.inventoryScope==='allDisciplines';
  if(args.inventoryScope!==undefined && (!allDisciplines || !args.coordinationTakeoff ||
    (args.includeIfc && (!args.inventoryPset || !args.filterViewId || args.ifcVersion==='IFC2x3CV2'))))
    throw new Error('All-discipline delivery requires coordinationTakeoff and a scoped IFC4 Pset for IFC export.');
  const takeoff = args.coordinationTakeoff ? await coordinationInventory(pins,callRevit,signal,allDisciplines) : null;
  const outDir = await newDeliveryDirectory(args.outputDirectory);
  const includeAudit = args.includeAudit !== false;
  const includeMepDisconnects = args.includeMepDisconnects === true;
  const includeElectricalAudit = args.includeElectricalAudit === true;
  const includeIfc = args.includeIfc === true;

  const audit = includeAudit ? await callRevit('revit.audit.run', pins, signal) : null;
  let mepDisconnects = null;
  if (includeMepDisconnects) {
    mepDisconnects = await callRevit('revit.mep.disconnects', {
      ...pins,
      domain: args.mepDisconnectDomain || 'all',
      offset: 0,
      limit: 200
    }, signal);
  }
  let electricalAudit = null;
  if (includeElectricalAudit) {
    electricalAudit = await callRevit('revit.electrical.audit', pins, signal);
  }
  const exportedSchedules = [];
  const warnings = [];

  if (Array.isArray(args.scheduleIds) && args.scheduleIds.length > 0) {
    const schedDir = path.join(outDir, 'schedules');
    for (const scheduleId of new Set(args.scheduleIds)) {
      const allRows = [];
      let columns = [];
      let scheduleName = `schedule_${scheduleId}`;
      let offset = 0;
      const limit = 200;
      while (offset < 20000) {
        const page = await callRevit('revit.schedule.data', { ...pins, scheduleId, offset, limit }, signal);
        if (page.scheduleName) scheduleName = page.scheduleName;
        if (Array.isArray(page.columns) && columns.length === 0) columns = page.columns;
        const rows = Array.isArray(page.rows) ? page.rows : [];
        allRows.push(...rows);
        if (!page.hasMore || rows.length === 0) break;
        offset += rows.length;
      }
      const csvLines = [];
      if (columns.length > 0) csvLines.push(columns.map(c => spreadsheetCsvCell(typeof c === 'string' ? c : (c?.heading || c?.name || ''))).join(','));
      for (const r of allRows) {
        const cells = Array.isArray(r?.cells) ? r.cells : (Array.isArray(r) ? r : []);
        csvLines.push(cells.map(spreadsheetCsvCell).join(','));
      }
      const base = sanitizeFileName(scheduleName, `schedule_${scheduleId}`);
      const csvPath = path.join(schedDir, `${base}_${scheduleId}.csv`);
      await writeNewArtifact(csvPath, '\uFEFF' + csvLines.join('\n'), '.csv');
      exportedSchedules.push({
        scheduleId,
        scheduleName,
        rowCount: allRows.length,
        columnCount: columns.length,
        csvPath
      });
    }
  }

  let ifcResult = null;
  if (includeIfc) {
    const fileName = args.ifcFileName || 'delivery_model.ifc';
    ifcResult = await callRevit('revit.export.ifc', {
      ...pins,
      outputDirectory: outDir,
      fileName,
      ...(allDisciplines ? {inventoryScope:args.inventoryScope} : {}),
      ...(args.inventoryPset===true ? {inventoryPset:true} : {}),
      ...(args.ifcVersion ? { ifcVersion: args.ifcVersion } : {}),
      ...(args.exportBaseQuantities !== undefined ? { exportBaseQuantities: args.exportBaseQuantities } : {}),
      ...(args.spaceBoundaryLevel !== undefined ? { spaceBoundaryLevel: args.spaceBoundaryLevel } : {}),
      ...(args.filterViewId !== undefined ? { filterViewId: args.filterViewId } : {})
    }, signal);
  }

  let pdfResult = null;
  if (args.includePdf === true && Array.isArray(args.pdfViewIds) && args.pdfViewIds.length > 0) {
    pdfResult = await callRevit('revit.export.pdf', {
      ...pins,
      outputDirectory: outDir,
      viewIds: args.pdfViewIds,
      ...(args.pdfFileName ? { fileName: args.pdfFileName } : {}),
      ...(args.pdfCombine !== undefined ? { combine: args.pdfCombine } : {}),
      ...(args.pdfColorDepth ? { colorDepth: args.pdfColorDepth } : {}),
      ...(args.pdfRasterQuality ? { rasterQuality: args.pdfRasterQuality } : {}),
      ...(args.pdfPaperFormat ? { paperFormat: args.pdfPaperFormat } : {}),
      ...(args.pdfPaperOrientation ? { paperOrientation: args.pdfPaperOrientation } : {})
    }, signal);
  }

  let dwgResult = null;
  if (args.includeDwg === true && Array.isArray(args.dwgViewIds) && args.dwgViewIds.length > 0) {
    dwgResult = await callRevit('revit.export.dwg', {
      ...pins,
      outputDirectory: outDir,
      viewIds: args.dwgViewIds,
      ...(args.dwgFileNamePrefix ? { fileNamePrefix: args.dwgFileNamePrefix } : {}),
      ...(args.dwgAcadVersion ? { acadVersion: args.dwgAcadVersion } : {}),
      ...(args.dwgMergedViews !== undefined ? { mergedViews: args.dwgMergedViews } : {}),
      ...(args.dwgTargetUnit ? { targetUnit: args.dwgTargetUnit } : {})
    }, signal);
  }

  let nwcResult = null;
  if (args.includeNwc === true) {
    nwcResult = await callRevit('revit.export.nwc', {
      ...pins,
      outputDirectory: outDir,
      ...(args.nwcFileName ? { fileName: args.nwcFileName } : {}),
      ...(args.nwcViewId !== undefined ? { viewId: args.nwcViewId } : {}),
      ...(args.nwcCoordinates ? { coordinates: args.nwcCoordinates } : {})
    }, signal);
    if (nwcResult && nwcResult.exported === false) {
      warnings.push(`NWC export skipped: ${nwcResult.reason || 'exporter_unavailable'}`);
    }
  }

  const arch = audit?.architectureGeometryAudit || null;
  const mdLines = [
    '# RevitAuto BIM Delivery Report',
    '',
    `- **Generated UTC**: ${new Date().toISOString()}`,
    `- **Document Identity**: \`${args.documentIdentity}\``,
    `- **Document Revision**: \`${args.expectedRevision}\``,
    `- **Output Directory**: \`${outDir}\``,
    ''
  ];

  if (arch) {
    mdLines.push('## Architecture & Structural Geometry Self-Audit', '');
    mdLines.push(`- **Overall HasIssues**: \`${arch.hasIssues}\``);
    mdLines.push(`- **Counts**: Walls=${arch.scannedWallCount}, Floors=${arch.scannedFloorCount}, Roofs=${arch.scannedRoofCount}, Columns=${arch.scannedColumnCount}, Beams=${arch.scannedBeamCount ?? 0}, Doors=${arch.doorCount}, Windows=${arch.windowCount}, Stairs=${arch.scannedStairCount}`);
    mdLines.push(`- **Wall-to-Wall Endpoint Gaps**: ${arch.wallToWallEndpointGapTotalCount ?? 0}`);
    mdLines.push(`- **Wall-to-Column Endpoint Gaps**: ${arch.wallColumnEndpointGapTotalCount ?? 0}`);
    mdLines.push(`- **Wall Vertical Gaps**: ${arch.wallVerticalGapTotalCount ?? 0}`);
    mdLines.push(`- **Structural Beam Endpoint Gaps**: ${arch.beamEndpointGapTotalCount ?? 0}`);
    mdLines.push(`- **Uncovered Structural Beams**: ${arch.uncoveredStructuralBeamTotalCount ?? 0}`);
    mdLines.push(`- **Structural Family Mismatches**: ${arch.structuralFamilyMismatchTotalCount ?? 0}`);
    mdLines.push(`- **Floating Hosted Walls**: ${arch.floatingHostedWallTotalCount ?? 0}`);
    mdLines.push(`- **Opening Collisions**: ${arch.openingCollisionTotalCount ?? 0}`);
    mdLines.push(`- **Close Parallel Double-Wall Boxes**: ${arch.closeParallelOverlappingWallTotalCount ?? 0}`);
    mdLines.push(`- **Isolated Short Wall Stubs**: ${arch.isolatedShortWallStubTotalCount ?? 0}`);
    mdLines.push('');
  }

  if (audit?.mechanicalPortAudit || mepDisconnects || electricalAudit) {
    mdLines.push('## Systems & MEP Audit', '');
    if (audit?.mechanicalPortAudit) {
      mdLines.push(`- **Mechanical Equipment Ports**: Connected=${audit.connectedMechanicalPorts?.length ?? 0}, Unconnected=${audit.unconnectedMechanicalPorts?.length ?? 0}, Unknown=${audit.unknownMechanicalPorts?.length ?? 0}`);
    }
    if (mepDisconnects) {
      mdLines.push(`- **MEP Open Connectors (${mepDisconnects.domainFilter ?? 'all'})**: Elements=${mepDisconnects.elementsWithOpenConnectors ?? 0}, OpenConnectors=${mepDisconnects.totalOpenConnectors ?? 0}, Unknown=${mepDisconnects.unknownConnectorCount ?? 0}`);
    }
    if (electricalAudit) {
      mdLines.push(`- **Electrical Circuits**: Scanned=${electricalAudit.circuits?.length ?? electricalAudit.circuitCount ?? 0}, Warnings=${electricalAudit.warnings?.length ?? 0}`);
    }
    mdLines.push('');
  }

  if (exportedSchedules.length > 0) {
    mdLines.push('## Exported Schedules (CSV)', '');
    for (const s of exportedSchedules) {
      mdLines.push(`- **${s.scheduleName}** (ID ${s.scheduleId}): ${s.rowCount} rows → \`${s.csvPath}\``);
    }
    mdLines.push('');
  }

  if (ifcResult) {
    mdLines.push('## IFC Export', '');
    mdLines.push(`- **File**: \`${ifcResult.outputPath}\``);
    mdLines.push(`- **Version**: \`${ifcResult.ifcVersion}\` | **Size**: ${ifcResult.bytes} bytes | **SHA-256**: \`${ifcResult.sha256}\``);
    mdLines.push(`- **RVT Unmodified/Unsaved**: \`saved=${ifcResult.saved}\``);
    mdLines.push('');
  }

  if (pdfResult) {
    mdLines.push('## PDF Export', '');
    mdLines.push(`- **Directory**: \`${pdfResult.outputDirectory}\` | **Files**: ${pdfResult.fileCount ?? 0}`);
    for (const f of pdfResult.files || []) {
      mdLines.push(`  - \`${f.fileName}\` (${f.bytes} bytes, SHA-256 \`${f.sha256}\`)`);
    }
    mdLines.push('');
  }

  if (dwgResult) {
    mdLines.push('## DWG Export', '');
    mdLines.push(`- **Directory**: \`${dwgResult.outputDirectory}\` | **Files**: ${dwgResult.fileCount ?? 0}`);
    for (const f of dwgResult.files || []) {
      mdLines.push(`  - \`${f.fileName}\` (${f.bytes} bytes, SHA-256 \`${f.sha256}\`)`);
    }
    mdLines.push('');
  }

  if (nwcResult) {
    mdLines.push('## NWC Export', '');
    if (nwcResult.exported) {
      mdLines.push(`- **Directory**: \`${nwcResult.outputDirectory}\` | **Files**: ${nwcResult.fileCount ?? 0}`);
    } else {
      mdLines.push(`- **Skipped**: \`${nwcResult.reason || 'exporter_unavailable'}\``);
    }
    mdLines.push('');
  }

  let coordinationTakeoff=null;
  if(takeoff){
    const exportedRevision=ifcResult?.inventoryModelStateVerified===true && ifcResult.inventoryRequestedRevision===pins.expectedRevision
      ? ifcResult.documentRevision : pins.expectedRevision;
    await takeoff.check(exportedRevision);
    const header=['构件编码','元素 ID','专业','类别','类型','材料','长度(m)','面积(m²)','体积(m³)'];
    const sheets=[];
    const files=[];
    const group=r=>architecture.includes(r.category)?'建筑':structure.includes(r.category)?'结构':/^OST_(Duct|FlexDuct|MechanicalEquipment)/.test(r.category)?'暖通':/^OST_(CableTray|Conduit|Electrical|Lighting|FireAlarm)/.test(r.category)?'电气':r.category==='OST_GenericModel'?'协调构件':'给排水与消防';
    const parts=[...new Set(takeoff.rows.map(group))].sort();
    for(const [index,discipline] of parts.entries()){
      const rows=takeoff.rows.filter(r=>group(r)===discipline).map(r=>[takeoff.codes.get(r.elementId),r.elementId,
        discipline,r.categoryName,r.typeName,r.material,r.lengthM,r.areaM2,r.volumeM3]);
      sheets.push({name:sanitizeFileName(discipline,'专业').slice(0,26)+'-'+index,rows:[header,...rows]});
      const file=path.join(outDir,`coordination-quantity-${index+1}.csv`);
      await writeNewArtifact(file,'\uFEFF'+[header,...rows].map(row=>row.map(spreadsheetCsvCell).join(',')).join('\r\n'),'.csv');
      files.push(file);
    }
    const spreadsheet=path.join(outDir,'coordination-quantity.xlsx');
    await writeNewArtifact(spreadsheet,buildXlsxWorkbookBuffer(sheets),'.xlsx');
    let ifcAudit={status:'not_exported'};
    if(ifcResult?.exported){
      if (!Number.isSafeInteger(ifcResult.bytes)||ifcResult.bytes<=0||ifcResult.bytes>150_000_000)
        throw new Error('IFC file outside bounded verification size.');
      if (typeof ifcResult.outputPath!=='string'||!within(outDir,path.resolve(ifcResult.outputPath)) ||
          path.extname(ifcResult.outputPath).toLowerCase()!=='.ifc')
        throw new Error('Native IFC receipt points outside the delivery package.');
      const st=await fs.lstat(ifcResult.outputPath);
      if(!st.isFile()||st.isSymbolicLink()||st.size!==ifcResult.bytes)
        throw new Error('Native IFC is not a regular file of the declared size.');
      const raw=await fs.readFile(ifcResult.outputPath);
      if(raw.length!==ifcResult.bytes||createHash('sha256').update(raw).digest('hex')!==ifcResult.sha256)
        throw new Error('IFC content does not match native export receipt.');
      ifcAudit=auditCoordinationIfc(raw.toString('utf8'),[...takeoff.codes.values()]);
    }
    if(takeoff.audit?.issues.length) warnings.push('inventory_host_confirmation_required');
    if(ifcAudit.status!=='verified') warnings.push('coordination_ifc_inventory_pset_not_verified');
    const checksums=[];
    for(const artifact of [spreadsheet,...files]){
      const raw=await fs.readFile(artifact);
      checksums.push({fileName:path.basename(artifact),bytes:raw.length,
        sha256:createHash('sha256').update(raw).digest('hex')});
    }
    coordinationTakeoff={rowCount:takeoff.rows.length,...(takeoff.audit?{inventoryAudit:takeoff.audit}:{}),spreadsheet,files,checksums,ifcAudit};
    mdLines.push('## 深化协调构件交付','',`- 台账：${coordinationTakeoff.rowCount}；IFC Pset 核对：${ifcAudit.status}。`,'');
  }
  const reportMarkdownPath = path.join(outDir, 'delivery-report.md');
  const manifestJsonPath = path.join(outDir, 'delivery-manifest.json');
  const manifest = {
    schemaVersion: 1,
    generatedAtUtc: new Date().toISOString(),
    documentIdentity: args.documentIdentity,
    expectedRevision: args.expectedRevision,
    outputDirectory: outDir,
    reportMarkdownPath,
    auditSummary: arch ? {
      hasIssues: arch.hasIssues,
      wallCount: arch.scannedWallCount,
      columnCount: arch.scannedColumnCount,
      beamCount: arch.scannedBeamCount ?? 0,
      wallToWallEndpointGapTotalCount: arch.wallToWallEndpointGapTotalCount ?? 0,
      wallColumnEndpointGapTotalCount: arch.wallColumnEndpointGapTotalCount ?? 0,
      wallVerticalGapTotalCount: arch.wallVerticalGapTotalCount ?? 0,
      beamEndpointGapTotalCount: arch.beamEndpointGapTotalCount ?? 0,
      uncoveredStructuralBeamTotalCount: arch.uncoveredStructuralBeamTotalCount ?? 0,
      structuralFamilyMismatchTotalCount: arch.structuralFamilyMismatchTotalCount ?? 0
    } : null,
    mepSummary: (audit?.mechanicalPortAudit || mepDisconnects || electricalAudit) ? {
      mechanicalPorts: audit?.mechanicalPortAudit ? {
        connected: audit.connectedMechanicalPorts?.length ?? 0,
        unconnected: audit.unconnectedMechanicalPorts?.length ?? 0,
        unknown: audit.unknownMechanicalPorts?.length ?? 0
      } : null,
      mepDisconnects: mepDisconnects ? {
        domainFilter: mepDisconnects.domainFilter ?? 'all',
        elementsWithOpenConnectors: mepDisconnects.elementsWithOpenConnectors ?? 0,
        totalOpenConnectors: mepDisconnects.totalOpenConnectors ?? 0,
        unknownConnectorCount: mepDisconnects.unknownConnectorCount ?? 0
      } : null,
      electricalAudit: electricalAudit ? {
        circuitCount: electricalAudit.circuits?.length ?? electricalAudit.circuitCount ?? 0,
        warningCount: electricalAudit.warnings?.length ?? 0
      } : null
    } : null,
    coordinationTakeoff,
    exportedSchedules,
    ifc: ifcResult,
    pdf: pdfResult,
    dwg: dwgResult,
    nwc: nwcResult,
    warnings,
    saved: false
  };

  await writeNewArtifact(reportMarkdownPath, mdLines.join('\n'), '.md');
  await writeNewArtifact(manifestJsonPath, JSON.stringify(manifest, null, 2), '.json');

  return {
    status: coordinationTakeoff && (coordinationTakeoff.ifcAudit.status !== 'verified' || coordinationTakeoff.inventoryAudit?.issues.length) ? 'delivery_package_partial' : 'delivery_package_exported',
    readOnly: false,
    modelWritesRequested: 0,
    outputDirectory: outDir,
    saved: false,
    reportMarkdownPath,
    manifestJsonPath,
    coordinationTakeoff,
    exportedSchedules,
    ifc: ifcResult,
    pdf: pdfResult,
    dwg: dwgResult,
    nwc: nwcResult,
    auditSummary: manifest.auditSummary,
    mepSummary: manifest.mepSummary,
    warnings
  };
}
