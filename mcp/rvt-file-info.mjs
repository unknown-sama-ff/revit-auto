// Read-only probe for the CFBF root BasicFileInfo stream, not a model validator.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { within } from './local-files.mjs';

const MAX_FILES = 100;
const localPath = z.string().min(1).max(4096);
export const rvtFileInfoSchema = z.object({
  path: localPath.optional(),
  paths: z.array(localPath).min(1).max(MAX_FILES).optional(),
  directory: localPath.optional(),
  maxFiles: z.number().int().min(1).max(MAX_FILES).default(25),
}).strict().refine(a => [a.path, a.paths, a.directory].filter(v => v !== undefined).length === 1,
  'Specify exactly one of path, paths or directory.');

const suffix = /\.(rvt|rfa|rte)$/iu;
const root = path.resolve(import.meta.dirname, '..');
function local(raw) {
  if (!raw || /^(?:[\\/]{2}|[a-z][a-z0-9+.-]*:(?![\\/]))/iu.test(raw) ||
      /[<>"|?*\x00-\x1f:]/u.test(raw.replace(/^[a-z]:[\\/]/iu, '')) ||
      raw.split(/[\\/]/u).some(p => p !== '.' && p !== '..' && (/[ .]$/u.test(p) ||
        /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu.test(p)))) {
    throw new Error('Expected a local filesystem path; URLs, shares and devices are not accepted.');
  }
  const target = path.resolve(raw);
  if (/^[\\/]{2}/u.test(target) || target.split(path.sep).some(p => p.toLowerCase() === 'runtime')) {
    throw new Error('Network and runtime paths are not allowed.');
  }
  return target;
}

// Same import roots/runtime exclusion as local-files. Large projects are NOT
// imported: cap actual random-access metadata reads instead of the model size.
async function checkedPath(raw, roots, directory = false) {
  const target = local(raw);
  if ((!directory && !suffix.test(target)) || !roots.some(r => within(r, target))) {
    throw new Error('Expected a Revit file or directory inside REVIT_AI_IMPORT_ROOTS.');
  }
  let current = path.parse(target).root;
  for (const part of path.relative(current, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Links and junctions are not allowed.');
  }
  const canonical = local(await fs.realpath(target));
  const stat = await fs.lstat(target, { bigint: true });
  if (path.relative(target, canonical) || !roots.some(r => within(r, canonical)) ||
      !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new Error('Expected an ordinary local path without aliases.');
  }
  return { target, stat };
}

const MAGIC = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const END = 0xfffffffe, FREE = 0xffffffff;
function identify(b) {
  if (!b.length) return 'empty';
  if (b.subarray(0, 8).equals(MAGIC)) return 'OLE2';
  if (b.length < 8 && MAGIC.subarray(0, b.length).equals(b)) return 'truncated_OLE2';
  const prefix = b.subarray(0, 8).toString('latin1');
  if (/^PK(?:\x03\x04|\x05\x06|\x07\x08)/u.test(prefix)) return 'ZIP';
  if (prefix.startsWith('%PDF-')) return 'PDF';
  if (/^AC10\d\d/u.test(prefix)) return 'DWG';
  if (b[0] === 0xff && b[1] === 0xfe || b[0] === 0xfe && b[1] === 0xff) return 'text';
  const text = b.toString('utf8');
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/u.test(text) ? 'unknown' : 'text';
}

class ProbeError extends Error {}
function check(value, code = 'invalid_cfbf') {
  if (!value) throw new ProbeError(code);
}

async function basicStream(handle, size, header, signal) {
  check(header.length >= 512, 'truncated_header');
  const version = header.readUInt16LE(26);
  const shift = header.readUInt16LE(30);
  check((version === 3 && shift === 9 || version === 4 && shift === 12) &&
    header.readUInt16LE(28) === 0xfffe && header.readUInt16LE(32) === 6 && header.readUInt32LE(56) === 4096);
  const bytes = 1 << shift, count = size / bytes - 1, words = bytes / 4;
  check(Number.isSafeInteger(count) && count > 0 && count <= 0xfffffffa, 'invalid_sector_count');
  const fatCount = header.readUInt32LE(44);
  check(fatCount > 0 && fatCount <= count && fatCount * words >= count);
  const seen = new Set();
  async function sector(id) {
    signal?.throwIfAborted();
    check(id < count && !seen.has(id), 'invalid_or_repeated_sector');
    check(seen.size < 8192 && (seen.size + 1) * bytes + 512 <= 20 * 1024 * 1024, 'metadata_budget_exceeded');
    seen.add(id);
    const b = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(b, 0, bytes, (id + 1) * bytes);
    check(bytesRead === bytes, 'truncated_sector');
    return b;
  }
  // Follow only the FAT pages needed for the directory and requested stream.
  const difat = [], fat = new Map();
  let nextDifat = header.readUInt32LE(68);
  async function next(id) {
    const page = Math.floor(id / words);
    check(page < fatCount);
    if (!fat.has(page)) {
      let index;
      if (page < 109) index = header.readUInt32LE(76 + page * 4);
      else {
        const block = Math.floor((page - 109) / (words - 1));
        check(block < header.readUInt32LE(72));
        while (difat.length <= block) {
          const data = await sector(nextDifat);
          difat.push(data);
          nextDifat = data.readUInt32LE(bytes - 4);
        }
        index = difat[block].readUInt32LE((page - 109) % (words - 1) * 4);
      }
      fat.set(page, await sector(index));
    }
    return fat.get(page).readUInt32LE(id % words * 4);
  }
  async function chain(first, expected, maximum) {
    const blocks = [];
    for (let id = first; id !== END; id = await next(id)) {
      check(blocks.length < maximum, 'invalid_or_excessive_chain');
      blocks.push(await sector(id));
    }
    check(blocks.length && (expected === null || blocks.length === expected), 'invalid_chain_length');
    return Buffer.concat(blocks);
  }
  const directory = await chain(header.readUInt32LE(48), version === 4 ? header.readUInt32LE(40) : null, 2097152 / bytes);
  function entry(id) {
    check(id < directory.length / 128, 'invalid_directory_reference');
    const d = directory.subarray(id * 128, (id + 1) * 128);
    const n = d.readUInt16LE(64);
    check(n >= 4 && n <= 64 && n % 2 === 0 && d.readUInt16LE(n - 2) === 0);
    return {
      name: d.toString('utf16le', 0, n - 2), type: d[66],
      left: d.readUInt32LE(68), right: d.readUInt32LE(72), child: d.readUInt32LE(76),
      first: d.readUInt32LE(116), length: version === 3 ? d.readUInt32LE(120) : Number(d.readBigUInt64LE(120)),
    };
  }
  const storage = entry(0);
  check(storage.type === 5 && storage.name === 'Root Entry', 'invalid_root_storage');
  const visited = new Set([0]), pending = [storage.child];
  let info;
  while (pending.length) {
    const id = pending.pop();
    if (id === FREE) continue;
    check(!visited.has(id), 'directory_cycle');
    visited.add(id);
    const item = entry(id);
    check(item.type === 1 || item.type === 2);
    pending.push(item.left, item.right);
    if (item.name.toLowerCase() === 'basicfileinfo') {
      check(!info && item.type === 2, 'ambiguous_basic_file_info');
      info = item;
    }
  }
  check(info, 'missing_basic_file_info');
  check(info.length > 0 && info.length <= 1024 * 1024, 'invalid_basic_file_info_length');
  if (info.length >= 4096) {
    const n = Math.ceil(info.length / bytes);
    return (await chain(info.first, n, n)).subarray(0, info.length);
  }
  // Short streams live inside the root stream and use a separate 64-byte FAT.
  const miniCount = header.readUInt32LE(64);
  check(miniCount > 0 && miniCount <= 1048576 / bytes);
  const miniFat = await chain(header.readUInt32LE(60), miniCount, miniCount);
  const rootCount = Math.ceil(storage.length / bytes);
  check(rootCount > 0 && rootCount <= 8388608 / bytes, 'invalid_mini_stream_length');
  const mini = await chain(storage.first, rootCount, rootCount);
  const used = new Set(), blocks = [];
  let id = info.first;
  while (blocks.length * 64 < info.length) {
    check(!used.has(id) && (id + 1) * 64 <= storage.length && (id + 1) * 4 <= miniFat.length, 'invalid_mini_chain');
    used.add(id);
    blocks.push(mini.subarray(id * 64, (id + 1) * 64));
    id = miniFat.readUInt32LE(id * 4);
  }
  check(id === END, 'invalid_mini_chain_length');
  return Buffer.concat(blocks).subarray(0, info.length);
}

// Revit may prefix length-coded binary fields before the UTF-16LE text table,
// so the text can start on either byte parity. Never return the raw stream,
// Username or Last Save Path, and never resolve/follow an embedded central path.
function metadata(data) {
  const fields = new Map();
  for (const offset of [0, 1]) {
    const lines = data.toString('utf16le', offset).split(/[\p{Cc}\uFEFF\u0a0d]+/u);
    for (const line of lines) {
      const match = /^\s*([a-z][a-z ]{0,39})\s*[:=]\s*(.*?)\s*$/iu.exec(line);
      if (!match) continue;
      const key = match[1].replaceAll(' ', '').toLowerCase();
      const value = match[2];
      if (!value || value.length > 2048) continue;
      if (fields.has(key) && value !== fields.get(key)) throw new ProbeError('conflicting_metadata');
      fields.set(key, value);
    }
  }
  const get = (...keys) => keys.map(k => fields.get(k)).find(Boolean) ?? null;
  const year = /^(?:Autodesk )?(?:Revit )?(20\d\d)\b/iu.exec(get('format', 'formatyear', 'revitversion', 'version'));
  const build = get('build', 'revitbuild');
  const locale = get('localewhensaved', 'locale');
  const centralPath = get('centralmodelpath', 'centralpath');
  const worksharing = get('worksharing', 'isworkshared', 'workshared');
  const bool = value => /^(?:true|yes|enabled|1)$/iu.test(value) ? true
    : /^(?:false|no|not enabled|disabled|0)$/iu.test(value) ? false : null;
  const central = /^(?:central|central model)$/iu.test(worksharing);
  const isLocal = /^(?:local|local copy|local model)$/iu.test(worksharing) || bool(get('islocal')) === true;
  const isWorkshared = bool(worksharing) ?? (central || isLocal || centralPath ? true : null);
  let isCentral = bool(get('iscentral', 'iscentralmodel', 'centralmodel')) ?? (central ? true : null);
  if (isWorkshared === false || isLocal) {
    check(isCentral !== true, 'conflicting_metadata');
    isCentral = false;
  } else if (isCentral === null && centralPath && get('lastsavepath')) {
    const normalize = value => value.replaceAll('/', '\\').toLowerCase();
    isCentral = normalize(centralPath) === normalize(get('lastsavepath'));
  }
  return { formatYear: year ? Number(year[1]) : null, build, isWorkshared, isCentral, centralPath, locale };
}

async function probe(raw, roots, signal) {
  const { target, stat } = await checkedPath(raw, roots);
  const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.dev !== stat.dev || info.ino !== stat.ino) throw new Error('Input changed before opening.');
    const size = Number(info.size);
    const report = { fileName: path.basename(target), fileSizeBytes: size, modifiedUtc: info.mtime.toISOString(),
      formatYear: null, build: null, isWorkshared: null, isCentral: null, centralPath: null, locale: null };
    const header = Buffer.alloc(Math.min(size, 512));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length) throw new Error('Input changed before inspection.');
    const kind = identify(header);
    let result;
    if (kind !== 'OLE2') {
      result = { ...report, kind, status: 'not_revit_ole', message: '非 Revit OLE 文件 (' + kind + ')' };
    } else {
      try {
        const values = metadata(await basicStream(handle, size, header, signal));
        result = { ...report, ...values, kind, status: values.formatYear ? 'ok' : 'unknown_format' };
      } catch (e) {
        if (!(e instanceof ProbeError)) throw e;
        result = { ...report, kind, status: 'unverified_ole', reason: e.message };
      }
    }
    const after = await handle.stat({ bigint: true });
    if (info.size !== after.size || info.mtimeNs !== after.mtimeNs) throw new Error('Input changed during inspection.');
    return result;
  } finally {
    await handle.close();
  }
}

export async function readRvtFileInfo(input, signal) {
  const args = rvtFileInfoSchema.parse(input);
  const roots = (process.env.REVIT_AI_IMPORT_ROOTS || root).split(path.delimiter).filter(Boolean).map(local);
  const paths = args.paths ?? (args.path ? [args.path] : []);
  let truncated = false;
  if (args.directory) {
    const { target } = await checkedPath(args.directory, roots, true);
    for await (const item of await fs.opendir(target)) {
      signal?.throwIfAborted();
      if (!suffix.test(item.name)) continue;
      if (item.isSymbolicLink()) throw new Error('Links and junctions are not allowed.');
      if (!item.isFile()) continue;
      if (paths.length === args.maxFiles) { truncated = true; break; }
      paths.push(path.join(target, item.name));
    }
    paths.sort();
  }
  if (paths.length > args.maxFiles) throw new Error('Explicit file list exceeds maxFiles.');
  const files = [];
  for (const file of paths) {
    signal?.throwIfAborted();
    files.push(await probe(file, roots, signal));
  }
  return { count: files.length, truncated, files };
}
