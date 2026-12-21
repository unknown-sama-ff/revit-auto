import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readRvtFileInfo, rvtFileInfoSchema } from '../rvt-file-info.mjs';

const END = 0xfffffffe, FREE = 0xffffffff;
// Synthetic v3/v4 root + one stream. Sector 0 FAT, 1 directory, then either
// normal data or a miniFAT followed by the root mini-stream.
function compound(lines, { version = 3, short = false, name = 'BasicFileInfo', prefix = [] } = {}) {
  const text = Buffer.concat([Buffer.from(prefix), Buffer.from(lines.join('\r\n') + '\r\n', 'utf16le')]);
  const bytes = version === 3 ? 512 : 4096;
  assert.ok(text.length < bytes);
  const dataSize = short ? bytes : 4096;
  const buf = Buffer.alloc((short ? 4 : 3) * bytes + dataSize);
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(buf);
  for (const [offset, value] of [[24, 62], [26, version], [28, 65534], [30, Math.log2(bytes)], [32, 6]]) {
    buf.writeUInt16LE(value, offset);
  }
  buf.fill(255, 76, 512);
  for (const [offset, value] of [[40, version === 4 ? 1 : 0], [44, 1], [48, 1], [56, 4096],
    [60, short ? 2 : END], [64, short ? 1 : 0], [68, END], [76, 0]]) buf.writeUInt32LE(value, offset);
  buf.fill(255, bytes, bytes * 2);
  buf.writeUInt32LE(0xfffffffd, bytes);
  buf.writeUInt32LE(END, bytes + 4);
  function entry(at, title, kind, first, len) {
    buf.write(title, at, 'utf16le');
    buf.writeUInt16LE((title.length + 1) * 2, at + 64);
    buf[at + 66] = kind;
    buf[at + 67] = 1;
    buf.writeUInt32LE(FREE, at + 68);
    buf.writeUInt32LE(FREE, at + 72);
    buf.writeUInt32LE(kind === 5 ? 1 : FREE, at + 76);
    buf.writeUInt32LE(first, at + 116);
    buf.writeUInt32LE(len, at + 120);
  }
  function chain(offset, n) {
    for (let i = 0; i < n; i++) buf.writeUInt32LE(i + 1 === n ? END : i + 1, offset + i * 4);
  }
  const minis = Math.ceil(text.length / 64);
  entry(bytes * 2, 'Root Entry', 5, short ? 3 : END, short ? minis * 64 : 0);
  entry(bytes * 2 + 128, name, 2, short ? 0 : 2, short ? text.length : dataSize);
  if (short) {
    buf.writeUInt32LE(END, bytes + 8);
    buf.writeUInt32LE(END, bytes + 12);
    buf.fill(255, 3 * bytes, 4 * bytes);
    chain(3 * bytes, minis);
  } else {
    for (let id = 2; id < 2 + dataSize / bytes; id++) {
      buf.writeUInt32LE(id + 1 === 2 + dataSize / bytes ? END : id + 1, bytes + 4 * id);
    }
  }
  text.copy(buf, buf.length - dataSize);
  return buf;
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'file-info-'));
  const old = process.env.REVIT_AI_IMPORT_ROOTS;
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = old;
    await fs.rm(dir, { recursive: true, force: true });
  });
  const put = async (name, bytes) => {
    const file = path.join(dir, name);
    await fs.writeFile(file, bytes);
    return file;
  };
  const read = async (bytes, name = 'a.rvt') => {
    const file = await put(name, bytes);
    return (await readRvtFileInfo({ path: file })).files[0];
  };
  return { dir, put, read };
}

test('file info reads v3 regular FAT metadata without disclosing unrelated keys or modifying bytes', async t => {
  const { put } = await fixture(t);
  const bytes = compound(['Format: 2025', 'Build: 20240501_0325(x64)', 'Worksharing: Not enabled',
    'Locale when saved: CHS', 'Username: never-return-this-value']);
  const file = await put('model.RVT', bytes);
  const before = await fs.stat(file, { bigint: true });
  const result = await readRvtFileInfo({ path: file });
  assert.deepEqual(result, { count: 1, truncated: false, files: [{
    fileName: 'model.RVT', status: 'ok', kind: 'OLE2', formatYear: 2025, build: '20240501_0325(x64)',
    isWorkshared: false, isCentral: false, centralPath: null, locale: 'CHS',
    fileSizeBytes: bytes.length, modifiedUtc: before.mtime.toISOString(),
  }] });
  assert.deepEqual(await fs.readFile(file), bytes);
});

