import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { inspectPdfQa, readPdfSchedule } from '../pdf-qa.mjs';

// Synthetic pages only. Build offsets and lengths from bytes, never text character counts.
const bytes = s => Buffer.from(s, 'latin1');
const hash = buf => createHash('sha256').update(buf).digest('hex');
function stream(input, dict = '', flate = false) {
  const data = flate ? deflateSync(bytes(input)) : bytes(input);
  return Buffer.concat([bytes(`<< /Length ${data.length} ${dict} ${flate ? '/Filter /FlateDecode' : ''} >>\nstream\n`),
    data, bytes('\nendstream')]);
}

const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Synthetic-UCS def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
2 beginbfchar <41> <96E8> <42> <6C34> endbfchar
endcmap CMapName currentdict /CMap defineresource pop end end`;
const xrefEntry = offset => String(offset).padStart(10, '0') + ' 00000 n \n';
function pdf(pages, { flate = false, xrefStream = false, increment, loop = false, encrypted = false,
  font = 'Helvetica', unicode = false, image = false, crop = '0 0 420 600', version = '1.7' } = {}) {
  const kids = pages.map((_, i) => (5 + 2*i) + ' 0 R').join(' ');
  const objects = [null, '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${kids}] /MediaBox [0 0 420 600] /CropBox [${crop}] >>`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /${font} /Encoding /WinAnsiEncoding ${unicode ? '/ToUnicode 4 0 R' : ''} >>`,
    unicode ? stream(cmap, '', true) : image ? stream('\x20', '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8') : 'null'];
  for (const content of pages) {
    const fontDict = typeof content === 'string' && content.includes('/F1') ? '/Font << /F1 3 0 R >>' : '';
    const resources = `${fontDict} ${image ? '/XObject << /Im 4 0 R >>' : ''}`;
    objects.push(`<< /Type /Page /Parent 2 0 R /Resources << ${resources} >> /Contents ${objects.length+1} 0 R >>`,
      Buffer.isBuffer(content) ? content : stream(content, '', flate));
  }
  const extra = encrypted ? ` /Encrypt ${objects.length} 0 R` : '';
  if (encrypted) objects.push('<< /Filter /Standard /V 1 /R 2 /P -4 >>');
  const chunks = [], offsets = [0];
  let size = 0;
  function append(value) {
    const b = bytes(value);
    size += b.length;
    chunks.push(b);
  }
  function object(id, value) {
    offsets[id] = size;
    append(id + ' 0 obj\n');
    append(value);
    append('\nendobj\n');
  }
  append(`%PDF-${version}\n%\xe2\xe3\xcf\xd3\n`);
  objects.forEach((value, i) => { if (i) object(i, value); });
  const xref = size;
  if (xrefStream) {
    // Cross-reference stream with PNG Up prediction, including a record for itself.
    const id = offsets.push(xref) - 1;
    const rows = Buffer.alloc(offsets.length * 8);
    let prev = Buffer.alloc(7);
    offsets.forEach((at, i) => {
      const row = Buffer.alloc(7);
      row[0] = i ? 1 : 0;
      row.writeUInt32BE(at, 1);
      row.writeUInt16BE(i ? 0 : 65535, 5);
      rows[i*8] = 2;
      for (let j = 0; j < 7; j++) rows[i*8+j+1] = (row[j] - prev[j]) & 255;
      prev = row;
    });
    object(id, stream(rows, `/Type /XRef /Size ${offsets.length} /Root 1 0 R /W [1 4 2]
      /DecodeParms << /Predictor 12 /Columns 7 >>`, true));
  } else {
    append(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
    offsets.slice(1).forEach(offset => append(xrefEntry(offset)));
    append(`trailer\n<< /Size ${offsets.length} /Root 1 0 R${extra} >>\n`);
  }
  append(`startxref\n${xref}\n%%EOF\n`);
  if (increment !== undefined) {
    object(6, stream(increment, '', true));
    const last = size;
    append(`xref\n6 1\n${xrefEntry(offsets[6])}trailer\n<< /Size ${offsets.length} /Root 1 0 R /Prev ${loop ? last : xref} >>
