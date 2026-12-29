// Zero-COM pure-Node bidirectional Excel (.xlsx) reader & guarded writer.
// Reuses existing fflate + fast-xml-parser + xlsx-writer.mjs (zero external Excel dependency).
// Writes always create a timestamped backup before replacing an existing file and verify readback.

import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import { buildXlsxWorkbookBuffer } from './xlsx-writer.mjs';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: false,
  parseTagValue: false,
});

function asArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function parseCellRef(ref) {
  const m = /^([A-Z]+)(\d+)$/.exec(String(ref ?? '').toUpperCase());
  if (!m) return null;
  return { col: colLettersToIndex(m[1]), row: Number(m[2]) - 1 };
}

function decodeSharedStringText(si) {
  if (si === null || si === undefined) return '';
  if (typeof si === 'string') return si;
  if (typeof si.t === 'string') return si.t;
  if (si.t && typeof si.t === 'object' && '#text' in si.t) return String(si.t['#text'] ?? '');
  if (si.r) {
    return asArray(si.r).map(run => {
      if (typeof run?.t === 'string') return run.t;
      if (run?.t && typeof run.t === 'object' && '#text' in run.t) return String(run.t['#text'] ?? '');
      return '';
    }).join('');
  }
  return '';
}

function decodeUtf8(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

export function readXlsxWorkbook(filePath, { sheetName = null, startRow = 0, maxRows = 500 } = {}) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw Object.assign(new Error(`Workbook not found: ${resolved}`), { code: 'xlsx_not_found' });
  }
  const archive = unzipSync(fs.readFileSync(resolved));

  // 1. Parse sharedStrings.xml if present
  const sharedStrings = [];
  if (archive['xl/sharedStrings.xml']) {
    const sst = xmlParser.parse(decodeUtf8(archive['xl/sharedStrings.xml']));
    for (const si of asArray(sst?.sst?.si)) {
      sharedStrings.push(decodeSharedStringText(si));
    }
  }

  // 2. Parse workbook.xml + workbook.xml.rels to map sheet names -> zip paths
  const wbXml = archive['xl/workbook.xml'];
  if (!wbXml) throw Object.assign(new Error('Invalid .xlsx: missing xl/workbook.xml.'), { code: 'invalid_xlsx' });
  const wb = xmlParser.parse(decodeUtf8(wbXml));
  const relMap = new Map();
  if (archive['xl/_rels/workbook.xml.rels']) {
    const rels = xmlParser.parse(decodeUtf8(archive['xl/_rels/workbook.xml.rels']));
    for (const rel of asArray(rels?.Relationships?.Relationship)) {
      const id = rel?.['@_Id'];
      const target = String(rel?.['@_Target'] ?? '').replace(/^\/+/, '');
      if (id && target) {
        relMap.set(id, target.startsWith('xl/') ? target : `xl/${target.replace(/^\.\//, '')}`);
      }
    }
  }

  const sheetDefs = asArray(wb?.workbook?.sheets?.sheet).map((s, idx) => {
    const rId = s?.['@_r:id'];
    const target = relMap.get(rId) ?? `xl/worksheets/sheet${idx + 1}.xml`;
    return { name: String(s?.['@_name'] ?? `Sheet${idx + 1}`), target };
  });

  if (sheetDefs.length === 0) {
    throw Object.assign(new Error('Workbook contains no worksheets.'), { code: 'invalid_xlsx' });
  }

  const targetSheets = sheetName
    ? sheetDefs.filter(s => s.name === sheetName)
    : sheetDefs;
  if (sheetName && targetSheets.length === 0) {
    throw Object.assign(new Error(`Sheet "${sheetName}" not found. Available: ${sheetDefs.map(s => s.name).join(', ')}`), {
      code: 'xlsx_sheet_not_found',
    });
  }

  const parsedSheets = targetSheets.map(def => {
    const xmlBytes = archive[def.target];
    if (!xmlBytes) return { name: def.name, totalRows: 0, returnedRows: 0, truncated: false, rows: [], formulas: [] };
    const ws = xmlParser.parse(decodeUtf8(xmlBytes));
    const xmlRows = asArray(ws?.worksheet?.sheetData?.row);
    const allRows = [];
    const formulas = [];

    for (const r of xmlRows) {
      const cells = asArray(r?.c);
      const rowArr = [];
      for (const c of cells) {
        const ref = parseCellRef(c?.['@_r']);
        const colIdx = ref ? ref.col : rowArr.length;
        while (rowArr.length < colIdx) rowArr.push(null);

        const t = c?.['@_t'] ?? 'n';
        const rawV = c?.v;
        const rawF = c?.f;
        let val = null;

        if (rawF !== undefined) {
          const formulaText = typeof rawF === 'string' ? rawF : (rawF?.['#text'] ?? '');
          if (formulas.length < 200) {
            formulas.push({ cell: c?.['@_r'] ?? null, formula: formulaText, cachedValue: rawV ?? null });
          }
        }

        if (t === 's') {
          const idx = Number(rawV);
          val = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (t === 'inlineStr') {
          val = decodeSharedStringText(c?.is);
        } else if (t === 'str') {
          val = rawV === undefined ? '' : String(rawV);
        } else if (t === 'b') {
          val = rawV === '1' || rawV === 1 || rawV === true;
        } else if (t === 'e') {
          val = String(rawV ?? '#ERROR');
        } else if (rawV !== undefined && rawV !== '') {
          const num = Number(rawV);
          val = Number.isFinite(num) ? num : String(rawV);
        }
        rowArr[colIdx] = val;
      }
      allRows.push(rowArr);
    }

    const slice = allRows.slice(startRow, startRow + maxRows);
    return {
      name: def.name,
      totalRows: allRows.length,
      startRow,
      returnedRows: slice.length,
      truncated: startRow + slice.length < allRows.length,
      rows: slice,
      formulas,
    };
  });

  return {
    filePath: resolved,
    sheetNames: sheetDefs.map(s => s.name),
    sheets: parsedSheets,
  };
}

