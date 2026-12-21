// Bounded local-only STEP Part 21 reader. This module has no Revit/bridge side effects.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { within } from './local-files.mjs';

const MiB = 1024 * 1024;
const ROOT = path.resolve(import.meta.dirname, '..');
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu;

class StepError extends Error {
  constructor(code, hint = '') {
    super(code + (hint ? ': ' + hint : ''));
    this.code = code;
  }
}
function check(ok, code = 'invalid_step_syntax', hint) {
  if (!ok) throw new StepError(code, hint);
}
function local(raw) {
  check(typeof raw === 'string' && raw.length > 0 && raw.length <= 4096 &&
    !/^[\\/]{2}/u.test(raw) && !/[<>"|?*\x00-\x1f:]/u.test(raw.replace(/^[a-z]:[\\/]/iu, '')) &&
    !raw.split(/[\\/]/u).some(p => p !== '.' && p !== '..' &&
      (/[ .]$/u.test(p) || DEVICE.test(p) || /^runtime$/iu.test(p))),
  'invalid_import_path', 'Expected a local path; shares, devices, runtime and aliases are forbidden.');
  const target = path.resolve(raw);
  check(!/^[\\/]{2}/u.test(target) && !target.split(path.sep).some(p => /^runtime$/iu.test(p)),
    'invalid_import_path');
  return target;
}
async function checked(raw, ext, limit) {
  const target = local(raw);
  const roots = (process.env.REVIT_AI_IMPORT_ROOTS || ROOT).split(path.delimiter).filter(Boolean).map(local);
  check(path.extname(target).toLowerCase() === ext && roots.some(r => within(r, target)),
    'invalid_import_location', 'Expected a ' + ext + ' file inside REVIT_AI_IMPORT_ROOTS.');
  let dir = path.parse(target).root;
  for (const part of path.relative(dir, target).split(path.sep)) {
    dir = path.join(dir, part);
    check(!(await fs.lstat(dir)).isSymbolicLink(), 'import_link_denied', 'Links and junctions are forbidden.');
  }
  const canonical = local(await fs.realpath(target));
  const stat = await fs.lstat(target, { bigint: true });
  check(!path.relative(target, canonical) && roots.some(r => within(r, canonical)) &&
    stat.isFile() && stat.nlink === 1n, 'import_alias_denied', 'Expected an ordinary file without hard links.');
  check(stat.size <= limit, 'import_size_limit', 'File exceeds the ' + limit / MiB + ' MiB limit.');
  return { target, stat };
}

async function streamLocal(raw, ext, limit, consume, signal) {
  signal?.throwIfAborted();
  const { target, stat } = await checked(raw, ext, limit);
  const verify = other => check(other.isFile() &&
    ['dev', 'ino', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(k => other[k] === stat[k]),
  'import_file_changed', 'File changed during inspection.');
  const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const hash = createHash('sha256'), fileSizeBytes = Number(stat.size);
  try {
    verify(await handle.stat({ bigint: true }));
    const buf = Buffer.alloc(64 * 1024);
    for (let pos = 0; pos < fileSizeBytes;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, fileSizeBytes - pos), pos);
      check(bytesRead, 'import_file_changed');
      const chunk = buf.subarray(0, bytesRead);
      hash.update(chunk);
      consume(chunk, pos);
      pos += bytesRead;
    }
    verify(await handle.stat({ bigint: true }));
    verify((await checked(raw, ext, limit)).stat);
    signal?.throwIfAborted();
    return { sha256: hash.digest('hex'), fileSizeBytes };
  } finally {
    await handle.close();
  }
}

export async function readIdsFile(raw, { signal } = {}) {
  const chunks = [];
  const receipt = await streamLocal(raw, '.ids', 10 * MiB, b => chunks.push(Buffer.from(b)), signal);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw new StepError('invalid_ids_encoding'); }
  check(text.trim(), 'empty_ids');
  return { ...receipt, text };
}

