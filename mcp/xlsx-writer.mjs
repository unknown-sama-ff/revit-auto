import { deflateRawSync } from 'node:zlib';

// Zero-dependency OOXML (.xlsx) workbook builder using Node built-in zlib.
// Generates standard multi-sheet Excel workbooks with bold headers, numeric formatting,
// frozen header panes, auto-fitted column widths, and native Excel formulas.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compressed = deflateRawSync(rawBuf);
    const checksum = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function columnIndexToLetter(index) {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function displayWidth(value) {
  const lines = String(value ?? '').split(/\r?\n/);
  let maxW = 0;
  for (const line of lines) {
    let w = 0;
    for (const ch of line) {
      w += ch.charCodeAt(0) > 127 ? 2.1 : 1.05;
    }
    if (w > maxW) maxW = w;
  }
  return maxW;
}

function sanitizeSheetName(name, fallbackIndex) {
  const cleaned = String(name ?? `Sheet${fallbackIndex}`)
    .replace(/[\x00-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/[\\/?*[\]:]/g, '_')
    .trim()
    .replace(/^'+|'+$/g, '')
    .trim()
    .slice(0, 31);
  if (!cleaned || cleaned.toLowerCase() === 'history') return `Sheet${fallbackIndex}`;
  return cleaned;
}

function buildWorksheetXml(sheet) {
  const rows = Array.isArray(sheet.rows) ? sheet.rows : [];
  const colWidths = [];

  for (const row of rows) {
    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      const text = (cell && typeof cell === 'object' && 'formula' in cell)
        ? String(cell.cached ?? '0.00')
        : String(cell ?? '');
      const w = Math.min(48, Math.max(10, Math.ceil(displayWidth(text) + 3)));
      if (!colWidths[c] || w > colWidths[c]) colWidths[c] = w;
    }
  }

  const colsXml = colWidths.length > 0
    ? `<cols>${colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';

  const sheetViewsXml = sheet.freezeHeader !== false
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';

  const rowXmls = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const rowNum = r + 1;
    const isHeader = r === 0 && sheet.headerRow !== false;
    const isTotal = sheet.totalRowIndex === r;
    const cellXmls = [];

    for (let c = 0; c < row.length; c++) {
      const ref = `${columnIndexToLetter(c)}${rowNum}`;
      const val = row[c];

      if (val === null || val === undefined || val === '' || (typeof val === 'number' && !Number.isFinite(val))) {
        if (isHeader || isTotal) {
          cellXmls.push(`<c r="${ref}" s="${isHeader ? 1 : 3}"/>`);
        }
        continue;
      }

      if (typeof val === 'object' && typeof val.formula === 'string') {
        const styleId = isTotal ? 4 : 2;
        const cachedXml = Number.isFinite(val.cached) ? `<v>${val.cached}</v>` : '';
        const formulaExpr = val.formula.trim().replace(/^=+/, '');
        cellXmls.push(`<c r="${ref}" s="${styleId}"><f>${escapeXml(formulaExpr)}</f>${cachedXml}</c>`);
      } else if (typeof val === 'number') {
        const isInteger = Number.isInteger(val);
        const styleId = isHeader ? 1 : (isTotal ? (isInteger ? 3 : 4) : (isInteger ? 0 : 2));
        cellXmls.push(`<c r="${ref}" s="${styleId}"><v>${val}</v></c>`);
      } else {
        const styleId = isHeader ? 1 : (isTotal ? 3 : 0);
        const escaped = escapeXml(val);
        const spaceAttr = /^\s|\s$|[\r\n]/.test(String(val)) ? ' xml:space="preserve"' : '';
        cellXmls.push(`<c r="${ref}" t="inlineStr" s="${styleId}"><is><t${spaceAttr}>${escaped}</t></is></c>`);
      }
    }
    rowXmls.push(`<row r="${rowNum}">${cellXmls.join('')}</row>`);
  }

  const filterEndRow = sheet.totalRowIndex === rows.length - 1 ? rows.length - 1 : rows.length;
  const filterXml = sheet.autoFilter === true && sheet.headerRow !== false && rows[0]?.length && filterEndRow > 1
    ? `<autoFilter ref="A1:${columnIndexToLetter(rows[0].length - 1)}${filterEndRow}"/>` : '';
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    sheetViewsXml +
    colsXml +
    `<sheetData>${rowXmls.join('')}</sheetData>` +
    filterXml +
    '</worksheet>';
}

/**
 * Build an `.xlsx` Buffer from an array of `{ name, rows, headerRow?, freezeHeader?, autoFilter?, totalRowIndex? }`.
 */
export function buildXlsxWorkbookBuffer(sheets) {
  if (!Array.isArray(sheets) || sheets.length === 0) {
    throw new Error('buildXlsxWorkbookBuffer requires at least one sheet.');
  }

  const usedNames = new Set();
  const normalizedSheets = sheets.map((s, idx) => {
    let base = sanitizeSheetName(s.name, idx + 1);
    let candidate = base;
    let suffix = 2;
    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${base.slice(0, 28)}_${suffix++}`;
    }
    usedNames.add(candidate.toLowerCase());
    return { ...s, name: candidate, sheetId: idx + 1 };
  });

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    normalizedSheets.map(s => `<Override PartName="/xl/worksheets/sheet${s.sheetId}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    normalizedSheets.map(s => `<sheet name="${escapeXml(s.name)}" sheetId="${s.sheetId}" r:id="rId${s.sheetId}"/>`).join('') +
    '</sheets>' +
    '</workbook>';

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    normalizedSheets.map(s => `<Relationship Id="rId${s.sheetId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.sheetId}.xml"/>`).join('') +
    `<Relationship Id="rId${normalizedSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>';

  // Styles: 0=default, 1=header (bold + light gray fill), 2=number #,##0.00, 3=total bold, 4=total bold #,##0.00
  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Microsoft YaHei"/></font>' +
    '<font><b/><sz val="11"/><name val="Microsoft YaHei"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF5"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="2">' +
    '<border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/><diagonal/></border>' +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="5">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>' +
    '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>' +
    '<xf numFmtId="4" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyNumberFormat="1"/>' +
    '</cellXfs>' +
    '</styleSheet>';

  const entries = [
    { name: '[Content_Types].xml', content: contentTypesXml },
    { name: '_rels/.rels', content: rootRelsXml },
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: workbookRelsXml },
    { name: 'xl/styles.xml', content: stylesXml },
    ...normalizedSheets.map(s => ({
      name: `xl/worksheets/sheet${s.sheetId}.xml`,
      content: buildWorksheetXml(s)
    }))
  ];

  return buildZip(entries);
}