startxref\n${last}\n%%EOF\n`);
  }
  return Buffer.concat(chunks);
}

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'pdf-qa-'));
  const dir = path.join(base, 'imports');
  const previous = process.env.REVIT_AI_IMPORT_ROOTS;
  t.after(async () => {
    if (previous === undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = previous;
    await fs.rm(base, {recursive: true, force: true});
  });
  await fs.mkdir(dir);
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  async function put(name, content) {
    const file = path.join(dir, name);
    await fs.writeFile(file, content);
    return file;
  }
  return { dir, put };
}

const text = (s, x = 80, y = 400) => `BT /F1 10 Tf 1 0 0 1 ${x} ${y} Tm (${s}) Tj ET`;
const box = '30 50 200 200 re S';
const cells = [['ID','Name','Qty'], ['A','Valve','2'], ['B','','8']];
const table = (grid = true) => [
  ...(grid ? ['30 100 300 90 re S', '130 100 m 130 190 l 230 100 m 230 190 l S',
    '30 130 m 330 130 l 30 160 m 330 160 l S'] : []),
  ...cells.flatMap((row, i) => row.map((v,j) => v ? text(v, 65 + j*100, 170 - i*30) : ''))
].join('\n');

test('PDF QA distinguishes vector, painted image and genuinely blank pages, without rewriting inputs', async t => {
  const { put } = await fixture(t);
  const vector = pdf([box, '20 20 m 40 50 60 50 80 20 c B', '60 60 30 20 re f'], { version: '1.4' });
  const file = await put('vector.PDF', vector);
  const before = await fs.stat(file, {bigint:true});
  const qa = await inspectPdfQa({path:file});
  assert.equal(qa.sha256, hash(vector));
  assert.equal(qa.pageCount, 3);
  assert.equal(qa.verdict, 'clean');
  assert.deepEqual(qa.incomplete, []);
  assert.deepEqual(qa.summary.blankPages, []);
  assert.equal((await fs.stat(file,{bigint:true})).mtimeNs, before.mtimeNs);
  assert.deepEqual(await fs.readFile(file), vector);
  const mixed = await put('mixed.pdf', pdf([box, 'q Q', 'q 10 0 0 10 10 10 cm /Im Do Q'], { image: true }));
  const findings = await inspectPdfQa({path:mixed});
  assert.equal(findings.verdict, 'findings');
  assert.deepEqual(findings.summary.blankPages,[2]);
});

test('PDF QA reports cropped text and same-page overlap separately, with font and note audit', async t => {
  const { put } = await fixture(t);
  const file = await put('labels.pdf', pdf([
    text('NOTE') + '\n' + text('STACK'),
    text('NOTE') + '\n' + text('CROP',330,200)
  ], { crop:'10 10 300 580', flate:true }));
  const qa = await inspectPdfQa({path:file, expectedFonts:['Helvetica','AbsentFont'],
    expectedNotes:['NOTE', {text:'NOTE',page:1}, {text:'STACK',page:2}]});
  assert.equal(qa.verdict, 'findings');
  assert.deepEqual(qa.incomplete, []);
  assert.deepEqual(qa.summary.textOverlaps.map(v=>v.page), [1]);
  assert.deepEqual(qa.summary.outOfFrameTexts.map(v=>v.page), [2]);
  assert.equal(qa.summary.counts.textOverlaps,1);
  assert.equal(qa.summary.counts.severeTextOverlaps,1);
  assert.ok(Math.abs(qa.summary.pageBoxes[0].cropBoxMm.maxX-300*25.4/72)<0.01);
  assert.equal(qa.deliveryReceipt.verdict,'findings');
  assert.deepEqual(qa.deliveryReceipt.counts,qa.summary.counts);
  assert.equal(qa.summary.counts.outOfFrameTexts,1);
  assert.deepEqual(qa.summary.fontAudit.missingFonts,['AbsentFont']);
  assert.deepEqual(qa.summary.fontAudit.unembeddedFonts,['Helvetica']);
  assert.deepEqual(qa.summary.notes.map(n=>[n.count,n.status]), [[2,'ambiguous'],[1,'found'],[0,'missing']]);
});

test('PDF 2.0 Flate xref with PNG prediction and compressed ToUnicode map decodes Chinese TJ text', async t => {
  const { put } = await fixture(t);
  const file = await put('cmap.pdf', pdf(['q 1 0 0 1 10 20 cm BT /F1 10 Tf 50 80 Td [<41> 5 <42>] TJ ET Q'],
    {unicode:true, xrefStream:true, flate:true, version:'2.0'}));
  const qa = await inspectPdfQa({path:file,expectedNotes:['雨水']});
  assert.deepEqual(qa.incomplete, []);
  assert.equal(qa.summary.notes[0].status, 'found');
  assert.equal(qa.summary.notes[0].count, 1);
  assert.equal(qa.summary.outOfFrameTexts.length, 0);
});

test('PDF text position operations preserve independent lines, quote operators and escaped literals', async t => {
  const { put } = await fixture(t);
  const content = String.raw`q 1 0 0 1 25 20 cm BT /F1 10 Tf 10 390 Td (One) Tj