// String quotes have already been unescaped. Do not re-interpret decoded text as syntax.
export function decodeStepString(raw) {
  if (!raw.includes('\\')) return raw;
  let out = '', i = 0, page = 1;
  while (i < raw.length) {
    const next = raw.indexOf('\\', i);
    if (next === -1) { out += raw.slice(i); break; }
    out += raw.slice(i, next);
    i = next;
    if (raw.startsWith('\\\\', i)) {
      out += '\\';
      i += 2;
    } else if (raw.startsWith('\\X\\', i)) {
      const hex = raw.slice(i + 3, i + 5);
      check(/^[a-f0-9]{2}$/iu.test(hex), 'invalid_step_escape');
      out += String.fromCharCode(parseInt(hex, 16));
      i += 5;
    } else if (raw.startsWith('\\X2\\', i) || raw.startsWith('\\X4\\', i)) {
      const width = raw[i + 2] === '2' ? 4 : 8;
      const end = raw.indexOf('\\X0\\', i + 4);
      check(end > i + 4 && (end - i - 4) % width === 0 &&
        /^[a-f0-9]+$/iu.test(raw.slice(i + 4, end)), 'invalid_step_escape');
      for (i += 4; i < end; i += width) {
        const n = parseInt(raw.slice(i, i + width), 16);
        check(n <= 0x10ffff && (width === 4 || n < 0xd800 || n > 0xdfff), 'invalid_step_escape');
        out += String.fromCodePoint(n);
      }
      i += 4;
    } else if (/^\\P[A-I]\\$/u.test(raw.slice(i, i + 4))) {
      page = raw.charCodeAt(i + 2) - 64;
      i += 4;
    } else if (raw.startsWith('\\S\\', i)) {
      const b = raw.charCodeAt(i + 3);
      check(b >= 32 && b <= 126, 'invalid_step_escape');
      out += page === 1 ? String.fromCharCode(b + 128) :
        new TextDecoder('iso-8859-' + page, { fatal: true }).decode(Uint8Array.of(b + 128));
      i += 4;
    } else {
      throw new StepError('invalid_step_escape');
    }
  }
  check(!/[\ud800-\udfff]/u.test(out), 'invalid_step_escape');
  return out;
}

const number = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const ref = /#(\d+)/y, name = /[a-zA-Z_][a-zA-Z_0-9]*/y, enumeration = /\.([a-zA-Z_][a-zA-Z_0-9]*)\./y;
function positiveId(raw) {
  const n = Number(raw);
  check(Number.isSafeInteger(n) && n > 0, 'invalid_step_id');
  return n;
}

function readArgs(input, offset, budget) {
  let pos = offset;
  function spaces() { while (pos < input.length && /\s/u.test(input[pos])) pos++; }
  function take(re) {
    re.lastIndex = pos;
    const match = re.exec(input);
    check(match);
    pos = re.lastIndex;
    return match;
  }
  function value(depth) {
    check(--budget.values >= 0, 'step_value_limit');
    spaces();
    const c = input[pos];
    if (c === '(') return tuple(depth + 1);
    if (c === '$') { pos++; return null; }
    if (c === '*') { pos++; return { derived: true }; }
    if (c === '#') return { ref: positiveId(take(ref)[1]) };
    if (c === "'") {
      const start = ++pos;
      for (;;) {
        const end = input.indexOf("'", pos);
        check(end >= pos, 'invalid_step_string');
        pos = end + 1;
        if (input[pos] !== "'") return decodeStepString(input.slice(start, end).replaceAll("''", "'"));
        pos++;
      }
    }
    if (c === '"') {
      const end = input.indexOf('"', ++pos);
      check(end > pos && /^[0-3][0-9a-f]*$/iu.test(input.slice(pos, end)), 'invalid_step_binary');
      const binary = input.slice(pos, end);
      pos = end + 1;
      return { binary };
    }
    if (c === '.' && !/[0-9]/u.test(input[pos + 1])) {
      const key = take(enumeration)[1].toUpperCase();
      return key === 'T' ? true : key === 'F' ? false : { enum: key };
    }
    if (/[+.\d-]/u.test(c)) {
      const n = Number(take(number)[0]);
      check(Number.isFinite(n), 'invalid_step_number');
      return n;
    }
    const type = take(name)[0].toUpperCase();
    spaces();
    const values = tuple(depth + 1);
    check(values.length === 1, 'invalid_step_type');
    return { type, value: values[0] };
  }
  function tuple(depth) {
    check(depth <= 48, 'step_depth_limit');
    check(input[pos++] === '(');
    const list = [];
    spaces();
    if (input[pos] === ')') { pos++; return list; }
    for (;;) {
      list.push(value(depth));
      spaces();
      if (input[pos] === ')') { pos++; return list; }
      check(input[pos++] === ',');
    }
  }
  const args = tuple(0);
  spaces();
  check(pos === input.length);
  return args;
}