export const excelTableInputShape = {
  operation: z.enum(['read', 'write', 'append']),
  filePath: z.string().min(1).max(600),
  sheetName: z.string().min(1).max(80).optional(),
  startRow: z.number().int().min(0).max(500000).optional(),
  maxRows: z.number().int().min(1).max(2000).optional(),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(200)).max(5000).optional(),
  overwrite: z.boolean().optional(),
  backupDir: z.string().min(1).max(600).optional(),
};

export function handleExcelTable(rawArgs, { defaultBackupDir = null } = {}) {
  const args = z.strictObject(excelTableInputShape).parse(rawArgs);
  const resolved = path.resolve(args.filePath);
  if (path.extname(resolved).toLowerCase() !== '.xlsx') {
    throw Object.assign(new Error('filePath must end with .xlsx.'), { code: 'invalid_xlsx_path' });
  }

  if (args.operation === 'read') {
    return {
      schemaVersion: 1,
      operation: 'read',
      ...readXlsxWorkbook(resolved, {
        sheetName: args.sheetName ?? null,
        startRow: args.startRow ?? 0,
        maxRows: args.maxRows ?? 500,
      }),
    };
  }

  if (!Array.isArray(args.rows) || args.rows.length === 0) {
    throw Object.assign(new Error(`${args.operation} requires non-empty rows array.`), { code: 'invalid_xlsx_rows' });
  }

  const targetSheet = args.sheetName ?? 'Sheet1';
  const exists = fs.existsSync(resolved);
  let backupPath = null;

  if (args.operation === 'write' && exists && args.overwrite !== true) {
    throw Object.assign(new Error(`Workbook already exists at "${resolved}". Pass overwrite=true (a dated backup will be created) or use operation="append".`), {
      code: 'xlsx_exists_refused',
    });
  }

  let nextSheets;
  if (args.operation === 'append' && exists) {
    const existing = readXlsxWorkbook(resolved, { startRow: 0, maxRows: 500000 });
    nextSheets = existing.sheets.map(s => ({ name: s.name, rows: [...s.rows] }));
    const hit = nextSheets.find(s => s.name === targetSheet);
    if (hit) hit.rows.push(...args.rows);
    else nextSheets.push({ name: targetSheet, rows: [...args.rows] });
  } else {
    nextSheets = [{ name: targetSheet, rows: [...args.rows] }];
  }

  if (exists) {
    const bDir = path.resolve(args.backupDir ?? defaultBackupDir ?? path.join(path.dirname(resolved), '.xlsx-backups'));
    fs.mkdirSync(bDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = path.join(bDir, `${path.basename(resolved, '.xlsx')}.${stamp}.bak.xlsx`);
    fs.copyFileSync(resolved, backupPath);
  }

  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const buf = buildXlsxWorkbookBuffer(nextSheets);
  fs.writeFileSync(resolved, buf);

  // Mandatory readback verification!
  const verify = readXlsxWorkbook(resolved, { sheetName: targetSheet, startRow: 0, maxRows: 500000 });
  const verifiedSheet = verify.sheets[0];
  const expectedRowCount = nextSheets.find(s => s.name === targetSheet)?.rows.length ?? 0;
  if (!verifiedSheet || verifiedSheet.totalRows !== expectedRowCount) {
    throw Object.assign(new Error(`XLSX readback row count mismatch: expected ${expectedRowCount}, observed ${verifiedSheet?.totalRows ?? 0}.`), {
      code: 'xlsx_readback_mismatch',
    });
  }

  return {
    schemaVersion: 1,
    operation: args.operation,
    filePath: resolved,
    sheetName: targetSheet,
    writtenRows: args.rows.length,
    totalRowsVerified: verifiedSheet.totalRows,
    backupPath,
    readbackVerified: true,
    tailSample: verifiedSheet.rows.slice(-Math.min(3, args.rows.length)),
  };
}
