// Read-only, scoped PDF container reader. No repair scans: stream contents may
// contain fake object, trailer and endstream tokens. Only the live xref wins.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { within } from './local-files.mjs';

const MiB = 1024 * 1024, MAX_FILE = 50 * MiB, MAX_STREAM = 16 * MiB, MAX_DECODED = 64 * MiB;
const MAX_OBJECTS = 100_000, MAX_PAGES = 512, MAX_DEPTH = 48;
const ROOT = path.resolve(import.meta.dirname, '..');
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu;
function local(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || /^[\\/]{2}/u.test(raw) ||
      /[<>"|?*\x00-\x1f:]/u.test(raw.replace(/^[a-z]:[\\/]/iu, '')) ||
      raw.split(/[\\/]/u).some(p => p !== '.' && p !== '..' &&
        (/[ .]$/u.test(p) || device.test(p) || /^runtime$/iu.test(p)))) {
    throw new Error('PDF requires a local path; shares, devices, runtime and aliases are forbidden.');
  }
  const target = path.resolve(raw);
  if (/^[\\/]{2}/u.test(target) || target.split(path.sep).some(p => /^runtime$/iu.test(p))) {
    throw new Error('PDF network and runtime paths are forbidden.');
  }
  return target;
}

async function checked(raw) {
  const target = local(raw);
  const roots = (process.env.REVIT_AI_IMPORT_ROOTS || ROOT).split(path.delimiter).filter(Boolean).map(local);
  if (!/\.pdf$/iu.test(target) || !roots.some(r => within(r, target))) {
    throw new Error('Expected a .pdf inside REVIT_AI_IMPORT_ROOTS.');
  }
  let cur = path.parse(target).root;
  for (const part of path.relative(cur, target).split(path.sep)) {
    cur = path.join(cur, part);
    if ((await fs.lstat(cur)).isSymbolicLink()) throw new Error('PDF links and junctions are forbidden.');
  }
  const canonical = local(await fs.realpath(target));
  const stat = await fs.lstat(target, { bigint: true });
  if (path.relative(target, canonical) || !roots.some(r => within(r, canonical)) ||
      !stat.isFile() || stat.nlink !== 1n) throw new Error('Expected an ordinary PDF without hard links or aliases.');
  if (stat.size > MAX_FILE) throw new Error('PDF exceeds the 50 MiB limit.');
  return { target, stat };
}

export async function readPdfDocument(raw, signal) {
  signal?.throwIfAborted();
  const { target, stat } = await checked(raw);
  const same = other => {
    if (!other.isFile() || ['dev', 'ino', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].some(k => other[k] !== stat[k])) {
      throw new Error('PDF changed during inspection.');
    }
  };
  const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes;
  try {
    same(await handle.stat({ bigint: true }));
    bytes = Buffer.alloc(Number(stat.size));
    for (let pos = 0; pos < bytes.length;) {
      signal?.throwIfAborted();
      const result = await handle.read(bytes, pos, Math.min(MiB, bytes.length - pos), pos);
      if (!result.bytesRead) throw new Error('PDF changed during inspection.');
      pos += result.bytesRead;
    }
    same(await handle.stat({ bigint: true }));
    same((await checked(raw)).stat);
  } finally {
    await handle.close();
  }
  signal?.throwIfAborted();
  return parsePdfDocument(bytes);
}

class PdfError extends Error {}
function check(ok, code = 'invalid_pdf_syntax') {
  if (!ok) throw new PdfError(code);
}
const uint = v => Number.isSafeInteger(v) && v >= 0;
const ref = (id, gen) => ({ ref: id, gen });
const isRef = v => v != null && Object.getPrototypeOf(v) === Object.prototype && uint(v.ref) && uint(v.gen);
const dict = v => v != null && Object.getPrototypeOf(v) === null;
const space = b => b === 0 || b === 9 || b === 10 || b === 12 || b === 13 || b === 32;
const delim = b => b === undefined || space(b) || [40, 41, 60, 62, 91, 93, 123, 125, 47, 37].includes(b);
const digit = b => b >= 48 && b <= 57;
function hex(b) {
  if (digit(b)) return b - 48;
  if (b >= 65 && b <= 70) return b - 55;
  if (b >= 97 && b <= 102) return b - 87;
  throw new PdfError('invalid_hex_digit');
}
const escapes = new Map([[110, 10], [114, 13], [116, 9], [98, 8], [102, 12]]);
const numberToken = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u;

