// Local, offline evidence only. XREF paths are data, never import targets.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { permittedPath, readCadShardedGeometry, verifyCadPreflightDigest } from './local-files.mjs';
import { modelEntityBounds } from './cad-preflight.mjs';
import { cadBlockName, collectCadXrefs, decodeHatchBoundary, readLeader } from './cad-dxf-evidence.mjs';

const source = { geometryJsonlPath: z.string().min(1).max(4096) };
const bbox = z.object({ minX: z.number(), minY: z.number(), maxX: z.number(), maxY: z.number() }).strict()
  .refine(b => b.minX <= b.maxX && b.minY <= b.maxY, 'Inverted bbox');
const band = z.object({ axis: z.enum(['x','y']), index: z.number().int().nonnegative(),
  total: z.number().int().min(1).max(10000) }).strict().refine(b => b.index < b.total, 'Zero-based band index must be below total');
const names = z.array(z.string().trim().min(1).max(512)).min(1).max(100).optional();
const limit = z.number().int().min(1).max(200).default(50);
export const cadProfileSchema = z.object({ ...source, topN: z.number().int().min(1).max(100).default(20) }).strict();
export const cadQuerySchema = z.object({ ...source, bbox: bbox.optional(), band: band.optional(),
  types: names, layers: names, blockNames: names, textQuery: z.string().trim().min(1).max(512).optional(),
  limit, cursor: z.string().max(2048).optional() }).strict()
  .refine(q => !q.bbox || !q.band, 'Choose either bbox or band');
export const cadClusterTextSchema = z.object({ ...source, bbox: bbox.optional(), layers: names,
  mode: z.enum(['weak','normal','strong']).default('normal'), fallbackTextHeight: z.number().positive().optional(),
  limit, offset: z.number().int().nonnegative().default(0) }).strict();

const error = (code, message) => Object.assign(new Error(message), { code });
const stale = () => error('stale_or_invalid_cursor', 'Restart pagination from the first page.');
const changed = () => error('cad_snapshot_changed', 'CAD snapshot changed during read.');
const string = value => typeof value === 'string' ? value : '';
const fold = value => string(value).trim().toUpperCase();
const layerOf = row => string(row.l ?? row.layer);
const handleOf = row => string(row.h ?? row.handle);
const typeOf = row => fold(row.t ?? row.type);
const effectiveType = row => typeOf(row) === 'DXF_RAW' ? fold(row.entityType) || 'DXF_RAW' : typeOf(row);
const textTypes = new Set(['TEXT','MTEXT','ATTRIB','ATTDEF','LEADER','MLEADER','MULTILEADER']);
const heightOf = row => {
  const value = row.ht ?? row.textHeight ?? row.height;
  return Number.isFinite(value) && value > 0 ? value : null;
};
const valueOf = row => string(row.v ?? row.text ?? row.value ?? row.textOverride);
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;

