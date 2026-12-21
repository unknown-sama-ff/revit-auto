import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { parsePdfDocument, PdfLexer, readPdfDocument } from '../pdf-reader.mjs';

const b = s => Buffer.from(s, 'latin1');
const concat = (...parts) => Buffer.concat(parts.map(b));
const obj = (id, data) => concat(id + ' 0 obj\n', data, '\nendobj\n');
const stream = (data, options = '') => concat('<< /Length ' + data.length + ' ' + options +
  ' >>\nstream\n', data, '\nendstream');
const packed = (data, options) => stream(deflateSync(data), '/Filter [/FlateDecode] ' + (options ?? ''));

function packedFile({ hybrid = false, wrongIndex = false, badOffset = false, badPage = false,
  payload, resource = '', content = '4 0 R', badSize = false } = {}) {
  // Catalog, Pages and Page are members of object stream 5.
  const items = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 100 50] /Rotate 90 /Resources << ' + resource + ' >> >>',
    '<< /Type /Page /Parent 2 0 R /Contents ' + content + ' /UserUnit 2 /CropBox [2 2 ' +
    (badPage ? 1 : 98) + ' 48] >>'];
  let data = '', header = '';
  items.forEach((v, i) => {
    header += (i + 1) + ' ' + data.length + ' ';
    data += v + ' ';
  });
  const first = b('%PDF-2.0\n%\xcb\xda\xdd\xef\n');
  const four = obj(4, payload ?? packed(b('BT (endstream) Tj ET')));
  const five = obj(5, packed(b(header + data), '/Type /ObjStm /N 3 /First ' + header.length));
  const six = obj(6, '<< /Type /XObject /Subtype /Image /Filter /JBIG2Decode /Length 0 >>\nstream\n\nendstream');
  const body = concat(first, four, five, six);
  const offsets = [0, 5, 5, 5, first.length, first.length + four.length, body.length - six.length, body.length];
  const rows = Buffer.alloc(offsets.length * 7);
  offsets.forEach((at, id) => {
    const compressed = id >= 1 && id <= 3;
    rows[id * 7] = id === 0 ? 0 : compressed ? 2 : 1;
    rows.writeUInt32BE(at + Number(badOffset && id === 4), id * 7 + 1);
    rows.writeUInt16BE(id === 0 ? 65535 : compressed ? (wrongIndex ? 1 : id - 1) : 0, id * 7 + 5);
  });
  const index = obj(7, packed(rows, '/Type /XRef /Root 1 0 R /Size ' + (badSize ? 100001 : 8) +
    ' /Index [0 4 4 4] /W [1 4 2]'));
  const table = hybrid ? b('xref\n0 4\n' + '0000000000 65535 f \n'.repeat(4) +
    'trailer\n<< /Root 1 0 R /Size 8 /XRefStm ' + body.length + ' >>\n') : b('');
  const xref = body.length + (hybrid ? index.length : 0);
  return { xref, bytes: concat(body, index, table, 'startxref\n' + xref + '\n%%EOF\n') };
}

test('compressed catalogs and page trees resolve by xref-stream index; hybrid entries override tombstones', () => {
  for (const hybrid of [false, true]) {
    const doc = parsePdfDocument(packedFile({ hybrid }).bytes);
    assert.deepEqual(doc.incomplete, []);
    assert.equal(doc.pages.length, 1);
    const p = doc.pages[0];
    assert.equal(p.number, 1);
    assert.deepEqual(p.mediaBox, [0, 0, 100, 50]);
    assert.deepEqual(p.cropBox, [2, 2, 98, 48]);
    assert.equal(p.userUnit, 2);
    assert.equal(p.rotate, 90);
    assert.deepEqual(p.contents, [b('BT (endstream) Tj ET')]);
  }
});

test('new xref tombstones and generations never resurrect stale compressed-revision content', () => {
  const { bytes, xref } = packedFile();
  const tombstone = concat(bytes, 'xref\n4 1\n0000000000 00001 f \ntrailer\n<< /Size 8 /Root 1 0 R /Prev ' +
    xref + ' >>\nstartxref\n' + bytes.length + '\n%%EOF');
  for (const input of [tombstone, packedFile({ content: '4 1 R' }).bytes]) {
    const doc = parsePdfDocument(input);
    assert.deepEqual(doc.pages[0].contents, []);
    assert.ok(doc.incomplete.includes('unresolved_pdf_reference'));
  }
});

