import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { fileURLToPath } from 'node:url';
import { exportDeliveryPackage, deliveryExportRequestSchema } from '../delivery-export.mjs';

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