async function scan(file, signal, visit) {
  signal?.throwIfAborted();
  const resolved = await permittedPath(file);
  const ext = path.extname(resolved).toLowerCase();
  const isShardedManifest = path.basename(resolved).toLowerCase() === 'manifest.json';
  if (ext !== '.jsonl' && !isShardedManifest) throw error('invalid_cad_file', 'Expected a geometry JSONL file or sharded preflight manifest.json.');
  const absolute = path.resolve(file);
  if (path.relative(absolute, resolved)) throw error('cad_path_alias', 'Linked CAD paths are forbidden.');
  let parent = path.parse(absolute).root;
  for (const part of path.relative(parent, absolute).split(path.sep)) {
    parent = path.join(parent, part);
    if ((await fs.lstat(parent)).isSymbolicLink()) throw error('cad_path_alias', 'Linked CAD paths are forbidden.');
  }
  const stat = await fs.lstat(resolved, { bigint:true });
  if (!stat.isFile() || stat.nlink !== 1n) throw error('invalid_cad_file', 'Expected an ordinary unlinked file.');
  if (isShardedManifest) {
    const drawing = await readCadShardedGeometry(resolved, { allowLocalFs: true });
    const after = await fs.lstat(resolved, { bigint: true });
    if (!after.isFile() || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => after[k] !== stat[k]) || after.nlink !== 1n) {
      throw changed();
    }
    let lines = 0;
    for (const row of drawing.records) {
      if (lines % 4096 === 0) signal?.throwIfAborted();
      lines++;
      if (!row || typeof row !== 'object' || Array.isArray(row) || !typeOf(row)) {
        throw error('invalid_cad_record', 'Expected a CAD JSONL object at record ' + lines);
      }
      visit(row, lines, 0);
    }
    if (!lines) throw error('invalid_cad_record', 'Empty CAD geometry snapshot.');
    const totalBytes = (drawing.manifest?.parts ?? []).reduce((s, p) => s + (Number(p.geometryBytes) || 0), 0);
    return { sha256: drawing.geometrySha256, bytes: totalBytes, lines, sharded: true, partCount: drawing.partCount };
  }
  const fd = await fs.open(resolved, 'r');
  try {
    const check = async () => {
      const now = await fd.stat({ bigint:true });
      if (!now.isFile() || ['dev','ino','size','mtimeNs','ctimeNs'].some(k => now[k] !== stat[k])) throw changed();
    };
    await check();
    const hash = createHash('sha256');
    const decoder = new TextDecoder('utf-8', { fatal:true });
    let bytes = 0, lines = 0, records = 0, pending = '';
    function emit(line) {
      lines++;
      if (!line.trim()) return;
      let row;
      try { row = JSON.parse(line); } catch { /* do not echo raw evidence in errors */ }
      if (!row || typeof row !== 'object' || Array.isArray(row) || !typeOf(row))
        throw error('invalid_cad_record', 'Expected a CAD JSONL object at line ' + lines);
      records++;
      visit(row, lines, line.length);
    }
    for await (const chunk of fd.createReadStream({ autoClose:false, signal })) {
      bytes += chunk.length;
      if (bytes > stat.size) throw changed();
      hash.update(chunk);
      const parts = (pending + decoder.decode(chunk, { stream:true })).split('\n');
      pending = parts.pop();
      for (const line of parts) emit(line);
    }
    pending += decoder.decode();
    if (pending) emit(pending);
    await check();
    if (BigInt(bytes) !== stat.size) throw changed();
    const after = await fs.lstat(resolved, { bigint:true });
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.nlink !== 1n) throw changed();
    const sha256 = hash.digest('hex');
    await verifyCadPreflightDigest(resolved, bytes, sha256);
    if (!records) throw error('invalid_cad_record','Empty CAD geometry snapshot.');
    return { sha256, bytes, lines };
  } finally {
    await fd.close();
  }
}

// All coordinates are native drawing units. Bounds are conservative (including arc radii).
function union(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { minX: Math.min(a.minX,b.minX), minY: Math.min(a.minY,b.minY),
    maxX: Math.max(a.maxX,b.maxX), maxY: Math.max(a.maxY,b.maxY) };
}
const intersects = (a,b) => a && a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
function bounds(row) {
  const type = effectiveType(row);
  let geom = row;
  if (type.endsWith('LEADER')) {
    const { paths, textPoint } = readLeader(row);
    geom = { ...row, points: [...paths.flat(), textPoint] };
  } else if (type === 'HATCH' && row.numericGroups) {
    const { loops } = decodeHatchBoundary(row);
    const points = [];
    for (const loop of loops) {
      for (const v of loop.vertices ?? []) points.push(v.point);
      for (const edge of loop.edges ?? []) {
        if (edge.type === 'line') points.push(edge.start, edge.end);
        else {
          const [x,y] = edge.center, r = edge.radius ?? Math.hypot(...edge.majorAxis);
          points.push([x-r,y-r], [x+r,y+r]);
        }
      }
    }
    geom = { ...row, points };
  }
  const b = modelEntityBounds(geom);
  return b ? { minX:b.min[0], minY:b.min[1], maxX:b.max[0], maxY:b.max[1] } : null;
}
const increment = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
const top = (map, n) => [...map].sort(([a,x],[b,y]) => y-x || cmp(a,b)).slice(0,n)
  .map(([name,count]) => ({ name:name.slice(0,512), count }));
function distribution(values) {
  if (!values.length) return { count:0, min:null, median:null, max:null };
  values.sort((a,b) => a-b);
  const mid = Math.floor(values.length/2);
  return { count:values.length, min:values[0], median:values.length%2 ? values[mid] : values[mid-1]/2+values[mid]/2,
    max:values.at(-1) };
}