test('bad xref and object-stream provenance and unsupported indirect resource filters are partial', () => {
  for (const key of ['wrongIndex', 'badOffset', 'badPage', 'badSize']) {
    const doc = parsePdfDocument(packedFile({ [key]: true }).bytes);
    assert.ok(doc.incomplete.length, key);
  }
  const unused = parsePdfDocument(packedFile({ resource: '/XObject << /I 6 0 R >>' }).bytes);
  assert.ok(unused.incomplete.includes('unsupported_filter'));
  assert.ok(unused.pages[0].incomplete.includes('unsupported_filter'));
  assert.equal(unused.stream(unused.pages[0].resources.XObject.I), null);
});

test('a concurrent append after the bounded PDF read invalidates the receipt', async t => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'pdf-change-'));
  const file = path.join(dir, 'drawing.pdf'), previous = process.env.REVIT_AI_IMPORT_ROOTS;
  t.after(async () => {
    if (previous === undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = previous;
    await fs.rm(dir, { recursive: true, force: true });
  });
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  await fs.writeFile(file, packedFile().bytes);
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    t.mock.method(handle, 'read', async (...params) => {
      const result = await read(...params);
      await fs.appendFile(file, '\n');
      return result;
    });
    return handle;
  });
  await assert.rejects(readPdfDocument(file), /changed during inspection/u);
});

test('PNG predictor rows None, Sub, Up, Average and Paeth decode; invalid row and data fail closed', () => {
  const params = '/DecodeParms [<< /Predictor 15 /Columns 3 >>]';
  const filters = [0, 4, 8, 12, 1, 4, 4, 4, 2, 0, 0, 0, 3, 2, 2, 2, 4, 0, 0, 0];
  const parse = data => parsePdfDocument(packedFile({ payload: packed(b(data), params) }).bytes);
  const doc = parse(filters);
  assert.deepEqual(doc.incomplete, []);
  assert.deepEqual(doc.pages[0].contents, [b([4, 8, 12, 4, 8, 12, 4, 8, 12, 4, 8, 12, 4, 8, 12])]);
  assert.ok(parse(filters.slice(1)).incomplete.includes('invalid_png_row'));
  assert.ok(parse([5, 1, 2, 3]).incomplete.includes('invalid_png_filter'));
  const damaged = parsePdfDocument(packedFile({ payload: stream(b('x'), '/Filter /FlateDecode') }).bytes);
  assert.ok(damaged.incomplete.includes('invalid_flate_stream'));
});

test('repeated content references are limited even with one shared, successfully inflated stream', () => {
  const payload = packed(Buffer.alloc(1024 * 1024, 32));
  const doc = parsePdfDocument(packedFile({ payload, content: '[' + '4 0 R '.repeat(65) + ']' }).bytes);
  assert.ok(doc.incomplete.includes('page_contents_limit'));
  assert.ok(doc.pages[0].contents.length < 65);
});

test('bounded lexer keeps encoded names, arbitrary byte strings, octal escapes and comments distinct', () => {
  const reader = new PdfLexer(b('% comment\n/F#31 12 Tf [(a\\050b\\051) -5 <FF 2>] TJ\n' +
    '<< /__proto__ (data) /A true /B null /C 1 0 R >>'));
  assert.equal(reader.next(), '/F1');
  assert.equal(reader.next(), 12);
  assert.equal(reader.next(), 'Tf');
  assert.deepEqual(reader.next(), [b('a(b)'), -5, b([255, 32])]);
  assert.equal(reader.next(), 'TJ');
  const d = reader.next(true);
  assert.equal(Object.getPrototypeOf(d), null);
  assert.deepEqual(d.__proto__, b('data'));
  assert.deepEqual(d.C, { ref: 1, gen: 0 });
  assert.equal(reader.eof(), true);
  for (const invalid of ['[1', '(unfinished', '<zz>', '/#xx', '<< /A 1 /#41 2 >>', '['.repeat(100)]) {
    assert.throws(() => new PdfLexer(b(invalid)).next());
  }
});
