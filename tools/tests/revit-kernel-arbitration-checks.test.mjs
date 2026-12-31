// Synthetic observations only. Never import the CLI or the live bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { win32 as path } from 'node:path';
import { guardWrite, verifyRun } from '../revit-kernel-arbitration-checks.mjs';

const root = 'D:\\sandbox\\work\\kernel-arbitration-scratch';
const file = path.join(root, '测试项目.rvt');
const original = {
  path: file, title: '测试项目', identity: 'doc-old', revision: 12,
  isFamilyDocument: false, isReadOnly: false, isWorkshared: false, isModified: false,
};
const opts = { expectPath: file, expectIdentity: original.identity };
const fakeFs = () => ({
  realpath: async p => path.normalize(p).toLowerCase(),
  lstat: async () => ({ isFile: () => true, nlink: 1 }),
});
const denied = () => { throw Object.assign(new Error('access denied'), { code: 'EACCES' }); };

for (const [name, edit, args = {}, fs = {}] of [
  ['same title in original directory', { path: 'D:\\original\\测试项目.rvt' }],
  ['same path fragment', { path: root + '-backup\\测试项目.rvt' }],
  ['similar basename', { path: root + '\\旧测试项目.rvt' }],
  ['empty path', { path: '' }],
  ['no path pin', {}, { expectPath: '' }],
  ['no identity pin', {}, { expectIdentity: '' }],
  ['same path but switched identity', { identity: 'replacement' }],
  ['revision changed', { revision: 13 }],
  ['template flag', { isTemplate: true }],
  ['template title', { title: '样板' }],
  ['RTE', { path: file + '.rte' }, { expectPath: file + '.rte' }],
  ['workshared', { isWorkshared: true }],
  ['caller-chosen external file', { path: 'D:\\source.rvt' }, { expectPath: 'D:\\source.rvt' }],
  ['junction', {}, {}, { realpath: async p => p.replace('sandbox', 'production') }],
  ['hard link', {}, {}, { lstat: async () => ({ isFile: () => true, nlink: 2 }) }],
  ['file access denied', {}, {}, { realpath: denied }],
]) {
  test('no kickoff for ' + name, async () => {
    let requests = 0;
    const io = { fs: { ...fakeFs(), ...fs }, root, call: async () => ({ document: { ...original, ...edit } }) };
    await assert.rejects(guardWrite([], io, { ...opts, ...args }, original, () => requests++));
    assert.equal(requests, 0);
  });
}

test('full path and identity pinned, allow one operation only while unchanged', async () => {
  let requests = 0;
  const document = { ...original };
  const io = { fs: fakeFs(), root, call: async () => ({ document }) };
  const attempt = () => guardWrite([], io, { ...opts, expectPath: file.toLowerCase().replaceAll('\\', '/') }, original, () => requests++);
  await attempt();
  document.identity = 'switched';
  await assert.rejects(attempt(), { code: 'wrong_document' });
  assert.equal(requests, 1);
});

const utc = minute => '2026-10-10T00:0' + minute + ':00.000Z';
const open = (name = file, pid = 22, time = utc(4), flag = 'true') =>
  time + ' PID=' + pid + ' DocumentOpened "' + name + '" Audit=' + flag;
const wall = { items: [{ summary: { id: 55, uniqueId: 'stable-id', className: 'Wall' } }] };
const missing = { items: [{ id: 55, exists: false }] };

function fixture(undo = false, revitVersion = '2027') {
  const state = {
    planId: 'p', documentPath: file, documentIdentity: 'doc-old', targetId: 'old',
    postWriteRevision: 11, baselineWarningCount: 0, pid: 11, revitVersion,
    processStartUtc: utc(0), timestampUtc: utc(1), createdElementId: 55, createdElementUniqueId: 'stable-id',
  };
  const info = undo ? { ...state } : { revitVersion, targetId: 'new', pid: 22, processStartUtc: utc(3) };
  const doc = { ...original, identity: undo ? 'doc-old' : 'doc-new' };
  const changes = {
    documentIdentity: 'doc-old', currentRevision: 12,
    history: {
      historyComplete: true, hasMore: false, sinceRevision: 11, currentRevision: 12,
      changes: [{ revision: 12, operation: 'TransactionUndone', deletedElementIds: [55] }],
    },
  };
  const results = {
    'revit.context.get': () => ({ document: doc, revitVersion }),
    'revit.bridge.info': () => info,
    'revit.inspect': () => undo ? missing : wall,
    'revit.changes.get': () => changes,
    'revit.audit.run': () => ({ warningCount: 0 }),
  };
  const reads = [];
  const logs = { '2025': open(), '2027': open() };
  const fs = {
    ...fakeFs(),
    readdir: async dir => { reads.push(dir); return ['journal.0001.txt']; },
    stat: async () => ({ mtimeMs: Date.parse(utc(5)) }),
    readFile: async name => logs[path.basename(path.dirname(path.dirname(name))).slice(-4)],
  };
  const io = { call: async method => results[method](), fs, root, now: () => Date.parse(utc(6)), localAppData: 'D:\\fake' };
  const checks = [];
  return { state, info, doc, changes, results, logs, reads, fs, checks,
    run: () => verifyRun(checks, io, state, info.targetId, undo) };
}