export async function buildDrawingProfile(args, signal) {
  const { geometryJsonlPath, topN } = cadProfileSchema.parse(args);
  const types = new Map(), layers = new Map(), blocks = new Map(), extents = new Map();
  const heights = [], xrefs = [];
  let totalEntities = 0;
  const snapshotDigest = await scan(geometryJsonlPath, signal, (row,line) => {
    const type = effectiveType(row);
    if (type === 'XREF') { xrefs.push({ ...row, t:type }); return; }
    totalEntities++;
    increment(types, type || '(unknown)');
    increment(layers, layerOf(row));
    if (type === 'INSERT' && cadBlockName(row)) increment(blocks, cadBlockName(row));
    const box = bounds(row);
    if (!box) return;
    const key = fold(handleOf(row)) || line;
    extents.set(key, union(extents.get(key), box));
    if (textTypes.has(type) && heightOf(row)) heights.push(heightOf(row));
  });
  let global = null;
  for (const box of extents.values()) global = union(global, box);
  const refs = collectCadXrefs(xrefs);
  // About 500 entities per tile, adjusted to the drawing aspect ratio.
  const tiles = Math.ceil(extents.size / 500);
  const width = global && global.maxX-global.minX, height = global && global.maxY-global.minY;
  const xBands = Math.max(1,Math.min(tiles, height ? Math.round(Math.sqrt(tiles*width/height)) : tiles));
  return { snapshotDigest, totalEntities, spatialEntityCount:extents.size, topTypes:top(types,topN),
    topLayers:top(layers,topN), topBlocks:top(blocks,topN), boundingBox:global,
    textHeight:distribution(heights), xrefs:{ total:refs.length,
      unresolved:refs.filter(r => r.resolutionStatus === 'unresolved').length,
      items:refs.slice(0,topN).map(r => ({blockName:r.blockName.slice(0,512), resolutionStatus:r.resolutionStatus})) },
    recommendedGrid:global ? { xBands, yBands:Math.ceil(tiles/xBands) } : null };
}

const sessionKey = randomBytes(32); // process-local; never persisted, supplied by callers, or returned
const signature = payload => createHmac('sha256', sessionKey).update(payload).digest('base64url');
function encodeCursor(snapshotDigest, queryHash, nextOffset) {
  const body = Buffer.from(JSON.stringify({v:1, snapshotDigest, queryHash, nextOffset})).toString('base64url');
  return body + '.' + signature(body);
}
function decodeCursor(cursor) {
  if (!/^[\w-]+\.[\w-]{43}$/u.test(cursor)) throw stale();
  const [body,mac] = cursor.split('.');
  if (!timingSafeEqual(Buffer.from(mac),Buffer.from(signature(body)))) throw stale();
  const data = JSON.parse(Buffer.from(body,'base64url'));
  if (data.v !== 1 || !Number.isSafeInteger(data.nextOffset) || data.nextOffset < 1) throw stale();
  return data;
}
const canonical = values => values && [...new Set(values.map(fold))].sort();
function matchesText(row, needle) {
  if (fold(valueOf(row)).includes(needle)) return true;
  const attributes = row.a ?? row.attributes;
  return Array.isArray(attributes) && attributes.some(a => fold(a?.value ?? a?.val ?? a?.v).includes(needle));
}
function inBand(box, grid, {axis,index,total}) {
  if (!box || !grid) return false;
  const low = axis === 'x' ? 'minX' : 'minY', high = axis === 'x' ? 'maxX' : 'maxY';
  const span = grid[high]-grid[low], mid = box[low]/2 + box[high]/2;
  const bucket = span ? Math.min(total-1, Math.max(0, Math.floor((mid-grid[low])/span*total))) : 0;
  return bucket === index;
}

export const BAND_SINGLE_PASS_MAX_ROWS = 10_000;
export const BAND_SINGLE_PASS_MAX_CHARS = 2 * 1024 * 1024;