// PDF names retain their slash; dictionary keys omit it. Byte strings are
// Buffers, never implicitly interpreted as UTF-8. Content mode has operators
// but no indirect references. The structural parser opts into references.
export class PdfLexer {
  constructor(buffer, pos = 0, budget = { tokens: 1_000_000 }) {
    this.buf = buffer;
    this.pos = pos;
    this.budget = budget;
  }
  eof() {
    const b = this.buf;
    while (this.pos < b.length) {
      if (space(b[this.pos])) this.pos++;
      else if (b[this.pos] === 37) {
        while (this.pos < b.length && b[this.pos] !== 13 && b[this.pos] !== 10) this.pos++;
      } else return false;
    }
    return true;
  }
  word() {
    check(!this.eof(), 'unexpected_pdf_eof');
    const start = this.pos;
    while (!delim(this.buf[this.pos])) {
      check(this.pos - start < 4096, 'pdf_token_too_long');
      this.pos++;
    }
    check(this.pos > start);
    return this.buf.toString('latin1', start, this.pos);
  }
  integer() {
    const token = this.word(), n = Number(token);
    check(/^\d+$/u.test(token) && uint(n), 'invalid_pdf_integer');
    return n;
  }
  name() {
    const b = this.buf;
    check(b[this.pos++] === 47, 'invalid_pdf_name');
    let out = '';
    while (!delim(b[this.pos])) {
      check(out.length < 4096, 'pdf_name_too_long');
      let byte = b[this.pos++];
      if (byte === 35) byte = 16 * hex(b[this.pos++]) + hex(b[this.pos++]);
      check(byte !== 0, 'invalid_pdf_name');
      out += String.fromCharCode(byte);
    }
    return out;
  }
  string(literal) {
    const b = this.buf, values = [];
    let depth = 1, high = -1;
    this.pos++;
    while (this.pos < b.length) {
      check(values.length <= MiB, 'pdf_string_too_long');
      let byte = b[this.pos++];
      if (!literal) {
        if (byte === 62) {
          if (high >= 0) values.push(high * 16);
          return Buffer.from(values);
        }
        if (space(byte)) continue;
        if (high < 0) high = hex(byte);
        else { values.push(high * 16 + hex(byte)); high = -1; }
        continue;
      }
      if (byte === 40) check(++depth <= MAX_DEPTH, 'pdf_depth_limit');
      else if (byte === 41 && --depth === 0) return Buffer.from(values);
      else if (byte === 13) {
        if (b[this.pos] === 10) this.pos++;
        byte = 10;
      } else if (byte === 92) {
        byte = b[this.pos++];
        if (byte === 13 || byte === 10) {
          if (byte === 13 && b[this.pos] === 10) this.pos++;
          continue;
        }
        if (byte >= 48 && byte <= 55) {
          byte -= 48;
          for (let i = 0; i < 2 && b[this.pos] >= 48 && b[this.pos] <= 55; i++) {
            byte = (8 * byte + b[this.pos++] - 48) & 255;
          }
        } else byte = escapes.get(byte) ?? byte;
      }
      values.push(byte);
    }
    throw new PdfError('unterminated_pdf_string');
  }
  next(structural = false, depth = 0) {
    check(depth <= MAX_DEPTH && --this.budget.tokens >= 0, 'pdf_lexical_limit');
    check(!this.eof(), 'unexpected_pdf_eof');
    const b = this.buf, c = b[this.pos];
    if (c === 47) return '/' + this.name();
    if (c === 40) return this.string(true);
    if (c === 60 && b[this.pos + 1] !== 60) return this.string(false);
    if (c === 91) {
      this.pos++;
      const a = [];
      while (!this.eof() && b[this.pos] !== 93) {
        check(a.length < MAX_OBJECTS, 'pdf_array_limit');
        a.push(this.next(structural, depth + 1));
      }
      check(b[this.pos++] === 93);
      return a;
    }
    if (c === 60) {
      this.pos += 2;
      const d = Object.create(null);
      while (!this.eof() && b[this.pos] !== 62) {
        const k = this.name();
        check(!Object.hasOwn(d, k), 'duplicate_pdf_key');
        d[k] = this.next(structural, depth + 1);
      }
      check(b[this.pos++] === 62 && b[this.pos++] === 62);
      return d;
    }
    const token = this.word();
    if (token === 'true' || token === 'false') return token === 'true';
    if (token === 'null') return null;
    if (!numberToken.test(token)) {
      check(!structural, 'invalid_pdf_object');
      return token;
    }
    const value = Number(token);
    check(Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER, 'invalid_pdf_number');
    if (structural && /^\d+$/u.test(token)) {
      const save = this.pos;
      if (!this.eof() && digit(b[this.pos])) {
        const gen = this.word();
        if (/^\d+$/u.test(gen) && !this.eof() && b[this.pos] === 82 && delim(b[this.pos + 1])) {
          this.pos++;
          check(value > 0 && Number(gen) < 65535, 'invalid_pdf_reference');
          return ref(value, Number(gen));
        }
      }
      this.pos = save;
    }
    return value;
  }
}