0 -25 TD (Two) Tj T* (Three) Tj (Four) ' 0 0 (A\(5\)) " ET Q`;
  const file = await put('lines.pdf',pdf([content]));
  const qa = await inspectPdfQa({path:file,expectedNotes:['One','Two','Three','Four','A(5)']});
  assert.deepEqual(qa.incomplete, []);
  assert.deepEqual(qa.summary.textOverlaps, []);
  assert.deepEqual(qa.summary.notes.map(n=>n.count), [1,1,1,1,1]);
});

test('PDF comparison ignores compression but detects revision text, page, font, path and ink shifts in mm', async t => {
  const { put } = await fixture(t);
  const old = await put('base.pdf',pdf([text('Before')]));
  const same = await put('same.pdf',pdf([text('Before')],{flate:true}));
  assert.equal((await inspectPdfQa({path:same,compareToPath:old})).comparison.verdict,'same');
  const changed = await put('rev.pdf',pdf([text('After',152) + '\n180 400 8 8 re S',box], {font:'Courier'}));
  const qa = await inspectPdfQa({path:changed,compareToPath:old});
  assert.equal(qa.comparison.verdict,'changed');
  assert.equal(qa.comparison.pageCount,2);
  assert.equal(qa.comparison.oldPageCount,1);
  const page = qa.comparison.pages[0];
  assert.deepEqual(page.addedText,{count:1, samples:[{text:'After',count:1}]});
  assert.deepEqual(page.removedText,{count:1, samples:[{text:'Before',count:1}]});
  assert.equal(page.fontsChanged,true);
  assert.equal(page.pathCountDelta,1);
  assert.ok(Math.abs(page.inkBoundsDeltaMm.minX-25.4)<0.01);
});

test('PDF incremental updates follow Prev and prefer the latest content object', async t => {
  const { put } = await fixture(t);
  const file = await put('revision.pdf',pdf([text('Old')],{increment:text('New')}));
  const qa = await inspectPdfQa({path:file,expectedNotes:['Old','New']});
  assert.deepEqual(qa.incomplete, []);
  assert.deepEqual(qa.summary.notes.map(n=>n.count), [0,1]);
});

test('PDF vector schedules recover a grid and retain empty cells; no-grid fallback is explicitly marked', async t => {
  const { put } = await fixture(t);
  const file = await put('table.pdf',pdf([table(),table(false)],{flate:true}));
  const result = await readPdfSchedule({path:file});
  assert.equal(result.sha256,hash(await fs.readFile(file)));
  assert.deepEqual(result.incomplete, ['schedule_alignment_inferred']);
  assert.deepEqual(result.pages[0].incomplete, []);
  assert.equal(result.pageCount,2);
  assert.equal(result.truncated,false);
  assert.deepEqual(result.pages.map(p=>p.gridBasis),['vector','alignment']);
  for(const page of result.pages){
    assert.deepEqual(page.header,cells[0]);
    assert.deepEqual(page.rows,cells.slice(1));
    assert.equal(page.rowCount,2);
    assert.equal(page.columnCount,3);
    assert.equal(page.truncated,false);
  }
});

test('PDF schedule limits apply to the inclusive page range', async t => {
  const { put } = await fixture(t);
  const file = await put('pages.pdf',pdf(Array(21).fill(table())));
  assert.deepEqual((await readPdfSchedule({path:file})).pages.map(p=>p.page), [1,2,3,4,5]);
  assert.deepEqual((await readPdfSchedule({path:file,startPage:20,endPage:21})).pages.map(p=>p.page), [20,21]);
  for(const range of [{startPage:0},{startPage:3,endPage:1},{startPage:1,endPage:21}])
    await assert.rejects(readPdfSchedule({path:file,...range}));
});

test('PDF QA refuses to certify encrypted, unsupported, cyclic and oversized decoded streams', async t => {
  const { put } = await fixture(t);
  const clean = await put('clean.pdf', pdf([box]));
  for (const [name, input, reason] of [
    ['encrypted', pdf([text('Hidden')],{encrypted:true}), /encrypt/i],
    ['filter', pdf([stream('opaque','/Filter /JPXDecode')]), /filter|JPXDecode/i],
    ['encoding', pdf([text('C')],{unicode:true}), /encoding|unicode/i],
    ['cycle', pdf([box], {increment:box,loop:true}), /cycle|loop/i],
    ['inflation', pdf([stream(Buffer.alloc(16*1024*1024 + 1,32),'',true)]), /limit|budget|oversize/i]
  ]) {
    const file = await put(name+'.pdf',input);
    const qa = await inspectPdfQa({path:file,compareToPath:clean});
    assert.equal(qa.verdict,'partial',name);
    assert.match(JSON.stringify(qa.incomplete),reason);
    assert.equal(qa.comparison.verdict,'partial',name);
    if(name==='encrypted') {
      assert.doesNotMatch(JSON.stringify(qa),/Hidden/);
      const schedule = await readPdfSchedule({path:file});
      assert.match(JSON.stringify(schedule.incomplete),reason);
      assert.deepEqual(schedule.pages,[]);
    }
  }
});