// Keep product, property, relationship, quantity, material and classification data.
// Discard geometry only by exact entity, not by prefix (e.g. IFCPLATE is a product).
const GEOMETRY = new Set((
  'IFCCARTESIANPOINT IFCCARTESIANPOINTLIST2D IFCCARTESIANPOINTLIST3D IFCDIRECTION ' +
  'IFCPOLYLOOP IFCFACE IFCFACEBOUND IFCFACEOUTERBOUND IFCADVANCEDFACE IFCVERTEXPOINT ' +
  'IFCEDGE IFCEDGECURVE IFCORIENTEDEDGE IFCEDGELOOP IFCCLOSEDSHELL IFCOPENSHELL ' +
  'IFCFACETEDBREP IFCFACETEDBREPWITHVOIDS IFCADVANCEDBREP IFCPLANE IFCPOLYLINE IFCLINE ' +
  'IFCCIRCLE IFCELLIPSE IFCTRIMMEDCURVE IFCINDEXEDPOLYCURVE IFCPOLYGONALFACESET ' +
  'IFCTRIANGULATEDFACESET IFCINDEXEDPOLYGONALFACE IFCINDEXEDPOLYGONALFACEWITHVOIDS ' +
  'IFCAXIS2PLACEMENT2D IFCAXIS2PLACEMENT3D IFCAXIS1PLACEMENT IFCLOCALPLACEMENT ' +
  'IFCEXTRUDEDAREASOLID IFCREVOLVEDAREASOLID IFCBOOLEANCLIPPINGRESULT IFCBOOLEANRESULT ' +
  'IFCSHAPEREPRESENTATION IFCPRODUCTDEFINITIONSHAPE IFCREPRESENTATIONMAP IFCMAPPEDITEM ' +
  'IFCSURFACESTYLE IFCSURFACESTYLERENDERING IFCSTYLEDITEM IFCCOLOURRGB IFCCOLOURRGBLIST'
).split(' '));

export const IFC_STEP_LIMITS = Object.freeze({
  maxStatementBytes: 2 * MiB, maxEntities: 2_000_000, maxIndexedEntities: 250_000,
  maxIndexedBytes: 64 * MiB, maxValues: 3_000_000,
});