function unfilter(data, params) {
  if (!params || params.Predictor === undefined || params.Predictor === 1) return data;
  const { Predictor: predictor, Colors: colors = 1, BitsPerComponent: bits = 8, Columns: columns = 1 } = params;
  check(uint(predictor) && predictor >= 10 && predictor <= 15, 'unsupported_predictor');
  check(uint(colors) && colors > 0 && colors <= 32 && uint(columns) && columns > 0 &&
    [1, 2, 4, 8, 16].includes(bits), 'invalid_png_predictor');
  const width = Math.ceil(colors * bits * columns / 8);
  const step = Math.ceil(colors * bits / 8);
  check(width <= MAX_STREAM && data.length % (width + 1) === 0, 'invalid_png_row');
  const output = Buffer.alloc(data.length - data.length / (width + 1));
  for (let i = 0, k = 0; i < data.length;) {
    const mode = data[i++];
    check(mode <= 4, 'invalid_png_filter');
    for (let col = 0; col < width; col++, k++) {
      const a = col >= step ? output[k - step] : 0;
      const b = k >= width ? output[k - width] : 0;
      const c = col >= step && k >= width ? output[k - width - step] : 0;
      let delta = 0;
      if (mode === 1) delta = a;
      if (mode === 2) delta = b;
      if (mode === 3) delta = (a + b) >> 1;
      if (mode === 4) {
        const da = Math.abs(b - c), db = Math.abs(a - c), dc = Math.abs(a + b - c - c);
        delta = da <= db && da <= dc ? a : db <= dc ? b : c;
      }
      output[k] = data[i++] + delta;
    }
  }
  return output;
}

class Container {
  constructor(bytes, mark) {
    this.bytes = bytes;
    this.mark = mark;
    this.budget = { tokens: 1_000_000 };
    this.xref = new Map();
    this.cache = new Map();
    this.busy = new Set();
    this.raw = new WeakMap();
    this.decoded = new WeakMap();
    this.packs = new WeakMap();
    this.xrefCount = 0;
    this.decodedBytes = 0;
    this.pageBytes = 0;
    this.pageStreams = 0;
    this.scanned = new Set();
  }

  options(d) {
    check(!('F' in d || 'FFilter' in d || 'FDecodeParms' in d), 'external_stream_unsupported');
    const raw = this.resolve(d.Filter);
    const filters = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map(f => this.resolve(f));
    check(filters.length <= 1 && filters.every(f => f === '/FlateDecode' || f === '/Fl'), 'unsupported_filter');
    let params = this.resolve(d.DecodeParms);
    if (Array.isArray(params)) {
      check(params.length === filters.length, 'invalid_decode_params');
      params = this.resolve(params[0]);
    }
    check(params == null || (dict(params) && filters.length === 1), 'invalid_decode_params');
    return { compressed: !!filters.length, params };
  }

  decode(d) {
    const raw = this.raw.get(d);
    check(raw, 'stream_expected');
    if (this.decoded.has(d)) {
      const cached = this.decoded.get(d);
      check(cached, 'stream_unavailable');
      return cached;
    }
    // A failed inflate may have consumed its entire budget. Do not retry it,
    // even if repeated resources or later pages reference the same object.
    this.decoded.set(d, null);
    const { compressed, params } = this.options(d);
    let data = raw;
    const limit = Math.min(MAX_STREAM, MAX_DECODED - this.decodedBytes);
    check(limit > 0, 'pdf_decode_limit');
    if (compressed) {
      try {
        const { buffer, engine } = inflateSync(raw, { maxOutputLength: limit, info: true });
        check(engine.bytesWritten === raw.length, 'trailing_flate_data');
        data = buffer;
      } catch (err) {
        this.decodedBytes += limit;
        throw new PdfError(err.code === 'ERR_BUFFER_TOO_LARGE' ? 'pdf_decode_limit' : 'invalid_flate_stream');
      }
    }
    check(data.length <= limit, 'pdf_decode_limit');
    this.decodedBytes += data.length;
    const result = unfilter(data, params);
    this.decoded.set(d, result);
    return result;
  }