test('PDF readers reject empty, disguised, oversized and non-PDF inputs', async t => {
  const { put } = await fixture(t);
  const file = await put('large.pdf',pdf([box]));
  await fs.truncate(file, 51*1024*1024);
  await assert.rejects(inspectPdfQa({path:file}));
  for (const content of ['', 'PK\x03\x04extra', Buffer.from('d0cf11e0a1b11ae1','hex'), 'AC1032', 'not %PDF-1.7']) {
    const fake = await put('fake.pdf',content);
    await assert.rejects(inspectPdfQa({path:fake}));
    await assert.rejects(readPdfSchedule({path:fake}));
  }
});

test('PDF and comparison paths stay inside allowed import roots with no junction, stream or hardlink aliases', async t => {
  const { dir, put } = await fixture(t);
  const input = pdf([box]);
  const normal = await put('ok.pdf',input);
  const outside = await put('../outside.pdf',input);
  const hard = path.join(dir,'hard.pdf');
  await fs.link(outside, hard);
  const target = path.join(dir,'..','other');
  await fs.mkdir(target);
  await put('../other/table.pdf',input);
  await fs.symlink(target,path.join(dir,'link'),process.platform==='win32'?'junction':'dir');
  await fs.mkdir(path.join(dir,'runtime'));
  const runtime = await put('runtime/sample.pdf',input);
  const badExt = await put('sample.txt',input);
  for (const file of [outside,hard,path.join(dir,'link','table.pdf'),runtime,badExt,
    path.join(dir,'NUL.pdf'),path.join(dir,'ok.pdf:note.pdf'),'//server/share/sample.pdf']) {
    await assert.rejects(inspectPdfQa({path:file}));
    await assert.rejects(inspectPdfQa({path:normal,compareToPath:file}));
    await assert.rejects(readPdfSchedule({path:file}));
  }
});

test('real stdio delivery profile exposes strict, read-only offline PDF tools and returns matching data', async t => {
  const { dir, put } = await fixture(t);
  const input = pdf([table()]);
  const file = await put('grid.pdf',input);
  const client = new Client({name:'pdf-qa-contract',version:'1.0.0'});
  try {
    await client.connect(new StdioClientTransport({
      command:process.execPath,args:[path.resolve(import.meta.dirname,'../revit-custom.mjs')],stderr:'pipe',
      env:{REVIT_AI_CONFIG:path.join(dir,'unused.json'),REVIT_AI_IMPORT_ROOTS:dir,
        REVIT_AUTO_SCHEMA_MODE:'direct',REVIT_AUTO_TOOL_PROFILE:'delivery'}
    }));
    const { tools } = await client.listTools();
    for (const name of ['revit_pdf_qa','revit_pdf_read_schedule']) {
      const tool = tools.find(v=>v.name===name);
      assert.ok(tool, name);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.inputSchema.additionalProperties, false);
      const bad = await client.callTool({name, arguments:{path:file,write:true}});
      assert.equal(bad.isError,true);
      const response = await client.callTool({name, arguments:{path:file}});
      assert.ok(!response.isError,JSON.stringify(response.content));
      const data = JSON.parse(response.content[0].text);
      assert.equal(data.sha256,hash(input));
      if(name==='revit_pdf_qa') assert.deepEqual(data.summary.blankPages,[]);
      else assert.deepEqual(data.pages[0].rows,cells.slice(1));
    }
  } finally { await client.close(); }
});

test('crop cannot expand physical paper and page-sized image coverage stays partial',async t=>{
  const {put}=await fixture(t);
  const expanded=await put('expanded-crop.pdf',pdf(['BT /F1 12 Tf 1 0 0 1 500 90 Tm (outside physical paper) Tj ET'],
    {crop:'0 0 700 700'}));
  const result=await inspectPdfQa({path:expanded});
  assert(result.summary.outOfFrameTexts.length>=1);
  const raster=await put('raster-ish.pdf',pdf(['q 420 0 0 600 0 0 cm /Im Do Q'],{image:true}));
  const covered=await inspectPdfQa({path:raster});
  assert.equal(covered.verdict,'partial');
  assert(covered.incomplete.includes('raster_dominant_page_requires_visual_review'));
  assert.deepEqual(covered.summary.blankPages,[]);
});
