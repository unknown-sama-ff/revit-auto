// No bridge or filesystem imports. All observations come from the supplied adapters.
import { win32 as path } from 'node:path';

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const natural = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => natural(n) && n > 0;
const samePath = (a, b) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();
const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(value)
  ? Date.parse(value) : NaN;

export function check(checks, name, pass, detail, code = 'insufficient_evidence') {
  checks.push({ name, pass: Boolean(pass), detail });
  if (!pass) throw Object.assign(new Error('Arbitration check failed [' + name + ']'), { code, details: { checks } });
}

function projectPath(value) {
  return typeof value === 'string' && /^[a-z]:[\\/]/i.test(value) && /\.rvt$/i.test(value)
    && value.slice(3).split(/[\\/]/).every(part => part && !/[. ]$|[:<>"|?*\x00-\x1f]/.test(part));
}

// The directory is fixed by the harness, never derived from the proposed path or CLI input.
export async function scratchFile(checks, fs, root, expected, doc, identity) {
  check(checks, 'exact_scratch_path', projectPath(expected) && projectPath(doc?.path)
    && samePath(expected, doc.path) && samePath(path.dirname(expected), root),
    { expected, actual: doc?.path, root }, 'wrong_document');
  check(checks, 'scratch_identity', nonempty(identity) && doc.identity === identity && natural(doc.revision),
    { identity: doc.identity, revision: doc.revision }, 'wrong_document');
  check(checks, 'standalone_project', doc.isFamilyDocument === false && doc.isWorkshared === false
    && doc.isReadOnly === false && !doc.isTemplate && nonempty(doc.title)
    && !/样板|模板|template/i.test(doc.title + ' ' + path.basename(doc.path)), doc.title, 'unsafe_document');
  let realRoot, realFile, realExpected, stat;
  try {
    [realRoot, realFile, realExpected, stat] = await Promise.all([
      fs.realpath(root), fs.realpath(doc.path), fs.realpath(expected), fs.lstat(doc.path),
    ]);
  } catch (err) {
    check(checks, 'scratch_file_readable', false, { code: err.code, message: err.message }, 'file_read_failed');
  }
  check(checks, 'independent_copy', samePath(root, realRoot) && samePath(doc.path, realFile)
    && samePath(path.dirname(realFile), realRoot) && realFile === realExpected
    && stat.isFile() && stat.nlink === 1, { realRoot, realFile, links: stat.nlink }, 'unsafe_document');
  return realFile;
}

export function processPin(checks, info, targetId, ctx, now) {
  const { pid, processStartUtc, revitVersion } = info ?? {};
  const pin = { pid, processStartUtc, revitVersion, targetId };
  check(checks, 'target_process', nonempty(targetId) && info?.targetId === targetId && positive(pid)
    && timestamp(processStartUtc) <= now && nonempty(revitVersion) && /^20\d\d$/.test(revitVersion)
    && Number(revitVersion) >= 2025
    && ctx?.revitVersion === revitVersion, pin);
  return pin;
}

// Call again immediately before each write-capable request. The native plan pins revision too.
export async function guardWrite(checks, io, opts, initial, operation) {
  const current = await io.call('revit.context.get', {});
  await scratchFile(checks, io.fs, io.root, opts.expectPath, current.document, opts.expectIdentity);
  check(checks, 'scratch_unchanged', initial.identity === current.document.identity
    && initial.revision === current.document.revision && samePath(initial.path, current.document.path),
    { revision: current.document.revision }, 'wrong_document');
  return operation();
}

async function query(checks, call, method, params) {
  let result;
  try { result = await call(method, params); }
  catch (err) {
    check(checks, method, false, { code: err.code, message: err.message }, 'query_failed');
  }
  if (result?.errorCode || result?.error || result?.ok === false || result?.success === false)
    check(checks, method, false, { code: result.errorCode, message: result.message }, 'query_failed');
  return result;
}

export async function inspectWall(checks, call, id, undo = false) {
  check(checks, 'created_element_id', positive(id), id);
  const inspected = await query(checks, call, 'revit.inspect', { elementIds: [id] });
  const items = inspected?.items;
  const row = Array.isArray(items) && items.length === 1 ? items[0] : undefined;
  if (row?.error || row?.errorCode || row?.ok === false || row?.success === false) check(checks, 'inspect_error', false, row.errorCode, 'query_failed');
  const missing = row?.id === id && row.exists === false && !row.summary && !row.uniqueId;
  const summary = row?.summary;
  const present = summary?.id === id && summary.className === 'Wall' && nonempty(summary.uniqueId)
    && row.exists !== false && !row.missing && !row.deleted;
  check(checks, 'inspect_explicit_result', missing || present, { id, summaryId: summary?.id, exists: row?.exists });
  check(checks, undo ? 'explicitly_missing' : 'wall_present', undo ? missing : present,
    { id, missing, uniqueId: summary?.uniqueId }, undo ? 'undo_residue' : 'element_missing');
  return summary?.uniqueId;
}

export async function verifyRun(checks, io, state, targetId, undo) {
  const { call, fs, root, now } = io;
  const { createdElementId: id, documentIdentity, postWriteRevision, baselineWarningCount } = state;
  const written = timestamp(state.timestampUtc);
  check(checks, 'write_receipt', nonempty(state.planId) && nonempty(documentIdentity) && nonempty(state.targetId)
    && positive(state.pid) && timestamp(state.processStartUtc) <= written && written <= now()
    && natural(postWriteRevision) && natural(baselineWarningCount) && positive(id)
    && nonempty(state.createdElementUniqueId), { planId: state.planId, id });
  const info = await query(checks, call, 'revit.bridge.info', {});
  const ctx = await query(checks, call, 'revit.context.get', {});
  const pin = processPin(checks, info, targetId, ctx, now());
  const doc = ctx.document;
  await scratchFile(checks, fs, root, state.documentPath, doc, undo ? documentIdentity : doc?.identity);
  check(checks, 'same_revit_version', state.revitVersion === pin.revitVersion, pin.revitVersion);
  if (undo) {
    check(checks, 'original_session', targetId === state.targetId && pin.pid === state.pid
      && pin.processStartUtc === state.processStartUtc, pin, 'wrong_session');
    const changes = await query(checks, call, 'revit.changes.get', { documentIdentity, sinceRevision: postWriteRevision, limit: 2 });
    const h = changes?.history;
    const change = h?.changes?.[0];
    check(checks, 'one_undo_of_created_wall', changes?.documentIdentity === documentIdentity
      && changes.currentRevision === doc.revision && doc.revision === postWriteRevision + 1
      && h?.historyComplete === true && h.hasMore === false && h.sinceRevision === postWriteRevision
      && h.currentRevision === doc.revision && h.changes?.length === 1 && change?.revision === doc.revision
      && change.operation === 'TransactionUndone' && Array.isArray(change.deletedElementIds)
      && change.deletedElementIds.includes(id), { revision: doc.revision, operation: change?.operation, id });
  } else {
    check(checks, 'new_process', pin.pid !== state.pid && timestamp(pin.processStartUtc) > written, pin, 'restart_unproved');
    check(checks, 'reopened_clean', doc.isModified === false, { isModified: doc.isModified });
  }

  const uniqueId = await inspectWall(checks, call, id, undo);
  if (!undo) check(checks, 'same_wall', uniqueId === state.createdElementUniqueId, { id, uniqueId }, 'wrong_element');
  const audit = await query(checks, call, 'revit.audit.run', {
    documentIdentity: doc.identity, expectedRevision: doc.revision, auditScope: 'overview',
  });
  check(checks, 'warning_count', natural(audit?.warningCount)
    && (undo ? audit.warningCount === baselineWarningCount : audit.warningCount <= baselineWarningCount),
    { baselineWarningCount, current: audit?.warningCount });

  const journalSummary = undo ? undefined : await auditJournal(checks, io, pin, state.documentPath);
  const final = (await query(checks, call, 'revit.context.get', {}))?.document;
  check(checks, 'document_still_current', final?.identity === doc.identity && final.revision === doc.revision
    && final.isModified === doc.isModified && projectPath(final.path) && samePath(final.path, doc.path),
    { identity: final?.identity, revision: final?.revision }, 'wrong_document');
  return { journalSummary, document: { title: doc.title, path: doc.path, revision: doc.revision, isModified: doc.isModified } };
}

// Only accept an explicit successful open with all correlation fields on one record.
// Generic Audit text, file-picker commands and unrelated timestamps are inconclusive.
// Unknown/localized journal formats need manual verification against native evidence.
const openRecord = /^\s*'?\s*(?:\d+:<\s*)?(\S+Z)\s+(?:PID|Process Id)\s*[:=]\s*(\d+)\s+(?:DocumentOpened|Opened document)\s*[:=]?\s*"([^"]+)"\s+Audit\s*[:=]\s*(true|false|1|0)\s*$/i;
const damage = /corrupt|schema conflict|missing elements|fatal error|Audit.*(?:error|failed)|损坏|架构冲突|缺失元素|致命错误|审计.*(?:失败|错误)/i;

async function auditJournal(checks, { fs, localAppData, now }, pin, expected) {
  const dir = path.join(localAppData, 'Autodesk', 'Revit', 'Autodesk Revit ' + pin.revitVersion, 'Journals');
  const start = timestamp(pin.processStartUtc);
  const events = [];
  const corruptLines = [];
  let scanned = 0;
  let unreadable = null;
  try {
    for (const name of await fs.readdir(dir)) {
      if (!/^journal\.\d+\.txt$/i.test(name)) continue;
      const file = path.join(dir, name);
      const { mtimeMs } = await fs.stat(file);
      if (!(start <= mtimeMs && mtimeMs <= now())) continue;
      const lines = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
      scanned++;
      let matched = false;
      for (const line of lines) {
        const record = openRecord.exec(line);
        if (!record || Number(record[2]) !== pin.pid || !projectPath(record[3]) || !samePath(record[3], expected)) continue;
        const opened = timestamp(record[1]);
        if (!(start <= opened && opened <= mtimeMs)) continue;
        matched = true;
        events.push({ file, openedUtc: record[1], audit: /^(true|1)$/i.test(record[4]), pid: pin.pid });
      }
      if (matched) {
        for (const [index, line] of lines.entries()) {
          if (damage.test(line) && corruptLines.length < 10) corruptLines.push({ file, line: index + 1, marker: line.match(damage)[0].slice(0, 80) });
        }
      }
    }
  } catch (err) {
    unreadable = { code: err.code, message: err.message };
  }
  const summary = { dir, scanned, events, corruptLines, unreadable };
  if (events.length) check(checks, 'journal_zero_corrupt_markers', !corruptLines.length, summary, 'corruption_markers');
  check(checks, 'journal_readable', !unreadable && scanned > 0, { dir, scanned, unreadable },
    unreadable ? 'journal_read_failed' : 'insufficient_evidence');
  check(checks, 'unique_audit_open', events.length === 1 && events[0].audit, { events });
  return summary;
}