test('file info reads odd-offset v4 mini stream, distinguishes Chinese central path and local copy', async t => {
  const { put } = await fixture(t);
  const centralPath = '协作/共享/中心模型.rvt';
  const make = save => compound(['Worksharing: Enabled', 'Central Model Path: ' + centralPath,
    'Last Save Path: ' + save, 'Format: 2027'], { version: 4, short: true, prefix: [1, 2, 3, 13, 10] });
  const result = await readRvtFileInfo({ paths: [
    await put('a.rvt', make('副本.rvt')), await put('b.rvt', make(centralPath))] });
  assert.deepEqual(result.files.map(f => [f.formatYear, f.isWorkshared, f.isCentral, f.centralPath]),
    [[2027, true, false, centralPath], [2027, true, true, centralPath]]);
});

test('file info reads explicit flags, nulls unsupported metadata rather than guessing from file names', async t => {
  const { read } = await fixture(t);
  const info = await read(compound(['Format=2026', 'IsWorkshared=true', 'IsCentral=true'], { short: true }));
  assert.equal(info.isCentral, true);
  const unknown = await read(compound(['Build: 20260101', 'Worksharing: Enabled']), '2024.rte');
  assert.equal(unknown.status, 'unknown_format');
  assert.equal(unknown.formatYear, null);
  assert.equal(unknown.isCentral, null);
});

test('file info identifies disguised non-models and truncated headers separately', async t => {
  const { read } = await fixture(t);
  for (const [input, kind] of [['PK\x03\x04extra', 'ZIP'], ['%PDF-1.7','PDF'], ['AC1032','DWG'],
    ['示例','text'], ['', 'empty'], [Buffer.from('d0cf11e0','hex'), 'truncated_OLE2']]) {
    const info = await read(input);
    assert.equal(info.kind, kind);
    assert.equal(info.status, 'not_revit_ole');
    assert.equal(info.formatYear, null);
  }
  assert.equal((await read(compound(['Format: 2025']).subarray(0, 300))).reason, 'truncated_header');
});

test('file info never guesses from arbitrary OLE payloads or reads through corrupt chains', async t => {
  const { read } = await fixture(t);
  const fake = compound(['Format: 2027'], { name: 'OtherStream' });
  assert.equal((await read(fake)).reason, 'missing_basic_file_info');
  const loop = compound(['Format: 2026']);
  loop.writeUInt32LE(2, 512 + 8);
  assert.equal((await read(loop)).reason, 'invalid_or_repeated_sector');
  const invalidMini = compound(['Format: 2026'], { short: true });
  invalidMini.writeUInt32LE(33, 3 * 512);
  assert.equal((await read(invalidMini)).reason, 'invalid_mini_chain_length');
  const huge = compound(['Format: 2026']);
  huge.writeUInt32LE(0xffffffff, 2 * 512 + 128 + 120);
  assert.equal((await read(huge)).reason, 'invalid_basic_file_info_length');
});

test('file info scans only selected directory, enforces list limit and strict shape', async t => {
  const { dir, put } = await fixture(t);
  await fs.mkdir(path.join(dir, 'nested'));
  const a = await put('a.rfa', compound(['Format: 2027']));
  const b = await put('b.rte', compound(['Format: 2024']));
  await put('nested/more.rvt', '');
  await put('unrelated.txt', '');
  assert.equal((await readRvtFileInfo({ directory: dir })).count, 2);
  assert.equal((await readRvtFileInfo({ directory: dir, maxFiles: 1 })).truncated, true);
  await assert.rejects(readRvtFileInfo({ paths: [a, b], maxFiles: 1 }), /maxFiles/u);
  for (const input of [{}, {path: a, directory: dir}, {path: a, save: true}, {paths: []},
    {path: a, maxFiles: 101}, {path: a, maxFiles: 0}]) assert.equal(rvtFileInfoSchema.safeParse(input).success, false);
});

test('file info rejects linked paths, outside roots, runtime, device, streams and non-model inputs', async t => {
  const { dir, put } = await fixture(t);
  const real = path.join(dir, 'real');
  await fs.mkdir(real);
  await put('real/sample.rvt', '');
  const alias = path.join(dir, 'linked');
  await fs.symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readRvtFileInfo({ directory: alias }), /junctions/u);
  await assert.rejects(readRvtFileInfo({ path: path.join(alias, 'sample.rvt') }), /junctions/u);
  for (const file of ['../outside.rvt', 'runtime/file.rvt', 'test.txt', 'NUL.rvt', 'a:stream.rvt']) {
    await assert.rejects(readRvtFileInfo({ path: path.join(dir, file) }), /local|runtime|roots/iu);
  }
  await assert.rejects(readRvtFileInfo({ path: '//server/share/file.rvt' }), /local/u);
});