  object(offset, expected, xrefStream = false) {
    check(uint(offset) && offset > 0 && digit(this.bytes[offset]), 'invalid_object_offset');
    const lex = new PdfLexer(this.bytes, offset, this.budget);
    const id = lex.integer(), gen = lex.integer();
    check(id > 0 && gen < 65535 && (!expected || id === expected.ref && gen === expected.gen) &&
      lex.word() === 'obj', 'object_id_mismatch');
    const value = lex.next(true);
    let end = lex.word();
    if (end === 'stream') {
      check(dict(value), 'stream_dictionary_required');
      const size = xrefStream ? value.Length : this.resolve(value.Length);
      if (this.bytes[lex.pos] === 13) lex.pos++;
      check(this.bytes[lex.pos++] === 10 && uint(size) && lex.pos + size <= this.bytes.length,
        'invalid_stream_length');
      this.raw.set(value, this.bytes.subarray(lex.pos, lex.pos + size));
      lex.pos += size;
      check(lex.word() === 'endstream', 'invalid_endstream');
      end = lex.word();
    }
    check(end === 'endobj', 'invalid_endobj');
    return value;
  }

  compressed(entry, objectId) {
    check(this.xref.get(entry.at)?.type === 1, 'invalid_object_stream_reference');
    const d = this.resolve(ref(entry.at, 0));
    check(dict(d) && d.Type === '/ObjStm' && uint(d.N) && d.N <= MAX_OBJECTS &&
      entry.index < d.N && uint(d.First), 'invalid_object_stream');
    const bytes = this.decode(d);
    if (!this.packs.has(d)) {
      check(d.First <= bytes.length, 'invalid_object_stream_offset');
      const header = new PdfLexer(bytes.subarray(0, d.First), 0, this.budget);
      const entries = [], seen = new Set();
      for (let i = 0; i < d.N; i++) {
        const id = header.integer(), start = header.integer() + d.First;
        check(id > 0 && !seen.has(id) && start < bytes.length &&
          (i ? start > entries[i - 1].start : start === d.First), 'invalid_object_stream_index');
        seen.add(id);
        entries.push({ id, start });
      }
      check(header.eof(), 'invalid_object_stream_header');
      this.packs.set(d, entries);
    }
    const entries = this.packs.get(d), item = entries[entry.index];
    check(item.id === objectId, 'compressed_object_id_mismatch');
    const lex = new PdfLexer(bytes.subarray(item.start, entries[entry.index + 1]?.start), 0, this.budget);
    const value = lex.next(true);
    check(lex.eof(), 'invalid_compressed_object');
    return value;
  }

  resolve(value) {
    if (!isRef(value)) return value;
    const { ref: id, gen } = value;
    const entry = this.xref.get(id);
    check(entry?.type && entry.gen === gen, 'unresolved_pdf_reference');
    check(!this.busy.has(id) && this.busy.size < MAX_DEPTH, 'cyclic_pdf_reference');
    if (this.cache.has(id)) return this.cache.get(id);
    this.busy.add(id);
    this.cache.set(id, null);
    try {
      const raw = entry.type === 2 ? this.compressed(entry, id) : this.object(entry.at, value);
      const result = this.resolve(raw);
      this.cache.set(id, result);
      return result;
    } finally {
      this.busy.delete(id);
    }
  }

  addRange(first, count) {
    this.xrefCount += count;
    check(uint(first) && uint(count) && first + count <= MAX_OBJECTS && this.xrefCount <= MAX_OBJECTS,
      'xref_object_limit');
  }

  table(lex, entries) {
    check(lex.word() === 'xref', 'invalid_xref_table');
    while (!lex.eof() && digit(this.bytes[lex.pos])) {
      const first = lex.integer(), count = lex.integer();
      this.addRange(first, count);
      for (let i = first; i < first + count; i++) {
        const at = lex.integer(), gen = lex.integer(), state = lex.word();
        check((state === 'n' || state === 'f') && gen <= 65535 && !entries.has(i), 'invalid_xref_entry');
        if (state === 'n') check(i !== 0 && at > 0 && at < this.bytes.length && gen < 65535, 'invalid_xref_entry');
        entries.set(i, { type: state === 'n' ? 1 : 0, at, gen });
      }
    }
    check(lex.word() === 'trailer', 'missing_trailer');
    return lex.next(true);
  }

