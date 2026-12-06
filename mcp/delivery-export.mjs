import path from 'node:path';
import { z } from 'zod';

import {newDeliveryDirectory, spreadsheetCsvCell, writeNewArtifact} from './local-files.mjs';
const nonblank = z.string().min(1).max(200).refine(v => v.trim() === v && !/[\u0000-\u001f\u007f-\u009f]/u.test(v));
const safeId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const deliveryExportRequestSchema = {
  documentIdentity: nonblank,
  expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  outputDirectory: z.string().trim().min(1).max(1024),
  scheduleIds: z.array(safeId).max(30).optional(),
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

export async function exportDeliveryPackage(args, callRevit, signal) {
  const outDir = await newDeliveryDirectory(args.outputDirectory);
  const pins = { documentIdentity: args.documentIdentity, expectedRevision: args.expectedRevision };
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
    status: 'delivery_package_exported',
    readOnly: false,
    modelWritesRequested: 0,
    outputDirectory: outDir,
    saved: false,
    reportMarkdownPath,
    manifestJsonPath,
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