test('undo requires explicit absence and the corresponding native undo transaction', async () => {
  const f = fixture(true);
  await f.run();
  assert.ok(f.checks.some(c => c.name === 'explicitly_missing' && c.pass));
  assert.deepEqual(f.reads, []);
});

for (const [name, mutate, code] of [
  ['denied query', f => f.results['revit.inspect'] = denied, 'query_failed'],
  ['error envelope', f => f.results['revit.inspect'] = () => ({ errorCode: 'denied', ...missing }), 'query_failed'],
  ['empty result', f => f.results['revit.inspect'] = () => ({ items: [] }), 'insufficient_evidence'],
  ['wrong missing element', f => f.results['revit.inspect'] = () => ({ items: [{ id: 56, exists: false }] }), 'insufficient_evidence'],
  ['still present', f => f.results['revit.inspect'] = () => wall, 'undo_residue'],
  ['wrong document', f => f.doc.identity = 'other', 'wrong_document'],
  ['wrong process', f => f.info.pid++, 'wrong_session'],
  ['ordinary deletion', f => f.changes.history.changes[0].operation = 'TransactionCommitted', 'insufficient_evidence'],
  ['other undo', f => f.changes.history.changes[0].deletedElementIds = [56], 'insufficient_evidence'],
]) test('undo rejects ' + name, async () => {
  const f = fixture(true);
  mutate(f);
  await assert.rejects(f.run(), { code });
});

for (const year of ['2025', '2027']) test('reopen accepts new identity and reads only matching ' + year + ' journals', async () => {
  const f = fixture(false, year);
  f.logs[year === '2027' ? '2025' : '2027'] += '\nfatal error';
  const result = await f.run();
  assert.equal(result.journalSummary.events[0].pid, 22);
  assert.deepEqual(f.reads, ['D:\\fake\\Autodesk\\Revit\\Autodesk Revit ' + year + '\\Journals']);
});

for (const [name, mutate, code = 'insufficient_evidence'] of [
  ['unknown version', f => f.info.revitVersion = undefined],
  ['wrong file', f => f.doc.path = root + '\\other.rvt', 'wrong_document'],
  ['same PID', f => f.info.pid = 11, 'restart_unproved'],
  ['older parallel process', f => f.info.processStartUtc = utc(0), 'restart_unproved'],
  ['missing stable id in legacy receipt', f => delete f.state.createdElementUniqueId],
  ['reused numerical id', f => f.state.createdElementUniqueId = 'other-wall', 'wrong_element'],
  ['missing element', f => f.results['revit.inspect'] = () => missing, 'element_missing'],
  ['access denied', f => f.results['revit.inspect'] = denied, 'query_failed'],
  ['absent directory', f => f.fs.readdir = async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); }, 'journal_read_failed'],
  ['missing logs', f => f.fs.readdir = async () => []],
  ['unreadable logs', f => f.fs.readFile = denied, 'journal_read_failed'],
  ['wrong PID', f => f.logs['2027'] = open(file, 44)],
  ['stale event', f => f.logs['2027'] = open(file, 22, utc(2))],
  ['future event', f => f.logs['2027'] = open(file, 22, utc(7))],
  ['stale journal', f => f.fs.stat = async () => ({ mtimeMs: Date.parse(utc(2)) })],
  ['wrong journal path', f => f.logs['2027'] = open('D:\\source\\测试项目.rvt')],
  ['unrelated Audit', f => f.logs['2027'] = 'Audit\n' + file + '\nPID=22'],
  ['Audit off', f => f.logs['2027'] = open(file, 22, utc(4), 'false')],
  ['reopened without audit', f => f.logs['2027'] += '\n' + open(file, 22, utc(5), 'false')],
  ['corruption despite clean other year', f => f.logs['2027'] += '\nschema conflict', 'corruption_markers'],
  ['warning regression', f => f.results['revit.audit.run'] = () => ({ warningCount: 1 })],
  ['document switched after audit', f => f.results['revit.audit.run'] = () => {
    f.results['revit.context.get'] = () => ({ document: { ...original } });
    return { warningCount: 0 };
  }, 'wrong_document'],
]) test('reopen rejects ' + name, async () => {
  const f = fixture();
  mutate(f);
  await assert.rejects(f.run(), { code });
  assert.equal(f.checks.at(-1).pass, false);
  if (code === 'corruption_markers') assert.equal(f.checks.at(-1).detail.corruptLines[0].line, 2);
  if (name === 'missing logs' || name === 'unreadable logs') assert.ok(!f.checks.some(c => c.name === 'journal_zero_corrupt_markers'));
  if (name === 'unknown version') assert.deepEqual(f.reads, []);
});

test('select current event even when a later journal belongs to another PID', async () => {
  const f = fixture();
  f.fs.readdir = async () => ['journal.0002.txt', 'journal.0001.txt'];
  f.fs.stat = async name => ({ mtimeMs: Date.parse(utc(name.endsWith('2.txt') ? 6 : 5)) });
  f.fs.readFile = async name => name.endsWith('2.txt') ? open(file, 33) + '\nfatal error' : open();
  const result = await f.run();
  assert.equal(path.basename(result.journalSummary.events[0].file), 'journal.0001.txt');
});