function indexer(limits) {
  const rows = new Map(), entityCounts = new Map(), ids = new Set(), issues = new Set();
  const header = { fileDescription: [], fileName: [], fileSchema: [] };
  const budget = { values: limits.maxValues };
  let phase = 'signature', schema, totalStepEntities = 0, indexedBytes = 0, blocked = false;
  function consume(s) {
    const upper = s.length < 64 ? s.toUpperCase() : '';
    if (phase === 'signature') {
      check(upper === 'ISO-10303-21', 'invalid_step_signature');
      phase = 'headerStart';
    } else if (phase === 'headerStart') {
      check(upper === 'HEADER', 'missing_step_header');
      phase = 'header';
    } else if (phase === 'header') {
      if (upper === 'ENDSEC') {
        check(schema, 'missing_ifc_schema');
        phase = 'dataStart';
        return;
      }
      const h = /^([a-z][a-z0-9_]*)\s*\(/iu.exec(s);
      check(h, 'invalid_step_header');
      const type = h[1].toUpperCase();
      if (!['FILE_DESCRIPTION', 'FILE_NAME', 'FILE_SCHEMA'].includes(type)) return;
      const args = readArgs(s, h[0].length - 1, budget);
      if (type === 'FILE_DESCRIPTION') header.fileDescription = args;
      if (type === 'FILE_NAME') header.fileName = args;
      if (type === 'FILE_SCHEMA') {
        check(!schema && Array.isArray(args[0]) && args[0].length === 1 &&
          typeof args[0][0] === 'string' && /^IFC[0-9][A-Z0-9_]*$/iu.test(args[0][0]), 'invalid_ifc_schema');
        header.fileSchema = args;
        schema = args[0][0].toUpperCase();
      }
    } else if (phase === 'dataStart') {
      check(upper === 'DATA', 'missing_step_data');
      phase = 'data';
    } else if (phase === 'data') {
      if (upper === 'ENDSEC') { phase = 'footer'; return; }
      const match = /^#(\d+)\s*=\s*(IFC[A-Z0-9_]{1,128})\s*\(/iu.exec(s);
      check(match && s.endsWith(')'), 'invalid_step_entity');
      const stepId = positiveId(match[1]);
      const entity = match[2].toUpperCase();
      if (++totalStepEntities > limits.maxEntities) {
        totalStepEntities--;
        issues.add('step_entity_limit');
        blocked = true;
        return;
      }
      check(!ids.has(stepId), 'duplicate_step_id');
      ids.add(stepId);
      entityCounts.set(entity, (entityCounts.get(entity) ?? 0) + 1);
      if (GEOMETRY.has(entity)) return;
      indexedBytes += Buffer.byteLength(s);
      if (rows.size >= limits.maxIndexedEntities || indexedBytes > limits.maxIndexedBytes ||
          budget.values <= 0) {
        issues.add('step_index_limit');
        return;
      }
      try {
        const args = readArgs(s, match[0].length - 1, budget);
        rows.set(stepId, { stepId, entity, args });
      } catch (e) {
        if (e.code !== 'step_value_limit') throw e;
        issues.add('step_index_limit');
      }
    } else if (phase === 'footer') {
      check(upper === 'END-ISO-10303-21', 'invalid_step_footer');
      phase = 'done';
    } else throw new StepError('trailing_step_data');
  }

  // The scanner retains at most one bounded statement, even with no newline.
  // In particular, /*, */, escaped quotes and UTF-8 may span input chunks.
  const buffer = Buffer.alloc(limits.maxStatementBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let used = 0, depth = 0, quoted = false, comment = false, star = false, slash = false;
  function chunk(bytes, position) {
    if (blocked) return;
    if (position === 0) {
      const prefix = bytes.subarray(0, 8);
      check(!prefix.toString('latin1').startsWith('%PDF-'), 'not_ifc_pdf');
      check(!prefix.toString('latin1').startsWith('PK'), 'not_ifc_zip');
      check(!prefix.equals(Buffer.from('d0cf11e0a1b11ae1', 'hex')), 'not_ifc_ole2');
    }
    for (let j = 0; j < bytes.length; j++) {
      const b = bytes[j];
      if (comment) {
        if (star && b === 47) { comment = false; star = false; }
        else star = b === 42;
        continue;
      }
      if (slash && b === 42) {
        comment = true;
        slash = false;
        buffer[used - 1] = 32;
        continue;
      }
      slash = !quoted && b === 47;
      if (b === 39) quoted = !quoted;
      // Validate envelope balance even for geometry whose operands are not retained.
      if (!quoted && b === 40) check(++depth <= 49, 'step_depth_limit');
      if (!quoted && b === 41) check(--depth >= 0, 'invalid_step_parentheses');
      if (b === 59 && !quoted) {
        check(depth === 0, 'invalid_step_parentheses');
        let statement;
        try { statement = decoder.decode(buffer.subarray(0, used)).trim(); }
        catch { throw new StepError('invalid_step_encoding'); }
        consume(statement);
        used = 0;
        if (blocked) return;
      } else {
        check(b >= 32 || b === 9 || b === 10 || b === 13, 'invalid_step_binary');
        if (used >= buffer.length) {
          check(phase === 'data', 'step_statement_limit');
          issues.add('step_statement_limit');
          blocked = true;
          return;
        }
        buffer[used++] = b;
      }
    }
  }
  function finish() {
    check(phase !== 'signature', 'invalid_step_signature');
    check(['data', 'footer', 'done'].includes(phase), 'incomplete_step_header_or_data');
    if (phase !== 'done' || comment || quoted || buffer.toString('utf8', 0, used).trim()) issues.add('truncated_step');
    if (!totalStepEntities) issues.add('empty_step_data');
    return { schema, fileName: header.fileName[0] ?? null, fileDescription: header.fileDescription[0] ?? [],
      header, totalStepEntities, indexedEntities: rows.size, rows, entityCounts, incomplete: [...issues] };
  }
  return { chunk, finish };
}

export async function parseIfcStep(raw, options = {}) {
  const limits = { ...IFC_STEP_LIMITS };
  for (const [key, max] of Object.entries(limits)) {
    if (options[key] === undefined) continue;
    check(Number.isSafeInteger(options[key]) && options[key] > 0 && options[key] <= max, 'invalid_step_limit');
    limits[key] = options[key];
  }
  const parser = indexer(limits);
  const receipt = await streamLocal(raw, '.ifc', 200 * MiB, parser.chunk, options.signal);
  return { ...receipt, ...parser.finish() };
}