export async function queryCadSpatial(args, signal) {
  const {geometryJsonlPath,bbox,band,limit,cursor,...filters} = cadQuerySchema.parse(args);
  const resume = cursor === undefined ? null : decodeCursor(cursor);
  const types = canonical(filters.types), layers = canonical(filters.layers), blockNames = canonical(filters.blockNames);
  const typeSet = types ? new Set(types) : null;
  const layerSet = layers ? new Set(layers) : null;
  const blockSet = blockNames ? new Set(blockNames) : null;
  const textQuery = fold(filters.textQuery);
  const queryHash = createHash('sha256').update(JSON.stringify({ file:path.resolve(geometryJsonlPath),
    bbox,band,types,layers,blockNames,textQuery,limit })).digest('hex');
  if (resume && resume.queryHash !== queryHash) throw stale();

  const items = [];
  let totalMatched = 0, pageBytes = 0, full = false, grid = null;
  const offset = resume?.nextOffset ?? 0;
  const matchesFilters = row => {
    if (typeSet && !typeSet.has(typeOf(row)) && !typeSet.has(effectiveType(row))) return false;
    if (layerSet && !layerSet.has(fold(layerOf(row)))) return false;
    if (blockSet && ![row.effectiveBlockName,row.blockName,row.b].some(n => blockSet.has(fold(n)))) return false;
    if (textQuery && !matchesText(row, textQuery)) return false;
    return true;
  };
  const recordMatch = (row, line, length, box) => {
    if (totalMatched++ < offset || full || items.length >= limit) return;
    // Do not return arbitrary-size raw geometry or silently skip a large entity.
    let item = row;
    let size = length > 65536 ? Infinity : Buffer.byteLength(JSON.stringify(item,null,2));
    if (size > 65536) {
      item = { truncated:true, line, t:effectiveType(row).slice(0,64), h:handleOf(row).slice(0,128),
        l:layerOf(row).slice(0,512), bbox:box !== undefined ? box : bounds(row) };
      size = Buffer.byteLength(JSON.stringify(item,null,2));
    }
    if (pageBytes + size > 512*1024) { full = true; return; }
    pageBytes += size;
    items.push(item);
  };
  const visit = (row,line,length) => {
    if (!matchesFilters(row)) return;
    let box;
    if (bbox) {
      box = bounds(row);
      if (!intersects(box,bbox)) return;
    } else if (band) {
      box = bounds(row);
      if (!inBand(box,grid,band)) return;
    }
    recordMatch(row,line,length,box);
  };
  let snapshotDigest;
  try {
    if (band) {
      // A band uses the full drawing extent, never the filtered result. Half-open
      // intervals by envelope centre partition every spatial record exactly once.
      // Buffer filtered spatial candidates under strict row/char caps to avoid a
      // second full-file scan; spill immediately if either cap would be exceeded.
      let candidates = [];
      let bufferedChars = 0;
      const first = await scan(geometryJsonlPath, signal, (row, line, length) => {
        const box = bounds(row);
        grid = union(grid, box);
        if (candidates === null || !box || !matchesFilters(row)) return;
        if (candidates.length < BAND_SINGLE_PASS_MAX_ROWS && bufferedChars + length <= BAND_SINGLE_PASS_MAX_CHARS) {
          candidates.push({ row, box, line, length });
          bufferedChars += length;
        } else {
          candidates = null;
        }
      });
      if (candidates !== null) {
        snapshotDigest = first;
        for (let i = 0; i < candidates.length; i++) {
          if ((i & 1023) === 0) signal?.throwIfAborted();
          const candidate = candidates[i];
          if (inBand(candidate.box, grid, band)) {
            recordMatch(candidate.row, candidate.line, candidate.length, candidate.box);
          }
        }
      } else {
        snapshotDigest = await scan(geometryJsonlPath, signal, visit);
        if (first.sha256 !== snapshotDigest.sha256) throw changed();
      }
    } else {
      snapshotDigest = await scan(geometryJsonlPath, signal, visit);
    }
  } catch (e) {
    if (resume && !signal?.aborted) throw stale();
    throw e;
  }
  if (resume && JSON.stringify(resume.snapshotDigest) !== JSON.stringify(snapshotDigest)) throw stale();
  const nextOffset = offset + items.length, truncated = nextOffset < totalMatched;
  return {snapshotDigest,totalMatched,returnedCount:items.length,truncated,
    nextCursor:truncated ? encodeCursor(snapshotDigest,queryHash,nextOffset) : null, items};
}

