import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseIfcStep, readIdsFile } from '../ifc-step-syntax.mjs';

const prefix = "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('Coordination'),'2;1');\n" +
  "FILE_NAME('test.ifc','',(),(),'','',''); FILE_SCHEMA(('IFC4X3_ADD2')); ENDSEC;\nDATA;\n";
const suffix = '\nENDSEC;END-ISO-10303-21;\n';
const doc = body => prefix + body + suffix;
const digest = data => createHash('sha256').update(data).digest('hex');

async function sample(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'step-syntax-'));
  const former = process.env.REVIT_AI_IMPORT_ROOTS;
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  t.after(async () => {
    if (former === undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = former;
    await fs.rm(dir, { recursive: true, force: true });
  });
  return async (body, name = 'model.ifc') => {
    const file = path.join(dir, name);
    await fs.writeFile(file, body);
    return file;
  };
}

test('STEP header, nested parameters, escaped apostrophes, X/X2/X4 and S escapes round-trip', async t => {
  const put = await sample(t);
  const raw = doc(String.raw`#1=IFCPROPERTYSINGLEVALUE('\X2\989C8272\X0\',$,
    IFCLABEL('\X2\7EA28272\X0\;''/*not comment*/'),$);
    #2=IFCEXAMPLE((IFCREAL(25.0E1),IFCBOOLEAN(.T.),IFCIDENTIFIER('M0921'),.F.,.ENUM.,*,#1),
    '\X\E9\S\i\X4\0001F642\X0\\X2\D83DDE42\X0\','a\\b',-.25);
    #3=IFCFACE((#1));`);
  const result = await parseIfcStep(await put(raw));
  assert.equal(result.schema, 'IFC4X3_ADD2');
  assert.equal(result.fileName, 'test.ifc');
  assert.deepEqual(result.fileDescription, ['Coordination']);
  assert.equal(result.sha256, digest(raw));
  assert.equal(result.fileSizeBytes, Buffer.byteLength(raw));
  assert.equal(result.totalStepEntities, 3);
  assert.equal(result.indexedEntities, 2);
  assert.equal(result.entityCounts.get('IFCFACE'), 1);
  assert.deepEqual(result.incomplete, []);
  assert.deepEqual(result.rows.get(1).args, ['颜色', null, { type: 'IFCLABEL', value: "红色;'/*not comment*/" }, null]);
  assert.deepEqual(result.rows.get(2).args, [[{type:'IFCREAL',value:250}, {type:'IFCBOOLEAN',value:true},
    {type:'IFCIDENTIFIER',value:'M0921'}, false, {enum:'ENUM'}, {derived:true}, {ref:1}], 'éé🙂🙂', 'a\\b', -.25]);
});

test('STEP lexical state spans chunks for comments, quote pairs and multibyte UTF-8', async t => {
  const put = await sample(t);
  const boundary = 64 * 1024 - prefix.length - 1;
  for (const [left, right, expected] of [
    ['/', "* #22=IFCWALL(); ;' ) */ #1=IFCLABEL('a');", 'a'],
    ['/* abc *', "/#1=IFCLABEL('b');", 'b'],
    ["#1=IFCLABEL('ab'", "'cd');", "ab'cd"],
    ["#1=IFCLABEL('中", "文');", '中文'],
  ]) {
    const raw = doc(' '.repeat(boundary + 1 - left.length) + left + right);
    const result = await parseIfcStep(await put(raw));
    assert.deepEqual(result.incomplete, []);
    assert.deepEqual(result.rows.get(1).args, [expected]);
    assert.equal(result.totalStepEntities, 1);
  }
});

test('STEP truncation and all bounded indexing budgets never report complete; full hash is retained', async t => {
  const put = await sample(t);
  const raw = doc("#1=IFCWALL('a');#2=IFCDOOR('b');#3=IFCBEAM('" + 'x'.repeat(200) + "');");
  const file = await put(raw);
  for (const options of [{maxIndexedEntities:1},{maxIndexedBytes:18},{maxEntities:1},{maxStatementBytes:100},{maxValues:12}]) {
    const out = await parseIfcStep(file, options);
    assert.ok(out.incomplete.length, JSON.stringify(options));
    assert.equal(out.sha256, digest(raw));
  }
  for (const part of ["#1=IFCWALL('cut", "#1=IFCWALL($);ENDSEC;", '#1=IFCWALL((#2)', '/*']) {
    assert.ok((await parseIfcStep(await put(prefix + part))).incomplete.includes('truncated_step'));
  }
});

test('STEP rejects broken sections, duplicate IDs, invalid escapes, depth and geometry envelope imbalance', async t => {
  const put = await sample(t);
  for (const [input, code] of [
    [doc('').replace('HEADER;', 'BAD;'), 'missing_step_header'],
    [doc('').replace('DATA;', 'BAD;'), 'missing_step_data'],
    [doc('').replace('IFC4X3_ADD2', 'OTHER'), 'invalid_ifc_schema'],
    [doc('#1=IFCDIRECTION((0.,1.));#1=IFCWALL($);'), 'duplicate_step_id'],
    [doc("#1=IFCLABEL('\\X2\\D800\\X0\\');"), 'invalid_step_escape'],
    [doc("#1=IFCLABEL('\\X4\\FFFFFFFF\\X0\\');"), 'invalid_step_escape'],
    [doc('#1=IFCEXAMPLE(' + '('.repeat(80) + '$' + ')'.repeat(80) + ');'), 'step_depth_limit'],
    [doc('#1=IFCFACE((#2);'), 'invalid_step_parentheses'],
  ]) await assert.rejects(parseIfcStep(await put(input)), {code});
});

test('IDS and STEP share alias denial and byte limits; IDS preserves original-byte hash', async t => {
  const put = await sample(t);
  const data = '\uFEFF<ids>验证</ids>';
  const file = await put(data, 'model.ids');
  const result = await readIdsFile(file);
  assert.equal(result.text, data.slice(1));
  assert.equal(result.sha256, digest(data));
  await assert.rejects(readIdsFile(file + ':alt.ids'), {code:'invalid_import_path'});
  await assert.rejects(readIdsFile(await put(data, 'doc.xml')), {code:'invalid_import_location'});
  await fs.truncate(file, 10 * 1024 * 1024 + 1);
  await assert.rejects(readIdsFile(file), {code:'import_size_limit'});
  const alias = path.join(path.dirname(file), 'alias.ids');
  await fs.link(file, alias);
  await assert.rejects(readIdsFile(alias), {code:'import_alias_denied'});
});

test('STEP rejects an append between the initial and final stat checks', async t => {
  const put = await sample(t);
  const file = await put(doc('#1=IFCWALL($);'));
  const open = fs.open;
  t.mock.method(fs, 'open', async (...params) => {
    const handle = await open(...params);
    const read = handle.read.bind(handle);
    t.mock.method(handle, 'read', async (...args) => {
      const result = await read(...args);
      await fs.appendFile(file, '\n');
      return result;
    });
    return handle;
  });
  await assert.rejects(parseIfcStep(file), {code:'import_file_changed'});
});