  xrefStream(offset, entries) {
    const d = this.object(offset, null, true);
    check(dict(d) && d.Type === '/XRef' && uint(d.Size) && d.Size <= MAX_OBJECTS &&
      Array.isArray(d.W) && d.W.length === 3 && d.W.every(n => uint(n) && n <= 8), 'invalid_xref_stream');
    const ranges = d.Index ?? [0, d.Size];
    check(Array.isArray(ranges) && ranges.length > 0 && ranges.length % 2 === 0, 'invalid_xref_index');
    const bytes = this.decode(d);
    let pos = 0, last = 0;
    const read = (width, fallback = 0) => {
      if (!width) return fallback;
      check(pos + width <= bytes.length, 'short_xref_stream');
      let n = 0;
      for (let i = 0; i < width; i++) n = n * 256 + bytes[pos++];
      check(uint(n), 'xref_field_overflow');
      return n;
    };
    for (let i = 0; i < ranges.length; i += 2) {
      const start = ranges[i], count = ranges[i + 1];
      this.addRange(start, count);
      check(start >= last && start + count <= d.Size, 'invalid_xref_index');
      last = start + count;
      for (let id = start; id < last; id++) {
        const type = read(d.W[0], 1), at = read(d.W[1]), field = read(d.W[2]);
        check(type === 0 || (type === 1 && id && at && at < this.bytes.length && field < 65535) ||
          (type === 2 && id && at && at < d.Size && field < MAX_OBJECTS), 'invalid_xref_entry');
        entries.set(id, type === 2 ? { type, at, gen: 0, index: field } : { type, at, gen: field });
      }
    }
    check(pos === bytes.length, 'invalid_xref_stream_length');
    return d;
  }

  catalog() {
    const tail = this.bytes.subarray(-4096).toString('latin1');
    const match = /startxref\s+(\d+)\s+%%EOF[\x00\t\n\f\r ]*$/u.exec(tail);
    check(match, 'missing_startxref');
    let offset = Number(match[1]), root;
    const seen = new Set();
    const visit = n => {
      check(uint(n) && n > 0 && n < this.bytes.length, 'invalid_xref_offset');
      check(!seen.has(n) && seen.size < 64, 'xref_cycle');
      seen.add(n);
    };
    const trailer = d => {
      check(dict(d) && uint(d.Size) && d.Size <= MAX_OBJECTS, 'invalid_pdf_trailer');
      check(!('Encrypt' in d), 'encrypted_pdf');
      if (root === undefined && 'Root' in d) root = d.Root;
    };
    while (offset !== undefined) {
      visit(offset);
      const entries = new Map();
      let d;
      if (this.bytes[offset] === 120) {
        d = this.table(new PdfLexer(this.bytes, offset, this.budget), entries);
        trailer(d);
        if ('XRefStm' in d) {
          visit(d.XRefStm);
          // In a hybrid revision the stream overrides free table placeholders.
          trailer(this.xrefStream(d.XRefStm, entries));
        }
      } else {
        d = this.xrefStream(offset, entries);
        trailer(d);
      }
      for (const [id, entry] of entries) {
        check(id < d.Size, 'invalid_xref_size');
        // Newest entries, including free tombstones, shadow every older revision.
        if (!this.xref.has(id)) this.xref.set(id, entry);
      }
      offset = d.Prev;
    }
    check(isRef(root), 'missing_pdf_catalog');
    const catalog = this.resolve(root);
    check(dict(catalog) && this.resolve(catalog.Type) === '/Catalog', 'invalid_pdf_catalog');
    return catalog;
  }

  // Enumerate reachable resources, not /Parent links into the entire page
  // tree. Unsupported image/font filters must downgrade even a blank page.
  resources(raw, depth = 0) {
    const value = this.resolve(raw);
    if ((!dict(value) && !Array.isArray(value)) || this.scanned.has(value)) return;
    check(depth <= MAX_DEPTH && this.scanned.size < MAX_OBJECTS, 'resource_limit');
    this.scanned.add(value);
    if (this.raw.has(value)) this.options(value);
    for (const key of Object.keys(value)) {
      if (key !== 'Parent') this.resources(value[key], depth + 1);
    }
  }