// Thresholds are dimensionless multiples of each annotation's own height.
// Larger labels never extend a tiny label's reach. Anchor order is independent of extraction order.
const scale = {weak:[2,1], normal:[5,1.8], strong:[9,3]};
const readingOrder = (a,b) => b.y-a.y || a.x-b.x || cmp(a.handle,b.handle) || cmp(a.text,b.text) || a.line-b.line;
function groupText(entries, mode, fallback, signal) {
  entries.sort(readingOrder);
  const [dx,dy] = scale[mode];
  const parent = entries.map((item,i) => i);
  function find(i) {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  // Each point can have neighbours only inside its
  // own height-scaled search box. Group by log2 height to avoid a global
  // grid sized by a single, exceptionally large title.
  const levels = new Map();
  let work = 0;
  for (let i = 0; i < entries.length; ++i) {
    if (i%1024 === 0) signal?.throwIfAborted();
    const item = entries[i], h = item.height ?? fallback;
    if (h === null) continue; // no reliable scale anywhere: keep a singleton
    const level = Math.floor(Math.log2(h));
    if (!levels.has(level)) levels.set(level,new Map());
    for (const [k,grid] of levels) {
      const step = 2**k*2;
      const x = Math.floor(item.x/(dx*step)), y = Math.floor(item.y/(dy*step));
      for (let a=-1;a<=1;a++) for (let b=-1;b<=1;b++) {
        if (++work > 10_000_000) throw error('cad_cluster_budget','Narrow bbox or layers before clustering.');
        const bucket = grid.get((x+a)+','+(y+b));
        if (!bucket) continue;
        for (const j of bucket) {
          if (++work > 10_000_000) throw error('cad_cluster_budget','Narrow bbox or layers before clustering.');
          const other = entries[j], s = Math.min(h, other.height ?? fallback);
          if (Math.abs(item.x-other.x) <= dx*s && Math.abs(item.y-other.y) <= dy*s)
            parent[find(i)] = find(j);
        }
      }
      if (k === level) {
        const key = x+','+y;
        if (!grid.has(key)) grid.set(key,[]);
        grid.get(key).push(i);
      }
    }
  }
  const groups = new Map();
  entries.forEach((item,i) => {
    const id = find(i);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(item);
  });
  return [...groups.values()];
}

function summarize(group) {
  const layers = new Map(), handles = new Set();
  let bbox = null;
  for (const {x,y,layer,handle} of group) {
    increment(layers,layer);
    if (handle && handles.size < 20) handles.add(handle.slice(0,128));
    bbox = union(bbox,{minX:x,minY:y,maxX:x,maxY:y});
  }
  const text = group.map(e => e.text).join('\n');
  return {text:text.slice(0,2048), textTruncated:text.length > 2048, memberCount:group.length,
    bbox, mainLayer:top(layers,1)[0].name, handles:[...handles]};
}
export async function clusterCadText(args,signal) {
  const {geometryJsonlPath,mode,bbox,layers,fallbackTextHeight,limit,offset} = cadClusterTextSchema.parse(args);
  const selected = canonical(layers);
  const selectedSet = selected ? new Set(selected) : null;
  const entries = [], heights = [];
  const snapshotDigest = await scan(geometryJsonlPath,signal,(row,line) => {
    const type = effectiveType(row);
    if (!textTypes.has(type)) return;
    const text = valueOf(row).trim();
    if (!text) return;
    const leader = type.endsWith('LEADER') && readLeader(row);
    const point = leader ? leader.textPoint ?? leader.anchor ?? row.point : row.p ?? row.point ?? row.position;
    const loc = modelEntityBounds({space:row.space,layout:row.layout,measurementSpace:row.measurementSpace,p:point});
    if (!loc) return;
    const [x,y] = loc.min, layer = layerOf(row), height = heightOf(row);
    if (height) heights.push(height);
    if (selectedSet && !selectedSet.has(fold(layer))) return;
    if (bbox && (x < bbox.minX || x > bbox.maxX || y < bbox.minY || y > bbox.maxY)) return;
    entries.push({x,y,text,layer,height,line,handle:handleOf(row)});
  });
  const fallback = fallbackTextHeight ?? distribution(heights).median;
  const groups = groupText(entries,mode,fallback,signal);
  const items = groups.slice(offset,offset+limit).map(summarize);
  return {snapshotDigest,mode,fallbackTextHeight:fallback,totalTexts:entries.length,totalClusters:groups.length,
    offset,returnedCount:items.length,truncated:offset+items.length < groups.length,items};
}