  readPages(pages) {
    const catalog = this.catalog(), seen = new Set();
    const visit = (ref, inherited, depth, parent) => {
      check(depth <= MAX_DEPTH && seen.size < MAX_OBJECTS, 'page_tree_limit');
      const d = this.resolve(ref);
      check(isRef(ref) && dict(d) && !seen.has(d), 'invalid_or_cyclic_page_tree');
      seen.add(d);
      if (parent && this.resolve(d.Parent) !== parent) this.mark('page_parent_mismatch');
      const info = { ...inherited };
      for (const k of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
        if (d[k] != null) info[k] = this.resolve(d[k]);
      }
      const type = this.resolve(d.Type);
      if (type === '/Pages') {
        const kids = this.resolve(d.Kids), start = pages.length;
        check(Array.isArray(kids), 'invalid_page_children');
        for (const child of kids) visit(child, info, depth + 1, d);
        if (this.resolve(d.Count) !== pages.length - start) this.mark('page_count_mismatch');
        return;
      }
      check(type === '/Page', 'invalid_page_type');
      check(pages.length < MAX_PAGES, 'page_limit');
      const box = value => {
        check(Array.isArray(value) && value.length === 4, 'invalid_page_box');
        const a = value.map(x => this.resolve(x));
        check(a.every(Number.isFinite) && a[2] > a[0] && a[3] > a[1], 'invalid_page_box');
        return a;
      };
      const mediaBox = box(info.MediaBox), cropBox = box(info.CropBox ?? info.MediaBox);
      const rotate = info.Rotate ?? 0, userUnit = this.resolve(d.UserUnit) ?? 1;
      check(Number.isInteger(rotate) && rotate % 90 === 0 &&
        Number.isFinite(userUnit) && userUnit > 0 && userUnit <= 75000, 'invalid_page_transform');
      const resources = info.Resources ?? Object.create(null);
      check(dict(resources), 'invalid_page_resources');
      const contents = [], incomplete = [];
      const page = { number: pages.length + 1, mediaBox, cropBox, rotate, userUnit, resources, contents, incomplete };
      const flag = code => { incomplete.push(code); this.mark(code); };
      pages.push(page);
      try { this.resources(resources); } catch (err) { flag(errorCode(err)); }
      // Appearance streams on annotations are not page content streams.
      if (d.Annots != null) {
        try {
          const annots = this.resolve(d.Annots);
          if (!Array.isArray(annots) || annots.length) flag('page_annotations_unverified');
        } catch (err) { flag(errorCode(err)); }
      }
      try {
        const streams = this.resolve(d.Contents);
        if (streams == null) {
          if (isRef(d.Contents)) flag('missing_contents_reference');
          return;
        }
        for (const value of Array.isArray(streams) ? streams : [streams]) {
          check(++this.pageStreams <= MAX_OBJECTS, 'page_stream_limit');
          const content = this.decode(this.resolve(value));
          this.pageBytes += content.length;
          check(this.pageBytes <= MAX_DECODED, 'page_contents_limit');
          contents.push(content);
        }
      } catch (err) { flag(errorCode(err)); }
    };
    visit(catalog.Pages, {}, 0);
    check(pages.length, 'empty_page_tree');
  }
}

const errorCode = e => e instanceof PdfError ? e.message : 'unreadable_pdf_structure';

export function parsePdfDocument(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_FILE) throw new Error('Expected PDF Buffer up to 50 MiB.');
  const prefix = bytes.toString('latin1', 0, 16);
  if (!prefix.startsWith('%PDF-')) {
    const kind = !bytes.length ? 'empty' : /^PK(?:\x03\x04|\x05\x06|\x07\x08)/u.test(prefix) ? 'ZIP'
      : bytes.toString('hex', 0, 8) === 'd0cf11e0a1b11ae1' ? 'OLE2' : /^AC10\d\d/u.test(prefix) ? 'DWG' : 'unknown';
    throw new Error('Invalid PDF magic: ' + kind);
  }
  const version = /^%PDF-(\d\.\d)(?=\r|\n)/u.exec(prefix)?.[1] ?? null;
  const pages = [], incomplete = [];
  const mark = reason => {
    if (incomplete.length < 512 && !incomplete.includes(reason)) incomplete.push(reason);
  };
  const reader = new Container(bytes, mark);
  const guard = fn => {
    try { return fn(); } catch (err) { mark(errorCode(err)); return null; }
  };
  if (!version || !/^(?:1\.[4-7]|2\.0)$/u.test(version)) mark('unsupported_pdf_version');
  guard(() => reader.readPages(pages));
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'), fileSizeBytes: bytes.length, version,
    pages, incomplete, mark, resolve: value => guard(() => reader.resolve(value)),
    stream: value => guard(() => reader.decode(reader.resolve(value))),
  };
}
